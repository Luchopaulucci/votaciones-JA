async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const isForm = opts.body instanceof FormData;
  if (!isForm && opts.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, {
    credentials: "same-origin",
    ...opts,
    headers,
    body: isForm || typeof opts.body === "string" ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && !opts.allow401) {
    location.href = "/";
    throw new Error("Sesión vencida");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Error");
  return data;
}

function connectRealtime(onState) {
  let ws;
  let closed = false;
  function open() {
    if (closed) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "state") onState(msg.payload);
    };
    ws.onclose = () => {
      if (!closed) setTimeout(open, 800);
    };
  }
  open();
  setInterval(() => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "ping" }));
  }, 20000);
  return {
    send(obj) {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
    },
    close() {
      closed = true;
      if (ws) ws.close();
    },
  };
}

function mediaNode(meme, { controls = true, muted = true } = {}) {
  if (!meme) {
    const empty = document.createElement("div");
    empty.textContent = "—";
    return empty;
  }
  if (meme.kind === "video") {
    const v = document.createElement("video");
    v.src = meme.url;
    v.playsInline = true;
    v.muted = muted;
    v.loop = true;
    v.autoplay = true;
    v.controls = controls;
    v.setAttribute("playsinline", "");
    return v;
  }
  const img = document.createElement("img");
  img.src = meme.url;
  img.alt = meme.name || "meme";
  return img;
}

function fill(el, node) {
  el.innerHTML = "";
  el.appendChild(node);
}

function remainingLabel(endsAt) {
  const ms = Math.max(0, endsAt - Date.now());
  const s = Math.ceil(ms / 1000);
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

async function logout() {
  await api("/api/logout", { method: "POST", body: {} }).catch(() => {});
  location.href = "/";
}
