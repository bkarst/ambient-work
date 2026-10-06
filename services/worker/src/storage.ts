// Object storage for payloads: a directory for one machine, or any S3-compatible bucket.
// Nothing here knows what the objects hold; see payload-vault.ts for that.
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { S3Config } from "./config";

export interface ObjectStore {
  /** The pointer an object with this key has, written or not. */
  pointer(key: string): string;
  /** Writes an object and returns its pointer. */
  put(key: string, body: Buffer): Promise<string>;
  /** Names directly under a prefix, such as the days under one org. */
  list(prefix: string): Promise<string[]>;
  /** Removes everything under a prefix and returns how many objects went. */
  removePrefix(prefix: string): Promise<number>;
}

export class FileStore implements ObjectStore {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }

  pointer(key: string): string {
    return `file://${join(this.root, key)}`;
  }

  async put(key: string, body: Buffer): Promise<string> {
    const path = join(this.root, key);
    await mkdir(dirname(path), { recursive: true });
    // Written beside the target and renamed, so a reader never sees half an object.
    await writeFile(`${path}.tmp`, body);
    await rename(`${path}.tmp`, path);
    return this.pointer(key);
  }

  async list(prefix: string): Promise<string[]> {
    const entries = await readdir(join(this.root, prefix), { withFileTypes: true }).catch(() => []);
    return entries.map((e) => e.name).sort();
  }

  async removePrefix(prefix: string): Promise<number> {
    const path = join(this.root, prefix);
    const files = await readdir(path, { recursive: true, withFileTypes: true }).catch(() => []);
    await rm(path, { recursive: true, force: true });
    return files.filter((f) => f.isFile()).length;
  }
}

export function s3Client(cfg: S3Config): S3Client {
  return new S3Client({
    region: cfg.region,
    // A custom endpoint is a self-hosted S3-compatible server, which serves buckets by path, not by host name.
    ...(cfg.endpoint ? { endpoint: cfg.endpoint, forcePathStyle: true } : {}),
    ...(cfg.accessKeyId && cfg.secretAccessKey ? { credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } } : {}),
  });
}

function parseS3(url: string): { bucket: string; key: string } {
  const { hostname, pathname } = new URL(url);
  return { bucket: hostname, key: pathname.replace(/^\/+/, "") };
}

export class S3Store implements ObjectStore {
  private readonly bucket: string;
  private readonly prefix: string;
  /** @param url `s3://bucket/optional/prefix` */
  constructor(private readonly client: S3Client, url: string) {
    const { bucket, key } = parseS3(url);
    this.bucket = bucket;
    this.prefix = key ? `${key.replace(/\/+$/, "")}/` : "";
  }

  pointer(key: string): string {
    return `s3://${this.bucket}/${this.prefix}${key}`;
  }

  async put(key: string, body: Buffer): Promise<string> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: this.prefix + key, Body: body }));
    return this.pointer(key);
  }

  async list(prefix: string): Promise<string[]> {
    const base = `${this.prefix}${prefix.replace(/\/+$/, "")}/`;
    const names: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: base, Delimiter: "/", ContinuationToken: token }));
      for (const p of page.CommonPrefixes ?? []) if (p.Prefix) names.push(p.Prefix.slice(base.length).replace(/\/$/, ""));
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return names.sort();
  }

  async removePrefix(prefix: string): Promise<number> {
    const base = `${this.prefix}${prefix.replace(/\/+$/, "")}/`;
    let removed = 0;
    for (;;) {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: base }));
      const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
      if (!keys.length) return removed;
      await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys, Quiet: true } }));
      removed += keys.length;
    }
  }
}

const missing = (err: unknown) => ["NoSuchKey", "NotFound"].includes((err as { name?: string }).name ?? "");

/**
 * Reads and removes objects by pointer, whichever backend wrote them. The callback stages bodies
 * with its own settings, so a pointer on a call record need not belong to the worker's store.
 */
export class Pointers {
  /** @param s3 the client for `s3://` pointers; null when the worker has no bucket configured */
  constructor(private readonly s3: S3Client | null = null) {}

  private bucket(pointer: string) {
    if (!this.s3) throw new Error(`no S3 settings to read ${pointer}`);
    return { client: this.s3, ...parseS3(pointer) };
  }

  /** The object's bytes, or null when it is gone. */
  async read(pointer: string): Promise<Buffer | null> {
    if (pointer.startsWith("file://")) {
      return readFile(pointer.slice("file://".length)).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
    }
    if (!pointer.startsWith("s3://")) throw new Error(`unsupported payload pointer: ${pointer}`);
    const { client, bucket, key } = this.bucket(pointer);
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return Buffer.from(await res.Body!.transformToByteArray());
    } catch (err) {
      if (missing(err)) return null;
      throw err;
    }
  }

  async exists(pointer: string): Promise<boolean> {
    if (pointer.startsWith("file://")) return access(pointer.slice("file://".length)).then(() => true, () => false);
    const { client, bucket, key } = this.bucket(pointer);
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch (err) {
      if (missing(err)) return false;
      throw err;
    }
  }

  async remove(pointer: string): Promise<void> {
    if (pointer.startsWith("file://")) return rm(pointer.slice("file://".length), { force: true });
    const { client, bucket, key } = this.bucket(pointer);
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }
}
