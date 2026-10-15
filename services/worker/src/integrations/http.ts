// Calling a tool over HTTP: one place that turns a response, or a failure to get one, into the
// ToolError the sweeps act on (connections.ts: callTool).
import { ToolError, type ToolFailure } from "./adapter";

/** How long any one call to a tool may take. */
export const TIMEOUT_MS = 20_000;

/** Seconds from a Retry-After header, as milliseconds; null when there is none. */
export function retryAfter(res: Response): number | null {
  const v = Number(res.headers.get("retry-after"));
  return Number.isFinite(v) && v > 0 ? v * 1000 : null;
}

/** The failure an HTTP status stands for. A 403 refuses one call (a permission on one project); only a 401 says the credential stopped working. */
export function failureFor(status: number): ToolFailure {
  if (status === 401) return "auth";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "unavailable";
  return "refused";
}

/** Runs a fetch with a timeout, turning a network failure or timeout into "unavailable". */
export async function send(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetcher(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new ToolError("unavailable", `${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
