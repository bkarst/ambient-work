// The association step (spec/pms-integration.md § How an association gets made): a separate
// sweep, after a task's work has settled and outside `processCall`'s transaction, that looks for
// evidence joining the task to work items and either links or suggests. It reads references from
// the task's branches, commit messages, pull requests and prompts, confirms each with the tool,
// and only a reference in a branch, commit or pull request links on its own. It never changes the
// task: nothing it writes touches a task's fields.
import {
  auditLog, org, pmsConnection, pmsContainer, projectContainer, signal, task, taskWorkItem, teamRepo, turn, workItem,
  type AssociationEvidence, type AssociationMethod, type Db, type Tx,
} from "@ambiently/db";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray, sql } from "drizzle-orm";
import type { ModelConfig } from "../config";
import { metrics } from "../metrics";
import { chatCompletion } from "../model";
import { redact } from "../redact";
import { ASSOCIATION_DEBOUNCE_MS } from "../engine";
import { repoMatches } from "../repos";
import { isDefaultBranch } from "../status";
import type { Adapter, ContainerRef, WorkItemRef } from "./adapter";
import { propose, type Proposal } from "./associations";
import { callTool, containerRefs, liveConnections, type ConnectionRow, type ContainerRow } from "./connections";
import { upsertWorkItem } from "./events";
import { commitMessageIn, githubIssuesIn, jiraKeysIn, mondayIdsIn, pullRequestTextIn, type Reference } from "./references";
import type { IntegrationDeps } from "./deps";
import { adapterFor } from "./registry";

/** Explicit references in this many tasks of a repository, all into one container and none elsewhere in the window, tie the two (proposal). */
export const TIE_MIN_LINKS = 3;
export const TIE_WINDOW_DAYS = 30;
/** Title candidates come from items updated this long before the task started. */
const CANDIDATE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 30;
/** How long a sweep holds a task. Longer than the engine's debounce, so new work during the step lands before the claim. */
const CLAIM_MS = Math.max(5 * 60_000, ASSOCIATION_DEBOUNCE_MS + 60_000);
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A work item Ambiently already holds, refreshed by the tool's webhooks or polling this recently,
 * counts as confirmed: another task naming it links without asking the tool again (proposal).
 */
const KNOWN_FRESH_MS = DAY_MS;
/** A reference the tool said is no work item is not asked about again for this long, per process. */
const MISSING_MS = 60 * 60_000;
/** Without a tool's own pacing, a container's open items are listed afresh after this long. */
const OPEN_ITEMS_MS = 5 * 60_000;
/** Bounds on the per-process memories below; past them, a memory starts over. */
const MEMORY_LIMIT = 20_000;

/**
 * What the step remembers between runs, per process, so that a busy task, looked at again after
 * each burst of work, does not cost the tool a call each time: references the tool said do not
 * exist, each container's open items, and the summary each task's title candidates were last
 * weighed against (they are weighed once per summary, spec § How an association gets made).
 */
const missing = new Map<string, number>();
const openItems = new Map<string, { at: number; since: number; items: WorkItemRef[] }>();
const weighed = new Map<string, string>();

/** Tests: forget what the step remembers. */
export function resetAssociationMemory(): void {
  missing.clear();
  openItems.clear();
  weighed.clear();
}

function remember<K, V>(m: Map<K, V>, k: K, v: V): void {
  if (m.size >= MEMORY_LIMIT) m.clear();
  m.set(k, v);
}

type TaskRow = typeof task.$inferSelect;

/** A piece of the task's text that may hold a reference, and how much it proves. */
interface Evidence {
  text: string;
  foundIn: "branch" | "commit" | "pr_title" | "pr_body" | "prompt";
  source: string;
  strong: boolean;
}

/** One reference and the evidence it was read from. */
interface Found {
  ref: Reference;
  evidence: Evidence;
}

export interface AssociateResult {
  linked: number;
  suggested: number;
}

/** Runs the step over every task whose due time has passed. Run on a short interval by the worker. */
export async function sweepAssociations(db: Db, deps: IntegrationDeps, now = new Date(), limit = 20): Promise<AssociateResult> {
  const result: AssociateResult = { linked: 0, suggested: 0 };
  const connectedOrgs = (await db.selectDistinct({ orgId: pmsConnection.orgId }).from(pmsConnection)).map((r) => r.orgId);
  // An org with nothing connected has nothing to link to: its due times are cleared rather than scanned every sweep.
  await db
    .update(task)
    .set({ associationDueAt: null })
    .where(and(isNotNull(task.associationDueAt), connectedOrgs.length ? notInArray(task.orgId, connectedOrgs) : sql`true`));
  if (!connectedOrgs.length) return result;
  const due = await db
    .select({ id: task.id })
    .from(task)
    .innerJoin(org, eq(org.id, task.orgId))
    .where(and(isNotNull(task.associationDueAt), lte(task.associationDueAt, now), isNull(task.archivedAt), eq(org.killSwitch, false), inArray(task.orgId, connectedOrgs)))
    .orderBy(asc(task.associationDueAt))
    .limit(limit);
  for (const { id } of due) {
    const [claimed] = await db
      .update(task)
      .set({ associationDueAt: new Date(now.getTime() + CLAIM_MS) })
      .where(and(eq(task.id, id), isNotNull(task.associationDueAt), lte(task.associationDueAt, now)))
      .returning({ claim: task.associationDueAt });
    if (!claimed?.claim) continue;
    try {
      const r = await associateTask(db, deps, id, now);
      result.linked += r.linked;
      result.suggested += r.suggested;
      // Cleared only if it still holds the claim: new work during the step moved it (engine.ts), and the step looks again.
      await db.update(task).set({ associationDueAt: null }).where(and(eq(task.id, id), eq(task.associationDueAt, claimed.claim)));
    } catch (err) {
      console.error(`[integrations] associating ${id}:`, err instanceof Error ? err.message : err);
      await db.update(task).set({ associationDueAt: new Date(now.getTime() + CLAIM_MS) }).where(eq(task.id, id));
    }
  }
  return result;
}

/** The evidence a task carries, strongest first. Prompts are masked before anything reads them. */
async function gatherEvidence(db: Db, t: TaskRow): Promise<Evidence[]> {
  const out: Evidence[] = [];
  for (const b of t.branches) if (!isDefaultBranch(b)) out.push({ text: b, foundIn: "branch", source: b, strong: true });
  const signals = await db
    .select({ kind: signal.kind, details: signal.details })
    .from(signal)
    .where(and(eq(signal.taskId, t.id), inArray(signal.kind, ["commit", "pr_opened"]), eq(signal.outcome, "success")))
    .orderBy(asc(signal.seq));
  for (const s of signals) {
    const command = typeof s.details.command === "string" ? s.details.command : "";
    if (s.kind === "commit") {
      const message = commitMessageIn(command);
      if (message) out.push({ text: message, foundIn: "commit", source: String(s.details.sha ?? ""), strong: true });
    } else {
      const { title, body } = pullRequestTextIn(command);
      const source = String(s.details.url ?? s.details.number ?? "");
      if (title) out.push({ text: title, foundIn: "pr_title", source, strong: true });
      if (body) out.push({ text: body, foundIn: "pr_body", source, strong: true });
    }
  }
  const prompts = await db.select({ id: turn.id, prompt: turn.promptText }).from(turn).where(eq(turn.taskId, t.id)).orderBy(asc(turn.sequence));
  for (const p of prompts) if (p.prompt) out.push({ text: redact(p.prompt), foundIn: "prompt", source: p.id, strong: false });
  return out;
}

/** The active ties of the task's repository: container ids. */
async function tiedContainers(db: Db, t: TaskRow): Promise<Set<string>> {
  if (!t.repo) return new Set();
  const rows = await db
    .select({ containerId: projectContainer.containerId })
    .from(projectContainer)
    .where(and(eq(projectContainer.orgId, t.orgId), eq(projectContainer.state, "active"), repoMatches(projectContainer.repo, t.repo)));
  return new Set(rows.map((r) => r.containerId));
}

/** Whether a GitHub repository container is the task's own repository. */
const sameRepo = (container: string, repo: string | null) => !!repo && (container === repo || container.endsWith(`/${repo}`) || repo.endsWith(`/${container}`));

/** One task, end to end. */
export async function associateTask(db: Db, deps: IntegrationDeps, taskId: string, now = new Date()): Promise<AssociateResult> {
  const result: AssociateResult = { linked: 0, suggested: 0 };
  const [t] = await db.select().from(task).where(eq(task.id, taskId));
  if (!t || t.archivedAt) return result;
  const connections = await liveConnections(db, t.orgId);
  if (!connections.length) return result;
  const containersOf = new Map<string, ContainerRow[]>();
  for (const c of connections) containersOf.set(c.id, await db.select().from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.state, "ok"))));
  const jiraKeys = new Set(connections.filter((c) => c.tool === "jira").flatMap((c) => containersOf.get(c.id)!.map((k) => k.key?.toUpperCase()).filter((k): k is string => !!k)));
  const hasMonday = connections.some((c) => c.tool === "monday");
  const hasGithub = connections.some((c) => c.tool === "github");
  const tied = await tiedContainers(db, t);

  // 1. References, read from the task's own text.
  const evidence = await gatherEvidence(db, t);
  const found: Found[] = [];
  for (const e of evidence) {
    for (const ref of jiraKeysIn(e.text, jiraKeys)) found.push({ ref, evidence: e });
    if (hasMonday) for (const ref of mondayIdsIn(e.text)) found.push({ ref, evidence: e });
    if (hasGithub) for (const ref of githubIssuesIn(e.text)) found.push({ ref, evidence: e });
  }
  // The strongest evidence for each reference wins; what it links to is confirmed with the tool.
  const byRef = new Map<string, Found>();
  for (const f of found) {
    const key = `${f.ref.kind}:${f.ref.reference}`;
    const prev = byRef.get(key);
    if (!prev || (f.evidence.strong && !prev.evidence.strong)) byRef.set(key, f);
  }
  for (const c of connections) {
    const containers = containersOf.get(c.id)!;
    if (!containers.length) continue;
    let refs = [...byRef.values()].filter((f) => f.ref.kind === c.tool);
    if (!refs.length) continue;
    // Only what is new is asked about. A pair already decided stays as it is (propose), so its
    // reference is skipped; a work item already held and recently refreshed links from what is held;
    // a reference the tool lately said is nothing is not asked about again.
    const upper = (r: string) => r.toUpperCase();
    const known = await db
      .select({ id: workItem.id, reference: workItem.reference, containerId: workItem.containerId, lastCheckedAt: workItem.lastCheckedAt, decided: taskWorkItem.id })
      .from(workItem)
      .leftJoin(taskWorkItem, and(eq(taskWorkItem.workItemId, workItem.id), eq(taskWorkItem.taskId, t.id)))
      .where(and(eq(workItem.connectionId, c.id), isNull(workItem.deletedAt), inArray(sql`upper(${workItem.reference})`, refs.map((f) => upper(f.ref.reference)))));
    const held = new Map(known.map((w) => [upper(w.reference), w]));
    const fresh: { f: Found; w: (typeof known)[number] }[] = [];
    refs = refs.filter((f) => {
      const w = held.get(upper(f.ref.reference));
      if (w?.decided) return false;
      if (w && w.lastCheckedAt && now.getTime() - w.lastCheckedAt.getTime() < KNOWN_FRESH_MS && containers.some((k) => k.id === w.containerId)) {
        fresh.push({ f, w });
        return false;
      }
      return (missing.get(`${c.id}:${upper(f.ref.reference)}`) ?? 0) <= now.getTime();
    });
    for (const { f, w } of fresh) {
      const outcome = await db.transaction((tx) => propose(tx, proposalFor(t.id, w.id, f, linkState(c, f, tied.has(w.containerId))), now));
      if (outcome === "linked") result.linked++;
      else if (outcome === "suggested") result.suggested++;
    }
    if (!refs.length) continue;
    let items: WorkItemRef[];
    let adapter: Adapter;
    try {
      adapter = await adapterFor(db, c, deps);
      const scope = c.tool === "github"
        ? containers.filter((k) => refs.some((f) => (f.ref.scope ? f.ref.scope === k.externalId : sameRepo(k.externalId, t.repo))))
        : containers;
      if (!scope.length) continue;
      items = await callTool(db, c, () => adapter.fetchWorkItems(refs.map((f) => f.ref.reference), containerRefs(scope)));
    } catch (err) {
      console.error(`[integrations] ${c.tool} ${c.name} while confirming references:`, err instanceof Error ? err.message : err);
      continue;
    }
    const answered = new Set(items.map((i) => upper(i.reference)));
    for (const f of refs) if (!answered.has(upper(f.ref.reference))) remember(missing, `${c.id}:${upper(f.ref.reference)}`, now.getTime() + MISSING_MS);
    for (const item of items) {
      const f = refs.find((x) => x.ref.reference.toUpperCase() === item.reference.toUpperCase());
      const k = containers.find((x) => x.externalId === item.containerExternalId);
      if (!f || !k) continue;
      const state = linkState(c, f, tied.has(k.id));
      const outcome = await db.transaction(async (tx) => {
        const workItemId = await upsertWorkItem(tx, c, k.id, item, now);
        return propose(tx, proposalFor(t.id, workItemId, f, state), now);
      });
      if (outcome === "linked") result.linked++;
      else if (outcome === "suggested") result.suggested++;
    }
  }

  // 2. Title candidates, from tied containers only, when nothing explicit linked the task: once per summary.
  const summary = `${t.lastSummarizedAt?.getTime() ?? 0}:${t.title}`;
  if (deps.model && tied.size && weighed.get(t.id) !== summary && !(await hasLink(db, t.id))) {
    const [o] = await db.select({ killSwitch: org.killSwitch, model: org.summarizerModel }).from(org).where(eq(org.id, t.orgId));
    if (o && !o.killSwitch) {
      const candidates: { c: ConnectionRow; k: ContainerRow; item: WorkItemRef }[] = [];
      const since = t.createdAt.getTime() - CANDIDATE_WINDOW_MS;
      let listed = true;
      for (const c of connections) {
        for (const k of containersOf.get(c.id)!.filter((x) => tied.has(x.id))) {
          try {
            const adapter = await adapterFor(db, c, deps);
            // A listing made lately, reaching back at least as far, serves this task too. Each reaches
            // back far enough for any task begun in the last day, so tasks taken in any order share it.
            const kept = openItems.get(k.id);
            const reuse = kept && kept.since <= since && now.getTime() - kept.at < (adapter.pacing?.().openItemsMs ?? OPEN_ITEMS_MS);
            let open: WorkItemRef[];
            if (reuse) open = kept.items;
            else {
              const reach = Math.min(since, now.getTime() - DAY_MS - CANDIDATE_WINDOW_MS);
              open = await callTool(db, c, () => adapter.openWorkItems({ ...containerRefs([k])[0] }, new Date(reach)));
              remember(openItems, k.id, { at: now.getTime(), since: reach, items: open });
            }
            for (const item of open) if (!item.updatedAt || item.updatedAt.getTime() >= since) candidates.push({ c, k, item });
          } catch (err) {
            listed = false;
            console.error(`[integrations] ${c.tool} ${c.name} while listing open items:`, err instanceof Error ? err.message : err);
          }
        }
      }
      if (listed) remember(weighed, t.id, summary);
      const pick = candidates.length ? await closestTitle(deps.model, o.model || deps.model.model, t, candidates.slice(0, MAX_CANDIDATES).map((x) => x.item)) : null;
      if (pick) {
        const chosen = candidates[pick.index];
        const outcome = await db.transaction(async (tx) => {
          const workItemId = await upsertWorkItem(tx, chosen.c, chosen.k.id, chosen.item, now);
          return propose(tx, { taskId: t.id, workItemId, method: "suggestion", state: "suggested", confidence: pick.confidence, evidence: { score: pick.confidence, foundIn: "title" } }, now);
        });
        if (outcome === "suggested") result.suggested++;
      }
    }
  }

  // 3. What the explicit links say about the repository's ties.
  if (result.linked) await learnTies(db, t, now);
  return result;
}

/** Whether a reference links on its own or only suggests (spec: Tying a repository, What a tie does). */
function linkState(c: ConnectionRow, f: Found, tied: boolean): "linked" | "suggested" {
  if (!f.evidence.strong) return "suggested";
  if (c.tool === "jira") return "linked";
  if (c.tool === "monday") return tied ? "linked" : "suggested";
  // GitHub: a bare mention is a suggestion; closing references and linked branches (github-links.ts) are what link.
  return "suggested";
}

function proposalFor(taskId: string, workItemId: string, f: Found, state: "linked" | "suggested"): Proposal {
  const method: AssociationMethod = f.evidence.foundIn === "branch" ? "branch" : f.evidence.foundIn === "commit" ? "commit" : f.evidence.foundIn === "prompt" ? "prompt" : "pr";
  const evidence: AssociationEvidence = { reference: f.ref.reference, foundIn: f.evidence.foundIn, source: f.evidence.source };
  return { taskId, workItemId, method, state, confidence: state === "linked" ? 1 : 0.5, evidence };
}

async function hasLink(db: Db, taskId: string): Promise<boolean> {
  const [row] = await db.select({ id: taskWorkItem.id }).from(taskWorkItem).where(and(eq(taskWorkItem.taskId, taskId), eq(taskWorkItem.state, "linked"))).limit(1);
  return !!row;
}

const SYSTEM = [
  "You match a coding task to the work item it implements, if any, from a list of work item titles.",
  "Pick an item only when it is clearly the same piece of work, not merely related.",
  'Reply with JSON only: {"match": <item number or null>, "confidence": <0 to 1>}.',
].join(" ");

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Asks the product's model which candidate, if any, is the task. Overhead, under the system key, tagged `associate`. */
async function closestTitle(cfg: ModelConfig, model: string, t: TaskRow, candidates: WorkItemRef[]): Promise<{ index: number; confidence: number } | null> {
  const digest = redact([
    `Task: ${t.title}`,
    `Description: ${cut(t.description || "(none)", 400)}`,
    `Repository: ${t.repo ?? "unknown"}; branch: ${t.branches.at(-1) ?? "unknown"}`,
    "",
    "Work items:",
    ...candidates.map((c, i) => `${i + 1}. ${cut(c.title, 200)}`),
  ].join("\n"));
  try {
    const reply = await chatCompletion(cfg, { model, system: SYSTEM, user: digest, maxTokens: 40, purpose: "associate", timeoutMs: 10_000 });
    const match = /"match"\s*:\s*(\d+|null)/.exec(reply.text);
    const confidence = /"confidence"\s*:\s*([\d.]+)/.exec(reply.text);
    const index = match && match[1] !== "null" ? Number(match[1]) - 1 : -1;
    if (index < 0 || index >= candidates.length) {
      metrics.associateModel.inc(1, { outcome: match ? "none" : "invalid" });
      return null;
    }
    metrics.associateModel.inc(1, { outcome: "match" });
    return { index, confidence: Math.min(1, Math.max(0, Number(confidence?.[1] ?? 0.5))) };
  } catch (err) {
    metrics.associateModel.inc(1, { outcome: "error" });
    console.error("[integrations] title candidates:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Ties learned from references (spec: How ties get made, 1). When the explicit links of a
 * repository's recent tasks all point into one container, the repository is tied to it; when they
 * split, each container is proposed to the team's admins instead.
 */
export async function learnTies(db: Db, t: TaskRow, now = new Date()): Promise<void> {
  if (!t.repo) return;
  const [mapped] = await db.select({ repo: teamRepo.repo }).from(teamRepo).where(and(eq(teamRepo.orgId, t.orgId), repoMatches(teamRepo.repo, t.repo)));
  if (!mapped) return;
  const since = new Date(now.getTime() - TIE_WINDOW_DAYS * DAY_MS);
  const counts = await db
    .select({ containerId: workItem.containerId, tasks: sql<number>`count(distinct ${taskWorkItem.taskId})::int` })
    .from(taskWorkItem)
    .innerJoin(task, eq(task.id, taskWorkItem.taskId))
    .innerJoin(workItem, eq(workItem.id, taskWorkItem.workItemId))
    .where(and(eq(taskWorkItem.orgId, t.orgId), eq(taskWorkItem.state, "linked"), inArray(taskWorkItem.method, ["branch", "commit", "pr"]), gte(taskWorkItem.createdAt, since), repoMatches(task.repo, t.repo)))
    .groupBy(workItem.containerId);
  if (!counts.length) return;
  const existing = await db.select().from(projectContainer).where(and(eq(projectContainer.orgId, t.orgId), eq(projectContainer.repo, mapped.repo)));
  const known = new Set(existing.map((e) => e.containerId));
  await db.transaction(async (tx) => {
    if (counts.length === 1 && counts[0].tasks >= TIE_MIN_LINKS) {
      const { containerId } = counts[0];
      if (known.has(containerId)) {
        // A proposal that the evidence has since settled becomes the tie.
        await tx.update(projectContainer).set({ state: "active", source: "inferred" }).where(and(eq(projectContainer.orgId, t.orgId), eq(projectContainer.repo, mapped.repo), eq(projectContainer.containerId, containerId), eq(projectContainer.state, "proposed")));
        return;
      }
      await tx.insert(projectContainer).values({ orgId: t.orgId, repo: mapped.repo, containerId, source: "inferred", state: "active", createdAt: now }).onConflictDoNothing();
      const [k] = await tx.select({ name: pmsContainer.name, key: pmsContainer.key }).from(pmsContainer).where(eq(pmsContainer.id, containerId));
      await tx.insert(auditLog).values({ orgId: t.orgId, action: "tie.inferred", target: mapped.repo, details: { containerId, container: k?.key ?? k?.name, tasks: counts[0].tasks }, at: now });
      return;
    }
    if (counts.length > 1) {
      for (const c of counts) {
        if (known.has(c.containerId)) continue;
        await tx.insert(projectContainer).values({ orgId: t.orgId, repo: mapped.repo, containerId: c.containerId, source: "inferred", state: "proposed", createdAt: now }).onConflictDoNothing();
      }
    }
  });
}

/** The containers tied to a repository, for the dashboard and push mode. */
export async function tiesFor(db: Tx, orgId: string, repo: string) {
  return db
    .select({ id: projectContainer.id, containerId: projectContainer.containerId, source: projectContainer.source, state: projectContainer.state, pushTarget: projectContainer.pushTarget, name: pmsContainer.name, key: pmsContainer.key })
    .from(projectContainer)
    .innerJoin(pmsContainer, eq(pmsContainer.id, projectContainer.containerId))
    .where(and(eq(projectContainer.orgId, orgId), repoMatches(projectContainer.repo, repo)))
    .orderBy(desc(projectContainer.state), asc(pmsContainer.name));
}

export type { ContainerRef };
