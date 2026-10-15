// What the tests that need Postgres share: one database, emptied and reseeded before each test.
// Files run one at a time (vitest.config.ts), so they can all use the same one.
import { createDb, org, pmsConnection, pmsContainer, task, taskEvent, type Db, type PmsTool } from "@ambiently/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { processAndStore, type ProcessDeps, type ProcessResult } from "../src/engine";
import type { ModelConfig } from "../src/config";
import type { CallRecord } from "../src/record";
import { shiftRecords } from "../src/replay/sim";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/ambient_work_test";

/** Call at the top of a test file. Registers the hooks and returns the connection. */
export function useDatabase(): Db {
  const { db, client } = createDb(TEST_DATABASE_URL, { max: 4 });
  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL);
  });
  beforeEach(() => resetDatabase(db));
  afterAll(async () => {
    await client.end();
  });
  return db;
}

/** Feeds records to the engine in order, as the consumer would. */
export async function feed(db: Db, records: CallRecord[], deps: ProcessDeps = {}): Promise<ProcessResult[]> {
  const out = [];
  for (const r of records) out.push(await processAndStore(db, r, r.payload as never, deps));
  return out;
}

/** Feeds a scripted session, whose times are offsets, placed so that it ends at `end`. */
export function replay(db: Db, records: CallRecord[], end = new Date(), deps: ProcessDeps = {}): Promise<ProcessResult[]> {
  return feed(db, shiftRecords(records, end), deps);
}

export const taskByKey = async (db: Db, key: string) => (await db.select().from(task).where(eq(task.key, key)))[0];

export const statusEvents = (db: Db, taskId: string) =>
  db.select().from(taskEvent).where(and(eq(taskEvent.taskId, taskId), eq(taskEvent.kind, "status_change"))).orderBy(asc(taskEvent.at), asc(taskEvent.id));


/** Empties the database and seeds it again, as before each test. */
export async function resetDatabase(db: Db): Promise<void> {
  await db.execute(sql`truncate org cascade`);
  await seed(db);
}

/** The seeded org's id. */
export const seededOrg = async (db: Db) => (await db.select({ id: org.id }).from(org))[0].id;

/**
 * Connects a tool to the seeded org, as the dashboard will once phase 3 exists: a connection with
 * one container. Nothing calls the tool; the rows are what the engine reads.
 */
export async function connectTool(db: Db, tool: PmsTool, container: { externalId: string; name: string; key?: string }): Promise<{ connectionId: string; containerId: string }> {
  const orgId = await seededOrg(db);
  const [c] = await db
    .insert(pmsConnection)
    .values({ orgId, tool, tenantId: `${tool}-test-tenant`, name: `${tool}.test`, state: "connected" })
    .onConflictDoNothing()
    .returning({ id: pmsConnection.id });
  const connectionId = c?.id ?? (await db.select({ id: pmsConnection.id }).from(pmsConnection).where(and(eq(pmsConnection.orgId, orgId), eq(pmsConnection.tool, tool))))[0].id;
  const [k] = await db
    .insert(pmsContainer)
    .values({ orgId, connectionId, externalId: container.externalId, name: container.name, key: container.key })
    .returning({ id: pmsContainer.id });
  return { connectionId, containerId: k.id };
}

/**
 * The product's own model access, answered by a stub instead of a proxy. `calls` holds every
 * request body sent, so a test can count the same-task questions asked and read their digests.
 */
export function stubModel(answer: (body: { messages: { role: string; content: string }[] }) => string = () => '{"same_task": true}'): { cfg: ModelConfig; calls: { purpose: string; user: string }[] } {
  const calls: { purpose: string; user: string }[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[]; metadata: { tags: string[] } };
    calls.push({ purpose: body.metadata.tags[1].replace("ambient-work:", ""), user: body.messages[1].content });
    const text = answer(body);
    return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: text } }], usage: { total_tokens: 10 } }), {
      status: 200, headers: { "content-type": "application/json", "x-litellm-response-cost": "0.00001" },
    });
  }) as typeof globalThis.fetch;
  return { cfg: { proxyUrl: "http://stub", apiKey: "sk-stub", model: "stub-model", fetch }, calls };
}
