// MSX Cup organizer console: tournaments (settings, prizes, schedule),
// registrations, the draw, live matches, email access, accounts, system.
(function () {
  'use strict';
  const C = window.Cup;
  const { esc, $, $$ } = C;
  const S = { me: null, data: null, sys: null, dirty: false, err: null };
  const STATUS_LABEL = { draft: 'Draft', open: 'Registration open', closed: 'Registration closed', ready: 'Drawn', running: 'Running', finished: 'Finished', cancelled: 'Cancelled' };
  const STATUS_PILL = { draft: '', open: 'ok', closed: 'warn', ready: 'gold', running: 'gold', finished: '', cancelled: 'bad' };
  const MATCH_LABEL = { waiting: 'Waiting', ready: 'Not scheduled', scheduled: 'Scheduled', open: 'Lobby open', live: 'Live', done: 'Done', bye: 'Bye', interrupted: 'Interrupted' };
  const MATCH_PILL = { live: 'gold', open: 'ok', interrupted: 'bad', done: '', bye: '', scheduled: '', ready: 'warn', waiting: '' };

  // ---------- routing ----------
  function route() {
    const h = location.hash.replace(/^#\/?/, '');
    let m = /^t\/([A-Za-z0-9_-]+)(?:\/(\w+))?/.exec(h);
    if (m) return { page: 't', id: m[1], tab: m[2] || 'live' };
    if (['new', 'access', 'players', 'system'].includes(h)) return { page: h };
    return { page: 'home' };
  }
  window.addEventListener('hashchange', async () => {
    S.dirty = false;
    render(true); // straight away from what we have, then fresh
    await load();
    render(true);
    if (route().page === 'system') loadSystem();
  });
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || !S.data) return;
    await load();
    render();
  });

  // ---------- data ----------
  async function load() {
    const r = await C.api.get('/admin/state');
    if (r.ok) {
      S.data = r;
      S.err = null;
      C.syncClock(r.now);
    } else S.err = r;
    return r;
  }
  async function loadSystem() {
    const r = await C.api.get('/admin/system');
    if (r.ok) S.sys = r;
    render();
  }
  function tour(id) {
    return S.data && S.data.tournaments.find((t) => t.id === id);
  }
  function userById(id) {
    return S.data.users.find((u) => u.id === id);
  }

  // ---------- small UI helpers ----------
  function confirmBox(title, text, okLabel) {
    return new Promise((resolve) => {
      const d = $('#dlg-confirm');
      $('#cf-title').textContent = title;
      $('#cf-text').textContent = text;
      $('#cf-ok').textContent = okLabel || 'OK';
      let answered = false;
      $('#cf-ok').onclick = () => {
        answered = true;
        d.close();
        resolve(true);
      };
      d.onclose = () => {
        if (!answered) resolve(false);
      };
      d.showModal();
    });
  }
  async function doCall(path, body, okText) {
    const r = await C.api.post(path, body);
    if (!r.ok) {
      C.toast(r.message, 'bad');
      return r;
    }
    if (okText) C.toast(okText, 'good');
    await load();
    render(true);
    return r;
  }
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  const pill = (text, cls) => '<span class="pill ' + (cls || '') + '">' + esc(text) + '</span>';

  // ---------- render ----------
  function render(force) {
    if (!S.data) return;
    renderSide();
    const r = route();
    const main = $('#main');
    if (S.dirty && !force) return; // don't rebuild a form being edited
    const ae = document.activeElement;
    if (!force && ae && main.contains(ae) && /INPUT|SELECT|TEXTAREA/.test(ae.tagName)) return;
    let html = '';
    if (r.page === 'new') html = newHTML();
    else if (r.page === 'access') html = accessHTML();
    else if (r.page === 'players') html = playersHTML();
    else if (r.page === 'system') html = systemHTML();
    else if (r.page === 't' && tour(r.id)) html = tournamentHTML(tour(r.id), r.tab);
    else {
      const first = S.data.tournaments[0];
      if (first) {
        location.replace('#t/' + first.id);
        return;
      }
      html = '<h1>Welcome</h1><p class="adm-sub">No tournaments yet.</p><p><a class="btn btn-gold" href="#new">Create a tournament</a></p><p class="dim">First time here? Check <a href="#system">System and setup</a> so accounts and results are saved.</p>';
    }
    if (C.setHTML(main, html) && r.page === 't') afterTournamentRender();
  }
  function renderSide() {
    const r = route();
    const cur = (page, id) => ((r.page === page && (!id || r.id === id)) ? ' aria-current="page"' : '');
    const ts = S.data.tournaments
      .map((t) => '<a href="#t/' + esc(t.id) + '"' + cur('t', t.id) + '>' + esc(t.name) + '<span class="s">' + esc(STATUS_LABEL[t.status] || t.status) + '</span></a>')
      .join('');
    C.setHTML(
      $('#side'),
      '<h4>Tournaments</h4>' + ts + '<a href="#new"' + cur('new') + '>+ New tournament</a>' +
        '<h4>People</h4><a href="#access"' + cur('access') + '>Email access <span class="s">' + S.data.allowlist.length + '</span></a><a href="#players"' + cur('players') + '>Accounts <span class="s">' + S.data.users.length + '</span></a>' +
        '<h4>Server</h4><a href="#system"' + cur('system') + '>System and setup</a>'
    );
  }

  // ----- new tournament -----
  function newHTML() {
    return (
      '<h1>New tournament</h1><p class="adm-sub">It starts as a draft: only you see it until you publish it. Everything can be changed afterwards.</p>' +
      '<form id="f-new" class="fs" style="max-width:620px" novalidate><legend>Basics</legend>' +
      '<label class="field"><span>Name</span><input type="text" name="name" maxlength="60" placeholder="MSX Cup Spring 2027" required></label>' +
      '<label class="field"><span>One-line description</span><input type="text" name="tagline" maxlength="120" placeholder="Our school’s chip-market championship"></label>' +
      '<button class="btn btn-gold" type="submit">Create draft</button><p class="form-msg" id="new-msg"></p></form>'
    );
  }

  // ----- a tournament -----
  function statusActions(t) {
    const a = [];
    const btn = (act, label, cls) => '<button class="btn btn-sm ' + (cls || '') + '" type="button" data-do="status" data-act="' + act + '">' + label + '</button>';
    if (t.status === 'draft') a.push(btn('publish', 'Publish', 'btn-gold'));
    if (t.status === 'open') a.push(btn('close', 'Close registration now', 'btn-gold'));
    if (t.status === 'open' && !t.teams.some((x) => x.status === 'forming' || x.status === 'locked')) a.push(btn('unpublish', 'Back to draft'));
    if (t.status === 'closed') a.push('<button class="btn btn-sm btn-gold" type="button" data-do="draw">Make the draw</button>', btn('reopen', 'Reopen registration'));
    if (t.status === 'ready') a.push('<button class="btn btn-sm" type="button" data-do="draw">Redraw</button>');
    if (!['finished', 'cancelled', 'draft'].includes(t.status)) a.push(btn('cancel', 'Cancel tournament', 'btn-danger'));
    if (t.status !== 'running') a.push(btn('delete', 'Delete', 'btn-danger'));
    a.push('<a class="btn btn-sm btn-ghost" href="/cup/#/t/' + esc(t.id) + '" target="_blank" rel="noopener">Public page</a>');
    return a.join('');
  }
  function tournamentHTML(t, tab) {
    const locked = t.teams.filter((x) => x.status === 'locked').length;
    const forming = t.teams.filter((x) => x.status === 'forming').length;
    const tabs = [
      ['live', 'Bracket and live'],
      ['settings', 'Settings and prizes'],
      ['teams', 'Teams (' + locked + (forming ? ' + ' + forming : '') + ')'],
      ['log', 'Log']
    ];
    let body = '';
    if (tab === 'settings') body = settingsHTML(t);
    else if (tab === 'teams') body = teamsHTML(t);
    else if (tab === 'log') body = logHTML(t);
    else body = liveHTML(t);
    return (
      '<h1>' + esc(t.name) + '</h1>' +
      '<p class="adm-sub">' + pill(STATUS_LABEL[t.status] || t.status, STATUS_PILL[t.status]) + ' &nbsp;' + locked + ' locked team' + (locked === 1 ? '' : 's') + (forming ? ', ' + forming + ' forming' : '') + (t.status === 'open' && t.settings.regClosesAt ? '. Registration closes ' + esc(C.fmtWhen(t.settings.regClosesAt)) : '') + '.</p>' +
      '<div class="bar">' + statusActions(t) + '</div>' +
      '<div class="tabs" role="tablist">' + tabs.map(([k, label]) => '<button type="button" role="tab" aria-selected="' + (k === tab) + '" data-tab="' + k + '">' + esc(label) + '</button>').join('') + '</div>' +
      body
    );
  }

  // settings and prizes
  function settingsHTML(t) {
    const s = t.settings;
    const g = s.game;
    const drawn = !!t.draw;
    const num = (name, val, min, max, dis) => '<input type="number" name="' + name + '" value="' + esc(val) + '" min="' + min + '" max="' + max + '"' + (dis ? ' disabled' : '') + '>';
    const dt = (name, val) => '<input type="datetime-local" name="' + name + '" value="' + esc(C.toLocalInput(val)) + '">';
    const prizes = (s.prizes && s.prizes.length ? s.prizes : [{ place: 1, text: '' }, { place: 2, text: '' }])
      .map((p) => prizeRow(p))
      .join('');
    return (
      '<form id="f-settings" data-tid="' + esc(t.id) + '" novalidate>' +
      '<fieldset class="fs"><legend>About</legend>' +
      '<div class="grid2"><label class="field"><span>Name</span><input type="text" name="name" maxlength="60" value="' + esc(t.name) + '"></label>' +
      '<label class="field"><span>One-line description</span><input type="text" name="tagline" maxlength="120" value="' + esc(t.tagline || '') + '"></label></div>' +
      '<label class="field"><span>Notes for players</span><textarea name="notes" maxlength="2000" placeholder="Where to be, what to bring, how prizes are handed out…">' + esc(s.notes || '') + '</textarea><small>Shown on the public page.</small></label>' +
      '</fieldset>' +
      '<fieldset class="fs"><legend>Prizes</legend><p class="hint">Shown on the tournament page and on the winners’ final screen. Usually 1st and 2nd.</p>' +
      '<div id="prize-rows">' + prizes + '</div><button class="btn btn-sm" type="button" data-do="add-prize">Add a prize</button><div style="height:12px"></div></fieldset>' +
      '<fieldset class="fs"><legend>Registration</legend>' +
      (drawn ? '<p class="hint">The draw is made: team limits are fixed.</p>' : '') +
      '<div class="grid3"><label class="field"><span>Most teams</span>' + num('maxTeams', s.maxTeams, 2, 256, drawn) + '<small>The bracket sizes itself to the teams that lock.</small></label>' +
      '<label class="field"><span>Fewest players a team</span>' + num('minTeamSize', s.minTeamSize, 1, 4, drawn) + '</label>' +
      '<label class="field"><span>Most players a team</span>' + num('maxTeamSize', s.maxTeamSize, 1, 4, drawn) + '<small>A game seats up to 4.</small></label></div>' +
      '<div class="grid2"><label class="field"><span>Registration opens</span>' + dt('regOpensAt', s.regOpensAt) + '<small>Empty: as soon as you publish.</small></label>' +
      '<label class="field"><span>Registration closes</span>' + dt('regClosesAt', s.regClosesAt) + '<small>Empty: when you press “Close registration”.</small></label></div>' +
      '<label class="check"><input type="checkbox" name="autoDraw"' + (s.autoDraw ? ' checked' : '') + '><span>Make the draw automatically when registration closes</span></label>' +
      '</fieldset>' +
      '<fieldset class="fs"><legend>Schedule</legend>' +
      '<div class="grid2"><label class="field"><span>First matches start</span>' + dt('startsAt', s.startsAt) + '<small>Empty: you start the first stage from “Bracket and live”.</small></label>' +
      '<label class="field"><span>Stages that start by themselves</span><select name="autoThrough">' +
      [
        ['none', 'None: I start every stage'],
        ['qualifiers', 'Qualifying rounds only'],
        ['quarterfinals', 'Up to the Quarterfinals (recommended)'],
        ['semifinal', 'Up to the Semifinal'],
        ['final', 'Everything, Final included']
      ]
        .map(([v, l]) => '<option value="' + v + '"' + (s.autoThrough === v ? ' selected' : '') + '>' + l + '</option>')
        .join('') +
      '</select><small>Later stages wait for you to start them.</small></label></div>' +
      '<div class="grid3"><label class="field"><span>Minutes between stages</span>' + num('gapMin', s.gapMin, 0, 1440) + '<small>For stages that start by themselves.</small></label>' +
      '<label class="field"><span>Lobby opens (minutes before)</span>' + num('lobbyMin', s.lobbyMin, 2, 120) + '</label>' +
      '<label class="field"><span>Matches at the same time</span>' + num('maxParallel', s.maxParallel, 1, 32) + '<small>' + parallelHint() + '</small></label></div>' +
      '</fieldset>' +
      '<fieldset class="fs"><legend>Each match</legend>' +
      '<div class="grid2"><label class="field"><span>Practice round</span><select name="practice">' +
      [
        ['first', 'In each team’s first match'],
        ['always', 'In every match'],
        ['never', 'Never']
      ]
        .map(([v, l]) => '<option value="' + v + '"' + (g.practice === v ? ' selected' : '') + '>' + l + '</option>')
        .join('') +
      '</select><small>A guided round that doesn’t count, about 4 minutes.</small></label>' +
      '<label class="field"><span>Fill small matches with bots up to</span>' + num('botsFillTo', Math.max(4, g.botsFillTo || 4), 4, 8) + '<small>Bots never take a place or move on.</small></label></div>' +
      '<label class="check"><input type="checkbox" name="strategyDraft"' + (g.strategyDraft ? ' checked' : '') + '><span>Strategy cards before round 1</span></label>' +
      '<label class="check"><input type="checkbox" name="investing"' + (g.investing ? ' checked' : '') + '><span>Investing between companies (needs 2+ players in every team)</span></label>' +
      '</fieldset>' +
      '<fieldset class="fs"><legend>Long description</legend><label class="field"><span>Description</span><textarea name="description" maxlength="3000">' + esc(t.description || '') + '</textarea></label></fieldset>' +
      '<div class="bar"><button class="btn btn-gold" type="submit">Save settings</button><span class="form-msg" id="set-msg"></span></div>' +
      '</form>'
    );
  }
  // A full 32-player match uses roughly 0.05 CPU (measured with
  // tools/load-test.js); planning with 0.06 leaves headroom. The server's
  // own share is read from its container.
  function parallelHint() {
    const q = S.data && S.data.load && S.data.load.quota;
    if (!q) return 'Lower it if the server lags; the rest wait their turn.';
    const n = Math.max(1, Math.min(16, Math.floor(q / 0.06)));
    return 'This server gets ' + q + ' CPU: ' + (n === 1 ? 'about 1 full match at a time plays' : 'about ' + n + ' full matches at once play') + ' smoothly. The rest wait their turn.';
  }
  function prizeRow(p) {
    return (
      '<div class="prize-row"><select name="prizePlace" aria-label="Place">' +
      [1, 2, 3, 4].map((k) => '<option value="' + k + '"' + (p.place === k ? ' selected' : '') + '>' + C.ordinal(k) + '</option>').join('') +
      '</select><input type="text" name="prizeText" maxlength="80" placeholder="e.g. ₩50,000 gift card" value="' + esc(p.text || '') + '" aria-label="Prize"><button class="btn btn-sm btn-ghost" type="button" data-do="del-prize" aria-label="Remove this prize">Remove</button></div>'
    );
  }
  function readSettings(f) {
    const v = (n) => f.elements[n] && f.elements[n].value;
    const numv = (n) => (f.elements[n] && !f.elements[n].disabled ? Number(v(n)) : undefined);
    const prizes = $$('.prize-row', f)
      .map((row) => ({ place: Number(row.querySelector('[name=prizePlace]').value), text: row.querySelector('[name=prizeText]').value.trim() }))
      .filter((p) => p.text);
    return {
      name: v('name'),
      tagline: v('tagline'),
      description: v('description'),
      settings: {
        maxTeams: numv('maxTeams'),
        minTeamSize: numv('minTeamSize'),
        maxTeamSize: numv('maxTeamSize'),
        regOpensAt: C.fromLocalInput(v('regOpensAt')),
        regClosesAt: C.fromLocalInput(v('regClosesAt')),
        startsAt: C.fromLocalInput(v('startsAt')),
        autoDraw: f.elements.autoDraw.checked,
        autoThrough: v('autoThrough'),
        gapMin: numv('gapMin'),
        lobbyMin: numv('lobbyMin'),
        maxParallel: numv('maxParallel'),
        game: { practice: v('practice'), botsFillTo: numv('botsFillTo'), strategyDraft: f.elements.strategyDraft.checked, investing: f.elements.investing.checked },
        prizes,
        notes: v('notes')
      }
    };
  }

  // teams
  function teamsHTML(t) {
    const rows = t.teams
      .slice()
      .sort((a, b) => ({ locked: 0, forming: 1, removed: 2 })[a.status] - ({ locked: 0, forming: 1, removed: 2 })[b.status] || a.name.localeCompare(b.name))
      .map((x) => {
        const people = x.members
          .map((m) => {
            const u = userById(m.id);
            return esc(m.name) + (m.id === x.captainId ? ' <span class="pill gold">Captain</span>' : '') + '<div class="sub">' + esc(u ? u.email : '') + '</div>';
          })
          .join('');
        const acts = [];
        if (x.status === 'locked' && !t.draw) acts.push('<button class="btn btn-sm" type="button" data-do="team" data-act="unlock" data-id="' + esc(x.id) + '">Unlock</button>');
        if ((x.status === 'forming' || x.status === 'locked') && !t.draw) acts.push('<button class="btn btn-sm btn-danger" type="button" data-do="team" data-act="remove" data-id="' + esc(x.id) + '" data-name="' + esc(x.name) + '">Remove</button>');
        if (t.draw && x.status === 'locked' && !x.dq) acts.push('<button class="btn btn-sm btn-danger" type="button" data-do="team" data-act="disqualify" data-id="' + esc(x.id) + '" data-name="' + esc(x.name) + '">Disqualify</button>');
        if (x.dq) acts.push('<button class="btn btn-sm" type="button" data-do="team" data-act="reinstate" data-id="' + esc(x.id) + '">Reinstate</button>');
        let st = pill(x.status === 'locked' ? 'Locked' : x.status === 'forming' ? 'Forming' : 'Removed', x.status === 'locked' ? 'ok' : x.status === 'forming' ? 'warn' : '');
        if (x.dq) st += ' ' + pill('Disqualified', 'bad');
        else if (x.finalPlace) st += ' ' + pill(C.ordinal(x.finalPlace), 'gold');
        else if (x.out) st += ' <div class="sub">Out: ' + esc(x.out.stageName || '') + (x.out.place ? ', ' + C.ordinal(x.out.place) : '') + '</div>';
        if (x.removedWhy) st += '<div class="sub">' + esc(x.removedWhy) + '</div>';
        return '<tr><td><b>' + esc(x.name) + '</b></td><td>' + people + '</td><td>' + st + '</td><td class="mono">' + esc(x.code || '') + '</td><td class="r">' + acts.join(' ') + '</td></tr>';
      })
      .join('');
    return rows
      ? '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Team</th><th>Players</th><th>Status</th><th>Code</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : '<div class="empty">No teams yet. Players sign in on the public page and create or join a team.</div>';
  }

  // the bracket, live
  function planPreview(n) {
    if (n < 2) return 'A draw needs at least 2 locked teams.';
    let p = 4;
    while (p < n) p *= 2;
    const names = [];
    for (let c = p; c >= 4; c /= 2) names.push(c === 4 ? 'Final' : c === 8 ? 'Semifinal' : c === 16 ? 'Quarterfinals' : 'Round of ' + c);
    const games = p === 4 ? 1 : p / 8;
    const base = Math.floor(n / games);
    const extra = n % games;
    const sizes = extra ? base + 1 + ' or ' + base : String(base);
    return n + ' teams: ' + names.join(', then ') + '. First stage: ' + games + ' match' + (games > 1 ? 'es' : '') + ' of ' + sizes + ' teams' + (p > 4 ? ', top 4 of each move on.' : '.');
  }
  function liveHTML(t) {
    const locked = t.teams.filter((x) => x.status === 'locked' && !x.dq).length;
    if (!t.draw) {
      let what = '';
      if (t.status === 'draft') what = 'Publish the tournament to open registration.';
      else if (t.status === 'open') what = 'Registration is open. When it closes, teams with enough players are locked and the rest dropped' + (t.settings.autoDraw ? '; the draw is then made automatically.' : '; then you make the draw.');
      else if (t.status === 'closed') what = 'Registration is closed. Make the draw to set the bracket.';
      return '<div class="card"><h3>No draw yet</h3><p>' + esc(what) + '</p><p class="mono" style="color:var(--ink-2)">' + esc(planPreview(locked)) + '</p>' + (t.status === 'closed' ? '<button class="btn btn-gold" type="button" data-do="draw">Make the draw</button>' : '') + '</div>';
    }
    const d = t.draw;
    const stages = d.stages
      .map((st) => {
        const canEdit = st.status !== 'done';
        const ctl = canEdit
          ? '<div class="ctl"><label class="dim" style="font-size:13px">Start <select data-stage-mode="' + st.index + '" aria-label="How this stage starts"><option value="auto"' + (st.mode === 'auto' ? ' selected' : '') + '>by itself</option><option value="manual"' + (st.mode === 'manual' ? ' selected' : '') + '>when I start it</option></select></label>' +
            '<input type="datetime-local" data-stage-time="' + st.index + '" value="' + esc(C.toLocalInput(st.startAt)) + '" aria-label="Start time"><button class="btn btn-sm" type="button" data-do="stage-time" data-s="' + st.index + '">Set time</button>' +
            (st.status !== 'waiting' ? '<button class="btn btn-sm btn-gold" type="button" data-do="stage-now" data-s="' + st.index + '" data-name="' + esc(st.name) + '">Start in 3 min</button>' : '') +
            '</div>'
          : '';
        const matches = st.matches
          .map((m) => {
            const room = d.rooms && d.rooms[m.id];
            const teams = m.teams.length
              ? m.teams
                  .slice()
                  .sort((a, b) => (a.place || 99) - (b.place || 99))
                  .map((x) => (x.place ? C.ordinal(x.place) + ' ' : '') + '<b>' + esc(x.name) + '</b>' + (x.advanced ? ' ✓' : ''))
                  .join(', ')
              : '<span class="dim">Teams come from ' + esc(m.feeders.map((f) => (Object.values(d.stages).flatMap((s) => s.matches).find((z) => z.id === f) || {}).label || f).join(' and ')) + '</span>';
            const acts = [];
            if (room && (m.status === 'open' || m.status === 'live')) acts.push('<a class="btn btn-sm" href="/broadcast?room=' + encodeURIComponent(room) + '" target="_blank" rel="noopener">Watch</a>');
            if (['ready', 'scheduled', 'open'].includes(m.status)) acts.push('<button class="btn btn-sm" type="button" data-do="match" data-act="start-now" data-mid="' + esc(m.id) + '">Start now</button>');
            if (m.status === 'live') acts.push('<button class="btn btn-sm" type="button" data-do="match" data-act="pause" data-mid="' + esc(m.id) + '">Pause</button><button class="btn btn-sm" type="button" data-do="match" data-act="resume" data-mid="' + esc(m.id) + '">Resume</button>');
            if (['open', 'live', 'interrupted'].includes(m.status)) acts.push('<button class="btn btn-sm" type="button" data-do="match" data-act="restart" data-mid="' + esc(m.id) + '" data-label="' + esc(m.label) + '">Restart</button><button class="btn btn-sm" type="button" data-do="result" data-mid="' + esc(m.id) + '">Enter result</button>');
            const when = m.startAt && !['done', 'bye'].includes(m.status) ? '<div class="sub dim" style="font-size:12.5px">' + esc(C.fmtWhen(m.startAt)) + '</div>' : '';
            return (
              '<div class="matchrow"><div><b>' + esc(m.label) + '</b><div>' + pill(MATCH_LABEL[m.status] || m.status, MATCH_PILL[m.status]) + (m.practice ? ' ' + pill('Practice first') : '') + '</div>' + when + (room ? '<div class="mono dim" style="font-size:12.5px">Room ' + esc(room) + '</div>' : '') + '</div>' +
              '<div class="teamsline">' + teams + '</div><div class="acts">' + acts.join('') + '</div></div>'
            );
          })
          .join('');
        return '<section class="stagebox"><header><h3>' + esc(st.name) + '</h3>' + pill(st.status === 'waiting' ? 'Waiting' : st.status === 'ready' ? (st.startAt ? 'Starts ' + C.fmtWhen(st.startAt) : 'Ready: needs a start') : st.status === 'running' ? 'Running' : 'Done', st.status === 'running' ? 'gold' : st.status === 'ready' && !st.startAt ? 'warn' : '') + ctl + '</header>' + matches + '</section>';
      })
      .join('');
    const anyLive = Object.values(d.stages).some((s) => s.matches.some((m) => m.status === 'open' || m.status === 'live'));
    return (anyLive ? loadLine(S.data.load) : '') + '<p class="adm-sub">Draw made ' + esc(C.fmtDate(d.at)) + ' (seed <span class="mono">' + esc(d.seed) + '</span>). Stages run top to bottom; “by itself” stages start after the previous one plus ' + t.settings.gapMin + ' minutes.</p>' + stages;
  }
  function logHTML(t) {
    const rows = (t.log || [])
      .slice()
      .reverse()
      .map((l) => '<div><time>' + esc(C.fmtDate(l.at)) + '</time>' + esc(l.text) + '</div>')
      .join('');
    return '<div class="loglist">' + (rows || 'Nothing yet.') + '</div>';
  }

  // ----- access, accounts, system -----
  function accessHTML() {
    const list = S.data.allowlist;
    return (
      '<h1>Email access</h1><p class="adm-sub">Only these emails (and the organizer emails set on the server) can sign in. Removing an email signs that person out straight away.</p>' +
      '<form id="f-allow" class="fs" style="max-width:720px" novalidate><legend>Add emails</legend><label class="field"><span>One per line, or separated by commas or spaces</span><textarea name="emails" placeholder="student1@school.org&#10;student2@school.org"></textarea></label><button class="btn btn-gold" type="submit">Add to the list</button><p class="form-msg" id="allow-msg"></p></form>' +
      '<p class="dim" style="font-size:14px">Organizer emails: ' + (S.data.adminEmails.length ? S.data.adminEmails.map(esc).join(', ') : '<b style="color:var(--warn)">none set (ADMIN_EMAILS)</b>') + '</p>' +
      '<div class="bar"><input type="text" id="allow-filter" placeholder="Filter the list" style="max-width:320px" aria-label="Filter emails"><span class="spacer"></span><span class="dim">' + list.length + ' emails</span></div>' +
      '<div class="tbl-wrap"><table class="tbl"><tbody id="allow-rows">' +
      (list.length ? list.map((e) => '<tr data-email="' + esc(e) + '"><td class="mono">' + esc(e) + '</td><td class="r"><button class="btn btn-sm btn-ghost" type="button" data-do="unallow" data-email="' + esc(e) + '">Remove</button></td></tr>').join('') : '<tr><td class="dim">No emails yet.</td></tr>') +
      '</tbody></table></div>'
    );
  }
  function playersHTML() {
    const teamsOf = (uid) =>
      S.data.tournaments
        .flatMap((t) => t.teams.filter((x) => x.members.some((m) => m.id === uid) && x.status !== 'removed').map((x) => esc(x.name) + ' <span class="sub">(' + esc(t.name) + ')</span>'))
        .join('<br>');
    const rows = S.data.users.map((u) => '<tr><td><b>' + esc(u.name) + '</b><div class="sub">' + esc(u.email) + '</div></td><td>' + (teamsOf(u.id) || '<span class="dim">No team</span>') + '</td><td class="r sub">' + esc(C.fmtDate(u.createdAt)) + '</td><td class="r sub">' + esc(C.fmtDate(u.lastSeenAt)) + '</td></tr>').join('');
    return '<h1>Accounts</h1><p class="adm-sub">Everyone who has signed in.</p>' + (rows ? '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Player</th><th>Teams</th><th class="r">First sign-in</th><th class="r">Last seen</th></tr></thead><tbody>' + rows + '</tbody></table></div>' : '<div class="empty">Nobody has signed in yet.</div>');
  }
  function systemHTML() {
    const s = S.sys;
    if (!s) return '<h1>System and setup</h1><p class="dim">Loading…</p>';
    const item = (good, title, text) => '<li><span class="mk ' + (good ? 'y' : 'n') + '">' + (good ? '✓' : '!') + '</span><div><b>' + esc(title) + '</b><p>' + text + '</p></div></li>';
    const st = s.storage;
    return (
      '<h1>System and setup</h1><p class="adm-sub">What this server is connected to. Everything here is set in Render → your service → Environment.</p>' +
      '<ul class="checklist">' +
      item(st.backend === 'firestore', 'Database', st.backend === 'firestore' ? 'Connected to Firebase project <span class="mono">' + esc(s.firebaseProject) + '</span>. Accounts, teams and results are saved.' : st.backend === 'file' ? 'Saving to files on this computer (test setup).' : '<b>Nothing is saved:</b> accounts, teams and results disappear when the server restarts. Set <span class="mono">FIREBASE_SERVICE_ACCOUNT</span>.') +
      item(s.webConfig, 'Sign-in page', s.webConfig ? 'Firebase sign-in is set up. Players can use: ' + esc((s.signinMethods || []).map((x) => ({ google: 'Google', password: 'email and password', link: 'an emailed link' })[x]).join(', ')) + ' (change it below).' : 'Players can’t sign in yet. Set <span class="mono">FIREBASE_WEB_CONFIG</span>.') +
      item(s.adminEmails.length > 0, 'Organizer emails', s.adminEmails.length ? esc(s.adminEmails.join(', ')) : 'Set <span class="mono">ADMIN_EMAILS</span> to your email.') +
      item(true, 'Session key', s.sessionSecret ? 'Set by <span class="mono">SESSION_SECRET</span>.' : 'Made automatically and kept in the database (fine).') +
      item(!s.devLogin, 'Test sign-in', s.devLogin ? 'On: anyone can sign in as any listed email without a password. Only for testing.' : 'Off.') +
      item(!s.load || s.load.level !== 'overloaded', 'Server load', s.load && s.load.cores != null ? (s.load.quota ? 'This server gets ' + esc(s.load.quota) + ' CPU. ' : '') + 'Using ' + (s.load.sharePct != null ? s.load.sharePct + '% of it' : Math.round(s.load.cores * 100) + '% of one core') + ', answering within ' + esc(s.load.lagMs) + ' ms (' + esc(s.load.level) + '). While matches are live, “busy” or “overloaded” means players feel lag: lower “Matches at the same time” or use a bigger plan for the day.' : 'Measuring…') +
      item(!st.lastError || (st.lastErrorAt || 0) < (st.lastWriteAt || 0), 'Saving', st.lastError ? 'Last error: ' + esc(st.lastError) + ' (' + esc(C.fmtDate(st.lastErrorAt)) + ')' : 'No errors. ' + (st.pending ? st.pending + ' change(s) waiting.' : 'Everything is written.')) +
      '</ul>' +
      '<div class="bar" style="margin-top:16px"><button class="btn" type="button" data-do="store-test">Test the database</button><span class="form-msg" id="store-msg"></span></div>' +
      signinFormHTML(s.signinMethods || ['google', 'password']) +
      '<p class="dim" style="font-size:14px">Server: ' + (s.onRender ? 'Render' : 'local') + ', up ' + Math.round(s.uptimeSec / 60) + ' min, ' + s.memoryMB + ' MB memory, ' + (s.rooms == null ? 0 : s.rooms) + ' game rooms. Saved: ' + plural(st.counts.users, 'account') + ', ' + plural(st.counts.tournaments, 'tournament') + ', ' + plural(st.counts.teams, 'team') + '.</p>' +
      '<p class="dim" style="font-size:14px">On the free Render plan the server sleeps after 15 minutes without visitors and restarts on deploys: a match being played then is marked interrupted, and you restart it from “Bracket and live”. Don’t deploy during a tournament.</p>'
    );
  }

  // how busy the server is (shown while matches are on)
  const LOAD_TEXT = {
    fine: ['Server fine', 'ok'],
    busy: ['Server busy', 'warn'],
    overloaded: ['Server overloaded', 'bad']
  };
  function loadLine(l) {
    if (!l || l.cores == null) return '';
    const [label, cls] = LOAD_TEXT[l.level] || LOAD_TEXT.fine;
    const share = l.sharePct != null ? l.sharePct + '% of its CPU share (' + l.quota + ' CPU)' : Math.round(l.cores * 100) + '% of one CPU core';
    const advice = l.level === 'fine' ? '' : ' Lower “Matches at the same time” in Settings (the rest wait their turn), or use a bigger Render plan for the day.';
    return '<p class="load-line">' + pill(label, cls) + ' ' + esc(share) + ', answers within ' + esc(l.lagMs) + ' ms.' + esc(advice) + '</p>';
  }

  function signinFormHTML(on) {
    const row = (key, title, text) => '<label class="check"><input type="checkbox" name="m" value="' + key + '"' + (on.includes(key) ? ' checked' : '') + '><span><b>' + title + '</b><br>' + text + '</span></label>';
    return (
      '<form id="f-signin" class="fs" style="max-width:720px;margin-top:22px" novalidate><legend>Ways to sign in</legend>' +
      row('google', 'Google', 'Personal Google accounts work. A school account of a student under 18 can be blocked until the school’s IT approves the site.') +
      row('password', 'Email and password', 'Works with any email, school email included. A new account confirms its email before it can enter.') +
      row('link', 'Emailed sign-in link', 'Firebase’s free plan sends only 5 links a day in total. Turn this on only on the Blaze plan.') +
      '<p class="hint">Each one also has to be turned on in Firebase → Authentication → Sign-in method.</p>' +
      '<div class="bar"><button class="btn btn-gold" type="submit">Save</button><span class="form-msg" id="signin-msg"></span></div></form>'
    );
  }

  // ---------- after render: live widgets ----------
  function afterTournamentRender() {}

  // ---------- events ----------
  document.addEventListener('input', (e) => {
    if (e.target.closest('#f-settings, #f-signin')) S.dirty = true;
    if (e.target.id === 'allow-filter') {
      const q = e.target.value.trim().toLowerCase();
      $$('#allow-rows tr[data-email]').forEach((tr) => (tr.hidden = q && !tr.dataset.email.includes(q)));
    }
  });
  document.addEventListener('click', async (e) => {
    const away = e.target.closest('#side a, nav a');
    if (away && S.dirty) {
      e.preventDefault(); // unsaved settings: ask first
      if (await confirmBox('Leave without saving?', 'Your changes to the settings aren’t saved yet.', 'Leave')) {
        S.dirty = false;
        location.href = away.href;
      }
      return;
    }
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      const r = route();
      if (S.dirty && !(await confirmBox('Leave without saving?', 'Your changes to the settings aren’t saved yet.', 'Leave'))) return;
      S.dirty = false;
      location.hash = 't/' + r.id + '/' + tabBtn.dataset.tab;
      return;
    }
    if (e.target.closest('[data-close]')) {
      const d = e.target.closest('dialog');
      if (d) d.close();
      return;
    }
    const b = e.target.closest('[data-do]');
    if (!b) return;
    const r = route();
    const t = r.page === 't' ? tour(r.id) : null;
    const what = b.dataset.do;
    if (what === 'status' && t) {
      const act = b.dataset.act;
      const texts = {
        publish: ['Publish ' + t.name + '?', 'Players can see it and register' + (t.settings.regOpensAt ? ' from ' + C.fmtWhen(t.settings.regOpensAt) : ' straight away') + '.', 'Publish'],
        close: ['Close registration now?', 'Teams with enough players are locked; teams still short of players are dropped.' + (t.settings.autoDraw ? ' The draw is made right after.' : ''), 'Close registration'],
        reopen: ['Reopen registration?', 'Teams can form and lock again.', 'Reopen'],
        unpublish: ['Back to draft?', 'Players won’t see it until you publish again.', 'Back to draft'],
        cancel: ['Cancel ' + t.name + '?', 'Every open match room closes. This can’t be undone.', 'Cancel tournament'],
        delete: ['Delete ' + t.name + '?', 'The tournament, its teams and results are removed for good.', 'Delete']
      }[act];
      if (texts && !(await confirmBox(texts[0], texts[1], texts[2]))) return;
      const res = await doCall('/admin/tournaments/' + t.id + '/status', { action: act }, act === 'close' && t.settings.autoDraw ? 'Registration closed and the draw is made.' : 'Done.');
      if (res.ok && act === 'delete') location.hash = '';
      return;
    }
    if (what === 'draw' && t) {
      if (t.draw && !(await confirmBox('Make a new draw?', 'Every team is placed again at random.', 'Redraw'))) return;
      await doCall('/admin/tournaments/' + t.id + '/draw', {}, 'Draw made.');
      return;
    }
    if (what === 'stage-time' && t) {
      const s = Number(b.dataset.s);
      const mode = $('[data-stage-mode="' + s + '"]').value;
      const at = C.fromLocalInput($('[data-stage-time="' + s + '"]').value);
      await doCall('/admin/tournaments/' + t.id + '/stages/' + s, { mode, startAt: at }, at ? 'Start time set.' : 'Saved: no start time.');
      return;
    }
    if (what === 'stage-now' && t) {
      if (!(await confirmBox('Start the ' + b.dataset.name + '?', 'Its lobbies open now and the matches start in 3 minutes.', 'Start'))) return;
      await doCall('/admin/tournaments/' + t.id + '/stages/' + b.dataset.s, { startInMin: 3 }, 'Lobbies open; starting in 3 minutes.');
      return;
    }
    if (what === 'match' && t) {
      const act = b.dataset.act;
      if (act === 'restart' && !(await confirmBox('Restart ' + b.dataset.label + '?', 'The current game is thrown away. A new lobby opens, and the match starts again in 3 minutes.', 'Restart'))) return;
      await doCall('/admin/tournaments/' + t.id + '/matches/' + b.dataset.mid + '/' + act, act === 'restart' ? { inMin: 3 } : {}, { 'start-now': 'Starting.', pause: 'Paused.', resume: 'Resumed.', restart: 'Restarting.' }[act]);
      return;
    }
    if (what === 'result' && t) return openResult(t, b.dataset.mid);
    if (what === 'team' && t) {
      const act = b.dataset.act;
      if ((act === 'remove' || act === 'disqualify') && !(await confirmBox((act === 'remove' ? 'Remove ' : 'Disqualify ') + b.dataset.name + '?', act === 'remove' ? 'The team is taken out of registration.' : 'The team can’t move on: it is placed last in any match it plays.', act === 'remove' ? 'Remove' : 'Disqualify'))) return;
      await doCall('/admin/teams/' + b.dataset.id + '/' + act, {}, 'Done.');
      return;
    }
    if (what === 'add-prize') {
      const rows = $('#prize-rows');
      const used = $$('[name=prizePlace]', rows).map((s) => Number(s.value));
      const next = [1, 2, 3, 4].find((k) => !used.includes(k)) || 4;
      rows.insertAdjacentHTML('beforeend', prizeRow({ place: next, text: '' }));
      S.dirty = true;
      return;
    }
    if (what === 'del-prize') {
      b.closest('.prize-row').remove();
      S.dirty = true;
      return;
    }
    if (what === 'unallow') {
      if (!(await confirmBox('Remove ' + b.dataset.email + '?', 'They are signed out and can’t sign in again unless you add them back. Their team stays.', 'Remove'))) return;
      await doCall('/admin/allowlist', { remove: [b.dataset.email] }, 'Removed.');
      return;
    }
    if (what === 'store-test') {
      $('#store-msg').textContent = 'Testing…';
      const res = await C.api.post('/admin/store-test');
      $('#store-msg').textContent = res.ok ? res.note || 'The database works: written, read back and deleted.' : 'Failed: ' + (res.detail || res.message);
      $('#store-msg').className = 'form-msg ' + (res.ok ? 'good' : 'bad');
    }
  });
  document.addEventListener('submit', async (e) => {
    const f = e.target;
    if (f.id === 'f-new') {
      e.preventDefault();
      const res = await C.api.post('/admin/tournaments', { name: f.elements.name.value, tagline: f.elements.tagline.value });
      if (!res.ok) {
        $('#new-msg').textContent = res.message;
        $('#new-msg').className = 'form-msg bad';
        return;
      }
      await load();
      location.hash = 't/' + res.tournament.id + '/settings';
      return;
    }
    if (f.id === 'f-settings') {
      e.preventDefault();
      const body = readSettings(f);
      const s = body.settings;
      const msg = $('#set-msg');
      if (s.regOpensAt && s.regClosesAt && s.regClosesAt <= s.regOpensAt) {
        msg.textContent = 'Registration must close after it opens.';
        msg.className = 'form-msg bad';
        return;
      }
      if (s.minTeamSize !== undefined && s.maxTeamSize < s.minTeamSize) {
        msg.textContent = 'Most players a team can’t be fewer than the fewest.';
        msg.className = 'form-msg bad';
        return;
      }
      const res = await C.api.post('/admin/tournaments/' + f.dataset.tid, body);
      if (!res.ok) {
        msg.textContent = res.message;
        msg.className = 'form-msg bad';
        return;
      }
      S.dirty = false;
      await load();
      render(true);
      C.toast('Settings saved.', 'good');
      return;
    }
    if (f.id === 'f-signin') {
      e.preventDefault();
      const methods = $$('[name=m]', f).filter((x) => x.checked).map((x) => x.value);
      const res = await C.api.post('/admin/signin', { methods });
      if (!res.ok) {
        $('#signin-msg').textContent = res.message;
        $('#signin-msg').className = 'form-msg bad';
        return;
      }
      S.dirty = false;
      C.toast('Saved: ' + res.methods.length + ' way' + (res.methods.length === 1 ? '' : 's') + ' to sign in.', 'good');
      await loadSystem();
      return;
    }
    if (f.id === 'f-allow') {
      e.preventDefault();
      const res = await C.api.post('/admin/allowlist', { add: f.elements.emails.value });
      const msg = $('#allow-msg');
      if (!res.ok) {
        msg.textContent = res.message;
        msg.className = 'form-msg bad';
        return;
      }
      await load();
      render(true);
      const m2 = $('#allow-msg');
      m2.textContent = 'Saved. ' + res.allowlist.length + ' emails on the list.' + (res.rejected.length ? ' Not emails, skipped: ' + res.rejected.join(', ') : '');
      m2.className = 'form-msg ' + (res.rejected.length ? 'bad' : 'good');
    }
  });

  // the result dialog: reorder teams with up/down
  function openResult(t, mid) {
    const m = t.draw.stages.flatMap((s) => s.matches).find((x) => x.id === mid);
    if (!m) return;
    let order = m.teams.map((x) => ({ id: x.id, name: x.name }));
    const list = $('#rs-list');
    const draw = () => {
      list.innerHTML = order
        .map((x, i) => '<li><span class="pl">' + C.ordinal(i + 1) + '</span><span class="nm">' + esc(x.name) + '</span><button class="btn btn-sm btn-ghost" type="button" data-mv="-1" data-i="' + i + '" aria-label="Move up"' + (i === 0 ? ' disabled' : '') + '>Up</button><button class="btn btn-sm btn-ghost" type="button" data-mv="1" data-i="' + i + '" aria-label="Move down"' + (i === order.length - 1 ? ' disabled' : '') + '>Down</button></li>')
        .join('');
    };
    list.onclick = (e) => {
      const b = e.target.closest('[data-mv]');
      if (!b) return;
      const i = Number(b.dataset.i);
      const j = i + Number(b.dataset.mv);
      [order[i], order[j]] = [order[j], order[i]];
      draw();
    };
    draw();
    $('#rs-title').textContent = 'Result of ' + m.label;
    $('#rs-ok').onclick = async () => {
      $('#dlg-result').close();
      await doCall('/admin/tournaments/' + t.id + '/matches/' + mid + '/result', { order: order.map((x) => x.id) }, 'Result saved.');
    };
    $('#dlg-result').showModal();
  }

  // ---------- start ----------
  function gate(html) {
    $('#adm').hidden = true;
    const g = $('#gate');
    g.hidden = false;
    g.innerHTML = html;
  }
  (async function boot() {
    const me = await C.api.get('/me');
    if (!me.ok) return gate('<div class="empty">' + esc(me.message || 'The server isn’t answering.') + '</div>');
    if (!me.user) return gate('<h1 class="hero-name" style="font-size:54px">Organizer</h1><p class="hero-tag">Sign in on MSX Cup with an organizer email, then come back here.</p><a class="btn btn-gold" href="/cup/#/">Go to MSX Cup to sign in</a>');
    S.me = me;
    C.setHTML($('#nav-user'), '<span class="dim" style="font-size:14px">' + esc(me.user.email) + '</span>');
    if (!me.isAdmin) return gate('<h1 class="hero-name" style="font-size:54px">Organizer only</h1><p class="hero-tag">This page is for the organizer. Your account (' + esc(me.user.email) + ') isn’t an organizer email.</p><a class="btn" href="/cup/#/">Back to MSX Cup</a>');
    $('#gate').hidden = true;
    $('#adm').hidden = false;
    await load();
    render(true);
    if (route().page === 'system') loadSystem();
    setInterval(async () => {
      if (document.hidden) return;
      await load();
      render();
      if (route().page === 'system') loadSystem();
    }, 4000);
  })();
})();
