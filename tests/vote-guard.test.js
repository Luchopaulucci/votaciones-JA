const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createVoteGuard, MATCH_LOCK_MS } = require("../public/js/vote-guard");

describe("vote-guard", () => {
  it("usa un lock de 800 ms", () => {
    assert.equal(MATCH_LOCK_MS, 800);
  });

  for (const gap of [0, 30, 80, 150, 300, 600]) {
    it(`bloquea el doble tap a ${gap} ms del match nuevo`, () => {
      const t0 = 10_000;
      const guard = createVoteGuard({ now: () => t0, lockMs: 800 });
      guard.onMatchShown(111, t0);
      assert.equal(guard.beginVote(t0 + 900), 111);
      const t1 = t0 + 900 + gap;
      guard.onMatchShown(222, t1);
      assert.equal(guard.beginVote(t1 + gap), null);
      assert.equal(guard.canVote(t1 + 600), false);
    });
  }

  for (const gap of [47, 75, 156]) {
    it(`bloquea un toque ${gap} ms después de que vence el tiempo`, () => {
      const shown = 50_000;
      const guard = createVoteGuard({ now: () => shown, lockMs: 800 });
      guard.onMatchShown(333, shown);
      assert.equal(guard.beginVote(shown + gap), null);
      assert.equal(guard.canVote(shown + gap), false);
    });
  }

  it("acepta el voto después de 800 ms visibles", () => {
    const shown = 1_000;
    const guard = createVoteGuard({ lockMs: 800 });
    guard.onMatchShown(444, shown);
    assert.equal(guard.beginVote(shown + 799), null);
    assert.equal(guard.beginVote(shown + 800), 444);
  });
});
