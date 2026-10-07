// Masks secrets (spec § Privacy, security and retention: Redaction). What counts as a secret is
// defined once, in packages/redaction/rules.json. The callback loads the same file
// (router/ambient_work_callback/redact.py) and masks before anything is stored; the worker masks
// again whatever it writes and sends, since replays and tests bypass the callback, and summarizer
// output. Both test suites run the vectors beside the rules.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface RuleDoc {
  mask: string;
  minLength: number;
  minEntropy: number;
  rules: { kind: string; pattern: string; group: number; literals: string[]; lowered?: boolean; generated?: boolean }[];
}

/**
 * The rules file beside this one in the repository. The dashboard also masks with this file, and its
 * bundler may move the code; from there the app's own directory, two levels below the repository
 * root like the worker's, still finds it.
 */
function rulesFile(): string {
  const beside = new URL("../../../packages/redaction/rules.json", import.meta.url);
  return beside.protocol === "file:" && existsSync(beside) ? fileURLToPath(beside) : path.resolve(process.cwd(), "../../packages/redaction/rules.json");
}

const doc = JSON.parse(readFileSync(rulesFile(), "utf8")) as RuleDoc;
// `d` reports where each group matched, which is how a secret inside a longer match is cut out.
const RULES = doc.rules.map((r) => ({ ...r, pattern: new RegExp(r.pattern, "dg") }));

/** The text in lower case, at the same length, so offsets in it are offsets in the original. */
function lowered(text: string): string {
  const low = text.toLowerCase();
  // A handful of non-ASCII letters change length when lowered; this is slow but exact.
  return low.length === text.length ? low : text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Shannon entropy in bits per character. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const length = [...text].length;
  let bits = 0;
  for (const n of counts.values()) bits -= (n / length) * Math.log2(n / length);
  return bits;
}

function looksGenerated(value: string): boolean {
  if (value.startsWith("[REDACTED:")) return false;
  return /[0-9]/.test(value) && /[A-Za-z]/.test(value) && entropy(value) >= doc.minEntropy;
}

function apply(rule: (typeof RULES)[number], text: string): string {
  const haystack = rule.lowered ? lowered(text) : text;
  if (!rule.literals.some((literal) => haystack.includes(literal))) return text;
  const pieces: string[] = [];
  let last = 0;
  for (const match of haystack.matchAll(rule.pattern)) {
    const [start, end] = match.indices![rule.group];
    // A name followed by "(" is a function call, not a value.
    if (rule.generated && (!looksGenerated(text.slice(start, end)) || text[end] === "(")) continue;
    pieces.push(text.slice(last, start), doc.mask.replace("{kind}", rule.kind));
    last = end;
  }
  return pieces.length ? pieces.join("") + text.slice(last) : text;
}

/** The text with secrets masked. */
export function redact(text: string): string {
  // Too short to hold a secret worth masking.
  if (text.length < doc.minLength) return text;
  for (const rule of RULES) text = apply(rule, text);
  return text;
}

/** Masks secrets in every string of a JSON-like value. Keys are left alone. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}
