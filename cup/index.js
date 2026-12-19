// cup/index.js
// Wires MSX Cup into the game server: saved data, accounts, the tournament
// manager and its scheduler, the /api/cup endpoints and the /cup site.
// The game server passes in `game` (how to make and run match rooms).
'use strict';

const path = require('path');
const express = require('express');
const { createStore, parseServiceAccount, firebaseAppFrom } = require('./store');
const { createAuth, parseWebConfig } = require('./auth');
const { CupManager } = require('./manager');
const { createLoadMeter } = require('./load');

const TICK_MS = 2000;

function createCup({ app, game, env }) {
  const E = env || process.env;
  const store = createStore(E);
  const sa = parseServiceAccount(E.FIREBASE_SERVICE_ACCOUNT);
  const firebaseApp = sa ? firebaseAppFrom(sa) : null;
  const webConfig = parseWebConfig(E.FIREBASE_WEB_CONFIG, sa && sa.project_id, E.FIREBASE_API_KEY);
  const auth = createAuth({ store, env: E, firebaseApp });
  const manager = new CupManager({ store, auth, game });
  const load = createLoadMeter();
  let ready = false;
  let startError = null;
  const startedAt = Date.now();

  // Saved data loads once before anything else works. If the database
  // can't be reached, MSX Cup says so and tries again every 20 s (it never
  // starts on an empty copy, which would split accounts and teams). The
  // casual game doesn't depend on any of this.
  const RETRY_MS = 20000;
  let attempts = 0;
  let resolveReady;
  const readyPromise = new Promise((resolve) => (resolveReady = resolve));
  function start() {
    attempts += 1;
    store
      .init()
      .then(() => {
        manager.init();
        ready = true;
        startError = null;
        setInterval(() => manager.tick(), TICK_MS).unref();
        manager.tick();
        console.log('[cup] ready (' + store.status().backend + ', ' + store.all('tournaments').length + ' tournaments, ' + store.all('users').length + ' accounts)' + (attempts > 1 ? ' after ' + attempts + ' attempts' : ''));
        resolveReady();
      })
      .catch((err) => {
        startError = String((err && err.message) || err).split('\n')[0].slice(0, 300);
        console.error('[cup] could not load saved data (attempt ' + attempts + ', trying again in ' + RETRY_MS / 1000 + ' s): ' + startError);
        setTimeout(start, RETRY_MS).unref();
      });
  }
  start();

  // ---------- small helpers ----------
  // Request limits count per account once signed in. Before that they count
  // per network address, and a whole school shares one: those limits are
  // high enough for everyone signing in at the same bell.
  const hits = new Map();
  function limited(req, key, perMin) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const k = key + '|' + (req.user ? 'u:' + req.user.id : 'ip:' + ip);
    const now = Date.now();
    const h = hits.get(k) || { n: 0, since: now };
    if (now - h.since > 60000) {
      h.n = 0;
      h.since = now;
    }
    h.n += 1;
    hits.set(k, h);
    if (hits.size > 5000) hits.clear();
    return h.n > perMin;
  }
  function reply(res, out) {
    if (!out || out.ok === false) return res.status(out && out.error === 'SIGN_IN' ? 401 : 400).json(out || { ok: false, error: 'FAILED' });
    res.json(out);
  }

  const api = express.Router();
  api.use(express.json({ limit: '64kb' }));
  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (startError) return res.status(503).json({ ok: false, error: 'STORAGE_ERROR', detail: startError });
    if (!ready) return res.status(503).json({ ok: false, error: 'STARTING' });
    req.user = auth.userFromCookieHeader(req.headers.cookie);
    req.isAdmin = !!(req.user && auth.isAdminEmail(req.user.email));
    if (req.method !== 'GET') {
      // same-site JSON only (a form on another site can't post here)
      const origin = req.headers.origin;
      if (origin) {
        const host = req.headers['x-forwarded-host'] || req.headers.host;
        let ok = false;
        try {
          ok = new URL(origin).host === host;
        } catch (e) {}
        if (!ok) return res.status(403).json({ ok: false, error: 'BAD_ORIGIN' });
      }
      if (!req.is('application/json')) return res.status(415).json({ ok: false, error: 'JSON_ONLY' });
      if (limited(req, 'post', req.user ? 120 : 1500)) return res.status(429).json({ ok: false, error: 'SLOW_DOWN' });
    }
    next();
  });
  const needUser = (req, res, next) => (req.user ? next() : res.status(401).json({ ok: false, error: 'SIGN_IN' }));
  const needAdmin = (req, res, next) => (req.isAdmin ? next() : res.status(req.user ? 403 : 401).json({ ok: false, error: req.user ? 'ADMIN_ONLY' : 'SIGN_IN' }));
  const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

  // ---------- accounts ----------
  // Which sign-in methods the site offers (the organizer picks them on the
  // System page; each must also be turned on in Firebase). The emailed link
  // is off by default: Firebase's free plan sends only 5 a day.
  const METHODS = ['google', 'password', 'link'];
  const DEFAULT_METHODS = ['google', 'password'];
  function signinMethods() {
    const c = store.get('config', 'signin');
    const m = c && Array.isArray(c.methods) ? METHODS.filter((x) => c.methods.includes(x)) : DEFAULT_METHODS;
    return m.length ? m : DEFAULT_METHODS;
  }
  // local testing against the Firebase Auth emulator (never on Render)
  const authEmulator = E.FIREBASE_AUTH_EMULATOR_HOST && E.RENDER !== 'true' ? 'http://' + E.FIREBASE_AUTH_EMULATOR_HOST : null;
  api.get('/config', (req, res) => {
    res.json({ ok: true, firebase: webConfig, methods: signinMethods(), authEmulator, devLogin: auth.devLogin, saved: store.status().saved, now: Date.now() });
  });
  api.get('/me', (req, res) => {
    if (!req.user) return res.json({ ok: true, user: null });
    res.json(Object.assign({ ok: true }, manager.me(req.user)));
  });
  api.post('/session', async (req, res) => {
    if (limited(req, 'login', 600)) return res.status(429).json({ ok: false, error: 'SLOW_DOWN' });
    const out = await auth.loginWithIdToken(body(req).idToken);
    if (out.error) return res.status(out.error === 'NOT_ALLOWED' ? 403 : 400).json({ ok: false, error: out.error, email: out.email });
    auth.setCookie(req, res, out.user);
    res.json(Object.assign({ ok: true }, manager.me(out.user)));
  });
  api.post('/dev-login', (req, res) => {
    if (limited(req, 'login', 600)) return res.status(429).json({ ok: false, error: 'SLOW_DOWN' });
    const out = auth.loginDev(body(req).email, body(req).name);
    if (out.error) return res.status(out.error === 'NOT_ALLOWED' ? 403 : 400).json({ ok: false, error: out.error, email: out.email });
    auth.setCookie(req, res, out.user);
    res.json(Object.assign({ ok: true }, manager.me(out.user)));
  });
  api.post('/logout', (req, res) => {
    auth.clearCookie(req, res);
    res.json({ ok: true });
  });
  api.post('/me', needUser, (req, res) => {
    const out = manager.setUserName(req.user, body(req).name);
    if (!out.ok) return reply(res, out);
    res.json(Object.assign({ ok: true }, manager.me(out.user)));
  });
  // Does this email have access? (The sign-in page asks before sending a
  // sign-in link, so nobody waits for an email that won't work.)
  api.post('/check-email', (req, res) => {
    if (limited(req, 'check', 600)) return res.status(429).json({ ok: false, error: 'SLOW_DOWN' });
    res.json({ ok: true, allowed: auth.isAllowed(body(req).email) });
  });

  // ---------- tournaments and teams ----------
  api.get('/tournaments', (req, res) => res.json({ ok: true, tournaments: manager.listPublic(), now: Date.now() }));
  api.get('/tournaments/:id', (req, res) => {
    const t = manager.tournamentPublic(req.params.id, { user: req.user, isAdmin: req.isAdmin });
    if (!t) return res.status(404).json({ ok: false, error: 'NO_TOURNAMENT' });
    res.json({ ok: true, tournament: t });
  });
  api.post('/tournaments/:id/teams', needUser, (req, res) => reply(res, manager.createTeam(req.user, req.params.id, body(req).name)));
  api.post('/teams/join', needUser, (req, res) => reply(res, manager.joinTeam(req.user, body(req).code)));
  api.post('/teams/:id/leave', needUser, (req, res) => reply(res, manager.leaveTeam(req.user, req.params.id)));
  api.post('/teams/:id/lock', needUser, (req, res) => reply(res, manager.lockTeam(req.user, req.params.id)));
  api.post('/teams/:id/rename', needUser, (req, res) => reply(res, manager.renameTeam(req.user, req.params.id, body(req).name)));
  api.post('/teams/:id/kick', needUser, (req, res) => reply(res, manager.kickMember(req.user, req.params.id, body(req).memberId)));
  api.post('/teams/:id/captain', needUser, (req, res) => reply(res, manager.setCaptain(req.user, req.params.id, body(req).memberId)));

  // ---------- organizer ----------
  api.post('/admin/signin', needAdmin, (req, res) => {
    const want = Array.isArray(body(req).methods) ? body(req).methods : [];
    const methods = METHODS.filter((x) => want.includes(x));
    if (!methods.length) return res.status(400).json({ ok: false, error: 'NEED_A_METHOD' });
    store.put('config', 'signin', { methods });
    res.json({ ok: true, methods });
  });
  api.get('/admin/state', needAdmin, (req, res) => res.json(Object.assign({ ok: true, load: load.read() }, manager.adminState())));
  api.get('/admin/system', needAdmin, (req, res) => {
    const mem = process.memoryUsage();
    res.json({
      ok: true,
      storage: store.status(),
      firebaseAdmin: !!firebaseApp,
      firebaseProject: sa ? sa.project_id : null,
      webConfig: !!webConfig,
      sessionSecret: !!(E.SESSION_SECRET && E.SESSION_SECRET.length >= 16),
      adminEmails: Array.from(auth.adminEmails),
      devLogin: auth.devLogin,
      onRender: E.RENDER === 'true',
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      memoryMB: Math.round(mem.rss / 1e6),
      load: load.read(),
      signinMethods: signinMethods(),
      rooms: game && game.roomCount ? game.roomCount() : null
    });
  });
  api.post('/admin/store-test', needAdmin, async (req, res) => {
    try {
      res.json(Object.assign({ ok: true }, await store.selfTest()));
    } catch (err) {
      res.json({ ok: false, error: 'STORE_FAILED', detail: (err && err.message) || String(err) });
    }
  });
  api.post('/admin/allowlist', needAdmin, (req, res) => {
    const b = body(req);
    const split = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).filter((x) => String(x).trim());
    const out = auth.setAllowlist(split(b.add), split(b.remove));
    manager.changed();
    res.json({ ok: true, allowlist: out.emails, rejected: out.bad });
  });
  api.post('/admin/tournaments', needAdmin, (req, res) => reply(res, manager.createTournament(body(req))));
  api.post('/admin/tournaments/:id', needAdmin, (req, res) => reply(res, manager.updateTournament(req.params.id, body(req))));
  api.post('/admin/tournaments/:id/status', needAdmin, (req, res) => reply(res, manager.setStatus(req.params.id, body(req).action)));
  api.post('/admin/tournaments/:id/draw', needAdmin, (req, res) => reply(res, manager.makeDraw(req.params.id)));
  api.post('/admin/tournaments/:id/stages/:s', needAdmin, (req, res) => reply(res, manager.setStage(req.params.id, Number(req.params.s), body(req))));
  api.post('/admin/tournaments/:id/matches/:mid/:action', needAdmin, (req, res) => reply(res, manager.matchAction(req.params.id, req.params.mid, req.params.action, body(req))));
  api.post('/admin/teams/:id/:action', needAdmin, (req, res) => reply(res, manager.teamAction(req.params.id, req.params.action)));

  api.use((req, res) => res.status(404).json({ ok: false, error: 'NOT_FOUND' }));
  // eslint-disable-next-line no-unused-vars
  api.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'BAD_JSON' });
    console.error('[cup] api error:', err && err.stack);
    res.status(500).json({ ok: false, error: 'SERVER_ERROR' });
  });

  app.use('/api/cup', api);
  const site = path.join(__dirname, '..', 'cup-site');
  app.get('/cup/admin', (req, res) => res.sendFile(path.join(site, 'admin.html')));
  app.use('/cup', express.static(site));
  app.get(['/tournament', '/tournaments'], (req, res) => res.redirect('/cup'));

  return {
    store,
    auth,
    manager,
    ready: readyPromise,
    isReady: () => ready,
    userFromCookieHeader: (h) => (ready ? auth.userFromCookieHeader(h) : null),
    onGameOver: (code, payload) => (ready ? manager.onGameOver(code, payload) : null),
    seatFor: (user, matchId) => manager.seatFor(user, matchId),
    flush: () => store.flush()
  };
}

module.exports = { createCup };
