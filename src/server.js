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

function loadTournament(dataDir) {
  const file = path.join(dataDir, "state.json");
  if (!fs.existsSync(file)) return new Tournament();
  try {
    return Tournament.fromSerialized(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return new Tournament();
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
  const tournament = overrides.tournament || loadTournament(dataDir);

  let broadcast = () => {};
  const persist = async () => {
    const file = path.join(dataDir, "state.json");
    fs.writeFileSync(file, JSON.stringify(tournament.serialize()));
  };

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

  return { server, runtime, config, sockets };
}

if (require.main === module) {
  const { server, config } = createHttpServer();
  server.listen(config.port, "0.0.0.0", () => {
    console.log(`Torneo de memes en http://localhost:${config.port}`);
  });
}

module.exports = { createHttpServer, attachSockets, loadConfig };
