'use strict';
/**
 * VOXEL RAID — ANTI-CHEAT CORE (roda no SERVIDOR)
 * 1) Regras autoritativas (o servidor decide, o cliente só informa)
 * 2) IA "Robô Caçador": baseline estatístico + regressão logística online
 * 3) Banimento por conta + aparelho + IP (hash), com evidências e unban
 * 4) Treino diário automático (dailyTrain) que recalibra os limiares
 * Admin do mod menu: token HMAC verificado NO SERVIDOR (nunca uma flag do cliente).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const DEFAULTS = {
  dataDir: path.join(process.cwd(), 'ac-data'),
  adminSecret: process.env.AC_ADMIN_SECRET || '',
  ipSalt: process.env.AC_IP_SALT || 'TROQUE-ESTE-SALT',
  buyPhaseMs: 20000,      // fase de compra de 20s
  buyGraceMs: 1500,       // tolerância de lag
  settleMs: 1500,         // tolerância após rodada/respawn (cliente ainda está teleportando)
  buyRadius: 6,           // raio da "parede invisível" (unidades do mundo)
  maxSpeed: 8,            // velocidade máx. a pé (unid/s) -> AJUSTE ao seu jogo
  speedTol: 1.4,
  maxStep: 16,            // deslocamento máx. impossível em <1s (teleport)
  maxVSpeed: 14,          // subida máx. (unid/s)
  maxFlightMs: 2500,
  windowMs: 10000,        // janela de análise da IA
  banRisk: 12, kickRisk: 6, riskDecayPerSec: 0.15,
  aiBanMode: 'ban',       // 'ban' | 'kick' (use 'kick' nas 1as semanas se quiser revisar)
  // AJUSTE aos números reais do seu jogo (dano por tiro, cadência em tiros/min, pente, alcance, preço)
  weapons: {
    faca:         { price: 0,    rpm: 120, dmg: 40,  mag: Infinity, range: 3,   reloadMs: 0 },
    pistola:      { price: 200,  rpm: 400, dmg: 25,  mag: 15,       range: 60,  reloadMs: 1500 },
    espingarda:   { price: 1200, rpm: 70,  dmg: 90,  mag: 8,        range: 25,  reloadMs: 2500 },
    metralhadora: { price: 1500, rpm: 700, dmg: 30,  mag: 60,       range: 80,  reloadMs: 3500 },
    rifle:        { price: 2700, rpm: 600, dmg: 36,  mag: 30,       range: 120, reloadMs: 2300 },
    sniper:       { price: 4750, rpm: 45,  dmg: 115, mag: 5,        range: 300, reloadMs: 3000 },
  },
};

const FEATURES = ['speedMean', 'speedMax', 'accuracy', 'headRate', 'fireCV', 'aimSnap', 'violRate'];
const SIGN = [1, 1, 1, 1, -1, 1, 1]; // direção "suspeita" de cada feature
const NF = FEATURES.length;
const MIN_BASE = 50;                 // janelas limpas mínimas antes de a IA agir
const sig = x => 1 / (1 + Math.exp(-x));
const clip = (x, a, b) => Math.max(a, Math.min(b, x));
const dist3 = (a, b) => Math.hypot(a.x - b.x, (a.y || 0) - (b.y || 0), a.z - b.z);

function statUpdate(s, x) {
  s.n++;
  const a = Math.max(1 / s.n, 0.002);           // média móvel exponencial: acompanha o tempo
  const d = x - s.mean;
  s.mean += a * d;
  s.var = (1 - a) * (s.var + a * d * d);
}
const MIN_SD = [0.08, 0.1, 0.05, 0.05, 0.08, 0.05, 0.5];   // desvio mínimo: evita z gigante quando o baseline é 'perfeito demais'
const statZ = (s, x, i) => (x - s.mean) / Math.max(Math.sqrt(s.var), MIN_SD[i]);

class AntiCheat extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.cfg = Object.assign({}, DEFAULTS, opts);
    this.cfg.weapons = Object.assign({}, DEFAULTS.weapons, opts.weapons || {});
    this.now = opts.now || Date.now;
    fs.mkdirSync(this.cfg.dataDir, { recursive: true });
    this.bans = this._load('bans.json', { ids: {}, devices: {}, ips: {}, strikes: {}, today: 0 });
    this.model = this._load('model.json', this._freshModel());
    this.players = new Map();
    this.round = { start: 0 };
  }

  /* ---------------- persistência ---------------- */
  _load(f, def) {
    try { return JSON.parse(fs.readFileSync(path.join(this.cfg.dataDir, f), 'utf8')); } catch { return def; }
  }
  _save(f, obj) {
    const p = path.join(this.cfg.dataDir, f), tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj)); fs.renameSync(tmp, p);
  }
  save() { this._save('bans.json', this.bans); this._save('model.json', this.model); }
  _freshModel() {
    return {
      v: 1, day: 0, labeled: 0, pos: 0, b: -2, w: Array(NF).fill(0),
      stats: Array.from({ length: NF }, () => ({ n: 0, mean: 0, var: 1 })),
      tBan: 0.95, tKick: 0.85, cleanScores: [],
    };
  }

  /* ---------------- admin (mod menu) ---------------- */
  adminToken(adminId, ttlSec = 86400) {
    const exp = Math.floor(this.now() / 1000) + ttlSec;
    const body = `${adminId}.${exp}`;
    return `${body}.${this._mac(body)}`;
  }
  _mac(s) { return crypto.createHmac('sha256', this.cfg.adminSecret).update(s).digest('hex').slice(0, 32); }
  verifyAdmin(id, token) {
    if (!this.cfg.adminSecret || !token) return false;
    const [aid, exp, mac] = String(token).split('.');
    if (!mac || aid !== String(id)) return false;
    if (Number(exp) < this.now() / 1000) return false;
    const good = this._mac(`${aid}.${exp}`);
    return mac.length === good.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good));
  }
  isAdmin(id) { const p = this.players.get(id); return !!(p && p.admin); }

  /* ---------------- entrada / saída ---------------- */
  ipHash(ip) { return crypto.createHash('sha256').update(this.cfg.ipSalt + ip).digest('hex').slice(0, 24); }
  join({ id, deviceId = '', ip = '', adminToken = '' }) {
    id = String(id);
    const ih = this.ipHash(ip);
    const b = this.bans.ids[id] || (deviceId && this.bans.devices[deviceId]) || null;
    const admin = this.verifyAdmin(id, adminToken);
    if (!admin && (b || (ip && this.bans.ips[ih] && this.bans.ips[ih].count >= 3)))
      return { ok: false, reason: (b && b.reason) || 'banido' };
    const now = this.now();
    this.players.set(id, {
      id, deviceId, ih, admin, joinT: now, lastState: 0, lastTel: now, noTelT: 0,
      anchor: null, spawn: null, airSince: 0, lastY: 0,
      risk: 0, riskT: now, hardN: 0, ev: [], hi: 0, mid: 0, kicked: false, banned: false,
      loadout: new Set(['faca', 'pistola']), mag: {}, reloadUntil: {}, lastShot: {}, money: 0,
      win: this._fresh(now), hist: [], cleanWins: 0, flagged: false,
    });
    return { ok: true, admin };
  }
  leave(id) {
    const p = this.players.get(id); if (!p) return;
    this.players.delete(id);
  }

  /* ---------------- eventos do jogo ---------------- */
  onRoundStart(money = {}) {            // chame no início de CADA rodada (começa a fase de compra)
    this.round.start = this.now();
    for (const p of this.players.values()) {
      p.spawn = null; p.anchor = null; p.airSince = 0; p.settleUntil = this.round.start + this.cfg.settleMs;
      if (money[p.id] != null) p.money = money[p.id];
      for (const w of p.loadout) p.mag[w] = this.cfg.weapons[w].mag;
    }
  }
  onSpawn(id) { const p = this.players.get(id); if (p) { p.anchor = null; p.airSince = 0; p.settleUntil = this.now() + this.cfg.settleMs; } } // respawn/teleporte legítimo
  setSpawn(id, pos) { const p = this.players.get(id); if (p) p.spawn = { x: pos.x, y: pos.y || 0, z: pos.z }; } // o SERVIDOR define o spawn (não o cliente)
  banManual(id, reason = 'banido por admin') {
    const p = this.players.get(id), rec = { id, reason, source: 'admin', t: this.now(), evidence: [] };
    this.bans.ids[id] = rec; this.bans.today++;
    if (p) { if (p.deviceId) this.bans.devices[p.deviceId] = rec; p.banned = true; this.emit('enforce', { id, action: 'ban', reason, source: 'admin' }); }
    this._save('bans.json', this.bans);
  }
  setMoney(id, n) { const p = this.players.get(id); if (p) p.money = n; }
  _inBuy(now) { return now - this.round.start <= this.cfg.buyPhaseMs + this.cfg.buyGraceMs; }   // compras: com tolerância de lag
  _inWall(now) { return now - this.round.start <= this.cfg.buyPhaseMs; }                        // parede: acaba exatamente quando o servidor libera

  onState(id, s) {
    const p = this.players.get(id); if (!p || p.banned) return;
    const now = this.now(), c = this.cfg; p.lastState = now;
    if (p.admin) { p.anchor = null; return; }
    if (![s.x, s.y, s.z].every(Number.isFinite)) return this._flag(p, 'bad-packet', 6, {});
    if (now < (p.settleUntil || 0)) { p.anchor = { x: s.x, y: s.y, z: s.z, t: now }; p.lastY = s.y; return; }
    if (!p.spawn) p.spawn = { x: s.x, y: s.y, z: s.z };
    if (this._inWall(now) && Math.hypot(s.x - p.spawn.x, s.z - p.spawn.z) > c.buyRadius)
      this._flag(p, 'buy-wall-bypass', 5, { d: +Math.hypot(s.x - p.spawn.x, s.z - p.spawn.z).toFixed(1) });
    const a = p.anchor;
    if (!a || now - a.t > 1500) { p.anchor = { x: s.x, y: s.y, z: s.z, t: now }; p.lastY = s.y; return; }
    const dt = (now - a.t) / 1000;
    if (dt < 0.25) return;                       // janela mínima: absorve rajadas de lag
    const dh = Math.hypot(s.x - a.x, s.z - a.z), sp = dh / dt, vy = (s.y - a.y) / dt;
    p.win.spSum += sp; p.win.spN++; p.win.spMax = Math.max(p.win.spMax, sp);
    if (dh > c.maxStep && dt < 1) this._flag(p, 'teleport', 4, { dh: +dh.toFixed(1) });
    else if (sp > c.maxSpeed * c.speedTol) this._flag(p, 'speed', 1, { sp: +sp.toFixed(1) });
    if (vy > c.maxVSpeed) this._flag(p, 'fly-up', 2, { vy: +vy.toFixed(1) });
    if (s.g === false) {
      if (!p.airSince) p.airSince = now;
      if (now - p.airSince > c.maxFlightMs && s.y >= p.lastY - 0.01) this._flag(p, 'fly', 2, {});
    } else p.airSince = 0;
    p.lastY = s.y; p.anchor = { x: s.x, y: s.y, z: s.z, t: now };
  }

  onBuy(id, item) {
    const p = this.players.get(id); if (!p || p.admin || p.banned) return { ok: true };
    const w = this.cfg.weapons[item], now = this.now();
    if (!w) { this._flag(p, 'buy-invalid-item', 6, { item }); return { ok: false }; }
    if (!this._inBuy(now)) { this._flag(p, 'buy-outside-phase', 6, { item }); return { ok: false }; }
    if (w.price > p.money) { this._flag(p, 'buy-no-money', 6, { item, price: w.price, money: p.money }); return { ok: false }; }
    p.money -= w.price; p.loadout.add(item); p.mag[item] = w.mag;
    return { ok: true, money: p.money };
  }
  onReload(id, weapon) {
    const p = this.players.get(id), w = this.cfg.weapons[weapon]; if (!p || !w) return;
    p.reloadUntil[weapon] = this.now() + w.reloadMs * 0.7;
    p.mag[weapon] = w.mag;
  }
  onShoot(id, e) {                        // e = {w, hit, head, dmg, dist}
    const p = this.players.get(id); if (!p || p.admin || p.banned) return;
    const w = this.cfg.weapons[e.w], now = this.now();
    if (!w) return this._flag(p, 'shoot-invalid-weapon', 6, { w: e.w });
    if (!p.loadout.has(e.w)) return this._flag(p, 'weapon-not-owned', 6, { w: e.w });
    const last = p.lastShot[e.w] || 0, minIv = 60000 / w.rpm;
    if (last && now - last < minIv * 0.7) this._flag(p, 'fire-rate', 1.5, { iv: now - last, min: Math.round(minIv) });
    if (last) p.win.iv.push(now - last);
    p.lastShot[e.w] = now;
    if (now < (p.reloadUntil[e.w] || 0) || (p.mag[e.w] != null && p.mag[e.w] <= 0)) this._flag(p, 'no-ammo', 1, { w: e.w });   // peso baixo: lag/dessincronia de munição é comum
    else if (isFinite(w.mag)) p.mag[e.w] = (p.mag[e.w] ?? w.mag) - 1;
    if (e.dmg > w.dmg * 4.5) this._flag(p, 'damage', 6, { dmg: e.dmg, max: w.dmg * 4.5 });
    if (e.hit && e.dist > w.range * 1.1) this._flag(p, 'range', 4, { dist: e.dist, range: w.range });
    p.win.shots++; if (e.hit) { p.win.hits++; if (e.head) p.win.heads++; }
  }
  onTelemetry(id, t) {                    // enviado pelo cliente a cada ~5s
    const p = this.players.get(id); if (!p || p.admin) return;
    p.lastTel = this.now();
    if (Number.isFinite(t.snap)) p.win.snap = Math.max(p.win.snap, clip(t.snap, 0, 20000));
    if (Array.isArray(t.tamper)) for (const k of t.tamper.slice(0, 5)) {
      p.tamperN = (p.tamperN || 0) + 1;
      this._flag(p, 'client-' + String(k).slice(0, 24), p.tamperN >= 2 ? 8 : 6, {});
    }
  }

  /* ---------------- risco por regras ---------------- */
  _flag(p, rule, weight, detail) {
    if (p.admin || p.banned) return;
    const now = this.now();
    p.risk = Math.max(0, p.risk - (now - p.riskT) / 1000 * this.cfg.riskDecayPerSec); p.riskT = now;
    p.risk += weight; p.win.viol += weight; p.flagged = true;
    if (weight >= 4) p.hardN++;
    p.ev.push({ t: now, rule, weight, detail }); if (p.ev.length > 60) p.ev.shift();
    const c = this.cfg;
    if ((p.risk >= c.banRisk && p.hardN >= 1) || p.risk >= c.banRisk * 1.5) this._punish(p, 'ban', 'rules');
    else if (p.risk >= c.kickRisk && !p.kicked) this._punish(p, 'kick', 'rules');
  }
  _topRule(p) {
    const t = {}; for (const e of p.ev) t[e.rule] = (t[e.rule] || 0) + e.weight;
    return Object.entries(t).sort((a, b) => b[1] - a[1]).map(x => x[0]).slice(0, 3).join(', ') || 'anomalia';
  }
  _punish(p, action, source, extra = {}) {
    if (p.banned) return;
    const reason = (source === 'ai' ? 'IA: ' : 'Regras: ') + this._topRule(p);
    if (action === 'kick') {
      p.kicked = true; p.risk = 0; p.hardN = 0;
      const s = this.bans.strikes[p.id] = (this.bans.strikes[p.id] || 0) + 1;
      if (s >= 3) return this._punish(p, 'ban', source, extra);
      this.emit('enforce', { id: p.id, action: 'kick', reason, source });
      return;
    }
    p.banned = true;
    const rec = { id: p.id, reason, source, t: this.now(), evidence: p.ev.slice(-25), ai: extra };
    this.bans.ids[p.id] = rec;
    if (p.deviceId) this.bans.devices[p.deviceId] = rec;
    const ip = this.bans.ips[p.ih] || (this.bans.ips[p.ih] = { count: 0 }); ip.count++;
    this.bans.today++;
    if (source === 'rules') for (const z of p.hist) this._trainLR(z, 1);   // só confirmações por regra viram "positivo"
    this._save('bans.json', this.bans);
    this.emit('enforce', { id: p.id, action: 'ban', reason, source });
  }
  unban(id) {                              // revisão humana / falso positivo
    const r = this.bans.ids[id]; delete this.bans.ids[id]; delete this.bans.strikes[id];
    if (r) for (const [k, v] of Object.entries(this.bans.devices)) if (v === r || v.id === id) delete this.bans.devices[k];
    this._save('bans.json', this.bans); return !!r;
  }

  /* ---------------- IA: janelas, features, modelo ---------------- */
  _fresh(now) { return { start: now, spSum: 0, spN: 0, spMax: 0, shots: 0, hits: 0, heads: 0, iv: [], snap: 0, viol: 0 }; }
  _features(w) {
    const mx = this.cfg.maxSpeed, mean = a => a.reduce((x, y) => x + y, 0) / a.length;
    let cv = null;
    if (w.iv.length >= 4) { const m = mean(w.iv); cv = Math.sqrt(mean(w.iv.map(x => (x - m) ** 2))) / (m || 1); }
    return [
      w.spN ? w.spSum / w.spN / mx : null, w.spN ? w.spMax / mx : null,
      w.shots >= 5 ? w.hits / w.shots : null, w.hits >= 3 ? w.heads / w.hits : null,
      cv, w.snap / 2000, w.viol / (this.cfg.windowMs / 60000),
    ];
  }
  _trainLR(z, y) {
    const m = this.model, x = z.map(v => v / 6);
    const p = sig(m.w.reduce((s, wi, i) => s + wi * x[i], m.b)), g = (p - y) * (y ? 5 : 1), lr = 0.05;
    for (let i = 0; i < NF; i++) m.w[i] -= lr * g * x[i];
    m.b -= lr * g; m.labeled++; if (y) m.pos++;
  }
  tick() {                                 // chame a cada ~1s
    const now = this.now();
    for (const p of this.players.values()) {
      if (p.banned) continue;
      if (now - p.win.start >= this.cfg.windowMs) this._closeWindow(p, now);
      if (!p.admin && p.lastState && now - p.joinT > 30000 && now - p.lastTel > 30000 && now - p.noTelT > 10000) {
        p.noTelT = now; this._flag(p, 'no-telemetry', 1.5, {});   // cliente modificado removendo o anti-cheat
      }
    }
  }
  _closeWindow(p, now) {
    const w = p.win; p.win = this._fresh(now);
    if (p.admin || (w.spN < 5 && w.shots < 5)) return;
    if (w.start < this.round.start + this.cfg.buyPhaseMs + this.cfg.buyGraceMs) return;   // fase de compra (parado) não entra na análise nem no baseline
    const m = this.model, f = this._features(w);
    const z = f.map((v, i) => (v == null || m.stats[i].n < MIN_BASE) ? 0 : clip(SIGN[i] * statZ(m.stats[i], v, i), -6, 6));
    let score = 0;
    if (m.stats[0].n >= MIN_BASE) {
      const top = [...z].sort((a, b) => b - a), anomP = sig(((top[0] + top[1]) / 2 - 3.5) / 0.8);
      const lrReady = m.labeled >= 200 && m.pos >= 20;
      score = lrReady ? 0.4 * anomP + 0.6 * sig(m.w.reduce((s, wi, i) => s + wi * z[i] / 6, m.b)) : anomP;
    }
    p.hist.push(z); if (p.hist.length > 6) p.hist.shift();
    p.lastScore = score;
    if (m.stats[0].n >= MIN_BASE) {
      p.hi = score >= m.tBan ? p.hi + 1 : 0;
      p.mid = score >= m.tKick ? p.mid + 1 : 0;
      const info = { score: +score.toFixed(3), z: z.map(v => +v.toFixed(2)), features: FEATURES };
      if (p.hi >= 3) return this._punish(p, this.cfg.aiBanMode === 'ban' ? 'ban' : 'kick', 'ai', info);
      if (p.mid >= 2 && !p.kicked) { p.mid = 0; return this._punish(p, 'kick', 'ai', info); }
    }
    if (w.viol === 0 && score < 0.5) {      // só aprende com janelas limpas (anti-envenenamento)
      f.forEach((v, i) => { if (v != null) statUpdate(m.stats[i], v); });
      m.cleanScores.push(score); if (m.cleanScores.length > 20000) m.cleanScores.shift();
      if (score < 0.2 && Math.random() < 0.05) this._trainLR(z, 0);
    }
  }

  /* ---------------- treino diário ---------------- */
  dailyTrain() {
    const m = this.model, cs = m.cleanScores.slice().sort((a, b) => a - b);
    if (cs.length >= 500) {                 // quanto mais dados limpos, mais o limiar aperta (pega mais, sem falso positivo)
      const q = cs[Math.min(cs.length - 1, Math.floor(cs.length * 0.9999))];
      m.tBan = clip(q + 0.03, 0.88, 0.98); m.tKick = clip(m.tBan - 0.1, 0.75, 0.9);
    }
    m.day++;
    const report = { day: m.day, baselineWindows: m.stats[0].n, labeled: m.labeled, positives: m.pos,
      tBan: +m.tBan.toFixed(3), tKick: +m.tKick.toFixed(3), bansToday: this.bans.today, totalBans: Object.keys(this.bans.ids).length };
    this.bans.today = 0; this.save(); this.emit('daily', report); return report;
  }
}

module.exports = { AntiCheat, DEFAULTS, FEATURES };
