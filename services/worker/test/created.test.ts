// A Jira project or monday.com board for each repository (spec/pms-integration.md § Projects and
// boards for each repository), against the fakes: which repositories get one, what it is made with,
// keys that collide with nothing, and what is never done twice.
import { auditLog, org, pmsConnection, pmsContainer, projectContainer, team, teamRepo } from "@ambiently/db";
import { and, eq, like } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { resetCreatedState, sweepCreatedContainers } from "../src/integrations/created";
import type { IntegrationDeps } from "../src/integrations/deps";
import { FakeRegistry } from "../src/integrations/fake";
import { projectKeyCandidates } from "../src/integrations/keys";
import { bash, ClaudeCodeSim, edit } from "../src/replay/sim";
import { connectTool, replay, seededOrg, useDatabase } from "./db";

const db = useDatabase();
const minutes = (n: number) => new Date(Date.now() + n * 60_000);

let fakes: FakeRegistry;
let deps: IntegrationDeps;
beforeEach(() => {
  fakes = new FakeRegistry();
  deps = { keys: null, fakes, dashboardUrl: "http://dash" };
  resetCreatedState();
});

describe("project keys", () => {
  it("tries initials, then the first letters, and takes none in use in Ambiently or on the site", () => {
    expect(projectKeyCandidates("acme/ambient-work", new Set()).slice(0, 4)).toEqual(["AW", "AMB", "AMBI", "AMBIE"]);
    expect(projectKeyCandidates("acme/ambient-work", new Set(["AW", "AMB"]))[0]).toBe("AMBI");
    expect(projectKeyCandidates("payments", new Set(["PAY"]))[0]).toBe("PAYM");
    // Letters only, 2 to 10 long, however odd the name.
    for (const k of projectKeyCandidates("acme/x-2", new Set())) expect(k).toMatch(/^[A-Z]{2,10}$/);
    expect(new Set(projectKeyCandidates("acme/a", new Set())).size).toBeGreaterThan(20);
  });
});

/** A connection to the fake tool with the setting on since `since`. */
async function creating(tool: "jira" | "monday", setting: { since: Date; includeExisting?: boolean }) {
  const orgId = await seededOrg(db);
  const [c] = await db.insert(pmsConnection).values({ orgId, tool, tenantId: `${tool}-fake`, name: `${tool}.fake`, state: "connected", settings: { createProjects: { since: setting.since.toISOString(), includeExisting: setting.includeExisting } } }).returning();
  return c;
}

/** A repository mapped to the Web board at `at` (by default a moment after the switch, which the tests set first). */
async function mapped(repo: string, at = new Date(Date.now() + 1000)) {
  const [web] = await db.select().from(team).where(eq(team.keyPrefix, "WEB"));
  await db.insert(teamRepo).values({ orgId: web.orgId, teamId: web.id, repo, createdAt: at });
}

describe("creating a project or board for each repository", () => {
  it("gives a repository mapped after the switch a team-managed project in push mode, tied as its push target, with a key no board uses", async () => {
    const c = await creating("jira", { since: new Date() });
    await mapped("acme/checkout-api");
    expect(await sweepCreatedContainers(db, deps, new Date())).toEqual({ created: 1, failed: 0 });
    const [call] = fakes.get("jira").calls.filter((x) => x.op === "ensureContainerFor");
    expect(call.body).toMatchObject({ repo: "acme/checkout-api", name: "checkout-api", avoid: expect.arrayContaining(["PAY", "WEB"]) });
    const [k] = await db.select().from(pmsContainer).where(eq(pmsContainer.connectionId, c.id));
    expect(k).toMatchObject({ key: "CA", name: "checkout-api", mode: "push", createdForRepo: "acme/checkout-api", pushSettings: { issueType: "10002", since: expect.any(String) } });
    expect((await db.select().from(projectContainer).where(eq(projectContainer.containerId, k.id)))[0]).toMatchObject({ repo: "acme/checkout-api", source: "created", state: "active", pushTarget: true });
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "integration.container.created"))).toHaveLength(1);
    // The site's webhook now covers the new project.
    expect(fakes.get("jira").calls.some((x) => x.op === "registerWebhooks")).toBe(true);
    // Swept again: nothing more.
    expect(await sweepCreatedContainers(db, deps, minutes(1))).toEqual({ created: 0, failed: 0 });
  });

  it("leaves repositories mapped before the switch alone until asked to include them, and those already tied", async () => {
    const c = await creating("monday", { since: new Date() });
    // The seed's repositories were mapped before the switch.
    expect(await sweepCreatedContainers(db, deps, new Date())).toEqual({ created: 0, failed: 0 });
    // Asked to include them: both seeded repositories get a board, except one already tied to a board of the connection.
    const [board] = await db.insert(pmsContainer).values({ orgId: c.orgId, connectionId: c.id, externalId: "4471235", name: "Storefront roadmap" }).returning();
    await db.insert(projectContainer).values({ orgId: c.orgId, repo: "acme/storefront", containerId: board.id, source: "admin" });
    await db.update(pmsConnection).set({ settings: { createProjects: { since: minutes(-60).toISOString(), includeExisting: true } } }).where(eq(pmsConnection.id, c.id));
    expect(await sweepCreatedContainers(db, deps, new Date())).toEqual({ created: 1, failed: 0 });
    const made = await db.select().from(pmsContainer).where(and(eq(pmsContainer.connectionId, c.id), eq(pmsContainer.createdForRepo, "acme/payments-api")));
    expect(made).toEqual([expect.objectContaining({ mode: "push", statusField: "status", linkField: "link", pushSettings: expect.objectContaining({ groupId: "topics", descriptionField: "long_text" }) })]);
  });

  it("never makes a second one: not after an admin unties it, and not when the project already exists in the tool", async () => {
    const c = await creating("jira", { since: new Date() });
    await mapped("acme/checkout-api");
    await sweepCreatedContainers(db, deps, new Date());
    await db.delete(projectContainer);
    expect(await sweepCreatedContainers(db, deps, minutes(1))).toEqual({ created: 0, failed: 0 });
    // Disconnected and connected again: the rows are gone, the project is still in Jira, and it is found, not made again.
    await db.delete(pmsContainer).where(eq(pmsContainer.connectionId, c.id));
    expect(await sweepCreatedContainers(db, deps, minutes(2))).toEqual({ created: 1, failed: 0 });
    expect([...fakes.get("jira").containers.values()].filter((k) => k.name === "checkout-api")).toHaveLength(1);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "integration.container.found"))).toHaveLength(1);
  });

  it("keeps a repository that already pushes elsewhere pushing there", async () => {
    const c = await creating("jira", { since: new Date() });
    await mapped("acme/checkout-api");
    const { containerId } = await connectTool(db, "monday", { externalId: "4471235", name: "Storefront roadmap" });
    await db.update(pmsContainer).set({ mode: "push" }).where(eq(pmsContainer.id, containerId));
    // A tie to the monday.com board as push target; the new Jira project is tied too, but not as the target.
    await db.insert(projectContainer).values({ orgId: c.orgId, repo: "acme/checkout-api", containerId, source: "admin", pushTarget: true });
    await sweepCreatedContainers(db, deps, new Date());
    const ties = await db.select().from(projectContainer).where(eq(projectContainer.repo, "acme/checkout-api"));
    expect(ties.filter((t) => t.pushTarget).map((t) => t.containerId)).toEqual([containerId]);
  });

  it("waits while the tool's calls for the day are under half, and makes the rest once they are not", async () => {
    await creating("monday", { since: new Date() });
    await mapped("acme/checkout-api");
    fakes.get("monday").setBudget(400);
    expect(await sweepCreatedContainers(db, deps, new Date())).toEqual({ created: 0, failed: 0 });
    expect(fakes.get("monday").calls.filter((x) => x.op === "ensureContainerFor")).toEqual([]);
    fakes.get("monday").setBudget(900);
    expect(await sweepCreatedContainers(db, deps, minutes(1))).toEqual({ created: 1, failed: 0 });
  });

  it("backs off for an hour when the tool refuses, and does nothing under the kill switch", async () => {
    await creating("jira", { since: new Date() });
    await mapped("acme/checkout-api");
    fakes.get("jira").cannotCreate = "the person who connected Jira is not a Jira administrator";
    expect(await sweepCreatedContainers(db, deps, new Date())).toEqual({ created: 0, failed: 1 });
    fakes.get("jira").cannotCreate = null;
    expect(await sweepCreatedContainers(db, deps, minutes(30))).toEqual({ created: 0, failed: 0 });
    await db.update(org).set({ killSwitch: true });
    expect(await sweepCreatedContainers(db, deps, minutes(61))).toEqual({ created: 0, failed: 0 });
    await db.update(org).set({ killSwitch: false });
    expect(await sweepCreatedContainers(db, deps, minutes(62))).toEqual({ created: 1, failed: 0 });
  });
});

describe("board prefixes", () => {
  it("never takes a connected Jira project's key for a new repository's board", async () => {
    await connectTool(db, "jira", { externalId: "10000", key: "KAN", name: "Payments" });
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-8888-4c0a-9d6e-000000000001", litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: "/Users/sam/src/kanban-tool", branch: "first" });
    s.prompt("Set up the kanban tool.").agent("", [bash("git remote -v", "origin\tgit@github.com:acme/kanban-tool.git (fetch)\norigin\tgit@github.com:acme/kanban-tool.git (push)"), edit("README.md")]).agent("Done.");
    await replay(db, s.records);
    // Filed under the directory's name until git output names the repository in full.
    const [t] = await db.select().from(team).innerJoin(teamRepo, eq(teamRepo.teamId, team.id)).where(like(teamRepo.repo, "%kanban-tool"));
    expect(t.team.keyPrefix).not.toBe("KAN");
    expect(t.team.keyPrefix).toBe("KT");
  });
});
