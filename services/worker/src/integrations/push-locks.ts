// Push mode's view of a pushed item (spec/pms-integration.md § When a person edits a pushed item):
// the status its linked tasks add up to, and the fields a person took over in the tool. Shared by
// push.ts, which writes items, and events.ts, which sees what the tool says changed.
import { task, taskWorkItem, workItem, type Db, type PushSettings, type TaskStatus, type Tx, type WorkItemWrite } from "@ambiently/db";
import { and, eq, isNull } from "drizzle-orm";

/** The category an item's status falls in, for comparing what the tool shows with what Ambiently wrote. */
export const categoryOf = (s: TaskStatus | string | undefined): "todo" | "in_progress" | "done" | null =>
  s === "planned" ? "todo" : s === "in_progress" || s === "tested" ? "in_progress" : s === "completed" || s === "deployed" ? "done" : null;

/** The status an item shows for a task's: Tested shows as In progress, Deployed as Completed (the categories the tools have). */
export const itemStatusOf = (s: TaskStatus): TaskStatus => (s === "tested" ? "in_progress" : s === "deployed" ? "completed" : s);

/** The status an item stands for, from all its linked token tasks that are not private (spec: More than one token task). */
export async function itemStatus(db: Db | Tx, workItemId: string): Promise<TaskStatus | null> {
  const rows = await db
    .select({ status: task.status })
    .from(taskWorkItem)
    .innerJoin(task, eq(task.id, taskWorkItem.taskId))
    .where(and(eq(taskWorkItem.workItemId, workItemId), eq(taskWorkItem.state, "linked"), eq(task.visibility, "team"), isNull(task.archivedAt)));
  if (!rows.length) return null;
  if (rows.some((r) => r.status === "in_progress" || r.status === "tested")) return "in_progress";
  if (rows.every((r) => r.status === "completed" || r.status === "deployed")) return "completed";
  return "planned";
}

/**
 * A change to an item push mode created, seen in the tool (a webhook or polling): each field whose
 * value is neither what Ambiently last wrote nor what it would write now was changed by a person,
 * and is locked against Ambiently from then on. The integration acts as the admin who authorized it,
 * so the delivery's actor cannot tell the two apart; the values can. Jira's status is compared by
 * category, since Ambiently moves issues by category; monday.com's by the mapped label.
 */
export async function lockTakenFields(
  tx: Tx,
  w: { id: string; createdForTaskId: string | null; lastWrite: WorkItemWrite | null; lockedFields: string[] },
  tool: string,
  pushSettings: PushSettings,
  incoming: { title?: string; statusLabel?: string | null; statusCategory?: string },
): Promise<string[]> {
  if (!w.createdForTaskId || !w.lastWrite) return [];
  const [t] = await tx.select({ title: task.title }).from(task).where(eq(task.id, w.createdForTaskId));
  const status = await itemStatus(tx, w.id);
  const locks = new Set(w.lockedFields);
  const taken: string[] = [];
  if (incoming.title !== undefined && !locks.has("title") && w.lastWrite.title !== undefined && incoming.title !== w.lastWrite.title && incoming.title !== t?.title) taken.push("title");
  if (!locks.has("status") && w.lastWrite.status !== undefined) {
    if (tool === "jira" && incoming.statusCategory) {
      const ours = new Set([categoryOf(w.lastWrite.status), categoryOf(status ?? undefined)]);
      if (!ours.has(incoming.statusCategory as "todo")) taken.push("status");
    } else if (tool !== "jira" && incoming.statusLabel) {
      const label = (s: string | undefined | null) => (s ? pushSettings.statusMap?.[s as TaskStatus] : undefined);
      const ours = new Set([label(w.lastWrite.status), label(status)].filter(Boolean));
      if (ours.size && !ours.has(incoming.statusLabel)) taken.push("status");
    }
  }
  if (taken.length) await tx.update(workItem).set({ lockedFields: [...locks, ...taken] }).where(eq(workItem.id, w.id));
  return taken;
}
