// The Unattributed queue (spec § Task ownership and attribution, rule 6): calls with no person
// behind them are counted, and mapping the identity later gives its past activity to that person.
import { apiKey, call, membership, providerAccount, session, signal, task, team, teamRepo, turn, user } from "@ambiently/db";
import { eq, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { AttributionError, reattribute } from "../src/attribution";
import type { CallRecord } from "../src/record";
import { unattributed } from "../src/replay/scenarios";
import { bash, ClaudeCodeSim, CodexSim, edit } from "../src/replay/sim";
import { replay, useDatabase } from "./db";

const db = useDatabase();

const dana = async () => {
  const [u] = await db.select().from(user).where(eq(user.email, "dana@acme.test"));
  const [m] = await db.select().from(membership).where(eq(membership.userId, u.id)).limit(1);
  return { orgId: u.orgId, userId: u.id, teamId: u.defaultTeamId ?? m.teamId };
};

describe("re-attribution", () => {
  it("gives a key's past calls, session and task to the person it is mapped to, and its later traffic too", async () => {
    const records = unattributed();
    await replay(db, records);
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(0);
    const who = await dana();

    const done = await db.transaction((tx) => reattribute(tx, who.orgId, { litellmUserId: null, keyHash: "hash-service" }, who));
    expect(done).toEqual({ calls: records.length, sessions: 1, tasks: 1 });
    expect(await db.$count(call, isNull(call.userId))).toBe(0);
    const [s] = await db.select().from(session);
    expect(s).toMatchObject({ userId: who.userId, teamId: who.teamId });
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    // The work happened in /home/ci/job, a project no board is mapped to, so it got a board of its own.
    const [board] = await db.select().from(team).where(eq(team.id, t.teamId));
    expect(board).toMatchObject({ name: "job", keyPrefix: "JOB" });
    expect(await db.select().from(teamRepo).where(eq(teamRepo.teamId, board.id))).toMatchObject([{ repo: "job" }]);
    expect(await db.select().from(membership).where(eq(membership.teamId, board.id))).toMatchObject([{ userId: who.userId, role: "admin" }]);
    expect(t).toMatchObject({ title: "Bump the lockfile.", ownerId: who.userId, type: "task", status: "in_progress" });
    expect(t.estimatedCost).toBeCloseTo(records.reduce((n, r) => n + r.cost, 0), 8);
    expect((await db.select().from(turn))[0].taskId).toBe(t.id);
    expect(await db.$count(call, eq(call.taskId, t.id))).toBe(records.length);
    // The calls count under that board too, not under the person's default team.
    expect(await db.$count(call, eq(call.teamId, board.id))).toBe(records.length);

    // The key is remembered: the next session on it has a person from the start.
    const later = new ClaudeCodeSim({ sessionId: "5f0c2a9e-5555-4c0a-9d6e-000000000055", litellmUserId: null, litellmTeamId: null, cwd: "/home/ci/job2" });
    later.prompt("Run the nightly migration check.").agent("", [bash("pnpm db:check", "ok")]).agent("Done.");
    const out = await replay(db, later.records);
    expect(out.every((r) => r.taskId)).toBe(true);
    expect(await db.$count(call, isNull(call.userId))).toBe(0);
    expect(await db.select().from(apiKey)).toMatchObject([{ keyHash: "hash-service", userId: who.userId, teamId: who.teamId }]);
    // Doing it again finds nothing left to move.
    expect(await db.transaction((tx) => reattribute(tx, who.orgId, { litellmUserId: null, keyHash: "hash-service" }, who))).toEqual({ calls: 0, sessions: 0, tasks: 0 });
  });

  it("links an unknown LiteLLM user to a person and makes them the owner of the task their work opened", async () => {
    const [payments] = await db.select().from(team).where(eq(team.keyPrefix, "PAY"));
    const [o] = await db.insert(user).values({ orgId: payments.orgId, email: "noor@acme.test", name: "Noor Haddad", defaultTeamId: payments.id }).returning();
    const s = new ClaudeCodeSim({ sessionId: "5f0c2a9e-5555-4c0a-9d6e-000000000056", litellmUserId: "user-noor", litellmTeamId: null, cwd: "/Users/noor/src/payments-api" });
    s.prompt("Fix the failing test in calc.").agent("", [edit("calc.py"), bash("pytest -q", "2 passed in 0.01s")]).agent("Fixed.");
    await replay(db, s.records);
    // The repository is mapped to a team, so the work is on that team's board already, owned by no one.
    expect(await db.select().from(task).where(eq(task.origin, "auto"))).toMatchObject([{ ownerId: null, teamId: payments.id, status: "tested" }]);

    const done = await db.transaction((tx) => reattribute(tx, payments.orgId, { litellmUserId: "user-noor", keyHash: "hash-user-noor" }, { userId: o.id, teamId: payments.id }));
    expect(done).toMatchObject({ sessions: 1, tasks: 1 });
    const [t] = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(t).toMatchObject({ ownerId: o.id, status: "tested", type: "task" });
    expect((await db.select().from(user).where(eq(user.id, o.id)))[0].litellmUserId).toBe("user-noor");
    expect(await db.$count(signal, eq(signal.taskId, t.id))).toBe(2);
  });

  it("refuses to link a second LiteLLM user to someone who already has one", async () => {
    const who = await dana();
    await expect(db.transaction((tx) => reattribute(tx, who.orgId, { litellmUserId: "user-other", keyHash: null }, who))).rejects.toThrow(AttributionError);
  });
});

describe("plan users on the org's enrollment token", () => {
  const plan = (sessionId: string) => new ClaudeCodeSim({ sessionId, litellmUserId: "ambient-work-enrollment", litellmTeamId: null, cwd: "/Users/noor/src/side-project" });

  it("counts an unknown account's calls, and from the moment the account is tied to a person they are that person's", async () => {
    const [payments] = await db.select().from(team).where(eq(team.keyPrefix, "PAY"));
    const [noor] = await db.insert(user).values({ orgId: payments.orgId, email: "noor@acme.test", name: "Noor Haddad", defaultTeamId: payments.id }).returning();
    const first = plan("5f0c2a9e-5555-4c0a-9d6e-000000000061");
    first.prompt("Fix the failing test in calc.").agent("", [edit("calc.py"), bash("pytest -q", "2 passed in 0.01s")]).agent("Fixed.");
    await replay(db, first.records);
    const [waiting] = await db.select().from(call).limit(1);
    // Every plan user sends the same key, so it is the account that tells them apart.
    expect(waiting).toMatchObject({ userId: null, litellmUserId: "ambient-work-enrollment", accountProvider: "anthropic", providerAccountId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(await db.$count(task, eq(task.origin, "auto"))).toBe(0);

    const account = { provider: "anthropic" as const, id: waiting.providerAccountId! };
    const done = await db.transaction((tx) => reattribute(tx, payments.orgId, { account, litellmUserId: "ambient-work-enrollment", keyHash: waiting.keyHash }, { userId: noor.id, teamId: payments.id }, "installer"));
    expect(done).toMatchObject({ calls: first.records.length, sessions: 1, tasks: 1 });
    expect(await db.select().from(providerAccount)).toMatchObject([{ userId: noor.id, provider: "anthropic", accountId: account.id, source: "installer" }]);
    // The shared LiteLLM user was not tied to her: it is everyone's.
    expect((await db.select().from(user).where(eq(user.id, noor.id)))[0].litellmUserId).toBeNull();

    // Her next session needs nobody: the account says who it is.
    const second = plan("5f0c2a9e-5555-4c0a-9d6e-000000000062");
    second.prompt("Now add a subtract function.").agent("", [edit("calc.py")]).agent("Added.");
    const out = await replay(db, second.records);
    expect(out.every((r) => r.taskId)).toBe(true);
    expect(await db.$count(call, isNull(call.userId))).toBe(0);
    // Both sessions were in ~/src/side-project: one new board, named after it, both tasks on it, hers.
    const tasks = await db.select().from(task).where(eq(task.origin, "auto"));
    const [board] = await db.select().from(team).where(eq(team.name, "side-project"));
    expect(board.keyPrefix).toBe("SID");
    expect(tasks.every((t) => t.ownerId === noor.id && t.teamId === board.id)).toBe(true);
    expect(await db.$count(team)).toBe(3);
  });

  it("knows whose a call is when its body never reached the worker", async () => {
    const [payments] = await db.select().from(team).where(eq(team.keyPrefix, "PAY"));
    const [noor] = await db.insert(user).values({ orgId: payments.orgId, email: "noor@acme.test", name: "Noor Haddad", defaultTeamId: payments.id }).returning();
    // The callback withheld every body, because it could not check them for secrets.
    const withheld = (records: CallRecord[]) => records.map((r) => ({ ...r, payload: null }));
    const first = plan("5f0c2a9e-5555-4c0a-9d6e-000000000063");
    first.prompt("Fix the failing test in calc.").agent("", [edit("calc.py")]).agent("Fixed.");
    await replay(db, withheld(first.records));
    const id = first.records[0].account_uuid!;
    expect(await db.select().from(call)).toEqual(first.records.map(() => expect.objectContaining({ userId: null, accountProvider: "anthropic", providerAccountId: id })));

    // So the calls can be given to the person once the account is tied to them,
    const account = { provider: "anthropic" as const, id };
    const done = await db.transaction((tx) => reattribute(tx, payments.orgId, { account, litellmUserId: "ambient-work-enrollment", keyHash: null }, { userId: noor.id, teamId: payments.id }, "installer"));
    expect(done).toMatchObject({ calls: first.records.length });
    // and the next ones are theirs on arrival, Codex's too, whose account comes in a header.
    const second = plan("5f0c2a9e-5555-4c0a-9d6e-000000000064");
    second.prompt("Now add a subtract function.").agent("Added.");
    const codex = new CodexSim({ sessionId: "0199a1b2-5555-7c0a-9d6e-000000000065", litellmUserId: "ambient-work-enrollment", litellmTeamId: null, cwd: "/Users/noor/src/side-project" });
    codex.prompt("Bump the lockfile.").agent("Bumped.");
    const chatgpt = codex.records[0].headers["chatgpt-account-id"];
    await db.insert(providerAccount).values({ orgId: payments.orgId, userId: noor.id, provider: "openai", accountId: chatgpt, source: "installer" });
    await replay(db, withheld([...second.records, ...codex.records]));
    expect(await db.$count(call, isNull(call.userId))).toBe(0);
    expect(await db.$count(call, eq(call.providerAccountId, chatgpt))).toBe(codex.records.length);
  });

  it("does not tie the shared key itself to anyone", async () => {
    const who = await dana();
    await expect(db.transaction((tx) => reattribute(tx, who.orgId, { litellmUserId: "ambient-work-enrollment", keyHash: "hash-shared" }, who))).rejects.toThrow(/shared key/);
  });

  it("does not move an account that already belongs to someone", async () => {
    const who = await dana();
    const [lee] = await db.select().from(user).where(eq(user.email, "lee@acme.test"));
    const account = { provider: "openai" as const, id: "acct-1" };
    await db.transaction((tx) => reattribute(tx, who.orgId, { account, litellmUserId: null, keyHash: null }, who));
    await expect(db.transaction((tx) => reattribute(tx, who.orgId, { account, litellmUserId: null, keyHash: null }, { userId: lee.id, teamId: who.teamId }))).rejects.toThrow(/already belongs/);
  });
});
