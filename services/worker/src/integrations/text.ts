// The text Ambiently writes into a tool beside its link: "3 agent tasks · 2.4M tokens · $8.10 estimated"
// (spec/pms-integration.md § What Ambiently writes to Jira). One formatter, so every tool says it the same way.
import type { LinkTotals } from "./adapter";

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

/** Where a work item's page is: what the link points at. */
export const workItemUrl = (dashboardUrl: string, workItemId: string) => `${dashboardUrl}/work-items/${workItemId}`;

export function linkText(t: Pick<LinkTotals, "tasks" | "tokens" | "cost">): string {
  return `${t.tasks} agent task${t.tasks === 1 ? "" : "s"} · ${formatTokens(t.tokens)} tokens · $${t.cost.toFixed(2)} estimated`;
}
