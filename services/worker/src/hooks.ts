// Hook-captured sessions (spec § Harness integrations, Remote control sessions). Claude Code's remote
// control refuses a custom base URL, and Cursor's agent makes its requests from Cursor's servers, so
// those sessions never reach the router. The install command's forwarder sends their hook events to
// the dashboard instead, which masks them and leaves them in
// `hook_event`. This turns them into the same session, turns, signals, calls and tasks a routed
// session gets, under the same per-session lock, and deletes each event once it is done.
//
// Every event is handled so that seeing it twice changes nothing: a turn is keyed by the harness's
// prompt id, a signal by its tool call, a call by its model request.
import { call, hookEvent, org, session, signal, task, team, turn, user, DEFAULT_AUTO_STATUS_RULES, type Db, type Harness, type Tx } from "@ambiently/db";
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { ADAPTERS, type HarnessAdapter } from "./adapters";
import type { ModelConfig } from "./config";
import { PROMPT_LIMIT, updateTask, type SessionRow } from "./engine";
import { metrics } from "./metrics";
import { listPrice, type PriceMap, type Prices } from "./pricing";
import { redact } from "./redact";
import { sameTaskHint, type SameTaskHint } from "./same-task";
import { assignTask } from "./segmentation";
import { extractSignals } from "./signals";
import type { Msg, Transcript } from "./transcript";
import { newTurnPrompt } from "./turns";

/**
 * Hooks run in the background and can arrive out of order. Waiting this long after an event arrives
 * lets the others fired around it come in, so a session's events are handled in the order they fired.
 */
const SETTLE_MS = 2000;
/** A session whose events fail this many times is given up on: its events are dropped, and a note of it set aside (`HookDeps.setAside`). */
const MAX_ATTEMPTS = 5;
const PROVIDER: Partial<Record<Harness, string>> = { claude_code: "anthropic", codex: "openai" };

export interface HookDeps {
  /** List prices for the model requests the events report. Without them those calls cost 0. */
  prices?: Prices | null;
  /** The product's own model access, to judge whether a prompt continues the current task. */
  model?: ModelConfig | null;
  now?: Date;
  settleMs?: number;
  /**
   * Told of a session whose events were given up on, so that the loss is seen and not only counted.
   * The worker parks a note of it beside the call records it set aside (main.ts), where `pnpm service
   * status` and the dead-letter alert find both.
   */
  setAside?: (note: DroppedHookEvents) => Promise<unknown>;
}

/** What is noted of a session's events given up on: who and how many, never what they said. */
export interface DroppedHookEvents {
  orgId: string;
  harness: Harness;
  sessionId: string;
  events: number;
  error: string;
}

export interface HookResult {
  sessions: number;
  events: number;
}

type HookEventRow = typeof hookEvent.$inferSelect;
type Obj = Record<string, unknown>;
interface SessionKey {
  orgId: string;
  harness: Harness;
  sessionId: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
/** The harness's own rules for what a person wrote; one with no routed traffic (Cursor) gets the plain ones. */
const adapterFor = (harness: Harness): HarnessAdapter => ADAPTERS.find((a) => a.id === harness) ?? ADAPTERS.find((a) => a.id === "other")!;

/** A typed prompt as a one-message conversation, so the adapter's rules for what a person wrote apply. */
function asTranscript(prompt: string): Transcript {
  return { system: "", messages: [{ role: "user", parts: [{ type: "text", text: prompt }] }], hasTools: true, maxOutputTokens: null };
}

/** What a prompt says once the harness's own additions are dropped, masked; null when nothing a person wrote is left. */
function promptOf(adapter: HarnessAdapter, raw: unknown): string | null {
  const text = str(raw);
  if (!text) return null;
  const t = asTranscript(text);
  const prompt = newTurnPrompt(t.messages, t.messages, adapter);
  return prompt && redact(prompt);
}

/** Processes every session with events that have settled. Returns how much was done. */
export async function processHookEvents(db: Db, deps: HookDeps = {}): Promise<HookResult> {
  const now = deps.now ?? new Date();
  const cutoff = new Date(now.getTime() - (deps.settleMs ?? SETTLE_MS));
  const keys = await db
    .selectDistinct({ orgId: hookEvent.orgId, harness: hookEvent.harness, sessionId: hookEvent.externalSessionId })
    .from(hookEvent)
    .where(lte(hookEvent.receivedAt, cutoff))
    .limit(50);
  if (!keys.length) return { sessions: 0, events: 0 };
  const prices = (await deps.prices?.get()) ?? null;
  let events = 0;
  for (const key of keys) {
    try {
      // Asked before the transaction, as the engine does, so a slow model never holds a session's lock.
      const hint = deps.model ? await promptHint(db, key, cutoff, deps.model).catch(() => null) : null;
      events += await db.transaction((tx) => processSession(tx, key, cutoff, prices, hint));
    } catch (err) {
      console.error(`[hooks] session ${key.sessionId} failed:`, err instanceof Error ? err.message : err);
      await giveUpAfterRetries(db, key, cutoff, reason(err), deps);
    }
  }
  return { sessions: keys.length, events };
}

/** Why something failed, without what it was doing: a failed query's message lists its parameters, a prompt among them. */
function reason(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  return (cause instanceof Error ? cause.message : String(cause)).slice(0, 500);
}

/** Counts a failed attempt on the session's waiting events, and drops them once they have failed too often. */
async function giveUpAfterRetries(db: Db, key: SessionKey, cutoff: Date, error: string, deps: HookDeps): Promise<void> {
  const where = and(...sameSession(key), lte(hookEvent.receivedAt, cutoff));
  await db.update(hookEvent).set({ attempts: sql`${hookEvent.attempts} + 1` }).where(where);
  const dropped = await db.delete(hookEvent).where(and(where, gte(hookEvent.attempts, MAX_ATTEMPTS))).returning({ id: hookEvent.id });
  if (!dropped.length) return;
  metrics.hookEvents.inc(dropped.length, { result: "dead" });
  console.error(`[hooks] gave up on ${dropped.length} events of session ${key.sessionId} after ${MAX_ATTEMPTS} tries:`, error);
  await deps.setAside?.({ ...key, events: dropped.length, error });
}

/** Whether the session's next prompt continues its current task, as the model judges it. */
async function promptHint(db: Db, key: SessionKey, cutoff: Date, model: ModelConfig): Promise<SameTaskHint | null> {
  const [first] = await db
    .select({ data: hookEvent.data })
    .from(hookEvent)
    .where(and(...sameSession(key), eq(hookEvent.kind, "prompt"), lte(hookEvent.receivedAt, cutoff)))
    .orderBy(asc(hookEvent.at))
    .limit(1);
  const text = first && str(first.data.prompt);
  if (!text) return null;
  return sameTaskHint(db, adapterFor(key.harness), asTranscript(text), { sessionId: key.sessionId, inferred: false, agentId: null, parentAgentId: null }, model);
}

const sameSession = (key: SessionKey) => [eq(hookEvent.orgId, key.orgId), eq(hookEvent.harness, key.harness), eq(hookEvent.externalSessionId, key.sessionId)];

async function processSession(tx: Tx, key: SessionKey, cutoff: Date, prices: PriceMap | null, hint: SameTaskHint | null): Promise<number> {
  // The same lock the engine takes for a session.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${key.orgId}:${key.harness}:${key.sessionId}`}, 0))`);
  const events = await tx
    .select()
    .from(hookEvent)
    .where(and(...sameSession(key), lte(hookEvent.receivedAt, cutoff)))
    .orderBy(asc(hookEvent.at), asc(hookEvent.receivedAt));
  // Another worker got here first.
  if (!events.length) return 0;
  await tx.delete(hookEvent).where(inArray(hookEvent.id, events.map((e) => e.id)));

  const [o] = await tx.select({ killSwitch: org.killSwitch }).from(org).where(eq(org.id, key.orgId));
  const [person] = await tx.select({ id: user.id, teamId: user.defaultTeamId, disabledAt: user.disabledAt }).from(user).where(eq(user.id, events[0].userId));
  if (!person || person.disabledAt) return reject(events, "rejected");
  const own = events.filter((e) => e.userId === person.id);
  if (own.length < events.length) metrics.hookEvents.inc(events.length - own.length, { result: "rejected" });

  const run = new SessionRun(tx, key, person, prices, hint);
  // Kill switch: cost capture only, as for a routed call. Nothing else is read or kept.
  if (o?.killSwitch) {
    for (const e of own) if (e.kind === "usage") await run.usage(e, null);
    metrics.hookEvents.inc(own.length, { result: "paused" });
    return own.length;
  }
  if (!(await run.open(own[0].at))) return reject(own, "rejected");
  for (const e of own) await run.apply(e);
  await run.finish();
  metrics.hookEvents.inc(own.length, { result: "processed" });
  return own.length;
}

function reject(events: HookEventRow[], result: "rejected"): number {
  metrics.hookEvents.inc(events.length, { result });
  return events.length;
}

/** One session's batch of events, applied in order inside its transaction. */
class SessionRun {
  private s!: SessionRow;
  private previousAt: Date | null = null;
  private lastAt: Date | null = null;
  private readonly adapter: HarnessAdapter;
  /** What each task gained in this batch, to bring it up to date once at the end. */
  private readonly touched = new Map<string, { hasWork: boolean; repo: string | null; signals: unknown[] }>();
  private readonly turns = new Map<string, typeof turn.$inferSelect | null>();

  constructor(
    private readonly tx: Tx,
    private readonly key: SessionKey,
    private readonly person: { id: string; teamId: string | null },
    private readonly prices: PriceMap | null,
    private readonly hint: SameTaskHint | null,
  ) {
    this.adapter = adapterFor(key.harness);
  }

  /** Finds or opens the session. False when it belongs to the router or to someone else. */
  async open(at: Date): Promise<boolean> {
    const { tx, key } = this;
    const [found] = await tx
      .select()
      .from(session)
      .where(and(eq(session.orgId, key.orgId), eq(session.harness, key.harness), eq(session.externalSessionId, key.sessionId)));
    if (found) {
      // A session the router has seen is captured from its calls; its person comes from them too.
      if (found.capturedBy !== "hooks" || found.userId !== this.person.id) return false;
      this.s = found;
      this.previousAt = found.lastCallAt;
      return true;
    }
    [this.s] = await tx
      .insert(session)
      .values({
        orgId: key.orgId, userId: this.person.id, teamId: this.person.teamId, harness: key.harness, externalSessionId: key.sessionId,
        capturedBy: "hooks", firstCallAt: at, lastCallAt: at,
      })
      .returning();
    return true;
  }

  async apply(e: HookEventRow): Promise<void> {
    const d = e.data;
    switch (e.kind) {
      case "session_start":
        this.context(d);
        break;
      case "prompt":
        this.context(d);
        await this.prompt(d, e.at);
        break;
      case "tool":
        await this.tool(d, e.at);
        break;
      case "stop":
        await this.stop(d, e.at);
        break;
      case "usage":
        await this.usage(e, this.s);
        break;
    }
    this.lastAt = e.at;
    if (e.kind !== "usage") this.previousAt = e.at;
  }

  /** Where the session works, as the forwarder read it from git. The repository is named by its remote, never guessed. */
  private context(d: Obj): void {
    const cwd = str(d.cwd);
    if (cwd) this.s.cwd = cwd;
    const branch = str(d.branch);
    if (branch) this.s.branch = branch;
    const repo = str(d.repo);
    if (repo) this.s.repo = repo;
  }

  private async prompt(d: Obj, at: Date): Promise<void> {
    const { tx, s } = this;
    // A subagent's completion arrives as a prompt the harness wrote; it opens nothing.
    const prompt = promptOf(this.adapter, d.prompt);
    if (!prompt) return;
    const promptId = str(d.promptId);
    if (promptId && (await this.turnFor(promptId))) return;
    const verdict = this.hint && this.hint.prompt === prompt && this.hint.taskId === s.currentTaskId ? this.hint.verdict : null;
    const taskId = await assignTask(tx, s, prompt, undefined, at, this.previousAt, verdict);
    const [t] = await tx
      .insert(turn)
      .values({ orgId: s.orgId, sessionId: s.id, taskId, sequence: s.turnCount + 1, externalTurnId: promptId, promptText: prompt.slice(0, PROMPT_LIMIT), startedAt: at })
      .returning();
    if (promptId) this.turns.set(promptId, t);
    s.turnCount += 1;
    s.currentTurnId = t.id;
    s.currentTaskId = taskId;
    if (taskId) {
      // Model requests reported before the session had a task join its first one, and so does
      // evidence from a tool hook that ran before the prompt's (background hooks start late).
      await tx.update(call).set({ taskId, turnId: t.id }).where(and(eq(call.sessionId, s.id), isNull(call.taskId)));
      const early = await tx.update(signal).set({ taskId, turnId: t.id }).where(and(eq(signal.sessionId, s.id), isNull(signal.taskId))).returning({ id: signal.id });
      if (early.length) await tx.update(turn).set({ hasWork: true }).where(eq(turn.id, t.id));
      this.touch(taskId, { hasWork: early.length > 0, repo: null, signals: early });
    }
  }

  /** A tool the agent ran, as one call and its result, read for evidence by the same rules as a transcript. */
  private async tool(d: Obj, at: Date): Promise<void> {
    const { tx, s } = this;
    const id = str(d.toolUseId);
    const name = str(d.tool);
    if (!id || !name) return;
    const t = await this.turnOf(d);
    const taskId = t ? t.taskId : s.currentTaskId;
    const rules = await this.rulesOf(taskId);
    const exitCode = typeof d.exitCode === "number" ? d.exitCode : null;
    const asked: Msg = { role: "assistant", parts: [{ type: "tool_call", id, name, input: d.input ?? {} }] };
    // `ok` is null when the harness did not say how the tool went (Cursor, without an exit code): unknown, not a success.
    const isError = typeof d.ok === "boolean" ? !d.ok : null;
    const answered: Msg = { role: "user", parts: [{ type: "tool_result", id, output: str(d.output) ?? "", isError, exitCode }] };
    const found = extractSignals([asked, answered], [answered], rules);
    if (found.branch) s.branch = found.branch;
    if (found.repo) s.repo = found.repo;
    if (found.signals.length) {
      await tx
        .insert(signal)
        .values(
          found.signals.map((sig) => ({
            orgId: s.orgId, taskId, sessionId: s.id, turnId: t?.id ?? s.currentTurnId, kind: sig.kind, outcome: sig.outcome, partial: sig.partial,
            details: sig.kind === "push" && !sig.details.branch ? { ...sig.details, branch: s.branch } : sig.details,
            actorId: s.userId, source: "hook" as const,
            // The key a routed call would give the same tool call, so one is never counted twice.
            dedupKey: `${s.id}:${sig.toolCallId}:${sig.kind}`, at,
          })),
        )
        .onConflictDoNothing({ target: [signal.orgId, signal.dedupKey] });
    }
    const turnId = t?.id ?? s.currentTurnId;
    if (found.hasWork && turnId) await tx.update(turn).set({ hasWork: true }).where(eq(turn.id, turnId));
    if (taskId) this.touch(taskId, found);
  }

  /** The turn ended: its closing reply is what the summarizer reads beside the prompt. */
  private async stop(d: Obj, at: Date): Promise<void> {
    const t = await this.turnOf(d);
    const turnId = t?.id ?? this.s.currentTurnId;
    if (!turnId) return;
    const reply = str(d.lastMessage);
    await this.tx
      .update(turn)
      .set({ endedAt: at, ...(reply ? { lastAssistantText: redact(reply).slice(0, PROMPT_LIMIT) } : {}) })
      .where(eq(turn.id, turnId));
  }

  /**
   * One model request, read by the forwarder from the harness's own transcript: its tokens and, at
   * list price, its cost. It belongs to the turn that was open when it was made, whenever it arrives.
   * With no session (the kill switch), only the cost is kept. Cursor reports a whole turn's requests
   * as one, from its `stop` hook, under the turn's generation id.
   */
  async usage(e: HookEventRow, s: SessionRow | null): Promise<void> {
    const d = e.data;
    const requestId = str(d.requestId);
    const model = str(d.model);
    if (!requestId) return;
    const u = { input: count(d.input), output: count(d.output), cacheRead: count(d.cacheRead), cacheWrite: count(d.cacheWrite), cacheWrite1h: count(d.cacheWrite1h) };
    // The prompt it answers, as the transcript says; failing that, the turn open when it was made.
    const t = s ? ((await this.turnOf(d)) ?? (await this.turnAt(s, e.at))) : null;
    const [inserted] = await this.tx
      .insert(call)
      .values({
        orgId: this.key.orgId, litellmCallId: `${this.key.harness}:${requestId}`, sessionId: s?.id ?? null, turnId: t?.id ?? null, taskId: t?.taskId ?? null,
        userId: this.person.id, teamId: s?.teamId ?? this.person.teamId, agentId: str(d.agentId), model, provider: PROVIDER[this.key.harness] ?? null,
        inputTokens: u.input, outputTokens: u.output, cacheReadTokens: u.cacheRead, cacheWriteTokens: u.cacheWrite,
        estimatedCost: (model && this.prices && listPrice(this.prices, model, u)) || 0,
        status: "success", startedAt: e.at, endedAt: e.at,
      })
      .onConflictDoNothing({ target: [call.orgId, call.litellmCallId] })
      .returning({ id: call.id });
    if (inserted && t?.taskId) this.touch(t.taskId);
    // The release that made the request, as its transcript records it.
    const version = str(d.version);
    if (s && version && /^\d+(\.\d+){1,3}$/.test(version)) s.harnessVersion = version;
  }

  /** Brings every task the batch touched up to date, and saves the session. */
  async finish(): Promise<void> {
    const { tx, s } = this;
    const at = this.lastAt ?? s.lastCallAt;
    for (const [taskId, found] of this.touched) {
      const [current] = await tx.select().from(task).where(eq(task.id, taskId));
      if (current) await updateTask(tx, s, at, current, found);
    }
    await tx
      .update(session)
      .set({
        cwd: s.cwd, branch: s.branch, repo: s.repo, turnCount: s.turnCount, currentTaskId: s.currentTaskId, currentTurnId: s.currentTurnId, harnessVersion: s.harnessVersion,
        lastCallAt: at > s.lastCallAt ? at : s.lastCallAt,
      })
      .where(eq(session.id, s.id));
  }

  private touch(taskId: string, found?: { hasWork: boolean; repo: string | null; signals: readonly unknown[] }): void {
    const was = this.touched.get(taskId) ?? { hasWork: false, repo: null, signals: [] };
    this.touched.set(taskId, {
      hasWork: was.hasWork || !!found?.hasWork,
      repo: found?.repo ?? was.repo,
      signals: found ? [...was.signals, ...found.signals] : was.signals,
    });
  }

  /** The turn an event belongs to, by the prompt id the harness puts on every event of a turn. */
  private async turnOf(d: Obj): Promise<typeof turn.$inferSelect | null> {
    const promptId = str(d.promptId);
    return promptId ? this.turnFor(promptId) : null;
  }

  private async turnAt(s: SessionRow, at: Date): Promise<typeof turn.$inferSelect | null> {
    const [t] = await this.tx.select().from(turn).where(and(eq(turn.sessionId, s.id), lte(turn.startedAt, at))).orderBy(desc(turn.startedAt)).limit(1);
    return t ?? null;
  }

  private async turnFor(promptId: string): Promise<typeof turn.$inferSelect | null> {
    if (!this.turns.has(promptId)) {
      const [t] = await this.tx.select().from(turn).where(and(eq(turn.sessionId, this.s.id), eq(turn.externalTurnId, promptId)));
      this.turns.set(promptId, t ?? null);
    }
    return this.turns.get(promptId) ?? null;
  }

  private async rulesOf(taskId: string | null) {
    if (!taskId) return DEFAULT_AUTO_STATUS_RULES;
    const [r] = await this.tx.select({ rules: team.autoStatusRules }).from(task).innerJoin(team, eq(team.id, task.teamId)).where(eq(task.id, taskId));
    return r?.rules ?? DEFAULT_AUTO_STATUS_RULES;
  }
}
