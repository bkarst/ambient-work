// Write side of the dashboard and the REST API. Each mutation checks the viewer's rights, records
// who did what in the activity log, and tells open boards to refresh.
import "server-only";
import { auditLog, membership, task, taskEvent, taskLink, TASK_STATUSES, type TaskStatus, type Tx } from "@ambiently/db";
import { allocateTaskKey, notifyTask, refreshStatus } from "@ambiently/worker/tasks";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { AccessError, canEditIn, canMove, type Viewer } from "./viewer";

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
