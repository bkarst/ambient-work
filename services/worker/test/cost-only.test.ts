// Calls that are counted and go no further: the product's own model calls, and every call while the
// kill switch is on (spec § Testing strategy, Safe rollout).
import { call, org, session, task, turn } from "@ambiently/db";
import { eq, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { processCall } from "../src/engine";
import type { CallRecord } from "../src/record";
import { flakyLoginTest, orderHistory } from "../src/replay/scenarios";
import { ClaudeCodeSim } from "../src/replay/sim";
import { sweepSummaries } from "../src/summarizer";
import { replay, useDatabase } from "./db";

const db = useDatabase();

describe("kill switch", () => {
  it("records calls with their cost and does nothing else until it is lifted", async () => {
    await replay(db, orderHistory());
    const [before] = await db.select().from(task).where(eq(task.origin, "auto"));
    const callsBefore = await db.$count(call);
    await db.update(org).set({ killSwitch: true });

    // A whole new session, and more work on the existing one, arrive while it is on.
    const records = flakyLoginTest();
    const out = await replay(db, records);
    expect(out.every((r) => r.paused && !r.sessionId)).toBe(true);
    expect(await db.$count(session)).toBe(1);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(1);
    expect((await db.select().from(task).where(eq(task.id, before.id)))[0]).toMatchObject({ status: before.status, title: before.title, estimatedCost: before.estimatedCost });
    // Cost capture goes on: every call is there, attributed to its user, with its cost.
    const paused = await db.select().from(call).where(isNull(call.sessionId));
    expect(paused).toHaveLength(records.length);
    expect(await db.$count(call)).toBe(callsBefore + records.length);
    expect(paused.every((c) => c.userId && c.teamId)).toBe(true);
    expect(paused.reduce((n, c) => n + c.estimatedCost, 0)).toBeCloseTo(records.reduce((n, r) => n + r.cost, 0), 8);

    // No summaries either, although one is due.
    let asked = 0;
    const cfg = { proxyUrl: "http://proxy", apiKey: "sk-system", model: "small-model", fetch: (async () => (asked++, new Response("{}"))) as typeof fetch };
    const later = new Date(Date.now() + 10 * 60_000);
    expect(await sweepSummaries(db, cfg, later)).toBe(0);
    expect(asked).toBe(0);

    await db.update(org).set({ killSwitch: false });
    const again = new ClaudeCodeSim({ sessionId: "5f0c2a9e-4444-4c0a-9d6e-000000000044", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/payments-api" });
    again.prompt("Bump the lockfile.").agent("Done.");
    await replay(db, again.records);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(2);
  });
});

describe("the product's own calls", () => {
  // The summarizer's request as the callback reports it once it has been through the proxy.
  const ownCall = (over: Partial<CallRecord> = {}): CallRecord => ({
    v: 1, call_id: "summarizer-call-1", status: "success", route: "/v1/chat/completions", call_type: "acompletion",
    model: "small-model", provider: "openrouter", input_tokens: 600, output_tokens: 80, cache_read_tokens: 0, cache_write_tokens: 0,
    cost: 0.0004, started_at: "2026-10-06T10:00:00.000Z", ended_at: "2026-10-06T10:00:02.000Z",
    key_hash: "hash-system", key_alias: null, litellm_user_id: "ambient-work-system", litellm_team_id: null, litellm_org_id: null,
    headers: { "user-agent": "node" }, account_uuid: null, overhead: "summarizer", payload_ref: null, error: null,
    payload: {
      request: { model: "small-model", messages: [{ role: "system", content: "You maintain the title" }, { role: "user", content: "Current title: Fix the login test" }] },
      response: { choices: [{ message: { role: "assistant", content: "{}" } }] },
    },
    ...over,
  });

  it("records its own call as overhead, with no session, turn or task", async () => {
    const tasksBefore = await db.$count(task);
    const out = await processCall(db, ownCall(), ownCall().payload as never);
    expect(out).toMatchObject({ duplicate: false, overhead: "summarizer" });
    expect(await db.select().from(call)).toMatchObject([{ overhead: "summarizer", estimatedCost: 0.0004, sessionId: null, taskId: null, userId: null }]);
    expect(await db.$count(session)).toBe(0);
    expect(await db.$count(turn)).toBe(0);
    expect(await db.$count(task)).toBe(tasksBefore);
  });

  it("ignores the overhead tag on a call that is not under the system key", async () => {
    const tagged = ownCall({ litellm_user_id: "user-dana", litellm_team_id: "team-payments" });
    const out = await processCall(db, tagged, tagged.payload as never);
    expect(out.overhead).toBeUndefined();
    expect(await db.select().from(call)).toMatchObject([{ overhead: null }]);
    expect(await db.$count(session)).toBe(1);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(1);
  });
});
