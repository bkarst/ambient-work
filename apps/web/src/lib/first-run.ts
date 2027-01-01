// First run (spec § Dashboard experience: useful on day one). A new deployment has no org; the
// first person to open the dashboard creates it and becomes its owner. After that, what the
// router has already seen is used to propose which team each repository belongs to.
import "server-only";
import { auditLog, membership, org, session, team, teamRepo, user, DEFAULT_AUTO_STATUS_RULES } from "@ambiently/db";
import { removeSample } from "@ambiently/worker/sample/remove";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { requireOrgAdmin } from "./settings-queries";
import { SettingsError } from "./settings-mutations";
import type { Viewer } from "./viewer";

export async function orgExists(): Promise<boolean> {
  return (await db.$count(org)) > 0;
}

export const firstOrgSchema = z.object({
  orgName: z.string().trim().min(1, "Give the org a name").max(80),
  name: z.string().trim().min(1, "Tell us your name").max(100),
  email: z.string().trim().toLowerCase().pipe(z.email("That is not an email address")),
  teamName: z.string().trim().min(1, "Give the first team a name").max(60),
  keyPrefix: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, "The key prefix is 2 to 10 letters or digits, starting with a letter"),
});

/**
 * Creates the org, its owner and its first team, in place of the sample data if that is what is
 * here. Works exactly once: whoever opens a fresh
 * deployment first owns it, as with most software one hosts oneself, so the dashboard should not
 * be reachable by strangers before this is done.
 */
export async function createFirstOrg(input: z.input<typeof firstOrgSchema>): Promise<{ userId: string }> {
  const data = firstOrgSchema.parse(input);
  return db.transaction(async (tx) => {
    // Two people submitting the form at the same moment must not both become owners.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ambient-work:first-org', 0))`);
    // Only ever the sample: any other org is someone's work.
    await removeSample(tx);
    if ((await tx.$count(org)) > 0) throw new SettingsError("This dashboard has already been set up");
    const [o] = await tx.insert(org).values({ name: data.orgName }).returning();
    const [t] = await tx.insert(team).values({ orgId: o.id, name: data.teamName, keyPrefix: data.keyPrefix, autoStatusRules: DEFAULT_AUTO_STATUS_RULES }).returning();
    const [u] = await tx.insert(user).values({ orgId: o.id, email: data.email, name: data.name, orgRole: "owner", defaultTeamId: t.id }).returning();
    await tx.insert(membership).values({ orgId: o.id, teamId: t.id, userId: u.id, role: "admin" });
    await tx.insert(auditLog).values({ orgId: o.id, actorId: u.id, action: "org.create", target: o.name, details: { team: t.keyPrefix } });
    return { userId: u.id };
  });
}

export interface RepoProposal {
  repo: string;
  sessions: number;
  /** The team most of the work there was done by, if anyone known did it. */
  teamId: string | null;
}

/**
 * Repositories the router has seen work in that no team has yet, each with the team to propose
 * for it: the one whose people did most of that work.
 */
export async function repoProposals(v: Viewer): Promise<{ proposals: RepoProposal[]; unnamed: number }> {
  requireOrgAdmin(v);
  const [seen, mapped] = await Promise.all([
    db
      .select({ repo: session.repo, teamId: sql<string | null>`coalesce(${session.teamId}, ${user.defaultTeamId})` })
      .from(session)
      .leftJoin(user, eq(user.id, session.userId))
      .where(and(eq(session.orgId, v.orgId), sql`${session.repo} is not null`))
      .limit(5000),
    db.select({ repo: teamRepo.repo }).from(teamRepo).where(eq(teamRepo.orgId, v.orgId)),
  ]);
  const taken = new Set(mapped.map((m) => m.repo));
  const byRepo = new Map<string, { sessions: number; votes: Map<string, number> }>();
  let unnamed = 0;
  for (const s of seen) {
    // Until git output names it, a session only knows its directory, which cannot be mapped.
    if (!s.repo!.includes("/")) {
      unnamed++;
      continue;
    }
    if (taken.has(s.repo!)) continue;
    const entry = byRepo.get(s.repo!) ?? { sessions: 0, votes: new Map<string, number>() };
    entry.sessions++;
    if (s.teamId) entry.votes.set(s.teamId, (entry.votes.get(s.teamId) ?? 0) + 1);
    byRepo.set(s.repo!, entry);
  }
  const proposals = [...byRepo].map(([repo, e]) => ({ repo, sessions: e.sessions, teamId: [...e.votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null }));
  return { proposals: proposals.sort((a, b) => b.sessions - a.sessions).slice(0, 50), unnamed };
}
