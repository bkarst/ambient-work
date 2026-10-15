// The shared integration core against the fakes (spec/pms-integration.md § Testing strategy:
// association replay, corrections, ingestion, lifecycle, privacy, model calls). No real tool is
// called; the real adapters come after stage 1 captures their shapes.
import { auditLog, linkBlock, pmsConnection, pmsEvent, projectContainer, task, taskEvent, taskWorkItem, workItem } from "@ambiently/db";
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { NormalizedEvent } from "../src/integrations/adapter";
import { sweepAssociations } from "../src/integrations/associate";
import { linkWorkItem, scheduleLinkWrite, unlinkWorkItem } from "../src/integrations/associations";
import { disconnect, pollConnections, resumeConnection } from "../src/integrations/connections";
import { enqueueEvents, processToolEvents, upsertWorkItem } from "../src/integrations/events";
import { FakeRegistry } from "../src/integrations/fake";
import { sweepLinkWrites, writeLink } from "../src/integrations/links";
import type { DroppedToolEvent, IntegrationDeps } from "../src/integrations/deps";
import { jiraKeyCollision } from "../src/replay/scenarios";
import { bash, ClaudeCodeSim, edit } from "../src/replay/sim";
import { collectDatabase, renderMetrics, reportBudget } from "../src/metrics";
import { sweepRetention } from "../src/retention";
import { connectTool, replay, seededOrg, stubModel, taskByKey, useDatabase } from "./db";

const db = useDatabase();
const PAYMENTS = "/Users/dana/src/payments-api";
const STORE = "/Users/sam/src/storefront";
const PLANTED = `gh${"p_"}A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8`;
/** Sweeps run a little after the sessions, once the debounces have elapsed. */
const later = (minutes = 10) => new Date(Date.now() + minutes * 60_000);

let fakes: FakeRegistry;
let deps: IntegrationDeps;
let notes: DroppedToolEvent[];
beforeEach(() => {
  fakes = new FakeRegistry();
  notes = [];
  deps = { keys: null, fakes, dashboardUrl: "http://dash", setAside: async (n) => void notes.push(n) };
});

async function connectJira(o: { key?: string; externalId?: string; name?: string } = {}) {
  const c = { externalId: o.externalId ?? "10001", key: o.key ?? "PAY", name: o.name ?? "Payments" };
  fakes.get("jira").addContainer(c);
  return connectTool(db, "jira", c);
}
async function connectMonday(o: { externalId?: string; name?: string } = {}) {
  const c = { externalId: o.externalId ?? "4471235", name: o.name ?? "Storefront roadmap", key: undefined };
  fakes.get("monday").addContainer({ ...c, key: null });
  return connectTool(db, "monday", c);
}
async function tie(repo: string, containerId: string) {
  await db.insert(projectContainer).values({ orgId: await seededOrg(db), repo, containerId, source: "admin" });
}
const links = (taskId: string) => db.select().from(taskWorkItem).where(eq(taskWorkItem.taskId, taskId)).orderBy(asc(taskWorkItem.createdAt));
const events = (taskId: string) => db.select().from(taskEvent).where(and(eq(taskEvent.taskId, taskId), eq(taskEvent.field, "work_item"))).orderBy(asc(taskEvent.at), asc(taskEvent.id));
const autoTask = async () => (await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt)))[0];
const snapshot = (t: typeof task.$inferSelect) => ({ title: t.title, status: t.status, teamId: t.teamId, cost: t.estimatedCost, prompts: t.prompts, branches: t.branches });

/** A session on `branch` in the payments repository that edits and tests. */
function payments(sessionId: string, branch: string, user = "user-dana", prompt = "Fix the rounding in receipts and run the billing tests.") {
  const s = new ClaudeCodeSim({ sessionId, litellmUserId: user, litellmTeamId: "team-payments", cwd: PAYMENTS, branch });
  s.prompt(prompt).agent("", [edit("src/billing/receipt.py")]).agent("", [bash("pytest tests/billing -q", "18 passed in 1.30s")]).agent("Done.");
  return s.records;
}

async function deliver(connectionId: string, ev: NormalizedEvent[], now = new Date()) {
  const [c] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, connectionId));
  await db.transaction((tx) => enqueueEvents(tx, c, ev, "webhook", now, `d-${Math.random()}`));
  return processToolEvents(db, deps, now);
}

describe("associations from references", () => {
  it("links a Jira key in the branch to Jira's issue, leaves Ambiently's PAY-1 alone, and writes one link with the totals", async () => {
    await connectJira();
    fakes.get("jira").put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding", statusCategory: "in_progress" });
    await replay(db, jiraKeyCollision());
    const before = snapshot(await autoTask());
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 1, suggested: 0 });
    const t = await autoTask();
    expect(snapshot(t)).toEqual(before);
    expect((await taskByKey(db, "PAY-1")).status).toBe("planned");
    const [link] = await links(t.id);
    expect(link).toMatchObject({ state: "linked", method: "branch", confidence: 1, evidence: { reference: "PAY-1", foundIn: "branch", source: "pay-1-fix-receipt-rounding" } });
    const [w] = await db.select().from(workItem).where(eq(workItem.id, link.workItemId));
    expect(w).toMatchObject({ reference: "PAY-1", title: "Fix receipt rounding", statusCategory: "in_progress" });
    expect((await events(t.id)).map((e) => `${e.kind}:${e.to}:${e.source}`)).toEqual(["link:PAY-1:rule"]);

    // The link in the tool is written on the debounce, once.
    expect(fakes.get("jira").links.size).toBe(0);
    expect(await sweepLinkWrites(db, deps, later(30))).toMatchObject({ written: 1 });
    const written = fakes.get("jira").links.get("10101")!;
    expect(written.url).toBe(`http://dash/work-items/${w.id}`);
    expect(written.text).toMatch(/^1 agent task · \d+K? tokens · \$\d+\.\d\d estimated$/);
    expect(await sweepLinkWrites(db, deps, later(40))).toMatchObject({ written: 0 });
    expect(fakes.get("jira").calls.filter((c) => c.op === "writeLink")).toHaveLength(1);
    // Running the step again changes nothing.
    await db.update(task).set({ associationDueAt: new Date() }).where(eq(task.id, t.id));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 0, suggested: 0 });
  });

  it("only suggests from a key in a prompt", async () => {
    await connectJira();
    fakes.get("jira").put({ externalId: "10007", containerExternalId: "10001", reference: "PAY-7", title: "Webhook retries", statusCategory: "done" });
    await replay(db, payments("5f0c2a9e-aaaa-4c0a-9d6e-000000000101", "retry-uploads", "user-dana", "Do it the way we did PAY-7, with the backoff capped at a minute."));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 0, suggested: 1 });
    const [link] = await links((await autoTask()).id);
    expect(link).toMatchObject({ state: "suggested", method: "prompt", evidence: { reference: "PAY-7", foundIn: "prompt" } });
    expect(await events((await autoTask()).id)).toHaveLength(0);
    expect(fakes.get("jira").links.size).toBe(0);
  });

  it("links a monday.com item id in a pull request title on a tied board, and only suggests one from an untied board", async () => {
    const tied = await connectMonday();
    const other = await connectMonday({ externalId: "9900001", name: "Platform roadmap" });
    await tie("acme/storefront", tied.containerId);
    fakes.get("monday").put({ externalId: "4471235001", containerExternalId: "4471235", title: "Order history pagination" });
    fakes.get("monday").put({ externalId: "9900001777", containerExternalId: "9900001", title: "Platform upgrade" });
    const pr = (sessionId: string, itemId: string) => {
      const s = new ClaudeCodeSim({ sessionId, litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: STORE, branch: `item-${itemId.slice(-3)}` });
      s.prompt("Paginate the order history list and open a PR.")
        .agent("", [bash("git remote -v", "origin\tgit@github.com:acme/storefront.git (fetch)\norigin\tgit@github.com:acme/storefront.git (push)"), edit("src/account/OrderHistory.tsx")])
        .agent("", [bash('git add -A && git commit -m "Paginate order history"', `[item-${itemId.slice(-3)} 7a7a7a7] Paginate order history\n 1 file changed`)])
        .agent("", [bash(`gh pr create --title "Order history pagination (${itemId})" --body "Pages of 20."`, "https://github.com/acme/storefront/pull/482")])
        .agent("Opened.");
      return s.records;
    };
    await replay(db, pr("5f0c2a9e-aaaa-4c0a-9d6e-000000000102", "4471235001"));
    await replay(db, pr("5f0c2a9e-aaaa-4c0a-9d6e-000000000103", "9900001777"));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 1, suggested: 1 });
    const tasks = await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt));
    expect((await links(tasks[0].id))[0]).toMatchObject({ state: "linked", method: "pr", evidence: { reference: "4471235001", foundIn: "pr_title", source: "https://github.com/acme/storefront/pull/482" } });
    expect((await links(tasks[1].id))[0]).toMatchObject({ state: "suggested", method: "pr", evidence: { reference: "9900001777" } });
    // The pull request's number and the commit's SHA matched nothing.
    expect(await db.select().from(workItem)).toHaveLength(2);
  });

  it("suggests a title candidate from a tied project only, through an overhead model call that carries no prompt", async () => {
    const tied = await connectJira({ key: "OPS", externalId: "10002", name: "Operations" });
    await connectJira({ key: "ZZZ", externalId: "10003", name: "Elsewhere" });
    await tie("acme/payments-api", tied.containerId);
    fakes.get("jira").put({ externalId: "10203", containerExternalId: "10002", reference: "OPS-203", title: "Flaky login test", statusCategory: "in_progress" });
    fakes.get("jira").put({ externalId: "10303", containerExternalId: "10003", reference: "ZZZ-303", title: "Flaky login test", statusCategory: "in_progress" });
    const CANARY = "quokka-marmalade-7781";
    await replay(db, payments("5f0c2a9e-aaaa-4c0a-9d6e-000000000104", "fix-flaky-login-test", "user-dana", `The login test is flaky on CI (${CANARY}). Find out why and fix it.`));
    const model = stubModel((body) => (body.messages[0].content.includes("work item") ? '{"match": 1, "confidence": 0.8}' : '{"same_task": true}'));
    expect(await sweepAssociations(db, { ...deps, model: model.cfg }, later())).toEqual({ linked: 0, suggested: 1 });
    const [link] = await links((await autoTask()).id);
    expect(link).toMatchObject({ state: "suggested", method: "suggestion", confidence: 0.8 });
    expect((await db.select().from(workItem).where(eq(workItem.id, link.workItemId)))[0].reference).toBe("OPS-203");
    expect(model.calls.map((c) => c.purpose)).toEqual(["associate"]);
    expect(model.calls[0].user).toContain("1. Flaky login test");
    expect(model.calls[0].user).not.toContain("2. ");
    // The task's title goes to the product's own model, as it does to the summarizer; nothing from the prompt reaches the tool.
    expect(JSON.stringify(fakes.get("jira").calls)).not.toContain(CANARY);

    // With the tie removed, nothing is suggested and the model is not asked.
    await db.delete(projectContainer);
    await db.delete(taskWorkItem);
    await db.update(task).set({ associationDueAt: new Date() });
    expect(await sweepAssociations(db, { ...deps, model: model.cfg }, later())).toEqual({ linked: 0, suggested: 0 });
    expect(model.calls).toHaveLength(1);
  });

  it("learns a tie from three agreeing references, and proposes instead when they split", async () => {
    await connectJira();
    const ops = await connectJira({ key: "OPS", externalId: "10002", name: "Operations" });
    const jira = fakes.get("jira");
    for (const n of [10, 11, 12]) jira.put({ externalId: `101${n}`, containerExternalId: "10001", reference: `PAY-${n}`, title: `Payments work ${n}` });
    jira.put({ externalId: "10205", containerExternalId: "10002", reference: "OPS-5", title: "Ops work 5" });
    for (const n of [10, 11, 12]) await replay(db, payments(`5f0c2a9e-aaaa-4c0a-9d6e-0000000002${n}`, `pay-${n}-work`, n === 11 ? "user-lee" : "user-dana"));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 3, suggested: 0 });
    const ties = await db.select().from(projectContainer);
    expect(ties).toEqual([expect.objectContaining({ repo: "acme/payments-api", source: "inferred", state: "active" })]);
    expect(ties[0].containerId).not.toBe(ops.containerId);
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "tie.inferred")))[0]).toMatchObject({ target: "acme/payments-api", details: { container: "PAY", tasks: 3 } });

    await replay(db, payments("5f0c2a9e-aaaa-4c0a-9d6e-000000000213", "ops-5-work", "user-lee"));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 1, suggested: 0 });
    const after = await db.select().from(projectContainer).orderBy(asc(projectContainer.state));
    expect(after.map((t) => [t.containerId === ops.containerId ? "OPS" : "PAY", t.state])).toEqual([["PAY", "active"], ["OPS", "proposed"]]);
  });
});

describe("changes from the tool", () => {
  it("marks a deleted work item and leaves the task unchanged", async () => {
    const { connectionId } = await connectJira();
    fakes.get("jira").put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding" });
    await replay(db, jiraKeyCollision());
    await sweepAssociations(db, deps, later());
    const before = snapshot(await autoTask());
    expect(await deliver(connectionId, [{ kind: "work_item_deleted", containerExternalId: "10001", externalId: "10101", actor: "person-2" }])).toMatchObject({ handled: 1, failed: 0 });
    const [w] = await db.select().from(workItem);
    expect(w.deletedAt).not.toBeNull();
    expect(snapshot(await autoTask())).toEqual(before);
    expect((await db.select().from(pmsConnection))[0].lastEventAt).not.toBeNull();
  });

  it("masks a poisoned title, replaces its NUL, and handles the events behind it", async () => {
    const { connectionId } = await connectJira();
    const item = (n: number, title: string): NormalizedEvent => ({ kind: "work_item_changed", containerExternalId: "10001", actor: null, changedFields: ["summary"], item: { externalId: `1${n}`, reference: `PAY-${n}`, url: `https://j/browse/PAY-${n}`, title, statusCategory: "open", statusLabel: null, assignees: [], updatedAt: new Date() } });
    const poisoned = item(1, `Rotate ${PLANTED} before\u0000 release`);
    const ordinary = Array.from({ length: 10 }, (_, i) => item(i + 2, `Ordinary ${i + 2}`));
    expect(await deliver(connectionId, [poisoned, ...ordinary])).toMatchObject({ handled: 11, failed: 0, dropped: 0 });
    const items = await db.select().from(workItem).orderBy(asc(workItem.reference));
    expect(items).toHaveLength(11);
    const bad = items.find((w) => w.reference === "PAY-1")!;
    expect(bad.title).not.toContain(PLANTED);
    expect(bad.title).not.toContain("\u0000");
    expect(bad.title).toContain("�");
    expect(await db.select().from(pmsEvent)).toHaveLength(0);
    expect(notes).toEqual([]);
  });

  it("applies a partial change only to the fields it carried, and makes no copy from one", async () => {
    const { connectionId } = await connectMonday();
    const base = { externalId: "4471235001", reference: "4471235001", url: "https://view.monday.com/4471235/pulses/4471235001", statusLabel: null, assignees: [], updatedAt: null };
    // A full copy, Done, as the association step would have fetched it.
    await deliver(connectionId, [{ kind: "work_item_changed", containerExternalId: "4471235", actor: null, changedFields: [], item: { ...base, title: "Order history", statusCategory: "done", statusLabel: "Done", assignees: ["Person 1"] } }]);
    // Then a rename, which carries the new name and nothing else.
    await deliver(connectionId, [{ kind: "work_item_changed", containerExternalId: "4471235", actor: "1000001", changedFields: ["title"], present: ["title"], item: { ...base, title: "Order history, paginated", statusCategory: "open" } }]);
    expect((await db.select().from(workItem))[0]).toMatchObject({ title: "Order history, paginated", statusCategory: "done", statusLabel: "Done", assignees: ["Person 1"] });
    // A partial change to an item Ambiently has no copy of is not enough to make one.
    await deliver(connectionId, [{ kind: "work_item_changed", containerExternalId: "4471235", actor: null, changedFields: ["title"], present: ["title"], item: { ...base, externalId: "4471235999", reference: "4471235999", title: "Unknown", statusCategory: "open" } }]);
    expect(await db.select().from(workItem)).toHaveLength(1);
  });

  it("drops an event that keeps failing after five tries, with a note that holds no content, and goes on with the rest", async () => {
    const { connectionId } = await connectJira();
    const orgId = await seededOrg(db);
    await db.insert(pmsEvent).values({ orgId, connectionId, deliveryId: "bad", kind: "work_item_changed", origin: "webhook", data: { kind: "work_item_changed", containerExternalId: "10001", item: null, title: "secret title" } });
    for (let i = 0; i < 4; i++) expect(await processToolEvents(db, deps)).toMatchObject({ handled: 0, failed: 1, dropped: 0 });
    await db.transaction((tx) => enqueueEvents(tx, { id: connectionId, orgId, tool: "jira" }, [{ kind: "work_item_changed", containerExternalId: "10001", actor: null, changedFields: [], item: { externalId: "19", reference: "PAY-19", url: "https://j/browse/PAY-19", title: "Fine", statusCategory: "open", statusLabel: null, assignees: [], updatedAt: null } }], "webhook", new Date(), "ok-1"));
    expect(await processToolEvents(db, deps)).toMatchObject({ handled: 1, failed: 1, dropped: 1 });
    expect(await db.select().from(pmsEvent)).toHaveLength(0);
    expect(notes).toEqual([expect.objectContaining({ connectionId, tool: "jira", kind: "work_item_changed" })]);
    expect(JSON.stringify(notes)).not.toContain("secret title");
    expect(await db.select().from(workItem)).toHaveLength(1);
  });

  it("stops on a revoked credential and catches up by polling once a working one is back", async () => {
    const { connectionId } = await connectJira();
    const jira = fakes.get("jira");
    jira.put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding" });
    await replay(db, jiraKeyCollision());
    await sweepAssociations(db, deps, later());
    jira.fail("auth");
    expect(await sweepLinkWrites(db, deps, later(30))).toMatchObject({ failed: 1 });
    expect((await db.select().from(pmsConnection))[0]).toMatchObject({ state: "credential_failed" });
    const calls = jira.calls.length;
    await db.update(task).set({ associationDueAt: new Date() });
    await sweepAssociations(db, deps, later());
    await sweepLinkWrites(db, deps, later(40));
    await pollConnections(db, deps);
    expect(jira.calls.length).toBe(calls);

    // A working credential: the dashboard puts the connection back; polling finds what changed meanwhile.
    jira.put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding, renamed", statusCategory: "done", updatedAt: new Date(Date.now() + 1000) });
    await resumeConnection(db, connectionId, later(50));
    expect(await pollConnections(db, deps)).toBe(1);
    expect(await processToolEvents(db, deps)).toMatchObject({ handled: 1 });
    expect((await db.select().from(workItem))[0]).toMatchObject({ title: "Fix receipt rounding, renamed", statusCategory: "done" });
    expect(await sweepLinkWrites(db, deps, later(60))).toMatchObject({ written: 1 });
  });

  it("applies a polled change a moment newer than the webhook's copy without counting it missed, and counts one no webhook brought", async () => {
    const { connectionId } = await connectMonday();
    const [c] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, connectionId));
    const missed = () => Number(/ambient_pms_events_total\{tool="monday",outcome="missed_by_webhook"\} (\d+)/.exec(renderMetrics())?.[1] ?? 0);
    const at = new Date("2026-10-15T11:20:46.952Z");
    const item = (title: string, updatedAt: Date): NormalizedEvent => ({ kind: "work_item_changed", containerExternalId: "4471235", actor: null, changedFields: [], item: { externalId: "4471235001", reference: "4471235001", url: "https://view.monday.com/4471235/pulses/4471235001", title, statusCategory: "open", statusLabel: null, assignees: [], updatedAt } });
    await deliver(connectionId, [item("Order history", at)]);
    const before = missed();
    const poll = async (e: NormalizedEvent) => {
      await db.transaction((tx) => enqueueEvents(tx, c, [e], "poll", new Date()));
      return processToolEvents(db, deps);
    };
    // monday.com's whole-second update time, a moment after the webhook's trigger time: the same change.
    await poll(item("Order history", new Date("2026-10-15T11:20:47Z")));
    expect(missed()).toBe(before);
    // Ten minutes later, and no webhook brought it.
    await poll(item("Order history, paginated", new Date("2026-10-15T11:30:47Z")));
    expect(missed()).toBe(before + 1);
    expect((await db.select().from(workItem))[0].title).toBe("Order history, paginated");
  });

  it("reports connection states as they are now, and a tool's budget only where it is known", async () => {
    const { connectionId } = await connectJira();
    await db.update(pmsConnection).set({ state: "credential_failed" }).where(eq(pmsConnection.id, connectionId));
    await collectDatabase(db);
    expect(renderMetrics()).toContain('ambient_pms_connections{tool="jira",state="credential_failed"} 1');
    // Once the credential works again, the failing state is gone, not left at its last count.
    await db.update(pmsConnection).set({ state: "connected" }).where(eq(pmsConnection.id, connectionId));
    await collectDatabase(db);
    expect(renderMetrics()).not.toContain('state="credential_failed"');
    expect(renderMetrics()).toContain('ambient_pms_connections{tool="jira",state="connected"} 1');
    reportBudget("monday", { remaining: 640, limit: 1000 });
    reportBudget("github", { remaining: null, limit: null });
    expect(renderMetrics()).toContain('ambient_pms_budget_remaining{tool="monday"} 640');
    expect(renderMetrics()).toContain('ambient_pms_budget_limit{tool="monday"} 1000');
    expect(renderMetrics()).not.toContain('tool="github"');
  });

  it("drops deliveries and calls nothing under the kill switch", async () => {
    const { connectionId } = await connectJira();
    const jira = fakes.get("jira");
    jira.put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding" });
    await replay(db, jiraKeyCollision());
    await db.execute("update org set kill_switch = true");
    const calls = jira.calls.length;
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 0, suggested: 0 });
    expect(await deliver(connectionId, [{ kind: "work_item_deleted", containerExternalId: "10001", externalId: "10101", actor: null }])).toMatchObject({ handled: 1 });
    expect(await db.select().from(workItem)).toHaveLength(0);
    expect(await pollConnections(db, deps)).toBe(0);
    expect(jira.calls.length).toBe(calls);
    expect(await links((await autoTask()).id)).toHaveLength(0);
  });

  it("clears tool events never handled once past the org's payload retention", async () => {
    const { connectionId } = await connectJira();
    const orgId = await seededOrg(db);
    await db.insert(pmsEvent).values({ orgId, connectionId, deliveryId: "old", kind: "noop", origin: "poll", data: {}, receivedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) });
    expect((await sweepRetention(db, null)).pmsEvents).toBe(1);
    expect(await db.select().from(pmsEvent)).toHaveLength(0);
  });
});

describe("work that lands while a sweep holds an item", () => {
  it("keeps a link refresh scheduled during the write, and clears one that nothing touched", async () => {
    await connectJira();
    fakes.get("jira").put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding" });
    await replay(db, jiraKeyCollision());
    await sweepAssociations(db, deps, later());
    const [w] = await db.select().from(workItem);
    // The sweep's claim, as sweepLinkWrites sets it.
    const claim = new Date(Date.now() + 10 * 60_000);
    await db.update(workItem).set({ linkDueAt: claim }).where(eq(workItem.id, w.id));
    // A correction during the write schedules a refresh, which takes the earlier time.
    await db.transaction((tx) => scheduleLinkWrite(tx, w.id, new Date()));
    expect(await writeLink(db, deps, w.id, new Date(), claim)).toBe("written");
    const [kept] = await db.select().from(workItem).where(eq(workItem.id, w.id));
    expect(kept.linkDueAt).not.toBeNull();
    expect(kept.linkDueAt!.getTime()).toBeLessThan(claim.getTime());
    // With nothing touched during the write, the claim is all there is, and it goes.
    const claim2 = new Date(Date.now() + 20 * 60_000);
    await db.update(workItem).set({ linkDueAt: claim2 }).where(eq(workItem.id, w.id));
    await writeLink(db, deps, w.id, new Date(), claim2);
    expect((await db.select().from(workItem).where(eq(workItem.id, w.id)))[0].linkDueAt).toBeNull();
  });

  it("moves a task's association due time off the sweep's claim when new work arrives", async () => {
    await connectJira();
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-aaaa-4c0a-9d6e-000000000401", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: PAYMENTS, branch: "pay-1-fix-receipt-rounding" });
    s.prompt("Fix the rounding in receipts and run the billing tests.")
      .agent("", [edit("src/billing/receipt.py")])
      .agent("", [bash("pytest tests/billing -q", "18 passed in 1.30s")])
      .agent("Done.")
      .prompt("Now cover half-cent totals with a test too.")
      .agent("", [edit("tests/billing/test_receipt.py")])
      .agent("Added.");
    const records = s.records;
    expect(records.length).toBeGreaterThan(3);
    await replay(db, records.slice(0, 3));
    const t = await autoTask();
    const claim = new Date(Date.now() + 10 * 60_000);
    await db.update(task).set({ associationDueAt: claim }).where(eq(task.id, t.id));
    await replay(db, records.slice(3));
    const [after] = await db.select({ due: task.associationDueAt }).from(task).where(eq(task.id, t.id));
    expect(after.due!.getTime()).toBeLessThan(claim.getTime());
  });
});

describe("spending the tool's budget", () => {
  /** A session in the storefront repository whose pull request title names `reference`. */
  function storefront(sessionId: string, branch: string, reference: string) {
    const s = new ClaudeCodeSim({ sessionId, litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: STORE, branch });
    s.prompt("Paginate the order history list and open a PR.")
      .agent("", [bash("git remote -v", "origin\tgit@github.com:acme/storefront.git (fetch)\norigin\tgit@github.com:acme/storefront.git (push)"), edit("src/account/OrderHistory.tsx")])
      .agent("", [bash(`gh pr create --title "Order history pagination (${reference})" --body "Pages of 20."`, "https://github.com/acme/storefront/pull/482")])
      .agent("Opened.");
    return s.records;
  }

  it("refreshes a work item's link after new work on its linked task, spaced as the tool asks, without asking about the reference again", async () => {
    await connectJira();
    const jira = fakes.get("jira");
    jira.put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding" });
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-aaaa-4c0a-9d6e-000000000501", litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: PAYMENTS, branch: "pay-1-fix-receipt-rounding" });
    s.prompt("Fix the rounding in receipts and run the billing tests.")
      .agent("", [edit("src/billing/receipt.py")])
      .agent("", [bash("pytest tests/billing -q", "18 passed in 1.30s")])
      .agent("Done.")
      .prompt("Now cover half-cent totals with a test too.")
      .agent("", [edit("tests/billing/test_receipt.py")])
      .agent("Added.");
    const records = s.records;
    await replay(db, records.slice(0, 4));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 1, suggested: 0 });
    // A first write is never held back.
    jira.pacing = { linkRefreshMs: 60 * 60_000, openItemsMs: 15 * 60_000 };
    expect(await sweepLinkWrites(db, deps, later(15))).toMatchObject({ written: 1 });
    const writes = () => jira.calls.filter((c) => c.op === "writeLink").map((c) => (c.body as { totals: { tokens: number } }).totals.tokens);

    // New work on the task: the link is due again, and the step looks at the task again without asking Jira.
    await replay(db, records.slice(4));
    const [w] = await db.select().from(workItem);
    expect(w.linkDueAt).not.toBeNull();
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 0, suggested: 0 });
    expect(jira.calls.filter((c) => c.op === "fetchWorkItems")).toHaveLength(1);
    // The refresh waits out the hour since the first write, then carries the new totals.
    expect(await sweepLinkWrites(db, deps, later(20))).toMatchObject({ written: 0 });
    const [held] = await db.select().from(workItem);
    expect(held.linkDueAt!.getTime()).toBe(held.lastWrittenAt!.getTime() + 60 * 60_000);
    expect(writes()).toHaveLength(1);
    expect(await sweepLinkWrites(db, deps, later(76))).toMatchObject({ written: 1 });
    expect(writes()[1]).toBeGreaterThan(writes()[0]);
    expect(jira.links.get("10101")!.text).toMatch(/^1 agent task · /);
  });

  it("confirms each reference once: a second task naming a held item links from what is held, and a number that is no item is asked about again only after an hour", async () => {
    const board = await connectMonday();
    await tie("acme/storefront", board.containerId);
    const monday = fakes.get("monday");
    monday.put({ externalId: "4471235001", containerExternalId: "4471235", title: "Order history pagination" });
    await replay(db, storefront("5f0c2a9e-aaaa-4c0a-9d6e-000000000502", "pagination", "4471235001"));
    await replay(db, storefront("5f0c2a9e-aaaa-4c0a-9d6e-000000000503", "pagination-follow-up", "4471235001"));
    await replay(db, storefront("5f0c2a9e-aaaa-4c0a-9d6e-000000000504", "pagination-typo", "4471235999"));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 2, suggested: 0 });
    const fetched = () => monday.calls.filter((c) => c.op === "fetchWorkItems").map((c) => (c.body as { references: string[] }).references);
    expect(fetched().sort()).toEqual([["4471235001"], ["4471235999"]]);

    await db.update(task).set({ associationDueAt: new Date() }).where(eq(task.origin, "auto"));
    expect(await sweepAssociations(db, deps, later(20))).toEqual({ linked: 0, suggested: 0 });
    expect(fetched()).toHaveLength(2);
    await db.update(task).set({ associationDueAt: new Date() }).where(eq(task.origin, "auto"));
    await sweepAssociations(db, deps, later(75));
    expect(fetched()).toEqual([...fetched().slice(0, 2), ["4471235999"]]);
  });

  it("weighs a task's title candidates once per summary, and lists a container's open items once for several tasks within the tool's pacing", async () => {
    const ops = await connectJira({ key: "OPS", externalId: "10002", name: "Operations" });
    await tie("acme/payments-api", ops.containerId);
    const jira = fakes.get("jira");
    jira.put({ externalId: "10203", containerExternalId: "10002", reference: "OPS-203", title: "Flaky login test", statusCategory: "in_progress" });
    await replay(db, payments("5f0c2a9e-aaaa-4c0a-9d6e-000000000505", "fix-flaky-login-test", "user-dana", "The login test is flaky on CI. Find out why and fix it."));
    await replay(db, payments("5f0c2a9e-aaaa-4c0a-9d6e-000000000506", "speed-up-ci", "user-dana", "CI takes twenty minutes. Make it faster."));
    const model = stubModel((body) => (body.messages[0].content.includes("work item") ? '{"match": null}' : '{"same_task": true}'));
    const withModel = { ...deps, model: model.cfg };
    const listings = () => jira.calls.filter((c) => c.op === "openWorkItems").length;
    await sweepAssociations(db, withModel, later());
    expect(model.calls.map((c) => c.purpose)).toEqual(["associate", "associate"]);
    expect(listings()).toBe(1);

    // Looked at again with the same summaries: nothing is asked of the model or the tool.
    await db.update(task).set({ associationDueAt: new Date() }).where(eq(task.origin, "auto"));
    await sweepAssociations(db, withModel, later(12));
    expect(model.calls).toHaveLength(2);
    expect(listings()).toBe(1);

    // A new summary is weighed again, from the listing still fresh; one past the pacing lists again.
    const [first] = await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt));
    await db.update(task).set({ title: "Fix the flaky login test", lastSummarizedAt: new Date(), associationDueAt: new Date() }).where(eq(task.id, first.id));
    await sweepAssociations(db, withModel, later(14));
    expect(model.calls).toHaveLength(3);
    expect(listings()).toBe(1);
    await db.update(task).set({ title: "Fix the flaky login test on CI", lastSummarizedAt: new Date(Date.now() + 60_000), associationDueAt: new Date() }).where(eq(task.id, first.id));
    await sweepAssociations(db, withModel, later(16));
    expect(model.calls).toHaveLength(4);
    expect(listings()).toBe(2);
  });
});

describe("corrections", () => {
  async function linkedScenario() {
    const { connectionId, containerId } = await connectJira();
    const jira = fakes.get("jira");
    jira.put({ externalId: "10101", containerExternalId: "10001", reference: "PAY-1", title: "Fix receipt rounding" });
    jira.put({ externalId: "10150", containerExternalId: "10001", reference: "PAY-150", title: "Rate limit uploads" });
    await replay(db, jiraKeyCollision());
    await sweepAssociations(db, deps, later());
    await sweepLinkWrites(db, deps, later(30));
    const t = await autoTask();
    const [link] = await links(t.id);
    const dana = (await db.select({ id: task.ownerId }).from(task).where(eq(task.id, t.id)))[0].id!;
    return { connectionId, containerId, t, link, dana, jira };
  }

  it("sticks: a removed link is not made again, the link in the tool goes, and a blocked branch is never linked again", async () => {
    const { t, link, dana, jira } = await linkedScenario();
    const before = snapshot(t);
    await db.transaction((tx) => unlinkWorkItem(tx, { taskId: t.id, workItemId: link.workItemId, actorId: dana, reason: "wrong_item" }, later(15)));
    expect((await links(t.id))[0]).toMatchObject({ state: "removed", reason: "wrong_item", resolvedBy: dana });
    // More work on the same branch joins the task; the step does not link it again.
    await replay(db, payments("5f0c2a9e-aaaa-4c0a-9d6e-000000000301", "pay-1-fix-receipt-rounding"));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 0, suggested: 0 });
    expect(await links(t.id)).toHaveLength(1);
    expect(snapshot(await autoTask())).toEqual({ ...before, prompts: 2, cost: (await autoTask()).estimatedCost });
    expect(await sweepLinkWrites(db, deps, later(30))).toMatchObject({ cleared: 1 });
    expect(jira.links.size).toBe(0);
    expect((await events(t.id)).map((e) => `${e.kind}:${e.source}`)).toEqual(["link:rule", "unlink:user"]);

    // Blocking the branch: another person's task on it is not linked either; one on another branch with the key still is.
    await db.transaction(async (tx) => {
      await tx.update(taskWorkItem).set({ state: "linked" }).where(eq(taskWorkItem.id, link.id));
      await unlinkWorkItem(tx, { taskId: t.id, workItemId: link.workItemId, actorId: dana, blockBranch: true }, later(16));
    });
    expect(await db.select().from(linkBlock)).toEqual([expect.objectContaining({ repo: "payments-api", branch: "pay-1-fix-receipt-rounding", workItemId: link.workItemId })]);
    await replay(db, payments("5f0c2a9e-aaaa-4c0a-9d6e-000000000302", "pay-1-fix-receipt-rounding", "user-lee"));
    await replay(db, payments("5f0c2a9e-aaaa-4c0a-9d6e-000000000303", "pay-1-other-angle", "user-lee"));
    expect(await sweepAssociations(db, deps, later())).toEqual({ linked: 1, suggested: 0 });
    const tasks = await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt));
    expect(tasks).toHaveLength(3);
    expect(await links(tasks[1].id)).toHaveLength(0);
    expect((await links(tasks[2].id))[0]).toMatchObject({ state: "linked", method: "branch" });
  });

  it("replaces a link: the old one is removed, the new one is by hand, both links in the tool are refreshed, and the log says so", async () => {
    const { t, link, dana, jira } = await linkedScenario();
    // PAY-150 is not a reference copy yet: the picker fetches it from the tool and keeps a copy, as here.
    const [linked] = await db.select().from(workItem).where(eq(workItem.id, link.workItemId));
    const otherId = await db.transaction((tx) =>
      upsertWorkItem(tx, { id: linked.connectionId, orgId: t.orgId }, linked.containerId, { ...jira.ref(jira.items.get("10150")!) }, new Date()),
    );
    await db.transaction(async (tx) => {
      await unlinkWorkItem(tx, { taskId: t.id, workItemId: link.workItemId, actorId: dana, reason: "wrong_item" }, later(15));
      await linkWorkItem(tx, { taskId: t.id, workItemId: otherId, actorId: dana }, later(16));
    });
    expect((await links(t.id)).map((l) => [l.state, l.method]).sort()).toEqual([["linked", "manual"], ["removed", "branch"]]);
    expect(await sweepLinkWrites(db, deps, later(30))).toMatchObject({ written: 1, cleared: 1 });
    expect([...jira.links.keys()]).toEqual(["10150"]);
    expect((await events(t.id)).map((e) => `${e.kind}:${e.from ?? ""}>${e.to ?? ""}:${e.source}`)).toEqual(["link:>PAY-1:rule", "unlink:PAY-1>:user", "link:>PAY-150:user"]);
    expect(snapshot(await autoTask())).toEqual(snapshot(t));
  });

  it("disconnecting removes the links in the tool, the connection's rows and nothing of the task", async () => {
    const { connectionId, t, dana, jira } = await linkedScenario();
    expect(jira.links.size).toBe(1);
    expect(await disconnect(db, deps, { connectionId, removeWritten: true, actorId: dana }, later(15))).toEqual({ linksRemoved: 1, linksFailed: 0, tasksAffected: 1 });
    expect(jira.links.size).toBe(0);
    expect(await db.select().from(pmsConnection)).toHaveLength(0);
    expect(await db.select().from(workItem)).toHaveLength(0);
    expect(await db.select().from(taskWorkItem)).toHaveLength(0);
    expect((await events(t.id)).map((e) => e.kind)).toEqual(["link", "unlink"]);
    expect(snapshot(await autoTask())).toEqual(snapshot(t));
  });
});

