// Encryption of stored payloads (spec § Privacy, security and retention: Encryption). Each org has
// its own key; a payload sealed under one cannot be opened under another, or after being moved.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { org, type Db } from "@ambiently/db";
import { and, eq, isNull } from "drizzle-orm";

const MAGIC = Buffer.from("AWP1");

/** AES-256-GCM. `bound` ties the ciphertext to where it is stored. */
export function seal(key: Buffer, plain: Buffer, bound: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(bound));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, body, cipher.getAuthTag()]);
}

export function open(key: Buffer, sealed: Buffer, bound: string): Buffer {
  if (!sealed.subarray(0, 4).equals(MAGIC)) throw new Error("not a sealed payload");
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(4, 16)).setAAD(Buffer.from(bound));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(16, sealed.length - 16)), decipher.final()]);
}

export interface KeyRing {
  keyFor(orgId: string): Promise<Buffer>;
}

/**
 * Each org gets its own random key the first time it stores a payload. The key is kept on the org
 * row, wrapped by the deployment's master key (32 bytes). A cloud KMS would take the master key's
 * place behind this same interface.
 */
export class WrappedKeyRing implements KeyRing {
  private readonly cache = new Map<string, Buffer>();
  constructor(private readonly db: Db, private readonly master: Buffer) {
    if (master.length !== 32) throw new Error("the payload master key must be 32 bytes, base64-encoded");
  }

  async keyFor(orgId: string): Promise<Buffer> {
    const cached = this.cache.get(orgId);
    if (cached) return cached;
    let [row] = await this.db.select({ wrapped: org.payloadKey }).from(org).where(eq(org.id, orgId));
    if (!row) throw new Error(`no org ${orgId}`);
    if (!row.wrapped) {
      const wrapped = seal(this.master, randomBytes(32), orgId).toString("base64");
      // Another worker may be doing the same; whichever write lands first is the key.
      await this.db.update(org).set({ payloadKey: wrapped }).where(and(eq(org.id, orgId), isNull(org.payloadKey)));
      [row] = await this.db.select({ wrapped: org.payloadKey }).from(org).where(eq(org.id, orgId));
    }
    const key = open(this.master, Buffer.from(row.wrapped!, "base64"), orgId);
    this.cache.set(orgId, key);
    return key;
  }
}
