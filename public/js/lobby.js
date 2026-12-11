const stage = document.getElementById("stage");
let lastMatchKey = "";
let timerId = 0;
let current = null;

function isHost(state) {
  return state.me && state.me.role === "host";
}

function render(state) {
  current = state;
  if (state.status === "finished" && state.winner) {
    clearInterval(timerId);
    stage.innerHTML = `
      <div class="hud"><div class="brand"><strong>Ganador del torneo</strong><span>Sábado 12/12/2026</span></div></div>
      <div class="winner">
        <div class="media" id="win-media"></div>
        <h1>🏆 ${escapeHtml(state.winner.name)}</h1>
        <p>Quedó un solo meme en pie.</p>
      </div>
      ${hostControls(state)}
    `;
    fill(document.getElementById("win-media"), mediaNode(state.winner, { controls: true, muted: false }));
    bindHost(state);
    return;
  }

  if (state.status === "reveal" && state.lastResult) {
    const result = state.lastResult;
    const key = `reveal-${result.round}-${result.a.id}-${result.b.id}`;
    if (key !== lastMatchKey || stage.dataset.mode !== "reveal") {
    const score = `${result.counts[1]} a ${result.counts[2]}`;
    stage.dataset.mode = "reveal";
    lastMatchKey = key;
    stage.innerHTML = `
      <div class="hud">
        <div class="brand">
          <strong>Pasó el ${result.winnerPick}</strong>
          <span>Ronda ${result.round} · ${score}${result.byHost ? " · lo eligió el host" : ""}</span>
        </div>
      </div>
      <div class="vs">
        <div class="slot ${result.winnerPick === 1 ? "passes" : "out"}">
          <div class="media" id="media-a"></div>
          <div class="meta"><span class="badge">1</span><span class="count">${result.winnerPick === 1 ? "Pasa" : "Queda afuera"}</span></div>
        </div>
        <div class="center-mark">VS</div>
        <div class="slot ${result.winnerPick === 2 ? "passes" : "out"}">
          <div class="media" id="media-b"></div>
          <div class="meta"><span class="badge" style="background:var(--cyan);color:#041316">2</span><span class="count">${result.winnerPick === 2 ? "Pasa" : "Queda afuera"}</span></div>
        </div>
      </div>
      ${hostControls(state)}
    `;
    fill(document.getElementById("media-a"), mediaNode(result.a, { controls: true, muted: false }));
    fill(document.getElementById("media-b"), mediaNode(result.b, { controls: true, muted: false }));
    bindHost(state);
    }
    return;
  }

  if (state.status === "match" || state.status === "tie") {
    const match = state.currentMatch;
    const key = match ? `${match.a.id}-${match.b.id}-${match.startedAt}` : "";
    const rebuild = key !== lastMatchKey || stage.dataset.mode !== state.status;
    lastMatchKey = key;
    stage.dataset.mode = state.status;
    if (rebuild) {
      stage.innerHTML = `
        <div class="hud">
          <div class="brand">
            <strong>Ronda ${state.round}</strong>
            <span>${state.voterCount} votando · ${match.voteCount} votos</span>
          </div>
          <div class="timer" id="timer">--:--</div>
        </div>
        ${state.lastBye ? `<div class="tie-banner">Pasa directo (bye): ${escapeHtml(state.lastBye.name)}</div>` : ""}
        ${state.status === "tie" ? `<div class="tie-banner">Empate. El host elige quién pasa.</div>` : ""}
        <div class="vs">
          <div class="slot">
            <div class="media" id="media-a"></div>
            <div class="meta"><span class="badge">1</span><span class="count" id="c1">0</span></div>
          </div>
          <div class="center-mark">VS</div>
          <div class="slot">
            <div class="media" id="media-b"></div>
            <div class="meta"><span class="badge" style="background:var(--cyan);color:#041316">2</span><span class="count" id="c2">0</span></div>
          </div>
        </div>
        ${hostControls(state)}
      `;
      fill(document.getElementById("media-a"), mediaNode(match.a, { controls: true, muted: false }));
      fill(document.getElementById("media-b"), mediaNode(match.b, { controls: true, muted: false }));
      bindHost(state);
    }
    document.getElementById("c1").textContent = match.counts[1];
    document.getElementById("c2").textContent = match.counts[2];
    const hud = stage.querySelector(".brand span");
    if (hud) hud.textContent = `${state.voterCount} votando · ${match.voteCount} votos`;
    tick();
    return;
  }

  lastMatchKey = "";
  const join = `${location.origin}/`;
  stage.innerHTML = `
    <div class="hud">
      <div class="brand"><strong>Lobby del torneo</strong><span>${state.memeCount} memes listos</span></div>
      <a class="btn ghost" href="/host">Volver al panel</a>
    </div>
    <div class="wait">
      <h1>Entrá desde el celu</h1>
      <p>Misma contraseña, tu nombre, y listo para votar 1 o 2.</p>
      <code>${escapeHtml(join)}</code>
      <div class="people" id="people" style="justify-content:center;margin-top:24px"></div>
    </div>
    ${hostControls(state)}
  `;
  const people = document.getElementById("people");
  for (const p of state.participants) {
    const chip = document.createElement("span");
    chip.className = `chip ${p.connected ? "on" : ""}`;
    chip.textContent = p.name;
    people.appendChild(chip);
  }
  bindHost(state);
}

function hostControls(state) {
  if (!isHost(state)) return "";
  if (state.status === "tie") {
    return `<div class="hostbar">
      <button class="btn primary" data-act="pick" data-pick="1">Pasa el 1</button>
      <button class="btn cyan" data-act="pick" data-pick="2">Pasa el 2</button>
    </div>`;
  }
  if (state.status === "match" || state.status === "reveal") {
    return `<div class="hostbar"><button class="btn gold" data-act="next">Siguiente</button></div>`;
  }
  if (state.status === "finished") {
    return `<div class="hostbar"><button class="btn ghost" data-act="reset">Reiniciar torneo</button></div>`;
  }
  return `<div class="hostbar">
    <button class="btn cyan" data-act="lobby">Crear / mostrar lobby</button>
    <button class="btn primary" data-act="start">Iniciar torneo</button>
  </div>`;
}

function bindHost(state) {
  if (!isHost(state)) return;
  stage.querySelectorAll("[data-act]").forEach((btn) => {
    btn.onclick = async () => {
      try {
        const act = btn.dataset.act;
        if (act === "next") await api("/api/next", { method: "POST", body: {} });
        if (act === "start") await api("/api/start", { method: "POST", body: {} });
        if (act === "lobby") await api("/api/lobby", { method: "POST", body: {} });
        if (act === "reset") await api("/api/reset", { method: "POST", body: {} });
        if (act === "pick") await api("/api/resolve-tie", { method: "POST", body: { pick: Number(btn.dataset.pick) } });
      } catch (e) {
        alert(e.message);
      }
    };
  });
}

function tick() {
  const el = document.getElementById("timer");
  if (!el || !current?.currentMatch) return;
  el.textContent = remainingLabel(current.currentMatch.endsAt);
  if (current.status === "tie") el.textContent = "EMPATE";
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

clearInterval(timerId);
timerId = setInterval(tick, 200);
connectRealtime(render);
api("/api/state").then(render).catch(() => (location.href = "/"));
