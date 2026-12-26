// Model Mayhem online backend: Cloudflare Worker + Durable Object.
// Serves the static game (ASSETS binding) and same-origin matchmaking:
//   GET /api/ws          WebSocket -> Lobby Durable Object
//   GET /api/presence    {online, queued}
//   GET /api/leaderboard {board:[{handle,wins,losses}]}
// Protocol v2: see PROTOCOL.md. Server-mediated only; no P2P, no IP
// exposure between players. Guest play, no accounts.
//
// Trust model (v2): clients still simulate/render their own fighter and
// report state + attacker-detected hits (no extra round trip on legit
// hits), but the SERVER owns HP, form, compute, round wins and the
// result. Claimed hp/dmg/compute in client frames are ignored. Hits are
// validated against last known positions, per-kind cooldowns, attack
// animation/cast evidence and the exact client damage formula (mirrored
// below from snapshot/index-pre-weakness.html), then applied by the
// server and broadcast as authoritative hp. The leaderboard is recorded
// only from server-declared match ends (KO to 2 round wins, timeout to
// 2 round wins, forfeit, disconnect). A client "ko" state records
// nothing.

// ---- mirrored client balance (snapshot/index-pre-weakness.html) ----
// ROSTER pwr/hp; base dmg light 3.4+pwr*0.5, heavy 7.5+pwr*0.85,
// proj/special 9+pwr*0.9; form dmg mult 1+0.22*form; weapon mult
// gloves+light 1.35, blade+heavy 1.3, blaster+proj 1.2; form-2
// signature extra 1.15 on the matching kind; combo scaling 0.85 from
// the 4th chained hit; blocking 0.14, guard-break (heavy/proj vs
// compute<8) 0.65; evolve +12 maxHp, +16 hp, costs 50 compute;
// special costs 35 compute; meter starts/carries at >=20, cap 100;
// first to 2 round wins, 99s rounds.
const MODELS = {
  claude:   { pwr: 8, hp: 100 },
  gpt:      { pwr: 8, hp: 102 },
  gemini:   { pwr: 7, hp: 94 },
  grok:     { pwr: 9, hp: 96 },
  llama:    { pwr: 7, hp: 106 },
  deepseek: { pwr: 8, hp: 98 },
  mistral:  { pwr: 7, hp: 92 },
  qwen:     { pwr: 8, hp: 97 },
};
const ARENAS = new Set(Object.keys(MODELS));
const WEAPONS = new Set(["blaster", "blade", "gloves"]);
const ACTS = new Set(["idle", "walk", "dash", "jump", "block", "light", "heavy", "special", "hurt", "ko", "evolve"]);
const OFFER_MS = 10000;
const MAX_MSG_BYTES = 2048;
const PROTOCOL = 2;
const WINS_NEEDED = 2;
const ROUND_MS = 99000;
const ROUND_END_MS = 2100;   // client roundEnd banner before resetRound
const INTRO_MS = 1550;       // resetRound intro before "fight" (rounds 2+)
const FIRST_INTRO_MS = 1000; // netBeginFight shortens round-1 intro
const START_LEAD_MS = 2500;  // VS splash lead in the start frame
const FIGHT_EARLY_TOLERANCE_MS = 300; // clock-skew allowance on fightAt
const MATCH_END_KO_DELAY_MS = 1600; // client dwell on final KO/TIME banner
const OFFER_AVOID_MS = 15000; // expired-offer pair is not instantly re-offered

// Wire coordinates (client netSendState): x=(px-640)/82, z=clientZ*2.6,
// y=jumpH/82. Arena: |x| <= ~6.95, |z| <= 2.6. Spawns px 430/850.
// Both players spawn in the near lane (clientZ +0.25) in wire space,
// whichever side they are on; the client mirrors the opponent for display.
const SPAWN = { 1: { x: -2.56, z: 0.65, face: 1 }, 2: { x: 2.56, z: 0.65, face: -1 } };
const ARENA_X = 7.0, ARENA_Z = 2.6, ARENA_Y = 3.0;
// Movement plausibility: walk <= ~5.25 u/s in x, dash 840px/s = 10.24,
// knockback <= 6.34; z walk <= ~4.55 wire u/s, dash 7.02. Budget is in
// "seconds of max-speed movement", refilled by real elapsed time and
// capped, so jitter bursts are absorbed but sustained speed is capped
// and a teleport is clamped to at most the capped burst (~1.65u in x).
const MAX_SPEED_X = 11, MAX_SPEED_Z = 7.5, MOVE_CREDIT_CAP = 0.15;

// Per-kind rules. Range: client melee dx < range+34 px (light 128,
// heavy 142, blade heavy 178; range *= 1+0.11*form), |client dz| < 0.44
// (wire 1.144), jump-height diff < 150px (wire 1.83). Slack covers the
// attacker's 110ms interpolation + state age: a legit hit must not be
// dropped because the server's copy of the defender is newer than the
// one the attacker aimed at. Cooldowns: client attack+cd is light
// 0.27+0.05, heavy 0.5+0.16, special 0.42+0.05; server allows ~25%
// timing tolerance. Global gap stops alternating-kind spam.
const KIND_RULES = {
  light: { cooldownMs: 240, knock: { kx: 2.93, kz: 0.65, launch: 0 } },
  heavy: { cooldownMs: 520, knock: { kx: 5.24, kz: 1.69, launch: 1.95 } },
  proj:  { cooldownMs: 380, knock: { kx: 6.34, kz: 1.69, launch: 1.95 } },
};
const GLOBAL_HIT_GAP_MS = 200;
const RANGE_SLACK_X = 0.9, RANGE_SLACK_Z = 0.65, RANGE_SLACK_Y = 0.5;
const ATTACKER_STATE_FRESH_MS = 1000;
const DEFENDER_STATE_FRESH_MS = 10000; // backgrounded/starved defender tabs: heartbeat is timer-throttled and a software-GL frame can exceed 1s; range still validated vs last known pos // hidden-tab timers throttle to ~1s; 2s rejected legit hits on backgrounded defenders
const ACT_EVIDENCE_MS = 800;    // light/heavy act seen in recent state
const CAST_EVIDENCE_MS = 2500;  // paid special cast -> projectile hit
// One swing/cast = one hit: evidence is consumed by an accepted hit and
// only re-arms on a fresh act transition, or when the same act has been
// held for a full attack cycle (client attack+cd), which can only be a
// new swing. A held act claim therefore cannot feed repeated hits.
const ACT_CYCLE_MS = { light: 320, heavy: 660, special: 470 };
const MELEE_FACING_TOLERANCE = 0.25; // defender this far behind still counts (overlap/latency)
const PROJ_FACING_TOLERANCE = 0.3;
const SPECIAL_COST = 35, SPECIAL_MIN_COMPUTE = 30; // 5 tolerance for drift
const EVOLVE_COST = 50, EVOLVE_MIN_COMPUTE = 45;

function cleanHandle(h) {
  const s = String(h || "").replace(/[^\w \-']/g, "").trim().slice(0, 20);
  return s.length >= 2 ? s : "Guest" + Math.floor(1000 + Math.random() * 9000);
}
function pick(set, v, fallback) { return set.has(v) ? v : fallback; }
function num(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}
function r2(n) { return Math.round(n * 100) / 100; }
function id() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}
function baseHp(model) { return (MODELS[model] || MODELS.claude).hp; }
function maxHpOf(s) { return baseHp(s.model) + 12 * (s.form || 0); }
// Exact client damage for an unblocked, unscaled hit. The server applies
// this (times combo/block factors it also tracks); claimed dmg is ignored,
// so inflating dmg gains nothing and the cap is the formula itself.
function formulaDamage(att, kind) {
  const pwr = (MODELS[att.model] || MODELS.claude).pwr;
  let base = kind === "light" ? 3.4 + pwr * 0.5
    : kind === "heavy" ? 7.5 + pwr * 0.85
    : 9 + pwr * 0.9;
  let mult = 1 + 0.22 * (att.form || 0);
  const weaponMatch =
    (kind === "light" && att.weapon === "gloves") ||
    (kind === "heavy" && att.weapon === "blade") ||
    (kind === "proj" && att.weapon === "blaster");
  if (kind === "light" && att.weapon === "gloves") mult *= 1.35;
  if (kind === "heavy" && att.weapon === "blade") mult *= 1.3;
  if (kind === "proj" && att.weapon === "blaster") mult *= 1.2;
  if ((att.form || 0) >= 2 && weaponMatch) mult *= 1.15;
  return base * mult;
}
function meleeReach(att, kind) {
  const rangePx = kind === "light" ? 128 : (att.weapon === "blade" ? 178 : 142);
  return (rangePx * (1 + 0.11 * (att.form || 0)) + 34) / 82 + RANGE_SLACK_X;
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
  // extra may carry an authoritative snapshot so a rejected prediction
  // (evolve/cast/hit) resyncs the client's HP/meter/form immediately.
  error(ws, s, code, reason, extra) {
    const now = Date.now();
    if (now - (s.lastErrorAt || 0) < 500) return; // never amplify spam
    s.lastErrorAt = now;
    this.save(ws, s);
    this.send(ws, { t: "error", code, reason, ...(extra || {}) });
  }
  // Attack/cast/block evidence never survives a phase change: nothing
  // banked during intro or a previous round can feed the next fight.
  clearEvidence(s) {
    s.lastActAt = {};
    s.actSeenAt = {};
    s.atkClaim = null;
    s.paidCastAt = 0;
    s.castFace = s.face;
    s.blockFlag = false;
    s.blockingUntil = 0;
  }
  // Authoritative snapshot keyed by side (1|2), from both sessions.
  snapshot(a, b) {
    const by = (f) => ({ [a.s.side]: f(a.s), [b.s.side]: f(b.s) });
    return {
      hp: by((s) => r2(s.hp ?? baseHp(s.model))),
      maxHp: by((s) => maxHpOf(s)),
      form: by((s) => s.form || 0),
      compute: by((s) => r2(s.compute ?? 20)),
      wins: by((s) => s.roundWins || 0),
    };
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

  // ---- match lifecycle (all server-declared) ----
  resetFighter(s, now, carryCompute) {
    const sp = SPAWN[s.side] || SPAWN[1];
    s.hp = baseHp(s.model);
    s.form = 0;
    s.compute = carryCompute ? Math.max(s.compute ?? 20, 20) : 20;
    s.pos = { x: sp.x, z: sp.z, y: 0 };
    s.face = sp.face;
    s.act = "idle";
    s.moveCredit = MOVE_CREDIT_CAP;
    s.lastStateAt = now;
    s.lastHitAt = 0;
    s.lastHitKindAt = {};
    s.lastCastAt = 0;
    this.clearEvidence(s);
    s.comboCount = 0;
    s.comboAt = 0;
  }
  startMatch(a, b) {
    const now = Date.now();
    const startAt = now + START_LEAD_MS;
    const fightAt = startAt + FIRST_INTRO_MS;
    for (const me of [a, b]) {
      me.s.mode = "matched";
      me.s.phase = "intro";
      me.s.round = 1;
      me.s.roundWins = 0;
      me.s.rematch = false;
      me.s.resultRecorded = false;
      me.s.startAt = startAt;
      me.s.fightAt = fightAt;
      me.s.roundEndsAt = fightAt + ROUND_MS;
      me.s.phaseEndsAt = 0;
      me.s.lastSeq = -1;
      this.resetFighter(me.s, now, false);
      this.save(me.ws, me.s);
    }
    const snap = this.snapshot(a, b);
    for (const [me, other] of [[a, b], [b, a]]) {
      this.send(me.ws, {
        t: "start", protocol: PROTOCOL, matchId: me.s.matchId, side: me.s.side,
        arena: me.s.arenaPick, opponent: this.publicProfile(other.s),
        startAt, fightAt, roundEndsAt: me.s.roundEndsAt,
        round: 1, winsNeeded: WINS_NEEDED, roundMs: ROUND_MS, ...snap,
      });
    }
    this.broadcastPresence(true);
    this.scheduleAlarm();
  }
  endRound(winner, loser, reason, now) {
    winner.s.roundWins = (winner.s.roundWins || 0) + 1;
    const matchOver = winner.s.roundWins >= WINS_NEEDED;
    for (const me of [winner, loser]) {
      me.s.phase = matchOver ? "matchOver" : "roundEnd";
      me.s.phaseEndsAt = matchOver ? 0 : now + ROUND_END_MS;
      me.s.rematch = false;
      this.clearEvidence(me.s);
      this.save(me.ws, me.s);
    }
    const snap = this.snapshot(winner, loser);
    // Final KO/TIME gets dwell: match_end follows in the same tick (so
    // rematch gating/result are final immediately), but koDelayMs /
    // showResultAt tell the client to hold the result overlay until the
    // banner has been seen. Forfeit/disconnect match_end carries 0.
    const koDelayMs = matchOver ? MATCH_END_KO_DELAY_MS : 0;
    const frame = {
      t: "round_end", round: winner.s.round, winnerSide: winner.s.side,
      reason, matchOver, nextRoundAt: matchOver ? null : now + ROUND_END_MS,
      koDelayMs, showResultAt: matchOver ? now + koDelayMs : null,
      ...snap,
    };
    this.send(winner.ws, frame);
    this.send(loser.ws, frame);
    if (matchOver && !winner.s.resultRecorded) {
      winner.s.resultRecorded = true;
      loser.s.resultRecorded = true;
      this.save(winner.ws, winner.s);
      this.save(loser.ws, loser.s);
      this.recordResult(winner.s.handle, loser.s.handle);
      const end = {
        t: "match_end", winnerSide: winner.s.side, reason,
        koDelayMs, showResultAt: now + koDelayMs, ...snap,
      };
      this.send(winner.ws, end);
      this.send(loser.ws, end);
    }
    this.scheduleAlarm();
  }
  beginNextRound(a, b, scheduledAt) {
    const fightAt = scheduledAt + INTRO_MS;
    for (const me of [a, b]) {
      me.s.round = (me.s.round || 1) + 1;
      me.s.phase = "intro";
      me.s.fightAt = fightAt;
      me.s.roundEndsAt = fightAt + ROUND_MS;
      me.s.phaseEndsAt = 0;
      this.resetFighter(me.s, Date.now(), true);
      this.save(me.ws, me.s);
    }
    const snap = this.snapshot(a, b);
    const frame = {
      t: "round_start", round: a.s.round, fightAt,
      roundEndsAt: a.s.roundEndsAt, roundMs: ROUND_MS, ...snap,
    };
    this.send(a.ws, frame);
    this.send(b.ws, frame);
    this.scheduleAlarm();
  }
  // Lazy phase transitions, run on every matched message and on alarm,
  // so timeouts/round starts are server-declared even if a client goes
  // quiet. Returns the (possibly updated) partner entry.
  evaluateMatch(me, now) {
    if (me.s.mode !== "matched") return null;
    const partner = this.partnerOf(me.s);
    if (!partner) return null;
    // Partner attachment may hold fresher phase fields; prefer the
    // further-along copy by trusting whichever says matchOver/roundEnd.
    if (me.s.phase === "intro" && now >= (me.s.fightAt || 0)) {
      for (const e of [me, partner]) {
        e.s.phase = "fight";
        // Fight starts at spawn with no banked evidence, whatever was
        // claimed during VS/intro. Movement credit refills to the same
        // capped burst a fresh spawn gets, so legit dash feel is kept.
        const sp = SPAWN[e.s.side] || SPAWN[1];
        e.s.pos = { x: sp.x, z: sp.z, y: 0 };
        e.s.face = sp.face;
        e.s.act = "idle";
        e.s.moveCredit = MOVE_CREDIT_CAP;
        e.s.lastCastAt = 0;
        this.clearEvidence(e.s);
        this.save(e.ws, e.s);
      }
    }
    if (me.s.phase === "fight" && now >= (me.s.roundEndsAt || Infinity)) {
      const mine = me.s.hp ?? baseHp(me.s.model);
      const theirs = partner.s.hp ?? baseHp(partner.s.model);
      let winner, loser;
      if (mine > theirs) { winner = me; loser = partner; }
      else if (theirs > mine) { winner = partner; loser = me; }
      else { // tie: side 1 wins (mirrors client timeoutWinnerSide)
        winner = me.s.side === 1 ? me : partner;
        loser = winner === me ? partner : me;
      }
      this.endRound(winner, loser, "timeout", now);
    } else if (me.s.phase === "roundEnd" && now >= (me.s.phaseEndsAt || Infinity)) {
      this.beginNextRound(me, partner, me.s.phaseEndsAt);
    }
    return partner;
  }
  scheduleAlarm() {
    try {
      if (!this.state.storage || typeof this.state.storage.setAlarm !== "function") return;
      let next = Infinity;
      const seen = new Set();
      for (const { s } of this.sessions()) {
        let deadline = 0;
        if (s.mode === "matched" && !seen.has(s.matchId)) {
          seen.add(s.matchId);
          deadline = s.phase === "fight" ? s.roundEndsAt
            : s.phase === "roundEnd" ? s.phaseEndsAt
            : s.phase === "intro" ? s.fightAt : 0;
        } else if (s.mode === "offered") {
          deadline = s.offerExpires || 0; // silent offers must expire too
        } else if (s.mode === "queued" && (s.avoidUntil || 0) > Date.now()) {
          deadline = s.avoidUntil; // re-match an avoided pair once it lapses
        }
        if (deadline && deadline < next) next = deadline;
      }
      if (next !== Infinity) this.state.storage.setAlarm(Math.max(next, Date.now() + 50));
    } catch (e) {}
  }
  async alarm() {
    const now = Date.now();
    // Expire offers first (both sides re-queued server-side, matching
    // what the client shows), then server-declare match phase changes.
    const offeredSeen = new Set();
    for (const e of this.sessions()) {
      if (e.s.mode !== "offered" || offeredSeen.has(e.s.matchId)) continue;
      offeredSeen.add(e.s.matchId);
      if (now > (e.s.offerExpires || 0)) this.expireOffer(e, now);
    }
    const seen = new Set();
    for (const e of this.sessions()) {
      if (e.s.mode !== "matched" || seen.has(e.s.matchId)) continue;
      seen.add(e.s.matchId);
      this.evaluateMatch(e, now);
    }
    this.tryMatch(); // an avoid window may have lapsed
    this.scheduleAlarm();
  }
  // Offer timed out (alarm) or was accepted too late. BOTH players go
  // back to the queue server-side, so server state matches the queue UI
  // the client shows on offer_expired; nobody is left idle-but-queued.
  // The pair avoids each other briefly so they are not instantly
  // re-offered the same match (a third player can match either at once).
  expireOffer(me, now, willingId) {
    const partner = this.partnerOf(me.s);
    const entries = partner ? [me, partner] : [me];
    for (const e of entries) {
      const willing = e.s.accepted || e.s.id === willingId;
      e.s.mode = "queued";
      e.s.queuedAt = willing ? 0 : now; // willing side keeps front priority
      e.s.matchId = null;
      e.s.accepted = false;
      e.s.phase = null;
      if (partner) {
        e.s.avoidId = (e === me ? partner : me).s.id;
        e.s.avoidUntil = now + OFFER_AVOID_MS;
      }
      this.save(e.ws, e.s);
      this.send(e.ws, { t: "offer_expired", queued: true });
    }
    this.broadcastPresence(true);
    this.tryMatch();
    this.scheduleAlarm();
  }

  tryMatch() {
    const waiting = this.sessions()
      .filter(({ s }) => s.mode === "queued")
      .sort((a, b) => (a.s.queuedAt || 0) - (b.s.queuedAt || 0));
    if (waiting.length < 2) return;
    // Earliest waiter with the earliest compatible partner. A pair whose
    // offer just expired avoids each other for OFFER_AVOID_MS, so an
    // expired offer is never instantly re-offered to the same two.
    const now = Date.now();
    const avoids = (x, y) =>
      (x.s.avoidId === y.s.id && (x.s.avoidUntil || 0) > now) ||
      (y.s.avoidId === x.s.id && (y.s.avoidUntil || 0) > now);
    let a = null, b = null;
    for (let i = 0; i < waiting.length && !a; i++) {
      for (let j = i + 1; j < waiting.length; j++) {
        if (!avoids(waiting[i], waiting[j])) { a = waiting[i]; b = waiting[j]; break; }
      }
    }
    if (!a) return;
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
      me.s.phase = null;
      me.s.avoidId = null;
      me.s.avoidUntil = 0;
      this.save(me.ws, me.s);
      this.send(me.ws, {
        t: "offer", matchId, side, arena,
        opponent: this.publicProfile(other.s),
        expiresMs: OFFER_MS,
      });
    }
    this.broadcastPresence(true);
    this.scheduleAlarm(); // offer expiry must fire even if both go silent
  }

  dissolve(s, ws, reason, requeuePartner) {
    const partner = this.partnerOf(s);
    const wasMatched = s.mode === "matched";
    if (partner) {
      const forfeit = wasMatched && s.phase !== "matchOver" && !partner.s.resultRecorded;
      if (forfeit) {
        partner.s.resultRecorded = true;
        s.resultRecorded = true;
        this.recordResult(partner.s.handle, s.handle);
      }
      this.send(partner.ws, { t: "opponent_left", reason });
      if (forfeit) {
        this.send(partner.ws, {
          t: "match_end", winnerSide: partner.s.side,
          reason: reason === "disconnected" ? "disconnect" : "forfeit",
          koDelayMs: 0, showResultAt: Date.now(), // no banner dwell on forfeit
          ...this.snapshot({ ws, s }, partner),
        });
      }
      partner.s.matchId = null;
      partner.s.accepted = false;
      partner.s.phase = null;
      partner.s.mode = requeuePartner ? "queued" : "idle";
      if (requeuePartner) partner.s.queuedAt = 0; // front of queue
      this.save(partner.ws, partner.s);
    }
    s.matchId = null;
    s.accepted = false;
    s.phase = null;
    s.mode = "idle";
    this.save(ws, s);
    this.broadcastPresence(true);
    if (requeuePartner) this.tryMatch();
  }

  // ---- state: validate, movement-clamp, track, relay server truth ----
  onState(ws, s, m, now) {
    const partner = this.partnerOf(s);
    if (!partner) return;
    const seq = num(m.seq, 0, 1e9, 0);
    if (seq <= (s.lastSeq ?? -1)) return; // replay / out of order
    s.lastSeq = seq;

    const wantX = num(m.x, -ARENA_X, ARENA_X, s.pos?.x ?? 0);
    const wantZ = num(m.z, -ARENA_Z, ARENA_Z, s.pos?.z ?? 0);
    const y = num(m.y, 0, ARENA_Y, 0);
    const last = s.pos || SPAWN[s.side] || SPAWN[1];
    const fighting = s.phase === "fight";
    if (!fighting) {
      // Movement is phase-gated. Intro (VS splash + round intro): pinned
      // to spawn, facing spawn, grounded — no pre-positioning point-blank
      // before FIGHT, and the relayed state shows spawn, not the claim.
      // Round/match end: frozen where the round ended (the KO body does
      // not teleport to spawn); only jump height/face still relay.
      if (s.phase === "intro") {
        const sp = SPAWN[s.side] || SPAWN[1];
        s.pos = { x: sp.x, z: sp.z, y: 0 };
        s.face = sp.face;
        s.moveCredit = MOVE_CREDIT_CAP;
      } else {
        s.pos = { x: last.x, z: last.z, y: r2(y) };
        s.face = m.face === -1 ? -1 : 1;
      }
      s.lastStateAt = now;
    } else {
      const dt = Math.min(1, Math.max(0, (now - (s.lastStateAt || now)) / 1000));
      let credit = Math.min(MOVE_CREDIT_CAP, (s.moveCredit ?? MOVE_CREDIT_CAP) + dt);
      const dx = wantX - last.x, dz = wantZ - last.z;
      const norm = Math.hypot(dx / MAX_SPEED_X, dz / MAX_SPEED_Z);
      let x = wantX, z = wantZ;
      if (norm > credit) { // teleport / speed hack: clamp along the vector
        const scale = credit / norm;
        x = last.x + dx * scale;
        z = last.z + dz * scale;
        credit = 0;
      } else {
        credit -= norm;
      }
      s.moveCredit = credit;
      s.pos = { x: r2(x), z: r2(z), y: r2(y) };
      s.face = m.face === -1 ? -1 : 1;
      s.lastStateAt = now;
    }

    let act = pick(ACTS, m.act, "idle");
    const prevAct = s.act;
    // A client "ko" is never authoritative. Relay it only if the server
    // itself ended the round against this player; otherwise downgrade.
    if (act === "ko") {
      const serverKo = (s.phase === "roundEnd" || s.phase === "matchOver") && (s.hp ?? 1) <= 0;
      act = serverKo ? "ko" : "hurt";
    }
    if (s.phase === "intro") act = "idle"; // no swings/walks before FIGHT
    s.act = act;

    // Attack evidence, fight phase only (nothing banks during intro).
    // `atk`/`block` are optional explicit fields so an evolve animation
    // in `act` cannot mask a swing or a held block; `act` alone still
    // works for clients that prioritise atk/block over evolve. Evidence
    // re-arms only on a fresh claim transition or after a full attack
    // cycle of the same claim, and is consumed by an accepted hit.
    s.lastActAt = s.lastActAt || {};
    s.actSeenAt = s.actSeenAt || {};
    const atkClaim = (m.atk === "light" || m.atk === "heavy" || m.atk === "special")
      ? m.atk
      : (act === "light" || act === "heavy" || act === "special") ? act : null;
    const prevAtkClaim = s.atkClaim || null;
    s.atkClaim = fighting ? atkClaim : null;
    let freshSwing = false;
    if (fighting && atkClaim) {
      if (prevAtkClaim !== atkClaim ||
          now - (s.actSeenAt[atkClaim] || 0) > ACT_CYCLE_MS[atkClaim]) {
        s.lastActAt[atkClaim] = now;
        s.actSeenAt[atkClaim] = now;
        freshSwing = true;
      }
    }
    // Blocking: explicit block field, block act, or a block held into an
    // evolve animation (grace window, so evolve cannot strip your guard).
    if (fighting && (m.block === true || act === "block")) {
      s.blockFlag = true;
      s.lastBlockAt = now;
      s.blockingUntil = 0;
    } else if (fighting && act === "evolve") {
      if (prevAct === "block" || s.blockFlag) {
        s.blockingUntil = now + 600;
        s.blockFlag = false;
      }
    } else {
      s.blockFlag = false;
      s.blockingUntil = 0;
    }

    // Special cast: deduct compute once per cast (fresh claim, or a
    // still-held special claim after a full attack cycle). Only a paid
    // cast can produce a valid projectile hit, and one paid cast is
    // consumed by that hit. An unpaid cast gets an immediate snapshot
    // correction so the client's predicted meter resyncs.
    let castRejected = false;
    if (atkClaim === "special" && fighting && freshSwing) {
      s.lastCastAt = now;
      if ((s.compute ?? 20) >= SPECIAL_MIN_COMPUTE) {
        s.compute = Math.max(0, r2((s.compute ?? 20) - SPECIAL_COST));
        s.paidCastAt = now;
        s.castFace = s.face;
      } else {
        castRejected = true;
      }
    }

    // Evolve: form only steps +1, only in a fight, only if the server's
    // compute can pay. Heal/maxHp are applied server-side. Rejection
    // carries the authoritative snapshot for prediction rollback.
    const claimedForm = num(m.form, 0, 2, s.form || 0) | 0;
    let evolved = false;
    if (claimedForm > (s.form || 0)) {
      if (fighting && (s.form || 0) < 2 && (s.compute ?? 20) >= EVOLVE_MIN_COMPUTE) {
        s.compute = Math.max(0, r2((s.compute ?? 20) - EVOLVE_COST));
        s.form = (s.form || 0) + 1;
        s.hp = Math.min(maxHpOf(s), r2((s.hp ?? baseHp(s.model)) + 16));
        evolved = true;
      } else {
        this.error(ws, s, "form_rejected", "evolve_not_payable",
          this.snapshot({ ws, s }, partner));
      }
    }
    this.save(ws, s);
    if (castRejected && now - (s.lastCastCorrectionAt || 0) >= 400) {
      s.lastCastCorrectionAt = now;
      this.save(ws, s);
      this.send(ws, {
        t: "hp", reason: "cast_rejected", side: s.side,
        ...this.snapshot({ ws, s }, partner),
      });
    }

    // Relay at most ~33Hz to the partner (client sends 20Hz); extra
    // flooded states still update server tracking above.
    if (now - (s.lastRelayAt || 0) >= 30 || evolved) {
      s.lastRelayAt = now;
      this.save(ws, s);
      this.send(partner.ws, {
        t: "state", from: s.side, seq,
        x: s.pos.x, z: s.pos.z, y: s.pos.y,
        vx: fighting ? num(m.vx, -MAX_SPEED_X, MAX_SPEED_X, 0) : 0,
        vz: fighting ? num(m.vz, -MAX_SPEED_Z, MAX_SPEED_Z, 0) : 0,
        face: s.face, act,
        form: s.form || 0, // server form, not claimed
        hp: r2(s.hp ?? baseHp(s.model)), // server hp, not claimed
        compute: r2(s.compute ?? 20),
        round: s.round || 1, phase: s.phase,
        tl: Math.min(99, Math.max(0, r2(((s.roundEndsAt || now) - now) / 1000))), // never display >99 during intro
      });
    }
    if (evolved) {
      const frame = { t: "hp", reason: "evolve", side: s.side, ...this.snapshot({ ws, s }, partner) };
      this.send(ws, frame);
      this.send(partner.ws, frame);
    }
  }

  // ---- hit: validate everything, apply server-side, broadcast hp ----
  onHit(ws, s, m, now) {
    const partner = this.partnerOf(s);
    // Rejections carry the authoritative snapshot (when matched) so a
    // mispredicted meter/HP resyncs from the rejection itself, e.g.
    // no_paid_cast after the client already deducted the special cost.
    const reject = (reason) => this.error(ws, s, "hit_rejected", reason,
      partner ? this.snapshot({ ws, s }, partner) : undefined);
    if (!partner) return reject("no_match");
    const kind = m.kind === "special" ? "proj"
      : m.kind === "blade" ? "heavy"   // alias: blade heavy
      : m.kind === "gloves" ? "light"  // alias: gloves light
      : m.kind;
    if (!KIND_RULES[kind]) return reject("unknown_kind");
    if (s.phase !== "fight" || now < (s.fightAt || 0) - FIGHT_EARLY_TOLERANCE_MS) {
      return reject("not_fighting");
    }
    const def = partner.s;
    if ((s.hp ?? 1) <= 0 || (def.hp ?? 1) <= 0) return reject("already_ko");
    if (now - (s.lastStateAt || 0) > ATTACKER_STATE_FRESH_MS) return reject("stale_attacker_state");
    if (now - (def.lastStateAt || 0) > DEFENDER_STATE_FRESH_MS) return reject("stale_defender_state");
    if (now - (s.lastHitAt || 0) < GLOBAL_HIT_GAP_MS) return reject("cooldown");
    if (now - ((s.lastHitKindAt || {})[kind] || 0) < KIND_RULES[kind].cooldownMs) {
      return reject("cooldown");
    }
    // Attack evidence: the animation/cast must have been seen in state.
    // It is consumed below on an accepted hit, so one swing/cast can
    // never feed a second hit; a fresh claim is required per hit.
    if (kind === "proj") {
      if (!s.paidCastAt || now - s.paidCastAt > CAST_EVIDENCE_MS) {
        return reject("no_paid_cast");
      }
    } else if (!((s.lastActAt || {})[kind]) ||
               now - s.lastActAt[kind] > ACT_EVIDENCE_MS) {
      return reject("no_attack_act");
    }
    // Range + facing from last known (movement-clamped) positions. The
    // defender must be in front of the attacker (melee: current face;
    // proj: the face the cast was paid in), within a small overlap
    // tolerance for cross-through/latency. Behind-the-back hits reject.
    const attPos = s.pos || SPAWN[s.side] || SPAWN[1];
    const defPos = def.pos || SPAWN[def.side] || SPAWN[2];
    const hitFace = kind === "proj" ? (s.castFace === -1 ? -1 : 1)
      : (s.face === -1 ? -1 : 1);
    const dx = (defPos.x - attPos.x) * hitFace;
    const dz = Math.abs(defPos.z - attPos.z);
    const dy = Math.abs((defPos.y || 0) - (attPos.y || 0));
    if (kind === "proj") {
      if (dx < -PROJ_FACING_TOLERANCE ||
          Math.hypot(defPos.x - attPos.x, defPos.z - attPos.z) > 12.5 ||
          dz > 1.144 + 0.8) return reject("out_of_range");
    } else {
      if (dx < -MELEE_FACING_TOLERANCE || dx > meleeReach(s, kind) ||
          dz > 1.144 + RANGE_SLACK_Z || dy > 1.83 + RANGE_SLACK_Y) {
        return reject("out_of_range");
      }
    }
    // Accepted: consume the evidence/cast that paid for this hit.
    if (kind === "proj") s.paidCastAt = 0;
    else s.lastActAt[kind] = 0;

    // Damage: exact formula, server-side combo + block factors.
    // Claimed dmg/kx/kz/launch are ignored entirely.
    if (now - (s.comboAt || 0) > 1250) s.comboCount = 0;
    let dmg = formulaDamage(s, kind);
    if ((s.comboCount || 0) >= 3) dmg *= 0.85;
    const blocking = def.act === "block" || def.blockFlag === true ||
      now < (def.blockingUntil || 0);
    let guardBreak = false;
    if (blocking && kind !== "light" && (def.compute ?? 20) < 8) guardBreak = true;
    const blocked = blocking && !guardBreak;
    if (blocked) dmg *= 0.14;
    else if (guardBreak) dmg *= 0.65;
    dmg = r2(dmg);

    def.hp = Math.max(0, r2((def.hp ?? baseHp(def.model)) - dmg));
    // Compute economy, mirrored from client applyDamage.
    s.compute = Math.min(100, r2((s.compute ?? 20) +
      dmg * (s.weapon === "gloves" && kind === "light" ? 1.3 : 0.85)));
    def.compute = Math.min(100, Math.max(0, r2((def.compute ?? 20) +
      dmg * 0.45 - (blocking ? (kind === "light" ? 3 : 8) : 0))));
    if (!blocked) {
      s.comboCount = (s.comboCount || 0) + 1;
      s.comboAt = now;
    }
    s.lastHitAt = now;
    s.lastHitKindAt = s.lastHitKindAt || {};
    s.lastHitKindAt[kind] = now;
    this.save(ws, s);
    this.save(partner.ws, def);

    const knock = KIND_RULES[kind].knock;
    const snap = this.snapshot({ ws, s }, partner);
    const common = {
      kind, dmg, blocked, guardBreak,
      kx: hitFace * knock.kx,
      kz: (defPos.z >= attPos.z ? 1 : -1) * knock.kz,
      launch: knock.launch,
      from: s.side, round: s.round || 1, serverTs: now, ...snap,
    };
    // Defender applies knockback + sets hp from the frame (never
    // subtracts dmg locally). Attacker gets the same authoritative
    // numbers as confirmation. No extra round trip was added: this is
    // the relay the hit always took.
    this.send(partner.ws, { t: "hit", ...common });
    this.send(ws, { t: "hit_confirmed", ...common });

    if (def.hp <= 0) this.endRound({ ws, s }, partner, "ko", now);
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

    // Server clock decides round/match phase before handling the frame.
    if (s.mode === "matched") this.evaluateMatch({ ws, s }, now);

    switch (m.t) {
      case "hello": {
        // Loadout/handle lock once offered/matched: no mid-match swaps.
        if (s.mode !== "offered" && s.mode !== "matched") {
          s.handle = cleanHandle(m.handle);
          s.model = MODELS[m.model] ? m.model : "claude";
          s.weapon = pick(WEAPONS, m.weapon, "blaster");
          s.colorway = num(m.colorway, 0, 7, 0) | 0;
          s.arena = pick(ARENAS, m.arena, "claude");
        }
        s.hello = true;
        this.save(ws, s);
        const c = this.counts();
        this.send(ws, { t: "welcome", protocol: PROTOCOL, id: s.id, online: c.online, queued: c.queued });
        this.broadcastPresence(true);
        break;
      }
      case "queue": {
        if (!s.hello || s.mode === "matched" || s.mode === "offered") break;
        // A fresh manual queue (not already queued) clears any expired-
        // offer avoidance: re-queueing by hand is an explicit choice.
        if (s.mode !== "queued") { s.avoidId = null; s.avoidUntil = 0; }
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
          s.avoidId = null;
          s.avoidUntil = 0;
          this.save(ws, s);
          this.send(ws, { t: "queue_cancelled" });
          this.broadcastPresence(true);
        }
        break;
      }
      case "accept": {
        if (s.mode !== "offered") break;
        // Stale accept for a previous offer must not act on a fresh one.
        if (m.matchId && m.matchId !== s.matchId) break;
        if (now > (s.offerExpires || 0)) {
          // Late accept: BOTH sides re-queue server-side (accepter was
          // willing, keeps front priority); client queue UI is truth.
          this.expireOffer({ ws, s }, now, s.id);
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
        if (s.mode !== "offered") break;
        // A client-side offer timeout firing late must not kill the
        // fresh offer this player was just re-matched into.
        if (m.matchId && m.matchId !== s.matchId) break;
        this.dissolve(s, ws, "declined", true);
        break;
      }
      case "state": {
        if (s.mode !== "matched") break;
        this.onState(ws, s, m, now);
        break;
      }
      case "hit": {
        if (s.mode !== "matched") { this.error(ws, s, "hit_rejected", "not_matched"); break; }
        this.onHit(ws, s, m, now);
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
        if (s.mode !== "matched" || s.phase !== "matchOver") {
          this.error(ws, s, "rematch_rejected", "match_not_over");
          break;
        }
        s.rematch = true;
        this.save(ws, s);
        const partner = this.partnerOf(s);
        if (!partner) break;
        if (partner.s.rematch) {
          const matchId = id(); // fresh match, fresh result slot
          s.matchId = matchId;
          partner.s.matchId = matchId;
          this.save(ws, s);
          this.save(partner.ws, partner.s);
          this.startMatch({ ws, s }, partner);
        } else this.send(partner.ws, { t: "rematch_offer" });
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
    if (s.mode === "matched") {
      // A timeout/round transition may be due first; declare it, then
      // the disconnect forfeits whatever match remains.
      this.evaluateMatch({ ws, s }, Date.now());
      const fresh = ws.deserializeAttachment() || s;
      this.dissolve(fresh, ws, "disconnected", false);
    }
    else if (s.mode === "offered") this.dissolve(s, ws, "disconnected", true);
    else this.broadcastPresence(true);
  }
  async webSocketError(ws) { return this.webSocketClose(ws); }
}
