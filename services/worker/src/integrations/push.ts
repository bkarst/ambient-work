// Push mode (spec/pms-integration.md § Modes: pull and push): for a token task the association step
// left with no work item, create one in its repository's push target once the task has settled, then
// keep the item's title, description and status current. It runs one way: nothing done to the item
// in the tool comes back into the task, and a field a person changed there is never written again.
//
// Creating runs as its own sweep, after the association step and outside `processCall`'s transaction.
// Updates ride on the link step (links.ts), so every write to an item goes out together on the
// link's debounce, within the tool's pacing.
import {
  org, pmsConnection, pmsContainer, projectContainer, task, taskWorkItem, workItem,
  type Db, type PushSettings, type TaskStatus, type Tx, type WorkItemWrite,
} from "@ambiently/db";
import { and, asc, eq, exists, gte, inArray, isNotNull, isNull, lt, not, or, sql } from "drizzle-orm";
import { metrics } from "../metrics";
import { repoMatches } from "../repos";
import { randomUUID } from "node:crypto";
import { ToolError, type ItemFields, type LinkTotals, type WorkItemRef } from "./adapter";
import { propose } from "./associations";
import { callTool, LIVE_STATES } from "./connections";
import type { ConnectionRow, ContainerRow, IntegrationDeps } from "./deps";
import { upsertWorkItem } from "./events";
import { categoryOf, itemStatus, itemStatusOf } from "./push-locks";
import { adapterFor } from "./registry";
import { workItemUrl } from "./text";

/** A task settles at Tested or later, or after this long without a call (proposal). */
export const SETTLE_MS = 30 * 60_000;
/** A waiting suggestion holds creation this long, so a person who accepts it is not left with a duplicate (proposal). */
export const SUGGESTION_HOLD_MS = 24 * 60 * 60_000;
/** After a create the tool refused, the task is not tried again for this long; after another failure, for this long. */
const REFUSED_RETRY_MS = 60 * 60_000;
const FAILED_RETRY_MS = 10 * 60_000;
const SETTLED: TaskStatus[] = ["tested", "completed", "deployed"];

/** Tasks whose last create failed, and when they may be tried again. Per process. */
const retryAt = new Map<string, number>();

/** Tests: forget the backoff. */
export function resetPushState(): void {
  retryAt.clear();
}

/** Where a task's page is: what a pushed item's description links to. */
export const taskUrl = (dashboardUrl: string, key: string) => `${dashboardUrl}/board?task=${encodeURIComponent(key)}`;

/** The push target of a repository: its active tie marked as such, to a container in push mode on a live connection. */
export async function pushTargetFor(db: Db | Tx, orgId: string, repo: string): Promise<{ container: ContainerRow; connection: ConnectionRow } | null> {
  const [row] = await db
    .select({ container: pmsContainer, connection: pmsConnection })
    .from(projectContainer)
    .innerJoin(pmsContainer, eq(pmsContainer.id, projectContainer.containerId))
    .innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId))
    .where(and(
      eq(projectContainer.orgId, orgId), eq(projectContainer.state, "active"), eq(projectContainer.pushTarget, true), repoMatches(projectContainer.repo, repo),
      eq(pmsContainer.mode, "push"), eq(pmsContainer.state, "ok"), inArray(pmsConnection.state, LIVE_STATES),
    ))
    .limit(1);
  return row ?? null;
}

export interface PushResult {
  created: number;
  failed: number;
}

/**
 * Creates an item for each task that has settled with no work item, in its repository's push target
 * (spec: When a work item is created). Run on an interval by the worker. A task is given at most
 * one item automatically, ever: an item made for it, even one since deleted or unlinked, is enough.
 */
export async function sweepPush(db: Db, deps: IntegrationDeps, now = new Date(), limit = 10): Promise<PushResult> {
  const result: PushResult = { created: 0, failed: 0 };
  const pushing = await db
    .selectDistinct({ orgId: pmsContainer.orgId })
    .from(pmsContainer)
    .innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId))
    .innerJoin(org, eq(org.id, pmsContainer.orgId))
    .where(and(eq(pmsContainer.mode, "push"), inArray(pmsConnection.state, LIVE_STATES), eq(org.killSwitch, false)));
  if (!pushing.length) return result;
  const candidates = await db
    .select()
    .from(task)
    .where(and(
      inArray(task.orgId, pushing.map((p) => p.orgId)),
      eq(task.origin, "auto"), eq(task.type, "task"), eq(task.visibility, "team"), isNotNull(task.ownerId), isNotNull(task.repo), isNull(task.archivedAt),
      // After the association step: a task it may still link is left alone until it has looked.
      isNull(task.associationDueAt),
      or(inArray(task.status, SETTLED), lt(task.lastActivityAt, new Date(now.getTime() - SETTLE_MS))),
      // Push writes summaries, never prompts: until the summarizer has titled it (or a person has), a task's title is its first prompt.
      or(isNotNull(task.lastSummarizedAt), sql`(${task.fieldLocks} ->> 'title')::boolean`),
      // A task active in the last 30 days at most: the switch's own date narrows it further below.
      gte(task.lastActivityAt, new Date(now.getTime() - 30 * 24 * 60 * 60_000)),
      not(exists(db.select({ x: sql`1` }).from(taskWorkItem).where(and(eq(taskWorkItem.taskId, task.id), eq(taskWorkItem.state, "linked"))))),
      not(exists(db.select({ x: sql`1` }).from(taskWorkItem).where(and(eq(taskWorkItem.taskId, task.id), eq(taskWorkItem.state, "suggested"), gte(taskWorkItem.createdAt, new Date(now.getTime() - SUGGESTION_HOLD_MS)))))),
      not(exists(db.select({ x: sql`1` }).from(workItem).where(eq(workItem.createdForTaskId, task.id)))),
    ))
    .orderBy(asc(task.lastActivityAt))
    .limit(limit * 5);
  for (const t of candidates) {
    if (result.created + result.failed >= limit) break;
    if ((retryAt.get(t.id) ?? 0) > now.getTime()) continue;
    const target = await pushTargetFor(db, t.orgId, t.repo!);
    if (!target) continue;
    // The switch applies to token tasks active after it.
    const since = target.container.pushSettings.since ? new Date(target.container.pushSettings.since) : null;
    if (!since || t.lastActivityAt < since) continue;
    try {
      if (await createFor(db, deps, t, target.container, target.connection, now)) result.created++;
    } catch (err) {
      result.failed++;
      const refused = err instanceof ToolError && err.failure === "refused";
      retryAt.set(t.id, now.getTime() + (refused ? REFUSED_RETRY_MS : FAILED_RETRY_MS));
      if (retryAt.size > 10_000) retryAt.clear();
      metrics.itemWrites.inc(1, { tool: target.connection.tool, kind: "create", outcome: refused ? "refused" : err instanceof ToolError && (err.failure === "rate_limited" || err.failure === "budget") ? "rate_limited" : "error" });
      console.error(`[integrations] pushing ${t.key}:`, err instanceof Error ? err.message : err);
    }
  }
  return result;
}

/**
 * One task's item, made under a lock on the task so that two workers never both create one: the
 * conditions are read again inside it. The item is linked to the task by `push`, and its link and
 * totals follow on the link step like any other.
 */
async function createFor(db: Db, deps: IntegrationDeps, t: typeof task.$inferSelect, k: ContainerRow, c: ConnectionRow, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [{ locked }] = (await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${`ambiently:push:${t.id}`}, 0)) as locked`)) as unknown as { locked: boolean }[];
    if (!locked) return false;
    const [made] = await tx.select({ id: workItem.id }).from(workItem).where(eq(workItem.createdForTaskId, t.id)).limit(1);
    const [linked] = await tx.select({ id: taskWorkItem.id }).from(taskWorkItem).where(and(eq(taskWorkItem.taskId, t.id), eq(taskWorkItem.state, "linked"))).limit(1);
    if (made || linked) return false;
    const adapter = await adapterFor(db, c, deps);
    if (!adapter.createWorkItem) return false;
    const status = itemStatusOf(t.status);
    const fields: ItemFields & { title: string } = { title: t.title, description: t.description, status, url: taskUrl(deps.dashboardUrl, t.key) };
    // The link goes out with the create where the tool can take it (monday.com, one call instead of two),
    // naming the work item by the id its row is about to take. The task is its only linked task.
    const id = randomUUID();
    const link: LinkTotals = { tasks: 1, tokens: t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens, cost: t.estimatedCost, url: workItemUrl(deps.dashboardUrl, id) };
    const item: WorkItemRef & { statusRefused?: boolean; linkWritten?: boolean } = await callTool(db, c, () => adapter.createWorkItem!({ externalId: k.externalId, key: k.key, name: k.name, statusField: k.statusField, assigneeField: k.assigneeField, linkField: k.linkField, pushSettings: k.pushSettings }, fields, link));
    // Created but not moved to its status: one the workflow would not take is left for the next change
    // of the task's status; one that only failed to move goes out again with the next write. A tool
    // that does not say which was refused.
    const notMoved = categoryOf(status) !== "todo" && item.statusCategory === "todo";
    const refused = notMoved && (item.statusRefused ?? true);
    const workItemId = await upsertWorkItem(tx, c, k.id, item, now, id);
    // A link written with the create counts as the first write; the link step then has nothing to add until the totals change.
    const written = item.linkWritten && workItemId === id ? { tasks: link.tasks, tokens: link.tokens, cost: link.cost } : { tasks: 0, tokens: 0, cost: 0 };
    const lastWrite: WorkItemWrite = { ...written, title: fields.title, description: fields.description, ...(notMoved ? { status: "planned", ...(refused ? { statusRefused: status } : {}) } : { status }) };
    await tx.update(workItem).set({ createdForTaskId: t.id, lastWrite, lastWrittenAt: now }).where(eq(workItem.id, workItemId));
    await propose(tx, { taskId: t.id, workItemId, method: "push", state: "linked", confidence: 1, evidence: { reference: item.reference } }, now);
    metrics.itemWrites.inc(1, { tool: c.tool, kind: "create", outcome: "ok" });
    return true;
  });
}


export interface PushChanges {
  /** What to write now: only the fields that changed since the last write and that no one took over. */
  fields: ItemFields;
  /** What the item should show, written or not: recorded as the last write for the fields written. */
  desired: { title: string; description: string; status: TaskStatus | null };
}

/**
 * The fields of an item push mode created that are due a write: its task's title and description
 * and the status of its linked tasks, each unless a person took it over in the tool, unless it is
 * what was last written, and for a status, unless the workflow refused that very status before.
 * Null for an item Ambiently did not create, in a container no longer in push mode, or whose task
 * went private (every write stops; what was written stays).
 */
export async function pushChanges(db: Db | Tx, w: typeof workItem.$inferSelect, k: ContainerRow, dashboardUrl: string): Promise<PushChanges | null> {
  if (!w.createdForTaskId || k.mode !== "push") return null;
  const [t] = await db.select().from(task).where(eq(task.id, w.createdForTaskId));
  if (!t || t.visibility !== "team" || t.archivedAt) return null;
  // A person who removed the link took the item away from the task: nothing more is written to it.
  const [still] = await db.select({ id: taskWorkItem.id }).from(taskWorkItem).where(and(eq(taskWorkItem.taskId, t.id), eq(taskWorkItem.workItemId, w.id), eq(taskWorkItem.state, "linked")));
  if (!still) return null;
  const status = await itemStatus(db, w.id);
  const last = w.lastWrite ?? { tasks: 0, tokens: 0, cost: 0 };
  const locked = new Set(w.lockedFields);
  const fields: ItemFields = {};
  // Push writes summaries, never prompts (spec: What leaves Ambiently in push mode).
  const summarized = !!t.lastSummarizedAt || !!t.fieldLocks.title;
  if (summarized && !locked.has("title") && t.title !== last.title) fields.title = t.title;
  if (summarized && !locked.has("description") && t.description !== last.description) {
    fields.description = t.description;
    fields.url = taskUrl(dashboardUrl, t.key);
  }
  if (status && !locked.has("status") && status !== last.status && status !== last.statusRefused) fields.status = status;
  return { fields, desired: { title: t.title, description: t.description, status } };
}
