const express = require('express'), http = require('http'), fs = require('fs'), path = require('path');
const { Server } = require('socket.io');
const app = express(), srv = http.createServer(app);
const io = new Server(srv, { cors: { origin: '*' }, pingInterval: 5000, pingTimeout: 8000 });
app.get('/', (q, r) => r.sendFile(path.join(__dirname, 'index.html')));

// ---------- persistence (leaderboard + match history) ----------
const DB = path.join(__dirname, 'data.json');
let db = { players: {}, history: [] };
try { db = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch (e) {}
const save = () => fs.writeFile(DB, JSON.stringify(db), () => {});

const rooms = new Map();
const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => { let c; do { c = Array.from({ length: 5 }, () => A[Math.random() * A.length | 0]).join(''); } while (rooms.has(c)); return c; };
const clamp = (v, a, b, d) => { v = Number(v); return isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
const dist = (a, b) => { const R = 6371000, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };

const pub = r => ({ code: r.code, host: r.host, mode: r.mode, set: r.set, state: r.state, startAt: r.startAt, hideUntil: r.hideUntil,
  endsAt: r.endsAt, result: r.result, now: Date.now(),
  players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, avatar: p.avatar, role: r.state === 'lobby' ? null : p.role,
    alive: p.alive, online: p.online, share: p.share, tags: p.tags })) });
const send = r => io.to(r.code).emit('room', pub(r));
const sys = (r, text) => { const m = { sys: 1, text, t: Date.now() }; r.chat.push(m); r.chat = r.chat.slice(-60); io.to(r.code).emit('chat', m); };
const getRoom = s => rooms.get(s.data.room);
const me = (r, s) => r && r.players.get(s.data.pid);

function makeRoom(host, priv, mode) {
  const r = { code: newCode(), host: host.id, mode: mode || 'classic', priv, state: 'lobby', players: new Map(), chat: [],
    set: { duration: 10, hunters: 1, radius: 30, hide: 30, reveal: 60 }, startAt: 0, hideUntil: 0, endsAt: 0, result: null };
  rooms.set(r.code, r); return r;
}
function addPlayer(r, s) {
  r.players.set(s.data.pid, { id: s.data.pid, name: s.data.name, avatar: s.data.avatar, sid: s.id, online: true, role: null,
    alive: true, pos: null, share: true, tags: 0 });
  s.join(r.code); s.data.room = r.code; sys(r, `${s.data.name} joined`);
}
function removePlayer(r, pid) {
  const p = r.players.get(pid); if (!p) return;
  r.players.delete(pid); sys(r, `${p.name} left`);
  if (!r.players.size) return rooms.delete(r.code);
  if (r.host === pid) { r.host = [...r.players.keys()][0]; sys(r, `${r.players.get(r.host).name} is now host`); }
  if (r.state === 'playing') check(r);
  send(r);
}
function check(r) {
  if (r.state !== 'playing' && r.state !== 'countdown') return;
  const ps = [...r.players.values()];
  if (!ps.some(p => p.role === 'runner')) end(r, 'hunters');
  else if (!ps.some(p => p.role === 'hunter')) end(r, 'runners');
}
function end(r, winner) {
  if (r.state === 'ended') return;
  r.state = 'ended'; r.result = { winner, at: Date.now() };
  for (const p of r.players.values()) {
    const s = db.players[p.id] || (db.players[p.id] = { name: p.name, games: 0, wins: 0, tags: 0 });
    s.name = p.name; s.games++; s.tags += p.tags;
    if ((winner === 'hunters' && p.role === 'hunter') || (winner === 'runners' && p.role === 'runner')) s.wins++;
  }
  db.history.unshift({ t: Date.now(), mode: r.mode, winner, ids: [...r.players.keys()], n: r.players.size, code: r.code });
  db.history = db.history.slice(0, 200); save(); send(r);
}

io.on('connection', s => {
  io.emit('online', io.engine.clientsCount);
  s.on('hello', (d, ack) => {
    if (!d || !d.id) return;
    s.data.pid = String(d.id).slice(0, 64); s.data.name = String(d.name || 'Player').slice(0, 14); s.data.avatar = clamp(d.av, 0, 9, 0);
    for (const r of rooms.values()) { const p = r.players.get(s.data.pid);
      if (p) { p.sid = s.id; p.online = true; p.name = s.data.name; p.avatar = s.data.avatar; s.join(r.code); s.data.room = r.code;
        s.emit('chatlog', r.chat); sys(r, `${p.name} reconnected`); send(r); break; } }
    ack && ack({ ok: true });
  });
  s.on('profile', d => { s.data.name = String(d.name || 'Player').slice(0, 14); s.data.avatar = clamp(d.av, 0, 9, 0);
    const r = getRoom(s), p = me(r, s); if (p) { p.name = s.data.name; p.avatar = s.data.avatar; send(r); } });

  s.on('create', (d, ack) => {
    if (!s.data.pid || getRoom(s)) return ack && ack({ err: 'Leave your current room first' });
    const r = makeRoom({ id: s.data.pid }, d.priv !== false, ['classic', 'team', 'infection', 'custom'].includes(d.mode) ? d.mode : 'classic');
    addPlayer(r, s); send(r); ack && ack({ ok: true });
  });
  s.on('join', (d, ack) => {
    if (!s.data.pid || getRoom(s)) return ack && ack({ err: 'Leave your current room first' });
    const r = rooms.get(String(d.code || '').toUpperCase().trim());
    if (!r) return ack && ack({ err: 'Room not found' });
    if (r.state !== 'lobby') return ack && ack({ err: 'Game already started' });
    if (r.players.size >= 20) return ack && ack({ err: 'Room is full (20)' });
    addPlayer(r, s); send(r); ack && ack({ ok: true });
  });
  s.on('quick', (d, ack) => {
    if (!s.data.pid || getRoom(s)) return ack && ack({ err: 'Leave your current room first' });
    let r = [...rooms.values()].find(x => !x.priv && x.state === 'lobby' && x.players.size < 20) || makeRoom({ id: s.data.pid }, false, 'classic');
    addPlayer(r, s); send(r); ack && ack({ ok: true });
  });
  s.on('settings', d => {
    const r = getRoom(s); if (!r || r.host !== s.data.pid || r.state !== 'lobby') return;
    if (['classic', 'team', 'infection', 'custom'].includes(d.mode)) r.mode = d.mode;
    r.set = { duration: clamp(d.duration, 1, 120, 10), hunters: clamp(d.hunters, 1, 10, 1) | 0, radius: clamp(d.radius, 5, 500, 30), hide: clamp(d.hide, 0, 300, 30), reveal: clamp(d.reveal, 0, 600, 60) };
    send(r);
  });
  s.on('start', (d, ack) => {
    const r = getRoom(s); if (!r || r.host !== s.data.pid || r.state !== 'lobby') return;
    const ps = [...r.players.values()];
    if (ps.length < 2) return ack && ack({ err: 'Need at least 2 players' });
    ps.sort(() => Math.random() - .5);
    let h = r.mode === 'infection' ? 1 : r.mode === 'team' ? Math.floor(ps.length / 2) : Math.min(r.set.hunters, ps.length - 1);
    ps.forEach((p, i) => { p.role = i < h ? 'hunter' : 'runner'; p.alive = true; p.tags = 0; p.pos = null; });
    r.state = 'countdown'; r.startAt = Date.now() + 10000; r.hideUntil = r.startAt + r.set.hide * 1000;
    r.endsAt = r.startAt + r.set.duration * 60000; r.result = null;
    sys(r, `Game starting – ${h} hunter(s)`); send(r); ack && ack({ ok: true });
  });
  s.on('loc', d => {
    const r = getRoom(s), p = me(r, s); if (!p || !p.share || !d || !isFinite(d.lat) || !isFinite(d.lng)) return;
    p.pos = { lat: +d.lat, lng: +d.lng, t: Date.now() };
  });
  s.on('share', on => { const r = getRoom(s), p = me(r, s); if (!p) return; p.share = !!on; if (!on) p.pos = null; send(r); });
  s.on('tag', (id, ack) => {
    const r = getRoom(s), p = me(r, s), t = r && r.players.get(id);
    const no = m => ack && ack({ err: m });
    if (!p || !t || r.state !== 'playing') return no('Not possible now');
    if (Date.now() < r.hideUntil) return no('Runners are still hiding');
    if (p.role !== 'hunter' || t.role !== 'runner') return no('Invalid target');
    if (!p.pos || !t.pos || Date.now() - p.pos.t > 20000 || Date.now() - t.pos.t > 20000) return no('Location data unavailable');
    const d = dist(p.pos, t.pos); if (d > r.set.radius) return no(`Too far (${Math.round(d)} m)`);
    p.tags++;
    if (r.mode === 'infection') t.role = 'hunter'; else { t.role = 'out'; t.alive = false; }
    sys(r, `🎯 ${p.name} ${r.mode === 'infection' ? 'infected' : 'caught'} ${t.name}`);
    io.to(r.code).emit('event', { type: 'tag', by: p.name, who: t.name, target: t.id });
    check(r); send(r); ack && ack({ ok: true });
  });
  s.on('chat', text => {
    const r = getRoom(s), p = me(r, s); if (!p) return;
    const m = { id: p.id, name: p.name, avatar: p.avatar, text: String(text).slice(0, 200), t: Date.now() };
    r.chat.push(m); r.chat = r.chat.slice(-60); io.to(r.code).emit('chat', m);
  });
  s.on('again', () => {
    const r = getRoom(s); if (!r || r.host !== s.data.pid || r.state !== 'ended') return;
    r.state = 'lobby'; r.result = null; r.players.forEach(p => { p.role = null; p.alive = true; p.pos = null; p.tags = 0; }); send(r);
  });
  s.on('leave', () => { const r = getRoom(s); if (!r) return; s.leave(r.code); s.data.room = null; removePlayer(r, s.data.pid); });
  s.on('stats', (d, ack) => {
    const id = s.data.pid;
    ack && ack({ me: db.players[id] || { games: 0, wins: 0, tags: 0 },
      board: Object.values(db.players).sort((a, b) => b.wins - a.wins || b.tags - a.tags).slice(0, 10),
      history: db.history.filter(h => h.ids.includes(id)).slice(0, 10) });
  });
  s.on('disconnect', () => {
    io.emit('online', io.engine.clientsCount);
    const r = getRoom(s), p = me(r, s); if (!p || p.sid !== s.id) return;
    p.online = false; send(r);
    setTimeout(() => { const q = r.players.get(p.id); if (q && !q.online) removePlayer(r, p.id); }, r.state === 'lobby' ? 60000 : 180000);
  });
});

// ---------- game loop ----------
function sendPos(r, now) {
  const all = [...r.players.values()], rv = (r.set.reveal || 0) * 1000, t = now - r.hideUntil;
  const open = rv === 0 || (t >= 0 && t % rv < 10000);
  for (const v of all) {
    if (!v.online) continue;
    const see = v.role === 'hunter' && !open ? all.filter(p => p.role !== 'runner' || p.id === v.id) : all;
    const list = see.filter(p => p.pos && p.share).map(p => ({ id: p.id, lat: p.pos.lat, lng: p.pos.lng }));
    const near = v.role === 'hunter' && v.pos ? all.filter(p => p.role === 'runner' && p.pos && now - p.pos.t < 20000 && dist(v.pos, p.pos) <= r.set.radius).map(p => ({ id: p.id, d: Math.round(dist(v.pos, p.pos)) })) : [];
    io.to(v.sid).emit('pos', { list, near });
  }
}
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) {
    if (r.state === 'countdown' && now >= r.startAt) { r.state = 'playing'; sys(r, 'Hunt started! Runners, hide!'); send(r); }
    if (r.state === 'playing') {
      if (now >= r.endsAt) end(r, 'runners');
      else if (Math.round(now / 1000) % 2 === 0)
      sendPos(r, now);
    }
  }
}, 1000);

const PORT = process.env.PORT || 3000;
srv.listen(PORT, '0.0.0.0', () => console.log(`Manhunt server on http://0.0.0.0:${PORT}`));
