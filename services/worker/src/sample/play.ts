// Turns a story's sessions into what the harness would have sent: call records for the agents that go
// through the router, built by the simulator the tests use (replay/sim.ts), and hook events for the
// two that do not (Cursor, and Claude Code under Remote Control). The engine reads both as it reads
// real traffic, so a card's status, evidence and cost are never written by hand.
import { createHash } from "node:crypto";
import type { HookEventKind } from "@ambiently/db";
import type { CallRecord } from "../record";
import type { PriceMap } from "../pricing";
import { bash, ClaudeCodeSim, CodexSim, edit as claudeEdit, ocBash, ocEdit, ocRead, OpenCodeSim, PRICES, read as claudeRead, shResult, type ToolStep } from "../replay/sim";
import { step, type Act, type Session, type Step, type Turn, type When } from "./story";
import { PEOPLE, REPOS } from "./world";

const OWNER = "acme";

/** The same numbers every time for the same seed, so two loads differ only in their dates. */
export function dice(seed: string): (from: number, to: number) => number {
  let h = createHash("sha256").update(seed).digest();
  let i = 0;
  return (from, to) => {
    if (i + 4 > h.length) {
      h = createHash("sha256").update(h).digest();
      i = 0;
    }
    const n = h.readUInt32BE(i) / 0x1_0000_0000;
    i += 4;
    return Math.floor(from + n * (to - from + 1));
  };
}

export const hex = (seed: string, length: number) => createHash("sha256").update(seed).digest("hex").slice(0, length);
export const uuidFrom = (seed: string) => {
  const h = hex(seed, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** A `When` as a date: working days skip weekends, and the time is the local one. */
export function dateOf(when: When, now: Date): Date {
  if ("minutesAgo" in when) return new Date(now.getTime() - when.minutesAgo * 60_000);
  const d = new Date(now);
  for (let left = when.day; left > 0; ) {
    d.setDate(d.getDate() - 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) left--;
  }
  const [h, m] = when.time.split(":").map(Number);
  d.setHours(h, m, 0, 0);
  return d;
}

/** A hook event before it has a row: what the forwarder (installer/connect.py) sends. */
export interface SampleHookEvent {
  eventId: string;
  kind: HookEventKind;
  data: Record<string, unknown>;
  at: Date;
}

/** One thing to hand the engine, and the turn it belongs to. `endsTurn` marks the turn's last one. */
export type Beat = { at: Date; turn: number; endsTurn: boolean } & ({ record: CallRecord } | { events: SampleHookEvent[] });

// -- what commands print -----------------------------------------------------------------------------

interface Shell {
  command: string;
  output: string;
  failed: boolean;
}

/** Where the session stands in git as it goes, so a push names the branch the commit was made on. */
class Checkout {
  head = hex("main", 7);
  constructor(readonly repo: string, public branch: string) {}

  shell(a: Exclude<Act, { act: "read" } | { act: "edit" }>): Shell {
    const ok = (command: string, output: string): Shell => ({ command, output, failed: false });
    switch (a.act) {
      case "run":
        return { command: a.command, output: a.output, failed: a.failed };
      case "branch":
        this.branch = a.name;
        return ok(`git checkout -b ${a.name}`, `Switched to a new branch '${a.name}'`);
      case "commit": {
        const roll = dice(a.message);
        this.head = hex(`${this.repo}:${a.message}`, 7);
        return ok(`git add -A && git commit -m "${a.message}"`, `[${this.branch} ${this.head}] ${a.message}\n ${a.files} file${a.files === 1 ? "" : "s"} changed, ${roll(4, 38) * a.files} insertions(+), ${roll(1, 14) * a.files} deletions(-)`);
      }
      case "push": {
        const main = this.branch === "main";
        const ref = main ? `   ${hex(`${this.repo}:before:${this.head}`, 7)}..${this.head}  main -> main` : ` * [new branch]      ${this.branch} -> ${this.branch}`;
        return ok(main ? "git push origin main" : `git push -u origin ${this.branch}`, `To github.com:${OWNER}/${this.repo}.git\n${ref}`);
      }
      case "pr":
        return ok(`gh pr create --title "${a.title}" --fill`, `https://github.com/${OWNER}/${this.repo}/pull/${a.number}`);
      case "merge":
        return ok(`gh pr merge ${a.number} --squash --delete-branch`, `✓ Squashed and merged pull request #${a.number} (${a.title})\n✓ Deleted branch ${this.branch} and switched to branch main`);
    }
  }
}

/** The agent's first look at where it is. Its output is also what names the repository, as in a real session. */
const arrive = (repo: string): Act => ({ act: "run", command: "git remote -v && git status --short", output: `origin\tgit@github.com:${OWNER}/${repo}.git (fetch)\norigin\tgit@github.com:${OWNER}/${repo}.git (push)`, failed: false });

/** Every call of a turn: the scripted ones, with reading around the repository before the first that changes something. */
function callsOf(s: Session, t: Turn, first: boolean, seed: string): Step[] {
  const files = REPOS[s.repo].files;
  const roll = dice(`${seed}:digging`);
  const digging = Array.from({ length: t.digging ?? 0 }, (_, i) => {
    const file = files[roll(0, files.length - 1)];
    return i % 4 === 3 ? step("", { act: "run", command: `git log --oneline -5 -- '${file}'`, output: "", failed: false }) : step("", { act: "read", file }, ...(i % 2 ? [{ act: "read" as const, file: files[roll(0, files.length - 1)] }] : []));
  });
  const steps = t.steps.map((x) => ({ ...x, acts: [...x.acts] }));
  if (first) {
    if (steps.length) steps[0].acts.unshift(arrive(s.repo));
    else steps.push(step("", arrive(s.repo)));
  }
  const change = steps.findIndex((x) => x.acts.some((a) => a.act === "edit"));
  const at = change < 0 ? steps.length : Math.max(1, change);
  return [...steps.slice(0, at), ...digging, ...steps.slice(at)];
}

// -- agents that go through the router ---------------------------------------------------------------

function routed(s: Session, seed: string, now: Date): Beat[] {
  const who = PEOPLE[s.by];
  const opts = { sessionId: uuidFrom(seed), litellmUserId: who.litellmUserId, litellmTeamId: null, cwd: `/Users/${s.by}/src/${s.repo}`, branch: s.branch };
  const git = new Checkout(s.repo, s.branch ?? "main");
  const sim =
    s.agent === "codex" ? new CodexSim(opts)
    : s.agent === "opencode" ? new OpenCodeSim({ ...opts, sessionId: `ses_${hex(seed, 26)}`, version: "1.18.35", plugin: { repo: `${OWNER}/${s.repo}` } })
    : new ClaudeCodeSim(opts);
  const full = (file: string) => `${opts.cwd}/${file}`;
  const tool = (a: Act): ToolStep => {
    if (sim instanceof CodexSim) {
      if (a.act === "read") return shResult(`sed -n '1,200p' '${a.file}'`, "…");
      if (a.act === "edit") return codexPatch(a.file);
      const c = git.shell(a);
      return shResult(c.command, c.output, c.failed);
    }
    const open = sim instanceof OpenCodeSim;
    if (a.act === "read") return open ? ocRead(full(a.file)) : claudeRead(full(a.file));
    if (a.act === "edit") return open ? ocEdit(full(a.file)) : claudeEdit(full(a.file));
    const c = git.shell(a);
    return open ? ocBash(c.command, c.output, { exit: c.failed ? 1 : 0 }) : bash(c.command, c.output, c.failed);
  };

  const roll = dice(`${seed}:pace`);
  const ends: number[] = [];
  s.turns.forEach((t, i) => {
    if (i) sim.wait((t.after ?? 6) * 60);
    sim.prompt(t.prompt);
    if (!i && !(sim instanceof CodexSim)) sim.auxiliary();
    callsOf(s, t, !i, `${seed}:${i}`).forEach((x, n) => {
      sim.agent(x.say, x.acts.map(tool));
      if (sim instanceof OpenCodeSim) sim.onBranch(git.branch);
      sim.wait(roll(9, 70));
      if (!n && t.subagent && !(sim instanceof CodexSim)) {
        sim.subagent(sim instanceof OpenCodeSim ? `ses_${hex(`${seed}:${i}:sub`, 26)}` : `agent-${hex(`${seed}:${i}:sub`, 8)}`, t.subagent.ask, t.subagent.finds.map(tool), t.subagent.report);
        sim.wait(roll(20, 60));
      }
    });
    sim.agent(t.reply);
    ends.push(sim.records.length - 1);
  });

  const start = dateOf(s.at, now).getTime();
  const at = (offset: string | null) => new Date(start + Number(offset) * 1000);
  const keyHash = hex(`key:${who.litellmUserId}`, 64);
  return realisticUsage(sim.records).map((r, i) => ({
    at: at(r.ended_at), turn: ends.findIndex((e) => i <= e), endsTurn: ends.includes(i),
    record: { ...r, key_hash: keyHash, started_at: at(r.started_at).toISOString(), ended_at: at(r.ended_at).toISOString() },
  }));
}

/** A Codex script that only patches a file. */
const codexPatch = (file: string): ToolStep => ({
  name: "exec",
  input: `text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch`)}));\n`,
  result: "{}",
  parts: ["{}"],
});

/**
 * The scripted requests leave out the system prompt, the tool definitions and the files an agent
 * reads, so their own token counts make a day's work cost a cent. This gives each call the size such
 * a call has: a context that starts at some tens of thousands of tokens, is mostly read from the
 * cache, and grows as the agent works.
 */
export function realisticUsage(records: CallRecord[]): CallRecord[] {
  const contexts = new Map<string, number>();
  return records.map((r) => {
    if (r.status === "failure") return r;
    const roll = dice(r.call_id);
    const request = r.payload?.request as { tools?: unknown } | undefined;
    const [pin, pout] = PRICES[r.model ?? ""] ?? [3, 15];
    // A title: one small request with no tools.
    if (!request?.tools && r.route !== "/codex/responses") {
      const [input, output] = [roll(500, 1400), roll(8, 24)];
      return { ...r, input_tokens: input, output_tokens: output, cache_read_tokens: 0, cache_write_tokens: 0, cost: (input * pin + output * pout) / 1e6 };
    }
    const agent = r.headers["x-claude-code-agent-id"] ?? (r.headers["x-opencode-parent-session-id"] && r.headers["x-opencode-session-id"]) ?? "main";
    const u = nextUsage(contexts, agent, agent === "main", roll);
    // Only Anthropic's API reports what was written to the cache; elsewhere it is plain input.
    const split = r.provider === "anthropic" ? { input: u.fresh, write: u.added } : { input: u.fresh + u.added, write: 0 };
    return {
      ...r, input_tokens: split.input, cache_write_tokens: split.write, cache_read_tokens: u.cached, output_tokens: u.output,
      cost: (split.input * pin + split.write * pin * 1.25 + u.cached * pin * 0.1 + u.output * pout) / 1e6,
    };
  });
}

function nextUsage(contexts: Map<string, number>, agent: string, main: boolean, roll: ReturnType<typeof dice>) {
  const cached = contexts.get(agent) ?? 0;
  const added = cached ? roll(700, 8200) : main ? roll(19_000, 34_000) : roll(6000, 12_000);
  // A conversation this long is compacted: it goes on from a summary.
  contexts.set(agent, cached + added > 172_000 ? 41_000 : cached + added);
  return { cached, added, fresh: roll(3, 60), output: roll(160, 2400) };
}

// -- agents captured through hooks -------------------------------------------------------------------

/** What hook-captured calls are priced with: the same list prices, in the form the proxy's price map has. */
export const SAMPLE_PRICES: PriceMap = Object.fromEntries(
  Object.entries(PRICES).map(([model, [input, output]]) => [model, { input_cost_per_token: input / 1e6, output_cost_per_token: output / 1e6, cache_read_input_token_cost: input / 1e7, cache_creation_input_token_cost: (input * 1.25) / 1e6 }]),
);
const HOOK_MODEL = "claude-sonnet-5-5";

function hooked(s: Session, seed: string, now: Date): Beat[] {
  const cursor = s.agent === "cursor";
  const git = new Checkout(s.repo, s.branch ?? "main");
  const cwd = `/Users/${s.by}/src/${s.repo}`;
  const place = () => ({ cwd, branch: git.branch, repo: `${OWNER}/${s.repo}` });
  const pace = dice(`${seed}:pace`);
  const contexts = new Map<string, number>();
  let clock = dateOf(s.at, now).getTime();
  let n = 0;
  const beats: Beat[] = [];
  s.turns.forEach((t, i) => {
    if (i) clock += (t.after ?? 6) * 60_000;
    const events: SampleHookEvent[] = [];
    const add = (kind: HookEventKind, data: Record<string, unknown>) => events.push({ eventId: hex(`${seed}:event:${n++}`, 32), kind, data, at: new Date(clock) });
    const promptId = uuidFrom(`${seed}:prompt:${i}`);
    if (!i) add("session_start", { ...place(), source: "startup" });
    clock += 1000;
    add("prompt", { ...place(), promptId, prompt: t.prompt });
    // Claude Code reports each model request; Cursor reports a whole turn's as one.
    const turn = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const request = (id: string) => {
      const u = nextUsage(contexts, "main", true, dice(id));
      const d = { input: u.fresh, output: u.output, cacheRead: u.cached, cacheWrite: u.added };
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) turn[k] += d[k];
      if (!cursor) add("usage", { requestId: `req_${hex(id, 24)}`, model: HOOK_MODEL, version: "2.1.292", promptId, cacheWrite1h: 0, ...d });
    };
    for (const x of callsOf(s, t, false, `${seed}:${i}`)) {
      clock += pace(6, 50) * 1000;
      request(`${seed}:request:${n}`);
      for (const a of x.acts) {
        // The forwarder sends commands and edits; what the agent reads is not reported.
        if (a.act === "read") continue;
        clock += pace(1, 12) * 1000;
        const ids = { toolUseId: `toolu_${hex(`${seed}:tool:${n}`, 20)}`, promptId };
        if (a.act === "edit") add("tool", { ...ids, tool: cursor ? "Write" : "Edit", input: { file_path: `${cwd}/${a.file}` }, output: "", exitCode: null, ok: true });
        else {
          const c = git.shell(a);
          add("tool", { ...ids, tool: cursor ? "Shell" : "Bash", input: { command: c.command }, output: c.output, exitCode: c.failed ? 1 : 0, ok: !c.failed });
        }
      }
    }
    clock += pace(5, 30) * 1000;
    request(`${seed}:request:${n}`);
    if (cursor) add("usage", { requestId: promptId, model: HOOK_MODEL, promptId, cacheWrite1h: 0, ...turn });
    add("stop", { promptId, lastMessage: t.reply });
    beats.push({ at: new Date(clock), turn: i, endsTurn: true, events });
  });
  return beats;
}

export const isHooked = (s: Session) => s.agent === "remote" || s.agent === "cursor";
/** The id the harness gives the session, as its records and events carry it. */
export const externalId = (seed: string) => uuidFrom(seed);

/** Everything one session sends, in order. */
export const beatsOf = (s: Session, seed: string, now: Date): Beat[] => (isHooked(s) ? hooked(s, seed, now) : routed(s, seed, now));
