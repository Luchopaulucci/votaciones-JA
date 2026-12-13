const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { createR2Storage } = require("../src/storage");
const { createHttpServer } = require("../src/server");
const { Tournament } = require("../src/tournament");
const { cookieFrom } = require("./helpers");

const R2_ENV = {
  R2_ACCOUNT_ID: "test-account",
  R2_ACCESS_KEY_ID: "test-key",
  R2_SECRET_ACCESS_KEY: "test-secret",
  R2_BUCKET: "memes-bucket",
};

const HOST_CONFIG = {
  appPassword: "participantes",
  hostPassword: "host",
  sessionSecret: "secreto-test-rehydrate",
  port: 0,
  secureCookies: false,
};

class MockS3Client {
  constructor({ pageSize = 1000, hang = false } = {}) {
    this.objects = new Map();
    this.deleted = [];
    this.listCalls = [];
    this.headKeys = [];
    this.getKeys = [];
    this.pageSize = pageSize;
    this.hang = hang;
    this.lastSendOptions = null;
  }

  seed(key, { ContentType, Metadata, ContentLength, Body } = {}) {
    const body = Body ? Buffer.from(Body) : undefined;
    this.objects.set(key, {
      ContentType,
      Metadata: Metadata || {},
      ContentLength: ContentLength || (body ? body.length : 0),
      Body: body,
    });
  }

  async send(command, options = {}) {
    this.lastSendOptions = options;
    if (this.hang) {
      return new Promise((_, reject) => {
        const abort = () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (options.abortSignal?.aborted) {
          abort();
          return;
        }
        if (options.abortSignal) {
          options.abortSignal.addEventListener("abort", abort, { once: true });
        }
      });
    }
    const name = command.constructor.name;
    const input = command.input;
    if (name === "ListObjectsV2Command") {
      this.listCalls.push({
        ContinuationToken: input.ContinuationToken,
        Prefix: input.Prefix,
      });
      const keys = [...this.objects.keys()]
        .filter((key) => !input.Prefix || key.startsWith(input.Prefix))
        .sort();
      const start = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
      const slice = keys.slice(start, start + this.pageSize);
      const next = start + this.pageSize;
      const truncated = next < keys.length;
      return {
        Contents: slice.map((Key) => ({
          Key,
          Size: this.objects.get(Key).ContentLength,
        })),
        IsTruncated: truncated,
        NextContinuationToken: truncated ? String(next) : undefined,
      };
    }
    if (name === "HeadObjectCommand") {
      this.headKeys.push(input.Key);
      const obj = this.objects.get(input.Key);
      if (!obj) {
        const err = new Error("NotFound");
        err.name = "NotFound";
        throw err;
      }
      return {
        ContentType: obj.ContentType,
        Metadata: obj.Metadata,
        ContentLength: obj.ContentLength,
      };
    }
    if (name === "PutObjectCommand") {
      this.objects.set(input.Key, {
        ContentType: input.ContentType,
        Metadata: input.Metadata || {},
        ContentLength: Buffer.byteLength(input.Body || ""),
      });
      return {};
    }
    if (name === "DeleteObjectCommand") {
      this.deleted.push(input.Key);
      this.objects.delete(input.Key);
      return {};
    }
    if (name === "GetObjectCommand") {
      this.getKeys.push(input.Key);
      const obj = this.objects.get(input.Key);
      if (!obj) {
        const err = new Error("NotFound");
        err.name = "NotFound";
        throw err;
      }
      const body = obj.Body || Buffer.alloc(obj.ContentLength || 0);
      let start = 0;
      let end = body.length - 1;
      if (input.Range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(input.Range);
        if (match) {
          start = Number(match[1]);
          end = Number(match[2]);
        }
      }
      const slice = body.subarray(start, end + 1);
      return {
        Body: Readable.from(slice),
        ContentLength: slice.length,
        ContentType: obj.ContentType,
      };
    }
    throw new Error(`comando no mockeado: ${name}`);
  }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "r2-memes-"));
}

describe("R2 memes", () => {
  it("reconstruye la lista paginando ListObjectsV2 en 2 páginas", async () => {
    const client = new MockS3Client({ pageSize: 1 });
    client.seed("memes/id-a.mp4", { ContentType: "video/mp4", ContentLength: 11 });
    client.seed("memes/id-b.jpeg", { ContentType: "image/jpeg", ContentLength: 22 });
    const storage = createR2Storage(R2_ENV, client);

    const memes = await storage.rehydrateMemes();

    assert.equal(client.listCalls.length, 2);
    assert.equal(client.listCalls[0].ContinuationToken, undefined);
    assert.equal(client.listCalls[0].Prefix, undefined);
    assert.ok(client.listCalls[1].ContinuationToken);
    assert.equal(memes.length, 2);
    assert.deepEqual(
      memes.map((m) => m.id).sort(),
      ["id-a", "id-b"]
    );
    const a = memes.find((m) => m.id === "id-a");
    const b = memes.find((m) => m.id === "id-b");
    assert.equal(a.key, "memes/id-a.mp4");
    assert.equal(a.mime, "video/mp4");
    assert.equal(b.key, "memes/id-b.jpeg");
    assert.equal(b.mime, "image/jpeg");
  });

  it("infiere tipo y content-type de objetos mp4/jpeg viejos sin metadata", async () => {
    const client = new MockS3Client();
    client.seed("memes/legacy-clip.mp4", { ContentLength: 40 });
    client.seed("memes/legacy-foto.jpeg", { ContentLength: 12 });
    const storage = createR2Storage(R2_ENV, client);

    const memes = await storage.rehydrateMemes();
    const byId = Object.fromEntries(memes.map((m) => [m.id, m]));

    assert.equal(byId["legacy-clip"].mime, "video/mp4");
    assert.equal(byId["legacy-clip"].kind, "video");
    assert.equal(byId["legacy-clip"].name, "legacy-clip.mp4");
    assert.equal(byId["legacy-foto"].mime, "image/jpeg");
    assert.equal(byId["legacy-foto"].kind, "image");
    assert.equal(byId["legacy-foto"].name, "legacy-foto.jpeg");
  });

  it("no rehidrata si la lista local ya existe y no duplica por id", async () => {
    const dataDir = tmpDir();
    fs.writeFileSync(
      path.join(dataDir, "state.json"),
      JSON.stringify({
        memes: [
          {
            id: "keep",
            name: "keep.mp4",
            mime: "video/mp4",
            key: "memes/keep.mp4",
            size: 10,
          },
        ],
        status: "match",
        currentMatch: { a: "keep", b: "other" },
      })
    );
    let listed = 0;
    const storage = {
      kind: "r2",
      async rehydrateMemes() {
        listed += 1;
        return [
          {
            id: "keep",
            name: "otro.mp4",
            mime: "video/mp4",
            key: "memes/keep.mp4",
            size: 1,
          },
          {
            id: "extra",
            name: "extra.mp4",
            mime: "video/mp4",
            key: "memes/extra.mp4",
            size: 1,
          },
        ];
      },
      async save() {},
      async remove() {},
    };
    const bundle = createHttpServer({
      config: HOST_CONFIG,
      dataDir,
      storage,
    });
    try {
      const result = await bundle.hydrateFromR2();
      await bundle.runtime.persist();
      const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));

      assert.equal(listed, 0);
      assert.equal(result.rehydrated, false);
      assert.equal(bundle.runtime.tournament.memes.size, 1);
      assert.equal(bundle.runtime.tournament.memes.get("keep").name, "keep.mp4");
      assert.equal(bundle.runtime.tournament.status, "setup");
      assert.deepEqual(Object.keys(saved), ["memes"]);
      assert.equal(saved.memes.length, 1);
    } finally {
      bundle.runtime.clearMatchTimer();
      bundle.runtime.clearRevealTimer();
      bundle.runtime.clearDisconnectTimers();
      await new Promise((resolve) => bundle.sockets.wss.close(() => resolve()));
      if (bundle.server.listening) {
        await new Promise((resolve, reject) => {
          bundle.server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    }
  });

  it("al borrar un meme lo saca de R2", async () => {
    const client = new MockS3Client();
    const storage = createR2Storage(R2_ENV, client);
    const key = await storage.save({
      id: "clip-1",
      buffer: Buffer.from("video"),
      originalName: "Mi Clip.mp4",
      mime: "video/mp4",
    });

    const stored = client.objects.get(key);
    assert.equal(stored.Metadata.id, "clip-1");
    assert.equal(stored.Metadata["original-name"], encodeURIComponent("Mi Clip.mp4"));

    await storage.remove(key);
    assert.deepEqual(client.deleted, [key]);
    assert.equal(client.objects.has(key), false);
    const memes = await storage.rehydrateMemes();
    assert.equal(memes.find((m) => m.id === "clip-1"), undefined);
  });

  it("configura el cliente S3 de R2 sin checksums opcionales", async () => {
    const storage = createR2Storage(R2_ENV);
    assert.equal(await storage.client.config.requestChecksumCalculation(), "WHEN_REQUIRED");
    assert.equal(await storage.client.config.responseChecksumValidation(), "WHEN_REQUIRED");
  });

  it("/media responde headers de R2 mockeado con y sin Range", async () => {
    const payload = Buffer.from("ABCDEFGHIJ");
    const client = new MockS3Client();
    client.seed("memes/clip-1.mp4", {
      ContentType: "video/mp4",
      Body: payload,
    });
    const storage = createR2Storage(R2_ENV, client);
    const tournament = new Tournament();
    tournament.addMeme({
      id: "clip-1",
      name: "clip.mp4",
      mime: "video/mp4",
      kind: "video",
      key: "memes/clip-1.mp4",
      size: payload.length,
    });

    await withMediaServer(storage, tournament, async ({ base, cookie }) => {
      const full = await fetch(`${base}/media/clip-1`, { headers: { Cookie: cookie } });
      assert.equal(full.status, 200);
      assert.equal(full.headers.get("accept-ranges"), "bytes");
      assert.equal(full.headers.get("content-type"), "video/mp4");
      assert.equal(full.headers.get("content-length"), String(payload.length));
      assert.equal(Buffer.from(await full.arrayBuffer()).toString(), "ABCDEFGHIJ");

      const ranged = await fetch(`${base}/media/clip-1`, {
        headers: { Cookie: cookie, Range: "bytes=2-5" },
      });
      assert.equal(ranged.status, 206);
      assert.equal(ranged.headers.get("accept-ranges"), "bytes");
      assert.equal(ranged.headers.get("content-range"), "bytes 2-5/10");
      assert.equal(ranged.headers.get("content-length"), "4");
      assert.equal(Buffer.from(await ranged.arrayBuffer()).toString(), "CDEF");
    });
  });

  it("rehidrata jpeg en la raíz del bucket y /media usa esa key exacta", async () => {
    const payload = Buffer.from("jpeg-bytes");
    const rootKey = "IMG_20261212_042433_1.jpeg";
    const client = new MockS3Client();
    client.seed(rootKey, { ContentType: "image/jpeg", Body: payload });
    client.seed("memes/uuid-clip.mp4", {
      ContentType: "video/mp4",
      Body: Buffer.from("video-bytes"),
    });
    const storage = createR2Storage(R2_ENV, client);

    const memes = await storage.rehydrateMemes();
    const byId = Object.fromEntries(memes.map((m) => [m.id, m]));
    assert.equal(byId["IMG_20261212_042433_1"].key, rootKey);
    assert.equal(byId["IMG_20261212_042433_1"].mime, "image/jpeg");
    assert.equal(byId["uuid-clip"].key, "memes/uuid-clip.mp4");

    const tournament = new Tournament();
    for (const meme of memes) tournament.addMeme(meme);

    await withMediaServer(storage, tournament, async ({ base, cookie }) => {
      client.getKeys.length = 0;
      client.headKeys.length = 0;
      const res = await fetch(`${base}/media/${encodeURIComponent("IMG_20261212_042433_1")}`, {
        headers: { Cookie: cookie },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/jpeg");
      assert.equal(Buffer.from(await res.arrayBuffer()).toString(), "jpeg-bytes");
      assert.deepEqual(client.getKeys, [rootKey]);
      assert.ok(!client.getKeys.some((key) => key.startsWith("memes/IMG_")));
    });
  });

  it("/media 404 rápido si falta la key o no coincide con R2", { timeout: 3000 }, async () => {
    const client = new MockS3Client();
    client.seed("IMG_20261212_042433_1.jpeg", {
      ContentType: "image/jpeg",
      Body: Buffer.from("real"),
    });
    const storage = createR2Storage({ ...R2_ENV, R2_TIMEOUT_MS: "40" }, client);
    const tournament = new Tournament();
    tournament.addMeme({
      id: "missing-key",
      name: "nope.jpeg",
      mime: "image/jpeg",
      kind: "image",
      size: 4,
    });
    tournament.addMeme({
      id: "wrong-key",
      name: "foto.jpeg",
      mime: "image/jpeg",
      kind: "image",
      key: "memes/wrong-key.jpeg",
      size: 4,
    });

    await withMediaServer(storage, tournament, async ({ base, cookie }) => {
      const started = Date.now();
      const missing = await fetch(`${base}/media/missing-key`, { headers: { Cookie: cookie } });
      assert.equal(missing.status, 404);
      assert.equal(client.getKeys.includes(undefined), false);

      const mismatched = await fetch(`${base}/media/wrong-key`, { headers: { Cookie: cookie } });
      assert.equal(mismatched.status, 404);
      assert.deepEqual(client.getKeys, ["memes/wrong-key.jpeg"]);
      assert.ok(Date.now() - started < 1500);
    });
  });

  it("/media responde error si R2 no contesta a tiempo", { timeout: 3000 }, async () => {
    const client = new MockS3Client({ hang: true });
    client.seed("memes/clip-1.mp4", {
      ContentType: "video/mp4",
      Body: Buffer.from("xxxx"),
    });
    const storage = createR2Storage({ ...R2_ENV, R2_TIMEOUT_MS: "40" }, client);
    const tournament = new Tournament();
    tournament.addMeme({
      id: "clip-1",
      name: "clip.mp4",
      mime: "video/mp4",
      kind: "video",
      key: "memes/clip-1.mp4",
      size: 4,
    });

    await withMediaServer(storage, tournament, async ({ base, cookie }) => {
      const started = Date.now();
      const res = await fetch(`${base}/media/clip-1`, { headers: { Cookie: cookie } });
      const elapsed = Date.now() - started;
      assert.equal(res.status, 504);
      assert.ok(elapsed < 1500, `tardó ${elapsed}ms`);
      assert.ok(client.lastSendOptions && client.lastSendOptions.abortSignal);
    });
  });
});

async function withMediaServer(storage, tournament, fn) {
  const bundle = createHttpServer({
    config: HOST_CONFIG,
    dataDir: tmpDir(),
    storage,
    tournament,
  });
  await new Promise((resolve) => bundle.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${bundle.server.address().port}`;
  try {
    const login = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: HOST_CONFIG.hostPassword, asHost: true, name: "Host" }),
    });
    assert.equal(login.status, 200);
    await fn({ bundle, base, cookie: cookieFrom(login) });
  } finally {
    bundle.runtime.clearMatchTimer();
    bundle.runtime.clearRevealTimer();
    bundle.runtime.clearDisconnectTimers();
    await new Promise((resolve) => bundle.sockets.wss.close(() => resolve()));
    if (typeof bundle.server.closeAllConnections === "function") {
      bundle.server.closeAllConnections();
    }
    if (bundle.server.listening) {
      await new Promise((resolve, reject) => {
        bundle.server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }
}
