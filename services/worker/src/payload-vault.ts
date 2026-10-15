// Where a call's bodies live (spec § Capture pipeline, Payload storage). The callback stages the
// full bodies; the worker parses them, stores what the call added (payload-delta.ts) under the
// org's own key, and removes the staged copy.
import { gunzipSync, gzipSync } from "node:zlib";
import type { Db } from "@ambiently/db";
import type { Config } from "./config";
import { open, seal, WrappedKeyRing, type KeyRing } from "./payload-crypto";
import type { StoredPayload } from "./payload-delta";
import type { CallRecord, Payload } from "./record";
import { FileStore, Pointers, s3Client, S3Store, type ObjectStore } from "./storage";

const day = (iso: string) => iso.slice(0, 10);

/** Durable payloads, one object per call, under `payloads/<org>/<day>/`. */
export class PayloadVault {
  /**
   * @param keys null stores payloads unencrypted, which only a local directory is allowed to do
   * @param pointers reads objects back, and the bodies the callback staged
   */
  constructor(readonly store: ObjectStore, private readonly keys: KeyRing | null, readonly pointers: Pointers = new Pointers()) {}

  private key(orgId: string, startedAt: string, callId: string): string {
    return `payloads/${orgId}/${day(startedAt)}/${callId}.json.gz${this.keys ? ".enc" : ""}`;
  }

  /**
   * Where a call's payload is, or will be. The pointer is recorded with the call inside the
   * database transaction and the object is written after it commits, so a pointer can briefly
   * name an object that is not there yet; `load` returns null for it.
   */
  pointerFor(orgId: string, startedAt: string, callId: string): string {
    return this.store.pointer(this.key(orgId, startedAt, callId));
  }

  async write(orgId: string, startedAt: string, stored: StoredPayload): Promise<string> {
    const key = this.key(orgId, startedAt, stored.callId);
    const zipped = gzipSync(JSON.stringify(stored));
    return this.store.put(key, this.keys ? seal(await this.keys.keyFor(orgId), zipped, key) : zipped);
  }

  exists(pointer: string): Promise<boolean> {
    return this.pointers.exists(pointer);
  }

  async load(pointer: string): Promise<StoredPayload | null> {
    const raw = await this.pointers.read(pointer);
    if (!raw) return null;
    let zipped = raw;
    if (pointer.endsWith(".enc")) {
      if (!this.keys) throw new Error("payload is encrypted and no master key is configured");
      // The key is the part of the pointer the store did not add: payloads/<org>/<day>/<call>…
      const key = pointer.slice(pointer.lastIndexOf("payloads/"));
      zipped = open(await this.keys.keyFor(key.split("/")[1]), raw, key);
    }
    return JSON.parse(gunzipSync(zipped).toString("utf8")) as StoredPayload;
  }

  /** The bodies of a call as the callback handed them over: inline, or staged in storage. */
  async loadStaged(record: CallRecord): Promise<Payload | null> {
    return loadStaged(this.pointers, record);
  }

  /** Removes an org's payloads from days before `beforeDay` (YYYY-MM-DD). Returns how many objects went. */
  async purge(orgId: string, beforeDay: string): Promise<number> {
    let removed = 0;
    for (const d of await this.store.list(`payloads/${orgId}`)) {
      if (d < beforeDay) removed += await this.store.removePrefix(`payloads/${orgId}/${d}`);
    }
    return removed;
  }

  /** Removes staged bodies no worker claimed, from days before `beforeDay`. */
  async purgeStaging(beforeDay: string): Promise<number> {
    let removed = 0;
    for (const d of await this.store.list("staging")) if (d < beforeDay) removed += await this.store.removePrefix(`staging/${d}`);
    return removed;
  }
}

export async function loadStaged(pointers: Pointers, record: CallRecord): Promise<Payload | null> {
  if (record.payload) return record.payload as Payload;
  if (!record.payload_ref) return null;
  const raw = await pointers.read(record.payload_ref);
  if (!raw) return null;
  return JSON.parse((record.payload_ref.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8")) as Payload;
}

export interface PayloadStorage {
  /** Reads what the callback staged, whether or not the worker keeps payloads itself. */
  pointers: Pointers;
  /** Null when the worker keeps no payloads: bodies are parsed and discarded. */
  vault: PayloadVault | null;
  /** The per-org keys, for anything else sealed with them (connection credentials). Null without a master key. */
  keys: KeyRing | null;
}

export function payloadStorage(db: Db, cfg: Config["payloads"]): PayloadStorage {
  const pointers = new Pointers(cfg.bucket || cfg.s3.endpoint || cfg.s3.accessKeyId ? s3Client(cfg.s3) : null);
  const keys = cfg.masterKey ? new WrappedKeyRing(db, Buffer.from(cfg.masterKey, "base64")) : null;
  if (!cfg.bucket && !cfg.dir) return { pointers, vault: null, keys };
  if (!cfg.masterKey) {
    if (cfg.bucket) throw new Error("AMBIENT_PAYLOAD_MASTER_KEY is required to store payloads in a bucket");
    console.warn("[worker] AMBIENT_PAYLOAD_MASTER_KEY is not set: payloads are stored unencrypted in AMBIENT_PAYLOAD_DIR");
  }
  const store = cfg.bucket ? new S3Store(s3Client(cfg.s3), cfg.bucket) : new FileStore(cfg.dir!);
  return { pointers, vault: new PayloadVault(store, keys, pointers), keys };
}
