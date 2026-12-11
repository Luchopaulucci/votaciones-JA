(function (root) {
  const MATCH_LOCK_MS = 800;

  function createVoteGuard({ now = () => Date.now(), lockMs = MATCH_LOCK_MS } = {}) {
    let startedAt = null;
    let shownAt = 0;
    let voting = false;

    function elapsed(at) {
      return (at == null ? now() : at) - shownAt;
    }

    return {
      onMatchShown(matchStartedAt, at) {
        startedAt = matchStartedAt;
        shownAt = at == null ? now() : at;
        voting = false;
      },
      canVote(at) {
        if (voting || startedAt == null) return false;
        return elapsed(at) >= lockMs;
      },
      beginVote(at) {
        if (!this.canVote(at)) return null;
        voting = true;
        return startedAt;
      },
      unlockIfFailed() {
        voting = false;
      },
      get startedAt() {
        return startedAt;
      },
    };
  }

  const api = { createVoteGuard, MATCH_LOCK_MS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.VoteGuard = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
