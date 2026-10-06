// A harness-neutral view of one request's conversation. Adapters parse provider wire formats into
// this shape; turn detection and signal extraction only ever see this.
import { createHash } from "node:crypto";

export type Part =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; output: string; isError: boolean | null; exitCode: number | null };

export interface Msg {
  role: "user" | "assistant";
  parts: Part[];
}

export interface Transcript {
  system: string;
  messages: Msg[];
  hasTools: boolean;
  maxOutputTokens: number | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Stable across resends: ignores cache_control and other per-request decoration. */
export function hashMsg(msg: Msg): string {
  const h = createHash("sha256").update(msg.role);
  for (const p of msg.parts) {
    if (p.type === "text") h.update(`\0t${p.text}`);
    else if (p.type === "tool_call") h.update(`\0c${p.id}${p.name}`);
    else h.update(`\0r${p.id}${p.output.length}`);
  }
  return h.digest("hex").slice(0, 32);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return arr(content)
    .map((b) => (isObj(b) && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

function toInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Anthropic Messages API body (`/v1/messages`). */
export function parseAnthropicBody(body: unknown): Transcript {
  const b = isObj(body) ? body : {};
  const messages: Msg[] = [];
  // Claude Code 2.1.29x sends its environment (working directory, branch) as a `system` message
  // among the messages (beta mid-conversation-system), not in the system prompt.
  const systemParts = [textOf(b.system)];
  for (const m of arr(b.messages)) {
    if (!isObj(m)) continue;
    if (m.role === "system") {
      systemParts.push(textOf(m.content));
      continue;
    }
    if (m.role !== "user" && m.role !== "assistant") continue;
    const parts: Part[] = [];
    if (typeof m.content === "string") {
      parts.push({ type: "text", text: m.content });
    } else {
      for (const block of arr(m.content)) {
        if (!isObj(block)) continue;
        if (block.type === "text") parts.push({ type: "text", text: str(block.text) });
        else if (block.type === "tool_use" || block.type === "server_tool_use")
          parts.push({ type: "tool_call", id: str(block.id), name: str(block.name), input: block.input });
        else if (block.type === "tool_result")
          parts.push({
            type: "tool_result",
            id: str(block.tool_use_id),
            output: textOf(block.content),
            isError: typeof block.is_error === "boolean" ? block.is_error : false,
            exitCode: null,
          });
      }
    }
    messages.push({ role: m.role, parts });
  }
  return {
    system: systemParts.filter(Boolean).join("\n"),
    messages,
    hasTools: arr(b.tools).length > 0,
    maxOutputTokens: toInt(b.max_tokens),
  };
}

/**
 * What one part of a code-mode result holds, when the script printed a command's whole result
 * object rather than just its output: `text(await tools.exec_command({…}))`, as Codex 0.160 writes
 * it, gives `{"chunk_id":…,"exit_code":0,"output":"…"}`. Null for any other text.
 */
function commandResult(text: string): { output: string; exitCode: number | null } | null {
  if (!text.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text) as Obj;
    if (!isObj(parsed)) return null;
    // An empty object is what a script prints for a step with nothing to report, such as a patch.
    if (!Object.keys(parsed).length) return { output: "", exitCode: null };
    if (typeof parsed.output !== "string" || !("exit_code" in parsed)) return null;
    return { output: parsed.output, exitCode: toInt(parsed.exit_code) };
  } catch {
    return null;
  }
}

/** Codex wraps shell output either as JSON with metadata or as a text header; pull the exit code from both. */
function parseToolOutput(raw: unknown): { output: string; exitCode: number | null } {
  if (Array.isArray(raw)) {
    const results = raw.map((part) => (isObj(part) && typeof part.text === "string" ? commandResult(part.text) : null));
    if (results.some((r) => r?.output || r?.exitCode != null)) {
      // One script can run several commands. The output is theirs in order, and the script
      // counts as failed if any of them did.
      const codes = results.flatMap((r) => (r?.exitCode != null ? [r.exitCode] : []));
      const output = raw.map((part, i) => results[i]?.output ?? (isObj(part) && typeof part.text === "string" ? part.text : "")).filter(Boolean).join("\n");
      return { output, exitCode: codes.length ? (codes.find((c) => c !== 0) ?? 0) : null };
    }
  }
  let text = typeof raw === "string" ? raw : textOf(raw) || (raw == null ? "" : JSON.stringify(raw));
  let exitCode: number | null = null;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Obj;
      if (isObj(parsed.metadata)) exitCode = toInt(parsed.metadata.exit_code);
      if (typeof parsed.output === "string") text = parsed.output;
    } catch {
      // not JSON after all
    }
  }
  if (exitCode === null) {
    // Older Codex leads with "Exit code: N"; 0.157 ends its output with "exit_code=N".
    const m = /^(?:Exit code|Process exited with code):? (\d+)/m.exec(text.slice(0, 400)) ?? /(?:^|\n)exit_code=(\d+)\s*$/.exec(text.slice(-200));
    if (m) exitCode = Number(m[1]);
  }
  return { output: text, exitCode };
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** OpenAI Responses API body (`/v1/responses`). Consecutive items from one side fold into one message. */
export function parseResponsesBody(body: unknown): Transcript {
  const b = isObj(body) ? body : {};
  const messages: Msg[] = [];
  const systemParts: string[] = [str(b.instructions)];
  const push = (role: Msg["role"], part: Part) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.parts.push(part);
    else messages.push({ role, parts: [part] });
  };
  const input = typeof b.input === "string" ? [{ type: "message", role: "user", content: b.input }] : arr(b.input);
  for (const item of input) {
    if (!isObj(item)) continue;
    const type = item.type ?? (item.role ? "message" : undefined);
    if (type === "message") {
      const text = textOf(item.content);
      if (item.role === "system" || item.role === "developer") systemParts.push(text);
      else if (item.role === "user" || item.role === "assistant") push(item.role, { type: "text", text });
    } else if (type === "function_call" || type === "custom_tool_call") {
      push("assistant", {
        type: "tool_call",
        id: str(item.call_id) || str(item.id),
        name: str(item.name),
        input: parseArguments(item.arguments ?? item.input),
      });
    } else if (type === "local_shell_call") {
      push("assistant", { type: "tool_call", id: str(item.call_id) || str(item.id), name: "local_shell", input: item.action });
    } else if (
      type === "function_call_output" ||
      type === "custom_tool_call_output" ||
      type === "local_shell_call_output"
    ) {
      const { output, exitCode } = parseToolOutput(item.output);
      push("user", { type: "tool_result", id: str(item.call_id), output, isError: exitCode === null ? null : exitCode !== 0, exitCode });
    }
  }
  return {
    system: systemParts.filter(Boolean).join("\n"),
    messages,
    // Codex 0.157 sends its tool definitions as an `additional_tools` input item, not as `tools`.
    hasTools: arr(b.tools).length > 0 || input.some((item) => isObj(item) && item.type === "additional_tools" && arr(item.tools).length > 0),
    maxOutputTokens: toInt(b.max_output_tokens),
  };
}

/** OpenAI Chat Completions body (`/v1/chat/completions`). */
export function parseChatBody(body: unknown): Transcript {
  const b = isObj(body) ? body : {};
  const messages: Msg[] = [];
  const systemParts: string[] = [];
  const push = (role: Msg["role"], parts: Part[]) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else messages.push({ role, parts });
  };
  for (const m of arr(b.messages)) {
    if (!isObj(m)) continue;
    if (m.role === "system" || m.role === "developer") systemParts.push(textOf(m.content));
    else if (m.role === "user") push("user", [{ type: "text", text: textOf(m.content) }]);
    else if (m.role === "assistant") {
      const parts: Part[] = [];
      const text = textOf(m.content);
      if (text) parts.push({ type: "text", text });
      for (const tc of arr(m.tool_calls)) {
        if (!isObj(tc) || !isObj(tc.function)) continue;
        parts.push({ type: "tool_call", id: str(tc.id), name: str(tc.function.name), input: parseArguments(tc.function.arguments) });
      }
      push("assistant", parts);
    } else if (m.role === "tool") {
      const { output, exitCode } = parseToolOutput(m.content);
      push("user", [{ type: "tool_result", id: str(m.tool_call_id), output, isError: exitCode === null ? null : exitCode !== 0, exitCode }]);
    }
  }
  return {
    system: systemParts.join("\n"),
    messages,
    hasTools: arr(b.tools).length > 0,
    maxOutputTokens: toInt(b.max_completion_tokens) ?? toInt(b.max_tokens),
  };
}

/** The assistant's final text from a response body, whichever of the three formats it is in. */
export function responseText(response: unknown): string | null {
  if (!isObj(response)) return null;
  const out: string[] = [];
  for (const block of arr(response.content)) if (isObj(block) && block.type === "text") out.push(str(block.text));
  for (const item of arr(response.output)) if (isObj(item) && item.type === "message") out.push(textOf(item.content));
  for (const choice of arr(response.choices)) if (isObj(choice) && isObj(choice.message)) out.push(textOf(choice.message.content));
  if (typeof response.output_text === "string") out.push(response.output_text);
  const text = out.filter(Boolean).join("\n").trim();
  return text || null;
}
