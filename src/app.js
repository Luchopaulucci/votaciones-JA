const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");
const multer = require("multer");
const { Tournament, tallyVotes } = require("./tournament");
const {
  cookieHeader,
  clearCookieHeader,
  createSession,
  readSession,
  passwordsMatch,
} = require("./auth");
const { isTimeoutError, isNotFoundError } = require("./storage");

const ALLOWED_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);

function parseRange(header, size) {
  if (!header || !header.startsWith("bytes=")) return null;
  const [startStr, endStr] = header.slice(6).split("-");
  let start = startStr ? Number(startStr) : 0;
  let end = endStr ? Number(endStr) : size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end >= size || start > end) return null;
  return { start, end };
}

function pipeMediaStream(stream, req, res) {
  const destroyStream = () => {
    if (stream && typeof stream.destroy === "function" && !stream.destroyed) {
      stream.destroy();
    }
  };
  req.on("close", destroyStream);
  res.on("close", destroyStream);
  stream.on("error", () => {
    destroyStream();
    if (!res.headersSent) res.status(502).end();
    else if (!res.writableEnded) res.destroy();
  });
  stream.pipe(res);
}

function createApp(opts) {
  const {
    tournament = new Tournament(),
    storage,
    config,
    persist = async () => {},
    onChange = () => {},
  } = opts;

  const participants = new Map();
  let matchTimer = null;
  const disconnectGraceMs =
    config && config.disconnectGraceMs != null ? Number(config.disconnectGraceMs) : 5000;
  const revealMs = config && config.revealMs != null ? Number(config.revealMs) : 4000;
  const disconnectTimers = new Map();
  let revealTimer = null;

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 80 * 1024 * 1024, files: 120 },
    fileFilter(_req, file, cb) {
      if (ALLOWED_MIME.has(file.mimetype)) cb(null, true);
      else cb(new Error(`Tipo no permitido: ${file.mimetype}`));
    },
  });

  function requireSession(req, res, next) {
    const session = readSession(req, config.sessionSecret);
    if (!session) {
      if (req.path.startsWith("/api/") || req.path.startsWith("/media/")) {
        return res.status(401).json({ error: "Necesitás iniciar sesión" });
      }
      return res.redirect("/");
    }
    req.session = session;
    next();
  }

  function requireHost(req, res, next) {
    if (!req.session || req.session.role !== "host") {
      return res.status(403).json({ error: "Solo el host puede hacer eso" });
    }
    next();
  }

  function connectedVoters() {
    return [...participants.values()].filter((p) => p.connected).map((p) => p.id);
  }

  function publicParticipants() {
    return [...participants.values()].map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      voted: Boolean(
        tournament.currentMatch && tournament.currentMatch.votes[p.id]
      ),
    }));
  }

  function buildState(session) {
    const base = tournament.publicState();
    const match = base.currentMatch;
    const myVote =
      session && match && tournament.currentMatch
        ? tournament.currentMatch.votes[session.id] || null
        : null;
    const state = {
      ...base,
      me: session
        ? { id: session.id, role: session.role, name: session.name }
        : null,
      participants: publicParticipants(),
      voterCount: connectedVoters().length,
      myVote: session && session.role === "participant" ? myVote : null,
    };
    if (session && session.role === "participant") hideMemes(state);
    return state;
  }

  function hideMemes(state) {
    state.memes = [];
    if (state.currentMatch) {
      state.currentMatch = {
        ...state.currentMatch,
        a: { id: state.currentMatch.a && state.currentMatch.a.id },
        b: { id: state.currentMatch.b && state.currentMatch.b.id },
      };
    }
    if (state.winner) state.winner = { id: state.winner.id };
    state.lastBye = null;
    if (state.lastResult) {
      state.lastResult = {
        round: state.lastResult.round,
        winnerPick: state.lastResult.winnerPick,
        counts: state.lastResult.counts,
        byHost: state.lastResult.byHost,
      };
    }
  }

  function clearMatchTimer() {
    if (matchTimer) {
      clearTimeout(matchTimer);
      matchTimer = null;
    }
  }

  function clearRevealTimer() {
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
  }

  function armRevealTimer() {
    clearRevealTimer();
    if (tournament.status !== "reveal") return;
    revealTimer = setTimeout(() => {
      try {
        if (tournament.status !== "reveal") return;
        tournament.continueAfterReveal();
        persist();
        onChange();
        armAfterResolve();
      } catch {
        /* ignore */
      }
    }, Math.max(0, revealMs));
  }

  function armAfterResolve() {
    if (tournament.status === "reveal") armRevealTimer();
    else armMatchTimer();
  }

  function armMatchTimer() {
    clearMatchTimer();
    if (tournament.status !== "match" || !tournament.currentMatch) return;
    const wait = Math.max(0, tournament.currentMatch.endsAt - Date.now());
    matchTimer = setTimeout(() => {
      try {
        if (tournament.status === "match") {
          tournament.resolveByVotes();
          persist();
          onChange();
          armAfterResolve();
        }
      } catch {
        /* ignore */
      }
    }, wait + 20);
  }

  function maybeAdvanceAllVoted() {
    if (tournament.status !== "match") return;
    const ids = connectedVoters();
    if (tournament.allVoted(ids)) {
      tournament.resolveByVotes();
      persist();
      onChange();
      armAfterResolve();
    }
  }

  function clearDisconnectTimers() {
    for (const timer of disconnectTimers.values()) clearTimeout(timer);
    disconnectTimers.clear();
  }

  function noteParticipantConnected(id) {
    const timer = disconnectTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      disconnectTimers.delete(id);
    }
  }

  function noteParticipantDisconnected(id) {
    const prev = disconnectTimers.get(id);
    if (prev) clearTimeout(prev);
    const alreadyVoted = Boolean(
      tournament.currentMatch && tournament.currentMatch.votes[id]
    );
    if (alreadyVoted) {
      maybeAdvanceAllVoted();
      return;
    }
    const timer = setTimeout(() => {
      disconnectTimers.delete(id);
      maybeAdvanceAllVoted();
    }, Math.max(0, disconnectGraceMs));
    disconnectTimers.set(id, timer);
  }

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));
  app.use(express.urlencoded({ extended: false }));
  app.use("/css", express.static(path.join(__dirname, "..", "public", "css")));
  app.use("/js", express.static(path.join(__dirname, "..", "public", "js")));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  function sendPublic(res, file) {
    res.sendFile(path.join(__dirname, "..", "public", file));
  }

  app.get("/", (req, res) => {
    const session = readSession(req, config.sessionSecret);
    if (session?.role === "host") return res.redirect("/host");
    if (session?.role === "participant") return res.redirect("/votar");
    sendPublic(res, "index.html");
  });

  app.get(["/host", "/host.html"], requireSession, (req, res) => {
    if (req.session.role !== "host") return res.redirect("/votar");
    sendPublic(res, "host.html");
  });

  app.get(["/lobby", "/lobby.html", "/proyeccion"], requireSession, (req, res) => {
    sendPublic(res, "lobby.html");
  });

  app.get(["/votar", "/votar.html"], requireSession, (req, res) => {
    sendPublic(res, "votar.html");
  });

  app.post("/api/login", (req, res) => {
    const password = String(req.body?.password || "");
    const asHost = Boolean(req.body?.asHost);
    const name = String(req.body?.name || "").trim().slice(0, 32);

    if (asHost) {
      if (!passwordsMatch(password, config.hostPassword)) {
        return res.status(401).json({ error: "Contraseña de host incorrecta" });
      }
      const { payload, token } = createSession({
        role: "host",
        name: name || "Host",
        secret: config.sessionSecret,
      });
      res.setHeader("Set-Cookie", cookieHeader(token, { secure: config.secureCookies }));
      return res.json({ ok: true, role: payload.role, name: payload.name, redirect: "/host.html" });
    }

    if (!passwordsMatch(password, config.appPassword)) {
      return res.status(401).json({ error: "Contraseña incorrecta" });
    }
    if (!name) return res.status(400).json({ error: "Poné tu nombre para votar" });
    const taken = [...participants.values()].some(
      (p) => p.connected && p.name.toLowerCase() === name.toLowerCase()
    );
    if (taken) {
      return res.status(409).json({ error: "Ese nombre ya está en uso" });
    }
    const { payload, token } = createSession({
      role: "participant",
      name,
      secret: config.sessionSecret,
    });
    participants.set(payload.id, {
      id: payload.id,
      name: payload.name,
      connected: false,
    });
    res.setHeader("Set-Cookie", cookieHeader(token, { secure: config.secureCookies }));
    return res.json({ ok: true, role: payload.role, name: payload.name, redirect: "/votar.html" });
  });

  app.post("/api/logout", (req, res) => {
    const session = readSession(req, config.sessionSecret);
    if (session?.role === "participant") participants.delete(session.id);
    res.setHeader("Set-Cookie", clearCookieHeader({ secure: config.secureCookies }));
    onChange();
    res.json({ ok: true });
  });

  app.get("/api/me", requireSession, (req, res) => {
    res.json({
      id: req.session.id,
      role: req.session.role,
      name: req.session.name,
    });
  });

  app.get("/api/state", requireSession, (req, res) => {
    res.json(buildState(req.session));
  });

  app.post("/api/memes", requireSession, requireHost, (req, res) => {
    upload.array("files", 120)(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message });
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ error: "No llegaron archivos" });
      const added = [];
      try {
        for (const file of files) {
          const id = crypto.randomUUID();
          const key = await storage.save({
            id,
            buffer: file.buffer,
            originalName: file.originalname,
            mime: file.mimetype,
          });
          tournament.addMeme({
            id,
            name: file.originalname,
            mime: file.mimetype,
            key,
            size: file.size,
          });
          added.push(tournament.memePublic(id));
        }
        await persist();
        onChange();
        res.json({ ok: true, added, memeCount: tournament.memes.size });
      } catch (e) {
        res.status(400).json({ error: e.message || "No se pudieron subir" });
      }
    });
  });

  app.delete("/api/memes/:id", requireSession, requireHost, async (req, res) => {
    try {
      const meme = tournament.memes.get(req.params.id);
      if (!meme) return res.status(404).json({ error: "No está ese meme" });
      tournament.removeMeme(req.params.id);
      await storage.remove(meme.key);
      await persist();
      onChange();
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/lobby", requireSession, requireHost, async (req, res) => {
    try {
      tournament.openLobby();
      await persist();
      onChange();
      res.json({ ok: true, state: buildState(req.session) });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/duration", requireSession, requireHost, async (req, res) => {
    try {
      tournament.setDuration(req.body?.seconds);
      if (tournament.status === "match") armMatchTimer();
      await persist();
      onChange();
      res.json({ ok: true, matchDurationSec: tournament.matchDurationSec });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/start", requireSession, requireHost, async (req, res) => {
    try {
      tournament.start();
      armMatchTimer();
      await persist();
      onChange();
      res.json({ ok: true, state: buildState(req.session) });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/next", requireSession, requireHost, async (req, res) => {
    try {
      if (tournament.status === "tie") {
        return res.status(409).json({ error: "Hay empate: elegí 1 o 2" });
      }
      if (tournament.status === "reveal") {
        clearRevealTimer();
        tournament.continueAfterReveal();
      } else {
        tournament.resolveByVotes();
      }
      armAfterResolve();
      await persist();
      onChange();
      res.json({ ok: true, state: buildState(req.session) });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/resolve-tie", requireSession, requireHost, async (req, res) => {
    try {
      const pick = Number(req.body?.pick);
      tournament.resolveByHost(pick);
      armAfterResolve();
      await persist();
      onChange();
      res.json({ ok: true, state: buildState(req.session) });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/reset", requireSession, requireHost, async (req, res) => {
    try {
      const keepMemes = tournament.memes;
      tournament.reset();
      for (const meme of keepMemes.values()) tournament.addMeme(meme);
      clearMatchTimer();
      clearRevealTimer();
      await persist();
      onChange();
      res.json({ ok: true, state: buildState(req.session) });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/vote", requireSession, (req, res) => {
    if (req.session.role !== "participant") {
      return res.status(403).json({ error: "El host no vota desde acá" });
    }
    const pick = Number(req.body?.pick);
    const startedAt = req.body?.startedAt;
    const result = tournament.vote(req.session.id, pick, startedAt);
    if (!result.ok) {
      return res.status(400).json({ error: "No se pudo votar", reason: result.reason });
    }
    persist();
    onChange();
    maybeAdvanceAllVoted();
    res.json({ ok: true, state: buildState(req.session) });
  });

  app.get("/media/:id", requireSession, async (req, res) => {
    if (req.session.role !== "host") return res.status(403).end();
    const meme = tournament.memes.get(req.params.id);
    if (!meme || !meme.key) return res.status(404).end();
    const key = meme.key;
    try {
      let size = Number(meme.size);
      if (!Number.isFinite(size) || size <= 0) {
        const info = await storage.stat(key);
        size = Number(info.size);
      }
      res.setHeader("Content-Type", meme.mime || "application/octet-stream");
      res.setHeader("Cache-Control", "private, max-age=60");
      res.setHeader("Accept-Ranges", "bytes");
      if (size && req.headers.range) {
        const range = parseRange(req.headers.range, size);
        if (!range) return res.status(416).end();
        const opened = await storage.open({ key, start: range.start, end: range.end });
        res.status(206);
        res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
        res.setHeader("Content-Length", range.end - range.start + 1);
        pipeMediaStream(opened.stream, req, res);
        return;
      }
      const opened = await storage.open({ key });
      if (size) res.setHeader("Content-Length", size);
      pipeMediaStream(opened.stream, req, res);
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      if (isNotFoundError(err)) return res.status(404).end();
      if (isTimeoutError(err)) return res.status(504).end();
      return res.status(502).end();
    }
  });

  app.use((err, _req, res, _next) => {
    res.status(400).json({ error: err.message || "Error" });
  });

  return {
    app,
    tournament,
    participants,
    buildState,
    connectedVoters,
    maybeAdvanceAllVoted,
    armMatchTimer,
    armRevealTimer,
    armAfterResolve,
    clearMatchTimer,
    clearRevealTimer,
    clearDisconnectTimers,
    noteParticipantConnected,
    noteParticipantDisconnected,
    tallyVotes,
  };
}

module.exports = { createApp, ALLOWED_MIME, parseRange };
