// Push mode against the fakes (spec/pms-integration.md § Modes: pull and push; § Testing strategy,
// Push and Privacy): when an item is created and when it is not, keeping it current, a person
// taking a field over in the tool, refused transitions, switching back, private tasks, the kill switch.
import { org, pmsConnection, pmsContainer, projectContainer, task, taskWorkItem, workItem, type PushSettings } from "@ambiently/db";
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { sweepAssociations } from "../src/integrations/associate";
import { scheduleTaskLinks, unlinkWorkItem } from "../src/integrations/associations";
import { pollConnections } from "../src/integrations/connections";
import type { IntegrationDeps } from "../src/integrations/deps";
import { enqueueEvents, processToolEvents } from "../src/integrations/events";
import { FakeRegistry } from "../src/integrations/fake";
import { sweepLinkWrites } from "../src/integrations/links";
import { resetPushState, sweepPush } from "../src/integrations/push";
import { bash, ClaudeCodeSim, edit } from "../src/replay/sim";
import { connectTool, replay, seededOrg, useDatabase } from "./db";

const db = useDatabase();
const STORE = "/Users/sam/src/storefront";
const BOARD = "4471235";
const CANARY = "pelican-quartz-5527";
const MAP: PushSettings["statusMap"] = { planned: "Not Started", in_progress: "Working on it", tested: "Working on it", completed: "Done", deployed: "Done" };
const minutes = (n: number, from = Date.now()) => new Date(from + n * 60_000);

let fakes: FakeRegistry;
let deps: IntegrationDeps;
beforeEach(() => {
  fakes = new FakeRegistry();
  deps = { keys: null, fakes, dashboardUrl: "http://dash" };
  resetPushState();
});

/** storefront tied to a monday.com board in push mode, switched on an hour ago. */
async function pushingBoard(settings: Partial<PushSettings> = {}) {
  fakes.get("monday").addContainer({ externalId: BOARD, key: null, name: "Storefront roadmap" });
  const { connectionId, containerId } = await connectTool(db, "monday", { externalId: BOARD, name: "Storefront roadmap" });
  await db.update(pmsContainer).set({
    statusField: "status", linkField: "link", mode: "push",
    pushSettings: { since: minutes(-60).toISOString(), groupId: "topics", statusMap: MAP, descriptionField: "long_text", ...settings },
  }).where(eq(pmsContainer.id, containerId));
  await db.insert(projectContainer).values({ orgId: await seededOrg(db), repo: "acme/storefront", containerId, source: "admin", pushTarget: true });
  return { connectionId, containerId };
}

/** A session in storefront: an edit, and with `tested` a passing test run after it. */
function session(id: string, o: { branch?: string; tested?: boolean; prompt?: string } = {}) {
  const s = new ClaudeCodeSim({ sessionId: `5f0c2a9e-9999-4c0a-9d6e-${id.padStart(12, "0")}`, litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: STORE, branch: o.branch ?? `fix-${id}` });
  s.prompt(o.prompt ?? `Fix the cart total rounding (${CANARY}).`)
    .agent("", [bash("git remote -v", "origin\tgit@github.com:acme/storefront.git (fetch)\norigin\tgit@github.com:acme/storefront.git (push)"), edit("src/cart/total.ts")]);
  // The whole suite: a run of part of it does not make a task Tested.
  if (o.tested) s.agent("", [bash("pnpm test", " Test Files  4 passed (4)\n      Tests  12 passed (12)")]);
  s.agent("Done.");
  return s.records;
}

/** What the summarizer leaves on a task: a title and description of its own, never the prompt. */
async function summarize(n = 0) {
  const tasks = await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt));
  const t = tasks[n];
  await db.update(task).set({ title: "Round cart totals", description: "Cart totals round half-cents the way invoices do.", lastSummarizedAt: new Date() }).where(eq(task.id, t.id));
}

const autoTask = async () => (await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt)))[0];
const calls = (op: string) => fakes.get("monday").calls.filter((c) => c.op === op);
/** The association step, then push, as the worker runs them, at `at`. */
async function sweep(at: Date) {
  await sweepAssociations(db, deps, at);
  return sweepPush(db, deps, at);
}

describe("when an item is created", () => {
  it("waits until the task settles, then creates one item, linked by push, and never a second", async () => {
    await pushingBoard();
    await replay(db, session("1"));
    await summarize();
    // Still being worked on: In progress, and quiet for less than 30 minutes.
    expect(await sweep(minutes(5))).toEqual({ created: 0, failed: 0 });
    expect(calls("createWorkItem")).toHaveLength(0);
    // Quiet for half an hour: it has settled.
    expect(await sweep(minutes(31))).toEqual({ created: 1, failed: 0 });
    const t = await autoTask();
    const [create] = calls("createWorkItem");
    expect(create.body).toMatchObject({ container: BOARD, fields: { title: "Round cart totals", description: t.description, status: "in_progress", url: `http://dash/board?task=${t.key}` }, settings: { groupId: "topics", descriptionField: "long_text" } });
    const [w] = await db.select().from(workItem);
    expect(w).toMatchObject({ createdForTaskId: t.id, statusLabel: "Working on it" });
    expect((await db.select().from(taskWorkItem))[0]).toMatchObject({ taskId: t.id, workItemId: w.id, state: "linked", method: "push" });
    // On monday.com the link and totals go out with the create, naming the new work item's page: the link step then has nothing to write.
    expect(create.body).toMatchObject({ link: { tasks: 1 } });
    expect(fakes.get("monday").links.get(w.externalId)).toEqual({ url: `http://dash/work-items/${w.id}`, text: expect.stringMatching(/^1 agent task/) });
    expect(await sweepLinkWrites(db, deps, minutes(40))).toMatchObject({ written: 0 });
    expect(calls("writeLink")).toHaveLength(0);
    // More work on the task, and later sweeps: still one item.
    await replay(db, session("1", { tested: true }), minutes(45));
    await sweep(minutes(80));
    expect(calls("createWorkItem")).toHaveLength(1);
  });

  it("waits for the summarizer: until then a task's title is its first prompt, which never leaves Ambiently", async () => {
    await pushingBoard();
    await replay(db, session("9", { tested: true }));
    expect(await sweep(minutes(40))).toEqual({ created: 0, failed: 0 });
    // A title a person wrote is theirs to push, summary or not.
    await db.update(task).set({ title: "Fix cart rounding", fieldLocks: { title: true } }).where(eq(task.id, (await autoTask()).id));
    expect(await sweep(minutes(41))).toEqual({ created: 1, failed: 0 });
    expect(calls("createWorkItem")[0].body).toMatchObject({ fields: { title: "Fix cart rounding" } });
  });

  it("creates at once for a task that reached Tested", async () => {
    await pushingBoard();
    await replay(db, session("2", { tested: true }));
    await summarize();
    expect((await autoTask()).status).toBe("tested");
    expect(await sweep(minutes(1))).toEqual({ created: 1, failed: 0 });
  });

  it("gives no item to a task with a link, or with a suggestion waiting, until the suggestion is dismissed or 24 hours pass", async () => {
    const { connectionId } = await pushingBoard();
    fakes.get("monday").put({ externalId: "4471235001", containerExternalId: BOARD, title: "Order history pagination" });
    // A reference in the branch links it: no item of its own.
    await replay(db, session("3", { tested: true, branch: "4471235001" }));
    await sweep(minutes(1));
    expect(calls("createWorkItem")).toHaveLength(0);
    expect((await db.select().from(taskWorkItem))[0]).toMatchObject({ state: "linked", method: "branch" });

    // A second task with only a waiting suggestion.
    await replay(db, session("4", { tested: true }), minutes(2));
    await summarize(1);
    const second = (await db.select().from(task).where(eq(task.origin, "auto")).orderBy(asc(task.createdAt)))[1];
    const [c] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, connectionId));
    const [k] = await db.select().from(pmsContainer).where(eq(pmsContainer.connectionId, c.id));
    const [suggested] = await db.insert(workItem).values({ orgId: c.orgId, connectionId: c.id, containerId: k.id, externalId: "4471235002", reference: "4471235002", url: "https://x", title: "Cart rounding" }).returning();
    await db.insert(taskWorkItem).values({ orgId: c.orgId, taskId: second.id, workItemId: suggested.id, state: "suggested", method: "suggestion", createdAt: minutes(2) });
    await sweep(minutes(5));
    expect(calls("createWorkItem")).toHaveLength(0);
    // Dismissed: creation goes ahead.
    await db.update(taskWorkItem).set({ state: "dismissed" }).where(eq(taskWorkItem.taskId, second.id));
    expect(await sweep(minutes(6))).toEqual({ created: 1, failed: 0 });
  });

  it("never pushes a private task, a Question, or work still waiting for its person", async () => {
    await pushingBoard();
    await replay(db, session("5", { tested: true }));
    await summarize();
    const t = await autoTask();
    await db.update(task).set({ visibility: "private" }).where(eq(task.id, t.id));
    expect(await sweep(minutes(40))).toEqual({ created: 0, failed: 0 });
    await db.update(task).set({ visibility: "team", type: "question" }).where(eq(task.id, t.id));
    expect(await sweep(minutes(41))).toEqual({ created: 0, failed: 0 });
    await db.update(task).set({ type: "task", ownerId: null }).where(eq(task.id, t.id));
    expect(await sweep(minutes(42))).toEqual({ created: 0, failed: 0 });
    expect(calls("createWorkItem")).toHaveLength(0);
  });

  it("gives a task at most one item automatically, even after it is unlinked or deleted in the tool", async () => {
    await pushingBoard();
    await replay(db, session("6", { tested: true }));
    await summarize();
    await sweep(minutes(1));
    const t = await autoTask();
    const [w] = await db.select().from(workItem);
    await db.transaction((tx) => unlinkWorkItem(tx, { taskId: t.id, workItemId: w.id, actorId: (t.ownerId as string) }));
    await sweep(minutes(2));
    await db.update(workItem).set({ deletedAt: new Date() }).where(eq(workItem.id, w.id));
    await sweep(minutes(3));
    expect(calls("createWorkItem")).toHaveLength(1);
  });

  it("pushes only tasks active after the switch, pushes nothing once switched back, and nothing under the kill switch", async () => {
    const { containerId } = await pushingBoard({ since: minutes(10).toISOString() });
    await replay(db, session("7", { tested: true }));
    await summarize();
    expect(await sweep(minutes(1))).toEqual({ created: 0, failed: 0 });
    await db.update(pmsContainer).set({ mode: "pull" }).where(eq(pmsContainer.id, containerId));
    await db.update(pmsContainer).set({ pushSettings: { since: minutes(-60).toISOString(), statusMap: MAP } }).where(eq(pmsContainer.id, containerId));
    expect(await sweep(minutes(2))).toEqual({ created: 0, failed: 0 });
    await db.update(pmsContainer).set({ mode: "push" }).where(eq(pmsContainer.id, containerId));
    await db.update(org).set({ killSwitch: true });
    expect(await sweep(minutes(3))).toEqual({ created: 0, failed: 0 });
    expect(calls("createWorkItem")).toHaveLength(0);
  });

  it("says why when the tool refuses to create, and does not ask again for an hour", async () => {
    fakes.get("jira").addContainer({ externalId: "10001", key: "SHOP", name: "Shop" });
    fakes.get("jira").requiredOnCreate = [{ id: "customfield_10043", name: "Team", kind: "text" }];
    const { containerId } = await connectTool(db, "jira", { externalId: "10001", key: "SHOP", name: "Shop" });
    await db.update(pmsContainer).set({ mode: "push", pushSettings: { since: minutes(-60).toISOString(), issueType: "10002" } }).where(eq(pmsContainer.id, containerId));
    await db.insert(projectContainer).values({ orgId: await seededOrg(db), repo: "acme/storefront", containerId, source: "admin", pushTarget: true });
    await replay(db, session("8", { tested: true }));
    await summarize();
    expect(await sweep(minutes(1))).toEqual({ created: 0, failed: 1 });
    expect(await sweep(minutes(30))).toEqual({ created: 0, failed: 0 });
    // With the field filled in, it goes through after the hour.
    await db.update(pmsContainer).set({ pushSettings: { since: minutes(-60).toISOString(), issueType: "10002", requiredFields: { customfield_10043: "Web" } } }).where(eq(pmsContainer.id, containerId));
    expect(await sweep(minutes(62))).toEqual({ created: 1, failed: 0 });
    expect(fakes.get("jira").calls.filter((c) => c.op === "createWorkItem").at(-1)!.body).toMatchObject({ settings: { requiredFields: { customfield_10043: "Web" } } });
  });
});

describe("keeping the item current", () => {
  /** A pushed item and its task, with the link written. */
  async function pushed() {
    const board = await pushingBoard();
    await replay(db, session("10", { tested: true }));
    await summarize();
    await sweep(minutes(1));
    await sweepLinkWrites(db, deps, minutes(5));
    const t = await autoTask();
    const [w] = await db.select().from(workItem);
    return { ...board, t, w };
  }
  const changeTask = async (taskId: string, patch: Partial<typeof task.$inferInsert>, at: Date) => {
    await db.update(task).set(patch).where(eq(task.id, taskId));
    await db.transaction((tx) => scheduleTaskLinks(tx, taskId, at));
  };
  const updates = () => calls("updateWorkItem").map((c) => { const { fields, link } = c.body as { fields: Record<string, unknown>; link: unknown }; return { fields, link }; });

  it("writes a changed title, description and status together, with the link, on the debounce", async () => {
    const { t } = await pushed();
    expect(updates()).toEqual([]);
    await changeTask(t.id, { title: "Round cart totals half up", description: "Totals now round half up, as invoices do." }, minutes(70));
    await sweepLinkWrites(db, deps, minutes(80));
    expect(updates()).toEqual([{ fields: { title: "Round cart totals half up", description: "Totals now round half up, as invoices do.", url: `http://dash/board?task=${t.key}` }, link: null }]);
    await changeTask(t.id, { status: "completed" }, minutes(150));
    await sweepLinkWrites(db, deps, minutes(160));
    expect(updates().at(-1)).toEqual({ fields: { status: "completed" }, link: null });
    expect(fakes.get("monday").items.get((await db.select().from(workItem))[0].externalId)).toMatchObject({ title: "Round cart totals half up", statusLabel: "Done" });
    // Nothing changed: nothing written.
    await db.transaction((tx) => scheduleTaskLinks(tx, t.id, minutes(230)));
    await sweepLinkWrites(db, deps, minutes(240));
    expect(updates()).toHaveLength(2);
  });

  it("never writes again a field a person changed in the tool, and keeps writing the rest; its own writes coming back lock nothing", async () => {
    const { t, w, connectionId } = await pushed();
    const monday = fakes.get("monday");
    // Ambiently's own write, seen by polling: no lock.
    await changeTask(t.id, { title: "Round cart totals half up" }, minutes(70));
    await sweepLinkWrites(db, deps, minutes(80));
    await pollConnections(db, deps, minutes(81));
    await processToolEvents(db, deps, minutes(81));
    expect((await db.select().from(workItem))[0].lockedFields).toEqual([]);
    // A person renames the item and moves it to Stuck.
    const [c] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, connectionId));
    await db.transaction((tx) => enqueueEvents(tx, c, [{ kind: "work_item_changed", containerExternalId: BOARD, actor: "person-2", changedFields: ["title"], present: ["title"], item: { ...monday.ref(monday.items.get(w.externalId)!), title: "Cart rounding (Sam's notes)" } }], "webhook", minutes(90), "d-1"));
    await db.transaction((tx) => enqueueEvents(tx, c, [{ kind: "work_item_changed", containerExternalId: BOARD, actor: "person-2", changedFields: ["status"], present: ["status"], item: { ...monday.ref(monday.items.get(w.externalId)!), statusLabel: "Stuck", statusCategory: "open" } }], "webhook", minutes(90), "d-2"));
    await processToolEvents(db, deps, minutes(90));
    expect(new Set((await db.select().from(workItem))[0].lockedFields)).toEqual(new Set(["title", "status"]));
    // The task changes again: title and status stay the person's; the description still goes out.
    await changeTask(t.id, { title: "Another title", description: "New description.", status: "completed" }, minutes(150));
    await sweepLinkWrites(db, deps, minutes(160));
    expect(updates().at(-1)!.fields).toEqual({ description: "New description.", url: `http://dash/board?task=${t.key}` });
  });

  it("locks nothing, and keeps the copy, when the tool reports the item as it was created after Ambiently recorded it moved", async () => {
    // Jira reports an issue as created, in To Do, and then the transition; the creation can be handled after Ambiently recorded the move.
    const { w, connectionId } = await pushed();
    const monday = fakes.get("monday");
    const [c] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, connectionId));
    const asCreated = { ...monday.ref(monday.items.get(w.externalId)!), statusLabel: "Not Started", statusCategory: "open" as const, updatedAt: new Date(w.externalUpdatedAt!.getTime() - 2000) };
    await db.transaction((tx) => enqueueEvents(tx, c, [{ kind: "work_item_changed", containerExternalId: BOARD, actor: null, changedFields: [], item: asCreated }], "webhook", minutes(6), "d-created"));
    await processToolEvents(db, deps, minutes(6));
    const [after] = await db.select().from(workItem);
    expect(after).toMatchObject({ lockedFields: [], statusLabel: w.statusLabel });
    // A person's change after it still locks.
    await db.transaction((tx) => enqueueEvents(tx, c, [{ kind: "work_item_changed", containerExternalId: BOARD, actor: null, changedFields: [], item: { ...asCreated, updatedAt: minutes(7) } }], "webhook", minutes(7), "d-moved"));
    await processToolEvents(db, deps, minutes(7));
    expect((await db.select().from(workItem))[0]).toMatchObject({ lockedFields: ["status"], statusLabel: "Not Started" });
  });

  it("does not retry a status the workflow refused until the task's status changes", async () => {
    const { t } = await pushed();
    fakes.get("monday").refusedStatuses.add("completed");
    await changeTask(t.id, { status: "completed" }, minutes(70));
    await sweepLinkWrites(db, deps, minutes(80));
    expect(updates().at(-1)!.fields).toEqual({ status: "completed" });
    expect((await db.select().from(workItem))[0].lastWrite).toMatchObject({ status: "in_progress", statusRefused: "completed" });
    // Other changes go out; the refused status is not asked again, Deployed being the same Done.
    await changeTask(t.id, { title: "Renamed", status: "deployed" }, minutes(150));
    await sweepLinkWrites(db, deps, minutes(160));
    expect(updates().at(-1)!.fields).toEqual({ title: "Renamed" });
    // Back in progress, then completed again: a change of status, so it is tried again.
    await changeTask(t.id, { status: "in_progress" }, minutes(230));
    await sweepLinkWrites(db, deps, minutes(240));
    expect((await db.select().from(workItem))[0].lastWrite?.statusRefused).toBeUndefined();
    await changeTask(t.id, { status: "completed" }, minutes(310));
    await sweepLinkWrites(db, deps, minutes(320));
    expect(updates().at(-1)!.fields).toEqual({ status: "completed" });
    expect(updates()).toHaveLength(3);
  });

  it("stops every write to the item of a task marked private, and of a container switched back to pull", async () => {
    const { t, containerId } = await pushed();
    await changeTask(t.id, { visibility: "private", title: "Secret plan" }, minutes(70));
    await sweepLinkWrites(db, deps, minutes(80));
    await db.update(task).set({ visibility: "team" }).where(eq(task.id, t.id));
    await db.update(pmsContainer).set({ mode: "pull" }).where(eq(pmsContainer.id, containerId));
    await changeTask(t.id, { title: "After the switch" }, minutes(150));
    await sweepLinkWrites(db, deps, minutes(160));
    expect(updates()).toEqual([]);
  });

  it("sends the tool only the fields push mode writes, and nothing from prompts or replies", async () => {
    await pushed();
    const sent = JSON.stringify(fakes.get("monday").calls);
    expect(sent).not.toContain(CANARY);
    for (const c of calls("createWorkItem")) expect(Object.keys((c.body as { fields: object }).fields).sort()).toEqual(["description", "status", "title", "url"]);
  });
});

describe("the push target", () => {
  it("is the tie marked as such, to a container in push mode; without one nothing is created", async () => {
    await pushingBoard();
    await db.update(projectContainer).set({ pushTarget: false });
    await replay(db, session("20", { tested: true }));
    await summarize();
    expect(await sweep(minutes(1))).toEqual({ created: 0, failed: 0 });
    await db.update(projectContainer).set({ pushTarget: true, state: "proposed" });
    expect(await sweep(minutes(2))).toEqual({ created: 0, failed: 0 });
    await db.update(projectContainer).set({ state: "active" }).where(and(eq(projectContainer.repo, "acme/storefront")));
    expect(await sweep(minutes(3))).toEqual({ created: 1, failed: 0 });
  });
});
