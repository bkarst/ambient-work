// Personal router keys (spec § Sign-in and onboarding: API-key traffic): a signed-in person creates
// one per machine, the router asks the dashboard whether a key is good, and only the key's person or
// an org admin can revoke it.
import { apiKey, auditLog, call, membership, session, team, user } from "@ambiently/db";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { db, pg } from "@/lib/db";
import { myAgentHealth } from "@/lib/queries";
import { fromRouter, routerKeys, verifyRouterKey } from "@/lib/router-keys";
import { createRouterKey, revokeRouterKey, updatePerson } from "@/lib/settings-mutations";
import { AccessError, type Viewer } from "@/lib/viewer";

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

async function viewerFor(email: string): Promise<Viewer> {
  const [u] = await db.select().from(user).where(eq(user.email, email));
  const teams = await db.select().from(team).where(eq(team.orgId, u.orgId));
  const roles = new Map((await db.select().from(membership).where(eq(membership.userId, u.id))).map((m) => [m.teamId, m.role]));
  return {
    id: u.id, orgId: u.orgId, name: u.name, email: u.email, orgRole: u.orgRole,
    teams: teams.filter((t) => u.orgRole !== null || roles.has(t.id)).map((t) => ({ id: t.id, name: t.name, keyPrefix: t.keyPrefix, role: roles.get(t.id) ?? null, promptVisibility: t.promptVisibility })),
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const asRouter = (key: string) => new Request("http://dash/api/v1/router/verify-key", { method: "POST", headers: { authorization: `Bearer ${key}` } });

describe("personal router keys", () => {
  it("are created for one machine, shown once and kept as the hash LiteLLM records", async () => {
    const lee = await viewerFor("lee@acme.test");
    const key = await createRouterKey(lee, { label: "lee-laptop" });
    expect(key).toMatch(/^awk_[\w-]{43}$/);
    const [row] = await db.select().from(apiKey).where(eq(apiKey.userId, lee.id));
    expect(row).toMatchObject({ keyHash: sha256(key), harnessLabel: "lee-laptop", litellmKeyAlias: `${key.slice(0, 10)}…`, revokedAt: null });
    expect(JSON.stringify(row)).not.toContain(key.slice(10));
    expect((await routerKeys(lee.id)).map((k) => k.label)).toEqual(["lee-laptop"]);
    expect(await db.select({ action: auditLog.action, details: auditLog.details }).from(auditLog)).toEqual([{ action: "router_key.create", details: { machine: "lee-laptop" } }]);
    await expect(createRouterKey(lee, { label: " " })).rejects.toThrow(ZodError);
  });

  it("are vouched for to the router only while they and their person are in good standing", async () => {
    const lee = await viewerFor("lee@acme.test");
    const key = await createRouterKey(lee, { label: "lee-laptop" });
    expect(await verifyRouterKey(key)).toEqual({ userId: lee.id, orgId: lee.orgId });
    expect((await db.select().from(apiKey))[0].lastUsedAt).not.toBeNull();
    expect(await verifyRouterKey("awk_made-up")).toBeNull();
    // The enrollment token and the fixed development keys are not personal keys.
    expect(await verifyRouterKey("sk-dev-lee")).toBeNull();

    await db.update(user).set({ disabledAt: new Date() }).where(eq(user.id, lee.id));
    expect(await verifyRouterKey(key)).toBeNull();
    await db.update(user).set({ disabledAt: null }).where(eq(user.id, lee.id));
    const [row] = await db.select().from(apiKey);
    await revokeRouterKey(lee, row.id);
    expect(await verifyRouterKey(key)).toBeNull();
    expect(await routerKeys(lee.id)).toEqual([]);
  });

  it("are asked about by the router alone, which proves itself with the system key", () => {
    expect(fromRouter(asRouter("sk-dev-system"))).toBe(true);
    expect(fromRouter(asRouter("sk-dev-enroll"))).toBe(false);
    expect(fromRouter(new Request("http://dash/api/v1/router/verify-key", { method: "POST" }))).toBe(false);
  });

  it("can be revoked by their person or an org admin, and nobody else", async () => {
    const lee = await viewerFor("lee@acme.test");
    await createRouterKey(lee, { label: "lee-laptop" });
    const [row] = await db.select().from(apiKey);
    await expect(revokeRouterKey(await viewerFor("sam@acme.test"), row.id)).rejects.toThrow(AccessError);
    await revokeRouterKey(await viewerFor("dana@acme.test"), row.id);
    expect((await db.select().from(apiKey))[0].revokedAt).not.toBeNull();
    await expect(revokeRouterKey(lee, row.id)).rejects.toThrow(AccessError);
  });

  it("all stop working when their person is disabled, and a key an admin mapped is left alone", async () => {
    const [dana, lee] = await Promise.all([viewerFor("dana@acme.test"), viewerFor("lee@acme.test")]);
    const key = await createRouterKey(lee, { label: "lee-laptop" });
    const [own] = await db.select().from(apiKey);
    await db.insert(apiKey).values({ orgId: lee.orgId, userId: lee.id, teamId: own.teamId, litellmKeyAlias: "ci-runner", keyHash: "hash-ci" });
    await updatePerson(dana, lee.id, { name: lee.name, litellmUserId: "user-lee", orgRole: null, disabled: true });
    expect(await verifyRouterKey(key)).toBeNull();
    const rows = await db.select({ alias: apiKey.litellmKeyAlias, revoked: sql<boolean>`${apiKey.revokedAt} is not null` }).from(apiKey);
    expect(rows.sort((a, b) => a.alias.localeCompare(b.alias))).toEqual([{ alias: `${key.slice(0, 10)}…`, revoked: true }, { alias: "ci-runner", revoked: false }]);
  });
});

describe("the Setup page's view of a person's agents", () => {
  it("lists the releases they ran and counts OpenCode requests over Chat Completions this week", async () => {
    const lee = await viewerFor("lee@acme.test");
    const at = new Date();
    const [s] = await db.insert(session).values({ orgId: lee.orgId, userId: lee.id, harness: "opencode", externalSessionId: "ses_1", harnessVersion: "1.18.35", firstCallAt: at, lastCallAt: at }).returning();
    await db.insert(session).values({ orgId: lee.orgId, userId: lee.id, harness: "claude_code", externalSessionId: "cc_1", harnessVersion: "2.1.300", firstCallAt: at, lastCallAt: at });
    const base = { orgId: lee.orgId, sessionId: s.id, userId: lee.id, status: "success" as const, startedAt: at };
    await db.insert(call).values([
      { ...base, litellmCallId: "c1", route: "/v1/chat/completions" },
      { ...base, litellmCallId: "c2", route: "/v1/chat/completions" },
      { ...base, litellmCallId: "c3", route: "/v1/responses" },
    ]);
    const health = await myAgentHealth(lee);
    expect(health.openCodeChatCalls).toBe(2);
    expect(health.versions.map((v) => `${v.harness}@${v.version}`).sort()).toEqual(["claude_code@2.1.300", "opencode@1.18.35"]);
    // Someone else's traffic is not theirs to see.
    expect((await myAgentHealth(await viewerFor("sam@acme.test"))).versions).toEqual([]);
    expect(await db.$count(call, and(eq(call.userId, lee.id)))).toBe(3);
  });
});
