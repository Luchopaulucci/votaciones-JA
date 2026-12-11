const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  buildRoundPairings,
  tallyVotes,
  decideMatch,
  Tournament,
} = require("../src/tournament");

/** Fisher-Yates identity shuffle: rng always yields ~1 so j === i. */
const noShuffle = () => 0.999;

describe("buildRoundPairings", () => {
  it("arma pares y deja bye si hay cantidad impar", () => {
    const { matches, bye } = buildRoundPairings(["a", "b", "c", "d", "e"], noShuffle);
    assert.deepEqual(matches, [
      { a: "a", b: "b" },
      { a: "c", b: "d" },
    ]);
    assert.equal(bye, "e");
  });

  it("no deja bye si la cantidad es par", () => {
    const { matches, bye } = buildRoundPairings(["a", "b", "c", "d"], noShuffle);
    assert.equal(matches.length, 2);
    assert.equal(bye, null);
  });

  it("un solo meme pasa directo", () => {
    const { matches, bye } = buildRoundPairings(["solo"], noShuffle);
    assert.deepEqual(matches, []);
    assert.equal(bye, "solo");
  });
});

describe("tallyVotes / decideMatch", () => {
  it("suma votos y elige al que tiene más", () => {
    const counts = tallyVotes({ p1: 1, p2: 1, p3: 2 });
    assert.deepEqual(counts, { 1: 2, 2: 1 });
    assert.equal(decideMatch(counts), 1);
  });

  it("detecta empate, incluso 0-0", () => {
    assert.equal(decideMatch({ 1: 2, 2: 2 }), "tie");
    assert.equal(decideMatch({ 1: 0, 2: 0 }), "tie");
  });
});

describe("Tournament", () => {
  function seeded() {
    const t = new Tournament();
    for (const id of ["m1", "m2", "m3", "m4", "m5"]) {
      t.addMeme({ id, name: id, mime: "image/png", key: id, size: 10 });
    }
    t.setDuration(15);
    t.voteLockMs = 0;
    t.holdReveal = false;
    t.start(noShuffle);
    return t;
  }

  function cast(t, who, pick) {
    return t.vote(who, pick, t.currentMatch && t.currentMatch.startedAt);
  }

  it("no permite iniciar con menos de 2 memes", () => {
    const t = new Tournament();
    t.addMeme({ id: "x", name: "x", mime: "image/png", key: "x", size: 1 });
    assert.throws(() => t.start(noShuffle), /al menos 2/);
  });

  it("en ronda impar el impar pasa de bye y no se reusa en esa ronda", () => {
    const t = seeded();
    assert.equal(t.status, "match");
    assert.equal(t.round, 1);
    assert.equal(t.currentMatch.a, "m1");
    assert.equal(t.currentMatch.b, "m2");
    assert.ok(t.advancing.includes("m5"));
    assert.ok(t.playedInRound.has("m1"));
    assert.ok(t.playedInRound.has("m2"));
    assert.ok(t.playedInRound.has("m5"));
    assert.equal(t.matchQueue.length, 1);
  });

  it("avanza cuando votaron todos y no empata", () => {
    const t = seeded();
    cast(t, "ana", 1);
    cast(t, "bob", 1);
    assert.equal(t.allVoted(["ana", "bob"]), true);
    const result = t.resolveByVotes();
    assert.equal(result.tie, false);
    assert.equal(result.winner, 1);
    assert.ok(t.advancing.includes("m1"));
    assert.equal(t.currentMatch.a, "m3");
    assert.equal(t.currentMatch.b, "m4");
  });

  it("en empate espera al host y el host decide 1 o 2", () => {
    const t = seeded();
    cast(t, "ana", 1);
    cast(t, "bob", 2);
    const result = t.resolveByVotes();
    assert.equal(result.tie, true);
    assert.equal(t.status, "tie");
    t.resolveByHost(2);
    assert.ok(t.advancing.includes("m2"));
    assert.ok(!t.advancing.includes("m1"));
    assert.equal(t.status, "match");
    assert.equal(t.currentMatch.a, "m3");
  });

  it("no deja votar dos veces ni votar fuera de un match", () => {
    const t = seeded();
    assert.equal(cast(t, "ana", 1).ok, true);
    assert.equal(cast(t, "ana", 2).ok, false);
    const t2 = new Tournament();
    assert.equal(t2.vote("ana", 1).ok, false);
  });

  it("llega a un ganador con bye y desempate del host", () => {
    const t = seeded();
    // m1 vs m2: m1 gana
    cast(t, "ana", 1);
    t.resolveByVotes();
    // m3 vs m4: empate, host elige 2 (m4)
    cast(t, "ana", 1);
    cast(t, "bob", 2);
    t.resolveByVotes();
    t.resolveByHost(2);
    // ronda 2: advancing = [m5, m1, m4] (bye + winners), identity order
    assert.equal(t.round, 2);
    assert.equal(t.currentMatch.a, "m5");
    assert.equal(t.currentMatch.b, "m1");
    assert.ok(t.advancing.includes("m4"));
    cast(t, "ana", 2);
    t.resolveByVotes();
    // final: m4 vs m1
    assert.equal(t.round, 3);
    assert.equal(t.currentMatch.a, "m4");
    assert.equal(t.currentMatch.b, "m1");
    cast(t, "ana", 1);
    t.resolveByVotes();
    assert.equal(t.status, "finished");
    assert.equal(t.winnerId, "m4");
  });

  it("se queda en el ganador del enfrentamiento hasta continuar", () => {
    const t = new Tournament();
    t.voteLockMs = 0;
    t.holdReveal = true;
    t.addMeme({ id: "m1", name: "Uno", mime: "image/png", key: "m1", size: 1 });
    t.addMeme({ id: "m2", name: "Dos", mime: "image/png", key: "m2", size: 1 });
    t.start(noShuffle);
    t.vote("ana", 2, t.currentMatch.startedAt);
    t.resolveByVotes();
    assert.equal(t.status, "reveal");
    assert.equal(t.lastResult.winnerPick, 2);
    assert.equal(t.lastResult.winnerId, "m2");
    assert.equal(t.currentMatch, null);
    assert.equal(t.continueAfterReveal(), true);
    assert.equal(t.status, "finished");
    assert.equal(t.winnerId, "m2");
  });

  it("rechaza votos en los primeros 800 ms del match", () => {
    const t = new Tournament();
    t.voteLockMs = 800;
    t.addMeme({ id: "m1", name: "m1", mime: "image/png", key: "m1", size: 1 });
    t.addMeme({ id: "m2", name: "m2", mime: "image/png", key: "m2", size: 1 });
    t.start(noShuffle);
    const r = t.vote("ana", 1, t.currentMatch.startedAt);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "too-soon");
    assert.equal(Object.keys(t.currentMatch.votes).length, 0);
  });

  it("rechaza un voto con el startedAt del match anterior", () => {
    const t = seeded();
    const first = t.currentMatch.startedAt;
    t.vote("ana", 1, first);
    t.vote("bob", 1, first);
    t.resolveByVotes();
    assert.equal(t.status, "match");
    assert.notEqual(t.currentMatch.startedAt, first);
    const stale = t.vote("ana", 1, first);
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "stale-match");
    assert.equal(Object.keys(t.currentMatch.votes).length, 0);
    assert.equal(t.vote("ana", 1).ok, false);
  });

  it("reset conserva la duración configurada", () => {
    const t = new Tournament();
    t.setDuration(20);
    t.addMeme({ id: "a", name: "a", mime: "image/png", key: "a", size: 1 });
    t.reset();
    assert.equal(t.matchDurationSec, 20);
    assert.equal(t.memes.size, 0);
  });

  it("Siguiente resuelve el match actual por votos (o empate)", () => {
    const t = seeded();
    cast(t, "ana", 2);
    const result = t.resolveByVotes();
    assert.equal(result.tie, false);
    assert.equal(result.winner, 2);
  });
});
