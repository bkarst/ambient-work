// Pull mode end to end against a real Jira site (spec/pms-integration.md § How an association gets
// made, § What Ambiently writes to Jira): a session on a branch named after a real issue is linked
// to it by the association step, and the link step writes Ambiently's remote link onto that issue;
// disconnecting removes it again. Live only (see test/live/jira.test.ts for how to run it); uses the
// test database and makes one issue in TEST_JIRA_PROJECT, deleted at the end.
import { randomBytes } from "node:crypto";
import { pmsConnection, pmsContainer, task, taskWorkItem, workItem } from "@ambiently/db";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { sweepAssociations } from "../../src/integrations/associate";
import { disconnect } from "../../src/integrations/connections";
import type { IntegrationDeps } from "../../src/integrations/deps";
import { JiraAdapter } from "../../src/integrations/jira";
import { sweepLinkWrites } from "../../src/integrations/links";
import { sealSecret } from "../../src/integrations/secrets";
import { WrappedKeyRing } from "../../src/payload-crypto";
import { bash, ClaudeCodeSim, edit } from "../../src/replay/sim";
import { replay, seededOrg, useDatabase } from "../db";

const env = process.env;
const enabled = env.LIVE === "1" && !!env.TEST_JIRA_CLIENT_ID && !!env.TEST_JIRA_CLIENT_SECRET && !!env.TEST_JIRA_PROJECT;
const db = useDatabase();

describe.skipIf(!enabled)("pull mode against a real Jira site", () => {
  const credential = `${env.TEST_JIRA_CLIENT_ID}:${env.TEST_JIRA_CLIENT_SECRET}`;
  const unique = `ambiently-e2e-${Date.now().toString(36)}`;
  let cloudId = "";
  let token = "";
  let issue: { id: string; key: string } | null = null;
  const raw = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${path}`, {
      method, headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  afterAll(async () => {
    if (issue) await raw("DELETE", `/issue/${issue.id}`);
  });

  it("links a session to the issue its branch names, writes the link onto it, and removes it on disconnect", async () => {
    // What connecting does: the credential is tested, then sealed with the org's key, bound to the connection.
    const tenant = await new JiraAdapter({ credential }).testCredential();
    cloudId = tenant.tenantId;
    const t = await fetch("https://auth.atlassian.com/oauth/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials", client_id: env.TEST_JIRA_CLIENT_ID, client_secret: env.TEST_JIRA_CLIENT_SECRET, audience: "api.atlassian.com" }),
    });
    token = ((await t.json()) as { access_token: string }).access_token;
    const project = (await new JiraAdapter({ credential, cloudId }).listContainers()).find((c) => c.key === env.TEST_JIRA_PROJECT)!;
    const types = (await raw("GET", `/issue/createmeta/${project.key}/issuetypes`)).body as { issueTypes: { id: string; name: string; subtask: boolean }[] };
    const type = types.issueTypes.find((x) => !x.subtask && /task/i.test(x.name)) ?? types.issueTypes.find((x) => !x.subtask)!;
    issue = (await raw("POST", "/issue", { fields: { project: { id: project.externalId }, issuetype: { id: type.id }, summary: `Ambiently end-to-end ${unique}`, labels: ["ambiently-capture"] } })).body;

    const orgId = await seededOrg(db);
    const keys = new WrappedKeyRing(db, randomBytes(32));
    const [c] = await db.insert(pmsConnection).values({ orgId, tool: "jira", tenantId: tenant.tenantId, name: tenant.name, state: "connected" }).returning();
    await db.update(pmsConnection).set({ credential: await sealSecret(keys, orgId, c.id, credential) }).where(eq(pmsConnection.id, c.id));
    expect((await db.select().from(pmsConnection))[0].credential).not.toContain(env.TEST_JIRA_CLIENT_SECRET!);
    await db.insert(pmsContainer).values({ orgId, connectionId: c.id, externalId: project.externalId, key: project.key, name: project.name });
    const deps: IntegrationDeps = { keys, fakes: null, dashboardUrl: "https://ambiently.example" };

    // An agent works on a branch named after the issue, as teams on Jira name branches.
    const branch = `${issue!.key.toLowerCase()}-retry-uploads`;
    const s = new ClaudeCodeSim({ sessionId: `5f0c2a9e-e2e0-4c0a-9d6e-${Date.now().toString().slice(-12)}`, litellmUserId: "user-dana", litellmTeamId: "team-payments", cwd: "/Users/dana/src/payments-api", branch });
    s.prompt("Uploads that time out are never retried. Add a retry with backoff.").agent("", [edit("src/uploads/client.py")]).agent("", [bash("pytest tests/uploads -q", "9 passed in 0.9s")]).agent("Added the retry.");
    await replay(db, s.records);
    const [tk] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(tk.branches).toContain(branch);

    const later = new Date(Date.now() + 10 * 60_000);
    expect(await sweepAssociations(db, deps, later)).toEqual({ linked: 1, suggested: 0 });
    const [link] = await db.select().from(taskWorkItem).where(eq(taskWorkItem.taskId, tk.id));
    expect(link).toMatchObject({ state: "linked", method: "branch" });
    const [w] = await db.select().from(workItem).where(eq(workItem.id, link.workItemId));
    expect(w).toMatchObject({ reference: issue!.key, externalId: issue!.id, title: `Ambiently end-to-end ${unique}`, statusCategory: "todo", statusLabel: "To Do" });

    expect(await sweepLinkWrites(db, deps, new Date(Date.now() + 30 * 60_000))).toMatchObject({ written: 1, failed: 0 });
    const links = ((await raw("GET", `/issue/${issue!.id}/remotelink`)).body as { globalId: string; object: { url: string; summary: string } }[]).filter((l) => l.globalId === `ambiently:work-item:${w.id}`);
    expect(links).toEqual([expect.objectContaining({ object: expect.objectContaining({ url: `https://ambiently.example/work-items/${w.id}`, summary: expect.stringMatching(/^1 agent task · \d+K? tokens · \$\d+\.\d\d estimated$/) }) })]);

    expect(await disconnect(db, deps, { connectionId: c.id, removeWritten: true, actorId: null })).toMatchObject({ linksRemoved: 1, linksFailed: 0, tasksAffected: 1 });
    expect(((await raw("GET", `/issue/${issue!.id}/remotelink`)).body as { globalId: string }[]).filter((l) => l.globalId.startsWith("ambiently:"))).toEqual([]);
  }, 120_000);
});
