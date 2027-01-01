// A Jira site for the sample: work items people wrote there, and how the team's agent work came to be
// tied to them. The site does not exist and its connection is paused, so nothing ever calls it.
import { pmsConnection, pmsContainer, projectContainer, task, taskWorkItem, workItem, type AssociationEvidence, type AssociationMethod, type Tx, type WorkItemStatus } from "@ambiently/db";
import { SAMPLE_ORG_ID } from "@ambiently/db/constants";
import { eq } from "drizzle-orm";
import { dismissSuggestion, linkWorkItem, propose, unlinkWorkItem, workItemTotals } from "../integrations/associations";
import { dateOf } from "./play";
import { day, type Person, type Repo, type When } from "./story";

/** `.example` is reserved: this address can never lead anywhere. */
const SITE = "acme-sample.atlassian.example";

/** Keys no board uses, so that one key never names two things. */
const PROJECTS = { SHOP: { name: "Storefront", repo: "storefront" }, CORE: { name: "Payments core", repo: "payments-api" }, APP: { name: "Shopping app", repo: "mobile-app" } } as const satisfies Record<string, { name: string; repo: Repo }>;

type Link = { story: string; at: When } & (
  | { how: "found"; method: Extract<AssociationMethod, "branch" | "commit" | "prompt">; source: string }
  /** The title was close enough to ask about. `dismissed` by someone who said no. */
  | { how: "suggested"; score: number; dismissed?: { by: Person; at: When } }
  | { how: "picked"; by: Person; removed?: { by: Person; at: When } }
  /** Push mode made the item for the card. */
  | { how: "pushed" }
);

interface Item {
  key: string;
  title: string;
  status: [WorkItemStatus, label: string];
  assignee?: string;
  updated: When;
  deleted?: When;
  lockedFields?: string[];
  links?: Link[];
}

const ITEMS: Item[] = [
  { key: "SHOP-118", title: "Header cart total ignores discounts", status: ["done", "Done"], assignee: "Ingrid Solberg", updated: day(4, "12:40"), links: [{ story: "mini-cart-total", at: day(4, "11:36"), how: "found", method: "branch", source: "shop-118-mini-cart-total" }] },
  { key: "SHOP-131", title: "Coupons can be used on sale items", status: ["in_progress", "In review"], assignee: "Sam Rivera", updated: day(5, "10:20"), links: [{ story: "coupon-stacking", at: day(5, "09:52"), how: "found", method: "branch", source: "shop-131-coupon-stacking" }] },
  {
    key: "SHOP-142", title: "Product page is slow on phones", status: ["in_progress", "In progress"], assignee: "Ingrid Solberg", updated: day(4, "15:02"),
    links: [
      { story: "product-page-speed", at: day(8, "09:30"), how: "found", method: "branch", source: "shop-142-product-page-speed" },
      // Linked by hand, then taken off again: it stays off.
      { story: "search-groups", at: day(3, "11:10"), how: "picked", by: "ingrid", removed: { by: "ingrid", at: day(3, "11:12") } },
    ],
  },
  { key: "SHOP-147", title: "Pay button greyed out after changing address", status: ["in_progress", "In progress"], assignee: "Sam Rivera", updated: day(2, "13:15"), links: [{ story: "checkout-button", at: day(2, "11:30"), how: "suggested", score: 0.81 }] },
  { key: "SHOP-150", title: "Accessibility audit: cookie banner", status: ["todo", "To do"], assignee: "Sam Rivera", updated: day(6, "09:05"), links: [{ story: "cookie-banner", at: day(1, "14:02"), how: "picked", by: "sam" }] },
  { key: "SHOP-153", title: "Gift cards before the holiday campaign", status: ["todo", "Selected for development"], updated: day(9, "16:00") },
  { key: "CORE-88", title: "Yen payments charged 100 times too much", status: ["done", "Done"], assignee: "Dana Okafor", updated: day(4, "10:30"), links: [{ story: "zero-decimal", at: day(4, "09:12"), how: "found", method: "commit", source: "CORE-88 Convert amounts by each currency's decimals" }] },
  { key: "CORE-91", title: "Duplicate refunds after gateway timeout", status: ["todo", "To do"], updated: day(1, "09:20"), links: [{ story: "double-refund", at: day(1, "10:40"), how: "suggested", score: 0.77 }] },
  { key: "CORE-79", title: "Exports time out for large merchants", status: ["in_progress", "In progress"], assignee: "Lee Tanaka", updated: day(4, "10:05"), links: [{ story: "slow-export", at: day(4, "11:20"), how: "suggested", score: 0.72, dismissed: { by: "lee", at: day(4, "13:00") } }] },
  { key: "CORE-64", title: "Old webhook retries", status: ["open", "Backlog"], updated: day(18, "12:00"), deleted: day(6, "12:00") },
  { key: "APP-57", title: "Wrong dates on evening orders", status: ["in_progress", "In review"], assignee: "Mateo Silva", updated: day(6, "10:15"), links: [{ story: "order-times", at: day(6, "09:31"), how: "found", method: "branch", source: "app-57-order-times" }] },
  { key: "APP-61", title: "Customers stuck on the login screen", status: ["done", "Done"], assignee: "Ingrid Solberg", updated: day(11, "11:30"), links: [{ story: "login-loop", at: day(11, "10:12"), how: "found", method: "branch", source: "app-61-login-loop" }] },
  // Made by push mode. Mateo reworded it in Jira, so the title is his from then on.
  { key: "APP-64", title: "Make the app open faster on cheap phones", status: ["in_progress", "In progress"], assignee: "Mateo Silva", updated: day(4, "09:00"), lockedFields: ["title"], links: [{ story: "app-start", at: day(5, "13:00"), how: "pushed" }] },
];

export async function loadWorkItems(l: { tx: Tx; now: Date; users: Record<Person, string>; cards: Map<string, string> }): Promise<void> {
  const { tx, now } = l;
  const on = (w: When) => dateOf(w, now);
  const [connection] = await tx
    .insert(pmsConnection)
    .values({ orgId: SAMPLE_ORG_ID, tool: "jira", tenantId: "sample-site", name: SITE, state: "paused", connectedBy: l.users.priya, createdAt: on(day(22, "10:00")), lastEventAt: on(day(1, "09:20")) })
    .returning({ id: pmsConnection.id });
  const containers: Record<string, string> = {};
  for (const [key, p] of Object.entries(PROJECTS)) {
    const pushed = key === "APP";
    const [c] = await tx
      .insert(pmsContainer)
      .values({ orgId: SAMPLE_ORG_ID, connectionId: connection.id, externalId: `sample-${key.toLowerCase()}`, key, name: p.name, mode: pushed ? "push" : "pull", pushSettings: pushed ? { since: on(day(6, "08:00")).toISOString(), issueType: "Task" } : {}, createdAt: on(day(22, "10:02")) })
      .returning({ id: pmsContainer.id });
    containers[key] = c.id;
    await tx.insert(projectContainer).values({ orgId: SAMPLE_ORG_ID, repo: `acme/${p.repo}`, containerId: c.id, source: pushed ? "admin" : "inferred", state: "active", pushTarget: pushed, createdBy: pushed ? l.users.mateo : null, createdAt: on(day(22, "10:05")) });
  }

  for (const i of ITEMS) {
    const pushed = i.links?.find((x) => x.how === "pushed");
    const [w] = await tx
      .insert(workItem)
      .values({
        orgId: SAMPLE_ORG_ID, connectionId: connection.id, containerId: containers[i.key.split("-")[0]], externalId: `sample-${i.key.toLowerCase()}`, reference: i.key, url: `https://${SITE}/browse/${i.key}`,
        title: i.title, statusCategory: i.status[0], statusLabel: i.status[1], assignees: i.assignee ? [i.assignee] : [], externalUpdatedAt: on(i.updated), deletedAt: i.deleted ? on(i.deleted) : null,
        lastCheckedAt: on(i.updated), lockedFields: i.lockedFields ?? [], createdForTaskId: pushed ? card(l, pushed.story) : null, createdAt: on(pushed ? pushed.at : day(21, "09:00")),
      })
      .returning({ id: workItem.id });
    for (const link of i.links ?? []) await tie(l, w.id, i.key, link);

    // What the links in Jira say: the totals of the cards tied to the item.
    const totals = await workItemTotals(tx, w.id);
    if (!totals.tasks) continue;
    const [t] = pushed ? await tx.select({ title: task.title, description: task.description }).from(task).where(eq(task.id, card(l, pushed.story))) : [];
    await tx.update(workItem).set({ lastWrite: { ...totals, ...(t && { title: t.title, description: t.description, status: "in_progress" }) }, lastWrittenAt: on(i.updated) }).where(eq(workItem.id, w.id));
  }
}

function card(l: { cards: Map<string, string> }, story: string): string {
  const id = l.cards.get(story);
  if (!id) throw new Error(`the sample links a work item to ${story}, which has no card`);
  return id;
}

async function tie(l: Parameters<typeof loadWorkItems>[0], workItemId: string, reference: string, link: Link): Promise<void> {
  const at = dateOf(link.at, l.now);
  const pair = { taskId: card(l, link.story), workItemId };
  switch (link.how) {
    case "found": {
      const evidence: AssociationEvidence = { reference, foundIn: link.method, source: link.source };
      await propose(l.tx, { ...pair, method: link.method, evidence, confidence: 1, state: "linked" }, at);
      return;
    }
    case "suggested":
      await propose(l.tx, { ...pair, method: "suggestion", evidence: { score: link.score }, confidence: link.score, state: "suggested" }, at);
      if (link.dismissed) await dismissSuggestion(l.tx, { ...pair, actorId: l.users[link.dismissed.by] }, dateOf(link.dismissed.at, l.now));
      return;
    case "picked":
      await linkWorkItem(l.tx, { ...pair, actorId: l.users[link.by] }, at);
      if (link.removed) await unlinkWorkItem(l.tx, { ...pair, actorId: l.users[link.removed.by], reason: "wrong_item" }, dateOf(link.removed.at, l.now));
      return;
    case "pushed":
      await l.tx.insert(taskWorkItem).values({ orgId: SAMPLE_ORG_ID, ...pair, state: "linked", method: "push", evidence: {}, confidence: 1, createdAt: at });
  }
}
