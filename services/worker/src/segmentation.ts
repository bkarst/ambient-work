// Task segmentation (spec § Task detection and summarization): which task a new turn belongs to.
// Cheap signals decide: an explicit task key, the same branch, a short gap, or a recent open task
// on the same repository and branch. Runs inside the transaction that processes the call.
import { session, task, taskEvent, taskLink, teamRepo, type LinkMethod, type Tx } from "@ambient/db";
import { and, desc, eq, gte, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { isDefaultBranch } from "./status";
import { allocateTaskKey } from "./tasks";
import { fallbackTitle } from "./turns";

/** Segmentation thresholds. Org-configurable defaults in the spec; constants until that setting exists. */
export const CONTINUE_GAP_MS = 30 * 60 * 1000;
export const RESUME_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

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
export async function assignTask(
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
