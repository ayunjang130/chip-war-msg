// cup/auth.js
// MSX Cup accounts.
//   - Sign-in happens in the browser with Firebase Authentication (Google,
//     or a sign-in link sent by email). The page sends the Firebase ID token
//     here once; the server checks it, checks the email against the
//     allowlist, and sets its own signed session cookie.
//   - Only allowlisted emails (set by the organizer on the admin page) and
//     the organizer's own emails (ADMIN_EMAILS) can sign in. The list is
//     checked on every request, so removing an email locks that person out
//     straight away.
//   - Test-only sign-in (no Firebase) exists when CUP_DEV_LOGIN=1, and is
//     refused on Render whatever the setting.
'use strict';

const crypto = require('crypto');

const COOKIE = 'msx_cup';
const SESSION_DAYS = 30;

function normEmail(e) {
  const s = String(e || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 200 ? s : null;
}
function cleanName(n) {
  return String(n || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
}
function b64u(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}
function parseCookies(header) {
  const out = {};
  String(header || '')
    .split(';')
    .forEach((part) => {
      const i = part.indexOf('=');
      if (i < 0) return;
      const k = part.slice(0, i).trim();
      if (!k) return;
      try {
        out[k] = decodeURIComponent(part.slice(i + 1).trim());
      } catch (e) {
        out[k] = part.slice(i + 1).trim();
      }
    });
  return out;
}

// The web config from the Firebase console, pasted as JSON or as the
// JavaScript snippet the console shows (`const firebaseConfig = { apiKey: "..." }`).
function parseWebConfig(raw, projectId, apiKey) {
  const text = String(raw || '').trim();
  let cfg = null;
  if (text) {
    try {
      cfg = JSON.parse(text);
    } catch (e) {
      cfg = {};
      const re = /([A-Za-z]+)\s*:\s*["']([^"']+)["']/g;
      let m;
      while ((m = re.exec(text))) cfg[m[1]] = m[2];
    }
  }
  if (!cfg || !cfg.apiKey) {
    if (!apiKey || !projectId) return null;
    cfg = { apiKey };
  }
  const pid = cfg.projectId || projectId;
  return { apiKey: cfg.apiKey, authDomain: cfg.authDomain || (pid ? pid + '.firebaseapp.com' : undefined), projectId: pid, appId: cfg.appId };
}

function createAuth({ store, env, firebaseApp }) {
  const E = env || process.env;
  const adminEmails = new Set(
    String(E.ADMIN_EMAILS || '')
      .split(/[,\s]+/)
      .map(normEmail)
      .filter(Boolean)
  );
  const devLogin = E.CUP_DEV_LOGIN === '1' && E.RENDER !== 'true';
  if (E.CUP_DEV_LOGIN === '1' && !devLogin) console.warn('[cup] CUP_DEV_LOGIN is ignored on Render: test sign-in only works on your own computer.');
  else if (devLogin) console.warn('[cup] CUP_DEV_LOGIN is on: anyone can sign in as any allowed email without a password. Testing only.');

  function secret() {
    if (E.SESSION_SECRET && E.SESSION_SECRET.length >= 16) return E.SESSION_SECRET;
    let doc = store.get('config', 'secret');
    if (!doc || !doc.value) doc = store.put('config', 'secret', { value: crypto.randomBytes(32).toString('hex') });
    return doc.value;
  }
  function access() {
    return store.get('config', 'access') || { emails: [], updatedAt: 0 };
  }
  function isAdminEmail(email) {
    return adminEmails.has(normEmail(email));
  }
  function isAllowed(email) {
    const e = normEmail(email);
    if (!e) return false;
    return adminEmails.has(e) || access().emails.includes(e);
  }
  function setAllowlist(add, remove) {
    const cur = new Set(access().emails);
    (remove || []).map(normEmail).filter(Boolean).forEach((e) => cur.delete(e));
    const bad = [];
    (add || []).forEach((raw) => {
      const e = normEmail(raw);
      if (e) cur.add(e);
      else if (String(raw || '').trim()) bad.push(String(raw).trim().slice(0, 80));
    });
    const emails = Array.from(cur).sort();
    store.put('config', 'access', { emails, updatedAt: Date.now() });
    return { emails, bad };
  }

  function sign(payload) {
    const body = b64u(JSON.stringify(payload));
    const mac = b64u(crypto.createHmac('sha256', secret()).update(body).digest());
    return body + '.' + mac;
  }
  function unsign(token) {
    if (typeof token !== 'string' || token.length > 2000) return null;
    const i = token.indexOf('.');
    if (i < 1) return null;
    const body = token.slice(0, i);
    const mac = token.slice(i + 1);
    const want = b64u(crypto.createHmac('sha256', secret()).update(body).digest());
    const a = Buffer.from(mac);
    const b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const p = JSON.parse(unb64u(body).toString('utf8'));
      if (!p || typeof p.u !== 'string' || !(p.x > Date.now())) return null;
      return p;
    } catch (e) {
      return null;
    }
  }

  function userByEmail(email) {
    const e = normEmail(email);
    return store.all('users').find((u) => u.email === e) || null;
  }
  function upsertUser(email, name) {
    const e = normEmail(email);
    let u = userByEmail(e);
    const now = Date.now();
    if (!u) {
      u = { id: 'u_' + crypto.randomBytes(6).toString('hex'), email: e, name: cleanName(name) || e.split('@')[0].slice(0, 24), createdAt: now, lastSeenAt: now };
    } else {
      u = Object.assign({}, u, { lastSeenAt: now });
      if (!u.name) u.name = cleanName(name) || e.split('@')[0].slice(0, 24);
    }
    store.put('users', u.id, u);
    return u;
  }

  // The signed-in user for a Cookie header, or null (also null once the
  // email is taken off the allowlist).
  function userFromCookieHeader(header) {
    const p = unsign(parseCookies(header)[COOKIE]);
    if (!p) return null;
    const u = store.get('users', p.u);
    if (!u || u.email !== p.e || !isAllowed(u.email)) return null;
    return u;
  }
  function setCookie(req, res, user) {
    const token = sign({ u: user.id, e: user.email, x: Date.now() + SESSION_DAYS * 86400000 });
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`);
  }
  function clearCookie(req, res) {
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
  }

  // Firebase ID token -> user (or an error code).
  async function loginWithIdToken(idToken) {
    if (!firebaseApp) return { error: 'NOT_CONFIGURED' };
    let decoded;
    try {
      const { getAuth } = require('firebase-admin/auth');
      decoded = await getAuth(firebaseApp).verifyIdToken(String(idToken || ''));
    } catch (err) {
      return { error: 'BAD_TOKEN' };
    }
    const email = normEmail(decoded.email);
    if (!email) return { error: 'NO_EMAIL' };
    if (decoded.email_verified === false) return { error: 'EMAIL_NOT_VERIFIED' };
    if (!isAllowed(email)) return { error: 'NOT_ALLOWED', email };
    return { user: upsertUser(email, decoded.name) };
  }
  function loginDev(email, name) {
    if (!devLogin) return { error: 'NOT_AVAILABLE' };
    const e = normEmail(email);
    if (!e) return { error: 'NO_EMAIL' };
    if (!isAllowed(e)) return { error: 'NOT_ALLOWED', email: e };
    return { user: upsertUser(e, name) };
  }

  return {
    COOKIE,
    devLogin,
    adminEmails,
    normEmail,
    cleanName,
    isAllowed,
    isAdminEmail,
    access,
    setAllowlist,
    userFromCookieHeader,
    userByEmail,
    setCookie,
    clearCookie,
    loginWithIdToken,
    loginDev,
    sign,
    unsign
  };
}

module.exports = { createAuth, parseCookies, parseWebConfig, normEmail, cleanName, COOKIE };
