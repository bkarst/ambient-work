// Which adapter serves a connection (spec/pms-integration.md § One integration, two adapters). The
// real adapters are written after stage 1 captures their shapes; until then, and in development
// with AMBIENT_PMS_FAKE=1, every connection is served by the in-process fake.
import type { Db, Tx } from "@ambiently/db";
import type { Adapter } from "./adapter";
import type { ConnectionRow, IntegrationDeps } from "./deps";

export type { IntegrationDeps } from "./deps";

export async function adapterFor(_db: Db | Tx, c: ConnectionRow, deps: IntegrationDeps): Promise<Adapter> {
  if (deps.fakes) return deps.fakes.adapter(c.tool);
  // The real adapters open the credential (secrets.ts) themselves; nothing is decrypted before one exists.
  throw new Error(`the ${c.tool} adapter is not built yet: its shapes are captured from a live account first (spec/pms-integration.md § Verification strategy, stage 1)`);
}
