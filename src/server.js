const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { WebSocketServer } = require("ws");
const { createApp } = require("./app");
const { Tournament } = require("./tournament");
const { createStorage } = require("./storage");
const { loadLocalEnv, readSession } = require("./auth");

loadLocalEnv(path.join(__dirname, "..", ".env"));

function loadConfig() {
  const appPassword = process.env.APP_PASSWORD;
  const hostPassword = process.env.HOST_PASSWORD;
  const sessionSecret = process.env.SESSION_SECRET;
  if (!appPassword || !hostPassword || !sessionSecret) {
    console.error(
      "Faltan variables de entorno: APP_PASSWORD, HOST_PASSWORD y SESSION_SECRET."
    );
    process.exit(1);
  }
  return {
    appPassword,
    hostPassword,
    sessionSecret,
    port: Number(process.env.PORT || 3000),
    secureCookies: process.env.SECURE_COOKIES === "1",
  };
}

class MemeListStore {
  static file(dataDir) {
    return path.join(dataDir, "state.json");
  }

  static load(dataDir) {
    const file = MemeListStore.file(dataDir);
    if (!fs.existsSync(file)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(data.memes) ? data.memes : [];
    } catch {
      return [];
    }
  }

  static save(dataDir, memes) {
    const file = MemeListStore.file(dataDir);
    fs.writeFileSync(file, JSON.stringify({ memes: [...memes.values()] }));
  }
}

function attachSockets(server, runtime, config) {
  const wss = new WebSocketServer({ server, path: "/ws" });
  const sockets = new Set();

  function broadcast() {
    for (const ws of sockets) {
      if (ws.readyState === 1 && ws.session) {
        try {
          ws.send(JSON.stringify({ type: "state", payload: runtime.buildState(ws.session) }));
        } catch {
          /* ignore */
        }
      }
    }
  }

  wss.on("connection", (ws, req) => {
    const session = readSession(req, config.sessionSecret);
    if (!session) {
      ws.close(4401, "auth");
      return;
    }
    ws.session = session;
    sockets.add(ws);

    if (session.role === "participant") {
      const prev = runtime.participants.get(session.id) || {
        id: session.id,
        name: session.name,
      };
      prev.connected = true;
      prev.name = session.name;
      runtime.participants.set(session.id, prev);
      runtime.noteParticipantConnected(session.id);
    }

    ws.send(JSON.stringify({ type: "state", payload: runtime.buildState(session) }));
    broadcast();

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      try {
        handleSocketMessage(ws, msg, runtime, config);
        broadcast();
      } catch (err) {
        ws.send(JSON.stringify({ type: "error", error: err.message || "Error" }));
      }
    });

    ws.on("close", () => {
      sockets.delete(ws);
      if (session.role === "participant") {
        const p = runtime.participants.get(session.id);
        if (p) p.connected = false;
        runtime.noteParticipantDisconnected(session.id);
      }
      broadcast();
    });
  });

  return { wss, broadcast, sockets };
}

function handleSocketMessage(ws, msg, runtime) {
  const { tournament } = runtime;
  const role = ws.session.role;
  if (msg.type === "ping") {
    ws.send(JSON.stringify({ type: "pong" }));
    return;
  }
  if (msg.type === "vote") {
    if (role !== "participant") throw new Error("El host no vota desde acá");
    const result = tournament.vote(ws.session.id, Number(msg.pick), msg.startedAt);
    if (!result.ok) throw new Error("No se pudo votar");
    runtime.persist?.();
    runtime.maybeAdvanceAllVoted();
    runtime.armAfterResolve();
    return;
  }
  if (role !== "host") throw new Error("Solo el host puede hacer eso");
  if (msg.type === "lobby") tournament.openLobby();
  else if (msg.type === "start") {
    tournament.start();
    runtime.armMatchTimer();
  } else if (msg.type === "next") {
    if (tournament.status === "tie") throw new Error("Hay empate: elegí 1 o 2");
    if (tournament.status === "reveal") {
      runtime.clearRevealTimer();
      tournament.continueAfterReveal();
    } else {
      tournament.resolveByVotes();
    }
    runtime.armAfterResolve();
  } else if (msg.type === "resolve-tie") {
    tournament.resolveByHost(Number(msg.pick));
    runtime.armAfterResolve();
  } else if (msg.type === "duration") {
    tournament.setDuration(msg.seconds);
    runtime.armMatchTimer();
  } else if (msg.type === "reset") {
    const keep = tournament.memes;
    tournament.reset();
    for (const meme of keep.values()) tournament.addMeme(meme);
    runtime.clearMatchTimer();
    runtime.clearRevealTimer();
  } else {
    return;
  }
  runtime.persist?.();
}

function createHttpServer(overrides = {}) {
  const config = overrides.config || loadConfig();
  const dataDir = overrides.dataDir || process.env.DATA_DIR || path.join(process.cwd(), "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const storage = overrides.storage || createStorage(process.env);
  const tournament = overrides.tournament || new Tournament();
  if (!overrides.tournament) {
    for (const meme of MemeListStore.load(dataDir)) {
      if (meme && meme.id && !tournament.memes.has(meme.id)) tournament.addMeme(meme);
    }
  }

  let broadcast = () => {};
  const persist = async () => {
    MemeListStore.save(dataDir, tournament.memes);
  };

  async function hydrateFromR2() {
    if (tournament.memes.size > 0) {
      return { rehydrated: false, count: tournament.memes.size };
    }
    if (storage.kind !== "r2" || typeof storage.rehydrateMemes !== "function") {
      return { rehydrated: false, count: 0 };
    }
    const recovered = await storage.rehydrateMemes();
    for (const meme of recovered) {
      if (meme && meme.id && !tournament.memes.has(meme.id)) tournament.addMeme(meme);
    }
    if (tournament.memes.size) await persist();
    return { rehydrated: true, count: tournament.memes.size };
  }

  const runtime = createApp({
    tournament,
    storage,
    config,
    persist,
    onChange: () => broadcast(),
  });
  runtime.persist = persist;

  const server = http.createServer(runtime.app);
  const sockets = attachSockets(server, runtime, config);
  broadcast = sockets.broadcast;
  runtime.broadcast = broadcast;

  if (tournament.status === "match") runtime.armMatchTimer();
  if (tournament.status === "reveal") runtime.armRevealTimer();

  return { server, runtime, config, sockets, hydrateFromR2, storage, dataDir };
}

async function startServer() {
  const { server, config, hydrateFromR2 } = createHttpServer();
  const hydration = await hydrateFromR2();
  if (hydration.rehydrated) {
    console.log(`Rehidratados ${hydration.count} memes desde R2`);
  }
  server.listen(config.port, "0.0.0.0", () => {
    console.log(`Torneo de memes en http://localhost:${config.port}`);
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { createHttpServer, attachSockets, loadConfig, startServer, MemeListStore };
