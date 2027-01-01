// First run: creating the org, and proposing the repository map from what the router has seen.
import { auditLog, membership, org, session, team, teamRepo, user } from "@ambiently/db";
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { runMigrations } from "../../../packages/db/src/migrate";
import { seed } from "../../../packages/db/src/seed";
import { db, pg } from "@/lib/db";
import { enroll } from "@/lib/enrollment";
import { createFirstOrg, orgExists, repoProposals } from "@/lib/first-run";
import { showingSample, startWithSample } from "@/lib/sample";
import { SettingsError } from "@/lib/settings-mutations";
import { AccessError, type Viewer } from "@/lib/viewer";

beforeAll(async () => {
  await runMigrations(process.env.AMBIENT_DATABASE_URL);
});
beforeEach(async () => {
  await db.execute(sql`truncate org cascade`);
});
afterAll(async () => {
  await pg.end();
});

const first = { orgName: "Northwind", name: "Ada Park", email: " Ada@Northwind.test ", teamName: "Engineering", keyPrefix: "eng" };

describe("a deployment nobody has set up", () => {
  it("lets the first person create the org, and nobody after them", async () => {
    expect(await orgExists()).toBe(false);
    await expect(createFirstOrg({ ...first, keyPrefix: "1" })).rejects.toThrow(ZodError);
    const { userId } = await createFirstOrg(first);
    expect(await orgExists()).toBe(true);
    const [u] = await db.select().from(user).where(eq(user.id, userId));
    const [t] = await db.select().from(team);
    expect(u).toMatchObject({ email: "ada@northwind.test", orgRole: "owner", defaultTeamId: t.id });
    expect(t).toMatchObject({ name: "Engineering", keyPrefix: "ENG" });
    expect(await db.select().from(membership)).toMatchObject([{ userId, teamId: t.id, role: "admin" }]);
    expect((await db.select().from(auditLog)).map((a) => a.action)).toEqual(["org.create"]);

    await expect(createFirstOrg({ ...first, orgName: "Someone else", email: "eve@elsewhere.test" })).rejects.toThrow(SettingsError);
    expect(await db.$count(org)).toBe(1);
  });

  it("gives only one of two people who submit at once the org", async () => {
    const results = await Promise.allSettled([createFirstOrg(first), createFirstOrg({ ...first, email: "eve@elsewhere.test" })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await db.$count(org)).toBe(1);
    expect(await db.$count(user)).toBe(1);
  });

  it("takes a new person's enrollment straight after, into the first team", async () => {
    await createFirstOrg(first);
    expect(await enroll({ email: "bo@northwind.test", accounts: [{ provider: "anthropic", accountId: "acct-bo-1" }] })).toMatchObject({ created: true });
    const [bo] = await db.select().from(user).where(eq(user.email, "bo@northwind.test"));
    const [t] = await db.select().from(team);
    expect(bo.defaultTeamId).toBe(t.id);
  });
});

describe("a dashboard showing the sample data", () => {
  it("fills an empty deployment, and says who to look at it as", async () => {
    expect(await showingSample()).toBe(false);
    const { viewerId } = await startWithSample();
    expect(await showingSample()).toBe(true);
    const [dana] = await db.select().from(user).where(eq(user.id, viewerId));
    expect(dana).toMatchObject({ name: "Dana Okafor", orgRole: "admin", orgId: SAMPLE_ORG_ID });
  }, 60_000);

  it("gives way to the first real org, which nobody can then replace", async () => {
    await seed(db, { id: SAMPLE_ORG_ID });
    const { userId } = await createFirstOrg(first);
    expect(await showingSample()).toBe(false);
    expect((await db.select().from(org)).map((o) => o.name)).toEqual(["Northwind"]);
    expect((await db.select().from(user)).map((u) => u.id)).toEqual([userId]);
    await expect(createFirstOrg({ ...first, orgName: "Someone else", email: "eve@elsewhere.test" })).rejects.toThrow(SettingsError);
    await expect(startWithSample()).rejects.toThrow(/Northwind/);
    expect(await db.$count(org)).toBe(1);
  });

  it("keeps the sample when the form is refused", async () => {
    await seed(db, { id: SAMPLE_ORG_ID });
    await expect(createFirstOrg({ ...first, keyPrefix: "1" })).rejects.toThrow(ZodError);
    expect(await showingSample()).toBe(true);
  });

  it("takes no one's machine: what it recorded would be deleted with the sample", async () => {
    await seed(db, { id: SAMPLE_ORG_ID });
    const people = await db.$count(user);
    await expect(enroll({ email: "bo@northwind.test", accounts: [{ provider: "anthropic", accountId: "acct-bo-1" }] })).rejects.toThrow(/sample data/);
    expect(await db.$count(user)).toBe(people);
  });
});

describe("proposing the repository map", () => {
  it("offers each unmapped repository to the team whose people worked there most", async () => {
    await seed(db);
    const users = Object.fromEntries((await db.select().from(user)).map((u) => [u.email.split("@")[0], u]));
    const teams = Object.fromEntries((await db.select().from(team)).map((t) => [t.keyPrefix, t]));
    const orgId = users.dana.orgId;
    const at = new Date();
    const work = (n: number, repo: string, who: typeof users.dana | null) =>
      Array.from({ length: n }, (_, i) => ({ orgId, harness: "claude_code" as const, externalSessionId: `${repo}-${who?.email ?? "nobody"}-${i}`, repo, userId: who?.id ?? null, firstCallAt: at, lastCallAt: at }));
    await db.insert(session).values([
      ...work(3, "acme/ledger", users.lee), // Lee's default team is Payments
      ...work(1, "acme/ledger", users.sam),
      ...work(2, "acme/landing", users.sam), // Sam's is Web
      ...work(1, "acme/mystery", null),
      ...work(4, "acme/payments-api", users.lee), // already mapped
      ...work(2, "scratch", users.lee), // a directory with no known repository
    ]);
    const dana: Viewer = { id: users.dana.id, orgId, name: "Dana", email: users.dana.email, orgRole: "admin", teams: [] };
    expect(await repoProposals(dana)).toEqual({
      proposals: [
        { repo: "acme/ledger", sessions: 4, teamId: teams.PAY.id },
        { repo: "acme/landing", sessions: 2, teamId: teams.WEB.id },
        { repo: "acme/mystery", sessions: 1, teamId: null },
      ],
      unnamed: 2,
    });
    await expect(repoProposals({ ...dana, orgRole: null })).rejects.toThrow(AccessError);
    expect(await db.$count(teamRepo)).toBe(2);
  });
});
