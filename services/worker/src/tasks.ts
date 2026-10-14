// Task operations shared by the worker and the web app, so a manual move on the board and an
// automatic one from traffic go through the same rules.
import {
  call,
  session,
  signal,
  task,
  taskContributor,
  taskEvent,
  team,
  turn,
  TASK_CHANNEL,
  type TaskEventSource,
  type TaskNotification,
  type TaskStatus,
  type Tx,
} from "@ambiently/db";
import { asc, eq, sql } from "drizzle-orm";
import { autoMoveAllowed, deriveStatus } from "./status";

export { deriveStatus, autoMoveAllowed } from "./status";

/** Next key in the team's sequence, such as PAY-142. */
export async function allocateTaskKey(tx: Tx, teamId: string): Promise<string> {
  const [row] = await tx
    .update(team)
    .set({ nextTaskSeq: sql`${team.nextTaskSeq} + 1` })
    .where(eq(team.id, teamId))
    .returning({ prefix: team.keyPrefix, next: team.nextTaskSeq });
  return `${row.prefix}-${row.next - 1}`;
}

/** Tells every open board that a task changed. Delivered when the surrounding transaction commits. */
export async function notifyTask(tx: Tx, t: TaskNotification): Promise<void> {
  await tx.execute(sql`select pg_notify(${TASK_CHANNEL}, ${JSON.stringify(t)})`);
}

/**
 * Re-derives a task's status from its signals and applies it, unless a user has locked the status
 * or the move is one automation may not make. Returns the new status when it changed.
 */
export async function refreshStatus(
  tx: Tx,
  taskId: string,
  source: TaskEventSource = "rule",
  /** `force` puts the card wherever its evidence says, even backwards: what "Resume auto" does. */
  opts: { force?: boolean; actorId?: string; at?: Date } = {},
): Promise<TaskStatus | null> {
  const [t] = await tx.select().from(task).where(eq(task.id, taskId)).for("update");
  if (!t) return null;
  const [tm] = await tx.select({ rules: team.autoStatusRules }).from(team).where(eq(team.id, t.teamId));
  const signals = await tx
    .select({ id: signal.id, seq: signal.seq, kind: signal.kind, outcome: signal.outcome, partial: signal.partial, details: signal.details })
    .from(signal)
    .where(eq(signal.taskId, taskId))
    .orderBy(asc(signal.seq));
  const derived = deriveStatus(signals, tm.rules);

  // A planned card only starts moving once work is linked to it; the engine does that move itself.
  const locked = t.fieldLocks.status === true || t.status === "planned";
  const moves = opts.force ? derived.status !== t.status : !locked && autoMoveAllowed(t.status, derived.status);
  const status = moves ? derived.status : t.status;
  const flags = status === derived.status ? derived.flags : t.flags;
  const evidence = status === derived.status ? derived.evidence : t.evidence;

  await tx.update(task).set({ status, flags, evidence, ...(moves ? { statusSource: "auto" as const } : {}) }).where(eq(task.id, taskId));
  if (!moves) return null;
  await tx.insert(taskEvent).values({
    orgId: t.orgId, taskId, kind: "status_change", field: "status",
    from: t.status, to: status, source, evidence: derived.evidence, actorId: opts.actorId,
    ...(opts.at ? { at: opts.at } : {}),
  });
  return status;
}

/** Card totals always equal the sum of linked calls, so they are recomputed rather than incremented. */
export async function rollupTask(tx: Tx, taskId: string, at: Date): Promise<void> {
  // A call counts under the team whose board its work is on, not the team its key or person names
  // (spec § Task ownership and attribution). Until it has a task, it keeps the latter.
  await tx.execute(sql`
    update ${call} c set team_id = t.team_id from ${task} t
    where t.id = ${taskId} and c.task_id = t.id and c.team_id is distinct from t.team_id`);
  await tx.execute(sql`
    update ${task} set
      (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost, tool_calls) = (
        select coalesce(sum(input_tokens), 0), coalesce(sum(output_tokens), 0), coalesce(sum(cache_read_tokens), 0),
               coalesce(sum(cache_write_tokens), 0), coalesce(sum(estimated_cost), 0), coalesce(sum(tool_calls), 0)
        from ${call} where task_id = ${taskId}),
      prompts = (select count(*) from ${turn} where task_id = ${taskId}),
      harnesses = (
        select coalesce(jsonb_agg(distinct s.harness), '[]'::jsonb)
        from ${call} c join ${session} s on s.id = c.session_id where c.task_id = ${taskId}),
      last_activity_at = greatest(last_activity_at, ${at.toISOString()}::timestamptz)
    where id = ${taskId}`);
  await tx.execute(sql`delete from ${taskContributor} where task_id = ${taskId}`);
  await tx.execute(sql`
    insert into ${taskContributor} (org_id, task_id, user_id, calls, tokens, estimated_cost)
    select org_id, task_id, user_id, count(*),
           sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), sum(estimated_cost)
    from ${call} where task_id = ${taskId} and user_id is not null
    group by org_id, task_id, user_id`);
}
