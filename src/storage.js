const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");

function extFromName(name, mime) {
  const fromName = path.extname(name || "").toLowerCase();
  if (fromName && fromName.length <= 8) return fromName;
  if ((mime || "").startsWith("video/")) return ".mp4";
  return ".bin";
}

function createLocalStorage(rootDir) {
  const dir = path.resolve(rootDir);
  fs.mkdirSync(dir, { recursive: true });

  return {
    kind: "local",
    async save({ id, buffer, originalName, mime }) {
      const ext = extFromName(originalName, mime);
      const key = `${id}${ext}`;
      await fsp.writeFile(path.join(dir, key), buffer);
      return key;
    },
    async remove(key) {
      const full = path.join(dir, path.basename(key));
      await fsp.unlink(full).catch(() => {});
    },
    async stat(key) {
      const full = path.join(dir, path.basename(key));
      const st = await fsp.stat(full);
      return { size: st.size };
    },
    async open({ key, start, end }) {
      const full = path.join(dir, path.basename(key));
      const st = await fsp.stat(full);
      const rangeStart = start ?? 0;
      const rangeEnd = end ?? st.size - 1;
      const stream = fs.createReadStream(full, { start: rangeStart, end: rangeEnd });
      return { stream, size: st.size, start: rangeStart, end: rangeEnd };
    },
  };
}

function createR2Storage(env) {
  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } =
    require("@aws-sdk/client-s3");
  const endpoint =
    env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const client = new S3Client({
    region: "auto",
    endpoint,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
  });
  const Bucket = env.R2_BUCKET;

  return {
    kind: "r2",
    async save({ id, buffer, originalName, mime }) {
      const ext = extFromName(originalName, mime);
      const key = `memes/${id}${ext}`;
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key: key,
          Body: buffer,
          ContentType: mime || "application/octet-stream",
        })
      );
      return key;
    },
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: key })).catch(() => {});
    },
    async stat(key) {
      const out = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
      return { size: Number(out.ContentLength || 0) };
    },
    async open({ key, start, end }) {
      const range =
        start != null && end != null ? `bytes=${start}-${end}` : undefined;
      const out = await client.send(
        new GetObjectCommand({
          Bucket,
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
    },
  };
}

function createStorage(env = process.env) {
  const hasR2 =
    env.R2_ACCOUNT_ID &&
    env.R2_ACCESS_KEY_ID &&
    env.R2_SECRET_ACCESS_KEY &&
    env.R2_BUCKET;
  if (hasR2) return createR2Storage(env);
  const root = env.DATA_DIR || path.join(process.cwd(), "data", "uploads");
  return createLocalStorage(root);
}

module.exports = { createStorage, createLocalStorage, createR2Storage, extFromName };
