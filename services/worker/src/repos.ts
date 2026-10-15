// Matching a repository's name in queries. The project is the repository, named by its git remote
// (spec § Task ownership and attribution), but a session only knows its directory's name until git
// output names the repository. Shared by segmentation, the integrations and the dashboard.
import { eq, like, or, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * `payments-api` matches a mapped or recorded `acme/payments-api`, and once the full name is known,
 * `acme/payments-api` matches a board that was opened under the bare `payments-api`.
 */
export function repoMatches(column: AnyPgColumn, repo: string): SQL {
  const slash = repo.lastIndexOf("/");
  if (slash < 0) return or(eq(column, repo), like(column, `%/${repo}`))!;
  return or(eq(column, repo), eq(column, repo.slice(slash + 1)))!;
}
