// List prices for model requests that never pass through the proxy, such as those a hook-only
// session reports from its transcript (spec § Harness integrations, Remote control sessions). They
// come from the proxy's own price map, the same one the callback prices pass-through calls with, so
// both paths agree.

/** One model's prices per token, as LiteLLM's price map names them. */
export interface ModelPrice {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
}

export type PriceMap = Record<string, ModelPrice>;

export interface RequestUsage {
  input: number;
  output: number;
  cacheRead: number;
  /** All cache writes, of which `cacheWrite1h` were for an hour rather than five minutes. */
  cacheWrite: number;
  cacheWrite1h: number;
}

/** The model's entry, under its own name or a provider-prefixed one. */
function priceFor(map: PriceMap, model: string): ModelPrice | null {
  return map[model] ?? map[`anthropic/${model}`] ?? map[model.replace(/-\d{8}$/, "")] ?? null;
}

/** What one request cost at list price, or null when the model is not in the map. */
export function listPrice(map: PriceMap, model: string, u: RequestUsage): number | null {
  const p = priceFor(map, model);
  if (!p?.input_cost_per_token) return null;
  const input = p.input_cost_per_token;
  const write5m = p.cache_creation_input_token_cost ?? input;
  const write1h = p.cache_creation_input_token_cost_above_1hr ?? write5m;
  return (
    u.input * input +
    u.output * (p.output_cost_per_token ?? 0) +
    u.cacheRead * (p.cache_read_input_token_cost ?? input) +
    Math.max(0, u.cacheWrite - u.cacheWrite1h) * write5m +
    u.cacheWrite1h * write1h
  );
}

const REFRESH_MS = 60 * 60 * 1000;

/** The proxy's price map, fetched when first needed and again hourly. A failed fetch keeps the last one. */
export class Prices {
  private map: PriceMap | null = null;
  private fetchedAt = 0;

  constructor(
    private readonly url: string | null,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  /** A fixed map, for tests and replays. */
  static of(map: PriceMap): Prices {
    const p = new Prices(null);
    p.map = map;
    p.fetchedAt = Infinity;
    return p;
  }

  async get(now = Date.now()): Promise<PriceMap | null> {
    if (!this.url || now - this.fetchedAt < REFRESH_MS) return this.map;
    this.fetchedAt = now;
    try {
      const res = await this.fetchFn(this.url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) this.map = (await res.json()) as PriceMap;
    } catch (err) {
      console.error("[prices] could not load the proxy's price map:", err instanceof Error ? err.message : err);
    }
    return this.map;
  }
}
