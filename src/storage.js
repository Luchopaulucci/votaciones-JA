const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");

class Storage {
  static extFromName(name, mime) {
    const fromName = path.extname(name || "").toLowerCase();
    if (fromName && fromName.length <= 8) return fromName;
    if ((mime || "").startsWith("video/")) return ".mp4";
    return ".bin";
  }

  static isR2Configured(env = process.env) {
    return Boolean(
      env.R2_ACCOUNT_ID &&
        env.R2_ACCESS_KEY_ID &&
        env.R2_SECRET_ACCESS_KEY &&
        env.R2_BUCKET
    );
  }

  static create(env = process.env) {
    if (Storage.isR2Configured(env)) return R2Storage.fromEnv(env);
    const root = env.DATA_DIR || path.join(process.cwd(), "data", "uploads");
    return new LocalStorage(root);
  }
}

class MemeRecord {
  static PREFIX = "memes/";
  static INDEX_KEY = "memes/index.json";
  static MIME_BY_EXT = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
  };

  static isIndexKey(key) {
    if (!key) return true;
    return path.posix.basename(key) === "index.json" || key === MemeRecord.INDEX_KEY;
  }

  static isMemeKey(key) {
    if (!key || key.endsWith("/")) return false;
    return !MemeRecord.isIndexKey(key);
  }

  static idFromKey(key) {
    const base = path.posix.basename(key);
    const ext = path.extname(base);
    return ext ? base.slice(0, -ext.length) : base;
  }

  static nameFromKey(key) {
    return path.posix.basename(key);
  }

  static kindFromMime(mime) {
    return (mime || "").startsWith("video/") ? "video" : "image";
  }

  static mimeFrom({ key, contentType, metadata }) {
    const fromMeta = metadata && (metadata.mime || metadata["content-type"]);
    if (fromMeta && fromMeta !== "application/octet-stream") return fromMeta;
    if (contentType && contentType !== "application/octet-stream") return contentType;
    const ext = path.extname(key || "").toLowerCase();
    return MemeRecord.MIME_BY_EXT[ext] || contentType || "application/octet-stream";
  }

  static decodeName(metadata, key) {
    const raw =
      metadata && (metadata["original-name"] || metadata.originalname || metadata.name);
    if (!raw) return MemeRecord.nameFromKey(key);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  static encodeMetadata({ id, originalName, mime }) {
    const metadata = {
      id: String(id),
      kind: MemeRecord.kindFromMime(mime),
    };
    if (originalName) metadata["original-name"] = encodeURIComponent(originalName);
    if (mime) metadata.mime = mime;
    return metadata;
  }

  static fromR2Object({ key, size, contentType, metadata }) {
    if (!MemeRecord.isMemeKey(key)) return null;
    const meta = metadata || {};
    const mime = MemeRecord.mimeFrom({ key, contentType, metadata: meta });
    return {
      id: meta.id || MemeRecord.idFromKey(key),
      name: MemeRecord.decodeName(meta, key),
      mime,
      kind: MemeRecord.kindFromMime(mime),
      key,
      size: Number(size || 0),
    };
  }
}

class LocalStorage {
  constructor(rootDir) {
    this.kind = "local";
    this.dir = path.resolve(rootDir);
    fs.mkdirSync(this.dir, { recursive: true });
  }

  async save({ id, buffer, originalName, mime }) {
    const ext = Storage.extFromName(originalName, mime);
    const key = `${id}${ext}`;
    await fsp.writeFile(path.join(this.dir, key), buffer);
    return key;
  }

  async remove(key) {
    const full = path.join(this.dir, path.basename(key));
    await fsp.unlink(full).catch(() => {});
  }

  async stat(key) {
    const full = path.join(this.dir, path.basename(key));
    const st = await fsp.stat(full);
    return { size: st.size };
  }

  async open({ key, start, end }) {
    const full = path.join(this.dir, path.basename(key));
    const st = await fsp.stat(full);
    const rangeStart = start ?? 0;
    const rangeEnd = end ?? st.size - 1;
    const stream = fs.createReadStream(full, { start: rangeStart, end: rangeEnd });
    return { stream, size: st.size, start: rangeStart, end: rangeEnd };
  }
}

class R2Storage {
  constructor({ client, bucket }) {
    this.kind = "r2";
    this.client = client;
    this.bucket = bucket;
  }

  static fromEnv(env, client) {
    if (!client) {
      const { S3Client } = require("@aws-sdk/client-s3");
      const endpoint =
        env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
      client = new S3Client({
        region: "auto",
        endpoint,
        credentials: {
          accessKeyId: env.R2_ACCESS_KEY_ID,
          secretAccessKey: env.R2_SECRET_ACCESS_KEY,
        },
      });
    }
    return new R2Storage({ client, bucket: env.R2_BUCKET });
  }

  static commands() {
    return require("@aws-sdk/client-s3");
  }

  async save({ id, buffer, originalName, mime }) {
    const { PutObjectCommand } = R2Storage.commands();
    const ext = Storage.extFromName(originalName, mime);
    const key = `${MemeRecord.PREFIX}${id}${ext}`;
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: buffer,
        ContentType: mime || "application/octet-stream",
        Metadata: MemeRecord.encodeMetadata({ id, originalName, mime }),
      })
    );
    return key;
  }

  async remove(key) {
    const { DeleteObjectCommand } = R2Storage.commands();
    await this.client
      .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
      .catch(() => {});
  }

  async stat(key) {
    const { HeadObjectCommand } = R2Storage.commands();
    const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    return { size: Number(out.ContentLength || 0) };
  }

  async open({ key, start, end }) {
    const { GetObjectCommand } = R2Storage.commands();
    const range = start != null && end != null ? `bytes=${start}-${end}` : undefined;
    const out = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Range: range,
      })
    );
    const size = Number(out.ContentLength || 0);
    const stream = out.Body instanceof Readable ? out.Body : Readable.from(out.Body);
    return {
      stream,
      size: range ? undefined : size,
      contentLength: size,
      start,
      end,
    };
  }

  async listAllObjects() {
    const { ListObjectsV2Command } = R2Storage.commands();
    const objects = [];
    let ContinuationToken;
    do {
      const params = {
        Bucket: this.bucket,
        Prefix: MemeRecord.PREFIX,
      };
      if (ContinuationToken) params.ContinuationToken = ContinuationToken;
      const out = await this.client.send(new ListObjectsV2Command(params));
      for (const item of out.Contents || []) objects.push(item);
      ContinuationToken = out.IsTruncated ? out.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return objects;
  }

  async head(key) {
    const { HeadObjectCommand } = R2Storage.commands();
    try {
      return await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch {
      return null;
    }
  }

  async rehydrateMemes() {
    const listed = await this.listAllObjects();
    const memes = [];
    const seen = new Set();
    for (const item of listed) {
      if (MemeRecord.isIndexKey(item.Key)) continue;
      const head = await this.head(item.Key);
      const meme = MemeRecord.fromR2Object({
        key: item.Key,
        size: item.Size ?? head?.ContentLength ?? 0,
        contentType: head?.ContentType,
        metadata: head?.Metadata || {},
      });
      if (!meme || seen.has(meme.id)) continue;
      seen.add(meme.id);
      memes.push(meme);
    }
    return memes;
  }
}

function createLocalStorage(rootDir) {
  return new LocalStorage(rootDir);
}

function createR2Storage(env, client) {
  return R2Storage.fromEnv(env, client);
}

function createStorage(env = process.env) {
  return Storage.create(env);
}

function extFromName(name, mime) {
  return Storage.extFromName(name, mime);
}

module.exports = {
  Storage,
  MemeRecord,
  LocalStorage,
  R2Storage,
  createStorage,
  createLocalStorage,
  createR2Storage,
  extFromName,
};
