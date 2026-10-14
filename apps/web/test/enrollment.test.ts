// Self-enrollment of plan users through the install command.
import { auditLog, call, membership, providerAccount, session, task, team, user } from "@ambiently/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { db, pg } from "@/lib/db";
import { enroll, enrollmentStatus, EnrollError, hasEnrollmentToken } from "@/lib/enrollment";
import { unattributedGroups } from "@/lib/settings-queries";
import type { Viewer } from "@/lib/viewer";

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

const ACCOUNT = "1a2b3c4d-0000-4000-8000-00000000abcd";

/** Two calls a plan user's harness made on the enrollment token before anyone knew whose account it was. */
async function waitingCalls() {
  const [o] = await db.select().from(team).limit(1);
  const [s] = await db.insert(session).values({ orgId: o.orgId, harness: "claude_code", externalSessionId: "s-plan", repo: "side-project", firstCallAt: new Date(), lastCallAt: new Date() }).returning();
  const base = { orgId: o.orgId, sessionId: s.id, status: "success" as const, estimatedCost: 0.1, startedAt: new Date(), litellmUserId: "ambient-work-enrollment", keyHash: "hash-enroll", accountProvider: "anthropic" as const, providerAccountId: ACCOUNT };
  await db.insert(call).values([{ ...base, litellmCallId: "p-1" }, { ...base, litellmCallId: "p-2" }]);
  return o.orgId;
}

describe("the install command's enrollment", () => {
  it("adds someone the org does not know, ties their accounts to them and gives them what the accounts already did", async () => {
    await waitingCalls();
    expect(await enrollmentStatus({ provider: "anthropic", accountId: ACCOUNT })).toMatchObject({ enrolled: false, email: null, calls: 2 });

    const done = await enroll({ email: " Noor@Acme.test", name: "Noor Haddad", accounts: [{ provider: "anthropic", accountId: ACCOUNT }, { provider: "openai", accountId: "acct-chatgpt-1" }] });
    expect(done).toEqual({ email: "noor@acme.test", name: "Noor Haddad", created: true, calls: 2, sessions: 1, tasks: 0 });
    const [noor] = await db.select().from(user).where(eq(user.email, "noor@acme.test"));
    // New people start in the org's first team, as a member with no org role.
    const [first] = await db.select().from(team).orderBy(team.createdAt).limit(1);
    expect(noor).toMatchObject({ orgRole: null, defaultTeamId: first.id });
    expect(await db.select().from(membership).where(eq(membership.userId, noor.id))).toMatchObject([{ teamId: first.id, role: "member" }]);
    expect((await db.select().from(providerAccount).where(eq(providerAccount.userId, noor.id))).map((a) => [a.provider, a.source]).sort()).toEqual([["anthropic", "installer"], ["openai", "installer"]]);
    expect((await db.select().from(call)).every((c) => c.userId === noor.id)).toBe(true);
    expect(await enrollmentStatus({ provider: "anthropic", accountId: ACCOUNT })).toMatchObject({ enrolled: true, email: "noor@acme.test", calls: 2 });
    expect((await db.select().from(auditLog)).map((a) => a.action)).toEqual(["enroll.new"]);

    // Running the command again changes nothing.
    expect(await enroll({ email: "noor@acme.test", accounts: [{ provider: "anthropic", accountId: ACCOUNT }] })).toMatchObject({ created: false, calls: 0 });
    expect(await db.$count(providerAccount)).toBe(2);
  });

  it("ties accounts to a person the org already has, without changing their teams", async () => {
    const [lee] = await db.select().from(user).where(eq(user.email, "lee@acme.test"));
    const before = await db.select().from(membership).where(eq(membership.userId, lee.id));
    expect(await enroll({ email: "lee@acme.test", accounts: [{ provider: "openai", accountId: "acct-lee" }] })).toMatchObject({ created: false, name: "Lee Tanaka" });
    expect(await db.select().from(membership).where(eq(membership.userId, lee.id))).toEqual(before);
  });

  it("refuses an account that is someone else's, a disabled person, and a malformed request", async () => {
    await enroll({ email: "lee@acme.test", accounts: [{ provider: "openai", accountId: "acct-lee" }] });
    await expect(enroll({ email: "sam@acme.test", accounts: [{ provider: "openai", accountId: "acct-lee" }] })).rejects.toMatchObject({ status: 409 });
    await db.update(user).set({ disabledAt: new Date() }).where(eq(user.email, "sam@acme.test"));
    await expect(enroll({ email: "sam@acme.test", accounts: [{ provider: "openai", accountId: "acct-sam" }] })).rejects.toThrow(EnrollError);
    await expect(enroll({ email: "not-an-email", accounts: [{ provider: "openai", accountId: "acct-x1" }] })).rejects.toThrow(ZodError);
    await expect(enroll({ email: "x@acme.test", accounts: [] })).rejects.toThrow(ZodError);
    expect(await db.$count(task)).toBe(2);
  });

  it("shows unknown accounts apart in the Unattributed queue, though they share one key", async () => {
    const orgId = await waitingCalls();
    await db.insert(call).values({ orgId, litellmCallId: "p-3", status: "success", estimatedCost: 0.2, startedAt: new Date(), litellmUserId: "ambient-work-enrollment", keyHash: "hash-enroll", accountProvider: "openai", providerAccountId: "acct-other" });
    await db.insert(call).values({ orgId, litellmCallId: "p-4", status: "success", estimatedCost: 0.3, startedAt: new Date(), litellmUserId: "ambient-work-enrollment", keyHash: "hash-enroll" });
    const [dana] = await db.select().from(user).where(eq(user.email, "dana@acme.test"));
    const teams = await db.select().from(team);
    const viewer: Viewer = { id: dana.id, orgId, name: dana.name, email: dana.email, orgRole: "admin", teams: teams.map((t) => ({ id: t.id, name: t.name, keyPrefix: t.keyPrefix, role: null, promptVisibility: t.promptVisibility })) };
    const { groups } = await unattributedGroups(viewer);
    expect(groups.map((g) => [g.account?.provider ?? null, g.calls, g.mappable]).sort()).toEqual([["anthropic", 2, true], ["openai", 1, true], [null, 1, false]].sort());
  });
});

describe("the enrollment token", () => {
  const request = (authorization?: string) => new Request("http://localhost/api/v1/enroll", { headers: authorization ? { authorization } : {} });

  it("is required, and compared whole", () => {
    process.env.AMBIENT_ENROLLMENT_TOKEN = "enroll-secret-token";
    expect(hasEnrollmentToken(request("Bearer enroll-secret-token"))).toBe(true);
    expect(hasEnrollmentToken(request("Bearer enroll-secret-toke"))).toBe(false);
    expect(hasEnrollmentToken(request("Bearer enroll-secret-token-and-more"))).toBe(false);
    expect(hasEnrollmentToken(request("enroll-secret-token"))).toBe(false);
    expect(hasEnrollmentToken(request())).toBe(false);
    delete process.env.AMBIENT_ENROLLMENT_TOKEN;
  });
});
