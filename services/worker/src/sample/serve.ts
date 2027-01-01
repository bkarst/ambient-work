// `pnpm sample`: the sample data in a database of its own, and a dashboard on it, beside whatever
// this machine's real dashboard shows. Loaded afresh each time, so its dates are always recent.
import { spawn } from "node:child_process";
import { createDb, databaseUrl } from "@ambiently/db";
import { runMigrations } from "@ambiently/db/migrate";
import { sql } from "drizzle-orm";
import { loadSample } from "./load";

const DATABASE = "ambient_work_sample";
const PORT = "4101";

const at = (database: string) => {
  const url = new URL(databaseUrl());
  url.pathname = `/${database}`;
  return url.toString();
};
if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(databaseUrl()).hostname)) throw new Error("the sample dashboard runs on this machine's own Postgres; AMBIENT_DATABASE_URL names another");

const server = createDb(at("postgres"), { max: 1 });
try {
  const [found] = await server.db.execute(sql`select 1 from pg_database where datname = ${DATABASE}`);
  if (!found) await server.db.execute(sql.raw(`create database ${DATABASE}`));
} finally {
  await server.client.end();
}
await runMigrations(at(DATABASE));
const { db, client } = createDb(at(DATABASE));
try {
  const { tasks } = await loadSample(db);
  console.log(`Loaded the sample data: ${tasks} cards on four boards. Everyone and everything in it is made up.`);
} finally {
  await client.end();
}

// Not "localhost": cookies ignore the port, and the real dashboard remembers there who is looking.
const dashboard = `http://127.0.0.1:${PORT}`;
console.log(`\n  ${dashboard}\n`);
const child = spawn("pnpm", ["--filter", "web", "exec", "next", "dev", "-p", PORT, "-H", "127.0.0.1"], {
  stdio: "inherit",
  env: {
    ...process.env,
    AMBIENT_DATABASE_URL: at(DATABASE),
    AMBIENT_DASHBOARD_URL: dashboard,
    AMBIENT_WEB_BUILD_DIR: ".next-sample",
    // Nothing on the sample reaches a real tool, whatever .env holds.
    AMBIENT_JIRA_CLIENT_ID: "", AMBIENT_JIRA_CLIENT_SECRET: "", AMBIENT_MONDAY_CLIENT_ID: "", AMBIENT_MONDAY_CLIENT_SECRET: "",
  },
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 0));
