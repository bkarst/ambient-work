// Write side of the dashboard and the REST API. Each mutation checks the viewer's rights, records
// who did what in the activity log, and tells open boards to refresh.
import "server-only";
import { auditLog, membership, pmsContainer, task, taskEvent, taskLink, workItem, TASK_STATUSES, type TaskStatus, type Tx } from "@ambiently/db";
import { acceptSuggestion, adapterFor, containerRefs, dismissSuggestion, linkWorkItem, liveConnections, scheduleTaskLinks, unlinkWorkItem, upsertWorkItem, type RemovalReason } from "@ambiently/worker/integrations";
import { allocateTaskKey, notifyTask, refreshStatus } from "@ambiently/worker/tasks";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { integrationDeps } from "./integrations";
import { AccessError, canEditIn, canMove, isTeamAdmin, type Viewer } from "./viewer";

type TaskRow = typeof task.$inferSelect;

async function lockTask(tx: Tx, v: Viewer, key: string): Promise<TaskRow> {
  const [t] = await tx.select().from(task).where(and(eq(task.orgId, v.orgId), eq(task.key, key.toUpperCase()))).for("update");
  // Same answer for "does not exist" and "not yours", so keys cannot be probed.
  if (!t || !v.teams.some((team) => team.id === t.teamId)) throw new AccessError("Task not found", 404);
  return t;
}

const touched = (tx: Tx, t: TaskRow) => notifyTask(tx, { orgId: t.orgId, teamId: t.teamId, taskId: t.id });

/** A drag, or its keyboard equivalent: sets the status manually and locks it against automation. */
export async function moveTask(v: Viewer, key: string, status: TaskStatus) {
  if (!TASK_STATUSES.includes(status)) throw new AccessError("Unknown status", 404);
  await db.transaction(async (tx) => {
    const t = await lockTask(tx, v, key);
    if (!canMove(v, t)) throw new AccessError("You can only move your own tasks");
    if (t.status === status && t.fieldLocks.status) return;
    await tx
      .update(task)
      .set({ status, statusSource: "manual", evidence: [], flags: {}, fieldLocks: { ...t.fieldLocks, status: true } })
      .where(eq(task.id, t.id));
    // A work item push mode created for it moves with it, on the link's debounce.
    await scheduleTaskLinks(tx, t.id, new Date());
    await tx.insert(taskEvent).values({
      orgId: t.orgId, taskId: t.id, kind: "status_change", field: "status", from: t.status, to: status, source: "user", actorId: v.id,
    });
    await tx.insert(auditLog).values({
      orgId: t.orgId, actorId: v.id, action: "task.status.manual", target: t.key, details: { from: t.status, to: status },
    });
    await touched(tx, t);
  });
}

/** "Resume auto": lifts the manual lock and puts the card where its evidence says it belongs. */
export async function resumeAuto(v: Viewer, key: string) {
  await db.transaction(async (tx) => {
    const t = await lockTask(tx, v, key);
    if (!canMove(v, t)) throw new AccessError("You can only move your own tasks");
    const locks = { ...t.fieldLocks };
    delete locks.status;
    const [{ linked }] = await tx
      .select({ linked: sql<number>`count(*)::int` })
      .from(taskLink)
      .where(and(eq(taskLink.taskId, t.id), isNull(taskLink.unlinkedAt)));
    await tx.update(task).set({ fieldLocks: locks, statusSource: "auto" }).where(eq(task.id, t.id));
    await scheduleTaskLinks(tx, t.id, new Date());
    if (linked) {
      await refreshStatus(tx, t.id, "rule", { force: true, actorId: v.id });
    } else if (t.origin === "planned" && t.status !== "planned") {
      // With no agent work linked there is no evidence: a planned card goes back to Planned.
      await tx.update(task).set({ status: "planned", evidence: [], flags: {} }).where(eq(task.id, t.id));
      await tx.insert(taskEvent).values({
        orgId: t.orgId, taskId: t.id, kind: "status_change", field: "status", from: t.status, to: "planned", source: "rule", actorId: v.id,
      });
    }
    await touched(tx, t);
  });
}

export const taskPatchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(4000).optional(),
  ownerId: z.uuid().nullable().optional(),
  priority: z.enum(["P0", "P1", "P2", "P3"]).nullable().optional(),
  dueDate: z.iso.date().nullable().optional(),
  repo: z.string().trim().max(200).nullable().optional(),
  labels: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  acceptanceCriteria: z.array(z.object({ text: z.string().trim().min(1).max(300), done: z.boolean() })).max(30).optional(),
  visibility: z.enum(["team", "private"]).optional(),
});
export type TaskPatch = z.infer<typeof taskPatchSchema>;

async function assertMember(tx: Tx, teamId: string, userId: string) {
  const [m] = await tx.select().from(membership).where(and(eq(membership.teamId, teamId), eq(membership.userId, userId)));
  if (!m) throw new AccessError("Assignee is not in this team", 404);
}

/** Edits fields. An edited title or description locks: later summaries become suggestions. */
export async function editTask(v: Viewer, key: string, input: TaskPatch) {
  const patch = taskPatchSchema.parse(input);
  await db.transaction(async (tx) => {
    const t = await lockTask(tx, v, key);
    if (!canEditIn(v, t.teamId)) throw new AccessError("Read-only access");
    if (patch.ownerId) await assertMember(tx, t.teamId, patch.ownerId);
    const locks = { ...t.fieldLocks };
    const logged: [string, string | null, string | null][] = [];
    for (const f of ["title", "description"] as const) {
      if (patch[f] === undefined || patch[f] === t[f]) continue;
      locks[f] = true;
      logged.push([f, t[f], patch[f]!]);
    }
    for (const f of ["ownerId", "priority", "dueDate", "repo", "visibility"] as const) {
      if (patch[f] !== undefined && patch[f] !== t[f]) logged.push([f, t[f], patch[f] ?? null]);
    }
    await tx.update(task).set({ ...patch, fieldLocks: locks }).where(eq(task.id, t.id));
    // An edited title or description is what push mode writes; a task gone private drops out of the totals.
    await scheduleTaskLinks(tx, t.id, new Date());
    if (logged.length) {
      await tx.insert(taskEvent).values(
        logged.map(([field, from, to]) => ({ orgId: t.orgId, taskId: t.id, kind: "edit" as const, field, from, to, source: "user" as const, actorId: v.id })),
      );
    }
    if (patch.visibility && patch.visibility !== t.visibility) {
      await tx.insert(auditLog).values({ orgId: t.orgId, actorId: v.id, action: "task.visibility", target: t.key, details: { to: patch.visibility } });
    }
    await touched(tx, t);
  });
}

/** Users tick acceptance criteria; the router only ever suggests. */
export async function setCriterion(v: Viewer, key: string, index: number, done: boolean) {
  await db.transaction(async (tx) => {
    const t = await lockTask(tx, v, key);
    if (!canEditIn(v, t.teamId)) throw new AccessError("Read-only access");
    if (!t.acceptanceCriteria[index]) throw new AccessError("No such criterion", 404);
    const acceptanceCriteria = t.acceptanceCriteria.map((c, i) => (i === index ? { ...c, done } : c));
    await tx.update(task).set({ acceptanceCriteria }).where(eq(task.id, t.id));
    await touched(tx, t);
  });
}

/** Accepts or dismisses the pending suggested title/description from the summarizer. */
export async function resolveSuggestion(v: Viewer, key: string, accept: boolean) {
  await db.transaction(async (tx) => {
    const t = await lockTask(tx, v, key);
    if (!canEditIn(v, t.teamId)) throw new AccessError("Read-only access");
    if (!t.suggestion) return;
    const patch: Partial<TaskRow> = { suggestion: null };
    if (accept) {
      for (const f of ["title", "description"] as const) {
        const next = t.suggestion[f];
        if (!next) continue;
        patch[f] = next;
        await tx.insert(taskEvent).values({ orgId: t.orgId, taskId: t.id, kind: "edit", field: f, from: t[f], to: next, source: "summarizer", actorId: v.id });
      }
    }
    await tx.update(task).set(patch).where(eq(task.id, t.id));
    await touched(tx, t);
  });
}

export const planTaskSchema = taskPatchSchema.extend({
  title: z.string().trim().min(1).max(200),
  teamId: z.uuid(),
});
export type PlanTaskInput = z.infer<typeof planTaskSchema>;

/** Plans a task: a card in the Planned column with a key agent work can link to. */
export async function planTask(v: Viewer, input: PlanTaskInput): Promise<string> {
  const data = planTaskSchema.parse(input);
  if (!canEditIn(v, data.teamId)) throw new AccessError("You cannot plan tasks in this team");
  return db.transaction(async (tx) => {
    if (data.ownerId) await assertMember(tx, data.teamId, data.ownerId);
    const [{ rank }] = await tx
      .select({ rank: sql<number>`coalesce(max(${task.rank}), 0) + 1` })
      .from(task)
      .where(and(eq(task.teamId, data.teamId), eq(task.status, "planned")));
    const [created] = await tx
      .insert(task)
      .values({
        orgId: v.orgId,
        teamId: data.teamId,
        key: await allocateTaskKey(tx, data.teamId),
        title: data.title,
        description: data.description ?? "",
        status: "planned",
        origin: "planned",
        ownerId: data.ownerId ?? null,
        priority: data.priority ?? null,
        dueDate: data.dueDate ?? null,
        repo: data.repo || null,
        labels: data.labels ?? [],
        acceptanceCriteria: data.acceptanceCriteria ?? [],
        visibility: data.visibility ?? "team",
        rank,
        // The planned title and description stay as written; agent summaries appear as suggestions.
        fieldLocks: { title: true, description: true },
      })
      .returning();
    await tx.insert(taskEvent).values({ orgId: v.orgId, taskId: created.id, kind: "created", source: "user", actorId: v.id });
    await touched(tx, created);
    return created.key;
  });
}

// -- work items (spec/pms-integration.md § Correcting associations) ---------------------------------

/**
 * Whoever may edit the task may correct its links: members and admins of its team, and on a
 * private task only its owner and the team's admins. Nobody needs an account in the tool.
 */
async function lockCorrectable(tx: Tx, v: Viewer, key: string): Promise<TaskRow> {
  const t = await lockTask(tx, v, key);
  if (t.visibility === "private" && t.ownerId !== v.id && !isTeamAdmin(v, t.teamId)) throw new AccessError("Task not found", 404);
  if (!canEditIn(v, t.teamId)) throw new AccessError("Viewers cannot change links");
  return t;
}

const workItemIdSchema = z.uuid();
const reasonSchema = z.enum(["wrong_item", "not_tracked", "other"]).optional();

/** "Not this work item": removes the link; the step never makes it again. With `blockBranch`, nor from the task's branches for any later task. */
export async function unlinkTaskWorkItem(v: Viewer, key: string, input: { workItemId: string; reason?: RemovalReason; blockBranch?: boolean }) {
  const workItemId = workItemIdSchema.parse(input.workItemId);
  const reason = reasonSchema.parse(input.reason);
  await db.transaction(async (tx) => {
    const t = await lockCorrectable(tx, v, key);
    await unlinkWorkItem(tx, { taskId: t.id, workItemId, actorId: v.id, reason, blockBranch: !!input.blockBranch });
    await tx.insert(auditLog).values({ orgId: t.orgId, actorId: v.id, action: "task.work_item.unlink", target: t.key, details: { workItemId, reason: reason ?? null, blockBranch: !!input.blockBranch } });
  });
}

export async function acceptTaskWorkItem(v: Viewer, key: string, workItemId: string) {
  workItemIdSchema.parse(workItemId);
  await db.transaction(async (tx) => {
    const t = await lockCorrectable(tx, v, key);
    await acceptSuggestion(tx, { taskId: t.id, workItemId, actorId: v.id });
  });
}

export async function dismissTaskWorkItem(v: Viewer, key: string, workItemId: string) {
  workItemIdSchema.parse(workItemId);
  await db.transaction(async (tx) => {
    const t = await lockCorrectable(tx, v, key);
    await dismissSuggestion(tx, { taskId: t.id, workItemId, actorId: v.id });
  });
}

/** Links a work item Ambiently already has a copy of (from the picker's results or a suggestion). */
export async function linkTaskWorkItem(v: Viewer, key: string, workItemId: string) {
  workItemIdSchema.parse(workItemId);
  await db.transaction(async (tx) => {
    const t = await lockCorrectable(tx, v, key);
    const [w] = await tx.select({ id: workItem.id }).from(workItem).where(and(eq(workItem.orgId, t.orgId), eq(workItem.id, workItemId)));
    if (!w) throw new AccessError("Work item not found", 404);
    await linkWorkItem(tx, { taskId: t.id, workItemId, actorId: v.id });
    await tx.insert(auditLog).values({ orgId: t.orgId, actorId: v.id, action: "task.work_item.link", target: t.key, details: { workItemId } });
  });
}

/**
 * Links a work item by what people write for it (`PAY-142`, a monday.com item id, `#12`), looking
 * it up in every connected project or board. Returns the reference as the tool spells it.
 */
export async function linkTaskWorkItemByReference(v: Viewer, key: string, reference: string): Promise<string> {
  const ref = z.string().trim().min(1).max(100).parse(reference);
  // Found first, outside the transaction: the tool is never called while the task is locked.
  const deps = integrationDeps();
  for (const c of await liveConnections(db, v.orgId)) {
    const containers = await db.select().from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.state, "ok")));
    if (!containers.length) continue;
    const adapter = await adapterFor(db, c, deps);
    const [item] = await adapter.fetchWorkItems([ref], containerRefs(containers));
    const k = item && containers.find((x) => x.externalId === item.containerExternalId);
    if (!item || !k) continue;
    await db.transaction(async (tx) => {
      const t = await lockCorrectable(tx, v, key);
      const workItemId = await upsertWorkItem(tx, c, k.id, item, new Date());
      await linkWorkItem(tx, { taskId: t.id, workItemId, actorId: v.id });
      await tx.insert(auditLog).values({ orgId: t.orgId, actorId: v.id, action: "task.work_item.link", target: t.key, details: { workItemId, reference: item.reference } });
    });
    return item.reference;
  }
  // The task must at least be the viewer's to see, so the answer does not say whether a hidden task exists.
  await db.transaction((tx) => lockCorrectable(tx, v, key));
  throw new AccessError(`No work item ${ref} in a connected project or board`, 404);
}
export type { RemovalReason };
