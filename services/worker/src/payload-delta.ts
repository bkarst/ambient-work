// The stored form of a call's bodies (spec § Non-functional requirements, Storage: only the messages
// new since the session's previous call). A harness resends its whole conversation, its system
// prompt and its tool definitions on every call; a stored payload keeps the items the conversation
// gained since the previous stored call, leaves out large fields that did not change, and points
// at that previous payload so the full request can be rebuilt.
//
// Whether a call continues the one before it is decided once, by `advance` in turns.ts. This module
// only acts on that decision, so parsing and storage cannot disagree about it.
import { sha } from "./transcript";

export interface StoredPayload {
  v: 1;
  callId: string;
  /** Pointer to the payload this one continues, or null when it stands alone. */
  prev: string | null;
  /** The request body without its conversation and without the fields named in `same`. */
  request: unknown;
  /** The conversation items past the first `base`, which the payload at `prev` already holds. */
  conversation: { key: ConversationKey; base: number; items: unknown[] } | null;
  /** Request fields left out because they equal the ones in the payload at `prev`. */
  same: string[];
  response: unknown;
}

/** What the next call needs to know about a stored payload in order to continue it. */
export interface StoredPosition {
  /** Items in the conversation at that call. */
  raw: number;
  /** Hashes of the large request fields at that call. */
  stat: Record<string, string>;
  /** Pointer to that call's stored payload. */
  ptr: string;
}

type ConversationKey = "messages" | "input";
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Fields smaller than this are stored on every call; comparing them would save nothing. */
const LARGE_FIELD_CHARS = 256;

/** Stable across resends: harnesses move `cache_control` markers from call to call. */
function stableHash(value: unknown): string {
  return sha(JSON.stringify(value, (key, v: unknown) => (key === "cache_control" ? undefined : v)) ?? "null").slice(0, 32);
}

function conversationOf(request: Obj): { key: ConversationKey; items: unknown[] } | null {
  for (const key of ["messages", "input"] as const) if (Array.isArray(request[key])) return { key, items: request[key] };
  return null;
}

/** A call's bodies exactly as they are, continuing nothing. */
export function wholePayload(payload: { request: unknown; response: unknown }, callId: string): StoredPayload {
  return deltaPayload(payload, undefined, callId).stored;
}

/**
 * The payload to store for one call.
 * @param continued the stored payload this call's conversation continues; undefined to store it whole
 *                  (a first call, a rewritten history, a call out of order, a call the harness made on its own)
 * @returns `position` is what the next call needs, less the pointer, or null if the body has no conversation
 */
export function deltaPayload(
  payload: { request: unknown; response: unknown },
  continued: StoredPosition | undefined,
  callId: string,
): { stored: StoredPayload; position: Omit<StoredPosition, "ptr"> | null } {
  const whole: StoredPayload = { v: 1, callId, prev: null, request: payload.request, conversation: null, same: [], response: payload.response };
  if (!isObj(payload.request)) return { stored: whole, position: null };
  const conv = conversationOf(payload.request);
  if (!conv) return { stored: whole, position: null };

  const { [conv.key]: _conversation, ...fields } = payload.request;
  const stat: Record<string, string> = {};
  for (const [name, value] of Object.entries(fields)) {
    if ((JSON.stringify(value) ?? "").length >= LARGE_FIELD_CHARS) stat[name] = stableHash(value);
  }
  const position = { raw: conv.items.length, stat };

  if (!continued || conv.items.length < continued.raw) {
    return { stored: { ...whole, request: fields, conversation: { key: conv.key, base: 0, items: conv.items } }, position };
  }
  const same = Object.keys(stat).filter((name) => continued.stat[name] === stat[name]);
  const request = Object.fromEntries(Object.entries(fields).filter(([name]) => !same.includes(name)));
  return {
    stored: { ...whole, prev: continued.ptr, request, same, conversation: { key: conv.key, base: continued.raw, items: conv.items.slice(continued.raw) } },
    position,
  };
}

export interface Rebuilt {
  request: unknown;
  response: unknown;
  /** False when a payload this one continues is gone, as retention removes the oldest first. */
  complete: boolean;
}

/**
 * The full bodies of a call, rebuilt from its stored payload and the ones it continues. Items and
 * fields carried over from earlier calls come back as those calls stored them, so they can differ
 * from what was sent in cache markers only.
 */
export async function rebuildPayload(pointer: string, load: (pointer: string) => Promise<StoredPayload | null>): Promise<Rebuilt | null> {
  const newest = await load(pointer);
  if (!newest) return null;
  if (!isObj(newest.request) || !newest.conversation) return { request: newest.request, response: newest.response, complete: true };

  // Walk back until nothing is owed: every earlier item accounted for, every left-out field found.
  const chain = [newest];
  const owed = new Set(newest.same);
  let complete = true;
  while (chain[chain.length - 1].prev && (chain[chain.length - 1].conversation!.base > 0 || owed.size)) {
    const earlier = await load(chain[chain.length - 1].prev!);
    if (!earlier || !isObj(earlier.request) || !earlier.conversation) {
      complete = false;
      break;
    }
    for (const name of [...owed]) if (name in earlier.request && !earlier.same.includes(name)) owed.delete(name);
    chain.push(earlier);
  }
  if (chain[chain.length - 1].conversation!.base > 0 || owed.size) complete = false;

  let items: unknown[] = [];
  const fields: Obj = {};
  for (const stored of chain.reverse()) {
    const conv = stored.conversation!;
    // With an earlier payload gone, what remains starts where the oldest one left begins.
    items = [...items.slice(0, Math.min(conv.base, items.length)), ...conv.items];
    for (const name of Object.keys(fields)) if (!(name in (stored.request as Obj)) && !stored.same.includes(name)) delete fields[name];
    Object.assign(fields, stored.request);
  }
  return { request: { ...fields, [newest.conversation.key]: items }, response: newest.response, complete };
}
