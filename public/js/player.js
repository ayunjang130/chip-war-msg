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
  let lastTicker = {};
  let lastPriceByTeam = {};
  let lastQtyByTeam = {};
  let lastTechByTeam = {};
  let lastCapByTeam = {};
  let lastLockByTeam = {};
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
    const inSession = id !== 'screen-join' && id !== 'screen-blocked';
    $('session-bar').style.display = inSession && myTeamId ? '' : 'none';
    if (wafer) (id === 'screen-join' ? wafer.start() : wafer.stop());
    window.scrollTo(0, 0);
  }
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
    location.replace(location.pathname);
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
    if (phase !== 'round_active') document.body.dataset.stage = '';
  }
  function routeScreen(phase) {
    if (!myTeamId) return;
    const map = { lobby: 'screen-lobby', draft: 'screen-draft', round_active: 'screen-game', round_results: 'screen-results', game_over: 'screen-gameover' };
    const target = map[phase];
    if (!target) return;
    setPhaseClasses(phase);
    placeChat(target);
    if (!$(target).classList.contains('active')) activateScreen(target);
  }
  // One team chat that follows you: lobby, strategy draft, every phase.
  function placeChat(screenId) {
    const panel = $('panel-comms');
    const home = { 'screen-lobby': $('lobby-chat-slot'), 'screen-draft': $('draft-chat-slot'), 'screen-game': document.querySelector('#screen-game .col-ticket') }[screenId];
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
    const seat = { roomCode: myRoomCode, teamId: myTeamId, memberId: myMemberId, pid: myPid, memberName: myMemberName, teamName: teamName || null, at: Date.now() };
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
      if (res && res.ok) return adoptJoin(res);
      const err = res && res.error;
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
  function renderLobby(payload) {
    lastLobby = payload;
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
        (t.isBot ? '<span class="badge badge-bot">' + Icons.bot + 'Bot</span>' : '<span class="pill">' + t.memberCount + '/' + t.maxMembers + '</span>') +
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
    $('lobby-seats').textContent = open > 0 ? open + ' open seat' + (open === 1 ? '' : 's') : 'Full';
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

  // ---------- live price chart ----------
  function liveSlices() {
    const T = Math.max(10, currentStage === 'pricing' && currentStageLength ? currentStageLength : 50);
    const size = Math.max(4, Math.ceil(T / 12));
    return { size, slots: Math.ceil(T / size) };
  }
  function priceCandles(series, size, slots, nowSlot) {
    const out = [];
    if (!series || !series.length) return out;
    let i = 0, prev = series[0].y;
    for (let k = 0; k <= Math.min(nowSlot, slots - 1); k++) {
      const end = k === slots - 1 ? Infinity : (k + 1) * size;
      let o = prev, h = prev, l = prev, c = prev, any = false;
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
  function drawLiveChart(teams) {
    const el = $('live-board');
    if (!el || typeof Candles === 'undefined') return;
    const { size, slots } = liveSlices();
    const now = chartStartTime == null ? 0 : (Date.now() - chartStartTime) / 1000;
    const nowSlot = Math.min(slots - 1, Math.floor(now / size));
    const labels = [];
    for (let k = 0; k < slots; k++) {
      const sec = k * size;
      labels.push(Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'));
    }
    Candles.board(
      el,
      teams.map((t) => ({ id: t.teamId, name: t.teamName, color: colorFor(t.teamId), me: t.teamId === myTeamId, candles: priceCandles(chartSeries[t.teamId], size, slots, nowSlot) })),
      { slots, labels, labelEvery: Math.ceil(slots / 3), fmt: (v) => '$' + Math.round(v), minSpan: 10, height: 92, change: 'abs' }
    );
  }
  // A price goes on the chart once it has held for 2 seconds (or the team
  // locks in), so quick changes don't show as spikes.
  const priceSettler = Candles.settler(Candles.SETTLE_MS);
  let settleTimer = null;
  let settleAt = 0;
  function sampleChartPoint(teams) {
    if (!teams || !teams.length) return;
    if (chartStartTime == null) chartStartTime = Date.now();
    teams.forEach((team) => {
      if (!chartSeries[team.teamId]) chartSeries[team.teamId] = [];
      const r = priceSettler.observe(team.teamId, team.price, { final: team.locked, ignore: team.price === 0 && !team.locked });
      if (!r.changed) return;
      const series = chartSeries[team.teamId];
      series.push({ t: Math.max(0, (r.at - chartStartTime) / 1000), y: r.value });
      if (series.length > 600) series.shift();
    });
    lastTeamsSnapshot = teams;
    drawLiveChartSoon();
    // look again the moment a waiting price has held long enough
    const due = priceSettler.nextDue();
    if (due != null && currentStage === 'pricing' && (!settleTimer || Date.now() + due < settleAt - 30)) {
      clearTimeout(settleTimer);
      settleAt = Date.now() + due + 40;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (lastTeamsSnapshot && currentStage === 'pricing') sampleChartPoint(lastTeamsSnapshot);
      }, due + 40);
    }
  }
  let chartDrawnAt = 0;
  let chartDrawTimer = null;
  function drawLiveChartSoon() {
    const wait = 450 - (Date.now() - chartDrawnAt);
    if (wait <= 0) {
      chartDrawnAt = Date.now();
      return drawLiveChart(lastTeamsSnapshot || []);
    }
    if (!chartDrawTimer)
      chartDrawTimer = setTimeout(() => {
        chartDrawTimer = null;
        chartDrawnAt = Date.now();
        if (lastTeamsSnapshot) drawLiveChart(lastTeamsSnapshot);
      }, wait);
  }
  function resetLiveChart() {
    if (chartDrawTimer) clearTimeout(chartDrawTimer);
    chartDrawTimer = null;
    clearTimeout(settleTimer);
    settleTimer = null;
    chartSeries = {};
    chartStartTime = null;
    lastTeamsSnapshot = null;
    priceSettler.reset();
    const lb = $('live-board');
    if (lb) lb.innerHTML = '';
  }

  // ---------- order board ----------
  function valueHtml(id, value, lastMap, shown) {
    const prev = lastMap[id];
    let cls = '', arrow = '';
    if (prev != null && prev !== value) {
      const up = value > prev;
      cls = ' pop ' + (up ? 'up' : 'down');
      arrow = '<span class="value-arrow ' + (up ? 'up">▲' : 'down">▼') + '</span>';
    }
    lastMap[id] = value;
    return '<span class="flash-value' + cls + '">' + (shown != null ? shown : value) + '</span>' + arrow;
  }
  function changePctFor(teamId, currentPrice) {
    if (!lastHistory.length) return null;
    const prev = lastHistory[lastHistory.length - 1].results.find((r) => r.teamId === teamId);
    if (!prev || !prev.price) return null;
    return ((currentPrice - prev.price) / prev.price) * 100;
  }
  // Each company's slice of Apple's order if the round ended now - the
  // server's own formula, run in the browser on what this screen shows.
  function liveShares(payload) {
    if (!E || payload.phase !== 'round_active' || payload.stage !== 'pricing') return null;
    try {
      return E.computeLivePreview({ teams: payload.teams.map((t) => ({ ...t, extraProduction: 0, inventory: t.sellable != null ? t.sellable : t.inventory })), params: payload.params, demandPerTeam: payload.baseDemandPerTeam });
    } catch (e) {
      return null;
    }
  }
  // What a board seat shows about a company: its cash, chips by batch and
  // the plan it is making right now.
  function insiderLine(t) {
    const i = t.insider || {};
    const chips = (i.chips || []).map((c) => 'T' + c.tech + ' \u00d7' + c.units).join(', ') || 'no chips';
    const parts = ['<b>Board seat</b>: cash ' + kmoney(i.capital), 'chips ' + chips];
    if (i.plannedExtra != null) parts.push('plans +' + i.plannedExtra + ' extra');
    if (i.pick) parts.push('captain\u2019s pick: ' + escapeHtml(i.pick));
    return parts.join(' \u00b7 ');
  }
  function renderTicker(payload) {
    const teams = payload.teams;
    const shares = liveShares(payload);
    const pricing = payload.phase === 'round_active' && payload.stage === 'pricing';
    const el = $('ticker');
    let rowsHtml = '';
    teams.forEach((t) => {
      const qty = pricing ? t.quantity : t.sellable != null ? t.sellable : t.inventory;
      const key = t.price + ':' + qty;
      const changed = lastTicker[t.teamId] != null && lastTicker[t.teamId] !== key;
      lastTicker[t.teamId] = key;
      const sealedRow = !!t.sealed;
      const sealIco = '<span class="seal-ico" title="Frozen when the sealed window opened">' + Icons.lock + '</span>';
      const priceHtml = sealedRow ? '<span class="sealed-val">' + t.price + '</span>' + sealIco : valueHtml(t.teamId, t.price, lastPriceByTeam);
      const qtyHtml = sealedRow ? '<span class="sealed-val">' + qty + '</span>' : valueHtml(t.teamId, qty, lastQtyByTeam);
      const techHtml = valueHtml(t.teamId, t.techLevel, lastTechByTeam);
      const capHtml = valueHtml(t.teamId, t.capacityLevel, lastCapByTeam);
      const justLocked = lastLockByTeam[t.teamId] === false && t.locked === true;
      lastLockByTeam[t.teamId] = t.locked;
      const chgPct = changePctFor(t.teamId, t.price);
      let chgCls = 'chg-flat', chgText = '—';
      if (chgPct != null) {
        if (chgPct > 0.05) (chgCls = 'chg-up'), (chgText = '▲' + Math.min(999, chgPct).toFixed(0) + '%');
        else if (chgPct < -0.05) (chgCls = 'chg-down'), (chgText = '▼' + Math.min(999, Math.abs(chgPct)).toFixed(0) + '%');
        else chgText = '0%';
      }
      const sh = shares && shares[t.teamId];
      const shareHtml = sh ? '<span class="share-cell ' + sh.status + '" title="Would sell ' + sh.predictedSold + ' of ' + sh.offered + '"><i style="width:' + Math.round(sh.share * 100) + '%"></i><b>' + Math.round(sh.share * 100) + '%</b></span>' : '<span class="muted">—</span>';
      rowsHtml +=
        '<div class="watchlist-row' + (sealedRow ? ' sealed' : '') + (t.teamId === myTeamId ? ' mine' : '') + (changed ? ' flash' : '') + (justLocked ? ' lock-flash' : '') + (!t.connected && !t.isBot ? ' offline' : '') + '">' +
        '<div class="sym"><span class="sym-dot" style="background:' + colorFor(t.teamId) + '"></span><span class="nm" title="' + escapeHtml(t.teamName) + '">' + escapeHtml(t.teamName) + '</span>' +
        (t.teamId === myTeamId ? '<span class="badge badge-you">You</span>' : '') + (t.isBot ? '<span class="badge badge-bot">Bot</span>' : '') + (t.boardSeat ? '<span class="seat-tag" title="You own 10% or more: you see their plans as they make them">Seat</span>' : '') + '</div>' +
        '<div class="num" title="' + (chgPct != null ? 'vs last round: ' + chgText : '') + '">$' + priceHtml + (chgPct != null && Math.abs(chgPct) > 0.05 ? ' <span class="chg ' + chgCls + '">' + (chgPct > 0 ? '▲' : '▼') + '</span>' : '') + '</div>' +
        '<div class="num">' + qtyHtml + '</div>' +
        '<div>' + shareHtml + '</div>' +
        '<div class="num">' + techHtml + ' · ' + capHtml + '</div>' +
        '<div class="num" title="' + money(t.worth) + '">' + kmoney(t.worth) + '</div>' +
        '<div class="lock-cell">' + (t.lockBonus ? '<span class="lock-bonus" title="Early lock-in: Apple counts this deal ' + t.lockBonus + '% better">' + t.lockBonus + '%</span>' : '') + '<span class="lock-indicator ' + (t.locked ? 'locked' : 'open') + '" title="' + (t.locked ? 'Locked in' : 'Not locked yet') + '">' + (t.locked ? Icons.lock : Icons.unlock) + '</span></div>' +
        (t.insider ? '<div class="ins-line">' + insiderLine(t) + '</div>' : '') +
        '</div>';
    });
    setHTML(el, rowsHtml);
  }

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

  // ---------- game state ----------
  function renderGameState(payload) {
    const practice = !!payload.practice;
    $('hdr-round').textContent = practice ? 'Practice' : payload.round;
    $('hdr-total-rounds').parentNode.hidden = practice;
    $('hdr-total-rounds').textContent = payload.totalRounds;
    renderRoundTrack(payload.round, payload.totalRounds, payload.phase);
    const ps = $('practice-strip');
    ps.hidden = !practice;
    if (practice) setHTML(ps, Icons.book + '<span><b>Practice round.</b> Nothing here counts: try each phase, ask your team, make mistakes. Afterwards every company starts again from the same cash and the real ' + payload.totalRounds + ' rounds begin.</span>');
    $('hdr-mp').textContent = payload.marketPrice ? Math.round(payload.marketPrice) : '—';
    if (payload.totalDemand != null) {
      $('hdr-demand').textContent = Number(payload.totalDemand).toLocaleString('en-US');
      $('tip-demand').setAttribute('data-tip', "Apple's order this round if prices stayed where they are on the board: " + Number(payload.totalDemand).toLocaleString('en-US') + ' chips across ' + payload.teams.length + ' companies. Cheaper deals on the board mean a bigger order.');
    }
    if (payload.timeLeft != null && lastTimeLeft == null) updateTimer(payload.timeLeft);
    if (payload.phase === 'round_active' && !newsHeroOn) renderShock(payload.shock);
    renderTicker(payload);
    if (payload.phase === 'round_active' && payload.stage === 'pricing') sampleChartPoint(payload.teams);

    const me = meOf(payload);
    if (!me) return;
    $('hdr-me').textContent = me.teamName;
    $('bar-me-name').textContent = myMemberName || 'My team';
    amCaptain = !!payload.amCaptain;
    amInvestor = !!payload.amInvestor;
    myPosition = payload.myPosition || null;
    sealedNow = !!payload.sealed && (payload.sealedKind || 'pricing') === 'pricing';
    $('sealed-pill').hidden = !sealedNow;
    document.body.classList.toggle('is-sealed', sealedNow);
    renderStage(payload, me);
    renderStakePanel(payload, me);
    renderContribution(me);
    renderQuickChips(payload, me);
    const online = (me.members || []).filter((m) => m.connected).length;
    $('chat-online').textContent = (me.members || []).length > 1 ? online + ' of ' + me.members.length + ' online' : 'Just you';
    updateChatComposer();
  }

  // ---------- phases ----------
  const STAGE_ORDER = ['briefing', 'invest', 'produce', 'pricing'];
  const STAGE_COPY = {
    briefing: { name: 'Briefing', title: 'Read the market', text: 'Read the news and the board, then agree a plan in the team chat.', banner: 'Read the news and agree a plan' },
    invest: { name: 'Invest', title: 'Upgrade the fab?', text: 'Tech: Apple values the chips you make from now on more. Capacity: more chips at normal cost, each one cheaper. Rivals see your choice when this phase ends.', banner: 'Tech or Capacity? Hidden until the phase ends' },
    produce: { name: 'Produce', title: 'How many chips?', text: 'Your fab makes 50 chips automatically when this phase ends. Choose how many extra to add. Chips you never sell keep only half of what they cost.', banner: 'How many chips? Hidden until the phase ends' },
    pricing: { name: 'Pricing', title: 'Set your price', text: "The captain's price shows on the board live. A better deal wins a bigger slice of Apple's order. The last 15 seconds are sealed.", banner: 'Set your price. Early lock-ins get a better deal' }
  };
  const POS_EMBLEM = { captain: 'ceo', investor: 'investment', advisor: 'intel' };
  let currentStage = null;
  let currentStageLength = 0;
  let heroEmblemKey = null;
  function renderStage(payload, me) {
    const stage = payload.phase === 'round_active' ? payload.stage || null : null;
    document.body.dataset.stage = stage || '';
    if (!stage) return;
    currentStage = stage;
    if (payload.stageLength) currentStageLength = payload.stageLength;
    const idx = STAGE_ORDER.indexOf(stage);
    document.querySelectorAll('#stage-track .st-step').forEach((el) => {
      const i = STAGE_ORDER.indexOf(el.dataset.stage);
      const j = i < 0 ? STAGE_ORDER.length : i;
      el.classList.toggle('done', j < idx);
      el.classList.toggle('now', j === idx);
    });
    const copy = STAGE_COPY[stage];
    $('sh-kicker').textContent = (payload.practice ? 'Practice round' : 'Round ' + payload.round) + ' · Phase ' + (idx + 1) + ' of 4 · ' + (payload.stageLength || '') + 's';
    $('sh-title').textContent = copy.title;
    $('sh-text').textContent = copy.text;
    const key = POS_EMBLEM[myPosition] || 'ceo';
    if (key !== heroEmblemKey) {
      heroEmblemKey = key;
      $('sh-emblem').innerHTML = Art.emblem(key, { size: 56 });
    }
    renderPosStrip(payload, me);
    renderDecide(payload, me);
    updateStageBar(lastTimeLeft);
  }
  function renderPosStrip(payload, me) {
    const solo = (me.members || []).length <= 1;
    const cap = payload.captainName;
    let html;
    if (solo) html = Icons.crown + '<span>You run every decision.</span>';
    else if (amCaptain) html = Icons.crown + '<span><b>You are the captain.</b> Tap an option, then confirm. Teammates\u2019 proposals show on the options and in the chat.</span>';
    else if (amInvestor) html = '<span class="pos-ico">' + Icons.dollar + '</span><span><b>You are the investor.</b> ' + (payload.investing && payload.investing.open ? 'Your stake market is open now.' : 'Propose options here. Your stake market opens in the Briefing and Invest phases from round ' + ((payload.investing && payload.investing.firstRound) || 2) + '.') + ' Captain ' + escapeHtml(cap || '') + ' confirms.</span>';
    else html = '<span class="pos-ico">' + Icons.users + '</span><span>Tap an option to propose it. <b>Captain ' + escapeHtml(cap || '') + '</b> confirms.</span>';
    setHTML($('pos-strip'), html);
    $('pos-strip').className = 'pos-strip pos-' + (solo ? 'solo' : myPosition || 'advisor');
  }
  function updateStageBar(timeLeft) {
    const fill = $('st-bar-fill');
    if (!fill || !currentStageLength || timeLeft == null) return;
    fill.style.transform = 'scaleX(' + Math.max(0, Math.min(1, 1 - timeLeft / currentStageLength)).toFixed(4) + ')';
    document.body.classList.toggle('stage-hurry', timeLeft <= 10 && timeLeft > 0);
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
    bannerTimer = setTimeout(() => el.classList.remove('show'), 1900);
  }
  $('phase-banner').addEventListener('click', () => $('phase-banner').classList.remove('show'));

  // Reveal: what every company chose in a hidden phase, all at once.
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
    revealTimer = setTimeout(closeReveal, ms || 3600);
  }
  function closeReveal() {
    clearTimeout(revealTimer);
    $('reveal-overlay').classList.remove('show');
    revealOpen = false;
  }
  $('ro-close').addEventListener('click', closeReveal);
  function lvlHtml(label, from, to) {
    const up = to > from, down = to < from;
    return '<div class="rc-line' + (up ? ' up' : down ? ' down' : ' same') + '"><span>' + label + '</span><b>' + (up || down ? from + ' → ' + to : 'Lv ' + to) + '</b></div>';
  }
  function revealCard(t, inner, i) {
    return '<div class="rc' + (t.teamId === myTeamId ? ' me' : '') + '" style="--i:' + i + ';--c:' + colorFor(t.teamId) + '"><div class="rc-head"><span class="rc-sym">' + escapeHtml(symbolFor(t.teamName)) + '</span><span class="rc-name">' + escapeHtml(t.teamName) + '</span></div>' + inner + '</div>';
  }
  function showStageReveal(p) {
    const teams = (p.teams || []).slice().sort((a, b) => (a.teamId === myTeamId ? -1 : b.teamId === myTeamId ? 1 : 0));
    if (p.stage === 'invest') {
      const html = teams.map((t, i) => {
        const none = t.techTo === t.techFrom && t.capTo === t.capFrom;
        return revealCard(t, lvlHtml('Tech', t.techFrom, t.techTo) + lvlHtml('Capacity', t.capFrom, t.capTo) + (none ? '<div class="rc-note">Kept the cash</div>' : ''), i);
      }).join('');
      openReveal('Invest phase closed', 'Upgrades revealed', html, 3400);
    } else if (p.stage === 'produce') {
      const html = teams.map((t, i) => revealCard(t, '<div class="rc-big">' + Number(t.total).toLocaleString('en-US') + '<small>chips for sale</small></div><div class="rc-note">' + (t.extra > 0 ? '+' + t.extra + ' extra made' : 'Automatic 50 only') + '</div>', i)).join('');
      openReveal('Produce phase closed', 'Production revealed', html, 3400);
    }
    Sound.reveal();
  }

  // ---------- the decision (one screen per phase) ----------
  // Cost of this round's whole run: the automatic 50 plus n extra, made when
  // the Produce phase ends (normal cost up to standard capacity, 1.5x beyond).
  const AUTO = (E && E.CONFIG && E.CONFIG.MIN_PRODUCTION) || 50;
  function runCost(me, n) {
    const units = AUTO + n;
    const normal = Math.min(units, me.standardCapacity || 0);
    return Math.round(normal * me.unitCost + (units - normal) * me.unitCost * 1.5);
  }
  function overtimeOf(me, n) {
    return Math.max(0, AUTO + n - (me.standardCapacity || 0));
  }

  // ---- chip batches (v15) ----------------------------------------------------
  // me.lots = [{ tech, units, salvage, cost, first, last, price, offered }]
  // A sell plan is { [tech]: n } or null (= everything), normalized like the
  // server does, so proposal keys match.
  function lotsOf(me) {
    return (me && me.lots) || [];
  }
  function offerText(price, offered, me) {
    const total = lotsOf(me).reduce((s, l) => s + l.units, 0);
    return '$' + price + ' for ' + (offered >= total ? 'all ' + total : offered + ' of ' + total) + ' chips';
  }
  function normSell(me, sel) {
    if (!sel) return null;
    const out = {};
    let changed = false;
    lotsOf(me).forEach((l) => {
      const v = sel[l.tech];
      const n = v == null || v === 'all' ? l.units : Math.max(0, Math.min(l.units, Math.floor(v)));
      out[l.tech] = n;
      if (n < l.units) changed = true;
    });
    return changed ? out : null;
  }
  function sellKeyOf(sel) {
    if (!sel) return 'all';
    return Object.keys(sel)
      .map(Number)
      .sort((a, b) => b - a)
      .map((t) => 't' + t + '=' + sel[t])
      .join(',');
  }
  function offeredOf(me, sel) {
    return lotsOf(me).reduce((s, l) => s + (sel && sel[l.tech] != null ? Math.min(l.units, sel[l.tech]) : l.units), 0);
  }
  function techFactor(st, t) {
    const tp = st && st.params && st.params.techPremium != null ? st.params.techPremium : 0.1;
    return 1 + tp * (t || 0);
  }
  function batchPriceOf(st, me, price, lotTech) {
    return Math.round(((price * techFactor(st, lotTech)) / techFactor(st, me.techLevel)) * 100) / 100;
  }
  // The market's going rate for a standard chip (rivals' prices on the board,
  // each divided by its Tech value), so "market price" means the same deal
  // for everyone whatever their Tech.
  function marketDeal(st) {
    const rivals = (st.teams || []).filter((t) => t.teamId !== myTeamId && t.price > 0);
    if (!rivals.length) return st.marketPrice > 0 ? st.marketPrice : 50;
    return rivals.reduce((s, t) => s + t.price / techFactor(st, t.techLevel), 0) / rivals.length;
  }
  // This tab's batch selection while Pricing is open (the captain's is the
  // team's offer; anyone else's goes out as a proposal).
  let sellDraft = null;
  let sellDraftKey = '';
  let sellTouchedAt = 0;
  let sellProposeTimer = null;
  const CREDIT = (E && E.CONFIG && E.CONFIG.CREDIT_LIMIT) || 3000;
  const affordable = (me, cost) => me.capital == null || me.capital - cost >= -CREDIT - 1e-9;
  // What my offer would sell at a given price, if rivals stay as shown.
  function estimateAt(st, me, price, sel) {
    if (!E) return null;
    try {
      const teams = st.teams.map((t) => {
        if (t.teamId !== myTeamId) return { ...t, extraProduction: 0, inventory: t.quantity, quantity: t.quantity };
        const q = st.stage === 'pricing' ? offeredOf(me, sel) : me.sellable;
        return { ...t, price, extraProduction: 0, inventory: q, quantity: q };
      });
      return E.computeLivePreview({ teams, params: st.params, demandPerTeam: st.baseDemandPerTeam })[myTeamId] || null;
    } catch (e) {
      return null;
    }
  }
  function decideOptions(stage, me, st) {
    if (stage === 'invest') {
      const tc = me.nextTechCost, cc = me.nextCapacityCost;
      const prem = st.params ? Math.round(st.params.techPremium * 100) : 10;
      const opts = [{ key: 'none', choice: 'none', title: 'No upgrade', sub: 'Keep the cash' }];
      const step = (E && E.CONFIG && E.CONFIG.PRODUCTION_PER_LEVEL) || 30;
      if (tc != null) opts.push({ key: 'tech', choice: 'tech', title: 'Tech \u2192 Lv' + (me.techLevel + 1), sub: money(tc) + ' · chips you make from now on: Apple values them +' + prem + '%, each costs $2 more', cost: tc });
      if (cc != null) opts.push({ key: 'capacity', choice: 'capacity', title: 'Capacity \u2192 Lv' + (me.capacityLevel + 1), sub: money(cc) + ' · ' + step + ' more chips at normal cost, each chip $1 cheaper', cost: cc });
      if (tc != null && cc != null) opts.push({ key: 'both', choice: 'both', title: 'Both upgrades', sub: money(tc + cc) + ' in total', cost: tc + cc });
      opts.forEach((o) => {
        if (o.cost && !affordable(me, o.cost)) {
          o.off = true;
          o.sub = money(o.cost) + ' · over the credit limit (cash can go to -' + money(CREDIT).slice(1) + ')';
        }
      });
      return opts;
    }
    if (stage === 'produce') {
      const maxE = me.maxExtraProduction || 0;
      const normalLeft = Math.max(0, (me.standardCapacity || 0) - AUTO);
      const set = new Map();
      const add = (n, title) => {
        n = Math.max(0, Math.min(Math.round(n), maxE));
        if (!set.has(n)) set.set(n, title);
      };
      add(0, 'Automatic 50 only');
      [20, 40, 60].forEach((n) => n < Math.min(maxE, normalLeft || maxE) && add(n, '+' + n + ' chips'));
      if (normalLeft > 0) add(Math.min(normalLeft, maxE), 'Fill normal capacity');
      if (maxE > normalLeft) {
        const mid = Math.round((normalLeft + maxE) / 2 / 5) * 5;
        if (mid > normalLeft && mid < maxE) add(mid, 'Some overtime');
        add(maxE, 'Maximum, with overtime');
      }
      return Array.from(set.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([n, title]) => {
          const ot = overtimeOf(me, n);
          return {
            key: 'x:' + n,
            choice: { extra: n },
            title: n === 0 || title === '+' + n + ' chips' ? title : title + ' (+' + n + ')',
            sub: 'Run of ' + (AUTO + n) + ' Tech ' + me.techLevel + ' chips · ' + money(runCost(me, n)) + (ot ? ' (' + ot + ' at overtime cost)' : '') + ' · ' + (me.inventory + AUTO + n).toLocaleString('en-US') + ' to sell'
          };
        });
    }
    if (stage === 'pricing') {
      // Prices are for chips of your current Tech: "market" means the same
      // deal Apple gets from rivals, scaled to your Tech, so a better chip
      // isn't offered at a lower-Tech price by accident.
      const M = marketDeal(st) * techFactor(st, me.techLevel);
      const C = me.unitCost || 0;
      const maxP = st.maxPrice || 90;
      const floor = Math.max(1, Math.ceil(C) + 1);
      const cands = [['Undercut', Math.round(M * 0.88)], ['Market value', Math.round(M)], ['Premium', Math.round(M * 1.1)], ['High margin', Math.round(M * 1.25)]];
      const seen = new Map();
      cands.forEach(([label, p]) => {
        p = Math.max(floor, Math.min(p, maxP));
        if (!seen.has(p)) seen.set(p, label);
      });
      const sel = normSell(me, sellDraftFor(st, me));
      const onSale = offeredOf(me, sel);
      return Array.from(seen.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([p, label]) => {
          const o = estimateAt(st, me, p, sel);
          const est = o ? ' · sells ~' + o.predictedSold + '/' + onSale + ' (' + Math.round(o.share * 100) + '% of order)' : '';
          return { key: 'p:' + p + ':' + sellKeyOf(sel), choice: { price: p, sell: sel }, title: '$' + p + ' · ' + label + (p >= maxP ? ' (Apple\u2019s top)' : ''), sub: 'Margin ' + (p - C >= 0 ? '+' : '-') + money2(Math.abs(p - C)) + ' a chip' + est };
        });
    }
    return [];
  }
  function choiceLabel(stage, value, me) {
    if (value == null) return '';
    if (stage === 'invest') return { none: 'No upgrade', tech: 'Tech +1', capacity: 'Capacity +1', both: 'Both upgrades' }[value] || String(value);
    if (stage === 'produce') return value.extra ? '+' + value.extra + ' chips' : 'Automatic 50 only';
    if (stage === 'pricing') {
      if (value.sell === undefined && value.qty != null) return '$' + value.price + ' for ' + (value.qty === 'all' ? 'all' : value.qty) + ' chips';
      return offerText(value.price, value.sell ? offeredOf(me, value.sell) : Infinity, me);
    }
    return '';
  }
  function choiceKey(stage, value) {
    if (stage === 'invest') return String(value);
    if (stage === 'produce') return 'x:' + value.extra;
    if (stage === 'pricing') return 'p:' + value.price + ':' + (value.sell === undefined && value.qty != null ? value.qty : sellKeyOf(value.sell));
    return '';
  }
  let decideStage = null;
  let decideOpts = [];
  // The selection shown in the inventory while Pricing is open.
  function sellDraftFor(st, me) {
    const key = st.round + ':' + st.stage;
    if (sellDraftKey !== key) {
      sellDraftKey = key;
      sellDraft = me.sell ? { ...me.sell } : null;
    } else if (amCaptain && Date.now() - sellTouchedAt > 1500) {
      sellDraft = me.sell ? { ...me.sell } : null; // the team's live offer
    }
    return sellDraft;
  }
  function renderInventory(payload, me) {
    const panel = $('inv-panel');
    if (!payload || payload.phase !== 'round_active' || !me) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const stage = payload.stage;
    const pricing = stage === 'pricing';
    panel.classList.toggle('pricing', pricing);
    const done = pricing && !!me.locked;
    const lots = lotsOf(me);
    const sel = pricing ? normSell(me, sellDraftFor(payload, me)) : null;
    const total = lots.reduce((s, l) => s + l.units, 0);
    const onSale = offeredOf(me, sel);
    const rounds = (l) => (l.first == null ? '' : l.first === 0 && l.last === 0 ? 'made in practice' : l.first === l.last ? 'made R' + l.first : 'made R' + l.first + '\u2013R' + l.last);
    const tiles = lots
      .map((l) => {
        const n = sel && sel[l.tech] != null ? sel[l.tech] : l.units;
        const price = batchPriceOf(payload, me, me.price, l.tech);
        let body =
          '<span class="inv-chip" data-t="' + l.tech + '" aria-hidden="true">T' + l.tech + '</span>' +
          '<span class="inv-t">Tech ' + l.tech + ' \u00b7 <b>' + l.units.toLocaleString('en-US') + '</b> chip' + (l.units === 1 ? '' : 's') + '</span>' +
          '<span class="inv-r">' + rounds(l) + '</span>' +
          (pricing
            ? '<span class="inv-m">Sells at <b>' + money2(price) + '</b>' + (l.tech < me.techLevel ? ' (older chip)' : '') + '</span><span class="inv-m">Unsold: ' + money2(l.salvage) + ' each</span>'
            : '<span class="inv-m">Cost ' + money2(l.cost) + ' each</span><span class="inv-m">Unsold worth ' + money2(l.salvage) + ' each</span>');
        if (pricing)
          body +=
            '<div class="inv-ctrl">' +
            '<button type="button" class="ic-btn" data-inv="minus" data-t="' + l.tech + '" aria-label="10 fewer Tech ' + l.tech + ' chips on sale"' + (done || n <= 0 ? ' disabled' : '') + '>\u2212</button>' +
            '<span class="ic-n"><b>' + n + '</b> / ' + l.units + ' on sale</span>' +
            '<button type="button" class="ic-btn" data-inv="plus" data-t="' + l.tech + '" aria-label="10 more Tech ' + l.tech + ' chips on sale"' + (done || n >= l.units ? ' disabled' : '') + '>+</button>' +
            '<button type="button" class="ic-btn ic-all" data-inv="' + (n >= l.units ? 'none' : 'all') + '" data-t="' + l.tech + '"' + (done ? ' disabled' : '') + '>' + (n >= l.units ? 'Keep' : 'All') + '</button>' +
            '</div>';
        return '<div class="inv-tile' + (pricing && n === 0 ? ' off' : pricing && n < l.units ? ' part' : '') + '">' + body + '</div>';
      })
      .join('');
    // before the fab runs: this round's chips, made when Produce ends
    let ghost = '';
    if (me.run && (stage === 'briefing' || stage === 'invest' || stage === 'produce')) {
      const r = me.run;
      ghost =
        '<div class="inv-tile inv-ghost"><span class="inv-chip" data-t="' + r.tech + '" aria-hidden="true">T' + r.tech + '</span>' +
        '<span class="inv-t">This round \u00b7 <b>' + r.units + '</b> chips</span>' +
        '<span class="inv-r">' + (stage === 'produce' ? 'made when Produce ends' : 'made after Produce') + '</span>' +
        '<span class="inv-m">' + (r.extra ? '50 automatic + ' + r.extra + ' extra' : '50 automatic') + '</span>' +
        '<span class="inv-m">Costs <b>' + money(r.cost) + '</b>' + (r.overtime ? ' (' + r.overtime + ' overtime)' : '') + '</span></div>';
    }
    const head =
      '<div class="inv-head"><h4>Your chips</h4><span class="inv-sum">' +
      (pricing ? 'On sale <b>' + onSale.toLocaleString('en-US') + '</b> of ' + total.toLocaleString('en-US') : total ? '<b>' + total.toLocaleString('en-US') + '</b> in stock \u00b7 worth ' + money(me.inventoryValue || 0) + ' unsold' : 'Nothing in stock yet') +
      '</span></div>';
    let note = '';
    if (pricing) {
      const older = lots.some((l) => l.tech < me.techLevel);
      note =
        '<div class="inv-note">Your price is for Tech ' + me.techLevel + ' chips' + (older ? '; older chips go at the same value for Apple, so a lower price' : '') + '. Apple pays at most <b>$' + (payload.maxPrice || 90) + '</b> for Tech ' + me.techLevel + ' this round. If Apple buys less than you offer, it takes the same share of each batch.</div>';
    } else if (stage === 'invest' || stage === 'briefing') {
      note = '<div class="inv-note">Chips keep the Tech they were made at. An upgrade now makes this round\u2019s chips better, not the ones in stock.</div>';
    }
    setHTML(panel, head + (tiles || ghost ? '<div class="inv-tiles">' + tiles + ghost + '</div>' : '<div class="inv-empty">No chips yet: the fab makes this round\u2019s run when Produce ends.</div>') + note);
  }
  // Steppers: the captain's change is the team's offer at once; anyone
  // else's goes out as a proposal after a short pause.
  $('inv-panel').addEventListener('click', (e) => {
    const b = e.target.closest('[data-inv]');
    if (!b || b.disabled || !lastState) return;
    const me = meOf(lastState);
    if (!me || lastState.stage !== 'pricing' || me.locked) return;
    const t = Number(b.dataset.t);
    const lot = lotsOf(me).find((l) => l.tech === t);
    if (!lot) return;
    const cur = normSell(me, sellDraftFor(lastState, me)) || {};
    const now = cur[t] != null ? cur[t] : lot.units;
    const next = b.dataset.inv === 'minus' ? Math.max(0, now - 10) : b.dataset.inv === 'plus' ? Math.min(lot.units, now + 10) : b.dataset.inv === 'all' ? lot.units : 0;
    const draft = {};
    lotsOf(me).forEach((l) => (draft[l.tech] = cur[l.tech] != null ? cur[l.tech] : l.units));
    draft[t] = next;
    sellDraft = draft;
    sellTouchedAt = Date.now();
    Sound.click();
    $('inv-panel').__html = null;
    renderInventory(lastState, me);
    $('dc-options').__html = null;
    renderDecide(lastState, me);
    const props = me.proposals || { list: [] };
    const mine = amCaptain ? props.pick : props.list.find((v) => v.memberName === myMemberName);
    const price = mine && mine.value && mine.value.price ? mine.value.price : me.price;
    const send = () => sendPick({ price, sell: normSell(me, sellDraft) });
    if (amCaptain) return send();
    clearTimeout(sellProposeTimer);
    sellProposeTimer = setTimeout(send, 900);
  });

  function renderDecide(payload, me) {
    const stage = payload.stage;
    renderInventory(payload, me);
    const done = stage === 'pricing' ? !!me.locked : !!me.ready;
    const props = me.proposals || { list: [], pick: null, effective: null };
    const pick = props.pick;
    const eff = props.effective;
    const teamSize = (me.members || []).length;
    const solo = teamSize <= 1;
    const opts = stage === 'briefing' ? [] : decideOptions(stage, me, payload);
    // teammates' own numbers become options too
    const extra = props.list.concat(pick ? [{ memberName: pick.by, choice: pick.choice, value: pick.value, captain: true }] : []);
    extra.forEach((v) => {
      if (!opts.some((o) => o.key === v.choice)) opts.push({ key: v.choice, choice: v.value, title: choiceLabel(stage, v.value, me), sub: 'Entered by ' + v.memberName, custom: true });
    });
    decideOpts = opts;
    decideStage = stage;
    const optionsHtml = opts
      .map((o) => {
        const by = props.list.filter((v) => v.choice === o.key);
        const isPick = pick && pick.choice === o.key;
        const myProp = by.some((v) => v.memberName === myMemberName);
        const mineNow = amCaptain ? isPick : myProp;
        return (
          '<button type="button" class="dc-opt' + (isPick ? ' pick' : '') + (mineNow ? ' mine' : '') + (by.length ? ' proposed' : '') + (o.custom ? ' custom' : '') + (o.off ? ' off' : '') + '" data-key="' + escapeHtml(o.key) + '"' + (done || o.off ? ' disabled' : '') + ' aria-pressed="' + (mineNow ? 'true' : 'false') + '">' +
          '<span class="dc-opt-main"><span class="dc-opt-title">' + escapeHtml(o.title) + '</span><span class="dc-opt-sub">' + escapeHtml(o.sub || '') + '</span></span>' +
          '<span class="dc-opt-votes">' + by.map((v) => '<i title="' + escapeHtml(v.memberName) + ' proposed this">' + escapeHtml(initials(v.memberName)) + '</i>').join('') + (isPick && !solo ? '<b>' + (amCaptain ? 'Your pick' : 'Captain') + '</b>' : '') + '</span>' +
          '</button>'
        );
      })
      .join('');
    setHTML($('dc-options'), optionsHtml);
    $('dc-options').hidden = !opts.length;
    // custom numbers (produce, pricing)
    const custom = $('dc-custom');
    const wantCustom = (stage === 'produce' || stage === 'pricing') && !done;
    custom.hidden = !wantCustom;
    if (wantCustom && custom.dataset.stage !== stage + payload.round) {
      custom.dataset.stage = stage + payload.round;
      $('dc-msg').textContent = '';
      if (stage === 'produce') {
        $('dc-custom-label').textContent = 'Or type a number of extra chips (0 to ' + (me.maxExtraProduction || 0) + ')';
        $('dc-custom-fields').innerHTML = '<label class="dc-f"><span>Extra chips</span><input id="dc-in-extra" type="text" inputmode="numeric" autocomplete="off" maxlength="6" placeholder="0"></label>';
        digitsOnly($('dc-in-extra'), 6);
      } else {
        $('dc-custom-label').textContent = 'Or type your own price for Tech ' + me.techLevel + ' chips ($1 to $' + (payload.maxPrice || 90) + '). Choose how many to sell in Your chips above.';
        $('dc-custom-fields').innerHTML = '<label class="dc-f"><span>Price $</span><input id="dc-in-price" type="text" inputmode="numeric" autocomplete="off" maxlength="6" placeholder="' + me.price + '"></label>';
        digitsOnly($('dc-in-price'), 6);
      }
    }
    $('dc-custom-btn').textContent = amCaptain ? 'Use' : 'Propose';
    // status line
    let status = '';
    if (stage === 'briefing') status = '';
    else if (done) status = 'Confirmed: <b>' + escapeHtml(eff ? choiceLabel(stage, eff.value, me) : stage === 'pricing' ? '$' + me.price + ' for ' + me.quantity + ' chips' : stage === 'invest' ? 'No upgrade' : 'Automatic 50 only') + '</b>';
    else if (solo) status = pick ? 'Your pick: <b>' + escapeHtml(choiceLabel(stage, pick.value, me)) + '</b>' : 'Tap an option.';
    else if (amCaptain) status = (pick ? 'Your pick: <b>' + escapeHtml(choiceLabel(stage, pick.value, me)) + '</b>' : 'Tap an option to pick it.') + (props.list.length ? ' · ' + props.list.length + ' proposal' + (props.list.length > 1 ? 's' : '') + ' from the team' : '');
    else {
      const mineP = props.list.find((v) => v.memberName === myMemberName);
      status = (pick ? 'Captain\u2019s pick: <b>' + escapeHtml(choiceLabel(stage, pick.value, me)) + '</b>' : 'The captain hasn\u2019t picked yet.') + (mineP ? ' · You proposed <b>' + escapeHtml(choiceLabel(stage, mineP.value, me)) + '</b>' : '');
    }
    setHTML($('dc-status'), status);
    // the button
    const btn = $('dc-confirm');
    btn.classList.toggle('not-mine', !amCaptain && !done);
    btn.classList.toggle('is-done', done);
    const fallback = stage === 'pricing' ? offerText(me.price, me.quantity, me) : stage === 'invest' ? 'No upgrade' : 'Automatic 50 only';
    const what = eff ? choiceLabel(stage, eff.value, me) : fallback;
    if (done) {
      btn.disabled = true;
      $('dc-confirm-label').textContent = stage === 'pricing' ? 'Locked in' + (me.lockBonus ? ' · ' + me.lockBonus + '% early bonus' : '') : stage === 'briefing' ? 'Ready' : 'Confirmed';
    } else if (!amCaptain) {
      btn.disabled = true;
      $('dc-confirm-label').textContent = 'Captain ' + (payload.captainName || '') + ' confirms';
    } else {
      btn.disabled = false;
      $('dc-confirm-label').textContent = stage === 'briefing' ? 'Ready' : stage === 'pricing' ? 'Lock in ' + what : 'Confirm: ' + what;
    }
    const lockedCount = payload.teams.filter((t) => t.locked).length;
    const nextBonus = payload.lockBonusOn && payload.lockBonusTable ? payload.lockBonusTable[lockedCount] || 0 : 0;
    let note = '';
    if (done && stage === 'invest' && payload.investing && payload.investing.open && payload.investorName && payload.investorName !== payload.captainName) {
      note = amInvestor ? 'Your captain confirmed. Press "Done investing" when you are finished.' : 'Waiting for investor ' + payload.investorName + ' to finish.';
    } else if (!done && amCaptain && !solo && eff && eff.source === 'team') {
      note = 'Not picked yet: if time runs out, the team\u2019s most-proposed option is used.';
    } else if (!done && !amCaptain) {
      note = 'If the captain doesn\u2019t confirm in time, their pick is used, or else the most-proposed option.';
    } else if (!done && stage === 'pricing' && nextBonus) {
      note = 'Lock in now and Apple counts your deal ' + nextBonus + '% better. Final once locked.';
    }
    $('dc-note').textContent = note;
    const teams = payload.teams || [];
    const readyN = teams.filter((t) => (stage === 'pricing' ? t.locked : t.ready)).length;
    setHTML(
      $('dc-wait'),
      '<span class="sw-count"><b>' + readyN + '</b>/' + teams.length + ' ' + (stage === 'pricing' ? 'locked in' : 'ready') + '</span>' +
      teams.map((t) => '<span class="sw-chip' + ((stage === 'pricing' ? t.locked : t.ready) ? ' on' : '') + (t.teamId === myTeamId ? ' me' : '') + '" style="--c:' + colorFor(t.teamId) + '" title="' + escapeHtml(t.teamName) + '">' + escapeHtml(symbolFor(t.teamName)) + '</span>').join('')
    );
    $('dc-mini').__next =
      '<span><i>Cash</i><b class="' + (me.capital < 0 ? 'neg' : '') + '" title="' + money(me.capital) + '">' + (me.capital != null ? kmoney(me.capital) : '—') + '</b></span>' +
      '<span><i>Chips to sell</i><b>' + Number(me.sellable != null ? me.sellable : me.inventory).toLocaleString('en-US') + '</b></span>' +
      '<span><i>Unit cost</i><b>' + money2(me.unitCost || 0) + '</b></span>' +
      '<span><i>Worth</i><b title="' + money(me.worth) + '">' + kmoney(me.worth) + '</b></span>';
    setHTML($('dc-mini'), $('dc-mini').__next);
  }
  function sendPick(choice, fromCustom) {
    act('TEAM_PICK', { choice }, (res) => {
      if (!res || !res.ok) {
        // undo the instant highlight: redraw the options from the last state
        $('dc-options').__html = null;
        if (lastState) scheduleRender();
        const msg = (res && res.error) || 'That option is not available.';
        if (fromCustom) $('dc-msg').textContent = msg;
        else appendNotice(msg, 'bad');
        return Sound.error();
      }
      if (fromCustom) {
        const prev = $('dc-msg').textContent;
        $('dc-msg').textContent = res.note || [prev, res.as === 'proposal' ? 'Sent to your captain.' : ''].filter(Boolean).join(' ');
      }
      Sound.click();
    });
  }
  $('dc-options').addEventListener('click', (e) => {
    const b = e.target.closest('.dc-opt');
    if (!b || b.disabled) return;
    const o = decideOpts.find((x) => x.key === b.dataset.key);
    if (!o) return;
    // Show the tap at once; the next state message confirms it.
    if (socket.connected && seatLive) {
      $('dc-options').querySelectorAll('.dc-opt.mine').forEach((x) => {
        x.classList.remove('mine');
        x.setAttribute('aria-pressed', 'false');
      });
      b.classList.add('mine');
      b.setAttribute('aria-pressed', 'true');
    }
    sendPick(o.choice);
  });
  $('dc-custom').addEventListener('submit', (e) => {
    e.preventDefault();
    const me = meOf(lastState);
    if (!me) return;
    const msg = $('dc-msg');
    if (decideStage === 'produce') {
      const raw = $('dc-in-extra').value;
      const n = readWhole(raw);
      if (n == null) return (msg.textContent = 'Type a whole number, like 40.');
      const max = me.maxExtraProduction || 0;
      if (n > max) msg.textContent = 'The most you can make this round is ' + max + ' extra. Using ' + max + '.';
      else msg.textContent = '';
      sendPick({ extra: Math.min(n, max) }, true);
      $('dc-in-extra').value = '';
    } else if (decideStage === 'pricing') {
      const p = readWhole($('dc-in-price').value);
      const maxP = (lastState && lastState.maxPrice) || 90;
      if (p == null || p < 1) return (msg.textContent = 'Type a price in whole dollars, from $1 to $' + maxP + '.');
      msg.textContent = p > maxP ? 'Apple pays at most $' + maxP + ' for Tech ' + me.techLevel + ' chips this round, so the price is $' + maxP + '.' : '';
      sendPick({ price: Math.min(p, maxP), sell: normSell(me, sellDraftFor(lastState, me)) }, true);
      $('dc-in-price').value = '';
    }
  });
  $('dc-confirm').addEventListener('click', () => {
    const st = lastState;
    const me = meOf(st);
    if (!me || !amCaptain) return;
    const stage = st.stage;
    const go = () => {
      $('dc-confirm').disabled = true;
      act('STAGE_CONFIRM', {}, (res) => {
        if (!res || !res.ok) {
          $('dc-confirm').disabled = false;
          if (res && res.error) appendNotice(res.error, 'bad');
          Sound.error();
        } else {
          Sound.lockIn();
          if (window.Juice) Juice.burst($('dc-confirm'), { color: 'var(--ok)', count: 10 });
        }
      });
    };
    if (stage === 'briefing') return go();
    const props = me.proposals || {};
    const eff = props.effective;
    const teamSize = (me.members || []).length;
    const pickLabel = eff ? choiceLabel(stage, eff.value, me) : stage === 'pricing' ? offerText(me.price, me.quantity, me) : stage === 'invest' ? 'No upgrade' : 'Automatic 50 only';
    const others = teamSize > 1 ? (props.list || []).filter((v) => !eff || v.choice !== eff.choice) : [];
    const disagree = others.length ? ' ' + others.length + ' teammate proposal' + (others.length > 1 ? 's differ' : ' differs') + ' from this.' : '';
    let msg = '';
    if (stage === 'invest') {
      const v = eff ? eff.value : 'none';
      const cost = (v === 'tech' || v === 'both' ? me.nextTechCost || 0 : 0) + (v === 'capacity' || v === 'both' ? me.nextCapacityCost || 0 : 0);
      msg = (cost ? 'This spends ' + money(cost) + (me.capital - cost < 0 ? ' and puts your cash at ' + money(me.capital - cost) + ' (5% interest a round on debt)' : '') + '. It can\u2019t be undone.' : 'No upgrades this round.') + disagree;
    } else if (stage === 'produce') {
      const n = eff ? eff.value.extra : me.extraProduction || 0;
      const ot = overtimeOf(me, n);
      msg = 'Your fab makes ' + (AUTO + n) + ' Tech ' + me.techLevel + ' chips when this phase ends, for ' + money(runCost(me, n)) + (ot ? ' (' + ot + ' of them at overtime cost)' : '') + '.' + disagree;
    } else {
      const price = eff ? eff.value.price : me.price;
      let warn = '';
      if (me.unitCost && price < me.unitCost) warn = ' $' + price + ' is below what a chip costs you (' + money2(me.unitCost) + '): every chip sold loses money.';
      const kept = lotsOf(me).reduce((s, l) => s + l.units, 0) - offeredOf(me, eff ? eff.value.sell : me.sell);
      if (kept > 0) warn += ' ' + kept + ' chips stay in stock (worth half their cost if never sold).';
      msg = 'Your offer becomes final for this round.' + warn + disagree;
    }
    showConfirm(stage === 'pricing' ? 'Lock in ' + pickLabel + '?' : 'Confirm: ' + pickLabel + '?', msg, stage === 'pricing' ? 'Lock in' : 'Confirm', go, { neutral: true });
  });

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
      setHTML(panel, '<div class="sp-line">' + Icons.dollar + '<span>Stake market open: investor <b>' + escapeHtml(payload.investorName || '') + '</b> can buy into companies ahead of you until the Invest phase ends.</span></div>' + footer);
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
      '<div class="sp-head"><div><div class="sp-title">' + Icons.dollar + 'Stake market</div><div class="sp-sub">Put cash into a company worth more than yours: its value then counts toward yours. Own 10% or more for a board seat (you see their plans as they make them).</div></div>' +
      '<div class="sp-budget"><i>Left this round</i><b>' + money(market.budget) + '</b></div></div>' +
      '<div class="sp-list">' + rows + '</div>' +
      (sel && !done
        ? '<form class="sp-buy" id="sp-form" novalidate>' +
          '<label class="dc-f"><span>Amount in ' + escapeHtml(sel.teamName) + ' (max ' + money(maxNow) + ')</span><input id="sp-amount" type="text" inputmode="numeric" maxlength="6" autocomplete="off" placeholder="1000"></label>' +
          '<div class="sp-quick">' + [500, 1000].filter((v) => v <= maxNow).map((v) => '<button type="button" class="btn btn-sm btn-ghost" data-amt="' + v + '">' + money(v) + '</button>').join('') + '<button type="button" class="btn btn-sm btn-ghost" data-amt="' + maxNow + '">Max</button></div>' +
          '<div class="sp-preview" id="sp-preview"></div>' +
          '<button class="btn btn-primary btn-block" id="sp-buy" type="submit">Invest</button>' +
          '</form>'
        : '<div class="sp-hint">' + (done ? 'You finished investing for this round.' : targets.some((t) => t.ahead) ? 'Tap a company ahead of you to invest.' : 'Nobody is ahead of you right now: nothing to buy' + (owners.length ? ', but you can buy back your own shares below.' : '.')) + '</div>') +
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
            if (res && res.ok) Sound.buy();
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
            if (res && res.ok) Sound.buy();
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
    invest: ['Tech +1', 'Capacity +1', 'Skip upgrades', 'Agreed'],
    produce: ['Make more', 'Make less', 'Just the automatic 50', 'Agreed'],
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
  function renderResults(payload) {
    Sound.results();
    $('res-round').textContent = payload.practice ? 'Practice' : payload.round;
    document.querySelector('#screen-results h1').firstChild.textContent = payload.practice ? '' : 'Round ';
    const pr = $('res-practice');
    pr.hidden = !payload.practice;
    if (payload.practice) {
      pr.innerHTML = Icons.book + '<span><b>Practice round: nothing here counts.</b> ' + (payload.nextIn ? 'In about ' + payload.nextIn + ' seconds every' : 'Next, every') + ' company goes back to its starting cash and chips, and the real game begins.</span>';
    }
    $('res-mp').textContent = Math.round(payload.marketPrice);
    const shockEl = $('res-shock-banner');
    if (payload.shock) {
      shockEl.classList.add('active');
      fillShock('res-', payload.shock);
    } else shockEl.classList.remove('active');
    const mine = payload.results.find((r) => r.teamId === myTeamId);
    $('res-my-sold').innerHTML = mine ? mine.quantitySold + '<small>/' + mine.quantityOffered + '</small>' : '—';
    $('res-my-profit').textContent = mine ? money(mine.profit) : '—';
    $('res-my-profit').className = 'v' + (mine && mine.profit < 0 ? ' neg' : '');
    $('res-my-worth').innerHTML = mine ? kmoney(mine.worth) + (mine.worthChange != null ? '<small class="' + (mine.worthChange >= 0 ? 'chg-up' : 'chg-down') + '">' + (mine.worthChange >= 0 ? '+' : '') + kmoney(mine.worthChange) + '</small>' : '') : '—';
    // what each batch sold for (older chips go at their own, lower price)
    const rb = $('res-batches');
    const lines = (mine && mine.batches) || [];
    rb.hidden = !mine;
    if (mine) {
      const sold = lines.length ? lines.map((x) => '<b>Tech ' + x.tech + ' \u00d7' + x.units + '</b> at ' + money2(x.price)).join(' \u00b7 ') : 'nothing';
      rb.innerHTML = 'Sold: ' + sold + (mine.unsoldInventory ? ' \u00b7 still in stock: <b>' + mine.unsoldInventory + '</b> chips' : '') + ' \u00b7 made this round: <b>' + mine.unitsMade + '</b> Tech ' + (mine.madeTech != null ? mine.madeTech : mine.techLevel) + ' chips for ' + money(mine.productionCost);
    }
    const body = $('res-table-body');
    body.innerHTML = payload.results
      .slice()
      .sort((a, b) => b.worth - a.worth)
      .map(
        (r) =>
          '<tr' + (r.teamId === myTeamId ? ' class="me"' : '') + '><td><b>' + escapeHtml(r.teamName) + '</b></td>' +
          '<td>$' + r.price + '</td><td>' + money2(r.dealPrice) + '</td><td>' + r.share + '%</td>' +
          '<td>' + r.quantitySold + '<span class="muted">/' + r.quantityOffered + '</span></td><td>' + money(r.revenue) + '</td>' +
          '<td>' + money(r.productionCost) + '</td>' +
          '<td class="' + (r.profit > 0 ? 'profit-pos' : r.profit < 0 ? 'profit-neg' : '') + '">' + money(r.profit) + '</td>' +
          '<td>' + r.unsoldInventory + '</td><td>' + money(r.worth) + '</td></tr>'
      )
      .join('');
    $('res-waiting-text').textContent = payload.practice ? 'The real game starts automatically' + (payload.nextIn ? ' in about ' + payload.nextIn + ' seconds.' : '.') : payload.isFinalRound ? 'Tallying final team worth…' : 'Round ' + (payload.round + 1) + ' opens automatically in a few seconds.';
    renderRoundContribution(payload.round);
    renderSettlement(payload);
    renderStandings(payload);
    const best = payload.results.slice().sort((a, b) => b.quantitySold - a.quantitySold)[0];
    if (mine && best && best.teamId === myTeamId && mine.quantitySold > 0) setTimeout(() => triggerCelebration(mine.quantitySold + ' chips, ' + money(mine.revenue) + ' revenue'), 900 + payload.results.length * 350);
  }
  function renderRoundContribution(round) {
    const el = $('res-contrib');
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
  // Apple's order as one bar, split by who sold what; then each company,
  // best deal first.
  function renderSettlement(payload) {
    const rows = payload.results.slice().sort((a, b) => (a.buyOrder || 99) - (b.buyOrder || 99));
    const order = Math.max(payload.totalDemand || 0, payload.totalSold || 0, 1);
    const sold = payload.totalSold != null ? payload.totalSold : rows.reduce((s, r) => s + r.quantitySold, 0);
    $('settle-demand').textContent = 'Order ' + Number(payload.totalDemand || 0).toLocaleString('en-US') + ' · sold ' + Number(sold).toLocaleString('en-US') + ' · offered ' + Number(payload.totalOffered || 0).toLocaleString('en-US');
    $('order-split').innerHTML =
      rows
        .filter((r) => r.quantitySold > 0)
        .map((r, i) => '<span class="os-seg' + (r.teamId === myTeamId ? ' me' : '') + '" style="--w:' + ((r.quantitySold / order) * 100).toFixed(2) + '%;--c:' + colorFor(r.teamId) + ';--d:' + (0.2 + i * 0.25).toFixed(2) + 's" title="' + escapeHtml(r.teamName) + ': ' + r.quantitySold + '"><b>' + escapeHtml(symbolFor(r.teamName)) + '</b></span>')
        .join('') + (sold < order ? '<span class="os-gap" style="--w:' + (((order - sold) / order) * 100).toFixed(2) + '%" title="Apple wanted more than was offered"></span>' : '');
    $('settle-rows').innerHTML = rows
      .map((r, i) => {
        const pct = r.quantityOffered ? Math.round((r.quantitySold / r.quantityOffered) * 100) : 0;
        const why = [];
        if (r.techLevel) why.push('Tech ' + r.techLevel);
        if (r.lockBonus) why.push(r.lockBonus + '% early lock');
        return (
          '<div class="sr' + (r.teamId === myTeamId ? ' me' : '') + '" style="--d:' + (0.35 + i * 0.4).toFixed(2) + 's;--c:' + colorFor(r.teamId) + '">' +
          '<span class="sr-n">' + (i + 1) + '</span>' +
          '<span class="sr-name"><b>' + escapeHtml(r.teamName) + '</b><small>$' + r.price + ' \u2192 deal ' + money2(r.dealPrice) + (why.length ? ' (' + why.join(', ') + ')' : '') + '</small></span>' +
          '<span class="sr-bar"><i style="--w:' + pct + '%"></i></span>' +
          '<span class="sr-sold"><b>' + r.quantitySold + '</b>/' + r.quantityOffered + (r.soldOut ? ' <em>sold out</em>' : '') + '</span>' +
          '<span class="sr-left">' + r.share + '% of order</span>' +
          '</div>'
        );
      })
      .join('');
  }
  function renderStandings(payload) {
    const candles = payload.candles || {};
    const order = payload.results.slice().sort((a, b) => (b.worth || 0) - (a.worth || 0));
    const slots = (payload.round || 1) + 1;
    const labels = ['Start'];
    for (let r = 1; r < slots; r++) labels.push('R' + r);
    Candles.board(
      $('standings-board'),
      order.map((r) => {
        const srv = candles[r.teamId] || [];
        return { id: r.teamId, name: r.teamName, color: colorFor(r.teamId), me: r.teamId === myTeamId, candles: srv.map((c) => ({ x: c.round, o: c.o, h: c.h, l: c.l, c: c.c, v: c.sold })) };
      }),
      { slots, labels, height: 84, minSpan: 500, fmt: kmoney }
    );
  }

  // ---------- game over ----------
  let lastCandles = null;
  function renderGameOver(payload) {
    if (payload.winner && payload.winner.teamId === myTeamId) Sound.victory();
    else Sound.results();
    $('final-winner-banner').textContent = payload.winner ? payload.winner.teamName + ' wins' : 'Game over';
    $('final-leaderboard').innerHTML = payload.leaderboard
      .map((t, idx) => {
        const mvp = (t.contributions || []).slice().sort((a, b) => b.total - a.total)[0];
        const parts = ['Company ' + money(t.ownValue) + ' (cash ' + money(t.capital) + ', ' + t.inventory + ' chips, Tech ' + t.techLevel + ' · Capacity ' + t.capacityLevel + ')'];
        if (t.stakesValue) parts.push('+ stakes ' + money(t.stakesValue));
        if (t.outsidePct) parts.push('\u2212 ' + t.outsidePct + '% owned by investors');
        return (
          '<div class="leaderboard-row' + (idx === 0 ? ' first' : '') + '">' +
          '<div class="rank">' + (idx === 0 ? Icons.star : '') + (idx + 1) + '</div>' +
          '<div class="name"><b>' + escapeHtml(t.teamName) + '</b>' + (t.teamId === myTeamId ? ' <span class="badge badge-you">You</span>' : '') +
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
    const rows = [['round', 'marketPrice', 'appleOrder', 'news', 'company', 'price', 'dealPrice', 'shareOfOrder', 'offered', 'sold', 'revenue', 'unitsMade', 'unitCost', 'productionCost', 'profit', 'interest', 'unsold', 'cash', 'tech', 'capacity', 'companyValue', 'worth', 'ownedByInvestorsPct']];
    lastHistory.forEach((h) =>
      h.results.forEach((r) => rows.push([h.round, h.marketPrice, h.totalDemand, h.shock ? h.shock.title : '', r.teamName, r.price, r.dealPrice, r.share, r.quantityOffered, r.quantitySold, r.revenue, r.unitsMade, r.unitCost, r.productionCost, r.profit, r.interest, r.unsoldInventory, r.capital, r.techLevel, r.capacityLevel, r.companyValue, r.worth, r.outsidePct]))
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
  socket.on('connect', () => attachSeat()); // first connection and every reconnection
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
    lastTicker = {};
    resetLiveChart();
    sellDraft = null;
    sellDraftKey = '';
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
    lastTicker = {};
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
    $('dc-msg').textContent = '';
    // a new phase: fold the phone chat sheet away so the decision shows
    if (isSheetMode() && document.body.classList.contains('chat-open')) openChatSheet(true);
    if (p.stage === 'briefing') return; // the news card opens the round
    if (newsHeroOn) dockNewsHero();
    const copy = STAGE_COPY[p.stage];
    if (!copy) return;
    if (isSheetMode() && document.activeElement && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
      const y = $('stage-track').getBoundingClientRect().top + window.scrollY - 60;
      window.scrollTo({ top: Math.max(0, y), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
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
    if (lastState) lastState.timeLeft = timeLeft;
    if (lastTeamsSnapshot && currentStage === 'pricing') sampleChartPoint(lastTeamsSnapshot);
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
    Sound.tick();
    const pill = $('sealed-pill');
    pill.hidden = false;
    if (window.Juice) Juice.squish(pill);
  });
  onRoom('CHAT_SYNC', (payload) => {
    chatLogEl('team').innerHTML = '<div class="chat-empty">Your team\u2019s private channel. Proposals and the captain\u2019s confirmations show up here too.</div>';
    chatLogEl('global').innerHTML = '<div class="chat-empty">Every company reads this. Lock-ins, upgrades and investments show up here.</div>';
    (payload.team || []).forEach((m) => routeChatMessage(m, true));
    (payload.global || []).forEach((m) => routeChatMessage(m, true));
  });
  onRoom('ROOM_CLOSED', ({ reason }) => endSession('Room closed', reason || 'The host has closed this room.'));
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
      return { round: lastState.round, phase: lastState.phase, stage: lastState.stage || null, practice: !!lastState.practice, practiceDone: !!lastState.practiceDone, stageLength: currentStageLength, timeLeft: lastTimeLeft, amCaptain, amInvestor, investing: lastState.investing || null, me: meOf(lastState) };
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
