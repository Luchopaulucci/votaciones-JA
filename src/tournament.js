function shuffle(list, rng = Math.random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildRoundPairings(ids, rng = Math.random) {
  const shuffled = shuffle(ids, rng);
  const matches = [];
  let bye = null;
  for (let i = 0; i < shuffled.length; i += 2) {
    if (i + 1 >= shuffled.length) {
      bye = shuffled[i];
      break;
    }
    matches.push({ a: shuffled[i], b: shuffled[i + 1] });
  }
  return { matches, bye };
}

function tallyVotes(votes) {
  const counts = { 1: 0, 2: 0 };
  for (const pick of Object.values(votes || {})) {
    if (pick === 1 || pick === 2) counts[pick] += 1;
  }
  return counts;
}

function decideMatch(counts) {
  if (counts[1] > counts[2]) return 1;
  if (counts[2] > counts[1]) return 2;
  return "tie";
}

class Tournament {
  constructor() {
    this.reset();
  }

  reset() {
    const duration = this.matchDurationSec || 30;
    this.memes = new Map();
    this.status = "setup";
    this.round = 0;
    this.remaining = [];
    this.advancing = [];
    this.matchQueue = [];
    this.currentMatch = null;
    this.winnerId = null;
    this.matchDurationSec = duration;
    this.history = [];
    this.playedInRound = new Set();
    this.lobbyOpen = false;
    this.rng = Math.random;
    this.lastStartedAt = 0;
    this.lastResult = null;
    this.voteLockMs = this.voteLockMs == null ? 800 : this.voteLockMs;
    this.holdReveal = this.holdReveal == null ? true : this.holdReveal;
  }

  setDuration(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n < 5 || n > 600) {
      throw new Error("La duración debe ser entre 5 y 600 segundos");
    }
    this.matchDurationSec = Math.round(n);
    if (this.currentMatch && this.status === "match") {
      this.currentMatch.durationSec = this.matchDurationSec;
      this.currentMatch.endsAt = Date.now() + this.matchDurationSec * 1000;
    }
  }

  addMeme(meme) {
    if (this.status !== "setup" && this.status !== "lobby") {
      throw new Error("No se pueden agregar memes a mitad del torneo");
    }
    this.memes.set(meme.id, { ...meme });
  }

  removeMeme(id) {
    if (this.status !== "setup" && this.status !== "lobby") {
      throw new Error("No se pueden borrar memes a mitad del torneo");
    }
    this.memes.delete(id);
  }

  openLobby() {
    if (this.memes.size < 2) {
      throw new Error("Hace falta al menos 2 memes para abrir la lobby");
    }
    this.lobbyOpen = true;
    if (this.status === "setup") this.status = "lobby";
  }

  start(rng = Math.random) {
    if (this.memes.size < 2) {
      throw new Error("Hace falta al menos 2 memes para iniciar");
    }
    this.lobbyOpen = true;
    this.round = 0;
    this.winnerId = null;
    this.history = [];
    this.rng = rng;
    this.remaining = [...this.memes.keys()];
    this.advancing = [];
    this.matchQueue = [];
    this.currentMatch = null;
    this.beginRound();
  }

  beginRound() {
    this.round += 1;
    this.advancing = [];
    this.playedInRound = new Set();
    this.matchQueue = [];
    this.currentMatch = null;

    if (this.remaining.length <= 1) {
      this.winnerId = this.remaining[0] || null;
      this.status = "finished";
      return;
    }

    const { matches, bye } = buildRoundPairings(this.remaining, this.rng);
    this.matchQueue = matches;
    if (bye) {
      this.advancing.push(bye);
      this.playedInRound.add(bye);
      this.history.push({ type: "bye", round: this.round, memeId: bye });
    }
    this.startNextMatch();
  }

  startNextMatch() {
    if (this.matchQueue.length === 0) {
      this.remaining = [...this.advancing];
      this.beginRound();
      return;
    }

    const pair = this.matchQueue.shift();
    if (this.playedInRound.has(pair.a) || this.playedInRound.has(pair.b)) {
      this.startNextMatch();
      return;
    }
    this.playedInRound.add(pair.a);
    this.playedInRound.add(pair.b);
    let now = Date.now();
    if (now <= this.lastStartedAt) now = this.lastStartedAt + 1;
    this.lastStartedAt = now;
    this.currentMatch = {
      a: pair.a,
      b: pair.b,
      votes: {},
      startedAt: now,
      durationSec: this.matchDurationSec,
      endsAt: now + this.matchDurationSec * 1000,
    };
    this.status = "match";
  }

  vote(participantId, pick, startedAt) {
    if (this.status !== "match" || !this.currentMatch) {
      return { ok: false, reason: "no-match" };
    }
    if (pick !== 1 && pick !== 2) return { ok: false, reason: "invalid" };
    if (startedAt == null || Number(startedAt) !== this.currentMatch.startedAt) {
      return { ok: false, reason: "stale-match" };
    }
    if (this.voteLockMs > 0 && Date.now() < this.currentMatch.startedAt + this.voteLockMs) {
      return { ok: false, reason: "too-soon" };
    }
    if (this.currentMatch.votes[participantId]) {
      return { ok: false, reason: "already" };
    }
    this.currentMatch.votes[participantId] = pick;
    return { ok: true };
  }

  allVoted(participantIds) {
    if (this.status !== "match" || !this.currentMatch) return false;
    if (!participantIds.length) return false;
    return participantIds.every((id) => this.currentMatch.votes[id]);
  }

  resolveByVotes() {
    if (!this.currentMatch || (this.status !== "match" && this.status !== "tie")) {
      throw new Error("No hay enfrentamiento para resolver");
    }
    const counts = tallyVotes(this.currentMatch.votes);
    const result = decideMatch(counts);
    if (result === "tie") {
      this.status = "tie";
      return { tie: true, counts };
    }
    this.completeMatch(result, false);
    return { tie: false, winner: result, counts };
  }

  resolveByHost(pick) {
    if (this.status !== "tie") {
      throw new Error("El host solo desempata cuando hay empate");
    }
    if (pick !== 1 && pick !== 2) {
      throw new Error("Elegí 1 o 2");
    }
    const counts = tallyVotes(this.currentMatch.votes);
    this.completeMatch(pick, true);
    return { tie: false, winner: pick, counts, byHost: true };
  }

  completeMatch(pick, byHost) {
    const winnerId = pick === 1 ? this.currentMatch.a : this.currentMatch.b;
    const loserId = pick === 1 ? this.currentMatch.b : this.currentMatch.a;
    this.advancing.push(winnerId);
    const counts = tallyVotes(this.currentMatch.votes);
    this.lastResult = {
      round: this.round,
      a: this.currentMatch.a,
      b: this.currentMatch.b,
      winnerId,
      loserId,
      winnerPick: pick,
      counts,
      byHost: Boolean(byHost),
    };
    this.history.push({
      type: "match",
      round: this.round,
      a: this.currentMatch.a,
      b: this.currentMatch.b,
      winnerId,
      loserId,
      votes: { ...this.currentMatch.votes },
      byHost: Boolean(byHost),
    });
    this.currentMatch = null;
    if (this.holdReveal) {
      this.status = "reveal";
      return;
    }
    this.startNextMatch();
  }

  continueAfterReveal() {
    if (this.status !== "reveal") return false;
    this.startNextMatch();
    return true;
  }

  memePublic(id) {
    const m = this.memes.get(id);
    if (!m) return null;
    return {
      id: m.id,
      name: m.name,
      mime: m.mime,
      size: m.size,
      kind: (m.mime || "").startsWith("video/") ? "video" : "image",
      url: `/media/${m.id}`,
    };
  }

  publicState() {
    const match = this.currentMatch;
    return {
      status: this.status,
      lobbyOpen: this.lobbyOpen,
      round: this.round,
      matchDurationSec: this.matchDurationSec,
      memeCount: this.memes.size,
      remainingCount: this.remaining.length,
      advancingCount: this.advancing.length,
      queueCount: this.matchQueue.length,
      playedInRound: [...this.playedInRound],
      currentMatch: match
        ? {
            a: this.memePublic(match.a),
            b: this.memePublic(match.b),
            counts: tallyVotes(match.votes),
            voteCount: Object.keys(match.votes).length,
            voters: Object.keys(match.votes),
            startedAt: match.startedAt,
            endsAt: match.endsAt,
            durationSec: match.durationSec,
          }
        : null,
      winner: this.winnerId ? this.memePublic(this.winnerId) : null,
      lastResult: this.lastResult
        ? {
            round: this.lastResult.round,
            winnerPick: this.lastResult.winnerPick,
            counts: this.lastResult.counts,
            byHost: this.lastResult.byHost,
            a: this.memePublic(this.lastResult.a),
            b: this.memePublic(this.lastResult.b),
            winner: this.memePublic(this.lastResult.winnerId),
          }
        : null,
      lastBye: (() => {
        const bye = [...this.history]
          .reverse()
          .find((h) => h.type === "bye" && h.round === this.round);
        return bye ? this.memePublic(bye.memeId) : null;
      })(),
      memes: [...this.memes.values()].map((m) => this.memePublic(m.id)),
    };
  }

  serialize() {
    return {
      memes: [...this.memes.values()],
      status: this.status,
      lobbyOpen: this.lobbyOpen,
      round: this.round,
      remaining: this.remaining,
      advancing: this.advancing,
      matchQueue: this.matchQueue,
      currentMatch: this.currentMatch,
      winnerId: this.winnerId,
      matchDurationSec: this.matchDurationSec,
      history: this.history,
      playedInRound: [...this.playedInRound],
      lastStartedAt: this.lastStartedAt,
      lastResult: this.lastResult,
    };
  }

  static fromSerialized(data) {
    const t = new Tournament();
    if (!data) return t;
    t.memes = new Map((data.memes || []).map((m) => [m.id, m]));
    t.status = data.status || "setup";
    t.lobbyOpen = Boolean(data.lobbyOpen);
    t.round = data.round || 0;
    t.remaining = data.remaining || [];
    t.advancing = data.advancing || [];
    t.matchQueue = data.matchQueue || [];
    t.currentMatch = data.currentMatch || null;
    t.winnerId = data.winnerId || null;
    t.matchDurationSec = data.matchDurationSec || 30;
    t.history = data.history || [];
    t.playedInRound = new Set(data.playedInRound || []);
    t.lastStartedAt = data.lastStartedAt || (t.currentMatch ? t.currentMatch.startedAt : 0);
    t.lastResult = data.lastResult || null;
    return t;
  }
}

module.exports = {
  shuffle,
  buildRoundPairings,
  tallyVotes,
  decideMatch,
  Tournament,
};
