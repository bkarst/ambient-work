// Values safe to import from browser code: no database driver behind them.
export const TASK_STATUSES = ["planned", "in_progress", "tested", "completed", "deployed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * The org that holds the sample data (services/worker/src/sample). Its id is fixed, so that the
 * dashboard can say what it is showing and replace it with a real org, and nothing else can be
 * mistaken for it.
 */
export const SAMPLE_ORG_ID = "5a3b1e00-0000-4000-8000-000000000001";

/** `cursor` is captured only through its hooks: its agent's requests leave from Cursor's servers, never through the router. */
export type Harness = "claude_code" | "codex" | "opencode" | "cursor" | "other";

/**
 * The releases of each harness a real session has been captured from and checked against (spec §
 * Harness integrations). A release outside this list may still work; it has not been seen to.
 */
export const VERIFIED_VERSIONS: Partial<Record<Harness, readonly string[]>> = {
  claude_code: ["2.1.290", "2.1.291", "2.1.292"],
  codex: ["0.157", "0.160.1"],
  opencode: ["1.18.34", "1.18.35"],
};

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Where a release stands against the verified ones: one of them, newer than all, or older than all. */
export function versionStatus(harness: Harness, version: string): "verified" | "newer" | "older" | "between" | "unknown" {
  const known = VERIFIED_VERSIONS[harness];
  if (!known?.length || !/^\d+(\.\d+)*$/.test(version)) return "unknown";
  if (known.some((v) => compareVersions(v, version) === 0)) return "verified";
  if (known.every((v) => compareVersions(version, v) > 0)) return "newer";
  if (known.every((v) => compareVersions(version, v) < 0)) return "older";
  return "between";
}
