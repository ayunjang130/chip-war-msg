(function () {
  // MSX player screen (v14).
  // A team has one captain (the creator: confirms every decision), one
  // investor (from round 2: buys stakes in companies ahead), and everyone
  // proposes. Each phase shows only its own decision, next to the graphs
  // and the team chat.
  // Team colors deliberately avoid red/blue (reserved for price direction).
  const TEAM_COLORS = ['#e6dfcf', '#5fa8b3', '#c8a45c', '#b98bc4', '#8fb36e', '#9a8fd6', '#d39a62', '#8b9bb4'];
  // Your seat lives in THIS tab (sessionStorage): a refresh or a dropped
  // connection puts you straight back. Closing the tab ends it; the join
  // screen then offers "Rejoin" from RECENT_KEY instead of doing it silently.
  const SESSION_KEY = 'msx_seat';
  const RECENT_KEY = 'msx_recent_seat';
  const OLD_SESSION_KEY = 'chipwar_session'; // v14 kept the seat here (shared by every tab)
  const CONTRIB_COLORS = { ideas: '#c8a45c', decisions: '#4e9f80', investing: '#9a8fd6', communication: '#5fa8b3' };
  const E = window.MSXEngine; // the server's own engine, shared with the browser

  const socket = io();
  // MSX Cup: /?match=<id> opens a tournament match with the signed-in
  // account (no room code; the seat is made when the match lobby opens).
  const CUP_MATCH = (function () {
    const m = /[?&]match=([A-Za-z0-9_-]{1,40})/.exec(location.search);
    return m ? m[1] : null;
  })();
  let cupInfo = null; // the tournament match this page is in
  let cupRetry = null;
  // Test hook only (?debug=1): lets the browser tests cut the connection.
  if (/[?&]debug=1\b/.test(location.search)) window.__msx = { socket };

  let myRoomCode = null;
  let myTeamId = null;
  let myMemberId = null;
  let myMemberName = null;
  let myPid = null; // public seat id: picks my entry out of the team's shared state
  let seatLive = false; // attached on the current connection
  let seatMoved = false; // another tab/device took this seat: don't grab it back on reconnect
  let teamRows = {}; // latest row per company (state messages carry only changed rows)
  let selectedJoinTeamId = null;
  let lastState = null;
  let lastLobby = null;
  let lastTimeLeft = null;
  let lastHistory = [];
  let chartSeries = {};
  let chartStartTime = null;
  let lastTeamsSnapshot = null;
  let confirmCallback = null;
  let activeChannel = 'team';
  // Position, from the server (per socket).
  let amCaptain = false;
  let amInvestor = false;
  let myPosition = null;
  let sealedNow = false;
  let openContribRows = new Set();

  // ---------- helpers ----------
  const $ = (id) => document.getElementById(id);
  function injectIcons(root) {
    (root || document).querySelectorAll('[data-icon]').forEach((el) => {
      if (window.Icons && Icons[el.dataset.icon] != null) el.innerHTML = Icons[el.dataset.icon];
    });
  }
  const CATEGORY_ICON = { CAPACITY: 'layers', COST: 'dollar', DEMAND: 'package', PRIORITY: 'target', MARKET: 'trending' };
  const CATEGORY_LABEL = { CAPACITY: 'Production', COST: 'Costs', DEMAND: 'Demand', PRIORITY: "Apple's priorities", MARKET: 'Market' };
  const ACTION_ICON = { lock: 'lock', tech_up: 'cpu', capacity_up: 'layers', stake: 'dollar', interest: 'alertTriangle', sealed: 'lock', investing: 'dollar' };
  function money(n) {
    n = Math.round(Number(n) || 0);
    return n < 0 ? '-$' + Math.abs(n).toLocaleString('en-US') : '$' + n.toLocaleString('en-US');
  }
  // Compact money for tight cells: $950, $12.4k, $1.2M.
  function kmoney(n) {
    const v = Number(n) || 0;
    const a = Math.abs(v);
    const sign = v < 0 ? '-' : '';
    if (a >= 1e6) return sign + '$' + (a / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
    if (a >= 1e4) return sign + '$' + (a / 1e3).toFixed(a >= 1e5 ? 0 : 1) + 'k';
    return sign + '$' + Math.round(a).toLocaleString('en-US');
  }
  function money2(n) {
    const v = Number(n) || 0;
    return (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }
  function colorFor(key) {
    let h = 0;
    key = String(key || '');
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
    return TEAM_COLORS[Math.abs(h) % TEAM_COLORS.length];
  }
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function symbolFor(name) {
    const clean = String(name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return (clean.slice(0, 4) || 'TEAM').padEnd(3, 'X');
  }
  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/);
    return (parts[0][0] + (parts[1] ? parts[1][0] : parts[0][1] || '')).toUpperCase();
  }
  // A whole number typed by a player: digits only (commas, spaces and $ are
  // ignored). Returns null for anything else, so junk never gets sent.
  function readWhole(str) {
    const s = String(str == null ? '' : str).replace(/[$,\s]/g, '');
    if (!/^\d{1,12}$/.test(s)) return null;
    return Number(s);
  }
  // Keep a text box to digits as the player types (and cap its length).
  function digitsOnly(input, maxLen) {
    input.addEventListener('input', () => {
      const clean = input.value.replace(/[^\d]/g, '').slice(0, maxLen || 6);
      if (clean !== input.value) input.value = clean;
    });
  }
  const meOf = (st) => (st && st.teams ? st.teams.find((t) => t.teamId === myTeamId) : null);

  const wafer = window.WaferMap ? WaferMap($('wafer')) : null;
  function activateScreen(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    $(id).classList.add('active');
    document.body.dataset.screen = id;
    const inSession = id !== 'screen-join' && id !== 'screen-blocked';
    $('session-bar').style.display = inSession && myTeamId ? '' : 'none';
    if (wafer) (id === 'screen-join' ? wafer.start() : wafer.stop());
    window.scrollTo(0, 0);
  }
  // The sticky bar's height and the sticky deck's bottom edge: the deck
  // sits right under the bar, the right column right under the deck.
  (function () {
    const deck = document.querySelector('.deck-top');
    const bar = $('session-bar');
    if (!deck || !bar) return;
    const set = () => {
      const h = bar.offsetHeight || 63;
      document.documentElement.style.setProperty('--bar-h', h + 'px');
      document.documentElement.style.setProperty('--deck-bottom', h + deck.offsetHeight + 'px');
    };
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(set);
      ro.observe(deck);
      ro.observe(bar);
    }
    set();
  })();
  // ---------- small helpers ----------
  // Replace an element's HTML only when it actually changed: rebuilding
  // buttons on every update swallowed taps that landed mid-rebuild.
  function setHTML(el, html) {
    if (!el) return false;
    if (el.__html === html) return false;
    el.__html = html;
    el.innerHTML = html;
    return true;
  }
  function readJSON(store, key) {
    try {
      return JSON.parse(store.getItem(key) || 'null');
    } catch (e) {
      return null;
    }
  }
  function writeJSON(store, key, value) {
    try {
      store.setItem(key, JSON.stringify(value));
    } catch (e) {}
  }
  function dropKey(store, key) {
    try {
      store.removeItem(key);
    } catch (e) {}
  }
  // Start again from a clean page (every screen, chart and chat reset).
  function restart() {
    location.replace(location.pathname + (CUP_MATCH ? '?match=' + CUP_MATCH : ''));
  }
  // ---------- MSX Cup matches ----------
  function cupHome() {
    return '/cup/' + (cupInfo && cupInfo.tournamentId ? '#/t/' + cupInfo.tournamentId : '');
  }
  function fmtClock(ms) {
    try {
      return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '';
    }
  }
  function showCupGate(title, text, canRetry) {
    $('cup-gate-title').textContent = title;
    $('cup-gate-text').textContent = text;
    $('btn-cup-retry').hidden = !canRetry;
    $('btn-cup-home').href = cupHome();
    activateScreen('screen-cup');
  }
  const CUP_ERRORS = {
    SIGN_IN: ['Sign in first', 'Open MSX Cup and sign in with the email the organizer added. Then open your match again from there.'],
    NOT_IN_MATCH: ['This isn\u2019t your match', 'Your team doesn\u2019t play in this match. Your MSX Cup page shows your next match.'],
    MATCH_OVER: ['This match has finished', 'The results and your next match are on MSX Cup.'],
    NO_MATCH: ['Match not found', 'This link doesn\u2019t point to a match. Open your match from MSX Cup.'],
    TEAM_FULL: ['Your team is full', 'Every seat in your team is taken. Ask the organizer for help.']
  };
  function cupJoin() {
    if (!CUP_MATCH || myRoomCode || !socket.connected) return;
    clearTimeout(cupRetry);
    socket.emit('CUP_JOIN', { matchId: CUP_MATCH }, (res) => {
      if (myRoomCode) return;
      if (res && res.ok) {
        cupInfo = res.cup || null;
        adoptJoin(res);
        routeScreen(res.phase === 'round_active' ? 'round_active' : res.phase);
        return;
      }
      const e = (res && res.error) || 'FAILED';
      if (e === 'NOT_OPEN') {
        const when = res.startAt ? ' The match starts at ' + fmtClock(res.startAt) + '; its lobby opens a few minutes before.' : ' The organizer hasn\u2019t started this stage yet.';
        showCupGate('The lobby isn\u2019t open yet', 'This page checks again by itself.' + when, true);
        cupRetry = setTimeout(cupJoin, 15000);
        return;
      }
      const m = CUP_ERRORS[e] || ['Couldn\u2019t open the match', 'Try again in a moment, or open it again from MSX Cup.'];
      showCupGate(m[0], m[1], e !== 'SIGN_IN' && e !== 'NO_MATCH');
    });
  }
  $('btn-cup-retry').addEventListener('click', () => {
    showCupGate('Opening your match\u2026', 'Finding your seat.', false);
    cupJoin();
  });
  // A tournament room that closed (the organizer restarted the match):
  // the new lobby opens shortly, so keep trying.
  function cupRoomGone(reason) {
    forgetSession();
    setOffline(false);
    showCupGate('This match was reset', (reason || 'The organizer reset this match.') + ' This page rejoins by itself when the new lobby opens.', true);
    cupRetry = setTimeout(cupJoin, 8000);
  }
  function setOffline(on, text) {
    document.body.classList.toggle('is-offline', !!on);
    $('conn-banner').hidden = !on;
    if (text) $('conn-text').textContent = text;
  }
  // Game actions go through here: while the page is reconnecting they are
  // refused with a clear message instead of failing as "not on this team".
  function act(ev, data, cb) {
    if (!socket.connected || !seatLive) {
      const msg = 'Reconnecting… try again in a moment.';
      if (cb) cb({ ok: false, error: msg });
      else appendNotice(msg, 'bad');
      return false;
    }
    socket.emit(ev, Object.assign({ roomCode: myRoomCode, teamId: myTeamId }, data || {}), cb || undefined);
    return true;
  }

  function setPhaseClasses(phase) {
    document.body.classList.toggle('in-round', phase === 'round_active' || phase === 'round_results' || phase === 'game_over');
    document.body.classList.toggle('is-live', phase === 'round_active');
    if (phase !== 'round_active' && phase !== 'round_results') applyStage('');
  }
  // A new phase moves its panels to the top; on wide screens they glide
  // there from where they were, so the move is easy to follow.
  function applyStage(stage) {
    const val = stage || '';
    if (document.body.dataset.stage === val) return;
    const grid = document.querySelector('.console-grid');
    const glide = !!grid && $('screen-game').classList.contains('active') && window.innerWidth > 860 && !(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
    const panels = glide ? Array.from(grid.children).filter((el) => el.classList.contains('pnl') && !el.hidden && el.offsetParent) : [];
    const before = panels.map((el) => el.getBoundingClientRect());
    document.body.dataset.stage = val;
    if (!glide) return;
    panels.forEach((el, i) => {
      const a = before[i];
      const b = el.getBoundingClientRect();
      const dx = a.left - b.left;
      const dy = a.top - b.top;
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      el.style.transition = 'none';
      el.style.transform = 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px)';
      el.getBoundingClientRect();
      requestAnimationFrame(() => {
        el.style.transition = 'transform .5s cubic-bezier(.2,.7,.2,1), opacity .35s ease, filter .35s ease, box-shadow .35s ease, border-color .35s ease';
        el.style.transform = '';
        setTimeout(() => (el.style.transition = ''), 560);
      });
    });
  }
  function routeScreen(phase) {
    if (!myTeamId) return;
    const map = { lobby: 'screen-lobby', draft: 'screen-draft', round_active: 'screen-game', round_results: 'screen-game', game_over: 'screen-gameover' };
    const target = map[phase];
    if (!target) return;
    setPhaseClasses(phase);
    placeChat(target);
    if (!$(target).classList.contains('active')) activateScreen(target);
  }
  // One team chat that follows you: lobby, strategy draft, every phase.
  function placeChat(screenId) {
    const panel = $('panel-comms');
    const home = { 'screen-lobby': $('lobby-chat-slot'), 'screen-draft': $('draft-chat-slot'), 'screen-game': $('side-chat') }[screenId];
    if (!panel || !home || panel.parentElement === home) return;
    home.appendChild(panel);
    const log = panel.querySelector('.chat-log:not([style*="none"])');
    if (log) log.scrollTop = log.scrollHeight;
  }
  function forgetSession() {
    dropKey(sessionStorage, SESSION_KEY);
    dropKey(localStorage, RECENT_KEY);
    dropKey(localStorage, OLD_SESSION_KEY);
    myRoomCode = null;
    myTeamId = null;
    myMemberId = null;
    myMemberName = null;
    myPid = null;
    seatLive = false;
    lastState = null;
  }
  function saveSession(teamName) {
    const seat = { roomCode: myRoomCode, teamId: myTeamId, memberId: myMemberId, pid: myPid, memberName: myMemberName, teamName: teamName || null, at: Date.now(), cupMatch: CUP_MATCH || null, cup: cupInfo };
    writeJSON(sessionStorage, SESSION_KEY, seat);
    writeJSON(localStorage, RECENT_KEY, seat);
  }
  function adoptJoin(res) {
    if (myRoomCode && res.roomCode !== myRoomCode) teamRows = {};
    myRoomCode = res.roomCode;
    myTeamId = res.teamId;
    myMemberId = res.memberId;
    myPid = res.pid || myPid;
    myMemberName = res.memberName || myMemberName;
    seatLive = true;
    seatMoved = false;
    setOffline(false);
    $('rejoin-card').hidden = true;
    $('bar-room').textContent = myRoomCode;
    saveSession(res.teamName);
  }
  // (Re)attach this page to its seat: on load, and after every reconnect.
  function attachSeat() {
    if (!myRoomCode || !myTeamId || !myMemberId || seatMoved) return;
    const code = myRoomCode;
    socket.emit('JOIN_ROOM', { roomCode: myRoomCode, teamId: myTeamId, memberId: myMemberId }, (res) => {
      if (code !== myRoomCode) return; // left meanwhile
      if (res && res.ok) {
        if (res.cup) cupInfo = res.cup;
        return adoptJoin(res);
      }
      const err = res && res.error;
      if (CUP_MATCH && (err === 'ROOM_NOT_FOUND' || err === 'SEAT_GONE' || err === 'TEAM_GONE')) {
        // the match room was replaced (restart): get the new seat
        forgetSession();
        setOffline(false);
        return cupJoin();
      }
      if (err === 'ROOM_NOT_FOUND') endSession('This game has ended', 'The room is no longer running: the host closed it, or the server restarted. Join again with the room code on the host\u2019s screen.');
      else if (err === 'SEAT_GONE' || err === 'TEAM_GONE') endSession('Your seat was released', 'You were away for a while, so your seat was given up. Join again with the room code.');
    });
  }
  function endSession(title, message) {
    forgetSession();
    setOffline(false);
    showConfirm(title, message, 'OK', restart, { noCancel: true, neutral: true });
  }

  // ---------- confirm/notice modal ----------
  function showConfirm(title, message, confirmLabel, onConfirm, opts) {
    opts = opts || {};
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok-btn').textContent = confirmLabel || 'Confirm';
    $('confirm-ok-btn').className = 'btn ' + (opts.neutral ? 'btn-primary' : 'btn-danger');
    $('confirm-cancel-btn').style.display = opts.noCancel ? 'none' : '';
    $('confirm-cancel-btn').textContent = opts.cancelLabel || 'Cancel';
    cancelCallback = opts.onCancel || null;
    $('confirm-box').classList.toggle('neutral', !!opts.neutral);
    confirmCallback = onConfirm || null;
    $('confirm-modal').classList.add('active');
    setTimeout(() => $('confirm-ok-btn').focus(), 30);
  }
  let cancelCallback = null;
  function closeConfirm() {
    $('confirm-modal').classList.remove('active');
    confirmCallback = null;
    cancelCallback = null;
  }
  $('confirm-cancel-btn').addEventListener('click', () => {
    const cb = cancelCallback;
    closeConfirm();
    if (cb) cb();
  });
  $('confirm-ok-btn').addEventListener('click', () => {
    const cb = confirmCallback;
    closeConfirm();
    if (cb) cb();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('confirm-modal').classList.contains('active') && $('confirm-cancel-btn').style.display !== 'none') $('confirm-cancel-btn').click();
  });

  // ---------- join flow ----------
  const STEP_OF = { roomcode: 1, choice: 2, create: 3, join: 3 };
  function showStep(name) {
    ['roomcode', 'choice', 'create', 'join'].forEach((s) => $('step-' + s).classList.toggle('active', s === name));
    const n = STEP_OF[name];
    document.querySelectorAll('#join-steps li').forEach((li) => {
      const k = Number(li.dataset.step);
      li.classList.toggle('done', k < n);
      li.classList.toggle('now', k === n);
    });
    const focusId = { roomcode: 'in-roomcode', create: 'in-teamname', join: 'in-membername' }[name];
    if (focusId) setTimeout(() => $(focusId).focus(), 40);
  }
  document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => showStep(b.dataset.back)));

  $('btn-find-room').addEventListener('click', () => doLookup());
  $('in-roomcode').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doLookup();
  });
  $('in-roomcode').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });

  let lastLookupTeams = [];
  function doLookup() {
    const code = $('in-roomcode').value.trim().toUpperCase();
    const err = $('lookup-error');
    err.textContent = '';
    if (code.length !== 5) return (err.textContent = 'Room codes are 5 characters.');
    // (sent as soon as the connection is up; a sleeping server can take a moment)
    if (!socket.connected) err.textContent = 'Connecting to the game server…';
    socket.emit('LOOKUP_ROOM', { roomCode: code }, (res) => {
      err.textContent = '';
      if (!res || !res.ok) return (err.textContent = 'No room with that code. Check it with your host.');
      renderChoiceStep(res.teams, res.phase);
    });
  }

  function renderChoiceStep(teams, phase) {
    lastLookupTeams = teams;
    $('choice-roomcode').textContent = $('in-roomcode').value.trim().toUpperCase();
    const openTeams = teams.filter((t) => t.memberCount < t.maxMembers);
    const blocked = phase !== 'lobby';
    $('choice-create').disabled = blocked;
    $('choice-create-note').textContent = blocked ? 'The match has started, so no new teams' : 'You name the company and take the first seat';
    $('choice-join').disabled = openTeams.length === 0;
    $('choice-join-note').textContent =
      openTeams.length === 0 ? (teams.length ? 'Every team is full' : 'No teams yet') : openTeams.length + ' team' + (openTeams.length === 1 ? ' has' : 's have') + ' an open seat';
    showStep('choice');
  }

  $('choice-create').addEventListener('click', () => {
    if ($('choice-create').disabled) return;
    $('join-error').textContent = '';
    showStep('create');
  });
  $('choice-join').addEventListener('click', () => {
    if ($('choice-join').disabled) return;
    renderTeamSelectList(lastLookupTeams);
    showStep('join');
  });

  function renderTeamSelectList(teams) {
    selectedJoinTeamId = null;
    $('btn-join-existing').disabled = true;
    $('join-existing-error').textContent = '';
    const list = $('existing-teams-list');
    list.innerHTML = '';
    teams.forEach((t) => {
      const full = t.memberCount >= t.maxMembers;
      const card = document.createElement('div');
      card.className = 'team-select-card' + (full ? ' full' : '');
      card.tabIndex = full ? -1 : 0;
      card.setAttribute('role', 'button');
      let seats = '';
      for (let i = 0; i < t.maxMembers; i++) seats += '<i class="' + (i < t.memberCount ? 'on' : '') + '"></i>';
      card.innerHTML =
        '<span class="dot" style="background:' + colorFor(t.teamId) + '"></span>' +
        '<div style="min-width:0;"><div class="nm">' + escapeHtml(t.teamName) + '</div><div class="who">' + (t.memberNames && t.memberNames.length ? escapeHtml(t.memberNames.join(', ')) : 'No one yet') + (full ? ' · full' : '') + '</div></div>' +
        '<span class="seat-meter" title="' + t.memberCount + ' of ' + t.maxMembers + ' seats taken">' + seats + '</span>';
      if (!full) {
        const pick = () => {
          list.querySelectorAll('.team-select-card').forEach((c) => c.classList.remove('selected'));
          card.classList.add('selected');
          selectedJoinTeamId = t.teamId;
          $('btn-join-existing').disabled = false;
        };
        card.addEventListener('click', pick);
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            pick();
          }
        });
      }
      list.appendChild(card);
    });
  }

  function doCreate() {
    const roomCode = $('choice-roomcode').textContent.trim();
    const teamName = $('in-teamname').value.trim();
    const memberName = $('in-creatorname').value.trim();
    const err = $('join-error');
    err.textContent = '';
    if (!teamName) return (err.textContent = 'Give your team a name.'), $('in-teamname').focus();
    if (!memberName) return (err.textContent = 'Add your own name so teammates know who did what.'), $('in-creatorname').focus();
    const btn = $('btn-join');
    if (btn.disabled) return; // Enter pressed twice
    btn.disabled = true;
    btn.textContent = 'Creating…';
    socket.emit('JOIN_ROOM', { roomCode, teamName, memberName }, (res) => {
      btn.disabled = false;
      btn.textContent = 'Create team';
      if (!res || !res.ok) {
        if (res && res.error === 'GAME_IN_PROGRESS') return activateScreen('screen-blocked');
        err.textContent = res && res.error === 'ROOM_FULL' ? 'This room already has the maximum number of teams.' : "That room isn't running any more. Check the code with your host.";
        return;
      }
      adoptJoin(res);
    });
  }
  $('btn-join').addEventListener('click', doCreate);
  ['in-teamname', 'in-creatorname'].forEach((id) =>
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doCreate();
    })
  );

  function doJoinExisting() {
    if (!selectedJoinTeamId) return;
    const roomCode = $('choice-roomcode').textContent.trim();
    const memberName = $('in-membername').value.trim();
    const err = $('join-existing-error');
    err.textContent = '';
    if (!memberName) return (err.textContent = 'Add your name so teammates know who did what.'), $('in-membername').focus();
    const btn = $('btn-join-existing');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = 'Joining…';
    socket.emit('JOIN_ROOM', { roomCode, teamId: selectedJoinTeamId, memberName }, (res) => {
      btn.disabled = false;
      btn.textContent = 'Join team';
      if (!res || !res.ok) {
        const e = res && res.error;
        err.textContent = e === 'TEAM_FULL' ? 'That team just filled up. Pick another.' : e === 'TEAM_GONE' ? 'That team left the room. Pick another.' : e === 'ROOM_NOT_FOUND' ? "That room isn't running any more." : "Couldn't join. Try again.";
        return;
      }
      adoptJoin(res);
    });
  }
  $('btn-join-existing').addEventListener('click', doJoinExisting);
  $('in-membername').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doJoinExisting();
  });

  // On load: this tab's own seat comes back by itself. A seat from an
  // earlier tab is only offered (it may not even be you on this device).
  let rejoinSeat = null;
  function restoreSession() {
    const seat = readJSON(sessionStorage, SESSION_KEY);
    if (CUP_MATCH) {
      // a tournament match: this tab's seat for it, or a fresh one from the account
      if (seat && seat.cupMatch === CUP_MATCH && seat.roomCode && seat.teamId && seat.memberId) {
        myRoomCode = seat.roomCode;
        myTeamId = seat.teamId;
        myMemberId = seat.memberId;
        myPid = seat.pid || null;
        myMemberName = seat.memberName || null;
        cupInfo = seat.cup || null;
        setOffline(true, 'Rejoining your match\u2026');
        if (socket.connected) attachSeat();
        return;
      }
      dropKey(sessionStorage, SESSION_KEY);
      showCupGate('Opening your match\u2026', 'Finding your seat.', false);
      if (socket.connected) cupJoin();
      return;
    }
    if (seat && seat.roomCode && seat.teamId && seat.memberId) {
      myRoomCode = seat.roomCode;
      myTeamId = seat.teamId;
      myMemberId = seat.memberId;
      myPid = seat.pid || null;
      myMemberName = seat.memberName || null;
      setOffline(true, 'Rejoining your game…');
      if (socket.connected) attachSeat();
      return;
    }
    const recent = readJSON(localStorage, RECENT_KEY) || readJSON(localStorage, OLD_SESSION_KEY);
    dropKey(localStorage, OLD_SESSION_KEY);
    if (!recent || !recent.roomCode || !recent.teamId || !recent.memberId || (recent.at && Date.now() - recent.at > 12 * 3600 * 1000)) {
      dropKey(localStorage, RECENT_KEY);
      return;
    }
    rejoinSeat = recent;
    $('rejoin-team').textContent = recent.teamName || 'your team';
    $('rejoin-name').textContent = recent.memberName || 'you';
    $('rejoin-code').textContent = recent.roomCode;
    $('rejoin-card').hidden = false;
  }
  $('btn-rejoin').addEventListener('click', () => {
    const seat = rejoinSeat;
    if (!seat) return;
    const btn = $('btn-rejoin');
    if (btn.disabled) return;
    btn.disabled = true;
    $('rejoin-error').textContent = '';
    socket.emit('JOIN_ROOM', { roomCode: seat.roomCode, teamId: seat.teamId, memberId: seat.memberId }, (res) => {
      btn.disabled = false;
      if (res && res.ok) {
        myMemberName = seat.memberName || null;
        return adoptJoin(res);
      }
      dropKey(localStorage, RECENT_KEY);
      rejoinSeat = null;
      $('rejoin-error').textContent = res && (res.error === 'SEAT_GONE' || res.error === 'TEAM_GONE') ? 'That seat was released. Join again with the room code.' : 'That game has ended. Join a new one with the room code.';
      setTimeout(() => ($('rejoin-card').hidden = true), 3500);
    });
  });
  $('btn-rejoin-forget').addEventListener('click', () => {
    dropKey(localStorage, RECENT_KEY);
    rejoinSeat = null;
    $('rejoin-card').hidden = true;
    $('in-roomcode').focus();
  });

  $('btn-exit-blocked').addEventListener('click', () => {
    $('in-roomcode').value = '';
    showStep('roomcode');
    activateScreen('screen-join');
  });

  function backToJoin() {
    forgetSession();
    restart();
  }
  function leaveRoom() {
    if (cupInfo) {
      return showConfirm('Back to MSX Cup?', 'Your seat in this match stays yours: open the match again from MSX Cup to come back.', 'Back to MSX Cup', () => (location.href = cupHome()), { neutral: true });
    }
    showConfirm('Leave this game?', "You'll give up your seat. Your team keeps playing, and you can rejoin with the room code if a seat is open.", 'Leave game', () => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        backToJoin();
      };
      if (!socket.connected) return finish();
      setTimeout(finish, 1500);
      socket.emit('LEAVE_ROOM', { roomCode: myRoomCode, teamId: myTeamId, memberId: myMemberId }, finish);
    });
  }
  ['btn-leave-room', 'btn-leave-room-bar', 'btn-leave-room-final'].forEach((id) => $(id).addEventListener('click', leaveRoom));


  // ---------- lobby ----------
  const POS = {
    captain: { name: 'Captain', emblem: 'ceo', desc: 'Created the team. Confirms every decision: the strategy card, upgrades, production and the price.' },
    investor: { name: 'Investor', emblem: 'investment', desc: 'From round 2, can put spare cash into companies worth more than yours, and share in how they do.' },
    advisor: { name: 'Everyone', emblem: 'intel', desc: 'Tap options to propose them and talk it through in the team chat. The captain can use any proposal with one tap.' }
  };
  function renderCupLobby() {
    const on = !!cupInfo;
    $('lobby-cup').hidden = !on;
    ['btn-leave-room', 'btn-leave-room-bar', 'btn-leave-room-final'].forEach((id) => {
      const b = $(id);
      const label = on ? 'Back to MSX Cup' : id === 'btn-leave-room-bar' ? 'Leave' : 'Leave game';
      if (b.__label !== label) {
        b.__label = label;
        b.lastChild.textContent = label;
      }
    });
    if (!on) return;
    $('lobby-cup-match').textContent = cupInfo.matchLabel || cupInfo.stageName || 'Match';
    $('lobby-cup-rule').textContent = cupInfo.isFinal ? 'Places 1 to 4' : 'Top ' + (cupInfo.advance || 4) + ' move on';
    tickCupLobby();
  }
  function tickCupLobby() {
    if (!cupInfo || !cupInfo.startAt) return;
    const left = Math.max(0, Math.round((cupInfo.startAt - Date.now()) / 1000));
    $('lobby-cup-start').textContent = 'Starts at ' + fmtClock(cupInfo.startAt);
    $('lobby-cup-count').textContent = left > 0 ? Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') : 'Starting';
    const w = $('lobby-waiting-msg');
    if (w) w.lastChild.textContent = left > 0 ? 'The match starts by itself at ' + fmtClock(cupInfo.startAt) + '. Players who aren\u2019t here yet can join any time.' : 'Starting\u2026';
  }
  setInterval(() => {
    if (cupInfo && $('screen-lobby').classList.contains('active')) tickCupLobby();
  }, 1000);
  function renderLobby(payload) {
    lastLobby = payload;
    if (payload.cup) cupInfo = payload.cup;
    renderCupLobby();
    $('lobby-roomcode').textContent = payload.roomCode;
    $('bar-room').textContent = payload.roomCode;
    $('lobby-count').textContent = payload.teams.length;
    const me = payload.teams.find((t) => t.teamId === myTeamId);
    $('lobby-company').textContent = me ? me.teamName : '—';
    $('hdr-me').textContent = me ? me.teamName : '—';
    $('bar-me-name').textContent = myMemberName || 'My team';
    const list = $('lobby-team-list');
    list.innerHTML = '';
    payload.teams.forEach((t) => {
      const row = document.createElement('div');
      row.className = 'listing';
      row.innerHTML =
        '<span class="sym">' + symbolFor(t.teamName) + '</span>' +
        '<span class="dot" style="background:' + colorFor(t.teamId) + '"></span>' +
        '<span class="nm">' + escapeHtml(t.teamName) + '</span>' +
        (t.teamId === myTeamId ? '<span class="badge badge-you">You</span>' : '') +
        '<span class="right">' +
        (t.isBot ? '<span class="badge badge-bot">' + Icons.bot + 'Bot</span>' : '<span class="pill">' + (cupInfo ? t.memberCount + (t.memberCount === 1 ? ' player' : ' players') : t.memberCount + '/' + t.maxMembers) + '</span>') +
        (!t.connected && !t.isBot ? '<span class="badge badge-offline">Offline</span>' : '') +
        '</span>';
      list.appendChild(row);
    });
    if (!me) return;
    const members = me.members || [];
    const mine = members.find((m) => m.memberName === myMemberName);
    const myPos = mine ? mine.position : null;
    $('lobby-you-are').textContent = myMemberName ? 'You are ' + myMemberName + (myPos ? ', ' + (myPos === 'advisor' ? 'an advisor' : 'the ' + POS[myPos].name.toLowerCase()) : '') + '.' : '';
    const captain = members.find((m) => m.position === 'captain');
    const investor = members.find((m) => m.position === 'investor');
    const advisors = members.filter((m) => m.position === 'advisor');
    const nameOf = (m) => (m.memberName === myMemberName ? 'You' : m.memberName) + (m.connected ? '' : ' (offline)');
    const card = (key, who, note) =>
      '<div class="ts-card' + (myPos === key || (key === 'advisor' && myPos && myPos !== 'captain' && myPos !== 'investor') ? ' mine' : '') + '" data-pos="' + key + '">' +
      '<div class="ts-emblem">' + Art.emblem(POS[key].emblem, { size: 54 }) + '</div>' +
      '<div class="ts-body"><div class="ts-name">' + POS[key].name + '</div><div class="ts-desc">' + escapeHtml(POS[key].desc) + '</div>' +
      '<div class="ts-who">' + escapeHtml(who) + '</div>' + (note ? '<div class="ts-note">' + escapeHtml(note) + '</div>' : '') + '</div></div>';
    $('ts-grid').innerHTML =
      card('captain', captain ? nameOf(captain) : '—') +
      card('investor', investor ? nameOf(investor) : 'Needs a second player', !payload.investingWouldBeOn ? 'Off unless every company has 2+ players' : null) +
      card('advisor', members.length > 2 ? advisors.map(nameOf).join(', ') + ' and everyone else' : 'Everyone on the team proposes');
    const soloTeams = payload.teams.filter((t) => !t.isBot && t.memberCount < 2).map((t) => t.teamName);
    $('ts-invest').innerHTML = payload.investingWouldBeOn
      ? Icons.dollar + '<span><b>Investing is on.</b> Every company has two or more players, so from round 2 each investor can buy stakes in companies ahead of them.</span>'
      : Icons.dollar + '<span><b>Investing is off</b> while a company has a single player' + (soloTeams.length ? ' (' + escapeHtml(soloTeams.slice(0, 3).join(', ')) + (soloTeams.length > 3 ? ' …' : '') + ')' : '') + '. One player would have too much to do in a round.</span>';
    const roster = $('lobby-roster-list');
    const iAmCaptain = myPos === 'captain';
    roster.innerHTML = members
      .map((m) => {
        const pos = m.position || 'advisor';
        const canMake = iAmCaptain && pos === 'advisor';
        return (
          '<div class="roster-row">' +
          '<span class="dot ' + (m.connected ? 'on' : 'off') + '"></span><span class="rr-name">' + escapeHtml(m.memberName) + '</span>' +
          (m.memberName === myMemberName ? '<span class="badge badge-you">You</span>' : '') +
          '<span class="pos-tag pos-' + pos + '">' + (pos === 'captain' ? Icons.crown : '') + (pos === 'advisor' ? 'Advisor' : POS[pos].name) + '</span>' +
          (canMake ? '<button class="btn btn-sm btn-ghost" type="button" data-make-investor="' + escapeHtml(m.pid) + '">Make investor</button>' : '') +
          '</div>'
        );
      })
      .join('');
    const open = me.maxMembers - me.memberCount;
    // a tournament roster is fixed: nobody else can take a seat
    if (cupInfo) $('lobby-seats').textContent = me.memberCount + (me.memberCount === 1 ? ' player' : ' players');
    else $('lobby-seats').textContent = open > 0 ? open + ' open seat' + (open === 1 ? '' : 's') : 'Full';
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-make-investor]');
    if (!b || !myRoomCode) return;
    b.disabled = true;
    act('SET_INVESTOR', { pid: b.dataset.makeInvestor }, (res) => {
      b.disabled = false;
      if (!res || !res.ok) appendNotice((res && res.error) || 'Could not change the investor.', 'bad');
      else Sound.click();
    });
  });

  // ---------- market news ----------
  function showShockLoading() {
    $('shock-loading').style.display = 'flex';
    $('shock-banner').classList.remove('active');
  }
  function fillShock(prefix, shock) {
    const tag = shock.categoryTag || 'MARKET';
    $(prefix + 'shock-tag').innerHTML = Icons[CATEGORY_ICON[tag] || 'trending'] + (CATEGORY_LABEL[tag] || tag);
    $(prefix + 'shock-title').textContent = shock.title;
    $(prefix + 'shock-desc').textContent = shock.description;
    $(prefix + 'shock-impact').textContent = shock.impact || 'No change to the numbers';
  }
  function renderShock(shock) {
    $('shock-loading').style.display = 'none';
    const el = $('shock-banner');
    if (!shock) return el.classList.remove('active');
    el.classList.add('active');
    fillShock('', shock);
  }
  // Round start: the news fills the screen, then glides up into its strip
  // at the top of the page, where it stays for the rest of the round.
  let newsHeroTimer = null;
  let newsHeroOn = false;
  function showNewsHero(shock, round, total, practice) {
    if (!shock) return;
    renderShock(shock);
    const hero = $('news-hero');
    const card = $('nh-card');
    const tag = shock.categoryTag || 'MARKET';
    $('nh-kicker').textContent = (practice ? 'Practice round' : 'Round ' + round + ' of ' + (total || 6)) + ' · Market news';
    $('nh-tag').innerHTML = Icons[CATEGORY_ICON[tag] || 'trending'] + (CATEGORY_LABEL[tag] || tag);
    $('nh-title').textContent = shock.title;
    $('nh-desc').textContent = shock.description;
    $('nh-impact').innerHTML = String(shock.impact || 'No change to the numbers')
      .split(' · ')
      .map((x) => '<span>' + escapeHtml(x) + '</span>')
      .join('');
    card.style.transition = '';
    card.style.transform = '';
    card.style.transformOrigin = '';
    hero.classList.remove('show', 'docking', 'leaving');
    hero.hidden = false;
    $('shock-banner').classList.add('nh-pending');
    void hero.offsetWidth;
    hero.classList.add('show');
    newsHeroOn = true;
    clearTimeout(newsHeroTimer);
    newsHeroTimer = setTimeout(dockNewsHero, 4200);
  }
  function dockNewsHero() {
    if (!newsHeroOn) return;
    clearTimeout(newsHeroTimer);
    newsHeroOn = false;
    const hero = $('news-hero');
    const card = $('nh-card');
    const banner = $('shock-banner');
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      hero.hidden = true;
      hero.classList.remove('show', 'docking', 'leaving');
      card.style.transition = '';
      card.style.transform = '';
      banner.classList.remove('nh-pending');
      banner.classList.add('nh-landed');
      setTimeout(() => banner.classList.remove('nh-landed'), 1300);
    };
    const reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const to = banner.getBoundingClientRect();
    const visible = to.width > 2 && to.bottom > 0 && to.top < window.innerHeight;
    if (reduce || !visible || !$('screen-game').classList.contains('active')) {
      hero.classList.add('leaving');
      return setTimeout(finish, 240);
    }
    const from = card.getBoundingClientRect();
    hero.classList.add('docking');
    card.style.transformOrigin = '0 0';
    card.style.transition = 'transform .7s cubic-bezier(.65,0,.35,1)';
    card.style.transform = 'translate(' + (to.left - from.left) + 'px,' + (to.top - from.top) + 'px) scale(' + to.width / from.width + ',' + to.height / from.height + ')';
    const onEnd = (e) => {
      if (e.target !== card || e.propertyName !== 'transform') return; // children fade first; wait for the glide
      card.removeEventListener('transitionend', onEnd);
      finish();
    };
    card.addEventListener('transitionend', onEnd);
    setTimeout(finish, 1000);
  }
  $('nh-ok').addEventListener('click', dockNewsHero);
  $('news-hero').addEventListener('click', (e) => {
    if (!e.target.closest('.nh-card') || e.target.closest('#nh-ok')) dockNewsHero();
  });
  document.addEventListener('keydown', (e) => {
    if (newsHeroOn && (e.key === 'Escape' || e.key === 'Enter')) dockNewsHero();
  });

  // ---------- the market: every company, live ----------
  // Columns: company, Tech, factory (and what it is building), best offer
  // (price and value for money), change since last round, chips on offer,
  // what Apple would buy now (forecast), worth, locked in.
  // value for money is compared to the tenth of a point, so show it that way
  const fmtPct = (v) => (v == null ? '\u2014' : (Math.round(v * 1000) / 10).toFixed(1) + '%');
  let lastPriceSeen = {};
  function techOf(t) {
    return t.techLevel || 0;
  }
  function renderMarket(payload) {
    const teams = payload.teams || [];
    const order = payload.appleOrder || 0;
    const live = payload.phase === 'round_active';
    // what Apple would buy from each company if the round ended now (the
    // same purchase the server runs, from what this page can see)
    let fc = {};
    if (E && order && teams.length) {
      try {
        const out = E.marketOutcome({ teams: teams.map((t) => ({ teamId: t.teamId, offers: t.offers || [] })), order, params: payload.params, seed: payload.seed || 'view' });
        fc = out.byTeam;
      } catch (e) {
        fc = {};
      }
    }
    const res = payload.phase === 'round_results' && lastResult ? lastResult : null;
    const rows = teams
      .slice()
      .sort((a, b) => (b.worth || 0) - (a.worth || 0))
      .map((t, rowIdx) => {
        const me = t.teamId === myTeamId;
        // the sealed window: every rival number is covered, row by row
        const masked = sealedNow && live && !me;
        const rr = res ? res.results.find((r) => r.teamId === t.teamId) : null;
        const best = rr ? { price: rr.price, value: rr.bestValue } : t.offers && t.offers.length ? t.offers.reduce((m, o) => (o.value < m.value ? o : m), t.offers[0]) : null;
        const price = best ? best.price : t.price;
        const prev = lastRoundPrice(t.teamId);
        const d = prev != null && price != null ? price - prev : null;
        const chg = d == null || !live ? '<span class="mk-chg flat">—</span>' : d === 0 ? '<span class="mk-chg flat">0</span>' : '<span class="mk-chg ' + (d > 0 ? 'up' : 'down') + '">' + (d > 0 ? '▲' : '▼') + Math.abs(d) + '</span>';
        const f = res ? (res.results.find((r) => r.teamId === t.teamId) || {}) : fc[t.teamId] || {};
        const sold = res ? f.sold || 0 : f.sold || 0;
        const offered = res ? f.offered || 0 : t.offered || 0;
        const share = order ? Math.min(1, sold / order) : 0;
        const building = (t.capacityNext || 0) > (t.capacityLevel || 0);
        const techUp = live && t.techLevel > (roundStartLv[t.teamId] ? roundStartLv[t.teamId].tech : t.techLevel);
        const flash = lastPriceSeen[t.teamId] != null && lastPriceSeen[t.teamId] !== price ? ' flash-up' : '';
        lastPriceSeen[t.teamId] = price;
        return (
          '<div class="mk-row' + (me ? ' me' : '') + (t.sealed ? ' hidden-row' : '') + (masked ? ' masked' : '') + (masked ? '' : flash) + '" role="row" style="--r:' + rowIdx + '"' + (masked ? ' aria-label="' + escapeHtml(t.teamName) + ': sealed"' : '') + '>' +
          '<div class="mk-name"><b>' + escapeHtml(t.teamName) + '</b>' + (me ? '<span class="tag">You</span>' : t.isBot ? '<span class="tag">Bot</span>' : '') + (t.restructuring ? '<span class="tag rs" title="Restructuring: debt over the limit">R</span>' : '') + '</div>' +
          '<div class="mk-lvl">' + (techUp ? '<span class="up">T' + techOf(t) + '</span>' : 'T' + techOf(t)) + '</div>' +
          '<div class="mk-lvl">F' + (t.capacityLevel || 0) + (building ? '<span class="bld">→' + t.capacityNext + '</span>' : '') + '</div>' +
          '<div class="mk-price">' + (price ? '<b' + (masked ? '' : ' data-ak="mkp-' + escapeHtml(t.teamId) + '" data-ak-dir') + '>$' + price + '</b><small>' + fmtPct(best ? best.value : null) + '</small>' : '<small>—</small>') + '</div>' +
          '<div>' + chg + '</div>' +
          '<div class="mk-fc"><span class="bar"><i style="width:' + (share * 100).toFixed(1) + '%"></i></span><span>' + (offered ? sold + '/' + offered : '—') + '</span></div>' +
          '<div class="mk-worth">' + kmoney(t.worth) + '</div>' +
          '<div class="mk-lock' + (t.locked ? ' on' : '') + '" title="' + (t.locked ? 'Locked in' : 'Not locked yet') + '">' + (t.locked ? Icons.lock : Icons.unlock) + '</div>' +
          '</div>'
        );
      })
      .join('');
    const head =
      '<div class="mk-row head" role="row"><div>Company</div><div>Tech</div><div>Factory</div><div>Price · value</div><div>Change</div><div>' + (res ? 'Sold' : 'Apple would buy') + '</div><div style="text-align:right">Worth</div><div></div></div>';
    setHTML($('mk-table'), head + rows);
    const sub = payload.phase === 'round_results' ? 'Round over: what each company sold' : sealedNow ? 'Sealed: rivals\u2019 numbers are covered until the round ends' : (payload.sealed ? 'Rivals hidden until this phase ends \u00b7 ' : '') + 'Apple buys ' + (order || '\u2014') + ' chips, best value first';
    $('mk-sub').textContent = (cupInfo ? 'MSX Cup \u00b7 ' + (cupInfo.matchLabel || cupInfo.stageName || 'match') + ' \u00b7 ' + (cupInfo.isFinal ? 'places 1\u20134' : 'top ' + (cupInfo.advance || 4) + ' move on') + ' \u00b7 ' : '') + sub;
  }
  // last round's price per company (the change column)
  function lastRoundPrice(teamId) {
    const h = lastHistory && lastHistory.length ? lastHistory[lastHistory.length - 1] : null;
    if (!h || !lastState || h.round !== (lastState.round || 0) - 1) return null;
    const r = h.results.find((x) => x.teamId === teamId);
    return r ? r.price : null;
  }

  // ---------- the graph: red/blue candles, one small chart per company ----------
  // The same chart style as the projector (candles.js): a candle per period,
  // RED when it closed higher, BLUE when lower. One small chart per company
  // on a shared scale, so companies compare without lines crossing.
  //   Worth:  a candle per round (the live round moves as it happens)
  //   Prices: the Pricing phase in short slices; a price goes on the chart
  //           once it has held 2 seconds (or the company locks in)
  let graphMode = 'worth';
  let graphAuto = true;
  const priceSettler = Candles.settler(Candles.SETTLE_MS);
  let settleTimer = null;
  let settleAt = 0;
  function askOf(t) {
    // the price a company asks for its newest chips
    if (t.offers && t.offers.length) return t.offers.reduce((m, o) => (o.tech > m.tech ? o : m), t.offers[0]).price;
    return t.price || 0;
  }
  function liveSlices() {
    const T = Math.max(10, currentStageLength && currentStage === 'pricing' ? currentStageLength : (E && E.CONFIG.STAGE_SECONDS.pricing) || 55);
    const size = Math.max(4, Math.ceil(T / 12));
    return { size, slots: Math.ceil(T / size) };
  }
  function priceCandles(series, size, slots, nowSlot) {
    const out = [];
    if (!series || !series.length) return out;
    let i = 0;
    let prev = series[0].y;
    for (let k = 0; k <= Math.min(nowSlot, slots - 1); k++) {
      const end = k === slots - 1 ? Infinity : (k + 1) * size;
      let o = prev;
      let h = prev;
      let l = prev;
      let c = prev;
      let any = false;
      while (i < series.length && series[i].t < end) {
        const v = series[i].y;
        if (!any && k === 0) o = h = l = v;
        any = true;
        h = Math.max(h, v);
        l = Math.min(l, v);
        c = v;
        i++;
      }
      out.push({ x: k, o, h, l, c });
      prev = c;
    }
    return out;
  }
  function resetLiveChart() {
    clearTimeout(settleTimer);
    settleTimer = null;
    chartSeries = {};
    chartStartTime = null;
    priceSettler.reset();
  }
  function sampleChartPoint(teams) {
    if (!teams || !teams.length) return;
    if (chartStartTime == null) chartStartTime = Date.now();
    teams.forEach((t) => {
      const p = askOf(t);
      const s = (chartSeries[t.teamId] = chartSeries[t.teamId] || []);
      const r = priceSettler.observe(t.teamId, p, { final: t.locked, ignore: !p });
      if (!r.changed) return;
      s.push({ t: Math.max(0, (r.at - chartStartTime) / 1000), y: r.value });
      if (s.length > 600) s.shift();
    });
    const due = priceSettler.nextDue();
    if (due != null && currentStage === 'pricing' && (!settleTimer || Date.now() + due < settleAt - 30)) {
      clearTimeout(settleTimer);
      settleAt = Date.now() + due + 40;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (lastTeamsSnapshot && currentStage === 'pricing') {
          sampleChartPoint(lastTeamsSnapshot);
          if (graphMode === 'prices' && lastState) renderGraph(lastState);
        }
      }, due + 40);
    }
  }
  let graphDrawnAt = 0;
  let graphTimer = null;
  function renderGraph(payload) {
    // at most ~3 redraws a second (the canvases are the costly part)
    const wait = 320 - (Date.now() - graphDrawnAt);
    if (wait > 0) {
      if (!graphTimer)
        graphTimer = setTimeout(() => {
          graphTimer = null;
          if (lastState) renderGraph(lastState);
        }, wait);
      return;
    }
    graphDrawnAt = Date.now();
    if (graphAuto) graphMode = payload.phase === 'round_active' && payload.stage === 'pricing' ? 'prices' : 'worth';
    document.querySelectorAll('#gr-seg button').forEach((b) => b.classList.toggle('on', b.dataset.gr === graphMode));
    const box = $('gr-box');
    const teams = (payload.teams || []).slice().sort((a, b) => (a.teamId === myTeamId ? -1 : b.teamId === myTeamId ? 1 : (b.worth || 0) - (a.worth || 0)));
    const n = teams.length;
    const cols = n <= 1 ? 1 : 2;
    const rows = Math.ceil(n / cols);
    const avail = Math.max(120, box.clientHeight || 180);
    const height = Math.max(34, Math.min(110, Math.floor(avail / rows) - 34));
    if (graphMode === 'worth') {
      $('gr-title').textContent = 'Team worth by round';
      const total = payload.totalRounds || 6;
      const hist = (lastHistory || []).filter((h) => !h.practice);
      const start = (E && E.CONFIG.INITIAL_CAPITAL) || 5000;
      const live = payload.phase === 'round_active' && !payload.practice;
      const items = teams.map((t) => {
        const vals = [];
        for (let r = 1; r <= total; r++) {
          const h = hist.find((x) => x.round === r);
          const row = h && h.results.find((x) => x.teamId === t.teamId);
          if (row) vals.push(row.worth);
          else if (live && r === payload.round) vals.push(t.worth);
        }
        return { id: t.teamId, name: t.teamName, color: colorFor(t.teamId), me: t.teamId === myTeamId, candles: Candles.fromSeries(vals, { first: start }) };
      });
      const labels = [];
      for (let r = 1; r <= total; r++) labels.push('R' + r);
      Candles.board(box, items, { slots: total, labels, live: live ? payload.round - 1 : undefined, fmt: Candles.compact, minSpan: 600, height, change: 'abs', cols, labelEvery: 1 });
    } else {
      $('gr-title').textContent = 'Prices, live';
      const { size, slots } = liveSlices();
      const now = chartStartTime == null ? 0 : (Date.now() - chartStartTime) / 1000;
      const nowSlot = Math.min(slots - 1, Math.floor(now / size));
      const labels = [];
      for (let k = 0; k < slots; k++) {
        const sec = k * size;
        labels.push(Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'));
      }
      const items = teams.map((t) => ({ id: t.teamId, name: t.teamName, color: colorFor(t.teamId), me: t.teamId === myTeamId, candles: priceCandles(chartSeries[t.teamId], size, slots, nowSlot) }));
      Candles.board(box, items, { slots, labels, labelEvery: Math.ceil(slots / 3), fmt: (v) => '$' + Math.round(v), minSpan: 8, height, change: 'abs', cols, changeFrom: 'first' });
    }
  }
  $('gr-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-gr]');
    if (!b) return;
    graphMode = b.dataset.gr;
    graphAuto = false;
    graphDrawnAt = 0;
    if (lastState) renderGraph(lastState);
  });

  // ---------- contribution ----------
  function contribTags(c) {
    const s = c.stats || {};
    const tags = [];
    if (s.adopted) tags.push('Ideas used ×' + s.adopted);
    if (s.proposals) tags.push(s.proposals + ' proposal' + (s.proposals > 1 ? 's' : ''));
    if (s.confirms) tags.push('Confirmed ×' + s.confirms);
    if (s.stakes) tags.push('Invested ' + money(s.stakeSpent));
    const msgs = (s.teamMsgs || 0) + (s.globalMsgs || 0);
    if (msgs) tags.push(msgs + ' message' + (msgs > 1 ? 's' : ''));
    return tags;
  }
  function contribRowHtml(m, teamTotal, opts) {
    opts = opts || {};
    const c = m.contribution || { total: 0, share: 0, ideas: 0, decisions: 0, investing: 0, communication: 0, recent: [], stats: {} };
    const pct = (x) => (teamTotal > 0 ? ((x || 0) / teamTotal) * 100 : 0).toFixed(1) + '%';
    const tags = contribTags(c);
    const log = (c.recent || []).slice().reverse();
    return (
      '<div class="contrib-row' + (opts.open ? ' open' : '') + '" data-name="' + escapeHtml(m.memberName) + '">' +
      '<div class="contrib-top"><span class="nm">' + escapeHtml(m.memberName) + '</span>' +
      (m.memberName === myMemberName && opts.markMe !== false ? '<span class="badge badge-you">You</span>' : '') +
      (opts.mvp ? '<span class="mvp-tag">' + Icons.award + 'MVP</span>' : '') +
      (m.position === 'captain' || m.isCaptain ? '<span class="icon-slot" style="color:var(--gold)" title="Captain">' + Icons.crown + '</span>' : '') +
      '<span class="share">' + (c.share || 0) + '%</span></div>' +
      '<div class="contrib-bar">' +
      ['ideas', 'decisions', 'investing', 'communication'].map((k) => '<span style="width:' + pct(c[k]) + '; background:' + CONTRIB_COLORS[k] + '" title="' + k + ' ' + (c[k] || 0) + ' pts"></span>').join('') +
      '</div>' +
      '<div class="contrib-tags">' + (tags.length ? tags.map((t) => '<span class="t">' + escapeHtml(t) + '</span>').join('') : '<span class="t">No actions yet</span>') + '<span class="t" style="border-color:transparent; background:none; color:var(--ink-dim)">' + (c.total || 0) + ' pts</span></div>' +
      (log.length && !opts.hideLog
        ? '<button class="contrib-toggle" type="button">' + (opts.open ? 'Hide' : 'Show') + ' activity</button>' + '<div class="contrib-log">' + log.map((e) => '<div><b>R' + e.round + '</b>' + escapeHtml(e.text) + '</div>').join('') + '</div>'
        : '') +
      '</div>'
    );
  }
  function renderContribution(me) {
    const list = $('contrib-list');
    if (!me || !me.members) return;
    const members = me.members.slice().sort((a, b) => (b.contribution ? b.contribution.total : 0) - (a.contribution ? a.contribution.total : 0));
    const total = members.reduce((s, m) => s + (m.contribution ? m.contribution.total : 0), 0);
    setHTML(
      list,
      members.map((m) => contribRowHtml(m, total, { open: openContribRows.has(m.memberName) })).join('') +
        (members.length === 1 ? '<p class="hint-text" style="padding-top:8px;">Playing solo. Share the room code and teammates can join your company.</p>' : '')
    );
  }
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.contrib-toggle');
    if (!btn) return;
    const row = btn.closest('.contrib-row');
    row.classList.toggle('open');
    btn.textContent = (row.classList.contains('open') ? 'Hide' : 'Show') + ' activity';
    const holder = row.parentElement;
    if (holder) holder.__html = null; // the DOM changed by hand: next render rewrites it
    if (row.closest('#contrib-list')) {
      const n = row.dataset.name;
      if (row.classList.contains('open')) openContribRows.add(n);
      else openContribRows.delete(n);
    }
  });

  // ---------- header ----------
  function renderRoundTrack(round, total, phase) {
    let html = '';
    for (let i = 1; i <= total; i++) {
      const cls = i < round || (i === round && phase !== 'round_active') ? 'done' : i === round ? 'now' : '';
      html += '<span class="' + cls + '"></span>';
    }
    setHTML($('round-track'), html);
  }
  function updateTimer(timeLeft) {
    lastTimeLeft = timeLeft;
    const t = Math.max(0, timeLeft || 0);
    const el = $('hdr-timer');
    el.textContent = Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
    el.classList.remove('warn', 'danger');
    if (t <= 10) el.classList.add('danger');
    else if (t <= 20) el.classList.add('warn');
  }
  // Cash in the top bar: counts to the new figure; spending floats away in red.
  let shownCash = null;
  let cashAnim = 0;
  // Why the cash moved since the last update (shown on the floating number).
  let moneySeen = null;
  function cashReason(st, me) {
    const keys = ['buildSpendThisRound', 'madeCost', 'upkeepThisRound', 'interestThisRound', 'demolishFeeThisRound', 'stakesThisRound'];
    const now = { round: st.round, practice: !!st.practice, phase: st.phase, tech: me.techLevel || 0, next: me.capacityNext || 0 };
    keys.forEach((k) => (now[k] = me[k] || 0));
    const prev = moneySeen && moneySeen.round === now.round && moneySeen.practice === now.practice ? moneySeen : null;
    moneySeen = now;
    const up = (k) => now[k] - (prev ? prev[k] : 0) > 0;
    const parts = [];
    if (up('buildSpendThisRound')) {
      const techUp = prev && now.tech > prev.tech;
      const capUp = prev && now.next > prev.next;
      parts.push(techUp && capUp ? 'Tech + factory' : techUp ? 'Tech upgrade' : capUp ? 'factory build' : 'upgrades');
    }
    if (up('demolishFeeThisRound')) parts.push('tear-down');
    if (up('madeCost')) parts.push('chips');
    if (up('upkeepThisRound')) parts.push('upkeep');
    if (up('interestThisRound')) parts.push('interest');
    if (prev && now.stakesThisRound !== prev.stakesThisRound) parts.push('stakes');
    if (!parts.length && st.phase === 'round_results' && (!prev || prev.phase !== 'round_results')) parts.push('sales');
    return parts.join(' + ');
  }
  function setCash(v, why) {
    const el = $('hdr-cash');
    if (v == null) {
      shownCash = null;
      el.textContent = '—';
      return;
    }
    if (shownCash == null) {
      shownCash = v;
      el.textContent = money(v);
      el.classList.toggle('neg', v < 0);
      return;
    }
    if (v === shownCash) return;
    const from = shownCash;
    const d = v - from;
    shownCash = v;
    const f = document.createElement('span');
    f.className = 'cash-float' + (d > 0 ? ' plus' : '');
    f.innerHTML = (d > 0 ? '+' : '\u2212') + money(Math.abs(d)) + (why ? '<small>' + escapeHtml(why) + '</small>' : '');
    if (d < 0 && why && Sound.spend) Sound.spend();
    el.parentNode.appendChild(f);
    setTimeout(() => f.remove(), 2600);
    cancelAnimationFrame(cashAnim);
    const t0 = performance.now();
    const step = (now) => {
      const u = Math.min(1, (now - t0) / 700);
      const x = Math.round(from + d * (1 - Math.pow(1 - u, 3)));
      el.textContent = money(x);
      el.classList.toggle('neg', x < 0);
      if (u < 1) cashAnim = requestAnimationFrame(step);
    };
    cashAnim = requestAnimationFrame(step);
  }

  // ---------- phases ----------
  const STAGE_ORDER = ['briefing', 'invest', 'produce', 'pricing'];
  const STAGE_COPY = {
    briefing: { name: 'Briefing', banner: 'Read the news. Agree a plan.' },
    invest: { name: 'Build', banner: 'Tech works now. A factory level is ready next round.' },
    produce: { name: 'Produce', banner: 'How many chips? Up to your factory\u2019s capacity.' },
    pricing: { name: 'Price', banner: 'Apple buys the best value first. The last 20 seconds are sealed.' }
  };
  const POS_EMBLEM = { captain: 'ceo', investor: 'investment', advisor: 'intel' };
  let currentStage = null;
  let currentStageLength = 0;
  let lastResult = null; // this round's ROUND_RESULT (results phase)
  let roundStartLv = {}; // teamId -> { tech } at the round start (rival upgrade marks)
  function stageNow(payload) {
    if (payload.phase === 'round_results') return 'results';
    return payload.phase === 'round_active' ? payload.stage || null : null;
  }
  function updateStageBar(timeLeft) {
    const fill = $('st-bar-fill');
    if (!fill || !currentStageLength || timeLeft == null) return;
    fill.style.transform = 'scaleX(' + Math.max(0, Math.min(1, 1 - timeLeft / currentStageLength)).toFixed(4) + ')';
    document.body.classList.toggle('stage-hurry', timeLeft <= 10 && timeLeft > 0 && currentStage !== 'results');
  }
  // Big phase card that sweeps across the screen when a phase opens.
  let bannerTimer = null;
  function phaseBanner(kicker, title, sub, emblemKey) {
    const el = $('phase-banner');
    $('pb-kicker').textContent = kicker;
    $('pb-title').textContent = title;
    $('pb-sub').textContent = sub || '';
    $('pb-emblem').innerHTML = emblemKey ? Art.emblem(emblemKey, { size: 84 }) : '';
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => el.classList.remove('show'), 1700);
  }
  $('phase-banner').addEventListener('click', () => $('phase-banner').classList.remove('show'));

  // Reveal: what every company built in the hidden Build phase, all at once.
  let revealTimer = null;
  let revealOpen = false;
  function openReveal(kicker, title, cardsHtml, ms) {
    const el = $('reveal-overlay');
    $('ro-kicker').textContent = kicker;
    $('ro-title').textContent = title;
    $('ro-grid').innerHTML = cardsHtml;
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
    revealOpen = true;
    clearTimeout(revealTimer);
    revealTimer = setTimeout(closeReveal, ms || 3000);
  }
  function closeReveal() {
    clearTimeout(revealTimer);
    $('reveal-overlay').classList.remove('show');
    revealOpen = false;
  }
  $('ro-close').addEventListener('click', closeReveal);
  function lvlHtml(label, from, to) {
    const up = to > from;
    const down = to < from;
    return '<div class="rc-line' + (up ? ' up' : down ? ' down' : ' same') + '"><span>' + label + '</span><b>' + (up || down ? from + ' \u2192 ' + to : 'Lv ' + to) + '</b></div>';
  }
  function revealCard(t, inner, i) {
    return '<div class="rc' + (t.teamId === myTeamId ? ' me' : '') + '" style="--i:' + i + ';--c:' + colorFor(t.teamId) + '"><div class="rc-head"><span class="rc-sym">' + escapeHtml(symbolFor(t.teamName)) + '</span><span class="rc-name">' + escapeHtml(t.teamName) + '</span></div>' + inner + '</div>';
  }
  function showStageReveal(p) {
    const teams = (p.teams || []).slice().sort((a, b) => (a.teamId === myTeamId ? -1 : b.teamId === myTeamId ? 1 : 0));
    if (p.stage === 'invest') {
      const html = teams
        .map((t, i) => {
          const none = t.techTo === t.techFrom && t.capTo === t.capFrom;
          return revealCard(t, lvlHtml('Tech', t.techFrom, t.techTo) + lvlHtml('Factory', t.capFrom, t.capTo) + (none ? '<div class="rc-note">No changes</div>' : t.capTo > t.capFrom ? '<div class="rc-note">New level ready next round</div>' : ''), i);
        })
        .join('');
      openReveal('Build closed', 'What everyone built', html, 3000);
      Sound.reveal();
    } else if (p.stage === 'produce') {
      // our factory runs: the chips travel to HQ
      const mine = teams.find((t) => t.teamId === myTeamId);
      if (mine && fabView) {
        fabView.run(mine.made || 0);
        Sound.tick && Sound.tick();
      }
    }
  }

  // ---------- the plan being edited (per phase) ----------
  // Controls edit a local draft. The captain's draft is sent as the team's
  // pick as it changes (in Pricing it moves the live board); a teammate
  // proposes it with the action button. Only the captain confirms.
  let draft = null; // { key, stage, v, touched }
  let pickTimer = null;
  let ctlMsg = '';
  function draftKey(payload) {
    return (payload.practice ? 'p' : 'r') + payload.round + ':' + payload.stage;
  }
  function pickOf(me) {
    return me && me.proposals && me.proposals.pick ? me.proposals.pick.value : null;
  }
  function freshDraft(stage, me) {
    const pick = pickOf(me);
    if (stage === 'invest') {
      const b = pick && typeof pick === 'object' ? pick : {};
      return { tech: b.tech || 0, cap: b.cap || 0, demolish: b.demolish || 0 };
    }
    if (stage === 'produce') return { make: pick && pick.make != null ? pick.make : me.make || 0 };
    if (stage === 'pricing') return { price: pick && pick.price ? pick.price : me.price, prices: (pick && pick.prices) || me.prices || null, sell: (pick && pick.sell) || me.sell || null };
    return {};
  }
  function syncDraft(payload, me) {
    const key = draftKey(payload);
    if (!draft || draft.key !== key) {
      draft = { key, stage: payload.stage, v: freshDraft(payload.stage, me), touched: false, sent: null };
      ctlMsg = '';
      return;
    }
    // follow the captain's pick when it changes elsewhere (Use, another device),
    // unless this person is in the middle of their own edit
    const pick = pickOf(me);
    const pk = pick ? JSON.stringify(pick) : null;
    if (pk && pk !== draft.sent && pk !== draft.seenPick && (!draft.touched || amCaptain)) {
      draft.v = freshDraft(payload.stage, me);
      draft.touched = false;
    }
    draft.seenPick = pk;
  }
  function isClosed(st, me) {
    if (!st || !me || st.phase !== 'round_active') return true;
    return st.stage === 'pricing' ? !!me.locked : !!me.ready;
  }
  function choiceOf(stage, v) {
    if (stage === 'invest') return { tech: v.tech || 0, cap: v.cap || 0, demolish: v.demolish || 0 };
    if (stage === 'produce') return { make: v.make || 0 };
    if (stage === 'pricing') return { price: v.price, prices: v.prices || null, sell: v.sell || null };
    return null;
  }
  function draftChanged() {
    if (!draft) return;
    draft.touched = true;
    const st = lastState;
    const me = meOf(st);
    if (st && me) {
      renderControls(st, me);
      renderActionBox(st, me);
      if (st.stage === 'invest') renderViews(st, me);
      Sound.click();
    }
    if (!amCaptain || !st || isClosed(st, me)) return;
    clearTimeout(pickTimer);
    pickTimer = setTimeout(sendPickNow, st.stage === 'pricing' ? 300 : 450);
  }
  function sendPickNow(cb) {
    const st = lastState;
    const me = meOf(st);
    if (!draft || !st || isClosed(st, me) || draft.stage !== st.stage) return cb && cb({ ok: false });
    const choice = choiceOf(st.stage, draft.v);
    draft.sent = JSON.stringify(Object.assign({}, choice, st.stage === 'pricing' ? { prices: choice.prices, sell: choice.sell } : {}));
    act('TEAM_PICK', { choice }, (res) => {
      if (res && res.value) draft.sent = JSON.stringify(res.value);
      if (res && !res.ok && res.error) setCtlMsg(res.error, true);
      else if (res && res.note) setCtlMsg(res.note, false);
      if (cb) cb(res);
    });
  }
  function setCtlMsg(text, bad) {
    ctlMsg = text || '';
    const el = $('ab-sub');
    if (el && text) el.innerHTML = '<span class="' + (bad ? 'warn' : '') + '">' + escapeHtml(text) + '</span>';
    if (bad) Sound.error();
  }

  // ---------- numbers the cards need ----------
  function mult(st) {
    return st.mult || { unit: 1, cap: 1, tech: 1, capCost: 1 };
  }
  function buildCost(st, me, v) {
    const m = mult(st);
    const techCost = v.tech ? E.upgradeCost('tech', me.techLevel, v.tech, m.tech) : 0;
    const capCost = v.cap ? E.upgradeCost('capacity', me.capacityNext, v.cap, m.capCost) : 0;
    const fee = v.demolish ? E.demolishFee(me.capacityNext) : 0;
    return { techCost, capCost, fee, total: techCost + capCost + fee };
  }
  // borrowing: how much of `cost` would be a loan
  function loanPart(me, cost) {
    const cash = me.capital || 0;
    return Math.max(0, Math.min(cost, cost - Math.max(0, cash)));
  }
  function myOffers(st, me, v) {
    // my offers with the draft's price and chip choice (as the server builds them)
    if (!E) return [];
    const src = { techLevel: me.techLevel, lots: (me.lots || []).map((l) => Object.assign({}, l)) };
    return E.buildOffers(src, { price: v.price, prices: v.prices, sell: v.sell, shipCap: me.capacity, params: st.params });
  }
  function forecastMine(st, me, v) {
    const offers = myOffers(st, me, v);
    const teams = (st.teams || []).map((t) => ({ teamId: t.teamId, offers: t.teamId === myTeamId ? offers : t.offers || [] }));
    const out = E.marketOutcome({ teams, order: st.appleOrder || 0, params: st.params, seed: st.seed || 'view' });
    const b = out.byTeam[myTeamId] || { sold: 0, offered: 0, revenue: 0 };
    const n = offers.reduce((s, o) => s + o.units, 0);
    let status = 'risk';
    if (n > 0 && b.sold >= n) status = 'safe';
    else if (n > 0 && b.sold >= n * 0.6) status = 'caution';
    return { sold: b.sold, offered: n, revenue: b.revenue, rank: b.rank, status, offers, marginal: out.marginalValue, shortage: out.shortage, rows: out.rows, order: out.order };
  }

  // Market price: what Apple paid per chip last round, on average, with the
  // change from the round before (red up, blue down).
  function renderMarketPrice(payload) {
    const mp = payload.marketPrice > 0 ? Math.round(payload.marketPrice) : null;
    const hist = (lastHistory || []).filter((h) => !!h.practice === !!payload.practice && h.marketPrice > 0);
    const last = hist.length ? hist[hist.length - 1] : null;
    const prev = hist.length >= 2 ? Math.round(hist[hist.length - 2].marketPrice) : null;
    const d = mp != null && prev != null ? mp - prev : 0;
    $('hdr-mp').textContent = mp != null ? money(mp) : '\u2014';
    const ch = $('hdr-mp-ch');
    ch.textContent = d ? (d > 0 ? ' \u25b2' : ' \u25bc') + money(Math.abs(d)) : '';
    ch.className = 'mp-ch ' + (d > 0 ? 'chg-up' : d < 0 ? 'chg-down' : '');
    const when = last && last.practice ? 'the practice round' : 'round ' + (last ? last.round : Math.max(1, (payload.round || 1) - 1));
    $('tip-mp').setAttribute('data-tip', mp != null ? 'The average price Apple paid per chip in ' + when + ', all companies together.' + (prev != null ? ' The round before: ' + money(prev) + '.' : '') : 'The average price Apple pays per chip. It appears after the first round.');
    $('mk-mp').textContent = mp != null && payload.phase !== 'round_results' ? 'Market price ' + money(mp) + (d ? ' ' + (d > 0 ? '\u25b2' : '\u25bc') + money(Math.abs(d)) : '') : '';
  }
  // ---------- the console ----------
  function renderGameState(payload) {
    if (payload.phase !== 'round_active' && payload.phase !== 'round_results') return;
    const practice = !!payload.practice;
    $('hdr-round').textContent = practice ? 'Practice' : payload.round;
    $('hdr-total-rounds').parentNode.hidden = practice;
    $('hdr-total-rounds').textContent = payload.totalRounds;
    renderRoundTrack(payload.round, payload.totalRounds, payload.phase);
    const ps = $('practice-strip');
    ps.hidden = !practice;
    if (practice) setHTML(ps, Icons.book + '<span><b>Practice round.</b> Nothing counts. Try every phase; then every company starts again for the real ' + payload.totalRounds + ' rounds.</span>');
    $('hdr-demand').textContent = payload.appleOrder != null ? Number(payload.appleOrder).toLocaleString('en-US') : '—';
    renderMarketPrice(payload);
    // last round's prices moved this round's order (cheap round -> more chips)
    const dr = payload.phase === 'round_active' && E && E.demandResponse ? E.demandResponse(payload.marketValue) : 1;
    const drPct = Math.round((dr - 1) * 100);
    $('hdr-demand-ch').textContent = drPct ? ' ' + (drPct > 0 ? '\u25b2' : '\u25bc') + Math.abs(drPct) + '%' : '';
    $('hdr-demand-ch').className = 'mp-ch ' + (drPct > 0 ? 'chg-up' : drPct < 0 ? 'chg-down' : '');
    if (payload.appleOrder != null) $('tip-demand').setAttribute('data-tip', 'Apple buys ' + payload.appleOrder + ' chips this round from ' + payload.companies + ' companies (about ' + Math.round(payload.appleOrder / Math.max(1, payload.companies)) + ' each). Fixed for the round. Best value for money first.' + (drPct ? ' ' + (drPct > 0 ? Math.abs(drPct) + '% more' : Math.abs(drPct) + '% fewer') + ' than usual because chips were ' + (drPct > 0 ? 'cheap' : 'dear') + ' last round.' : ' Cheap rounds make Apple order more the next round; dear rounds, fewer.'));
    if (payload.timeLeft != null && lastTimeLeft == null) updateTimer(payload.timeLeft);
    if (payload.phase === 'round_active' && !newsHeroOn) renderShock(payload.shock);
    const stage = stageNow(payload);
    applyStage(stage);
    currentStage = stage;
    if (payload.stageLength && payload.phase === 'round_active') currentStageLength = payload.stageLength;
    document.querySelectorAll('#stage-track .ps').forEach((el) => {
      const order = STAGE_ORDER.concat(['results']);
      const i = order.indexOf(el.dataset.stage);
      const j = order.indexOf(stage);
      el.classList.toggle('done', j >= 0 && i < j);
      el.classList.toggle('now', i === j);
    });
    const me = meOf(payload);
    amCaptain = !!payload.amCaptain;
    amInvestor = !!payload.amInvestor;
    myPosition = payload.myPosition || null;
    sealedNow = !!payload.sealed && (payload.sealedKind || 'pricing') === 'pricing';
    $('sealed-pill').hidden = !sealedNow;
    document.body.classList.toggle('is-sealed', sealedNow);
    lastTeamsSnapshot = payload.teams;
    if (payload.phase === 'round_active' && payload.stage === 'briefing') {
      (payload.teams || []).forEach((t) => {
        if (!roundStartLv[t.teamId] || roundStartLv[t.teamId].round !== payload.round) roundStartLv[t.teamId] = { tech: t.techLevel, next: t.capacityNext, round: payload.round };
      });
    }
    renderMarket(payload);
    renderGraph(payload);
    if (!me) return;
    $('hdr-me').textContent = me.teamName;
    $('bar-me-name').textContent = myMemberName || 'My team';
    setCash(me.capital != null ? me.capital : null, me.capital != null ? cashReason(payload, me) : '');
    if (payload.phase === 'round_active' && DECIDE.includes(payload.stage)) syncDraft(payload, me);
    renderAlert(payload, me);
    renderFactory(payload, me);
    renderTech(payload, me);
    renderSell(payload, me);
    renderViews(payload, me);
    watchLevels(payload, me);
    renderActionBox(payload, me);
    $('pnl-results').hidden = payload.phase !== 'round_results' || !lastResult;
    renderStakePanel(payload, me);
    renderContribution(me);
    renderQuickChips(payload, me);
    const online = (me.members || []).filter((m) => m.connected).length;
    $('chat-online').textContent = (me.members || []).length > 1 ? online + ' of ' + me.members.length + ' online' : 'Just you';
    updateChatComposer();
    updateStageBar(lastTimeLeft);
  }
  const DECIDE = ['invest', 'produce', 'pricing'];
  function renderControls(st, me) {
    renderFactory(st, me);
    renderTech(st, me);
    renderSell(st, me);
  }

  // restructuring / debt warning line
  function renderAlert(st, me) {
    const el = $('alert-strip');
    if (me.restructuring) {
      el.hidden = false;
      setHTML(el, Icons.alertTriangle + '<span><b>Restructuring.</b> Debt ' + money(me.debt) + ' is over your limit of ' + money(me.creditLimit) + '. No upgrades, loans or stakes; upkeep is halved and your factory may still run on credit. You are out as soon as the debt is under the limit.</span>');
    } else if (me.debt > 0) {
      el.hidden = false;
      setHTML(el, Icons.alertTriangle + '<span>Loan ' + money(me.debt) + ' of your ' + money(me.creditLimit) + ' limit. Interest next round: <b>' + money(me.interestNext) + '</b>.</span>');
      el.style.borderColor = 'var(--line)';
      el.style.background = 'var(--panel)';
      el.style.color = 'var(--ink-2)';
      return;
    } else el.hidden = true;
    el.style.borderColor = '';
    el.style.background = '';
    el.style.color = '';
  }

  // ---------- factory card ----------
  function renderFactory(st, me) {
    const live = st.phase === 'round_active';
    const stage = live ? st.stage : null;
    const building = me.capacityNext > me.capacityLevel;
    $('fc-lvl').textContent = 'Lv ' + me.capacityLevel;
    $('fc-sub').textContent = building ? 'building Lv ' + me.capacityNext + ' \u00b7 ready next round' : me.capacityLevel >= 5 ? 'top level' : '';
    setHTML(
      $('fc-stats'),
      '<div><div class="k">Capacity</div><div class="v">' + me.capacity + '<small> chips/round</small></div></div>' +
        '<div><div class="k">Upkeep</div><div class="v' + (me.upkeepNext ? ' drain' : '') + '">' + (me.upkeepNext ? '\u2212' + money(me.upkeepNext) : '$0') + '<small>/round</small></div></div>' +
        '<div><div class="k">Chip cost</div><div class="v">' + money2(me.unitCost) + '<small> each</small></div></div>'
    );
    const b = $('fc-build');
    const m = $('fc-make');
    const closed = isClosed(st, me);
    const start = roundStartLv[myTeamId] && roundStartLv[myTeamId].round === st.round ? roundStartLv[myTeamId] : null;
    // Build: add factory levels (ready next round) or tear the top one down
    if (stage === 'invest' && closed) {
      b.hidden = false;
      b.className = 'ctl summary';
      const paidCap = start && me.capacityNext > start.next ? E.upgradeCost('capacity', start.next, me.capacityNext - start.next, mult(st).capCost) : 0;
      setHTML(b, start && me.capacityNext > start.next ? 'Building Lv <b>' + me.capacityNext + '</b>: ready next round. <span class="spend-sm">Paid \u2212' + money(paidCap) + '</span>' : start && me.capacityNext < start.next ? 'Tore down a level this round. <span class="spend-sm">Fee \u2212' + money(me.demolishFeeThisRound || 0) + '</span>' : 'No factory change this round.');
    } else if (stage === 'invest' && draft && draft.stage === 'invest') {
      const v = draft.v;
      const next = me.capacityNext;
      const maxAdd = 5 - next;
      const cost = buildCost(st, me, v);
      const upNow = E.calcUpkeep(next, me.restructuring);
      const upThen = E.calcUpkeep(v.demolish ? next - 1 : next + v.cap, false);
      b.hidden = false;
      b.className = 'ctl';
      setHTML(
        b,
        '<div class="row"><span class="lbl">Add factory levels <b>(ready next round)</b></span>' +
          stepperHtml('cap', v.cap, 0, me.restructuring || v.demolish ? 0 : maxAdd, closed) + '</div>' +
          (v.cap
            ? '<div class="cost-line"><span class="spend" data-ak="sp-cap">\u2212' + money(cost.capCost) + '</span><span>Lv ' + (next + v.cap) + ': ' + E.calcCapacity(next + v.cap, mult(st).cap) + ' chips a round from next round \u00b7 upkeep <span class="spend-sm">\u2212' + money(upThen) + '</span> a round' + (upNow ? ' (now \u2212' + money(upNow) + ')' : '') + '</span></div>'
            : '<div class="cost-line">' + (maxAdd > 0 ? '<span>Next level costs</span><b>' + money(E.upgradeCost('capacity', next, 1, mult(st).capCost)) + '</b><span>+' + Math.round(E.CONFIG.CAPACITY_PER_LEVEL * mult(st).cap) + ' chips a round, upkeep ' + money(E.calcUpkeep(next + 1)) + ' a round</span>' : '<span>Top level reached.</span>') + '</div>') +
          (lastRound(st) && maxAdd > 0 ? '<div class="note"><span class="warn">Last round: a new level would be ready only after the game ends.</span></div>' : '') +
          (next > 0 ? '<div class="row"><button type="button" class="link-btn' + (v.demolish ? ' on' : '') + '" data-act="demolish"' + (closed || v.cap ? ' disabled' : '') + '>' + (v.demolish ? 'Tearing down Lv ' + next + ': fee <span class="spend-sm">\u2212' + money(cost.fee) + '</span> \u00b7 undo' : 'Tear down the top level (fee ' + money(E.demolishFee(next)) + ')') + '</button></div>' : '') +
          (me.restructuring ? '<div class="note"><span class="bad">Restructuring: no building until your debt is under the limit.</span></div>' : '')
      );
    } else {
      b.hidden = true;
    }
    // Produce: how many chips
    if (stage === 'produce' && closed) {
      m.hidden = false;
      m.className = 'ctl summary';
      setHTML(m, 'Confirmed: <b>' + (me.make || 0) + '</b> chips \u00d7 ' + money2(me.unitCost) + ' = <span class="spend-sm">\u2212' + money(Math.round((me.make || 0) * me.unitCost)) + '</span>, paid when this phase ends.');
    } else if (stage === 'produce' && draft && draft.stage === 'produce') {
      const v = draft.v;
      const max = me.maxMake || 0;
      const cost = Math.round((v.make || 0) * me.unitCost);
      const fair = Math.round((st.appleOrder || 0) / Math.max(1, st.companies || 1));
      const loan = loanPart(me, cost);
      m.hidden = false;
      m.className = 'ctl';
      const keep = document.activeElement && (document.activeElement.id === 'mk-range' || document.activeElement.id === 'mk-num');
      if (!keep || !$('mk-range')) {
        setHTML(
          m,
          '<div class="row"><span class="lbl">Chips to make</span></div>' +
            '<div class="slide"><input type="range" id="mk-range" min="0" max="' + max + '" step="1" value="' + Math.min(max, v.make || 0) + '"' + (closed ? ' disabled' : '') + ' aria-label="Chips to make">' +
            '<input class="num-in" id="mk-num" inputmode="numeric" value="' + (v.make || 0) + '"' + (closed ? ' disabled' : '') + ' aria-label="Chips to make"></div>' +
            '<div class="chips-q">' +
            [[fair, 'Apple\u2019s average ' + fair], [me.lastSold || 0, 'Sold last round ' + (me.lastSold || 0)], [max, 'Full ' + max]]
              .filter((x, i, a) => x[0] > 0 && x[0] <= max && a.findIndex((y) => y[0] === x[0]) === i)
              .map((x) => '<button type="button" data-make="' + x[0] + '"' + (closed ? ' disabled' : '') + (x[0] === v.make ? ' class="on"' : '') + '>' + x[1] + '</button>')
              .join('') +
            '</div>' +
            '<div class="cost-line" id="mk-cost"></div>' +
            (lastRound(st) ? '<div class="note"><span class="warn">Last round: chips you don\u2019t sell count at only half the normal chip cost.</span></div>' : '')
        );
      }
      setHTML(
        $('mk-cost'),
        '<span class="spend' + (cost ? '' : ' zero') + '" data-ak="sp-make">' + (cost ? '\u2212' : '') + money(cost) + '</span><span>' + (v.make || 0) + ' chips \u00d7 ' + money2(me.unitCost) + ', paid when Produce ends' + (loan ? ' \u00b7 <span class="loan">borrows ' + money(loan) + '</span>' : '') + '</span>'
      );
      if (document.activeElement !== $('mk-num')) $('mk-num').value = v.make || 0;
      if (document.activeElement !== $('mk-range')) $('mk-range').value = Math.min(max, v.make || 0);
      document.querySelectorAll('#fc-make [data-make]').forEach((x) => x.classList.toggle('on', Number(x.dataset.make) === v.make));
    } else if (live && (stage === 'pricing' || st.stage === 'pricing') && me.made != null) {
      m.hidden = false;
      m.className = 'ctl summary';
      setHTML(m, 'Made <b>' + me.made + '</b> Tech ' + me.techLevel + ' chips this round: <span class="spend-sm">\u2212' + money(me.madeCost) + '</span>.');
    } else if (live && (stage === 'briefing' || stage === 'invest')) {
      m.hidden = false;
      m.className = 'ctl summary';
      setHTML(m, 'Produce comes next: up to ' + me.capacity + ' chips this round.');
    } else m.hidden = true;
    // what this round has cost so far
    const parts = [];
    if (me.upkeepThisRound) parts.push('upkeep <span class="out">\u2212' + money(me.upkeepThisRound) + '</span>');
    if (me.interestThisRound) parts.push('interest <span class="out">\u2212' + money(me.interestThisRound) + '</span>');
    if (me.buildSpendThisRound) parts.push('upgrades <span class="out">\u2212' + money(me.buildSpendThisRound) + '</span>');
    if (me.madeCost) parts.push('chips <span class="out">\u2212' + money(me.madeCost) + '</span>');
    setHTML($('fc-ledger'), parts.length ? '<b>This round</b>' + parts.join(' \u00b7 ') : '<b>This round</b> nothing spent yet');
  }
  function lastRound(st) {
    return !st.practice && (st.round || 0) >= (st.totalRounds || 6);
  }
  function stepperHtml(key, value, min, max, closed) {
    return (
      '<span class="stepper"><button type="button" data-step="' + key + '" data-d="-1"' + (closed || value <= min ? ' disabled' : '') + ' aria-label="Fewer">\u2212</button>' +
      '<output data-ak="st-' + key + '">' + (value > 0 ? '+' + value : '0') + '</output>' +
      '<button type="button" data-step="' + key + '" data-d="1"' + (closed || value >= max ? ' disabled' : '') + ' aria-label="More">+</button></span>'
    );
  }

  // ---------- Tech card ----------
  function renderTech(st, me) {
    const live = st.phase === 'round_active';
    const t = me.techLevel;
    const spec = window.Fab ? Fab.chipSpec(t) : { node: '' };
    $('tc-lvl').textContent = 'T' + t;
    $('tc-sub').textContent = spec.node + (t >= 5 ? ' \u00b7 top level' : '');
    setHTML(
      $('tc-stats'),
      '<div><div class="k">Apple pays up to</div><div class="v">' + money(me.priceCeiling) + '<small>/chip</small></div></div>' +
        '<div><div class="k">Chip cost</div><div class="v">' + money2(me.unitCost) + '</div></div>' +
        '<div><div class="k">Cost \u00f7 top price</div><div class="v">' + Math.round((me.unitCost / Math.max(1, me.priceCeiling)) * 100) + '%</div></div>'
    );
    const c = $('tc-build');
    const start = roundStartLv[myTeamId] && roundStartLv[myTeamId].round === st.round ? roundStartLv[myTeamId] : null;
    if (live && st.stage === 'invest' && isClosed(st, me)) {
      c.hidden = false;
      c.className = 'ctl summary';
      setHTML(c, start && t > start.tech ? 'Upgraded to <b>Tech ' + t + '</b> this round. <span class="spend-sm">Paid \u2212' + money(E.upgradeCost('tech', start.tech, t - start.tech, mult(st).tech)) + '</span>' : 'No Tech upgrade this round.');
    } else if (live && st.stage === 'invest' && draft && draft.stage === 'invest') {
      const v = draft.v;
      const closed = isClosed(st, me);
      const cost = buildCost(st, me, v);
      const to = t + v.tech;
      c.hidden = false;
      c.className = 'ctl';
      const m = mult(st);
      setHTML(
        c,
        '<div class="row"><span class="lbl">Upgrade Tech <b>(works this round)</b></span>' + stepperHtml('tech', v.tech, 0, me.restructuring ? 0 : 5 - t, closed) + '</div>' +
          (v.tech
            ? '<div class="cost-line"><span class="spend" data-ak="sp-tech">\u2212' + money(cost.techCost) + '</span><span>Tech ' + to + ' now: Apple pays up to ' + money(me.priceCeiling) + ' \u2192 ' + money(E.calcPriceCeiling(to, st.params)) + ', chip ' + money2(me.unitCost) + ' \u2192 ' + money2(E.calcUnitCost(to, m.unit)) + '</span></div>'
            : t < 5
              ? '<div class="cost-line"><span>Tech ' + (t + 1) + ' costs</span><b>' + money(E.upgradeCost('tech', t, 1, m.tech)) + '</b><span>Apple pays up to ' + money(E.calcPriceCeiling(t + 1, st.params)) + ', chip ' + money2(E.calcUnitCost(t + 1, m.unit)) + '</span></div>'
              : '<div class="cost-line"><span>Top level reached.</span></div>') +
          (me.restructuring ? '<div class="note"><span class="bad">Restructuring: no upgrades until your debt is under the limit.</span></div>' : '')
      );
    } else if (live && st.stage === 'briefing') {
      c.hidden = false;
      c.className = 'ctl summary';
      setHTML(c, t < 5 ? 'Build comes next. Tech ' + (t + 1) + ' costs ' + money(E.upgradeCost('tech', t, 1, mult(st).tech)) + '.' : 'Top Tech level.');
    } else c.hidden = true;
  }

  // ---------- selling to Apple ----------
  let sellKeyDone = '';
  function renderSell(st, me) {
    const box = $('sell');
    const live = st.phase === 'round_active';
    if (!(live && st.stage === 'pricing' && draft && draft.stage === 'pricing')) {
      sellKeyDone = '';
      $('sl-sub').textContent = '';
      const chips = me.inventory || 0;
      setHTML(
        box,
        '<div class="ctl summary" style="grid-column:1/-1">' +
          (st.phase === 'round_results' ? 'Round over. ' + (chips ? chips + ' chips stay in stock (they lose 10% of their book value a round).' : '') : 'Pricing opens after Produce. Apple buys ' + (st.appleOrder || '—') + ' chips this round, best value for money first.') +
          '</div>'
      );
      return;
    }
    const v = draft.v;
    const closed = isClosed(st, me);
    const top = me.priceCeiling;
    const lots = me.lots || [];
    const key = [st.round, top, me.techLevel, lots.map((l) => l.tech + 'x' + l.units).join(','), closed, me.capacity].join('|');
    $('sl-sub').textContent = 'value = your price \u00f7 Apple\u2019s top price for your Tech \u00b7 lower is better';
    if (key !== sellKeyDone || !$('pr-out')) {
      sellKeyDone = key;
      const minP = Math.max(1, Math.ceil(me.unitCost * 0.5));
      const older = lots.filter((l) => l.tech !== me.techLevel);
      setHTML(
        box,
        '<div><div class="k">Price for your Tech ' + me.techLevel + ' chips</div>' +
          '<div class="price-row"><span class="stepper"><button type="button" data-price="-1"' + (closed ? ' disabled' : '') + ' aria-label="Lower">\u2212</button><output id="pr-out">$' + v.price + '</output><button type="button" data-price="1"' + (closed ? ' disabled' : '') + ' aria-label="Higher">+</button></span>' +
          '<input type="range" id="pr-range" min="' + minP + '" max="' + top + '" step="1" value="' + v.price + '"' + (closed ? ' disabled' : '') + ' aria-label="Price" style="flex:1;accent-color:var(--gold)"></div>' +
          '<div class="vmeter" id="pr-meter"></div></div>' +
          '<div><div class="k">Chips on offer <span class="cap-note">(your factory ships up to ' + me.capacity + ' a round, newest Tech first)</span></div><div class="batch-list" id="pr-lots">' +
          lots
            .map(
              (l) =>
                '<div class="batch"><span class="bt">Tech ' + l.tech + '</span><span class="bu">' + l.units + ' in stock' + (l.tech !== me.techLevel ? ' \u00b7 older' : '') + '</span>' +
                (l.tech !== me.techLevel ? '<input class="num-in" data-lotprice="' + l.tech + '" inputmode="numeric" placeholder="auto" title="Own price for these chips (blank = same value for money)"' + (closed ? ' disabled' : '') + '>' : '<span></span>') +
                '<input class="num-in" data-lotsell="' + l.tech + '" inputmode="numeric" title="How many to offer"' + (closed ? ' disabled' : '') + '></div>'
            )
            .join('') +
          (lots.length ? '' : '<div class="cap-note">No chips to sell this round.</div>') +
          '</div>' + (older.length ? '<div class="cap-note">Older chips go at the same value for money unless you set their price. Unsold chips lose 10% of their book value a round.</div>' : '') + '</div>' +
          '<div><div class="k">If the round ended now</div><div id="pr-fc"></div></div>'
      );
    }
    // fill the numbers
    if (document.activeElement !== $('pr-range')) $('pr-range').value = v.price;
    $('pr-out').textContent = '$' + v.price;
    lots.forEach((l) => {
      const s = document.querySelector('[data-lotsell="' + l.tech + '"]');
      if (s && document.activeElement !== s) s.value = v.sell && v.sell[l.tech] != null ? v.sell[l.tech] : l.units;
      const p = document.querySelector('[data-lotprice="' + l.tech + '"]');
      if (p && document.activeElement !== p) p.value = v.prices && v.prices[l.tech] != null ? v.prices[l.tech] : '';
      if (p) p.placeholder = '$' + E.batchPrice(v.price, me.techLevel, l.tech, st.params);
    });
    const f = forecastMine(st, me, v);
    const value = v.price / Math.max(1, top);
    // the value meter: 30% .. 100% of the top price; rivals' best offers as ticks
    const pos = (x) => Math.max(0, Math.min(100, ((x - 0.3) / 0.7) * 100));
    let ticks = '';
    (st.teams || []).forEach((t) => {
      if (t.teamId === myTeamId || !t.offers || !t.offers.length) return;
      const bv = Math.min.apply(null, t.offers.map((o) => o.value));
      ticks += '<span class="tick" style="left:' + pos(bv).toFixed(1) + '%" title="' + escapeHtml(t.teamName) + ' ' + fmtPct(bv) + '"></span>';
    });
    if (st.marketValue != null) ticks += '<span class="tick mkt" style="left:' + pos(st.marketValue).toFixed(1) + '%" title="Last round Apple filled its order at ' + Math.round(st.marketValue * 100) + '%"></span>';
    setHTML(
      $('pr-meter'),
      '<span class="track"></span>' + ticks + '<span class="me" style="left:calc(' + pos(value).toFixed(1) + '% - 1px)"></span>' +
        '<span class="lab l">30%</span><span class="lab" style="left:' + pos(value).toFixed(1) + '%;color:var(--gold-hi)">' + fmtPct(value) + '</span><span class="lab r">100% = $' + top + '</span>'
    );
    const statusText = { safe: 'All would sell', caution: 'Most would sell', risk: 'Too few would sell' }[f.status];
    const totalOffered = (f.rows || []).reduce((a, r) => a + r.units, 0);
    setHTML(
      $('pr-fc'),
      '<div class="fc-big"><b>' + f.sold + '</b><span>of ' + f.offered + ' chips sold</span></div>' +
        alineHtml(f.rows || [], f.order || st.appleOrder || 0, totalOffered) +
        '<div><span class="fc-status ' + f.status + '">' + statusText + '</span></div>' +
        '<div class="cost-line">Sales <b>' + money(f.revenue) + '</b>' + (f.rank ? '<span>\u00b7 ' + ordinal(f.rank) + ' in Apple\u2019s line</span>' : '') + '</div>' +
        '<div class="cap-note">' + (sealedNow ? 'Sealed: rivals\u2019 last changes are hidden.' : 'Rivals can still change their prices until they lock in.') + '</div>'
    );
  }
  // Apple's line as one bar: every offer, best value first (width = chips);
  // the marker is Apple's order. Filled = would sell, outlined = would not.
  function alineHtml(rows, order, total) {
    const span = Math.max(total, order, 1);
    const names = {};
    ((lastState && lastState.teams) || []).forEach((t) => (names[t.teamId] = t.teamName));
    let x = 0;
    let segs = '';
    rows.forEach((r) => {
      const me = r.teamId === myTeamId;
      const tip = escapeHtml(names[r.teamId] || '') + ': ' + r.units + ' Tech ' + r.tech + ' at $' + r.price + ' (' + Math.round(r.value * 100) + '%)';
      const ws = (r.sold / span) * 100;
      const wu = ((r.units - r.sold) / span) * 100;
      if (ws > 0) segs += '<i class="sg sold' + (me ? ' me' : '') + '" style="left:' + x.toFixed(2) + '%;width:' + ws.toFixed(2) + '%" title="' + tip + '"></i>';
      x += ws;
      if (wu > 0) segs += '<i class="sg' + (me ? ' me' : '') + (r.eligible ? '' : ' out') + '" style="left:' + x.toFixed(2) + '%;width:' + wu.toFixed(2) + '%" title="' + tip + '"></i>';
      x += wu;
    });
    const ox = Math.min(100, (order / span) * 100);
    // keep the order label inside the bar's width near either end
    const shift = ox < 18 ? '0' : ox > 82 ? '-100%' : '-50%';
    return (
      '<div class="aline" aria-label="Apple\u2019s line: ' + total + ' chips offered, Apple buys ' + order + '">' +
      '<div class="aline-top"><span class="o" style="left:' + ox.toFixed(2) + '%;transform:translateX(' + shift + ')">Apple buys ' + order + '</span></div>' +
      '<div class="aline-bar">' + segs + '<b class="aline-order" style="left:' + ox.toFixed(2) + '%"></b></div>' +
      '<div class="aline-lab"><span>best value first</span><span>' + total + ' offered</span></div></div>'
    );
  }
  function ordinal(n) {
    return n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');
  }

  // ---------- the blueprint views ----------
  let fabView = null;
  let chipView = null;
  let chipBusy = false;
  function ensureViews() {
    if (fabView || !window.Fab) return;
    fabView = Fab.mountFactory($('fab-view'));
    chipView = Fab.mountChip($('chip-view'));
  }
  function renderViews(st, me) {
    ensureViews();
    if (!fabView) return;
    // while a Build plan is open, the drawings show it: planned halls and the next chip
    const planning = st.phase === 'round_active' && st.stage === 'invest' && !isClosed(st, me) && draft && draft.stage === 'invest';
    const planCap = planning && !draft.v.demolish ? draft.v.cap || 0 : 0;
    const planTech = planning ? draft.v.tech || 0 : 0;
    fabView.set(me.capacityLevel, Math.min(5, me.capacityNext + planCap), me.capacity);
    fabView.idle(st.phase === 'round_active' && (st.stage === 'produce' || st.stage === 'invest'));
    if (!chipBusy) {
      chipView.setTech(me.techLevel);
      chipView.preview(planTech ? Math.min(5, me.techLevel + planTech) : null);
    }
    const n = me.inventory || 0;
    fabView.setCount(n ? n + ' chips at HQ' : '');
    $('fv-note').textContent = 'Lv ' + me.capacityLevel + ' \u00b7 ' + me.capacity + ' chips a round';
    $('cv-note').textContent = 'Tech ' + me.techLevel + ' \u00b7 ' + Fab.chipSpec(me.techLevel).node + ' \u00b7 ' + Fab.coreCount(me.techLevel) + (Fab.coreCount(me.techLevel) === 1 ? ' core' : ' cores');
  }
  // an upgrade that completes gets its moment: full screen, then into place
  let prevLv = null;
  const moments = [];
  let momentBusy = false;
  function watchLevels(st, me) {
    const now = { tech: me.techLevel, cap: me.capacityLevel };
    if (prevLv) {
      if (now.tech > prevLv.tech) queueMoment({ kind: 'tech', from: prevLv.tech, to: now.tech });
      if (now.cap > prevLv.cap) queueMoment({ kind: 'factory', to: now.cap });
    }
    prevLv = now;
  }
  function queueMoment(m) {
    moments.push(m);
    if (m.kind === 'tech') chipBusy = true;
    runMoments();
  }
  function runMoments() {
    if (momentBusy || !moments.length) return;
    if (newsHeroOn || revealOpen) return setTimeout(runMoments, 400);
    const m = moments.shift();
    momentBusy = true;
    document.body.classList.add('moment-on');
    const st = lastState;
    const me = meOf(st);
    const done = () => {
      momentBusy = false;
      document.body.classList.remove('moment-on');
      runMoments();
    };
    if (!st || !me || !window.Fab) return done();
    if (m.kind === 'tech') {
      Sound.reveal();
      const facts = [['Paid', '\u2212' + money(E.upgradeCost('tech', m.from, m.to - m.from, mult(st).tech)), 'spent'], ['Apple pays up to', money(E.calcPriceCeiling(m.to, st.params))], ['Chip cost', money2(E.calcUnitCost(m.to, mult(st).unit))], ['Process', Fab.chipSpec(m.to).node]];
      Fab.reveal('tech', m.to, { facts }, $('chip-view'), (skipped) => {
        const after = () => {
          chipBusy = false;
          chipView.pulse(10 + 4 * m.to);
          done();
        };
        // skipped with a click: build it in the panel instead; else it just lands
        if (skipped) chipView.upgrade(m.from, m.to, after);
        else chipView.land(m.to, after);
      });
    } else {
      Sound.reveal();
      const cap = E.calcCapacity(m.to, mult(st).cap);
      const facts = [['Chips a round', String(cap)], ['Upkeep', '\u2212' + money(E.calcUpkeep(m.to, me.restructuring)) + ' a round', 'spent']];
      Fab.reveal('factory', m.to, { facts, capacity: cap }, $('fab-view'), () => {
        if (fabView) fabView.run(Math.min(cap, 90));
        done();
      });
    }
  }

  // the interest rate a new loan would pay (5% up to half the limit, 10% above; flat 5% in restructuring)
  function interestText(me, loan) {
    if (me.restructuring) return Math.round(E.CONFIG.INTEREST_LOW * 100) + '% a round';
    const half = (me.creditLimit || 0) / 2;
    return (me.debt || 0) + loan > half ? Math.round(E.CONFIG.INTEREST_LOW * 100) + '\u2013' + Math.round(E.CONFIG.INTEREST_HIGH * 100) + '% a round' : Math.round(E.CONFIG.INTEREST_LOW * 100) + '% a round';
  }
  function flashPanel(el) {
    if (!el) return;
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  }
  // A confirmed plan gets a stamp on the action box (and a heavy latch).
  function stampBox(stage) {
    const box = $('action-box');
    if (!box) return;
    const old = box.querySelector('.ab-stamp');
    if (old) old.remove();
    const tag = document.createElement('span');
    tag.className = 'ab-stamp';
    tag.textContent = { briefing: 'Ready', invest: 'Confirmed', produce: 'Confirmed', pricing: 'Locked in' }[stage] || 'Confirmed';
    box.appendChild(tag);
    if (stage === 'pricing') Sound.lockIn();
    else Sound.stamp();
    setTimeout(() => tag.remove(), 1500);
  }
  // Numbers that change on screen pop (and prices flash red up / blue down),
  // so every move, yours or a rival's, is seen. Elements opt in with data-ak.
  const akSeen = {};
  function animateChanges() {
    document.querySelectorAll('[data-ak]').forEach((el) => {
      const k = el.dataset.ak;
      const v = el.textContent;
      const prev = akSeen[k];
      akSeen[k] = v;
      if (prev === undefined || prev === v || !el.offsetParent) return;
      const n0 = parseFloat(String(prev).replace(/[^0-9.\-]/g, ''));
      const n1 = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
      const cls = el.hasAttribute('data-ak-dir') && isFinite(n0) && isFinite(n1) && n0 !== n1 ? (n1 > n0 ? 'flash-up' : 'flash-down') : 'pop';
      el.classList.remove('pop', 'flash-up', 'flash-down');
      void el.offsetWidth;
      el.classList.add(cls);
    });
  }
  // 10 seconds into a phase with the button still unpressed: flash it once.
  let nudgedFor = '';
  function maybeNudge(timeLeft) {
    const st = lastState;
    if (!st || st.phase !== 'round_active' || !currentStageLength || timeLeft == null) return;
    const key = (st.practice ? 'p' : 'r') + st.round + ':' + st.stage;
    if (nudgedFor === key || currentStageLength - timeLeft < 10) return;
    const me = meOf(st);
    const go = $('ab-go');
    if (!me || !go || go.hidden || go.disabled || isClosed(st, me)) return;
    nudgedFor = key;
    go.classList.remove('nudge');
    void go.offsetWidth;
    go.classList.add('nudge');
    setTimeout(() => go.classList.remove('nudge'), 2600);
  }
  // ---------- the action box: the plan and the one button ----------
  // Money that is about to leave, previewed under the cash in the top bar:
  // a Build plan until it is confirmed (then it is paid), chips until the
  // factory runs at the end of Produce.
  function renderCashPreview(st, me) {
    const el = $('hdr-cash-pre');
    if (!el) return;
    let spend = 0;
    let when = '';
    if (st.phase === 'round_active' && st.stage === 'invest' && !isClosed(st, me) && draft && draft.stage === 'invest') {
      spend = buildCost(st, me, draft.v).total;
    } else if (st.phase === 'round_active' && st.stage === 'produce' && me.made == null) {
      const n = isClosed(st, me) || !draft || draft.stage !== 'produce' ? me.make || 0 : draft.v.make || 0;
      spend = n * me.unitCost;
      when = isClosed(st, me) ? ' at phase end' : '';
    }
    if (!spend || me.capital == null) {
      el.hidden = true;
      return;
    }
    const after = me.capital - spend;
    el.hidden = false;
    el.innerHTML = '<span class="spend-sm">\u2212' + money(spend) + '</span> \u2192 <b class="' + (after < 0 ? 'neg' : '') + '">' + (after < 0 ? '\u2212' + money(-after) : money(after)) + '</b>' + (after < 0 ? ' <span class="loan">loan</span>' : '') + (when ? '<span class="when">' + when + '</span>' : '');
  }
  // Inside the lit panels, the one thing to do next glows brighter: the
  // control first (steppers, the chip count, the price), then, once the
  // plan has been touched, the button that sends it.
  function renderActionBox(st, me) {
    renderActionBoxInner(st, me);
    const go = $('ab-go');
    let cue = '';
    if (st && me && st.phase === 'round_active' && !isClosed(st, me) && go && !go.hidden && !go.disabled) {
      cue = st.stage === 'briefing' || (draft && draft.stage === st.stage && (draft.touched || (amCaptain && pickOf(me)))) ? 'go' : 'control';
    }
    if (document.body.dataset.cue !== cue) document.body.dataset.cue = cue;
  }
  function renderActionBoxInner(st, me) {
    renderCashPreview(st, me);
    requestAnimationFrame(animateChanges);
    const box = $('action-box');
    const go = $('ab-go');
    const plan = $('ab-plan');
    const sub = $('ab-sub');
    const solo = (me.members || []).length <= 1;
    const capt = st.captainName || '';
    box.classList.remove('idle');
    go.classList.remove('done');
    go.hidden = false;
    go.disabled = false;
    if (st.phase === 'round_results') {
      plan.textContent = st.practice ? 'Practice round over' : 'Round ' + st.round + ' results';
      sub.textContent = lastResult && lastResult.isFinalRound ? 'Final standings next.' : 'The next round opens by itself.';
      go.hidden = true;
      box.classList.add('idle');
      return;
    }
    const stage = st.stage;
    const closed = isClosed(st, me);
    if (stage === 'briefing') {
      plan.textContent = 'Read the news, then plan with your team';
      const drp = E && E.demandResponse ? Math.round((E.demandResponse(st.marketValue) - 1) * 100) : 0;
      sub.innerHTML = drp ? 'Apple orders <b class="' + (drp > 0 ? 'chg-up' : 'chg-down') + '">' + Math.abs(drp) + '% ' + (drp > 0 ? 'more' : 'fewer') + '</b> chips: they were ' + (drp > 0 ? 'cheap' : 'dear') + ' last round.' : st.investing && st.investing.open ? 'Investors can buy stakes now.' : 'Build comes next.';
      go.textContent = closed ? 'Ready' : amCaptain || solo ? 'Ready' : 'Captain: ' + capt;
      go.disabled = closed || !(amCaptain || solo);
      if (closed) go.classList.add('done');
      return;
    }
    if (closed) {
      go.textContent = stage === 'pricing' ? 'Locked in' : 'Confirmed';
      go.disabled = true;
      go.classList.add('done');
      box.classList.add('idle');
      if (stage === 'invest') plan.innerHTML = 'Build confirmed' + (me.buildSpendThisRound ? ' \u00b7 <span class="spend-sm">paid \u2212' + money(me.buildSpendThisRound + (me.demolishFeeThisRound || 0)) + '</span>' : '');
      else if (stage === 'produce') plan.innerHTML = 'Making ' + (me.make || 0) + ' chips \u00b7 <span class="spend-sm">\u2212' + money(Math.round((me.make || 0) * me.unitCost)) + '</span>';
      else {
        const pv = me.offers && me.offers.length ? me.offers : [];
        const n = pv.reduce((a, o) => a + o.units, 0);
        plan.textContent = '$' + me.price + ' · ' + n + ' chips locked in';
      }
      sub.textContent = !solo && !amCaptain ? 'Captain ' + capt + ' confirmed.' : 'Waiting for the other companies.';
      return;
    }
    if (!draft || draft.stage !== stage) return;
    const v = draft.v;
    let loan = 0;
    if (stage === 'invest') {
      const c = buildCost(st, me, v);
      const parts = [];
      if (v.tech) parts.push('Tech +' + v.tech);
      if (v.cap) parts.push('Factory +' + v.cap);
      if (v.demolish) parts.push('Tear down a level');
      plan.innerHTML = (parts.length ? parts.join(', ') : 'No upgrades') + (c.total ? ' \u00b7 <span class="spend-sm">\u2212' + money(c.total) + '</span>' : '');
      loan = loanPart(me, c.total);
      sub.innerHTML = loan ? '<span class="warn">Borrows ' + money(loan) + ' \u00b7 interest ' + interestText(me, loan) + (closed ? '' : ' \u00b7 only if confirmed') + '</span>' : v.cap && lastRound(st) ? '<span class="warn">Last round: a new factory level would never run.</span>' : v.cap ? 'New factory level is ready next round.' : v.tech ? 'New Tech works this round.' : 'Keep the cash this round.';
      go.textContent = closed ? 'Confirmed' : amCaptain ? 'Confirm build' : 'Propose';
    } else if (stage === 'produce') {
      const cost = Math.round((v.make || 0) * me.unitCost);
      plan.innerHTML = 'Make ' + (v.make || 0) + ' chips \u00b7 <span class="spend-sm">\u2212' + money(cost) + '</span>';
      loan = loanPart(me, cost);
      const fair = Math.round((st.appleOrder || 0) / Math.max(1, st.companies || 1));
      sub.innerHTML = loan ? '<span class="warn">' + (me.restructuring ? 'Runs on credit ' : 'Borrows ') + money(loan) + ' \u00b7 interest ' + interestText(me, loan) + (closed ? '' : ' \u00b7 only if confirmed') + '</span>' : 'Apple buys about ' + fair + ' per company.';
      go.textContent = closed ? 'Confirmed' : amCaptain ? 'Confirm' : 'Propose';
    } else if (stage === 'pricing') {
      const f = forecastMine(st, me, v);
      plan.textContent = '$' + v.price + ' \u00b7 ' + f.offered + ' chips \u00b7 value ' + fmtPct(v.price / Math.max(1, me.priceCeiling));
      sub.textContent = 'Apple would buy ' + f.sold + ' now' + (sealedNow ? ' (sealed)' : '');
      go.textContent = closed ? 'Locked in' : amCaptain ? 'Lock in' : 'Propose';
    }
    if (ctlMsg && !closed) sub.innerHTML = '<span class="warn">' + escapeHtml(ctlMsg) + '</span>';
    if (closed) {
      go.disabled = true;
      go.classList.add('done');
      box.classList.add('idle');
      if (!solo && !amCaptain) sub.textContent = 'Captain ' + capt + ' confirmed.';
    }
  }
  $('ab-go').addEventListener('click', () => {
    const st = lastState;
    const me = meOf(st);
    if (!st || !me || st.phase !== 'round_active') return;
    const stage = st.stage;
    const solo = (me.members || []).length <= 1;
    if (stage === 'briefing') {
      if (!(amCaptain || solo)) return;
      Sound.click();
      return act('STAGE_CONFIRM', {}, (res) => {
        if (res && !res.ok && res.error) setCtlMsg(res.error, true);
      });
    }
    if (!draft || draft.stage !== stage || isClosed(st, me)) return;
    const choice = choiceOf(stage, draft.v);
    if (!amCaptain) {
      // a teammate's plan goes to the captain as a proposal
      Sound.click();
      return act('TEAM_PICK', { choice }, (res) => {
        if (res && res.ok) setCtlMsg('Sent to your captain.', false);
        else if (res && res.error) setCtlMsg(res.error, true);
      });
    }
    const go = () => {
      clearTimeout(pickTimer);
      $('ab-go').disabled = true;
      act('STAGE_CONFIRM', { choice }, (res) => {
        $('ab-go').disabled = false;
        if (!res || !res.ok) return setCtlMsg((res && res.error) || 'That did not go through. Try again.', true);
        ctlMsg = '';
        stampBox(stage);
      });
    };
    // every loan gets a confirmation
    let cost = 0;
    if (stage === 'invest') cost = buildCost(st, me, draft.v).total;
    else if (stage === 'produce') cost = Math.round((draft.v.make || 0) * me.unitCost);
    const loan = loanPart(me, cost);
    if (loan > 0) {
      const debtAfter = (me.debt || 0) + loan;
      const half = Math.round(me.creditLimit / 2);
      const lo = E.CONFIG.INTEREST_LOW;
      const hi = E.CONFIG.INTEREST_HIGH;
      const next = me.restructuring ? Math.round(debtAfter * lo) : Math.round(Math.min(debtAfter, half) * lo + Math.max(0, debtAfter - half) * hi);
      showConfirm(
        (me.restructuring ? 'Run the factory on credit: ' : 'Borrow ') + money(loan) + '?',
        me.restructuring
          ? 'You are in restructuring: your factory may run on credit so you can earn your way out. Cash goes to ' + money((me.capital || 0) - cost) + '. Interest stays at ' + Math.round(lo * 100) + '% (about ' + money(next) + ' next round).'
          : 'Cash goes to ' + money((me.capital || 0) - cost) + '. Interest every round: ' + Math.round(lo * 100) + '% on debt up to ' + money(half) + ', ' + Math.round(hi * 100) + '% above (about ' + money(next) + ' next round). Over your ' + money(me.creditLimit) + ' limit, the company goes into restructuring.',
        me.restructuring ? 'Confirm' : 'Borrow and confirm',
        go,
        { neutral: true }
      );
      return;
    }
    if (stage === 'pricing') {
      const f = forecastMine(st, me, draft.v);
      if (f.offered === 0) return go();
      return showConfirm('Lock in $' + draft.v.price + '?', 'Your offer is final for this round. If the round ended now, Apple would buy ' + f.sold + ' of your ' + f.offered + ' chips.', 'Lock in', go, { neutral: true });
    }
    go();
  });

  // ---------- inputs ----------
  $('console-grid').addEventListener('click', (e) => {
    const st = lastState;
    const me = meOf(st);
    if (!st || !me || !draft) return;
    const step = e.target.closest('[data-step]');
    if (step && !step.disabled) {
      const k = step.dataset.step;
      const d = Number(step.dataset.d);
      const maxT = 5 - me.techLevel;
      const maxC = 5 - me.capacityNext;
      if (k === 'tech') draft.v.tech = Math.max(0, Math.min(maxT, (draft.v.tech || 0) + d));
      if (k === 'cap') draft.v.cap = Math.max(0, Math.min(maxC, (draft.v.cap || 0) + d));
      Sound.click();
      return draftChanged();
    }
    const dm = e.target.closest('[data-act="demolish"]');
    if (dm && !dm.disabled) {
      draft.v.demolish = draft.v.demolish ? 0 : 1;
      if (draft.v.demolish) draft.v.cap = 0;
      Sound.click();
      return draftChanged();
    }
    const mk = e.target.closest('[data-make]');
    if (mk && !mk.disabled) {
      draft.v.make = Math.max(0, Math.min(me.maxMake || 0, Number(mk.dataset.make) || 0));
      Sound.click();
      return draftChanged();
    }
    const pr = e.target.closest('[data-price]');
    if (pr && !pr.disabled) {
      draft.v.price = Math.max(1, Math.min(me.priceCeiling, (draft.v.price || 1) + Number(pr.dataset.price)));
      return draftChanged();
    }
  });
  $('console-grid').addEventListener('input', (e) => {
    const st = lastState;
    const me = meOf(st);
    if (!st || !me || !draft) return;
    const t = e.target;
    if (t.id === 'mk-range' || t.id === 'mk-num') {
      const n = readWhole(t.value);
      if (n == null) return;
      draft.v.make = Math.max(0, Math.min(me.maxMake || 0, n));
      if (t.id === 'mk-range') $('mk-num').value = draft.v.make;
      else $('mk-range').value = draft.v.make;
      return draftChanged();
    }
    if (t.id === 'pr-range') {
      draft.v.price = Math.max(1, Math.min(me.priceCeiling, readWhole(t.value) || 1));
      return draftChanged();
    }
    if (t.dataset.lotsell != null) {
      const n = readWhole(t.value);
      const lot = (me.lots || []).find((l) => String(l.tech) === t.dataset.lotsell);
      if (!lot) return;
      draft.v.sell = Object.assign({}, draft.v.sell || {});
      draft.v.sell[lot.tech] = n == null ? lot.units : Math.max(0, Math.min(lot.units, n));
      if ((me.lots || []).every((l) => draft.v.sell[l.tech] == null || draft.v.sell[l.tech] >= l.units)) draft.v.sell = null;
      return draftChanged();
    }
    if (t.dataset.lotprice != null) {
      const n = readWhole(t.value);
      const tech = Number(t.dataset.lotprice);
      draft.v.prices = Object.assign({}, draft.v.prices || {});
      if (n == null || n <= 0) delete draft.v.prices[tech];
      else draft.v.prices[tech] = Math.min(E.calcPriceCeiling(tech, st.params), n);
      if (!Object.keys(draft.v.prices).length) draft.v.prices = null;
      return draftChanged();
    }
  });

  // Scroll a panel up under the sticky bar and deck if it is out of view.
  function bringIntoView(el, always) {
    if (!el) return;
    const deck = document.querySelector('.deck-top');
    const bar = $('session-bar');
    const top = (bar && getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight : 0) + (deck && getComputedStyle(deck).position === 'sticky' ? deck.offsetHeight : 0) + 8;
    const r = el.getBoundingClientRect();
    if (always || r.top < top || r.bottom > window.innerHeight) window.scrollTo({ top: Math.max(0, r.top + window.scrollY - top), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  // ---------- the round's results (over the floor) ----------
  function renderResults(payload) {
    lastResult = payload;
    Sound.results();
    const mine = payload.results.find((r) => r.teamId === myTeamId);
    $('rs-title').textContent = payload.practice ? 'Practice round results' : 'Round ' + payload.round + ' results';
    $('rs-sub').textContent = 'Apple bought ' + payload.sold + ' of ' + payload.order + ' chips' + (payload.marginalValue != null ? ' \u00b7 filled at ' + Math.round(payload.marginalValue * 100) + '% of top price' : '') + (payload.shortage ? ' \u00b7 not enough chips offered' : '');
    $('res-waiting-text').textContent = payload.practice ? 'The real game starts' + (payload.nextIn ? ' in about ' + payload.nextIn + ' s' : ' soon') : payload.isFinalRound ? 'Final standings next' : 'Round ' + (payload.round + 1) + ' opens by itself';
    // Apple's line: every offer, best value first; the dashed line is the order
    const q = payload.queue || [];
    const total = q.reduce((s, r) => s + r.units, 0) || 1;
    const W = 620;
    const H = 190;
    const L = 34;
    const B = 22;
    const maxX = Math.max(total, payload.order) * 1.04;
    const xs = (x) => L + ((W - L - 6) * x) / maxX;
    const ys = (v) => H - B - (H - B - 10) * Math.min(1.05, v);
    let x = 0;
    let bars = '';
    q.forEach((r, i) => {
      const x0 = xs(x);
      const x1 = xs(x + r.units);
      const me = r.teamId === myTeamId;
      const cls = 'bar' + (me ? ' me' : '') + (r.sold > 0 ? ' sold' : '') + (r.eligible ? '' : ' out');
      const y = ys(r.value);
      bars += '<g class="bar-g" style="--i:' + i + '"><rect class="' + cls + '" x="' + x0.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + Math.max(1, x1 - x0 - 1).toFixed(1) + '" height="' + (H - B - y).toFixed(1) + '"><title>' + escapeHtml(r.teamName) + ': ' + r.units + ' Tech ' + r.tech + ' chips at $' + r.price + ' (' + Math.round(r.value * 100) + '%), sold ' + r.sold + '</title></rect>';
      if (x1 - x0 > 26) bars += '<text x="' + ((x0 + x1) / 2).toFixed(1) + '" y="' + (y - 4).toFixed(1) + '" text-anchor="middle"' + (me ? ' class="strong"' : '') + '>' + escapeHtml(symbolFor(r.teamName)) + '</text>';
      bars += '</g>';
      x += r.units;
    });
    const ox = xs(payload.order);
    let axis = '<line x1="' + L + '" x2="' + W + '" y1="' + (H - B) + '" y2="' + (H - B) + '" stroke="var(--line)"/>';
    [0.25, 0.5, 0.75, 1].forEach((v) => (axis += '<text x="' + (L - 5) + '" y="' + (ys(v) + 3) + '" text-anchor="end">' + Math.round(v * 100) + '%</text><line x1="' + L + '" x2="' + W + '" y1="' + ys(v) + '" y2="' + ys(v) + '" stroke="var(--line-soft)"/>'));
    axis += '<line class="orderline" x1="' + ox.toFixed(1) + '" x2="' + ox.toFixed(1) + '" y1="4" y2="' + (H - B) + '"/><text class="strong" x="' + (ox > W - 130 ? ox - 4 : ox + 4).toFixed(1) + '" y="12"' + (ox > W - 130 ? ' text-anchor="end"' : '') + '>Apple\u2019s order: ' + payload.order + '</text>';
    axis += '<text x="' + L + '" y="' + (H - 6) + '">best value first \u2192</text><text x="' + W + '" y="' + (H - 6) + '" text-anchor="end">' + total + ' chips offered</text>';
    const rows = payload.results
      .slice()
      .sort((a, b) => b.worth - a.worth)
      .map(
        (r) =>
          '<tr' + (r.teamId === myTeamId ? ' class="me"' : '') + '><td>' + escapeHtml(r.teamName) + '</td><td>$' + r.price + '</td><td>' + fmtPct(r.bestValue) + '</td><td>' + r.sold + '/' + r.offered + '</td><td>' + money(r.revenue) + '</td><td class="' + (r.profit < 0 ? 'chg-up' : '') + '">' + money(r.profit) + '</td><td>' + kmoney(r.worth) + (r.worthChange != null ? ' <small class="' + (r.worthChange >= 0 ? 'chg-up' : 'chg-down') + '">' + (r.worthChange >= 0 ? '+' : '') + kmoney(r.worthChange) + '</small>' : '') + '</td></tr>'
      )
      .join('');
    let right = '';
    if (mine) {
      const line = (k, v, neg) => '<div' + (neg && v ? ' class="neg"' : '') + '><span>' + k + '</span><b>' + (neg && v ? '\u2212' : '') + money(Math.abs(v)) + '</b></div>';
      right =
        '<div class="rs-h">Your round <small>' + mine.sold + ' of ' + mine.offered + ' chips sold' + (mine.left ? ' \u00b7 ' + mine.left + ' left in stock' : '') + '</small></div>' +
        '<div class="pl">' + line('Sales', mine.revenue) + line('Chips made (' + mine.made + ' \u00d7 ' + money2(mine.unitCost) + ')', mine.chipCost, true) + line('Factory upkeep', mine.upkeep, true) + line('Interest', mine.interest, true) +
        '<div class="tot ' + (mine.profit >= 0 ? 'pos' : 'neg') + '"><span>Round profit</span><b>' + (mine.profit < 0 ? '\u2212' : '') + money(Math.abs(mine.profit)) + '</b></div></div>' +
        (mine.buildSpend || mine.demolishFee ? '<div class="cap-note" style="margin-top:8px">Upgrades this round: ' + money(mine.buildSpend) + (mine.demolishFee ? ' \u00b7 tear-down fee ' + money(mine.demolishFee) : '') + ' (half of upgrade spend stays in your worth).</div>' : '') +
        '<div class="cap-note" style="margin-top:6px">Cash ' + money(mine.capital) + (mine.debt ? ' \u00b7 loan ' + money(mine.debt) + ' of ' + money(mine.creditLimit) : '') + (mine.restructuring ? ' \u00b7 <span class="chg-up">restructuring</span>' : '') + '</div>';
    }
    right +=
      '<div class="rs-h" style="margin-top:14px">Standings <small>team worth</small></div><div class="standings">' +
      payload.results
        .slice()
        .sort((a, b) => b.worth - a.worth)
        .map((r, i) => {
          const start = (E && E.CONFIG.INITIAL_CAPITAL) || 5000;
          const series = [start].concat((lastHistory || []).filter((h) => !h.practice && h.round <= payload.round).map((h) => (h.results.find((x) => x.teamId === r.teamId) || {}).worth));
          if (payload.practice || !(lastHistory || []).some((h) => h.round === payload.round && !h.practice)) series.push(r.worth);
          return '<div class="st' + (r.teamId === myTeamId ? ' me' : '') + '"><span class="n">' + (i + 1) + '</span><span>' + escapeHtml(r.teamName) + '</span><span class="sp">' + Candles.deltaBars(series, 54, 18) + '</span><b>' + kmoney(r.worth) + '</b><span class="d ' + ((r.worthChange || 0) >= 0 ? 'chg-up' : 'chg-down') + '">' + ((r.worthChange || 0) >= 0 ? '+' : '') + kmoney(r.worthChange || 0) + '</span></div>';
        })
        .join('') +
      '</div>';
    setHTML(
      $('rs-body'),
      '<div><div class="rs-h">Apple\u2019s line</div><div class="rs-cap">Each bar is one offer: width = chips, height = value for money (price \u00f7 top price). Apple bought from the left until its order was full.</div>' +
        '<div class="queue"><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' + axis + bars + '</svg></div>' +
        '<table class="rs-table"><thead><tr><th>Company</th><th>Price</th><th>Value</th><th>Sold</th><th>Sales</th><th>Profit</th><th>Worth</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<div>' + right + '</div>'
    );
    $('pnl-results').hidden = false;
    setTimeout(() => {
      const el = $('pnl-results');
      const r = el.getBoundingClientRect();
      if (r.top < 0 || r.top > window.innerHeight * 0.45) bringIntoView(el, true);
    }, 150);
    const best = payload.results.slice().sort((a, b) => b.sold - a.sold)[0];
    if (mine && best && best.teamId === myTeamId && mine.sold > 0) setTimeout(() => triggerCelebration(mine.sold + ' chips, ' + money(mine.revenue) + ' in sales'), 1600);
  }

  // ---------- investor: the stake market ----------
  let stakeTarget = null;
  let stakeMsg = '';
  let stakeKey = null;
  // What a stake would be: the slice, what that slice is worth right after,
  // and - if the company keeps earning what it earned last round - roughly
  // what it would be worth after the last round.
  function stakePreview(t, amount) {
    const V = t.valuation;
    const f = (t.myPct || 0) / 100;
    const a = amount / V;
    const after = (f + a) / (1 + a);
    const worthNow = Math.max(0, t.companyValue + amount) * after - Math.max(0, t.companyValue) * f;
    const st = lastState || {};
    const roundsLeft = Math.max(1, (st.totalRounds || 6) - (st.round || 1) + 1);
    const later = Math.max(0, t.companyValue + amount + Math.max(0, t.lastProfit || 0) * roundsLeft) * after - Math.max(0, t.companyValue) * f;
    return { pct: after * 100, added: (after - f) * 100, worthNow, later, roundsLeft };
  }
  function renderStakePanel(payload, me) {
    const panel = $('stake-panel');
    const inv = payload.investing || {};
    const market = payload.stakeMarket;
    $('pnl-invest').hidden = !inv.enabled;
    $('iv-sub').textContent = inv.enabled ? (inv.open ? 'open now' : 'Briefing and Build, from round ' + (inv.firstRound || 2)) : '';
    // the investor's market is big and lit while it is open
    const ivOn = !!(inv.enabled && inv.open && amInvestor && market && payload.phase === 'round_active');
    if (ivOn && !document.body.classList.contains('investor-on')) {
      const pnl = $('pnl-invest');
      pnl.classList.remove('iv-open');
      void pnl.offsetWidth;
      pnl.classList.add('iv-open');
      Sound.reveal();
    }
    document.body.classList.toggle('investor-on', ivOn);
    if (!inv.enabled || payload.phase !== 'round_active') {
      panel.hidden = true;
      return;
    }
    const myStakes = (me.stakes || []).map((s) => escapeHtml(s.teamName) + ' ' + s.pct + '% (' + kmoney(s.value) + ')').join(' · ');
    const holders = (me.holders || []).map((h) => escapeHtml(h.teamName) + ' ' + h.pct + '%').join(' · ');
    const footer = (myStakes ? '<div class="sp-mine"><span>Your stakes</span>' + myStakes + '</div>' : '') + (holders ? '<div class="sp-mine"><span>Investors in you</span>' + holders + '</div>' : '');
    if (!inv.open) {
      panel.hidden = !footer;
      panel.className = 'stake-panel compact';
      setHTML(panel, footer);
      stakeKey = null;
      return;
    }
    if (!amInvestor || !market) {
      panel.hidden = false;
      panel.className = 'stake-panel compact';
      setHTML(panel, '<div class="sp-line">' + Icons.dollar + '<span>Open until Build ends. Investor: <b>' + escapeHtml(payload.investorName || '') + '</b>.</span></div>' + footer);
      stakeKey = null;
      return;
    }
    panel.hidden = false;
    panel.className = 'stake-panel';
    const targets = market.targets.slice().sort((a, b) => b.worth - a.worth);
    if (stakeTarget && !targets.some((t) => t.teamId === stakeTarget && t.ahead && !t.capped)) stakeTarget = null;
    const done = !!me.investorDone;
    const holdings = market.holdings || [];
    const owners = market.buybacks || [];
    const key = JSON.stringify([targets.map((t) => [t.teamId, t.ahead, t.maxAmount, t.myPct, t.valuation]), market.budget, stakeTarget, done, payload.stage, holdings, owners, market.cash]);
    if (key === stakeKey) return; // nothing changed: keep what the investor is typing
    stakeKey = key;
    const prevAmount = $('sp-amount') ? $('sp-amount').value : '';
    panel.__html = null; // the full market is managed by stakeKey below
    const rows = targets
      .map((t) => {
        const usable = t.ahead && !t.capped && t.maxAmount >= 100;
        const why = !t.ahead ? 'Not ahead of you' : t.capped ? 'No shares left for you' : t.maxAmount < 100 ? 'Over your budget' : '$1,000 buys ' + t.pctPer1000 + '%';
        return (
          '<button type="button" class="sp-row' + (usable ? '' : ' off') + (stakeTarget === t.teamId ? ' sel' : '') + '" data-stake="' + escapeHtml(t.teamId) + '"' + (usable && !done ? '' : ' disabled') + '>' +
          '<span class="sp-dot" style="background:' + colorFor(t.teamId) + '"></span>' +
          '<span class="sp-main"><span class="sp-name">' + escapeHtml(t.teamName) + '</span><span class="sp-meta">Worth ' + kmoney(t.worth) + ' · last profit ' + kmoney(t.lastProfit) + (t.myPct ? ' · you own ' + t.myPct + '%' : '') + '</span></span>' +
          '<span class="sp-price">' + escapeHtml(why) + '</span>' +
          '</button>'
        );
      })
      .join('');
    const sel = targets.find((t) => t.teamId === stakeTarget);
    const maxNow = sel ? Math.min(sel.maxAmount, market.budget) : market.budget;
    panel.innerHTML =
      '<div class="sp-you">' + Icons.dollar + '<span>You\u2019re the investor: <b>buy stakes until Build ends</b></span></div>' +
      '<div class="sp-head"><div><div class="sp-title">' + Icons.dollar + 'Stake market</div><div class="sp-sub">Buy into a company worth more than yours. 10%+ = a board seat.</div></div>' +
      '<div class="sp-budget"><i>Left this round</i><b>' + money(market.budget) + '</b></div></div>' +
      '<div class="sp-list">' + rows + '</div>' +
      (sel && !done
        ? '<form class="sp-buy" id="sp-form" novalidate>' +
          '<label class="dc-f"><span>Amount in ' + escapeHtml(sel.teamName) + ' (max ' + money(maxNow) + ')</span><input id="sp-amount" type="text" inputmode="numeric" maxlength="6" autocomplete="off" placeholder="1000"></label>' +
          '<div class="sp-quick">' + [500, 1000].filter((v) => v <= maxNow).map((v) => '<button type="button" class="btn btn-sm btn-ghost" data-amt="' + v + '">' + money(v) + '</button>').join('') + '<button type="button" class="btn btn-sm btn-ghost" data-amt="' + maxNow + '">Max</button></div>' +
          '<div class="sp-preview" id="sp-preview"></div>' +
          '<button class="btn btn-primary btn-block" id="sp-buy" type="submit">Invest</button>' +
          '</form>'
        : '<div class="sp-hint">' + (done ? 'Done for this round.' : targets.some((t) => t.ahead) ? 'Tap a company ahead of you.' : 'Nobody is ahead of you: nothing to buy' + (owners.length ? '. You can buy back your shares below.' : '.')) + '</div>') +
      ownSections(holdings, owners, market, done) +
      '<div class="sp-msg" id="sp-msg" role="status">' + escapeHtml(stakeMsg) + '</div>' +
      '<button class="btn btn-ghost btn-sm btn-block" id="sp-done" type="button">' + (done ? 'Reopen the stake market' : 'Done investing this round') + '</button>' +
      footer;
    const amt = $('sp-amount');
    if (amt) {
      digitsOnly(amt, 6);
      amt.value = prevAmount;
      amt.addEventListener('input', updateStakePreview);
      updateStakePreview();
    }
  }
  // Stakes you hold (sell to outside investors, 10% fee) and owners of your
  // company (buy back at today's share price). Neither in the round of the purchase.
  function ownSections(holdings, owners, market, done) {
    const seat = '<span class="seat-tag" title="10% or more: sees that company\u2019s plans">Seat</span>';
    let html = '';
    if (holdings.length)
      html +=
        '<div class="sp-sec"><h5>Your stakes</h5>' +
        holdings
          .map((h) => {
            const off = done || h.lockedThisRound;
            return (
              '<div class="sp-own"><span class="sp-dot" style="background:' + colorFor(h.teamId) + '"></span>' +
              '<span class="so-main">' + escapeHtml(h.teamName) + ' ' + h.pct + '%' + (h.boardSeat ? seat : '') +
              '<small>Worth ' + money(h.value) + (h.lockedThisRound ? ' \u00b7 bought this round, can be sold from next round' : ' \u00b7 selling it all pays ' + money(h.payout) + ' (10% fee)') + '</small></span>' +
              '<span class="so-act"><button type="button" class="btn btn-sm btn-ghost" data-sell="' + escapeHtml(h.teamId) + '" data-pct="' + h.pct / 2 + '"' + (off ? ' disabled' : '') + '>Sell half</button>' +
              '<button type="button" class="btn btn-sm" data-sell="' + escapeHtml(h.teamId) + '" data-pct="all"' + (off ? ' disabled' : '') + '>Sell all</button></span></div>'
            );
          })
          .join('') +
        '</div>';
    if (owners.length)
      html +=
        '<div class="sp-sec"><h5>Owners of your company</h5>' +
        owners
          .map((o) => {
            const off = done || o.lockedThisRound || o.cost > (market.cash || 0);
            const why = o.lockedThisRound ? 'bought in this round, can be bought out from next round' : o.cost > (market.cash || 0) ? 'buying back costs ' + money(o.cost) + ', more than your cash' : 'buying back costs ' + money(o.cost) + ' (today\u2019s share price)';
            return (
              '<div class="sp-own"><span class="sp-dot" style="background:' + (o.holderId === '_market' ? 'var(--ink-dim)' : colorFor(o.holderId)) + '"></span>' +
              '<span class="so-main">' + escapeHtml(o.holderName) + ' ' + o.pct + '%' + (o.boardSeat ? seat : '') + '<small>' + why + '</small></span>' +
              '<span class="so-act"><button type="button" class="btn btn-sm" data-buyback="' + escapeHtml(o.holderId) + '"' + (off ? ' disabled' : '') + '>Buy back</button></span></div>'
            );
          })
          .join('') +
        '</div>';
    return html;
  }
  function updateStakePreview() {
    const st = lastState;
    const market = st && st.stakeMarket;
    const sel = market && market.targets.find((t) => t.teamId === stakeTarget);
    const out = $('sp-preview');
    const btn = $('sp-buy');
    if (!sel || !out) return;
    const n = readWhole($('sp-amount').value);
    const maxNow = Math.min(sel.maxAmount, market.budget);
    if (n == null || n < 100) {
      out.innerHTML = 'From $100 up to ' + money(maxNow) + '.';
      btn.disabled = true;
      btn.textContent = 'Invest';
      return;
    }
    const amount = Math.min(n, maxNow);
    const p = stakePreview(sel, amount);
    const gain = p.later - amount;
    out.innerHTML =
      (n > maxNow ? '<span class="neg">The most you can put in is ' + money(maxNow) + '.</span> ' : '') +
      'You\u2019d own <b>' + p.pct.toFixed(1) + '%</b> of ' + escapeHtml(sel.teamName) + (p.pct >= 9.95 ? ' (a board seat)' : '') + ': worth <b>' + money(p.worthNow) + '</b> right after (you pay extra for their growth). ' +
      (sel.lastProfit > 0
        ? 'If they keep earning what they made last round (' + money(sel.lastProfit) + '), about <b>' + money(p.later) + '</b> after round ' + (lastState ? lastState.totalRounds : 6) + ' <span class="' + (gain >= 0 ? 'pos' : 'neg') + '">(' + (gain >= 0 ? '+' : '') + money(gain) + ')</span>.'
        : 'They made no profit last round, so this only pays off if that changes.');
    btn.disabled = false;
    btn.textContent = 'Invest ' + money(amount) + ' in ' + sel.teamName;
  }
  $('stake-panel').addEventListener('click', (e) => {
    const row = e.target.closest('[data-stake]');
    if (row && !row.disabled) {
      stakeTarget = stakeTarget === row.dataset.stake ? null : row.dataset.stake;
      stakeMsg = '';
      stakeKey = null;
      Sound.click();
      if (lastState) renderStakePanel(lastState, meOf(lastState));
      if ($('sp-amount')) $('sp-amount').focus();
      return;
    }
    const q = e.target.closest('[data-amt]');
    if (q) {
      $('sp-amount').value = q.dataset.amt;
      updateStakePreview();
      return;
    }
    const sell = e.target.closest('[data-sell]');
    if (sell && !sell.disabled) {
      const m = lastState && lastState.stakeMarket;
      const h = m && (m.holdings || []).find((x) => x.teamId === sell.dataset.sell);
      if (!h) return;
      const all = sell.dataset.pct === 'all';
      const pct = all ? h.pct : Math.round(Number(sell.dataset.pct) * 10) / 10;
      const pays = all ? h.payout : Math.floor(h.payout / 2);
      showConfirm(
        'Sell ' + (all ? 'all ' : '') + pct + '% of ' + h.teamName + '?',
        'Outside investors pay about ' + money(pays) + ': what it is worth now minus the 10% fee. The cash is yours at once' + (h.boardSeat && (all || pct < 10) ? ', and you lose your board seat' : '') + '.',
        'Sell',
        () =>
          act('STAKE_SELL', { targetTeamId: h.teamId, pct: all ? 'all' : pct }, (res) => {
            stakeMsg = res && res.ok ? 'Sold ' + res.pct + '% of ' + h.teamName + ' for ' + money(res.payout) + '.' : (res && res.error) || 'Could not sell.';
            stakeKey = null;
            if (res && res.ok) {
              Sound.buy();
              flashPanel($('pnl-invest'));
            }
            else Sound.error();
            if (lastState) renderStakePanel(lastState, meOf(lastState));
          }),
        { neutral: true }
      );
      return;
    }
    const bb = e.target.closest('[data-buyback]');
    if (bb && !bb.disabled) {
      const m = lastState && lastState.stakeMarket;
      const o = m && (m.buybacks || []).find((x) => x.holderId === bb.dataset.buyback);
      if (!o) return;
      showConfirm(
        'Buy back ' + o.pct + '% from ' + o.holderName + '?',
        'Your company pays ' + money(o.cost) + ', today\u2019s share price (what a new investor would pay)' + (o.holderId === '_market' ? '' : ', to ' + o.holderName) + '. You own that part again' + (o.boardSeat ? ' and they lose their board seat' : '') + '.',
        'Buy back',
        () =>
          act('STAKE_BUYBACK', { holderId: o.holderId, pct: 'all' }, (res) => {
            stakeMsg = res && res.ok ? 'Bought back ' + res.pct + '% for ' + money(res.cost) + '.' : (res && res.error) || 'Could not buy back.';
            stakeKey = null;
            if (res && res.ok) {
              Sound.buy();
              flashPanel($('pnl-invest'));
            }
            else Sound.error();
            if (lastState) renderStakePanel(lastState, meOf(lastState));
          }),
        { neutral: true }
      );
      return;
    }
    if (e.target.closest('#sp-done')) {
      const me = meOf(lastState);
      act('INVESTOR_DONE', { done: !(me && me.investorDone) }, (res) => {
        if (res && res.ok) Sound.click();
      });
    }
  });
  $('stake-panel').addEventListener('submit', (e) => {
    e.preventDefault();
    const st = lastState;
    const sel = st && st.stakeMarket && st.stakeMarket.targets.find((t) => t.teamId === stakeTarget);
    if (!sel) return;
    const n = readWhole($('sp-amount').value);
    if (n == null) return;
    const maxNow = Math.min(sel.maxAmount, st.stakeMarket.budget);
    const amount = Math.min(n, maxNow);
    const p = stakePreview(sel, amount);
    showConfirm(
      'Invest ' + money(amount) + ' in ' + sel.teamName + '?',
      'The cash goes into ' + sel.teamName + ' and you own about ' + p.pct.toFixed(1) + '% of it' + (p.pct >= 9.95 ? ', with a board seat' : '') + '. From next round you can sell it to outside investors (10% fee), and ' + sel.teamName + ' can buy it back at its share price.',
      'Invest',
      () => {
        act('STAKE_BUY', { targetTeamId: sel.teamId, amount }, (res) => {
          if (!res || !res.ok) {
            stakeMsg = (res && res.error) || 'The investment did not go through.';
            Sound.error();
          } else {
            stakeMsg = 'Done: you now own ' + res.pct + '% of ' + sel.teamName + '.';
            Sound.buy();
          }
          stakeKey = null;
          if (lastState) renderStakePanel(lastState, meOf(lastState));
        });
      },
      { neutral: true }
    );
  });

  // ---------- chat ----------
  const unread = { team: 0, global: 0 };
  function chatLogEl(channel) {
    return $(channel === 'global' ? 'chat-log-global' : 'chat-log-team');
  }
  function appendRow(log, row) {
    const empty = log.querySelector('.chat-empty');
    if (empty) empty.remove();
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    log.appendChild(row);
    while (log.childElementCount > 160) log.firstElementChild.remove();
    if (near || row.classList.contains('mine')) log.scrollTop = log.scrollHeight;
  }
  function appendChatBubble(msg) {
    const log = chatLogEl(msg.channel);
    const row = document.createElement('div');
    const isHost = msg.name === 'HOST' && !msg.teamId;
    const mine = msg.channel === 'team' ? msg.name === myMemberName : msg.teamId === myTeamId && msg.actor === myMemberName;
    row.className = 'chat-msg' + (isHost ? ' host' : '') + (mine ? ' mine' : '');
    const color = msg.channel === 'team' ? colorFor(msg.name) : colorFor(msg.teamId || msg.name);
    const who = isHost ? 'Host' : msg.channel === 'team' ? escapeHtml(msg.name) : escapeHtml(msg.name) + (msg.actor ? ' <small>' + escapeHtml(msg.actor) + '</small>' : '');
    row.innerHTML = '<span class="who" style="color:' + color + '">' + who + '</span><span class="txt">' + escapeHtml(msg.text) + '</span>';
    appendRow(log, row);
  }
  function appendKillfeed(msg) {
    const log = chatLogEl(msg.channel);
    const row = document.createElement('div');
    row.className = 'chat-msg system act-' + (msg.actionType || '');
    const icon = Icons[ACTION_ICON[msg.actionType]] || Icons.trending;
    row.innerHTML = '<span class="act-icon">' + icon + '</span><span><b>' + escapeHtml(msg.name) + '</b>' + (msg.actor ? ' (' + escapeHtml(msg.actor) + ')' : '') + ' ' + escapeHtml(msg.text) + '</span>';
    appendRow(log, row);
  }
  // A teammate's proposal, with a Use button for the captain.
  function appendProposal(msg) {
    const row = document.createElement('div');
    row.className = 'chat-msg proposal';
    row.dataset.stage = msg.proposal.stage;
    row.dataset.round = msg.proposal.round;
    row.innerHTML =
      '<span class="act-icon">' + Icons.send + '</span><span class="txt"><b>' + escapeHtml(msg.name) + '</b> proposes <b class="pv">' + escapeHtml(msg.proposal.label || '') + '</b></span>' +
      '<button class="btn btn-sm btn-primary use-btn" type="button">Use</button>';
    row.querySelector('.use-btn').addEventListener('click', () => useProposal(msg.proposal, row));
    appendRow(chatLogEl('team'), row);
    refreshUseButtons();
  }
  function useProposal(p, row) {
    if (!amCaptain) return;
    Sound.click();
    if (p.stage === 'draft') {
      act('DRAFT_PICK', { strategy: p.raw }, (res) => {
        if (res && !res.ok && res.error) appendNotice(res.error, 'bad');
      });
    } else {
      act('TEAM_PICK', { choice: p.raw }, (res) => {
        if (!res || !res.ok) appendNotice((res && res.error) || 'That proposal can\u2019t be used now.', 'bad');
      });
    }
    if (row) row.classList.add('used');
  }
  // "Use" only makes sense for the captain, in the phase it was made for.
  function refreshUseButtons() {
    const st = lastState;
    const now = st ? (st.phase === 'draft' ? 'draft:0' : st.phase === 'round_active' ? st.stage + ':' + st.round : '') : '';
    const me = meOf(st);
    const closed = !me || (st.phase === 'draft' ? me.draftLocked : st.stage === 'pricing' ? me.locked : me.ready);
    document.querySelectorAll('#chat-log-team .chat-msg.proposal').forEach((r) => {
      const live = amCaptain && !closed && r.dataset.stage + ':' + r.dataset.round === now;
      r.classList.toggle('live', live);
      const b = r.querySelector('.use-btn');
      if (b) b.hidden = !live;
    });
  }
  function appendNotice(text, tone) {
    if (tone === 'bad') Sound.error();
    const row = document.createElement('div');
    row.className = 'chat-msg notice' + (tone ? ' ' + tone : '');
    row.textContent = text;
    appendRow(chatLogEl(activeChannel === 'global' ? 'global' : 'team'), row);
    if (activeChannel === 'contrib') switchChannel('team');
    openChatSheet(false);
  }
  function routeChatMessage(msg, replay) {
    if (msg.kind === 'system') appendKillfeed(msg);
    else if (msg.kind === 'proposal' && msg.proposal) appendProposal(msg);
    else if (msg.kind === 'notice' || msg.kind === 'confirm') {
      const row = document.createElement('div');
      row.className = 'chat-msg notice ' + (msg.kind === 'confirm' ? 'good' : '');
      row.innerHTML = '<span class="act-icon">' + (msg.kind === 'confirm' ? Icons.check : Icons.trending) + '</span><span>' + escapeHtml(msg.text) + '</span>';
      appendRow(chatLogEl('team'), row);
    } else appendChatBubble(msg);
    if (replay) return;
    const ch = msg.channel === 'global' ? 'global' : 'team';
    const sheetClosed = isSheetMode() && !document.body.classList.contains('chat-open');
    if (ch !== activeChannel || sheetClosed) {
      if (msg.kind !== 'system') unread[ch] += 1;
      renderBadges();
    }
    if (ch === 'team' && msg.kind !== 'system') {
      $('csb-last').textContent = (msg.name ? msg.name + ': ' : '') + (msg.kind === 'proposal' && msg.proposal ? 'proposes ' + msg.proposal.label : msg.text);
      if (msg.kind === 'proposal' && amCaptain) {
        Sound.tick();
        if (window.Juice) Juice.squish($('panel-comms'));
      }
    }
  }
  function renderBadges() {
    const set = (id, n) => {
      const el = $(id);
      el.textContent = n > 9 ? '9+' : n || '';
      el.classList.toggle('on', n > 0);
    };
    set('badge-team', unread.team);
    set('badge-global', unread.global);
    set('csb-badge', unread.team + unread.global);
  }
  function updateChatComposer() {
    document.querySelectorAll('.channel-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.channel === activeChannel));
    const isChat = activeChannel !== 'contrib';
    $('comms-chat').style.display = isChat ? '' : 'none';
    $('comms-contrib').style.display = isChat ? 'none' : '';
    refreshUseButtons();
    if (!isChat) return;
    chatLogEl('team').style.display = activeChannel === 'team' ? '' : 'none';
    chatLogEl('global').style.display = activeChannel === 'global' ? '' : 'none';
    $('chat-input').placeholder = activeChannel === 'team' ? 'Message your team' : 'Message every company';
    $('quick-chips').hidden = activeChannel !== 'team';
  }
  function switchChannel(channel) {
    activeChannel = ['team', 'global', 'contrib'].includes(channel) ? channel : 'team';
    if (activeChannel !== 'contrib') {
      unread[activeChannel] = 0;
      renderBadges();
      const log = chatLogEl(activeChannel);
      log.scrollTop = log.scrollHeight;
    }
    updateChatComposer();
  }
  function sendChatText(text, channel) {
    text = String(text || '').trim();
    if (!text) return;
    Sound.tick();
    act('CHAT_MESSAGE', { channel: channel || (activeChannel === 'global' ? 'global' : 'team'), text });
  }
  function sendChat() {
    const input = $('chat-input');
    sendChatText(input.value);
    input.value = '';
  }
  // One-tap messages for the phase that is open.
  const QUICK = {
    lobby: ['Hi team!', 'Ready when you are'],
    draft: ['Cash Reserve?', 'Innovator?', 'Mass Producer?', 'Agreed'],
    briefing: ['What does the news change?', 'Upgrade this round?', 'Save cash this round', 'Agreed'],
    invest: ['Tech +1', 'Factory +1', 'Skip upgrades', 'Agreed'],
    produce: ['Make more', 'Make less', 'Full factory', 'Agreed'],
    pricing: ['Go lower', 'Go higher', 'Lock in now', 'Wait and watch', 'Agreed'],
    stakes: ['Invest in the leader?', 'Keep the cash']
  };
  let quickKey = null;
  function renderQuickChips(st, me) {
    const phase = st ? st.phase : 'lobby';
    let set = phase === 'draft' ? QUICK.draft : phase === 'round_active' ? QUICK[st.stage] || [] : phase === 'lobby' ? QUICK.lobby : [];
    if (phase === 'round_active' && st.investing && st.investing.open) set = set.concat(QUICK.stakes);
    const solo = me && (me.members || []).length <= 1;
    const key = set.join('|') + solo;
    if (key === quickKey) return;
    quickKey = key;
    setHTML($('quick-chips'), solo ? '' : set.map((t) => '<button type="button" class="qc">' + escapeHtml(t) + '</button>').join(''));
  }
  $('quick-chips').addEventListener('click', (e) => {
    const b = e.target.closest('.qc');
    if (b) sendChatText(b.textContent, 'team');
  });
  $('btn-chat-send').addEventListener('click', sendChat);
  $('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendChat();
  });
  document.querySelectorAll('.channel-tab').forEach((btn) =>
    btn.addEventListener('click', () => {
      Sound.click();
      switchChannel(btn.dataset.channel);
    })
  );
  // Phones: the chat is a sheet docked at the bottom.
  function isSheetMode() {
    return window.matchMedia('(max-width: 860px)').matches;
  }
  function openChatSheet(toggle) {
    if (!isSheetMode()) return;
    const open = toggle ? !document.body.classList.contains('chat-open') : true;
    document.body.classList.toggle('chat-open', open);
    $('chat-sheet-bar').setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && activeChannel !== 'contrib') {
      unread[activeChannel] = 0;
      renderBadges();
      const log = chatLogEl(activeChannel);
      log.scrollTop = log.scrollHeight;
    }
  }
  $('chat-sheet-bar').addEventListener('click', () => openChatSheet(true));

  // ---------- results ----------
  function triggerCelebration(text) {
    Sound.victory();
    const overlay = $('celebration-overlay');
    const rain = $('money-rain');
    rain.innerHTML = '';
    for (let i = 0; i < 28; i++) {
      const span = document.createElement('span');
      span.className = 'money-particle' + (i % 3 === 0 ? ' alt' : '');
      span.style.left = Math.random() * 100 + '%';
      span.style.animationDuration = 1.6 + Math.random() * 1.4 + 's';
      span.style.animationDelay = Math.random() * 0.6 + 's';
      rain.appendChild(span);
    }
    $('celebration-title').innerHTML = '<span class="icon-slot">' + Icons.star + '</span>Your team sold the most this round';
    $('celebration-sub').textContent = text;
    overlay.classList.add('active');
    setTimeout(() => {
      overlay.classList.remove('active');
      rain.innerHTML = '';
    }, 3200);
  }
  function renderRoundContribution(round) {
    const el = $('res-contrib');
    if (!el) return;
    const me = meOf(lastState);
    if (!me) return setHTML(el, '');
    const html = (me.members || [])
      .map((m) => {
        const acts = ((m.contribution && m.contribution.recent) || []).filter((e) => e.round === round);
        return (
          '<div class="contrib-row open"><div class="contrib-top"><span class="nm">' + escapeHtml(m.memberName) + '</span>' +
          (m.memberName === myMemberName ? '<span class="badge badge-you">You</span>' : '') +
          '<span class="pts" style="margin-left:auto">' + acts.length + ' action' + (acts.length === 1 ? '' : 's') + '</span></div>' +
          '<div class="contrib-log">' + (acts.length ? acts.map((e) => '<div>' + escapeHtml(e.text) + '</div>').join('') : '<div>No decisions this round</div>') + '</div></div>'
        );
      })
      .join('');
    setHTML(el, html);
  }
  // ---------- game over ----------
  let lastCandles = null;
  function renderCupOutcome(c) {
    const box = $('final-cup');
    const mine = c && c.teams ? c.teams[myTeamId] : null;
    box.hidden = !mine;
    if (!mine) return;
    cupInfo = Object.assign({}, cupInfo || {}, { tournamentId: c.tournamentId });
    const ord = (n) => n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');
    let title;
    let text;
    if (c.isFinal) {
      title = mine.place === 1 ? 'Champions of ' + c.tournamentName : ord(mine.place) + ' place in ' + c.tournamentName;
      text = mine.prize ? 'Prize: <span class="prize">' + escapeHtml(mine.prize) + '</span>' : 'The Final is over. Well played.';
    } else if (mine.advanced) {
      title = 'You move on to the ' + (c.nextStageName || 'next stage');
      text = ord(mine.place) + ' of ' + c.of + ' in ' + escapeHtml(c.matchLabel) + '. Your next match is on MSX Cup.';
    } else {
      title = mine.disqualified ? 'Disqualified' : 'Your run ends here';
      text = ord(mine.place) + ' of ' + c.of + ' in ' + escapeHtml(c.matchLabel) + '. The top ' + (c.advance || 4) + ' moved on.';
    }
    box.className = 'cup-outcome' + (c.isFinal || mine.advanced ? '' : ' out');
    box.innerHTML = '<h2>' + escapeHtml(title) + '</h2><p>' + text + '</p><a class="btn btn-ghost btn-sm" href="' + cupHome() + '">Back to MSX Cup</a>';
  }
  function renderGameOver(payload) {
    if (payload.cup) renderCupOutcome(Object.assign({ advance: (cupInfo && cupInfo.advance) || 4 }, payload.cup));
    // in a tournament the result banner has the way back; no second exit
    $('btn-leave-room-final').style.display = payload.cup && !$('final-cup').hidden ? 'none' : '';
    if (payload.winner && payload.winner.teamId === myTeamId) Sound.victory();
    else Sound.results();
    $('final-winner-banner').textContent = payload.winner ? payload.winner.teamName + ' wins' : 'Game over';
    $('final-leaderboard').innerHTML = payload.leaderboard
      .map((t, idx) => {
        // a tournament match ranks teams only; its bots show no place
        const rank = payload.cup ? t.place || null : idx + 1;
        const mvp = (t.contributions || []).slice().sort((a, b) => b.total - a.total)[0];
        const parts = ['Company ' + money(t.ownValue) + ' (' + (t.capital < 0 ? 'loan ' + money(-t.capital) : 'cash ' + money(t.capital)) + ', ' + t.inventory + ' chips, Tech ' + t.techLevel + ' · Factory ' + t.capacityLevel + ')'];
        if (t.stakesValue) parts.push('+ stakes ' + money(t.stakesValue));
        if (t.outsidePct) parts.push('\u2212 ' + t.outsidePct + '% owned by investors');
        return (
          '<div class="leaderboard-row' + (rank === 1 ? ' first' : '') + (rank ? '' : ' unranked') + '">' +
          '<div class="rank">' + (rank === 1 ? Icons.star : '') + (rank || '\u2013') + '</div>' +
          '<div class="name"><b>' + escapeHtml(t.teamName) + '</b>' + (t.teamId === myTeamId ? ' <span class="badge badge-you">You</span>' : '') + (t.isBot ? ' <span class="badge badge-bot">' + Icons.bot + 'Bot</span>' : '') +
          '<div class="breakdown">' + escapeHtml(parts.join(' ')) + (t.totals ? ' · revenue ' + money(t.totals.revenue) : '') + (mvp && mvp.total > 0 ? ' · MVP ' + escapeHtml(mvp.memberName) : '') + '</div></div>' +
          '<div class="value">' + money(t.worth) + '</div></div>'
        );
      })
      .join('');
    const mine = payload.leaderboard.find((t) => t.teamId === myTeamId);
    const fc = $('final-contrib');
    if (mine && mine.contributions && mine.contributions.length) {
      const sorted = mine.contributions.slice().sort((a, b) => b.total - a.total);
      const total = sorted.reduce((s, m) => s + m.total, 0);
      fc.innerHTML = sorted.map((m, i) => contribRowHtml({ memberName: m.memberName, contribution: m }, total, { mvp: i === 0 && m.total > 0 && sorted.length > 1 })).join('');
    } else fc.innerHTML = '<div class="empty-state">No contribution data.</div>';
    lastHistory = payload.history || [];
    lastCandles = payload.candles || null;
    renderCharts(lastHistory);
  }
  function renderCharts(history) {
    ['chart-value', 'chart-price'].forEach((id) => ($(id).innerHTML = ''));
    if (!history || !history.length || typeof Candles === 'undefined') return;
    const rounds = history.length;
    const teamIds = [], teamMeta = {};
    history.forEach((h) =>
      h.results.forEach((r) => {
        if (!(r.teamId in teamMeta)) teamIds.push(r.teamId);
        teamMeta[r.teamId] = r.teamName;
      })
    );
    const pick = (id, f) => history.map((h) => {
      const r = h.results.find((x) => x.teamId === id);
      return r ? f(r) : null;
    });
    Candles.board(
      $('chart-value'),
      teamIds.map((id) => {
        const srv = lastCandles && lastCandles[id];
        const candles = srv && srv.length ? srv.map((c) => ({ x: c.round, o: c.o, h: c.h, l: c.l, c: c.c, v: c.sold })) : Candles.fromSeries(pick(id, (r) => r.worth), { offset: 1 });
        return { id, name: teamMeta[id], color: colorFor(id), me: id === myTeamId, candles };
      }),
      { slots: rounds + 1, labels: ['Start'].concat(history.map((h) => 'R' + h.round)), height: 120, minSpan: 500, fmt: kmoney }
    );
    Candles.board(
      $('chart-price'),
      teamIds.map((id) => ({ id, name: teamMeta[id], color: colorFor(id), me: id === myTeamId, candles: Candles.fromSeries(pick(id, (r) => r.price)) })),
      { slots: rounds, labels: history.map((h) => 'R' + h.round), height: 96, minSpan: 10, fmt: (v) => '$' + Math.round(v), change: 'abs' }
    );
    const mp = $('chart-mp');
    if (mp) Candles.chart(mp, Candles.fromSeries(history.map((h) => h.marketPrice)), { slots: rounds, labels: history.map((h) => 'R' + h.round), minSpan: 10, fmt: (v) => '$' + Math.round(v) });
  }
  function downloadMatchCSV() {
    if (!lastHistory || !lastHistory.length) return;
    const rows = [['round', 'appleOrder', 'filledAtValue', 'marketPrice', 'news', 'company', 'price', 'bestValue', 'shareOfOrder', 'offered', 'sold', 'revenue', 'chipsMade', 'unitCost', 'chipCost', 'upkeep', 'interest', 'profit', 'upgrades', 'unsold', 'cash', 'debt', 'restructuring', 'tech', 'factory', 'factoryNext', 'companyValue', 'worth', 'ownedByInvestorsPct']];
    lastHistory.forEach((h) =>
      h.results.forEach((r) => rows.push([h.round, h.order, h.marginalValue, h.marketPrice, h.shock ? h.shock.title : '', r.teamName, r.price, r.bestValue, r.share, r.offered, r.sold, r.revenue, r.made, r.unitCost, r.chipCost, r.upkeep, r.interest, r.profit, r.buildSpend, r.left, r.capital, r.debt, r.restructuring ? 'yes' : 'no', r.techLevel, r.capacityLevel, r.capacityNext, r.companyValue, r.worth, r.outsidePct]))
    );
    const csv = rows.map((row) => row.map((cell) => { const s = String(cell == null ? '' : cell); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'msx-match-' + (myRoomCode || 'data') + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
  $('btn-download-csv').addEventListener('click', downloadMatchCSV);

  // ---------- strategy draft ----------
  const STRAT_KEYS = ['cost', 'innovator', 'scale'];
  let draftStrategies = null;
  let draftRevealed = false;
  function buildStrategyCards() {
    const wrap = $('strategy-cards');
    if (wrap.dataset.built) return;
    const strategies = draftStrategies || {};
    wrap.innerHTML = STRAT_KEYS.map((k, i) => {
      const s = strategies[k] || { name: k, desc: '', bonus: '' };
      return (
        '<button type="button" class="strat-card" data-strategy="' + k + '" style="--i:' + i + '">' +
        '<span class="sc-art">' + Art.card(k) + '</span>' +
        '<span class="sc-name">' + escapeHtml(s.name) + '</span>' +
        '<span class="sc-bonus">' + escapeHtml(s.bonus) + '</span>' +
        '<span class="sc-desc">' + escapeHtml(s.desc) + '</span>' +
        '<span class="sc-by"></span>' +
        '</button>'
      );
    }).join('');
    wrap.dataset.built = '1';
  }
  function renderDraft(payload) {
    if (payload.strategies) draftStrategies = payload.strategies;
    if (!draftStrategies) return;
    buildStrategyCards();
    draftRevealed = !!payload.draftRevealed;
    const me = meOf(payload);
    if (!me) return;
    amCaptain = !!payload.amCaptain;
    amInvestor = !!payload.amInvestor;
    myPosition = payload.myPosition || null;
    const d = me.draft || { list: [], pick: null };
    const solo = (me.members || []).length <= 1;
    document.querySelectorAll('#strategy-cards .strat-card').forEach((c) => {
      const k = c.dataset.strategy;
      const picked = me.strategy === k;
      c.classList.toggle('picked', picked);
      c.classList.toggle('locked', !!me.draftLocked && picked);
      c.classList.toggle('dim', !!me.draftLocked && !picked);
      c.disabled = !!me.draftLocked;
      c.setAttribute('aria-pressed', picked ? 'true' : 'false');
      const by = d.list.filter((v) => v.choice === k).map((v) => (v.memberName === myMemberName ? 'You' : v.memberName));
      c.querySelector('.sc-by').textContent = me.draftLocked && picked ? 'Locked in' : (picked && !solo ? 'Captain\u2019s pick' + (by.length ? ' · ' : '') : '') + (by.length ? 'Proposed by ' + by.join(', ') : '');
    });
    const lockBtn = $('btn-draft-lock');
    lockBtn.classList.toggle('not-mine', !amCaptain && !me.draftLocked);
    lockBtn.disabled = !amCaptain || !me.strategy || !!me.draftLocked;
    $('btn-draft-lock-label').textContent = me.draftLocked ? 'Strategy locked' : !amCaptain ? 'Captain ' + (payload.captainName || '') + ' locks it in' : me.strategy ? 'Lock in ' + draftStrategies[me.strategy].name : 'Pick a card first';
    $('draft-hint').textContent = draftRevealed
      ? 'Bonuses applied. Round 1 is about to open.'
      : me.draftLocked
        ? 'Locked. Waiting for the other companies.'
        : solo
          ? 'No pick by the deadline means a random card.'
          : amCaptain
            ? 'Tap a card to pick it; teammates\u2019 proposals show on the cards and in the chat. No pick means the most-proposed card, or a random one.'
            : 'Tap a card to propose it. The captain locks it in.';
    $('draft-lineup').__next = (me.members || [])
      .map((m) => {
        const pos = m.position || 'advisor';
        return '<div class="dl-row' + (m.memberName === myMemberName ? ' me' : '') + '">' + Art.emblem(POS_EMBLEM[pos] || 'intel', { size: 40 }) + '<div><div class="dl-name">' + escapeHtml(m.memberName) + '</div><div class="dl-role">' + (pos === 'advisor' ? 'Advisor' : POS[pos].name) + '</div></div></div>';
      })
      .join('');
    setHTML($('draft-lineup'), $('draft-lineup').__next);
    $('draft-rivals').__next = payload.teams
      .filter((t) => t.teamId !== myTeamId)
      .map((t, i) => {
        const shown = draftRevealed && t.strategy;
        return (
          '<div class="dr-row' + (t.draftLocked ? ' locked' : '') + (shown ? ' shown' : '') + '" style="--i:' + i + ';--c:' + colorFor(t.teamId) + '">' +
          '<span class="dr-sym">' + escapeHtml(symbolFor(t.teamName)) + '</span>' +
          '<div class="dr-main"><div class="dr-name">' + escapeHtml(t.teamName) + '</div>' +
          '<div class="dr-state">' + (shown ? escapeHtml(draftStrategies[t.strategy].name) : t.draftLocked ? 'Locked in' : 'Choosing…') + '</div></div>' +
          (shown ? '<span class="dr-art">' + Art.card(t.strategy) + '</span>' : '<span class="dr-card-back"></span>') +
          '</div>'
        );
      })
      .join('') || '<div class="empty-state">No rival companies yet.</div>';
    setHTML($('draft-rivals'), $('draft-rivals').__next);
    renderQuickChips(payload, me);
    refreshUseButtons();
  }
  $('strategy-cards').addEventListener('click', (e) => {
    const c = e.target.closest('.strat-card');
    if (!c || c.disabled) return;
    Sound.click();
    act('DRAFT_PICK', { strategy: c.dataset.strategy }, (res) => {
      if (res && !res.ok && res.error) appendNotice(res.error, 'bad');
    });
  });
  $('btn-draft-lock').addEventListener('click', () => {
    const me = meOf(lastState);
    if (!me || !me.strategy || !draftStrategies || !amCaptain) return;
    const others = ((me.draft && me.draft.list) || []).filter((v) => v.choice !== me.strategy);
    const msg = (others.length ? others.length + ' teammate' + (others.length > 1 ? 's' : '') + ' proposed a different card. ' : '') + 'Your strategy can\u2019t change after this.';
    showConfirm('Lock in ' + draftStrategies[me.strategy].name + '?', msg, 'Lock in', () => {
      $('btn-draft-lock').disabled = true;
      act('DRAFT_PICK', { lock: true }, (res) => {
        if (res && !res.ok) {
          $('btn-draft-lock').disabled = false;
          if (res.error) appendNotice(res.error, 'bad');
        } else Sound.lockIn();
      });
    }, { neutral: true });
  });
  function updateDraftTimer(t) {
    const el = $('draft-timer');
    el.textContent = Math.floor(Math.max(0, t) / 60) + ':' + String(Math.max(0, t) % 60).padStart(2, '0');
    el.classList.toggle('danger', t <= 10);
  }

  // ---------- socket events ----------
  // Every room event carries its room code; anything from a room this page
  // is not in (an old game, a room just left) is ignored.
  function forMe(p) {
    return !!myRoomCode && !!p && (p.roomCode == null || p.roomCode === myRoomCode);
  }
  function onRoom(ev, fn) {
    socket.on(ev, (p) => {
      if (forMe(p)) fn(p);
    });
  }
  socket.on('connect', () => {
    attachSeat(); // first connection and every reconnection
    if (CUP_MATCH && !myRoomCode) cupJoin();
  });
  socket.on('disconnect', () => {
    seatLive = false;
    if (myRoomCode && !seatMoved) setOffline(true, 'Connection lost. Reconnecting…');
  });
  // State messages carry only the company rows that changed since the last
  // one (`order` lists them all); the rest are kept from earlier messages.
  function mergeRows(p) {
    if (!Array.isArray(p.teams)) return false;
    if (!p.order || !p.delta) teamRows = {};
    p.teams.forEach((t) => (teamRows[t.teamId] = t));
    if (!p.order) return true;
    const out = [];
    for (let k = 0; k < p.order.length; k++) {
      const t = teamRows[p.order[k]];
      if (!t) return false;
      out.push(t);
    }
    const keep = new Set(p.order);
    Object.keys(teamRows).forEach((id) => {
      if (!keep.has(id)) delete teamRows[id];
    });
    p.teams = out;
    return true;
  }
  // Rendering waits for the next frame, so a burst of updates draws once.
  // After a phase event (results, new round...) it also waits for the state
  // that follows it, so an older state can't flip the screen back.
  let renderQueued = false;
  let holdRender = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      if (!holdRender && lastState) renderState(lastState);
    });
  }
  function holdForState() {
    holdRender = true;
  }
  function renderState(payload) {
    if (payload.phase === 'draft') {
      renderDraft(payload);
      routeScreen('draft');
      if (payload.timeLeft != null) updateDraftTimer(payload.timeLeft);
    } else renderGameState(payload);
    setPhaseClasses(payload.phase);
    if (payload.phase === 'round_active') routeScreen('round_active');
    if (payload.phase === 'round_results') renderRoundContribution(payload.round);
    if (payload.phase === 'lobby') renderQuickChips(payload, meOf(payload));
    refreshUseButtons();
    analyst.update(analystState());
  }
  onRoom('HISTORY_SYNC', ({ history }) => {
    lastHistory = history || [];
  });
  // Practice is over: forget the practice round's charts and history.
  onRoom('PRACTICE_OVER', () => {
    lastHistory = [];
    lastPriceSeen = {};
    resetLiveChart();
    draft = null;
    prevLv = null;
    lastResult = null;
    roundStartLv = {};
    closeReveal();
    appendNotice('Practice over: every company is back at the start. The real game begins now.', 'good');
    if (window.Coach && Coach.practiceOver) Coach.practiceOver();
  });
  onRoom('LOBBY_UPDATE', (payload) => {
    if (!myTeamId || !payload.teams || !payload.teams.some((t) => t.teamId === myTeamId)) return;
    lastLobby = payload;
    if (payload.phase !== 'lobby') return; // in a match, the state messages drive the screen
    lastHistory = [];
    resetLiveChart();
    renderLobby(payload);
    routeScreen('lobby');
  });
  onRoom('STATE_SYNC', (payload) => {
    if (!myTeamId) return;
    if (!mergeRows(payload)) return socket.emit('SYNC_ME'); // missed a row: ask for a full board
    const y = (payload.you && myPid && payload.you[myPid]) || null;
    payload.amCaptain = !!(y && y.captain);
    payload.amInvestor = !!(y && y.investor);
    payload.myPosition = y ? y.position : null;
    if (!payload.teams.some((t) => t.teamId === myTeamId)) return;
    lastState = payload;
    if (payload.timeLeft != null) lastTimeLeft = payload.timeLeft;
    holdRender = false;
    scheduleRender();
  });
  onRoom('ROUND_STARTING', () => {
    routeScreen('round_active');
    showShockLoading();
  });
  onRoom('ROUND_START', (payload) => {
    holdForState();
    lastResult = null;
    $('pnl-results').hidden = true;
    closeReveal();
    routeScreen('round_active');
    if (payload && payload.timeLeft != null) updateTimer(payload.timeLeft);
    if (payload && payload.shock) {
      Sound.shock();
      showNewsHero(payload.shock, payload.round, payload.totalRounds, payload.practice);
    }
  });
  onRoom('STAGE_START', (p) => {
    holdForState();
    currentStageLength = p.seconds || p.timeLeft || currentStageLength;
    updateTimer(p.timeLeft);
    updateStageBar(p.timeLeft);
    if (p.stage === 'pricing') resetLiveChart(); // the price chart starts when pricing opens
    currentStage = p.stage;
    ctlMsg = '';
    // a new phase: fold the phone chat sheet away so the decision shows
    if (isSheetMode() && document.body.classList.contains('chat-open')) openChatSheet(true);
    if (p.stage === 'briefing') return; // the news card opens the round
    if (newsHeroOn) dockNewsHero();
    const copy = STAGE_COPY[p.stage];
    if (!copy) return;
    // small screens: bring the phase's first panel into view
    if (document.activeElement && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
      setTimeout(() => bringIntoView($({ invest: 'pnl-factory', produce: 'pnl-factory', pricing: 'pnl-sell' }[p.stage] || 'pnl-market')), window.innerWidth > 860 ? 620 : 350);
    }
    const show = () => phaseBanner('Phase ' + (p.index + 1) + ' of 4 · ' + (p.seconds || p.timeLeft) + ' seconds', copy.name, copy.banner, POS_EMBLEM[myPosition] || 'ceo');
    if (revealOpen) {
      const wait = setInterval(() => {
        if (!revealOpen) {
          clearInterval(wait);
          show();
        }
      }, 150);
    } else show();
  });
  onRoom('STAGE_REVEAL', showStageReveal);
  onRoom('DRAFT_START', (p) => {
    holdForState();
    draftStrategies = {};
    (p.strategies || []).forEach((s) => (draftStrategies[s.key] = s));
    $('strategy-cards').dataset.built = '';
    draftRevealed = false;
    document.body.classList.remove('draft-revealed');
    routeScreen('draft');
    updateDraftTimer(p.timeLeft);
    Sound.reveal();
  });
  onRoom('DRAFT_REVEAL', (p) => {
    draftRevealed = true;
    document.body.classList.add('draft-revealed');
    const picks = (p.picks || []).slice().sort((a, b) => (a.teamId === myTeamId ? -1 : b.teamId === myTeamId ? 1 : 0));
    const html = picks.map((t, i) => revealCard(t, '<div class="rc-art">' + Art.card(t.strategy) + '</div><div class="rc-big rc-strat">' + escapeHtml(t.name) + '</div>', i)).join('');
    openReveal('Strategy draft closed', 'Every company\u2019s strategy', html, 5000);
    Sound.reveal();
  });
  onRoom('TIMER_TICK', ({ timeLeft, stage }) => {
    if (stage === 'draft') return updateDraftTimer(timeLeft);
    updateStageBar(timeLeft);
    updateTimer(timeLeft);
    maybeNudge(timeLeft);
    if (lastState) lastState.timeLeft = timeLeft;
    if (lastTeamsSnapshot && currentStage === 'pricing') {
      sampleChartPoint(lastTeamsSnapshot);
      if (graphMode === 'prices' && lastState) renderGraph(lastState);
    }
    analyst.update(analystState());
  });
  onRoom('ROUND_RESULT', (payload) => {
    holdForState();
    if (!lastHistory.length || lastHistory[lastHistory.length - 1].round !== payload.round) lastHistory.push(payload);
    if (newsHeroOn) dockNewsHero();
    renderResults(payload);
    routeScreen('round_results');
  });
  onRoom('GAME_OVER', (payload) => {
    holdForState();
    renderGameOver(payload);
    routeScreen('game_over');
  });
  onRoom('CHAT_MESSAGE', (m) => routeChatMessage(m));
  socket.on('CHAT_BLOCKED', ({ reason }) => appendNotice(reason || 'Message blocked.', 'bad'));
  onRoom('MARKET_SEALED', () => {
    Sound.seal();
    const pill = $('sealed-pill');
    pill.hidden = false;
    if (window.Juice) Juice.squish(pill);
    // the covers slide over each rival's numbers once, row by row
    document.body.classList.add('sealing');
    setTimeout(() => document.body.classList.remove('sealing'), 1600);
  });
  onRoom('CHAT_SYNC', (payload) => {
    chatLogEl('team').innerHTML = '<div class="chat-empty">Your team\u2019s private channel. Proposals and the captain\u2019s confirmations show up here too.</div>';
    chatLogEl('global').innerHTML = '<div class="chat-empty">Every company reads this. Lock-ins, upgrades and investments show up here.</div>';
    (payload.team || []).forEach((m) => routeChatMessage(m, true));
    (payload.global || []).forEach((m) => routeChatMessage(m, true));
  });
  onRoom('ROOM_CLOSED', ({ reason }) => (CUP_MATCH ? cupRoomGone(reason) : endSession('Room closed', reason || 'The host has closed this room.')));
  onRoom('KICKED', ({ reason }) => endSession('Removed from the room', reason || 'The host removed your team from this room.'));
  onRoom('SEAT_CLOSED', ({ reason }) => endSession('You left this game', reason || 'You left this game from another tab.'));
  // The host restarted the match: reload into the lobby with the same seat.
  onRoom('GAME_RESET', () => restart());
  // This seat was opened in another tab or on another device.
  onRoom('SEAT_TAKEN', ({ reason }) => {
    seatLive = false;
    seatMoved = true;
    setOffline(false);
    dropKey(sessionStorage, SESSION_KEY);
    showConfirm('Playing somewhere else', reason || 'Your seat is now open in another tab or on another device.', 'Use it here', () => {
      seatMoved = false;
      saveSession(meOf(lastState) ? meOf(lastState).teamName : null);
      attachSeat();
    }, { neutral: true, cancelLabel: 'Close', onCancel: restart });
  });

  // Tooltips: hover on desktop; tap to toggle on touch.
  document.addEventListener('click', (e) => {
    const tip = e.target.closest('.info-tip');
    if (tip) {
      e.stopPropagation();
      document.querySelectorAll('.info-tip.show').forEach((o) => o !== tip && o.classList.remove('show'));
      tip.classList.toggle('show');
    } else {
      document.querySelectorAll('.info-tip.show').forEach((o) => o.classList.remove('show'));
    }
  });
  function updateSoundToggleIcon() {
    const btn = $('btn-sound-toggle');
    const on = Sound.isEnabled();
    btn.classList.toggle('muted', !on);
    btn.querySelector('.icon-slot').innerHTML = on ? Icons.volume : Icons.volumeOff;
  }
  $('btn-sound-toggle').addEventListener('click', () => {
    Sound.setEnabled(!Sound.isEnabled());
    if (Sound.isEnabled()) Sound.click();
    updateSoundToggleIcon();
  });

  // ---------- analyst + guide ----------
  function analystState() {
    if (!lastState) return null;
    return Object.assign({}, lastState, { myTeamId, timeLeft: lastTimeLeft, history: lastHistory });
  }
  const analyst = Analyst.mount({ mode: 'player', getState: analystState });
  Coach.mount({
    toggleButton: $('btn-guide'),
    getState: () => {
      if (!lastState) return null;
      return { cup: !!cupInfo, round: lastState.round, phase: lastState.phase, stage: lastState.stage || null, practice: !!lastState.practice, practiceDone: !!lastState.practiceDone, stageLength: currentStageLength, timeLeft: lastTimeLeft, amCaptain, amInvestor, investing: lastState.investing || null, me: meOf(lastState) };
    }
  });

  injectIcons();
  updateSoundToggleIcon();
  updateChatComposer();
  renderBadges();
  showStep('roomcode');
  if (wafer) wafer.start();
  restoreSession();
})();
