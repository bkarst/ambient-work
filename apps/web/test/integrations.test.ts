// Webhook deliveries from the tools (spec/pms-integration.md § Receiving changes and text from the
// tools): checked against the connection's secrets, deduplicated, masked, stored for the worker,
// and answered at once.
import { org, pmsConnection, pmsContainer, pmsEvent } from "@ambiently/db";
import { sealSecret, signDelivery } from "@ambiently/worker/integrations";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { db, pg } from "@/lib/db";
import { receiveDelivery } from "@/lib/integrations";

beforeAll(async () => {
  await runMigrations(process.env.AMBIENT_DATABASE_URL);
});
beforeEach(async () => {
  await db.execute(sql`truncate org cascade`);
  await seed(db);
});
afterAll(async () => {
  await pg.end();
});

const PLANTED = `gh${"p_"}A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8`;

async function connect(tool: "jira" | "monday" | "github", secret: string) {
  const [o] = await db.select({ id: org.id }).from(org);
  const [c] = await db.insert(pmsConnection).values({ orgId: o.id, tool, tenantId: `${tool}-1`, name: `${tool}.test`, state: "waiting_for_webhook" }).returning();
  await db.update(pmsConnection).set({ webhookSecret: await sealSecret(null, o.id, c.id, secret) }).where(eq(pmsConnection.id, c.id));
  await db.insert(pmsContainer).values({ orgId: o.id, connectionId: c.id, externalId: tool === "jira" ? "10001" : tool === "monday" ? "4471235" : "acme/payments-api", key: tool === "jira" ? "PAY" : null, name: "Payments" });
  return c.id;
}

const jiraBody = (title: string) =>
  JSON.stringify({
    webhookEvent: "jira:issue_updated", user: { accountId: "acc-1" },
    issue: { id: "10142", key: "PAY-142", self: "https://acme.atlassian.net/rest/api/3/issue/10142", fields: { summary: title, updated: "2026-10-14T10:00:00.000+0000", status: { name: "In Progress", statusCategory: { key: "indeterminate" } }, project: { id: "10001", key: "PAY" } } },
  });

const post = (connectionId: string, body: string, headers: Record<string, string>, query = "") =>
  receiveDelivery(connectionId, new Request(`http://dash/api/v1/integrations/${connectionId}${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));

describe("the delivery route", () => {
  it("stores a signed Jira delivery once, masked, and marks the connection as heard from", async () => {
    const id = await connect("jira", "s3cret");
    const body = jiraBody(`Rotate ${PLANTED} before\u0000 release`);
    const headers = { ...signDelivery("jira", "s3cret", body), "x-atlassian-webhook-identifier": "d-1" };
    const res = await post(id, body, headers);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 1 });
    const events = await db.select().from(pmsEvent);
    expect(events).toHaveLength(1);
    const title = (events[0].data.item as { title: string }).title;
    expect(title).not.toContain(PLANTED);
    expect(title).toContain("�");
    expect((await db.select().from(pmsConnection))[0]).toMatchObject({ state: "connected" });
    // A retry carries the same identifier and is not stored again.
    const again = await post(id, body, headers);
    expect(await again.json()).toEqual({ accepted: 0 });
    expect(await db.select().from(pmsEvent)).toHaveLength(1);
  });

  it("refuses a forged or tampered delivery, and one for a connection that does not exist", async () => {
    const id = await connect("jira", "s3cret");
    const body = jiraBody("Retry uploads");
    expect((await post(id, body, signDelivery("jira", "wrong", body))).status).toBe(401);
    expect((await post(id, body.replace("Retry", "Rename"), signDelivery("jira", "s3cret", body))).status).toBe(401);
    expect((await post(id, body, {})).status).toBe(401);
    expect((await post("00000000-0000-4000-8000-000000000000", body, signDelivery("jira", "s3cret", body))).status).toBe(404);
    expect((await post("not-a-uuid", body, {})).status).toBe(404);
    expect(await db.select().from(pmsEvent)).toHaveLength(0);
  });

  it("answers monday.com's challenge and checks the secret in its URL", async () => {
    const id = await connect("monday", "url-secret");
    const challenge = await post(id, JSON.stringify({ challenge: "abc" }), {}, "?secret=url-secret");
    expect(await challenge.json()).toEqual({ challenge: "abc" });
    expect(await db.select().from(pmsEvent)).toHaveLength(0);
    const body = JSON.stringify({ event: { type: "update_name", boardId: 4471235, pulseId: 4471235001, pulseName: "Order history", userId: 7, triggerTime: "2026-10-14T10:00:00.000Z" } });
    expect((await post(id, body, {}, "?secret=url-secret")).status).toBe(202);
    expect((await post(id, body, {}, "?secret=other")).status).toBe(401);
    expect(await db.select().from(pmsEvent)).toHaveLength(1);
  });

  it("answers and drops deliveries under the kill switch", async () => {
    const id = await connect("github", "gh");
    await db.update(org).set({ killSwitch: true });
    const body = JSON.stringify({ action: "opened", repository: { full_name: "acme/payments-api" }, sender: { id: 1 }, issue: { number: 12, title: "Flaky", state: "open", html_url: "https://github.com/acme/payments-api/issues/12", assignees: [] } });
    const res = await post(id, body, { ...signDelivery("github", "gh", body), "x-github-event": "issues", "x-github-delivery": "g-1" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 0, paused: true });
    expect(await db.select().from(pmsEvent)).toHaveLength(0);
  });
});

// -- who may change what (spec/pms-integration.md § Testing strategy, Access) ----------------------

import { auditLog, membership, projectContainer, task, taskWorkItem, team, user, workItem } from "@ambiently/db";
import { integrations, offeredContainers } from "@/lib/integration-queries";
import { connectTool, disconnectTool, rotateCredential, rotateWebhookSecret, setContainers, tieRepo, untieRepo } from "@/lib/integration-mutations";
import { resetFakes } from "@/lib/integrations";
import { acceptTaskWorkItem, linkTaskWorkItemByReference, unlinkTaskWorkItem } from "@/lib/mutations";
import { getTaskDetail } from "@/lib/queries";
import { teamSettings } from "@/lib/settings-queries";
import { getWorkItem, reviewLinks, searchWorkItems } from "@/lib/work-item-queries";
import { createPerson, setMember, SettingsError } from "@/lib/settings-mutations";
import { AccessError, type Viewer } from "@/lib/viewer";

/** The viewer a seeded person would be, built the way lib/viewer.ts builds it. */
async function viewerFor(email: string): Promise<Viewer> {
  const [u] = await db.select().from(user).where(eq(user.email, email));
  const teams = await db.select().from(team).where(eq(team.orgId, u.orgId));
  const roles = new Map((await db.select().from(membership).where(eq(membership.userId, u.id))).map((m) => [m.teamId, m.role]));
  return {
    id: u.id, orgId: u.orgId, name: u.name, email: u.email, orgRole: u.orgRole,
    teams: teams.filter((t) => u.orgRole !== null || roles.has(t.id)).map((t) => ({ id: t.id, name: t.name, keyPrefix: t.keyPrefix, role: roles.get(t.id) ?? null, promptVisibility: t.promptVisibility })),
  };
}

const teamId = async (prefix: string) => (await db.select().from(team).where(eq(team.keyPrefix, prefix)))[0].id;

/** An automatic task on the Payments board, as the engine would have made it. */
async function autoTask(key: string, ownerEmail: string, visibility: "team" | "private" = "team") {
  const [o] = await db.select({ id: org.id }).from(org);
  const [owner] = await db.select({ id: user.id }).from(user).where(eq(user.email, ownerEmail));
  const [t] = await db
    .insert(task)
    .values({ orgId: o.id, teamId: await teamId("PAY"), key, title: `Work ${key}`, status: "in_progress", origin: "auto", ownerId: owner.id, repo: "acme/payments-api", branches: ["pay-142-retry"], visibility, inputTokens: 1000, outputTokens: 100, estimatedCost: 0.5 })
    .returning();
  return t;
}

/** Connects the fake Jira as an org admin would: test the credential, then pick the PAY project. Returns the webhook secret shown once. */
async function connectFakeJiraWithSecret(v: Viewer) {
  const out = await connectTool(v, { tool: "jira", name: "acme.atlassian.net", credential: "client:secret" });
  expect(out.webhook?.url).toContain(`/api/v1/integrations/${out.connectionId}`);
  await setContainers(v, { connectionId: out.connectionId, containers: [{ externalId: "10001" }] });
  return { connectionId: out.connectionId, secret: out.webhook!.secret };
}
const connectFakeJira = async (v: Viewer) => (await connectFakeJiraWithSecret(v)).connectionId;

describe("connecting a tool", () => {
  beforeEach(() => void resetFakes());

  it("is for org admins, tests the credential first, proposes ties by name, and never returns the credential", async () => {
    const [dana, lee] = await Promise.all(["dana@acme.test", "lee@acme.test"].map(viewerFor));
    await expect(connectTool(lee, { tool: "jira", name: "x", credential: "c" })).rejects.toThrow(AccessError);
    const id = await connectFakeJira(dana);
    const list = await integrations(dana);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ tool: "jira", name: "jira.fake", state: "waiting_for_webhook", containers: [expect.objectContaining({ key: "PAY", name: "Payments", mode: "pull" })] });
    expect(JSON.stringify(list)).not.toContain("client:secret");
    expect(list[0].secretStored).toBe(true);
    expect(JSON.stringify(await offeredContainers(dana, id))).not.toContain("client:secret");
    await expect(integrations(lee)).rejects.toThrow(AccessError);
    // "Payments" matches acme/payments-api: a proposal, never a tie on its own.
    const ties = await db.select().from(projectContainer);
    expect(ties).toEqual([expect.objectContaining({ repo: "acme/payments-api", source: "name", state: "proposed" })]);
    // The same site twice is refused, and a refused credential keeps nothing.
    await expect(connectTool(dana, { tool: "jira", name: "acme.atlassian.net", credential: "again" })).rejects.toThrow(SettingsError);
    resetFakes()!.get("monday").fail("auth");
    await expect(connectTool(dana, { tool: "monday", name: "acme", credential: "bad" })).rejects.toThrow(/refused the credential/);
    expect(await db.select().from(pmsConnection)).toHaveLength(1);
  });

  it("ties a repository only for its team's admins and org admins", async () => {
    const [dana, lee, sam] = await Promise.all(["dana@acme.test", "lee@acme.test", "sam@acme.test"].map(viewerFor));
    await connectFakeJira(dana);
    const [container] = await db.select({ id: pmsContainer.id }).from(pmsContainer);
    const pay = await teamId("PAY");
    await expect(tieRepo(lee, pay, "acme/payments-api", container.id)).rejects.toMatchObject({ status: 404 });
    await expect(tieRepo(sam, pay, "acme/payments-api", container.id)).rejects.toMatchObject({ status: 404 });
    await setMember(dana, pay, { userId: lee.id, role: "admin" });
    const leeAdmin = await viewerFor("lee@acme.test");
    await tieRepo(leeAdmin, pay, "acme/payments-api", container.id);
    // The name-matched proposal from connecting becomes the tie, keeping how it was found.
    expect((await teamSettings(leeAdmin, "PAY")).ties[0].containers).toEqual([expect.objectContaining({ key: "PAY", state: "active", source: "name" })]);
    // Another team's repository is not theirs to tie.
    await expect(tieRepo(leeAdmin, await teamId("WEB"), "acme/storefront", container.id)).rejects.toMatchObject({ status: 404 });
    await untieRepo(leeAdmin, pay, "acme/payments-api", container.id);
    expect((await teamSettings(leeAdmin, "PAY")).ties[0].containers).toEqual([]);
  });

  it("disconnects for org admins only, and leaves the task", async () => {
    const [dana, lee] = await Promise.all(["dana@acme.test", "lee@acme.test"].map(viewerFor));
    const id = await connectFakeJira(dana);
    const t = await autoTask("PAY-20", "lee@acme.test");
    await linkTaskWorkItemByReference(lee, "PAY-20", "PAY-142");
    await expect(disconnectTool(lee, id, true)).rejects.toThrow(AccessError);
    await disconnectTool(dana, id, true);
    expect(await db.select().from(pmsConnection)).toHaveLength(0);
    expect(await db.select().from(workItem)).toHaveLength(0);
    expect((await db.select().from(task).where(eq(task.id, t.id)))[0]).toMatchObject({ title: "Work PAY-20", status: "in_progress" });
  });
});

describe("rotating", () => {
  beforeEach(() => void resetFakes());

  it("replaces a credential only after the tool accepts it, for org admins only, and resumes a failing connection", async () => {
    const [dana, lee] = await Promise.all(["dana@acme.test", "lee@acme.test"].map(viewerFor));
    const id = await connectFakeJira(dana);
    const [before] = await db.select({ credential: pmsConnection.credential }).from(pmsConnection);
    await expect(rotateCredential(lee, { connectionId: id, credential: "new:secret" })).rejects.toThrow(AccessError);
    resetFakes()!.get("jira").fail("auth");
    await expect(rotateCredential(dana, { connectionId: id, credential: "bad:secret" })).rejects.toThrow(/refused the new credential/);
    expect((await db.select({ credential: pmsConnection.credential }).from(pmsConnection))[0].credential).toBe(before.credential);
    await db.update(pmsConnection).set({ state: "credential_failed", lastError: "401" }).where(eq(pmsConnection.id, id));
    await rotateCredential(dana, { connectionId: id, credential: "new:secret" });
    const [after] = await db.select().from(pmsConnection);
    expect(after).toMatchObject({ state: "connected", lastError: null });
    expect(after.credential).not.toBe(before.credential);
    expect(after.credential).not.toContain("new:secret");
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "integration.rotate")))).toHaveLength(1);
  });

  it("gives a new webhook secret once, keeps the old one working for 24 hours, and is for org admins only", async () => {
    const [dana, lee] = await Promise.all(["dana@acme.test", "lee@acme.test"].map(viewerFor));
    const { connectionId, secret: old } = await connectFakeJiraWithSecret(dana);
    await expect(rotateWebhookSecret(lee, connectionId)).rejects.toThrow(AccessError);
    const fresh = await rotateWebhookSecret(dana, connectionId);
    expect(fresh).not.toBe(old);
    const body = jiraBody("Retry uploads");
    const send = (secret: string, now: Date, id: string) =>
      receiveDelivery(connectionId, new Request(`http://dash/api/v1/integrations/${connectionId}`, { method: "POST", headers: { ...signDelivery("jira", secret, body), "x-atlassian-webhook-identifier": id }, body }), now);
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    expect((await send(old, soon, "d-old")).status).toBe(202);
    expect((await send(fresh, soon, "d-new")).status).toBe(202);
    const later = new Date(Date.now() + 25 * 60 * 60 * 1000);
    expect((await send(old, later, "d-old-late")).status).toBe(401);
    expect((await send(fresh, later, "d-new-late")).status).toBe(202);
    // The secrets are sealed: neither is stored as it was given.
    const [row] = await db.select().from(pmsConnection);
    expect(`${row.webhookSecret} ${row.previousWebhookSecret}`).not.toContain(fresh);
  });
});

describe("correcting links", () => {
  beforeEach(() => void resetFakes());

  it("is for whoever may edit the task: members and admins of its team, not viewers or outsiders", async () => {
    const [dana, lee, sam] = await Promise.all(["dana@acme.test", "lee@acme.test", "sam@acme.test"].map(viewerFor));
    await connectFakeJira(dana);
    await autoTask("PAY-20", "lee@acme.test");
    // Sam is not on Payments: the task is not there for them.
    await expect(linkTaskWorkItemByReference(sam, "PAY-20", "PAY-142")).rejects.toMatchObject({ status: 404 });
    expect(await linkTaskWorkItemByReference(lee, "PAY-20", "pay-142")).toBe("PAY-142");
    await expect(linkTaskWorkItemByReference(lee, "PAY-20", "PAY-999")).rejects.toMatchObject({ status: 404 });
    const detail = (await getTaskDetail(lee, "PAY-20"))!;
    expect(detail.workItems).toEqual([expect.objectContaining({ reference: "PAY-142", state: "linked", method: "manual", how: "Linked by Lee Tanaka" })]);
    // A viewer sees the link and cannot change it.
    await setMember(dana, await teamId("PAY"), { userId: sam.id, role: "viewer" });
    const samViewer = await viewerFor("sam@acme.test");
    expect((await getTaskDetail(samViewer, "PAY-20"))!.workItems).toHaveLength(1);
    await expect(unlinkTaskWorkItem(samViewer, "PAY-20", { workItemId: detail.workItems[0].workItemId })).rejects.toThrow(/Viewers/);
    await expect(acceptTaskWorkItem(samViewer, "PAY-20", detail.workItems[0].workItemId)).rejects.toThrow(/Viewers/);
    await unlinkTaskWorkItem(lee, "PAY-20", { workItemId: detail.workItems[0].workItemId, reason: "wrong_item", blockBranch: true });
    expect((await getTaskDetail(lee, "PAY-20"))!.workItems).toEqual([]);
    expect((await db.select().from(taskWorkItem))[0]).toMatchObject({ state: "removed", reason: "wrong_item" });
    expect(await searchWorkItems(lee, "PAY-20", "retry")).toEqual([expect.objectContaining({ reference: "PAY-142", tied: false })]);
  });

  it("on a private task is for its owner and the team's admins only", async () => {
    const dana = await viewerFor("dana@acme.test");
    await connectFakeJira(dana);
    await createPerson(dana, { name: "Pat Member", email: "pat@acme.test", litellmUserId: "", defaultTeamId: await teamId("PAY") });
    await setMember(dana, await teamId("PAY"), { userId: (await db.select({ id: user.id }).from(user).where(eq(user.email, "pat@acme.test")))[0].id, role: "member" });
    const [lee, pat] = await Promise.all(["lee@acme.test", "pat@acme.test"].map(viewerFor));
    await autoTask("PAY-21", "lee@acme.test", "private");
    await expect(linkTaskWorkItemByReference(pat, "PAY-21", "PAY-142")).rejects.toMatchObject({ status: 404 });
    expect(await linkTaskWorkItemByReference(lee, "PAY-21", "PAY-142")).toBe("PAY-142");
    const [w] = await db.select().from(workItem);
    await unlinkTaskWorkItem(dana, "PAY-21", { workItemId: w.id });
    expect((await db.select().from(taskWorkItem))[0].state).toBe("removed");
  });
});

describe("the work item page and the review list", () => {
  beforeEach(() => void resetFakes());

  it("shows a work item to whoever can see one of its tasks, counting private tasks without listing them", async () => {
    const dana = await viewerFor("dana@acme.test");
    await connectFakeJira(dana);
    await createPerson(dana, { name: "Pat Member", email: "pat@acme.test", litellmUserId: "", defaultTeamId: await teamId("PAY") });
    await setMember(dana, await teamId("PAY"), { userId: (await db.select({ id: user.id }).from(user).where(eq(user.email, "pat@acme.test")))[0].id, role: "member" });
    const [lee, pat, sam] = await Promise.all(["lee@acme.test", "pat@acme.test", "sam@acme.test"].map(viewerFor));
    await autoTask("PAY-22", "lee@acme.test", "private");
    await linkTaskWorkItemByReference(lee, "PAY-22", "PAY-142");
    const [w] = await db.select().from(workItem);
    // Only the private task is linked: Pat can see none of its tasks, so the page is not there for them.
    expect(await getWorkItem(pat, w.id)).toBeNull();
    expect(await getWorkItem(sam, w.id)).toBeNull();
    expect((await getWorkItem(lee, w.id))!.tasks.map((t: { key: string }) => t.key)).toEqual(["PAY-22"]);
    await autoTask("PAY-23", "lee@acme.test");
    await linkTaskWorkItemByReference(lee, "PAY-23", "PAY-142");
    const page = (await getWorkItem(pat, w.id))!;
    expect(page.tasks.map((t: { key: string }) => t.key)).toEqual(["PAY-23"]);
    expect(page.hidden).toBe(1);
    expect(page.totals).toEqual({ tasks: 2, tokens: 2200, cost: 1 });
    expect((await getWorkItem(dana, w.id))!.tasks).toHaveLength(2);
  });

  it("lists automatic links for team admins only", async () => {
    const [dana, lee] = await Promise.all(["dana@acme.test", "lee@acme.test"].map(viewerFor));
    await connectFakeJira(dana);
    const t = await autoTask("PAY-24", "lee@acme.test");
    const [c] = await db.select().from(pmsConnection);
    const [k] = await db.select().from(pmsContainer);
    const [w] = await db.insert(workItem).values({ orgId: t.orgId, connectionId: c.id, containerId: k.id, externalId: "10142", reference: "PAY-142", url: "https://j/browse/PAY-142", title: "Retry uploads" }).returning();
    await db.insert(taskWorkItem).values({ orgId: t.orgId, taskId: t.id, workItemId: w.id, state: "linked", method: "branch", evidence: { reference: "PAY-142", foundIn: "branch", source: "pay-142-retry" } });
    const pay = await teamId("PAY");
    await expect(reviewLinks(lee, pay)).rejects.toMatchObject({ status: 404 });
    expect(await reviewLinks(dana, pay)).toEqual([expect.objectContaining({ taskKey: "PAY-24", reference: "PAY-142", how: "Linked automatically: PAY-142 in branch pay-142-retry" })]);
  });
});
