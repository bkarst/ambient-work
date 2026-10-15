// Connecting real tools through the dashboard's own mutations (spec/pms-integration.md § Connection
// lifecycle): the credential is tested by the real adapter before anything is stored, the tool's
// projects or boards are listed and picked, and disconnecting removes the connection. Runs only with
// LIVE=1 and the TEST_JIRA_* and TEST_MONDAY_* settings:
//
//   cd apps/web && LIVE=1 TEST_JIRA_PROJECT=KAN TEST_MONDAY_BOARD=<id> node --env-file=../../.env node_modules/vitest/vitest.mjs run test/live-integrations.test.ts
import { auditLog, membership, pmsConnection, pmsContainer, team, user } from "@ambiently/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { db, pg } from "@/lib/db";
import { integrations, offeredContainers } from "@/lib/integration-queries";
import { connectTool, disconnectTool, setContainers } from "@/lib/integration-mutations";
import { resetFakes } from "@/lib/integrations";
import type { Viewer } from "@/lib/viewer";

const env = process.env;
const enabled = env.LIVE === "1" && !!env.TEST_JIRA_CLIENT_ID && !!env.TEST_JIRA_CLIENT_SECRET && !!env.TEST_JIRA_PROJECT && !!env.TEST_MONDAY_TOKEN && !!env.TEST_MONDAY_BOARD;

async function viewerFor(email: string): Promise<Viewer> {
  const [u] = await db.select().from(user).where(eq(user.email, email));
  const teams = await db.select().from(team).where(eq(team.orgId, u.orgId));
  const roles = new Map((await db.select().from(membership).where(eq(membership.userId, u.id))).map((m) => [m.teamId, m.role]));
  return { id: u.id, orgId: u.orgId, name: u.name, email: u.email, orgRole: u.orgRole, teams: teams.map((t) => ({ id: t.id, name: t.name, keyPrefix: t.keyPrefix, role: roles.get(t.id) ?? null, promptVisibility: t.promptVisibility })) };
}

describe.skipIf(!enabled)("connecting real tools from the dashboard", () => {
  beforeAll(async () => {
    await runMigrations(env.AMBIENT_DATABASE_URL);
    await db.execute(sql`truncate org cascade`);
    await seed(db);
    // The test configuration turns the fakes on; this file is about the real adapters.
    env.AMBIENT_PMS_FAKE = "";
    expect(resetFakes()).toBeNull();
  });
  // A case that fails part way leaves its connection behind; the next starts without it. Neither tool keeps anything of a connection made here.
  beforeEach(async () => {
    await db.delete(pmsConnection);
  });
  afterAll(async () => {
    env.AMBIENT_PMS_FAKE = "1";
    resetFakes();
    await pg.end();
  });

  it("connects a Jira site from its service account's credential, picks a project, and disconnects", async () => {
    const dana = await viewerFor("dana@acme.test");
    // The admin types the site; the adapter finds its cloud id from what the credential reaches.
    const out = await connectTool(dana, { tool: "jira", name: "whatever-the-admin-typed.atlassian.net", credential: `${env.TEST_JIRA_CLIENT_ID}:${env.TEST_JIRA_CLIENT_SECRET}` });
    expect(out.containers.map((c) => c.key)).toContain(env.TEST_JIRA_PROJECT);
    expect(out.webhook).toEqual({ url: expect.stringContaining(`/api/v1/integrations/${out.connectionId}`), secret: expect.any(String) });
    const [row] = await db.select().from(pmsConnection).where(eq(pmsConnection.id, out.connectionId));
    expect(row).toMatchObject({ tool: "jira", tenantId: expect.stringMatching(/^[0-9a-f-]{36}$/), name: expect.stringMatching(/\.atlassian\.net$/) });
    expect(row.credential).not.toContain(env.TEST_JIRA_CLIENT_SECRET!);
    const project = out.containers.find((c) => c.key === env.TEST_JIRA_PROJECT)!;
    await setContainers(dana, { connectionId: out.connectionId, containers: [{ externalId: project.externalId }] });
    expect((await integrations(dana)).find((c) => c.id === out.connectionId)!.containers).toEqual([expect.objectContaining({ key: env.TEST_JIRA_PROJECT, mode: "pull" })]);
    expect((await offeredContainers(dana, out.connectionId)).offered.find((c) => c.key === env.TEST_JIRA_PROJECT)).toMatchObject({ connected: true });
    // A wrong secret is refused before anything is stored.
    await expect(connectTool(dana, { tool: "jira", name: "x", credential: `${env.TEST_JIRA_CLIENT_ID}:wrong` })).rejects.toThrow(/refused the authorization/);
    await disconnectTool(dana, out.connectionId, true);
    expect(await db.select().from(pmsConnection)).toHaveLength(0);
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "integration.connect")))).toHaveLength(1);
  }, 60_000);

  it("connects a monday.com account from a token, picks a board with its columns, and disconnects", async () => {
    const dana = await viewerFor("dana@acme.test");
    const out = await connectTool(dana, { tool: "monday", name: "acme", credential: env.TEST_MONDAY_TOKEN! });
    // monday.com's webhooks are made by Ambiently, so no URL or secret is handed to the admin.
    expect(out.webhook).toBeNull();
    const board = out.containers.find((c) => c.externalId === env.TEST_MONDAY_BOARD)!;
    expect(board.fields?.some((f) => f.type === "status")).toBe(true);
    // The dashboard here is not reachable from monday.com, so the board's webhooks cannot answer its challenge: setContainers logs that and connects the board anyway.
    await setContainers(dana, { connectionId: out.connectionId, containers: [{ externalId: board.externalId }] });
    const [k] = await db.select().from(pmsContainer).where(eq(pmsContainer.connectionId, out.connectionId));
    expect(k).toMatchObject({ externalId: board.externalId, statusField: board.fields!.find((f) => f.type === "status")!.id, webhookIds: [] });
    await disconnectTool(dana, out.connectionId, true);
    expect(await db.select().from(pmsConnection)).toHaveLength(0);
  }, 60_000);
});
