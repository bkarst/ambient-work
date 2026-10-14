// Summaries (spec § Task detection and summarization), against a model that is always a stand-in.
import { summary, task, turn } from "@ambiently/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { flakyLoginTest, orderHistory, plannedRateLimit } from "../src/replay/scenarios";
import { summarizeTask, sweepSummaries } from "../src/summarizer";
import { replay, taskByKey, useDatabase } from "./db";

const db = useDatabase();

describe("summarizer", () => {
  // Built from parts so this file holds nothing a secret scanner would flag.
  const planted = `gh${"p_"}A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8`;
  const reply = (content: string) =>
    new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 900 } }), {
      headers: { "x-litellm-response-cost": "0.0004" },
    });
  const cfg = (fetchImpl: typeof fetch) => ({ proxyUrl: "http://proxy", apiKey: "sk-system", model: "small-model", fetch: fetchImpl });

  it("replaces the first-prompt title, records overhead, and never sends the transcript", async () => {
    await replay(db, flakyLoginTest());
    const t = await taskByKey(db, "PAY-2");
    let sent = "";
    const out = await summarizeTask(db, cfg(async (_url, init) => {
      sent = String(init!.body);
      return reply('{"title":"Fix flaky login test","description":"Froze the clock in the login test. PR opened.","keywords":["login","flaky"]}');
    }), t.id);
    expect(out?.title).toBe("Fix flaky login test");
    expect(await taskByKey(db, "PAY-2")).toMatchObject({ title: "Fix flaky login test", keywords: ["login", "flaky"], summaryDueAt: null, suggestion: null });
    expect(await db.select().from(summary)).toMatchObject([{ version: 1, model: "small-model", tokens: 900, cost: 0.0004 }]);
    expect(sent).toContain("Great. Commit it and open a PR.");
    // What the agent did in the earlier turn, so the description does not have to guess it.
    expect(sent).toContain("Agent: The test froze time incorrectly before; it now uses a fixed clock");
    expect(JSON.parse(sent)).toMatchObject({ reasoning_effort: "none", drop_params: true });
    expect(sent).not.toContain("tool_use");
    expect(sent.length).toBeLessThan(12_000);
  });

  it("asks Muse for its lowest reasoning setting, since it rejects none", async () => {
    await replay(db, flakyLoginTest());
    const t = await taskByKey(db, "PAY-2");
    let sent = "";
    await summarizeTask(db, { ...cfg(async (_url, init) => {
      sent = String(init!.body);
      return reply('{"title":"Fix flaky login test","description":"Froze the clock.","keywords":["login"]}');
    }), model: "muse-spark-1.3-contributor" }, t.id);
    expect(JSON.parse(sent)).toMatchObject({ model: "muse-spark-1.3-contributor", reasoning_effort: "minimal" });
  });

  it("retries invalid output once, then keeps the previous title", async () => {
    await replay(db, orderHistory());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    let calls = 0;
    const out = await summarizeTask(db, cfg(async () => (calls++, reply("not json"))), t.id);
    expect(out).toBeNull();
    expect(calls).toBe(2);
    expect((await taskByKey(db, t.key)).title).toBe(t.title);
  });

  it("does not retry output that was cut off at the output limit", async () => {
    await replay(db, orderHistory());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    let calls = 0;
    const cutOff = () =>
      new Response(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "Here's a thinking process:" } }], usage: { total_tokens: 700 } }));
    const out = await summarizeTask(db, cfg(async () => (calls++, cutOff())), t.id);
    expect(out).toBeNull();
    expect(calls).toBe(1);
    expect((await taskByKey(db, t.key)).title).toBe(t.title);
  });

  it("summarizes a task once when two sweeps overlap", async () => {
    await replay(db, orderHistory());
    let calls = 0;
    const slow = cfg(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 100));
      return reply('{"title":"Add empty state to order history","description":"Empty state added.","keywords":[]}');
    });
    const later = new Date(Date.now() + 10 * 60_000);
    const done = await Promise.all([sweepSummaries(db, slow, later), sweepSummaries(db, slow, later)]);
    expect(calls).toBe(1);
    expect(done.sort()).toEqual([0, 1]);
    expect(await db.$count(summary)).toBe(1);
  });

  it("turns a summary into a suggestion when the user has edited the title", async () => {
    await replay(db, plannedRateLimit());
    const t = await taskByKey(db, "PAY-1");
    await summarizeTask(db, cfg(async () => reply('{"title":"Rate limit uploads per key","description":"Limiter added; one test failing.","keywords":[]}')), t.id);
    const after = await taskByKey(db, "PAY-1");
    expect(after.title).toBe("Add rate limiting to upload API");
    expect(after.suggestion).toMatchObject({ title: "Rate limit uploads per key", description: "Limiter added; one test failing." });
  });

  it("masks a secret in the digest it sends and in what the summarizer returns", async () => {
    await replay(db, orderHistory());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    await db.update(turn).set({ promptText: `Deploy with ${planted}` }).where(eq(turn.taskId, t.id));
    let sent = "";
    const fetchImpl: typeof fetch = async (_url, init) => {
      sent = String(init!.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ title: "Deploy the order history page", description: `Deployed using ${planted}.`, keywords: [planted] }) } }], usage: { total_tokens: 300 } }));
    };
    await summarizeTask(db, { proxyUrl: "http://proxy", apiKey: "sk-system", model: "small-model", fetch: fetchImpl }, t.id);
    expect(sent).not.toContain(planted);
    const after = await taskByKey(db, t.key);
    expect(JSON.stringify([after, await db.select().from(summary)])).not.toContain(planted);
    expect(after.description).toBe("Deployed using [REDACTED:github-token].");
  });
});
