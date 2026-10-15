// Processes one call record end to end: session resolution, turn detection, signal extraction,
// task segmentation, status and cost rollup (spec § Capture pipeline, § Task detection, § Status model).
// One transaction per call, serialized per session, idempotent on LiteLLM's call id.
import {
  apiKey,
  call,
  org,
  providerAccount,
  session,
  signal,
  task,
  team,
  turn,
  user,
  DEFAULT_AUTO_STATUS_RULES,
  type AutoStatusRules,
  type Db,
  type HighWater,
  type OverheadKind,
  type Tx,
} from "@ambiently/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { outerDir, pickAdapter, reportedContext, withReportedExitCodes, type HarnessAdapter, type ProviderAccount, type SessionRef } from "./adapters";
import { DEFAULT_ENROLLMENT_USER_ID, DEFAULT_SYSTEM_USER_ID, type ModelConfig } from "./config";
import { deltaPayload, wholePayload, type StoredPayload } from "./payload-delta";
import type { PayloadVault } from "./payload-vault";
import type { CallRecord, Payload } from "./record";
import { redact, redactDeep } from "./redact";
import { sameTaskHint, type SameTaskHint } from "./same-task";
import { assignTask } from "./segmentation";
import { extractSignals, type Extraction } from "./signals";
import { storable } from "./storable";
import { scheduleTaskLinks } from "./integrations/associations";
import { notifyTask, refreshStatus, rollupTask } from "./tasks";
import { responseText, type Transcript } from "./transcript";
import { advance, newTurnPrompt, type Advance } from "./turns";

const SUMMARY_DEBOUNCE_MS = 60 * 1000;
const SUMMARY_MIN_INTERVAL_MS = 5 * 60 * 1000;
export const PROMPT_LIMIT = 8000;
const OVERHEAD_KINDS: readonly string[] = ["summarizer", "segmenter", "planning", "associate"] satisfies OverheadKind[];
/** How long after new work the association step looks at a task for work items to link (integrations/associate.ts). */
export const ASSOCIATION_DEBOUNCE_MS = 30 * 1000;

export interface ProcessDeps {
  /** Where durable payloads go. Without one, bodies are parsed and discarded. */
  payloads?: PayloadVault | null;
  /** LiteLLM user id of the product's own key. Only its calls can be overhead. */
  systemUserId?: string;
  /** LiteLLM user id of the org's enrollment token. Calls under it are identified by provider account. */
  enrollmentUserId?: string;
  /** The product's own model access: lets it say whether a prompt continues the current task (same-task.ts). Without it, branch and timing decide. */
  model?: ModelConfig | null;
}

export interface ProcessResult {
  duplicate: boolean;
  /** The call was the product's own and was recorded as overhead only. */
  overhead?: OverheadKind;
  /** The org's kill switch is on: the call was recorded with its cost and nothing else was done. */
  paused?: boolean;
  callId?: string;
  sessionId?: string;
  taskId?: string | null;
  newTurn?: boolean;
  signals?: number;
  /**
   * The payload to write now that the transaction has committed. Its pointer is already on the
   * call; the write is kept out of the transaction so a slow bucket never holds a session's lock.
   */
  store?: { orgId: string; stored: StoredPayload };
  /** On a duplicate: where the first delivery recorded the call's payload, if it stored one. */
  existing?: { orgId: string; pointer: string | null };
}

export type SessionRow = typeof session.$inferSelect;
export type TaskRow = typeof task.$inferSelect;
/** Whose call it is, as far as the key and what an admin has mapped can say. A call can have a team and no person, or neither. */
interface Identity {
  orgId: string;
  userId: string | null;
  teamId: string | null;
}
type Position = HighWater[string];

/** Everything the steps of one call share. Built once the call is known to belong to a session. */
interface CallContext {
  tx: Tx;
  record: CallRecord;
  payload: Payload;
  callId: string;
  at: Date;
  startedAt: Date;
  adapter: HarnessAdapter;
  transcript: Transcript;
  ref: SessionRef;
  /** The session row, updated in memory by the steps and written back once at the end. */
  s: SessionRow;
  previousCallAt: Date | null;
  /** A call the harness made on its own (a title, a compaction): cost counts, nothing else does. */
  auxiliary: boolean;
  /** "main", or the subagent's id: each has a conversation of its own. */
  agentKey: string;
  moved: Advance;
  /** Formed before the transaction: whether the prompt this call may open continues the current task. */
  hint: SameTaskHint | null;
}

/**
 * The summarizer calls a model through the same proxy, so its calls come back on the stream. They are
 * recorded as overhead and go no further: no session, no turn, no task. The tag alone is not enough,
 * since any caller could send it to keep spend off their tasks.
 */
function overheadKind(record: CallRecord, systemUserId: string): OverheadKind | null {
  if (!record.overhead || record.litellm_user_id !== systemUserId) return null;
  return OVERHEAD_KINDS.includes(record.overhead) ? (record.overhead as OverheadKind) : "other";
}

async function resolveIdentity(tx: Tx, record: CallRecord): Promise<Identity> {
  const [u] = record.litellm_user_id
    ? await tx.select().from(user).where(eq(user.litellmUserId, record.litellm_user_id)).limit(1)
    : [];
  const [t] = record.litellm_team_id
    ? await tx.select().from(team).where(eq(team.litellmTeamId, record.litellm_team_id)).limit(1)
    : [];
  // A key with no LiteLLM user behind it, which an admin has mapped to a person or a service account.
  const [k] =
    !u && record.key_hash
      ? await tx.select().from(apiKey).where(and(eq(apiKey.keyHash, record.key_hash), isNull(apiKey.revokedAt))).limit(1)
      : [];
  let orgId = u?.orgId ?? t?.orgId ?? k?.orgId;
  if (!orgId) {
    // Self-hosted deployments have one org; unknown keys still land in it, unattributed.
    const [o] = await tx.select({ id: org.id }).from(org).orderBy(org.createdAt).limit(1);
    if (!o) throw new Error("no org exists; run the seed or create one before routing traffic");
    orgId = o.id;
  }
  return { orgId, userId: u?.id ?? k?.userId ?? null, teamId: t?.id ?? u?.defaultTeamId ?? k?.teamId ?? null };
}

/**
 * A plan user on the org's enrollment token has no key of their own. Who they are comes from the
 * provider account their harness reports, once that account has been tied to a person.
 */
async function identifyByAccount(tx: Tx, who: Identity, account: ProviderAccount): Promise<void> {
  const [bound] = await tx
    .select({ userId: user.id, defaultTeamId: user.defaultTeamId })
    .from(providerAccount)
    .innerJoin(user, eq(user.id, providerAccount.userId))
    .where(and(eq(providerAccount.orgId, who.orgId), eq(providerAccount.provider, account.provider), eq(providerAccount.accountId, account.id), isNull(user.disabledAt)));
  if (!bound) return;
  who.userId = bound.userId;
  if (!who.teamId) who.teamId = bound.defaultTeamId;
}

/** Records the call with its tokens and cost. Returns null when it was already recorded. */
async function insertCall(tx: Tx, record: CallRecord, who: Identity, account: ProviderAccount | null, overhead: OverheadKind | null, at: Date, startedAt: Date): Promise<string | null> {
  const [inserted] = await tx
    .insert(call)
    .values({
      orgId: who.orgId,
      litellmCallId: record.call_id,
      userId: who.userId,
      teamId: who.teamId,
      keyHash: record.key_hash,
      litellmUserId: record.litellm_user_id,
      accountProvider: account?.provider,
      providerAccountId: account?.id,
      model: record.model,
      provider: record.provider,
      route: record.route,
      inputTokens: record.input_tokens,
      outputTokens: record.output_tokens,
      cacheReadTokens: record.cache_read_tokens,
      cacheWriteTokens: record.cache_write_tokens,
      estimatedCost: record.cost,
      latencyMs: Math.max(0, at.getTime() - startedAt.getTime()),
      status: record.status,
      overhead,
      startedAt,
      endedAt: record.ended_at ? at : null,
    })
    .onConflictDoNothing({ target: [call.orgId, call.litellmCallId] })
    .returning({ id: call.id });
  return inserted?.id ?? null;
}

/** Finds or opens the call's session, holding a lock on it until the transaction ends. */
async function lockSession(tx: Tx, who: Identity, adapter: HarnessAdapter, ref: SessionRef, at: Date, startedAt: Date) {
  // Serialize work on one session across workers.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${who.orgId}:${adapter.id}:${ref.sessionId}`}, 0))`);
  let [s] = await tx
    .select()
    .from(session)
    .where(and(eq(session.orgId, who.orgId), eq(session.harness, adapter.id), eq(session.externalSessionId, ref.sessionId)));
  const previousCallAt = s?.lastCallAt ?? null;
  if (!s) {
    [s] = await tx
      .insert(session)
      .values({
        orgId: who.orgId, userId: who.userId, teamId: who.teamId, harness: adapter.id,
        externalSessionId: ref.sessionId, inferred: ref.inferred, firstCallAt: startedAt, lastCallAt: at,
      })
      .returning();
  }
  return { s, previousCallAt };
}

/**
 * What to store for this call, where it will be, and where its agent's conversation now stands.
 * Storage follows the one decision `advance` made: a call that continues the previous one stores
 * only what it added; anything else (a first call, a rewritten history, a late call, a call the
 * harness made on its own) is stored whole.
 */
function planPayload(c: CallContext, vault: PayloadVault | null): { pointer: string | null; stored: StoredPayload | null; position: Position | undefined } {
  const prev = c.s.highWater[c.agentKey];
  // A call that moved nothing forward leaves the position, and the payload it points at, as they were.
  const keeps = c.auxiliary || c.moved.stale || !c.moved.mark;
  if (!vault) return { pointer: null, stored: null, position: keeps ? prev : c.moved.mark! };
  const { stored, position } = deltaPayload(c.payload, c.moved.continues ? prev?.stored : undefined, c.record.call_id);
  const pointer = vault.pointerFor(c.s.orgId, c.record.started_at, c.record.call_id);
  if (keeps) return { pointer, stored, position: prev };
  return { pointer, stored, position: { ...c.moved.mark!, ...(position ? { stored: { ...position, ptr: pointer } } : {}) } };
}

/**
 * Working directory, branch and repository, as far as the harness says. A plugin's report of the branch
 * and the repository (OpenCode's) outranks what the conversation shows; without one, the directory's
 * name stands in for the repository until git output names it.
 * @returns the repository, when it was reported outright
 */
function readWorkContext(c: CallContext): string | null {
  if (c.auxiliary) return null;
  const ctx = c.adapter.context(c.transcript);
  const reported = reportedContext(c.record);
  // The outermost directory seen stands for the session: the others are the agent moving about inside it.
  if (ctx.cwd) c.s.cwd = c.s.cwd ? outerDir(c.s.cwd, ctx.cwd) : ctx.cwd;
  const branch = reported.branch ?? ctx.branch;
  if (branch) c.s.branch = branch;
  const repo = reported.repo ?? ctx.repo ?? null;
  if (repo) c.s.repo = repo;
  c.s.repo ??= c.s.cwd?.split("/").filter(Boolean).pop() ?? null;
  return repo;
}

/** The prompt that opens a new turn with this call, or null when the call belongs to the turn already open. */
async function newPrompt(c: CallContext): Promise<{ prompt: string | null; externalTurnId: string | null }> {
  // Subagent calls roll up into the parent's turn; only the main conversation starts turns.
  if (c.auxiliary || c.ref.agentId) return { prompt: null, externalTurnId: null };
  let prompt = newTurnPrompt(c.transcript.messages, c.moved.fresh, c.adapter, { besideToolResults: c.adapter.promptsBesideToolResults });
  // Where the harness numbers its own turns, that decides the boundary and the message shape only
  // supplies the prompt text.
  const externalTurnId = c.adapter.turnId?.(c.record, c.payload.request) ?? null;
  if (externalTurnId) {
    const [open] = c.s.currentTurnId
      ? await c.tx.select({ externalTurnId: turn.externalTurnId }).from(turn).where(eq(turn.id, c.s.currentTurnId))
      : [];
    if (open?.externalTurnId === externalTurnId) prompt = null;
    else prompt ??= newTurnPrompt(c.transcript.messages, c.moved.fresh, c.adapter, { besideToolResults: true });
  }
  // The callback masks secrets before storage; this covers records that did not come through it.
  return { prompt: prompt && redact(prompt), externalTurnId };
}

/** Opens a turn for a new prompt and decides which task it belongs to. */
async function openTurn(c: CallContext, prompt: string, externalTurnId: string | null, pointer: string | null): Promise<void> {
  const { tx, s } = c;
  // The hint holds only if the session is still on the task, and the prompt, it was formed for.
  const verdict = c.hint && c.hint.prompt === prompt && c.hint.taskId === s.currentTaskId ? c.hint.verdict : null;
  const taskId = await assignTask(tx, s, prompt, c.record.headers["x-task-id"], c.at, c.previousCallAt, verdict);
  const [t] = await tx
    .insert(turn)
    .values({
      orgId: s.orgId, sessionId: s.id, taskId, sequence: s.turnCount + 1, externalTurnId,
      promptText: prompt.slice(0, PROMPT_LIMIT), promptPointer: pointer, startedAt: c.startedAt,
    })
    .returning({ id: turn.id });
  s.turnCount += 1;
  s.currentTurnId = t.id;
  s.currentTaskId = taskId;
  if (taskId) {
    // Calls that finished before the session had a task (titles, warm-up) join its first one.
    await tx.update(call).set({ taskId, turnId: t.id }).where(and(eq(call.sessionId, s.id), isNull(call.taskId)));
  }
}

/** The session's current task and its team's rules, when it has one. */
async function currentTask(c: CallContext): Promise<{ current: TaskRow | undefined; rules: AutoStatusRules }> {
  if (!c.s.currentTaskId) return { current: undefined, rules: DEFAULT_AUTO_STATUS_RULES };
  const [current] = await c.tx.select().from(task).where(eq(task.id, c.s.currentTaskId));
  const [tm] = await c.tx.select({ rules: team.autoStatusRules }).from(team).where(eq(team.id, current.teamId));
  return { current, rules: tm.rules };
}

/** Turns the call's new tool results into signals, and notes the branch and repository they reveal. */
async function recordSignals(c: CallContext, rules: AutoStatusRules): Promise<Extraction> {
  const { tx, s } = c;
  const found = extractSignals(c.transcript.messages, c.moved.fresh, rules);
  if (found.branch) s.branch = found.branch;
  // A session that does not know where it is working cannot tell whose remote it saw.
  if (found.repo && s.cwd) s.repo = found.repo;
  if (found.signals.length) {
    const branch = s.branch;
    await tx
      .insert(signal)
      .values(
        found.signals.map((sig) => ({
          orgId: s.orgId, taskId: s.currentTaskId, sessionId: s.id, turnId: s.currentTurnId, callId: c.callId,
          kind: sig.kind, outcome: sig.outcome, partial: sig.partial,
          details: redactDeep(sig.kind === "push" && !sig.details.branch ? { ...sig.details, branch } : sig.details),
          actorId: s.userId, source: "transcript" as const,
          dedupKey: `${s.id}:${sig.toolCallId}:${sig.kind}`, at: c.at,
        })),
      )
      .onConflictDoNothing({ target: [signal.orgId, signal.dedupKey] });
  }
  return found;
}

/** Ties the call to its session, turn and task, and notes on the turn what the call brought. */
async function attachCall(c: CallContext, found: Extraction, pointer: string | null): Promise<void> {
  const { tx, s } = c;
  // Tool results rather than tool calls: a harness that continues a conversation server-side sends
  // only the result, and the call the agent made lives in the previous response.
  const toolCalls = c.moved.fresh.reduce((n, m) => n + m.parts.filter((p) => p.type === "tool_result").length, 0);
  await tx
    .update(call)
    .set({
      sessionId: s.id, turnId: s.currentTurnId, taskId: s.currentTaskId, toolCalls,
      agentId: c.ref.agentId, parentAgentId: c.ref.parentAgentId, auxiliary: c.auxiliary, payloadPointer: pointer,
    })
    .where(eq(call.id, c.callId));
  if (!s.currentTurnId) return;
  const reply = c.auxiliary || c.ref.agentId ? null : responseText(c.payload.response);
  await tx
    .update(turn)
    .set({
      endedAt: c.at,
      ...(found.hasWork ? { hasWork: true } : {}),
      ...(reply ? { lastAssistantText: redact(reply).slice(0, PROMPT_LIMIT) } : {}),
    })
    .where(eq(turn.id, s.currentTurnId));
}

/**
 * Brings a task up to date with new work on it: what it is, where it stands, what it cost, when to
 * summarize it. Hook events (hooks.ts) go through it too.
 */
/** `found.signals` is only counted: any new evidence means the status is worked out again. */
export async function updateTask(tx: Tx, s: SessionRow, at: Date, current: TaskRow, found: { hasWork: boolean; repo: string | null; signals: readonly unknown[] }): Promise<void> {
  const patch: Partial<TaskRow> = {};
  if (found.hasWork && current.type === "question") patch.type = "task";
  if (s.branch && !current.branches.includes(s.branch)) patch.branches = [...current.branches, s.branch];
  // A repository name read from git output replaces the directory-name guess.
  if (s.repo && (!current.repo || (found.repo && s.repo === found.repo && current.repo !== s.repo))) patch.repo = s.repo;
  if (Object.keys(patch).length) await tx.update(task).set(patch).where(eq(task.id, current.id));

  const statusChanged = found.signals.length > 0 && (await refreshStatus(tx, current.id, "rule", { at })) !== null;
  await rollupTask(tx, current.id, at);
  await scheduleTaskLinks(tx, current.id, at);

  const earliest = current.lastSummarizedAt ? current.lastSummarizedAt.getTime() + SUMMARY_MIN_INTERVAL_MS : 0;
  const due = statusChanged ? at : new Date(Math.max(at.getTime() + SUMMARY_DEBOUNCE_MS, earliest));
  // The association step (spec/pms-integration.md) runs outside this transaction, once the work has settled a moment.
  // The earlier due time wins: a busy task is looked at once, not once per call, and work that arrives
  // while the step holds the task moves its due time off the step's claim, so the step looks again.
  await tx
    .update(task)
    .set({ summaryDueAt: due, associationDueAt: sql`least(${task.associationDueAt}, ${new Date(at.getTime() + ASSOCIATION_DEBOUNCE_MS).toISOString()}::timestamptz)` })
    .where(eq(task.id, current.id));
  await notifyTask(tx, { orgId: current.orgId, teamId: current.teamId, taskId: current.id });
}

async function saveSession(c: CallContext, position: Position | undefined): Promise<void> {
  const { s, at, previousCallAt } = c;
  await c.tx
    .update(session)
    .set({
      cwd: s.cwd, branch: s.branch, repo: s.repo, turnCount: s.turnCount, providerAccountId: s.providerAccountId,
      harnessVersion: c.adapter.version?.(c.record) ?? s.harnessVersion,
      currentTaskId: s.currentTaskId, currentTurnId: s.currentTurnId,
      highWater: position ? { ...s.highWater, [c.agentKey]: position } : s.highWater,
      lastCallAt: previousCallAt && previousCallAt > at ? previousCallAt : at,
    })
    .where(eq(session.id, s.id));
}

export async function processCall(db: Db, rawRecord: CallRecord, rawPayload: Payload | null, deps: ProcessDeps = {}): Promise<ProcessResult> {
  // Text Postgres cannot take (storable.ts) is replaced before anything reads it, or the call would
  // fail on every delivery, and, for a harness that resends the conversation, so would every later one.
  const record = storable(rawRecord);
  const payload = rawPayload && storable(rawPayload);
  const overhead = overheadKind(record, deps.systemUserId ?? DEFAULT_SYSTEM_USER_ID);
  // Parsing the bodies needs nothing from the database, so it happens before the lock is taken. The
  // harness is known from the record alone, so a call whose body never arrived still names its account.
  const adapter = overhead ? null : pickAdapter(record, payload?.request);
  const transcript = adapter && payload ? withReportedExitCodes(adapter.transcript(record, payload.request), record) : null;
  const ref = adapter && payload && transcript ? adapter.session(record, payload.request, transcript) : null;
  // So does asking the model about the prompt: a slow answer never holds up the session.
  const hint = adapter && transcript && ref && deps.model ? await sameTaskHint(db, adapter, transcript, ref, deps.model).catch(() => null) : null;
  return db.transaction(async (tx) => {
    const who = await resolveIdentity(tx, record);
    const at = new Date(record.ended_at ?? record.started_at);
    const startedAt = new Date(record.started_at);
    const account = adapter?.account?.(record, payload?.request) || null;
    if (!who.userId && account && record.litellm_user_id === (deps.enrollmentUserId ?? DEFAULT_ENROLLMENT_USER_ID)) await identifyByAccount(tx, who, account);

    // Cost capture comes first, and for some calls it is all there is.
    const callId = await insertCall(tx, record, who, account, overhead, at, startedAt);
    if (!callId) {
      const [first] = await tx.select({ pointer: call.payloadPointer }).from(call).where(and(eq(call.orgId, who.orgId), eq(call.litellmCallId, record.call_id)));
      return { duplicate: true, existing: { orgId: who.orgId, pointer: first?.pointer ?? null } };
    }
    // The product's own calls are counted and their bodies dropped.
    if (overhead) return { duplicate: false, callId, overhead };
    if (!payload || !adapter || !transcript) return { duplicate: false, callId };
    const [settings] = await tx.select({ payloadDays: org.payloadRetentionDays, killSwitch: org.killSwitch }).from(org).where(eq(org.id, who.orgId));
    // Kill switch: the bodies are never parsed and never stored.
    if (settings?.killSwitch) return { duplicate: false, callId, paused: true };
    // An org whose payload retention is 0 stores no bodies: they are parsed here and discarded.
    const vault = settings && settings.payloadDays > 0 ? (deps.payloads ?? null) : null;

    if (!ref) {
      // No session to put it in: the call is counted, and its bodies are kept whole.
      if (!vault) return { duplicate: false, callId };
      await tx.update(call).set({ payloadPointer: vault.pointerFor(who.orgId, record.started_at, record.call_id) }).where(eq(call.id, callId));
      return { duplicate: false, callId, store: { orgId: who.orgId, stored: wholePayload(payload, record.call_id) } };
    }

    const { s, previousCallAt } = await lockSession(tx, who, adapter, ref, at, startedAt);
    s.providerAccountId ??= account?.id ?? null;
    const auxiliary = adapter.isAuxiliary(transcript);
    const agentKey = ref.agentId ?? "main";
    const moved: Advance = auxiliary
      ? { fresh: [], mark: s.highWater[agentKey] ?? null, stale: false, continues: false }
      : advance(transcript.messages, s.highWater[agentKey], record.started_at);
    const c: CallContext = { tx, record, payload, callId, at, startedAt, adapter, transcript, ref, s, previousCallAt, auxiliary, agentKey, moved, hint };

    const { pointer, stored, position } = planPayload(c, vault);
    const reportedRepo = readWorkContext(c);
    const { prompt, externalTurnId } = await newPrompt(c);
    if (prompt) await openTurn(c, prompt, externalTurnId, pointer);
    const { current, rules } = await currentTask(c);
    const found = await recordSignals(c, rules);
    // A repository reported outright is as good as one git output named.
    if (reportedRepo && !found.repo) found.repo = reportedRepo;
    await attachCall(c, found, pointer);
    if (current) await updateTask(tx, s, at, current, found);
    await saveSession(c, position);

    return {
      duplicate: false, callId, sessionId: s.id, taskId: s.currentTaskId,
      newTurn: !!prompt, signals: found.signals.length,
      ...(stored ? { store: { orgId: who.orgId, stored } } : {}),
    };
  });
}

/**
 * Processes a call and then writes its payload. The write happens after the commit; if the worker
 * dies in between, the call is redelivered as a duplicate with a pointer and no object behind it.
 * What the call added can no longer be worked out by then, so its bodies are stored whole: later
 * payloads that continue it still rebuild.
 */
export async function processAndStore(db: Db, record: CallRecord, payload: Payload | null, deps: ProcessDeps = {}): Promise<ProcessResult> {
  const result = await processCall(db, record, payload, deps);
  const vault = deps.payloads;
  if (!vault) return result;
  if (result.store) await vault.write(result.store.orgId, record.started_at, result.store.stored);
  else if (result.duplicate && payload && result.existing?.pointer && !(await vault.exists(result.existing.pointer))) {
    await vault.write(result.existing.orgId, record.started_at, wholePayload(payload, record.call_id));
  }
  return result;
}
