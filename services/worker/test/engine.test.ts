// Replay layer (spec § Testing strategy): scripted Claude Code, Codex and OpenCode traffic must produce the
// expected sessions, turns, signals and tasks end to end. Runs against a local Postgres database.
import { call, session, signal, task, taskContributor, taskLink, team, teamRepo, turn, user } from "@ambient/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { processCall } from "../src/engine";
import { averageFix, flakyLoginDeploy, flakyLoginTest, orderHistory, plannedRateLimit, question, unattributed, webhookRetry } from "../src/replay/scenarios";
import { bash, ClaudeCodeSim, CodexSim, edit, patchThenRun, sh, shiftRecords, shResult } from "../src/replay/sim";
import { replay, statusEvents, taskByKey, useDatabase } from "./db";

const db = useDatabase();

describe("auto-tracked task (scenario 1)", () => {
  it("creates one card and walks it to Completed on evidence", async () => {
    const results = await replay(db, flakyLoginTest());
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
    expect((await statusEvents(db, t.id)).map((e) => `${e.from}>${e.to}`)).toEqual(["in_progress>tested", "tested>completed"]);

    // Two prompts, two turns, one task.
    expect(results.filter((r) => r.newTurn)).toHaveLength(2);
    const turns = await db.select().from(turn).where(eq(turn.taskId, t.id)).orderBy(asc(turn.sequence));
    expect(turns.map((x) => x.promptText)).toEqual([expect.stringMatching(/^The login test/), "Great. Commit it and open a PR."]);
    expect(turns[1].lastAssistantText).toBe("Opened https://github.com/acme/payments-api/pull/481.");
  });

  it("makes card totals equal the sum of the session's calls, auxiliary and subagent calls included", async () => {
    const records = flakyLoginTest();
    await replay(db, records);
    const t = await taskByKey(db, "PAY-2");
    const calls = await db.select().from(call).where(eq(call.taskId, t.id));
    expect(calls).toHaveLength(records.length);
    expect(calls.filter((c) => c.auxiliary)).toHaveLength(1);
    expect(calls.filter((c) => c.agentId === "agent-a1")).toHaveLength(2);
    expect(t.estimatedCost).toBeCloseTo(records.reduce((sum, r) => sum + r.cost, 0), 8);
    expect(t.inputTokens).toBe(records.reduce((sum, r) => sum + r.input_tokens, 0));
    // Two prompts; nine tools run by the main agent and one by its subagent, each counted once.
    expect(t.prompts).toBe(2);
    expect(t.toolCalls).toBe(10);
    expect(calls.reduce((sum, c) => sum + c.toolCalls, 0)).toBe(10);

    const [dana] = await db.select().from(user).where(eq(user.email, "dana@acme.test"));
    expect(t.ownerId).toBe(dana.id);
    const contributors = await db.select().from(taskContributor).where(eq(taskContributor.taskId, t.id));
    expect(contributors).toMatchObject([{ userId: dana.id, calls: records.length }]);
    expect(contributors[0].estimatedCost).toBeCloseTo(t.estimatedCost, 8);
  });

  it("is idempotent on the call id: a replayed stream changes nothing", async () => {
    await replay(db, flakyLoginTest());
    const before = await taskByKey(db, "PAY-2");
    const again = await replay(db, flakyLoginTest());
    expect(again.every((r) => r.duplicate)).toBe(true);
    const after = await taskByKey(db, "PAY-2");
    expect(after.estimatedCost).toBe(before.estimatedCost);
    expect(await db.$count(signal)).toBe(6);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(1);
  });

  it("resumes the task from a new session on the same branch and ends Deployed", async () => {
    await replay(db, flakyLoginTest(), new Date(Date.now() - 3 * 60 * 60 * 1000));
    await replay(db, flakyLoginDeploy());
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(1);
    const t = await taskByKey(db, "PAY-2");
    expect(t.status).toBe("deployed");
    const links = await db.select().from(taskLink).where(eq(taskLink.taskId, t.id)).orderBy(asc(taskLink.createdAt));
    expect(links.map((l) => l.method)).toEqual(["auto", "branch"]);
    expect((await statusEvents(db, t.id)).at(-1)).toMatchObject({ from: "completed", to: "deployed", source: "rule" });
  });

  it("opens a follow-up task when work continues after Deployed", async () => {
    await replay(db, flakyLoginTest(), new Date(Date.now() - 3 * 60 * 60 * 1000));
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-1111-4c0a-9d6e-000000000009", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/payments-api", branch: "fix-flaky-login-test" });
    s.prompt("Deploy it.").agent("", [bash("./scripts/deploy.sh production", "ok")]).agent("Deployed.")
      .prompt("Now also freeze the clock in the signup test.").agent("", [edit("tests/test_signup.py")]).agent("Done.");
    await replay(db, s.records);
    const first = await taskByKey(db, "PAY-2");
    const followUp = await taskByKey(db, "PAY-3");
    expect(first.status).toBe("deployed");
    expect(followUp).toMatchObject({ status: "in_progress", followUpOfId: first.id });
  });
});

describe("planned, then executed (scenario 2)", () => {
  it("links a Codex session to the planned card by key and moves it to In progress", async () => {
    await replay(db, plannedRateLimit());
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(0);
    const t = await taskByKey(db, "PAY-1");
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
    await replay(db, [...header.records, ...branch.records]);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(0);
    expect((await taskByKey(db, "PAY-1")).status).toBe("in_progress");
    expect((await taskByKey(db, "WEB-1")).status).toBe("in_progress");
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
    const t = await taskByKey(db, "PAY-2");
    await db.update(task).set({ status: "planned", statusSource: "manual", fieldLocks: { status: true } }).where(eq(task.id, t.id));

    for (const r of records.slice(cut)) await processCall(db, r, r.payload as never);
    expect(await taskByKey(db, "PAY-2")).toMatchObject({ status: "planned", statusSource: "manual" });

    const { refreshStatus } = await import("../src/tasks");
    await db.update(task).set({ status: "in_progress", fieldLocks: {} }).where(eq(task.id, t.id));
    expect(await db.transaction((tx) => refreshStatus(tx, t.id))).toBe("completed");
  });
});

describe("questions, partial tests and unattributed traffic", () => {
  it("keeps a read-only session as a Question", async () => {
    await replay(db, question());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t).toMatchObject({ type: "question", status: "in_progress", key: "WEB-2" });
    expect(t.estimatedCost).toBeGreaterThan(0);
  });

  it("holds a partially tested task In progress with a badge", async () => {
    await replay(db, orderHistory());
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t).toMatchObject({ type: "task", status: "in_progress", flags: { partialTests: true }, branches: ["order-history"] });
  });

  it("records calls from an unknown key without creating a task", async () => {
    const records = unattributed();
    await replay(db, records);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(0);
    expect(await db.$count(call, isNull(call.userId))).toBe(records.length);
    const [s] = await db.select().from(session);
    expect(s).toMatchObject({ userId: null, currentTaskId: null, turnCount: 1 });
  });
});

describe.each(["responses", "messages", "chat"] as const)("OpenCode session on the %s format", (wire) => {
  it("becomes one card that reaches Tested, with its subagent and title calls rolled in", async () => {
    const records = webhookRetry(wire);
    const results = await replay(db, records);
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
    expect((await statusEvents(db, t.id)).map((e) => `${e.from}>${e.to}`)).toEqual(["in_progress>tested"]);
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

describe.each(["responses", "messages", "chat"] as const)("OpenCode 1.18.35 through Ambient Work's plugin, on the %s format", (wire) => {
  it("takes the branch, the repository and each command's exit code from the plugin, and survives a compaction, an interrupt and a rejected request", async () => {
    const records = averageFix({ wire });
    await replay(db, records);
    const [s] = await db.select().from(session).where(eq(session.harness, "opencode"));
    // Nothing in the conversation names the repository; the plugin does, so it gets its own board.
    expect(s).toMatchObject({ repo: "acme/oc-demo", branch: "fix-average", harnessVersion: "1.18.35", turnCount: 5 });
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    const [board] = await db.select().from(team).where(eq(team.id, t.teamId));
    expect(board.name).toBe("oc-demo");
    // The full run after the last edit passed, by its exit code alone.
    expect(t).toMatchObject({ status: "tested", repo: "acme/oc-demo", flags: {} });
    const kinds = (await db.select().from(signal).where(eq(signal.taskId, t.id)).orderBy(asc(signal.seq))).map((x) => `${x.kind}:${x.outcome}`);
    expect(kinds).toEqual([
      "test_run:failure", "edit:success", "test_run:success",
      "edit:success", "edit:success", "test_run:failure", "edit:success", "test_run:success", "commit:success",
      "test_run:success",
    ]);
    // The prompt after the interrupt arrived beside the cut-off command's result, and still opened a turn.
    const turns = await db.select().from(turn).where(eq(turn.sessionId, s.id)).orderBy(asc(turn.sequence));
    expect(turns.map((x) => x.promptText?.slice(0, 20))).toEqual(["The test fails. Run ", "Now add a function m", "Run the tests once m", "Run this shell comma", "Say hello."]);
    // The compaction counts as a call of its own, never a turn; the rejected request is a failed call.
    const calls = await db.select().from(call).where(eq(call.sessionId, s.id));
    expect(calls).toHaveLength(records.length);
    expect(calls.filter((c) => c.auxiliary)).toHaveLength(1);
    expect(calls.filter((c) => c.status === "failure")).toHaveLength(1);
    expect(new Set(calls.map((c) => c.route))).toEqual(new Set([{ responses: "/v1/responses", messages: "/v1/messages", chat: "/v1/chat/completions" }[wire]]));
  });

  it("without the plugin, reads the same session from the conversation alone", async () => {
    await replay(db, averageFix({ plugin: false, wire }));
    const [s] = await db.select().from(session).where(eq(session.harness, "opencode"));
    // No remote in any output: the directory's name stands in. The branch comes from git's own message.
    expect(s).toMatchObject({ repo: "oc-demo", branch: "fix-average" });
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    // The silent runs say nothing without their exit codes and leave no evidence. The card reaches
    // Tested only when the agent happens to run the suite where its output shows, after the compaction.
    const runs = await db.select({ outcome: signal.outcome, details: signal.details }).from(signal).where(and(eq(signal.taskId, t.id), eq(signal.kind, "test_run"))).orderBy(asc(signal.seq));
    expect(runs.map((r) => `${r.outcome}:${r.details.command}`)).toEqual([
      "failure:python3 -m unittest -q test_stats.py", "success:python3 -m unittest -q test_stats.py", "success:python3 -m unittest -q",
    ]);
    expect(t.status).toBe("tested");
  });
});

describe("segmentation", () => {
  const sim = () => new ClaudeCodeSim({ sessionId: "bbbb0000-0000-4000-8000-000000000001", litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: "/w/storefront" });

  it("continues the task for a prompt within 30 minutes and opens a new one after a longer gap", async () => {
    const s = sim();
    s.prompt("Rename the cart helper.").agent("", [edit("src/cart/total.ts")]).agent("Renamed.")
      .wait(10 * 60).prompt("Also update its tests.").agent("", [edit("src/cart/total.test.ts")]).agent("Updated.")
      .wait(45 * 60).prompt("Add a currency switcher to the header.").agent("", [edit("src/Header.tsx")]).agent("Added.");
    await replay(db, s.records);
    const tasks = await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt));
    expect(tasks.map((t) => t.title)).toEqual(["Rename the cart helper.", "Add a currency switcher to the header."]);
    expect(await db.$count(turn, eq(turn.taskId, tasks[0].id))).toBe(2);
    expect(tasks[0].estimatedCost + tasks[1].estimatedCost).toBeCloseTo(s.records.reduce((n, r) => n + r.cost, 0), 8);
  });

  /** A stand-in for the segmenter model: answers from a table, and records what it was asked. */
  const judge = (answers: Record<string, boolean>) => {
    const asked: string[] = [];
    const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const prompt = /New prompt: (.*)$/m.exec(body.messages[1].content)![1];
      asked.push(prompt);
      if (!(prompt in answers)) throw new Error(`unexpected question: ${prompt}`);
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ same_task: answers[prompt] }) } }] }), { status: 200 });
    };
    return { asked, cfg: { proxyUrl: "http://proxy.test", apiKey: "sk-test", model: "judge", fetch: fetch as typeof globalThis.fetch } };
  };

  it("lets the prompt's meaning decide, not the gap: an unrelated prompt minutes later opens a new task", async () => {
    const s = sim();
    s.prompt("Rename the cart helper.").agent("", [edit("src/cart/total.ts")]).agent("Renamed.")
      .wait(5 * 60).prompt("Add a currency switcher to the header, next to the account menu.").agent("", [edit("src/Header.tsx")]).agent("Added.")
      .wait(5 * 60).prompt("Now its tests.").agent("", [edit("src/Header.test.tsx")]).agent("Done.");
    const j = judge({ "Add a currency switcher to the header, next to the account menu.": false });
    await replay(db, s.records, new Date(), { model: j.cfg });
    const tasks = await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt));
    expect(tasks.map((t) => t.title)).toEqual(["Rename the cart helper.", "Add a currency switcher to the header, next to the account menu."]);
    // The short follow-up continued the new task without a question to the model.
    expect(j.asked).toEqual(["Add a currency switcher to the header, next to the account menu."]);
    expect(await db.$count(turn, eq(turn.taskId, tasks[1].id))).toBe(2);
  });

  it("keeps a related prompt on the task however long the gap, and falls back to the old rules when the model fails", async () => {
    const s = sim();
    s.prompt("Rename the cart helper.").agent("", [edit("src/cart/total.ts")]).agent("Renamed.")
      .wait(3 * 60 * 60).prompt("The cart helper rename broke the checkout page, please fix it.").agent("", [edit("src/checkout.tsx")]).agent("Fixed.")
      .wait(3 * 60 * 60).prompt("Add a currency switcher to the header, next to the account menu.").agent("", [edit("src/Header.tsx")]).agent("Added.");
    const j = judge({ "The cart helper rename broke the checkout page, please fix it.": true });
    await replay(db, s.records, new Date(), { model: j.cfg });
    const tasks = await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt));
    // The third prompt made the stand-in throw; with no verdict the 30-minute rule applied and opened a task.
    expect(tasks.map((t) => t.title)).toEqual(["Rename the cart helper.", "Add a currency switcher to the header, next to the account menu."]);
    expect(await db.$count(turn, eq(turn.taskId, tasks[0].id))).toBe(2);
  });
});

describe("project boards", () => {
  const remote = "origin\tgit@github.com:acme/pay-tools.git (fetch)\norigin\tgit@github.com:acme/pay-tools.git (push)";

  it("opens a board for a project nobody mapped, and keeps it when the repository's full name turns up", async () => {
    const a = new ClaudeCodeSim({ sessionId: "dddd0000-0000-4000-8000-000000000001", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/pay-tools" });
    a.prompt("Add a retry helper.").agent("", [edit("src/retry.ts")]).agent("Added.");
    await replay(db, a.records);
    // Payments has PAY, so pay-tools cannot take it: the initials are next.
    const [board] = await db.select().from(team).where(eq(team.name, "pay-tools"));
    expect(board.keyPrefix).toBe("PT");
    expect(await db.select().from(teamRepo).where(eq(teamRepo.teamId, board.id))).toMatchObject([{ repo: "pay-tools" }]);

    // A later session there learns the remote; the board is the same and the mapping takes the full name.
    const b = new ClaudeCodeSim({ sessionId: "dddd0000-0000-4000-8000-000000000002", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/pay-tools" });
    b.prompt("Document it.").agent("", [bash("git remote -v", remote), edit("README.md")]).agent("Done.")
      .wait(60 * 60).prompt("Add a timeout option to the retry helper.").agent("", [edit("src/retry.ts")]).agent("Done.");
    await replay(db, b.records);
    const tasks = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(tasks).toHaveLength(3);
    expect(tasks.every((t) => t.teamId === board.id)).toBe(true);
    expect(tasks.map((t) => t.key).sort()).toEqual(["PT-1", "PT-2", "PT-3"]);
    expect(await db.select().from(teamRepo).where(eq(teamRepo.teamId, board.id))).toMatchObject([{ repo: "acme/pay-tools" }]);
    expect(await db.$count(team)).toBe(3);
  });

  it("counts each call under the board its work is on, not the team its key names", async () => {
    const [web] = await db.select().from(team).where(eq(team.keyPrefix, "WEB"));
    const s = new ClaudeCodeSim({ sessionId: "dddd0000-0000-4000-8000-000000000003", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/storefront" });
    s.prompt("Fix the cart badge count.").agent("", [edit("src/CartBadge.tsx")]).agent("Fixed.");
    await replay(db, s.records);
    // Her key is on Payments, but the storefront is Web's.
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t.teamId).toBe(web.id);
    expect(await db.select({ teamId: call.teamId }).from(call)).toEqual(s.records.map(() => ({ teamId: web.id })));
  });
});

describe("compaction", () => {
  it("counts the compaction call's cost without letting it start a turn or become the turn's reply", async () => {
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-8888-4c0a-9d6e-000000000008", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/payments-api" });
    s.prompt("Fix the failing test in calc.").agent("", [edit("calc.py"), bash("pytest -q", "2 passed in 0.01s")]).agent("Fixed: add() was subtracting.");
    s.compact().prompt("Now add a subtract function.").agent("", [edit("calc.py")]).agent("Added subtract().");
    await replay(db, s.records);

    const turns = await db.select().from(turn).orderBy(asc(turn.sequence));
    expect(turns.map((x) => [x.promptText, x.lastAssistantText])).toEqual([
      ["Fix the failing test in calc.", "Fixed: add() was subtracting."],
      ["Now add a subtract function.", "Added subtract()."],
    ]);
    expect(await db.$count(call, eq(call.auxiliary, true))).toBe(1);
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t.estimatedCost).toBeCloseTo(s.records.reduce((n, r) => n + r.cost, 0), 8);
    // The later edit put the task back from Tested.
    expect(t.status).toBe("in_progress");
    const [sess] = await db.select().from(session);
    expect(sess.providerAccountId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("Codex 0.160", () => {
  const codex = () => new CodexSim({ sessionId: "01a111fe-7777-7000-8000-000000000016", litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: "/Users/lee/src/payments-api" });

  it("reaches Tested when one script patches a file and runs the tests, and prints the result object", async () => {
    const s = codex();
    s.prompt("Fix the failing test in calc.")
      .agent("", [shResult("cat calc.py test_calc.py", "def add(a, b):\n    return a - b\n")])
      .agent("", [patchThenRun("/Users/lee/src/payments-api/calc.py", "python3 -m unittest", "..\n----------------------------------------------------------------------\nRan 2 tests in 0.001s\n\nOK\n")])
      .agent("Fixed.");
    await replay(db, s.records);
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t).toMatchObject({ status: "tested", type: "task" });
    const signals = await db.select({ kind: signal.kind, outcome: signal.outcome, details: signal.details }).from(signal).orderBy(asc(signal.seq));
    expect(signals).toMatchObject([
      { kind: "edit", outcome: "success", details: { files: ["/Users/lee/src/payments-api/calc.py"] } },
      { kind: "test_run", outcome: "success", details: { command: "python3 -m unittest", runner: "unittest" } },
    ]);
    // The account the plan session ran on, from the header a ChatGPT sign-in sends.
    expect((await db.select().from(session))[0].providerAccountId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("holds the task In progress when the run its script printed exited non-zero", async () => {
    const s = codex();
    s.prompt("Fix the failing test in calc.")
      .agent("", [patchThenRun("/Users/lee/src/payments-api/calc.py", "python3 -m unittest", "F.\nFAILED (failures=1)\n", true)])
      .agent("Still failing.");
    await replay(db, s.records);
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t.status).toBe("in_progress");
    expect(await db.select({ kind: signal.kind, outcome: signal.outcome }).from(signal).orderBy(asc(signal.seq))).toEqual([
      { kind: "edit", outcome: "success" },
      { kind: "test_run", outcome: "failure" },
    ]);
  });
});

describe("Codex turn ids", () => {
  it("opens a turn where the harness says one began, and nowhere else", async () => {
    const s = new CodexSim({ sessionId: "01a10f74-7777-7000-8000-000000000007", litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: "/Users/lee/src/payments-api" });
    s.prompt("Fix the failing test in calc.")
      .agent("Looking at it.")
      // User text inside the running turn: the same turn id, so no new turn.
      .inject("Also keep the function names as they are.")
      .agent("", [sh("pytest -q", "2 passed in 0.01s")])
      // The user interrupts and types again, so the prompt sits beside a tool result: a new turn id.
      .prompt("Now add a subtract function.")
      .agent("Added.");
    await replay(db, s.records);
    const turns = await db.select().from(turn).orderBy(asc(turn.sequence));
    expect(turns.map((x) => x.promptText)).toEqual(["Fix the failing test in calc.", "Now add a subtract function."]);
    expect(new Set(turns.map((x) => x.externalTurnId)).size).toBe(2);
  });
});

describe("text Postgres refuses", () => {
  // A NUL, or half of an emoji cut off with a long output, failed every delivery of the call carrying
  // it, and Codex resends the conversation, so every later call in its session too.
  const where = { litellmUserId: "user-lee", litellmTeamId: "team-payments", cwd: "/Users/lee/src/payments-api" };
  it.each([
    ["Claude Code", () => new ClaudeCodeSim({ ...where, sessionId: "5f0c2a9e-1111-4c0a-9d6e-0000000000b1" })],
    ["Codex", () => new CodexSim({ ...where, sessionId: "01a10f74-7777-7000-8000-0000000000b1" })],
  ] as const)("is replaced, and the session goes on (%s)", async (_, sim) => {
    const s = sim();
    s.prompt("Why won't hero.jpg open? It starts \uFFFD\u0000\u0010JFIF and ends \ud83d").agent("It is cut short.")
      .prompt("Thanks, fetch it again.").agent("Fetched.");
    await replay(db, s.records);
    const turns = await db.select().from(turn).orderBy(asc(turn.sequence));
    expect(turns.map((x) => x.promptText)).toEqual(["Why won't hero.jpg open? It starts \uFFFD\uFFFD\u0010JFIF and ends \uFFFD", "Thanks, fetch it again."]);
  });
});
