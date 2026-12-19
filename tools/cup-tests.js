// tools/cup-tests.js
// MSX Cup checks without a server: the bracket for every team count, whole
// tournaments with fake games and a fake clock, registration rules, the
// scheduler, interruptions, and saving/loading.
// Run: node tools/cup-tests.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const B = require('../cup/bracket');
const { Store, memoryBackend, fileBackend } = require('../cup/store');
const { createAuth } = require('../cup/auth');
const { CupManager, MINUTE } = require('../cup/manager');

let pass = 0;
const fails = [];
function ok(cond, msg) {
  if (cond) pass += 1;
  else {
    fails.push(msg);
    if (fails.length < 40) console.log('  FAIL ' + msg);
  }
}

// ---- 1. the bracket for every team count --------------------------------
for (let n = 2; n <= B.MAX_TEAMS; n++) {
  const p = B.planBracket(n);
  const st = p.stages;
  ok(st[st.length - 1].isFinal && st[st.length - 1].cap === 4, n + ': ends with a 4-team Final');
  ok(p.bracket >= n && (p.bracket === 4 || p.bracket / 2 < n), n + ': smallest bracket that fits (' + p.bracket + ')');
  const sizes = st[0].sizes;
  ok(sizes.reduce((a, b) => a + b, 0) === n, n + ': every team is placed');
  ok(Math.max(...sizes) - Math.min(...sizes) <= 1, n + ': first-stage matches differ by at most one team');
  ok(Math.max(...sizes) <= (st[0].isFinal ? 4 : 8), n + ': no match over 8 teams');
  if (!st[0].isFinal) ok(Math.min(...sizes) >= 4, n + ': every first-stage match fills its 4 places');
  for (let k = 1; k < st.length; k++) ok(st[k].cap * 2 === st[k - 1].cap, n + ': each stage halves');
  if (n === 64) ok(st.map((s) => s.games).join(',') === '8,4,2,1,1', '64 teams: 8, 4, 2 matches, Semifinal, Final (the drawing)');
}
ok(B.stageName(8) === 'Semifinal' && B.stageName(16) === 'Quarterfinals' && B.stageName(32) === 'Round of 32', 'stage names');
ok(B.stageGroup(16) === 'main' && B.stageGroup(32) === 'qualifiers', 'Quarterfinals and later are the main event');
{
  const d1 = B.buildDraw(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'], 7);
  const d2 = B.buildDraw(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'], 7);
  ok(JSON.stringify(d1) === JSON.stringify(d2), 'the same seed gives the same draw');
  const d3 = B.buildDraw(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'], 8);
  ok(JSON.stringify(d1.matches[0].teamIds) !== JSON.stringify(d3.matches[0].teamIds) || JSON.stringify(d1.matches[1].teamIds) !== JSON.stringify(d3.matches[1].teamIds), 'another seed, another draw');
  ok(d1.matches.find((m) => m.id === 'm1A').feeders.join() === 'm0A,m0B', 'the Semifinal is fed by both Quarterfinals');
}
{
  // ranking: worth, then own value, then revenue, then a fixed coin flip
  const lb = [
    { teamId: 'x', worth: 900, ownValue: 900, totals: { revenue: 1 } },
    { teamId: 'bot', worth: 99999, isBot: true },
    { teamId: 'y', worth: 1200, ownValue: 1000 },
    { teamId: 'z', worth: 1200, ownValue: 1100 },
    { teamId: 'w', worth: 500 }
  ];
  const r = B.rankMatch(lb, ['x', 'y', 'z', 'w'], 'mX');
  ok(r.map((p) => p.teamId).join() === 'z,y,x,w', 'bots take no place; worth ties go to own value (' + r.map((p) => p.teamId).join() + ')');
  const r2 = B.rankMatch(lb, ['x', 'y', 'z', 'w'], 'mX', ['z']);
  ok(r2[r2.length - 1].teamId === 'z' && r2[r2.length - 1].disqualified, 'a disqualified team is placed last');
  ok(B.advancersOf({ advance: 2, isFinal: false }, r2).join() === 'y,x', 'a disqualified team never moves on');
  const tie = [
    { teamId: 'p', worth: 7, ownValue: 7 },
    { teamId: 'q', worth: 7, ownValue: 7 }
  ];
  ok(B.rankMatch(tie, ['p', 'q'], 'mT').map((p) => p.teamId).join() === B.rankMatch(tie, ['q', 'p'], 'mT').map((p) => p.teamId).join(), 'a full tie is settled the same way every time');
}

// ---- helpers: a manager with a fake clock and fake games ------------------
function fakeGame() {
  let n = 0;
  const rooms = {};
  return {
    rooms,
    createRoom(spec) {
      const code = 'R' + ++n;
      rooms[code] = { spec, phase: 'lobby', started: 0 };
      return code;
    },
    startRoom(code) {
      if (!rooms[code]) return false;
      rooms[code].phase = 'round_active';
      rooms[code].started += 1;
      return true;
    },
    roomInfo(code) {
      return rooms[code] ? { phase: rooms[code].phase } : null;
    },
    closeRoom(code) {
      delete rooms[code];
    },
    pauseRoom(code, p) {
      if (rooms[code]) rooms[code].paused = p;
    },
    roomCount: () => Object.keys(rooms).length
  };
}
function setup(opts) {
  const o = opts || {};
  const store = o.store || new Store(memoryBackend());
  const clock = { t: Date.UTC(2027, 2, 1, 9, 0) };
  const auth = createAuth({ store, env: { ADMIN_EMAILS: 'boss@school.org' } });
  const game = fakeGame();
  const mgr = new CupManager({ store, auth, game, now: () => clock.t, log: () => {} });
  return { store, clock, auth, game, mgr };
}
function users(env, n) {
  const emails = Array.from({ length: n }, (_, i) => 'p' + i + '@school.org');
  env.auth.setAllowlist(emails, []);
  return emails.map((e, i) => env.auth.loginDev ? upsert(env, e, 'Player ' + i) : null);
}
function upsert(env, email, name) {
  // the same path a real sign-in takes after the token check
  const u = { id: 'u_' + email.replace(/\W/g, ''), email, name, createdAt: 0, lastSeenAt: 0 };
  env.store.put('users', u.id, u);
  return u;
}
function register(env, tid, people, teamSize) {
  const teams = [];
  for (let i = 0; i + teamSize <= people.length; i += teamSize) {
    const cap = people[i];
    const r = env.mgr.createTeam(cap, tid, 'Team ' + (i / teamSize + 1));
    if (!r.ok) throw new Error('createTeam ' + r.error);
    for (let k = 1; k < teamSize; k++) {
      const j = env.mgr.joinTeam(people[i + k], r.team.code);
      if (!j.ok) throw new Error('join ' + j.error);
    }
    const l = env.mgr.lockTeam(cap, r.team.id);
    if (!l.ok) throw new Error('lock ' + l.error);
    teams.push(r.team);
  }
  return teams;
}
// run the scheduler forward, finishing every live game with a random order
function runAll(env, t, rand, opts) {
  const o = opts || {};
  o.maxActive = 0;
  for (let guard = 0; guard < 2000; guard++) {
    env.mgr.tick();
    const cur = env.mgr.tournament(t.id);
    if (cur.draw) o.maxActive = Math.max(o.maxActive, Object.values(cur.draw.matches).filter((m) => m.status === 'open' || m.status === 'live').length);
    if (cur.status === 'finished') return cur;
    // start manual stages that are ready
    if (cur.draw) {
      cur.draw.stages.forEach((st, s) => {
        if (st.status === 'ready' && !st.startAt) env.mgr.setStage(t.id, s, { startInMin: 3 });
      });
      Object.values(cur.draw.matches).forEach((m) => {
        if (m.status === 'live') {
          const board = m.teamIds.map((id) => ({ teamId: id, worth: Math.round(rand() * 100000), ownValue: 0 }));
          board.push({ teamId: 'bot_1', worth: 1e9, isBot: true });
          if (o.interruptOnce && !o.interrupted) {
            o.interrupted = true;
            env.game.closeRoom(m.roomCode); // the room vanishes mid-game
            return;
          }
          const res = env.mgr.onGameOver(m.roomCode, { leaderboard: board });
          if (!res) throw new Error('no result for ' + m.id);
        } else if (m.status === 'interrupted') {
          env.mgr.matchAction(t.id, m.id, 'restart', { inMin: 3 });
        }
      });
    }
    env.clock.t += MINUTE;
  }
  throw new Error('tournament did not finish');
}

// ---- 2. whole tournaments ------------------------------------------------
for (const n of [2, 3, 4, 5, 7, 8, 9, 12, 16, 17, 24, 33, 40, 50, 64, 100]) {
  const env = setup();
  const people = users(env, n * 2);
  const r = env.mgr.createTournament({ name: 'Cup ' + n, settings: { maxTeams: 128, minTeamSize: 2, maxTeamSize: 4, startsAt: env.clock.t + 60 * MINUTE, gapMin: 10, lobbyMin: 10, maxParallel: 6, autoThrough: 'quarterfinals' } });
  const tid = r.tournament.id;
  env.mgr.setStatus(tid, 'publish');
  const teams = register(env, tid, people, 2);
  ok(teams.length === n, n + ': ' + n + ' teams registered');
  env.mgr.setStatus(tid, 'close');
  const dr = env.mgr.makeDraw(tid);
  ok(dr.ok, n + ': draw made');
  const rand = B.rng(1000 + n);
  const runOpts = { interruptOnce: n === 16 };
  const t = runAll(env, dr.tournament, rand, runOpts);
  const allTeams = env.mgr.teamsOf(tid);
  const finalists = allTeams.filter((x) => x.finalPlace);
  ok(t.places && t.places.length === Math.min(4, n), n + ': the Final ranks ' + Math.min(4, n) + ' teams');
  ok(finalists.length === Math.min(4, n) && finalists.some((x) => x.finalPlace === 1) && (n < 2 || finalists.some((x) => x.finalPlace === 2)), n + ': one champion and one runner-up');
  ok(allTeams.every((x) => !!x.finalPlace !== !!x.out), n + ': every team either reached the Final or went out, not both');
  // nobody plays twice in a stage; nobody plays after going out
  const seen = {};
  let twice = false;
  let afterOut = false;
  Object.values(t.draw.matches).forEach((m) => {
    m.teamIds.forEach((id) => {
      const k = id + '@' + m.stage;
      if (seen[k]) twice = true;
      seen[k] = 1;
      const x = env.mgr.team(id);
      if (x.out && x.out.stage < m.stage) afterOut = true;
    });
  });
  ok(!twice, n + ': no team plays two matches in one stage');
  ok(!afterOut, n + ': no team plays after going out');
  // every played match sent up exactly its top 4 (or everyone, as a bye)
  const badAdv = Object.values(t.draw.matches).filter((m) => !m.isFinal && m.status === 'done' && m.advanced.length !== Math.min(4, m.teamIds.length));
  ok(!badAdv.length, n + ': every match sends up its top 4');
  const sf = t.draw.stages.find((s) => s.name === 'Semifinal');
  if (n >= 8) ok(sf && t.draw.matches[sf.matchIds[0]].teamIds.length === 8, n + ': the Semifinal has 8 teams');
  if (n > 8) {
    // stages up to the Quarterfinals started by themselves, the Semifinal waited
    const qf = t.draw.stages.find((s) => s.name === 'Quarterfinals');
    ok(qf.mode === 'auto' && sf.mode === 'manual', n + ': auto up to the Quarterfinals, Semifinal by the organizer');
  }
  ok(runOpts.maxActive <= 6, n + ': never more matches at once than allowed (' + runOpts.maxActive + ')');
  if (n === 16) ok(t.log.some((l) => /interrupted/.test(l.text)) && Object.values(t.draw.matches).some((m) => m.attempts > 0), '16: an interrupted match was restarted and finished');
}

// ---- 3. registration rules -------------------------------------------------
{
  const env = setup();
  const [a, b, c, d, e] = users(env, 5);
  const outsider = { id: 'u_out', email: 'nope@else.com', name: 'X' };
  ok(env.auth.isAllowed('p0@school.org') && !env.auth.isAllowed('nope@else.com') && env.auth.isAllowed('BOSS@school.org'), 'allowlist and organizer emails');
  ok(env.auth.loginDev('p0@school.org').error === 'NOT_AVAILABLE', 'test sign-in is off unless switched on');
  const devAuth = createAuth({ store: env.store, env: { CUP_DEV_LOGIN: '1', RENDER: 'true' } });
  ok(!devAuth.devLogin, 'test sign-in can never be on when running on Render');
  const t = env.mgr.createTournament({ name: 'Spring Cup', settings: { maxTeams: 2, minTeamSize: 2, maxTeamSize: 3 } }).tournament;
  ok(env.mgr.createTeam(a, t.id, 'Alpha').error === 'NO_TOURNAMENT', 'no registration while it is a draft');
  env.mgr.setStatus(t.id, 'publish');
  const r = env.mgr.createTeam(a, t.id, 'Alpha');
  ok(r.ok && r.team.code.length === 6, 'a team gets a 6-character join code');
  ok(env.mgr.createTeam(a, t.id, 'Again').error === 'ALREADY_IN_TEAM', 'one team per person per tournament');
  ok(env.mgr.createTeam(b, t.id, 'alpha').error === 'NAME_TAKEN', 'team names are unique (any case)');
  ok(env.mgr.lockTeam(a, r.team.id).error === 'TOO_FEW', 'a team needs the minimum players to lock');
  ok(env.mgr.joinTeam(b, r.team.code.toLowerCase()).ok, 'joining with the code (any case)');
  ok(env.mgr.lockTeam(b, r.team.id).error === 'CAPTAIN_ONLY', 'only the captain locks');
  ok(env.mgr.setCaptain(a, r.team.id, b.id).ok && env.mgr.team(r.team.id).captainId === b.id, 'the captain can hand the job over');
  ok(env.mgr.lockTeam(b, r.team.id).ok, 'locked');
  ok(env.mgr.joinTeam(c, r.team.code).error === 'TEAM_LOCKED', 'nobody joins a locked team');
  ok(env.mgr.leaveTeam(a, r.team.id).error === 'TEAM_LOCKED', 'nobody leaves a locked team');
  ok(env.mgr.kickMember(b, r.team.id, a.id).error === 'TEAM_LOCKED' && env.mgr.renameTeam(b, r.team.id, 'New').error === 'TEAM_LOCKED', 'a locked roster and name are fixed');
  const r2 = env.mgr.createTeam(c, t.id, 'Beta');
  env.mgr.joinTeam(d, r2.team.code);
  ok(env.mgr.lockTeam(c, r2.team.id).ok, 'second team locked');
  ok(env.mgr.createTeam(e, t.id, 'Gamma').error === 'FULL', 'a full tournament takes no more teams');
  ok(env.mgr.teamAction(r.team.id, 'unlock').ok && env.mgr.team(r.team.id).status === 'forming', 'the organizer can unlock a team before the draw');
  env.mgr.lockTeam(b, r.team.id);
  ok(env.mgr.leaveTeam(outsider, r.team.id).error === 'NOT_IN_TEAM', 'outsiders cannot act on a team');
  // closing: incomplete teams are dropped, complete ones locked
  const env2 = setup();
  const ps = users(env2, 5);
  const t2 = env2.mgr.createTournament({ name: 'Close Cup', settings: { minTeamSize: 2 } }).tournament;
  env2.mgr.setStatus(t2.id, 'publish');
  const x1 = env2.mgr.createTeam(ps[0], t2.id, 'Full').team;
  env2.mgr.joinTeam(ps[1], x1.code);
  const x2 = env2.mgr.createTeam(ps[2], t2.id, 'Solo').team;
  const x3 = env2.mgr.createTeam(ps[3], t2.id, 'Pair').team;
  env2.mgr.joinTeam(ps[4], x3.code);
  env2.mgr.lockTeam(ps[3], x3.id);
  const closed = env2.mgr.setStatus(t2.id, 'close');
  ok(closed.ok && closed.tournament.status === 'ready' && closed.tournament.draw, 'closing by hand also makes the draw (automatic draw on)');
  ok(env2.mgr.team(x1.id).status === 'locked' && env2.mgr.team(x2.id).status === 'removed' && env2.mgr.team(x3.id).status === 'locked', 'closing locks complete teams and drops incomplete ones');
  ok(env2.mgr.createTeam(ps[2], t2.id, 'Late').error === 'REGISTRATION_CLOSED', 'no new teams after closing');
  // registration window by time, then the automatic draw
  const env3 = setup();
  const ps3 = users(env3, 8);
  const t3 = env3.mgr.createTournament({ name: 'Timed Cup', settings: { regOpensAt: env3.clock.t + 10 * MINUTE, regClosesAt: env3.clock.t + 60 * MINUTE, startsAt: env3.clock.t + 120 * MINUTE } }).tournament;
  env3.mgr.setStatus(t3.id, 'publish');
  ok(env3.mgr.createTeam(ps3[0], t3.id, 'Early').error === 'REGISTRATION_CLOSED', 'registration opens at its time');
  env3.clock.t += 11 * MINUTE;
  register(env3, t3.id, ps3, 2);
  env3.clock.t += 50 * MINUTE;
  env3.mgr.tick();
  const t3b = env3.mgr.tournament(t3.id);
  ok(t3b.status === 'ready' && t3b.draw && t3b.draw.stages[0].startAt === t3b.settings.startsAt, 'closing time passes: registration closes and the draw is made by itself');
  ok(env3.mgr.updateTournament(t3.id, { settings: { maxTeams: 2 } }).ok && env3.mgr.tournament(t3.id).settings.maxTeams === 64, 'team limits are fixed after the draw');
  env3.clock.t = t3b.settings.startsAt - 9 * MINUTE;
  env3.mgr.tick();
  ok(Object.values(env3.mgr.tournament(t3.id).draw.matches).some((m) => m.status === 'open'), 'the lobby opens 10 minutes before the start');
  env3.clock.t = t3b.settings.startsAt;
  env3.mgr.tick();
  ok(Object.values(env3.mgr.tournament(t3.id).draw.matches).some((m) => m.status === 'live'), 'the match starts at its time');
}

// ---- 4. scheduler details ---------------------------------------------------
{
  // parallel limit: 8 first-stage matches with room for 3 at a time
  const env = setup();
  const ps = users(env, 128);
  const t = env.mgr.createTournament({ name: 'Wave Cup', settings: { maxParallel: 3, startsAt: env.clock.t + 30 * MINUTE } }).tournament;
  env.mgr.setStatus(t.id, 'publish');
  register(env, t.id, ps, 2);
  env.mgr.setStatus(t.id, 'close');
  env.mgr.makeDraw(t.id);
  env.clock.t += 20 * MINUTE; // lobbies open 10 minutes ahead
  env.mgr.tick();
  env.clock.t += 10 * MINUTE;
  env.mgr.tick();
  const live = Object.values(env.mgr.tournament(t.id).draw.matches).filter((m) => m.status === 'live' || m.status === 'open');
  ok(live.length === 3, 'only 3 matches at once (' + live.length + ')');
  const first = live.find((m) => m.status === 'live');
  env.mgr.onGameOver(first.roomCode, { leaderboard: first.teamIds.map((id, k) => ({ teamId: id, worth: k })) });
  env.mgr.tick();
  const next = Object.values(env.mgr.tournament(t.id).draw.matches).filter((m) => m.status === 'open');
  ok(next.length === 1 && next[0].startAt - env.clock.t >= 2 * MINUTE - 1, 'a finished match frees a place: the next lobby opens with notice');
  // practice round only in a team's first match ('first')
  const spec = env.game.rooms[next[0].roomCode].spec;
  ok(spec.settings.practice === true && spec.settings.lockBonus === undefined && spec.settings.botsFillTo >= 4, 'first matches get the practice round; no lock-in bonus; bots fill to 4 companies');
  ok(spec.teams.every((x) => x.members.length === 2 && x.captainUid === x.members[0].uid), 'rooms get each roster with its captain');
}
{
  // restart after a server restart: open -> reopened, live -> interrupted
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cupstore-'));
  const store = new Store(fileBackend(dir));
  const env = setup({ store });
  const ps = users(env, 16);
  const t = env.mgr.createTournament({ name: 'Restart Cup', settings: { startsAt: env.clock.t + 20 * MINUTE } }).tournament;
  env.mgr.setStatus(t.id, 'publish');
  register(env, t.id, ps, 2);
  env.mgr.setStatus(t.id, 'close');
  env.mgr.makeDraw(t.id);
  env.clock.t += 15 * MINUTE;
  env.mgr.tick(); // lobbies open
  env.clock.t += 5 * MINUTE;
  env.mgr.tick(); // matches live
  const before = env.mgr.tournament(t.id);
  ok(Object.values(before.draw.matches).filter((m) => m.status === 'live').length === 1, 'one match live (8 teams in the Semifinal)');
  store.flush().then(async () => {
    const store2 = new Store(fileBackend(dir));
    await store2.init();
    const env2 = setup({ store: store2 });
    env2.clock.t = env.clock.t;
    env2.mgr.init();
    const after = env2.mgr.tournament(t.id);
    ok(after && after.name === 'Restart Cup' && env2.mgr.teamsOf(t.id).length === 8, 'saved data loads back after a restart');
    const sf = Object.values(after.draw.matches).find((m) => m.stage === 0);
    ok(sf.status === 'interrupted' && !sf.roomCode, 'a match that was being played is marked interrupted');
    ok(env2.mgr.matchAction(t.id, sf.id, 'restart', { inMin: 3 }).ok, 'the organizer restarts it');
    env2.clock.t += MINUTE;
    env2.mgr.tick();
    const re = env2.mgr.tournament(t.id).draw.matches[sf.id];
    ok(re.status === 'open' && re.startAt - env2.clock.t >= 2 * MINUTE - 1, 'its lobby opens again with a few minutes notice');
    // the organizer can also enter a result by hand
    const order = re.teamIds.slice().reverse();
    ok(env2.mgr.matchAction(t.id, sf.id, 'result', { order }).ok, 'a result entered by hand');
    const done = env2.mgr.tournament(t.id).draw.matches[sf.id];
    ok(done.status === 'done' && done.advanced.join() === order.slice(0, 4).join(), 'the hand-entered order decides who moves on');
    env2.mgr.tick();
    const fin = Object.values(env2.mgr.tournament(t.id).draw.matches).find((m) => m.isFinal);
    ok(fin.teamIds.length === 4 && fin.status === 'ready' && !fin.startAt, 'the Final waits for the organizer');
    env2.mgr.setStage(t.id, 1, { startInMin: 5 });
    ok(env2.mgr.tournament(t.id).draw.matches[fin.id].status === 'open', 'starting the Final opens its lobby');
    // disqualified mid-way
    const loser = env2.mgr.team(order[0]);
    ok(loser.finalPlace === null && !loser.out, 'a finalist is neither placed nor out yet');
    finish();
  });
}

function finish() {
  console.log('\n' + pass + '/' + (pass + fails.length) + ' checks passed');
  if (fails.length) process.exit(1);
}
