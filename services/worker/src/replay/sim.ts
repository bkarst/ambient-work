// Scripted harness sessions that produce the call records a real Claude Code, Codex or OpenCode
// session would send through the router: every call resends the whole conversation, tool results arrive
// in the next request, and session identity rides in headers. Used by tests and `pnpm replay`.
import { createHash } from "node:crypto";
import type { CallRecord } from "../record";

export interface ToolStep {
  name: string;
  input: unknown;
  result: string;
  /** Non-zero exit / tool error. */
  failed?: boolean;
  /** The parts of the tool's output exactly as the harness sent them, where the usual shape does not apply. */
  parts?: string[];
  /** The exit code a harness plugin reports for the step, where it differs from `failed`; null for none (an interrupted command). */
  exit?: number | null;
}

export interface SimOptions {
  sessionId: string;
  litellmUserId: string | null;
  litellmTeamId: string | null;
  cwd: string;
  branch?: string;
  model?: string;
  /** Extra request headers, such as x-task-id. */
  headers?: Record<string, string>;
}

type Obj = Record<string, unknown>;

/** Dollars per million tokens, for the models the scripted sessions use. */
export const PRICES: Record<string, [input: number, output: number]> = {
  "claude-sonnet-5-5": [3, 15],
  "claude-haiku-4-5": [1, 5],
  "gpt-5.2-codex": [1.75, 14],
  "muse-spark-1.3-contributor": [0.1, 0.2],
};

function deterministicId(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

abstract class Sim {
  readonly records: CallRecord[] = [];
  /** Seconds since the start of the script. */
  protected clock = 0;
  protected n = 0;

  constructor(protected readonly opts: SimOptions) {}

  /** Lets time pass, such as a break between two prompts. */
  wait(seconds: number): this {
    this.clock += seconds;
    return this;
  }

  protected emit(o: {
    route: string; callType: string; model: string; provider: string; headers: Record<string, string>;
    request: Obj; response: Obj; outputChars: number; seconds?: number; accountUuid?: string;
    /** The upstream's error: the call failed, with no response and no tokens. */
    error?: string;
  }) {
    const inputTokens = Math.ceil(JSON.stringify(o.request).length / 4);
    const outputTokens = Math.max(8, Math.ceil(o.outputChars / 4));
    // Everything but the newest slice of the prompt is a cache read on a resent conversation.
    const cacheRead = this.n ? Math.floor(inputTokens * 0.9) : 0;
    const [pin, pout] = PRICES[o.model] ?? [3, 15];
    const cost = ((inputTokens - cacheRead) * pin + cacheRead * pin * 0.1 + outputTokens * pout) / 1e6;
    const seconds = o.seconds ?? 4 + (outputTokens % 7);
    if (o.error) {
      this.records.push({
        v: 1, call_id: deterministicId(`${this.opts.sessionId}:${this.n++}`), status: "failure", route: o.route, call_type: o.callType, model: o.model, provider: o.provider,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0,
        started_at: String(this.clock), ended_at: String(this.clock + 1),
        key_hash: `hash-${this.opts.litellmUserId ?? "service"}`, key_alias: null, litellm_user_id: this.opts.litellmUserId, litellm_team_id: this.opts.litellmTeamId, litellm_org_id: null,
        headers: { ...o.headers, ...this.opts.headers }, account_uuid: o.accountUuid ?? null, overhead: null, payload_ref: null,
        payload: structuredClone({ request: o.request, response: null }), error: o.error,
      });
      this.clock += 2;
      return;
    }
    this.records.push({
      v: 1,
      call_id: deterministicId(`${this.opts.sessionId}:${this.n++}`),
      status: "success",
      route: o.route,
      call_type: o.callType,
      model: o.model,
      provider: o.provider,
      input_tokens: inputTokens - cacheRead,
      output_tokens: outputTokens,
      cache_read_tokens: cacheRead,
      cache_write_tokens: 0,
      cost,
      // Offsets in seconds; `shiftRecords` turns them into real timestamps.
      started_at: String(this.clock),
      ended_at: String(this.clock + seconds),
      key_hash: `hash-${this.opts.litellmUserId ?? "service"}`,
      key_alias: null,
      litellm_user_id: this.opts.litellmUserId,
      litellm_team_id: this.opts.litellmTeamId,
      litellm_org_id: null,
      headers: { ...o.headers, ...this.opts.headers },
      account_uuid: o.accountUuid ?? null,
      overhead: null,
      payload_ref: null,
      payload: structuredClone({ request: o.request, response: o.response }),
      error: null,
    });
    this.clock += seconds + 1;
  }
}

const CLAUDE_TOOLS = ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "Agent"].map((name) => ({
  name,
  description: name,
  input_schema: { type: "object" },
}));

// What Claude Code 2.1.291 appends to the newest user message to compact a conversation.
const COMPACT_INSTRUCTION =
  "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.\n- Your entire response must be plain text: an <analysis> block followed by a <summary> block.\n\nYour task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.";

export class ClaudeCodeSim extends Sim {
  private messages: Obj[] = [];
  private toolSeq = 0;
  private compacted = false;

  private headers(agent?: { id: string; parent?: string }): Record<string, string> {
    return {
      "user-agent": "claude-cli/2.1.291 (external, cli)",
      "x-app": "cli",
      "anthropic-version": "2023-06-01",
      "x-claude-code-session-id": this.opts.sessionId,
      // A subagent started by the main conversation sends its own id and no parent id.
      ...(agent ? { "x-claude-code-agent-id": agent.id, ...(agent.parent ? { "x-claude-code-parent-agent-id": agent.parent } : {}) } : {}),
    };
  }

  // Shapes below follow captured Claude Code 2.1.290 and 2.1.291 sessions: a billing-header block first in
  // `system`, and the environment sent as <system-reminder> parts of the first user message.
  private system(): Obj[] {
    return [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.291.6b0; cc_entrypoint=cli;" },
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral", ttl: "1h" } },
    ];
  }

  private environment(): Obj {
    return {
      type: "text",
      text: `<system-reminder>\n# Environment\nYou have been invoked in the following environment: \n - Primary working directory: ${this.opts.cwd}\n - Is a git repository: true\n - Platform: darwin\n\ngitStatus: Current branch: ${this.opts.branch ?? "main"}\n</system-reminder>`,
    };
  }

  private call(messages: Obj[], response: Obj[], o: { model?: string; tools?: boolean; agent?: { id: string; parent?: string }; maxTokens?: number } = {}) {
    const model = o.model ?? this.opts.model ?? "claude-sonnet-5-5";
    const account = deterministicId(`account:${this.opts.litellmUserId}`);
    this.emit({
      route: "/v1/messages",
      callType: "anthropic_messages",
      model,
      provider: "anthropic",
      headers: this.headers(o.agent),
      // The callback lifts the account out of metadata.user_id into the record.
      accountUuid: account,
      request: {
        model,
        max_tokens: o.maxTokens ?? 32000,
        stream: true,
        system: this.system(),
        ...(o.tools === false ? {} : { tools: CLAUDE_TOOLS }),
        messages,
        // On a plan sign-in the account is in here too.
        metadata: { user_id: JSON.stringify({ device_id: "dev", account_uuid: account, session_id: this.opts.sessionId }) },
      },
      response: { id: `msg_${this.n}`, type: "message", role: "assistant", model, content: response, stop_reason: response.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn" },
      outputChars: JSON.stringify(response).length,
    });
  }

  /** The user types a prompt. Claude Code wraps it with injected reminders. */
  prompt(text: string): this {
    const afterCompact = this.compacted;
    this.compacted = false;
    this.messages.push({
      role: "user",
      content: [
        // After a compaction the environment is sent again, in the message that carries the next prompt.
        ...(this.messages.length && !afterCompact ? [] : [this.environment()]),
        { type: "text", text: "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# currentDate\nToday.\n</system-reminder>" },
        ...(afterCompact
          ? [
              { type: "text", text: "<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.</local-command-caveat>\n" },
              { type: "text", text: "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>\n" },
              { type: "text", text: "<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>\n" },
            ]
          : []),
        { type: "text", text },
      ],
    });
    return this;
  }

  /**
   * The user runs /compact. One call resends the conversation up to its newest user message, tools
   * included, with the instruction to summarize appended to that message; the history is then
   * replaced by the summary, the last reply and a reminder of files read.
   */
  compact(summary = "1. Primary Request and Intent:\n   The user asked for a fix."): this {
    const messages = structuredClone(this.messages);
    while (messages.length && messages[messages.length - 1].role !== "user") messages.pop();
    (messages[messages.length - 1].content as Obj[]).push({ type: "text", text: COMPACT_INSTRUCTION });
    this.call(messages, [{ type: "text", text: `<analysis>\nThe conversation consists of one request.\n</analysis>\n\n<summary>\n${summary}\n</summary>` }]);
    const lastReply = this.messages.findLast((m) => m.role === "assistant");
    this.messages = [
      { role: "user", content: [{ type: "text", text: `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n${summary}` }] },
      ...(lastReply ? [lastReply] : []),
      { role: "user", content: [{ type: "text", text: "<system-reminder>\nCalled the Read tool with the following input: {\"file_path\":\"calc.py\"}\n</system-reminder>" }] },
    ];
    this.compacted = true;
    return this;
  }

  /** One model call: the agent says something and may call tools, whose results go in the next request. */
  agent(text: string, tools: ToolStep[] = []): this {
    const blocks: Obj[] = [];
    if (text) blocks.push({ type: "text", text });
    const results: Obj[] = [];
    for (const t of tools) {
      const id = `toolu_${this.opts.sessionId.slice(0, 6)}_${this.toolSeq++}`;
      blocks.push({ type: "tool_use", id, name: t.name, input: t.input });
      results.push({ type: "tool_result", tool_use_id: id, content: t.result, ...(t.failed ? { is_error: true } : {}) });
    }
    this.call(structuredClone(this.messages), blocks);
    this.messages.push({ role: "assistant", content: blocks });
    if (results.length) this.messages.push({ role: "user", content: results });
    return this;
  }

  /** A call Claude Code makes on its own, such as generating a session title: no tools, small model. */
  auxiliary(text = "Summarize this conversation in a short title."): this {
    this.call([{ role: "user", content: text }], [{ type: "text", text: "Session title" }], {
      model: "claude-haiku-4-5", tools: false, maxTokens: 512,
    });
    return this;
  }

  /** A subagent's own conversation: separate message list, same session id, agent id headers. */
  subagent(id: string, task: string, tools: ToolStep[], report: string): this {
    const messages: Obj[] = [{ role: "user", content: [{ type: "text", text: task }] }];
    const blocks: Obj[] = [];
    const results: Obj[] = [];
    for (const t of tools) {
      const tid = `toolu_${id}_${this.toolSeq++}`;
      blocks.push({ type: "tool_use", id: tid, name: t.name, input: t.input });
      results.push({ type: "tool_result", tool_use_id: tid, content: t.result, ...(t.failed ? { is_error: true } : {}) });
    }
    this.call(structuredClone(messages), blocks, { agent: { id } });
    messages.push({ role: "assistant", content: blocks }, { role: "user", content: results });
    this.call(structuredClone(messages), [{ type: "text", text: report }], { agent: { id } });
    return this;
  }
}

// Shapes below follow captured Codex 0.157 and 0.160.1 sessions signed in with ChatGPT and routed through
// the proxy's pass-through endpoint: tools and instructions travel as input items, and the agent
// runs commands by writing JavaScript for a custom `exec` tool.
export class CodexSim extends Sim {
  private input: Obj[] = [];
  private toolSeq = 0;
  private turnSeq = 0;

  constructor(opts: SimOptions) {
    super(opts);
    this.input.push(
      { type: "additional_tools", role: "developer", tools: [{ type: "namespace", name: "functions" }] },
      { type: "message", role: "developer", content: [{ type: "input_text", text: "You are Codex, an agent based on GPT-6." }] },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `<environment_context>\n  <cwd>${opts.cwd}</cwd>\n  <shell>zsh</shell>\n</environment_context>` }],
      },
    );
  }

  prompt(text: string): this {
    this.input.push({ type: "message", role: "user", content: [{ type: "input_text", text }] });
    this.turnSeq++;
    return this;
  }

  /** Text that reaches the model as a user message inside the turn already running. */
  inject(text: string): this {
    this.input.push({ type: "message", role: "user", content: [{ type: "input_text", text }] });
    return this;
  }

  /** One model call. A step whose input is a string is a code-mode script for the `exec` tool. */
  agent(text: string, tools: ToolStep[] = []): this {
    const model = this.opts.model ?? "gpt-5.2-codex";
    const output: Obj[] = [];
    const results: Obj[] = [];
    if (text) output.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
    for (const t of tools) {
      const callId = `call_${this.opts.sessionId.slice(0, 6)}_${this.toolSeq++}`;
      if (typeof t.input === "string") {
        output.push({ type: "custom_tool_call", status: "completed", call_id: callId, name: t.name, input: t.input });
        results.push({
          type: "custom_tool_call_output",
          call_id: callId,
          output: [
            { type: "input_text", text: "Script completed\nWall time 0.4 seconds\nOutput:\n" },
            ...(t.parts ?? [t.result, `exit_code=${t.failed ? 1 : 0}`]).map((text) => ({ type: "input_text", text })),
          ],
        });
      } else {
        // The function-call shape older Codex releases use.
        output.push({ type: "function_call", call_id: callId, name: t.name, arguments: JSON.stringify(t.input) });
        results.push({
          type: "function_call_output",
          call_id: callId,
          output: JSON.stringify({ output: t.result, metadata: { exit_code: t.failed ? 1 : 0, duration_seconds: 1.2 } }),
        });
      }
    }
    // One turn_id for every call of a turn, as captured.
    const metadata = { session_id: this.opts.sessionId, thread_id: this.opts.sessionId, turn_id: `turn-${this.opts.sessionId.slice(0, 6)}-${this.turnSeq}` };
    this.emit({
      route: "/codex/responses",
      callType: "pass_through_endpoint",
      model,
      provider: "openai",
      headers: {
        "user-agent": "codex_exec/0.160.1 (Mac OS 26.3.1; arm64)",
        originator: "codex_exec",
        // On a ChatGPT sign-in, the account the session runs on.
        "chatgpt-account-id": deterministicId(`chatgpt:${this.opts.litellmUserId}`),
        "x-codex-turn-metadata": JSON.stringify(metadata),
        "session-id": this.opts.sessionId,
        "thread-id": this.opts.sessionId,
      },
      request: {
        model,
        input: structuredClone(this.input),
        tool_choice: "auto",
        stream: true,
        store: false,
        prompt_cache_key: this.opts.sessionId,
        client_metadata: { ...metadata, "x-codex-turn-metadata": JSON.stringify(metadata) },
      },
      response: { id: `resp_${this.n}`, object: "response", model, output },
      outputChars: JSON.stringify(output).length,
    });
    this.input.push(...output, ...results);
    return this;
  }
}

export type OpenCodeWire = "responses" | "messages" | "chat";

const OPENCODE_TOOLS = ["bash", "edit", "glob", "grep", "read", "skill", "task", "todowrite", "webfetch", "write"];
const OPENCODE_ROUTES: Record<OpenCodeWire, [route: string, callType: string]> = {
  responses: ["/v1/responses", "aresponses"],
  messages: ["/v1/messages", "anthropic_messages"],
  chat: ["/v1/chat/completions", "acompletion"],
};

type OpenCodeStep = { user: string } | { text: string; calls: { id: string; name: string; input: unknown; result: string; failed: boolean; exit: number | null }[] };

/** What Ambiently's OpenCode plugin adds to each request (installer/connect.py): the repository, and the branch as git has it now. */
export interface OpenCodePlugin {
  repo: string;
}

// Shapes below follow three captured OpenCode 1.18.34 sessions on muse-spark-1.3-contributor, one
// per wire format its providers can speak: Responses (its built-in OpenAI-style providers),
// Messages (@ai-sdk/anthropic) and Chat Completions (@ai-sdk/openai-compatible), and three 1.18.35
// sessions through Ambiently's plugin, one per format, each with a compaction, an interrupt and a
// request the upstream rejected. The identity headers are the same on all of them, and no tool result
// carries an exit code: with the plugin, its headers do.
export class OpenCodeSim extends Sim {
  private history: OpenCodeStep[] = [];
  private toolSeq = 0;
  private readonly wire: OpenCodeWire;
  private readonly version: "1.18.34" | "1.18.35";
  private readonly plugin: OpenCodePlugin | null;
  private branch: string;

  constructor(opts: SimOptions & { wire?: OpenCodeWire; version?: "1.18.34" | "1.18.35"; plugin?: OpenCodePlugin }) {
    super(opts);
    this.wire = opts.wire ?? "responses";
    this.version = opts.version ?? "1.18.34";
    this.plugin = opts.plugin ?? null;
    this.branch = opts.branch ?? "main";
  }

  /** What the plugin reads from git for the next request, once the agent has switched branches. */
  onBranch(name: string): this {
    this.branch = name;
    return this;
  }

  /** The plugin's headers: the exit codes of the last 32 commands run, and where the work is. */
  private pluginHeaders(): Record<string, string> {
    if (!this.plugin) return {};
    const exits = this.history.flatMap((s) => ("calls" in s ? s.calls.filter((c) => c.exit !== null).map((c) => [c.id, c.exit] as const) : [])).slice(-32);
    return {
      "x-ambient-work-branch": this.branch,
      "x-ambient-work-repo": this.plugin.repo,
      ...(exits.length ? { "x-ambient-work-exit-codes": JSON.stringify(Object.fromEntries(exits)) } : {}),
    };
  }

  private system(lead = "You are OpenCode, a coding agent that helps users with software engineering tasks. You are powered by Muse Spark, a large language model trained by Meta MSL."): string {
    return `${lead}\n\nYou are powered by the model named ${this.model()}. The exact model ID is meta/${this.model()}\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: ${this.opts.cwd}\n  Workspace root folder: ${this.opts.cwd}\n  Is directory a git repo: yes\n  Platform: darwin\n  Today's date: Tue Oct 06 2026\n</env>`;
  }

  private model(): string {
    return this.opts.model ?? "muse-spark-1.3-contributor";
  }

  /** The request body for one call, in the session's wire format. */
  private request(system: string, history: OpenCodeStep[], tools: string[]): Obj {
    const model = this.model();
    if (this.wire === "responses") {
      const input: Obj[] = [{ role: "developer", content: system }];
      for (const step of history) {
        if ("user" in step) input.push({ role: "user", content: [{ type: "input_text", text: step.user }] });
        else {
          if (step.text) input.push({ role: "assistant", content: [{ type: "output_text", text: step.text }], phase: "commentary" });
          for (const c of step.calls) input.push({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.input) });
          for (const c of step.calls) input.push({ type: "function_call_output", call_id: c.id, output: c.result });
        }
      }
      return {
        model, input, max_output_tokens: 32000, store: false, include: ["reasoning.encrypted_content"],
        ...(tools.length ? { prompt_cache_key: this.opts.sessionId } : {}), reasoning: { summary: "auto" },
        ...(tools.length ? { tools: tools.map((name) => ({ type: "function", name, description: name, parameters: { type: "object" }, strict: false })), tool_choice: "auto" } : {}),
        stream: true,
      };
    }
    if (this.wire === "messages") {
      const messages: Obj[] = [];
      for (const step of history) {
        if ("user" in step) {
          const last = messages.at(-1);
          // A prompt after an interrupt joins the message holding the cut-off command's result, as 1.18.35 sends it.
          if (last?.role === "user") (last.content as Obj[]).push({ type: "text", text: step.user });
          else messages.push({ role: "user", content: [{ type: "text", text: step.user }] });
        } else {
          messages.push({
            role: "assistant",
            content: [...(step.text ? [{ type: "text", text: step.text }] : []), ...step.calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input }))],
          });
          // is_error appears only when the tool itself threw, never for a command that exited non-zero.
          if (step.calls.length) messages.push({ role: "user", content: step.calls.map((c) => ({ type: "tool_result", tool_use_id: c.id, content: c.result, ...(c.failed ? { is_error: true } : {}) })) });
        }
      }
      return {
        model, max_tokens: 32000, system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }], messages,
        ...(tools.length ? { tools: tools.map((name) => ({ name, description: name, input_schema: { type: "object" } })), tool_choice: { type: "auto" } } : {}),
        stream: true,
      };
    }
    const messages: Obj[] = [{ role: "system", content: system }];
    for (const step of history) {
      if ("user" in step) messages.push({ role: "user", content: step.user });
      else {
        messages.push({
          role: "assistant", content: step.text,
          ...(step.calls.length ? { tool_calls: step.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
        });
        for (const c of step.calls) messages.push({ role: "tool", tool_call_id: c.id, content: c.result });
      }
    }
    return {
      model, max_tokens: 32000, messages,
      ...(tools.length ? { tools: tools.map((name) => ({ type: "function", function: { name, description: name, parameters: { type: "object" } } })), tool_choice: "auto" } : {}),
      stream: true, stream_options: { include_usage: true },
    };
  }

  /** The response as the proxy records it: a Responses object, or a chat completion for the other two. */
  private response(step: Extract<OpenCodeStep, { text: string }>): Obj {
    const model = this.model();
    if (this.wire === "responses") {
      return {
        id: `resp_${this.n}`, object: "response", model,
        output: [
          ...(step.text ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: step.text }] }] : []),
          ...step.calls.map((c) => ({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.input) })),
        ],
      };
    }
    const toolCalls = step.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } }));
    return {
      id: `chatcmpl_${this.n}`, object: "chat.completion", model,
      choices: [{ index: 0, finish_reason: toolCalls.length ? "tool_calls" : "stop", message: { role: "assistant", content: step.text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } }],
    };
  }

  private call(system: string, history: OpenCodeStep[], step: Extract<OpenCodeStep, { text: string }>, tools: string[], child?: string, o: { model?: string; error?: string } = {}) {
    const [route, callType] = OPENCODE_ROUTES[this.wire];
    const model = o.model ?? this.model();
    this.emit({
      route, callType, model, provider: "meta",
      headers: {
        "user-agent": `opencode/${this.version} ai-sdk/provider-utils/4.0.40 runtime/bun/1.3.14`,
        ...(this.wire === "messages" ? { "anthropic-version": "2023-06-01" } : {}),
        "x-opencode-session-id": child ?? this.opts.sessionId,
        ...(child ? { "x-opencode-parent-session-id": this.opts.sessionId } : {}),
        ...this.pluginHeaders(),
      },
      request: { ...this.request(system, structuredClone(history), tools), model },
      response: this.response(step),
      outputChars: JSON.stringify(step).length,
      error: o.error,
    });
  }

  private step(text: string, tools: ToolStep[], prefix: string): Extract<OpenCodeStep, { text: string }> {
    return {
      text,
      calls: tools.map((t) => ({
        // 1.18.35 numbers its calls `call-<uuid>`; 1.18.34's sessions went through providers that named them.
        id: this.version === "1.18.35" ? `call-${deterministicId(`${this.opts.sessionId}:tool:${this.toolSeq++}`)}` : `call_${prefix}_${this.toolSeq++}`,
        name: t.name,
        // 1.18.35's shell tool also sends the directory it runs in.
        input: this.version === "1.18.35" && t.name === "bash" && typeof t.input === "object" ? { ...(t.input as Obj), workdir: this.opts.cwd } : t.input,
        result: t.result,
        failed: !!t.failed,
        exit: t.exit !== undefined ? t.exit : t.failed ? 1 : 0,
      })),
    };
  }

  /**
   * The prompt typed after an interrupt, when the upstream rejects the request: a failed call, as
   * captured on 1.18.35 with a model the upstream did not know.
   */
  rejected(text: string, model: string, error: string): this {
    this.history.push({ user: text });
    this.call(this.system(), this.history, { text: "", calls: [] }, OPENCODE_TOOLS, undefined, { model, error });
    return this;
  }

  /**
   * A compaction, as 1.18.35 does it: one call with no tools asks a summarization agent for a summary of
   * the conversation pasted into one message. The history then starts with a question and that summary,
   * followed by the last `keep` steps as they were.
   */
  compact(summary: string, keep: number): this {
    const pasted = this.history.map((s) => ("user" in s ? `[User]: ${s.user}` : `[Assistant]: ${s.text}`)).join("\n");
    this.call(
      "You are a context summarization agent. You are given a conversation between a user and an agent. Your goal is to produce a structured summary matching the format specified so another agent can continue the work.",
      [{ user: `Here is the conversation so far:\n<conversation>\n${pasted}\n</conversation>` }],
      { text: summary, calls: [] },
      [],
    );
    this.history = [{ user: "What did we do so far?" }, { text: summary, calls: [] }, ...this.history.slice(-keep)];
    return this;
  }

  /** The user's prompt. `opencode run` re-quotes an argument that contains a space, as captured; the server API does not. */
  prompt(text: string, o: { quoted?: boolean } = {}): this {
    this.history.push({ user: (o.quoted ?? this.version === "1.18.34") && text.includes(" ") ? `"${text.replace(/"/g, '\\"')}"` : text });
    return this;
  }

  /** One model call: the agent says something and may call tools, whose results go in the next request. */
  agent(text: string, tools: ToolStep[] = []): this {
    const step = this.step(text, tools, this.opts.sessionId.slice(-6));
    this.call(this.system(), this.history, step, OPENCODE_TOOLS);
    this.history.push(step);
    return this;
  }

  /** The session title OpenCode asks for after the first prompt: no tools, the prompt as its only content. */
  auxiliary(): this {
    const first = this.history.find((s): s is { user: string } => "user" in s);
    this.call(
      "You are a title generator. You output ONLY a thread title. Nothing else.",
      [{ user: "Generate a title for this conversation:\n" }, { user: first?.user ?? "" }],
      { text: "Session title", calls: [] },
      [],
    );
    return this;
  }

  /** A subagent started with the `task` tool: a child session whose calls name this one as parent. */
  subagent(id: string, task: string, tools: ToolStep[], report: string): this {
    const history: OpenCodeStep[] = [{ user: task }];
    const system = this.system("You are a file search specialist. You excel at thoroughly navigating and exploring codebases.");
    const subTools = OPENCODE_TOOLS.filter((t) => !["skill", "task", "todowrite"].includes(t));
    const work = this.step("", tools, id.slice(-6));
    this.call(system, history, work, subTools, id);
    history.push(work);
    this.call(system, history, { text: report, calls: [] }, subTools, id);
    return this;
  }
}

/** Turns script offsets into timestamps, with the last call of the batch ending at `end`. */
export function shiftRecords(records: CallRecord[], end = new Date()): CallRecord[] {
  const last = Math.max(...records.map((r) => Number(r.ended_at)));
  const at = (offset: string | null) => new Date(end.getTime() - (last - Number(offset)) * 1000).toISOString();
  return records
    .map((r) => ({ ...r, started_at: at(r.started_at), ended_at: at(r.ended_at) }))
    .sort((a, b) => (a.ended_at! < b.ended_at! ? -1 : 1));
}

export const bash = (command: string, result: string, failed = false): ToolStep => ({ name: "Bash", input: { command }, result, failed });
/** A Codex code-mode step: a script that runs one shell command. */
export const sh = (command: string, result: string, failed = false): ToolStep => ({
  name: "exec",
  input: `const r = await tools.exec_command({cmd:${JSON.stringify(command)},"yield_time_ms":10000}); text(r.output);\n`,
  result,
  failed,
});
/** What `tools.exec_command` returns, printed whole, as scripts written by Codex 0.160 do. */
const commandResult = (output: string, failed: boolean) =>
  JSON.stringify({ chunk_id: "a47089", wall_time_seconds: 1.49, exit_code: failed ? 1 : 0, original_token_count: Math.ceil(output.length / 4), output });
/** A Codex 0.160 step: the script prints the command's whole result object, exit code included. */
export const shResult = (command: string, result: string, failed = false): ToolStep => ({
  name: "exec",
  input: `text(await tools.exec_command({cmd:${JSON.stringify(command)},"max_output_tokens":2000}));\n`,
  result,
  failed,
  parts: [commandResult(result, failed)],
});
/** A Codex 0.160 step that patches a file and runs a command in one script. The patch prints `{}`. */
export const patchThenRun = (file: string, command: string, result: string, failed = false): ToolStep => ({
  name: "exec",
  input: `text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch`)}));\ntext(await tools.exec_command({cmd:${JSON.stringify(command)},"max_output_tokens":2000}));\n`,
  result,
  failed,
  parts: ["{}", commandResult(result, failed)],
});
export const edit = (file: string): ToolStep => ({ name: "Edit", input: { file_path: file, old_string: "a", new_string: "b" }, result: `The file ${file} has been updated.` });
export const read = (file: string): ToolStep => ({ name: "Read", input: { file_path: file }, result: "1\t// …file contents…" });
/** A GitHub MCP tool opening a pull request, as Claude Code names the tool and GitHub's server answers: the pull request as JSON. */
export const mcpPrCreate = (repo: string, number: number, title: string, head: string): ToolStep => ({
  name: "mcp__github__create_pull_request",
  input: { owner: repo.split("/")[0], repo: repo.split("/")[1], title, head, base: "main", body: "" },
  result: JSON.stringify({ number, html_url: `https://github.com/${repo}/pull/${number}`, title, state: "open", head: { ref: head, sha: "9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c" } }),
});

// OpenCode's tools: lowercase names, camelCase arguments, and output with no exit code.
/** An OpenCode shell command. Its exit code reaches the router only through the plugin: a command that exits non-zero is not a tool that threw, so no format flags it. */
export const ocBash = (command: string, result: string, o: { exit?: number | null } = {}): ToolStep => ({
  name: "bash", input: { command, description: command.split(" ").slice(0, 2).join(" ") }, result, ...("exit" in o ? { exit: o.exit } : {}),
});
export const ocEdit = (file: string): ToolStep => ({ name: "edit", input: { filePath: file, oldString: "a", newString: "b" }, result: "Edit applied successfully." });
/** A command OpenCode 1.18.35 cut off when the user interrupted: no output, no exit code. */
export const ocAborted = (command: string): ToolStep => ({
  name: "bash", input: { command, description: command.split(" ").slice(0, 2).join(" ") },
  result: "(no output)\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>", exit: null,
});
export const ocRead = (file: string): ToolStep => ({ name: "read", input: { filePath: file }, result: `<path>${file}</path>\n<type>file</type>\n<content>\n1: …\n</content>` });
