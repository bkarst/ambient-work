// Replay layer (spec § Testing strategy): scripted Claude Code, Codex and OpenCode traffic must produce the
// expected sessions, turns, signals and tasks end to end. Runs against a local Postgres database.
import { call, createDb, session, signal, summary, task, taskContributor, taskEvent, taskLink, turn, user } from "@ambient/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { processCall } from "../src/engine";
import type { CallRecord } from "../src/record";
import { flakyLoginDeploy, flakyLoginTest, orderHistory, plannedRateLimit, question, unattributed, webhookRetry } from "../src/replay/scenarios";
import { bash, ClaudeCodeSim, edit, shiftRecords } from "../src/replay/sim";
import { summarizeTask } from "../src/summarizer";

const url = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/ambient_work_test";
const { db, client } = createDb(url, { max: 4 });

async function replay(records: CallRecord[], end = new Date()) {
  const out = [];
  for (const r of shiftRecords(records, end)) out.push(await processCall(db, r, r.payload as never));
  return out;
}

const taskByKey = async (key: string) => (await db.select().from(task).where(eq(task.key, key)))[0];
const events = (taskId: string) =>
  db.select().from(taskEvent).where(and(eq(taskEvent.taskId, taskId), eq(taskEvent.kind, "status_change"))).orderBy(asc(taskEvent.at), asc(taskEvent.id));

beforeAll(async () => {
  await runMigrations(url);
});

beforeEach(async () => {
  await db.execute(sql`truncate org cascade`);
  await seed(db);
});

afterAll(async () => {
  await client.end();
});

describe("auto-tracked task (scenario 1)", () => {
  it("creates one card and walks it to Completed on evidence", async () => {
    const results = await replay(flakyLoginTest());
    const tasks = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(tasks).toHaveLength(1);
    const t = tasks[0];
    expect(t).toMatchObject({
      key: "PAY-2",
      title: "The login test in tests/test_login.py is flaky on CI, it fails maybe one run in…",
      status: "completed",
      statusSource: "auto",
      type: "task",
      repo: "acme/payments-api",
      branches: ["main", "fix-flaky-login-test"],
      harnesses: ["claude_code"],
      flags: {},
    });
    expect(t.evidence).toHaveLength(3);
    expect((await events(t.id)).map((e) => `${e.from}>${e.to}`)).toEqual(["in_progress>tested", "tested>completed"]);

    // Two prompts, two turns, one task.
    expect(results.filter((r) => r.newTurn)).toHaveLength(2);
    const turns = await db.select().from(turn).where(eq(turn.taskId, t.id)).orderBy(asc(turn.sequence));
    expect(turns.map((x) => x.promptText)).toEqual([expect.stringMatching(/^The login test/), "Great. Commit it and open a PR."]);
    expect(turns[1].lastAssistantText).toBe("Opened https://github.com/acme/payments-api/pull/481.");
  });

  it("makes card totals equal the sum of the session's calls, auxiliary and subagent calls included", async () => {
    const records = flakyLoginTest();
    await replay(records);
    const t = await taskByKey("PAY-2");
    const calls = await db.select().from(call).where(eq(call.taskId, t.id));
    expect(calls).toHaveLength(records.length);
    expect(calls.filter((c) => c.auxiliary)).toHaveLength(1);
    expect(calls.filter((c) => c.agentId === "agent-a1")).toHaveLength(2);
    expect(t.estimatedCost).toBeCloseTo(records.reduce((sum, r) => sum + r.cost, 0), 8);
    expect(t.inputTokens).toBe(records.reduce((sum, r) => sum + r.input_tokens, 0));

    const [dana] = await db.select().from(user).where(eq(user.email, "dana@acme.test"));
    expect(t.ownerId).toBe(dana.id);
    const contributors = await db.select().from(taskContributor).where(eq(taskContributor.taskId, t.id));
    expect(contributors).toMatchObject([{ userId: dana.id, calls: records.length }]);
    expect(contributors[0].estimatedCost).toBeCloseTo(t.estimatedCost, 8);
  });

  it("is idempotent on the call id: a replayed stream changes nothing", async () => {
    await replay(flakyLoginTest());
    const before = await taskByKey("PAY-2");
    const again = await replay(flakyLoginTest());
    expect(again.every((r) => r.duplicate)).toBe(true);
    const after = await taskByKey("PAY-2");
    expect(after.estimatedCost).toBe(before.estimatedCost);
    expect(await db.$count(signal)).toBe(6);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(1);
  });

  it("resumes the task from a new session on the same branch and ends Deployed", async () => {
    await replay(flakyLoginTest(), new Date(Date.now() - 3 * 60 * 60 * 1000));
    await replay(flakyLoginDeploy());
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(1);
    const t = await taskByKey("PAY-2");
    expect(t.status).toBe("deployed");
    const links = await db.select().from(taskLink).where(eq(taskLink.taskId, t.id)).orderBy(asc(taskLink.createdAt));
    expect(links.map((l) => l.method)).toEqual(["auto", "branch"]);
    expect((await events(t.id)).at(-1)).toMatchObject({ from: "completed", to: "deployed", source: "rule" });
  });

  it("opens a follow-up task when work continues after Deployed", async () => {
    await replay(flakyLoginTest(), new Date(Date.now() - 3 * 60 * 60 * 1000));
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-1111-4c0a-9d6e-000000000009", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/payments-api", branch: "fix-flaky-login-test" });
    s.prompt("Deploy it.").agent("", [bash("./scripts/deploy.sh production", "ok")]).agent("Deployed.")
      .prompt("Now also freeze the clock in the signup test.").agent("", [edit("tests/test_signup.py")]).agent("Done.");
    await replay(s.records);
    const first = await taskByKey("PAY-2");
    const followUp = await taskByKey("PAY-3");
    expect(first.status).toBe("deployed");
    expect(followUp).toMatchObject({ status: "in_progress", followUpOfId: first.id });
  });
});

describe("planned, then executed (scenario 2)", () => {
  it("links a Codex session to the planned card by key and moves it to In progress", async () => {
    await replay(plannedRateLimit());
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(0);
    const t = await taskByKey("PAY-1");
    expect(t).toMatchObject({
      status: "in_progress",
      // Planned title stays as written.
      title: "Add rate limiting to upload API",
      harnesses: ["codex"],
    });
    expect(t.estimatedCost).toBeGreaterThan(0);
    const [link] = await db.select().from(taskLink).where(eq(taskLink.taskId, t.id));
    expect(link.method).toBe("key");
    const signals = await db.select().from(signal).where(eq(signal.taskId, t.id)).orderBy(asc(signal.seq));
    expect(signals.map((s) => `${s.kind}:${s.outcome}`)).toEqual(["edit:success", "test_run:failure"]);
  });

  it("links by an x-task-id header, and by a key in the branch name", async () => {
    const header = new ClaudeCodeSim({ sessionId: "aaaa0000-0000-4000-8000-000000000001", litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: "/w/payments-api", headers: { "x-task-id": "PAY-1" } });
    header.prompt("Start on the limiter.").agent("", [edit("src/limiter.py")]);
    const branch = new ClaudeCodeSim({ sessionId: "aaaa0000-0000-4000-8000-000000000002", litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: "/w/storefront", branch: "web-1-order-history" });
    branch.prompt("Build the list.").agent("", [edit("src/account/OrderHistory.tsx")]);
    await replay([...header.records, ...branch.records]);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(0);
    expect((await taskByKey("PAY-1")).status).toBe("in_progress");
    expect((await taskByKey("WEB-1")).status).toBe("in_progress");
    const links = await db.select({ method: taskLink.method }).from(taskLink);
    expect(links.map((l) => l.method).sort()).toEqual(["branch", "key"]);
  });
});

describe("corrections (scenario 3)", () => {
  it("stops overriding a status a user has locked, and resumes when the lock is lifted", async () => {
    const records = shiftRecords(flakyLoginTest());
    // Everything up to and including the first edit.
    const cut = records.findIndex((r) => JSON.stringify(r.payload).includes("pytest tests/test_login.py"));
    for (const r of records.slice(0, cut)) await processCall(db, r, r.payload as never);
    const t = await taskByKey("PAY-2");
    await db.update(task).set({ status: "planned", statusSource: "manual", fieldLocks: { status: true } }).where(eq(task.id, t.id));

    for (const r of records.slice(cut)) await processCall(db, r, r.payload as never);
    expect(await taskByKey("PAY-2")).toMatchObject({ status: "planned", statusSource: "manual" });

    const { refreshStatus } = await import("../src/tasks");
    await db.update(task).set({ status: "in_progress", fieldLocks: {} }).where(eq(task.id, t.id));
    expect(await db.transaction((tx) => refreshStatus(tx, t.id))).toBe("completed");
  });
});

describe("questions, partial tests and unattributed traffic", () => {
  it("keeps a read-only session as a Question", async () => {
    await replay(question());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t).toMatchObject({ type: "question", status: "in_progress", key: "WEB-2" });
    expect(t.estimatedCost).toBeGreaterThan(0);
  });

  it("holds a partially tested task In progress with a badge", async () => {
    await replay(orderHistory());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t).toMatchObject({ type: "task", status: "in_progress", flags: { partialTests: true }, branches: ["order-history"] });
  });

  it("records calls from an unknown key without creating a task", async () => {
    const records = unattributed();
    await replay(records);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(0);
    expect(await db.$count(call, isNull(call.userId))).toBe(records.length);
    const [s] = await db.select().from(session);
    expect(s).toMatchObject({ userId: null, currentTaskId: null, turnCount: 1 });
  });
});

describe.each(["responses", "messages", "chat"] as const)("OpenCode session on the %s format", (wire) => {
  it("becomes one card that reaches Tested, with its subagent and title calls rolled in", async () => {
    const records = webhookRetry(wire);
    const results = await replay(records);
    const tasks = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(tasks).toHaveLength(1);
    const t = tasks[0];
    expect(t).toMatchObject({
      title: "The webhook sender gives up after one failed delivery. Add a retry with backoff…",
      status: "tested",
      repo: "acme/payments-api",
      branches: ["webhook-retry"],
      harnesses: ["opencode"],
      flags: {},
    });
    expect((await events(t.id)).map((e) => `${e.from}>${e.to}`)).toEqual(["in_progress>tested"]);
    expect(results.filter((r) => r.newTurn)).toHaveLength(1);

    // The child session is not a session of its own.
    const sessions = await db.select().from(session).where(eq(session.harness, "opencode"));
    expect(sessions.map((s) => s.externalSessionId)).toEqual(["ses_eeee82e00ffePDzAk6IB000006"]);
    const calls = await db.select().from(call).where(eq(call.taskId, t.id));
    expect(calls).toHaveLength(records.length);
    expect(calls.filter((c) => c.auxiliary)).toHaveLength(1);
    expect(calls.filter((c) => c.agentId === "ses_eeee6995bffe72pJTRt0000007")).toHaveLength(2);
    const kinds = (await db.select().from(signal).where(eq(signal.taskId, t.id)).orderBy(asc(signal.at), asc(signal.id))).map((s) => `${s.kind}:${s.outcome}`);
    expect(kinds).toEqual(["edit:success", "edit:success", "test_run:failure", "edit:success", "test_run:success", "commit:success"]);
  });
});

describe("segmentation", () => {
  const sim = () => new ClaudeCodeSim({ sessionId: "bbbb0000-0000-4000-8000-000000000001", litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: "/w/storefront" });

  it("continues the task for a prompt within 30 minutes and opens a new one after a longer gap", async () => {
    const s = sim();
    s.prompt("Rename the cart helper.").agent("", [edit("src/cart/total.ts")]).agent("Renamed.")
      .wait(10 * 60).prompt("Also update its tests.").agent("", [edit("src/cart/total.test.ts")]).agent("Updated.")
      .wait(45 * 60).prompt("Add a currency switcher to the header.").agent("", [edit("src/Header.tsx")]).agent("Added.");
    await replay(s.records);
    const tasks = await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt));
    expect(tasks.map((t) => t.title)).toEqual(["Rename the cart helper.", "Add a currency switcher to the header."]);
    expect(await db.$count(turn, eq(turn.taskId, tasks[0].id))).toBe(2);
    expect(tasks[0].estimatedCost + tasks[1].estimatedCost).toBeCloseTo(s.records.reduce((n, r) => n + r.cost, 0), 8);
  });
});

describe("summarizer", () => {
  const reply = (content: string) =>
    new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 900 } }), {
      headers: { "x-litellm-response-cost": "0.0004" },
    });
  const cfg = (fetchImpl: typeof fetch) => ({ proxyUrl: "http://proxy", apiKey: "sk-system", model: "small-model", fetch: fetchImpl });

  it("replaces the first-prompt title, records overhead, and never sends the transcript", async () => {
    await replay(flakyLoginTest());
    const t = await taskByKey("PAY-2");
    let sent = "";
    const out = await summarizeTask(db, cfg(async (_url, init) => {
      sent = String(init!.body);
      return reply('{"title":"Fix flaky login test","description":"Froze the clock in the login test. PR opened.","keywords":["login","flaky"]}');
    }), t.id);
    expect(out?.title).toBe("Fix flaky login test");
    expect(await taskByKey("PAY-2")).toMatchObject({ title: "Fix flaky login test", keywords: ["login", "flaky"], summaryDueAt: null, suggestion: null });
    expect(await db.select().from(summary)).toMatchObject([{ version: 1, model: "small-model", tokens: 900, cost: 0.0004 }]);
    expect(sent).toContain("Great. Commit it and open a PR.");
    expect(sent).not.toContain("tool_use");
    expect(sent.length).toBeLessThan(12_000);
  });

  it("retries invalid output once, then keeps the previous title", async () => {
    await replay(orderHistory());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    let calls = 0;
    const out = await summarizeTask(db, cfg(async () => (calls++, reply("not json"))), t.id);
    expect(out).toBeNull();
    expect(calls).toBe(2);
    expect((await taskByKey(t.key)).title).toBe(t.title);
  });

  it("turns a summary into a suggestion when the user has edited the title", async () => {
    await replay(plannedRateLimit());
    const t = await taskByKey("PAY-1");
    await summarizeTask(db, cfg(async () => reply('{"title":"Rate limit uploads per key","description":"Limiter added; one test failing.","keywords":[]}')), t.id);
    const after = await taskByKey("PAY-1");
    expect(after.title).toBe("Add rate limiting to upload API");
    expect(after.suggestion).toMatchObject({ title: "Rate limit uploads per key", description: "Limiter added; one test failing." });
  });
});
