import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export * from "./schema";
export { schema };

export type Db = PostgresJsDatabase<typeof schema>;
/** A Db or an open transaction on one. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0] | Db;

/** Channel the worker and web app use to announce task writes for live board updates. */
export const TASK_CHANNEL = "ambient_task";

export interface TaskNotification {
  orgId: string;
  teamId: string;
  taskId: string;
}

export function databaseUrl(): string {
  return process.env.AMBIENT_DATABASE_URL ?? "postgres://localhost:5432/ambient_work";
}

export function createDb(url = databaseUrl(), options: postgres.Options<{}> = {}) {
  const client = postgres(url, { onnotice: () => {}, ...options });
  const db: Db = drizzle(client, { schema });
  return { db, client };
}
