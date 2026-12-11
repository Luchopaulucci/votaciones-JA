const hello = document.getElementById("hello");
const sub = document.getElementById("sub");
const body = document.getElementById("body");
const status = document.getElementById("status");
document.getElementById("logout").onclick = logout;

let lastKey = "";
let matchStartedAt = null;
let voting = false;

function render(state) {
  hello.textContent = `Hola, ${state.me?.name || ""}`;
  if (state.status === "finished" && state.winner) {
    lastKey = "win";
    sub.textContent = "Hay ganador";
    body.innerHTML = `<div class="winner"><div class="media" id="win"></div><h2>Ganó ${escapeHtml(state.winner.name)}</h2></div>`;
    fill(document.getElementById("win"), mediaNode(state.winner, { controls: true, muted: false }));
    status.textContent = "";
    return;
  }
  if (state.status !== "match" && state.status !== "tie") {
    lastKey = "wait";
    sub.textContent = "Esperá a que arranque el enfrentamiento";
    body.innerHTML = `<div class="wait"><h2>Estás adentro</h2><p>Cuando el host lance el match van a aparecer dos botones enormes: 1 y 2.</p></div>`;
    status.textContent = `${state.participants.filter((p) => p.connected).length} conectados · ${state.memeCount} memes`;
    return;
  }

  const match = state.currentMatch;
  const key = `${match.a.id}-${match.b.id}-${match.startedAt}`;
  sub.textContent = state.status === "tie" ? "Empate: espera al host" : `Ronda ${state.round} · ${remainingLabel(match.endsAt)}`;
  if (key !== lastKey) {
    lastKey = key;
    matchStartedAt = match.startedAt;
    voting = false;
    body.innerHTML = `
      <div class="choices">
        <button class="choice one" id="b1" type="button">
          <div class="media" id="m1"></div>
          <div class="num">1</div>
        </button>
        <button class="choice two" id="b2" type="button">
          <div class="media" id="m2"></div>
          <div class="num">2</div>
        </button>
      </div>
    `;
    fill(document.getElementById("m1"), mediaNode(match.a, { controls: false, muted: true }));
    fill(document.getElementById("m2"), mediaNode(match.b, { controls: false, muted: true }));
    document.getElementById("b1").onclick = () => vote(1);
    document.getElementById("b2").onclick = () => vote(2);
  }
  const voted = state.myVote;
  for (const [id, pick] of [["b1", 1], ["b2", 2]]) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.disabled = Boolean(voted) || state.status === "tie" || voting;
    btn.classList.toggle("picked", voted === pick);
  }
  if (state.status === "tie") {
    status.textContent = "Empate: el host decide quién pasa";
  } else if (voted) {
    status.textContent = `Votaste ${voted}. ${match.voteCount} voto(s) en total.`;
  } else {
    status.textContent = `${match.voteCount} voto(s) · tocá 1 o 2`;
  }
}

async function vote(pick) {
  if (voting || matchStartedAt == null) return;
  voting = true;
  const startedAt = matchStartedAt;
  for (const id of ["b1", "b2"]) {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = true;
  }
  try {
    await api("/api/vote", { method: "POST", body: { pick, startedAt } });
  } catch (e) {
    voting = false;
    status.textContent = e.message;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

connectRealtime(render);
api("/api/state").then(render).catch(() => (location.href = "/"));
setInterval(() => {
  const span = document.getElementById("sub");
  if (!span || !lastKey.includes("-")) return;
  api("/api/state").then((s) => {
    if (s.currentMatch) span.textContent = s.status === "tie" ? "Empate: espera al host" : `Ronda ${s.round} · ${remainingLabel(s.currentMatch.endsAt)}`;
  }).catch(() => {});
}, 500);
