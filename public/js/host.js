const drop = document.getElementById("drop");
const filesInput = document.getElementById("files");
const grid = document.getElementById("grid");
const people = document.getElementById("people");
const statusEl = document.getElementById("status");
const err = document.getElementById("err");
const seconds = document.getElementById("seconds");

document.getElementById("logout").onclick = logout;
drop.onclick = () => filesInput.click();
drop.addEventListener("dragover", (e) => {
  e.preventDefault();
  drop.classList.add("over");
});
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("over");
  upload(e.dataTransfer.files);
});
filesInput.onchange = () => upload(filesInput.files);

document.getElementById("saveTime").onclick = async () => {
  try {
    const data = await api("/api/duration", { method: "POST", body: { seconds: Number(seconds.value) } });
    statusEl.textContent = `Tiempo guardado: ${data.matchDurationSec} segundos`;
  } catch (e) {
    err.textContent = e.message;
  }
};
document.getElementById("lobby").onclick = async () => {
  try {
    await api("/api/lobby", { method: "POST", body: {} });
    location.href = "/lobby";
  } catch (e) {
    err.textContent = e.message;
  }
};
document.getElementById("start").onclick = async () => {
  try {
    await api("/api/start", { method: "POST", body: {} });
    location.href = "/lobby";
  } catch (e) {
    err.textContent = e.message;
  }
};
document.getElementById("reset").onclick = async () => {
  if (!confirm("¿Reiniciar el torneo? Se quedan los memes.")) return;
  try {
    await api("/api/reset", { method: "POST", body: {} });
  } catch (e) {
    err.textContent = e.message;
  }
};

async function upload(list) {
  if (!list || !list.length) return;
  err.textContent = "";
  drop.textContent = `Subiendo ${list.length} archivo(s)…`;
  const form = new FormData();
  for (const f of list) form.append("files", f, f.name);
  try {
    const data = await api("/api/memes", { method: "POST", body: form });
    drop.textContent = `Listo: +${data.added.length}. Total ${data.memeCount}.`;
    render(await api("/api/state"));
  } catch (e) {
    err.textContent = e.message;
    drop.textContent = "Arrastrá imágenes o videos, o tocá para elegir varios a la vez.";
  }
  filesInput.value = "";
}

function render(state) {
  seconds.value = state.matchDurationSec;
  statusEl.textContent = `Estado: ${label(state.status)} · ${state.memeCount} memes · ronda ${state.round || "—"}`;
  people.innerHTML = "";
  if (!state.participants.length) {
    people.innerHTML = '<span class="chip">Nadie conectado todavía</span>';
  }
  for (const p of state.participants) {
    const chip = document.createElement("span");
    chip.className = `chip ${p.connected ? "on" : ""} ${p.voted ? "voted" : ""}`;
    chip.textContent = `${p.name}${p.voted ? " · votó" : ""}`;
    people.appendChild(chip);
  }
  grid.innerHTML = "";
  for (const meme of state.memes) {
    const card = document.createElement("div");
    card.className = "thumb";
    const media = mediaNode(meme, { controls: false, muted: true });
    card.appendChild(media);
    const cap = document.createElement("div");
    cap.className = "cap";
    cap.textContent = meme.name;
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "×";
    del.title = "Borrar";
    del.onclick = async (e) => {
      e.stopPropagation();
      try {
        await api(`/api/memes/${meme.id}`, { method: "DELETE" });
      } catch (ex) {
        err.textContent = ex.message;
      }
    };
    card.appendChild(cap);
    card.appendChild(del);
    grid.appendChild(card);
  }
}

function label(status) {
  return {
    setup: "cargando memes",
    lobby: "lobby abierta",
    match: "enfrentamiento",
    reveal: "mostrando quién pasó",
    tie: "empate, decide el host",
    finished: "hay ganador",
  }[status] || status;
}

connectRealtime(render);
api("/api/state").then(render).catch((e) => (err.textContent = e.message));
