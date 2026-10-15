// Pull mode end to end against a real monday.com board (spec/pms-integration.md § How an
// association gets made, § What Ambiently writes to monday.com): a session whose pull request title
// carries a real item's id, on a repository tied to the board, is linked to the item, and the link
// step writes the board's link column; disconnecting clears it and removes the board's webhooks.
// Live only (see test/live/monday.test.ts); needs TEST_MONDAY_WEBHOOK_URL as well. Uses the test
// database; makes an item and a link column on TEST_MONDAY_BOARD and removes both.
import { randomBytes } from "node:crypto";
import { pmsConnection, pmsContainer, projectContainer, task, taskWorkItem, workItem } from "@ambiently/db";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { sweepAssociations } from "../../src/integrations/associate";
import { disconnect } from "../../src/integrations/connections";
import type { IntegrationDeps } from "../../src/integrations/deps";
import { sweepLinkWrites } from "../../src/integrations/links";
import { MondayAdapter } from "../../src/integrations/monday";
import { sealSecret } from "../../src/integrations/secrets";
import { WrappedKeyRing } from "../../src/payload-crypto";
import { bash, ClaudeCodeSim, edit } from "../../src/replay/sim";
import { replay, seededOrg, useDatabase } from "../db";

const env = process.env;
const enabled = env.LIVE === "1" && !!env.TEST_MONDAY_TOKEN && !!env.TEST_MONDAY_BOARD && !!env.TEST_MONDAY_WEBHOOK_URL;
const db = useDatabase();

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch("https://api.monday.com/v2", { method: "POST", headers: { authorization: env.TEST_MONDAY_TOKEN!, "API-Version": "2026-10", "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
  const body = (await res.json()) as { data: T; errors?: { message: string }[] };
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
  return body.data;
}

describe.skipIf(!enabled)("pull mode against a real monday.com board", () => {
  const boardId = env.TEST_MONDAY_BOARD!;
  let itemId = "";
  let column = "";
  afterAll(async () => {
    if (itemId) await gql("mutation ($i: ID!) { delete_item(item_id: $i) { id } }", { i: itemId }).catch(() => undefined);
    if (column) await gql("mutation ($b: ID!, $c: String!) { delete_column(board_id: $b, column_id: $c) { id } }", { b: boardId, c: column }).catch(() => undefined);
  });

  it("links a session to the item its pull request names, writes the board's link column, and clears it and the webhooks on disconnect", async () => {
    column = (await gql<{ create_column: { id: string } }>('mutation ($b: ID!) { create_column(board_id: $b, title: "Ambiently", column_type: link) { id } }', { b: boardId })).create_column.id;
    itemId = (await gql<{ create_item: { id: string } }>("mutation ($b: ID!) { create_item(board_id: $b, item_name: \"Order history pagination (Ambiently end-to-end)\") { id } }", { b: boardId })).create_item.id;

    // What connecting does: the token is tested, then sealed with the org's key; the board's columns are picked, its webhooks made, and the repository tied.
    const token = env.TEST_MONDAY_TOKEN!;
    const probe = new MondayAdapter({ credential: token, connectionKey: "e2e-connect" });
    const tenant = await probe.testCredential();
    const ref = (await probe.listContainers()).find((c) => c.externalId === boardId)!;
    const statusField = ref.fields?.find((f) => f.type === "status")?.id ?? null;
    const assigneeField = ref.fields?.find((f) => f.type === "people")?.id ?? null;
    const orgId = await seededOrg(db);
    const keys = new WrappedKeyRing(db, randomBytes(32));
    const [c] = await db.insert(pmsConnection).values({ orgId, tool: "monday", tenantId: tenant.tenantId, name: tenant.name, state: "connected" }).returning();
    await db.update(pmsConnection).set({ credential: await sealSecret(keys, orgId, c.id, token) }).where(eq(pmsConnection.id, c.id));
    const webhooks = await probe.registerWebhooks([ref], env.TEST_MONDAY_WEBHOOK_URL!);
    const [k] = await db.insert(pmsContainer).values({ orgId, connectionId: c.id, externalId: boardId, name: ref.name, statusField, assigneeField, linkField: column, webhookIds: webhooks[boardId] }).returning();
    await db.insert(projectContainer).values({ orgId, repo: "acme/storefront", containerId: k.id, source: "admin" });
    const deps: IntegrationDeps = { keys, fakes: null, dashboardUrl: "https://ambiently.example" };

    // monday.com's GitHub integration asks for item ids in pull request titles; this agent follows it.
    const s = new ClaudeCodeSim({ sessionId: `5f0c2a9e-e2e1-4c0a-9d6e-${Date.now().toString().slice(-12)}`, litellmUserId: "user-sam", litellmTeamId: "team-web", cwd: "/Users/sam/src/storefront", branch: "order-history-pagination" });
    s.prompt("Paginate the order history list and open a PR.")
      .agent("", [bash("git remote -v", "origin\tgit@github.com:acme/storefront.git (fetch)\norigin\tgit@github.com:acme/storefront.git (push)"), edit("src/account/OrderHistory.tsx")])
      .agent("", [bash('git add -A && git commit -m "Paginate order history"', "[order-history-pagination 7a7a7a7] Paginate order history\n 1 file changed")])
      .agent("", [bash(`gh pr create --title "Order history pagination (${itemId})" --body "Pages of 20."`, "https://github.com/acme/storefront/pull/482")])
      .agent("Opened.");
    await replay(db, s.records);
    const [tk] = await db.select().from(task).where(eq(task.origin, "auto"));

    const later = new Date(Date.now() + 10 * 60_000);
    expect(await sweepAssociations(db, deps, later)).toEqual({ linked: 1, suggested: 0 });
    const [link] = await db.select().from(taskWorkItem).where(eq(taskWorkItem.taskId, tk.id));
    expect(link).toMatchObject({ state: "linked", method: "pr", evidence: { reference: itemId, foundIn: "pr_title" } });
    const [w] = await db.select().from(workItem).where(eq(workItem.id, link.workItemId));
    expect(w).toMatchObject({ reference: itemId, title: "Order history pagination (Ambiently end-to-end)", statusCategory: "open" });

    expect(await sweepLinkWrites(db, deps, new Date(Date.now() + 30 * 60_000))).toMatchObject({ written: 1, failed: 0 });
    const read = async () => (await gql<{ items: { column_values: { value: string | null }[] }[] }>("query ($i: [ID!], $c: [String!]) { items(ids: $i) { column_values(ids: $c) { value } } }", { i: [itemId], c: [column] })).items[0].column_values[0].value;
    expect(JSON.parse((await read())!)).toMatchObject({ url: `https://ambiently.example/work-items/${w.id}`, text: expect.stringMatching(/^1 agent task · \d+K? tokens · \$\d+\.\d\d estimated$/) });

    expect(await disconnect(db, deps, { connectionId: c.id, removeWritten: true, actorId: null })).toMatchObject({ linksRemoved: 1, linksFailed: 0, tasksAffected: 1 });
    expect(await read()).toBeNull();
    const left = (await gql<{ webhooks: { id: string }[] }>("query ($b: ID!) { webhooks(board_id: $b) { id } }", { b: boardId })).webhooks.map((x) => String(x.id));
    expect(webhooks[boardId].filter((id) => left.includes(id))).toEqual([]);
  }, 180_000);
});
