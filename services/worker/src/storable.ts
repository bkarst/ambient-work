// Postgres refuses two things a harness can send: a NUL character, in text and in jsonb, and in jsonb
// half of a UTF-16 surrogate pair (an emoji cut in two where a long output was shortened). Both turn
// up when a command prints a binary file or a prompt is pasted from one, and one such hook event once
// held up every event behind it for a day. So text from a harness passes through here before it is
// stored: in the dashboard as hook events arrive (apps/web/src/lib/hooks.ts), and in the engine before
// it reads a call's bodies (`processCall`).

const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const EVERY_UNSTORABLE = new RegExp(UNSTORABLE.source, "g");

/** The value with each NUL and lone surrogate in its strings and keys replaced by U+FFFD. A value with none is returned as it is, uncopied. */
export function storable<T>(value: T): T {
  return unstorable(value) ? (cleaned(value) as T) : value;
}

function unstorable(value: unknown): boolean {
  if (typeof value === "string") return UNSTORABLE.test(value);
  if (Array.isArray(value)) return value.some(unstorable);
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) if (unstorable(k) || unstorable(v)) return true;
  }
  return false;
}

function cleaned(value: unknown): unknown {
  if (typeof value === "string") return value.replace(EVERY_UNSTORABLE, "\uFFFD");
  if (Array.isArray(value)) return value.map(cleaned);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [cleaned(k), cleaned(v)]));
  return value;
}
