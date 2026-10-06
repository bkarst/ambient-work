// Reads request/response bodies the callback stored. Local filesystem only for now; the pointer
// scheme leaves room for s3:// once object storage and per-org encryption land.
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import type { CallRecord, Payload } from "./record";

export async function loadPayload(record: CallRecord): Promise<Payload | null> {
  if (record.payload) return record.payload as Payload;
  const ref = record.payload_ref;
  if (!ref) return null;
  if (!ref.startsWith("file://")) throw new Error(`unsupported payload pointer: ${ref}`);
  const raw = await readFile(ref.slice("file://".length));
  const text = ref.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  return JSON.parse(text) as Payload;
}
