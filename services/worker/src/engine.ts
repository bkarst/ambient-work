// Processes one call record end to end: session resolution, turn detection, signal extraction,
// task segmentation, status and cost rollup (spec § Capture pipeline, § Task detection, § Status model).
// One transaction per call, serialized per session, idempotent on LiteLLM's call id.
import {
  call,
  org,
  session,
  signal,
  task,
  taskEvent,
  taskLink,
  team,
  teamRepo,
  turn,
  user,
  DEFAULT_AUTO_STATUS_RULES,
  type AutoStatusRules,
  type Db,
  type LinkMethod,
  type Tx,
} from "@ambient/db";
import { and, desc, eq, gte, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { pickAdapter } from "./adapters";
import type { CallRecord, Payload } from "./record";
import { extractSignals } from "./signals";
import { isDefaultBranch } from "./status";
import { allocateTaskKey, notifyTask, refreshStatus, rollupTask } from "./tasks";
import { responseText } from "./transcript";
import { advance, fallbackTitle, newTurnPrompt } from "./turns";

/** Segmentation thresholds. Org-configurable defaults in the spec; constants until that setting exists. */
export const CONTINUE_GAP_MS = 30 * 60 * 1000;
export const RESUME_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const SUMMARY_DEBOUNCE_MS = 60 * 1000;
const SUMMARY_MIN_INTERVAL_MS = 5 * 60 * 1000;
const PROMPT_LIMIT = 8000;

export interface ProcessResult {
  duplicate: boolean;
  callId?: string;
  sessionId?: string;
  taskId?: string | null;
  newTurn?: boolean;
  signals?: number;
}

type SessionRow = typeof session.$inferSelect;
type TaskRow = typeof task.$inferSelect;

const TASK_KEY = /\b([A-Za-z][A-Za-z0-9]{1,9}-\d+)\b/g;

function keysIn(text: string | null | undefined): string[] {
  return text ? [...text.matchAll(TASK_KEY)].map((m) => m[1].toUpperCase()) : [];
}

/**
 * Until git output names the repository, a session only knows its directory name, so `payments-api`
 * has to match a mapped or recorded `acme/payments-api`.
 */
function repoMatches(column: AnyPgColumn, repo: string) {
  return repo.includes("/") ? eq(column, repo) : or(eq(column, repo), like(column, `%/${repo}`))!;
}

async function resolveIdentity(tx: Tx, record: CallRecord) {
  const [u] = record.litellm_user_id
    ? await tx.select().from(user).where(eq(user.litellmUserId, record.litellm_user_id)).limit(1)
    : [];
  const [t] = record.litellm_team_id
    ? await tx.select().from(team).where(eq(team.litellmTeamId, record.litellm_team_id)).limit(1)
    : [];
  let orgId = u?.orgId ?? t?.orgId;
  if (!orgId) {
    // Self-hosted deployments have one org; unknown keys still land in it, unattributed.
    const [o] = await tx.select({ id: org.id }).from(org).orderBy(org.createdAt).limit(1);
    if (!o) throw new Error("no org exists; run the seed or create one before routing traffic");
    orgId = o.id;
  }
  return { orgId, userId: u?.id ?? null, teamId: t?.id ?? u?.defaultTeamId ?? null };
}

/** The explicitly named task, if any: an `x-task-id` header, a key in the branch name, or a key in the prompt. */
async function explicitTask(
  tx: Tx,
  orgId: string,
  header: string | undefined,
  branch: string | null,
  prompt: string,
): Promise<{ task: TaskRow; method: LinkMethod } | null> {
  const candidates: { key: string; method: LinkMethod }[] = [
    ...keysIn(header).map((key) => ({ key, method: "key" as const })),
    ...keysIn(branch).map((key) => ({ key, method: "branch" as const })),
    ...keysIn(prompt).map((key) => ({ key, method: "key" as const })),
  ];
  if (!candidates.length) return null;
  const rows = await tx
    .select()
    .from(task)
    .where(and(eq(task.orgId, orgId), inArray(task.key, candidates.map((c) => c.key)), isNull(task.archivedAt)));
  for (const c of candidates) {
    const found = rows.find((r) => r.key === c.key);
    if (found) return { task: found, method: c.method };
  }
  return null;
}

async function linkSession(tx: Tx, s: SessionRow, t: TaskRow, method: LinkMethod, confidence: number, at: Date) {
  const inserted = await tx
    .insert(taskLink)
    .values({ orgId: s.orgId, taskId: t.id, sessionId: s.id, method, confidence })
    .onConflictDoNothing()
    .returning({ id: taskLink.id });
  if (inserted.length) {
    await tx.insert(taskEvent).values({ orgId: s.orgId, taskId: t.id, kind: "link", to: s.id, source: "rule", actorId: s.userId, at });
  }
  const patch: Partial<TaskRow> = {};
  if (!t.ownerId && s.userId) patch.ownerId = s.userId;
  if (s.branch && !t.branches.includes(s.branch)) patch.branches = [...t.branches, s.branch];
  if (!t.repo && s.repo) patch.repo = s.repo;
  // The card moves from Planned to In progress on the first linked turn.
  if (t.status === "planned" && !t.fieldLocks.status) {
    patch.status = "in_progress";
    await tx.insert(taskEvent).values({
      orgId: s.orgId, taskId: t.id, kind: "status_change", field: "status", from: "planned", to: "in_progress", source: "rule", at,
    });
  }
  if (Object.keys(patch).length) await tx.update(task).set(patch).where(eq(task.id, t.id));
}

/** Decides which task a new turn belongs to: an existing one, or a new automatic task. */
async function assignTask(
  tx: Tx,
  s: SessionRow,
  prompt: string,
  header: string | undefined,
  at: Date,
  previousCallAt: Date | null,
): Promise<string | null> {
  const explicit = await explicitTask(tx, s.orgId, header, s.branch, prompt);
  if (explicit) {
    await linkSession(tx, s, explicit.task, explicit.method, 1, at);
    return explicit.task.id;
  }

  let followUpOf: string | null = null;
  if (s.currentTaskId) {
    const [current] = await tx.select().from(task).where(eq(task.id, s.currentTaskId));
    if (current && current.status === "deployed") {
      // Deployed is terminal: new work opens a follow-up task linked to it.
      followUpOf = current.id;
    } else if (current && !current.archivedAt) {
      const sameBranch = !!s.branch && !isDefaultBranch(s.branch) && current.branches.includes(s.branch);
      const recent = !!previousCallAt && at.getTime() - previousCallAt.getTime() < CONTINUE_GAP_MS;
      // TODO(summarizer): ambiguous turns should go to embedding similarity and `is_new_task`.
      if (sameBranch || recent) return current.id;
    }
  } else if (s.userId && s.repo && s.branch && !isDefaultBranch(s.branch)) {
    // A new session resumes an open task by the same user on the same repository and branch.
    const [open] = await tx
      .select()
      .from(task)
      .where(
        and(
          eq(task.orgId, s.orgId),
          eq(task.ownerId, s.userId),
          repoMatches(task.repo, s.repo),
          ne(task.status, "deployed"),
          isNull(task.archivedAt),
          gte(task.lastActivityAt, new Date(at.getTime() - RESUME_WINDOW_MS)),
          sql`${task.branches} @> ${JSON.stringify([s.branch])}::jsonb`,
        ),
      )
      .orderBy(desc(task.lastActivityAt))
      .limit(1);
    if (open) {
      await linkSession(tx, s, open, "branch", 0.9, at);
      return open.id;
    }
  }

  // A task belongs to the team mapped to the repository, else the team the key resolved to.
  let teamId = s.teamId;
  if (s.repo) {
    const [mapped] = await tx.select().from(teamRepo).where(and(eq(teamRepo.orgId, s.orgId), repoMatches(teamRepo.repo, s.repo)));
    if (mapped) teamId = mapped.teamId;
  }
  if (!teamId) return null; // stays in the Unattributed queue until an admin maps the identity

  const [created] = await tx
    .insert(task)
    .values({
      orgId: s.orgId,
      teamId,
      key: await allocateTaskKey(tx, teamId),
      title: fallbackTitle(prompt),
      status: "in_progress",
      origin: "auto",
      // A Question until the agent edits a file or runs something beyond reading.
      type: "question",
      ownerId: s.userId,
      repo: s.repo,
      branches: s.branch ? [s.branch] : [],
      followUpOfId: followUpOf,
      lastActivityAt: at,
      createdAt: at,
    })
    .returning();
  await tx.insert(taskEvent).values({ orgId: s.orgId, taskId: created.id, kind: "created", source: "rule", actorId: s.userId, at });
  await linkSession(tx, s, created, "auto", 1, at);
  return created.id;
}

export async function processCall(db: Db, record: CallRecord, payload: Payload | null): Promise<ProcessResult> {
  return db.transaction(async (tx) => {
    const who = await resolveIdentity(tx, record);
    const at = new Date(record.ended_at ?? record.started_at);
    const startedAt = new Date(record.started_at);

    const [inserted] = await tx
      .insert(call)
      .values({
        orgId: who.orgId,
        litellmCallId: record.call_id,
        userId: who.userId,
        teamId: who.teamId,
        keyHash: record.key_hash,
        model: record.model,
        provider: record.provider,
        inputTokens: record.input_tokens,
        outputTokens: record.output_tokens,
        cacheReadTokens: record.cache_read_tokens,
        cacheWriteTokens: record.cache_write_tokens,
        estimatedCost: record.cost,
        latencyMs: Math.max(0, at.getTime() - startedAt.getTime()),
        status: record.status,
        payloadPointer: record.payload_ref,
        startedAt,
        endedAt: record.ended_at ? at : null,
      })
      .onConflictDoNothing({ target: [call.orgId, call.litellmCallId] })
      .returning({ id: call.id });
    if (!inserted) return { duplicate: true };
    const callId = inserted.id;
    if (!payload) return { duplicate: false, callId };

    const adapter = pickAdapter(record, payload.request);
    const transcript = adapter.transcript(record, payload.request);
    const ref = adapter.session(record, payload.request, transcript);
    if (!ref) return { duplicate: false, callId };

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

    const auxiliary = adapter.isAuxiliary(transcript);
    const agentKey = ref.agentId ?? "main";
    const moved = auxiliary
      ? { fresh: [], mark: s.highWater[agentKey] ?? null, stale: false }
      : advance(transcript.messages, s.highWater[agentKey], record.started_at);

    if (!auxiliary) {
      const ctx = adapter.context(transcript);
      if (ctx.cwd) s.cwd = ctx.cwd;
      if (ctx.branch) s.branch = ctx.branch;
      s.repo ??= s.cwd?.split("/").filter(Boolean).pop() ?? null;
    }

    // Subagent calls roll up into the parent's turn; only the main conversation starts turns.
    const prompt = !auxiliary && !ref.agentId ? newTurnPrompt(transcript.messages, moved.fresh, adapter) : null;
    if (prompt) {
      const taskId = await assignTask(tx, s, prompt, record.headers["x-task-id"], at, previousCallAt);
      const [t] = await tx
        .insert(turn)
        .values({
          orgId: s.orgId, sessionId: s.id, taskId, sequence: s.turnCount + 1,
          promptText: prompt.slice(0, PROMPT_LIMIT), promptPointer: record.payload_ref, startedAt,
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

    let rules: AutoStatusRules = DEFAULT_AUTO_STATUS_RULES;
    let current: TaskRow | undefined;
    if (s.currentTaskId) {
      [current] = await tx.select().from(task).where(eq(task.id, s.currentTaskId));
      const [tm] = await tx.select({ rules: team.autoStatusRules }).from(team).where(eq(team.id, current.teamId));
      rules = tm.rules;
    }

    const found = extractSignals(transcript.messages, moved.fresh, rules);
    if (found.branch) s.branch = found.branch;
    if (found.repo) s.repo = found.repo;
    if (found.signals.length) {
      const branch = s.branch;
      await tx
        .insert(signal)
        .values(
          found.signals.map((sig) => ({
            orgId: s.orgId, taskId: s.currentTaskId, sessionId: s.id, turnId: s.currentTurnId, callId,
            kind: sig.kind, outcome: sig.outcome, partial: sig.partial,
            details: sig.kind === "push" && !sig.details.branch ? { ...sig.details, branch } : sig.details,
            actorId: s.userId, source: "transcript" as const,
            dedupKey: `${s.id}:${sig.toolCallId}:${sig.kind}`, at,
          })),
        )
        .onConflictDoNothing({ target: [signal.orgId, signal.dedupKey] });
    }

    await tx
      .update(call)
      .set({
        sessionId: s.id, turnId: s.currentTurnId, taskId: s.currentTaskId,
        agentId: ref.agentId, parentAgentId: ref.parentAgentId, auxiliary,
      })
      .where(eq(call.id, callId));

    if (s.currentTurnId) {
      const reply = auxiliary || ref.agentId ? null : responseText(payload.response);
      await tx
        .update(turn)
        .set({
          endedAt: at,
          ...(found.hasWork ? { hasWork: true } : {}),
          ...(reply ? { lastAssistantText: reply.slice(0, PROMPT_LIMIT) } : {}),
        })
        .where(eq(turn.id, s.currentTurnId));
    }

    let statusChanged = false;
    if (current) {
      const patch: Partial<TaskRow> = {};
      if (found.hasWork && current.type === "question") patch.type = "task";
      if (s.branch && !current.branches.includes(s.branch)) patch.branches = [...current.branches, s.branch];
      // A repository name read from git output replaces the directory-name guess.
      if (s.repo && (!current.repo || (found.repo && current.repo !== found.repo))) patch.repo = s.repo;
      if (Object.keys(patch).length) await tx.update(task).set(patch).where(eq(task.id, current.id));

      if (found.signals.length) statusChanged = (await refreshStatus(tx, current.id, "rule", { at })) !== null;
      await rollupTask(tx, current.id, at);

      const earliest = current.lastSummarizedAt ? current.lastSummarizedAt.getTime() + SUMMARY_MIN_INTERVAL_MS : 0;
      const due = statusChanged ? at : new Date(Math.max(at.getTime() + SUMMARY_DEBOUNCE_MS, earliest));
      await tx.update(task).set({ summaryDueAt: due }).where(eq(task.id, current.id));
      await notifyTask(tx, { orgId: current.orgId, teamId: current.teamId, taskId: current.id });
    }

    await tx
      .update(session)
      .set({
        cwd: s.cwd, branch: s.branch, repo: s.repo, turnCount: s.turnCount,
        currentTaskId: s.currentTaskId, currentTurnId: s.currentTurnId,
        highWater: moved.mark ? { ...s.highWater, [agentKey]: moved.mark } : s.highWater,
        lastCallAt: previousCallAt && previousCallAt > at ? previousCallAt : at,
      })
      .where(eq(session.id, s.id));

    return {
      duplicate: false, callId, sessionId: s.id, taskId: s.currentTaskId,
      newTurn: !!prompt, signals: found.signals.length,
    };
  });
}
