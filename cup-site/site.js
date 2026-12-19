// MSX Cup public site: tournaments, sign-in, your team, your next match,
// the bracket. One page; #/ shows the current tournament, #/t/<id> any one.
(function () {
  'use strict';
  const C = window.Cup;
  const { esc, $, $$ } = C;

  const state = { me: null, config: null, list: null, t: null, tid: null, loading: false, lastErr: null };
  let pollTimer = null;

  // ---------- data ----------
  async function loadMe() {
    const r = await C.api.get('/me');
    if (r.ok) state.me = r.user ? r : null;
    renderNav();
    return r;
  }
  async function loadList() {
    const r = await C.api.get('/tournaments');
    if (r.ok) {
      state.list = r.tournaments;
      C.syncClock(r.now);
    }
    return r;
  }
  async function loadTournament(id) {
    const r = await C.api.get('/tournaments/' + encodeURIComponent(id));
    if (r.ok) {
      state.t = r.tournament;
      C.syncClock(r.tournament.now);
    } else if (r.error === 'NO_TOURNAMENT') state.t = null;
    return r;
  }
  function featuredId() {
    const L = state.list || [];
    const live = L.find((t) => ['running', 'ready', 'closed', 'open'].includes(t.status));
    return (live || L.find((t) => t.status === 'finished') || L[0] || {}).id || null;
  }
  async function refresh() {
    if (document.hidden) return;
    const route = parseRoute();
    let err = null; // the server can't answer (database down, offline…)
    if (route.page === 'home') {
      const r = await loadList();
      if (!r.ok) err = r;
    }
    const id = route.page === 't' ? route.id : featuredId();
    state.tid = id;
    if (id) {
      const r = await loadTournament(id);
      if (!r.ok && r.error !== 'NO_TOURNAMENT') err = r;
    } else if (!err) state.t = null;
    state.lastErr = err;
    render();
  }
  function schedulePoll() {
    clearInterval(pollTimer);
    pollTimer = setInterval(refresh, 5000);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });

  // ---------- routing ----------
  function parseRoute() {
    const h = location.hash.replace(/^#\/?/, '');
    const m = /^t\/([A-Za-z0-9_-]+)/.exec(h);
    return m ? { page: 't', id: m[1] } : { page: 'home' };
  }
  window.addEventListener('hashchange', () => {
    state.t = null;
    $('#app').__html = null;
    render();
    refresh();
    window.scrollTo(0, 0);
  });

  // ---------- nav ----------
  function initials(name) {
    return (
      String(name || '?')
        .split(/\s+/)
        .map((w) => w[0])
        .join('')
        .slice(0, 2)
        .toUpperCase() || '?'
    );
  }
  function renderNav() {
    const box = $('#nav-user');
    $('#nav-admin').hidden = !(state.me && state.me.isAdmin);
    if (state.me) {
      C.setHTML(box, '<button class="who" type="button" data-act="profile" aria-label="Your account"><span class="av">' + esc(initials(state.me.user.name)) + '</span>' + esc(state.me.user.name) + '</button>');
    } else {
      C.setHTML(box, '<button class="btn btn-sm" type="button" data-act="signin">Sign in</button>');
    }
  }

  // ---------- views ----------
  function stateLine(t) {
    const s = t.settings;
    if (t.status === 'cancelled') return { cls: '', text: 'Cancelled' };
    if (t.status === 'finished') return { cls: '', text: 'Finished ' + C.fmtDate(t.finishedAt, { dateOnly: true }) };
    if (t.status === 'running') return { cls: 'live', text: 'Live now' };
    if (t.status === 'ready') {
      const st = t.draw && t.draw.stages[0];
      return { cls: 'open', text: 'Draw made. ' + (st && st.startAt ? 'First matches ' + C.fmtWhen(st.startAt) + '.' : 'First matches soon.') };
    }
    if (t.status === 'closed') return { cls: '', text: 'Registration closed. The draw is next.' };
    if (t.regOpen) return { cls: 'open', text: 'Registration open' + (s.regClosesAt ? ' until ' + C.fmtWhen(s.regClosesAt) : '') };
    if (s.regOpensAt && s.regOpensAt > C.now()) return { cls: '', text: 'Registration opens ' + C.fmtWhen(s.regOpensAt) };
    return { cls: '', text: 'Registration is closing' };
  }
  function prizesHTML(t) {
    const p = (t.settings.prizes || []).filter((x) => x.text);
    if (!p.length) return '';
    return '<div class="prizes" aria-label="Prizes">' + p.map((x) => '<div class="prize"><span class="pl">' + C.ordinal(x.place) + '</span><b>' + esc(x.text) + '</b></div>').join('') + '</div>';
  }
  function heroHTML(t) {
    const s = t.settings;
    const sl = stateLine(t);
    const first = t.draw && t.draw.stages[0] && t.draw.stages[0].startAt ? t.draw.stages[0].startAt : s.startsAt;
    return (
      '<div class="state ' + sl.cls + '"><i></i>' + esc(sl.text) + '</div>' +
      '<h1 class="hero-name">' + esc(t.name) + '</h1>' +
      (t.tagline ? '<p class="hero-tag">' + esc(t.tagline) + '</p>' : '') +
      '<ul class="facts">' +
      '<li><b>' + t.locked + (t.status === 'open' ? ' of ' + s.maxTeams : '') + '</b>teams' + (t.status === 'open' && t.forming ? ', ' + t.forming + ' still forming' : '') + '</li>' +
      '<li><b>' + (s.minTeamSize === s.maxTeamSize ? s.minTeamSize : s.minTeamSize + ' to ' + s.maxTeamSize) + '</b>players a team</li>' +
      '<li><b>' + (first ? esc(C.fmtDate(first)) : 'To be announced') + '</b>first matches</li>' +
      '</ul>' +
      prizesHTML(t)
    );
  }
  function myTeamCard(t) {
    const me = state.me;
    const x = t.myTeam;
    const s = t.settings;
    const isCap = x.captainId === me.user.id;
    const roster = x.members
      .map((m) => {
        const acts = [];
        if (isCap && m.id !== me.user.id && !x.out) acts.push('<button class="link-btn" type="button" data-act="captain" data-member="' + esc(m.id) + '">Make captain</button>');
        if (isCap && m.id !== me.user.id && x.status === 'forming') acts.push('<button class="link-btn" type="button" data-act="kick" data-member="' + esc(m.id) + '" data-name="' + esc(m.name) + '">Remove</button>');
        return '<li><span>' + esc(m.name) + '</span>' + (m.id === x.captainId ? '<span class="tag">Captain</span>' : '') + (m.id === me.user.id ? '<span class="you">you</span>' : '') + (acts.length ? '<span class="acts">' + acts.join('') + '</span>' : '') + '</li>';
      })
      .join('');
    if (x.status === 'forming') {
      const need = s.minTeamSize - x.members.length;
      return (
        '<div class="card accent">' +
        '<h3>' + esc(x.name) + '</h3>' +
        '<p>Share this code with your teammates. They sign in and use “Join a team”.</p>' +
        '<div class="code-box"><span class="code" id="team-code">' + esc(x.code) + '</span><button class="btn btn-sm" type="button" data-act="copy" data-code="' + esc(x.code) + '">Copy</button></div>' +
        '<ul class="roster">' + roster + '</ul>' +
        (isCap
          ? '<p>Locking fixes your team for the whole tournament. ' + (need > 0 ? 'You need ' + need + ' more player' + (need === 1 ? '' : 's') + ' first.' : 'Up to ' + s.maxTeamSize + ' players.') + '</p>' +
            '<button class="btn btn-gold btn-block" type="button" data-act="lock"' + (need > 0 ? ' disabled' : '') + '>Lock team</button>' +
            '<p class="form-msg" id="team-msg"></p>' +
            '<button class="link-btn" type="button" data-act="rename">Rename team</button> &nbsp; '
          : '<p>Your captain locks the team when everyone is in.</p>') +
        '<button class="link-btn" type="button" data-act="leave">Leave team</button>' +
        '</div>'
      );
    }
    let status = 'Locked for this tournament.';
    if (x.dq) status = 'Disqualified by the organizer.';
    else if (x.finalPlace) status = 'Finished ' + C.ordinal(x.finalPlace) + ' in the Final.';
    else if (x.out) status = 'Out in the ' + x.out.stageName + ' (' + C.ordinal(x.out.place) + ' of ' + x.out.of + ').';
    return '<div class="card accent"><h3>' + esc(x.name) + '</h3><div class="steps-done">' + esc(status) + '</div><ul class="roster">' + roster + '</ul></div>';
  }
  function matchCard(t) {
    const x = t.myTeam;
    if (!x || x.status !== 'locked' || x.out || x.dq || t.status === 'finished' || t.status === 'cancelled') return '';
    const m = t.myMatch;
    if (!t.draw) return '<div class="card"><h3>Your first match</h3><p>The draw is made after registration closes. Your match appears here.</p></div>';
    if (!m) return '<div class="card"><h3>Your next match</h3><p>It’s set as soon as the current stage finishes.</p></div>';
    const head = '<h3>' + esc(m.label) + '</h3>';
    if (m.status === 'open' || m.status === 'live') {
      return (
        '<div class="card accent">' + head +
        (m.status === 'live' ? '<p>Your match is being played now.</p>' : '<p>The lobby is open. The match starts by itself in</p><div class="big-time" data-count="' + m.startAt + '">' + C.countdown(m.startAt) + '</div>') +
        '<a class="btn btn-gold btn-block" href="/?match=' + encodeURIComponent(m.id) + '">' + (m.status === 'live' ? 'Rejoin match' : 'Enter match') + '</a></div>'
      );
    }
    if (m.status === 'scheduled' && m.startAt) {
      return (
        '<div class="card">' + head +
        '<p>Starts ' + esc(C.fmtWhen(m.startAt)) + '. The lobby opens at ' + esc(C.fmtTime(m.opensAt)) + '; be in it before the start.</p>' +
        '<div class="big-time" data-count="' + m.startAt + '">' + C.countdown(m.startAt) + '</div></div>'
      );
    }
    if (m.status === 'interrupted') return '<div class="card">' + head + '<p>This match was interrupted. The organizer restarts it; it shows here when it does.</p></div>';
    return '<div class="card">' + head + '<p>Waiting for the organizer to set the start time.</p></div>';
  }
  function joinCard(t) {
    if (!t.regOpen) {
      return '<div class="card"><h3>Registration is closed</h3><p>' + (t.status === 'open' && t.settings.regOpensAt > C.now() ? 'It opens ' + esc(C.fmtWhen(t.settings.regOpensAt)) + '.' : 'You’re not registered in this tournament.') + '</p></div>';
    }
    return (
      '<div class="card"><h3>Your team</h3>' +
      '<form data-form="create" novalidate><label class="field"><span>Create a team</span><span class="inline"><input type="text" name="name" maxlength="24" placeholder="Team name" autocomplete="off"><button class="btn btn-gold" type="submit">Create</button></span></label></form>' +
      '<div class="divider">or</div>' +
      '<form data-form="join" novalidate><label class="field"><span>Join a team with its code</span><span class="inline"><input type="text" name="code" maxlength="8" placeholder="6-letter code" autocomplete="off" class="mono" style="text-transform:uppercase"><button class="btn" type="submit">Join</button></span></label></form>' +
      '<p class="form-msg" id="join-msg" role="status"></p>' +
      '<p class="dim" style="font-size:13.5px;margin:0">Teams have ' + t.settings.minTeamSize + ' to ' + t.settings.maxTeamSize + ' players. You can be in one team per tournament.</p></div>'
    );
  }
  function sideHTML(t) {
    const out = [];
    if (!state.me) {
      if (t.status === 'open' || t.status === 'closed' || t.status === 'ready' || t.status === 'running') {
        out.push('<div class="card"><h3>Play in this tournament</h3><p>Sign in with the email your organizer added. Then create a team, or join one with its code.</p><button class="btn btn-gold btn-block" type="button" data-act="signin">Sign in</button></div>');
      }
    } else if (t.myTeam) {
      out.push(matchCard(t));
      out.push(myTeamCard(t));
    } else if (t.status === 'open') {
      out.push(joinCard(t));
    } else if (t.status !== 'finished' && t.status !== 'cancelled') {
      out.push('<div class="card"><h3>Following along</h3><p>You aren’t registered in this tournament. Its bracket and results update here live.</p></div>');
    }
    if (state.me && state.me.isAdmin) out.push('<div class="card"><h3>Organizer</h3><p>Settings, the draw and live matches.</p><a class="btn btn-block" href="/cup/admin#t/' + esc(t.id) + '">Open the organizer console</a></div>');
    return out.filter(Boolean).join('');
  }
  function podiumHTML(t) {
    if (t.status !== 'finished' || !t.places || !t.places.length) return '';
    const prizes = t.settings.prizes || [];
    return (
      '<section class="section"><h2>Final standings</h2><p class="lede">Places from the Final.</p><div class="podium">' +
      t.places
        .map((p) => {
          const pr = prizes.find((z) => z.place === p.place);
          return '<div class="pd' + (p.place === 1 ? ' p1' : '') + '"><span class="pl">' + C.ordinal(p.place) + '</span><b>' + esc(p.name) + '</b>' + (pr && pr.text ? '<span class="dim">' + esc(pr.text) + '</span>' : '') + '</div>';
        })
        .join('') +
      '</div></section>'
    );
  }

  // ----- the bracket -----
  const STATUS_TEXT = { waiting: 'Waiting', ready: 'Not scheduled', open: 'Lobby open', live: 'Live', done: 'Result', bye: 'Bye', interrupted: 'Interrupted' };
  function dieHTML(t, st, m, labels) {
    const myId = t.myTeam && t.myTeam.status === 'locked' ? t.myTeam.id : null;
    const mine = myId && m.teams.some((x) => x.id === myId);
    let rows;
    if (m.teams.length) {
      const list = m.status === 'done' ? m.teams.slice().sort((a, b) => (a.place || 99) - (b.place || 99)) : m.teams;
      rows = list
        .map((x) => {
          const cls = [m.status === 'done' || m.status === 'bye' ? (x.advanced || m.status === 'bye' ? 'adv' : m.isFinal && x.place <= 2 ? 'adv' : 'out') : '', x.id === myId ? 'me' : ''].join(' ').trim();
          return '<li class="' + cls + '"><span class="pl">' + (x.place || '') + '</span><span class="nm">' + esc(x.name) + '</span><span class="wv">' + (x.worth != null ? C.money(x.worth) : '') + '</span></li>';
        })
        .join('');
    } else {
      rows = m.feeders.map((f) => '<li class="tbd"><span></span><span class="nm">Top 4 of ' + esc(labels[f] || f) + '</span><span></span></li>').join('');
    }
    let foot = '';
    if (m.status === 'bye') foot = 'Too few teams to play: all move on.';
    else if (m.status === 'open' || (m.status === 'ready' && m.startAt) || m.status === 'scheduled') foot = m.startAt ? 'Starts ' + C.fmtWhen(m.startAt) : '';
    else if (m.status === 'done' && !m.isFinal) foot = 'Top ' + m.advance + ' moved on';
    const stText = m.status === 'scheduled' ? C.fmtTime(m.startAt) : STATUS_TEXT[m.status] || m.status;
    return (
      '<article class="die ' + esc(m.status) + (m.isFinal ? ' final' : '') + (mine ? ' mine' : '') + '" data-mid="' + esc(m.id) + '" data-feeders="' + esc(m.feeders.join(',')) + '" data-done="' + (m.status === 'done' || m.status === 'bye' ? 1 : 0) + '">' +
      '<header><span class="mid">' + esc(m.label) + '</span><span class="st">' + esc(stText) + '</span></header>' +
      '<ol>' + rows + '</ol>' +
      (foot ? '<footer>' + esc(foot) + '</footer>' : '') +
      '</article>'
    );
  }
  function stageWhen(st) {
    if (st.status === 'done') return 'Finished';
    if (st.status === 'running') return 'Being played';
    if (st.startAt) return C.fmtWhen(st.startAt);
    return st.mode === 'manual' ? 'Started by the organizer' : 'After the previous stage';
  }
  function bracketHTML(t) {
    if (!t.draw) return '';
    const labels = {};
    t.draw.stages.forEach((st) => st.matches.forEach((m) => (labels[m.id] = m.label)));
    const cols = t.draw.stages
      .map((st) => '<div class="stagecol"><div class="col-head"><h3>' + esc(st.name) + '</h3><div class="when">' + esc(stageWhen(st)) + '</div></div><div class="col">' + st.matches.map((m) => dieHTML(t, st, m, labels)).join('') + '</div></div>')
      .join('');
    return (
      '<section class="section"><h2>Bracket</h2>' +
      '<p class="lede">Each match is one game of up to 8 teams. The top 4 move on and meet the top 4 of the neighboring match.</p>' +
      '<div class="legend"><span><i class="lg-adv"></i>Moved on</span>' + (t.myTeam ? '<span><i class="lg-you"></i>Your match</span>' : '') + '</div>' +
      '<div class="bracket-wrap"><div class="bracket" id="bracket"><svg class="traces" aria-hidden="true"></svg>' + cols + '</div></div></section>'
    );
  }
  // Wires from each match to the match its winners go to.
  function drawTraces() {
    const root = document.getElementById('bracket');
    if (!root) return;
    const svg = root.querySelector('svg.traces');
    if (!svg || getComputedStyle(svg).display === 'none') return;
    const box = root.getBoundingClientRect();
    const pos = {};
    root.querySelectorAll('.die').forEach((el) => {
      const r = el.getBoundingClientRect();
      pos[el.dataset.mid] = { l: r.left - box.left, r: r.right - box.left, y: r.top - box.top + Math.min(r.height / 2, 60), done: el.dataset.done === '1' };
    });
    let paths = '';
    root.querySelectorAll('.die').forEach((el) => {
      const to = pos[el.dataset.mid];
      (el.dataset.feeders || '')
        .split(',')
        .filter(Boolean)
        .forEach((f) => {
          const from = pos[f];
          if (!from || !to) return;
          const x1 = from.r + 6;
          const x2 = to.l - 6;
          const xm = Math.round((x1 + x2) / 2);
          const hot = from.done ? ' class="hot"' : '';
          paths += '<path' + hot + ' d="M' + x1 + ' ' + from.y + ' H' + xm + ' V' + to.y + ' H' + x2 + '"/>';
          paths += '<circle' + hot + ' cx="' + x1 + '" cy="' + from.y + '" r="2.6"/><circle' + hot + ' cx="' + x2 + '" cy="' + to.y + '" r="2.6"/>';
        });
    });
    svg.innerHTML = paths;
  }
  let traceRaf = 0;
  const redrawTraces = () => {
    cancelAnimationFrame(traceRaf);
    traceRaf = requestAnimationFrame(drawTraces);
  };
  window.addEventListener('resize', redrawTraces);

  function scheduleHTML(t) {
    if (!t.draw) return '';
    return (
      '<section class="section"><h2>Schedule</h2><p class="lede">Times are in your time zone. Lobbies open ' + t.settings.lobbyMin + ' minutes before each match.</p><ul class="sched">' +
      t.draw.stages
        .map((st) => {
          const n = st.matches.length;
          const sizes = st.matches.map((m) => m.teams.length).filter(Boolean);
          const what = st.isFinal
            ? 'Places 1 to 4' + ((t.settings.prizes || []).length ? '; prizes for ' + t.settings.prizes.map((p) => C.ordinal(p.place)).join(' and ') : '')
            : (n === 1 ? 'One match' : n + ' matches') + (sizes.length ? ' of ' + Array.from(new Set(sizes)).sort((a, b) => b - a).join(' or ') + ' teams' : '') + ', top 4 move on';
          const cls = st.status === 'done' ? 'done' : st.status === 'running' ? 'now' : '';
          return '<li class="' + cls + '"><span class="nm">' + esc(st.name) + '</span><span class="what">' + esc(what) + '</span><span class="when">' + esc(st.status === 'done' ? 'Finished' : st.startAt ? C.fmtDate(st.startAt) : st.mode === 'manual' ? 'Set by the organizer' : 'After the previous stage') + '</span></li>';
        })
        .join('') +
      '</ul></section>'
    );
  }
  function teamsHTML(t) {
    const teams = t.teams.slice().sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'locked' ? -1 : 1));
    if (!teams.length) return '<section class="section"><h2>Teams</h2><div class="empty">No teams yet.' + (t.regOpen ? ' Be the first.' : '') + '</div></section>';
    const myId = t.myTeam ? t.myTeam.id : null;
    return (
      '<section class="section"><h2>Teams</h2><p class="lede">' + t.locked + ' locked' + (t.forming ? ', ' + t.forming + ' still forming' : '') + '.</p><div class="teams">' +
      teams
        .map((x) => {
          let badge = x.status === 'forming' ? '<span class="badge">Forming</span>' : '';
          if (x.finalPlace) badge = '<span class="badge gold">' + C.ordinal(x.finalPlace) + '</span>';
          else if (x.dq) badge = '<span class="badge">Disqualified</span>';
          else if (x.out) badge = '<span class="badge">Out: ' + esc(x.out.stageName) + '</span>';
          return '<div class="team' + (x.out || x.dq ? ' out' : '') + (x.id === myId ? ' mine' : '') + '"><h4><span>' + esc(x.name) + '</span>' + badge + '</h4><p>' + esc(x.members.map((m) => m.name).join(', ')) + '</p></div>';
        })
        .join('') +
      '</div></section>'
    );
  }
  function formatHTML(t) {
    const prizes = (t.settings.prizes || []).filter((p) => p.text);
    return (
      '<section class="section" id="format"><h2>How the Cup works</h2><div class="format">' +
      '<div><b>Matches of up to 8 teams</b><p>Each match is one full game of MSX: six rounds, about twenty minutes. Places come from team worth at the end.</p></div>' +
      '<div><b>The top 4 move on</b><p>The top 4 of two matches meet in the next stage, down to one 8-team Semifinal.</p></div>' +
      '<div><b>The Final</b><p>The Semifinal’s top 4 play the Final for places 1 to 4' + (prizes.length ? ', with prizes for ' + prizes.map((p) => C.ordinal(p.place)).join(' and ') : '') + '.</p></div>' +
      '<div><b>Fixed teams</b><p>Once your team is locked, or registration closes, its players can’t change for the whole tournament.</p></div>' +
      '</div><p class="dim" style="margin-top:12px;font-size:14px;max-width:80ch">If fewer teams sign up than there are places, the empty seats are spread across the first matches so they’re all the same size, give or take one team. A first match with 4 teams or fewer has nothing to decide: its teams move on without playing. Ties on team worth go to the company with more of its own value, then more revenue, then a random draw.</p></section>'
    );
  }
  function othersHTML(t) {
    if (parseRoute().page !== 'home') return '';
    const others = (state.list || []).filter((x) => !t || x.id !== t.id);
    if (!others.length) return '';
    return (
      '<section class="section"><h2>Other tournaments</h2><ul class="list">' +
      others.map((x) => '<li><a href="#/t/' + esc(x.id) + '"><span>' + esc(x.name) + '</span><span class="when">' + esc(stateLine(x).text) + '</span></a></li>').join('') +
      '</ul></section>'
    );
  }
  function render() {
    const app = $('#app');
    const route = parseRoute();
    const t = state.t;
    if (!t) {
      if (state.lastErr) return C.setHTML(app, '<div class="empty" role="status">' + esc(state.lastErr.message) + ' This page tries again every few seconds.</div>');
      if (state.list === null && route.page === 'home') return C.setHTML(app, '<p class="dim">Loading…</p>');
      if (route.page === 't') return C.setHTML(app, '<div class="empty">This tournament doesn’t exist, or isn’t published yet. <a href="#/">See all tournaments</a></div>');
      return C.setHTML(app, '<section><h1 class="hero-name">MSX Cup</h1><p class="hero-tag">Team tournaments of MSX, the semiconductor market game.</p><div class="empty">No tournament is open yet. When the organizer publishes one, it shows up here.</div></section>' + formatHTML({ settings: { prizes: [] } }));
    }
    document.title = t.name + ' · MSX Cup';
    if (!app.querySelector('#hero-main')) {
      app.__html = null;
      app.innerHTML = '<section class="hero"><div id="hero-main"></div><aside class="side" id="hero-side" aria-label="Your team"></aside></section><div id="v-podium"></div><div id="v-bracket"></div><div id="v-sched"></div><div id="v-teams"></div><div id="v-notes"></div><div id="v-format"></div><div id="v-others"></div>';
    }
    C.setHTML($('#hero-main'), heroHTML(t));
    // don't rebuild a form someone is typing in
    const side = $('#hero-side');
    const typing = side.contains(document.activeElement) && /INPUT|TEXTAREA/.test(document.activeElement.tagName);
    if (!typing) C.setHTML(side, sideHTML(t));
    C.setHTML($('#v-podium'), podiumHTML(t));
    if (C.setHTML($('#v-bracket'), bracketHTML(t))) redrawTraces();
    C.setHTML($('#v-sched'), scheduleHTML(t));
    C.setHTML($('#v-teams'), teamsHTML(t));
    C.setHTML($('#v-notes'), t.settings.notes ? '<section class="section"><h2>From the organizer</h2><p class="notes">' + esc(t.settings.notes) + '</p></section>' : '');
    C.setHTML($('#v-format'), formatHTML(t));
    C.setHTML($('#v-others'), othersHTML(t));
  }
  setInterval(() => {
    $$('[data-count]').forEach((el) => {
      const txt = C.countdown(Number(el.dataset.count));
      if (el.textContent !== txt) el.textContent = txt;
    });
  }, 1000);

  // ---------- actions ----------
  function confirmBox(title, text, okLabel) {
    return new Promise((resolve) => {
      const d = $('#dlg-confirm');
      $('#cf-title').textContent = title;
      $('#cf-text').textContent = text;
      $('#cf-ok').textContent = okLabel || 'OK';
      const done = (v) => {
        d.close();
        $('#cf-ok').onclick = null;
        resolve(v);
      };
      $('#cf-ok').onclick = () => done(true);
      d.onclose = () => resolve(false);
      d.showModal();
    });
  }
  async function afterChange(r, okText) {
    if (!r.ok) {
      C.toast(r.message, 'bad');
      return false;
    }
    if (okText) C.toast(okText, 'good');
    await loadMe();
    await refresh();
    return true;
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (b) {
      const act = b.dataset.act;
      const t = state.t;
      const team = t && t.myTeam;
      if (act === 'signin') return openSignIn();
      if (act === 'profile') return openProfile();
      if (act === 'copy') {
        try {
          await navigator.clipboard.writeText(b.dataset.code);
          C.toast('Code copied', 'good');
        } catch (err) {
          C.toast('Code: ' + b.dataset.code);
        }
        return;
      }
      if (!team) return;
      if (act === 'lock') {
        if (!(await confirmBox('Lock ' + team.name + '?', 'Your team’s players are then fixed for the whole tournament: nobody can join, leave or be removed.', 'Lock team'))) return;
        return afterChange(await C.api.post('/teams/' + team.id + '/lock'), 'Team locked. You’re registered.');
      }
      if (act === 'leave') {
        if (!(await confirmBox('Leave ' + team.name + '?', team.members.length === 1 ? 'You’re the only player: the team is deleted.' : 'You can join another team afterwards while registration is open.', 'Leave team'))) return;
        return afterChange(await C.api.post('/teams/' + team.id + '/leave'), 'You left the team.');
      }
      if (act === 'kick') {
        if (!(await confirmBox('Remove ' + b.dataset.name + '?', 'They can join again with the code while the team isn’t locked.', 'Remove'))) return;
        return afterChange(await C.api.post('/teams/' + team.id + '/kick', { memberId: b.dataset.member }), 'Removed.');
      }
      if (act === 'captain') {
        if (!(await confirmBox('Hand over the captain’s job?', 'The captain confirms every decision in matches. You become a regular player.', 'Make captain'))) return;
        return afterChange(await C.api.post('/teams/' + team.id + '/captain', { memberId: b.dataset.member }), 'New captain set.');
      }
      if (act === 'rename') {
        const name = window.prompt('New team name', team.name);
        if (name == null) return;
        return afterChange(await C.api.post('/teams/' + team.id + '/rename', { name }), 'Renamed.');
      }
    }
    if (e.target.closest('[data-close]')) {
      const d = e.target.closest('dialog');
      if (d) d.close();
    }
  });
  document.addEventListener('submit', async (e) => {
    const f = e.target.closest('form[data-form]');
    if (!f) return;
    e.preventDefault();
    const t = state.t;
    const msg = $('#join-msg');
    const btn = f.querySelector('button');
    btn.disabled = true;
    let r;
    if (f.dataset.form === 'create') r = await C.api.post('/tournaments/' + t.id + '/teams', { name: f.elements.name.value });
    else r = await C.api.post('/teams/join', { code: f.elements.code.value });
    btn.disabled = false;
    if (!r.ok) {
      if (msg) {
        msg.textContent = r.message;
        msg.className = 'form-msg bad';
      }
      return;
    }
    document.activeElement && document.activeElement.blur();
    await afterChange(r, f.dataset.form === 'create' ? 'Team created. Share the code with your teammates.' : 'You joined ' + r.team.name + '.');
  });

  // ---------- sign-in & profile ----------
  let siHas = () => false;
  let siVerifying = false;
  // which parts of the sign-in dialog show: the methods the organizer
  // turned on, and only the verification step while one is waiting
  function layoutSignIn() {
    const v = siVerifying;
    $('#si-m-google').hidden = v || !siHas('google');
    $('#si-m-password').hidden = !siHas('password');
    $('#si-m-link').hidden = v || !siHas('link');
    $('#si-pw-divider').hidden = v || !siHas('google');
    $('#si-link-divider').textContent = siHas('google') || siHas('password') ? 'or get a sign-in link by email' : 'Get a sign-in link by email';
    $('#si-verify').hidden = !v;
    $('#si-pw-form').hidden = v;
  }
  async function openSignIn() {
    const cfg = await C.loadConfig();
    const methods = cfg.methods || ['google', 'password'];
    siHas = (x) => !!cfg.firebase && methods.includes(x);
    siVerifying = false;
    $('#si-firebase').hidden = !cfg.firebase;
    layoutSignIn();
    showInAppNote();
    $('#si-test').hidden = !cfg.devLogin;
    $('#si-none').hidden = !!(cfg.firebase || cfg.devLogin);
    $('#si-msg').textContent = '';
    setPwMode('signin');
    showVerify(null);
    $('#dlg-signin').showModal();
    // an account made earlier that is waiting for its email to be verified
    if (siHas('password')) {
      const r = await C.resumeVerified();
      if (r && r.ok) signedIn(r);
      else if (r && r.error === 'VERIFY') showVerify(r.email);
    }
  }
  // Google refuses to sign in inside apps' built-in browsers (KakaoTalk,
  // Instagram, Facebook, LINE…): say so before the button fails
  function inAppBrowser() {
    const ua = navigator.userAgent || '';
    if (/KAKAOTALK/i.test(ua)) return 'kakao';
    return /Instagram|FBAN|FBAV|FB_IAB|Line\/|NAVER\(inapp|everytimeApp|; wv\)/i.test(ua) ? 'other' : null;
  }
  function showInAppNote() {
    const k = inAppBrowser();
    $('#si-inapp').hidden = !k;
    $('#si-inapp-open').hidden = k !== 'kakao';
    $('#si-inapp-or').hidden = k === 'kakao';
    if (k === 'kakao') $('#si-inapp-open').href = 'kakaotalk://web/openExternal?url=' + encodeURIComponent(location.href);
  }
  function setPwMode(mode) {
    $('#si-pw-form').dataset.mode = mode;
    $('#si-pw-name-row').hidden = mode !== 'create';
    $('#si-pw-submit').textContent = mode === 'create' ? 'Create account' : 'Sign in';
    $('#si-pw-mode').textContent = mode === 'create' ? 'Have an account? Sign in' : 'New here? Create an account';
    $('#si-pw-reset').hidden = mode === 'create';
    $('#si-pw-pass').autocomplete = mode === 'create' ? 'new-password' : 'current-password';
  }
  function showVerify(email) {
    siVerifying = !!email;
    if (email) $('#si-verify-email').textContent = email;
    layoutSignIn();
  }
  function signInMsg(text, kind) {
    const m = $('#si-msg');
    m.textContent = text || '';
    m.className = 'form-msg' + (kind ? ' ' + kind : '');
  }
  async function signedIn(r) {
    if (!r.ok) {
      if (!r.silent) signInMsg(r.message, 'bad');
      return;
    }
    $('#dlg-signin').close();
    state.me = r.user ? r : null;
    renderNav();
    C.toast('Signed in as ' + r.user.name, 'good');
    await refresh();
  }
  $('#si-google').addEventListener('click', async () => {
    signInMsg('Opening Google…');
    signedIn(await C.signInGoogle());
  });
  $('#si-pw-mode').addEventListener('click', () => {
    setPwMode($('#si-pw-form').dataset.mode === 'create' ? 'signin' : 'create');
    signInMsg('');
    $($('#si-pw-form').dataset.mode === 'create' ? '#si-pw-name' : '#si-pw-email').focus();
  });
  $('#si-pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const create = $('#si-pw-form').dataset.mode === 'create';
    signInMsg(create ? 'Creating your account…' : 'Signing in…');
    const r = create ? await C.passwordCreate($('#si-pw-name').value, $('#si-pw-email').value, $('#si-pw-pass').value) : await C.passwordSignIn($('#si-pw-email').value, $('#si-pw-pass').value);
    if (r.error === 'VERIFY') {
      showVerify(r.email);
      return signInMsg(r.sent ? 'Account created. One more step: verify your email.' : 'This email isn’t verified yet.', r.sent ? 'good' : '');
    }
    signedIn(r);
  });
  $('#si-pw-reset').addEventListener('click', async () => {
    signInMsg('Sending…');
    const r = await C.resetPassword($('#si-pw-email').value);
    if (!r.ok) return signInMsg(r.message, 'bad');
    signInMsg('If there’s an account for that email, a password reset email is on its way (check spam too).', 'good');
  });
  async function checkVerified(quiet) {
    if (!quiet) signInMsg('Checking…');
    const r = await C.resumeVerified();
    if (!r) {
      // opening the link in another tab may have finished it already
      const me = await C.api.get('/me');
      if (me.ok && me.user) return signedIn(me);
      if (quiet) return;
      showVerify(null);
      return signInMsg('Sign in with your email and password again.', 'bad');
    }
    if (r.error === 'VERIFY') return quiet ? undefined : signInMsg('Not verified yet. Open the link in the email first; it can take a minute to arrive.', 'bad');
    signedIn(r);
  }
  $('#si-verified').addEventListener('click', () => checkVerified(false));
  // back in this tab after verifying elsewhere: carry on by itself
  const recheck = () => {
    if (!document.hidden && $('#dlg-signin').open && !$('#si-verify').hidden) checkVerified(true);
  };
  window.addEventListener('focus', recheck);
  document.addEventListener('visibilitychange', recheck);
  $('#si-resend').addEventListener('click', async () => {
    const r = await C.resendVerification();
    signInMsg(r.ok ? 'Sent again. Check your inbox and spam.' : r.message, r.ok ? 'good' : 'bad');
  });
  $('#si-other').addEventListener('click', async () => {
    await C.signOut();
    showVerify(null);
    signInMsg('');
  });
  $('#si-email-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('#si-email').value.trim();
    if (!email) return signInMsg('Enter your email.', 'bad');
    signInMsg('Sending…');
    const r = await C.sendEmailLink(email);
    if (!r.ok) return signInMsg(r.message, 'bad');
    signInMsg('Check your inbox for a sign-in link from Firebase (it can take a minute, and may land in spam). Open it on this device.', 'good');
  });
  $('#si-test-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    signedIn(await C.signInTest($('#si-test-email').value, $('#si-test-name').value));
  });
  function openProfile() {
    $('#pf-email').textContent = state.me.user.email;
    $('#pf-name').value = state.me.user.name;
    $('#pf-msg').textContent = '';
    $('#dlg-profile').showModal();
  }
  $('#pf-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await C.api.post('/me', { name: $('#pf-name').value });
    const m = $('#pf-msg');
    if (!r.ok) {
      m.textContent = r.message;
      m.className = 'form-msg bad';
      return;
    }
    state.me = r;
    renderNav();
    m.textContent = 'Saved.';
    m.className = 'form-msg good';
    refresh();
  });
  $('#pf-signout').addEventListener('click', async () => {
    await C.signOut();
    state.me = null;
    $('#dlg-profile').close();
    renderNav();
    C.toast('Signed out');
    refresh();
  });

  // ---------- start ----------
  (async function boot() {
    renderNav();
    await C.loadConfig();
    if (C.isEmailLinkReturn()) {
      const r = await C.finishEmailLink(async () => window.prompt('Confirm the email you asked the sign-in link for'));
      if (r && r.ok) {
        state.me = r;
        C.toast('Signed in as ' + r.user.name, 'good');
      } else if (r && !r.silent) C.toast(r.message, 'bad');
    }
    if (/[?&]verified=1\b/.test(location.search)) {
      // back from the verification email: finish signing in
      history.replaceState(null, '', '/cup/' + location.hash);
      const r = await C.resumeVerified();
      if (r && r.ok) C.toast('Email verified. Signed in as ' + r.user.name, 'good');
    }
    await loadMe();
    await refresh();
    schedulePoll();
  })();
})();
