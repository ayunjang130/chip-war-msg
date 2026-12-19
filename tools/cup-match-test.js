// tools/cup-match-test.js
// A whole MSX Cup on the real server: accounts (test sign-in), the
// allowlist, 10 teams registering, the draw, real fast-forwarded games
// joined from accounts, a server restart between stages, the organizer
// starting the Semifinal and the Final, and the champion.
// Run: node tools/cup-match-test.js   (about two minutes)
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const PORT = 4700 + Math.floor(Math.random() * 200);
const URL = 'http://localhost:' + PORT;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cup-e2e-'));
const ADMIN = 'boss@school.org';

let pass = 0;
const fails = [];
function ok(c, msg) {
  if (c) pass += 1;
  else fails.push(msg);
  console.log((c ? '  PASS ' : '  FAIL ') + msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, step) {
  const t0 = Date.now();
  while (Date.now() - t0 < (ms || 20000)) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {}
    await sleep(step || 100);
  }
  return null;
}

let srv = null;
let srvLog = '';
function startServer() {
  return new Promise((resolve, reject) => {
    srv = spawn(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: Object.assign({}, process.env, { PORT: String(PORT), MSX_TIME_SCALE: '0.03', CUP_MIN_LOBBY_SEC: '2', CUP_DEV_LOGIN: '1', CUP_DATA_DIR: DATA, ADMIN_EMAILS: ADMIN, RENDER: '', ANTHROPIC_API_KEY: '' }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const onData = (d) => {
      srvLog += d.toString();
      if (/\[cup\] ready/.test(srvLog)) resolve();
    };
    srv.stdout.on('data', onData);
    srv.stderr.on('data', (d) => (srvLog += d.toString()));
    srv.on('exit', (code) => reject(new Error('server exited ' + code)));
    setTimeout(() => reject(new Error('server did not start')), 15000);
  });
}
async function stopServer() {
  if (!srv) return;
  const p = new Promise((r) => srv.once('exit', r));
  srv.kill('SIGTERM');
  await p;
  srv = null;
}

// a tiny cookie-keeping client per person
function person(email, name) {
  const me = { email, name, cookie: '' };
  me.call = async (method, url, body) => {
    const res = await fetch(URL + url, {
      method,
      headers: Object.assign({ 'content-type': 'application/json', origin: URL }, me.cookie ? { cookie: me.cookie } : {}),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const set = res.headers.get('set-cookie');
    if (set) me.cookie = set.split(';')[0];
    let data = null;
    try {
      data = await res.json();
    } catch (e) {}
    return Object.assign({ status: res.status }, data || {});
  };
  me.get = (url) => me.call('GET', url);
  me.post = (url, body) => me.call('POST', url, body || {});
  return me;
}

(async () => {
  await startServer();
  const boss = person(ADMIN, 'Organizer');
  const cfg = await boss.get('/api/cup/config');
  ok(cfg.ok && cfg.devLogin === true && cfg.firebase === null && cfg.saved === true, 'config: test sign-in on, no Firebase, data saved to files');

  // ---------- access ----------
  let r = await boss.post('/api/cup/dev-login', { email: ADMIN, name: 'Organizer' });
  ok(r.ok && r.isAdmin, 'the organizer signs in (ADMIN_EMAILS)');
  const players = Array.from({ length: 21 }, (_, i) => person('p' + i + '@school.org', 'Player ' + i));
  r = await players[0].post('/api/cup/dev-login', { email: players[0].email });
  ok(r.status === 403 && r.error === 'NOT_ALLOWED', 'an email not on the list cannot sign in');
  r = await boss.post('/api/cup/admin/allowlist', { add: players.map((p) => p.email).join('\n') + '\nnot-an-email' });
  ok(r.ok && r.allowlist.length === 21 && r.rejected.length === 1, 'organizer adds 21 emails (one bad line reported)');
  for (const p of players) {
    r = await p.post('/api/cup/dev-login', { email: p.email, name: p.name });
    if (!r.ok) ok(false, 'sign in ' + p.email);
  }
  ok(players.every((p) => p.cookie), 'all 21 players signed in');
  r = await players[0].get('/api/cup/admin/state');
  ok(r.status === 403, 'players cannot open the organizer pages');
  r = await players[0].call('POST', '/api/cup/admin/tournaments', { name: 'Hack' });
  ok(r.status === 403, 'players cannot create tournaments');
  r = await fetch(URL + '/api/cup/me', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example', cookie: players[0].cookie }, body: '{"name":"x"}' });
  ok(r.status === 403, 'a request from another site is refused');

  // ---------- the tournament ----------
  r = await boss.post('/api/cup/admin/tournaments', {
    name: 'Winter Cup',
    tagline: 'Test run',
    settings: { maxTeams: 16, minTeamSize: 2, maxTeamSize: 3, autoDraw: false, gapMin: 0, lobbyMin: 2, autoThrough: 'quarterfinals', maxParallel: 8, game: { practice: 'never', strategyDraft: false, investing: true, botsFillTo: 4 }, prizes: [{ place: 1, text: '$100 gift card' }, { place: 2, text: '$50 gift card' }] }
  });
  ok(r.ok && r.tournament.status === 'draft', 'tournament created as a draft');
  const tid = r.tournament.id;
  r = await players[1].get('/api/cup/tournaments/' + tid);
  ok(r.status === 404, 'a draft is hidden from players');
  r = await boss.post('/api/cup/admin/tournaments/' + tid + '/status', { action: 'publish' });
  ok(r.ok && r.tournament.status === 'open', 'published: registration open');

  // 10 teams of 2; the 21st player stays out
  const teams = [];
  for (let i = 0; i < 10; i++) {
    const cap = players[2 * i];
    const mate = players[2 * i + 1];
    r = await cap.post('/api/cup/tournaments/' + tid + '/teams', { name: 'Team ' + String.fromCharCode(65 + i) });
    if (!r.ok) ok(false, 'create team ' + i + ' ' + r.error);
    const team = r.team;
    r = await mate.post('/api/cup/teams/join', { code: team.code });
    if (!r.ok) ok(false, 'join ' + i + ' ' + r.error);
    r = await cap.post('/api/cup/teams/' + team.id + '/lock');
    if (!r.ok) ok(false, 'lock ' + i + ' ' + r.error);
    teams.push({ id: team.id, name: team.name, cap, mate, code: team.code });
  }
  r = await players[20].post('/api/cup/teams/join', { code: teams[0].code });
  ok(r.error === 'TEAM_LOCKED', 'a locked team takes nobody new');
  r = await players[1].post('/api/cup/teams/' + teams[0].id + '/leave');
  ok(r.error === 'TEAM_LOCKED', 'nobody leaves a locked team');
  r = await players[1].get('/api/cup/me');
  ok(r.ok && r.teams.length === 1 && r.teams[0].team.code === teams[0].code, 'my page shows my team and its code');
  r = await players[5].get('/api/cup/tournaments/' + tid);
  ok(r.ok && r.tournament.locked === 10 && r.tournament.teams.every((x) => x.code === undefined), 'the public page lists 10 teams, no join codes');

  r = await boss.post('/api/cup/admin/tournaments/' + tid + '/status', { action: 'close' });
  ok(r.ok && r.tournament.status === 'closed', 'registration closed');
  r = await boss.post('/api/cup/admin/tournaments/' + tid + '/draw');
  ok(r.ok && r.tournament.status === 'ready', 'draw made');
  let view = (await players[0].get('/api/cup/tournaments/' + tid)).tournament;
  ok(view.draw.stages.map((s) => s.name).join(' > ') === 'Quarterfinals > Semifinal > Final', 'stages: Quarterfinals > Semifinal > Final');
  ok(view.draw.stages[0].matches.map((m) => m.teams.length).join('+') === '5+5', '10 teams: two Quarterfinals of 5');
  // start the Quarterfinals now (they open, then start 2 s later)
  r = await boss.post('/api/cup/admin/tournaments/' + tid + '/stages/0', { mode: 'auto', startInMin: 0 });
  ok(r.ok, 'organizer starts the Quarterfinals');

  // ---------- playing: every player opens their match from their account ----------
  const sockets = [];
  const outcomes = {};
  async function playStage(stageIndex) {
    const v = (await players[0].get('/api/cup/tournaments/' + tid)).tournament;
    const st = v.draw.stages[stageIndex];
    const inStage = new Set(st.matches.flatMap((m) => m.teams.map((x) => x.id)));
    const mine = teams.filter((t) => inStage.has(t.id));
    for (const t of mine) {
      for (const p of [t.cap, t.mate]) {
        const me = await waitFor(async () => {
          const x = await p.get('/api/cup/me');
          const nm = x.teams && x.teams[0] && x.teams[0].nextMatch;
          return nm && (nm.status === 'open' || nm.status === 'live') ? nm : null;
        }, 20000);
        if (!me) {
          ok(false, p.email + ' sees their match open');
          continue;
        }
        const s = io(URL, { transports: ['websocket'], extraHeaders: { cookie: p.cookie }, forceNew: true });
        sockets.push(s);
        s.on('GAME_OVER', (g) => {
          if (g.cup) outcomes[p.email + '@' + stageIndex] = g.cup;
          if (g.cup) boards.push(g);
        });
        s.on('STAGE_START', (q) => {
          if (q.stage === 'pricing') s.emit('STAGE_CONFIRM', { roomCode: s.room, teamId: s.teamId, choice: { price: 48 + Math.floor(Math.random() * 10) } }, () => {});
        });
        const res = await new Promise((resolve) => s.emit('CUP_JOIN', { matchId: me.id }, resolve));
        if (!res.ok) ok(false, p.email + ' joins: ' + res.error);
        s.room = res.roomCode;
        s.teamId = res.teamId;
        p.lastJoin = res;
      }
    }
    return mine;
  }
  const boards = [];
  const qfTeams = await playStage(0);
  ok(qfTeams.length === 10 && teams.every((t) => t.cap.lastJoin && t.cap.lastJoin.ok && t.cap.lastJoin.cup && t.cap.lastJoin.cup.stageName === 'Quarterfinals'), 'all 20 players joined their Quarterfinal from their accounts');
  ok(teams[0].cap.lastJoin.teamId === teams[0].id, 'each player lands in their own team');
  // errors
  const stranger = io(URL, { transports: ['websocket'], forceNew: true });
  r = await new Promise((resolve) => stranger.emit('CUP_JOIN', { matchId: view.draw.stages[0].matches[0].id }, resolve));
  ok(r.error === 'SIGN_IN', 'not signed in: no seat');
  const outsider = io(URL, { transports: ['websocket'], extraHeaders: { cookie: players[20].cookie }, forceNew: true });
  r = await new Promise((resolve) => outsider.emit('CUP_JOIN', { matchId: view.draw.stages[0].matches[0].id }, resolve));
  ok(r.error === 'NOT_IN_MATCH', 'a player not in this match gets no seat');
  r = await new Promise((resolve) => stranger.emit('JOIN_ROOM', { roomCode: teams[0].cap.lastJoin.roomCode, teamName: 'Sneaky', memberName: 'X' }, resolve));
  ok(r.error === 'CUP_ROOM', 'a tournament room cannot be joined with its room code');
  stranger.close();
  outsider.close();

  const qfDone = await waitFor(async () => {
    const v = (await players[0].get('/api/cup/tournaments/' + tid)).tournament;
    return v.draw.stages[0].status === 'done' ? v : null;
  }, 150000, 500);
  ok(!!qfDone, 'both Quarterfinals were played to the end');
  if (!qfDone) throw new Error('stopped');
  const qfOut = qfDone.draw.stages[0].matches;
  ok(qfOut.every((m) => m.teams.filter((x) => x.advanced).length === 4 && m.teams.every((x) => x.place)), 'each Quarterfinal placed its 5 teams and sent 4 up');
  const capOutcome = outcomes[teams[0].cap.email + '@0'];
  ok(capOutcome && capOutcome.teams[teams[0].id] && typeof capOutcome.teams[teams[0].id].advanced === 'boolean' && capOutcome.nextStageName === 'Semifinal', 'the final game screen tells each team if it moved on');
  // the final table follows the official places; bots come after, unranked
  ok(
    boards.length > 0 &&
      boards.every((g) => {
        const lb = g.leaderboard;
        const ranked = lb.filter((t) => t.place);
        const firstBot = lb.findIndex((t) => t.isBot);
        return ranked.every((t, i) => t.place === i + 1 && !t.isBot && g.cup.teams[t.teamId].place === t.place) && (firstBot < 0 || lb.slice(firstBot).every((t) => t.isBot && !t.place)) && g.winner && g.winner.place === 1;
      }),
    'the final table shows the official places, bots after them'
  );
  view = qfDone;
  const sf = view.draw.stages[1];
  ok(sf.status === 'ready' && !sf.startAt && sf.matches[0].teams.length === 8, 'the Semifinal is set with 8 teams and waits for the organizer');
  sockets.forEach((s) => s.close());
  sockets.length = 0;

  // ---------- a server restart between stages ----------
  await stopServer();
  await startServer();
  r = await players[0].get('/api/cup/me');
  ok(r.ok && r.user && r.user.email === players[0].email, 'after a restart everyone is still signed in');
  view = (await players[0].get('/api/cup/tournaments/' + tid)).tournament;
  ok(view.draw.stages[0].status === 'done' && view.draw.stages[1].matches[0].teams.length === 8, 'after a restart the results and the Semifinal line-up are still there');

  // ---------- Semifinal and Final, started by the organizer ----------
  r = await boss.post('/api/cup/admin/tournaments/' + tid + '/stages/1', { startInMin: 0 });
  ok(r.ok, 'organizer starts the Semifinal');
  await playStage(1);
  const sfDone = await waitFor(async () => {
    const v = (await players[0].get('/api/cup/tournaments/' + tid)).tournament;
    return v.draw.stages[1].status === 'done' ? v : null;
  }, 150000, 500);
  ok(!!sfDone, 'the Semifinal was played');
  sockets.forEach((s) => s.close());
  sockets.length = 0;
  r = await boss.post('/api/cup/admin/tournaments/' + tid + '/stages/2', { startInMin: 0 });
  ok(r.ok, 'organizer starts the Final');
  await playStage(2);
  const fin = await waitFor(async () => {
    const v = (await players[0].get('/api/cup/tournaments/' + tid)).tournament;
    return v.status === 'finished' ? v : null;
  }, 150000, 500);
  ok(!!fin && fin.places.length === 4, 'the Final was played: 4 places');
  const champ = fin && teams.find((t) => t.id === fin.places[0].teamId);
  const champOutcome = champ && (outcomes[champ.cap.email + '@2'] || outcomes[champ.mate.email + '@2']);
  ok(champOutcome && champOutcome.isFinal && champOutcome.teams[champ.id].place === 1 && champOutcome.teams[champ.id].prize === '$100 gift card', 'the champion sees 1st place and the prize on the final screen');
  const second = fin && fin.places[1];
  const secondOutcome = second && Object.entries(outcomes).find(([k, v]) => k.endsWith('@2') && v.teams[second.teamId])[1];
  ok(secondOutcome && secondOutcome.teams[second.teamId].prize === '$50 gift card', 'the runner-up sees 2nd place and its prize');
  sockets.forEach((s) => s.close());

  // ---------- access can be taken away ----------
  r = await boss.post('/api/cup/admin/allowlist', { remove: [players[3].email] });
  r = await players[3].get('/api/cup/me');
  ok(r.ok && r.user === null, 'taking an email off the list signs that person out at once');
  await sleep(600); // saves are batched for 150 ms
  r = await boss.get('/api/cup/admin/system');
  ok(r.ok && r.storage.backend === 'file' && r.storage.pending === 0 && !r.firebaseAdmin, 'system page: file storage, nothing waiting to be saved (' + JSON.stringify(r.storage && { backend: r.storage.backend, pending: r.storage.pending }) + ')');
  ok(r.load && typeof r.load.cores === 'number' && typeof r.load.lagMs === 'number' && ['fine', 'busy', 'overloaded'].includes(r.load.level), 'system page: server load measured (' + JSON.stringify(r.load) + ')');

  await stopServer();
  console.log('\n' + pass + '/' + (pass + fails.length) + ' checks passed');
  const errs = srvLog.split('\n').filter((l) => /Error|failed|\[msx\].*fail/i.test(l));
  console.log('server error lines: ' + errs.length);
  errs.slice(0, 10).forEach((l) => console.log('   ' + l));
  process.exit(fails.length ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  console.log(srvLog.split('\n').slice(-30).join('\n'));
  await stopServer();
  process.exit(1);
});
