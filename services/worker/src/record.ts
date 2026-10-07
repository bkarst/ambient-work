// The contract between the LiteLLM callback (router/ambient_work_callback) and the worker.
// Keep in sync with router/ambient_work_callback/record.py.
import { z } from "zod";

const nullableString = z.string().nullish().transform((v) => v ?? null);
const count = z.number().nullish().transform((v) => Math.max(0, Math.round(v ?? 0)));

export const callRecordSchema = z.object({
  v: z.literal(1),
  call_id: z.string().min(1),
  status: z.enum(["success", "failure"]),
  route: nullableString,
  call_type: nullableString,
  model: nullableString,
  provider: nullableString,
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  cost: z.number().nullish().transform((v) => v ?? 0),
  started_at: z.string(),
  ended_at: nullableString,
  key_hash: nullableString,
  key_alias: nullableString,
  litellm_user_id: nullableString,
  litellm_team_id: nullableString,
  litellm_org_id: nullableString,
  headers: z.record(z.string(), z.string()).default({}),
  /** The Claude account of a Claude Code plan session, lifted out of the body so it outlives a withheld one. */
  account_uuid: nullableString,
  /** Set when the product's own client tagged the call, such as "summarizer". Trusted only under the system key. */
  overhead: nullableString,
  /** Pointer into payload storage, or null in no-storage mode. */
  payload_ref: nullableString,
  /** Bodies passed inline: no-storage mode (payload retention 0) and replays. */
  payload: z.object({ request: z.unknown(), response: z.unknown() }).nullish(),
  error: nullableString,
});

export type CallRecord = z.infer<typeof callRecordSchema>;

export interface Payload {
  request: unknown;
  response: unknown;
}
