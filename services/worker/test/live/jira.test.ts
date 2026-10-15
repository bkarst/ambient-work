// The Jira adapter against a real site (spec/pms-integration.md § Testing strategy, Live sandbox).
// Runs only with LIVE=1 and a service account's credentials, so the default test run never calls a
// tool:
//
//   cd services/worker && LIVE=1 node --env-file=../../.env node_modules/vitest/vitest.mjs run test/live/jira.test.ts
//
// TEST_JIRA_CLIENT_ID, TEST_JIRA_CLIENT_SECRET and TEST_JIRA_PROJECT (a project where the service
// account may create and delete issues). It makes one issue there, labeled ambiently-capture, and
// deletes it at the end.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContainerRef } from "../../src/integrations/adapter";
import { JiraAdapter } from "../../src/integrations/jira";

const env = process.env;
const enabled = env.LIVE === "1" && !!env.TEST_JIRA_CLIENT_ID && !!env.TEST_JIRA_CLIENT_SECRET && !!env.TEST_JIRA_PROJECT;

/** Retries a check that depends on Jira's search index catching up. */
async function eventually<T>(check: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > until) throw new Error("timed out waiting for Jira");
    await new Promise((r) => setTimeout(r, 2000));
  }
}

describe.skipIf(!enabled)("Jira adapter, live", () => {
  // Made when the tests run, not when the file loads, so a run without credentials skips cleanly.
  let jira: JiraAdapter;
  const unique = `ambiently-live-${Date.now().toString(36)}`;
  let cloudId = "";
  let token = "";
  let project: ContainerRef;
  let issue: { id: string; key: string };
  const raw = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3${path}`, {
      method, headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  beforeAll(async () => {
    jira = new JiraAdapter({ credential: `${env.TEST_JIRA_CLIENT_ID}:${env.TEST_JIRA_CLIENT_SECRET}` });
    const t = await jira.testCredential();
    cloudId = t.tenantId;
    const res = await fetch("https://auth.atlassian.com/oauth/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials", client_id: env.TEST_JIRA_CLIENT_ID, client_secret: env.TEST_JIRA_CLIENT_SECRET, audience: "api.atlassian.com" }),
    });
    token = ((await res.json()) as { access_token: string }).access_token;
    const containers = await jira.listContainers();
    project = containers.find((c) => c.key === env.TEST_JIRA_PROJECT)!;
    const types = (await raw("GET", `/issue/createmeta/${project.key}/issuetypes`)).body as { issueTypes: { id: string; name: string; subtask: boolean }[] };
    const type = types.issueTypes.find((x) => !x.subtask && /task/i.test(x.name)) ?? types.issueTypes.find((x) => !x.subtask)!;
    const created = await raw("POST", "/issue", { fields: { project: { id: project.externalId }, issuetype: { id: type.id }, summary: `Ambiently live test ${unique}`, labels: ["ambiently-capture"] } });
    expect(created.status).toBe(201);
    issue = created.body;
  }, 60_000);

  const pushed: string[] = [];
  afterAll(async () => {
    if (issue) await raw("DELETE", `/issue/${issue.id}`);
    for (const id of pushed) await raw("DELETE", `/issue/${id}`);
  });

  it("connects: names the site and lists the project", async () => {
    expect(await jira.testCredential()).toEqual({ tenantId: cloudId, name: expect.stringMatching(/\.atlassian\.net$/) });
    expect(project).toMatchObject({ key: env.TEST_JIRA_PROJECT, externalId: expect.stringMatching(/^\d+$/) });
  });

  it("fetches the issue by its key, in English, and ignores keys it does not have", async () => {
    const found = await jira.fetchWorkItems([issue.key, `${project.key}-999999`, "NOPE-1"], [project]);
    expect(found).toEqual([
      expect.objectContaining({ externalId: issue.id, reference: issue.key, title: `Ambiently live test ${unique}`, statusCategory: "todo", statusLabel: "To Do", containerExternalId: project.externalId }),
    ]);
    expect(found[0].url).toMatch(new RegExp(`^https://[^/]+\\.atlassian\\.net/browse/${issue.key}$`));
  });

  it("finds it among open items, by text, and when polling", async () => {
    await eventually(async () => (await jira.openWorkItems(project, new Date(Date.now() - 60 * 60_000))).some((i) => i.externalId === issue.id));
    await eventually(async () => (await jira.searchWorkItems(unique, [project])).some((i) => i.externalId === issue.id), 60_000);
    const polled = await eventually(async () => {
      const r = await jira.changesSince({}, [project]);
      return r.events.some((e) => e.kind === "work_item_changed" && e.item.externalId === issue.id) ? r : null;
    });
    expect(typeof polled.cursor.since).toBe("string");
  }, 120_000);

  it("writes one link, updates it in place, and clears it, twice without complaint", async () => {
    const target = { externalId: issue.id, containerExternalId: project.externalId, ambientlyId: `live-${unique}` };
    const read = async () => ((await raw("GET", `/issue/${issue.id}/remotelink`)).body as { globalId: string; object: { summary: string; url: string } }[]).filter((l) => l.globalId === `ambiently:work-item:live-${unique}`);
    await jira.writeLink(target, { tasks: 1, tokens: 12_000, cost: 0.04, url: "https://ambiently.example/work-items/live" });
    expect((await read()).map((l) => l.object.summary)).toEqual(["1 agent task · 12K tokens · $0.04 estimated"]);
    await jira.writeLink(target, { tasks: 3, tokens: 2_400_000, cost: 8.1, url: "https://ambiently.example/work-items/live" });
    expect((await read()).map((l) => l.object.summary)).toEqual(["3 agent tasks · 2.4M tokens · $8.10 estimated"]);
    await jira.clearLink(target);
    expect(await read()).toEqual([]);
    await expect(jira.clearLink(target)).resolves.toBeUndefined();
    expect(jira.budget().remaining).toEqual(expect.any(Number));
  }, 60_000);

  it("push mode: reads what creating needs, creates an issue with an ADF description, edits it and moves it to Done", async () => {
    const req = await jira.pushRequirements(project);
    expect(req.tool).toBe("jira");
    if (req.tool !== "jira") return;
    expect(req.requiredFields.filter((f) => f.kind === "unsupported")).toEqual([]);
    const item = await jira.createWorkItem({ ...project, pushSettings: { issueType: req.issueType } }, {
      title: `Ambiently push live test ${unique}`, description: "Created by the live test.\nOn a second line.\n\nSecond paragraph.", status: "in_progress", url: "https://ambiently.example/board?task=LIVE-1",
    });
    pushed.push(item.externalId);
    expect(item).toMatchObject({ reference: expect.stringMatching(new RegExp(`^${project.key}-\\d+$`)), statusCategory: "in_progress" });
    const read = async () => (await raw("GET", `/issue/${item.externalId}?fields=summary,status,labels,description`)).body as { fields: { summary: string; labels: string[]; status: { statusCategory: { key: string } }; description: { content: { content?: { type: string; text?: string }[] }[] } } };
    const first = await read();
    expect(first.fields.labels).toEqual(["ambiently"]);
    expect(first.fields.status.statusCategory.key).toBe("indeterminate");
    expect(JSON.stringify(first.fields.description)).toContain("https://ambiently.example/board?task=LIVE-1");
    // Jira keeps a line break within a paragraph as ADF's hardBreak.
    expect(first.fields.description.content[0].content?.map((n) => n.type)).toEqual(["text", "hardBreak", "text"]);
    const target = { externalId: item.externalId, containerExternalId: project.externalId, ambientlyId: "live" };
    expect(await jira.updateWorkItem(target, { title: `Ambiently push live test ${unique} (renamed)`, status: "completed" })).toEqual({ linkWritten: false, statusRefused: false });
    const second = await read();
    expect(second.fields.summary).toBe(`Ambiently push live test ${unique} (renamed)`);
    expect(second.fields.status.statusCategory.key).toBe("done");
  }, 60_000);
});
