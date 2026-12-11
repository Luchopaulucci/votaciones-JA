const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { WebSocket } = require("ws");
const { createHttpServer } = require("../src/server");
const { createLocalStorage } = require("../src/storage");
const { Tournament } = require("../src/tournament");
const { solidPng, cookieFrom } = require("./helpers");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "memes-"));
}

function unlockedTournament() {
  const t = new Tournament();
  t.voteLockMs = 0;
  t.holdReveal = false;
  return t;
}

async function closeBundle(bundle, extraSockets = []) {
  bundle.runtime.clearMatchTimer();
  if (typeof bundle.runtime.clearRevealTimer === "function") {
    bundle.runtime.clearRevealTimer();
  }
  if (typeof bundle.runtime.clearDisconnectTimers === "function") {
    bundle.runtime.clearDisconnectTimers();
  }
  for (const ws of extraSockets) {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }
  for (const ws of bundle.sockets.sockets) {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }
  await new Promise((resolve) => bundle.sockets.wss.close(() => resolve()));
  if (typeof bundle.server.closeAllConnections === "function") {
    bundle.server.closeAllConnections();
  }
  await new Promise((resolve, reject) => {
    bundle.server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("http + ws", { concurrency: 1 }, () => {
  let bundle;
  let server;
  let runtime;
  let port;
  let base;
  const dataDir = tmpDir();
  const config = {
    appPassword: "clave-participantes",
    hostPassword: "clave-host",
    sessionSecret: "secreto-de-sesion-test",
    port: 0,
    secureCookies: false,
  };

  before(async () => {
    bundle = createHttpServer({
      config,
      dataDir,
      storage: createLocalStorage(path.join(dataDir, "uploads")),
      tournament: unlockedTournament(),
    });
    server = bundle.server;
    runtime = bundle.runtime;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await closeBundle(bundle);
  });

  async function login({ password, asHost = false, name = "" }) {
    const res = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password, asHost, name }),
    });
    const body = await res.json();
    return { res, body, cookie: cookieFrom(res) };
  }

  it("rechaza media sin sesión", async () => {
    const res = await fetch(`${base}/media/nope`);
    assert.equal(res.status, 401);
  });

  it("login host y participante, subida múltiple, lobby, voto en vivo y avance", async () => {
    const host = await login({ password: config.hostPassword, asHost: true, name: "Lucho" });
    assert.equal(host.body.role, "host");

    const form = new FormData();
    form.append("files", new Blob([solidPng(24, 24, 255, 60, 80)], { type: "image/png" }), "rojo.png");
    form.append("files", new Blob([solidPng(24, 24, 60, 120, 255)], { type: "image/png" }), "azul.png");
    form.append("files", new Blob([solidPng(24, 24, 255, 200, 40)], { type: "image/png" }), "oro.png");

    const up = await fetch(`${base}/api/memes`, {
      method: "POST",
      headers: { Cookie: host.cookie },
      body: form,
    });
    const upBody = await up.json();
    assert.equal(up.status, 200);
    assert.equal(upBody.added.length, 3);

    const media = await fetch(`${base}/media/${upBody.added[0].id}`, {
      headers: { Cookie: host.cookie },
    });
    assert.equal(media.status, 200);
    assert.match(media.headers.get("content-type"), /image\/png/);

    const lobby = await fetch(`${base}/api/lobby`, {
      method: "POST",
      headers: { Cookie: host.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(lobby.status, 200);

    const ana = await login({ password: config.appPassword, name: "Ana" });
    const bob = await login({ password: config.appPassword, name: "Bob" });
    assert.equal(ana.body.role, "participant");

    function openWs(cookie) {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { Cookie: cookie },
        });
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });
    }

    const wsAna = await openWs(ana.cookie);
    const wsBob = await openWs(bob.cookie);
    const states = [];
    wsAna.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === "state") states.push(msg.payload);
    });

    const started = await fetch(`${base}/api/start`, {
      method: "POST",
      headers: { Cookie: host.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(started.status, 200);
    const startState = (await started.json()).state;
    assert.equal(startState.status, "match");
    assert.ok(startState.currentMatch.a);
    assert.ok(startState.lastBye || startState.advancingCount >= 0);

    const v1 = await fetch(`${base}/api/vote`, {
      method: "POST",
      headers: { Cookie: ana.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ pick: 1, startedAt: startState.currentMatch.startedAt }),
    });
    assert.equal(v1.status, 200);
    const v2 = await fetch(`${base}/api/vote`, {
      method: "POST",
      headers: { Cookie: bob.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ pick: 1, startedAt: startState.currentMatch.startedAt }),
    });
    assert.equal(v2.status, 200);
    const afterAll = (await v2.json()).state;
    assert.ok(["match", "finished", "tie"].includes(afterAll.status));

    wsAna.close();
    wsBob.close();
  });

  it("empate lo decide el host y termina en ganador", async () => {
    const host = await login({ password: config.hostPassword, asHost: true });
    await fetch(`${base}/api/reset`, {
      method: "POST",
      headers: { Cookie: host.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    const form = new FormData();
    form.append("files", new Blob([solidPng(16, 16, 10, 10, 10)], { type: "image/png" }), "x.png");
    form.append("files", new Blob([solidPng(16, 16, 240, 240, 240)], { type: "image/png" }), "y.png");
    const isolated = createHttpServer({
      config,
      dataDir: tmpDir(),
      storage: createLocalStorage(path.join(tmpDir(), "u")),
      tournament: unlockedTournament(),
    });
    await new Promise((resolve) => isolated.server.listen(0, "127.0.0.1", resolve));
    const p = isolated.server.address().port;
    const b = `http://127.0.0.1:${p}`;
    try {
      const h = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.hostPassword, asHost: true, name: "Host" }),
      });
      const hc = cookieFrom(h);
      const up = await fetch(`${b}/api/memes`, { method: "POST", headers: { Cookie: hc }, body: form });
      assert.equal(up.status, 200);
      const aLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Ana" }),
      });
      const bLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Bob" }),
      });
      const ac = cookieFrom(aLogin);
      const bc = cookieFrom(bLogin);
      function open(cookie) {
        return new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${p}/ws`, { headers: { Cookie: cookie } });
          ws.once("open", () => resolve(ws));
          ws.once("error", reject);
        });
      }
      const w1 = await open(ac);
      const w2 = await open(bc);
      const started = await fetch(`${b}/api/start`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: "{}",
      });
      const startBody = (await started.json()).state;
      const expected = startBody.currentMatch.b.name;
      const startedAt = startBody.currentMatch.startedAt;
      await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: ac, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt }),
      });
      const second = await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: bc, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 2, startedAt }),
      });
      const tied = (await second.json()).state;
      assert.equal(tied.status, "tie");
      const resolved = await fetch(`${b}/api/resolve-tie`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 2 }),
      });
      const done = (await resolved.json()).state;
      assert.equal(done.status, "finished");
      assert.equal(done.winner.name, expected);
      w1.close();
      w2.close();
    } finally {
      await closeBundle(isolated, [typeof w1 !== "undefined" ? w1 : null, typeof w2 !== "undefined" ? w2 : null].filter(Boolean));
    }
  });

  it("avanza cuando se acaba el tiempo", async () => {
    const isolated = createHttpServer({
      config,
      dataDir: tmpDir(),
      storage: createLocalStorage(path.join(tmpDir(), "t")),
      tournament: unlockedTournament(),
    });
    await new Promise((resolve) => isolated.server.listen(0, "127.0.0.1", resolve));
    const p = isolated.server.address().port;
    const b = `http://127.0.0.1:${p}`;
    try {
      const h = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.hostPassword, asHost: true }),
      });
      const hc = cookieFrom(h);
      const form = new FormData();
      form.append("files", new Blob([solidPng(12, 12, 255, 0, 0)], { type: "image/png" }), "a.png");
      form.append("files", new Blob([solidPng(12, 12, 0, 0, 255)], { type: "image/png" }), "b.png");
      await fetch(`${b}/api/memes`, { method: "POST", headers: { Cookie: hc }, body: form });
      await fetch(`${b}/api/duration`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: JSON.stringify({ seconds: 5 }),
      });
      const aLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "TimerAna" }),
      });
      const bLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "TimerBob" }),
      });
      const ac = cookieFrom(aLogin);
      const bc = cookieFrom(bLogin);
      function open(cookie) {
        return new Promise((resolve, reject) => {
          const sock = new WebSocket(`ws://127.0.0.1:${p}/ws`, { headers: { Cookie: cookie } });
          sock.once("open", () => resolve(sock));
          sock.once("error", reject);
        });
      }
      const ws = await open(ac);
      const ws2 = await open(bc);
      const started = await fetch(`${b}/api/start`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: "{}",
      });
      const startedState = (await started.json()).state;
      const expected = startedState.currentMatch.a.name;
      await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: ac, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt: startedState.currentMatch.startedAt }),
      });
      await new Promise((r) => setTimeout(r, 5600));
      const st = await fetch(`${b}/api/state`, { headers: { Cookie: hc } });
      const body = await st.json();
      assert.equal(body.status, "finished");
      assert.equal(body.winner.name, expected);
      ws.close();
    } finally {
      await closeBundle(isolated, [typeof ws !== "undefined" ? ws : null, typeof ws2 !== "undefined" ? ws2 : null].filter(Boolean));
    }
  });

  it("el doble tap no vota el enfrentamiento siguiente", async () => {
    const isolated = createHttpServer({
      config,
      dataDir: tmpDir(),
      storage: createLocalStorage(path.join(tmpDir(), "ghost")),
      tournament: unlockedTournament(),
    });
    await new Promise((resolve) => isolated.server.listen(0, "127.0.0.1", resolve));
    const p = isolated.server.address().port;
    const b = `http://127.0.0.1:${p}`;
    let w1;
    let w2;
    try {
      const h = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.hostPassword, asHost: true }),
      });
      const hc = cookieFrom(h);
      const form = new FormData();
      form.append("files", new Blob([solidPng(10, 10, 255, 0, 0)], { type: "image/png" }), "a.png");
      form.append("files", new Blob([solidPng(10, 10, 0, 255, 0)], { type: "image/png" }), "b.png");
      form.append("files", new Blob([solidPng(10, 10, 0, 0, 255)], { type: "image/png" }), "c.png");
      await fetch(`${b}/api/memes`, { method: "POST", headers: { Cookie: hc }, body: form });
      const aLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Ana" }),
      });
      const bLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Bob" }),
      });
      const ac = cookieFrom(aLogin);
      const bc = cookieFrom(bLogin);
      function open(cookie) {
        return new Promise((resolve, reject) => {
          const sock = new WebSocket(`ws://127.0.0.1:${p}/ws`, { headers: { Cookie: cookie } });
          sock.once("open", () => resolve(sock));
          sock.once("error", reject);
        });
      }
      w1 = await open(ac);
      w2 = await open(bc);
      const started = await fetch(`${b}/api/start`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: "{}",
      });
      const firstMatch = (await started.json()).state.currentMatch;
      const oldStartedAt = firstMatch.startedAt;
      await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: ac, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt: oldStartedAt }),
      });
      const last = await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: bc, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt: oldStartedAt }),
      });
      const after = await last.json();
      assert.equal(after.state.status, "match");
      assert.notEqual(after.state.currentMatch.startedAt, oldStartedAt);

      const ghostHttp = await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: bc, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt: oldStartedAt }),
      });
      assert.equal(ghostHttp.status, 400);
      const ghostWs = await new Promise((resolve, reject) => {
        const onMsg = (raw) => {
          const msg = JSON.parse(String(raw));
          if (msg.type === "error") {
            w2.off("message", onMsg);
            resolve(msg);
          }
        };
        w2.on("message", onMsg);
        w2.send(JSON.stringify({ type: "vote", pick: 1, startedAt: oldStartedAt }));
        setTimeout(() => reject(new Error("no llegó error por voto viejo")), 1000);
      });
      assert.equal(ghostWs.type, "error");

      const st = await fetch(`${b}/api/state`, { headers: { Cookie: hc } });
      const body = await st.json();
      assert.equal(body.status, "match");
      assert.equal(body.currentMatch.voteCount, 0);
      assert.notEqual(body.currentMatch.startedAt, oldStartedAt);
    } finally {
      await closeBundle(isolated, [w1, w2].filter(Boolean));
    }
  });

  it("el celu no recibe memes y la proyección se queda en el ganador", async () => {
    const isolated = createHttpServer({
      config: { ...config, revealMs: 80 },
      dataDir: tmpDir(),
      storage: createLocalStorage(path.join(tmpDir(), "reveal")),
      tournament: (() => {
        const t = new Tournament();
        t.voteLockMs = 0;
        t.holdReveal = true;
        return t;
      })(),
    });
    await new Promise((resolve) => isolated.server.listen(0, "127.0.0.1", resolve));
    const p = isolated.server.address().port;
    const b = `http://127.0.0.1:${p}`;
    let phoneSock;
    try {
      const h = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.hostPassword, asHost: true }),
      });
      const hc = cookieFrom(h);
      const form = new FormData();
      form.append("files", new Blob([solidPng(8, 8, 255, 0, 0)], { type: "image/png" }), "a.png");
      form.append("files", new Blob([solidPng(8, 8, 0, 0, 255)], { type: "image/png" }), "b.png");
      const up = await (await fetch(`${b}/api/memes`, { method: "POST", headers: { Cookie: hc }, body: form })).json();
      const aLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Ana" }),
      });
      const ac = cookieFrom(aLogin);
      const blocked = await fetch(`${b}/media/${up.added[0].id}`, { headers: { Cookie: ac } });
      assert.equal(blocked.status, 403);
      phoneSock = await new Promise((resolve, reject) => {
        const sock = new WebSocket(`ws://127.0.0.1:${p}/ws`, { headers: { Cookie: ac } });
        sock.once("open", () => resolve(sock));
        sock.once("error", reject);
      });
      const started = await fetch(`${b}/api/start`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: "{}",
      });
      const startedAt = (await started.json()).state.currentMatch.startedAt;
      const phone = await (await fetch(`${b}/api/state`, { headers: { Cookie: ac } })).json();
      assert.equal(phone.memes.length, 0);
      assert.equal(phone.currentMatch.a.url, undefined);
      assert.equal(phone.currentMatch.b.name, undefined);
      await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: ac, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt }),
      });
      const mid = await (await fetch(`${b}/api/state`, { headers: { Cookie: hc } })).json();
      assert.equal(mid.status, "reveal");
      assert.equal(mid.lastResult.winnerPick, 1);
      assert.ok(mid.lastResult.winner.url);
      const phoneReveal = await (await fetch(`${b}/api/state`, { headers: { Cookie: ac } })).json();
      assert.equal(phoneReveal.lastResult.winnerPick, 1);
      assert.equal(phoneReveal.lastResult.winner, undefined);
      await new Promise((r) => setTimeout(r, 40));
      const early = await (await fetch(`${b}/api/state`, { headers: { Cookie: hc } })).json();
      assert.equal(early.status, "reveal");
      await new Promise((r) => setTimeout(r, 90));
      const done = await (await fetch(`${b}/api/state`, { headers: { Cookie: hc } })).json();
      assert.equal(done.status, "finished");
    } finally {
      await closeBundle(isolated, [phoneSock].filter(Boolean));
    }
  });

  it("rechaza un voto en los primeros 800 ms del match", async () => {
    const isolated = createHttpServer({
      config,
      dataDir: tmpDir(),
      storage: createLocalStorage(path.join(tmpDir(), "soon")),
      tournament: new Tournament(),
    });
    await new Promise((resolve) => isolated.server.listen(0, "127.0.0.1", resolve));
    const p = isolated.server.address().port;
    const b = `http://127.0.0.1:${p}`;
    try {
      const h = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.hostPassword, asHost: true }),
      });
      const hc = cookieFrom(h);
      const form = new FormData();
      form.append("files", new Blob([solidPng(8, 8, 255, 0, 0)], { type: "image/png" }), "a.png");
      form.append("files", new Blob([solidPng(8, 8, 0, 0, 255)], { type: "image/png" }), "b.png");
      await fetch(`${b}/api/memes`, { method: "POST", headers: { Cookie: hc }, body: form });
      const aLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Ana" }),
      });
      const ac = cookieFrom(aLogin);
      const started = await fetch(`${b}/api/start`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: "{}",
      });
      const startedAt = (await started.json()).state.currentMatch.startedAt;
      const tooSoon = await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: ac, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt }),
      });
      assert.equal(tooSoon.status, 400);
      const st = await fetch(`${b}/api/state`, { headers: { Cookie: hc } });
      const body = await st.json();
      assert.equal(body.currentMatch.voteCount, 0);
    } finally {
      await closeBundle(isolated);
    }
  });

  it("avanza si se desconecta el único que faltaba votar", async () => {
    const isolated = createHttpServer({
      config: { ...config, disconnectGraceMs: 80 },
      dataDir: tmpDir(),
      storage: createLocalStorage(path.join(tmpDir(), "disc")),
      tournament: unlockedTournament(),
    });
    await new Promise((resolve) => isolated.server.listen(0, "127.0.0.1", resolve));
    const p = isolated.server.address().port;
    const b = `http://127.0.0.1:${p}`;
    let w1;
    let w2;
    try {
      const h = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.hostPassword, asHost: true }),
      });
      const hc = cookieFrom(h);
      const form = new FormData();
      form.append("files", new Blob([solidPng(8, 8, 255, 0, 0)], { type: "image/png" }), "a.png");
      form.append("files", new Blob([solidPng(8, 8, 0, 0, 255)], { type: "image/png" }), "b.png");
      await fetch(`${b}/api/memes`, { method: "POST", headers: { Cookie: hc }, body: form });
      const aLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Ana" }),
      });
      const bLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Bob" }),
      });
      const ac = cookieFrom(aLogin);
      const bc = cookieFrom(bLogin);
      function open(cookie) {
        return new Promise((resolve, reject) => {
          const sock = new WebSocket(`ws://127.0.0.1:${p}/ws`, { headers: { Cookie: cookie } });
          sock.once("open", () => resolve(sock));
          sock.once("error", reject);
        });
      }
      w1 = await open(ac);
      w2 = await open(bc);
      const started = await fetch(`${b}/api/start`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: "{}",
      });
      const startedAt = (await started.json()).state.currentMatch.startedAt;
      await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: ac, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt }),
      });
      await new Promise((resolve) => {
        w2.once("close", resolve);
        w2.close();
      });
      await new Promise((r) => setTimeout(r, 40));
      const early = await (await fetch(`${b}/api/state`, { headers: { Cookie: hc } })).json();
      assert.equal(early.status, "match");
      await new Promise((r) => setTimeout(r, 80));
      const st = await fetch(`${b}/api/state`, { headers: { Cookie: hc } });
      const body = await st.json();
      assert.equal(body.status, "finished");
    } finally {
      await closeBundle(isolated, [w1, w2].filter(Boolean));
    }
  });

  it("si reconecta dentro de la gracia no avanza", async () => {
    const isolated = createHttpServer({
      config: { ...config, disconnectGraceMs: 200 },
      dataDir: tmpDir(),
      storage: createLocalStorage(path.join(tmpDir(), "grace")),
      tournament: unlockedTournament(),
    });
    await new Promise((resolve) => isolated.server.listen(0, "127.0.0.1", resolve));
    const p = isolated.server.address().port;
    const b = `http://127.0.0.1:${p}`;
    let w1;
    let w2;
    try {
      const h = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.hostPassword, asHost: true }),
      });
      const hc = cookieFrom(h);
      const form = new FormData();
      form.append("files", new Blob([solidPng(8, 8, 255, 0, 0)], { type: "image/png" }), "a.png");
      form.append("files", new Blob([solidPng(8, 8, 0, 0, 255)], { type: "image/png" }), "b.png");
      await fetch(`${b}/api/memes`, { method: "POST", headers: { Cookie: hc }, body: form });
      const aLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Ana" }),
      });
      const bLogin = await fetch(`${b}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: config.appPassword, name: "Bob" }),
      });
      const ac = cookieFrom(aLogin);
      const bc = cookieFrom(bLogin);
      function open(cookie) {
        return new Promise((resolve, reject) => {
          const sock = new WebSocket(`ws://127.0.0.1:${p}/ws`, { headers: { Cookie: cookie } });
          sock.once("open", () => resolve(sock));
          sock.once("error", reject);
        });
      }
      w1 = await open(ac);
      w2 = await open(bc);
      const started = await fetch(`${b}/api/start`, {
        method: "POST",
        headers: { Cookie: hc, "Content-Type": "application/json" },
        body: "{}",
      });
      const startedAt = (await started.json()).state.currentMatch.startedAt;
      await fetch(`${b}/api/vote`, {
        method: "POST",
        headers: { Cookie: ac, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1, startedAt }),
      });
      await new Promise((resolve) => {
        w2.once("close", resolve);
        w2.close();
      });
      await new Promise((r) => setTimeout(r, 50));
      w2 = await open(bc);
      await new Promise((r) => setTimeout(r, 220));
      const st = await fetch(`${b}/api/state`, { headers: { Cookie: hc } });
      const body = await st.json();
      assert.equal(body.status, "match");
    } finally {
      await closeBundle(isolated, [w1, w2].filter(Boolean));
    }
  });

  it("el host avanza con Siguiente y desempata", async () => {
    const host = await login({ password: config.hostPassword, asHost: true });
    await fetch(`${base}/api/reset`, {
      method: "POST",
      headers: { Cookie: host.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    await fetch(`${base}/api/start`, {
      method: "POST",
      headers: { Cookie: host.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    const nextRes = await fetch(`${base}/api/next`, {
      method: "POST",
      headers: { Cookie: host.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    const nextBody = await nextRes.json();
    if (nextRes.status === 409) {
      const tie = await fetch(`${base}/api/resolve-tie`, {
        method: "POST",
        headers: { Cookie: host.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ pick: 1 }),
      });
      assert.equal(tie.status, 200);
    } else {
      assert.equal(nextRes.status, 200);
      assert.ok(nextBody.state);
    }
  });
});
