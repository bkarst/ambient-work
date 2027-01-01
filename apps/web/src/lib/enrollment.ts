// Self-enrollment for plan users (spec § Sign-in and onboarding, Plan sign-ins). Every plan user's
// harness sends the org's one enrollment token; who they are comes from the provider account the
// harness reports. The install command reads that account and the email on it from the harness's
// own sign-in and registers them here, so nobody has to add the person by hand.
import "server-only";
import { timingSafeEqual } from "node:crypto";
import { auditLog, call, membership, org, providerAccount, team, user } from "@ambiently/db";
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { AttributionError, reattribute } from "@ambiently/worker/attribution";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { issueHookToken } from "./hooks";
import { devAuthEnabled } from "./viewer";

/** The token plan users' harnesses send, or null when the deployment has none. Development has a fixed one. */
export function enrollmentToken(): string | null {
  return process.env.AMBIENT_ENROLLMENT_TOKEN || (devAuthEnabled() ? "sk-dev-enroll" : null);
}

/** Where harnesses reach the proxy, as people's machines see it. */
export function routerUrl(): string {
  return (process.env.AMBIENT_ROUTER_URL || "http://localhost:4000").replace(/\/+$/, "");
}

/** Whether a request carries the enrollment token. The comparison takes the same time whatever was sent. */
export function hasEnrollmentToken(request: Request): boolean {
  const expected = enrollmentToken();
  const sent = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!expected || !sent) return false;
  const [a, b] = [Buffer.from(sent), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

export class EnrollError extends Error {
  constructor(message: string, readonly status: 409 | 422 = 422) {
    super(message);
  }
}

const accountSchema = z.object({ provider: z.enum(["anthropic", "openai"]), accountId: z.string().trim().min(4).max(200) });

export const enrollSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email()),
    name: z.string().trim().max(100).optional(),
    accounts: z.array(accountSchema).max(4),
    /** Set when this machine is to capture through hooks: the person gets a hook token for it, named after the machine. */
    hooks: z.object({ machine: z.string().trim().max(100) }).optional(),
  })
  // A machine with only Cursor has no provider account to tie: Cursor signs in to Cursor, and its hook token says whose its sessions are.
  .refine((d) => d.accounts.length > 0 || d.hooks, { message: "Give an account, or ask for a hook token", path: ["accounts"] });

/**
 * Ties the accounts to the person with that email, adding the person if the org does not know
 * them, and gives them whatever those accounts did before anyone knew whose they were.
 * Everything here is taken on the caller's word: holding the token shows they belong to the org,
 * and nothing more.
 */
export async function enroll(input: z.input<typeof enrollSchema>) {
  const data = enrollSchema.parse(input);
  try {
    return await db.transaction(async (tx) => {
      const [o] = await tx.select({ id: org.id }).from(org).orderBy(asc(org.createdAt)).limit(1);
      if (!o) throw new EnrollError("The dashboard has not been set up yet; open it and finish the first-run steps");
      // Real work recorded there would be deleted with the sample.
      if (o.id === SAMPLE_ORG_ID) throw new EnrollError("The dashboard is showing sample data; open it and set up your org first");
      const [first] = await tx.select({ id: team.id, name: team.name }).from(team).where(eq(team.orgId, o.id)).orderBy(asc(team.createdAt)).limit(1);
      if (!first) throw new EnrollError("The org has no team yet; an admin has to create one first");

      let [person] = await tx.select().from(user).where(and(eq(user.orgId, o.id), eq(user.email, data.email)));
      const created = !person;
      if (person?.disabledAt) throw new EnrollError("That person has been disabled in this org", 409);
      if (!person) {
        // Someone new starts in the org's first team: work outside any mapped repository needs a team to land in.
        [person] = await tx.insert(user).values({ orgId: o.id, email: data.email, name: data.name || data.email.split("@")[0], defaultTeamId: first.id }).returning();
        await tx.insert(membership).values({ orgId: o.id, teamId: first.id, userId: person.id, role: "member" });
      }
      const teamId = person.defaultTeamId ?? first.id;
      const totals = { calls: 0, sessions: 0, tasks: 0 };
      for (const account of data.accounts) {
        const done = await reattribute(tx, o.id, { account: { provider: account.provider, id: account.accountId }, litellmUserId: null, keyHash: null }, { userId: person.id, teamId }, "installer");
        totals.calls += done.calls;
        totals.sessions += done.sessions;
        totals.tasks += done.tasks;
      }
      // Returned this once; only its hash is kept.
      const hookToken = data.hooks ? await issueHookToken(tx, o.id, person.id, data.hooks.machine) : undefined;
      await tx.insert(auditLog).values({ orgId: o.id, actorId: person.id, action: created ? "enroll.new" : "enroll", target: person.email, details: { accounts: data.accounts.map((a) => a.provider), hooks: !!data.hooks, ...totals } });
      return { email: person.email, name: person.name, created, ...totals, ...(hookToken ? { hookToken } : {}) };
    });
  } catch (err) {
    if (err instanceof AttributionError) throw new EnrollError(err.message, 409);
    throw err;
  }
}

/** The line a person pastes into a terminal to connect their machine. */
export function installCommand(dashboardUrl: string, opts: { hooksOnly?: boolean } = {}): string | null {
  const token = enrollmentToken();
  return token ? `curl -fsSL ${dashboardUrl.replace(/\/+$/, "")}/install | sh -s -- --token ${token}${opts.hooksOnly ? " --hooks-only" : ""}` : null;
}

/** The accounts tied to a person, with what the router last saw from each. */
export async function connections(userId: string) {
  return db
    .select({
      provider: providerAccount.provider,
      accountId: providerAccount.accountId,
      source: providerAccount.source,
      calls: sql<number>`(select count(*)::int from ${call} where ${call.accountProvider} = ${providerAccount.provider} and ${call.providerAccountId} = ${providerAccount.accountId})`,
      lastCallAt: sql<string | null>`(select max(${call.startedAt}) from ${call} where ${call.accountProvider} = ${providerAccount.provider} and ${call.providerAccountId} = ${providerAccount.accountId})`,
    })
    .from(providerAccount)
    .where(eq(providerAccount.userId, userId))
    .orderBy(asc(providerAccount.provider));
}

/** What the router has seen from an account, for the install command to confirm that it works. */
export async function enrollmentStatus(input: z.input<typeof accountSchema>) {
  const { provider, accountId } = accountSchema.parse(input);
  const [bound] = await db
    .select({ email: user.email })
    .from(providerAccount)
    .innerJoin(user, eq(user.id, providerAccount.userId))
    .where(and(eq(providerAccount.provider, provider), eq(providerAccount.accountId, accountId), isNull(user.disabledAt)));
  const [seen] = await db
    .select({ calls: sql<number>`count(*)::int`, lastCallAt: sql<string | null>`max(${call.startedAt})` })
    .from(call)
    .where(and(eq(call.accountProvider, provider), eq(call.providerAccountId, accountId)));
  return { enrolled: !!bound, email: bound?.email ?? null, calls: seen.calls, lastCallAt: seen.lastCallAt ? new Date(seen.lastCallAt).toISOString() : null };
}
