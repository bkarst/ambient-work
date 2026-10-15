// What the capture sessions share (spec/pms-integration.md § Verification strategy, stage 1): a
// recorder that keeps each call's request shape, status, the headers the adapters read and the
// body, and a redactor that replaces every name, email and account id before a fixture is written.
// The fixtures are the first contract the adapters are held to, and the weekly live run repeats them.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

export interface Step {
  name: string;
  request: { method: string; path: string; body?: unknown };
  status: number;
  /** Only the headers the adapters read: rate limits, retry hints, delivery ids. */
  headers: Record<string, string>;
  body: unknown;
  /** What the step was checking, and what the answer means for the design. */
  note?: string;
  ms: number;
}

export interface Capture {
  tool: "jira" | "monday" | "github";
  capturedAt: string;
  apiVersion: string;
  steps: Step[];
}

const KEPT_HEADERS = /^(x-ratelimit-|ratelimit|beta-ratelimit|retry-after|x-atlassian-|x-arequestid|x-github-|x-request-id|content-type$|date$)/i;

/** A recorder for one capture session. Every call goes through `call`, whatever it does. */
export class Recorder {
  readonly capture: Capture;
  constructor(tool: Capture["tool"], apiVersion: string) {
    this.capture = { tool, capturedAt: new Date().toISOString(), apiVersion, steps: [] };
  }

  async call<T = unknown>(name: string, method: string, url: string, init: { headers?: Record<string, string>; body?: unknown; note?: string } = {}): Promise<{ status: number; headers: Record<string, string>; body: T }> {
    const started = performance.now();
    const res = await fetch(url, {
      method,
      // Jira refuses a DELETE with no Content-Type ("Content-Type 'null' is not supported"), body or not.
      headers: { accept: "application/json", ...(init.body !== undefined || method !== "GET" ? { "content-type": "application/json" } : {}), ...init.headers },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // not JSON: kept as text
    }
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (KEPT_HEADERS.test(k)) headers[k] = v;
    });
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    this.capture.steps.push({ name, request: { method, path, ...(init.body !== undefined ? { body: init.body } : {}) }, status: res.status, headers, body, note: init.note, ms: Math.round(performance.now() - started) });
    console.log(`${res.status} ${method} ${path}  (${name}${init.note ? `: ${init.note}` : ""})`);
    if (res.status >= 400) console.log(`     ${text.slice(0, 300).replace(/\s+/g, " ")}`);
    return { status: res.status, headers, body: body as T };
  }

  /** A step that is not an HTTP call: an answer worked out from earlier ones. */
  note(name: string, note: string, body: unknown = null): void {
    this.capture.steps.push({ name, request: { method: "NOTE", path: "" }, status: 0, headers: {}, body, note, ms: 0 });
    console.log(`     ${name}: ${note}`);
  }

  /**
   * Writes the capture, redacted, as `<tool>-<api version>-captured-<date>.json`. With CAPTURE_RAW_DIR set, the
   * unredacted capture is written there too, for debugging a run; never point it inside the repository.
   */
  save(redactor: Redactor): string {
    mkdirSync(FIXTURES, { recursive: true });
    const day = this.capture.capturedAt.slice(0, 10);
    const name = `${this.capture.tool}-${this.capture.apiVersion}-captured-${day}.json`;
    const raw = process.env.CAPTURE_RAW_DIR;
    if (raw) {
      mkdirSync(raw, { recursive: true });
      writeFileSync(join(raw, name), JSON.stringify(this.capture, null, 2) + "\n");
    }
    const file = join(FIXTURES, name);
    const redacted = redactor.apply(this.capture);
    // Whatever the rules missed is caught here: a fixture with a leftover never gets written.
    const left = redactor.leftovers(JSON.stringify(redacted));
    if (left.length) throw new Error(`redaction left ${left.length} sensitive value(s) in the capture: ${left.map((l) => `${l.slice(0, 3)}…`).join(", ")}`);
    writeFileSync(file, JSON.stringify(redacted, null, 2) + "\n");
    return file;
  }
}

/**
 * Names, emails, ids and hosts replaced by made-up ones, consistently within a fixture. It walks
 * the parsed capture, so a replacement can never break the JSON: values of named keys are replaced
 * whole, and string rules apply inside every string.
 */
export class Redactor {
  private readonly counters = new Map<string, Map<string, number>>();
  private readonly strings: { pattern: RegExp; replace: (m: string) => string }[] = [];
  private readonly keys = new Map<string, (v: unknown) => unknown>();
  /** Values that must not survive redaction, checked after it runs. */
  private readonly sensitive: string[] = [];

  private numbered(label: string, value: string): number {
    let m = this.counters.get(label);
    if (!m) this.counters.set(label, (m = new Map()));
    let n = m.get(value);
    if (n === undefined) m.set(value, (n = m.size + 1));
    return n;
  }

  /** Replaces an exact string, wherever it appears inside a string value, with a fixed stand-in. */
  exact(value: string | undefined | null, replacement: string): this {
    if (!value) return this;
    this.sensitive.push(value);
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.strings.push({ pattern: new RegExp(escaped, "gi"), replace: () => replacement });
    return this;
  }

  /** Replaces a value only where it stands as a whole word (an id inside a longer number is left alone), with a fixed stand-in. */
  word(value: string | number | undefined | null, replacement: string): this {
    if (value === undefined || value === null || value === "") return this;
    const v = String(value);
    this.sensitive.push(v);
    const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    this.strings.push({ pattern: new RegExp(`(?<![\\w])${escaped}(?![\\w])`, "g"), replace: () => replacement });
    return this;
  }

  /** Replaces every match of `pattern` inside string values with `<label>-N`, the same N for the same match. */
  rule(pattern: RegExp, label: string): this {
    this.strings.push({ pattern, replace: (m) => `${label}-${this.numbered(label, m)}` });
    return this;
  }

  /** Replaces the whole value of every key with this name: `format(n)` for the n-th distinct value, or a fixed value. */
  key(name: string, replacement: ((n: number) => unknown) | unknown): this {
    this.keys.set(name, (v) => {
      if (typeof replacement !== "function") return replacement;
      if (typeof v === "string" && v) this.sensitive.push(v);
      return (replacement as (n: number) => unknown)(this.numbered(`key:${name}`, JSON.stringify(v)));
    });
    return this;
  }

  apply<T>(value: T): T {
    const walk = (v: unknown, key?: string): unknown => {
      if (key !== undefined && this.keys.has(key) && v !== null && v !== undefined) return this.keys.get(key)!(v);
      if (typeof v === "string") return this.strings.reduce((out, r) => out.replace(r.pattern, (m) => r.replace(m)), v);
      if (typeof v === "number") {
        // An id can arrive as a JSON number (monday's userId); it is rewritten like text, and stays a number when it can.
        const text = String(v);
        const out = this.strings.reduce((acc, r) => acc.replace(r.pattern, (m) => r.replace(m)), text);
        return out === text ? v : /^\d+$/.test(out) ? Number(out) : out;
      }
      if (Array.isArray(v)) return v.map((x) => walk(x));
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
      return v;
    };
    return walk(value) as T;
  }

  /** Sensitive values still present in the text. Short ones are skipped: a three-letter name would match everywhere. */
  leftovers(text: string): string[] {
    const lower = text.toLowerCase();
    return [...new Set(this.sensitive)].filter((s) => {
      if (s.length < 6) return false;
      // Numeric ids count only as whole numbers: 119586277 inside 1195862770 is a different id.
      if (/^\d+$/.test(s)) return new RegExp(`(?<!\\d)${s}(?!\\d)`).test(text);
      return lower.includes(s.toLowerCase());
    });
  }
}

export function env(name: string, fallback?: string): string | undefined {
  return process.env[name] || fallback;
}

export function need(name: string, ...alternatives: string[]): string {
  for (const n of [name, ...alternatives]) {
    const v = process.env[n];
    if (v) return v;
  }
  throw new Error(`set ${name}${alternatives.length ? ` (or ${alternatives.join(", ")})` : ""} in the environment`);
}
