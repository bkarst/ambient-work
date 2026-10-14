// What the tests that need Postgres share: one database, emptied and reseeded before each test.
// Files run one at a time (vitest.config.ts), so they can all use the same one.
import { createDb, task, taskEvent, type Db } from "@ambiently/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { processAndStore, type ProcessDeps, type ProcessResult } from "../src/engine";
import type { CallRecord } from "../src/record";
import { shiftRecords } from "../src/replay/sim";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/ambient_work_test";

/** Call at the top of a test file. Registers the hooks and returns the connection. */
export function useDatabase(): Db {
  const { db, client } = createDb(TEST_DATABASE_URL, { max: 4 });
  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL);
  });
  beforeEach(async () => {
    await db.execute(sql`truncate org cascade`);
    await seed(db);
  });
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
