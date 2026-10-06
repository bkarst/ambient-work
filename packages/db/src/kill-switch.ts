// The kill switch (spec § Testing strategy, Safe rollout): one setting that reduces the router to
// plain pass-through with cost capture. Model traffic is never touched; the worker records each
// call with its tokens and cost and does nothing else until the switch is lifted.
//   pnpm kill-switch            show where it stands
//   pnpm kill-switch on|off     set it for every org in this deployment
//   pnpm kill-switch on --org Acme
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { auditLog, createDb, org, type Db } from "./index";

export async function setKillSwitch(db: Db, on: boolean, orgName?: string): Promise<{ name: string; changed: boolean }[]> {
  const orgs = await db.select({ id: org.id, name: org.name, killSwitch: org.killSwitch }).from(org).where(orgName ? eq(org.name, orgName) : undefined);
  const out = [];
  for (const o of orgs) {
    const changed = o.killSwitch !== on;
    if (changed) {
      await db.transaction(async (tx) => {
        await tx.update(org).set({ killSwitch: on }).where(eq(org.id, o.id));
        // No actor: this was done from the command line, by whoever can reach the database.
        await tx.insert(auditLog).values({ orgId: o.id, action: on ? "org.kill_switch.on" : "org.kill_switch.off", target: o.name, details: { via: "cli" } });
      });
    }
    out.push({ name: o.name, changed });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--org");
  const orgName = at >= 0 ? args.splice(at, 2)[1] : undefined;
  const { db, client } = createDb();
  if (args[0] === "on" || args[0] === "off") {
    const changed = await setKillSwitch(db, args[0] === "on", orgName);
    if (!changed.length) console.log(orgName ? `no org named ${orgName}` : "no orgs");
    for (const o of changed) console.log(`${o.name}: kill switch ${args[0]}${o.changed ? "" : " (already)"}`);
  } else if (args.length) {
    console.error("usage: pnpm kill-switch [on|off] [--org <name>]");
    process.exitCode = 2;
  } else {
    for (const o of await db.select({ name: org.name, killSwitch: org.killSwitch }).from(org)) console.log(`${o.name}: kill switch ${o.killSwitch ? "on" : "off"}`);
  }
  await client.end();
}
