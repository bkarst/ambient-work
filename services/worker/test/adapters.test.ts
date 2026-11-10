import { versionStatus } from "@ambiently/db/constants";
import { describe, expect, it } from "vitest";
import { outerDir, pickAdapter, reportedContext, withReportedExitCodes } from "../src/adapters";
import { callRecordSchema, type CallRecord } from "../src/record";
import { averageFix, flakyLoginTest, plannedRateLimit, webhookRetry } from "../src/replay/scenarios";
import { bash, ClaudeCodeSim, edit, mcpPrCreate } from "../src/replay/sim";
import { extractSignals } from "../src/signals";
import { advance, fallbackTitle, newTurnPrompt } from "../src/turns";

const rules = { testCommands: [], deployCommands: [] };

function record(over: Partial<CallRecord> & { headers?: Record<string, string>; route?: string }): CallRecord {
  return callRecordSchema.parse({ v: 1, call_id: "c1", status: "success", started_at: "2026-10-05T10:00:00Z", ...over });
}

describe("Claude Code adapter", () => {
  const records = flakyLoginTest();
  const main = records.filter((r) => !r.headers["x-claude-code-agent-id"] && (r.payload!.request as { tools?: unknown }).tools);

  it("reads session and agent ids from headers", () => {
    const sub = records.find((r) => r.headers["x-claude-code-agent-id"])!;
    const adapter = pickAdapter(sub, sub.payload!.request);
    expect(adapter.id).toBe("claude_code");
    const t = adapter.transcript(sub, sub.payload!.request);
    expect(adapter.session(sub, sub.payload!.request, t)).toEqual({
      sessionId: "5f0c2a9e-1111-4c0a-9d6e-000000000001", inferred: false, agentId: "agent-a1", parentAgentId: null,
    });
  });

  it("reads the plan account from the record, which keeps it when the body never arrives", () => {
    const adapter = pickAdapter(main[0], undefined);
    expect(adapter.id).toBe("claude_code");
    const account = { provider: "anthropic", id: expect.stringMatching(/^[0-9a-f-]{36}$/) };
    expect(adapter.account?.(main[0], undefined)).toMatchObject(account);
    // Records from before the callback lifted it out carry it only in metadata.user_id.
    const older = { ...main[0], account_uuid: null };
    expect(adapter.account?.(older, main[0].payload!.request)).toMatchObject(account);
    expect(adapter.account?.(older, { metadata: { user_id: "user_abc_session_1" } })).toBeNull();
  });

  describe("compaction, as captured from 2.1.291", () => {
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-9999-4c0a-9d6e-000000000009", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/payments-api" });
    s.prompt("Fix the failing test.").agent("", [edit("calc.py"), bash("pytest -q", "2 passed in 0.01s")]).agent("Fixed.");
    s.compact().prompt("Now add a subtract function.").agent("Added.");
    const [, , compaction, next] = s.records;
    const adapter = pickAdapter(compaction, compaction.payload!.request);

    it("classes the compaction call as auxiliary although it carries the tool list", () => {
      const t = adapter.transcript(compaction, compaction.payload!.request);
      expect(t.hasTools).toBe(true);
      expect(adapter.isAuxiliary(t)).toBe(true);
      expect(adapter.isAuxiliary(adapter.transcript(next, next.payload!.request))).toBe(false);
    });

    it("takes the next prompt without the /compact record in front of it", () => {
      const t = adapter.transcript(next, next.payload!.request);
      expect(newTurnPrompt(t.messages, t.messages.slice(-1), adapter)).toBe("Now add a subtract function.");
    });

    it("does not read the summary that replaces the history as a prompt", () => {
      const t = adapter.transcript(next, next.payload!.request);
      expect(newTurnPrompt(t.messages.slice(0, 1), t.messages.slice(0, 1), adapter)).toBeNull();
    });
  });

  it("falls back to the session id inside metadata.user_id", () => {
    const body = { messages: [{ role: "user", content: "hi" }], metadata: { user_id: "user_abc_account_1_session_0f8fad5b-d9cb-469f-a165-70867728950e" } };
    const rec = record({ route: "/v1/messages", headers: { "user-agent": "claude-cli/1.0.0" } });
    const adapter = pickAdapter(rec, body);
    expect(adapter.session(rec, body, adapter.transcript(rec, body))?.sessionId).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
  });

  it("classifies tool-less calls as auxiliary", () => {
    const aux = records[0];
    const adapter = pickAdapter(aux, aux.payload!.request);
    expect(adapter.isAuxiliary(adapter.transcript(aux, aux.payload!.request))).toBe(true);
    expect(adapter.isAuxiliary(adapter.transcript(main[0], main[0].payload!.request))).toBe(false);
  });

  it("starts a turn on user-written text only, with injected reminders stripped", () => {
    const adapter = pickAdapter(main[0], main[0].payload!.request);
    const first = adapter.transcript(main[0], main[0].payload!.request);
    const a = advance(first.messages, undefined, main[0].started_at);
    expect(newTurnPrompt(first.messages, a.fresh, adapter)).toMatch(/^The login test in tests\/test_login.py is flaky/);

    // The second call's newest message is a tool result: same turn.
    const second = adapter.transcript(main[1], main[1].payload!.request);
    const b = advance(second.messages, a.mark!, main[1].started_at);
    expect(b.fresh).toHaveLength(2);
    expect(newTurnPrompt(second.messages, b.fresh, adapter)).toBeNull();
    // A retry of the same request has nothing new.
    expect(advance(second.messages, b.mark!, main[1].started_at).fresh).toHaveLength(0);
  });

  it("ignores messages the harness injects as the user", () => {
    const adapter = pickAdapter(main[0], main[0].payload!.request);
    expect(adapter.userText("<system-reminder>todo list is empty</system-reminder>")).toBe("");
    expect(adapter.userText("<task-notification>build finished</task-notification>")).toBe("");
    expect(adapter.userText("<command-name>/review</command-name><command-args>481</command-args>")).toBe("/review 481");
  });

  it("still reads the environment from the system prompt, where older releases put it", () => {
    const body = { system: "# Environment\n - Working directory: /w/api\ngitStatus: Current branch: fix-1\n", messages: [{ role: "user", content: "hi" }], tools: [{ name: "Bash" }] };
    const rec = record({ route: "/v1/messages", headers: { "x-claude-code-session-id": "s" } });
    const adapter = pickAdapter(rec, body);
    expect(adapter.context(adapter.transcript(rec, body))).toEqual({ cwd: "/w/api", branch: "fix-1" });
  });

  it("reads working directory and branch from the first user message's environment reminder", () => {
    const adapter = pickAdapter(main[0], main[0].payload!.request);
    expect(adapter.context(adapter.transcript(main[0], main[0].payload!.request))).toEqual({
      cwd: "/Users/dana/src/payments-api", branch: "main",
    });
  });

  it("reads the environment from a system message among the messages, as 2.1.292 sends it", () => {
    // Captured from 2.1.292 with server-side threads: the request holds only its new messages, and
    // the environment is a `system` message (beta mid-conversation-system) that can arrive with any
    // of them, not with the session's first.
    const body = {
      system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.292" }],
      thread: { type: "continue", previous_message_id: "msg_01" },
      messages: [
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
        {
          role: "system",
          content: [
            { type: "text", text: "# Environment\nYou have been invoked in the following environment: \n - Primary working directory: /Users/dana/src/payments-api\n - Is a git repository: true\n" },
            { type: "tool_addition", tools: [{ name: "Read" }] },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "<system-reminder>\ngitStatus: Current branch: main\n</system-reminder>" },
            { type: "text", text: "now fix the adapter" },
          ],
        },
      ],
    };
    const rec = record({ route: "/v1/messages", headers: { "x-claude-code-session-id": "s" } });
    const adapter = pickAdapter(rec, body);
    expect(adapter.context(adapter.transcript(rec, body))).toEqual({ cwd: "/Users/dana/src/payments-api", branch: "main" });
  });

  it("keeps the project's directory when the agent moves about inside it", () => {
    const rec = record({ route: "/v1/messages", headers: { "x-claude-code-session-id": "s" } });
    const env = (text: string) => ({ role: "system", content: [{ type: "text", text: `# Environment\n - Primary working directory: ${text}\n` }] });
    const user = { role: "user", content: [{ type: "text", text: "go on" }] };
    const ctx = (dir: string) => {
      const body = { system: "", messages: [env(dir), user] };
      const a = pickAdapter(rec, body);
      return a.context(a.transcript(rec, body)).cwd;
    };
    expect(ctx("/Users/dana/src/payments-api/services/worker (was /Users/dana/src/payments-api)")).toBe("/Users/dana/src/payments-api");
    expect(ctx("/Users/dana/src/payments-api (was /Users/dana/src/payments-api/services/worker)")).toBe("/Users/dana/src/payments-api");
    // Two unrelated directories: the earlier one stands.
    expect(ctx("/tmp/scratch (was /Users/dana/src/payments-api)")).toBe("/Users/dana/src/payments-api");
    expect(ctx("/Users/dana/src/payments-api/apps/web/src/app/(app)")).toBe("/Users/dana/src/payments-api/apps/web/src/app/(app)");
    expect(outerDir("/a/b", "/a/bc")).toBe("/a/b");
  });

  it("takes a repository only from git run in the session's own directory", () => {
    const s = new ClaudeCodeSim({ sessionId: "cccc0000-0000-4000-8000-000000000001", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/w/api" });
    const remote = (url: string) => `origin\t${url} (fetch)\norigin\t${url} (push)`;
    s.prompt("Compare our remotes.")
      .agent("", [bash("cd /tmp/runner-images && git remote -v", remote("git@github.com:actions/runner-images.git"))])
      .agent("", [bash("git -C ../other remote -v", remote("https://github.com/acme/other.git"))])
      .agent("", [bash("grep -rn github.com test/", "test/fixtures.ts:3: const url = 'git@github.com:acme/fixture.git'")])
      .agent("", [bash("git remote -v", remote("git@github.com:acme/payments-api.git"))])
      .agent("Done.");
    const last = s.records.at(-1)!;
    const all = pickAdapter(last, last.payload!.request).transcript(last, last.payload!.request).messages;
    const results = all.filter((m) => m.parts.some((p) => p.type === "tool_result"));
    expect(results).toHaveLength(4);
    // Elsewhere, elsewhere, a URL in a file's text, and finally git itself.
    expect(results.map((m) => extractSignals(all, [m], rules).repo)).toEqual([null, null, null, "acme/payments-api"]);
  });

  it("extracts signals from the whole scripted session", () => {
    const last = main[main.length - 1];
    const adapter = pickAdapter(last, last.payload!.request);
    const t = adapter.transcript(last, last.payload!.request);
    const found = extractSignals(t.messages, t.messages, rules);
    expect(found.signals.map((s) => `${s.kind}:${s.outcome}${s.partial ? ":partial" : ""}`)).toEqual([
      "edit:success", "test_run:success:partial", "test_run:success", "commit:success", "push:success", "pr_opened:success",
    ]);
    expect(found).toMatchObject({ hasWork: true, branch: "fix-flaky-login-test", repo: "acme/payments-api" });
    expect(found.signals.find((s) => s.kind === "commit")!.details.sha).toBe("3f9c2ab");
    expect(found.signals.find((s) => s.kind === "pr_opened")!.details).toMatchObject({ url: "https://github.com/acme/payments-api/pull/481", number: 481 });
  });

  // spec/github-integration.md § What Ambiently already sees: a pull request opened through a GitHub
  // MCP tool, and a merge that names the pull request by number alone.
  it("reads a pull request opened through a GitHub MCP tool, by tool name, and ignores tools that only read", () => {
    const s = new ClaudeCodeSim({ sessionId: "aaaa0000-0000-4000-8000-0000000000a1", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/w/payments-api", branch: "retry-uploads" });
    s.prompt("Open a PR for this branch.")
      .agent("", [{ name: "mcp__github__get_pull_request", input: { owner: "acme", repo: "payments-api", pullNumber: 480 }, result: JSON.stringify({ number: 480, html_url: "https://github.com/acme/payments-api/pull/480" }) }])
      .agent("", [mcpPrCreate("acme/payments-api", 482, "Retry uploads", "retry-uploads")])
      .agent("Opened.");
    const last = s.records.at(-1)!;
    const adapter = pickAdapter(last, last.payload!.request);
    const t = adapter.transcript(last, last.payload!.request);
    const found = extractSignals(t.messages, t.messages, rules);
    expect(found.signals.map((x) => x.kind)).toEqual(["pr_opened"]);
    expect(found.signals[0].details).toMatchObject({ tool: "mcp__github__create_pull_request", url: "https://github.com/acme/payments-api/pull/482", number: 482 });
    expect(found.hasWork).toBe(true);
  });

  it("keeps the pull request number from gh pr merge when no URL is printed", () => {
    const s = new ClaudeCodeSim({ sessionId: "aaaa0000-0000-4000-8000-0000000000a2", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/w/payments-api" });
    s.prompt("Merge it.").agent("", [bash("gh pr merge 481 --squash", "✓ Squashed and merged pull request #481")]).agent("Merged.");
    const last = s.records.at(-1)!;
    const adapter = pickAdapter(last, last.payload!.request);
    const t = adapter.transcript(last, last.payload!.request);
    const found = extractSignals(t.messages, t.messages, rules);
    expect(found.signals.map((x) => x.kind)).toEqual(["pr_merged"]);
    expect(found.signals[0].details).toMatchObject({ url: null, number: 481 });
  });
});

describe("Codex adapter", () => {
  const records = plannedRateLimit();

  it("reads the session id from the turn metadata header and the cwd from the environment context", () => {
    const rec = records[0];
    const adapter = pickAdapter(rec, rec.payload!.request);
    expect(adapter.id).toBe("codex");
    const t = adapter.transcript(rec, rec.payload!.request);
    expect(adapter.session(rec, rec.payload!.request, t)?.sessionId).toBe("0199c1d2-2222-7abc-8def-000000000002");
    expect(adapter.context(t).cwd).toBe("/Users/dana/src/payments-api");
    expect(newTurnPrompt(t.messages, t.messages, adapter)).toMatch(/^PAY-1: Add rate limiting/);
  });

  it("reads commands out of code-mode scripts, and file writes out of the shell", () => {
    const rec = records[records.length - 1];
    const adapter = pickAdapter(rec, rec.payload!.request);
    const t = adapter.transcript(rec, rec.payload!.request);
    expect(adapter.isAuxiliary(t)).toBe(false);
    const found = extractSignals(t.messages, t.messages, rules);
    expect(found.signals.map((s) => `${s.kind}:${s.outcome}`)).toEqual(["edit:success", "test_run:failure"]);
    // The heredoc body mentions pytest and is not a command; both written files are found.
    expect(found.signals[0].details.files).toEqual(["src/api/limiter.py", "src/api/upload.py"]);
  });

  it("is recognized from the request body when a proxy drops the headers", () => {
    const rec = { ...records[0], headers: {} };
    const adapter = pickAdapter(rec, rec.payload!.request);
    expect(adapter.id).toBe("codex");
    expect(adapter.session(rec, rec.payload!.request, adapter.transcript(rec, rec.payload!.request))?.sessionId).toBe("0199c1d2-2222-7abc-8def-000000000002");
  });

  it("still parses the function-call shape of older releases", () => {
    const body = {
      instructions: "You are Codex.",
      tools: [{ type: "function", name: "shell" }],
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "fix it" }] },
        { type: "function_call", call_id: "c1", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "pytest -q"] }) },
        { type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: "3 passed", metadata: { exit_code: 0 } }) },
        { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/a.py\n@@\n-x\n+y\n*** End Patch" },
        { type: "custom_tool_call_output", call_id: "c2", output: "Success. Updated the following files:\nM src/a.py" },
      ],
    };
    const rec = record({ route: "/v1/responses", headers: { "x-codex-turn-metadata": '{"session_id":"s1"}' } });
    const adapter = pickAdapter(rec, body);
    const t = adapter.transcript(rec, body);
    const found = extractSignals(t.messages, t.messages, rules);
    expect(found.signals.map((s) => `${s.kind}:${s.outcome}`)).toEqual(["test_run:success", "edit:success"]);
    expect(found.signals[1].details.files).toEqual(["src/a.py"]);
  });
});

describe.each(["responses", "messages", "chat"] as const)("OpenCode adapter on the %s format", (wire) => {
  const records = webhookRetry(wire);
  const parsed = (rec: CallRecord) => {
    const adapter = pickAdapter(rec, rec.payload!.request);
    const t = adapter.transcript(rec, rec.payload!.request);
    return { adapter, t, ref: adapter.session(rec, rec.payload!.request, t) };
  };
  const hasTools = (r: CallRecord) => "tools" in (r.payload!.request as object);
  const main = records.filter((r) => !r.headers["x-opencode-parent-session-id"] && hasTools(r));

  it("reads the session id from its header and rolls a child session up into its parent", () => {
    const first = parsed(main[0]);
    expect(first.adapter.id).toBe("opencode");
    expect(first.ref).toEqual({ sessionId: "ses_eeee82e00ffePDzAk6IB000006", inferred: false, agentId: null, parentAgentId: null });
    const sub = parsed(records.find((r) => r.headers["x-opencode-parent-session-id"])!);
    expect(sub.ref).toEqual({ sessionId: "ses_eeee82e00ffePDzAk6IB000006", inferred: false, agentId: "ses_eeee6995bffe72pJTRt0000007", parentAgentId: "main" });
  });

  it("starts a turn on the prompt without the quotes `opencode run` adds, and reads the cwd from <env>", () => {
    const { adapter, t } = parsed(main[0]);
    expect(newTurnPrompt(t.messages, t.messages, adapter)).toBe("The webhook sender gives up after one failed delivery. Add a retry with backoff and cover it with a test.");
    expect(adapter.context(t)).toEqual({ cwd: "/Users/dana/src/payments-api", branch: null });
    expect(adapter.isAuxiliary(t)).toBe(false);
  });

  it("classifies the title call as auxiliary", () => {
    const { adapter, t } = parsed(records.find((r) => !hasTools(r))!);
    expect(adapter.id).toBe("opencode");
    expect(adapter.isAuxiliary(t)).toBe(true);
  });

  it("extracts edits, test runs, the branch and the commit from output that carries no exit code", () => {
    const { t } = parsed(main[main.length - 1]);
    const found = extractSignals(t.messages, t.messages, rules);
    expect(found.signals.map((s) => `${s.kind}:${s.outcome}`)).toEqual([
      "edit:success", "edit:success", "test_run:failure", "edit:success", "test_run:success", "commit:success",
    ]);
    expect(found.signals[0].details.files).toEqual(["/Users/dana/src/payments-api/src/webhooks/sender.py"]);
    expect(found).toMatchObject({ hasWork: true, branch: "webhook-retry", repo: "acme/payments-api" });
  });
});

describe("OpenCode adapter", () => {
  const messages = (command: string, output: string, extra: object = {}) => ({
    system: [{ type: "text", text: "You are OpenCode." }],
    tools: [{ name: "bash" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: { command } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: output, ...extra }] },
    ],
  });
  const rec = record({ route: "/v1/messages", key_hash: "k1", headers: { "user-agent": "opencode/1.18.34 ai-sdk/provider-utils/4.0.46 runtime/bun/1.3.14", "x-opencode-session-id": "ses_1" } });
  const signals = (body: object) => {
    const adapter = pickAdapter(rec, body);
    const t = adapter.transcript(rec, body);
    return extractSignals(t.messages, t.messages, { testCommands: [], deployCommands: ["^\\./deploy\\.sh"] }).signals.map((s) => `${s.kind}:${s.outcome}`);
  };

  it("does not take an unflagged result as success: a test run that crashed is not a pass", () => {
    expect(signals(messages("python3 -m pytest -q", "Traceback (most recent call last):\n  ...\nImportError: dlopen(_time_machine.so): incompatible architecture"))).toEqual([]);
    expect(signals(messages("python3 -m unittest -q", "Ran 2 tests in 0.000s\n\nOK\n"))).toEqual(["test_run:success"]);
    expect(signals(messages("python3 -m unittest -q", "Ran 2 tests in 0.000s\n\nFAILED (failures=1)\n"))).toEqual(["test_run:failure"]);
  });

  it("counts a push, a merge or a deploy only when the output proves it", () => {
    expect(signals(messages("git push -u origin fix", "To github.com:acme/api.git\n * [new branch]      fix -> fix\n"))).toEqual(["push:success"]);
    expect(signals(messages("git push", "To github.com:acme/api.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs\n"))).toEqual([]);
    expect(signals(messages("gh pr merge 4 --squash", "✓ Squashed and merged pull request #4\n"))).toEqual(["pr_merged:success"]);
    expect(signals(messages("gh pr merge 4 --squash", "GraphQL: Pull request is not mergeable\n"))).toEqual([]);
    expect(signals(messages("./deploy.sh production", "Deployed api@3f9c2ab to production\n"))).toEqual([]);
  });

  it("drops an edit whose tool call threw", () => {
    const body = messages("", "Error: oldString not found in content", { is_error: true });
    (body.messages[1].content as { name: string; input: object }[])[0] = { ...body.messages[1].content[0], name: "edit", input: { filePath: "/w/a.py", oldString: "x", newString: "y" } };
    expect(signals(body)).toEqual([]);
  });

  it("falls back to the prompt cache key, then to a fingerprint, when the session header is missing", () => {
    const bare = { ...rec, headers: { "user-agent": rec.headers["user-agent"] } };
    const body = { input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }], prompt_cache_key: "ses_9", tools: [{ type: "function", name: "bash" }] };
    const responses = { ...bare, route: "/v1/responses" };
    const adapter = pickAdapter(responses, body);
    expect(adapter.id).toBe("opencode");
    expect(adapter.session(responses, body, adapter.transcript(responses, body))).toMatchObject({ sessionId: "ses_9", inferred: false });
    const chat = { messages: [{ role: "system", content: "You are opencode." }, { role: "user", content: "hi" }] };
    const old = { ...bare, route: "/v1/chat/completions" };
    expect(adapter.session(old, chat, adapter.transcript(old, chat))).toMatchObject({ sessionId: expect.stringMatching(/^fp_/), inferred: true });
  });

  it("strips injected reminders from the prompt and leaves an unquoted prompt alone", () => {
    const adapter = pickAdapter(rec, {});
    expect(adapter.userText("<system-reminder>\nPlan mode is active.\n</system-reminder>")).toBe("");
    expect(adapter.userText('"say \\"hi\\" twice"')).toBe('say "hi" twice');
    expect(adapter.userText('rename "foo" to "bar"')).toBe('rename "foo" to "bar"');
  });
});

describe("generic adapter", () => {
  const body = (extra: object[] = []) => ({
    messages: [{ role: "system", content: "You are a bot." }, { role: "user", content: "Refactor the parser" }, ...extra],
  });

  it("fingerprints a session from key, system prompt and first user message", () => {
    const rec = record({ route: "/v1/chat/completions", key_hash: "k1", headers: { "user-agent": "aider/0.9" } });
    const adapter = pickAdapter(rec, body());
    expect(adapter.id).toBe("other");
    const one = adapter.session(rec, body(), adapter.transcript(rec, body()))!;
    const grown = body([{ role: "assistant", content: "ok" }, { role: "user", content: "and add tests" }]);
    const two = adapter.session(rec, grown, adapter.transcript(rec, grown))!;
    expect(one).toMatchObject({ inferred: true });
    expect(two.sessionId).toBe(one.sessionId);
    const other = record({ route: "/v1/chat/completions", key_hash: "k2" });
    expect(adapter.session(other, body(), adapter.transcript(other, body()))!.sessionId).not.toBe(one.sessionId);
  });
});

describe("fallbackTitle", () => {
  it("uses the first prompt line, cut to 80 characters", () => {
    expect(fallbackTitle("\nFix the login test\nmore detail")).toBe("Fix the login test");
    expect(fallbackTitle("x".repeat(200))).toHaveLength(80);
  });
});

describe("what a harness or its plugin reports beside the conversation", () => {
  const record = (headers: Record<string, string>) => ({ ...webhookRetry()[0], headers });

  it("reads each harness's release from its user agent, as captured", () => {
    const version = (ua: string) => pickAdapter(record({ "user-agent": ua }), undefined).version?.(record({ "user-agent": ua }));
    expect(version("claude-cli/2.1.292 (external, cli)")).toBe("2.1.292");
    expect(version("codex_exec/0.160.1 (Mac OS 26.3.1; arm64)")).toBe("0.160.1");
    expect(version("opencode/1.18.35 ai-sdk/provider-utils/4.0.40 runtime/bun/1.3.14")).toBe("1.18.35");
  });

  it("applies reported exit codes by tool call id, and ignores a header it cannot read", () => {
    const parse = (h: Record<string, string>) => {
      const r = { ...averageFix()[3], headers: { ...averageFix()[3].headers, ...h } };
      const t = withReportedExitCodes(pickAdapter(r, r.payload!.request).transcript(r, r.payload!.request), r);
      return t.messages.flatMap((m) => m.parts).flatMap((p) => (p.type === "tool_result" ? [[p.exitCode, p.isError] as const] : []));
    };
    // The failing run of the captured session: exit code 1.
    expect(parse({})).toContainEqual([1, true]);
    expect(parse({ "x-ambient-work-exit-codes": "not json" })).toEqual(parse({ "x-ambient-work-exit-codes": "{}" }));
    expect(parse({ "x-ambient-work-exit-codes": "{}" }).every(([code, error]) => code === null && error === null)).toBe(true);
  });

  it("takes a reported repository only in owner/name form", () => {
    expect(reportedContext(record({ "x-ambient-work-repo": "acme/oc-demo", "x-ambient-work-branch": "fix-average" }))).toEqual({ repo: "acme/oc-demo", branch: "fix-average" });
    expect(reportedContext(record({ "x-ambient-work-repo": "https://evil.example/x" })).repo).toBeNull();
    expect(reportedContext(record({})).repo).toBeNull();
  });
});

describe("harness releases against the ones checked", () => {
  it("says whether a release was checked, or is newer or older than all that were", () => {
    expect(versionStatus("opencode", "1.18.35")).toBe("verified");
    expect(versionStatus("opencode", "0.5.29")).toBe("older");
    expect(versionStatus("opencode", "1.19.0")).toBe("newer");
    expect(versionStatus("codex", "0.158.2")).toBe("between");
    expect(versionStatus("claude_code", "2.1.300")).toBe("newer");
    expect(versionStatus("other", "1.0.0")).toBe("unknown");
    expect(versionStatus("opencode", "dev")).toBe("unknown");
  });
});
