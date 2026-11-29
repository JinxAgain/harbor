const WORKER_VERSION = 14;
const MAX_AVATAR_LENGTH = 600_000;
const RECONNECT_GRACE_MS = 8000;
const CLOCK_WINDOW_BUCKET_MS = 60_000;
const MAX_STATE_AGE_MS = 30_000;

function pushRelayMinWindow(win, value, now) {
  if (!win || now < win.bucketStart || now - win.bucketStart >= CLOCK_WINDOW_BUCKET_MS * 2) {
    return {
      win: { bucketStart: now, currentMin: value, prevMin: value },
      min: value,
    };
  }
  if (now - win.bucketStart >= CLOCK_WINDOW_BUCKET_MS) {
    const next = { bucketStart: now, currentMin: value, prevMin: win.currentMin };
    return { win: next, min: Math.min(next.currentMin, next.prevMin) };
  }
  const currentMin = Math.min(win.currentMin, value);
  const next = { bucketStart: win.bucketStart, currentMin, prevMin: win.prevMin };
  return { win: next, min: Math.min(currentMin, next.prevMin) };
}

function recordPeerRtt(peer, rtt, now) {
  if (typeof rtt !== "number" || !Number.isFinite(rtt) || rtt < 0 || rtt > 10_000) return;
  // Kept in memory (outside peerAttachment) to avoid serializeAttachment churn; rebuilds cleanly on wake.
  const { win, min } = pushRelayMinWindow(peer.rttWindow ?? null, rtt, now);
  peer.rttWindow = win;
  peer.minRtt = min;
  peer.rtt = min;
}

function sanitizeAvatar(v) {
  if (typeof v !== "string") return null;
  if (v.length === 0 || v.length > MAX_AVATAR_LENGTH) return null;
  if (!/^data:image\/(png|webp|jpeg|gif);base64,/i.test(v) && !/^https?:\/\//i.test(v)) return null;
  return v;
}

function sanitizeSource(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out = {};
  if (typeof v.title === "string" && v.title.length > 0) out.title = v.title.slice(0, 200);
  if (typeof v.resolution === "string" && v.resolution.length > 0) out.resolution = v.resolution.slice(0, 16);
  if (typeof v.infoHash === "string" && /^[0-9a-fA-F]{16,64}$/.test(v.infoHash)) out.infoHash = v.infoHash.toLowerCase();
  if (typeof v.sizeBytes === "number" && isFinite(v.sizeBytes) && v.sizeBytes >= 0) out.sizeBytes = v.sizeBytes;
  if (typeof v.durationSec === "number" && isFinite(v.durationSec) && v.durationSec >= 0) out.durationSec = v.durationSec;
  if (typeof v.fileIdx === "number" && isFinite(v.fileIdx) && v.fileIdx >= 0) out.fileIdx = v.fileIdx;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeLocation(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const kind = typeof v.kind === "string" ? v.kind.slice(0, 32) : "";
  if (!kind) return undefined;
  const out = { kind };
  if (typeof v.id === "string" && v.id.length <= 256) out.id = v.id;
  if (typeof v.name === "string" && v.name.length <= 300) out.name = v.name;
  if (typeof v.service === "string" && v.service.length <= 64) out.service = v.service;
  if (typeof v.addonId === "string" && v.addonId.length <= 256) out.addonId = v.addonId;
  if (typeof v.personId === "number" && isFinite(v.personId)) out.personId = v.personId;
  if (typeof v.meta === "object" && v.meta && !Array.isArray(v.meta)) {
    const m = {};
    if (typeof v.meta.id === "string" && v.meta.id.length <= 256) m.id = v.meta.id;
    if (typeof v.meta.type === "string" && v.meta.type.length <= 32) m.type = v.meta.type;
    if (typeof v.meta.name === "string" && v.meta.name.length <= 300) m.name = v.meta.name;
    if (typeof v.meta.poster === "string" && v.meta.poster.length <= 2000) m.poster = v.meta.poster;
    if (typeof v.meta.background === "string" && v.meta.background.length <= 2000) m.background = v.meta.background;
    if (typeof v.meta.logo === "string" && v.meta.logo.length <= 2000) m.logo = v.meta.logo;
    if (typeof v.meta.releaseInfo === "string" && v.meta.releaseInfo.length <= 64) m.releaseInfo = v.meta.releaseInfo;
    out.meta = m;
  }
  if (typeof v.episode === "object" && v.episode && !Array.isArray(v.episode)) {
    const ep = {
      season: typeof v.episode.season === "number" ? v.episode.season : 0,
      episode: typeof v.episode.episode === "number" ? v.episode.episode : 0,
    };
    if (typeof v.episode.name === "string" && v.episode.name.length <= 300) ep.name = v.episode.name;
    out.episode = ep;
  }
  return out;
}

function sanitizeColor(v) {
  if (typeof v !== "string") return null;
  if (!/^#[0-9a-f]{6}$/i.test(v)) return null;
  return v.toLowerCase();
}
const ALLOWED_PATH = /^\/r\/([A-Z0-9]{4,8})$/;
const PROXY_HOSTS = new Set([
  "api.knaben.org",
  "apibay.org",
  "1337x.bz",
  "yts.mx",
  "eztv.re",
  "nyaa.si",
  "bitsearch.to",
  "rutor.info",
  "torrentio.strem.fun",
  "stremio.torbox.app",
  "v3-cinemeta.strem.io",
  "opensubtitles-v3.strem.io",
  "opensubtitles.strem.io",
  "opensubtitles.stremio.homes",
]);
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
const RATE_BUCKET = new Map();

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, version: WORKER_VERSION, hosts: [...PROXY_HOSTS] }), {
        headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
      });
    }
    if (url.pathname === "/proxy") return handleProxy(req, url);
    const m = url.pathname.match(ALLOWED_PATH);
    if (!m) return new Response("not found", { status: 404 });
    if (req.headers.get("upgrade") !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }
    const id = env.ROOM.idFromName(m[1]);
    const stub = env.ROOM.get(id);
    return stub.fetch(req);
  },
};

function checkRate(ip) {
  if (!ip) return true;
  const now = Date.now();
  if (RATE_BUCKET.size > 2000) {
    for (const [k, e] of RATE_BUCKET) {
      if (now - e.windowStart > RATE_WINDOW_MS || RATE_BUCKET.size > 1500) RATE_BUCKET.delete(k);
    }
  }
  const entry = RATE_BUCKET.get(ip);
  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    RATE_BUCKET.set(ip, { count: 1, windowStart: now });
    return true;
  }
  entry.count += 1;
  return entry.count <= RATE_LIMIT;
}

async function handleProxy(req, url) {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type",
      },
    });
  }
  const ip = req.headers.get("cf-connecting-ip");
  if (!checkRate(ip)) {
    return new Response("rate limit exceeded", {
      status: 429,
      headers: { "access-control-allow-origin": "*", "retry-after": "60" },
    });
  }
  const target = url.searchParams.get("u");
  if (!target) return new Response("missing u", { status: 400 });
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return new Response("bad u", { status: 400 });
  }
  if (parsed.protocol !== "https:" || !PROXY_HOSTS.has(parsed.hostname)) {
    return new Response("host not allowed", { status: 403 });
  }
  const init = {
    method: req.method,
    headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      accept: req.headers.get("accept") || "application/json",
    },
  };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = await req.arrayBuffer();
    const ct = req.headers.get("content-type");
    if (ct) init.headers["content-type"] = ct;
  }
  let upstream;
  try {
    upstream = await fetch(parsed.toString(), init);
  } catch {
    return new Response("upstream fetch failed", { status: 502 });
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") || "application/json",
      "access-control-allow-origin": "*",
    },
  });
}

const ROOM_IDLE_MS = 1000 * 60 * 60 * 6;

function peerAttachment(p) {
  return { clientId: p.clientId, name: p.name, joinedAt: p.joinedAt, ready: p.ready, color: p.color };
}

export class Room {
  constructor(state) {
    this.state = state;
    this.peers = new Map();
    this.disconnectTimers = new Map();
    this.syncState = null;
    this.hostClientId = null;
    this.explicitHostClientId = null;
    this.started = false;
    this.lastActivity = Date.now();
    for (const ws of state.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att && att.clientId) this.peers.set(ws, { ...att, avatar: null, location: null, lastStateAt: 0 });
    }
    state.blockConcurrencyWhile(async () => {
      const stored = await state.storage.get(["syncState", "hostClientId", "explicitHostClientId", "started"]);
      this.syncState = stored.get("syncState") ?? null;
      this.hostClientId = stored.get("hostClientId") ?? null;
      this.explicitHostClientId = stored.get("explicitHostClientId") ?? null;
      this.started = stored.get("started") ?? false;
      const peerKeys = Array.from(this.peers.values()).map((p) => `peer:${p.clientId}`);
      if (peerKeys.length > 0) {
        const peerData = await state.storage.get(peerKeys);
        for (const peer of this.peers.values()) {
          const meta = peerData.get(`peer:${peer.clientId}`);
          if (meta) {
            if (meta.avatar) peer.avatar = meta.avatar;
            if (meta.location) peer.location = meta.location;
          }
        }
      }
    });
  }

  saveHost() {
    if (this.hostClientId == null) this.state.storage.delete("hostClientId");
    else this.state.storage.put("hostClientId", this.hostClientId);
  }
  saveExplicitHost() {
    if (this.explicitHostClientId == null) this.state.storage.delete("explicitHostClientId");
    else this.state.storage.put("explicitHostClientId", this.explicitHostClientId);
  }
  saveStarted() {
    this.state.storage.put("started", this.started);
  }
  saveSync() {
    if (this.syncState == null) this.state.storage.delete("syncState");
    else this.state.storage.put("syncState", this.syncState);
  }
  savePeerMeta(peer) {
    if (peer.avatar || peer.location) {
      this.state.storage.put(`peer:${peer.clientId}`, {
        avatar: peer.avatar ?? null,
        location: peer.location ?? null,
      });
    } else {
      this.state.storage.delete(`peer:${peer.clientId}`);
    }
  }

  resetIfEmpty() {
    if (this.peers.size > 0 || this.disconnectTimers.size > 0) return;
    this.started = false;
    this.syncState = null;
    this.hostClientId = null;
    this.explicitHostClientId = null;
    this.saveStarted();
    this.saveSync();
    this.saveHost();
    this.saveExplicitHost();
  }
  attach(ws, peer) {
    try {
      ws.serializeAttachment(peerAttachment(peer));
    } catch {
      /* attachment too large or unsupported */
    }
  }

  async fetch(_req) {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, data) {
    let msg;
    try {
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      msg = JSON.parse(text);
    } catch {
      return;
    }
    this.onMessage(ws, msg);
  }

  webSocketClose(ws) {
    this.onClose(ws);
  }

  webSocketError(ws) {
    this.onClose(ws);
  }

  onMessage(socket, msg) {
    this.lastActivity = Date.now();
    switch (msg.t) {
      case "hello":
        return this.handleHello(socket, msg);
      case "profile":
        return this.handleProfile(socket, msg);
      case "leave":
        return this.handleLeave(socket);
      case "state":
        return this.handleState(socket, msg);
      case "cmd":
        return this.handleCommand(socket, msg);
      case "chat":
        return this.handleChat(socket, msg);
      case "invite":
        return this.handleInvite(socket, msg);
      case "ready":
        return this.handleReady(socket, msg);
      case "host-leaving":
        return this.handleHostLeaving(socket);
      case "claim-host":
        return this.handleClaimHost(socket, msg);
      case "start":
        return this.handleStart(socket);
      case "summon":
        return this.handleSummon(socket, msg);
      case "cursor":
        return this.handleCursor(socket, msg);
      case "draw":
        return this.handleDraw(socket, msg);
      case "presence":
        return this.handlePresence(socket, msg);
      case "ping":
        return this.handlePing(socket, msg);
    }
  }

  handleReady(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    peer.ready = !!msg.ready;
    this.attach(socket, peer);
    this.broadcast({ t: "participant-ready", clientId: peer.clientId, ready: peer.ready });
  }

  handlePing(socket, msg) {
    const peer = this.peers.get(socket);
    const now = Date.now();
    if (peer) recordPeerRtt(peer, msg?.rtt, now);
    this.send(socket, { t: "pong", srvAt: now });
  }

  handleClaimHost(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    if (this.hostClientId === peer.clientId && !msg.fresh) return;

    if (this.hostClientId != null && this.hostClientId !== peer.clientId) {
      const currentHostConnected = Array.from(this.peers.values()).some((p) => p.clientId === this.hostClientId);
      const currentHostPending = this.disconnectTimers.has(this.hostClientId);
      const currentHostActive = currentHostConnected || currentHostPending;
      if (currentHostActive && this.explicitHostClientId !== peer.clientId) {
        this.send(socket, { t: "host", hostClientId: this.hostClientId });
        return;
      }
    }

    this.hostClientId = peer.clientId;
    if (msg.fresh) {
      this.explicitHostClientId = peer.clientId;
      this.saveExplicitHost();
    }
    this.saveHost();
    this.broadcast({ t: "host", hostClientId: this.hostClientId });
    if (msg.fresh) {
      this.started = false;
      this.saveStarted();
      this.syncState = null;
      this.saveSync();
      this.broadcast({ t: "started", started: false });
      for (const [s, p] of this.peers) {
        p.ready = false;
        this.attach(s, p);
        this.broadcast({ t: "participant-ready", clientId: p.clientId, ready: false });
      }
    }
  }

  handleStart(socket) {
    const peer = this.peers.get(socket);
    if (!peer || this.hostClientId !== peer.clientId) return;
    this.started = true;
    this.saveStarted();
    this.broadcast({ t: "started", started: true });
  }

  handleSummon(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer || !msg.target) return;
    const t = msg.target;
    const okMeta = typeof t.mediaId === "string" && t.mediaId.length > 0 && t.mediaId.length <= 256;
    const okView =
      typeof t.view === "string" &&
      ["home", "discover", "anime", "queue", "addons"].includes(t.view);
    if (!okMeta && !okView) return;
    this.broadcast(
      {
        t: "summon",
        from: peer.clientId,
        name: peer.name,
        target: t,
        at: Date.now(),
      },
      socket,
    );
  }

  handleCursor(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    if (typeof msg.x !== "number" || typeof msg.y !== "number") return;
    this.broadcast(
      {
        t: "cursor",
        from: peer.clientId,
        name: peer.name,
        x: msg.x,
        y: msg.y,
        visible: !!msg.visible,
        path: typeof msg.path === "string" ? msg.path : "",
      },
      socket,
    );
  }

  handleDraw(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    const phase =
      msg.phase === "start" || msg.phase === "point" || msg.phase === "end" || msg.phase === "clear"
        ? msg.phase
        : null;
    if (!phase) return;
    const strokeId = typeof msg.strokeId === "string" ? msg.strokeId : "";
    if (phase !== "clear" && (strokeId.length === 0 || strokeId.length > 64)) return;
    this.broadcast(
      {
        t: "draw",
        from: peer.clientId,
        name: peer.name,
        strokeId,
        phase,
        x: typeof msg.x === "number" ? msg.x : undefined,
        y: typeof msg.y === "number" ? msg.y : undefined,
        color: typeof msg.color === "string" ? msg.color.slice(0, 32) : undefined,
        path: typeof msg.path === "string" ? msg.path : "",
      },
      socket,
    );
  }

  handlePresence(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    const cleanLocation = msg && msg.location ? sanitizeLocation(msg.location) : undefined;
    if (cleanLocation) {
      peer.location = cleanLocation;
      this.savePeerMeta(peer);
    }
    this.broadcast(
      {
        t: "presence",
        from: peer.clientId,
        activeAt: Date.now(),
        location: cleanLocation ?? peer.location ?? undefined,
      },
      socket,
    );
  }

  handleHostLeaving(socket) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    if (this.hostClientId !== peer.clientId) return;
    this.broadcast(
      { t: "host-leaving", from: peer.clientId, name: peer.name, at: Date.now() },
      socket,
    );
    this.started = false;
    this.saveStarted();
    this.syncState = null;
    this.saveSync();
    this.broadcast({ t: "started", started: false }, socket);
    for (const [s, p] of this.peers) {
      if (p.ready) {
        p.ready = false;
        this.attach(s, p);
        this.broadcast({ t: "participant-ready", clientId: p.clientId, ready: false });
      }
    }
  }

  reassignHost(excludeClientId) {
    let next = null;
    for (const p of this.peers.values()) {
      if (excludeClientId && p.clientId === excludeClientId) continue;
      if (!next || p.joinedAt < next.joinedAt) next = p;
    }
    this.hostClientId = next ? next.clientId : null;
    this.saveHost();
    this.broadcast({ t: "host", hostClientId: this.hostClientId });
  }

  handleHello(socket, msg) {
    if (!msg.clientId) {
      this.send(socket, { t: "error", code: "missing_client_id", message: "clientId required" });
      try { socket.close(1008, "missing_client_id"); } catch {}
      return;
    }
    const pendingDisconnect = this.disconnectTimers.get(msg.clientId);
    if (pendingDisconnect) {
      clearTimeout(pendingDisconnect.timer);
      this.disconnectTimers.delete(msg.clientId);
    }
    const name = (msg.name || "Guest").toString().slice(0, 32);
    const avatar = sanitizeAvatar(msg.avatar);
    const color = sanitizeColor(msg.color);

    let prevPeer = pendingDisconnect ? pendingDisconnect.peer : null;
    for (const [s, p] of this.peers) {
      if (p.clientId === msg.clientId && s !== socket) {
        prevPeer = p;
        try { s.close(1000, "replaced"); } catch {}
        this.peers.delete(s);
      }
    }

    const peer = {
      clientId: msg.clientId,
      name,
      joinedAt: prevPeer ? prevPeer.joinedAt : Date.now(),
      ready: prevPeer ? prevPeer.ready : false,
      avatar: avatar ?? (prevPeer ? prevPeer.avatar : null),
      color: color ?? (prevPeer ? prevPeer.color : null),
      location: prevPeer ? prevPeer.location : null,
      lastStateAt: 0,
    };
    this.peers.set(socket, peer);
    this.attach(socket, peer);
    this.savePeerMeta(peer);

    const becameHost = !this.hostClientId;
    if (becameHost) {
      this.hostClientId = peer.clientId;
      this.explicitHostClientId = peer.clientId;
      this.saveHost();
      this.saveExplicitHost();
    }
    const participantsMap = new Map();
    for (const p of this.peers.values()) {
      participantsMap.set(p.clientId, {
        id: p.clientId,
        name: p.name,
        joinedAt: p.joinedAt,
        ready: !!p.ready,
        avatar: p.avatar ?? null,
        color: p.color ?? null,
      });
    }
    for (const { peer: pendingPeer } of this.disconnectTimers.values()) {
      if (!participantsMap.has(pendingPeer.clientId)) {
        participantsMap.set(pendingPeer.clientId, {
          id: pendingPeer.clientId,
          name: pendingPeer.name,
          joinedAt: pendingPeer.joinedAt,
          ready: !!pendingPeer.ready,
          avatar: pendingPeer.avatar ?? null,
          color: pendingPeer.color ?? null,
        });
      }
    }
    const participants = Array.from(participantsMap.values());
    this.send(socket, {
      t: "joined",
      room: "",
      participants,
      state: this.syncState,
      hostClientId: this.hostClientId,
      started: this.started,
      srvAt: this.syncState?.srvAt ?? Date.now(),
      relayVersion: WORKER_VERSION,
    });
    if (!pendingDisconnect && !prevPeer) {
      this.broadcast(
        {
          t: "participant-joined",
          participant: {
            id: peer.clientId,
            name: peer.name,
            joinedAt: peer.joinedAt,
            ready: peer.ready,
            avatar: peer.avatar,
            color: peer.color,
          },
        },
        socket,
      );
    }
    if (becameHost) this.broadcast({ t: "host", hostClientId: this.hostClientId }, socket);
  }

  handleProfile(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    if (typeof msg.name === "string") peer.name = msg.name.slice(0, 32);
    peer.avatar = sanitizeAvatar(msg.avatar);
    peer.color = sanitizeColor(msg.color);
    this.attach(socket, peer);
    this.savePeerMeta(peer);
    this.broadcast({
      t: "participant-profile",
      participant: {
        id: peer.clientId,
        name: peer.name,
        avatar: peer.avatar,
        color: peer.color,
      },
    });
  }

  handleLeave(socket) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    if (this.disconnectTimers.has(peer.clientId)) {
      clearTimeout(this.disconnectTimers.get(peer.clientId)?.timer);
      this.disconnectTimers.delete(peer.clientId);
    }
    this.peers.delete(socket);
    this.state.storage.delete(`peer:${peer.clientId}`);
    this.broadcast({ t: "participant-left", clientId: peer.clientId, name: peer.name });
    if (this.hostClientId === peer.clientId) this.reassignHost();
    this.resetIfEmpty();
    try { socket.close(1000, "left"); } catch {}
  }

  handleState(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer || !msg.state) return;
    const now = Date.now();
    recordPeerRtt(peer, msg.rtt, now);
    const s = msg.state;
    if (typeof s.positionSeconds !== "number" || !isFinite(s.positionSeconds) || s.positionSeconds < 0) return;
    if (typeof s.updatedAt !== "number" || !isFinite(s.updatedAt)) return;
    if (typeof s.playing !== "boolean") return;
    if (s.mediaId != null && typeof s.mediaId !== "string") return;
    if (s.mediaTitle != null && typeof s.mediaTitle !== "string") return;
    if (s.posterUrl != null && typeof s.posterUrl !== "string") return;
    if (s.episode != null && !(typeof s.episode === "object" && typeof s.episode.season === "number" && typeof s.episode.episode === "number")) return;
    if (typeof s.updatedBy !== "string" || s.updatedBy !== peer.clientId) return;
    const cleanSource = sanitizeSource(s.source);
    if (cleanSource) s.source = cleanSource;
    else delete s.source;
    if (s.guestPick !== true) delete s.guestPick;
    if (typeof s.guestControl !== "boolean") delete s.guestControl;
    if (s.buffering !== true) delete s.buffering;
    if (s.doSeek !== true) delete s.doSeek;
    const isHostWrite = this.hostClientId != null && peer.clientId === this.hostClientId;
    if (this.hostClientId != null && !isHostWrite) return;
    if (!isHostWrite) {
      if (now - peer.lastStateAt < 500) return;
      if (this.syncState && s.updatedAt < this.syncState.updatedAt - 2000) return;
    }
    peer.lastStateAt = now;
    if (peer.lastHostUpdatedAt != null && s.updatedAt < peer.lastHostUpdatedAt - 5000) {
      peer.hostClockWindow = null;
    }
    peer.lastHostUpdatedAt = s.updatedAt;
    const baselineRtt = peer.minRtt ?? peer.rtt ?? 0;
    const transitCompensation = Math.min(1000, Math.round(baselineRtt / 2));
    const arrivalEst = now - transitCompensation;
    let srvAt = arrivalEst;
    const { win, min: minRawOffset } = pushRelayMinWindow(peer.hostClockWindow, now - s.updatedAt, now);
    peer.hostClockWindow = win;
    const estimatedSrvAt = Math.round(s.updatedAt + minRawOffset - transitCompensation);
    if (Number.isFinite(estimatedSrvAt)) {
      srvAt = Math.max(now - MAX_STATE_AGE_MS, Math.min(arrivalEst, estimatedSrvAt));
    }
    const stamped = { ...s, hostClientId: this.hostClientId, srvAt };
    this.syncState = stamped;
    this.saveSync();
    this.broadcast({ t: "state", state: stamped, srvAt }, socket);
  }

  handleCommand(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer || !msg.command || typeof msg.command.action !== "string") return;
    const c = msg.command;
    if (c.action !== "play" && c.action !== "pause" && c.action !== "seek" && c.action !== "report") return;
    if (
      (c.action === "play" || c.action === "pause" || c.action === "seek") &&
      this.syncState &&
      this.syncState.guestControl === false
    ) {
      return;
    }
    if (c.action === "seek" && (typeof c.positionSeconds !== "number" || !isFinite(c.positionSeconds) || c.positionSeconds < 0)) return;
    if (c.action === "report") {
      if (typeof c.positionSeconds !== "number" || !isFinite(c.positionSeconds) || c.positionSeconds < 0) return;
      if (typeof c.playing !== "boolean") return;
      if (c.buffering != null && typeof c.buffering !== "boolean") delete c.buffering;
      if (c.mediaId != null && typeof c.mediaId !== "string") delete c.mediaId;
      if (c.episode != null && !(typeof c.episode === "object" && typeof c.episode.season === "number" && typeof c.episode.episode === "number")) delete c.episode;
      if (c.updatedAt != null && (typeof c.updatedAt !== "number" || !isFinite(c.updatedAt))) delete c.updatedAt;
      const reportRtt = typeof peer.minRtt === "number" && isFinite(peer.minRtt) ? peer.minRtt : peer.rtt;
      if (typeof reportRtt === "number" && isFinite(reportRtt)) c.rtt = reportRtt;
    }
    if (c.seq != null && (typeof c.seq !== "number" || !isFinite(c.seq))) delete c.seq;
    if (c.at != null && (typeof c.at !== "number" || !isFinite(c.at))) delete c.at;
    if (!this.hostClientId || peer.clientId === this.hostClientId) return;
    for (const [s, p] of this.peers) {
      if (p.clientId === this.hostClientId) {
        this.send(s, { t: "cmd", from: peer.clientId, command: c });
        return;
      }
    }
  }

  handleChat(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    const text = (msg.text || "").toString().trim().slice(0, 500);
    if (!text) return;
    this.broadcast({ t: "chat", from: peer.clientId, name: peer.name, text, at: Date.now() });
  }

  handleInvite(socket, msg) {
    const peer = this.peers.get(socket);
    if (!peer || !msg.invite || !msg.invite.mediaId) return;
    const inv = msg.invite;
    if (typeof inv.mediaId !== "string" || inv.mediaId.length > 256) return;
    if ((inv.posterUrl?.length ?? 0) > 2000) return;
    if ((inv.backgroundUrl?.length ?? 0) > 2000) return;
    if ((inv.logoUrl?.length ?? 0) > 2000) return;
    if ((inv.mediaTitle?.length ?? 0) > 300) return;
    const cleanSource = sanitizeSource(inv.source);
    if (cleanSource) inv.source = cleanSource;
    else delete inv.source;
    if (inv.guestPick !== true) delete inv.guestPick;
    if (typeof inv.guestControl !== "boolean") delete inv.guestControl;
    if (!Number.isInteger(inv.proto) || inv.proto < 0 || inv.proto > 99) delete inv.proto;
    this.started = false;
    this.saveStarted();
    this.syncState = null;
    this.saveSync();
    this.broadcast({ t: "started", started: false });
    for (const [s, p] of this.peers) {
      p.ready = false;
      this.attach(s, p);
      this.broadcast({ t: "participant-ready", clientId: p.clientId, ready: false });
    }
    this.broadcast(
      { t: "invite", from: peer.clientId, name: peer.name, invite: inv, at: Date.now() },
      socket,
    );
  }

  onClose(socket) {
    const peer = this.peers.get(socket);
    if (!peer) return;
    this.peers.delete(socket);

    if (this.disconnectTimers.has(peer.clientId)) {
      clearTimeout(this.disconnectTimers.get(peer.clientId)?.timer);
      this.disconnectTimers.delete(peer.clientId);
    }

    const timer = setTimeout(() => {
      this.disconnectTimers.delete(peer.clientId);
      this.broadcast({ t: "participant-left", clientId: peer.clientId, name: peer.name });
      if (this.hostClientId === peer.clientId) this.reassignHost();
      this.state.storage.delete(`peer:${peer.clientId}`);
      this.resetIfEmpty();
    }, RECONNECT_GRACE_MS);

    this.disconnectTimers.set(peer.clientId, { timer, peer });
  }

  send(socket, msg) {
    try { socket.send(JSON.stringify(msg)); } catch {}
  }

  broadcast(msg, except) {
    const payload = JSON.stringify(msg);
    for (const [s] of this.peers) {
      if (s === except) continue;
      try { s.send(payload); } catch (e) { console.error("[relay] broadcast send failed", e); }
    }
  }
}
