// Webhook deliveries from the real tools, in steps around changes a person makes by hand
// (spec/pms-integration.md § Verification strategy, stage 1). With the receiver running behind a
// tunnel (receiver.ts):
//
//   webhooks.ts monday setup <public-url>   a test item and the board's webhooks, pointed at the tunnel
//   webhooks.ts monday changes              rename it and set its status, as the integration
//   (a person renames the item and changes its status in monday.com)
//   webhooks.ts monday teardown             delete the item, then the webhooks
//
//   webhooks.ts jira setup                  a test issue (the admin webhook is made by hand, with the secret printed by `jira secret`)
//   webhooks.ts jira changes                rename and transition it, as the service account
//   (a person renames the issue and moves it in Jira)
//   webhooks.ts jira teardown               delete the issue
//
//   webhooks.ts fixtures                    check, normalize and redact what arrived into fixtures
//
// State and the unredacted deliveries live in CAPTURE_RAW_DIR, outside the repository.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDelivery, DeliveryRefused } from "../../src/integrations/deliveries";
import { FIXTURES, Redactor, need } from "./common";
import { jiraToken, mondayToken } from "./token";

const dir = need("CAPTURE_RAW_DIR");
const statePath = join(dir, "webhooks-state.json");
type State = {
  monday?: { url: string; secret: string; board: string; item?: string; webhooks: string[]; status?: string };
  jira?: { secret: string; cloudId?: string; host?: string; project?: string; issue?: string; issueId?: string };
};
const state: State = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));

// -- monday.com ---------------------------------------------------------------------------------

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch("https://api.monday.com/v2", {
    method: "POST",
    headers: { authorization: mondayToken(), "API-Version": "2026-10", "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (body.errors?.length) throw new Error(`monday: ${body.errors.map((e) => e.message).join(" | ")}`);
  return body.data as T;
}

const MONDAY_EVENTS = ["create_item", "change_name", "change_column_value", "change_status_column_value", "item_archived", "item_deleted"];

async function monday(step: string, publicUrl?: string) {
  if (step === "setup") {
    if (!publicUrl) throw new Error("monday setup needs the tunnel's public URL");
    const { boards } = await gql<{ boards: { id: string; columns: { id: string; type: string }[] }[] }>("query { boards(limit: 10) { id board_kind columns { id type } } }");
    const board = boards[0];
    const secret = randomBytes(18).toString("base64url");
    const url = `${publicUrl.replace(/\/$/, "")}/monday?secret=${secret}`;
    const webhooks: string[] = [];
    for (const event of MONDAY_EVENTS) {
      const r = await gql<{ create_webhook: { id: string } }>("mutation ($board: ID!, $url: String!, $event: WebhookEventType!) { create_webhook(board_id: $board, url: $url, event: $event) { id } }", { board: board.id, url, event });
      webhooks.push(r.create_webhook.id);
      console.log(`webhook ${event}: ${r.create_webhook.id}`);
    }
    state.monday = { url, secret, board: board.id, webhooks, status: board.columns.find((c) => c.type === "status")?.id };
    const item = await gql<{ create_item: { id: string } }>("mutation ($board: ID!) { create_item(board_id: $board, item_name: \"Ambiently webhook capture\") { id } }", { board: board.id });
    state.monday.item = item.create_item.id;
    save();
    console.log(`item ${item.create_item.id} on board ${board.id}`);
  } else if (step === "changes") {
    const m = state.monday!;
    await gql("mutation ($board: ID!, $item: ID!) { change_simple_column_value(board_id: $board, item_id: $item, column_id: \"name\", value: \"Ambiently webhook capture (renamed by the integration)\") { id } }", { board: m.board, item: m.item });
    if (m.status) await gql("mutation ($board: ID!, $item: ID!, $col: String!) { change_simple_column_value(board_id: $board, item_id: $item, column_id: $col, value: \"Working on it\") { id } }", { board: m.board, item: m.item, col: m.status });
    console.log("renamed the item and set its status, as the integration");
  } else if (step === "teardown") {
    const m = state.monday!;
    if (m.item) await gql("mutation ($item: ID!) { delete_item(item_id: $item) { id } }", { item: m.item }).catch((e) => console.log(String(e)));
    // Let the deletion's delivery go out before its webhook does.
    await new Promise((r) => setTimeout(r, 8000));
    for (const id of m.webhooks) await gql("mutation ($id: ID!) { delete_webhook(id: $id) { id } }", { id }).catch((e) => console.log(String(e)));
    console.log(`deleted the item and ${m.webhooks.length} webhooks`);
  }
}

// -- Jira ---------------------------------------------------------------------------------------

async function jiraApi<T>(method: string, path: string, body?: unknown): Promise<T> {
  const j = state.jira!;
  const res = await fetch(`https://api.atlassian.com/ex/jira/${j.cloudId}/rest/api/3${path}`, {
    method,
    headers: { authorization: `Bearer ${await jiraToken()}`, accept: "application/json", "content-type": "application/json", "X-Force-Accept-Language": "true", "Accept-Language": "en-US" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`jira ${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function jira(step: string) {
  if (step === "secret") {
    state.jira ??= { secret: randomBytes(18).toString("base64url") };
    save();
    console.log(state.jira.secret);
    return;
  }
  const j = (state.jira ??= { secret: randomBytes(18).toString("base64url") });
  if (!j.cloudId) {
    const res = await fetch("https://api.atlassian.com/oauth/token/accessible-resources", { headers: { authorization: `Bearer ${await jiraToken()}` } });
    const [site] = (await res.json()) as { id: string; url: string }[];
    j.cloudId = site.id;
    j.host = site.url.replace(/^https?:\/\//, "");
  }
  if (step === "setup") {
    const { values } = await jiraApi<{ values: { id: string; key: string }[] }>("GET", "/project/search?maxResults=50");
    const wanted = need("TEST_JIRA_PROJECT");
    const project = values.find((p) => p.key === wanted);
    if (!project) throw new Error(`no project ${wanted}`);
    const types = await jiraApi<{ issueTypes?: { id: string; name: string; subtask: boolean }[]; values?: { id: string; name: string; subtask: boolean }[] }>("GET", `/issue/createmeta/${project.key}/issuetypes`);
    const type = (types.issueTypes ?? types.values ?? []).find((t) => !t.subtask && /task/i.test(t.name)) ?? (types.issueTypes ?? types.values ?? []).find((t) => !t.subtask)!;
    const created = await jiraApi<{ id: string; key: string }>("POST", "/issue", { fields: { project: { id: project.id }, issuetype: { id: type.id }, summary: "Ambiently webhook capture", labels: ["ambiently-capture"] } });
    Object.assign(j, { project: project.key, issue: created.key, issueId: created.id });
    save();
    console.log(`issue ${created.key}`);
  } else if (step === "changes") {
    await jiraApi("PUT", `/issue/${j.issue}`, { fields: { summary: "Ambiently webhook capture (renamed by the integration)" } });
    const { transitions } = await jiraApi<{ transitions: { id: string; to: { statusCategory: { key: string } } }[] }>("GET", `/issue/${j.issue}/transitions`);
    const t = transitions.find((x) => x.to.statusCategory.key === "indeterminate");
    if (t) await jiraApi("POST", `/issue/${j.issue}/transitions`, { transition: { id: t.id } });
    console.log("renamed the issue and moved it to In Progress, as the service account");
  } else if (step === "teardown") {
    if (j.issue) await jiraApi("DELETE", `/issue/${j.issue}`);
    console.log(`deleted ${j.issue}`);
  }
  save();
}

// -- fixtures -----------------------------------------------------------------------------------

interface Raw {
  receivedAt: string;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  rawBody: string;
}

/** Headers worth keeping: how the tool identifies, signs and retries a delivery. */
const KEPT = /^(content-type|user-agent|x-atlassian-|x-hub-signature|authorization|x-github-|x-request-id|x-monday)/i;

function fixtures() {
  const lines = readFileSync(join(dir, "deliveries.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Raw);
  const day = new Date().toISOString().slice(0, 10);
  for (const tool of ["jira", "monday"] as const) {
    const raw = lines.filter((d) => d.path === `/${tool}`);
    if (!raw.length) {
      console.log(`${tool}: no deliveries`);
      continue;
    }
    const secrets = tool === "jira" ? [state.jira?.secret ?? ""] : [state.monday?.secret ?? ""];
    const redact = new Redactor();
    if (tool === "jira") {
      redact.exact(state.jira?.host, "acme.atlassian.net").exact(state.jira?.host?.split(".")[0], "acme").exact(state.jira?.cloudId, "00000000-0000-0000-0000-00000000c10d");
      redact.key("emailAddress", (n: number) => `person-${n}@acme.test`).key("avatarUrls", {});
      redact.rule(/\b\d{6}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "account").rule(/\b[0-9a-f]{24}\b/g, "account");
    } else {
      redact.exact(state.monday?.secret, "url-secret");
    }
    // People, not apps: their names and ids, wherever they appear.
    let person = 0;
    let userIds = 0;
    for (const d of raw) {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(d.rawBody);
      } catch {
        // kept as text
      }
      const user = body.user as { accountType?: string; displayName?: string } | undefined;
      if (user?.accountType === "atlassian" && user.displayName) redact.exact(user.displayName, `Person ${++person}`);
      const event = body.event as { userId?: number } | undefined;
      if (event?.userId) redact.word(event.userId, String(1000000 + ++userIds));
    }
    const deliveries = raw.map((d) => {
      let body: unknown = d.rawBody;
      try {
        body = JSON.parse(d.rawBody);
      } catch {
        // kept as text
      }
      // Ambiently's own check and normalizer, run on the real delivery before anything is redacted.
      let check: { valid: boolean; deliveryId?: string; challenge?: string; normalized?: unknown; error?: string };
      try {
        const c = checkDelivery(tool, { headers: d.headers, url: new URL(`${d.path}?${new URLSearchParams(d.query)}`, "https://receiver"), rawBody: d.rawBody }, secrets);
        check = { valid: true, deliveryId: c.deliveryId, challenge: c.challenge, normalized: c.events };
      } catch (err) {
        check = { valid: false, error: err instanceof DeliveryRefused ? err.message : String(err) };
      }
      const headers = Object.fromEntries(Object.entries(d.headers).filter(([k]) => KEPT.test(k)).map(([k, v]) => [k, /signature|authorization/i.test(k) ? `<${k} present: ${String(v).slice(0, 7)}…>` : v]));
      return { receivedAt: d.receivedAt, query: d.query, headers, body, check };
    });
    const capture = redact.apply({ tool, capturedAt: new Date().toISOString(), kind: "webhook deliveries", deliveries });
    const left = redact.leftovers(JSON.stringify(capture));
    if (left.length) throw new Error(`${tool}: redaction left ${left.length} sensitive value(s)`);
    const file = join(FIXTURES, `${tool}-webhooks-captured-${day}.json`);
    writeFileSync(file, JSON.stringify(capture, null, 2) + "\n");
    console.log(`${tool}: ${deliveries.length} deliveries, ${deliveries.filter((x) => x.check.valid).length} passed Ambiently's check → ${file}`);
  }
}

const [what, step, arg] = process.argv.slice(2);
if (what === "monday") await monday(step, arg);
else if (what === "jira") await jira(step);
else if (what === "fixtures") fixtures();
else {
  console.error("usage: webhooks.ts monday setup <public-url> | monday changes | monday teardown | jira secret | jira setup | jira changes | jira teardown | fixtures");
  process.exit(2);
}
export {};
