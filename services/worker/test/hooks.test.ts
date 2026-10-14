// Hook-captured sessions (spec § Harness integrations, Remote control sessions): what the install
// command's forwarder sends for a session the router never sees becomes the same session, turns,
// signals, calls and task a routed session would. The fixture is a real Claude Code 2.1.292 session
// put through the forwarder's own code.
import { readFileSync } from "node:fs";
import { call, hookEvent, org, session, signal, task, team, turn, user, type Db } from "@ambiently/db";
import { asc, eq, isNull, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { processHookEvents, type DroppedHookEvents } from "../src/hooks";
import { Prices } from "../src/pricing";
import { useDatabase } from "./db";

const db = useDatabase();

interface FixtureEvent {
  id: string;
  kind: "session_start" | "prompt" | "tool" | "stop" | "session_end" | "usage";
  harness: "claude_code" | "cursor";
  sessionId: string;
  at: string;
  data: Record<string, unknown>;
}
const { events: CAPTURE } = JSON.parse(readFileSync(new URL("./fixtures/claude-code-2.1.292-hooks.json", import.meta.url), "utf8")) as { events: FixtureEvent[] };
const SESSION = CAPTURE[0].sessionId;

// LiteLLM's list prices for the model the capture ran on, as the proxy serves them.
const prices = Prices.of({
  "claude-haiku-4-5-20251001": {
    input_cost_per_token: 1e-6, output_cost_per_token: 5e-6, cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 1.25e-6, cache_creation_input_token_cost_above_1hr: 2e-6,
  },
});

const dana = async () => (await db.select().from(user).where(eq(user.email, "dana@acme.test")))[0];

/** Stores events as the dashboard does once it has checked the hook token and masked them. */
async function send(d: Db, who: { id: string; orgId: string }, events: FixtureEvent[]) {
  if (!events.length) return;
  await d
    .insert(hookEvent)
    .values(events.map((e) => ({ orgId: who.orgId, userId: who.id, harness: e.harness, externalSessionId: e.sessionId, kind: e.kind, eventId: e.id, data: e.data, at: new Date(e.at) })))
    .onConflictDoNothing();
}

const run = () => processHookEvents(db, { prices, now: new Date(Date.now() + 5000), settleMs: 0 });

async function totals() {
  const [c] = await db
    .select({
      calls: sql<number>`count(*)::int`,
      input: sql<number>`sum(${call.inputTokens})::int`,
      output: sql<number>`sum(${call.outputTokens})::int`,
      cacheRead: sql<number>`sum(${call.cacheReadTokens})::int`,
      cacheWrite: sql<number>`sum(${call.cacheWriteTokens})::int`,
      cost: sql<number>`sum(${call.estimatedCost})::float8`,
    })
    .from(call);
  return { ...c, turns: await db.$count(turn), signals: await db.$count(signal), tasks: await db.$count(task, eq(task.origin, "auto")) };
}

describe("a Claude Code session captured through its hooks", () => {
  it("becomes one session, its turns, its evidence and one Tested card, with the tokens and cost Claude Code reported", async () => {
    const who = await dana();
    await send(db, who, CAPTURE);
    expect(await run()).toEqual({ sessions: 1, events: CAPTURE.length });
    // Processed events are not kept: they hold prompts and tool output.
    expect(await db.$count(hookEvent)).toBe(0);

    const [s] = await db.select().from(session);
    expect(s).toMatchObject({ capturedBy: "hooks", harness: "claude_code", externalSessionId: SESSION, userId: who.id, repo: "acme/hook-demo", branch: "fix-add", turnCount: 3 });

    // The subagent's completion notice is not a prompt.
    const turns = await db.select().from(turn).orderBy(asc(turn.sequence));
    expect(turns.map((t) => t.promptText?.slice(0, 30))).toEqual(["The tests fail. Run them with:", "Now add a subtract function to", "Use the Agent tool to start a "]);
    expect(turns[2].lastAssistantText).toMatch(/^The subagent ran the tests and reported/);
    // Running the tests is work, even from a subagent.
    expect(turns.map((t) => t.hasWork)).toEqual([true, true, true]);

    // The repository is named by its remote, so it gets a board of its own, and the work is hers.
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    const [board] = await db.select().from(team).where(eq(team.id, t.teamId));
    expect(board.name).toBe("hook-demo");
    expect(t).toMatchObject({ status: "tested", type: "task", ownerId: who.id, repo: "acme/hook-demo", harnesses: ["claude_code"], prompts: 3 });
    expect(t.branches).toContain("fix-add");

    const signals = await db.select({ kind: signal.kind, outcome: signal.outcome, source: signal.source }).from(signal).orderBy(asc(signal.seq));
    expect(signals.every((x) => x.source === "hook")).toBe(true);
    expect(signals.map((x) => `${x.kind}:${x.outcome}`)).toEqual([
      "test_run:failure", "edit:success", "test_run:success", "commit:success",
      "edit:success", "edit:success", "edit:success", "test_run:success", "commit:success",
      "test_run:success",
    ]);

    // Nineteen model requests, two of them the subagent's: what Claude Code itself reported for the three runs.
    expect(await totals()).toMatchObject({ calls: 19, input: 162, output: 3112, cacheRead: 438891, cacheWrite: 26500 });
    expect(t.estimatedCost).toBeCloseTo(0.1028881, 7);
    expect(await db.$count(call, eq(call.teamId, board.id))).toBe(19);
    expect(await db.$count(call, sql`${call.agentId} is not null`)).toBe(2);
  });

  it("changes nothing when the same events arrive again", async () => {
    const who = await dana();
    await send(db, who, CAPTURE);
    await run();
    const before = await totals();
    await send(db, who, CAPTURE);
    await run();
    expect(await totals()).toEqual(before);
  });

  it("ends up the same when the events come in several batches", async () => {
    const who = await dana();
    const second = CAPTURE.findIndex((e, i) => i > 0 && e.kind === "session_start");
    await send(db, who, CAPTURE.slice(0, second));
    await run();
    expect(await db.$count(turn)).toBe(1);
    await send(db, who, CAPTURE.slice(second));
    await run();
    expect(await totals()).toMatchObject({ calls: 19, turns: 3, signals: 10, tasks: 1, input: 162, output: 3112 });
    expect((await db.select().from(task).where(eq(task.origin, "auto")))[0].status).toBe("tested");
  });

  it("puts work under its prompt when the tool hooks ran before the prompt's", async () => {
    // As on a live 2.1.292 session: background hooks start late, and the prompt's landed after the
    // first test run's. Usage carries its prompt from the transcript, so it goes by that, not the clock.
    const who = await dana();
    const firstTool = CAPTURE.find((e) => e.kind === "tool")!;
    const late = CAPTURE.map((e, i) => (i === CAPTURE.findIndex((x) => x.kind === "prompt") ? { ...e, at: new Date(new Date(firstTool.at).getTime() + 1).toISOString() } : e));
    await send(db, who, late);
    await run();
    expect(await totals()).toMatchObject({ calls: 19, turns: 3, signals: 10, tasks: 1, output: 3112 });
    expect(await db.$count(signal, isNull(signal.taskId))).toBe(0);
    expect(await db.$count(call, isNull(call.taskId))).toBe(0);
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t.estimatedCost).toBeCloseTo(0.1028881, 7);
    // The first request went to the first prompt's turn, not the one before it on the clock.
    const [first] = await db.select().from(turn).where(eq(turn.sequence, 1));
    expect(await db.$count(call, eq(call.turnId, first.id))).toBe(7);
  });

  it("keeps only the cost while the org's kill switch is on", async () => {
    const who = await dana();
    await db.update(org).set({ killSwitch: true });
    await send(db, who, CAPTURE);
    await run();
    expect(await totals()).toMatchObject({ calls: 19, turns: 0, signals: 0, tasks: 0 });
    expect(await db.$count(session)).toBe(0);
    expect(await db.$count(hookEvent)).toBe(0);
    expect((await totals()).cost).toBeCloseTo(0.1028881, 7);
  });

  it("drops the events of a disabled person", async () => {
    const who = await dana();
    await db.update(user).set({ disabledAt: new Date() }).where(eq(user.id, who.id));
    await send(db, who, CAPTURE);
    await run();
    expect(await totals()).toMatchObject({ calls: 0, turns: 0, tasks: 0 });
    expect(await db.$count(hookEvent)).toBe(0);
  });

  it("gives up on a session that keeps failing, and sets aside a note of it that holds nothing it said", async () => {
    const who = await dana();
    await send(db, who, CAPTURE);
    // Stands in for whatever fails a session next.
    await db.execute(sql`alter table turn add constraint refuses_turns check (false) not valid`);
    const notes: DroppedHookEvents[] = [];
    try {
      for (let i = 0; i < 5; i++) await processHookEvents(db, { prices, now: new Date(Date.now() + 5000), settleMs: 0, setAside: async (n) => notes.push(n) });
    } finally {
      await db.execute(sql`alter table turn drop constraint refuses_turns`);
    }
    expect(await db.$count(hookEvent)).toBe(0);
    expect(notes).toEqual([{ orgId: who.orgId, harness: "claude_code", sessionId: SESSION, events: CAPTURE.length, error: 'new row for relation "turn" violates check constraint "refuses_turns"' }]);
    expect(JSON.stringify(notes)).not.toContain("python3");
  });

  it("leaves a session the router captures to the router", async () => {
    const who = await dana();
    await db.insert(session).values({ orgId: who.orgId, userId: who.id, harness: "claude_code", externalSessionId: SESSION, firstCallAt: new Date(), lastCallAt: new Date() });
    await send(db, who, CAPTURE);
    await run();
    expect(await totals()).toMatchObject({ calls: 0, turns: 0, tasks: 0 });
    expect(await db.$count(hookEvent)).toBe(0);
  });

  it("waits a moment for events fired around the same time before taking a session's events", async () => {
    const who = await dana();
    await send(db, who, CAPTURE);
    expect(await processHookEvents(db, { prices, now: new Date(Date.now() - 60_000) })).toEqual({ sessions: 0, events: 0 });
    expect(await db.$count(hookEvent)).toBe(CAPTURE.length);
  });
});

// A Cursor session as the forwarder sends it (installer/tests/test_connect.py builds the same events
// from payloads shaped as Cursor's hooks reference documents them). No real Cursor session has been
// captured yet, so this holds the pipeline to the documented shape, not to Cursor itself.
describe("a Cursor session captured through its hooks", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 9, 7, 12, 0, s)).toISOString();
  const ev = (n: number, kind: FixtureEvent["kind"], data: Record<string, unknown>, id = `cur-${n}`) => ({ id, kind, harness: "cursor", sessionId: "c-1", at: at(n), data }) satisfies FixtureEvent;
  const place = { cwd: "/Users/dana/src/hook-demo", branch: "fix-add", repo: "acme/hook-demo" };
  const shell = (n: number, command: string, output: string, exitCode: number | null, ok: boolean | null, promptId = "g-1") =>
    ev(n, "tool", { input: { command }, output, exitCode, toolUseId: `t-${n}`, tool: "Shell", ok, promptId });
  const usage = { requestId: "g-1", model: "claude-sonnet-4-6", input: 300, output: 300, cacheRead: 800, cacheWrite: 100, cacheWrite1h: 0, promptId: "g-1", version: "3.11.0" };
  const SESSION = [
    ev(0, "session_start", { ...place, source: "agent" }),
    ev(1, "prompt", { ...place, promptId: "g-1", prompt: "The tests fail. Fix calc.py." }),
    shell(2, "python3 -m unittest -q", "FAIL: test_add\n\nFAILED (failures=1)", 1, true),
    ev(3, "tool", { input: { file_path: "/Users/dana/src/hook-demo/calc.py" }, output: "", exitCode: null, toolUseId: "t-3", tool: "Write", ok: true, promptId: "g-1" }),
    shell(4, "python3 -m unittest -q", "Ran 1 test\n\nOK", 0, true),
    ev(5, "stop", { promptId: "g-1", lastMessage: "Fixed: add now adds." }),
    ev(5, "usage", usage, "usage:g-1"),
    ev(6, "stop", { promptId: "g-1" }),
    ev(7, "session_end", { reason: "completed" }),
  ];
  const sonnet = Prices.of({ "claude-sonnet-4-6": { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6 } });
  const runCursor = () => processHookEvents(db, { prices: sonnet, now: new Date(Date.now() + 5000), settleMs: 0 });

  it("becomes a session, its turn, its evidence and a Tested card, with the turn's tokens as one call", async () => {
    const who = await dana();
    await send(db, who, SESSION);
    expect(await runCursor()).toEqual({ sessions: 1, events: SESSION.length });

    const [s] = await db.select().from(session);
    expect(s).toMatchObject({ capturedBy: "hooks", harness: "cursor", externalSessionId: "c-1", userId: who.id, repo: "acme/hook-demo", branch: "fix-add", turnCount: 1 });
    const [t] = await db.select().from(turn);
    expect(t).toMatchObject({ externalTurnId: "g-1", promptText: "The tests fail. Fix calc.py.", lastAssistantText: "Fixed: add now adds.", hasWork: true });
    const [card] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(card).toMatchObject({ status: "tested", ownerId: who.id, repo: "acme/hook-demo", harnesses: ["cursor"], prompts: 1 });
    const signals = await db.select({ kind: signal.kind, outcome: signal.outcome }).from(signal).orderBy(asc(signal.seq));
    expect(signals.map((x) => `${x.kind}:${x.outcome}`)).toEqual(["test_run:failure", "edit:success", "test_run:success"]);

    const [c] = await db.select().from(call);
    expect(c).toMatchObject({ litellmCallId: "cursor:g-1", turnId: t.id, taskId: card.id, model: "claude-sonnet-4-6", provider: null, inputTokens: 300, outputTokens: 300, cacheReadTokens: 800, cacheWriteTokens: 100 });
    expect(c.estimatedCost).toBeCloseTo(300 * 3e-6 + 300 * 15e-6 + 800 * 3e-7 + 100 * 3.75e-6, 9);
    expect((await db.select().from(session))[0].harnessVersion).toBe("3.11.0");
  });

  it("counts a run with no exit code only on what its output shows", async () => {
    const who = await dana();
    await send(db, who, [
      ev(1, "prompt", { ...place, promptId: "g-1", prompt: "Run the tests" }),
      // The output says nothing either way: no signal. Then it says the run passed.
      shell(2, "pytest -q", "collected 3 items", null, null),
      shell(3, "pytest -q", "3 passed in 0.02s", null, null),
    ]);
    await runCursor();
    const signals = await db.select({ kind: signal.kind, outcome: signal.outcome }).from(signal).orderBy(asc(signal.seq));
    expect(signals.map((x) => `${x.kind}:${x.outcome}`)).toEqual(["test_run:success"]);
  });

  it("changes nothing when the same events arrive again, as the turn's tokens do from two hooks", async () => {
    const who = await dana();
    await send(db, who, SESSION);
    await runCursor();
    await send(db, who, [...SESSION.map((e) => ({ ...e, id: `${e.id}-again` })), ev(6, "usage", usage, "usage:g-1-again")]);
    await runCursor();
    expect(await totals()).toMatchObject({ calls: 1, turns: 1, signals: 3, tasks: 1, input: 300, output: 300 });
  });
});
