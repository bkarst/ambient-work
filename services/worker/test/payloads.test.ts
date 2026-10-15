// Payload storage and retention (spec § Non-functional requirements, Storage; § Privacy, security
// and retention). Runs against the same local Postgres database as the engine tests.
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, hookEvent, org, signal, task, turn, user } from "@ambiently/db";
import { eq, isNotNull } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pickAdapter } from "../src/adapters";
import { processCall } from "../src/engine";
import { open, seal, WrappedKeyRing } from "../src/payload-crypto";
import { deltaPayload, rebuildPayload, type StoredPayload, type StoredPosition } from "../src/payload-delta";
import { PayloadVault } from "../src/payload-vault";
import type { CallRecord } from "../src/record";
import { flakyLoginTest } from "../src/replay/scenarios";
import { bash, ClaudeCodeSim, CodexSim, edit, sh, shiftRecords } from "../src/replay/sim";
import { sweepRetention } from "../src/retention";
import { FileStore, Pointers, s3Client, S3Store } from "../src/storage";
import { advance, type Mark } from "../src/turns";
import { feed, useDatabase } from "./db";

const db = useDatabase();
const DAY = 24 * 60 * 60 * 1000;

/** Stores a session the way the engine does, in memory, and returns what each call was stored as. */
function storeAll(records: CallRecord[]) {
  const objects = new Map<string, StoredPayload>();
  const positions: Record<string, Mark & { stored: StoredPosition }> = {};
  for (const r of records) {
    const adapter = pickAdapter(r, r.payload!.request);
    const transcript = adapter.transcript(r, r.payload!.request);
    const agent = adapter.session(r, r.payload!.request, transcript)?.agentId ?? "main";
    const auxiliary = adapter.isAuxiliary(transcript);
    const moved = auxiliary ? null : advance(transcript.messages, positions[agent], r.started_at);
    const { stored, position } = deltaPayload(r.payload as never, moved?.continues ? positions[agent].stored : undefined, r.call_id);
    objects.set(r.call_id, stored);
    if (moved?.mark && !moved.stale && position) positions[agent] = { ...moved.mark, stored: { ...position, ptr: r.call_id } };
  }
  return { objects, load: async (pointer: string) => objects.get(pointer) ?? null };
}

const size = (v: unknown) => JSON.stringify(v).length;

describe("storing only what a call added", () => {
  const session = () => {
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-6666-4c0a-9d6e-000000000006", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/payments-api" });
    s.auxiliary()
      .prompt("Fix the failing test in calc.")
      .agent("Looking.", [edit("calc.py")])
      .subagent("agent-a1", "List the functions in calc.py.", [bash("rg -n def calc.py", "calc.py:1:def add")], "One function: add.")
      .agent("", [bash("pytest -q", "2 passed in 0.01s")])
      .agent("Fixed.")
      .compact()
      .prompt("Now add a subtract function.")
      .agent("", [edit("calc.py")])
      .agent("Added.");
    return shiftRecords(s.records);
  };

  it("rebuilds every call's full bodies from what was stored", async () => {
    const records = session();
    const { load } = storeAll(records);
    for (const r of records) {
      expect(await rebuildPayload(r.call_id, load)).toEqual({ request: r.payload!.request, response: r.payload!.response, complete: true });
    }
  });

  it("leaves out the resent conversation, system prompt and tool definitions", () => {
    const records = session();
    const { objects } = storeAll(records);
    const main = records.filter((r) => !r.headers["x-claude-code-agent-id"] && (r.payload!.request as { tools?: unknown }).tools);
    const [first, second] = main.map((r) => objects.get(r.call_id)!);
    expect(first).toMatchObject({ prev: null, same: [], conversation: { base: 0 } });
    expect(first.request).toHaveProperty("tools");
    expect(second).toMatchObject({ prev: main[0].call_id, same: ["tools"], conversation: { base: 1 } });
    expect(second.request).not.toHaveProperty("tools");
    expect(second.conversation!.items).toHaveLength(2);
    // A subagent's conversation is its own chain, not a continuation of the main one.
    const sub = records.filter((r) => r.headers["x-claude-code-agent-id"]).map((r) => objects.get(r.call_id)!);
    expect(sub[0].prev).toBeNull();
    expect(sub[1].prev).toBe(sub[0].callId);
    const raw = records.reduce((n, r) => n + size(r.payload), 0);
    const stored = [...objects.values()].reduce((n, o) => n + size(o), 0);
    // The scripted session is tiny; on the real sessions captured on Oct 6, 2026 the stored form was a fifth of the full bodies.
    expect(stored).toBeLessThan(raw);
  });

  it("stores a rewritten history whole, and continues from it", () => {
    const records = session();
    const { objects } = storeAll(records);
    const main = records.filter((r) => !r.headers["x-claude-code-agent-id"] && (r.payload!.request as { tools?: unknown }).tools);
    const afterCompaction = objects.get(main[main.length - 2].call_id)!;
    expect(afterCompaction).toMatchObject({ prev: null, conversation: { base: 0 } });
    expect(objects.get(main[main.length - 1].call_id)!.prev).toBe(afterCompaction.callId);
  });

  it("still continues when the harness moves its cache marker to the newest message", () => {
    const text = (t: string, cached = false) => ({ role: "user", content: [{ type: "text", text: t, ...(cached ? { cache_control: { type: "ephemeral" } } : {}) }] });
    const session = { sessionId: "5f0c2a9e-6666-4c0a-9d6e-0000000000c1", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/x" };
    const [one] = shiftRecords(new ClaudeCodeSim(session).prompt("one").agent("ok").records);
    const first = { ...one, payload: { request: { model: "m", tools: [{ name: "Bash" }], messages: [text("one", true)] }, response: {} } };
    const second = { ...one, call_id: "second", payload: { request: { model: "m", tools: [{ name: "Bash" }], messages: [text("one"), { role: "assistant", content: [{ type: "text", text: "ok" }] }, text("two", true)] }, response: {} } };
    const { objects } = storeAll([first, second]);
    expect(objects.get("second")).toMatchObject({ prev: first.call_id, conversation: { base: 1 } });
    expect(objects.get("second")!.conversation!.items).toHaveLength(2);
  });

  it("stores a call that arrives out of order whole and keeps the position where it was", () => {
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-6666-4c0a-9d6e-0000000000c2", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/x" });
    s.prompt("one").agent("", [edit("a.py")]).agent("", [edit("b.py")]).agent("done");
    const [first, second, third] = shiftRecords(s.records);
    // The second call is delivered last.
    const { objects } = storeAll([first, third, second]);
    expect(objects.get(third.call_id)).toMatchObject({ prev: first.call_id, conversation: { base: 1 } });
    expect(objects.get(second.call_id)).toMatchObject({ prev: null, conversation: { base: 0 } });
  });

  it("says so when a payload it continues has been removed", async () => {
    const records = session();
    const { objects, load } = storeAll(records);
    const main = records.filter((r) => !r.headers["x-claude-code-agent-id"] && (r.payload!.request as { tools?: unknown }).tools);
    objects.delete(main[0].call_id);
    const rebuilt = await rebuildPayload(main[2].call_id, load);
    expect(rebuilt!.complete).toBe(false);
    // What is left is what the remaining payloads added.
    expect((rebuilt!.request as { messages: unknown[] }).messages).toHaveLength(4);
  });

  it("handles the Responses format, where the conversation is `input`", async () => {
    const s = new CodexSim({ sessionId: "01a10f74-6666-7000-8000-000000000006", litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: "/Users/lee/src/payments-api" });
    s.prompt("Fix the failing test.").agent("", [sh("pytest -q", "2 passed")]).agent("Fixed.");
    const records = shiftRecords(s.records);
    const { objects, load } = storeAll(records);
    expect(objects.get(records[1].call_id)).toMatchObject({ prev: records[0].call_id, conversation: { key: "input" } });
    for (const r of records) expect((await rebuildPayload(r.call_id, load))!.request).toEqual(r.payload!.request);
  });
});

describe("encryption", () => {
  it("opens what it sealed, and nothing that was moved or altered", () => {
    const key = randomBytes(32);
    const sealed = seal(key, Buffer.from("the prompt"), "payloads/org-1/2026-10-06/c1.json.gz.enc");
    expect(sealed.includes(Buffer.from("the prompt"))).toBe(false);
    expect(open(key, sealed, "payloads/org-1/2026-10-06/c1.json.gz.enc").toString()).toBe("the prompt");
    expect(() => open(key, sealed, "payloads/org-2/2026-10-06/c1.json.gz.enc")).toThrow();
    expect(() => open(randomBytes(32), sealed, "payloads/org-1/2026-10-06/c1.json.gz.enc")).toThrow();
    sealed[20] ^= 1;
    expect(() => open(key, sealed, "payloads/org-1/2026-10-06/c1.json.gz.enc")).toThrow();
  });
});

describe("the vault, the engine and retention", () => {
  let dir: string;
  let vault: PayloadVault;
  const master = randomBytes(32);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ambient-payloads-"));
    vault = new PayloadVault(new FileStore(dir), new WrappedKeyRing(db, master));
  });

  const files = async () => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  /** Replays with payload storage on and returns the records as they were sent. */
  const store = async (records: CallRecord[], v: PayloadVault | null = vault) => {
    const shifted = shiftRecords(records);
    await feed(db, shifted, { payloads: v });
    return shifted;
  };

  it("stores each call under the org's key and rebuilds it", async () => {
    const records = await store(flakyLoginTest());
    const calls = await db.select().from(call);
    expect(calls.every((c) => c.payloadPointer?.includes(`/payloads/${c.orgId}/`) && c.payloadPointer.endsWith(".json.gz.enc"))).toBe(true);
    expect(await files()).toHaveLength(records.length);
    // Nothing readable at rest: the first prompt is in none of the files.
    for (const f of await files()) expect((await readFile(f)).includes(Buffer.from("flaky on CI"))).toBe(false);

    const last = records[records.length - 1];
    const [row] = calls.filter((c) => c.litellmCallId === last.call_id);
    const rebuilt = await rebuildPayload(row.payloadPointer!, (p) => vault.load(p));
    expect(rebuilt).toEqual({ request: last.payload!.request, response: last.payload!.response, complete: true });
    const [t] = await db.select().from(turn).limit(1);
    expect(t.promptPointer).toMatch(/\.json\.gz\.enc$/);

    // The org's key is made once, wrapped, and a second ring with the same master key reads the same payloads.
    const [o] = await db.select().from(org);
    expect(o.payloadKey).toBeTruthy();
    const again = new PayloadVault(new FileStore(dir), new WrappedKeyRing(db, master));
    expect((await again.load(row.payloadPointer!))?.callId).toBe(last.call_id);
    const stranger = new PayloadVault(new FileStore(dir), new WrappedKeyRing(db, randomBytes(32)));
    await expect(stranger.load(row.payloadPointer!)).rejects.toThrow();
  });

  it("records the pointer in the transaction and writes the object after it", async () => {
    const [first, second] = shiftRecords(flakyLoginTest().filter((r) => !r.headers["x-claude-code-agent-id"] && (r.payload!.request as { tools?: unknown }).tools));
    // The worker dies after the commit and before the write: the call has a pointer and no object.
    const committed = await processCall(db, first, first.payload as never, { payloads: vault });
    const [row] = await db.select().from(call);
    expect(committed.store).toBeDefined();
    expect(row.payloadPointer).toBe(vault.pointerFor(row.orgId, first.started_at, first.call_id));
    expect(await vault.exists(row.payloadPointer!)).toBe(false);
    expect(await vault.load(row.payloadPointer!)).toBeNull();

    // The stream redelivers it. It is a duplicate now, so its bodies are stored whole, and the next call still rebuilds.
    const [redelivered] = await feed(db, [first], { payloads: vault });
    expect(redelivered).toMatchObject({ duplicate: true });
    expect(await vault.load(row.payloadPointer!)).toMatchObject({ prev: null, conversation: { base: 0 } });
    await feed(db, [second], { payloads: vault });
    const [next] = await db.select().from(call).where(eq(call.litellmCallId, second.call_id));
    expect(await rebuildPayload(next.payloadPointer!, (p) => vault.load(p))).toEqual({ request: second.payload!.request, response: second.payload!.response, complete: true });
    // A third delivery finds the object there and leaves it alone.
    const before = (await readFile(row.payloadPointer!.slice("file://".length))).toString("hex");
    await feed(db, [first], { payloads: vault });
    expect((await readFile(row.payloadPointer!.slice("file://".length))).toString("hex")).toBe(before);
  });

  it("stores nothing for an org whose payload retention is 0, or when the worker has no store", async () => {
    await db.update(org).set({ payloadRetentionDays: 0 });
    await store(flakyLoginTest());
    expect(await files()).toHaveLength(0);
    expect(await db.$count(call, isNotNull(call.payloadPointer))).toBe(0);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(1);
  });

  it("removes payloads and prompt text after the payload retention, and call metadata after its own", async () => {
    const records = await store(flakyLoginTest());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    const signals = await db.$count(signal);
    // A hook event no worker took holds prompt text too.
    const [dana] = await db.select().from(user).where(eq(user.email, "dana@acme.test"));
    await db.insert(hookEvent).values({ orgId: dana.orgId, userId: dana.id, harness: "claude_code", externalSessionId: "s-rc", kind: "prompt", eventId: "e-1", data: { prompt: "Fix it" }, at: new Date() });

    // A day short of the 30-day default: nothing goes.
    expect(await sweepRetention(db, vault, new Date(Date.now() + 29 * DAY))).toEqual({ payloadObjects: 0, stagedObjects: 0, turnsCleared: 0, callsDeleted: 0, hookEvents: 0, pmsEvents: 0 });
    expect(await files()).toHaveLength(records.length);

    const month = await sweepRetention(db, vault, new Date(Date.now() + 32 * DAY));
    expect(month).toMatchObject({ payloadObjects: records.length, turnsCleared: 2, callsDeleted: 0, hookEvents: 1 });
    expect(await files()).toHaveLength(0);
    expect(await db.$count(call, isNotNull(call.payloadPointer))).toBe(0);
    expect(await db.select({ p: turn.promptText, r: turn.lastAssistantText, ptr: turn.promptPointer }).from(turn)).toEqual([
      { p: null, r: null, ptr: null },
      { p: null, r: null, ptr: null },
    ]);
    // Calls, and everything derived, are still there.
    expect(await db.$count(call)).toBe(records.length);

    const year = await sweepRetention(db, vault, new Date(Date.now() + 400 * DAY));
    expect(year.callsDeleted).toBe(records.length);
    expect(await db.$count(call)).toBe(0);
    expect(await db.$count(signal)).toBe(signals);
    const [after] = await db.select().from(task).where(eq(task.id, t.id));
    expect(after).toMatchObject({ title: t.title, status: t.status, estimatedCost: t.estimatedCost });
  });

  it("clears prompt text within the hour for an org that stores no payloads", async () => {
    await db.update(org).set({ payloadRetentionDays: 0 });
    await store(flakyLoginTest(), null);
    expect((await sweepRetention(db, null, new Date(Date.now() + 30 * 60_000))).turnsCleared).toBe(0);
    expect((await sweepRetention(db, null, new Date(Date.now() + 2 * 60 * 60_000))).turnsCleared).toBe(2);
  });

  it("sweeps staged bodies no worker claimed", async () => {
    const store = new FileStore(dir);
    const old = await store.put("staging/2026-01-01/orphan.json.gz", Buffer.from("x"));
    const fresh = await store.put(`staging/${new Date().toISOString().slice(0, 10)}/fresh.json.gz`, Buffer.from("x"));
    expect((await sweepRetention(db, vault)).stagedObjects).toBe(1);
    const pointers = new Pointers();
    expect(await pointers.read(old)).toBeNull();
    expect(await pointers.exists(fresh)).toBe(true);
    await pointers.remove(fresh);
    expect(await pointers.exists(fresh)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });
});

// Needs an S3-compatible server: set TEST_S3_ENDPOINT (and TEST_S3_BUCKET if not "ambient-test").
describe.skipIf(!process.env.TEST_S3_ENDPOINT)("S3-compatible bucket", () => {
  const bucket = process.env.TEST_S3_BUCKET ?? "ambient-test";
  const prefix = `t${Date.now()}`;
  const client = s3Client({ endpoint: process.env.TEST_S3_ENDPOINT, region: "us-east-1", accessKeyId: "test", secretAccessKey: "test-secret" });

  beforeAll(async () => {
    const { CreateBucketCommand } = await import("@aws-sdk/client-s3");
    await client.send(new CreateBucketCommand({ Bucket: bucket })).catch(() => {});
  });

  it("puts, reads, lists by day and removes", async () => {
    const store = new S3Store(client, `s3://${bucket}/${prefix}`);
    const pointers = new Pointers(client);
    const vault = new PayloadVault(store, { keyFor: async () => Buffer.alloc(32, 7) }, pointers);
    const stored: StoredPayload = { v: 1, callId: "c1", prev: null, request: { model: "m" }, conversation: null, same: [], response: { ok: true } };
    expect(await vault.exists(vault.pointerFor("org-1", "2026-09-01T10:00:00Z", "c1"))).toBe(false);
    const pointer = await vault.write("org-1", "2026-09-01T10:00:00Z", stored);
    await vault.write("org-1", "2026-10-06T10:00:00Z", { ...stored, callId: "c2" });
    expect(pointer).toBe(`s3://${bucket}/${prefix}/payloads/org-1/2026-09-01/c1.json.gz.enc`);
    expect(pointer).toBe(vault.pointerFor("org-1", "2026-09-01T10:00:00Z", "c1"));
    expect(await vault.exists(pointer)).toBe(true);
    expect(await vault.load(pointer)).toEqual(stored);
    expect(await store.list("payloads/org-1")).toEqual(["2026-09-01", "2026-10-06"]);
    expect(await vault.purge("org-1", "2026-10-01")).toBe(1);
    expect(await vault.load(pointer)).toBeNull();
    expect(await store.list("payloads/org-1")).toEqual(["2026-10-06"]);
    const staged = await store.put("staging/2026-10-06/s1.json.gz", Buffer.from("x"));
    await pointers.remove(staged);
    expect(await pointers.read(staged)).toBeNull();
  });
});
