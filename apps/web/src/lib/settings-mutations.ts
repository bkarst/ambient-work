// Write side of Settings. Each mutation checks the viewer's rights and writes the audit log
// (spec § Orgs, teams and access control: membership and role changes, privacy changes).
import "server-only";
import { auditLog, membership, team, teamRepo, user, DEFAULT_AUTO_STATUS_RULES, type OrgRole, type Tx } from "@ambient/db";
import { AttributionError, reattribute, type UnknownIdentity } from "@ambient/worker/attribution";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { adminTeam, requireOrgAdmin } from "./settings-queries";
import { AccessError, isOrgAdmin, isTeamAdmin, type Viewer } from "./viewer";

/** A request that cannot be carried out as asked; the message is shown beside the form. */
export class SettingsError extends Error {}

const audit = (tx: Tx, v: Viewer, action: string, target: string, details?: Record<string, unknown>) =>
  tx.insert(auditLog).values({ orgId: v.orgId, actorId: v.id, action, target, details });

/** Postgres reports a broken unique constraint as 23505, which the driver's error carries as its cause. */
function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: string } | null)?.code;
  return code(err) === "23505" || code((err as { cause?: unknown } | null)?.cause) === "23505";
}

const optionalText = z.string().trim().max(200).transform((v) => v || null);

function patterns(label: string) {
  return z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .superRefine((list, ctx) => {
      for (const p of list) {
        try {
          new RegExp(p);
        } catch {
          ctx.addIssue({ code: "custom", message: `${label}: "${p}" is not a valid pattern` });
        }
      }
    });
}

// -- teams --------------------------------------------------------------------------------------

export const teamCreateSchema = z.object({
  name: z.string().trim().min(1, "Give the team a name").max(60),
  keyPrefix: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, "The key prefix is 2 to 10 letters or digits, starting with a letter"),
  litellmTeamId: optionalText,
});

export async function createTeam(v: Viewer, input: z.input<typeof teamCreateSchema>): Promise<string> {
  requireOrgAdmin(v);
  const data = teamCreateSchema.parse(input);
  try {
    return await db.transaction(async (tx) => {
      const [t] = await tx.insert(team).values({ orgId: v.orgId, ...data, autoStatusRules: DEFAULT_AUTO_STATUS_RULES }).returning();
      await audit(tx, v, "team.create", t.keyPrefix, { name: t.name });
      return t.keyPrefix;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new SettingsError("Another team already uses that key prefix or LiteLLM team ID");
    throw err;
  }
}

export const teamUpdateSchema = z.object({
  name: z.string().trim().min(1, "Give the team a name").max(60),
  litellmTeamId: optionalText,
  promptVisibility: z.enum(["summaries", "owner", "team"]),
  completedOn: z.enum(["pr_opened", "pr_merged"]),
  partialTestsReachTested: z.boolean(),
  testCommands: patterns("Test commands"),
  deployCommands: patterns("Deploy commands"),
});

export async function updateTeam(v: Viewer, teamId: string, input: z.input<typeof teamUpdateSchema>): Promise<void> {
  const before = await adminTeam(v, teamId);
  const { name, litellmTeamId, promptVisibility, ...rules } = teamUpdateSchema.parse(input);
  try {
    await db.transaction(async (tx) => {
      const autoStatusRules = { ...before.autoStatusRules, ...rules };
      await tx.update(team).set({ name, litellmTeamId, promptVisibility, autoStatusRules }).where(eq(team.id, before.id));
      const changed = Object.keys(rules).filter((k) => JSON.stringify(before.autoStatusRules[k as keyof typeof rules]) !== JSON.stringify(rules[k as keyof typeof rules]));
      if (name !== before.name) changed.push("name");
      if (litellmTeamId !== before.litellmTeamId) changed.push("litellmTeamId");
      if (changed.length) await audit(tx, v, "team.update", before.keyPrefix, { changed });
      // Who can read prompts is a privacy setting, and gets a line of its own.
      if (promptVisibility !== before.promptVisibility) await audit(tx, v, "team.prompt_visibility", before.keyPrefix, { from: before.promptVisibility, to: promptVisibility });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new SettingsError("Another team already uses that LiteLLM team ID");
    throw err;
  }
}

const repoSchema = z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/, "Write the repository as owner/name");

export async function addRepo(v: Viewer, teamId: string, repo: string): Promise<void> {
  const t = await adminTeam(v, teamId);
  const name = repoSchema.parse(repo);
  await db.transaction(async (tx) => {
    const [taken] = await tx.select({ team: team.name, teamId: team.id }).from(teamRepo).innerJoin(team, eq(team.id, teamRepo.teamId)).where(and(eq(teamRepo.orgId, v.orgId), eq(teamRepo.repo, name)));
    if (taken) throw new SettingsError(taken.teamId === t.id ? "That repository is already mapped to this team" : `That repository is mapped to ${taken.team}`);
    await tx.insert(teamRepo).values({ orgId: v.orgId, teamId: t.id, repo: name });
    await audit(tx, v, "team.repo.add", t.keyPrefix, { repo: name });
  });
}

export async function removeRepo(v: Viewer, teamId: string, repo: string): Promise<void> {
  const t = await adminTeam(v, teamId);
  await db.transaction(async (tx) => {
    const gone = await tx.delete(teamRepo).where(and(eq(teamRepo.teamId, t.id), eq(teamRepo.repo, repo))).returning();
    if (gone.length) await audit(tx, v, "team.repo.remove", t.keyPrefix, { repo });
  });
}

// -- members ------------------------------------------------------------------------------------

const memberSchema = z.object({ userId: z.uuid("Choose a person"), role: z.enum(["admin", "member", "viewer"]) });

/** Adds a person to the team, or changes the role of one already in it. */
export async function setMember(v: Viewer, teamId: string, input: z.input<typeof memberSchema>): Promise<void> {
  const t = await adminTeam(v, teamId);
  const { userId, role } = memberSchema.parse(input);
  await db.transaction(async (tx) => {
    const [u] = await tx.select({ id: user.id, email: user.email }).from(user).where(and(eq(user.orgId, v.orgId), eq(user.id, userId)));
    if (!u) throw new AccessError("Person not found", 404);
    const [before] = await tx.select({ role: membership.role }).from(membership).where(and(eq(membership.teamId, t.id), eq(membership.userId, userId)));
    if (before?.role === role) return;
    await tx.insert(membership).values({ orgId: v.orgId, teamId: t.id, userId, role }).onConflictDoUpdate({ target: [membership.userId, membership.teamId], set: { role } });
    // Someone with no default team gets this one: it is where their work outside mapped repositories goes.
    await tx.update(user).set({ defaultTeamId: t.id }).where(and(eq(user.id, userId), sql`${user.defaultTeamId} is null`));
    await audit(tx, v, before ? "team.member.role" : "team.member.add", t.keyPrefix, { person: u.email, role, ...(before ? { from: before.role } : {}) });
  });
}

export async function removeMember(v: Viewer, teamId: string, userId: string): Promise<void> {
  const t = await adminTeam(v, teamId);
  // A team admin who removes themselves could not undo it; an org admin still can.
  if (userId === v.id && !isOrgAdmin(v)) throw new SettingsError("You cannot remove yourself from a team you administer");
  await db.transaction(async (tx) => {
    const gone = await tx.delete(membership).where(and(eq(membership.teamId, t.id), eq(membership.userId, userId))).returning();
    if (!gone.length) return;
    const [u] = await tx.select({ email: user.email }).from(user).where(eq(user.id, userId));
    await audit(tx, v, "team.member.remove", t.keyPrefix, { person: u?.email });
  });
}

// -- people -------------------------------------------------------------------------------------

export const personCreateSchema = z.object({
  name: z.string().trim().min(1, "Give the person a name").max(100),
  email: z.string().trim().toLowerCase().pipe(z.email("That is not an email address")),
  litellmUserId: optionalText,
  defaultTeamId: z.uuid().nullable(),
});

export async function createPerson(v: Viewer, input: z.input<typeof personCreateSchema>): Promise<void> {
  requireOrgAdmin(v);
  const data = personCreateSchema.parse(input);
  try {
    await db.transaction(async (tx) => {
      const [u] = await tx.insert(user).values({ orgId: v.orgId, ...data }).returning();
      if (data.defaultTeamId) await tx.insert(membership).values({ orgId: v.orgId, teamId: data.defaultTeamId, userId: u.id, role: "member" });
      await audit(tx, v, "person.create", u.email);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new SettingsError("Someone in the org already has that email or LiteLLM user ID");
    throw err;
  }
}

export const personUpdateSchema = z.object({
  name: z.string().trim().min(1, "Give the person a name").max(100),
  litellmUserId: optionalText,
  orgRole: z.enum(["owner", "admin", "viewer"]).nullable(),
  disabled: z.boolean(),
});

export async function updatePerson(v: Viewer, userId: string, input: z.input<typeof personUpdateSchema>): Promise<void> {
  requireOrgAdmin(v);
  const data = personUpdateSchema.parse(input);
  try {
    await db.transaction(async (tx) => {
      const [before] = await tx.select().from(user).where(and(eq(user.orgId, v.orgId), eq(user.id, userId))).for("update");
      if (!before) throw new AccessError("Person not found", 404);
      const roleChanged = data.orgRole !== before.orgRole;
      // Only an owner hands out or takes away ownership, and nobody locks themselves out.
      if (roleChanged && (data.orgRole === "owner" || before.orgRole === "owner") && v.orgRole !== "owner") throw new SettingsError("Only an org owner can change who is an owner");
      if (userId === v.id && (data.disabled || (roleChanged && !isAdminRole(data.orgRole)))) throw new SettingsError("You cannot remove your own admin access");
      if (before.orgRole === "owner" && (data.disabled || data.orgRole !== "owner")) {
        const [{ owners }] = await tx.select({ owners: sql<number>`count(*)::int` }).from(user).where(and(eq(user.orgId, v.orgId), eq(user.orgRole, "owner"), sql`${user.disabledAt} is null`));
        if (owners <= 1) throw new SettingsError("The org needs at least one owner");
      }
      const wasDisabled = before.disabledAt !== null;
      await tx
        .update(user)
        .set({ name: data.name, litellmUserId: data.litellmUserId, orgRole: data.orgRole, disabledAt: data.disabled ? (before.disabledAt ?? new Date()) : null })
        .where(eq(user.id, userId));
      if (roleChanged) await audit(tx, v, "person.org_role", before.email, { from: before.orgRole, to: data.orgRole });
      if (data.disabled !== wasDisabled) await audit(tx, v, data.disabled ? "person.disable" : "person.enable", before.email);
      if (data.litellmUserId !== before.litellmUserId) await audit(tx, v, "person.litellm_user", before.email, { to: data.litellmUserId });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new SettingsError("Someone in the org already has that LiteLLM user ID");
    throw err;
  }
}

const isAdminRole = (role: OrgRole | null) => role === "owner" || role === "admin";

// -- the Unattributed queue ---------------------------------------------------------------------

const attributeSchema = z.object({
  account: z.object({ provider: z.enum(["anthropic", "openai"]), id: z.string().min(1) }).nullable().optional(),
  litellmUserId: z.string().nullable(),
  keyHash: z.string().nullable(),
  userId: z.uuid("Choose a person"),
  teamId: z.uuid("Choose a team"),
});

/** Says whose an unknown identity's activity is. Past calls, sessions and tasks become that person's. */
export async function attribute(v: Viewer, input: z.input<typeof attributeSchema>): Promise<string> {
  const { userId, teamId, ...who } = attributeSchema.parse(input);
  if (!isTeamAdmin(v, teamId) || !v.teams.some((t) => t.id === teamId)) throw new AccessError("Team not found", 404);
  try {
    return await db.transaction(async (tx) => {
      const [m] = await tx.select().from(membership).where(and(eq(membership.teamId, teamId), eq(membership.userId, userId)));
      if (!m) throw new SettingsError("That person is not in the team; add them to it first");
      const [u] = await tx.select({ email: user.email }).from(user).where(eq(user.id, userId));
      const done = await reattribute(tx, v.orgId, who as UnknownIdentity, { userId, teamId });
      await audit(tx, v, "attribution.map", u.email, { ...who, ...done });
      return `${done.calls} calls and ${done.sessions} sessions are now ${u.email}'s`;
    });
  } catch (err) {
    if (err instanceof AttributionError) throw new SettingsError(err.message);
    throw err;
  }
}
