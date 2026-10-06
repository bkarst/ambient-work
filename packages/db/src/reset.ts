// Dev only: empties every table and reseeds.
import { sql } from "drizzle-orm";
import { createDb, databaseUrl } from "./index";
import { seed } from "./seed";

if (!/localhost|127\.0\.0\.1/.test(databaseUrl())) throw new Error(`refusing to reset ${databaseUrl()}`);
const { db, client } = createDb();
await db.execute(sql`truncate org cascade`);
const o = await seed(db);
console.log(`reset and seeded org ${o.name}`);
await client.end();
