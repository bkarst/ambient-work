// Settings: who may change what (spec § Orgs, teams and access control), and that each change is
// written to the audit log. Runs against the same local Postgres database as the worker's tests.
import { auditLog, call, membership, org, session, task, team, teamRepo, user } from "@ambiently/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { db, pg } from "@/lib/db";
import { addRepo, attribute, createPerson, createTeam, removeMember, removeRepo, setMember, SettingsError, updatePerson, updateTeam } from "@/lib/settings-mutations";
import { auditEntries, people, settingsTeams, teamSettings, unattributedGroups } from "@/lib/settings-queries";
import { AccessError, seesSettings, type Viewer } from "@/lib/viewer";

/** The viewer a seeded person would be, built the way lib/viewer.ts builds it. */
async function viewerFor(email: string): Promise<Viewer> {
  const [u] = await db.select().from(user).where(eq(user.email, email));
  const teams = await db.select().from(team).where(eq(team.orgId, u.orgId));
  const roles = new Map((await db.select().from(membership).where(eq(membership.userId, u.id))).map((m) => [m.teamId, m.role]));
  return {
    id: u.id, orgId: u.orgId, name: u.name, email: u.email, orgRole: u.orgRole,
    teams: teams.filter((t) => u.orgRole !== null || roles.has(t.id)).map((t) => ({ id: t.id, name: t.name, keyPrefix: t.keyPrefix, role: roles.get(t.id) ?? null, promptVisibility: t.promptVisibility })),
  };
}

const teamId = async (prefix: string) => (await db.select().from(team).where(eq(team.keyPrefix, prefix)))[0].id;
const actions = async () => (await db.select({ action: auditLog.action }).from(auditLog).orderBy(auditLog.at, auditLog.id)).map((a) => a.action);
const rules = { name: "Payments", litellmTeamId: "team-payments", promptVisibility: "summaries" as const, completedOn: "pr_opened" as const, partialTestsReachTested: false, testCommands: [], deployCommands: [] };

beforeAll(async () => {
  await runMigrations(process.env.AMBIENT_DATABASE_URL);
});
beforeEach(async () => {
  await db.execute(sql`truncate org cascade`);
  await seed(db);
});
afterAll(async () => {
  await pg.end();
});

describe("who sees Settings", () => {
  it("is admins only, and a team admin only for their own team", async () => {
    const [dana, lee, sam] = await Promise.all(["dana@acme.test", "lee@acme.test", "sam@acme.test"].map(viewerFor));
    expect([dana, lee, sam].map(seesSettings)).toEqual([true, false, false]);
    expect((await settingsTeams(dana)).map((t) => t.keyPrefix)).toEqual(["PAY", "WEB"]);
    expect(await settingsTeams(sam)).toEqual([]);
    // To a member the page is not there, whether or not the team exists.
    await expect(teamSettings(sam, "WEB")).rejects.toMatchObject({ status: 404 });
    await expect(teamSettings(sam, "NOPE")).rejects.toMatchObject({ status: 404 });
    await expect(people(sam)).rejects.toThrow(AccessError);
    await expect(auditEntries(lee)).rejects.toThrow(AccessError);
    await expect(unattributedGroups(sam)).rejects.toThrow(AccessError);

    await setMember(dana, await teamId("PAY"), { userId: lee.id, role: "admin" });
    const leeNow = await viewerFor("lee@acme.test");
    expect(seesSettings(leeNow)).toBe(true);
    expect((await settingsTeams(leeNow)).map((t) => t.keyPrefix)).toEqual(["PAY"]);
    await expect(teamSettings(leeNow, "WEB")).rejects.toMatchObject({ status: 404 });
    await expect(updateTeam(leeNow, await teamId("WEB"), rules)).rejects.toMatchObject({ status: 404 });
    await expect(createTeam(leeNow, { name: "Data", keyPrefix: "DAT", litellmTeamId: "" })).rejects.toThrow(AccessError);
    await expect(createPerson(leeNow, { name: "X", email: "x@acme.test", litellmUserId: "", defaultTeamId: null })).rejects.toThrow(AccessError);
    // Within their team they may change the rules.
    await updateTeam(leeNow, await teamId("PAY"), { ...rules, completedOn: "pr_merged" });
    expect((await teamSettings(leeNow, "pay")).rules.completedOn).toBe("pr_merged");
  });
});

describe("teams", () => {
  it("creates a team, and refuses a prefix that is taken or malformed", async () => {
    const dana = await viewerFor("dana@acme.test");
    expect(await createTeam(dana, { name: "Data platform", keyPrefix: "dat", litellmTeamId: "" })).toBe("DAT");
    await expect(createTeam(dana, { name: "Other", keyPrefix: "DAT", litellmTeamId: "" })).rejects.toThrow(SettingsError);
    await expect(createTeam(dana, { name: "Other", keyPrefix: "1X", litellmTeamId: "" })).rejects.toThrow(ZodError);
    expect(await actions()).toEqual(["team.create"]);
  });

  it("changes a team's rules, checks its patterns, and logs a change to who reads prompts on its own line", async () => {
    const dana = await viewerFor("dana@acme.test");
    const pay = await teamId("PAY");
    await expect(updateTeam(dana, pay, { ...rules, testCommands: ["^make check("] })).rejects.toThrow(ZodError);
    await updateTeam(dana, pay, { ...rules, promptVisibility: "team", partialTestsReachTested: true, testCommands: ["^make check\\b"], deployCommands: ["^\\./ship prod"] });
    const [row] = await db.select().from(team).where(eq(team.id, pay));
    expect(row).toMatchObject({ promptVisibility: "team", autoStatusRules: { completedOn: "pr_opened", partialTestsReachTested: true, testCommands: ["^make check\\b"], deployCommands: ["^\\./ship prod"], resumeOnExternalSignal: false } });
    // Both lines are written in one transaction, at the same instant, so their order is not fixed.
    expect((await actions()).sort()).toEqual(["team.prompt_visibility", "team.update"]);
    // Saving the same values again records nothing.
    await updateTeam(dana, pay, { ...rules, promptVisibility: "team", partialTestsReachTested: true, testCommands: ["^make check\\b"], deployCommands: ["^\\./ship prod"] });
    expect(await actions()).toHaveLength(2);
  });

  it("maps a repository to one team only", async () => {
    const dana = await viewerFor("dana@acme.test");
    const [pay, web] = [await teamId("PAY"), await teamId("WEB")];
    await addRepo(dana, pay, "acme/ledger");
    await expect(addRepo(dana, web, "acme/ledger")).rejects.toThrow(/mapped to Payments/);
    await expect(addRepo(dana, pay, "acme/ledger")).rejects.toThrow(/already mapped to this team/);
    await expect(addRepo(dana, pay, "ledger")).rejects.toThrow(ZodError);
    await removeRepo(dana, pay, "acme/ledger");
    expect((await db.select().from(teamRepo).where(eq(teamRepo.teamId, pay))).map((r) => r.repo)).toEqual(["acme/payments-api"]);
    expect(await actions()).toEqual(["team.repo.add", "team.repo.remove"]);
  });

  it("adds, re-roles and removes members", async () => {
    const dana = await viewerFor("dana@acme.test");
    const sam = await viewerFor("sam@acme.test");
    const pay = await teamId("PAY");
    await setMember(dana, pay, { userId: sam.id, role: "viewer" });
    await setMember(dana, pay, { userId: sam.id, role: "member" });
    await setMember(dana, pay, { userId: sam.id, role: "member" });
    expect((await teamSettings(dana, "PAY")).members.find((m) => m.userId === sam.id)?.role).toBe("member");
    await removeMember(dana, pay, sam.id);
    expect((await teamSettings(dana, "PAY")).candidates.map((c) => c.id)).toContain(sam.id);
    expect(await actions()).toEqual(["team.member.add", "team.member.role", "team.member.remove"]);
    await expect(setMember(dana, pay, { userId: "not-a-uuid", role: "member" })).rejects.toThrow(ZodError);
  });
});

describe("people", () => {
  it("adds a person and keeps emails and LiteLLM users unique", async () => {
    const dana = await viewerFor("dana@acme.test");
    await createPerson(dana, { name: "Noor Haddad", email: " Noor@Acme.test ", litellmUserId: "user-noor", defaultTeamId: await teamId("WEB") });
    const list = (await people(dana)).people;
    expect(list.find((p) => p.email === "noor@acme.test")).toMatchObject({ litellmUserId: "user-noor", teams: ["WEB member"], disabled: false });
    await expect(createPerson(dana, { name: "N", email: "noor@acme.test", litellmUserId: "", defaultTeamId: null })).rejects.toThrow(SettingsError);
    await expect(createPerson(dana, { name: "N", email: "n2@acme.test", litellmUserId: "user-dana", defaultTeamId: null })).rejects.toThrow(SettingsError);
    await expect(createPerson(dana, { name: "N", email: "not an email", litellmUserId: "", defaultTeamId: null })).rejects.toThrow(ZodError);
  });

  it("guards org roles: nobody removes their own access, and the last owner stays", async () => {
    const dana = await viewerFor("dana@acme.test");
    const lee = await viewerFor("lee@acme.test");
    const base = { name: "Lee Tanaka", litellmUserId: "user-lee", disabled: false };
    await expect(updatePerson(dana, dana.id, { name: dana.name, litellmUserId: "user-dana", orgRole: null, disabled: false })).rejects.toThrow(/your own admin access/);
    await expect(updatePerson(dana, dana.id, { name: dana.name, litellmUserId: "user-dana", orgRole: "admin", disabled: true })).rejects.toThrow(/your own admin access/);
    // An admin cannot make an owner.
    await expect(updatePerson(dana, lee.id, { ...base, orgRole: "owner" })).rejects.toThrow(/Only an org owner/);
    await updatePerson(dana, lee.id, { ...base, orgRole: "viewer" });
    await updatePerson(dana, lee.id, { ...base, orgRole: "viewer", disabled: true });
    expect(await actions()).toEqual(["person.org_role", "person.disable"]);

    await db.update(user).set({ orgRole: "owner" }).where(eq(user.id, dana.id));
    const owner = await viewerFor("dana@acme.test");
    await db.update(user).set({ orgRole: "owner", disabledAt: null }).where(eq(user.id, lee.id));
    await updatePerson(owner, lee.id, { ...base, orgRole: "admin" });
    await expect(updatePerson(owner, owner.id, { name: owner.name, litellmUserId: "user-dana", orgRole: "admin", disabled: false })).rejects.toThrow(/at least one owner/);
  });
});

describe("the Unattributed queue", () => {
  const unknownCall = (orgId: string, over: Partial<typeof call.$inferInsert>) => ({
    orgId, litellmCallId: `c-${Math.random()}`, status: "success" as const, estimatedCost: 0.25, startedAt: new Date(), keyHash: "hash-ci", ...over,
  });

  it("shows activity with no person to the admins of its team, and gives it to whoever it is mapped to", async () => {
    const dana = await viewerFor("dana@acme.test");
    const lee = await viewerFor("lee@acme.test");
    const [pay, web] = [await teamId("PAY"), await teamId("WEB")];
    const [s] = await db.insert(session).values({ orgId: dana.orgId, harness: "claude_code", externalSessionId: "s-1", repo: "ci-job", firstCallAt: new Date(), lastCallAt: new Date() }).returning();
    await db.insert(call).values([
      unknownCall(dana.orgId, { sessionId: s.id }),
      unknownCall(dana.orgId, { sessionId: s.id }),
      unknownCall(dana.orgId, { litellmUserId: "user-ghost", keyHash: "hash-ghost", teamId: web }),
      // The product's own calls have no person either, and are not in the queue.
      unknownCall(dana.orgId, { overhead: "summarizer", keyHash: "hash-system" }),
    ]);

    const all = await unattributedGroups(dana);
    expect(all.groups.map((g) => [g.litellmUserId, g.keyHash, g.teamName, g.calls, g.cost])).toEqual(
      expect.arrayContaining([[null, "hash-ci", null, 2, 0.5], ["user-ghost", "hash-ghost", "Web", 1, 0.25]]),
    );
    expect(all.groups).toHaveLength(2);

    // A PAY admin sees neither: one group is on no team, the other on a team that is not theirs.
    await setMember(dana, pay, { userId: lee.id, role: "admin" });
    const leeNow = await viewerFor("lee@acme.test");
    expect((await unattributedGroups(leeNow)).groups).toEqual([]);
    await expect(attribute(leeNow, { litellmUserId: "user-ghost", keyHash: "hash-ghost", userId: lee.id, teamId: web })).rejects.toMatchObject({ status: 404 });

    // The person has to be in the team the work goes to.
    await expect(attribute(dana, { litellmUserId: null, keyHash: "hash-ci", userId: lee.id, teamId: web })).rejects.toThrow(/not in the team/);
    const message = await attribute(dana, { litellmUserId: null, keyHash: "hash-ci", userId: lee.id, teamId: pay });
    expect(message).toBe("2 calls and 1 sessions are now lee@acme.test's");
    expect((await unattributedGroups(dana)).groups.map((g) => g.keyHash)).toEqual(["hash-ghost"]);
    expect((await db.select().from(session))[0]).toMatchObject({ userId: lee.id, teamId: pay });
    expect((await db.select().from(auditLog)).map((a) => a.action)).toContain("attribution.map");
    // Nothing here touched the planned cards or the org.
    expect(await db.$count(task)).toBe(2);
    expect(await db.$count(org)).toBe(1);
  });
});
