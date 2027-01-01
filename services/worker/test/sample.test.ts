// The sample data (src/sample): that it shows every state there is, that loading it costs nothing
// and reaches nothing, that nothing in it is real, and that it gives way to a real org completely.
import { call, createDb, hookEvent, org, pmsConnection, session, summary, task, taskEvent, taskWorkItem, user, workItem } from "@ambiently/db";
import { SAMPLE_ORG_ID, TASK_STATUSES } from "@ambiently/db/constants";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed, seedFakeTools } from "../../../packages/db/src/seed";
import { sweepAssociations } from "../src/integrations/associate";
import { FakeRegistry, seedFakes } from "../src/integrations/fake";
import { sweepLinkWrites } from "../src/integrations/links";
import type { IntegrationDeps } from "../src/integrations/registry";
import { redact } from "../src/redact";
import { jiraKeyCollision, plannedRateLimit } from "../src/replay/scenarios";
import { loadSample, RealOrgError, removeSample } from "../src/sample";
import { dateOf } from "../src/sample/play";
import { STORIES } from "../src/sample/stories";
import { ago, day } from "../src/sample/story";
import { replay, TEST_DATABASE_URL } from "./db";

const { db, client } = createDb(TEST_DATABASE_URL, { max: 4 });
const empty = () => db.execute(sql`truncate org cascade`);
/** A Sunday just after midnight: no working day is today, and the work of "minutes ago" was yesterday. */
const NOW = new Date(2026, 10, 15, 0, 20);
const LOAD_MS = 60_000;

/** Every table that says whose its rows are, from the database itself, so that a new one cannot be forgotten. */
async function orgTables(): Promise<string[]> {
  const rows = await client`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'org_id' order by 1`;
  return rows.map((r) => r.table_name as string);
}

beforeAll(async () => {
  await runMigrations(TEST_DATABASE_URL);
});
afterAll(async () => {
  await empty();
  await client.end();
});

describe("the sample data, loaded", () => {
  const outside = vi.fn(() => Promise.reject(new Error("the sample reached for the network")));
  beforeAll(async () => {
    await empty();
    vi.stubGlobal("fetch", outside);
    await loadSample(db, NOW);
    vi.unstubAllGlobals();
  }, LOAD_MS);

  it("has cards in every status on every board", async () => {
    const rows = await client`select tm.key_prefix as team, array_agg(distinct t.status) as statuses, count(*)::int as n from task t join team tm on tm.id = t.team_id group by 1 order by 1`;
    expect(rows.map((r) => r.team)).toEqual(["MOB", "PAY", "PLT", "WEB"]);
    for (const r of rows) expect([...r.statuses].sort(), r.team).toEqual([...TASK_STATUSES].sort());
  });

  it("has a card in each of the states a card can be in", async () => {
    const tasks = await db.select().from(task);
    const versions = await db.select({ taskId: summary.taskId, n: sql<number>`count(*)::int` }).from(summary).groupBy(summary.taskId);
    const today = NOW.toISOString().slice(0, 10);
    const some: Record<string, (t: (typeof tasks)[number]) => unknown> = {
      untested: (t) => t.flags.untested,
      "partly tested": (t) => t.flags.partialTests,
      "moved by hand": (t) => t.statusSource === "manual" && t.fieldLocks.status && t.prompts > 0,
      "moved by hand with no agent work": (t) => t.statusSource === "manual" && t.prompts === 0,
      "with a suggested update": (t) => t.suggestion?.title && t.suggestion.description,
      "with no summary yet": (t) => t.origin === "auto" && !t.lastSummarizedAt,
      "summarized more than once": (t) => versions.some((v) => v.taskId === t.id && v.n >= 3),
      "a question": (t) => t.type === "question",
      private: (t) => t.visibility === "private",
      "nobody's": (t) => t.origin === "auto" && !t.ownerId,
      "a follow-up": (t) => t.followUpOfId,
      overdue: (t) => t.status === "planned" && t.dueDate && t.dueDate < today,
      "with no priority": (t) => t.priority === null,
      "with some criteria ticked": (t) => t.acceptanceCriteria.some((c) => c.done) && t.acceptanceCriteria.some((c) => !c.done),
    };
    for (const [what, is] of Object.entries(some)) expect(tasks.some(is), what).toBe(true);
    // Reopened by evidence: a later edit took the card back from Completed.
    expect(await db.$count(taskEvent, and(eq(taskEvent.kind, "status_change"), eq(taskEvent.from, "completed"), eq(taskEvent.to, "in_progress"), eq(taskEvent.source, "rule")))).toBeGreaterThan(0);
  });

  it("comes from every harness, through the router and through hooks", async () => {
    const seen = await db.selectDistinct({ harness: session.harness, capturedBy: session.capturedBy }).from(session);
    expect(seen.map((s) => `${s.harness} ${s.capturedBy}`).sort()).toEqual(["claude_code hooks", "claude_code router", "codex router", "cursor hooks", "opencode router"]);
  });

  it("ties cards to work items in every way a person meets", async () => {
    const ties = await db.selectDistinct({ state: taskWorkItem.state }).from(taskWorkItem);
    expect(ties.map((t) => t.state).sort()).toEqual(["dismissed", "linked", "removed", "suggested"]);
  });

  it("gives each story a card, and every card of agent work a summary or a reason to have none", async () => {
    // The two seeded cards, and the one the build server's key made.
    expect(await db.$count(task)).toBe(STORIES.length + 3);
    const bare = await db.select({ title: task.title, lastActivityAt: task.lastActivityAt }).from(task).where(and(eq(task.origin, "auto"), sql`${task.lastSummarizedAt} is null`));
    // Only work from the last half hour has not been summarized.
    for (const t of bare) expect(NOW.getTime() - t.lastActivityAt!.getTime(), t.title).toBeLessThan(30 * 60_000);
  });

  it("leaves the worker nothing to do, and reached nothing while loading", async () => {
    expect(outside).not.toHaveBeenCalled();
    expect(await db.$count(task, or(isNotNull(task.summaryDueAt), isNotNull(task.associationDueAt)))).toBe(0);
    expect(await db.$count(workItem, isNotNull(workItem.linkDueAt))).toBe(0);
    expect(await db.$count(hookEvent)).toBe(0);
    // A connection no sweep looks at, with nothing to sign in with.
    expect(await db.select({ state: pmsConnection.state, credential: pmsConnection.credential }).from(pmsConnection)).toEqual([{ state: "paused", credential: null }]);
  });

  it("has nothing happen in the future", async () => {
    const late = NOW.toISOString();
    expect(await db.$count(call, sql`coalesce(${call.endedAt}, ${call.startedAt}) > ${late}`)).toBe(0);
    expect(await db.$count(taskEvent, sql`${taskEvent.at} > ${late}`)).toBe(0);
    expect(await db.$count(summary, sql`${summary.createdAt} > ${late}`)).toBe(0);
  });

  it("names nobody real, leads nowhere and holds nothing shaped like a secret", async () => {
    // Value by value: beside its value, a column's own name (token_hash) reads like a secret being set.
    const values: string[] = [];
    for (const t of [...(await orgTables()), "org"]) {
      for (const { row } of await client`select to_jsonb(x) as row from ${client(t)} x`) values.push(...Object.values(row as object).map((v) => (typeof v === "string" ? v : JSON.stringify(v))));
    }
    const all = values.join("\n");
    const emails = [...new Set(all.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g))].filter((e) => e !== "git@github.com");
    expect(emails.length).toBeGreaterThan(5);
    for (const e of emails) expect(e).toMatch(/@acme\.test$/);
    for (const url of new Set(all.match(/https?:\/\/[^\s"\\)]+/g))) expect(url).toMatch(/^https:\/\/(github\.com\/acme\/|acme-sample\.atlassian\.example\/)/);
    expect(values.filter((v) => redact(v) !== v)).toEqual([]);
  });

  it("leaves the stub stack's fake Jira one link to make and one to write, as deploy/smoke.sh expects", async () => {
    const fakes = new FakeRegistry();
    seedFakes(fakes, NOW);
    const deps: IntegrationDeps = { keys: null, fakes, dashboardUrl: "http://dash", setAside: async () => {} };
    await seedFakeTools(db, SAMPLE_ORG_ID);
    await seedFakeTools(db, SAMPLE_ORG_ID);
    expect((await db.select({ tenant: pmsConnection.tenantId }).from(pmsConnection)).map((c) => c.tenant).sort()).toEqual(["jira-fake", "sample-site"]);
    await replay(db, jiraKeyCollision(), NOW);
    const later = new Date(NOW.getTime() + 10 * 60_000);
    expect(await sweepAssociations(db, deps, later)).toEqual({ linked: 1, suggested: 0 });
    expect(await sweepLinkWrites(db, deps, new Date(later.getTime() + 10 * 60_000))).toMatchObject({ written: 1 });
  });

  it("is replaced by a fresh copy when it is loaded again", async () => {
    await db.update(task).set({ title: "Something tried out" }).where(eq(task.key, "PAY-1"));
    const { viewerId } = await loadSample(db, NOW);
    expect(await db.$count(org)).toBe(1);
    expect(await db.$count(task)).toBe(STORIES.length + 3);
    expect(await db.$count(task, eq(task.title, "Something tried out"))).toBe(0);
    // Whom the dashboard opens as when nobody was picked: the first person added.
    const [first] = await db.select({ id: user.id, name: user.name }).from(user).orderBy(user.createdAt).limit(1);
    expect(first).toEqual({ id: viewerId, name: "Dana Okafor" });
  }, LOAD_MS);

  it("still lets a scripted session work on a planned card", async () => {
    await replay(db, plannedRateLimit(), NOW);
    const [t] = await db.select({ status: task.status, prompts: task.prompts }).from(task).where(eq(task.key, "PAY-1"));
    expect(t.status).not.toBe("planned");
    expect(t.prompts).toBeGreaterThan(0);
  });

  it("goes without a trace, and takes nothing else with it", async () => {
    const [real] = await db.insert(org).values({ name: "Northwind" }).returning();
    await db.insert(user).values({ orgId: real.id, email: "ada@northwind.test", name: "Ada Park" });
    await db.transaction((tx) => removeSample(tx));
    for (const t of await orgTables()) {
      const [{ n }] = await client`select count(*)::int as n from ${client(t)} where org_id = ${SAMPLE_ORG_ID}`;
      expect(n, t).toBe(0);
    }
    expect(await db.select({ name: org.name }).from(org)).toEqual([{ name: "Northwind" }]);
    expect(await db.$count(user)).toBe(1);
  });
});

describe("the sample data, where it does not belong", () => {
  it("is never mixed with a real org", async () => {
    await empty();
    const real = await seed(db);
    await expect(loadSample(db, NOW)).rejects.toThrow(RealOrgError);
    expect(await db.select({ id: org.id }).from(org)).toEqual([{ id: real.id }]);
    expect(await db.$count(task)).toBe(2);
    expect(await db.transaction((tx) => removeSample(tx))).toBe(false);
    expect(await db.$count(task)).toBe(2);
  });
});

describe("the sample's dates", () => {
  it("count back over working days, at the local time", () => {
    const wednesday = new Date(2026, 10, 18, 14, 0);
    expect(dateOf(day(1, "10:15"), wednesday)).toEqual(new Date(2026, 10, 17, 10, 15));
    expect(dateOf(day(3, "10:15"), wednesday)).toEqual(new Date(2026, 10, 13, 10, 15));
    expect(dateOf(day(1, "10:15"), NOW)).toEqual(new Date(2026, 10, 13, 10, 15));
    expect(dateOf(ago(30), NOW)).toEqual(new Date(2026, 10, 14, 23, 50));
  });
});
