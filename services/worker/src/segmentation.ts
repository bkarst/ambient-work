// Task segmentation (spec § Task detection and summarization): which task a new turn belongs to.
// Cheap signals decide: an explicit task key, the same branch, a short gap, or a recent open task
// on the same repository and branch. Runs inside the transaction that processes the call.
import { membership, pmsConnection, pmsContainer, session, task, taskEvent, taskLink, team, teamRepo, type LinkMethod, type Tx } from "@ambiently/db";
import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { repoMatches } from "./repos";
import { isDefaultBranch } from "./status";
import { allocateTaskKey } from "./tasks";
import type { Verdict } from "./same-task";
import { fallbackTitle } from "./turns";

/** Segmentation thresholds. Org-configurable defaults in the spec; constants until that setting exists. */
export const CONTINUE_GAP_MS = 30 * 60 * 1000;
export const RESUME_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

type SessionRow = typeof session.$inferSelect;
type TaskRow = typeof task.$inferSelect;

const TASK_KEY = /\b([A-Za-z][A-Za-z0-9]{1,9}-\d+)\b/g;

/** Everything shaped like a task key (`PAY-142`) in the text, uppercased. */
export function keysIn(text: string | null | undefined): string[] {
  return text ? [...text.matchAll(TASK_KEY)].map((m) => m[1].toUpperCase()) : [];
}

/**
 * The key prefixes of the org's connected Jira projects. Teams on Jira name branches and commits
 * after issues, and a new board's prefix is the first letters of its repository's name, so a Jira
 * project for the same code often has the same key. A key with one of these prefixes names a work
 * item in Jira: it is evidence for an association and never selects an Ambiently task, whatever
 * task shares the key (spec/pms-integration.md § Today's key matching breaks this rule).
 */
async function foreignPrefixes(tx: Tx, orgId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ key: pmsContainer.key })
    .from(pmsContainer)
    .innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId))
    .where(and(eq(pmsContainer.orgId, orgId), eq(pmsConnection.tool, "jira"), isNotNull(pmsContainer.key)));
  return new Set(rows.map((r) => r.key!.toUpperCase()));
}

/**
 * The Ambiently tasks that `keys` name: existing, unarchived, and outside any connected Jira
 * project's namespace. The same rule decides linking here and the same-task question (same-task.ts),
 * so a Jira key never selects a task and never silences the question either.
 */
export async function namedTasks(tx: Tx, orgId: string, keys: string[]): Promise<TaskRow[]> {
  if (!keys.length) return [];
  const foreign = await foreignPrefixes(tx, orgId);
  const own = keys.filter((k) => !foreign.has(k.slice(0, k.indexOf("-"))));
  if (!own.length) return [];
  return tx.select().from(task).where(and(eq(task.orgId, orgId), inArray(task.key, own), isNull(task.archivedAt)));
}

/** The repository's own name: `acme/payments-api` → `payments-api`. */
const projectName = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1).replace(/\.git$/, "");

/** A key prefix for a new board: PAY for payments-api, as the seed names its boards, then AW, PAY2… until one is free. */
async function freePrefix(tx: Tx, orgId: string, name: string): Promise<string> {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const letters = (words[0] ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const base = letters.slice(0, 3) || "PRJ";
  // Taken: every board's prefix, and every connected Jira project's key, since a prefix equal to a
  // Jira key would make the same key name two tasks (spec/pms-integration.md, the key collision).
  const taken = new Set([
    ...(await tx.select({ p: team.keyPrefix }).from(team).where(eq(team.orgId, orgId))).map((r) => r.p),
    ...(await tx.select({ k: pmsContainer.key }).from(pmsContainer).innerJoin(pmsConnection, eq(pmsConnection.id, pmsContainer.connectionId)).where(and(eq(pmsContainer.orgId, orgId), eq(pmsConnection.tool, "jira")))).map((r) => (r.k ?? "").toUpperCase()),
  ]);
  const initials = words.map((w) => w[0].toUpperCase()).join("");
  const candidates = [base, ...(initials.length > 1 ? [initials] : [])];
  for (let n = 2; candidates.length < 50; n++) candidates.push(`${base}${n}`);
  return candidates.find((c) => !taken.has(c))!;
}

/**
 * The board a task in this repository belongs to. A repository nobody has mapped gets a board of
 * its own, named after the project, with the session's user as its admin: no one has to set the
 * project up by hand. Without a repository the user's default team is all there is.
 */
async function teamForProject(tx: Tx, s: SessionRow): Promise<string | null> {
  if (!s.repo) return s.teamId;
  const [mapped] = await tx.select().from(teamRepo).where(and(eq(teamRepo.orgId, s.orgId), repoMatches(teamRepo.repo, s.repo)));
  if (mapped) {
    // The session learnt the full name of a repository mapped under its bare one: keep the better name.
    if (s.repo.includes("/") && !mapped.repo.includes("/")) await tx.update(teamRepo).set({ repo: s.repo }).where(and(eq(teamRepo.orgId, s.orgId), eq(teamRepo.repo, mapped.repo)));
    return mapped.teamId;
  }
  // Only a known person opens a board. Traffic nobody is tied to yet waits in the Unattributed queue
  // and is given to its person later (attribution.ts), project and all.
  if (!s.userId) return s.teamId;
  const name = projectName(s.repo);
  const [created] = await tx
    .insert(team)
    .values({ orgId: s.orgId, name, keyPrefix: await freePrefix(tx, s.orgId, name) })
    .returning({ id: team.id });
  await tx.insert(teamRepo).values({ orgId: s.orgId, teamId: created.id, repo: s.repo });
  await tx.insert(membership).values({ orgId: s.orgId, userId: s.userId, teamId: created.id, role: "admin" }).onConflictDoNothing();
  return created.id;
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
  const rows = await namedTasks(tx, orgId, candidates.map((c) => c.key));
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

/**
 * Decides which task a new turn belongs to: an existing one, or a new automatic task.
 * @param verdict what the prompt's meaning says about the current task (same-task.ts); null when
 *   nothing could judge it, and branch and timing decide instead
 */
export async function assignTask(
  tx: Tx,
  s: SessionRow,
  prompt: string,
  header: string | undefined,
  at: Date,
  previousCallAt: Date | null,
  verdict: Verdict | null = null,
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
      if (verdict) {
        // The prompt said: it continues the task, or it is a new one and falls through to open it.
        if (verdict === "continue") return current.id;
      } else {
        const sameBranch = !!s.branch && !isDefaultBranch(s.branch) && current.branches.includes(s.branch);
        const recent = !!previousCallAt && at.getTime() - previousCallAt.getTime() < CONTINUE_GAP_MS;
        if (sameBranch || recent) return current.id;
      }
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

  const teamId = await teamForProject(tx, s);
  if (!teamId) return null; // no repository and no team: stays in the Unattributed queue until an admin maps the identity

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
