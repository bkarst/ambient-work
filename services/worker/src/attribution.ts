// Re-attribution (spec § Task ownership and attribution, rule 6: nothing is dropped). Calls that
// arrive with no person behind them are counted and wait in the Unattributed queue. When an admin
// says whose they are, their past activity is given to that person: the calls and sessions, and
// the tasks those sessions would have opened had the person been known at the time.
import { apiKey, call, providerAccount, session, signal, task, turn, user, type AccountProvider, type Tx } from "@ambiently/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { DEFAULT_ENROLLMENT_USER_ID, DEFAULT_SYSTEM_USER_ID } from "./config";
import { assignTask } from "./segmentation";
import { scheduleTaskLinks } from "./integrations/associations";
import { notifyTask, refreshStatus, rollupTask } from "./tasks";

/**
 * Who the unattributed calls claimed to be. In order of what is trusted to tell people apart: the
 * provider account a plan user's harness reported, a LiteLLM user the product does not know, or
 * just a key.
 */
export interface UnknownIdentity {
  account?: { provider: AccountProvider; id: string } | null;
  litellmUserId: string | null;
  keyHash: string | null;
}

/** LiteLLM users that stand for a shared key, not a person: nobody's activity can be tied to one. */
const SHARED_USERS = [DEFAULT_ENROLLMENT_USER_ID, DEFAULT_SYSTEM_USER_ID];

export interface Reattributed {
  calls: number;
  sessions: number;
  tasks: number;
}

export class AttributionError extends Error {}

/** Whether these calls can be given to one person at all: on a shared key, only if they report an account. */
export function isMappable(who: UnknownIdentity): boolean {
  if (who.account) return true;
  if (who.litellmUserId) return !SHARED_USERS.includes(who.litellmUserId);
  return !!who.keyHash;
}

function matches(orgId: string, who: UnknownIdentity) {
  if (who.account) {
    return and(eq(call.orgId, orgId), isNull(call.userId), isNull(call.overhead), eq(call.accountProvider, who.account.provider), eq(call.providerAccountId, who.account.id));
  }
  if (who.litellmUserId && SHARED_USERS.includes(who.litellmUserId)) {
    throw new AttributionError("These calls came in on a shared key and report no account, so they cannot be tied to one person");
  }
  if (who.litellmUserId) return and(eq(call.orgId, orgId), isNull(call.userId), isNull(call.overhead), eq(call.litellmUserId, who.litellmUserId));
  if (who.keyHash) return and(eq(call.orgId, orgId), isNull(call.userId), isNull(call.overhead), isNull(call.litellmUserId), eq(call.keyHash, who.keyHash));
  throw new AttributionError("Nothing to match the calls by");
}

/** Remembers the identity, so that traffic from it resolves to the person from now on. */
async function remember(tx: Tx, orgId: string, who: UnknownIdentity, to: { userId: string; teamId: string }, source: "installer" | "admin"): Promise<void> {
  if (who.account) {
    const [taken] = await tx
      .select({ userId: providerAccount.userId })
      .from(providerAccount)
      .where(and(eq(providerAccount.orgId, orgId), eq(providerAccount.provider, who.account.provider), eq(providerAccount.accountId, who.account.id)));
    if (taken && taken.userId !== to.userId) throw new AttributionError("That account already belongs to someone else");
    if (!taken) await tx.insert(providerAccount).values({ orgId, userId: to.userId, provider: who.account.provider, accountId: who.account.id, source });
    return;
  }
  if (who.litellmUserId) {
    const [u] = await tx.select({ current: user.litellmUserId }).from(user).where(and(eq(user.orgId, orgId), eq(user.id, to.userId)));
    if (u?.current && u.current !== who.litellmUserId) {
      throw new AttributionError(`That person is already linked to the LiteLLM user ${u.current}`);
    }
    await tx.update(user).set({ litellmUserId: who.litellmUserId }).where(eq(user.id, to.userId));
    return;
  }
  await tx
    .insert(apiKey)
    .values({ orgId, userId: to.userId, teamId: to.teamId, keyHash: who.keyHash, litellmKeyAlias: `mapped ${who.keyHash!.slice(0, 8)}` })
    .onConflictDoUpdate({ target: [apiKey.orgId, apiKey.keyHash], set: { userId: to.userId, teamId: to.teamId, revokedAt: null } });
}

/**
 * Opens the tasks a session's turns would have opened. A session with no team has turns and
 * signals but no task; with a person and a team it is segmented the way live traffic is, from
 * what was stored at the time. Returns the tasks it touched.
 */
async function segmentSession(tx: Tx, sessionId: string): Promise<string[]> {
  const [s] = await tx.select().from(session).where(eq(session.id, sessionId));
  if (!s) return [];
  // The same lock the engine takes, so a call arriving for this session now waits its turn.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${s.orgId}:${s.harness}:${s.externalSessionId}`}, 0))`);
  const turns = await tx.select().from(turn).where(eq(turn.sessionId, s.id)).orderBy(asc(turn.sequence));
  const touched = new Set<string>();
  let previousEnd: Date | null = null;
  for (const t of turns) {
    let taskId = t.taskId;
    if (!taskId) {
      // Prompt text is cleared by retention; the turn still becomes a task, without a title of its own.
      taskId = await assignTask(tx, s, t.promptText ?? "", undefined, t.startedAt, previousEnd);
      if (!taskId) return [...touched];
      await tx.update(turn).set({ taskId }).where(eq(turn.id, t.id));
      await tx.update(signal).set({ taskId }).where(and(eq(signal.turnId, t.id), isNull(signal.taskId)));
      // The turn's own calls, and any the session made before it had a task.
      await tx.update(call).set({ taskId, turnId: sql`coalesce(${call.turnId}, ${t.id})` }).where(and(eq(call.sessionId, s.id), isNull(call.taskId), sql`(${call.turnId} = ${t.id} or ${call.turnId} is null)`));
      if (t.hasWork) await tx.update(task).set({ type: "task" }).where(and(eq(task.id, taskId), eq(task.type, "question")));
      touched.add(taskId);
    }
    s.currentTaskId = taskId;
    previousEnd = t.endedAt ?? t.startedAt;
  }
  await tx.update(session).set({ currentTaskId: s.currentTaskId }).where(eq(session.id, s.id));
  return [...touched];
}

export async function reattribute(
  tx: Tx,
  orgId: string,
  who: UnknownIdentity,
  to: { userId: string; teamId: string },
  /** Who is saying so: the person's own install command, or an admin. */
  source: "installer" | "admin" = "admin",
): Promise<Reattributed> {
  const filter = matches(orgId, who);
  await remember(tx, orgId, who, to, source);
  const calls = await tx
    .update(call)
    .set({ userId: to.userId, teamId: sql`coalesce(${call.teamId}, ${to.teamId})` })
    .where(filter)
    .returning({ sessionId: call.sessionId, taskId: call.taskId });
  const sessionIds = [...new Set(calls.flatMap((c) => (c.sessionId ? [c.sessionId] : [])))];
  if (!sessionIds.length) return { calls: calls.length, sessions: 0, tasks: 0 };
  // Work in a mapped repository already has a task, owned by no one. It is this person's now.
  const tasks = new Set(calls.flatMap((c) => (c.taskId ? [c.taskId] : [])));
  if (tasks.size) await tx.update(task).set({ ownerId: to.userId }).where(and(inArray(task.id, [...tasks]), isNull(task.ownerId), eq(task.origin, "auto")));

  await tx
    .update(session)
    .set({ userId: to.userId, teamId: sql`coalesce(${session.teamId}, ${to.teamId})` })
    .where(and(inArray(session.id, sessionIds), isNull(session.userId)));
  const ordered = await tx.select({ id: session.id }).from(session).where(inArray(session.id, sessionIds)).orderBy(asc(session.firstCallAt));
  for (const { id } of ordered) for (const taskId of await segmentSession(tx, id)) tasks.add(taskId);

  for (const taskId of tasks) {
    const [t] = await tx.select().from(task).where(eq(task.id, taskId));
    const [{ last }] = await tx.select({ last: sql<Date | null>`max(coalesce(${call.endedAt}, ${call.startedAt}))` }).from(call).where(eq(call.taskId, taskId));
    await refreshStatus(tx, taskId, "rule", { actorId: to.userId });
    await rollupTask(tx, taskId, last ? new Date(last) : t.lastActivityAt);
    await scheduleTaskLinks(tx, taskId, new Date());
    await notifyTask(tx, { orgId: t.orgId, teamId: t.teamId, taskId });
  }
  return { calls: calls.length, sessions: sessionIds.length, tasks: tasks.size };
}
