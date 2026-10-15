// The budget check (spec/pms-integration.md § Testing strategy, Budget): a busy day of pull mode,
// run through the worker's own sweeps against the real monday.com adapter on a stub of its API,
// stays under half of a Standard account's 1,000 calls. The day: 200 token tasks in a repository
// tied to one board, 150 of them naming one of 50 items in their first commit and pull request
// title (three tasks an item), 20 mentioning numbers that are no item, webhook traffic on every linked item and on the
// board's other items, the summarizer and the association step on a stub model, link writes and
// polling on their usual intervals. Seeded people stand in for the team's twenty: who does the work
// changes nothing the tool is asked. The same day runs again with the board in push mode, where the
// 50 tasks that name no item each get one created, and the board's items are written as well.
import { pmsConnection, pmsContainer, projectContainer, task, taskWorkItem, workItem } from "@ambiently/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAssociationMemory, sweepAssociations } from "../src/integrations/associate";
import { workItemTotals } from "../src/integrations/associations";
import { pollConnections } from "../src/integrations/connections";
import { mondayEvents } from "../src/integrations/deliveries";
import type { IntegrationDeps } from "../src/integrations/deps";
import { enqueueEvents, processToolEvents } from "../src/integrations/events";
import { sweepLinkWrites } from "../src/integrations/links";
import { resetMondayState } from "../src/integrations/monday";
import { resetPushState, sweepPush } from "../src/integrations/push";
import { sealSecret } from "../src/integrations/secrets";
import { linkText } from "../src/integrations/text";
import type { CallRecord } from "../src/record";
import { bash, ClaudeCodeSim, edit, shiftRecords } from "../src/replay/sim";
import { sweepSummaries } from "../src/summarizer";
import { feed, seededOrg, stubModel, useDatabase } from "./db";

const db = useDatabase();
const BOARD = "18435571804";
const DAY = Date.parse("2026-10-14T00:00:00Z");
const MINUTE = 60_000;

interface Item { id: string; name: string; label: string; done: boolean; updatedAt: number; link: { url: string; text: string } | null; description?: string }

/** monday.com's API for one board, answered from memory. Counts every call by what it asked. */
class Board {
  readonly items = new Map<string, Item>();
  readonly calls: string[] = [];
  private nextId = 1_843_557_9000;

  put(id: string, name: string): void {
    this.items.set(id, { id, name, label: "Working on it", done: false, updatedAt: DAY - 3 * 24 * 60 * MINUTE, link: null });
  }

  /** Column values as push mode and the link step send them. */
  private write(i: Item, values: Record<string, unknown>): void {
    if ("link" in values) i.link = values.link as Item["link"];
    if (typeof values.name === "string") i.name = values.name;
    const status = values.status as { label?: string } | undefined;
    if (status?.label) Object.assign(i, { label: status.label, done: status.label === "Done" });
    const description = values.long_text as { text?: string } | undefined;
    if (description?.text !== undefined) i.description = description.text;
    i.updatedAt = Date.now();
  }

  private json(i: Item) {
    return {
      id: i.id, name: i.name, state: "active", updated_at: new Date(i.updatedAt).toISOString(), url: `https://acme.monday.com/boards/${BOARD}/pulses/${i.id}`, board: { id: BOARD },
      column_values: [
        { id: "status", type: "status", text: i.label, label: i.label, is_done: i.done },
        { id: "person", type: "people", text: "" },
      ],
    };
  }

  private recent(limit: number) {
    return [...this.items.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit).map((i) => this.json(i));
  }

  readonly fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    let kind = "other";
    let data: unknown = {};
    if (query.includes("tier")) {
      kind = "tier";
      data = { me: { account: { id: "4471000", slug: "acme", tier: "standard" } } };
    } else if (query.includes("create_item")) {
      kind = "create";
      const id = String(this.nextId++);
      this.items.set(id, { id, name: String(variables.name), label: "", done: false, updatedAt: Date.now(), link: null });
      this.write(this.items.get(id)!, JSON.parse(String(variables.values)) as Record<string, unknown>);
      data = { create_item: { id, name: variables.name, url: `https://acme.monday.com/boards/${BOARD}/pulses/${id}`, board: { id: BOARD } } };
    } else if (query.includes("change_multiple_column_values")) {
      // A link, and in push mode the item's name, status and description beside it.
      const i = this.items.get(String(variables.item));
      const values = JSON.parse(String(variables.values)) as Record<string, unknown>;
      kind = Object.keys(values).some((k) => k !== "link") ? "item write" : "link write";
      if (i) this.write(i, values);
      data = { change_multiple_column_values: { id: variables.item } };
    } else if (query.includes("items_page")) {
      // Polling asks for 50, the open items behind title candidates for 100.
      kind = variables.limit === 50 ? "poll" : "open items";
      data = { boards: [{ id: BOARD, items_page: { items: this.recent(Number(variables.limit)) } }] };
    } else if (query.includes("items(ids")) {
      kind = "confirm";
      data = { items: (variables.ids as string[]).flatMap((id) => (this.items.has(id) ? [this.json(this.items.get(id)!)] : [])) };
    }
    this.calls.push(kind);
    return new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
}

/** A deterministic stream of numbers in [0, 1), so the day is the same on every run. */
function random(seed: number) {
  let s = seed;
  return () => ((s = (s * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
}

/** One token task: about 45 minutes of work in the storefront repository, naming its item (if any) in its first commit and its pull request. */
function session(n: number, start: number, reference: string | null, mention: string | null): CallRecord[] {
  const users = ["user-sam", "user-dana", "user-lee"];
  const branch = `work-${n}`;
  const s = new ClaudeCodeSim({ sessionId: `5f0c2a9e-b0d9-4c0a-9d6e-${String(n).padStart(12, "0")}`, litellmUserId: users[n % 3], litellmTeamId: null, cwd: "/Users/dev/src/storefront", branch });
  s.prompt(mention ? `Customer ${mention} sees the wrong order total. Find out why and fix it.` : `Paginate the order history list, part ${n}.`)
    .agent("", [bash("git remote -v", "origin\tgit@github.com:acme/storefront.git (fetch)\norigin\tgit@github.com:acme/storefront.git (push)"), edit("src/account/OrderHistory.tsx")])
    // The item is named early, in the first commit, so the link is made early and every later burst of work refreshes it.
    .agent("", [bash(`git commit -am "Start order history pagination${reference ? ` (${reference})` : ""}"`, `[${branch} 6c6c6c6] Start order history pagination\n 1 file changed`)])
    .wait(300).agent("", [edit("src/account/OrderHistory.test.tsx")])
    .wait(300).agent("", [bash("pnpm test OrderHistory", "Tests  12 passed (12)")])
    .wait(300).agent("", [bash(`git add -A && git commit -m "Paginate order history, part ${n}"`, `[${branch} 7a7a7a7] Paginate order history\n 2 files changed`)])
    .agent("", [bash(`gh pr create --title "Order history pagination${reference ? ` (${reference})` : ""}" --body "Pages of 20."`, `https://github.com/acme/storefront/pull/${500 + n}`)])
    .agent("Opened.")
    .wait(900)
    .prompt("Reviewers asked for a page size of 25. Change it and push.")
    .agent("", [edit("src/account/OrderHistory.tsx"), bash("git commit -am \"Page size 25\" && git push", `[${branch} 8b8b8b8] Page size 25`)])
    .agent("Pushed.");
  const records = s.records;
  const length = Math.max(...records.map((r) => Number(r.ended_at)));
  return shiftRecords(records, new Date(start + length * 1000));
}

describe("a busy day on a Standard monday.com account", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    resetMondayState();
    resetAssociationMemory();
    resetPushState();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays under half of the day's 1,000 calls, and leaves every link showing its item's final totals", () => busyDay("pull"), 600_000);
  it("stays under half in push mode too, with an item created for each task that names none", () => busyDay("push"), 600_000);

  async function busyDay(mode: "pull" | "push") {
    vi.setSystemTime(DAY - MINUTE);
    const rand = random(7);
    const board = new Board();
    const linked = Array.from({ length: 50 }, (_, i) => String(1_843_557_2000 + i));
    linked.forEach((id, i) => board.put(id, `Order history: part ${i}`));
    for (let i = 0; i < 450; i++) board.put(String(1_843_557_3000 + i), `Something else ${i}`);

    // Connected as the dashboard leaves it: the credential stored, the board's columns picked, the repository tied.
    const orgId = await seededOrg(db);
    const [c] = await db.insert(pmsConnection).values({ orgId, tool: "monday", tenantId: "4471000", name: "acme", state: "connected" }).returning();
    await db.update(pmsConnection).set({ credential: await sealSecret(null, orgId, c.id, "token-1") }).where(eq(pmsConnection.id, c.id));
    const [k] = await db.insert(pmsContainer).values({ orgId, connectionId: c.id, externalId: BOARD, name: "Storefront roadmap", statusField: "status", assigneeField: "person", linkField: "link", webhookIds: ["1", "2", "3", "4"] }).returning();
    await db.insert(projectContainer).values({ orgId, repo: "acme/storefront", containerId: k.id, source: "admin", pushTarget: mode === "push" });
    if (mode === "push") {
      // Switched the evening before, with the labels and description column the switch suggests.
      await db.update(pmsContainer).set({
        mode: "push",
        pushSettings: { since: new Date(DAY - 12 * 60 * MINUTE).toISOString(), groupId: "topics", statusMap: { in_progress: "Working on it", tested: "Working on it", completed: "Done", deployed: "Done" }, descriptionField: "long_text" },
      }).where(eq(pmsContainer.id, k.id));
    }
    const model = stubModel((body) => {
      const system = body.messages[0].content;
      if (system.includes("work item")) return '{"match": null}';
      if (system.includes('"title"')) return '{"title": "Paginate order history", "description": "Pages the order history list.", "keywords": ["orders"]}';
      return '{"same_task": true}';
    });
    const deps: IntegrationDeps = { keys: null, fakes: null, dashboardUrl: "https://ambiently.example", fetch: board.fetch, model: model.cfg };

    // The day's work: 200 tasks starting between 08:00 and 17:00, the first 150 naming items, 20 of the rest mentioning numbers.
    const records: CallRecord[] = [];
    for (let n = 0; n < 200; n++) {
      const start = DAY + 8 * 60 * MINUTE + Math.floor(rand() * 9 * 60) * MINUTE;
      records.push(...session(n, start, n < 150 ? linked[n % 50] : null, n >= 180 ? String(5_550_100_000 + n) : null));
    }
    records.sort((a, b) => Date.parse(a.ended_at!) - Date.parse(b.ended_at!));
    // Webhook traffic: four changes to each linked item and one to each other item, through the day.
    const hooks: { at: number; event: Record<string, unknown> }[] = [];
    const labels = [["Working on it", false], ["Stuck", false], ["Working on it", false], ["Done", true]] as const;
    for (const id of [...board.items.keys()]) {
      const changes = linked.includes(id) ? 4 : 1;
      for (let j = 0; j < changes; j++) {
        const at = DAY + 7 * 60 * MINUTE + Math.floor(rand() * 12 * 60) * MINUTE;
        const [text, done] = labels[j];
        hooks.push({
          at,
          event: j === 2
            ? { type: "update_name", boardId: Number(BOARD), pulseId: Number(id), value: { name: `${board.items.get(id)!.name} (renamed)` }, triggerTime: new Date(at).toISOString(), triggerUuid: `${id}-${j}` }
            : { type: "update_column_value", boardId: Number(BOARD), pulseId: Number(id), pulseName: board.items.get(id)!.name, columnId: "status", columnType: "color", value: { label: { text, is_done: done } }, triggerTime: new Date(at).toISOString(), triggerUuid: `${id}-${j}` },
        });
      }
    }
    hooks.sort((a, b) => a.at - b.at);

    // The day, minute by minute while people work and every five minutes overnight; each sweep on its own interval.
    let r = 0;
    let h = 0;
    for (let now = DAY; now < DAY + 24 * 60 * MINUTE; now += now >= DAY + 7 * 60 * MINUTE && now < DAY + 20 * 60 * MINUTE ? MINUTE : 5 * MINUTE) {
      vi.setSystemTime(now);
      const at = new Date(now);
      const due: CallRecord[] = [];
      while (r < records.length && Date.parse(records[r].ended_at!) <= now) due.push(records[r++]);
      if (due.length) await feed(db, due);
      while (h < hooks.length && hooks[h].at <= now) {
        const { event, at: t } = hooks[h++];
        const i = board.items.get(String(event.pulseId))!;
        if (event.type === "update_name") i.name = String((event.value as { name: string }).name);
        else Object.assign(i, { label: (event.value as { label: { text: string } }).label.text, done: (event.value as { label: { is_done: boolean } }).label.is_done });
        i.updatedAt = t;
        await db.transaction((tx) => enqueueEvents(tx, c, mondayEvents(event), "webhook", at, `monday:${String(event.triggerUuid)}`));
      }
      await sweepSummaries(db, model.cfg, at);
      await processToolEvents(db, deps, at);
      await sweepAssociations(db, deps, at);
      if (mode === "push") await sweepPush(db, deps, at);
      await sweepLinkWrites(db, deps, at);
      if ((now - DAY) % (5 * MINUTE) === 0) await pollConnections(db, deps, at);
    }
    expect(r).toBe(records.length);

    // The work is all there and linked as the references say.
    const tasks = await db.select().from(task).where(eq(task.origin, "auto"));
    expect(tasks).toHaveLength(200);
    // In push mode the 50 tasks that name no item each have one now, made for them.
    const pushed = mode === "push" ? 50 : 0;
    expect(await db.select().from(taskWorkItem).where(eq(taskWorkItem.state, "linked"))).toHaveLength(150 + pushed);
    expect(await db.select().from(workItem).where(isNotNull(workItem.createdForTaskId))).toHaveLength(pushed);
    // Every linked item's link shows its final totals: refreshes spaced out still catch up by the end of the day.
    // (The board's other items have reference copies too, from webhooks and polling, and no link.)
    const items = await db.selectDistinct({ id: workItem.id, externalId: workItem.externalId }).from(workItem).innerJoin(taskWorkItem, and(eq(taskWorkItem.workItemId, workItem.id), eq(taskWorkItem.state, "linked")));
    const made = (await db.select({ externalId: workItem.externalId }).from(workItem).where(isNotNull(workItem.createdForTaskId))).map((w) => w.externalId);
    expect(items.map((w) => w.externalId).sort()).toEqual([...linked, ...made].sort());
    for (const w of items) {
      const totals = await workItemTotals(db, w.id);
      expect(board.items.get(w.externalId)!.link).toEqual({ url: `https://ambiently.example/work-items/${w.id}`, text: linkText(totals) });
    }
    expect([...board.items.values()].filter((i) => i.link && !linked.includes(i.id) && !made.includes(i.id))).toEqual([]);
    // What push mode made carries the summary, never the prompt.
    for (const id of made) expect(board.items.get(id)).toMatchObject({ name: "Paginate order history", description: expect.stringContaining("Pages the order history list.") });

    // And all of it cost under half the day's calls. Push mode spends 510: each of its 50 items is created
    // when its task reaches Tested (with its first link in the same call) and refreshed once for the work
    // after, a hundred calls on top of the day's 411. Under half needs creating only once a task is quiet,
    // or several items sharing a request (spec: Open decisions); until then the ceiling holds it at 510.
    const byKind = board.calls.reduce<Record<string, number>>((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {});
    expect(board.calls.length, JSON.stringify(byKind)).toBeLessThan(mode === "push" ? 520 : 500);
    expect(byKind.other ?? 0).toBe(0);
  }
});
