import "server-only";
import { createDb } from "@ambiently/db";

// One pool per server process; `next dev` reloads modules, so it lives on globalThis.
const globalForDb = globalThis as unknown as { ambientDb?: ReturnType<typeof createDb> };

const handle = (globalForDb.ambientDb ??= createDb(undefined, { max: 10 }));

export const db = handle.db;
export const pg = handle.client;
