// Incremental parsing and turn detection (spec § Capture pipeline, steps 4–5).
import type { HarnessAdapter } from "./adapters";
import { hashMsg, type Msg } from "./transcript";

export interface Mark {
  count: number;
  hash: string;
  at: string;
}

export interface Advance {
  /** Messages not seen in an earlier call of this conversation. */
  fresh: Msg[];
  mark: Mark | null;
  /** The call is older than one already processed; it adds cost but nothing to parse. */
  stale: boolean;
  /**
   * The conversation still holds everything the previous call had, and adds to it. This one
   * decision drives both what is parsed and what is stored (payload-delta.ts).
   */
  continues: boolean;
}

/**
 * Harnesses resend the whole conversation each call, so each conversation keeps a high-water mark
 * (message count plus a hash of the last message) and only messages past it are parsed.
 */
export function advance(messages: Msg[], prev: Mark | undefined, at: string): Advance {
  if (!messages.length) return { fresh: [], mark: prev ?? null, stale: false, continues: false };
  const mark: Mark = { count: messages.length, hash: hashMsg(messages[messages.length - 1]), at };
  if (!prev) return { fresh: messages, mark, stale: false, continues: false };
  if (messages.length >= prev.count && hashMsg(messages[prev.count - 1]) === prev.hash) {
    return { fresh: messages.slice(prev.count), mark, stale: false, continues: true };
  }
  if (at < prev.at) return { fresh: [], mark: prev, stale: true, continues: false };
  // The history was rewritten (compaction, rewind). Earlier messages were already parsed in their
  // original form, so only the newest one is new.
  return { fresh: messages.slice(-1), mark, stale: false, continues: false };
}

/**
 * A call whose newest message is user-written text, not a tool result, starts a new turn.
 * Returns that text, or null.
 */
export function newTurnPrompt(
  messages: Msg[],
  fresh: Msg[],
  adapter: HarnessAdapter,
  /** Set when the harness itself says a new turn began: text beside a tool result is then a prompt typed after an interrupt. */
  opts: { besideToolResults?: boolean } = {},
): string | null {
  const newest = messages[messages.length - 1];
  if (!newest || newest.role !== "user" || !fresh.includes(newest)) return null;
  if (!opts.besideToolResults && newest.parts.some((p) => p.type === "tool_result")) return null;
  const texts = newest.parts.flatMap((p) => (p.type === "text" ? [p.text] : []));
  const text = (adapter.userTexts?.(texts) ?? texts)
    .map((t) => adapter.userText(t))
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || null;
}

/** The title a card gets before (or without) a summary: the first prompt line, cut to 80 characters. */
export function fallbackTitle(prompt: string): string {
  const line = prompt.split("\n").find((l) => l.trim())?.trim() ?? "Untitled task";
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}
