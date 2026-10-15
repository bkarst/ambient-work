// The Jira adapter against responses captured from a real site (test/fixtures/jira-v3-kan-captured-2026-10-15.json):
// what it sends (headers, JQL, the remote link) and how it reads what comes back, failures included.
// Nothing here calls Jira; test/live/jira.test.ts does, when credentials are set.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ToolError } from "../src/integrations/adapter";
import { JiraAdapter, resetJiraState } from "../src/integrations/jira";
import { FIXTURES } from "./capture/common";

type Step = { name: string; status: number; body: unknown };
const capture = JSON.parse(readFileSync(join(FIXTURES, "jira-v3-kan-captured-2026-10-15.json"), "utf8")) as { steps: Step[] };
const body = (name: string) => capture.steps.find((s) => s.name === name)!.body;
const CLOUD = "00000000-0000-0000-0000-00000000c10d";
const API = `https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3`;

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that answers from a routing table and keeps every request. */
function stub(routes: [method: string, path: RegExp, answer: (req: Sent) => { status?: number; body?: unknown; headers?: Record<string, string> }][]) {
  const sent: Sent[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const req: Sent = { method: init?.method ?? "GET", url: String(url), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    sent.push(req);
    const route = routes.find(([m, p]) => m === req.method && p.test(req.url));
    if (!route) return new Response(JSON.stringify({ errorMessages: [`no route for ${req.method} ${req.url}`] }), { status: 404 });
    const a = route[2](req);
    const status = a.status ?? 200;
    return new Response(status === 204 || a.body === undefined ? null : JSON.stringify(a.body), { status, headers: { "content-type": "application/json", ...a.headers } });
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

const TOKEN: [string, RegExp, () => { body: unknown }] = ["POST", /auth\.atlassian\.com\/oauth\/token$/, () => ({ body: { access_token: "token-1", expires_in: 3600, token_type: "Bearer" } })];
const SITES: [string, RegExp, () => { body: unknown }] = ["GET", /accessible-resources$/, () => ({ body: body("accessible resources") })];
const KAN = { externalId: "10000", key: "KAN", name: "Payments" };
const item = { externalId: "10008", containerExternalId: "10000", ambientlyId: "wi-1" };

beforeEach(() => resetJiraState());

describe("connecting", () => {
  it("exchanges the client credentials, finds the site, checks the account can use Jira, and asks for labels in a language", async () => {
    const { fetch, sent } = stub([TOKEN, SITES, ["GET", /\/myself$/, () => ({ body: body("myself") })]]);
    const jira = new JiraAdapter({ credential: "client-id:client-secret", site: "acme.atlassian.net", fetch });
    expect(await jira.testCredential()).toEqual({ tenantId: CLOUD, name: "acme.atlassian.net" });
    expect(sent[0].body).toEqual({ grant_type: "client_credentials", client_id: "client-id", client_secret: "client-secret", audience: "api.atlassian.com" });
    const me = sent.find((r) => r.url.endsWith("/myself"))!;
    expect(me.headers).toMatchObject({ authorization: "Bearer token-1", "x-force-accept-language": "true", "accept-language": "en-US" });
    // A GET carries no Content-Type; everything else does (Jira refuses a DELETE without one).
    expect(me.headers["content-type"]).toBeUndefined();
  });

  it("says plainly when the credential is refused, reaches no site, or is not id:secret", async () => {
    const refused = stub([["POST", /oauth\/token$/, () => ({ status: 401, body: { error: "access_denied", error_description: "Unauthorized" } })]]);
    await expect(new JiraAdapter({ credential: "a:b", fetch: refused.fetch }).testCredential()).rejects.toMatchObject({ failure: "auth", message: expect.stringContaining("access_denied") });
    const noSite = stub([TOKEN, ["GET", /accessible-resources$/, () => ({ body: [] })]]);
    await expect(new JiraAdapter({ credential: "a:b", fetch: noSite.fetch }).testCredential()).rejects.toThrow(/reaches no Jira site/);
    expect(() => new JiraAdapter({ credential: "just-a-token" })).toThrow(ToolError);
  });

  it("never answers a different secret from a token the right one got", async () => {
    const { fetch, sent } = stub([
      ["POST", /oauth\/token$/, (req) => ((req.body as { client_secret: string }).client_secret === "right" ? { body: { access_token: "token-1", expires_in: 3600 } } : { status: 401, body: { error: "access_denied" } })],
      SITES,
      ["GET", /\/myself$/, () => ({ body: body("myself") })],
    ]);
    await new JiraAdapter({ credential: "client-id:right", site: "acme.atlassian.net", fetch }).testCredential();
    await expect(new JiraAdapter({ credential: "client-id:wrong", site: "acme.atlassian.net", fetch }).testCredential()).rejects.toMatchObject({ failure: "auth" });
    expect(sent.filter((r) => r.url.endsWith("/oauth/token"))).toHaveLength(2);
  });

  it("keeps a token for its hour instead of asking again on every call", async () => {
    const { fetch, sent } = stub([TOKEN, ["GET", /\/project\/search/, () => ({ body: body("projects") })]]);
    const jira = new JiraAdapter({ credential: "a:b", cloudId: CLOUD, site: "acme.atlassian.net", fetch });
    await jira.listContainers();
    await new JiraAdapter({ credential: "a:b", cloudId: CLOUD, site: "acme.atlassian.net", fetch }).listContainers();
    expect(sent.filter((r) => r.url.includes("oauth/token"))).toHaveLength(1);
  });
});

describe("reading", () => {
  const jira = (routes: Parameters<typeof stub>[0]) => {
    const s = stub([TOKEN, ...routes]);
    return { ...s, jira: new JiraAdapter({ credential: "a:b", cloudId: CLOUD, site: "acme.atlassian.net", fetch: s.fetch }) };
  };

  it("lists projects as containers", async () => {
    const { jira: j } = jira([["GET", /\/project\/search/, () => ({ body: body("projects") })]]);
    // The site had two projects when it was captured: KAN, and the company-managed AC.
    expect(await j.listContainers()).toEqual([{ externalId: "10001", key: "AC", name: "Ambiently capture" }, { externalId: "10000", key: "KAN", name: "Payments" }]);
  });

  it("fetches only keys in connected projects, in one bulk call, and reads each issue's fields", async () => {
    const issue = body("read issue");
    const { jira: j, sent } = jira([["POST", /\/issue\/bulkfetch$/, () => ({ body: { issues: [issue], issueErrors: [] } })]]);
    const found = await j.fetchWorkItems(["kan-7", "OPS-1", "not a key", "KAN-7"], [KAN]);
    expect(sent.at(-1)!.body).toEqual({ issueIdsOrKeys: ["KAN-7"], fields: ["summary", "status", "assignee", "updated", "project"] });
    expect(found).toEqual([
      expect.objectContaining({
        externalId: "10008", containerExternalId: "10000", reference: "KAN-7", url: "https://acme.atlassian.net/browse/KAN-7",
        title: expect.stringContaining("Ambiently stage 1 capture"), statusCategory: "todo", statusLabel: "To Do", assignees: [], updatedAt: expect.any(Date),
      }),
    ]);
    // No key in a connected project: no call at all.
    const before = sent.length;
    expect(await j.fetchWorkItems(["OPS-1"], [KAN])).toEqual([]);
    expect(sent.length).toBe(before);
  });

  it("asks for open items by status category id and a relative time, and quotes a text search", async () => {
    const { jira: j, sent } = jira([["POST", /\/search\/jql$/, () => ({ body: body("search after create") })]]);
    // Just under two hours ago: the adapter rounds up to whole minutes, so a moment's delay still asks for 120.
    const open = await j.openWorkItems(KAN, new Date(Date.now() - 2 * 60 * 60_000 + 30_000));
    expect((sent.at(-1)!.body as { jql: string }).jql).toBe("project = 10000 AND statusCategory != 3 AND updated >= -120m ORDER BY updated DESC");
    expect(open.map((i) => i.reference)).toEqual(["KAN-7"]);
    await j.searchWorkItems('retry "uploads" \\ now', [KAN]);
    expect((sent.at(-1)!.body as { jql: string }).jql).toBe('project in (10000) AND text ~ "retry \\"uploads\\" \\\\ now" ORDER BY updated DESC');
  });

  it("polls what changed since its cursor, with a minute of overlap, and starts with the last 15 minutes", async () => {
    const { jira: j, sent } = jira([["POST", /\/search\/jql$/, () => ({ body: body("search after create") })]]);
    const first = await j.changesSince({}, [KAN]);
    expect((sent.at(-1)!.body as { jql: string }).jql).toBe("project in (10000) AND updated >= -15m ORDER BY updated ASC");
    expect(first.events).toEqual([expect.objectContaining({ kind: "work_item_changed", containerExternalId: "10000", item: expect.objectContaining({ reference: "KAN-7" }) })]);
    await j.changesSince({ since: new Date(Date.now() - 5 * 60_000).toISOString() }, [KAN]);
    expect((sent.at(-1)!.body as { jql: string }).jql).toBe("project in (10000) AND updated >= -6m ORDER BY updated ASC");
    expect(typeof first.cursor.since).toBe("string");
  });
});

describe("writing the link", () => {
  it("writes one remote link named by Ambiently's work item, updated in place, and clears it, gone or not", async () => {
    const { fetch, sent } = stub([
      TOKEN,
      ["POST", /\/issue\/10008\/remotelink$/, () => ({ status: 201, body: body("remote link create") })],
      ["DELETE", /\/issue\/10008\/remotelink\?globalId=ambiently%3Awork-item%3Awi-1$/, () => ({ status: 204 })],
      ["DELETE", /\/issue\/10009\/remotelink/, () => ({ status: 404, body: { errorMessages: [] } })],
    ]);
    const j = new JiraAdapter({ credential: "a:b", cloudId: CLOUD, site: "acme.atlassian.net", fetch });
    await j.writeLink(item, { tasks: 2, tokens: 40_000, cost: 0.11, url: "https://dash/work-items/wi-1" });
    const write = sent.at(-1)!;
    expect(write.headers["content-type"]).toBe("application/json");
    expect(write.body).toEqual({
      globalId: "ambiently:work-item:wi-1",
      application: { type: "com.ambiently", name: "Ambiently" },
      relationship: "tracked by",
      object: { url: "https://dash/work-items/wi-1", title: "Ambiently", summary: "2 agent tasks · 40K tokens · $0.11 estimated" },
    });
    await j.clearLink(item);
    expect(sent.at(-1)!.headers["content-type"]).toBe("application/json");
    await expect(j.clearLink({ ...item, externalId: "10009" })).resolves.toBeUndefined();
    // A service account cannot register webhooks; an admin makes one.
    expect(await j.registerWebhooks([{ externalId: "10001", key: "PAY", name: "Payments" }], "https://hooks.example/x")).toEqual({});
  });
});

describe("push mode", () => {
  const ac = JSON.parse(readFileSync(join(FIXTURES, "jira-v3-ac-captured-2026-10-15.json"), "utf8")) as { steps: Step[] };
  const acBody = (name: string) => ac.steps.find((s) => s.name === name)!.body;
  const PUSH = { externalId: "10000", key: "KAN", name: "Payments", pushSettings: { issueType: "10003", requiredFields: { customfield_10043: "Web" } } };
  const transitions = { transitions: [
    { id: "11", name: "Backlog", to: { name: "Backlog", statusCategory: { key: "new" } } },
    { id: "31", name: "Start", to: { name: "In Progress", statusCategory: { key: "indeterminate" } } },
    { id: "41", name: "Finish", to: { name: "Done", statusCategory: { key: "done" } } },
  ] };
  const site = (routes: Parameters<typeof stub>[0]) => {
    const { fetch, sent } = stub([TOKEN, SITES, ...routes]);
    return { j: new JiraAdapter({ credential: "a:b", cloudId: CLOUD, site: "acme.atlassian.net", fetch }), sent };
  };

  it("creates an issue with its summary, an ADF description linking the task, the label and the required fields, then moves it into its status's category", async () => {
    const { j, sent } = site([
      ["POST", /\/rest\/api\/3\/issue$/, () => ({ status: 201, body: { id: "10015", key: "KAN-15" } })],
      ["GET", /\/issue\/10015\?fields=status$/, () => ({ body: { fields: { status: { name: "To Do", statusCategory: { key: "new" } } } } })],
      ["GET", /\/issue\/10015\/transitions$/, () => ({ body: transitions })],
      ["POST", /\/issue\/10015\/transitions$/, () => ({ status: 204 })],
    ]);
    const item = await j.createWorkItem(PUSH, { title: "Round cart totals", description: "First paragraph.\n\nSecond.", status: "in_progress", url: "https://dash/board?task=WEB-2" });
    expect(sent.find((r) => r.method === "POST" && r.url.endsWith("/issue"))!.body).toEqual({
      fields: {
        customfield_10043: "Web", project: { id: "10000" }, issuetype: { id: "10003" }, summary: "Round cart totals", labels: ["ambiently"],
        description: { type: "doc", version: 1, content: [
          { type: "paragraph", content: [{ type: "text", text: "First paragraph." }] },
          { type: "paragraph", content: [{ type: "text", text: "Second." }] },
          { type: "paragraph", content: [{ type: "text", text: "Agent work in Ambiently", marks: [{ type: "link", attrs: { href: "https://dash/board?task=WEB-2" } }] }] },
        ] },
      },
    });
    expect(sent.find((r) => r.url.endsWith("/transitions") && r.method === "POST")!.body).toEqual({ transition: { id: "31" } });
    expect(item).toMatchObject({ externalId: "10015", reference: "KAN-15", url: "https://acme.atlassian.net/browse/KAN-15", statusCategory: "in_progress", statusLabel: "In Progress" });
  });

  it("keeps an issue it created when moving it fails: a refusal says so, a burst limit leaves the move for the next write", async () => {
    let move: { status: number; body?: unknown } = { status: 400, body: { errors: { resolution: "required" } } };
    const { j, sent } = site([
      ["POST", /\/rest\/api\/3\/issue$/, () => ({ status: 201, body: { id: "10015", key: "KAN-15" } })],
      ["GET", /\/issue\/10015\?fields=status$/, () => ({ body: { fields: { status: { name: "To Do", statusCategory: { key: "new" } } } } })],
      ["GET", /\/issue\/10015\/transitions$/, () => ({ body: transitions })],
      ["POST", /\/issue\/10015\/transitions$/, () => move],
    ]);
    const fields = { title: "Round cart totals", description: "Rounds half-cents.\n- like invoices\n- per line", status: "in_progress" as const };
    expect(await j.createWorkItem(PUSH, fields)).toMatchObject({ reference: "KAN-15", statusCategory: "todo", statusRefused: true });
    // A line break within a paragraph is a hardBreak: no text node carries a newline.
    expect((sent.find((r) => r.method === "POST" && r.url.endsWith("/issue"))!.body as { fields: { description: { content: unknown[] } } }).fields.description.content[0]).toEqual({
      type: "paragraph", content: [{ type: "text", text: "Rounds half-cents." }, { type: "hardBreak" }, { type: "text", text: "- like invoices" }, { type: "hardBreak" }, { type: "text", text: "- per line" }],
    });
    // Jira's burst limit while moving it: the issue is still returned, not thrown away, and the move is not marked refused.
    move = { status: 429, body: {} };
    expect(await j.createWorkItem(PUSH, fields)).toMatchObject({ reference: "KAN-15", statusCategory: "todo", statusRefused: false });
  });

  it("edits the summary and description in one call, moves nothing already in place, and reports a transition the workflow refuses", async () => {
    let category = "indeterminate";
    const { j, sent } = site([
      ["PUT", /\/issue\/10015$/, () => ({ status: 204 })],
      ["GET", /\/issue\/10015\?fields=status$/, () => ({ body: { fields: { status: { name: "In Progress", statusCategory: { key: category } } } } })],
      ["GET", /\/issue\/10015\/transitions$/, () => ({ body: { transitions: transitions.transitions.filter((t) => t.to.statusCategory.key !== "done") } })],
      ["POST", /\/issue\/10015\/transitions$/, () => ({ status: 400, body: { errors: { resolution: "required" } } })],
    ]);
    const target = { externalId: "10015", containerExternalId: "10000", ambientlyId: "wi-1" };
    expect(await j.updateWorkItem(target, { title: "Renamed", description: "Text", url: "https://dash/x", status: "tested" })).toEqual({ linkWritten: false, statusRefused: false });
    expect(sent.find((r) => r.method === "PUT")!.body).toMatchObject({ fields: { summary: "Renamed", description: { type: "doc" } } });
    expect(sent.filter((r) => r.method === "POST" && r.url.endsWith("/transitions"))).toHaveLength(0);
    // No transition into Done offered: refused, not thrown.
    expect(await j.updateWorkItem(target, { status: "completed" })).toEqual({ linkWritten: false, statusRefused: true });
    category = "new";
  });

  it("asks what switching needs: the Task type, and the fields it requires on create that have no default", async () => {
    const { j } = site([
      ["GET", /\/issue\/createmeta\/AC\/issuetypes$/, () => ({ body: acBody("createmeta issue types") })],
      ["GET", /\/issue\/createmeta\/AC\/issuetypes\/\d+/, () => ({ body: acBody("createmeta fields") })],
    ]);
    const req = await j.pushRequirements({ externalId: "10001", key: "AC", name: "Ambiently capture" });
    expect(req.tool).toBe("jira");
    if (req.tool !== "jira") return;
    expect(req.issueTypes.length).toBeGreaterThan(1);
    expect(req.issueTypes.find((t) => t.id === req.issueType)).toBeTruthy();
    expect(req.requiredFields).toEqual([{ id: "customfield_10043", name: expect.any(String), kind: "text" }]);
  });
});

describe("a project for each repository", () => {
  const appTokens = () => ({ kind: "oauth" as const, token: async () => "app-token", renew: async () => "app-token" });
  const PROJECTS = { values: [{ id: "10000", key: "KAN", name: "Payments", description: "" }, { id: "10003", key: "CA", name: "Card audit", description: "" }], isLast: true };
  const TYPES = { issueTypes: [{ id: "10010", name: "Task", untranslatedName: "Task", subtask: false }] };

  it("creates a team-managed Kanban project led by the person who authorized the app, with the first key not taken, and the marker in its description", async () => {
    let attempts = 0;
    const { fetch, sent } = stub([
      SITES,
      ["GET", /\/project\/search/, () => ({ body: PROJECTS })],
      ["GET", /\/myself$/, () => ({ body: { accountId: "557058:admin" } })],
      // The first key free on paper was taken a moment ago.
      ["POST", /\/rest\/api\/3\/project$/, () => (++attempts === 1 ? { status: 400, body: { errors: { projectKey: "taken" } } } : { status: 201, body: { id: 10012, key: "CHEC" } })],
      ["GET", /\/issue\/createmeta\/CHEC\/issuetypes$/, () => ({ body: TYPES })],
      ["GET", /\/issue\/createmeta\/CHEC\/issuetypes\/10010/, () => ({ body: { fields: [{ fieldId: "summary", name: "Summary", required: true }] } })],
    ]);
    const jira = new JiraAdapter({ tokens: appTokens(), site: "acme.atlassian.net", fetch });
    const out = await jira.ensureContainerFor("acme/checkout-api", { name: "checkout-api", avoidKeys: new Set(["CHE"]) });
    const posts = sent.filter((r) => r.method === "POST" && r.url.endsWith("/project")).map((r) => r.body as Record<string, string>);
    // The initials CA are taken on the site and CHE by a board, so the first try is CHEC; Jira refused it, so the second is another key.
    expect(posts[0]).toMatchObject({ key: "CHEC", name: "checkout-api", projectTypeKey: "software", projectTemplateKey: "com.pyxis.greenhopper.jira:gh-simplified-agility-kanban", leadAccountId: "557058:admin", description: expect.stringContaining("Ambiently: acme/checkout-api") });
    expect(posts[1].key).not.toBe(posts[0].key);
    expect(out).toEqual({ container: { externalId: "10012", key: "CHEC", name: "checkout-api" }, pushSettings: { issueType: "10010" }, created: true });
  });

  it("finds the project it made before by the marker, and names a project after the repository only if no one else has", async () => {
    const { fetch, sent } = stub([
      SITES,
      ["GET", /\/project\/search/, () => ({ body: { values: [{ id: "10012", key: "CHEC", name: "checkout-api", description: "Ambiently: acme/checkout-api. Created by Ambiently." }], isLast: true } })],
      ["GET", /\/issue\/createmeta\/CHEC\/issuetypes$/, () => ({ body: TYPES })],
      ["GET", /\/issue\/createmeta\/CHEC\/issuetypes\/10010/, () => ({ body: { fields: [] } })],
    ]);
    const out = await new JiraAdapter({ tokens: appTokens(), site: "acme.atlassian.net", fetch }).ensureContainerFor("acme/checkout-api", { name: "checkout-api", avoidKeys: new Set() });
    expect(out).toMatchObject({ created: false, container: { key: "CHEC" } });
    expect(sent.some((r) => r.method === "POST")).toBe(false);

    const named = stub([
      SITES,
      ["GET", /\/project\/search/, () => ({ body: { values: [{ id: "10001", key: "SHOP", name: "Shop", description: "" }], isLast: true } })],
      ["GET", /\/myself$/, () => ({ body: { accountId: "a" } })],
      ["POST", /\/project$/, () => ({ status: 201, body: { id: 10020, key: "SHO" } })],
      ["GET", /\/issue\/createmeta\/SHO\/issuetypes$/, () => ({ body: TYPES })],
      ["GET", /\/issue\/createmeta\/SHO\/issuetypes\/10010/, () => ({ body: { fields: [{ fieldId: "customfield_1", name: "Team", required: true, schema: { type: "string" } }] } })],
    ]);
    const shop = await new JiraAdapter({ tokens: appTokens(), site: "acme.atlassian.net", fetch: named.fetch }).ensureContainerFor("acme/shop", { name: "shop", avoidKeys: new Set() });
    expect((named.sent.find((r) => r.method === "POST")!.body as { name: string }).name).toBe("shop (Ambiently)");
    // A required field Ambiently cannot fill: connected, but not pushing.
    expect(shop.pushSettings).toBeNull();
  });

  it("can create projects only through the app, as a Jira administrator, with the configuration scope granted", async () => {
    const route = (admin: boolean, scopes: string[]) => stub([
      ["GET", /accessible-resources$/, () => ({ body: [{ id: CLOUD, url: "https://acme.atlassian.net", name: "acme", scopes }] })],
      ["GET", /\/mypermissions/, () => ({ body: { permissions: { ADMINISTER: { havePermission: admin } } } })],
    ]);
    const all = ["read:jira-work", "manage:jira-configuration"];
    expect(await new JiraAdapter({ tokens: appTokens(), site: "acme.atlassian.net", fetch: route(true, all).fetch }).canCreateContainers()).toBeNull();
    expect(await new JiraAdapter({ tokens: appTokens(), site: "acme.atlassian.net", fetch: route(false, all).fetch }).canCreateContainers()).toMatch(/not a Jira administrator/);
    expect(await new JiraAdapter({ tokens: appTokens(), site: "acme.atlassian.net", fetch: route(true, ["read:jira-work"]).fetch }).canCreateContainers()).toMatch(/reconnect/);
    expect(await new JiraAdapter({ credential: "a:b", cloudId: CLOUD, site: "acme.atlassian.net", fetch: route(true, all).fetch }).canCreateContainers()).toMatch(/Ambiently's Jira app/);
  });
});

describe("as Ambiently's OAuth app", () => {
  /** A token source as a connection's would be: it renews into the next token in line. */
  function appTokens(...values: string[]) {
    let i = 0;
    const renewed: string[] = [];
    return { kind: "oauth" as const, renewed, token: async () => values[i], renew: async () => (renewed.push(values[++i]), values[i]) };
  }

  it("registers one webhook for the connected projects, removes and renews exactly those ids", async () => {
    const { fetch, sent } = stub([
      SITES,
      ["POST", /\/rest\/api\/3\/webhook$/, () => ({ body: { webhookRegistrationResult: [{ createdWebhookId: 1001 }] } })],
      ["DELETE", /\/rest\/api\/3\/webhook$/, () => ({ status: 202 })],
      ["PUT", /\/rest\/api\/3\/webhook\/refresh$/, () => ({ body: { expirationDate: "2026-11-14T12:00:00.000+0000" } })],
    ]);
    const jira = new JiraAdapter({ tokens: appTokens("app-token"), site: "acme.atlassian.net", fetch });
    const AC = { externalId: "10001", key: "AC", name: "Capture" };
    expect(await jira.registerWebhooks([KAN, AC], "https://hooks.example/api/v1/integrations/c-1")).toEqual({ "10000": ["1001"], "10001": ["1001"] });
    const made = sent.find((r) => r.method === "POST" && r.url.endsWith("/webhook"))!;
    expect(made.headers.authorization).toBe("Bearer app-token");
    expect(made.body).toEqual({ url: "https://hooks.example/api/v1/integrations/c-1", webhooks: [{ events: ["jira:issue_created", "jira:issue_updated", "jira:issue_deleted"], jqlFilter: 'project in ("KAN", "AC")' }] });
    await jira.refreshWebhooks([{ ...KAN, webhookIds: ["1001"] }, { ...AC, webhookIds: ["1001"] }]);
    expect(sent.find((r) => r.method === "PUT")!.body).toEqual({ webhookIds: [1001] });
    await jira.removeWebhooks([{ ...KAN, webhookIds: ["1001"] }, { ...AC, webhookIds: ["1001"] }]);
    expect(sent.find((r) => r.method === "DELETE")!.body).toEqual({ webhookIds: [1001] });
  });

  it("says why when Jira will not register the webhook", async () => {
    const { fetch } = stub([SITES, ["POST", /\/webhook$/, () => ({ body: { webhookRegistrationResult: [{ errors: ["The URL must use the same base URL as the app"] }] } })]]);
    await expect(new JiraAdapter({ tokens: appTokens("t"), site: "acme.atlassian.net", fetch }).registerWebhooks([KAN], "https://hooks.example/x")).rejects.toMatchObject({ failure: "refused", message: expect.stringContaining("same base URL") });
  });

  it("asks once more with a renewed token when Jira refuses one, and fails as the credential's when the renewed one is refused too", async () => {
    let calls = 0;
    const { fetch, sent } = stub([SITES, ["GET", /\/myself$/, (req) => (++calls && req.headers.authorization === "Bearer t-2" ? { body: body("myself") } : { status: 401, body: {} })]]);
    const tokens = appTokens("t-1", "t-2");
    const jira = new JiraAdapter({ tokens, site: "acme.atlassian.net", fetch });
    expect(await jira.testCredential()).toEqual({ tenantId: CLOUD, name: "acme.atlassian.net" });
    expect(tokens.renewed).toEqual(["t-2"]);
    expect(sent.filter((r) => r.url.endsWith("/myself")).map((r) => r.headers.authorization)).toEqual(["Bearer t-1", "Bearer t-2"]);
    const never = stub([SITES, ["GET", /\/myself$/, () => ({ status: 401, body: {} })]]);
    await expect(new JiraAdapter({ tokens: appTokens("x-1", "x-2"), site: "acme.atlassian.net", fetch: never.fetch }).testCredential()).rejects.toMatchObject({ failure: "auth" });
  });
});

describe("failures", () => {
  it("maps statuses to what the sweeps act on, keeps Retry-After, names refused fields, and drops a token Jira rejected", async () => {
    let status = 401;
    const { fetch, sent } = stub([
      TOKEN,
      ["GET", /\/project\/search/, () => ({ status, body: { errorMessages: ["说明"], errors: { summary: "必需的" } }, headers: status === 429 ? { "retry-after": "7" } : {} })],
    ]);
    const j = () => new JiraAdapter({ credential: "a:b", cloudId: CLOUD, site: "acme.atlassian.net", fetch });
    await expect(j().listContainers()).rejects.toMatchObject({ failure: "auth" });
    // The rejected token is not reused: the next call asks for a new one.
    status = 429;
    await expect(j().listContainers()).rejects.toMatchObject({ failure: "rate_limited", retryAfterMs: 7000 });
    expect(sent.filter((r) => r.url.endsWith("/oauth/token"))).toHaveLength(2);
    status = 403;
    await expect(j().listContainers()).rejects.toMatchObject({ failure: "refused" });
    status = 400;
    await expect(j().listContainers()).rejects.toMatchObject({ failure: "refused", message: expect.stringContaining("(summary)") });
    status = 503;
    await expect(j().listContainers()).rejects.toMatchObject({ failure: "unavailable" });
  });

  it("reports the burst budget the responses carry", async () => {
    const { fetch } = stub([TOKEN, ["GET", /\/project\/search/, () => ({ body: body("projects"), headers: { "x-ratelimit-remaining": "348", "x-ratelimit-limit": "350" } })]]);
    const j = new JiraAdapter({ credential: "a:b", cloudId: CLOUD, site: "acme.atlassian.net", fetch });
    await j.listContainers();
    expect(j.budget()).toEqual({ remaining: 348, limit: 350 });
  });
});
