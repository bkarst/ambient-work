// Read side of the dashboard and the REST API. Every query is scoped to what the viewer may see.
import "server-only";
import {
  auditLog,
  call,
  org,
  pmsConnection,
  pmsContainer,
  session,
  signal,
  task,
  taskContributor,
  taskEvent,
  taskLink,
  taskWorkItem,
  turn,
  user,
  workItem,
  TASK_STATUSES,
  type AssociationEvidence,
  type AssociationMethod,
  type Harness,
  type SignalKind,
  type TaskStatus,
} from "@ambiently/db";
import { and, asc, desc, eq, gte, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "./db";
import { AccessError, isTeamAdmin, type Viewer } from "./viewer";

/** Whether the viewer's org has its kill switch on: calls are recorded with their cost and boards stand still. */
export async function trackingPaused(v: Viewer): Promise<boolean> {
  const [o] = await db.select({ killSwitch: org.killSwitch }).from(org).where(eq(org.id, v.orgId));
  return !!o?.killSwitch;
}

export interface TaskFilters {
  teamId?: string;
  /** "mine" limits to tasks the viewer owns. */
  scope?: "mine" | "team";
  assignee?: string;
  repo?: string;
  harness?: Harness;
  status?: TaskStatus;
  q?: string;
  /** Questions count toward cost but are hidden from the board by default. */
  includeQuestions?: boolean;
  since?: Date;
}

const CHIP: Partial<Record<SignalKind, string>> = {
  test_run: "Tests passed",
  pr_opened: "PR opened",
  pr_merged: "PR merged",
  push: "Pushed",
  deploy: "Deployed",
};

/** Which rows of `task` the viewer may see: their teams, minus other people's private tasks. */
export function visibleTasks(v: Viewer): SQL {
  const teamIds = v.teams.map((t) => t.id);
  if (!teamIds.length) return sql`false`;
  const adminTeams = teamIds.filter((id) => isTeamAdmin(v, id));
  return and(
    eq(task.orgId, v.orgId),
    inArray(task.teamId, teamIds),
    or(
      eq(task.visibility, "team"),
      eq(task.ownerId, v.id),
      adminTeams.length ? inArray(task.teamId, adminTeams) : sql`false`,
    ),
  )!;
}

export type BoardTask = Awaited<ReturnType<typeof listTasks>>[number];

export async function listTasks(v: Viewer, f: TaskFilters = {}) {
  const where: (SQL | undefined)[] = [visibleTasks(v), isNull(task.archivedAt)];
  if (f.teamId) where.push(eq(task.teamId, f.teamId));
  if (f.scope === "mine") where.push(eq(task.ownerId, v.id));
  if (f.assignee) where.push(eq(task.ownerId, f.assignee));
  if (f.repo) where.push(eq(task.repo, f.repo));
  if (f.harness) where.push(sql`${task.harnesses} @> ${JSON.stringify([f.harness])}::jsonb`);
  if (f.status) where.push(eq(task.status, f.status));
  if (f.q) where.push(or(ilike(task.title, `%${f.q}%`), ilike(task.key, `%${f.q}%`), ilike(task.description, `%${f.q}%`)));
  if (!f.includeQuestions) where.push(eq(task.type, "task"));
  if (f.since) where.push(gte(task.lastActivityAt, f.since));

  const rows = await db
    .select({
      task,
      ownerName: user.name,
      // Work from a session the router never saw, captured through the harness's hooks (Remote Control).
      viaHooks: sql<boolean>`exists (select 1 from ${taskLink} l join ${session} s on s.id = l.session_id where l.task_id = ${task.id} and l.unlinked_at is null and s.captured_by = 'hooks')`,
    })
    .from(task)
    .leftJoin(user, eq(user.id, task.ownerId))
    .where(and(...where))
    .orderBy(desc(task.lastActivityAt))
    .limit(500);

  // One evidence chip per card: the signal that put it in its column.
  const evidenceIds = rows.flatMap((r) => (r.task.status === "in_progress" || r.task.status === "planned" ? [] : r.task.evidence));
  const kinds = evidenceIds.length
    ? await db.select({ id: signal.id, kind: signal.kind, seq: signal.seq }).from(signal).where(inArray(signal.id, evidenceIds))
    : [];
  const kindOf = new Map(kinds.map((k) => [k.id, k]));
  // The linked work item's reference, for a chip on the card (spec/pms-integration.md § Dashboard).
  const refs = rows.length
    ? await db
        .select({ taskId: taskWorkItem.taskId, reference: workItem.reference })
        .from(taskWorkItem)
        .innerJoin(workItem, eq(workItem.id, taskWorkItem.workItemId))
        .where(and(inArray(taskWorkItem.taskId, rows.map((r) => r.task.id)), eq(taskWorkItem.state, "linked")))
        .orderBy(asc(taskWorkItem.createdAt))
    : [];
  const refOf = new Map<string, string>();
  for (const r of refs) if (!refOf.has(r.taskId)) refOf.set(r.taskId, r.reference);

  return rows.map(({ task: t, ownerName, viaHooks }) => {
    const last = t.evidence.map((id) => kindOf.get(id)).filter((k) => !!k).sort((a, b) => b.seq - a.seq)[0];
    return {
      workItem: refOf.get(t.id) ?? null,
      id: t.id,
      key: t.key,
      teamId: t.teamId,
      title: t.title,
      description: t.description,
      status: t.status,
      statusSource: t.statusSource,
      locked: t.fieldLocks.status === true,
      type: t.type,
      origin: t.origin,
      ownerId: t.ownerId,
      ownerName,
      priority: t.priority,
      dueDate: t.dueDate,
      repo: t.repo,
      branch: t.branches.at(-1) ?? null,
      harnesses: t.harnesses,
      viaHooks,
      flags: t.flags,
      chip: last ? (CHIP[last.kind] ?? null) : null,
      hasSuggestion: !!t.suggestion,
      tokens: t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens,
      inputTokens: t.inputTokens,
      outputTokens: t.outputTokens,
      prompts: t.prompts,
      toolCalls: t.toolCalls,
      cost: t.reconciledCost ?? t.estimatedCost,
      costState: t.costState,
      visibility: t.visibility,
      criteria: { done: t.acceptanceCriteria.filter((c) => c.done).length, total: t.acceptanceCriteria.length },
      lastActivityAt: t.lastActivityAt.toISOString(),
    };
  });
}

export function groupByStatus(tasks: BoardTask[]): Record<TaskStatus, BoardTask[]> {
  const out = Object.fromEntries(TASK_STATUSES.map((s) => [s, [] as BoardTask[]])) as Record<TaskStatus, BoardTask[]>;
  for (const t of tasks) out[t.status].push(t);
  return out;
}

/** Values for the board's filter chips, from what the team's tasks actually contain. */
export async function filterOptions(v: Viewer, teamId: string) {
  const rows = await db
    .select({ ownerId: task.ownerId, ownerName: user.name, repo: task.repo })
    .from(task)
    .leftJoin(user, eq(user.id, task.ownerId))
    .where(and(visibleTasks(v), eq(task.teamId, teamId), isNull(task.archivedAt)));
  const assignees = new Map<string, string>();
  const repos = new Set<string>();
  for (const r of rows) {
    if (r.ownerId && r.ownerName) assignees.set(r.ownerId, r.ownerName);
    if (r.repo) repos.add(r.repo);
  }
  return {
    assignees: [...assignees].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    repos: [...repos].sort(),
  };
}

export type TaskDetail = NonNullable<Awaited<ReturnType<typeof getTaskDetail>>>;

export async function getTaskDetail(v: Viewer, key: string) {
  const [row] = await db
    .select({ task, ownerName: user.name })
    .from(task)
    .leftJoin(user, eq(user.id, task.ownerId))
    .where(and(visibleTasks(v), eq(task.key, key.toUpperCase())));
  if (!row) return null;
  const t = row.task;
  const viewerTeam = v.teams.find((x) => x.id === t.teamId);
  if (!viewerTeam) throw new AccessError("Not your team", 404);

  // Raw prompts appear only at the team's chosen visibility level.
  const level = viewerTeam.promptVisibility;
  const promptsVisible = level === "team" || (level === "owner" && t.ownerId === v.id);

  const [signals, events, turns, contributors, links, byModel, workItems, toolsConnected] = await Promise.all([
    db.select().from(signal).where(eq(signal.taskId, t.id)).orderBy(asc(signal.seq)),
    db
      .select({ event: taskEvent, actorName: user.name })
      .from(taskEvent)
      .leftJoin(user, eq(user.id, taskEvent.actorId))
      .where(eq(taskEvent.taskId, t.id))
      .orderBy(asc(taskEvent.at)),
    db
      .select({ id: turn.id, sequence: turn.sequence, startedAt: turn.startedAt, prompt: turn.promptText, harness: session.harness, userName: user.name })
      .from(turn)
      .innerJoin(session, eq(session.id, turn.sessionId))
      .leftJoin(user, eq(user.id, session.userId))
      .where(eq(turn.taskId, t.id))
      .orderBy(asc(turn.startedAt)),
    db
      .select({ userId: taskContributor.userId, name: user.name, calls: taskContributor.calls, tokens: taskContributor.tokens, cost: taskContributor.estimatedCost })
      .from(taskContributor)
      .innerJoin(user, eq(user.id, taskContributor.userId))
      .where(eq(taskContributor.taskId, t.id))
      .orderBy(desc(taskContributor.estimatedCost)),
    db
      .select({ method: taskLink.method, harness: session.harness, capturedBy: session.capturedBy, sessionId: session.externalSessionId, firstCallAt: session.firstCallAt, lastCallAt: session.lastCallAt, userName: user.name })
      .from(taskLink)
      .innerJoin(session, eq(session.id, taskLink.sessionId))
      .leftJoin(user, eq(user.id, session.userId))
      .where(and(eq(taskLink.taskId, t.id), isNull(taskLink.unlinkedAt)))
      .orderBy(asc(session.firstCallAt)),
    db
      .select({
        model: call.model,
        harness: session.harness,
        subagent: sql<boolean>`${call.agentId} is not null`,
        calls: sql<number>`count(*)::int`,
        tokens: sql<number>`sum(${call.inputTokens} + ${call.outputTokens} + ${call.cacheReadTokens} + ${call.cacheWriteTokens})::float8`,
        cost: sql<number>`sum(${call.estimatedCost})::float8`,
      })
      .from(call)
      .leftJoin(session, eq(session.id, call.sessionId))
      .where(eq(call.taskId, t.id))
      .groupBy(call.model, session.harness, sql`${call.agentId} is not null`)
      .orderBy(desc(sql`sum(${call.estimatedCost})`)),
    taskWorkItems(t.id),
    db.$count(pmsConnection, eq(pmsConnection.orgId, v.orgId)).then((n) => n > 0),
  ]);

  if (promptsVisible && turns.some((x) => x.prompt)) {
    // Every view of raw prompts is written to the audit log.
    await db.insert(auditLog).values({ orgId: v.orgId, actorId: v.id, action: "prompt.view", target: t.key });
  }

  const evidence = new Set(t.evidence);
  return {
    id: t.id,
    key: t.key,
    teamId: t.teamId,
    title: t.title,
    description: t.description,
    status: t.status,
    statusSource: t.statusSource,
    locks: t.fieldLocks,
    suggestion: t.suggestion,
    flags: t.flags,
    type: t.type,
    origin: t.origin,
    ownerId: t.ownerId,
    ownerName: row.ownerName,
    priority: t.priority,
    dueDate: t.dueDate,
    labels: t.labels,
    acceptanceCriteria: t.acceptanceCriteria,
    repo: t.repo,
    branches: t.branches,
    visibility: t.visibility,
    tokens: {
      input: t.inputTokens, output: t.outputTokens, cacheRead: t.cacheReadTokens, cacheWrite: t.cacheWriteTokens,
      total: t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens,
    },
    cost: t.reconciledCost ?? t.estimatedCost,
    costState: t.costState,
    lastActivityAt: t.lastActivityAt.toISOString(),
    createdAt: t.createdAt.toISOString(),
    promptsVisible,
    promptVisibility: level,
    signals: signals.map((s) => ({
      id: s.id, kind: s.kind, outcome: s.outcome, partial: s.partial, at: s.at.toISOString(),
      command: (s.details.command as string | undefined) ?? null,
      url: (s.details.url as string | undefined) ?? null,
      sha: (s.details.sha as string | undefined) ?? null,
      files: (s.details.files as string[] | undefined) ?? [],
      isEvidence: evidence.has(s.id),
    })),
    events: events.map(({ event: e, actorName }) => ({
      id: e.id, kind: e.kind, field: e.field, from: e.from, to: e.to, source: e.source, actorName, at: e.at.toISOString(),
    })),
    turns: turns.map((x) => ({
      id: x.id, sequence: x.sequence, at: x.startedAt.toISOString(), harness: x.harness, userName: x.userName,
      prompt: promptsVisible ? x.prompt : null,
    })),
    contributors,
    sessions: links.map((l) => ({ ...l, firstCallAt: l.firstCallAt.toISOString(), lastCallAt: l.lastCallAt.toISOString() })),
    costBreakdown: byModel,
    /** Work items in Jira, monday.com or GitHub: linked ones and suggestions waiting for a click. */
    workItems,
    toolsConnected,
  };
}

// -- work items (spec/pms-integration.md § Correcting associations, § Dashboard) -------------------

export type TaskWorkItem = Awaited<ReturnType<typeof taskWorkItems>>[number];

/** A task's associations: linked work items and suggestions, each with how it was made. */
async function taskWorkItems(taskId: string) {
  const rows = await db
    .select({ link: taskWorkItem, item: workItem, tool: pmsConnection.tool, container: pmsContainer.name, linkedByName: user.name })
    .from(taskWorkItem)
    .innerJoin(workItem, eq(workItem.id, taskWorkItem.workItemId))
    .innerJoin(pmsConnection, eq(pmsConnection.id, workItem.connectionId))
    .innerJoin(pmsContainer, eq(pmsContainer.id, workItem.containerId))
    .leftJoin(user, eq(user.id, taskWorkItem.linkedBy))
    .where(and(eq(taskWorkItem.taskId, taskId), inArray(taskWorkItem.state, ["linked", "suggested"])))
    .orderBy(asc(taskWorkItem.state), asc(taskWorkItem.createdAt));
  return rows.map(({ link, item, tool, container, linkedByName }) => ({
    workItemId: item.id,
    reference: item.reference,
    title: item.title,
    url: item.url,
    statusLabel: item.statusLabel,
    deleted: item.deletedAt !== null,
    tool,
    container,
    state: link.state as "linked" | "suggested",
    method: link.method,
    confidence: link.confidence,
    linkedByName,
    createdAt: link.createdAt.toISOString(),
    how: explain(link.method, link.evidence, link.confidence, linkedByName, link.state === "suggested"),
  }));
}

/** How a link or suggestion came about, in a sentence: "Linked automatically: PAY-142 in branch pay-142-retry-uploads". */
export function explain(method: AssociationMethod, e: AssociationEvidence, confidence: number | null, linkedByName: string | null, suggested: boolean): string {
  const where = e.foundIn === "branch" ? `in branch ${e.source}` : e.foundIn === "commit" ? `in commit ${String(e.source ?? "").slice(0, 7)}` : e.foundIn === "pr_title" || e.foundIn === "pr_body" ? "in a pull request" : e.foundIn === "prompt" ? "in a prompt" : null;
  if (method === "manual" || method === "create") return `Linked by ${linkedByName ?? "someone"}`;
  if (method === "push") return "Created by Ambiently for this task";
  if (method === "suggestion") return `${suggested ? "Suggested" : "Linked"}: its title is close to this task${confidence !== null ? ` (${Math.round(confidence * 100)}%)` : ""}`;
  const ref = e.reference ?? "";
  if (suggested) return `Suggested: ${ref} ${where ?? "mentioned"}`.trim();
  return linkedByName ? `Linked by ${linkedByName}` : `Linked automatically: ${ref}${where ? ` ${where}` : ""}`;
}

/** People who can own tasks in a team, for the assignee pickers. */
export async function teamMembers(v: Viewer, teamId: string) {
  if (!v.teams.some((t) => t.id === teamId)) return [];
  return db
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(and(eq(user.orgId, v.orgId), isNull(user.disabledAt), sql`${user.id} in (select user_id from membership where team_id = ${teamId})`))
    .orderBy(asc(user.name));
}

/**
 * What the viewer's own agents have been sending lately, for the Setup page: each harness release seen
 * in the last 30 days, and how many OpenCode requests in the last 7 went over Chat Completions, where
 * OpenCode sends no cache hints and the same work costs several times more (spec § Harness integrations).
 */
export async function myAgentHealth(v: Viewer) {
  const since = (days: number) => new Date(Date.now() - days * 86_400_000);
  const [versions, [chat]] = await Promise.all([
    db
      .select({ harness: session.harness, version: session.harnessVersion, lastAt: sql<string>`max(${session.lastCallAt})` })
      .from(session)
      .where(and(eq(session.userId, v.id), gte(session.lastCallAt, since(30)), sql`${session.harnessVersion} is not null`))
      .groupBy(session.harness, session.harnessVersion)
      .orderBy(desc(sql`max(${session.lastCallAt})`)),
    db
      .select({ calls: sql<number>`count(*)::int` })
      .from(call)
      .innerJoin(session, eq(session.id, call.sessionId))
      .where(and(eq(call.userId, v.id), eq(session.harness, "opencode"), sql`${call.route} like '%/chat/completions'`, gte(call.startedAt, since(7)))),
  ]);
  return { versions: versions.map((x) => ({ ...x, version: x.version! })), openCodeChatCalls: chat?.calls ?? 0 };
}
