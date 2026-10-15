// Stage 1 capture against a real Jira Cloud site (spec/pms-integration.md § Verification strategy,
// stage 1): each claim the design rests on, tried once, with the responses kept as fixtures. Run:
//
//   cd services/worker && pnpm exec tsx --env-file-if-exists=../../.env test/capture/jira.ts
//
// Needs a service account's credentials or a token (test/capture/token.ts) and, to skip the lookup, TEST_JIRA_CLOUD_ID. Writes to a
// the project TEST_JIRA_PROJECT names, which is required: guessing one once picked a project where the
// service account could create issues but not delete them, and left one behind.
// Everything it creates is labeled `ambiently-capture` and deleted again when the token may delete.
import { Recorder, Redactor, env, need } from "./common";
import { jiraToken } from "./token";

const token = await jiraToken();
// A capture against a named project gets a fixture of its own: jira-v3-<project>-captured-<date>.json.
const wanted = need("TEST_JIRA_PROJECT");
// Named by project: jira-v3-<project>-captured-<date>.json.
const rec = new Recorder("jira", `v3-${wanted.toLowerCase()}`);
const auth = { authorization: `Bearer ${token}` };

// 1. Where the token reaches: the sites and the cloud id the design calls everything by.
const resources = await rec.call<{ id: string; url: string; name: string; scopes: string[] }[]>("accessible resources", "GET", "https://api.atlassian.com/oauth/token/accessible-resources", { headers: auth, note: "which sites the credential reaches, and with which scopes" });
const site = Array.isArray(resources.body) ? (resources.body.find((r) => r.id === env("TEST_JIRA_CLOUD_ID")) ?? resources.body[0]) : null;
const cloudId = env("TEST_JIRA_CLOUD_ID") ?? site?.id;
if (!cloudId) throw new Error("no accessible site; set TEST_JIRA_CLOUD_ID");
const base = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3`;
const api = <T = unknown>(name: string, method: string, path: string, o: { body?: unknown; note?: string; headers?: Record<string, string> } = {}) =>
  rec.call<T>(name, method, `${base}${path}`, { ...o, headers: { ...auth, ...o.headers } });

// 2. Who the credential acts as, and the projects it may browse.
const me = await api<{ accountId: string; accountType: string; displayName: string; emailAddress?: string }>("myself", "GET", "/myself", { note: "the account the credential acts as; a service account reports accountType app or atlassian" });
const projects = await api<{ values: { id: string; key: string; name: string }[] }>("projects", "GET", "/project/search?maxResults=50", { note: "Browse projects" });
const project = projects.body?.values?.find((p) => p.key === wanted);
if (!project) throw new Error(`the credential sees no project ${wanted}; it sees ${projects.body?.values?.map((p) => p.key).join(", ") || "none"}`);
rec.note("project", `using ${project.key} (${project.name})`);


// 2b. Labels come in the account's own language. Can they be had in another, whatever the account's locale?
await api("project statuses, account locale", "GET", `/project/${project.key}/statuses`, { note: `labels as the credential's locale (${(me.body as { locale?: string })?.locale ?? "?"}) gives them` });
await api("project statuses, forced English", "GET", `/project/${project.key}/statuses`, { headers: { "X-Force-Accept-Language": "true", "Accept-Language": "en-US" }, note: "with X-Force-Accept-Language, as the adapter would send the org's language" });

// 3. Rate limits: which headers the responses carry says whether the points budget applies to this credential.
const limitHeaders = Object.entries({ ...resources.headers, ...me.headers, ...projects.headers }).filter(([k]) => /ratelimit/i.test(k));
rec.note("rate limit headers", limitHeaders.length ? `present: ${limitHeaders.map(([k, v]) => `${k}=${v}`).join(", ")}` : "none on ordinary responses; the budget counts bursts only unless a 429 says otherwise");

// 4. Search, and an issue to link.
const search = await api<{ issues: { id: string; key: string; fields: Record<string, unknown> }[] }>("search", "POST", "/search/jql", {
  body: { jql: `project = ${project.key} ORDER BY created DESC`, maxResults: 5, fields: ["summary", "status", "assignee", "updated", "project", "labels"] },
  note: "the new search endpoint, with the fields the reference copy keeps",
});
let issue = search.body?.issues?.[0];

// 5. Create: what the project requires, then an issue of our own (push mode's first row).
const meta = await api<{ issueTypes?: { id: string; name: string; subtask: boolean }[]; values?: { id: string; name: string; subtask: boolean }[] }>("createmeta issue types", "GET", `/issue/createmeta/${project.key}/issuetypes`, { note: "issue types a create may use" });
const types = meta.body?.issueTypes ?? meta.body?.values ?? [];
const type = types.find((t) => !t.subtask && /task/i.test(t.name)) ?? types.find((t) => !t.subtask);
if (type) {
  type Field = { fieldId: string; name: string; required: boolean; schema?: { type: string; custom?: string } };
  const fields = await api<{ fields?: Field[]; values?: Field[] }>("createmeta fields", "GET", `/issue/createmeta/${project.key}/issuetypes/${type.id}`, { note: "which fields the project requires on create; anything beyond summary and type would need a default" });
  const required = (fields.body?.fields ?? fields.body?.values ?? []).filter((f) => f.required && !["summary", "issuetype", "project", "reporter"].includes(f.fieldId));
  rec.note("required fields", required.length ? `beyond summary: ${required.map((f) => `${f.fieldId} (${f.name}, ${f.schema?.type ?? "?"})`).join(", ")}` : "none beyond summary and type");
  const base = {
    project: { id: project.id },
    issuetype: { id: type.id },
    summary: `Ambiently stage 1 capture ${rec.capture.capturedAt}`,
    labels: ["ambiently-capture"],
    description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Created by Ambiently's stage 1 capture; safe to delete." }] }] },
  };
  let created = await api<{ id: string; key: string }>("create issue", "POST", "/issue", { body: { fields: base }, note: "Create issues, with ADF in the description and the ambiently label as the marker" });
  if (created.status === 400 && required.length) {
    // Push mode's switch asks for a default for each required field; this is what such a default does.
    const defaults: Record<string, unknown> = {};
    for (const f of required) if (f.schema?.type === "string") defaults[f.fieldId] = "Ambiently capture default";
    const fillable = Object.keys(defaults).length === required.length;
    rec.note("required field defaults", fillable ? `refused without ${required.map((f) => f.fieldId).join(", ")}; trying again with a default for each` : "a required field is not text: push mode would refuse the switch and say which");
    if (fillable) created = await api<{ id: string; key: string }>("create issue with defaults", "POST", "/issue", { body: { fields: { ...base, ...defaults } }, note: "with the defaults push mode would ask for when switched on" });
  }
  if (created.status === 201 && created.body?.key) {
    issue = { id: created.body.id, key: created.body.key, fields: {} };
    const FIELDS = ["summary", "status", "assignee", "updated", "project", "labels"];
    await api("read issue", "GET", `/issue/${issue.key}?fields=${FIELDS.join(",")}`, { headers: { "X-Force-Accept-Language": "true", "Accept-Language": "en-US" }, note: "the fields the reference copy keeps, labels in English" });
    await api("search after create", "POST", "/search/jql", {
      body: { jql: `project = ${project.key} AND labels = ambiently-capture`, maxResults: 5, fields: FIELDS, reconcileIssues: [Number(issue.id)] },
      note: "with reconcileIssues, a search sees the issue just written",
    });
    // 6. Transitions by status category, never by name.
    const transitions = await api<{ transitions: { id: string; name: string; to: { name: string; statusCategory: { key: string } } }[] }>("transitions", "GET", `/issue/${issue.key}/transitions`, { note: "the workflow's transitions, each with its target status category" });
    const into = (category: string) => transitions.body?.transitions?.find((t) => t.to.statusCategory.key === category);
    const inProgress = into("indeterminate");
    if (inProgress) await api("transition to In Progress", "POST", `/issue/${issue.key}/transitions`, { body: { transition: { id: inProgress.id } }, note: `into ${inProgress.to.name} (category indeterminate)` });
    const after = await api<{ transitions: { id: string; to: { name: string; statusCategory: { key: string } } }[] }>("transitions after", "GET", `/issue/${issue.key}/transitions`);
    const done = after.body?.transitions?.find((t) => t.to.statusCategory.key === "done");
    if (done) await api("transition to Done", "POST", `/issue/${issue.key}/transitions`, { body: { transition: { id: done.id } }, note: `into ${done.to.name} (category done)` });
    await api("edit summary", "PUT", `/issue/${issue.key}`, { body: { fields: { summary: `Ambiently stage 1 capture ${rec.capture.capturedAt} (renamed)` } }, note: "Edit issues" });
    await api("changelog", "POST", "/changelog/bulkfetch", { body: { issueIdsOrKeys: [issue.key], fieldIds: ["status", "summary"], maxResults: 50 }, note: "history of the fields the locks watch" });
  }
}

// 7. The remote link: create, read, update in place by globalId, delete. What pull mode writes.
if (issue) {
  const globalId = `ambiently:work-item:capture-${Date.now()}`;
  const link = (summary: string) => ({ globalId, application: { type: "com.ambiently", name: "Ambiently" }, relationship: "tracked by", object: { url: "https://ambiently.example/work-items/capture", title: "Ambiently", summary, icon: { url16x16: "https://ambiently.example/icon16.png", title: "Ambiently" } } });
  await api("remote link create", "POST", `/issue/${issue.key}/remotelink`, { body: link("1 agent task · 12K tokens · $0.04 estimated"), note: "Link issues; needs issue linking on in the site" });
  await api("remote link read", "GET", `/issue/${issue.key}/remotelink?globalId=${encodeURIComponent(globalId)}`, { note: "read back by globalId, as the nightly drift check does" });
  await api("remote link update", "POST", `/issue/${issue.key}/remotelink`, { body: link("2 agent tasks · 40K tokens · $0.11 estimated"), note: "the same globalId updates in place: one idempotent call per refresh" });
  await api("remote link after update", "GET", `/issue/${issue.key}/remotelink?globalId=${encodeURIComponent(globalId)}`);
  await api("remote link delete", "DELETE", `/issue/${issue.key}/remotelink?globalId=${encodeURIComponent(globalId)}`, { note: "what disconnecting does" });
  // 8. Issue properties: the optional hidden copy.
  await api("issue property set", "PUT", `/issue/${issue.key}/properties/ambiently`, { body: { tasks: 1, tokens: 12000, cost: 0.04 }, note: "hidden per-issue data" });
  await api("issue property get", "GET", `/issue/${issue.key}/properties/ambiently`);
  await api("issue property delete", "DELETE", `/issue/${issue.key}/properties/ambiently`);
}

// 9. Dynamic webhooks: documented for OAuth 2.0 and Connect apps; does this credential qualify?
await api("register dynamic webhook", "POST", "/webhook", {
  body: { url: env("TEST_JIRA_WEBHOOK_URL", "https://ambiently.example/api/v1/integrations/capture"), webhooks: [{ jqlFilter: `project = ${project.key}`, events: ["jira:issue_created", "jira:issue_updated", "jira:issue_deleted"] }] },
  note: "if accepted, the design can register webhooks itself; if refused, the admin webhook stands",
});
const hooks = await api<{ values?: { id: number }[] }>("list dynamic webhooks", "GET", "/webhook");
for (const h of hooks.body?.values ?? []) await api("delete dynamic webhook", "DELETE", "/webhook", { body: { webhookIds: [h.id] } });

// 10. Users: how the site counts seats, and what a user object shows of email.
await api("users", "GET", "/users/search?maxResults=50", { note: "active accounts and whether emailAddress is visible; a service account should be among them with accountType app, or absent" });

// 11. Clean up the issue we made.
if (issue && issue.fields && Object.keys(issue.fields).length === 0) {
  await api("delete issue", "DELETE", `/issue/${issue.key}`, { note: "Delete issues; a 403 here means the credential lacks it and the issue stays, labeled" });
}

const host = site?.url?.replace(/^https?:\/\//, "");
const redact = new Redactor()
  .exact(cloudId, "00000000-0000-0000-0000-00000000c10d")
  .exact(host, "acme.atlassian.net")
  .exact(host?.split(".")[0], "acme")
  .exact(site?.name, "acme")
  .exact(me.body?.emailAddress, "person-1@acme.test")
  .key("emailAddress", (n: number) => `person-${n}@acme.test`)
  .key("avatarUrls", {})
  .key("avatarUrl", "https://avatar.example/a.png")
  .rule(/\b\d{6}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "account")
  .rule(/\b[0-9a-f]{24}\b/g, "account")
  .rule(/[a-z0-9-]+@serviceaccount\.atlassian\.com/gi, "service-account");
// People's names, wherever they appear. App accounts (Slack, Automation, this service account) keep theirs: they name products, not people.
const people = await api<{ accountType: string; displayName: string }[]>("people", "GET", "/users/search?maxResults=200");
rec.capture.steps.pop();
let n = 0;
for (const u of Array.isArray(people.body) ? people.body : []) if (u.accountType === "atlassian" && u.displayName) redact.exact(u.displayName, `Person ${++n}`);
const file = rec.save(redact);
console.log(`\nwrote ${file} (${rec.capture.steps.length} steps)`);
