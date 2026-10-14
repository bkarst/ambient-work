// Harness adapters (spec § Harness integrations, requirement 1). Each declares how to detect its
// harness, read session and agent ids, parse the request body, and classify auxiliary calls.
import type { AccountProvider, Harness } from "@ambiently/db";
import type { CallRecord } from "./record";
import { parseAnthropicBody, parseChatBody, parseResponsesBody, sha, type Transcript } from "./transcript";

export interface SessionRef {
  sessionId: string;
  /** True when no session header existed and the id is a fingerprint. */
  inferred: boolean;
  agentId: string | null;
  parentAgentId: string | null;
}

export interface ProviderAccount {
  provider: AccountProvider;
  id: string;
}

/** Of two directories, the one that contains the other; when neither does, the first. */
export function outerDir(first: string, second: string): string {
  const inside = (dir: string, parent: string) => dir === parent || dir.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
  return inside(first, second) ? second : first;
}

export interface WorkContext {
  cwd: string | null;
  branch: string | null;
  /** The repository by its remote, where something reported it outright rather than leaving it to git output. */
  repo?: string | null;
}

export interface HarnessAdapter {
  id: Harness;
  detect(record: CallRecord, body: unknown): boolean;
  transcript(record: CallRecord, body: unknown): Transcript;
  session(record: CallRecord, body: unknown, transcript: Transcript): SessionRef | null;
  /** Calls the harness makes on its own (titles, compaction, suggestions): cost counts, turns never start. */
  isAuxiliary(transcript: Transcript): boolean;
  /** Text the harness injects into user messages that the user did not write. */
  userText(text: string): string;
  /** Drops whole text parts of a user message that can only be told apart by their neighbours. */
  userTexts?(texts: string[]): string[];
  context(transcript: Transcript): WorkContext;
  /**
   * The provider account the harness is signed in to, which plan traffic carries. An identifier, never
   * a credential. `body` is undefined when the call's body never reached the worker.
   */
  account?(record: CallRecord, body: unknown): ProviderAccount | null;
  /** The harness's own id for the turn a call belongs to, the same on every call of that turn. */
  turnId?(record: CallRecord, body: unknown): string | null;
  /** The harness's release, from its user agent. */
  version?(record: CallRecord): string | null;
  /**
   * Whether text a person typed can share a message with tool results. Claude Code puts its own
   * reminders there, so for it such text is never a prompt; OpenCode puts a prompt there only after
   * an interrupt, beside the result of the tool it cut off.
   */
  promptsBesideToolResults?: boolean;
}

/** The release in a user agent such as `claude-cli/2.1.292 (external, cli)`, for the product names given. */
function versionIn(record: CallRecord, products: RegExp): string | null {
  return new RegExp(`(?:^|\\s)(?:${products.source})/(\\d+(?:\\.\\d+){1,3})`).exec(record.headers["user-agent"] ?? "")?.[1] ?? null;
}

/**
 * The exit codes a harness plugin reported for the tools it ran (`x-ambient-work-exit-codes`, a JSON
 * map of tool call id to code), applied to the tool results they belong to. OpenCode keeps them out
 * of what it sends the model; its plugin sends them beside it (installer/connect.py).
 */
export function withReportedExitCodes(t: Transcript, record: CallRecord): Transcript {
  const raw = record.headers["x-ambient-work-exit-codes"];
  if (!raw) return t;
  let codes: Obj;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isObj(parsed)) return t;
    codes = parsed;
  } catch {
    return t;
  }
  for (const m of t.messages) {
    for (const p of m.parts) {
      const code = p.type === "tool_result" ? codes[p.id] : undefined;
      if (p.type === "tool_result" && typeof code === "number" && Number.isInteger(code)) {
        p.exitCode = code;
        p.isError = code !== 0;
      }
    }
  }
  return t;
}

/** The branch and repository a harness plugin reported for the session's working tree. */
export function reportedContext(record: CallRecord): { branch: string | null; repo: string | null } {
  const h = record.headers;
  const repo = h["x-ambient-work-repo"];
  return {
    branch: h["x-ambient-work-branch"] || null,
    repo: repo && /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : null,
  };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// Claude Code 2.1.291 compacts by resending the conversation, tools included, with this instruction
// appended to the newest user message.
const CLAUDE_COMPACTION = /Your task is to create a detailed summary of the conversation so far/;
const startsWith = (text: string | undefined, tag: string) => !!text && text.trimStart().startsWith(tag);

const claudeCode: HarnessAdapter = {
  id: "claude_code",
  detect(record) {
    const h = record.headers;
    return (
      "x-claude-code-session-id" in h ||
      /^claude-(cli|code)\//i.test(h["user-agent"] ?? "") ||
      h["x-app"] === "cli"
    );
  },
  transcript: (_record, body) => parseAnthropicBody(body),
  session(record, body) {
    const h = record.headers;
    let sessionId: string | null = h["x-claude-code-session-id"] ?? null;
    if (!sessionId && isObj(body) && isObj(body.metadata) && typeof body.metadata.user_id === "string") {
      // Older releases only carry the session inside metadata.user_id, as JSON or `…_session_<uuid>`.
      const raw = body.metadata.user_id;
      try {
        const parsed = JSON.parse(raw) as Obj;
        if (typeof parsed.session_id === "string") sessionId = parsed.session_id;
      } catch {
        sessionId = /session_(.+)$/.exec(raw)?.[1].match(UUID)?.[0] ?? null;
      }
    }
    if (!sessionId) return null;
    return {
      sessionId,
      inferred: false,
      agentId: h["x-claude-code-agent-id"] ?? null,
      parentAgentId: h["x-claude-code-parent-agent-id"] ?? null,
    };
  },
  isAuxiliary(t) {
    if (!t.hasTools) return true;
    const newest = t.messages[t.messages.length - 1];
    return newest?.role === "user" && newest.parts.some((p) => p.type === "text" && CLAUDE_COMPACTION.test(p.text));
  },
  userText(text) {
    const stripped = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
    // The last entry is the summary a compaction leaves as the first message of the rewritten history.
    if (/^(<task-notification>|<local-command-|Caveat: The messages below|\[Request interrupted by user|This session is being continued from a previous conversation)/.test(stripped)) return "";
    // Slash commands arrive wrapped; keep the command and its arguments.
    const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(stripped);
    if (cmd) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(stripped)?.[1] ?? "";
      return `${cmd[1].trim()} ${args.trim()}`.trim();
    }
    return stripped;
  },
  userTexts(texts) {
    // A command Claude Code ran itself, such as /compact, is recorded as a caveat, the command and
    // its output, ahead of whatever the user types next. None of the three is a prompt.
    return texts.filter(
      (t, i) => !(startsWith(t, "<command-name>") && (startsWith(texts[i + 1], "<local-command-stdout>") || startsWith(texts[i - 1], "<local-command-caveat>"))),
    );
  },
  account(record, body) {
    // The callback lifts it into the record, which survives a body that was withheld or lost.
    // Records written before it did carry it only in the body.
    if (record.account_uuid) return { provider: "anthropic", id: record.account_uuid };
    if (!isObj(body) || !isObj(body.metadata) || typeof body.metadata.user_id !== "string") return null;
    try {
      const id = (JSON.parse(body.metadata.user_id) as Obj).account_uuid;
      return typeof id === "string" ? { provider: "anthropic", id } : null;
    } catch {
      return null;
    }
  },
  version: (record) => versionIn(record, /claude-(?:cli|code)/),
  context(t) {
    // The environment block has moved between releases: older ones put it in the system prompt,
    // 2.1.x sends it as a <system-reminder> in a user message. With server-side threads (2.1.291+)
    // a request carries only its new messages, so the block can turn up in any of them, and the
    // first message of a session may never pass through here at all. Every user message is read,
    // and the latest block wins.
    // The project is the directory the session works in, not where its last shell command ran. A
    // change of directory reads "Primary working directory: /new (was /old)"; of the two, the one
    // that contains the other is the project's (outerDir), and otherwise the earlier one stands.
    const dirIn = (text: string) => {
      const m = /(?:Primary working directory|Working directory): (.+)/.exec(text);
      if (!m) return null;
      const was = /^(.*?)\s+\(was (.+)\)\s*$/.exec(m[1]);
      return was ? outerDir(was[2].trim(), was[1].trim()) : m[1].trim();
    };
    let cwd = dirIn(t.system);
    let branch = /Current branch: (\S+)/.exec(t.system)?.[1] ?? null;
    for (const m of t.messages) {
      if (m.role !== "user") continue;
      for (const p of m.parts) {
        if (p.type !== "text" || !p.text.includes("<system-reminder>")) continue;
        const d = dirIn(p.text);
        if (d) cwd = cwd ? outerDir(cwd, d) : d;
        branch = /Current branch: (\S+)/.exec(p.text)?.[1] ?? branch;
      }
    }
    return { cwd, branch };
  },
};

const codex: HarnessAdapter = {
  id: "codex",
  detect(record, body) {
    const h = record.headers;
    return (
      "x-codex-turn-metadata" in h ||
      /^codex[_-]/i.test(h["user-agent"] ?? "") ||
      /^codex/i.test(h["originator"] ?? "") ||
      (isObj(body) && isObj(body.client_metadata) && "x-codex-turn-metadata" in body.client_metadata)
    );
  },
  transcript: (record, body) => (record.route?.includes("chat/completions") ? parseChatBody(body) : parseResponsesBody(body)),
  session(record, body) {
    const h = record.headers;
    let sessionId: string | null = null;
    try {
      const meta = JSON.parse(h["x-codex-turn-metadata"] ?? "") as Obj;
      if (typeof meta.session_id === "string") sessionId = meta.session_id;
      else if (typeof meta.thread_id === "string") sessionId = meta.thread_id;
    } catch {
      // header absent or not JSON
    }
    sessionId ??= h["session_id"] ?? h["session-id"] ?? h["thread-id"] ?? h["conversation_id"] ?? null;
    if (!sessionId && isObj(body) && isObj(body.client_metadata)) {
      // 0.157 repeats the ids in the body, which survives proxies that drop unknown headers.
      const meta = body.client_metadata;
      sessionId = typeof meta.session_id === "string" ? meta.session_id : typeof meta.thread_id === "string" ? meta.thread_id : null;
    }
    return sessionId ? { sessionId, inferred: false, agentId: null, parentAgentId: null } : null;
  },
  isAuxiliary: (t) => !t.hasTools,
  userText(text) {
    return text
      .replace(/<(environment_context|user_instructions|turn_aborted|permissions instructions)>[\s\S]*?<\/\1>/g, "")
      .trim();
  },
  context(t) {
    const all = `${t.system}\n${t.messages
      .filter((m) => m.role === "user")
      .flatMap((m) => m.parts)
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n")}`;
    return { cwd: /<cwd>([^<]+)<\/cwd>/.exec(all)?.[1].trim() ?? null, branch: null };
  },
  version: (record) => versionIn(record, /codex_[a-z_]+|codex-[a-z-]+/),
  // On every call of a session signed in with ChatGPT (confirmed on 0.160.1).
  account: (record) => (record.headers["chatgpt-account-id"] ? { provider: "openai", id: record.headers["chatgpt-account-id"] } : null),
  // 0.157 sends one turn_id on every call of a turn, in the turn metadata header and in the body.
  turnId(record, body) {
    try {
      const meta = JSON.parse(record.headers["x-codex-turn-metadata"] ?? "") as Obj;
      if (typeof meta.turn_id === "string") return meta.turn_id;
    } catch {
      // header absent or not JSON
    }
    const meta = isObj(body) && isObj(body.client_metadata) ? body.client_metadata : null;
    return meta && typeof meta.turn_id === "string" ? meta.turn_id : null;
  },
};

/** For harnesses that speak whichever wire format their provider is configured with. */
function transcriptByRoute(record: CallRecord, body: unknown): Transcript {
  const route = record.route ?? "";
  if (route.includes("/messages")) return parseAnthropicBody(body);
  if (route.includes("/responses")) return parseResponsesBody(body);
  return parseChatBody(body);
}

const generic: HarnessAdapter = {
  id: "other",
  detect: () => true,
  transcript: transcriptByRoute,
  // Fingerprint fallback (requirement 2): harnesses resend the conversation on every call, so the key,
  // system prompt and first user message stay stable across a session.
  session(record, _body, t) {
    const first = t.messages.find((m) => m.role === "user");
    if (!first) return null;
    const firstText = first.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    return {
      sessionId: `fp_${sha(`${record.key_hash ?? ""}\0${sha(t.system)}\0${sha(firstText)}`).slice(0, 32)}`,
      inferred: true,
      agentId: null,
      parentAgentId: null,
    };
  },
  isAuxiliary: () => false,
  userText: (text) => text.trim(),
  context: () => ({ cwd: null, branch: null }),
};

// OpenCode 1.18 sends the same identity headers on all three wire formats; which format it speaks
// depends on the provider block the user points at the router.
const openCode: HarnessAdapter = {
  id: "opencode",
  detect(record) {
    const h = record.headers;
    return "x-opencode-session-id" in h || /^opencode\//i.test(h["user-agent"] ?? "");
  },
  transcript(record, body) {
    const t = transcriptByRoute(record, body);
    // Its shell tool never reports an exit code, and on the Messages format a result is flagged
    // only when the tool itself threw. An unflagged result is therefore unknown, not a success.
    for (const m of t.messages) for (const p of m.parts) if (p.type === "tool_result" && p.isError === false) p.isError = null;
    return t;
  },
  session(record, body, t) {
    const h = record.headers;
    // Responses-format providers also carry the session id as the prompt cache key.
    const cacheKey = isObj(body) && typeof body.prompt_cache_key === "string" && body.prompt_cache_key.startsWith("ses_") ? body.prompt_cache_key : null;
    const own = h["x-opencode-session-id"] ?? cacheKey;
    // Releases before the session header, or a proxy that drops it: fall back to the fingerprint.
    if (!own) return generic.session(record, body, t);
    // A subagent runs as a child session; its calls roll up into the session that spawned it.
    const parent = h["x-opencode-parent-session-id"];
    return parent
      ? { sessionId: parent, inferred: false, agentId: own, parentAgentId: "main" }
      : { sessionId: own, inferred: false, agentId: null, parentAgentId: null };
  },
  isAuxiliary: (t) => !t.hasTools,
  version: (record) => versionIn(record, /opencode/),
  // After an interrupt, 1.18.35 sends the cut-off tool's result and the next prompt as two user items,
  // which arrive as one message.
  promptsBesideToolResults: true,
  userText(text) {
    const stripped = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
    // `opencode run "fix the test"` re-quotes any argument that contains a space.
    const quoted = /^"((?:[^"\\]|\\[\s\S])*)"$/.exec(stripped);
    return quoted ? quoted[1].replace(/\\"/g, '"') : stripped;
  },
  context(t) {
    // The system prompt ends with an <env> block; it names no branch.
    return { cwd: /^\s*Working directory: (.+)$/m.exec(t.system)?.[1].trim() ?? null, branch: null };
  },
};

export const ADAPTERS: HarnessAdapter[] = [claudeCode, codex, openCode, generic];

export function pickAdapter(record: CallRecord, body: unknown): HarnessAdapter {
  return ADAPTERS.find((a) => a.detect(record, body)) ?? generic;
}
