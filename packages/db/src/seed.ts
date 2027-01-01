// Dev seed: one org, two teams and a few people, so the board has someone to sign in as.
// The LiteLLM ids match router/config.dev.yaml and the replay fixtures.
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { createDb, DEFAULT_AUTO_STATUS_RULES, membership, org, pmsConnection, pmsContainer, task, team, teamRepo, user, type Db } from "./index";

export const SEED = {
  org: "Acme",
  teams: [
    { name: "Payments", keyPrefix: "PAY", litellmTeamId: "team-payments", repos: ["acme/payments-api"], deployCommands: ["^(\\./)?scripts/deploy\\.sh prod"] },
    { name: "Web", keyPrefix: "WEB", litellmTeamId: "team-web", repos: ["acme/storefront"] },
  ],
  users: [
    { email: "dana@acme.test", name: "Dana Okafor", litellmUserId: "user-dana", orgRole: "admin" as const, teams: { PAY: "admin" as const, WEB: "member" as const } },
    { email: "lee@acme.test", name: "Lee Tanaka", litellmUserId: "user-lee", orgRole: null, teams: { PAY: "member" as const } },
    { email: "sam@acme.test", name: "Sam Rivera", litellmUserId: "user-sam", orgRole: null, teams: { WEB: "member" as const } },
  ],
};

/** `id` names the org's row: the sample data is loaded onto this seed under an id of its own (services/worker/src/sample). */
export async function seed(db: Db, opts: { id?: string } = {}) {
  const existing = await db.select().from(org).where(eq(org.name, SEED.org));
  if (existing.length) return existing[0];

  const [o] = await db.insert(org).values({ id: opts.id, name: SEED.org }).returning();
  const teams = new Map<string, string>();
  for (const t of SEED.teams) {
    const [row] = await db
      .insert(team)
      .values({
        orgId: o.id, name: t.name, keyPrefix: t.keyPrefix, litellmTeamId: t.litellmTeamId, nextTaskSeq: 2,
        autoStatusRules: { ...DEFAULT_AUTO_STATUS_RULES, deployCommands: "deployCommands" in t ? t.deployCommands! : [] },
      })
      .returning();
    teams.set(t.keyPrefix, row.id);
    await db.insert(teamRepo).values(t.repos.map((repo) => ({ orgId: o.id, teamId: row.id, repo })));
  }
  const users = new Map<string, string>();
  for (const u of SEED.users) {
    const prefixes = Object.keys(u.teams);
    const [row] = await db
      .insert(user)
      .values({
        orgId: o.id,
        email: u.email,
        name: u.name,
        litellmUserId: u.litellmUserId,
        orgRole: u.orgRole,
        defaultTeamId: teams.get(prefixes[0]),
      })
      .returning();
    users.set(u.email, row.id);
    await db.insert(membership).values(
      Object.entries(u.teams).map(([prefix, role]) => ({ orgId: o.id, userId: row.id, teamId: teams.get(prefix)!, role })),
    );
  }
  // One planned card each, so agent work has something to link to.
  await db.insert(task).values([
    {
      orgId: o.id,
      teamId: teams.get("PAY")!,
      key: "PAY-1",
      title: "Add rate limiting to upload API",
      description: "Limit uploads per API key so one client cannot starve the others.",
      status: "planned",
      origin: "planned",
      ownerId: users.get("lee@acme.test"),
      priority: "P1",
      repo: "acme/payments-api",
      acceptanceCriteria: [
        { text: "Requests over the limit get a 429 with Retry-After", done: false },
        { text: "Limits are configurable per key", done: false },
      ],
      fieldLocks: { title: true, description: true },
    },
    {
      orgId: o.id,
      teamId: teams.get("WEB")!,
      key: "WEB-1",
      title: "Show order history on the account page",
      status: "planned",
      origin: "planned",
      ownerId: users.get("sam@acme.test"),
      priority: "P2",
      repo: "acme/storefront",
      fieldLocks: { title: true, description: true },
    },
  ]);
  return o;
}

/**
 * Development with AMBIENT_PMS_FAKE=1 (`compose.stub.yaml`): connects the fake Jira that the worker
 * and the dashboard then serve (services/worker/src/integrations/fake.ts), as an org admin would in
 * Settings → Integrations, so a replayed session is linked to a work item and its link written with
 * no real tool. The projects are the fake's own, PAY sharing its key with the Payments team on purpose.
 */
export async function seedFakeTools(db: Db, orgId: string): Promise<void> {
  const [existing] = await db.select({ id: pmsConnection.id }).from(pmsConnection).where(and(eq(pmsConnection.orgId, orgId), eq(pmsConnection.tenantId, "jira-fake")));
  if (existing) return;
  // The fakes never read the credential; it is stored as an unsealed one is in development.
  const [c] = await db
    .insert(pmsConnection)
    .values({ orgId, tool: "jira", tenantId: "jira-fake", name: "jira.fake", state: "connected", credential: `plain:${Buffer.from("fake:fake").toString("base64")}` })
    .returning({ id: pmsConnection.id });
  await db.insert(pmsContainer).values([
    { orgId, connectionId: c.id, externalId: "10001", key: "PAY", name: "Payments" },
    { orgId, connectionId: c.id, externalId: "10002", key: "OPS", name: "Operations" },
  ]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { db, client } = createDb();
  const o = await seed(db);
  console.log(`seeded org ${o.name} (${o.id})`);
  if (process.env.AMBIENT_PMS_FAKE === "1") {
    await seedFakeTools(db, o.id);
    console.log("connected the fake Jira (AMBIENT_PMS_FAKE=1)");
  }
  await client.end();
}
