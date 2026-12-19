// MSX Cup: shared browser code for the site and the admin console.
// API calls, sign-in (Firebase: Google or an emailed link; test sign-in
// when the server allows it), times and small DOM helpers.
(function (global) {
  'use strict';

  const FB_VERSION = '12.12.0';
  const EMAIL_KEY = 'msxCupEmail';

  // ---------- API ----------
  const ERRORS = {
    SIGN_IN: 'Sign in first.',
    NOT_ALLOWED: 'This email isn\u2019t on the MSX Cup list. Ask the organizer to add it.',
    EMAIL_NOT_VERIFIED: 'That account\u2019s email isn\u2019t verified.',
    NO_EMAIL: 'Enter a valid email address.',
    BAD_TOKEN: 'The sign-in didn\u2019t go through. Try again.',
    NOT_CONFIGURED: 'Sign-in isn\u2019t set up on this server yet (organizer: see the System page).',
    NOT_AVAILABLE: 'Test sign-in is off on this server.',
    REGISTRATION_CLOSED: 'Registration is closed for this tournament.',
    ALREADY_IN_TEAM: 'You\u2019re already in a team for this tournament.',
    NAME_TAKEN: 'Another team already uses that name.',
    NAME_TOO_SHORT: 'Use at least 2 characters.',
    FULL: 'The tournament is full.',
    BAD_CODE: 'No team has that code. Check it with your captain.',
    TEAM_LOCKED: 'That team is locked: its players can\u2019t change.',
    TEAM_FULL: 'That team is full.',
    TOO_FEW: 'Your team needs more players before it can lock.',
    CAPTAIN_ONLY: 'Only the captain can do that.',
    NOT_IN_TEAM: 'You\u2019re not in that team.',
    BAD_MEMBER: 'That player isn\u2019t in your team.',
    TEAM_OUT: 'Your team is out of the tournament.',
    NO_TOURNAMENT: 'That tournament doesn\u2019t exist (or isn\u2019t published yet).',
    ADMIN_ONLY: 'Only the organizer can do that.',
    BAD_STATE: 'That can\u2019t be done right now.',
    TOO_FEW_TEAMS: 'A draw needs at least 2 locked teams.',
    ALREADY_STARTED: 'Matches have started: the draw can\u2019t change now.',
    BELOW_LOCKED: 'More teams than that are already locked.',
    STAGE_DONE: 'That stage is already over.',
    BAD_ORDER: 'Place every team exactly once.',
    USE_DISQUALIFY: 'After the draw, disqualify the team instead.',
    SLOW_DOWN: 'Too many requests. Wait a moment.',
    STARTING: 'The server is starting. Try again in a few seconds.',
    NEED_A_METHOD: 'Keep at least one way to sign in.',
    EMAIL_NOT_VERIFIED: 'Verify your email first: open the link we emailed you.',
    STORAGE_ERROR: 'MSX Cup can\u2019t reach its database right now, so sign-in and registration are paused. It keeps trying by itself. The casual game still works.',
    BAD_ORIGIN: 'Request refused.',
    SERVER_ERROR: 'Something went wrong on the server.',
    NETWORK: 'Can\u2019t reach the server. Check your connection.'
  };
  function errorText(code, extra) {
    if (code === 'TOO_FEW' && extra && extra.need) return 'Your team needs at least ' + extra.need + ' players before it can lock.';
    return ERRORS[code] || 'Something went wrong (' + code + ').';
  }
  async function call(method, path, body) {
    let res;
    try {
      res = await fetch('/api/cup' + path, {
        method,
        credentials: 'same-origin',
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    } catch (e) {
      return { ok: false, error: 'NETWORK', message: errorText('NETWORK') };
    }
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = { ok: false, error: 'SERVER_ERROR' };
    }
    if (!data.ok && data.error) data.message = errorText(data.error, data) + (data.error === 'STORAGE_ERROR' && data.detail ? ' (' + data.detail + ')' : '');
    return data;
  }
  const api = {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b || {})
  };

  // ---------- server clock ----------
  let skew = 0; // server time - local time
  function syncClock(serverNow) {
    if (typeof serverNow === 'number') skew = serverNow - Date.now();
  }
  const now = () => Date.now() + skew;

  // ---------- formatting ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function fmtDate(ms, opts) {
    if (!ms) return '';
    const d = new Date(ms);
    const o = opts || {};
    const sameYear = d.getFullYear() === new Date().getFullYear();
    const date = d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: sameYear ? undefined : 'numeric' });
    if (o.dateOnly) return date;
    return date + ', ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function fmtTime(ms) {
    return ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  }
  function fmtWhen(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const t = new Date(now());
    const sameDay = d.toDateString() === t.toDateString();
    return sameDay ? 'today at ' + fmtTime(ms) : fmtDate(ms);
  }
  function countdown(ms) {
    let s = Math.max(0, Math.round((ms - now()) / 1000));
    const d = Math.floor(s / 86400);
    s -= d * 86400;
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    if (d) return d + 'd ' + h + 'h';
    if (h) return h + 'h ' + String(m).padStart(2, '0') + 'm';
    return m + ':' + String(s).padStart(2, '0');
  }
  function ordinal(n) {
    const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
    return n + s;
  }
  function money(n) {
    if (n == null) return '';
    const a = Math.abs(n);
    const s = a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e4 ? (a / 1e3).toFixed(1) + 'k' : Math.round(a).toLocaleString('en-US');
    return (n < 0 ? '\u2212$' : '$') + s;
  }
  // datetime-local <-> epoch ms (the browser's own time zone)
  function toLocalInput(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function fromLocalInput(v) {
    if (!v) return null;
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : null;
  }
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  function setHTML(el, html) {
    if (!el || el.__html === html) return false;
    el.__html = html;
    el.innerHTML = html;
    return true;
  }
  let toastTimer = null;
  function toast(text, kind) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.className = 'toast'), 3600);
  }

  // ---------- sign-in ----------
  let config = null;
  async function loadConfig() {
    if (config) return config;
    const r = await api.get('/config');
    if (r.ok) {
      config = r;
      syncClock(r.now);
    }
    return r;
  }
  let emulatorOn = false;
  async function firebase() {
    const conf = await loadConfig();
    const cfg = conf.firebase;
    if (!cfg) throw Object.assign(new Error('not configured'), { code: 'NOT_CONFIGURED' });
    const appMod = await import('https://www.gstatic.com/firebasejs/' + FB_VERSION + '/firebase-app.js');
    const m = await import('https://www.gstatic.com/firebasejs/' + FB_VERSION + '/firebase-auth.js');
    const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(cfg);
    const auth = m.getAuth(app);
    if (conf.authEmulator && !emulatorOn) {
      // local testing only: the server offers this only off Render
      m.connectAuthEmulator(auth, conf.authEmulator, { disableWarnings: true });
      emulatorOn = true;
    }
    return { auth, m };
  }
  function firebaseError(err) {
    const code = (err && err.code) || '';
    if (code === 'NOT_CONFIGURED') return errorText('NOT_CONFIGURED');
    if (code === 'auth/popup-blocked') return 'Your browser blocked the sign-in window. Allow pop-ups for this site, or use the email link.';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return '';
    if (code === 'auth/unauthorized-domain') return 'This website isn\u2019t on Firebase\u2019s list of authorized domains (organizer: Firebase \u2192 Authentication \u2192 Settings).';
    if (code === 'auth/operation-not-allowed') return 'That sign-in method isn\u2019t turned on in Firebase (organizer: Authentication \u2192 Sign-in method).';
    if (code === 'auth/invalid-action-code' || code === 'auth/expired-action-code') return 'That sign-in link has expired or was already used. Ask for a new one.';
    if (code === 'auth/invalid-email') return errorText('NO_EMAIL');
    if (code === 'auth/network-request-failed') return errorText('NETWORK');
    if (code === 'auth/quota-exceeded') return 'Firebase has sent all the sign-in emails it allows today. Use Google or email and password instead.';
    if (code === 'auth/email-already-in-use') return 'There\u2019s already an account for this email. Sign in instead, or use \u201cForgot password?\u201d.';
    if (code === 'auth/weak-password' || code === 'auth/password-does-not-meet-requirements') return 'Choose a longer password (at least 8 characters).';
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found' || code === 'auth/invalid-login-credentials') return 'Wrong email or password. New here? Use \u201cCreate an account\u201d.';
    if (code === 'auth/missing-password') return 'Enter your password.';
    if (code === 'auth/too-many-requests') return 'Too many tries. Wait a few minutes, or use \u201cForgot password?\u201d.';
    if (code === 'auth/user-disabled') return 'This account has been turned off.';
    return 'Sign-in failed (' + (code || 'unknown') + ').';
  }
  async function finishWithToken(user, m, auth, fresh) {
    const idToken = await user.getIdToken(!!fresh);
    const r = await api.post('/session', { idToken });
    try {
      await m.signOut(auth); // the site keeps its own session
    } catch (e) {}
    return r;
  }
  async function signInGoogle() {
    try {
      const { auth, m } = await firebase();
      const provider = new m.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await m.signInWithPopup(auth, provider);
      return await finishWithToken(cred.user, m, auth);
    } catch (err) {
      const msg = firebaseError(err);
      return { ok: false, error: 'FIREBASE', message: msg, silent: !msg };
    }
  }
  async function sendEmailLink(email) {
    const e = String(email || '').trim();
    const chk = await api.post('/check-email', { email: e });
    if (!chk.ok) return chk;
    if (!chk.allowed) return { ok: false, error: 'NOT_ALLOWED', message: errorText('NOT_ALLOWED') };
    try {
      const { auth, m } = await firebase();
      await m.sendSignInLinkToEmail(auth, e, { url: location.origin + '/cup/?signin=1', handleCodeInApp: true });
      try {
        localStorage.setItem(EMAIL_KEY, e);
      } catch (x) {}
      return { ok: true };
    } catch (err) {
      return { ok: false, error: 'FIREBASE', message: firebaseError(err) };
    }
  }
  // The page was opened from an emailed sign-in link.
  function isEmailLinkReturn() {
    return /[?&]mode=signIn\b/.test(location.search) && /[?&]oobCode=/.test(location.search);
  }
  async function finishEmailLink(askEmail) {
    try {
      const { auth, m } = await firebase();
      if (!m.isSignInWithEmailLink(auth, location.href)) return null;
      let email = null;
      try {
        email = localStorage.getItem(EMAIL_KEY);
      } catch (e) {}
      if (!email) email = await askEmail();
      if (!email) return null;
      const cred = await m.signInWithEmailLink(auth, email, location.href);
      try {
        localStorage.removeItem(EMAIL_KEY);
      } catch (e) {}
      history.replaceState(null, '', '/cup/' + location.hash);
      return await finishWithToken(cred.user, m, auth);
    } catch (err) {
      history.replaceState(null, '', '/cup/' + location.hash);
      return { ok: false, error: 'FIREBASE', message: firebaseError(err) };
    }
  }
  // ----- email and password -----
  // A new account must verify its email before it can enter: otherwise
  // anyone could create an account under someone else's listed address.
  async function allowed(email) {
    const chk = await api.post('/check-email', { email });
    if (!chk.ok) return chk;
    if (!chk.allowed) return { ok: false, error: 'NOT_ALLOWED', message: errorText('NOT_ALLOWED') };
    return { ok: true };
  }
  const verifyUrl = () => ({ url: location.origin + '/cup/?verified=1' });
  async function passwordSignIn(email, password) {
    const e = String(email || '').trim();
    if (!e) return { ok: false, error: 'NO_EMAIL', message: errorText('NO_EMAIL') };
    try {
      const { auth, m } = await firebase();
      const cred = await m.signInWithEmailAndPassword(auth, e, String(password || ''));
      if (!cred.user.emailVerified) return { ok: false, error: 'VERIFY', email: e, message: '' };
      return await finishWithToken(cred.user, m, auth);
    } catch (err) {
      return { ok: false, error: 'FIREBASE', message: firebaseError(err) };
    }
  }
  async function passwordCreate(name, email, password) {
    const e = String(email || '').trim();
    const n = String(name || '').trim();
    if (!n) return { ok: false, error: 'NO_NAME', message: 'Enter your name.' };
    if (!e) return { ok: false, error: 'NO_EMAIL', message: errorText('NO_EMAIL') };
    if (String(password || '').length < 8) return { ok: false, error: 'FIREBASE', message: 'Choose a longer password (at least 8 characters).' };
    const ok = await allowed(e);
    if (!ok.ok) return ok;
    try {
      const { auth, m } = await firebase();
      const cred = await m.createUserWithEmailAndPassword(auth, e, password);
      await m.updateProfile(cred.user, { displayName: n.slice(0, 24) });
      await m.sendEmailVerification(cred.user, verifyUrl());
      return { ok: false, error: 'VERIFY', email: e, sent: true, message: '' };
    } catch (err) {
      return { ok: false, error: 'FIREBASE', message: firebaseError(err) };
    }
  }
  async function resendVerification() {
    try {
      const { auth, m } = await firebase();
      if (!auth.currentUser) return { ok: false, error: 'FIREBASE', message: 'Sign in with your email and password again.' };
      await m.sendEmailVerification(auth.currentUser, verifyUrl());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: 'FIREBASE', message: firebaseError(err) };
    }
  }
  // After the verification link: finish signing in. Returns null when there
  // is nothing waiting, {ok:false,error:'VERIFY'} when it isn't verified yet.
  async function resumeVerified() {
    try {
      const { auth, m } = await firebase();
      await auth.authStateReady();
      const u = auth.currentUser;
      if (!u) return null;
      await u.reload();
      if (!auth.currentUser.emailVerified) return { ok: false, error: 'VERIFY', email: u.email, message: '' };
      return await finishWithToken(auth.currentUser, m, auth, true);
    } catch (err) {
      return { ok: false, error: 'FIREBASE', message: firebaseError(err) };
    }
  }
  async function resetPassword(email) {
    const e = String(email || '').trim();
    if (!e) return { ok: false, error: 'NO_EMAIL', message: 'Enter your email first.' };
    const ok = await allowed(e);
    if (!ok.ok) return ok;
    try {
      const { auth, m } = await firebase();
      await m.sendPasswordResetEmail(auth, e, { url: location.origin + '/cup/' });
    } catch (err) {
      const code = (err && err.code) || '';
      // say the same thing whether or not the account exists
      if (code !== 'auth/user-not-found') return { ok: false, error: 'FIREBASE', message: firebaseError(err) };
    }
    return { ok: true };
  }
  async function signInTest(email, name) {
    return api.post('/dev-login', { email, name });
  }
  async function signOut() {
    await api.post('/logout');
    try {
      if ((await loadConfig()).firebase) {
        const { auth, m } = await firebase();
        if (auth.currentUser) await m.signOut(auth);
      }
    } catch (e) {}
  }

  global.Cup = { api, errorText, syncClock, now, esc, fmtDate, fmtTime, fmtWhen, countdown, ordinal, money, toLocalInput, fromLocalInput, $, $$, setHTML, toast, loadConfig, signInGoogle, sendEmailLink, isEmailLinkReturn, finishEmailLink, passwordSignIn, passwordCreate, resendVerification, resumeVerified, resetPassword, signInTest, signOut };
})(window);
