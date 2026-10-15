// Dev only: empties every table and reseeds.
import { sql } from "drizzle-orm";
import { createDb, databaseUrl } from "./index";
import { seed, seedFakeTools } from "./seed";

if (!/localhost|127\.0\.0\.1/.test(databaseUrl())) throw new Error(`refusing to reset ${databaseUrl()}`);
const { db, client } = createDb();
await db.execute(sql`truncate org cascade`);
const o = await seed(db);
if (process.env.AMBIENT_PMS_FAKE === "1") await seedFakeTools(db, o.id);
console.log(`reset and seeded org ${o.name}${process.env.AMBIENT_PMS_FAKE === "1" ? ", with the fake Jira connected" : ""}`);
await client.end();
