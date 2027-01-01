// Dashboard only (spec § Dashboard only): with AMBIENT_DASHBOARD_ONLY=1 this dashboard shows what is already
// recorded and takes nothing in. `pnpm service start` reads the same setting and runs nothing beside it.

export const dashboardOnly = () => process.env.AMBIENT_DASHBOARD_ONLY === "1";

/**
 * The answer of a route that takes work in, or null while it may. It is a 503 because the sender has to
 * keep what it has: the hook forwarder tries its events again after a 5xx and drops them after a 4xx.
 */
export function notListening(): Response | null {
  if (!dashboardOnly()) return null;
  return Response.json({ error: "This dashboard is not listening: it runs on its own (AMBIENT_DASHBOARD_ONLY)" }, { status: 503 });
}
