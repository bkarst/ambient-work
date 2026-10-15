// The tool-blind invariant (spec/pms-integration.md § Testing strategy): connecting Jira, monday.com
// or GitHub changes nothing about the token tasks usage produces. Every scripted session is run
// with nothing connected and again with every tool connected, and the tasks have to come out the
// same: boundaries, keys, titles, statuses, turns, costs, and the same questions put to the model.
// The one documented exception, a key in a connected Jira project's namespace, has its own test
// (key-guard.test.ts); here the connected site has no project sharing a board's prefix.
import { pmsContainer, projectContainer, signal, task, turn, type Db } from "@ambiently/db";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { sweepAssociations } from "../src/integrations/associate";
import { FakeRegistry } from "../src/integrations/fake";
import { sweepLinkWrites } from "../src/integrations/links";
import { sweepPush } from "../src/integrations/push";
import type { IntegrationDeps } from "../src/integrations/registry";
import { SCENARIOS, type ScenarioName } from "../src/replay/scenarios";
import { connectTool, replay, resetDatabase, seededOrg, stubModel, useDatabase } from "./db";

const db = useDatabase();
const END = new Date("2026-10-14T12:00:00Z");

async function snapshot(db: Db) {
  const tasks = await db.select().from(task).orderBy(asc(task.key));
  const out = [];
  for (const t of tasks) {
    const turns = await db.select({ prompt: turn.promptText, has: turn.hasWork }).from(turn).where(eq(turn.taskId, t.id)).orderBy(asc(turn.sequence));
    const signals = await db.select({ kind: signal.kind, outcome: signal.outcome }).from(signal).where(eq(signal.taskId, t.id)).orderBy(asc(signal.seq));
    out.push({
      key: t.key, title: t.title, status: t.status, type: t.type, origin: t.origin, repo: t.repo, branches: t.branches,
      prompts: t.prompts, toolCalls: t.toolCalls, cost: t.estimatedCost, tokens: t.inputTokens + t.outputTokens, evidence: t.evidence.length,
      turns, signals,
    });
  }
  return out;
}

/**
 * Every tool connected, tied to the seed's repositories, and full of work items whose titles match
 * the scenarios' work. Keys chosen so that no Jira project shares a board's prefix (PAY, WEB).
 */
async function connectEverything(db: Db, fakes: FakeRegistry, push = false) {
  const orgId = await seededOrg(db);
  const jira = fakes.get("jira").addContainer({ externalId: "10010", key: "OPS", name: "Operations" });
  jira.put({ externalId: "1", containerExternalId: "10010", reference: "OPS-1", title: "Fix flaky login test", statusCategory: "in_progress" });
  jira.put({ externalId: "2", containerExternalId: "10010", reference: "OPS-2", title: "Add rate limiting to upload API", statusCategory: "in_progress" });
  jira.put({ externalId: "3", containerExternalId: "10010", reference: "OPS-3", title: "Retry webhook delivery with backoff", statusCategory: "in_progress" });
  const monday = fakes.get("monday").addContainer({ externalId: "4471235", key: null, name: "Storefront roadmap" });
  monday.put({ externalId: "4471235001", containerExternalId: "4471235", title: "Order history empty state" });
  fakes.get("github").addContainer({ externalId: "acme/payments-api", key: null, name: "acme/payments-api" }).put({ externalId: "12", containerExternalId: "acme/payments-api", reference: "#12", title: "Login test is flaky on CI" });
  const j = await connectTool(db, "jira", { externalId: "10010", key: "OPS", name: "Operations" });
  const m = await connectTool(db, "monday", { externalId: "4471235", name: "Storefront roadmap" });
  const g = await connectTool(db, "github", { externalId: "acme/payments-api", name: "acme/payments-api" });
  await db.insert(projectContainer).values([
    { orgId, repo: "acme/payments-api", containerId: j.containerId, source: "admin", pushTarget: push },
    { orgId, repo: "acme/payments-api", containerId: g.containerId, source: "admin" },
    { orgId, repo: "acme/storefront", containerId: m.containerId, source: "admin", pushTarget: push },
  ]);
  if (push) {
    const since = new Date(END.getTime() - 24 * 60 * 60_000).toISOString();
    await db.update(pmsContainer).set({ mode: "push", pushSettings: { since, issueType: "10002" } }).where(eq(pmsContainer.id, j.containerId));
    await db.update(pmsContainer).set({ mode: "push", statusField: "status", linkField: "link", pushSettings: { since, groupId: "topics", statusMap: { in_progress: "Working on it", tested: "Working on it", completed: "Done", deployed: "Done" } } }).where(eq(pmsContainer.id, m.containerId));
  }
}

/** Answers the same-task question with "continue" and names the first candidate for every title question. */
const answers = (body: { messages: { content: string }[] }) => (body.messages[0].content.includes("work item") ? '{"match": 1, "confidence": 0.9}' : '{"same_task": true}');

describe("tool-blind invariant", () => {
  const names = (Object.keys(SCENARIOS) as ScenarioName[]).filter((n) => n !== "jiraKeyCollision");
  for (const name of names) {
    it(`${name} produces the same tasks with and without tools connected`, async () => {
      const plain = stubModel(answers);
      await replay(db, SCENARIOS[name](), END, { model: plain.cfg });
      const before = await snapshot(db);

      await resetDatabase(db);
      const fakes = new FakeRegistry();
      await connectEverything(db, fakes);
      const connected = stubModel(answers);
      await replay(db, SCENARIOS[name](), END, { model: connected.cfg });
      // The association step and the link writes run too: whatever they link, the tasks stay the same.
      const deps: IntegrationDeps = { keys: null, fakes, model: connected.cfg, dashboardUrl: "http://dash" };
      const later = new Date(END.getTime() + 10 * 60_000);
      await sweepAssociations(db, deps, later);
      await sweepLinkWrites(db, deps, later);
      const after = await snapshot(db);

      expect(after).toEqual(before);
      const segmenter = (calls: { purpose: string; user: string }[]) => calls.filter((c) => c.purpose === "segmenter");
      expect(segmenter(connected.calls)).toEqual(segmenter(plain.calls));

      // Once more with Jira and monday.com in push mode, items created and kept current: the tasks stay the same.
      await resetDatabase(db);
      const pushFakes = new FakeRegistry();
      await connectEverything(db, pushFakes, true);
      // No title match, so no suggestion holds creation back: push runs for every task it may.
      const pushing = stubModel((body) => (body.messages[0].content.includes("work item") ? '{"match": null}' : '{"same_task": true}'));
      await replay(db, SCENARIOS[name](), END, { model: pushing.cfg });
      const pushDeps: IntegrationDeps = { keys: null, fakes: pushFakes, model: pushing.cfg, dashboardUrl: "http://dash" };
      // As if summarized, so that push may run (it never writes a prompt); the snapshot leaves this out.
      await db.update(task).set({ lastSummarizedAt: END }).where(eq(task.origin, "auto"));
      const settled = new Date(END.getTime() + 40 * 60_000);
      await sweepAssociations(db, pushDeps, settled);
      await sweepPush(db, pushDeps, settled);
      await sweepLinkWrites(db, pushDeps, new Date(settled.getTime() + 10 * 60_000));
      expect(await snapshot(db)).toEqual(before);
      expect(segmenter(pushing.calls)).toEqual(segmenter(plain.calls));
      // Push did run: these scenarios' tasks settle with no work item, and get one.
      const created = (tool: "jira" | "monday") => pushFakes.get(tool).calls.filter((c) => c.op === "createWorkItem").length;
      if (name === "flakyLoginTest") expect(created("jira")).toBe(1);
      if (name === "orderHistory") expect(created("monday")).toBe(1);
    });
  }
});
