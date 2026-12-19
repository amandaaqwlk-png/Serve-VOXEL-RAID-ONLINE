'use strict';
/**
 * VOXEL RAID — SERVIDOR DO JOGO ONLINE (Node 18+, npm i ws)
 * Salas 5v5, rodadas com fase de compra de 20s (parede invisível), dinheiro, armas, kills.
 * O SERVIDOR calcula dano, distância, dinheiro e quem está vivo. O cliente só pede ("atirei no alvo X").
 * Anti-cheat integrado (anticheat-core.js): regras + IA + ban.
 *
 * Rodar:  AC_ADMIN_SECRET=segredo-longo AC_IP_SALT=outro-segredo node game-server.js
 */
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { AntiCheat } = require('./anticheat-core');

function start(opts = {}) {
  const cfg = Object.assign({
    port: Number(process.env.PORT || 8080), buyMs: 20000, liveMs: 120000, endMs: 5000, winRounds: 6,
    maxPlayers: 10, minPlayers: 2, tickMs: 50, startMoney: 800, winMoney: 3000, loseMoney: 2400,
    killMoney: 300, hp: 100, half: 100, spawnX: 40, headMul: 2.5, maxMoney: 16000,
  }, opts);
  const acOpts = { buyPhaseMs: cfg.buyMs };
  if (cfg.dataDir) acOpts.dataDir = cfg.dataDir;
  if (cfg.adminSecret) acOpts.adminSecret = cfg.adminSecret;
  if (cfg.acOpts) Object.assign(acOpts, cfg.acOpts);
  const ac = new AntiCheat(acOpts);
  const W = ac.cfg.weapons;
  const rooms = new Map(), socks = new Map();
  const now = () => Date.now();
  const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const bcast = (r, o) => { const s = JSON.stringify(o); for (const p of r.players.values()) if (p.ws.readyState === 1) p.ws.send(s); };
  const num = (v, a, b) => Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : 0;

  /* ---------------- salas ---------------- */
  function findRoom(want) {
    if (want) { let r = rooms.get(want); if (!r) rooms.set(want, r = newRoom(want)); return r.players.size < cfg.maxPlayers ? r : null; }
    for (const r of rooms.values()) if (!r.priv && r.players.size < cfg.maxPlayers) return r;
    const id = 'sala-' + crypto.randomBytes(3).toString('hex'); const r = newRoom(id); rooms.set(id, r); return r;
  }
  const newRoom = id => ({ id, priv: false, players: new Map(), phase: 'waiting', phaseEnd: 0, round: 0, score: { A: 0, B: 0 } });

  function spawnFor(r, p) {
    const mates = [...r.players.values()].filter(q => q.team === p.team), i = mates.indexOf(p);
    return { x: (p.team === 'A' ? -cfg.spawnX : cfg.spawnX) + (p.team === 'A' ? 1 : -1) * 0, y: 0, z: (i - (mates.length - 1) / 2) * 2.5, yaw: p.team === 'A' ? 90 : 270 };
  }
  function startRound(r) {
    r.round++; r.phase = 'buy'; r.phaseEnd = now() + cfg.buyMs;
    const money = {};
    for (const p of r.players.values()) {
      if (!p.alive) { p.loadout = new Set(['faca', 'pistola']); p.cur = 'pistola'; }
      p.alive = true; p.hp = cfg.hp; p.roundKills = 0;
      p.mag = {}; for (const w of p.loadout) p.mag[w] = W[w].mag; p.reload = {};
      const s = spawnFor(r, p); p.spawn = s; p.x = s.x; p.y = s.y; p.z = s.z;
      money[p.id] = p.money;
    }
    ac.onRoundStart(money);
    for (const p of r.players.values()) {
      ac.setSpawn(p.id, p.spawn); ac.onSpawn(p.id);
      send(p.ws, { t: 'round', phase: 'buy', round: r.round, buyMs: cfg.buyMs, spawn: p.spawn, money: p.money, loadout: [...p.loadout], cur: p.cur, score: r.score, team: p.team });
    }
  }
  function endRound(r, winner) {
    r.phase = 'end'; r.phaseEnd = now() + cfg.endMs; if (winner) r.score[winner]++;
    for (const p of r.players.values()) { p.money = Math.min(cfg.maxMoney, p.money + (p.team === winner ? cfg.winMoney : cfg.loseMoney)); }
    bcast(r, { t: 'round-end', winner, score: r.score });
  }
  function checkEnd(r) {
    if (r.phase !== 'live') return;
    const alive = { A: 0, B: 0 }; for (const p of r.players.values()) if (p.alive) alive[p.team]++;
    if (!alive.A && !alive.B) endRound(r, null); else if (!alive.A) endRound(r, 'B'); else if (!alive.B) endRound(r, 'A');
  }
  function tickRoom(r) {
    const t = now(); const n = r.players.size;
    if (r.phase === 'waiting') { if (n >= cfg.minPlayers) startRound(r); return; }
    if (n < cfg.minPlayers) { r.phase = 'waiting'; r.score = { A: 0, B: 0 }; r.round = 0; bcast(r, { t: 'waiting' }); return; }
    if (r.phase === 'buy' && t >= r.phaseEnd) { r.phase = 'live'; r.phaseEnd = t + cfg.liveMs; bcast(r, { t: 'live', liveMs: cfg.liveMs }); }
    else if (r.phase === 'live' && t >= r.phaseEnd) {
      const a = { A: 0, B: 0 }; for (const p of r.players.values()) if (p.alive) a[p.team] += p.hp;
      endRound(r, a.A > a.B ? 'A' : 'B');
    } else if (r.phase === 'end' && t >= r.phaseEnd) {
      if (r.score.A >= cfg.winRounds || r.score.B >= cfg.winRounds) {
        bcast(r, { t: 'match-end', score: r.score, winner: r.score.A > r.score.B ? 'A' : 'B' });
        r.score = { A: 0, B: 0 }; r.round = 0; for (const p of r.players.values()) { p.money = cfg.startMoney; p.alive = false; p.loadout = new Set(['faca', 'pistola']); p.cur = 'pistola'; p.kills = p.deaths = 0; }
      }
      startRound(r);
    }
    bcast(r, { t: 'snap', ts: t, left: Math.max(0, r.phaseEnd - t), phase: r.phase, players: [...r.players.values()].map(p => ({ id: p.id, x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2), yaw: p.yaw, pitch: p.pitch, hp: p.hp, a: p.alive ? 1 : 0, w: p.cur, tm: p.team })) });
  }

  /* ---------------- conexão ---------------- */
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/admin-token') {                   // gera token de admin pelo navegador (precisa da senha AC_ADMIN_SECRET)
      const key = u.searchParams.get('key') || '', sec = ac.cfg.adminSecret || '';
      const id = String(u.searchParams.get('id') || '').slice(0, 40).replace(/[^\w.-]/g, '_');
      const ok = id && sec && key.length === sec.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(sec));
      if (!ok) return void setTimeout(() => { res.statusCode = 403; res.end('negado'); }, 1000);
      res.setHeader('cache-control', 'no-store'); return void res.end(ac.adminToken(id, 30 * 86400));
    }
    if (u.pathname === '/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, rooms: rooms.size, players: socks.size, bans: Object.keys(ac.bans.ids).length })); }
    else { res.statusCode = 404; res.end(); }
  });
  const wss = new WebSocketServer({ server, maxPayload: 4096 });

  ac.on('enforce', ({ id, action, reason }) => {
    const ws = socks.get(id); console.log(`[ANTICHEAT] ${action.toUpperCase()} ${id}: ${reason}`);
    if (!ws) return;
    send(ws, { t: action === 'ban' ? 'banned' : 'kicked', reason }); setTimeout(() => ws.close(4003, action), 150);
  });
  ac.on('daily', r => console.log('[ANTICHEAT] treino diário', JSON.stringify(r)));

  wss.on('connection', (ws, req) => {
    const q = new URL(req.url, 'http://x').searchParams;
    const id = String(q.get('pid') || 'p-' + crypto.randomBytes(4).toString('hex')).slice(0, 40).replace(/[^\w.-]/g, '_');
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const j = ac.join({ id, deviceId: (q.get('dev') || '').slice(0, 64), ip, adminToken: q.get('tok') || '' });
    if (!j.ok) { send(ws, { t: 'banned', reason: j.reason }); return ws.close(4003); }
    if (socks.has(id)) { send(ws, { t: 'error', msg: 'já conectado' }); return ws.close(4009); }
    socks.set(id, ws);
    const sk = crypto.randomBytes(16).toString('hex'); let lastSeq = 0, bad = 0, me = null, cnt = 0, alive = true;
    const rl = setInterval(() => { cnt = 0; }, 1000), hb = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 15000);
    ws.on('pong', () => { alive = true; });
    send(ws, { t: 'hello', sk, admin: j.admin, id });

    ws.on('message', raw => {
      if (++cnt > 100) return ws.close(4008);
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (!m || !m.d || typeof m.d !== 'object') return;
      const mac = crypto.createHmac('sha256', sk).update(m.s + '|' + JSON.stringify(m.d)).digest('hex').slice(0, 16);
      if (!(m.s > lastSeq) || mac !== m.m) { if (++bad >= 5) ac._flag(ac.players.get(id), 'packet-forge', 8, {}); return; }
      lastSeq = m.s; handle(m.d);
    });
    ws.on('close', () => {
      clearInterval(rl); clearInterval(hb); ac.leave(id); if (socks.get(id) === ws) socks.delete(id);
      if (me) { me.room.players.delete(id); bcast(me.room, { t: 'left', id }); checkEnd(me.room); if (!me.room.players.size) rooms.delete(me.room.id); }
    });

    function handle(d) {
      const t = now();
      if (d.t === 'tel') return ac.onTelemetry(id, d);
      if (d.t === 'join') {
        if (me) return;
        const r = findRoom(d.room ? String(d.room).slice(0, 20) : null);
        if (!r) return send(ws, { t: 'error', msg: 'sala cheia' });
        const cA = [...r.players.values()].filter(p => p.team === 'A').length, cB = r.players.size - cA;
        me = { id, ws, room: r, name: String(d.name || 'Jogador').replace(/[^\w \-À-ÿ]/g, '').slice(0, 16) || 'Jogador', team: cA <= cB ? 'A' : 'B',
          x: 0, y: 0, z: 0, yaw: 0, pitch: 0, hp: cfg.hp, alive: false, money: cfg.startMoney, loadout: new Set(['faca', 'pistola']), cur: 'pistola',
          mag: {}, reload: {}, lastShot: {}, kills: 0, deaths: 0, god: false, admin: j.admin, stateOk: 0 };
        r.players.set(id, me);
        send(ws, { t: 'joined', room: r.id, team: me.team, players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team })), weapons: W, cfg: { buyMs: cfg.buyMs, buyRadius: ac.cfg.buyRadius } });
        bcast(r, { t: 'player', id, name: me.name, team: me.team });
        return;
      }
      if (!me) return;
      const r = me.room;
      switch (d.t) {
        case 'state': {
          ac.onState(id, d);                                   // o anti-cheat vê o que o cliente ALEGA
          if (!me.alive || ![d.x, d.y, d.z].every(Number.isFinite)) break;
          let x = num(d.x, -cfg.half, cfg.half), y = num(d.y, -10, 80), z = num(d.z, -cfg.half, cfg.half);
          if (r.phase === 'buy') {                             // parede invisível: o servidor também prende
            const dx = x - me.spawn.x, dz = z - me.spawn.z, dd = Math.hypot(dx, dz), R = ac.cfg.buyRadius;
            if (dd > R) { x = me.spawn.x + dx / dd * R; z = me.spawn.z + dz / dd * R; if (t - me.stateOk > 300) { me.stateOk = t; send(ws, { t: 'pos', x, y, z }); } }
          }
          me.x = x; me.y = y; me.z = z; me.yaw = num(d.yaw, -720, 720); me.pitch = num(d.pitch, -90, 90);
          break;
        }
        case 'buy': {
          const w = W[d.item]; let ok = false, why = '';
          if (!w) why = 'item'; else if (me.loadout.has(d.item)) why = 'já tem';
          else {
            const rep = ac.onBuy(id, d.item);                  // regras: fase, preço, dinheiro (flag se impossível)
            if (r.phase !== 'buy' || !me.alive) why = 'fase'; else if (me.money < w.price && !me.admin) why = 'dinheiro';
            else if (rep.ok !== false) { ok = true; if (!me.admin) me.money -= w.price; me.loadout.add(d.item); me.mag[d.item] = w.mag; me.cur = d.item; }
          }
          send(ws, { t: 'buy-result', item: d.item, ok, why, money: me.money, loadout: [...me.loadout], cur: me.cur });
          break;
        }
        case 'switch': if (me.loadout.has(d.w)) { me.cur = d.w; } break;
        case 'reload': {
          const w = W[d.w]; if (!w || !me.loadout.has(d.w)) break;
          ac.onReload(id, d.w); me.reload[d.w] = t + w.reloadMs * 0.7; me.mag[d.w] = w.mag; break;
        }
        case 'shoot': {
          const w = W[d.w];
          if (!w) { ac.onShoot(id, { w: String(d.w) }); break; }
          const minIv = 60000 / w.rpm * 0.7, tgt = d.target ? r.players.get(String(d.target)) : null;
          const ready = r.phase === 'live' && me.alive && me.loadout.has(d.w) && t >= (me.reload[d.w] || 0) && (me.mag[d.w] ?? w.mag) > 0 && t - (me.lastShot[d.w] || 0) >= minIv;
          me.lastShot[d.w] = t; if (isFinite(w.mag) && ready) me.mag[d.w]--;
          let hit = false, head = false, dmg = 0, dist = 0;
          if (ready && tgt && tgt.alive && tgt.team !== me.team) {
            dist = Math.hypot(me.x - tgt.x, me.y - tgt.y, me.z - tgt.z);
            if (dist <= w.range * 1.1 + 2) {                   // +2 = folga de lag
              hit = true; head = !!d.head; dmg = Math.round(w.dmg * (head ? cfg.headMul : 1)); dist = Math.min(dist, w.range * 1.1);
            }
          }
          ac.onShoot(id, { w: d.w, hit, head, dmg, dist });
          if (!hit) break;
          if (!tgt.god) tgt.hp -= dmg;
          send(tgt.ws, { t: 'hurt', from: id, dmg, hp: Math.max(0, tgt.hp) });
          bcast(r, { t: 'hit', from: id, to: tgt.id, dmg, head, hp: Math.max(0, tgt.hp) });
          if (tgt.hp <= 0) {
            tgt.alive = false; tgt.hp = 0; tgt.deaths++; me.kills++; me.money = Math.min(cfg.maxMoney, me.money + cfg.killMoney);
            bcast(r, { t: 'kill', killer: id, victim: tgt.id, w: d.w, head }); checkEnd(r);
          }
          break;
        }
        case 'admin': {
          if (!ac.isAdmin(id)) { ac._flag(ac.players.get(id), 'fake-admin', 6, { cmd: d.cmd }); break; }   // só admin real (token no servidor)
          const tg = d.arg != null ? r.players.get(String(d.arg)) : null;
          if (d.cmd === 'kick' && tg) { send(tg.ws, { t: 'kicked', reason: 'removido por admin' }); tg.ws.close(4003); }
          else if (d.cmd === 'ban') ac.banManual(String(d.arg), 'banido por admin');
          else if (d.cmd === 'unban') send(ws, { t: 'admin-result', cmd: 'unban', ok: ac.unban(String(d.arg)) });
          else if (d.cmd === 'god') { me.god = !me.god; send(ws, { t: 'admin-result', cmd: 'god', on: me.god }); }
          else if (d.cmd === 'money') me.money = Math.min(cfg.maxMoney, me.money + (Number(d.arg) || 0));
          else if (d.cmd === 'heal') { me.hp = cfg.hp; }
          else if (d.cmd === 'endround' && r.phase === 'live') endRound(r, me.team);
          break;
        }
      }
    }
  });

  const iv = [setInterval(() => { for (const r of rooms.values()) tickRoom(r); }, cfg.tickMs),
    setInterval(() => ac.tick(), 1000), setInterval(() => ac.save(), 600000), setInterval(() => ac.dailyTrain(), 86400000)];
  return new Promise(res => server.listen(cfg.port, () => {
    console.log('Voxel Raid server na porta', cfg.port);
    res({ ac, rooms, cfg, wss, close: () => { iv.forEach(clearInterval); ac.save(); wss.clients.forEach(c => c.terminate()); server.close(); } });
  }));
}

if (require.main === module) { start().then(s => process.on('SIGINT', () => { s.close(); process.exit(); })); }
module.exports = { start };
