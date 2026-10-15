// Associations between tasks and work items, and what people do to them (spec/pms-integration.md
// § Correcting associations). Shared by the association step and the dashboard, so a link made by
// a rule and one made by a person go through the same rows and leave the same activity. Nothing
// here touches a task's own fields: its title, status, team and cost stay as usage made them.
import { linkBlock, pmsConnection, task, taskEvent, taskWorkItem, workItem, type AssociationEvidence, type AssociationMethod, type PmsTool, type Tx } from "@ambiently/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { metrics } from "../metrics";
import { isDefaultBranch } from "../status";
import { notifyTask } from "../tasks";
import { LINK_DEBOUNCE_MS } from "./adapter";

export { LINK_DEBOUNCE_MS };

export type AssociationRow = typeof taskWorkItem.$inferSelect;

/** Why a person removed a link. */
export type RemovalReason = "wrong_item" | "not_tracked" | "other";

/** A work item's reference, as the activity log names it, and the tool it is in, as the metrics label it. */
async function itemOf(tx: Tx, workItemId: string): Promise<{ reference: string; tool: PmsTool }> {
  const [w] = await tx
    .select({ reference: workItem.reference, tool: pmsConnection.tool })
    .from(workItem)
    .innerJoin(pmsConnection, eq(pmsConnection.id, workItem.connectionId))
    .where(eq(workItem.id, workItemId));
  if (!w) throw new Error("no such work item");
  return w;
}

/**
 * Schedules the work item's link in the tool for a refresh, on the debounce. The earlier time wins:
 * a refresh already due sooner stays, and a change made while a sweep holds the item moves its due
 * time off the sweep's claim, so the sweep sees it and does not clear it (links.ts).
 */
export async function scheduleLinkWrite(tx: Tx, workItemId: string, at: Date): Promise<void> {
  await tx
    .update(workItem)
    .set({ linkDueAt: sql`least(${workItem.linkDueAt}, ${new Date(at.getTime() + LINK_DEBOUNCE_MS).toISOString()}::timestamptz)` })
    .where(eq(workItem.id, workItemId));
}

/**
 * New work on a task changes the totals of every work item it is linked to, so their links are due
 * a refresh, on the same debounce. Called where usage changes a task's totals, beside `rollupTask`
 * and never inside it, so the tool hears about a busy task once every few minutes, not per call.
 */
export async function scheduleTaskLinks(tx: Tx, taskId: string, at: Date): Promise<void> {
  await tx.execute(sql`
    update ${workItem} set link_due_at = least(${workItem.linkDueAt}, ${new Date(at.getTime() + LINK_DEBOUNCE_MS).toISOString()}::timestamptz)
    where ${workItem.id} in (select ${taskWorkItem.workItemId} from ${taskWorkItem} where ${taskWorkItem.taskId} = ${taskId} and ${taskWorkItem.state} = 'linked')`);
}

async function activity(tx: Tx, t: { id: string; orgId: string; teamId: string }, kind: "link" | "unlink", from: string | null, to: string | null, source: "rule" | "user", actorId: string | null, at: Date) {
  await tx.insert(taskEvent).values({ orgId: t.orgId, taskId: t.id, kind, field: "work_item", from, to, source, actorId, at });
  await notifyTask(tx, { orgId: t.orgId, teamId: t.teamId, taskId: t.id });
}

async function taskOf(tx: Tx, taskId: string) {
  const [t] = await tx.select({ id: task.id, orgId: task.orgId, teamId: task.teamId, repo: task.repo, branches: task.branches }).from(task).where(eq(task.id, taskId));
  if (!t) throw new Error("no such task");
  return t;
}

export interface Proposal {
  taskId: string;
  workItemId: string;
  method: AssociationMethod;
  evidence: AssociationEvidence;
  confidence: number | null;
  /** `linked` when the evidence is strong enough to link on its own, `suggested` otherwise. */
  state: "linked" | "suggested";
}

/**
 * What the association step found. A pair that already has a row in any state is left as it is:
 * a link stays linked, a removed link stays removed, a dismissed suggestion stays dismissed. A
 * branch a person blocked is never linked from again. Returns the row's state, or null when it made nothing.
 */
export async function propose(tx: Tx, p: Proposal, at: Date): Promise<"linked" | "suggested" | null> {
  const t = await taskOf(tx, p.taskId);
  const [existing] = await tx.select({ state: taskWorkItem.state }).from(taskWorkItem).where(and(eq(taskWorkItem.taskId, p.taskId), eq(taskWorkItem.workItemId, p.workItemId)));
  if (existing) return null;
  let state = p.state;
  if (state === "linked" && p.method === "branch" && t.repo) {
    const blocked = await tx
      .select({ id: linkBlock.id })
      .from(linkBlock)
      .where(and(eq(linkBlock.orgId, t.orgId), eq(linkBlock.workItemId, p.workItemId), inArray(linkBlock.branch, t.branches.length ? t.branches : [""])));
    if (blocked.length) return null;
  }
  const w = await itemOf(tx, p.workItemId);
  await tx.insert(taskWorkItem).values({ orgId: t.orgId, taskId: p.taskId, workItemId: p.workItemId, state, method: p.method, evidence: p.evidence, confidence: p.confidence, createdAt: at });
  metrics.associations.inc(1, { tool: w.tool, method: p.method, outcome: state });
  if (state === "linked") {
    await activity(tx, t, "link", null, w.reference, "rule", null, at);
    await scheduleLinkWrite(tx, p.workItemId, at);
  }
  return state;
}

/** A person links a work item to a task, from the picker. Replaces a removed or dismissed row: the person has decided. */
export async function linkWorkItem(tx: Tx, o: { taskId: string; workItemId: string; actorId: string; method?: AssociationMethod }, at = new Date()): Promise<void> {
  const t = await taskOf(tx, o.taskId);
  const w = await itemOf(tx, o.workItemId);
  const method = o.method ?? "manual";
  await tx
    .insert(taskWorkItem)
    .values({ orgId: t.orgId, taskId: o.taskId, workItemId: o.workItemId, state: "linked", method, linkedBy: o.actorId, createdAt: at, evidence: {} })
    .onConflictDoUpdate({
      target: [taskWorkItem.taskId, taskWorkItem.workItemId],
      set: { state: "linked", method, linkedBy: o.actorId, resolvedAt: null, resolvedBy: null, reason: null, createdAt: at },
    });
  metrics.associations.inc(1, { tool: w.tool, method, outcome: "linked" });
  await activity(tx, t, "link", null, w.reference, "user", o.actorId, at);
  await scheduleLinkWrite(tx, o.workItemId, at);
}

/**
 * A person removes a link ("Not this work item"). The row stays as `removed`, so the step never
 * makes the link again. With `blockBranch`, work on the task's branches is never linked to that
 * work item again either, for every later task in the repository.
 */
export async function unlinkWorkItem(tx: Tx, o: { taskId: string; workItemId: string; actorId: string; reason?: RemovalReason; blockBranch?: boolean }, at = new Date()): Promise<void> {
  const t = await taskOf(tx, o.taskId);
  const w = await itemOf(tx, o.workItemId);
  const updated = await tx
    .update(taskWorkItem)
    .set({ state: "removed", resolvedAt: at, resolvedBy: o.actorId, reason: o.reason ?? null })
    .where(and(eq(taskWorkItem.taskId, o.taskId), eq(taskWorkItem.workItemId, o.workItemId), eq(taskWorkItem.state, "linked")))
    .returning({ id: taskWorkItem.id });
  if (!updated.length) return;
  metrics.associations.inc(1, { tool: w.tool, method: "manual", outcome: "removed" });
  await activity(tx, t, "unlink", w.reference, null, "user", o.actorId, at);
  await scheduleLinkWrite(tx, o.workItemId, at);
  if (o.blockBranch && t.repo) {
    const branches = t.branches.filter((b) => !isDefaultBranch(b));
    if (branches.length) {
      await tx
        .insert(linkBlock)
        .values(branches.map((branch) => ({ orgId: t.orgId, repo: t.repo!, branch, workItemId: o.workItemId, createdBy: o.actorId, createdAt: at })))
        .onConflictDoNothing();
    }
  }
}

/** A person accepts a suggestion: it becomes a link, by their hand. */
export async function acceptSuggestion(tx: Tx, o: { taskId: string; workItemId: string; actorId: string }, at = new Date()): Promise<void> {
  const t = await taskOf(tx, o.taskId);
  const w = await itemOf(tx, o.workItemId);
  const updated = await tx
    .update(taskWorkItem)
    .set({ state: "linked", linkedBy: o.actorId, resolvedAt: at, resolvedBy: o.actorId })
    .where(and(eq(taskWorkItem.taskId, o.taskId), eq(taskWorkItem.workItemId, o.workItemId), eq(taskWorkItem.state, "suggested")))
    .returning({ method: taskWorkItem.method });
  if (!updated.length) return;
  metrics.associations.inc(1, { tool: w.tool, method: updated[0].method, outcome: "accepted" });
  await activity(tx, t, "link", null, w.reference, "user", o.actorId, at);
  await scheduleLinkWrite(tx, o.workItemId, at);
}

/** A person dismisses a suggestion. The row stays as `dismissed`, so it is never shown again. */
export async function dismissSuggestion(tx: Tx, o: { taskId: string; workItemId: string; actorId: string }, at = new Date()): Promise<void> {
  const w = await itemOf(tx, o.workItemId);
  const updated = await tx
    .update(taskWorkItem)
    .set({ state: "dismissed", resolvedAt: at, resolvedBy: o.actorId })
    .where(and(eq(taskWorkItem.taskId, o.taskId), eq(taskWorkItem.workItemId, o.workItemId), eq(taskWorkItem.state, "suggested")))
    .returning({ method: taskWorkItem.method });
  if (updated.length) metrics.associations.inc(1, { tool: w.tool, method: updated[0].method, outcome: "dismissed" });
}

/** The totals a work item's link reports: its linked tasks, with private ones left out. */
export async function workItemTotals(tx: Tx, workItemId: string): Promise<{ tasks: number; tokens: number; cost: number }> {
  const [row] = await tx
    .select({
      tasks: sql<number>`count(*)::int`,
      tokens: sql<number>`coalesce(sum(${task.inputTokens} + ${task.outputTokens} + ${task.cacheReadTokens} + ${task.cacheWriteTokens}), 0)::bigint`,
      cost: sql<number>`coalesce(sum(${task.estimatedCost}), 0)::float8`,
    })
    .from(taskWorkItem)
    .innerJoin(task, eq(task.id, taskWorkItem.taskId))
    .where(and(eq(taskWorkItem.workItemId, workItemId), eq(taskWorkItem.state, "linked"), eq(task.visibility, "team")));
  return { tasks: row.tasks, tokens: Number(row.tokens), cost: Number(row.cost) };
}
