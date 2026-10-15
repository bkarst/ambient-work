// Which adapter serves a connection (spec/pms-integration.md § One integration, two adapters):
// the fake when the deps carry one (tests, and development with AMBIENT_PMS_FAKE=1), else the real
// adapter for the connection's tool, on its credential, opened here and nowhere else: the OAuth
// app's tokens, refreshed under the connection's row lock (oauth.ts).
import { ToolError, type Adapter } from "./adapter";
import type { ConnectionRow, IntegrationDeps } from "./deps";
import { JiraAdapter } from "./jira";
import { MondayAdapter } from "./monday";
import { ConnectionTokens, readCredential, type OAuthTool, type RootDb } from "./oauth";
import { openSecret } from "./secrets";

export type { IntegrationDeps } from "./deps";

/** On the root database, never a transaction: an OAuth refresh has to commit whatever the caller does next (oauth.ts). */
export async function adapterFor(db: RootDb, c: ConnectionRow, deps: IntegrationDeps): Promise<Adapter> {
  if (deps.fakes) return deps.fakes.adapter(c.tool);
  if (!c.credential) throw new ToolError("auth", `the ${c.tool} connection has no credential`);
  const stored = readCredential(await openSecret(deps.keys, c.orgId, c.id, c.credential));
  // A connection authorized through Ambiently's app; the test harness's carry a service account's or a personal token instead.
  const auth = (tool: OAuthTool) => (stored.kind === "oauth" ? { tokens: new ConnectionTokens(db, { id: c.id, orgId: c.orgId, tool }, deps, stored.tokens) } : { credential: stored.value });
  switch (c.tool) {
    case "jira":
      // Until the first test names the site, the tenant id is empty and the connection's name is the host the admin typed.
      return new JiraAdapter({ ...auth("jira"), cloudId: c.tenantId || null, site: c.name, fetch: deps.fetch, language: deps.language });
    case "monday":
      return new MondayAdapter({ ...auth("monday"), connectionKey: c.id, fetch: deps.fetch, apiVersion: c.apiVersion ?? undefined });
    default:
      throw new ToolError("refused", `the ${c.tool} adapter is not built yet`);
  }
}
