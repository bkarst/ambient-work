// Loads the sample data: a made-up company whose board, history and settings show what the product
// does, for someone opening it for the first time. Every word of it is written in stories/. The
// stories are put through the real engine in the order they happened, so what the dashboard shows
// is what the same work would have produced.
//
// It runs in one transaction. A worker may be running (it waits for an org to exist), and tasks come
// out of the engine due a summary: nothing outside sees them until they have been marked as done, so
// no model is ever asked about them.
import { apiKey, auditLog, hookEvent, hookToken, membership, org, providerAccount, session, task, taskEvent, team, teamRepo, user, workItem, type Db, type Tx } from "@ambiently/db";
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { seed as seedOrg } from "@ambiently/db/seed";
import { and, eq, sql } from "drizzle-orm";
import { DEFAULT_ENROLLMENT_USER_ID, DEFAULT_SUMMARIZER_MODEL } from "../config";
import { processAndStore } from "../engine";
import { processHookEvents } from "../hooks";
import { Prices } from "../pricing";
import type { CallRecord } from "../record";
import { ClaudeCodeSim, CodexSim, bash, edit, read, shResult } from "../replay/sim";
import { applySummary, summarySchema } from "../summarizer";
import { allocateTaskKey } from "../tasks";
import { beatsOf, dateOf, dice, externalId, hex, isHooked, realisticUsage, SAMPLE_PRICES, uuidFrom, type Beat } from "./play";
import { removeSample } from "./remove";
import { STORIES } from "./stories";
import { day, type Action, type Person, type Plan, type Session, type Story, type SummaryText, type TeamPrefix, type When } from "./story";
import { loadWorkItems } from "./work-items";
import { LEAVER, MORE_TEAMS, PEOPLE, REPOS, TEAM_RULES } from "./world";

export interface SampleLoaded {
  orgId: string;
  /** The person to look at the dashboard as: an org admin with work in every state. */
  viewerId: string;
  tasks: number;
}

/** The org someone set up, when the database has one that is not the sample. */
export class RealOrgError extends Error {
  constructor(readonly orgName: string) {
    super(`this database already holds the org ${orgName}, so the sample data was left out`);
  }
}

/** When the company started using the product: before anything in the stories. */
const FOUNDED = day(24, "09:05");

interface Loading {
  tx: Tx;
  now: Date;
  users: Record<Person, string>;
  teams: Record<TeamPrefix, string>;
  /** The card each story became. */
  cards: Map<string, string>;
}

/**
 * Loads the sample into a database with no org, replacing a sample that is already there.
 * @throws RealOrgError when the database holds any other org: real work and the sample never mix
 */
export async function loadSample(db: Db, now = new Date()): Promise<SampleLoaded> {
  return db.transaction(async (tx) => {
    // The lock the first-run form takes, so the two cannot both create an org.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ambient-work:first-org', 0))`);
    const orgs = await tx.select({ id: org.id, name: org.name }).from(org);
    const real = orgs.find((o) => o.id !== SAMPLE_ORG_ID);
    if (real) throw new RealOrgError(real.name);
    if (orgs.length) await removeSample(tx);

    const l: Loading = { tx, now, ...(await company(tx, now)), cards: new Map() };
    const moments = [...STORIES.flatMap((s) => momentsOf(l, s)), ...strangers(l)].sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);
    for (const m of moments) {
      if (m.at > now) throw new Error(`the sample has something happen after it was loaded: ${m.what}`);
      await m.run();
    }
    await loadWorkItems(l);
    await settle(l);
    return { orgId: SAMPLE_ORG_ID, viewerId: l.users.dana, tasks: await tx.$count(task, eq(task.orgId, SAMPLE_ORG_ID)) };
  });
}

// -- the company -------------------------------------------------------------------------------------

async function company(tx: Tx, now: Date) {
  const founded = dateOf(FOUNDED, now);
  const later = (minutes: number) => new Date(founded.getTime() + minutes * 60_000);
  // The development seed, so its people, teams and two planned cards, which the replay scenarios and
  // the development keys rely on, are the same ones.
  await seedOrg(tx as Db, { id: SAMPLE_ORG_ID });
  // Prompts stay for as long as calls do: the sample should not fade a month after it was loaded.
  await tx.update(org).set({ createdAt: founded, payloadRetentionDays: 396 }).where(eq(org.id, SAMPLE_ORG_ID));

  const teams = {} as Record<TeamPrefix, string>;
  for (const t of MORE_TEAMS) await tx.insert(team).values({ orgId: SAMPLE_ORG_ID, ...t });
  for (const row of await tx.select().from(team).where(eq(team.orgId, SAMPLE_ORG_ID))) {
    const prefix = row.keyPrefix as TeamPrefix;
    const { promptVisibility, ...rules } = TEAM_RULES[prefix];
    teams[prefix] = row.id;
    await tx.update(team).set({ promptVisibility, autoStatusRules: { ...row.autoStatusRules, ...rules }, createdAt: later(Object.keys(TEAM_RULES).indexOf(prefix)) }).where(eq(team.id, row.id));
  }
  for (const [repo, { team: prefix }] of Object.entries(REPOS)) {
    if (prefix) await tx.insert(teamRepo).values({ orgId: SAMPLE_ORG_ID, teamId: teams[prefix], repo: `acme/${repo}`, createdAt: later(5) }).onConflictDoUpdate({ target: [teamRepo.orgId, teamRepo.repo], set: { createdAt: later(5) } });
  }

  const users = {} as Record<Person, string>;
  for (const [i, [key, p]] of Object.entries(PEOPLE).entries()) {
    // With no one picked, the dashboard opens as whoever was added first: Dana.
    const values = { name: p.name, litellmUserId: p.litellmUserId, orgRole: p.orgRole, defaultTeamId: teams[p.home], createdAt: later(i) };
    const [row] = await tx.insert(user).values({ orgId: SAMPLE_ORG_ID, email: p.email, ...values }).onConflictDoUpdate({ target: [user.orgId, user.email], set: values }).returning({ id: user.id });
    users[key as Person] = row.id;
    for (const [prefix, role] of Object.entries(p.teams)) {
      await tx.insert(membership).values({ orgId: SAMPLE_ORG_ID, userId: row.id, teamId: teams[prefix as TeamPrefix], role }).onConflictDoUpdate({ target: [membership.userId, membership.teamId], set: { role } });
    }
    // The accounts their agents are signed in to, as the install command registers them.
    await tx.insert(providerAccount).values([
      { orgId: SAMPLE_ORG_ID, userId: row.id, provider: "anthropic", accountId: uuidFrom(`account:${p.litellmUserId}`), source: "installer", createdAt: later(20 + i) },
      { orgId: SAMPLE_ORG_ID, userId: row.id, provider: "openai", accountId: uuidFrom(`chatgpt:${p.litellmUserId}`), source: "installer", createdAt: later(20 + i) },
    ]);
  }
  await tx.insert(user).values({ orgId: SAMPLE_ORG_ID, ...LEAVER, defaultTeamId: teams.PLT, createdAt: later(9), disabledAt: dateOf(day(12, "17:30"), now) });
  // The build server's key: a service account with no person behind it.
  await tx.insert(apiKey).values({ orgId: SAMPLE_ORG_ID, teamId: teams.PLT, litellmKeyAlias: "nightly-builds", keyHash: hex("key:nightly-builds", 64), harnessLabel: "Claude Code", createdAt: later(40) });

  // The seed's two planned cards were planned by someone, at some point.
  for (const [key, by, at] of [["PAY-1", "dana", day(9, "10:40")], ["WEB-1", "grace", day(7, "15:10")]] as const) {
    const created = dateOf(at, now);
    const [t] = await tx.update(task).set({ createdAt: created, lastActivityAt: created, rank: 1 }).where(and(eq(task.orgId, SAMPLE_ORG_ID), eq(task.key, key))).returning({ id: task.id });
    await tx.insert(taskEvent).values({ orgId: SAMPLE_ORG_ID, taskId: t.id, kind: "created", source: "user", actorId: users[by], at: created });
  }

  const audit = (by: Person, when: When, action: string, target: string, details: Record<string, unknown>) => ({ orgId: SAMPLE_ORG_ID, actorId: users[by], action, target, details, at: dateOf(when, now) });
  await tx.insert(auditLog).values([
    audit("priya", FOUNDED, "org.create", "Acme", { team: "PLT" }),
    audit("priya", day(24, "09:20"), "team.create", "PAY", { name: "Payments" }),
    audit("priya", day(24, "09:21"), "team.create", "WEB", { name: "Web" }),
    audit("priya", day(24, "09:24"), "team.create", "MOB", { name: "Mobile" }),
    audit("priya", day(24, "09:40"), "person.create", PEOPLE.grace.email, { orgRole: null, litellmUserId: PEOPLE.grace.litellmUserId }),
    audit("priya", day(23, "11:02"), "person.org_role", PEOPLE.dana.email, { from: null, to: "admin" }),
    audit("dana", day(22, "14:16"), "team.prompt_visibility", "PAY", { from: "summaries", to: "team" }),
    audit("dana", day(22, "14:16"), "team.update", "PAY", { changed: ["deployCommands"] }),
    audit("priya", day(21, "10:05"), "team.member.role", "WEB", { person: PEOPLE.ingrid.email, role: "admin", from: "member" }),
    audit("ingrid", day(20, "09:48"), "team.prompt_visibility", "WEB", { from: "summaries", to: "owner" }),
    audit("mateo", day(19, "16:30"), "team.update", "MOB", { changed: ["partialTestsReachTested"] }),
    audit("priya", day(18, "13:12"), "team.update", "PLT", { changed: ["completedOn", "testCommands"] }),
    audit("dana", day(13, "10:26"), "team.member.add", "WEB", { person: PEOPLE.dana.email, role: "member" }),
    audit("priya", day(12, "17:30"), "person.disable", LEAVER.email, {}),
    audit("priya", day(8, "09:33"), "person.org_role", PEOPLE.grace.email, { from: null, to: "viewer" }),
  ]);
  return { users, teams };
}

// -- the stories -------------------------------------------------------------------------------------

/** One thing that happened. Everything is run in the order of `at`, whichever story it belongs to. */
interface Moment {
  at: Date;
  order: number;
  what: string;
  run: () => Promise<void>;
}

const plus = (at: Date, minutes: number) => new Date(at.getTime() + minutes * 60_000);

function momentsOf(l: Loading, story: Story): Moment[] {
  const out: Moment[] = [];
  const add = (at: Date, what: string, run: () => Promise<void>) => out.push({ at, order: out.length, what: `${story.id}: ${what}`, run });
  const { plan } = story;
  if (plan) {
    const at = dateOf(plan.at, l.now);
    add(at, "planned", () => planCard(l, story.id, plan, at));
    if (plan.moved) {
      const { by, to, at: when } = plan.moved;
      add(dateOf(when, l.now), "moved", () => act(l, story.id, { by, do: "move", to }, dateOf(when, l.now)));
    }
  }
  for (const [i, s] of (story.sessions ?? []).entries()) {
    const seed = `${story.id}:${i}`;
    /** The card the turn is about: the story's own, until a turn opens another. */
    let card = story.id;
    const cardOf = s.turns.map((t) => (card = t.opens ?? card));
    for (const beat of beatsOf(s, seed, l.now)) {
      const id = cardOf[beat.turn];
      add(beat.at, "agent work", () => work(l, id, s, seed, beat));
      if (!beat.endsTurn) continue;
      const t = s.turns[beat.turn];
      const { summary } = t;
      if (summary) add(plus(beat.at, 1.4), "summary", () => summarize(l, id, summary, plus(beat.at, 1.4)));
      for (const a of t.then ?? []) add(plus(beat.at, a.after ?? 4), a.do, () => act(l, id, a, plus(beat.at, a.after ?? 4)));
    }
  }
  return out;
}

/** Hands the engine one call, or one turn's hook events, and notes which card it landed on. */
async function work(l: Loading, story: string, s: Session, seed: string, beat: Beat): Promise<void> {
  const taskId = "record" in beat ? await routedCall(l, beat.record) : await hookTurn(l, s, seed, beat);
  if (!beat.endsTurn) return;
  if (!taskId) throw new Error(`the sample's ${story} got no card`);
  const known = l.cards.get(story);
  if (known && known !== taskId) throw new Error(`the sample's ${story} was split over two cards`);
  if (!known && [...l.cards.values()].includes(taskId)) throw new Error(`the sample's ${story} landed on another story's card`);
  l.cards.set(story, taskId);
}

async function routedCall(l: Loading, record: CallRecord): Promise<string | null> {
  const r = await withKeys(l, record);
  return (await processAndStore(l.tx as Db, r, r.payload as never)).taskId ?? null;
}

async function hookTurn(l: Loading, s: Session, seed: string, beat: Extract<Beat, { events: unknown }>): Promise<string | null> {
  const key = { orgId: SAMPLE_ORG_ID, harness: s.agent === "cursor" ? ("cursor" as const) : ("claude_code" as const), externalSessionId: externalId(seed) };
  const events = await withKeys(l, beat.events);
  await l.tx.insert(hookEvent).values(events.map((e) => ({ ...e, at: new Date(e.at), ...key, userId: l.users[s.by], receivedAt: beat.at })));
  await processHookEvents(l.tx as Db, { prices: Prices.of(SAMPLE_PRICES), now: beat.at, settleMs: 0 });
  const [row] = await l.tx.select({ taskId: session.currentTaskId }).from(session).where(and(eq(session.orgId, key.orgId), eq(session.harness, key.harness), eq(session.externalSessionId, key.externalSessionId)));
  return row?.taskId ?? null;
}

/** Fills in `{key:story}` wherever someone typed another card's key. */
async function withKeys<T>(l: Loading, value: T): Promise<T> {
  let text = JSON.stringify(value);
  const named = [...new Set([...text.matchAll(/\{key:([\w-]+)\}/g)].map((m) => m[1]))];
  if (!named.length) return value;
  for (const id of named) text = text.replaceAll(`{key:${id}}`, (await cardRow(l, id)).key);
  return JSON.parse(text) as T;
}

async function cardRow(l: Loading, story: string) {
  const id = l.cards.get(story);
  const [t] = id ? await l.tx.select().from(task).where(eq(task.id, id)) : [];
  if (!t) throw new Error(`the sample names ${story} before it has a card`);
  return t;
}

/** What the summarizer does once a turn has settled, with text written for the sample in place of a model's reply. */
async function summarize(l: Loading, story: string, text: SummaryText, at: Date): Promise<void> {
  const t = await cardRow(l, story);
  const roll = dice(`${t.key}:${text.title}:${text.description}`);
  const [input, output] = [roll(700, 1900), roll(70, 160)];
  await applySummary(l.tx, t, summarySchema.parse(text), { model: DEFAULT_SUMMARIZER_MODEL, tokens: input + output, cost: (input * 0.1 + output * 0.2) / 1e6 }, at);
}

/** What the dashboard writes when a person plans a card (planTask in apps/web/src/lib/mutations.ts). */
async function planCard(l: Loading, story: string, p: Plan, at: Date): Promise<void> {
  const teamId = l.teams[p.team];
  const due = p.due === undefined ? null : new Date(l.now.getTime() + p.due * 24 * 60 * 60_000);
  const [created] = await l.tx
    .insert(task)
    .values({
      orgId: SAMPLE_ORG_ID, teamId, key: await allocateTaskKey(l.tx, teamId), title: p.title, description: p.description ?? "", status: "planned", origin: "planned",
      ownerId: p.owner ? l.users[p.owner] : null, priority: p.priority ?? null, repo: p.repo ? `acme/${p.repo}` : null, rank: l.cards.size + 2,
      dueDate: due && `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, "0")}-${String(due.getDate()).padStart(2, "0")}`,
      acceptanceCriteria: (p.criteria ?? []).map((text) => ({ text, done: false })), fieldLocks: { title: true, description: true }, createdAt: at, lastActivityAt: at,
    })
    .returning({ id: task.id });
  await l.tx.insert(taskEvent).values({ orgId: SAMPLE_ORG_ID, taskId: created.id, kind: "created", source: "user", actorId: l.users[p.by], at });
  l.cards.set(story, created.id);
}

/** What the dashboard writes when a person changes a card (moveTask, editTask and setCriterion, in the same file). */
async function act(l: Loading, story: string, a: Action, at: Date): Promise<void> {
  const t = await cardRow(l, story);
  const actorId = l.users[a.by];
  const event = { orgId: SAMPLE_ORG_ID, taskId: t.id, source: "user" as const, actorId, at };
  const set = (patch: Partial<typeof task.$inferInsert>) => l.tx.update(task).set(patch).where(eq(task.id, t.id));
  const audit = (action: string, details: Record<string, unknown>) => l.tx.insert(auditLog).values({ orgId: SAMPLE_ORG_ID, actorId, action, target: t.key, details, at });
  switch (a.do) {
    case "move":
      await set({ status: a.to, statusSource: "manual", evidence: [], flags: {}, fieldLocks: { ...t.fieldLocks, status: true } });
      await l.tx.insert(taskEvent).values({ ...event, kind: "status_change", field: "status", from: t.status, to: a.to });
      await audit("task.status.manual", { from: t.status, to: a.to });
      return;
    case "edit":
      for (const f of ["title", "description"] as const) {
        const text = a[f];
        if (!text || text === t[f]) continue;
        t.fieldLocks = { ...t.fieldLocks, [f]: true };
        await set({ [f]: text, fieldLocks: t.fieldLocks });
        await l.tx.insert(taskEvent).values({ ...event, kind: "edit", field: f, from: t[f], to: text });
      }
      return;
    case "tick":
      await set({ acceptanceCriteria: t.acceptanceCriteria.map((c, i) => (i === a.criterion ? { ...c, done: true } : c)) });
      return;
    case "make_private":
      await set({ visibility: "private" });
      await l.tx.insert(taskEvent).values({ ...event, kind: "edit", field: "visibility", from: "team", to: "private" });
      await audit("task.visibility", { to: "private" });
  }
}

// -- traffic with no person behind it ----------------------------------------------------------------

const BUILD = "build server";
const BUILD_SUMMARY: SummaryText = {
  title: "Update dependencies with patch releases",
  description: "Five of the storefront's dependencies had patch releases and are now up to date. All 264 tests pass and the change is on main. It was run by the build server's key, which belongs to no one.",
  keywords: ["dependencies", "patch releases"],
};

/** What fills Settings → Unattributed: a build server's key nobody has mapped, and two accounts nobody has claimed. */
function strangers(l: Loading): Moment[] {
  const sessions: { what: string; start: When; records: CallRecord[] }[] = [];

  // The key names a team and no person, so its work gets a card that belongs to nobody.
  const build = new ClaudeCodeSim({ sessionId: uuidFrom("stranger:build"), litellmUserId: null, litellmTeamId: "team-web", cwd: "/home/runner/work/storefront" })
    .prompt("Update the dependencies that have patch releases, run the tests, and push to main if they pass.")
    .agent("", [bash("git remote -v", "origin\thttps://github.com/acme/storefront (fetch)\norigin\thttps://github.com/acme/storefront (push)"), bash("pnpm outdated --format json > /tmp/outdated.json; wc -l /tmp/outdated.json", "41 /tmp/outdated.json")])
    .agent("Five packages have patch releases.", [edit("/home/runner/work/storefront/package.json"), bash("pnpm install", "Packages: +5 -5\nDone in 9.4s")])
    .agent("", [bash("pnpm test", " Test Files  38 passed (38)\n      Tests  264 passed (264)\n   Duration  21.60s")])
    .agent("", [bash('git add -A && git commit -m "Update patch releases"', `[main ${hex("build", 7)}] Update patch releases\n 2 files changed, 31 insertions(+), 31 deletions(-)`), bash("git push origin main", `To https://github.com/acme/storefront\n   ${hex("build:before", 7)}..${hex("build", 7)}  main -> main`)])
    .agent("Updated five packages to their latest patch releases. All 264 tests pass and the change is on main.");
  for (const r of build.records) {
    r.key_hash = hex("key:storefront-build", 64);
    r.account_uuid = null;
    (r.payload!.request as { metadata?: unknown }).metadata = {};
  }
  sessions.push({ what: BUILD, start: day(3, "05:30"), records: build.records });

  const unknown = (sessionId: string) => ({ sessionId: uuidFrom(sessionId), litellmUserId: DEFAULT_ENROLLMENT_USER_ID, litellmTeamId: null });
  const exports = new ClaudeCodeSim({ ...unknown("stranger:exports"), cwd: "/Users/rowan/src/data-exports" })
    .prompt("Add the customer's country to the orders export, next to the postcode.")
    .agent("", [bash("git remote -v", "origin\tgit@github.com:acme/data-exports.git (fetch)\norigin\tgit@github.com:acme/data-exports.git (push)"), read("/Users/rowan/src/data-exports/exports/orders.py")])
    .agent("", [edit("/Users/rowan/src/data-exports/exports/orders.py"), edit("/Users/rowan/src/data-exports/tests/test_orders.py")])
    .agent("", [bash("pytest -q", "17 passed in 0.93s")])
    .agent("The orders export now has a country column after the postcode, with a test for it.");
  for (const r of exports.records) Object.assign(r, { account_uuid: uuidFrom("account:rowan"), key_hash: hex("key:enrollment", 64) });
  sessions.push({ what: "unclaimed Claude account", start: day(2, "14:05"), records: exports.records });

  const notebook = new CodexSim({ ...unknown("stranger:notebook"), cwd: "/Users/rowan/src/data-exports" })
    .prompt("Why is the customers export missing anyone who signed up before 2021?")
    .agent("", [shResult("rg -n 'signed_up' exports", "exports/customers.py:31:    .where(customer.signed_up_at >= CUTOFF)")])
    .agent("exports/customers.py only takes people who signed up after CUTOFF, which is set to 1 January 2021 at the top of the file.");
  for (const r of notebook.records) r.key_hash = hex("key:enrollment", 64);
  sessions.push({ what: "unclaimed ChatGPT account", start: day(1, "09:50"), records: notebook.records });

  return sessions.flatMap(({ what, start, records }) => {
    const from = dateOf(start, l.now);
    const at = (offset: string | null) => new Date(from.getTime() + Number(offset) * 4000);
    return realisticUsage(records).map((r, order) => ({
      at: at(r.ended_at), order, what,
      run: async () => {
        const taskId = await routedCall(l, { ...r, started_at: at(r.started_at).toISOString(), ended_at: at(r.ended_at).toISOString() });
        if (order < records.length - 1 || !taskId) return;
        l.cards.set(what, taskId);
        if (what === BUILD) await summarize(l, what, BUILD_SUMMARY, at(r.ended_at));
      },
    }));
  });
}

// -- what is left to do ------------------------------------------------------------------------------

/** Leaves nothing for the worker to pick up: no summary to ask a model for, no work item to look for or write to. */
async function settle(l: Loading): Promise<void> {
  const { tx } = l;
  await tx.update(task).set({ summaryDueAt: null, associationDueAt: null }).where(eq(task.orgId, SAMPLE_ORG_ID));
  await tx.update(workItem).set({ linkDueAt: null }).where(eq(workItem.orgId, SAMPLE_ORG_ID));
  // Machines whose hooks reported the sessions the router never saw, each last heard from at its last one.
  const people = new Map<Person, string>(STORIES.flatMap((s) => (s.sessions ?? []).filter(isHooked).map((x) => [x.by, `${x.by}-macbook`] as const)));
  for (const [by, label] of people) {
    const [{ last }] = await tx.select({ last: sql<string | null>`max(${session.lastCallAt})` }).from(session).where(and(eq(session.orgId, SAMPLE_ORG_ID), eq(session.userId, l.users[by]), eq(session.capturedBy, "hooks")));
    // The hash of nothing anyone holds, so the row is listed and no token opens it.
    await tx.insert(hookToken).values({ orgId: SAMPLE_ORG_ID, userId: l.users[by], tokenHash: hex(`sample:no-such-token:${by}`, 64), label, lastUsedAt: last ? new Date(last) : null, createdAt: dateOf(day(23, "10:00"), l.now) });
  }
}
