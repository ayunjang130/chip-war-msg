// tools/load-test.js
// A full classroom on one machine: 32 players on 32 separate connections
// (8 companies x 4), a host and a projector - plus a second room running at
// the same time - all playing a whole match while doing everything real
// students do: tapping options, proposing, confirming, chatting, investing,
// refreshing the page, losing Wi-Fi, opening the game in a second tab,
// leaving and joining another room, sending junk.
//
// Checks:
//   - the server never crashes, and stays responsive (ack latency)
//   - how much data each phone receives per second
//   - nobody ever receives an event from a room they are not in
//   - seats: never more than 4 per team, one socket per seat
//   - every match reaches the final standings, worth adds up
//   - v15: students also hold chips back by batch, sell stakes and buy
//     shares back; the second room plays a practice round first
//
// Usage: node tools/load-test.js         (MSX_TIME_SCALE=0.25 by default)
'use strict';
const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const engine = require(path.join(__dirname, '..', 'engine'));

const PORT = 4100 + Math.floor(Math.random() * 400);
const URL = 'http://localhost:' + PORT;
const SCALE = Number(process.env.SCALE || 0.25);
const SEED = Number(process.env.SEED || 7);
const TEAMS = Number(process.env.TEAMS || 8);
const PER_TEAM = Number(process.env.PER_TEAM || 4);
let rnd = SEED;
function rand() {
  rnd = (rnd * 1103515245 + 12345) & 0x7fffffff;
  return rnd / 0x7fffffff;
}
const pick = (a) => a[Math.floor(rand() * a.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
let passes = 0;
function ok(cond, msg) {
  if (cond) passes += 1;
  else {
    problems.push(msg);
    console.log('  FAIL', msg);
  }
}
const stats = { stateMsgs: 0, stateBytes: 0, events: 0, acks: [], badAcks: {}, leaks: [], t0: 0 };

let server = null;
let serverDied = null;
function serverWireBytes() {
  try {
    const m = /wchar: (\d+)/.exec(require('fs').readFileSync('/proc/' + server.pid + '/io', 'utf8'));
    return m ? Number(m[1]) : NaN;
  } catch (e) {
    return NaN;
  }
}
function serverCpuSeconds() {
  try {
    const f = require('fs').readFileSync('/proc/' + server.pid + '/stat', 'utf8').split(') ')[1].split(' ');
    return (Number(f[11]) + Number(f[12])) / 100; // utime + stime, in clock ticks
  } catch (e) {
    return NaN;
  }
}
async function startServer() {
  const prof = process.env.PROFILE ? ['--cpu-prof', '--cpu-prof-dir=' + process.env.PROFILE] : [];
  const serverFile = process.env.SERVER || path.join(__dirname, '..', 'server.js');
  server = spawn(process.execPath, prof.concat([serverFile]), {
    env: { ...process.env, PORT: String(PORT), MSX_TIME_SCALE: String(SCALE), ANTHROPIC_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stderr.on('data', (d) => {
    const s = String(d);
    if (/Error|error/.test(s)) problems.push('server stderr: ' + s.trim().split('\n').slice(0, 3).join(' | '));
    process.stderr.write('[server] ' + s);
  });
  server.on('exit', (code, sig) => (serverDied = 'server exited code=' + code + ' sig=' + sig));
  await new Promise((res) => server.stdout.on('data', (d) => String(d).includes('running') && res()));
}

// State messages carry only the company rows that changed; `order` lists all
// of them. Keep the rest from earlier messages (same as the player page).
function mergeState(s, p) {
  if (!p || !Array.isArray(p.teams) || !p.order) return p;
  if (!p.delta || !s.rows) s.rows = {};
  p.teams.forEach((t) => (s.rows[t.teamId] = t));
  const out = [];
  for (const id of p.order) {
    if (!s.rows[id]) {
      s.emit('SYNC_ME');
      return null;
    }
    out.push(s.rows[id]);
  }
  Object.keys(s.rows).forEach((id) => {
    if (!p.order.includes(id)) delete s.rows[id];
  });
  p.teams = out;
  return p;
}

// One device. Records everything it receives, tagged with the room it
// believes it is in, so leaks between rooms show up.
function device(label) {
  const s = io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
  s.label = label;
  s.last = { state: null, lobby: null, over: null, results: 0, chat: [] };
  s.room = null;
  s.onAny((ev, payload) => {
    stats.events += 1;
    if (ev === 'STATE_SYNC') {
      stats.stateMsgs += 1;
      stats.stateBytes += JSON.stringify(payload).length;
      if (payload && payload.you) {
        const y = (s.pid && payload.you[s.pid]) || {};
        payload.amCaptain = !!y.captain;
        payload.amInvestor = !!y.investor;
      }
      const merged = mergeState(s, payload);
      if (merged) s.last.state = merged;
    }
    if (ev === 'LOBBY_UPDATE') s.last.lobby = payload;
    if (ev === 'GAME_OVER') s.last.over = payload;
    if (ev === 'ROUND_RESULT') s.last.results += 1;
    if (ev === 'CHAT_MESSAGE') s.last.chat.push(payload);
    // Leak check: any room-tagged event for a room this device isn't in.
    const rc = payload && payload.roomCode;
    if (rc && s.room && rc !== s.room) stats.leaks.push(label + ' got ' + ev + ' from ' + rc + ' while in ' + s.room);
    if (s.watchLeak && s.watchLeak(ev, payload)) stats.leaks.push(label + ' got ' + ev + ' after leaving');
  });
  return s;
}
function call(s, ev, data, timeout = 4000) {
  const t = Date.now();
  return new Promise((res) => {
    const timer = setTimeout(() => {
      stats.badAcks['timeout ' + ev] = (stats.badAcks['timeout ' + ev] || 0) + 1;
      res({ ok: false, error: 'TIMEOUT' });
    }, timeout);
    s.emit(ev, data, (r) => {
      clearTimeout(timer);
      stats.acks.push(Date.now() - t);
      res(r || {});
    });
  });
}
function waitFor(fn, ms = 30000, step = 20) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      let v = null;
      try {
        v = fn();
      } catch (e) {}
      if (v) return resolve(v);
      if (serverDied) return reject(new Error(serverDied));
      if (Date.now() - t0 > ms) return reject(new Error('timeout waiting'));
      setTimeout(tick, step);
    };
    tick();
  });
}

// ---------------------------------------------------------------------------
async function junkPayloads() {
  console.log('1. Junk from a broken or old client never crashes the server');
  const s = device('junk');
  await sleep(150);
  const events = ['HOST_CREATE_ROOM', 'HOST_REJOIN', 'LOOKUP_ROOM', 'SPECTATE_ROOM', 'JOIN_ROOM', 'LEAVE_ROOM', 'TEAM_PICK', 'STAGE_CONFIRM', 'STAGE_READY', 'STAKE_BUY', 'INVESTOR_DONE', 'SET_INVESTOR', 'DRAFT_PICK', 'CHAT_MESSAGE', 'HOST_UPDATE_CONFIG', 'HOST_ADD_BOT', 'HOST_KICK_TEAM', 'HOST_DESTROY_ROOM', 'HOST_START_GAME', 'HOST_NEXT_ROUND', 'HOST_PAUSE_TIMER', 'HOST_RESUME_TIMER', 'HOST_FORCE_SKIP', 'HOST_RESET_GAME', 'UPDATE_INPUT', 'TEAM_VOTE', 'NO_SUCH_EVENT'];
  const junk = [undefined, null, 0, 42, 'x', [], [1, 2], { roomCode: null }, { roomCode: { $gt: '' } }, { roomCode: 'ZZZZZ', teamId: '__proto__' }, { roomCode: 'toString' }, { roomCode: 'AAAAA', memberName: { a: 1 }, teamName: ['x'] }, { roomCode: 'AAAAA', text: 'x'.repeat(100000) }];
  for (const ev of events) for (const j of junk) s.emit(ev, j);
  // a real room + junk aimed at it
  const host = device('junk-host');
  await sleep(100);
  const r = await call(host, 'HOST_CREATE_ROOM', {});
  const code = r.roomCode;
  for (const ev of events) {
    s.emit(ev, { roomCode: code, teamId: 'nope', memberId: 'nope', choice: { price: 'NaN', qty: -5 }, amount: Infinity, strategy: 'x', config: { maxTeams: 'lots', lockBonus: 'yes' } });
    s.emit(ev, { roomCode: code, teamName: '__proto__', memberName: 'constructor' });
  }
  await sleep(800);
  ok(!serverDied, 'server survived ' + events.length * (junk.length + 2) + ' junk events');
  // (the 100 KB message is over the size limit, so the server dropped that
  // one connection - everyone else carries on)
  const fresh = device('fresh');
  await sleep(150);
  const look = await call(fresh, 'LOOKUP_ROOM', { roomCode: code });
  ok(look.ok === true, 'server still answers after the junk');
  const hostOk = await call(host, 'LOOKUP_ROOM', { roomCode: code });
  ok(hostOk.ok === true, 'other connections are untouched');
  const steal = await call(fresh, 'HOST_REJOIN', { roomCode: code });
  ok(steal.ok === false && steal.error === 'NOT_HOST', 'the room code alone does not give host controls');
  const steal2 = await call(fresh, 'HOST_REJOIN', { roomCode: code, hostKey: 'guess' });
  ok(steal2.ok === false, 'nor does a guessed host key');
  const prot = await call(fresh, 'JOIN_ROOM', { roomCode: code, teamName: '__proto__', memberName: 'constructor' });
  ok(prot.ok === true && typeof prot.teamId === 'string', 'a team called "__proto__" is just a name');
  s.close();
  fresh.close();
  host.close();
}

async function roomHopping() {
  console.log('2. Leaving a room, joining another, second tabs, refreshes');
  const hA = device('hostA');
  const hB = device('hostB');
  await sleep(150);
  const A = (await call(hA, 'HOST_CREATE_ROOM', {})).roomCode;
  const B = (await call(hB, 'HOST_CREATE_ROOM', {})).roomCode;
  hA.room = A;
  hB.room = B;
  ['tech', 'capacity'].forEach((b) => hA.emit('HOST_ADD_BOT', { roomCode: A, strategy: b }));
  ['tech', 'capacity'].forEach((b) => hB.emit('HOST_ADD_BOT', { roomCode: B, strategy: b }));
  const p = device('hopper');
  const mate = device('mateA');
  await sleep(150);
  const j = await call(p, 'JOIN_ROOM', { roomCode: A, teamName: 'Hoppers', memberName: 'Hop' });
  p.room = A;
  p.pid = j.pid;
  const jm = await call(mate, 'JOIN_ROOM', { roomCode: A, teamId: j.teamId, memberName: 'Mate' });
  mate.room = A;
  mate.pid = jm.pid;
  // double tap on "Create team" gives the same seat back, not a second team
  const p2 = device('doubletap');
  await sleep(50);
  const d1 = call(p2, 'JOIN_ROOM', { roomCode: A, teamName: 'Twice', memberName: 'Tap' });
  const d2 = call(p2, 'JOIN_ROOM', { roomCode: A, teamName: 'Twice', memberName: 'Tap' });
  const [r1d, r2d] = await Promise.all([d1, d2]);
  ok(r1d.ok && r2d.ok && r1d.memberId === r2d.memberId, 'a double tap on Create team gives one seat');
  await sleep(300);
  ok(hA.last.state.teams.filter((t) => /^Twice/.test(t.teamName)).length === 1, 'and one team');
  p2.emit('LEAVE_ROOM', { roomCode: A, teamId: r1d.teamId, memberId: r1d.memberId });
  await sleep(300);
  ok(!hA.last.state.teams.some((t) => /^Twice/.test(t.teamName)), 'leaving the lobby removes the empty team');
  p2.close();
  hA.emit('HOST_UPDATE_CONFIG', { roomCode: A, config: { strategyDraft: false } });
  hA.emit('HOST_START_GAME', { roomCode: A });
  await waitFor(() => mate.last.state && mate.last.state.phase === 'round_active');
  // Hop leaves room A mid-match and joins room B (still in its lobby).
  p.emit('LEAVE_ROOM', { roomCode: A, teamId: j.teamId, memberId: j.memberId });
  await sleep(100);
  p.room = null;
  p.watchLeak = (ev) => ['TIMER_TICK', 'STAGE_START', 'ROUND_START', 'ROUND_RESULT', 'STAGE_REVEAL', 'MARKET_SEALED'].includes(ev);
  const jb = await call(p, 'JOIN_ROOM', { roomCode: B, teamName: 'Hoppers B', memberName: 'Hop' });
  p.room = B;
  ok(jb.ok, 'joined room B after leaving room A');
  await sleep(1200 * SCALE * 4 + 1500); // room A keeps ticking meanwhile
  ok(!stats.leaks.some((l) => l.startsWith('hopper')), 'after leaving room A, nothing from room A reaches the player (' + stats.leaks.filter((l) => l.startsWith('hopper')).length + ' leaked events)');
  p.watchLeak = null;
  const lobA = hA.last.state && hA.last.state.teams.find((t) => t.teamId === j.teamId);
  ok(lobA && lobA.members.length === 1 && lobA.members[0].memberName === 'Mate', 'room A: the seat is gone, the teammate plays on');

  // Someone can't kick another player out with LEAVE_ROOM.
  const evil = device('evil');
  await sleep(80);
  await call(evil, 'JOIN_ROOM', { roomCode: A, teamId: j.teamId, memberName: 'Evil' });
  evil.room = A;
  evil.emit('LEAVE_ROOM', { roomCode: A, teamId: j.teamId, memberId: jm.pid }); // the public id is not the key
  const outsider = device('outsider');
  await sleep(80);
  outsider.emit('LEAVE_ROOM', { roomCode: A, teamId: j.teamId });
  outsider.emit('LEAVE_ROOM', { roomCode: A, teamId: j.teamId, memberId: 'member_00000000' });
  await sleep(300);
  outsider.close();
  const t2 = hA.last.state.teams.find((t) => t.teamId === j.teamId);
  ok(t2.members.some((m) => m.memberName === 'Mate'), "LEAVE_ROOM can't remove somebody else's seat");

  // Same seat opened in a second tab (same saved session): the first tab is told.
  const tab2 = device('mate-tab2');
  let taken = false;
  mate.on('SEAT_TAKEN', () => (taken = true));
  await sleep(80);
  const re = await call(tab2, 'JOIN_ROOM', { roomCode: A, teamId: j.teamId, memberId: jm.memberId });
  tab2.room = A;
  await sleep(300);
  tab2.pid = re.pid;
  ok(re.ok, 'the seat reopens in the new tab');
  ok(taken, 'the old tab is told the seat moved (instead of silently failing)');
  const r1 = await call(mate, 'TEAM_PICK', { roomCode: A, teamId: j.teamId, choice: { tech: 0, cap: 0 } });
  ok(!r1.ok, 'the old tab can no longer act');
  mate.room = null;
  const t3 = hA.last.state.teams.find((t) => t.teamId === j.teamId);
  ok(t3.members.filter((m) => m.memberName === 'Mate').length === 1, 'still exactly one seat for that player');
  // Phone race: the old connection dies only AFTER the new one took the seat.
  mate.close();
  await sleep(400);
  const t4 = hA.last.state.teams.find((t) => t.teamId === j.teamId);
  const seat4 = t4.members.find((m) => m.memberName === 'Mate');
  ok(seat4 && seat4.connected, 'when the old connection finally drops, the seat stays online on the new one');
  const before = tab2.last.state ? tab2.last.state.timeLeft : null;
  tab2.emit('CHAT_MESSAGE', { roomCode: A, teamId: j.teamId, channel: 'team', text: 'still here' });
  await sleep(1300);
  ok(tab2.last.chat.some((m) => m.text === 'still here'), 'and the new connection still sends and receives');

  // Refresh: the socket drops and comes back with the saved seat.
  tab2.close();
  await sleep(200);
  const tab3 = device('mate-tab3');
  await sleep(80);
  const re3 = await call(tab3, 'JOIN_ROOM', { roomCode: A, teamId: j.teamId, memberId: jm.memberId });
  tab3.room = A;
  tab3.pid = re3.pid;
  ok(re3.ok, 'refresh puts the player back in the same seat');
  // A host page that opens a second room stops hearing the first one.
  const B2 = (await call(hB, 'HOST_CREATE_ROOM', {})).roomCode;
  hB.room = B2;
  await sleep(1500);
  ok(!stats.leaks.some((l) => l.startsWith('hostB')), 'a host that opens a new room gets nothing from the old one');
  [hA, hB, p, evil, tab3].forEach((s) => s.close());
}

async function fullClass() {
  console.log(`3. A full class: ${TEAMS} companies x ${PER_TEAM} players, plus a second room, whole match`);
  const host = device('host');
  const proj = device('projector');
  const host2 = device('host2');
  await sleep(200);
  const code = (await call(host, 'HOST_CREATE_ROOM', {})).roomCode;
  host.room = code;
  await call(proj, 'SPECTATE_ROOM', { roomCode: code });
  proj.room = code;
  const code2 = (await call(host2, 'HOST_CREATE_ROOM', {})).roomCode;
  host2.room = code2;
  ['tech', 'capacity', 'balanced'].forEach((b) => host2.emit('HOST_ADD_BOT', { roomCode: code2, strategy: b }));
  const players = [];
  for (let t = 0; t < TEAMS; t++) {
    const creator = device('P' + t + '.0');
    await sleep(15);
    const r = await call(creator, 'JOIN_ROOM', { roomCode: code, teamName: 'Company ' + (t + 1) + ' with a long name', memberName: 'Student ' + t + '-0' });
    ok(r.ok, 'team ' + t + ' created');
    Object.assign(creator, { room: code, teamId: r.teamId, memberId: r.memberId, pid: r.pid, name: 'Student ' + t + '-0' });
    players.push(creator);
    for (let k = 1; k < PER_TEAM; k++) {
      const d = device('P' + t + '.' + k);
      await sleep(10);
      const rr = await call(d, 'JOIN_ROOM', { roomCode: code, teamId: r.teamId, memberName: 'Student ' + t + '-' + k });
      ok(rr.ok, 'player ' + t + '.' + k + ' joined');
      Object.assign(d, { room: code, teamId: r.teamId, memberId: rr.memberId, pid: rr.pid, name: 'Student ' + t + '-' + k });
      players.push(d);
    }
  }
  // the 5th player and the 9th company are turned away
  const extra = device('extra');
  await sleep(50);
  const full = await call(extra, 'JOIN_ROOM', { roomCode: code, teamId: players[0].teamId, memberName: 'Fifth' });
  ok(!full.ok && full.error === 'TEAM_FULL', 'a fifth player is turned away');
  const ninth = await call(extra, 'JOIN_ROOM', { roomCode: code, teamName: 'Ninth', memberName: 'Nine' });
  ok(TEAMS < 8 || (!ninth.ok && ninth.error === 'ROOM_FULL'), 'a ninth company is turned away');
  extra.close();
  // two room players for the second room
  const r2a = device('R2.a');
  const r2b = device('R2.b');
  await sleep(50);
  const j2 = await call(r2a, 'JOIN_ROOM', { roomCode: code2, teamName: 'Other room', memberName: 'Ola' });
  const j2b = await call(r2b, 'JOIN_ROOM', { roomCode: code2, teamId: j2.teamId, memberName: 'Ole' });
  Object.assign(r2a, { room: code2, teamId: j2.teamId, pid: j2.pid });
  Object.assign(r2b, { room: code2, teamId: j2.teamId, pid: j2b.pid });

  // ---- behaviour ----
  let stop = false;
  const stageOf = (d) => d.last.state && d.last.state.phase === 'round_active' && d.last.state.stage;
  const meOf = (d) => d.last.state && d.last.state.teams && d.last.state.teams.find((t) => t.teamId === d.teamId);
  async function brain(d) {
    while (!stop) {
      await sleep(150 + rand() * 900);
      if (stop || !d.connected || d.gone) continue;
      const st = d.last.state;
      if (!st) continue;
      const me = meOf(d);
      try {
        if (st.phase === 'draft') {
          if (rand() < 0.5) d.emit('DRAFT_PICK', { roomCode: d.room, teamId: d.teamId, strategy: pick(['cost', 'innovator', 'scale']) }, () => {});
          if (st.amCaptain && rand() < 0.15) d.emit('DRAFT_PICK', { roomCode: d.room, teamId: d.teamId, lock: true }, () => {});
          continue;
        }
        const stage = stageOf(d);
        if (!stage || !me) continue;
        const roll = rand();
        if (roll < 0.12) {
          d.emit('CHAT_MESSAGE', { roomCode: d.room, teamId: d.teamId, channel: rand() < 0.8 ? 'team' : 'global', text: pick(['Go lower', 'Lock now', 'Tech +1', 'Agreed', 'wait', 'x'.repeat(300)]) });
          continue;
        }
        if (stage === 'briefing' || stage === 'invest') {
          const m = st.stakeMarket;
          if (st.amInvestor && m && m.open && rand() < 0.35) {
            const r2 = rand();
            if (r2 < 0.2 && (m.holdings || []).length) {
              const h = pick(m.holdings);
              call(d, 'STAKE_SELL', { roomCode: d.room, teamId: d.teamId, targetTeamId: h.teamId, pct: pick(['all', h.pct / 2, 0, -3, 'abc', 1e9]) });
            } else if (r2 < 0.35 && (m.buybacks || []).length) {
              const o = pick(m.buybacks);
              call(d, 'STAKE_BUYBACK', { roomCode: d.room, teamId: d.teamId, holderId: pick([o.holderId, o.holderId, 'nobody', 42]), pct: pick(['all', 5, 'x']) });
            } else {
              const t = pick(m.targets);
              call(d, 'STAKE_BUY', { roomCode: d.room, teamId: d.teamId, targetTeamId: t.teamId, amount: pick([50, 100, 500, 1000, 2500, 1e9, 'abc']) });
            }
            if (rand() < 0.3) d.emit('INVESTOR_DONE', { roomCode: d.room, teamId: d.teamId, done: true }, () => {});
            continue;
          }
        }
        if (stage === 'briefing') {
          if (st.amCaptain && rand() < 0.3) call(d, 'STAGE_CONFIRM', { roomCode: d.room, teamId: d.teamId });
          continue;
        }
        const choice =
          stage === 'invest'
            ? pick([{ tech: 0, cap: 0 }, { tech: 1 }, { cap: 1 }, { tech: 1, cap: 1 }, { tech: 2 }, { demolish: 1 }, { tech: 'junk', cap: 1e9 }, 'tech', null])
            : stage === 'produce'
              ? { make: pick([0, 20, 40, 60, 120, 999999, '30', -4, 'abc']) }
              : rand() < 0.5
                ? { price: pick([40, 45, 48, 50, 55, 60, 999999, '52']), qty: pick(['all', 'all', 30, 100000]) }
                : { price: pick([44, 52, 61, 95, 120]), sell: (me.lots || []).reduce((o, l) => ((o[l.tech] = pick(['all', 0, Math.floor(l.units / 2), l.units + 50, 'junk'])), o), {}) };
        if (rand() < 0.65) call(d, 'TEAM_PICK', { roomCode: d.room, teamId: d.teamId, choice });
        else if (st.amCaptain && rand() < 0.5) {
          const r = await call(d, 'STAGE_CONFIRM', { roomCode: d.room, teamId: d.teamId });
          if (r.ok && rand() < 0.3) call(d, 'STAGE_CONFIRM', { roomCode: d.room, teamId: d.teamId }); // double click
        }
      } catch (e) {
        problems.push('client error ' + d.label + ': ' + e.message);
      }
    }
  }
  // Network trouble: drop a socket and bring the seat back on a new one.
  async function flaky() {
    while (!stop) {
      await sleep(1200 + rand() * 2500);
      if (stop) break;
      const i = Math.floor(rand() * players.length);
      const d = players[i];
      if (!d || d.gone) continue;
      d.gone = true;
      d.close();
      await sleep(200 + rand() * 1500);
      const n = device(d.label + "'");
      await sleep(30);
      const r = await call(n, 'JOIN_ROOM', { roomCode: code, teamId: d.teamId, memberId: d.memberId });
      if (!r.ok) {
        problems.push('rejoin failed for ' + d.label + ': ' + r.error);
        continue;
      }
      Object.assign(n, { room: code, teamId: d.teamId, memberId: d.memberId, pid: r.pid, name: d.name });
      players[i] = n;
      brain(n);
    }
  }
  players.forEach((d) => brain(d));
  [r2a, r2b].forEach((d) => brain(d));
  flaky();
  // responsiveness probe: a cheap ack every 250 ms from an idle socket
  const probe = device('probe');
  const lat = [];
  let probing = true;
  (async () => {
    await sleep(100);
    while (probing) {
      const t = Date.now();
      await call(probe, 'LOOKUP_ROOM', { roomCode: code });
      lat.push(Date.now() - t);
      await sleep(250);
    }
  })();

  host.emit('HOST_START_GAME', { roomCode: code });
  host2.emit('HOST_UPDATE_CONFIG', { roomCode: code2, config: { strategyDraft: false, practiceRound: true } });
  host2.emit('HOST_START_GAME', { roomCode: code2 });
  stats.t0 = Date.now();
  stats.stateMsgs = 0;
  stats.stateBytes = 0;
  const cpu0 = serverCpuSeconds();
  const wire0 = serverWireBytes();
  // host keeps results moving; one mid-match pause/resume and a skip
  const nexts = setInterval(() => {
    host.emit('HOST_NEXT_ROUND', { roomCode: code });
    host2.emit('HOST_NEXT_ROUND', { roomCode: code2 });
  }, 1500);
  setTimeout(() => host.emit('HOST_PAUSE_TIMER', { roomCode: code }), 9000);
  setTimeout(() => host.emit('HOST_RESUME_TIMER', { roomCode: code }), 10500);
  setTimeout(() => host.emit('HOST_FORCE_SKIP', { roomCode: code }), 14000);
  try {
    await waitFor(() => host.last.over, 600000, 200);
    await waitFor(() => host2.last.over, 240000, 200); // the room with a practice round runs one round longer
  } catch (e) {
    problems.push('match did not finish: ' + e.message + ' (phase ' + (host.last.state && host.last.state.phase) + ', round ' + (host.last.state && host.last.state.round) + ')');
  }
  const secs = (Date.now() - stats.t0) / 1000;
  const cpu = (serverCpuSeconds() - cpu0) / secs;
  const wire = (serverWireBytes() - wire0) / secs;
  stop = true;
  probing = false;
  clearInterval(nexts);
  await sleep(500);
  const over = host.last.over;
  if (over) {
    ok(over.leaderboard.length === TEAMS, 'final standings list all ' + TEAMS + ' companies');
    const sw = over.leaderboard.reduce((s, t) => s + t.worth, 0);
    const so = over.leaderboard.reduce((s, t) => s + t.ownValue, 0);
    const sm = over.leaderboard.reduce((s, t) => s + (t.marketValue || 0), 0);
    ok(Math.abs(sw + sm - so) <= 2 * over.leaderboard.length, 'worth + outside investors\' part adds up to company value (' + sw + ' + ' + sm + ' vs ' + so + ')');
    ok(over.leaderboard.every((t, i, a) => i === 0 || a[i - 1].worth >= t.worth), 'ranked by worth');
    const rows = (over.history || []).flatMap((h) => h.results.map((x) => ({ x, h })));
    ok(rows.length > 0 && rows.every(({ x, h }) => x.batches.every((b) => b.price <= engine.calcPriceCeiling(b.tech, h.params))), "every price within Apple's top price for its Tech");
    ok(rows.every(({ x }) => x.batches.reduce((s, b) => s + b.sold, 0) === x.sold && x.sold <= x.offered), 'batch sales add up to chips sold, every round');
    ok((over.history || []).every((h) => h.sold <= h.order), 'Apple never buys more than its order');
  }
  const over2 = host2.last.over;
  ok(!!over2, 'the second room (practice round first) also finishes');
  if (over2) ok((over2.history || []).length === 6 && over2.history.every((h) => !h.practice) && over2.history[0].round === 1, 'its practice round is not in the history (6 counted rounds)');
  const hs = host.last.state;
  if (hs) {
    ok(hs.teams.every((t) => t.members.length <= 4), 'never more than 4 seats in a company');
    ok(hs.teams.every((t) => new Set(t.members.map((m) => m.memberName)).size === t.members.length), 'no duplicate seats after all the reconnects');
  }
  const perClientPerSec = stats.stateBytes / Math.max(1, players.length + 4) / secs;
  console.log('   match took ' + secs.toFixed(0) + 's at time scale ' + SCALE + '; server used ' + (cpu * 100).toFixed(1) + '% of one CPU core');
  stats.cpu = cpu;
  console.log('   on the wire: ' + (wire / 1024).toFixed(0) + ' KB/s from the server in total, about ' + (wire / 1024 / (players.length + 6)).toFixed(1) + ' KB/s per device');
  console.log('   STATE_SYNC: ' + stats.stateMsgs + ' messages, ' + (stats.stateBytes / 1e6).toFixed(1) + ' MB total, about ' + (perClientPerSec / 1024).toFixed(1) + ' KB/s per device, ' + (stats.stateMsgs / Math.max(1, players.length + 4) / secs).toFixed(1) + ' messages/s per device');
  lat.sort((a, b) => a - b);
  const q = (p) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))];
  console.log('   server response time (idle probe): median ' + q(0.5) + ' ms, 95% ' + q(0.95) + ' ms, worst ' + lat[lat.length - 1] + ' ms');
  stats.latency = { p50: q(0.5), p95: q(0.95), max: lat[lat.length - 1] };
  stats.kbps = perClientPerSec / 1024;
  ok(q(0.95) < 250, 'server stays responsive: 95% of answers under 250 ms (' + q(0.95) + ' ms)');
  ok(stats.leaks.length === 0, 'no events crossed between the two rooms (' + stats.leaks.length + ')' + (stats.leaks.length ? ': ' + stats.leaks.slice(0, 3).join('; ') : ''));
  players.concat([host, host2, proj, r2a, r2b, probe]).forEach((s) => s.close());
}

(async () => {
  await startServer();
  try {
    // ONLY=class runs just the full-class match (e.g. to measure an older build)
    const only = process.env.ONLY;
    if (!only || only === 'junk') await junkPayloads();
    if (!serverDied && (!only || only === 'hop')) await roomHopping();
    if (!serverDied && (!only || only === 'class')) await fullClass();
  } catch (e) {
    problems.push('exception: ' + (e && e.stack));
  }
  if (serverDied) problems.push(serverDied);
  if (server) {
    server.kill('SIGINT');
    await sleep(1500);
  }
  const bad = Object.entries(stats.badAcks);
  if (bad.length) console.log('   unanswered: ' + bad.map(([k, v]) => k + ' x' + v).join(', '));
  console.log('\n' + passes + ' passed, ' + problems.length + ' problems');
  problems.slice(0, 40).forEach((p) => console.log(' - ' + p));
  process.exit(problems.length ? 1 : 0);
})();
