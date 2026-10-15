// The monday.com adapter against responses shaped as captured from a real account
// (test/fixtures/monday-2026-10-captured-2026-10-15.json, and the probes of Oct 15, 2026): what it
// asks, how it reads the answers and failures, and how it spends the day's calls. Nothing here calls
// monday.com; test/live/monday.test.ts does, when a token is set.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MondayAdapter, MONDAY_EVENTS, resetMondayState } from "../src/integrations/monday";
import { FIXTURES } from "./capture/common";

type Step = { name: string; body: { data?: unknown } };
const capture = JSON.parse(readFileSync(join(FIXTURES, "monday-2026-10-captured-2026-10-15.json"), "utf8")) as { steps: Step[] };
const data = (name: string) => capture.steps.find((s) => s.name === name)!.body.data as Record<string, unknown>;

interface Sent {
  query: string;
  variables: Record<string, unknown>;
  headers: Record<string, string>;
}

/** A fetch that answers each GraphQL query by what it asks for, and keeps every request. */
function stub(answer: (q: Sent) => { status?: number; body: unknown }) {
  const sent: Sent[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    const req = { query: b.query, variables: b.variables, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])) };
    sent.push(req);
    const a = answer(req);
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

const BOARD = { externalId: "18435571804", key: null, name: "My first project", statusField: "project_status", assigneeField: "project_owner", linkField: "link_1" };
const ME = { data: { me: { account: { id: "4471000", slug: "acme", tier: "standard" } } } };
const item = (id: string, name: string, o: { board?: string; done?: boolean; label?: string; people?: string; updated?: string; state?: string } = {}) => ({
  id, name, state: o.state ?? "active", updated_at: o.updated ?? new Date().toISOString(), url: `https://acme.monday.com/boards/${o.board ?? BOARD.externalId}/pulses/${id}`, board: { id: o.board ?? BOARD.externalId },
  column_values: [
    { id: "project_status", type: "status", text: o.label ?? "Working on it", label: o.label ?? "Working on it", is_done: o.done ?? false },
    { id: "project_owner", type: "people", text: o.people ?? "" },
  ],
});
const adapter = (fetch: typeof globalThis.fetch) => new MondayAdapter({ credential: "token-1", connectionKey: "conn-1", fetch });

beforeEach(() => resetMondayState());

describe("connecting", () => {
  it("sends the token and the pinned API version, names the account, and learns the day's cap from its tier", async () => {
    const { fetch, sent } = stub(() => ({ body: ME }));
    const m = adapter(fetch);
    expect(await m.testCredential()).toEqual({ tenantId: "4471000", name: "acme" });
    expect(sent[0].headers).toMatchObject({ authorization: "token-1", "api-version": "2026-10" });
    expect(m.budget()).toEqual({ remaining: 999, limit: 1000 });
  });

  it("lists boards with their columns typed, leaving out subitem boards", async () => {
    const boards = (data("boards").boards as { id: string; name: string; columns: unknown[] }[]).map((b) => ({ ...b, type: "board" }));
    const { fetch } = stub(() => ({ body: { data: { boards: [...boards, { id: "999", name: "Subitems of My first project", type: "sub_items_board", columns: [] }] } } }));
    const containers = await adapter(fetch).listContainers();
    expect(containers).toEqual([
      // The fixture's board id was redacted along with user ids (test/capture/monday.ts now spares boards).
      expect.objectContaining({ externalId: expect.stringMatching(/^\d+$/), key: null, name: "My first project", fields: expect.arrayContaining([{ id: "project_status", name: "Status", type: "status" }, { id: "project_owner", name: "Owner", type: "people" }, { id: "date", name: "Due date", type: "other" }]) }),
    ]);
  });
});

describe("reading", () => {
  it("fetches item ids only, in one call with the boards' status and people columns, and reads them", async () => {
    const { fetch, sent } = stub(() => ({ body: { data: { items: [item("4471235001", "Order history pagination", { done: true, label: "Done", people: "Person 1, Person 2" }), item("5000000001", "Elsewhere", { board: "777" })] } } }));
    const found = await adapter(fetch).fetchWorkItems(["4471235001", "5000000001", "PAY-1", "#12", "481"], [BOARD]);
    expect(sent[0].variables).toEqual({ ids: ["4471235001", "5000000001"], cols: ["project_status", "project_owner"] });
    // The item on a board that is not connected is left out.
    expect(found).toEqual([
      expect.objectContaining({ externalId: "4471235001", reference: "4471235001", containerExternalId: BOARD.externalId, title: "Order history pagination", statusCategory: "done", statusLabel: "Done", assignees: ["Person 1", "Person 2"], url: expect.stringContaining("/pulses/4471235001") }),
    ]);
    // Nothing that could be an item id: no call.
    expect(await adapter(fetch).fetchWorkItems(["PAY-1"], [BOARD])).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("orders items by last update across boards in one call, and keeps open ones updated since a time", async () => {
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
    const { fetch, sent } = stub(() => ({ body: { data: { boards: [{ id: BOARD.externalId, items_page: { items: [item("1000001", "Open, recent"), item("1000002", "Done, recent", { done: true }), item("1000003", "Open, old", { updated: old })] } }] } } }));
    const open = await adapter(fetch).openWorkItems(BOARD, new Date(Date.now() - 24 * 60 * 60_000));
    expect(sent[0].query).toContain('order_by: [{ column_id: "__last_updated__", direction: desc }]');
    expect(open.map((i) => i.title)).toEqual(["Open, recent"]);
  });

  it("returns search results as candidates from live data, skipping ones it cannot resolve", async () => {
    const { fetch } = stub(() => ({ body: { data: { search: { items: { results: [{ id: "1000001", live_data: item("1000001", "Order history") }, { id: "1000009", live_data: null }] } } } } }));
    expect((await adapter(fetch).searchWorkItems("order", [BOARD])).map((i) => i.externalId)).toEqual(["1000001"]);
  });

  it("polls every board in one call, spaced to a tenth of the day's cap, and reports deletions", async () => {
    let n = 0;
    const { fetch, sent } = stub((q) => {
      if (q.query.includes("tier")) return { body: ME };
      n++;
      return { body: { data: { boards: [{ id: BOARD.externalId, items_page: { items: [item("1000001", "Changed"), item("1000002", "Archived", { state: "archived" })] } }] } } };
    });
    const m = adapter(fetch);
    const first = await m.changesSince({}, [BOARD, { ...BOARD, externalId: "18435571805" }]);
    expect(first.events).toEqual([
      expect.objectContaining({ kind: "work_item_changed", item: expect.objectContaining({ externalId: "1000001" }) }),
      { kind: "work_item_deleted", containerExternalId: BOARD.externalId, externalId: "1000002", actor: null },
    ]);
    expect(sent.find((q) => q.query.includes("items_page"))!.variables.boards).toEqual([BOARD.externalId, "18435571805"]);
    // On a 1,000-call account, the next poll waits 15 minutes; one asked sooner calls nothing.
    expect(await m.changesSince(first.cursor, [BOARD])).toEqual({ events: [], cursor: first.cursor });
    expect(n).toBe(1);
  });
});

describe("push mode", () => {
  const PUSH = { ...BOARD, pushSettings: { groupId: "topics", descriptionField: "long_text_1", statusMap: { in_progress: "Working on it", completed: "Done" } as const } };

  it("creates an item in the chosen group with its name, mapped status label and description column, in one call", async () => {
    const { fetch, sent } = stub(() => ({ body: { data: { create_item: { id: "1000099", name: "Round cart totals", url: "https://acme.monday.com/boards/18435571804/pulses/1000099", board: { id: BOARD.externalId } } } } }));
    const item = await adapter(fetch).createWorkItem(PUSH, { title: "Round cart totals", description: "Cart totals round half up.", status: "in_progress", url: "https://dash/board?task=WEB-2" });
    expect(sent).toHaveLength(1);
    expect(sent[0].query).toContain("create_item(board_id: $board, group_id: $group, item_name: $name, column_values: $values");
    expect(sent[0].variables).toMatchObject({ board: BOARD.externalId, group: "topics", name: "Round cart totals" });
    expect(JSON.parse(sent[0].variables.values as string)).toEqual({
      project_status: { label: "Working on it" },
      long_text_1: { text: "Cart totals round half up.\n\nAgent work in Ambiently: https://dash/board?task=WEB-2" },
    });
    expect(item).toMatchObject({ externalId: "1000099", reference: "1000099", url: expect.stringContaining("/pulses/1000099"), statusLabel: "Working on it", statusCategory: "open" });
  });

  it("writes every changed field and the link in one change_multiple_column_values, and leaves out a status with no label", async () => {
    const { fetch, sent } = stub(() => ({ body: { data: { change_multiple_column_values: { id: "1000099" } } } }));
    const target = { externalId: "1000099", containerExternalId: BOARD.externalId, statusField: "project_status", linkField: "link_1", ambientlyId: "wi-1", pushSettings: PUSH.pushSettings };
    expect(await adapter(fetch).updateWorkItem(target, { title: "Renamed", status: "completed" }, { tasks: 2, tokens: 40_000, cost: 0.11, url: "https://dash/work-items/wi-1" })).toEqual({ linkWritten: true, statusRefused: false });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].variables.values as string)).toEqual({ name: "Renamed", project_status: { label: "Done" }, link_1: { url: "https://dash/work-items/wi-1", text: "2 agent tasks · 40K tokens · $0.11 estimated" } });
    // Tested has no label in this map: nothing to write, no call.
    expect(await adapter(fetch).updateWorkItem(target, { status: "tested" })).toEqual({ linkWritten: false, statusRefused: false });
    expect(sent).toHaveLength(1);
  });

  it("suggests the group and each status's label from the board's own labels and which of them are done", async () => {
    const settings = (data("status labels") as { boards: { columns: { settings_str: string }[] }[] }).boards[0].columns[0].settings_str;
    const { fetch } = stub(() => ({ body: { data: { boards: [{ groups: [{ id: "topics", title: "To-Do" }, { id: "group_done", title: "Completed" }], columns: [
      { id: "project_status", title: "Status", type: "status", settings_str: settings },
      { id: "long_text_1", title: "Notes", type: "long_text" },
      { id: "link_1", title: "Link", type: "link" },
    ] }] } } }));
    expect(await adapter(fetch).pushRequirements(BOARD)).toEqual({
      tool: "monday", groups: [{ id: "topics", title: "To-Do" }, { id: "group_done", title: "Completed" }], groupId: "topics",
      statusLabels: ["Working on it", "Done", "Stuck", "Not Started"],
      statusMap: { planned: "Not Started", in_progress: "Working on it", tested: "Working on it", completed: "Done", deployed: "Done" },
      longTextColumns: [{ id: "long_text_1", title: "Notes" }],
    });
  });
});

describe("a board for each repository", () => {
  it("creates a public board named after the repository, adds the status, link and description columns, and suggests push settings from them", async () => {
    const { fetch, sent } = stub((q) => {
      if (q.query.includes("boards(limit: 100")) return { body: { data: { boards: [{ id: "1", description: "Someone's board" }] } } };
      if (q.query.includes("create_board")) return { body: { data: { create_board: { id: "18435799999" } } } };
      if (q.query.includes("columns { id type }")) return { body: { data: { boards: [{ name: "checkout-api", columns: [{ id: "name", type: "name" }] }] } } };
      if (q.query.includes("create_column")) return { body: { data: { create_column: { id: `${q.variables.ty}_new` } } } };
      return { body: { data: { boards: [{ groups: [{ id: "topics", title: "Group Title" }], columns: [{ id: "status_new", title: "Status", type: "status", settings_str: JSON.stringify({ done_colors: [1], labels: { 0: "Working on it", 1: "Done", 2: "Stuck" } }) }, { id: "long_text_new", title: "Description", type: "long_text" }] }] } } };
    });
    const out = await adapter(fetch).ensureContainerFor("acme/checkout-api", { name: "checkout-api", avoidKeys: new Set() });
    const create = sent.find((q) => q.query.includes("create_board"))!;
    expect(create.query).toContain("board_kind: public");
    expect(create.variables).toEqual({ name: "checkout-api", d: expect.stringContaining("Ambiently: acme/checkout-api") });
    expect(sent.filter((q) => q.query.includes("create_column")).map((q) => [q.variables.t, q.variables.ty])).toEqual([["Status", "status"], ["Ambiently", "link"], ["Description", "long_text"]]);
    expect(out).toEqual({
      container: { externalId: "18435799999", key: null, name: "checkout-api", statusField: "status_new", linkField: "link_new", assigneeField: null },
      pushSettings: { groupId: "topics", statusMap: { in_progress: "Working on it", tested: "Working on it", completed: "Done", deployed: "Done" }, descriptionField: "long_text_new" },
      created: true,
    });
  });

  it("finds the board it made before by the marker, and adds only the columns it lacks", async () => {
    const { fetch, sent } = stub((q) => {
      if (q.query.includes("boards(limit: 100")) return { body: { data: { boards: [{ id: "18435799999", description: "Ambiently: acme/checkout-api. Created by Ambiently." }] } } };
      if (q.query.includes("columns { id type }")) return { body: { data: { boards: [{ name: "checkout-api", columns: [{ id: "s", type: "status" }, { id: "l", type: "link" }, { id: "d", type: "long_text" }, { id: "p", type: "people" }] }] } } };
      return { body: { data: { boards: [{ groups: [{ id: "topics", title: "G" }], columns: [] }] } } };
    });
    const out = await adapter(fetch).ensureContainerFor("acme/checkout-api", { name: "checkout-api", avoidKeys: new Set() });
    expect(out).toMatchObject({ created: false, container: { externalId: "18435799999", statusField: "s", linkField: "l", assigneeField: "p" } });
    expect(sent.some((q) => q.query.includes("create_board") || q.query.includes("create_column"))).toBe(false);
  });
});

describe("writing the link", () => {
  it("writes the link column with the totals, clears it, and treats a deleted item as already cleared", async () => {
    let gone = false;
    const { fetch, sent } = stub(() =>
      gone
        ? { body: { errors: [{ message: "Item not found", extensions: { code: "InvalidItemIdException", status_code: 200 } }], data: { change_multiple_column_values: null } } }
        : { body: { data: { change_multiple_column_values: { id: "1000001" } } } },
    );
    const m = adapter(fetch);
    const target = { externalId: "1000001", containerExternalId: BOARD.externalId, linkField: "link_1", ambientlyId: "wi-1" };
    await m.writeLink(target, { tasks: 3, tokens: 2_400_000, cost: 8.1, url: "https://dash/work-items/wi-1" });
    expect(sent[0].variables).toEqual({ board: BOARD.externalId, item: "1000001", values: JSON.stringify({ link_1: { url: "https://dash/work-items/wi-1", text: "3 agent tasks · 2.4M tokens · $8.10 estimated" } }) });
    await m.clearLink(target);
    expect(sent[1].variables.values).toBe(JSON.stringify({ link_1: null }));
    gone = true;
    await expect(m.clearLink(target)).resolves.toBeUndefined();
    await expect(m.writeLink({ ...target, linkField: null }, { tasks: 1, tokens: 1, cost: 0, url: "x" })).rejects.toMatchObject({ failure: "refused", message: expect.stringContaining("no link column") });
  });
});

describe("webhooks", () => {
  it("makes one webhook per board and event and returns their ids; removes only the ids it is given", async () => {
    let id = 0;
    const { fetch, sent } = stub((q) => (q.query.includes("create_webhook") ? { body: { data: { create_webhook: { id: String(++id) } } } } : { body: { data: { delete_webhook: { id: q.variables.id } } } }));
    const m = adapter(fetch);
    const made = await m.registerWebhooks([BOARD], "https://dash/api/v1/integrations/c1?secret=s");
    expect(made).toEqual({ [BOARD.externalId]: ["1", "2", "3", "4"] });
    expect(sent.map((q) => q.variables.event)).toEqual([...MONDAY_EVENTS]);
    await m.removeWebhooks([{ ...BOARD, webhookIds: ["2", "4"] }]);
    expect(sent.slice(4).map((q) => q.variables.id)).toEqual(["2", "4"]);
  });
});

describe("failures and the day's calls", () => {
  it("maps a bad token, a spent day, complexity limits and unknown errors", async () => {
    let answer: { status?: number; body: unknown } = { status: 401, body: { errors: [{ message: "Not authenticated", extensions: { code: "NOT_AUTHENTICATED" } }] } };
    const { fetch } = stub(() => answer);
    await expect(adapter(fetch).testCredential()).rejects.toMatchObject({ failure: "auth" });
    answer = { body: { errors: [{ message: "Daily limit exceeded", extensions: { code: "DAILY_LIMIT_EXCEEDED" } }] } };
    await expect(adapter(fetch).listContainers()).rejects.toMatchObject({ failure: "budget" });
    answer = { body: { errors: [{ message: "Complexity budget exhausted", extensions: { code: "COMPLEXITY_BUDGET_EXHAUSTED", retry_in_seconds: 12 } }] } };
    await expect(adapter(fetch).listContainers()).rejects.toMatchObject({ failure: "rate_limited", retryAfterMs: 12_000 });
    answer = { body: { errors: [{ message: "Unauthorized to load field 'Mutation.create_item', Reason: missing required scopes.", extensions: { code: "UNAUTHORIZED_FIELD_OR_TYPE" } }] } };
    await expect(adapter(fetch).listContainers()).rejects.toMatchObject({ failure: "refused" });
  });

  it("paces link refreshes and open-item listings by the day's cap, assuming the smallest until it knows the tier", async () => {
    const standard = adapter(stub(() => ({ body: ME })).fetch);
    expect(standard.pacing()).toEqual({ linkRefreshMs: 60 * 60_000, openItemsMs: 864_000 });
    await standard.testCredential();
    expect(standard.pacing()).toEqual({ linkRefreshMs: 60 * 60_000, openItemsMs: 864_000 });
    const pro = new MondayAdapter({ credential: "token-2", connectionKey: "conn-2", fetch: stub(() => ({ body: { data: { me: { account: { id: "1", slug: "big", tier: "pro" } } } } })).fetch });
    await pro.testCredential();
    expect(pro.pacing()).toEqual({ linkRefreshMs: 6 * 60_000, openItemsMs: 86_400 });
    const enterprise = new MondayAdapter({ credential: "token-3", connectionKey: "conn-3", fetch: stub(() => ({ body: { data: { me: { account: { id: "2", slug: "huge", tier: "enterprise" } } } } })).fetch });
    await enterprise.testCredential();
    // Never sooner than the debounce every tool gets.
    expect(enterprise.pacing().linkRefreshMs).toBe(3 * 60_000);
  });

  it("renews an app's token monday.com refused and asks again, counting both calls", async () => {
    const { fetch, sent } = stub((q) => (q.headers.authorization === "fresh" ? { body: ME } : { status: 401, body: { errors: [{ message: "Not Authenticated" }] } }));
    const renewed: string[] = [];
    const tokens = { kind: "oauth" as const, token: async () => "stale", renew: async () => (renewed.push("fresh"), "fresh") };
    const m = new MondayAdapter({ tokens, connectionKey: "conn-oauth", fetch });
    expect(await m.testCredential()).toEqual({ tenantId: "4471000", name: "acme" });
    expect(sent.map((r) => r.headers.authorization)).toEqual(["stale", "fresh"]);
    expect(renewed).toEqual(["fresh"]);
    expect(m.budget()).toEqual({ remaining: 998, limit: 1000 });
  });

  it("stops calling once the day's cap is spent, without asking monday.com", async () => {
    const { fetch, sent } = stub((q) => (q.query.includes("tier") ? { body: ME } : { body: { data: { items: [] } } }));
    const m = adapter(fetch);
    await m.testCredential();
    for (let i = 0; i < 999; i++) await m.fetchWorkItems(["1000001"], [BOARD]);
    expect(m.budget()).toEqual({ remaining: 0, limit: 1000 });
    await expect(m.fetchWorkItems(["1000001"], [BOARD])).rejects.toMatchObject({ failure: "budget" });
    expect(sent).toHaveLength(1000);
  });
});
