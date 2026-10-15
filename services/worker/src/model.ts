// The product's own model calls: summaries, task segmentation and the question of which work items'
// titles are close to a task's (integrations/associate.ts). They go through the proxy under
// the system key and carry the overhead tag, so the engine counts their cost and never treats them
// as work (spec § Cost). This is the one place that builds such a request.
import type { ModelConfig } from "./config";

export interface ModelRequest {
  model: string;
  system: string;
  user: string;
  maxTokens: number;
  /** Which feature is asking: the second overhead tag, and the call's `overhead` kind. */
  purpose: "summarizer" | "segmenter" | "associate";
  timeoutMs?: number;
}

export interface ModelReply {
  text: string;
  /** The model hit `maxTokens` before it finished. */
  truncated: boolean;
  tokens: number;
  cost: number;
}

/** One chat completion. Throws on a transport or HTTP error; the caller decides what a failure means. */
export async function chatCompletion(cfg: ModelConfig, req: ModelRequest): Promise<ModelReply> {
  // Muse rejects "none"; its lowest setting is "minimal".
  const effort = cfg.reasoningEffort ?? (req.model.startsWith("muse-") ? "minimal" : "none");
  const res = await (cfg.fetch ?? fetch)(`${cfg.proxyUrl.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
    ...(req.timeoutMs ? { signal: AbortSignal.timeout(req.timeoutMs) } : {}),
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens,
      // The proxy drops the parameter for models that have no such setting.
      ...(effort ? { reasoning_effort: effort, drop_params: true } : {}),
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.user },
      ],
      metadata: { tags: ["ambient-work:overhead", `ambient-work:${req.purpose}`] },
    }),
  });
  if (!res.ok) throw new Error(`${req.purpose} HTTP ${res.status}`);
  const body = (await res.json()) as {
    choices?: { finish_reason?: string; message?: { content?: string } }[];
    usage?: { total_tokens?: number };
  };
  return {
    text: body.choices?.[0]?.message?.content ?? "",
    truncated: body.choices?.[0]?.finish_reason === "length",
    tokens: body.usage?.total_tokens ?? 0,
    cost: Number(res.headers.get("x-litellm-response-cost") ?? 0) || 0,
  };
}
