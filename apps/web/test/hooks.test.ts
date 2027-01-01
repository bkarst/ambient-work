// Hook capture for sessions the router never sees (spec § Sign-in and onboarding, Hook
// authentication): the install command gets a per-person hook token, and events sent with it are
// masked and kept for the worker, under that person's name and nobody else's.
import { auditLog, hookEvent, hookToken, user } from "@ambiently/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { POST as enrollRoute } from "@/app/api/v1/enroll/route";
import { POST as hooksRoute } from "@/app/api/v1/hooks/route";
import { POST as deliveryRoute } from "@/app/api/v1/integrations/[connection]/route";
import { GET as installRoute } from "@/app/install/route";
import { db, pg } from "@/lib/db";
import { enroll } from "@/lib/enrollment";
import { hookSender, hookTokens, ingestHookEvents } from "@/lib/hooks";
import { revokeHookToken, updatePerson } from "@/lib/settings-mutations";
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

const ACCOUNT = "1a2b3c4d-0000-4000-8000-00000000abcd";
const PLANTED = `gh${"p_"}A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8`;

const withToken = (token: string) => new Request("http://dash/api/v1/hooks", { method: "POST", headers: { authorization: `Bearer ${token}` } });

/** A seeded person as a viewer, with the roles the seed gives them. */
async function viewer(email: string): Promise<Viewer> {
  const [u] = await db.select().from(user).where(eq(user.email, email));
  return { id: u.id, orgId: u.orgId, name: u.name, email: u.email, orgRole: u.orgRole, teams: [] };
}

/** What the install command does with --hooks-only: registers the person and takes this machine's hook token. */
const install = (email: string, machine = "dev-laptop") => enroll({ email, accounts: [{ provider: "anthropic", accountId: `${ACCOUNT}-${email}` }], hooks: { machine } });

const event = (id: string, data: Record<string, unknown>, at = new Date().toISOString()) => ({ id, kind: "prompt" as const, harness: "claude_code" as const, sessionId: "s-rc-1", at, data });

describe("hook tokens", () => {
  it("are issued at registration only when asked for, one per machine, and only their hash is kept", async () => {
    const plain = await enroll({ email: "dana@acme.test", accounts: [{ provider: "anthropic", accountId: ACCOUNT }] });
    expect(plain).not.toHaveProperty("hookToken");
    const first = await install("dana@acme.test", "dana-mbp");
    const second = await install("dana@acme.test", "dana-studio");
    expect(first.hookToken).toMatch(/^awh_/);
    expect(second.hookToken).not.toBe(first.hookToken);

    const [dana] = await db.select().from(user).where(eq(user.email, "dana@acme.test"));
    expect((await hookTokens(dana.id)).map((t) => t.label)).toEqual(["dana-mbp", "dana-studio"]);
    const stored = await db.select().from(hookToken);
    expect(stored.every((t) => !JSON.stringify(t).includes(first.hookToken!.slice(4)))).toBe(true);
    expect(await hookSender(withToken(first.hookToken!))).toMatchObject({ userId: dana.id, orgId: dana.orgId });
  });

  it("name nobody when missing, made up, revoked, or held by someone disabled", async () => {
    const { hookToken: token } = await install("lee@acme.test");
    expect(await hookSender(new Request("http://dash/api/v1/hooks", { method: "POST" }))).toBeNull();
    expect(await hookSender(withToken("awh_made-up"))).toBeNull();
    // The enrollment token is not a hook token.
    expect(await hookSender(withToken("sk-dev-enroll"))).toBeNull();

    const lee = await viewer("lee@acme.test");
    await db.update(user).set({ disabledAt: new Date() }).where(eq(user.id, lee.id));
    expect(await hookSender(withToken(token!))).toBeNull();
    await db.update(user).set({ disabledAt: null }).where(eq(user.id, lee.id));
    expect(await hookSender(withToken(token!))).not.toBeNull();
    const [row] = await db.select().from(hookToken);
    await revokeHookToken(lee, row.id);
    expect(await hookSender(withToken(token!))).toBeNull();
  });

  it("can be revoked by their person or an org admin, and nobody else", async () => {
    await install("lee@acme.test", "lee-laptop");
    const [row] = await db.select().from(hookToken);
    const sam = await viewer("sam@acme.test");
    await expect(revokeHookToken(sam, row.id)).rejects.toThrow(AccessError);
    // Dana is an org admin.
    await revokeHookToken(await viewer("dana@acme.test"), row.id);
    expect((await db.select().from(hookToken))[0].revokedAt).not.toBeNull();
    expect((await db.select({ action: auditLog.action, details: auditLog.details }).from(auditLog).where(eq(auditLog.action, "hook_token.revoke")))).toEqual([
      { action: "hook_token.revoke", details: { machine: "lee-laptop" } },
    ]);
    // Revoking it twice finds nothing to revoke.
    await expect(revokeHookToken(await viewer("dana@acme.test"), row.id)).rejects.toThrow(AccessError);
  });

  it("all stop working when their person is disabled", async () => {
    const { hookToken: token } = await install("lee@acme.test");
    const dana = await viewer("dana@acme.test");
    const lee = await viewer("lee@acme.test");
    await updatePerson(dana, lee.id, { name: lee.name, litellmUserId: "user-lee", orgRole: null, disabled: true });
    await updatePerson(dana, lee.id, { name: lee.name, litellmUserId: "user-lee", orgRole: null, disabled: false });
    expect(await hookSender(withToken(token!))).toBeNull();
  });
});

describe("hook events", () => {
  it("are masked before they are stored, under the token's person, and a retried event is stored once", async () => {
    const { hookToken: token } = await install("dana@acme.test");
    const sender = (await hookSender(withToken(token!)))!;
    const batch = { events: [event("e-1", { promptId: "p-1", prompt: `Push it. My token is ${PLANTED}`, cwd: "/Users/dana/src/payments-api", repo: "acme/payments-api" })] };
    expect(await ingestHookEvents(sender, batch)).toEqual({ received: 1, accepted: 1, refused: 0, reduced: 0 });
    expect(await ingestHookEvents(sender, batch)).toEqual({ received: 1, accepted: 0, refused: 0, reduced: 0 });

    const [stored] = await db.select().from(hookEvent);
    expect(stored).toMatchObject({ userId: sender.userId, orgId: sender.orgId, harness: "claude_code", externalSessionId: "s-rc-1", kind: "prompt" });
    expect(JSON.stringify(stored.data)).not.toContain(PLANTED);
    expect(stored.data.prompt).toBe("Push it. My token is [REDACTED:github-token]");
    expect(stored.data.repo).toBe("acme/payments-api");
  });

  it("take a clock running far ahead as now", async () => {
    const { hookToken: token } = await install("dana@acme.test");
    const sender = (await hookSender(withToken(token!)))!;
    await ingestHookEvents(sender, { events: [event("e-2", { prompt: "hi" }, new Date(Date.now() + 86_400_000).toISOString())] });
    const [stored] = await db.select().from(hookEvent);
    expect(stored.at.getTime()).toBeLessThan(Date.now() + 6 * 60_000);
  });

  // The forwarder sends a batch the dashboard fails on again, from the front of its queue: one event
  // that could never be stored held up every event behind it for a day. None may hold up the rest.
  describe("that cannot be taken as they are hold up nothing", () => {
    const tool = (id: string, data: Record<string, unknown>) => ({ ...event(id, data), kind: "tool" as const });
    const stored = async () => Object.fromEntries((await db.select().from(hookEvent)).map((e) => [e.eventId, e.data]));

    it("refuse what is not an event, alone, and store the rest", async () => {
      const { hookToken: token } = await install("dana@acme.test");
      const sender = (await hookSender(withToken(token!)))!;
      const batch = { events: [{ ...event("e-3", {}), kind: "secret_dump" }, { ...event("e-4", {}), harness: "codex" }, "nonsense", event("e-5", { prompt: "next" })] };
      expect(await ingestHookEvents(sender, batch)).toEqual({ received: 4, accepted: 1, refused: 3, reduced: 0 });
      expect(Object.keys(await stored())).toEqual(["e-5"]);
      await expect(ingestHookEvents(sender, { events: "nonsense" })).rejects.toThrow(ZodError);
    });

    it("are stored when a tool printed a binary file or cut an emoji in two, which Postgres would refuse", async () => {
      const { hookToken: token } = await install("dana@acme.test");
      const sender = (await hookSender(withToken(token!)))!;
      const output = "site/images/hero.jpg:1\n\uFFFD\uFFFD\u0000\u0010JFIF\u0000\u0001 and then \ud83d";
      const batch = { events: [tool("e-6\u0000", { tool: "Bash", output, ["k\u0000"]: ["a\u0000b"] }), event("e-7", { prompt: "next" })] };
      expect(await ingestHookEvents(sender, batch)).toEqual({ received: 2, accepted: 2, refused: 0, reduced: 0 });
      expect((await stored())["e-6\uFFFD"]).toEqual({ tool: "Bash", output: "site/images/hero.jpg:1\n\uFFFD\uFFFD\uFFFD\u0010JFIF\uFFFD\u0001 and then \uFFFD", ["k\uFFFD"]: ["a\uFFFDb"] });
    });

    it("keep one that will not store by its identifiers and numbers, and store the rest whole", async () => {
      const { hookToken: token } = await install("dana@acme.test");
      const sender = (await hookSender(withToken(token!)))!;
      // Stands in for whatever Postgres refuses next; today it takes everything storable() lets through.
      await db.execute(sql`alter table hook_event add constraint refuses_poison check (data->>'output' is distinct from 'poison')`);
      try {
        const batch = { events: [tool("e-8", { toolUseId: "tu-1", tool: "Bash", input: { command: "cat x" }, output: "poison", exitCode: 1 }), event("e-9", { prompt: "next" })] };
        expect(await ingestHookEvents(sender, batch)).toEqual({ received: 2, accepted: 2, refused: 0, reduced: 1 });
        expect(await stored()).toEqual({ "e-8": { toolUseId: "tu-1", tool: "Bash", exitCode: 1 }, "e-9": { prompt: "next" } });
      } finally {
        await db.execute(sql`alter table hook_event drop constraint refuses_poison`);
      }
    });

    it("fail the batch, to be sent again, only when the database takes nothing at all", async () => {
      const { hookToken: token } = await install("dana@acme.test");
      const sender = (await hookSender(withToken(token!)))!;
      await db.execute(sql`alter table hook_event add constraint takes_nothing check (event_id is null)`);
      try {
        await expect(ingestHookEvents(sender, { events: [event("e-10", { prompt: "one" }), event("e-11", { prompt: "two" })] })).rejects.toThrow();
      } finally {
        await db.execute(sql`alter table hook_event drop constraint takes_nothing`);
      }
      expect(await stored()).toEqual({});
    });
  });

  it("come from Cursor on a machine with no provider account, under the person its token names", async () => {
    // Cursor signs in to Cursor, so a machine with only Cursor has no account to tie; the email and the hook token are enough.
    const done = await enroll({ email: "noor@acme.test", accounts: [], hooks: { machine: "noor-mbp" } });
    expect(done).toMatchObject({ email: "noor@acme.test", created: true, calls: 0 });
    const sender = (await hookSender(withToken(done.hookToken!)))!;
    const [noor] = await db.select().from(user).where(eq(user.email, "noor@acme.test"));
    expect(sender.userId).toBe(noor.id);
    expect(await ingestHookEvents(sender, { events: [{ ...event("e-5", { promptId: "g-1", prompt: "Fix the flaky test" }), harness: "cursor", sessionId: "c-1" }] })).toEqual({ received: 1, accepted: 1, refused: 0, reduced: 0 });
    expect(await db.select({ harness: hookEvent.harness, sessionId: hookEvent.externalSessionId, userId: hookEvent.userId }).from(hookEvent)).toEqual([{ harness: "cursor", sessionId: "c-1", userId: noor.id }]);
  });
});

describe("with the dashboard only (AMBIENT_DASHBOARD_ONLY)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const post = (path: string, token: string, body: unknown) =>
    new Request(`http://dash${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

  it("takes no hook event, and the forwarder's retry is taken once the setting is off", async () => {
    const { hookToken: token } = await install("dana@acme.test");
    const send = () => hooksRoute(post("/api/v1/hooks", token!, { events: [event("e-1", { prompt: "Fix the flaky test" })] }));
    vi.stubEnv("AMBIENT_DASHBOARD_ONLY", "1");
    // A 5xx: the forwarder keeps what it could not send, and drops a batch answered with a 4xx.
    expect((await send()).status).toBe(503);
    expect(await db.$count(hookEvent)).toBe(0);
    vi.stubEnv("AMBIENT_DASHBOARD_ONLY", "0");
    expect((await send()).status).toBe(200);
    expect(await db.$count(hookEvent)).toBe(1);
  });

  it("registers nobody, takes no tool's delivery, and its install line changes nothing", async () => {
    const people = await db.$count(user);
    const register = () => enrollRoute(post("/api/v1/enroll", "sk-dev-enroll", { email: "new@acme.test", accounts: [{ provider: "anthropic", accountId: ACCOUNT }] }));
    vi.stubEnv("AMBIENT_DASHBOARD_ONLY", "1");
    expect((await register()).status).toBe(503);
    expect(await db.$count(user)).toBe(people);
    expect((await deliveryRoute(post("/api/v1/integrations/x", "", {}), { params: Promise.resolve({ connection: "x" }) })).status).toBe(503);
    const script = await (await installRoute(new Request("http://dash/install"))).text();
    expect(script).toContain("Nothing was changed");
    expect(script).not.toContain("connect.py");
    vi.stubEnv("AMBIENT_DASHBOARD_ONLY", "0");
    expect((await register()).status).toBe(200);
    expect(await (await installRoute(new Request("http://dash/install"))).text()).toContain("connect.py");
  });
});
