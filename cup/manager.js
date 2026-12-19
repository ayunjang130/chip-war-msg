// cup/manager.js
// MSX Cup tournaments: registration, teams, the draw, the schedule, and
// moving teams up the bracket as matches finish.
//
// The manager never touches game rooms directly. The game server hands it
// a small `game` interface (create a room for a match, start it, ask how it
// is doing, close it), and calls onGameOver() when a match ends.
//
// Times are epoch milliseconds. The organizer's browser converts its local
// time when settings are saved, and every page shows times in the viewer's
// own time zone.
'use strict';

const crypto = require('crypto');
const B = require('./bracket');

const MINUTE = 60000;
// A match never starts with less notice than this. (CUP_MIN_LOBBY_SEC is a
// test knob only, like MSX_TIME_SCALE.)
const MIN_LOBBY_MS = (Number(process.env.CUP_MIN_LOBBY_SEC) > 0 ? Number(process.env.CUP_MIN_LOBBY_SEC) : 120) * 1000;
const AUTO_LEVELS = ['none', 'qualifiers', 'quarterfinals', 'semifinal', 'final'];

const DEFAULT_SETTINGS = {
  maxTeams: 64,
  minTeamSize: 2,
  maxTeamSize: 4,
  regOpensAt: null,
  regClosesAt: null,
  autoDraw: true, // draw as soon as registration closes
  startsAt: null, // the first stage
  gapMin: 10, // minutes between stages that start by themselves
  lobbyMin: 10, // match lobbies open this many minutes before the start
  maxParallel: 8, // matches running at the same time (server load)
  autoThrough: 'quarterfinals', // stages up to this one start by themselves
  game: {
    practice: 'first', // 'first': a practice round in each team's first match; 'always'; 'never'
    strategyDraft: true,
    investing: true,
    botsFillTo: 4 // add bots to a match with fewer companies
  },
  prizes: [
    { place: 1, text: '' },
    { place: 2, text: '' }
  ],
  notes: ''
};

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}
function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(5).toString('hex');
}
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
  let s = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) s += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return s;
}
function cleanText(s, max) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, '')
    .trim()
    .slice(0, max);
}
function cleanLine(s, max) {
  return cleanText(s, max).replace(/\s+/g, ' ');
}
function int(v, lo, hi, dflt) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}
function timeOrNull(v) {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 946684800000 && n < 4102444800000 ? Math.round(n) : undefined;
}
const fail = (error, extra) => Object.assign({ ok: false, error }, extra || {});

class CupManager {
  constructor({ store, auth, game, now, log }) {
    this.store = store;
    this.auth = auth;
    this.game = game || null;
    this.now = now || Date.now;
    this.logger = log || ((m) => console.log('[cup] ' + m));
    this.listeners = [];
  }

  // ---------- data access ----------
  tournaments() {
    return this.store.all('tournaments');
  }
  tournament(id) {
    return this.store.get('tournaments', id);
  }
  save(t) {
    t.updatedAt = this.now();
    this.store.put('tournaments', t.id, t);
    this.changed();
  }
  team(id) {
    return this.store.get('teams', id);
  }
  teamsOf(tid, all) {
    return this.store.all('teams').filter((x) => x.tournamentId === tid && (all || x.status === 'forming' || x.status === 'locked'));
  }
  saveTeam(x) {
    this.store.put('teams', x.id, x);
    this.changed();
  }
  user(id) {
    return this.store.get('users', id);
  }
  changed() {
    this.listeners.forEach((fn) => {
      try {
        fn();
      } catch (e) {}
    });
  }
  log(t, text) {
    t.log = t.log || [];
    t.log.push({ at: this.now(), text });
    if (t.log.length > 300) t.log.splice(0, t.log.length - 300);
    this.logger(t.name + ': ' + text);
  }

  // After a restart nothing is running: lobbies are simply opened again;
  // matches that were being played are marked interrupted for the
  // organizer to restart (or to enter the result by hand).
  init() {
    this.tournaments().forEach((t) => {
      if (!t.draw) return;
      let touched = false;
      Object.values(t.draw.matches).forEach((m) => {
        if (m.status === 'open') {
          m.status = 'scheduled';
          m.roomCode = null;
          touched = true;
        } else if (m.status === 'live') {
          m.status = 'interrupted';
          m.roomCode = null;
          this.log(t, m.label + ' was interrupted by a server restart.');
          touched = true;
        }
      });
      if (touched) this.save(t);
    });
  }

  // ---------- registration ----------
  regOpen(t) {
    const s = t.settings;
    const now = this.now();
    return t.status === 'open' && (!s.regOpensAt || now >= s.regOpensAt) && (!s.regClosesAt || now < s.regClosesAt);
  }
  lockedCount(tid) {
    return this.teamsOf(tid).filter((x) => x.status === 'locked').length;
  }
  teamOfUser(tid, uid) {
    return this.teamsOf(tid).find((x) => x.memberIds.includes(uid)) || null;
  }
  nameTaken(tid, name, exceptId) {
    const n = name.toLowerCase();
    return this.teamsOf(tid).some((x) => x.id !== exceptId && x.name.toLowerCase() === n);
  }
  createTeam(user, tid, rawName) {
    const t = this.tournament(tid);
    if (!t || t.status === 'draft') return fail('NO_TOURNAMENT');
    if (!this.regOpen(t)) return fail('REGISTRATION_CLOSED');
    if (this.teamOfUser(tid, user.id)) return fail('ALREADY_IN_TEAM');
    const name = cleanLine(rawName, 24);
    if (name.length < 2) return fail('NAME_TOO_SHORT');
    if (this.nameTaken(tid, name)) return fail('NAME_TAKEN');
    if (this.lockedCount(tid) >= t.settings.maxTeams) return fail('FULL');
    const codes = new Set(this.store.all('teams').map((x) => x.code));
    let code = newCode();
    while (codes.has(code)) code = newCode();
    const team = { id: newId('team'), tournamentId: tid, name, captainId: user.id, memberIds: [user.id], code, status: 'forming', createdAt: this.now(), lockedAt: null, out: null, dq: false, played: 0, finalPlace: null };
    this.saveTeam(team);
    return { ok: true, team };
  }
  joinTeam(user, rawCode) {
    const code = String(rawCode || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    const team = this.store.all('teams').find((x) => x.code === code && (x.status === 'forming' || x.status === 'locked'));
    if (!team) return fail('BAD_CODE');
    const t = this.tournament(team.tournamentId);
    if (!t || !this.regOpen(t)) return fail('REGISTRATION_CLOSED');
    if (team.memberIds.includes(user.id)) return { ok: true, team };
    if (this.teamOfUser(t.id, user.id)) return fail('ALREADY_IN_TEAM');
    if (team.status === 'locked') return fail('TEAM_LOCKED');
    if (team.memberIds.length >= t.settings.maxTeamSize) return fail('TEAM_FULL');
    team.memberIds.push(user.id);
    this.saveTeam(team);
    return { ok: true, team };
  }
  // Leaving, kicking, renaming: only while the team is still forming.
  leaveTeam(user, teamId) {
    const team = this.team(teamId);
    if (!team || !team.memberIds.includes(user.id)) return fail('NOT_IN_TEAM');
    if (team.status !== 'forming') return fail('TEAM_LOCKED');
    team.memberIds = team.memberIds.filter((id) => id !== user.id);
    if (!team.memberIds.length) {
      this.store.del('teams', team.id);
      this.changed();
      return { ok: true, deleted: true };
    }
    if (team.captainId === user.id) team.captainId = team.memberIds[0];
    this.saveTeam(team);
    return { ok: true, team };
  }
  captainOnly(user, teamId) {
    const team = this.team(teamId);
    if (!team || !team.memberIds.includes(user.id)) return { error: 'NOT_IN_TEAM' };
    if (team.captainId !== user.id) return { error: 'CAPTAIN_ONLY' };
    return { team };
  }
  kickMember(user, teamId, memberId) {
    const c = this.captainOnly(user, teamId);
    if (c.error) return fail(c.error);
    if (c.team.status !== 'forming') return fail('TEAM_LOCKED');
    if (memberId === user.id || !c.team.memberIds.includes(memberId)) return fail('BAD_MEMBER');
    c.team.memberIds = c.team.memberIds.filter((id) => id !== memberId);
    this.saveTeam(c.team);
    return { ok: true, team: c.team };
  }
  renameTeam(user, teamId, rawName) {
    const c = this.captainOnly(user, teamId);
    if (c.error) return fail(c.error);
    if (c.team.status !== 'forming') return fail('TEAM_LOCKED');
    const name = cleanLine(rawName, 24);
    if (name.length < 2) return fail('NAME_TOO_SHORT');
    if (this.nameTaken(c.team.tournamentId, name, c.team.id)) return fail('NAME_TAKEN');
    c.team.name = name;
    this.saveTeam(c.team);
    return { ok: true, team: c.team };
  }
  // The captain plays captain in every match; the job can be handed over
  // until the team is out.
  setCaptain(user, teamId, memberId) {
    const c = this.captainOnly(user, teamId);
    if (c.error) return fail(c.error);
    if (!c.team.memberIds.includes(memberId)) return fail('BAD_MEMBER');
    if (c.team.out || c.team.status === 'removed') return fail('TEAM_OUT');
    c.team.captainId = memberId;
    this.saveTeam(c.team);
    return { ok: true, team: c.team };
  }
  // Locking fixes the roster for the whole tournament.
  lockTeam(user, teamId) {
    const c = this.captainOnly(user, teamId);
    if (c.error) return fail(c.error);
    const t = this.tournament(c.team.tournamentId);
    if (c.team.status === 'locked') return { ok: true, team: c.team };
    if (!t || !this.regOpen(t)) return fail('REGISTRATION_CLOSED');
    if (c.team.memberIds.length < t.settings.minTeamSize) return fail('TOO_FEW', { need: t.settings.minTeamSize });
    if (this.lockedCount(t.id) >= t.settings.maxTeams) return fail('FULL');
    c.team.status = 'locked';
    c.team.lockedAt = this.now();
    this.saveTeam(c.team);
    return { ok: true, team: c.team };
  }
  setUserName(user, rawName) {
    const name = cleanLine(rawName, 24).replace(/[<>]/g, '');
    if (name.length < 2) return fail('NAME_TOO_SHORT');
    const u = Object.assign({}, this.user(user.id), { name });
    this.store.put('users', u.id, u);
    this.changed();
    return { ok: true, user: u };
  }

  // ---------- organizer: tournaments ----------
  normalizeSettings(input, base) {
    const s = clone(base || DEFAULT_SETTINGS);
    const i = input || {};
    if (i.maxTeams != null) s.maxTeams = int(i.maxTeams, 2, B.MAX_TEAMS, s.maxTeams);
    if (i.minTeamSize != null) s.minTeamSize = int(i.minTeamSize, 1, 4, s.minTeamSize);
    if (i.maxTeamSize != null) s.maxTeamSize = int(i.maxTeamSize, 1, 4, s.maxTeamSize);
    if (s.maxTeamSize < s.minTeamSize) s.maxTeamSize = s.minTeamSize;
    ['regOpensAt', 'regClosesAt', 'startsAt'].forEach((k) => {
      if (k in i) {
        const v = timeOrNull(i[k]);
        if (v !== undefined) s[k] = v;
      }
    });
    if (i.autoDraw != null) s.autoDraw = !!i.autoDraw;
    if (i.gapMin != null) s.gapMin = int(i.gapMin, 0, 24 * 60, s.gapMin);
    if (i.lobbyMin != null) s.lobbyMin = int(i.lobbyMin, 2, 120, s.lobbyMin);
    if (i.maxParallel != null) s.maxParallel = int(i.maxParallel, 1, 32, s.maxParallel);
    if (i.autoThrough != null && AUTO_LEVELS.includes(i.autoThrough)) s.autoThrough = i.autoThrough;
    if (i.game) {
      const g = i.game;
      if (['first', 'always', 'never'].includes(g.practice)) s.game.practice = g.practice;
      if (g.strategyDraft != null) s.game.strategyDraft = !!g.strategyDraft;
      if (g.investing != null) s.game.investing = !!g.investing;
      if (g.botsFillTo != null) s.game.botsFillTo = int(g.botsFillTo, 4, 8, s.game.botsFillTo); // Apple's market needs 4 companies
    }
    if (Array.isArray(i.prizes)) {
      s.prizes = i.prizes
        .slice(0, 8)
        .map((p) => ({ place: int(p && p.place, 1, 8, 1), text: cleanLine(p && p.text, 80) }))
        .filter((p) => p.text)
        .sort((a, b) => a.place - b.place)
        .filter((p, k, a) => k === 0 || a[k - 1].place !== p.place);
    }
    if (i.notes != null) s.notes = cleanText(i.notes, 2000);
    return s;
  }
  createTournament(input) {
    const d = input || {};
    const name = cleanLine(d.name, 60);
    if (name.length < 3) return fail('NAME_TOO_SHORT');
    const now = this.now();
    const t = {
      id: newId('cup'),
      name,
      tagline: cleanLine(d.tagline, 120),
      description: cleanText(d.description, 3000),
      status: 'draft',
      settings: this.normalizeSettings(d.settings),
      draw: null,
      places: null,
      createdAt: now,
      updatedAt: now,
      log: []
    };
    this.log(t, 'Created.');
    this.save(t);
    return { ok: true, tournament: t };
  }
  updateTournament(id, input) {
    const t = this.tournament(id);
    if (!t) return fail('NO_TOURNAMENT');
    const d = input || {};
    if (d.name != null) {
      const name = cleanLine(d.name, 60);
      if (name.length < 3) return fail('NAME_TOO_SHORT');
      t.name = name;
    }
    if (d.tagline != null) t.tagline = cleanLine(d.tagline, 120);
    if (d.description != null) t.description = cleanText(d.description, 3000);
    if (d.settings) {
      const before = t.settings;
      const next = this.normalizeSettings(d.settings, before);
      // after the draw the field is fixed
      if (t.draw) {
        next.maxTeams = before.maxTeams;
        next.minTeamSize = before.minTeamSize;
        next.maxTeamSize = before.maxTeamSize;
      }
      if (next.maxTeams < this.lockedCount(t.id)) return fail('BELOW_LOCKED', { locked: this.lockedCount(t.id) });
      t.settings = next;
      // a new start time moves a first stage that hasn't begun
      if (t.draw && t.draw.stages[0] && t.draw.stages[0].status !== 'done' && !this.stageBegun(t, 0) && next.startsAt !== before.startsAt) {
        t.draw.stages[0].startAt = next.startsAt || null;
        t.draw.stages[0].mode = next.startsAt ? 'auto' : 'manual';
        this.rescheduleStage(t, 0);
      }
    }
    this.log(t, 'Settings changed.');
    this.save(t);
    return { ok: true, tournament: t };
  }
  setStatus(id, action) {
    const t = this.tournament(id);
    if (!t) return fail('NO_TOURNAMENT');
    if (action === 'publish') {
      if (t.status !== 'draft') return fail('BAD_STATE');
      t.status = 'open';
      this.log(t, 'Published: registration ' + (this.regOpen(t) ? 'open.' : 'opens at the set time.'));
    } else if (action === 'unpublish') {
      if (t.status !== 'open' || this.teamsOf(t.id).length) return fail('BAD_STATE');
      t.status = 'draft';
      this.log(t, 'Back to draft.');
    } else if (action === 'close') {
      if (t.status !== 'open') return fail('BAD_STATE');
      this.closeRegistration(t);
      this.save(t);
      if (t.settings.autoDraw && this.teamsOf(t.id).filter((x) => x.status === 'locked').length >= 2) {
        const d = this.makeDraw(t.id);
        if (d.ok) return d;
      }
      return { ok: true, tournament: t };
    } else if (action === 'reopen') {
      if (t.status !== 'closed' || t.draw) return fail('BAD_STATE');
      t.status = 'open';
      if (t.settings.regClosesAt && t.settings.regClosesAt <= this.now()) t.settings.regClosesAt = null;
      this.log(t, 'Registration reopened.');
    } else if (action === 'cancel') {
      if (t.status === 'finished' || t.status === 'cancelled') return fail('BAD_STATE');
      this.closeRooms(t, 'The organizer cancelled this tournament.');
      t.status = 'cancelled';
      this.log(t, 'Cancelled.');
    } else if (action === 'delete') {
      if (t.status === 'running') return fail('BAD_STATE');
      this.closeRooms(t, 'This tournament was removed.');
      this.teamsOf(t.id, true).forEach((x) => this.store.del('teams', x.id));
      this.store.del('tournaments', t.id);
      this.changed();
      return { ok: true, deleted: true };
    } else return fail('BAD_ACTION');
    this.save(t);
    return { ok: true, tournament: t };
  }
  // Teams with enough players are locked; the rest are dropped.
  closeRegistration(t) {
    const teams = this.teamsOf(t.id).sort((a, b) => (a.lockedAt || Infinity) - (b.lockedAt || Infinity) || a.createdAt - b.createdAt);
    let locked = teams.filter((x) => x.status === 'locked').length;
    let dropped = 0;
    teams.forEach((x) => {
      if (x.status !== 'forming') return;
      if (x.memberIds.length >= t.settings.minTeamSize && locked < t.settings.maxTeams) {
        x.status = 'locked';
        x.lockedAt = this.now();
        locked += 1;
      } else {
        x.status = 'removed';
        x.removedWhy = x.memberIds.length < t.settings.minTeamSize ? 'Not enough players when registration closed.' : 'The tournament was full.';
        dropped += 1;
      }
      this.saveTeam(x);
    });
    t.status = 'closed';
    this.log(t, 'Registration closed: ' + locked + ' teams' + (dropped ? ', ' + dropped + ' incomplete teams dropped' : '') + '.');
  }

  // ---------- the draw ----------
  autoStage(t, st) {
    const lvl = AUTO_LEVELS.indexOf(t.settings.autoThrough);
    if (st.group === 'qualifiers') return lvl >= 1;
    if (st.name === 'Quarterfinals') return lvl >= 2;
    if (st.name === 'Semifinal') return lvl >= 3;
    return lvl >= 4; // Final
  }
  makeDraw(id) {
    const t = this.tournament(id);
    if (!t) return fail('NO_TOURNAMENT');
    if (t.status !== 'closed' && t.status !== 'ready') return fail('BAD_STATE');
    if (t.draw && Object.values(t.draw.matches).some((m) => m.status !== 'ready' && m.status !== 'waiting' && m.status !== 'bye' && m.status !== 'scheduled')) return fail('ALREADY_STARTED');
    const teams = this.teamsOf(t.id).filter((x) => x.status === 'locked' && !x.dq);
    if (teams.length < 2) return fail('TOO_FEW_TEAMS');
    const seed = crypto.randomBytes(4).readUInt32BE(0);
    const d = B.buildDraw(
      teams.map((x) => x.id),
      seed
    );
    const matches = {};
    d.matches.forEach((m) => {
      matches[m.id] = Object.assign(m, { status: m.stage === 0 ? 'ready' : 'waiting', startAt: null, roomCode: null, places: null, advanced: null, attempts: 0 });
    });
    t.draw = {
      seed,
      at: this.now(),
      plan: d.plan,
      // the first stage starts at the tournament's start time (if one is
      // set); later stages follow the autoThrough setting
      stages: d.stages.map((st, i) => ({ ...st, mode: i === 0 ? (t.settings.startsAt ? 'auto' : 'manual') : this.autoStage(t, st) ? 'auto' : 'manual', startAt: i === 0 ? t.settings.startsAt || null : null, status: i === 0 ? 'ready' : 'waiting', doneAt: null })),
      matches
    };
    teams.forEach((x) => {
      x.out = null;
      x.played = 0;
      x.finalPlace = null;
      this.saveTeam(x);
    });
    t.places = null;
    t.status = 'ready';
    this.log(t, 'Draw made for ' + teams.length + ' teams (seed ' + seed + ').');
    this.rescheduleStage(t, 0);
    this.save(t);
    return { ok: true, tournament: t };
  }
  stageBegun(t, s) {
    return t.draw.stages[s].matchIds.some((id) => ['open', 'live', 'done', 'interrupted'].includes(t.draw.matches[id].status));
  }
  // (Re)apply a stage's start time to its matches that haven't opened.
  rescheduleStage(t, s) {
    const st = t.draw.stages[s];
    st.matchIds.forEach((id) => {
      const m = t.draw.matches[id];
      if (m.status === 'ready' || m.status === 'scheduled') {
        if (st.startAt) {
          m.status = 'scheduled';
          m.startAt = st.startAt;
        } else {
          m.status = 'ready';
          m.startAt = null;
        }
      }
    });
  }
  // Organizer: a stage's mode and start time; "start in N minutes".
  setStage(id, s, input) {
    const t = this.tournament(id);
    if (!t || !t.draw || !t.draw.stages[s]) return fail('NO_STAGE');
    const st = t.draw.stages[s];
    if (st.status === 'done') return fail('STAGE_DONE');
    const d = input || {};
    if (d.mode === 'auto' || d.mode === 'manual') st.mode = d.mode;
    if (d.startInMin != null) {
      st.startAt = this.now() + int(d.startInMin, 0, 24 * 60, 5) * MINUTE;
    } else if ('startAt' in d) {
      const v = timeOrNull(d.startAt);
      if (v !== undefined) st.startAt = v;
    }
    if (st.status !== 'waiting') this.rescheduleStage(t, s);
    this.log(t, st.name + ': ' + (st.startAt ? 'starts ' + new Date(st.startAt).toISOString() : 'waits for the organizer') + ' (' + st.mode + ').');
    this.save(t);
    this.tick();
    return { ok: true, tournament: t };
  }

  // ---------- organizer: matches and teams ----------
  findMatch(matchId) {
    for (const t of this.tournaments()) {
      if (t.draw && t.draw.matches[matchId]) return { t, m: t.draw.matches[matchId] };
    }
    return null;
  }
  matchAction(id, matchId, action, input) {
    const t = this.tournament(id);
    const m = t && t.draw && t.draw.matches[matchId];
    if (!m) return fail('NO_MATCH');
    const d = input || {};
    if (action === 'restart') {
      if (!['open', 'live', 'interrupted'].includes(m.status)) return fail('BAD_STATE');
      this.closeMatchRoom(m, 'The organizer restarted this match. A new lobby opens in a moment.');
      m.status = 'scheduled';
      m.startAt = this.now() + int(d.inMin, 1, 120, 3) * MINUTE;
      m.attempts = (m.attempts || 0) + 1;
      m.forceOpen = true;
      this.log(t, m.label + ' restarted; starts in ' + Math.round((m.startAt - this.now()) / MINUTE) + ' min.');
    } else if (action === 'start-now') {
      if (!['ready', 'scheduled', 'open'].includes(m.status)) return fail('BAD_STATE');
      if (m.status === 'ready') m.status = 'scheduled';
      m.startAt = this.now();
      m.forceOpen = true;
      this.log(t, m.label + ': start now.');
    } else if (action === 'result') {
      if (!['open', 'live', 'interrupted'].includes(m.status)) return fail('BAD_STATE');
      const order = Array.isArray(d.order) ? d.order.filter((x) => m.teamIds.includes(x)) : [];
      if (order.length !== m.teamIds.length || new Set(order).size !== order.length) return fail('BAD_ORDER');
      this.closeMatchRoom(m, 'The organizer entered this match result.');
      const board = order.map((teamId, k) => ({ teamId, worth: order.length - k, isBot: false }));
      this.finishMatch(t, m, board, 'by the organizer');
    } else if (action === 'pause' || action === 'resume') {
      if (m.status !== 'live' || !this.game) return fail('BAD_STATE');
      this.game.pauseRoom(m.roomCode, action === 'pause');
      this.log(t, m.label + (action === 'pause' ? ' paused.' : ' resumed.'));
    } else return fail('BAD_ACTION');
    this.save(t);
    this.tick();
    return { ok: true, tournament: t };
  }
  teamAction(teamId, action) {
    const x = this.team(teamId);
    if (!x) return fail('NO_TEAM');
    const t = this.tournament(x.tournamentId);
    if (action === 'unlock') {
      if (x.status !== 'locked' || (t && t.draw)) return fail('BAD_STATE');
      x.status = 'forming';
      x.lockedAt = null;
    } else if (action === 'remove') {
      if (t && t.draw && x.status === 'locked') return fail('USE_DISQUALIFY');
      x.status = 'removed';
      x.removedWhy = 'Removed by the organizer.';
    } else if (action === 'disqualify') {
      if (!t || !t.draw || x.status !== 'locked') return fail('BAD_STATE');
      x.dq = true;
      if (!x.out) x.out = { stage: null, place: null, dq: true };
      if (t) this.log(t, x.name + ' disqualified.');
    } else if (action === 'reinstate') {
      if (!x.dq) return fail('BAD_STATE');
      x.dq = false;
      if (x.out && x.out.dq) x.out = null;
    } else return fail('BAD_ACTION');
    this.saveTeam(x);
    if (t) this.save(t);
    return { ok: true, team: x };
  }
  closeMatchRoom(m, reason) {
    if (m.roomCode && this.game) {
      try {
        this.game.closeRoom(m.roomCode, reason);
      } catch (e) {}
    }
    m.roomCode = null;
  }
  closeRooms(t, reason) {
    if (!t.draw) return;
    Object.values(t.draw.matches).forEach((m) => {
      if (m.roomCode) this.closeMatchRoom(m, reason);
      if (m.status === 'open' || m.status === 'live') m.status = 'interrupted';
    });
  }

  // ---------- the scheduler ----------
  tick() {
    const now = this.now();
    this.tournaments().forEach((t) => {
      try {
        this.tickTournament(t, now);
      } catch (err) {
        console.error('[cup] tick failed for ' + t.id + ':', err && err.stack);
      }
    });
  }
  tickTournament(t, now) {
    let dirty = false;
    if (t.status === 'open' && t.settings.regClosesAt && now >= t.settings.regClosesAt) {
      this.closeRegistration(t);
      dirty = true;
      if (t.settings.autoDraw && this.teamsOf(t.id).filter((x) => x.status === 'locked').length >= 2) {
        this.save(t);
        this.makeDraw(t.id);
        return;
      }
    }
    if (!t.draw || !['ready', 'running'].includes(t.status)) {
      if (dirty) this.save(t);
      return;
    }
    const d = t.draw;
    const lobby = t.settings.lobbyMin * MINUTE;
    for (let s = 0; s < d.stages.length; s++) {
      const st = d.stages[s];
      if (st.status === 'done') continue;
      if (st.status === 'waiting') {
        const feeders = st.matchIds.flatMap((id) => d.matches[id].feeders);
        if (!feeders.every((f) => ['done', 'bye'].includes(d.matches[f].status))) break; // later stages wait too
        st.matchIds.forEach((id) => {
          const m = d.matches[id];
          m.teamIds = m.feeders.flatMap((f) => d.matches[f].advanced || []).filter((tid) => {
            const x = this.team(tid);
            return x && !x.dq;
          });
          m.status = 'ready';
        });
        st.status = 'ready';
        if (st.mode === 'auto') st.startAt = Math.max(now + t.settings.gapMin * MINUTE, st.startAt || 0);
        this.rescheduleStage(t, s);
        this.log(t, st.name + ' is set: ' + st.matchIds.map((id) => d.matches[id].teamIds.length).join(' + ') + ' teams.' + (st.startAt ? '' : ' Waiting for the organizer to start it.'));
        dirty = true;
      }
      // byes and the odd one-team final
      st.matchIds.forEach((id) => {
        const m = d.matches[id];
        if (m.status !== 'ready' && m.status !== 'scheduled') return;
        if (B.isBye(m, m.teamIds.length)) {
          m.status = 'bye';
          m.advanced = m.teamIds.slice();
          m.places = null;
          dirty = true;
        } else if (m.isFinal && m.teamIds.length < 2) {
          this.finishMatch(t, m, m.teamIds.map((teamId) => ({ teamId, worth: 1, isBot: false })), 'without playing');
          dirty = true;
        }
      });
      // open lobbies and start matches
      const active = Object.values(d.matches).filter((m) => m.status === 'open' || m.status === 'live').length;
      let free = t.settings.maxParallel - active;
      st.matchIds.forEach((id) => {
        const m = d.matches[id];
        if (m.status === 'scheduled' && m.startAt && free > 0 && (now >= m.startAt - lobby || m.forceOpen)) {
          if (this.openMatch(t, m, now)) {
            free -= 1;
            dirty = true;
          }
        }
      });
      st.matchIds.forEach((id) => {
        const m = d.matches[id];
        if (m.status === 'open') {
          const info = this.game && this.game.roomInfo(m.roomCode);
          if (!info) {
            // the lobby vanished (restart, cleanup): open it again
            m.status = 'scheduled';
            m.roomCode = null;
            dirty = true;
          } else if (now >= m.startAt) {
            if (this.game.startRoom(m.roomCode)) {
              m.status = 'live';
              m.startedAt = now;
              t.status = 'running';
              this.log(t, m.label + ' started.');
              dirty = true;
            }
          }
        } else if (m.status === 'live') {
          const info = this.game && this.game.roomInfo(m.roomCode);
          if (!info) {
            m.status = 'interrupted';
            m.roomCode = null;
            this.log(t, m.label + ' was interrupted (its room closed).');
            dirty = true;
          }
        }
      });
      if (st.matchIds.some((id) => ['open', 'live'].includes(d.matches[id].status)) && st.status === 'ready') {
        st.status = 'running';
        dirty = true;
      }
      if (st.matchIds.every((id) => ['done', 'bye'].includes(d.matches[id].status))) {
        st.status = 'done';
        st.doneAt = now;
        this.log(t, st.name + ' finished.');
        dirty = true;
        if (st.isFinal) {
          this.finishTournament(t);
          break;
        }
        continue;
      }
      break; // one stage at a time
    }
    if (dirty) this.save(t);
  }
  openMatch(t, m, now) {
    if (!this.game) return false;
    const st = t.draw.stages[m.stage];
    // a team disqualified since the draw doesn't get a seat
    m.teamIds = m.teamIds.filter((id) => {
      const x = this.team(id);
      return x && !x.dq;
    });
    if (B.isBye(m, m.teamIds.length)) {
      m.status = 'bye';
      m.advanced = m.teamIds.slice();
      return false;
    }
    const teams = m.teamIds.map((id) => this.team(id)).filter(Boolean);
    const g = t.settings.game;
    const practice = g.practice === 'always' || (g.practice === 'first' && teams.some((x) => !x.played));
    // a late opening (queued, or after a restart) still gives a few minutes' notice
    if (m.startAt - now < MIN_LOBBY_MS) m.startAt = now + (m.forceOpen && m.startAt <= now ? MIN_LOBBY_MS / 2 : MIN_LOBBY_MS);
    let code;
    try {
      code = this.game.createRoom({
        matchId: m.id,
        tournamentId: t.id,
        tournamentName: t.name,
        stageName: st.name,
        matchLabel: m.label,
        isFinal: m.isFinal,
        advance: m.advance,
        startAt: m.startAt,
        settings: { practice, strategyDraft: g.strategyDraft, investing: g.investing, botsFillTo: Math.max(4, g.botsFillTo || 4) },
        teams: teams.map((x) => ({
          teamId: x.id,
          name: x.name,
          captainUid: x.captainId,
          members: x.memberIds.map((uid) => {
            const u = this.user(uid);
            return { uid, name: (u && u.name) || 'Player' };
          })
        }))
      });
    } catch (err) {
      console.error('[cup] could not open ' + m.label + ':', err && err.stack);
      return false;
    }
    if (!code) return false;
    m.roomCode = code;
    m.status = 'open';
    m.openedAt = now;
    m.practice = practice;
    delete m.forceOpen;
    this.log(t, m.label + ' lobby open (room ' + code + '), starts ' + new Date(m.startAt).toISOString() + '.');
    return true;
  }
  // A finished game: places, who moves on, who is out.
  finishMatch(t, m, leaderboard, how) {
    const dq = m.teamIds.filter((id) => {
      const x = this.team(id);
      return x && x.dq;
    });
    const places = B.rankMatch(leaderboard, m.teamIds, m.id, dq);
    places.forEach((p) => {
      const x = this.team(p.teamId);
      p.name = x ? x.name : '?';
    });
    m.places = places;
    m.advanced = B.advancersOf(m, places);
    m.status = 'done';
    m.endedAt = this.now();
    m.roomCode = null;
    const st = t.draw.stages[m.stage];
    places.forEach((p) => {
      const x = this.team(p.teamId);
      if (!x) return;
      x.played = (x.played || 0) + 1;
      if (m.isFinal) x.finalPlace = p.place;
      else if (!m.advanced.includes(x.id) && !x.dq) x.out = { stage: m.stage, stageName: st.name, place: p.place, of: places.length, matchId: m.id };
      this.saveTeam(x);
    });
    this.log(t, m.label + ' finished ' + (how || '') + ': ' + places.map((p) => p.place + '. ' + p.name).join(', ') + '.');
    return places;
  }
  finishTournament(t) {
    const fin = Object.values(t.draw.matches).find((m) => m.isFinal);
    t.places = fin && fin.places ? fin.places.map((p) => ({ place: p.place, teamId: p.teamId, name: p.name })) : [];
    t.status = 'finished';
    t.finishedAt = this.now();
    this.log(t, 'Finished. Champion: ' + (t.places[0] ? t.places[0].name : 'none') + '.');
  }

  // Called by the game server when a match's game ends. Returns what each
  // team's players should see (moved on / out / final place and prize).
  onGameOver(roomCode, payload) {
    let hit = null;
    for (const t of this.tournaments()) {
      if (!t.draw) continue;
      const m = Object.values(t.draw.matches).find((x) => x.roomCode === roomCode && x.status === 'live');
      if (m) {
        hit = { t, m };
        break;
      }
    }
    if (!hit) return null;
    const { t, m } = hit;
    const places = this.finishMatch(t, m, (payload && payload.leaderboard) || [], '');
    const st = t.draw.stages[m.stage];
    const next = t.draw.stages[m.stage + 1];
    const prizes = t.settings.prizes || [];
    const out = { tournamentId: t.id, tournamentName: t.name, stageName: st.name, matchLabel: m.label, isFinal: !!m.isFinal, nextStageName: next ? next.name : null, of: places.length, teams: {} };
    places.forEach((p) => {
      const prize = m.isFinal ? prizes.find((z) => z.place === p.place) : null;
      out.teams[p.teamId] = { place: p.place, advanced: m.advanced.includes(p.teamId), prize: prize ? prize.text : null, disqualified: !!p.disqualified };
    });
    this.save(t);
    setTimeout(() => this.tick(), 0);
    return out;
  }

  // ---------- joining a match from the site ----------
  // Which room and team a signed-in user plays in for a match.
  seatFor(user, matchId) {
    const hit = this.findMatch(matchId);
    if (!hit) return fail('NO_MATCH');
    const { t, m } = hit;
    const team = m.teamIds.map((id) => this.team(id)).find((x) => x && x.memberIds.includes(user.id));
    if (!team) return fail('NOT_IN_MATCH');
    if (m.status === 'done') return fail('MATCH_OVER', { roomCode: m.roomCode });
    if (m.status !== 'open' && m.status !== 'live') return fail('NOT_OPEN', { startAt: m.startAt, status: m.status });
    return { ok: true, roomCode: m.roomCode, teamId: team.id, tournamentId: t.id, matchLabel: m.label };
  }

  // ---------- views ----------
  publicTeam(x, withCode) {
    return {
      id: x.id,
      name: x.name,
      status: x.status,
      captainId: x.captainId,
      members: x.memberIds.map((id) => {
        const u = this.user(id);
        return { id, name: u ? u.name : 'Player' };
      }),
      code: withCode ? x.code : undefined,
      out: x.out || null,
      dq: !!x.dq,
      finalPlace: x.finalPlace || null,
      lockedAt: x.lockedAt || null,
      removedWhy: withCode ? x.removedWhy || null : undefined
    };
  }
  publicSettings(s) {
    return {
      maxTeams: s.maxTeams,
      minTeamSize: s.minTeamSize,
      maxTeamSize: s.maxTeamSize,
      regOpensAt: s.regOpensAt,
      regClosesAt: s.regClosesAt,
      startsAt: s.startsAt,
      gapMin: s.gapMin,
      lobbyMin: s.lobbyMin,
      game: s.game,
      prizes: s.prizes,
      notes: s.notes
    };
  }
  publicDraw(t) {
    if (!t.draw) return null;
    const d = t.draw;
    const teamName = (id) => {
      const x = this.team(id);
      return x ? x.name : '?';
    };
    return {
      seed: d.seed,
      at: d.at,
      plan: d.plan,
      stages: d.stages.map((st) => ({
        index: st.index,
        name: st.name,
        group: st.group,
        isFinal: st.isFinal,
        cap: st.cap,
        mode: st.mode,
        startAt: st.startAt,
        status: st.status,
        doneAt: st.doneAt,
        matches: st.matchIds.map((id) => {
          const m = d.matches[id];
          const placeOf = {};
          (m.places || []).forEach((p) => (placeOf[p.teamId] = p));
          return {
            id: m.id,
            label: m.label,
            letter: m.letter,
            status: m.status,
            startAt: m.startAt,
            advance: m.advance,
            isFinal: m.isFinal,
            feeders: m.feeders,
            practice: !!m.practice,
            teams: m.teamIds.map((id) => ({ id, name: teamName(id), place: placeOf[id] ? placeOf[id].place : null, worth: placeOf[id] ? placeOf[id].worth : null, advanced: m.advanced ? m.advanced.includes(id) : null }))
          };
        })
      }))
    };
  }
  tournamentSummary(t) {
    const teams = this.teamsOf(t.id);
    return {
      id: t.id,
      name: t.name,
      tagline: t.tagline,
      status: t.status,
      regOpen: this.regOpen(t),
      locked: teams.filter((x) => x.status === 'locked').length,
      forming: teams.filter((x) => x.status === 'forming').length,
      settings: this.publicSettings(t.settings),
      places: t.places,
      finishedAt: t.finishedAt || null,
      updatedAt: t.updatedAt
    };
  }
  listPublic() {
    return this.tournaments()
      .filter((t) => t.status !== 'draft')
      .sort((a, b) => (b.settings.startsAt || b.createdAt) - (a.settings.startsAt || a.createdAt))
      .map((t) => this.tournamentSummary(t));
  }
  tournamentPublic(id, viewer) {
    const t = this.tournament(id);
    if (!t || (t.status === 'draft' && !(viewer && viewer.isAdmin))) return null;
    const teams = this.teamsOf(t.id).filter((x) => x.status === 'locked' || x.status === 'forming');
    const mine = viewer && viewer.user ? this.teamOfUser(t.id, viewer.user.id) : null;
    return Object.assign(this.tournamentSummary(t), {
      description: t.description,
      teams: teams.map((x) => this.publicTeam(x, false)),
      draw: this.publicDraw(t),
      myTeam: mine ? this.publicTeam(mine, true) : null,
      myMatch: mine ? this.nextMatchFor(t, mine) : null,
      now: this.now()
    });
  }
  // The match a team plays next (or is playing now).
  nextMatchFor(t, team) {
    if (!t.draw || team.status !== 'locked') return null;
    const ms = Object.values(t.draw.matches)
      .filter((m) => m.teamIds.includes(team.id) && !['done', 'bye'].includes(m.status))
      .sort((a, b) => a.stage - b.stage);
    const m = ms[0];
    if (!m) return null;
    const st = t.draw.stages[m.stage];
    return { id: m.id, label: m.label, stageName: st.name, status: m.status, startAt: m.startAt, opensAt: m.startAt ? m.startAt - t.settings.lobbyMin * MINUTE : null, teams: m.teamIds.length, isFinal: m.isFinal };
  }
  me(user) {
    const teams = this.store
      .all('teams')
      .filter((x) => x.memberIds.includes(user.id) && (x.status === 'forming' || x.status === 'locked'))
      .map((x) => {
        const t = this.tournament(x.tournamentId);
        return t ? { tournamentId: t.id, tournamentName: t.name, team: this.publicTeam(x, true), nextMatch: this.nextMatchFor(t, x) } : null;
      })
      .filter(Boolean);
    return { user: { id: user.id, name: user.name, email: user.email }, isAdmin: this.auth.isAdminEmail(user.email), teams };
  }
  adminState() {
    return {
      now: this.now(),
      tournaments: this.tournaments()
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((t) => ({
          ...t,
          draw: t.draw ? Object.assign(this.publicDraw(t), { rooms: Object.fromEntries(Object.values(t.draw.matches).map((m) => [m.id, m.roomCode || null])) }) : null,
          teams: this.teamsOf(t.id, true).map((x) => Object.assign(this.publicTeam(x, true), { createdAt: x.createdAt }))
        })),
      users: this.store
        .all('users')
        .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
        .map((u) => ({ id: u.id, email: u.email, name: u.name, createdAt: u.createdAt, lastSeenAt: u.lastSeenAt })),
      allowlist: this.auth.access().emails,
      adminEmails: Array.from(this.auth.adminEmails),
      defaults: DEFAULT_SETTINGS
    };
  }
}

module.exports = { CupManager, DEFAULT_SETTINGS, AUTO_LEVELS, MINUTE };
