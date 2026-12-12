const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createR2Storage } = require("../src/storage");
const { createHttpServer } = require("../src/server");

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
  constructor({ pageSize = 1000 } = {}) {
    this.objects = new Map();
    this.deleted = [];
    this.listCalls = [];
    this.pageSize = pageSize;
  }

  seed(key, { ContentType, Metadata, ContentLength } = {}) {
    this.objects.set(key, {
      ContentType,
      Metadata: Metadata || {},
      ContentLength: ContentLength || 0,
    });
  }

  async send(command) {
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
});
