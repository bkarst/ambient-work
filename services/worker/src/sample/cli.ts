// The sample data from the command line.
//   pnpm db:seed              loads it, into a database no org has been set up in
//   pnpm db:reset [--force]   empties the database first (localhost only)
//   pnpm sample               loads it into a database of its own and opens a dashboard on that (serve.ts)
import { createDb, databaseUrl, org, type Db } from "@ambiently/db";
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { seedFakeTools } from "@ambiently/db/seed";
import { ne, sql } from "drizzle-orm";
import { loadConfig } from "../config";
import { loadSample, RealOrgError } from "./load";

const args = process.argv.slice(2);
const force = args.includes("--force");
const reset = args.includes("--reset");

async function main(db: Db): Promise<void> {
  if (reset) {
    if (!/localhost|127\.0\.0\.1/.test(databaseUrl())) throw new Error(`refusing to reset ${databaseUrl()}`);
    const [real] = await db.select({ name: org.name }).from(org).where(ne(org.id, SAMPLE_ORG_ID)).limit(1);
    if (real && !force) {
      console.error(`This database holds the org ${real.name}, which is not the sample data: resetting would delete all of its work for good.`);
      console.error("To see the sample data and leave it alone, run `pnpm sample`. To delete it, run `pnpm db:reset --force`.");
      process.exitCode = 1;
      return;
    }
    await db.execute(sql`truncate org cascade`);
  } else if (await db.$count(org, sql`${org.id} = ${SAMPLE_ORG_ID}`)) {
    // Compose runs this at every start: what someone tried out on the sample stays.
    console.log("The sample data is already loaded. `pnpm db:reset` loads it afresh, with today's dates.");
    return;
  }
  try {
    const { tasks, orgId } = await loadSample(db);
    if (loadConfig().pmsFake) await seedFakeTools(db, orgId);
    console.log(`Loaded the sample data: ${tasks} cards on four boards. Everyone and everything in it is made up.`);
  } catch (err) {
    if (!(err instanceof RealOrgError)) throw err;
    console.log(`Left the sample data out: this database already holds the org ${err.orgName}. \`pnpm sample\` opens the sample beside it.`);
  }
}

const { db, client } = createDb();
try {
  await main(db);
} finally {
  await client.end();
}
