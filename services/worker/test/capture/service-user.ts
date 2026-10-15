// Whether a monday.com service user works as the org credential (spec/pms-integration.md §
// Verification strategy, stage 1): it issues the service user named "Ambiently capture" a token,
// tries with that token what the adapter would do, and revokes the token again. The token is held
// in memory only, never printed or written. Needs TEST_MONDAY_TOKEN (an admin's) to issue and revoke.
//
//   pnpm --filter @ambiently/worker capture service-user
import { Recorder, Redactor } from "./common";
import { mondayToken } from "./token";

const API_VERSION = "2026-10";
const admin = mondayToken();
const rec = new Recorder("monday", `${API_VERSION}-service-user`);

async function gql<T>(name: string, token: string, query: string, variables: Record<string, unknown> = {}, note?: string) {
  const res = await rec.call<{ data?: T; errors?: { message: string }[] }>(name, "POST", "https://api.monday.com/v2", { headers: { authorization: token, "API-Version": API_VERSION }, body: { query, variables }, note });
  if (res.body?.errors?.length) console.log(`     GraphQL error: ${res.body.errors.map((e) => e.message).join(" | ").slice(0, 300)}`);
  return res.body?.data;
}

const list = await gql<{ service_users: { id: string; name: string; has_token: boolean }[] }>("service users", admin, "query { service_users { id name enabled has_token } }");
const su = list?.service_users.find((u) => u.name === "Ambiently capture");
if (!su) throw new Error('no service user named "Ambiently capture"; run the monday capture with CAPTURE_CREATE_SERVICE_USER=1 first');

// The token is the response's only content; it is taken out of the recorded step before anything is saved.
const issued = await gql<{ regenerate_service_user_token: string }>("issue token", admin, "mutation ($id: ID!) { regenerate_service_user_token(service_user_id: $id) }", { id: su.id }, "an admin issues the service user a token");
const token = issued?.regenerate_service_user_token;
rec.capture.steps.at(-1)!.body = { data: { regenerate_service_user_token: token ? "<token, not kept>" : null } };
if (!token) throw new Error("no token issued");

try {
  const me = await gql<{ me: { id: string; kind: string; name: string } }>("me as service user", token, "query { me { id name kind account { id active_members_count } } }", {}, "who the token acts as");
  const boards = await gql<{ boards: { id: string; name: string; board_kind: string }[] }>("boards as service user", token, "query { boards(limit: 50) { id name board_kind } }", {}, "which boards a new service user sees before anyone shares one with it");
  const board = boards?.boards.find((b) => b.board_kind === "public");
  if (board) {
    const made = await gql<{ create_item: { id: string } }>("create item as service user", token, "mutation ($board: ID!) { create_item(board_id: $board, item_name: \"Ambiently service user capture\") { id } }", { board: board.id }, "whether it can write to a public board");
    const item = made?.create_item?.id;
    if (item) {
      await gql("read item as service user", token, "query ($id: [ID!]) { items(ids: $id) { id name creator_id creator { kind } } }", { id: [item] }, "the item records the service user as its creator: what tells Ambiently's own writes apart");
      await gql("delete item as service user", token, "mutation ($id: ID!) { delete_item(item_id: $id) { id } }", { id: item });
    }
  } else rec.note("public board", "the service user sees no public board");
  void me;
} finally {
  await gql("revoke tokens", admin, "mutation ($id: ID!) { revoke_service_user_tokens(service_user_id: $id) }", { id: su.id }, "the token is revoked again");
  await gql("service users after", admin, "query { service_users { id name enabled has_token } }");
}

const redact = new Redactor().key("email", (n: number) => `person-${n}@acme.test`);
// Account and user ids, wherever they appear.
const ids = new Set<string>();
for (const s of rec.capture.steps) JSON.stringify(s.body).replace(/"(?:id|creator_id|account_id)":"?(\d{6,})"?/g, (_, id: string) => (ids.add(id), ""));
let n = 0;
for (const id of ids) redact.word(id, String(2000000 + ++n));
const file = rec.save(redact);
console.log(`\nwrote ${file} (${rec.capture.steps.length} steps)`);
