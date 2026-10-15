// Stage 1 capture against a real monday.com account (spec/pms-integration.md § Verification
// strategy, stage 1). Run:
//
//   pnpm --filter @ambiently/worker capture monday
//
// Needs TEST_MONDAY_TOKEN (a member's or a service user's API token). Writes to a board the
// token can edit: TEST_MONDAY_BOARD names it, else the first public board found. What it adds is
// removed again at the end: an item named "Ambiently stage 1 capture …" and, when the board has
// no link column, a temporary one titled "Ambiently capture". It lists service users but creates
// one only with CAPTURE_CREATE_SERVICE_USER=1, since a service user is a lasting change to the account.
// Field names follow the published 2026-10 schema (https://api.monday.com/v2/get_schema).
import { Recorder, Redactor, env } from "./common";
import { mondayToken } from "./token";

const API_VERSION = env("TEST_MONDAY_API_VERSION", "2026-10")!;
const token = mondayToken();
const rec = new Recorder("monday", API_VERSION);

interface Reply<T> {
  data?: T;
  errors?: { message: string; extensions?: Record<string, unknown> }[];
  error_message?: string;
  error_code?: string;
  account_id?: number;
}

/** monday answers 200 even when a query fails, so errors are printed beside the status. */
async function gql<T = unknown>(name: string, query: string, variables: Record<string, unknown> = {}, note?: string) {
  const res = await rec.call<Reply<T>>(name, "POST", "https://api.monday.com/v2", { headers: { authorization: token, "API-Version": API_VERSION }, body: { query, variables }, note });
  const errors = res.body?.errors?.map((e) => e.message) ?? (res.body?.error_message ? [res.body.error_message] : []);
  if (errors.length) console.log(`     GraphQL error: ${errors.join(" | ").slice(0, 300)}`);
  return res;
}

// 1. Who the token is, and the account's plan and limits.
const me = await gql<{ me: { id: string; name: string; email: string; kind: string; is_email_confirmed: boolean; account: { id: string; slug: string; tier: string; is_during_trial: boolean; active_members_count: number; plan?: { tier: string; max_users: number; period: string } } } }>(
  "me",
  "query { me { id name email kind is_email_confirmed account { id slug tier is_during_trial active_members_count plan { tier max_users period } } } }",
  {},
  "the user the token acts as, and the account's plan, which sets the daily call cap",
);
const account = me.body?.data?.me?.account;
rec.note("rate limit headers", Object.entries(me.headers).filter(([k]) => /ratelimit|retry/i.test(k)).map(([k, v]) => `${k}=${v}`).join(", ") || "none");

// 2. Service users: in the schema, undocumented. Can this token list them, and make one?
await gql("service users", "query { service_users { id name title enabled has_token created_at } }", {}, "whether this token may list service users, and which exist");
const users = await gql<{ users: { id: string; name: string; email: string; kind: string }[] }>("users", "query { users(limit: 200) { id name email kind } }", {}, "the account's users with kind, to compare seat counts and to see that emails are returned");
if (process.env.CAPTURE_CREATE_SERVICE_USER === "1") {
  await gql("create service user", 'mutation { create_service_user(name: "Ambiently capture", title: "integration") { user { id name kind } } }', {}, "whether this token can create a service user; compare the user count before and after");
  await gql("users after service user", "query { users(limit: 200) { id kind } }", {}, "the user count after creating a service user: does it take a seat?");
  await gql("members after service user", "query { me { account { active_members_count plan { max_users } } } }", {}, "active members before and after: a service user that takes a seat raises it");
  await gql("service users after", "query { service_users { id name title enabled has_token created_at } }");
  await gql("service user tokens", "query { service_user_tokens { id } }", {}, "whether its tokens can be listed: the org credential would be one of them");
} else rec.note("create service user", "skipped: set CAPTURE_CREATE_SERVICE_USER=1 to create one (a lasting change to the account)");

// 3. Boards and their columns: which are status, people and link.
const boards = await gql<{ boards: { id: string; name: string; board_kind: string; columns: { id: string; title: string; type: string }[]; groups: { id: string; title: string }[] }[] }>(
  "boards",
  "query { boards(limit: 50) { id name board_kind columns { id title type } groups { id title } } }",
  {},
  "boards the token sees, with column types; the connect step picks status, people and link columns from these",
);
const wanted = env("TEST_MONDAY_BOARD");
const board = boards.body?.data?.boards?.find((b) => b.id === wanted || b.name === wanted) ?? boards.body?.data?.boards?.find((b) => b.board_kind === "public") ?? boards.body?.data?.boards?.[0];
if (!board) throw new Error("the token sees no board");
rec.note("board", `using ${board.id} (${board.name})`);
const column = (type: string) => board.columns.find((c) => c.type === type);
const status = column("status");
const people = column("people") ?? column("multiple-person");
const group = board.groups[0];

// 4. Status labels, and which is done.
if (status) await gql("status labels", "query ($board: [ID!], $col: [String!]) { boards(ids: $board) { columns(ids: $col) { id settings_str } } }", { board: [board.id], col: [status.id] }, "the status column's labels and done_colors, the one portable meaning");

// 5. The link column Ambiently writes. A board without one gets it when connected; here a temporary one is made and removed.
let link = column("link");
let madeLink = false;
if (!link) {
  const made = await gql<{ create_column: { id: string; title: string; type: string } }>(
    "create link column",
    "mutation ($board: ID!) { create_column(board_id: $board, title: \"Ambiently capture\", column_type: link) { id title type } }",
    { board: board.id },
    "what connecting a board without a link column does; needs permission to change the board's structure",
  );
  const c = made.body?.data?.create_column;
  if (c) {
    link = c;
    madeLink = true;
  }
}

// 6. Create an item, set its description, write and clear the link column, set a status.
const created = await gql<{ create_item: { id: string; name: string } }>(
  "create item",
  "mutation ($board: ID!, $group: String, $name: String!) { create_item(board_id: $board, group_id: $group, item_name: $name) { id name } }",
  { board: board.id, group: group?.id, name: `Ambiently stage 1 capture ${rec.capture.capturedAt}` },
  "push mode's create; a board with a required column should refuse this without it",
);
const itemId = created.body?.data?.create_item?.id;
if (itemId) {
  await gql("set description", "mutation ($item: ID!, $md: String!) { set_item_description_content(item_id: $item, markdown: $md) { success block_ids error } }", { item: itemId, md: "Created by **Ambiently's** stage 1 capture; safe to delete." }, "the description from Markdown");
  if (link) {
    const write = (url: string, text: string) => JSON.stringify({ [link!.id]: { url, text } });
    await gql("write link column", "mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }", { board: board.id, item: itemId, values: write("https://ambiently.example/work-items/capture", "1 agent task · 12K tokens · $0.04 estimated") }, "what pull mode writes");
    await gql("read link column", "query ($item: [ID!], $col: [String!]) { items(ids: $item) { id column_values(ids: $col) { id type text value } } }", { item: [itemId], col: [link.id] }, "read back, as the nightly drift check does");
    await gql("update link column", "mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }", { board: board.id, item: itemId, values: write("https://ambiently.example/work-items/capture", "2 agent tasks · 40K tokens · $0.11 estimated") }, "a refreshed total, written over the old one");
    await gql("clear link column", "mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }", { board: board.id, item: itemId, values: JSON.stringify({ [link.id]: null }) }, "what disconnecting does");
    await gql("read cleared link column", "query ($item: [ID!], $col: [String!]) { items(ids: $item) { id column_values(ids: $col) { id text value } } }", { item: [itemId], col: [link.id] });
  } else rec.note("link column", "the board has no link column and one could not be made");
  if (status) await gql("set status", "mutation ($board: ID!, $item: ID!, $col: String!) { change_simple_column_value(board_id: $board, item_id: $item, column_id: $col, value: \"Done\") { id } }", { board: board.id, item: itemId, col: status.id }, "a status by label (push mode)");
  if (people) {
    const self = me.body?.data?.me?.id;
    if (self) await gql("set people column", "mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }", { board: board.id, item: itemId, values: JSON.stringify({ [people.id]: { personsAndTeams: [{ id: Number(self), kind: "person" }] } }) });
    await gql("read people column", "query ($item: [ID!], $col: [String!]) { items(ids: $item) { column_values(ids: $col) { id text value } } }", { item: [itemId], col: [people.id] }, "whether people columns read back as names");
  }
}

// 7. Reads the adapter relies on: by id in bulk, a page, a search.
await gql("items by id", "query ($ids: [ID!]) { items(ids: $ids) { id name state updated_at board { id } group { id } column_values { id type text } } }", { ids: [itemId ?? "0"] }, "up to 100 ids a call");
await gql("items page", "query ($board: [ID!]) { boards(ids: $board) { items_page(limit: 50) { cursor items { id name updated_at } } } }", { board: [board.id] }, "polling's page");
await gql("search", "query ($q: String!, $board: [ID!]) { search { items(query: $q, board_ids: $board, limit: 20) { results { id live_data { id name } } } } }", { q: "Ambiently stage 1 capture", board: [board.id] }, "the picker's text search; indexing may lag a new item");

// 8. Several mutations in one request: counted as one call, or several? Read RateLimit before and after.
const before = await gql("ratelimit before", "query { me { id } }");
const two = await gql("two mutations", `mutation ($board: ID!, $item: ID!) { a: change_simple_column_value(board_id: $board, item_id: $item, column_id: "name", value: "Ambiently capture A") { id } b: change_simple_column_value(board_id: $board, item_id: $item, column_id: "name", value: "Ambiently capture B") { id } }`, { board: board.id, item: itemId ?? "0" }, "if the call budget drops by one, several items can share a request in push mode");
rec.note("calls per request", `RateLimit before: ${before.headers["ratelimit"] ?? "?"}; after a request with two mutations: ${two.headers["ratelimit"] ?? "?"}`);

// 9. Webhooks: create one, see the challenge arrive at the URL (by hand, through a tunnel), and remove it.
const url = env("TEST_MONDAY_WEBHOOK_URL");
if (url) {
  const hook = await gql<{ create_webhook: { id: string } }>("create webhook", "mutation ($board: ID!, $url: String!) { create_webhook(board_id: $board, url: $url, event: change_column_value) { id board_id } }", { board: board.id, url }, "needs the endpoint to echo the challenge; capture the deliveries that follow by hand");
  const id = hook.body?.data?.create_webhook?.id;
  if (id) await gql("delete webhook", "mutation ($id: ID!) { delete_webhook(id: $id) { id } }", { id });
} else rec.note("webhooks", "TEST_MONDAY_WEBHOOK_URL not set: webhook creation and the challenge are not captured");

// 10. Clean up.
if (itemId) await gql("delete item", "mutation ($item: ID!) { delete_item(item_id: $item) { id } }", { item: itemId });
if (madeLink && link) await gql("delete link column", "mutation ($board: ID!, $col: String!) { delete_column(board_id: $board, column_id: $col) { id } }", { board: board.id, col: link.id }, "the temporary link column goes again");

const redact = new Redactor()
  .word(account?.id, "4471000")
  .exact(account?.slug ? `${account.slug}.monday.com` : null, "acme.monday.com")
  .key("slug", "acme")
  .exact(me.body?.data?.me?.email, "person-1@acme.test")
  .key("email", (n: number) => `person-${n}@acme.test`)
  .key("photo_url", "https://avatar.example/a.png")
  .rule(/https:\/\/[^"\s]*(photo|avatar)[^"\s]*/g, "avatar");
// People's names, wherever they appear.
const names = new Set<string>([me.body?.data?.me?.name, ...(users.body?.data?.users ?? []).map((u) => u.name)].filter((n): n is string => !!n));
let n = 0;
for (const name of names) redact.exact(name, `Person ${++n}`);
// People's numeric ids too: they appear bare, and inside the JSON of people column values.
const ids = new Set<string>([me.body?.data?.me?.id, ...(users.body?.data?.users ?? []).map((u) => u.id)].filter((i): i is string => !!i));
// Every user id the session saw, a service user's included: from the user lists only, since boards and items carry ids of the same shape.
for (const s of rec.capture.steps.filter((x) => /^users|create service user/.test(x.name))) JSON.stringify(s.body).replace(/"id":"(\d{6,12})"/g, (_, id: string) => (ids.add(id), ""));
let k = 0;
for (const id of ids) redact.word(id, String(1000000 + ++k));
const file = rec.save(redact);
console.log(`\nwrote ${file} (${rec.capture.steps.length} steps)`);
