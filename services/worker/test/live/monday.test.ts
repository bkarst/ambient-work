// The monday.com adapter against a real account (spec/pms-integration.md § Testing strategy, Live
// sandbox). Runs only with LIVE=1, TEST_MONDAY_TOKEN and TEST_MONDAY_BOARD (a board id), so the
// default test run never calls a tool:
//
//   cd services/worker && LIVE=1 TEST_MONDAY_BOARD=<id> node --env-file=../../.env node_modules/vitest/vitest.mjs run test/live/monday.test.ts
//
// It makes an item and, if the board has none, a link column, and removes both. With
// TEST_MONDAY_WEBHOOK_URL (a tunnel to test/capture/receiver.ts, which answers the challenge) it
// also makes the board's webhooks and removes them again.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContainerFields, ContainerRef } from "../../src/integrations/adapter";
import { MondayAdapter, MONDAY_EVENTS, resetMondayState } from "../../src/integrations/monday";

const env = process.env;
const enabled = env.LIVE === "1" && !!env.TEST_MONDAY_TOKEN && !!env.TEST_MONDAY_BOARD;

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch("https://api.monday.com/v2", { method: "POST", headers: { authorization: env.TEST_MONDAY_TOKEN!, "API-Version": "2026-10", "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
  const body = (await res.json()) as { data: T; errors?: { message: string }[] };
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
  return body.data;
}

describe.skipIf(!enabled)("monday.com adapter, live", () => {
  // Made when the tests run, not when the file loads: without a token the constructor refuses, and the file is skipped then.
  let monday: MondayAdapter;
  const unique = `Ambiently live test ${Date.now().toString(36)}`;
  let board: ContainerRef & ContainerFields;
  let itemId = "";
  let madeColumn = "";

  beforeAll(async () => {
    resetMondayState();
    monday = new MondayAdapter({ credential: env.TEST_MONDAY_TOKEN!, connectionKey: `live-${Date.now()}` });
    const containers = await monday.listContainers();
    const found = containers.find((c) => c.externalId === env.TEST_MONDAY_BOARD)!;
    const first = (type: string) => found.fields?.find((f) => f.type === type)?.id ?? null;
    let linkField = first("link");
    if (!linkField) {
      const c = await gql<{ create_column: { id: string } }>('mutation ($b: ID!) { create_column(board_id: $b, title: "Ambiently live", column_type: link) { id } }', { b: found.externalId });
      linkField = madeColumn = c.create_column.id;
    }
    board = { ...found, statusField: first("status"), assigneeField: first("people"), linkField };
    const made = await gql<{ create_item: { id: string } }>("mutation ($b: ID!, $n: String!) { create_item(board_id: $b, item_name: $n) { id } }", { b: board.externalId, n: unique });
    itemId = made.create_item.id;
  }, 60_000);

  const pushed: string[] = [];
  afterAll(async () => {
    for (const id of pushed) await gql("mutation ($i: ID!) { delete_item(item_id: $i) { id } }", { i: id }).catch(() => undefined);
    if (itemId) await gql("mutation ($i: ID!) { delete_item(item_id: $i) { id } }", { i: itemId }).catch(() => undefined);
    if (madeColumn) await gql("mutation ($b: ID!, $c: String!) { delete_column(board_id: $b, column_id: $c) { id } }", { b: board.externalId, c: madeColumn }).catch(() => undefined);
  });

  it("connects: names the account, knows its cap, and lists the board with its columns", async () => {
    expect(await monday.testCredential()).toEqual({ tenantId: expect.stringMatching(/^\d+$/), name: expect.any(String) });
    expect(monday.budget()).toEqual({ remaining: expect.any(Number), limit: expect.any(Number) });
    expect(board.statusField).toBeTruthy();
  });

  it("fetches the item by id, reading its status, and finds it among recent open items and when polling", async () => {
    const [found] = await monday.fetchWorkItems([itemId, "99999999999", "PAY-1"], [board]);
    expect(found).toMatchObject({ externalId: itemId, reference: itemId, title: unique, containerExternalId: board.externalId, statusCategory: "open", url: expect.stringContaining(itemId) });
    expect((await monday.openWorkItems(board, new Date(Date.now() - 60 * 60_000))).some((i) => i.externalId === itemId)).toBe(true);
    const polled = await monday.changesSince({}, [board]);
    expect(polled.events.some((e) => e.kind === "work_item_changed" && e.item.externalId === itemId)).toBe(true);
    // Search is fuzzy and its index lags: the call has to work, the new item need not be in it yet.
    expect(Array.isArray(await monday.searchWorkItems("Ambiently live test", [board]))).toBe(true);
  }, 60_000);

  it("writes the link column, overwrites it, and clears it; clearing on a deleted item is not an error", async () => {
    const target = { externalId: itemId, containerExternalId: board.externalId, linkField: board.linkField, ambientlyId: "live" };
    const read = async () => (await gql<{ items: { column_values: { value: string | null }[] }[] }>("query ($i: [ID!], $c: [String!]) { items(ids: $i) { column_values(ids: $c) { value } } }", { i: [itemId], c: [board.linkField] })).items[0].column_values[0].value;
    await monday.writeLink(target, { tasks: 1, tokens: 12_000, cost: 0.04, url: "https://ambiently.example/work-items/live" });
    expect(JSON.parse((await read())!)).toMatchObject({ url: "https://ambiently.example/work-items/live", text: "1 agent task · 12K tokens · $0.04 estimated" });
    await monday.writeLink(target, { tasks: 3, tokens: 2_400_000, cost: 8.1, url: "https://ambiently.example/work-items/live" });
    expect(JSON.parse((await read())!)).toMatchObject({ text: "3 agent tasks · 2.4M tokens · $8.10 estimated" });
    await monday.clearLink(target);
    expect(await read()).toBeNull();
    await expect(monday.clearLink({ ...target, externalId: "99999999999" })).resolves.toBeUndefined();
  }, 60_000);

  it.skipIf(!env.TEST_MONDAY_WEBHOOK_URL)("makes the board's webhooks through a tunnel that answers the challenge, and removes exactly those", async () => {
    const made = await monday.registerWebhooks([board], env.TEST_MONDAY_WEBHOOK_URL!);
    expect(made[board.externalId]).toHaveLength(MONDAY_EVENTS.length);
    const listed = async () => (await gql<{ webhooks: { id: string }[] }>("query ($b: ID!) { webhooks(board_id: $b) { id } }", { b: board.externalId })).webhooks.map((w) => String(w.id));
    expect(await listed()).toEqual(expect.arrayContaining(made[board.externalId]));
    await monday.removeWebhooks([{ ...board, webhookIds: made[board.externalId] }]);
    const left = await listed();
    expect(made[board.externalId].filter((id) => left.includes(id))).toEqual([]);
  }, 90_000);

  it("push mode: suggests a group and labels from the board, creates an item with its status label and link in one call, then renames it, moves it to done and refreshes its link in one call", async () => {
    const req = await monday.pushRequirements(board);
    expect(req.tool).toBe("monday");
    if (req.tool !== "monday") return;
    expect(req.groupId).toBeTruthy();
    expect(req.statusMap.in_progress && req.statusMap.completed).toBeTruthy();
    const settings = { groupId: req.groupId!, statusMap: req.statusMap, descriptionField: req.longTextColumns[0]?.id };
    const item = await monday.createWorkItem({ ...board, pushSettings: settings }, { title: `${unique} pushed`, description: "Created by the live test.", status: "in_progress", url: "https://ambiently.example/board?task=LIVE-1" }, { tasks: 1, tokens: 3_000, cost: 0.01, url: "https://ambiently.example/work-items/live" });
    pushed.push(item.externalId);
    expect(item.linkWritten).toBe(true);
    const read = async () => (await gql<{ items: { name: string; group: { id: string }; column_values: { id: string; text: string | null }[] }[] }>(
      "query ($i: [ID!]) { items(ids: $i) { name group { id } column_values { id text } } }", { i: [item.externalId] })).items[0];
    const first = await read();
    expect(first.group.id).toBe(req.groupId);
    expect(first.column_values.find((c) => c.id === board.statusField)?.text).toBe(req.statusMap.in_progress);
    expect(first.column_values.find((c) => c.id === board.linkField)?.text).toBe("1 agent task · 3K tokens · $0.01 estimated - https://ambiently.example/work-items/live");
    const target = { externalId: item.externalId, containerExternalId: board.externalId, statusField: board.statusField, linkField: board.linkField, ambientlyId: "live", pushSettings: settings };
    expect(await monday.updateWorkItem(target, { title: `${unique} pushed (renamed)`, status: "completed" }, { tasks: 1, tokens: 12_000, cost: 0.04, url: "https://ambiently.example/work-items/live" })).toEqual({ linkWritten: true, statusRefused: false });
    const second = await read();
    expect(second.name).toBe(`${unique} pushed (renamed)`);
    expect(second.column_values.find((c) => c.id === board.statusField)?.text).toBe(req.statusMap.completed);
    expect(second.column_values.find((c) => c.id === board.linkField)?.text).toContain("1 agent task");
  }, 60_000);
});
