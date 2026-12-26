// Model Mayhem online backend: Cloudflare Worker + Durable Object.
// Serves the static game (ASSETS binding) and same-origin matchmaking:
//   GET /api/ws          WebSocket -> Lobby Durable Object
//   GET /api/presence    {online, queued}
//   GET /api/leaderboard {board:[{handle,wins,losses}]}
// Protocol: see PROTOCOL.md. Server-mediated relay only; no P2P, no IP
// exposure between players. Guest play, no accounts.

const MODELS = new Set(["claude","gpt","gemini","grok","llama","deepseek","mistral","qwen"]);
const ARENAS = new Set(["claude","gemini","gpt","grok","llama","deepseek","mistral","qwen"]);
const WEAPONS = new Set(["blaster","blade","gloves"]);
const ACTS = new Set(["idle","walk","dash","jump","block","light","heavy","special","hurt","ko","evolve"]);
const OFFER_MS = 10000;
const MAX_MSG_BYTES = 2048;

function cleanHandle(h) {
  const s = String(h || "").replace(/[^\w \-']/g, "").trim().slice(0, 20);
  return s.length >= 2 ? s : "Guest" + Math.floor(1000 + Math.random() * 9000);
}
function pick(set, v, fallback) { return set.has(v) ? v : fallback; }
function num(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}
function id() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const stub = env.LOBBY.get(env.LOBBY.idFromName("global"));
      return stub.fetch(request);
    }
    if (url.pathname === "/api/presence" || url.pathname === "/api/leaderboard") {
      const stub = env.LOBBY.get(env.LOBBY.idFromName("global"));
      return stub.fetch(request);
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("not found", { status: 404 });
  },
};

export class Lobby {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.lastPresenceAt = 0;
  }

  // ---- socket helpers (hibernation-safe: session lives in attachment) ----
  sessions() {
    return this.state.getWebSockets().map((ws) => ({ ws, s: ws.deserializeAttachment() || {} }));
  }
  save(ws, s) { try { ws.serializeAttachment(s); } catch (e) {} }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (e) {} }
  counts() {
    let online = 0, queued = 0;
    for (const { s } of this.sessions()) {
      if (s.hello) online++;
      if (s.mode === "queued") queued++;
    }
    return { online, queued };
  }
  broadcastPresence(force) {
    const now = Date.now();
    if (!force && now - this.lastPresenceAt < 1000) return;
    this.lastPresenceAt = now;
    const c = this.counts();
    const msg = JSON.stringify({ t: "presence", online: c.online, queued: c.queued });
    for (const { ws, s } of this.sessions()) if (s.hello) { try { ws.send(msg); } catch (e) {} }
  }
  partnerOf(s) {
    if (!s.matchId) return null;
    for (const e of this.sessions()) {
      if (e.s.matchId === s.matchId && e.s.id !== s.id) return e;
    }
    return null;
  }
  publicProfile(s) {
    return { handle: s.handle, model: s.model, weapon: s.weapon, colorway: s.colorway };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/presence") {
      return Response.json(this.counts(), { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/leaderboard") {
      const board = (await this.state.storage.get("board")) || {};
      const rows = Object.values(board)
        .sort((a, b) => b.wins - a.wins || a.losses - b.losses)
        .slice(0, 20);
      return Response.json({ board: rows }, { headers: { "cache-control": "no-store" } });
    }
    // WebSocket upgrade
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    this.save(server, { id: id(), mode: "idle", hello: false, rateWin: 0, rateN: 0 });
    return new Response(null, { status: 101, webSocket: client });
  }

  async recordResult(winnerHandle, loserHandle) {
    if (!winnerHandle || !loserHandle || winnerHandle === loserHandle) return;
    const board = (await this.state.storage.get("board")) || {};
    for (const [h, key] of [[winnerHandle, "wins"], [loserHandle, "losses"]]) {
      if (!board[h]) board[h] = { handle: h, wins: 0, losses: 0 };
      board[h][key]++;
    }
    // keep the board bounded
    const entries = Object.values(board).sort((a, b) => b.wins - a.wins).slice(0, 200);
    const trimmed = {};
    for (const e of entries) trimmed[e.handle] = e;
    await this.state.storage.put("board", trimmed);
  }

  tryMatch() {
    const waiting = this.sessions()
      .filter(({ s }) => s.mode === "queued")
      .sort((a, b) => (a.s.queuedAt || 0) - (b.s.queuedAt || 0));
    if (waiting.length < 2) return;
    const [a, b] = waiting;
    const matchId = id();
    const arena = Math.random() < 0.5 ? a.s.arena : b.s.arena;
    const expires = Date.now() + OFFER_MS;
    for (const [me, other, side] of [[a, b, 1], [b, a, 2]]) {
      me.s.mode = "offered";
      me.s.matchId = matchId;
      me.s.side = side;
      me.s.arenaPick = arena;
      me.s.offerExpires = expires;
      me.s.accepted = false;
      me.s.resultRecorded = false;
      me.s.rematch = false;
      this.save(me.ws, me.s);
      this.send(me.ws, {
        t: "offer", matchId, side, arena,
        opponent: this.publicProfile(other.s),
        expiresMs: OFFER_MS,
      });
    }
    this.broadcastPresence(true);
  }

  startMatch(a, b) {
    const startAt = Date.now() + 2500;
    for (const [me, other] of [[a, b], [b, a]]) {
      me.s.mode = "matched";
      me.s.rematch = false;
      me.s.resultRecorded = false;
      this.save(me.ws, me.s);
      this.send(me.ws, {
        t: "start", matchId: me.s.matchId, side: me.s.side,
        arena: me.s.arenaPick, opponent: this.publicProfile(other.s), startAt,
      });
    }
    this.broadcastPresence(true);
  }

  dissolve(s, ws, reason, requeuePartner) {
    const partner = this.partnerOf(s);
    const wasMatched = s.mode === "matched";
    if (partner) {
      if (wasMatched && !partner.s.resultRecorded) {
        partner.s.resultRecorded = true;
        this.recordResult(partner.s.handle, s.handle);
      }
      this.send(partner.ws, { t: "opponent_left", reason });
      partner.s.matchId = null;
      partner.s.accepted = false;
      partner.s.mode = requeuePartner ? "queued" : "idle";
      if (requeuePartner) partner.s.queuedAt = 0; // front of queue
      this.save(partner.ws, partner.s);
    }
    s.matchId = null;
    s.accepted = false;
    s.mode = "idle";
    this.save(ws, s);
    this.broadcastPresence(true);
    if (requeuePartner) this.tryMatch();
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_MSG_BYTES) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    const s = ws.deserializeAttachment() || {};
    // rate limit: 60 msgs/sec sustained (state is 20Hz)
    const now = Date.now();
    if (now - (s.rateWin || 0) > 1000) { s.rateWin = now; s.rateN = 0; }
    if (++s.rateN > 60) { this.save(ws, s); return; }

    switch (m.t) {
      case "hello": {
        s.hello = true;
        s.handle = cleanHandle(m.handle);
        s.model = pick(MODELS, m.model, "claude");
        s.weapon = pick(WEAPONS, m.weapon, "blaster");
        s.colorway = num(m.colorway, 0, 7, 0) | 0;
        s.arena = pick(ARENAS, m.arena, "claude");
        this.save(ws, s);
        const c = this.counts();
        this.send(ws, { t: "welcome", id: s.id, online: c.online, queued: c.queued });
        this.broadcastPresence(true);
        break;
      }
      case "queue": {
        if (!s.hello || s.mode === "matched" || s.mode === "offered") break;
        s.mode = "queued";
        s.queuedAt = now;
        this.save(ws, s);
        this.send(ws, { t: "queued" });
        this.broadcastPresence(true);
        this.tryMatch();
        break;
      }
      case "cancel": {
        if (s.mode === "queued") {
          s.mode = "idle";
          this.save(ws, s);
          this.send(ws, { t: "queue_cancelled" });
          this.broadcastPresence(true);
        }
        break;
      }
      case "accept": {
        if (s.mode !== "offered") break;
        if (now > (s.offerExpires || 0)) {
          this.dissolve(s, ws, "offer_expired", true);
          this.send(ws, { t: "offer_expired" });
          break;
        }
        s.accepted = true;
        this.save(ws, s);
        const partner = this.partnerOf(s);
        if (partner && partner.s.accepted) {
          this.startMatch({ ws, s }, partner);
        }
        break;
      }
      case "decline": {
        if (s.mode === "offered") this.dissolve(s, ws, "declined", true);
        break;
      }
      case "state": {
        if (s.mode !== "matched") break;
        const partner = this.partnerOf(s);
        if (!partner) break;
        const act = pick(ACTS, m.act, "idle");
        this.send(partner.ws, {
          t: "state", seq: num(m.seq, 0, 1e9, 0),
          x: num(m.x, -30, 30, 0), z: num(m.z, -30, 30, 0), y: num(m.y, 0, 12, 0),
          vx: num(m.vx, -40, 40, 0), vz: num(m.vz, -40, 40, 0),
          face: m.face === -1 ? -1 : 1, act,
          form: num(m.form, 0, 2, 0) | 0,
          hp: num(m.hp, 0, 1000, 100), compute: num(m.compute, 0, 1000, 0),
        });
        if (act === "ko" && !s.resultRecorded) {
          s.resultRecorded = true;
          partner.s.resultRecorded = true;
          this.save(ws, s);
          this.save(partner.ws, partner.s);
          this.recordResult(partner.s.handle, s.handle);
        }
        break;
      }
      case "hit": {
        if (s.mode !== "matched") break;
        const partner = this.partnerOf(s);
        if (!partner) break;
        this.send(partner.ws, {
          t: "hit",
          kind: ["light", "heavy", "special", "proj"].includes(m.kind) ? m.kind : "light",
          dmg: num(m.dmg, 0, 40, 0),
          kx: num(m.kx, -30, 30, 0), kz: num(m.kz, -30, 30, 0),
          launch: num(m.launch, 0, 20, 0),
        });
        break;
      }
      case "emote": {
        if (s.mode !== "matched" && s.mode !== "offered") break;
        if (now - (s.lastEmote || 0) < 1200) break;
        s.lastEmote = now;
        this.save(ws, s);
        const partner = this.partnerOf(s);
        if (partner) this.send(partner.ws, { t: "emote", id: num(m.id, 0, 5, 0) | 0 });
        break;
      }
      case "rematch": {
        if (s.mode !== "matched") break;
        s.rematch = true;
        this.save(ws, s);
        const partner = this.partnerOf(s);
        if (!partner) break;
        if (partner.s.rematch) this.startMatch({ ws, s }, partner);
        else this.send(partner.ws, { t: "rematch_offer" });
        break;
      }
      case "leave": {
        if (s.mode === "matched" || s.mode === "offered") {
          this.dissolve(s, ws, "left", false);
        } else if (s.mode === "queued") {
          s.mode = "idle";
          this.save(ws, s);
          this.broadcastPresence(true);
        }
        break;
      }
      case "ping": {
        this.send(ws, { t: "pong", ts: num(m.ts, 0, 1e15, 0), serverTs: now });
        break;
      }
      default:
        break;
    }
  }

  async webSocketClose(ws) {
    const s = ws.deserializeAttachment() || {};
    if (s.mode === "matched") this.dissolve(s, ws, "disconnected", false);
    else if (s.mode === "offered") this.dissolve(s, ws, "disconnected", true);
    else this.broadcastPresence(true);
  }
  async webSocketError(ws) { return this.webSocketClose(ws); }
}
