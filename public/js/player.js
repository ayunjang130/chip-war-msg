(function () {
  // Team colors deliberately avoid red/blue (reserved for price direction).
  const TEAM_COLORS = ['#e6dfcf', '#5fa8b3', '#c8a45c', '#b98bc4', '#8fb36e', '#9a8fd6', '#d39a62', '#8b9bb4'];
  const COLOR_UP = '#d64b4f';
  const COLOR_DOWN = '#3e80d6';
  const SESSION_KEY = 'chipwar_session';
  const CONTRIB_COLORS = { pricing: '#c8a45c', investment: '#9a8fd6', execution: '#4e9f80', communication: '#5fa8b3' };

  const socket = io();

  let myRoomCode = null;
  let myTeamId = null;
  let myMemberId = null;
  let myMemberName = null;
  let selectedJoinTeamId = null;
  let lastState = null;
  let lastTimeLeft = null;
  let lastTicker = {};
  let lastPriceByTeam = {};
  let lastQtyByTeam = {};
  let lastTechByTeam = {};
  let lastCapByTeam = {};
  let lastLockByTeam = {};
  let priceTimer = null;
  let lastHistory = [];
  let charts = {};
  let chartSeries = {};
  let chartStartTime = null;
  let lastTeamsSnapshot = null;
  let lastValidPriceByTeam = {};
  let confirmCallback = null;
  let activeChannel = 'team';
  let amILeader = false;
  // What this member may do, per their role (server-computed, per socket).
  let myPerms = { price: true, lock: true, invest: true, production: true, global: true };
  let myRoleName = null;
  const can = (perm) => !!myPerms[perm];
  let sealedNow = false;
  // Teammates who aren't the captain type a draft into price/quantity and
  // send it as a suggestion; the draft must not be overwritten by syncs.
  let draftDirty = false;
  // A box you just changed (typing or − / +) isn't overwritten by a sync
  // until the server has had time to echo the new value back.
  const localEditAt = { 'in-prod': 0, 'in-qty': 0, 'in-price': 0 };
  const recentlyEdited = (id) => Date.now() - localEditAt[id] < 900;
  let draftRound = null;
  let myLeaderName = null;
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
  const ACTION_ICON = { lock: 'lock', tech_up: 'cpu', tech_down: 'cpu', capacity_up: 'layers', capacity_down: 'layers' };
  function money(n) {
    n = Math.round(n || 0);
    return n < 0 ? '-$' + Math.abs(n).toLocaleString() : '$' + n.toLocaleString();
  }
  function colorFor(key) {
    let h = 0;
    key = String(key || '');
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
    return TEAM_COLORS[Math.abs(h) % TEAM_COLORS.length];
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function symbolFor(name) {
    const clean = String(name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return (clean.slice(0, 4) || 'TEAM').padEnd(3, 'X');
  }
  function companyValue(t) {
    if (t.capital == null) return null;
    return t.capital + t.inventory * 10 + (t.upgradeBook || 0) * 0.5;
  }
  function money2(n) {
    const v = Number(n) || 0;
    return (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }

  const wafer = window.WaferMap ? WaferMap($('wafer')) : null;
  function activateScreen(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    $(id).classList.add('active');
    const inSession = id !== 'screen-join' && id !== 'screen-blocked';
    $('session-bar').style.display = inSession && myTeamId ? '' : 'none';
    if (wafer) (id === 'screen-join' ? wafer.start() : wafer.stop());
    window.scrollTo(0, 0);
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
    if (!$(target).classList.contains('active')) activateScreen(target);
  }
  function forgetSession() {
    localStorage.removeItem(SESSION_KEY);
    myRoomCode = null;
    myTeamId = null;
    myMemberId = null;
    myMemberName = null;
    lastState = null;
  }
  function saveSession() {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ roomCode: myRoomCode, teamId: myTeamId, memberId: myMemberId, memberName: myMemberName }));
  }
  function adoptJoin(res) {
    myRoomCode = res.roomCode;
    myTeamId = res.teamId;
    myMemberId = res.memberId;
    myMemberName = res.memberName || myMemberName;
    $('bar-room').textContent = myRoomCode;
    saveSession();
  }

  // ---------- confirm/notice modal ----------
  function showConfirm(title, message, confirmLabel, onConfirm, opts) {
    opts = opts || {};
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok-btn').textContent = confirmLabel || 'Confirm';
    $('confirm-ok-btn').className = 'btn ' + (opts.neutral ? 'btn-primary' : 'btn-danger');
    $('confirm-cancel-btn').style.display = opts.noCancel ? 'none' : '';
    $('confirm-box').classList.toggle('neutral', !!opts.neutral);
    confirmCallback = onConfirm || null;
    $('confirm-modal').classList.add('active');
    setTimeout(() => $('confirm-ok-btn').focus(), 30);
  }
  function closeConfirm() {
    $('confirm-modal').classList.remove('active');
    confirmCallback = null;
  }
  $('confirm-cancel-btn').addEventListener('click', closeConfirm);
  $('confirm-ok-btn').addEventListener('click', () => {
    const cb = confirmCallback;
    closeConfirm();
    if (cb) cb();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('confirm-modal').classList.contains('active') && $('confirm-cancel-btn').style.display !== 'none') closeConfirm();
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
    socket.emit('LOOKUP_ROOM', { roomCode: code }, (res) => {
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
    btn.disabled = true;
    btn.textContent = 'Creating…';
    socket.emit('JOIN_ROOM', { roomCode, teamName, memberName }, (res) => {
      btn.disabled = false;
      btn.textContent = 'Create team';
      if (!res || !res.ok) {
        if (res && res.error === 'GAME_IN_PROGRESS') return activateScreen('screen-blocked');
        err.textContent = res && res.error === 'ROOM_FULL' ? 'This room already has the maximum number of teams.' : 'Room not found. Check the code.';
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
    btn.disabled = true;
    btn.textContent = 'Joining…';
    socket.emit('JOIN_ROOM', { roomCode, teamId: selectedJoinTeamId, memberName }, (res) => {
      btn.disabled = false;
      btn.textContent = 'Join team';
      if (!res || !res.ok) {
        err.textContent = res && res.error === 'TEAM_FULL' ? 'That team just filled up. Pick another.' : "Couldn't join. Try again.";
        return;
      }
      adoptJoin(res);
    });
  }
  $('btn-join-existing').addEventListener('click', doJoinExisting);
  $('in-membername').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doJoinExisting();
  });

  function tryAutoRejoin() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    } catch (e) {
      saved = null;
    }
    if (!saved || !saved.roomCode || !saved.teamId || !saved.memberId) return;
    myMemberName = saved.memberName || null;
    socket.emit('JOIN_ROOM', { roomCode: saved.roomCode, teamId: saved.teamId, memberId: saved.memberId }, (res) => {
      if (res && res.ok) adoptJoin(res);
      else forgetSession();
    });
  }

  $('btn-exit-blocked').addEventListener('click', () => {
    $('in-roomcode').value = '';
    showStep('roomcode');
    activateScreen('screen-join');
  });

  function backToJoin() {
    forgetSession();
    $('in-roomcode').value = '';
    $('in-teamname').value = '';
    $('in-creatorname').value = '';
    $('in-membername').value = '';
    setPhaseClasses('lobby');
    showStep('roomcode');
    activateScreen('screen-join');
  }
  function leaveRoom() {
    showConfirm('Leave this game?', "You'll give up your seat. Your team keeps playing, and you can rejoin with the room code if a seat is open.", 'Leave game', () => {
      socket.emit('LEAVE_ROOM', { roomCode: myRoomCode, teamId: myTeamId, memberId: myMemberId });
      backToJoin();
    });
  }
  ['btn-leave-room', 'btn-leave-room-bar', 'btn-leave-room-final'].forEach((id) => $(id).addEventListener('click', leaveRoom));

  // ---------- lobby ----------
  let lobbyMyRole = null;
  function renderLobby(payload) {
    $('lobby-roomcode').textContent = payload.roomCode;
    $('bar-room').textContent = payload.roomCode;
    $('lobby-count').textContent = payload.teams.length;
    const me = payload.teams.find((t) => t.teamId === myTeamId);
    $('lobby-company').textContent = me ? me.teamName : '—';
    $('lobby-you-are').textContent = myMemberName ? 'You are ' + myMemberName + '.' : '';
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

    if (me) {
      const roster = $('lobby-roster-list');
      roster.innerHTML = '';
      me.members.forEach((m) => {
        const row = document.createElement('div');
        row.className = 'roster-row';
        row.innerHTML =
          '<span class="dot ' + (m.connected ? 'on' : 'off') + '"></span><span>' + escapeHtml(m.memberName) + '</span>' +
          (m.memberName === myMemberName ? '<span class="badge badge-you">You</span>' : '') +
          (m.role ? '<span class="role-name">' + escapeHtml(m.role) + '</span>' : '') +
          (m.isLeader ? '<span class="role" title="Team lead: covers any role nobody holds">' + Icons.crown + 'Lead</span>' : !m.connected ? '<span class="role">Offline</span>' : '');
        roster.appendChild(row);
      });
      const open = me.maxMembers - me.memberCount;
      $('lobby-seats').textContent = open > 0 ? open + ' open seat' + (open === 1 ? '' : 's') : 'Full';
      const many = (me.roles || []).length > 1;
      const before = lobbyMyRole;
      const myR = (me.roles || []).find((r) => r.holderName === myMemberName);
      lobbyMyRole = myR ? myR.key : null;
      $('lobby-roles').innerHTML = roleListHtml(me, false);
      $('pos-sub').textContent = many
        ? 'Everyone votes in every phase. Your position makes the final call for its phase. A position nobody takes is covered by the team lead.'
        : 'You run every phase yourself. Teammates who join will split the positions.';
      if (lobbyMyRole && lobbyMyRole !== before) {
        const row = document.querySelector('#lobby-roles .pos-card[data-role-key="' + lobbyMyRole + '"]');
        if (row) row.classList.add('just-picked');
      }
    }
  }

  // ---------- market shock + live rank preview ----------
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
  function renderRankPreview(preview) {
    const el = $('rank-preview');
    if (!preview) return (el.style.display = 'none');
    el.style.display = 'flex';
    el.classList.remove('safe', 'caution', 'risk');
    el.classList.add(preview.status);
    $('rank-preview-num').textContent = '#' + preview.rank;
    const label =
      preview.status === 'safe'
        ? 'On track to sell all ' + preview.offered
        : preview.status === 'caution'
        ? 'Only ' + preview.predictedSold + ' of ' + preview.offered + ' would sell'
        : preview.offered === 0
        ? "You're offering 0 chips"
        : 'Scored too low to sell anything';
    $('rank-preview-text').innerHTML = escapeHtml(label) + '<small>Predicted finish of ' + preview.totalTeams + ' teams</small>';
  }

  // ---------- live price chart ----------
  // Live price board: one small candle chart per team, each candle a slice
  // of the round (about 12 per round), red when the price rose in that
  // slice, blue when it fell. Same look as the projector.
  function liveSlices() {
    // the price chart covers the Pricing phase only
    const T = Math.max(10, currentStage === 'pricing' && currentStageLength ? currentStageLength : (lastState && lastState.roundTimerSeconds) || 180);
    const size = Math.max(5, Math.ceil(T / 12));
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
  // A price only goes on the chart once it has held for 4 seconds (or the
  // team locks in), so typing and quick -/+ clicks don't show as spikes.
  const priceSettler = Candles.settler(Candles.SETTLE_MS);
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
    drawLiveChart(teams);
  }

  function resetLiveChart() {
    chartSeries = {};
    chartStartTime = null;
    lastTeamsSnapshot = null;
    lastValidPriceByTeam = {};
    priceSettler.reset();
    const lb = $('live-board');
    if (lb) lb.innerHTML = '';
  }

  // ---------- roles ----------
  function roleFor(team, perm) {
    return ((team && team.roles) || []).find((r) => r.perms.indexOf(perm) >= 0) || null;
  }
  function actingFor(team, perm) {
    const r = roleFor(team, perm);
    return r ? r.actingName : null;
  }
  // Role cards: who holds each role, and Take / Release buttons.
  const ROLE_RUNS = { ceo: 'Every phase', sales: 'Pricing', operations: 'Invest · Produce', investment: 'Invest', production: 'Produce', intel: 'Briefing · All Teams' };
  function roleListHtml(team, compact) {
    const roles = (team && team.roles) || [];
    return roles
      .map((r) => {
        const mine = r.holderName && r.holderName === myMemberName;
        const heldOnline = r.holderName && r.holderConnected && !mine;
        const who = mine ? 'You' : r.holderName ? r.holderName + (r.holderConnected ? '' : ' (offline)') : 'Open';
        const covered = (!r.holderName || !r.holderConnected) && r.actingName ? '<span class="rl-cover">Covered by ' + escapeHtml(r.actingName === myMemberName ? 'you' : r.actingName) + '</span>' : '';
        const btn = mine
          ? '<button type="button" class="btn btn-sm btn-ghost" data-pick-role="">Release</button>'
          : heldOnline
            ? ''
            : '<button type="button" class="btn btn-sm" data-pick-role="' + r.key + '">Take</button>';
        if (compact) {
          return '<span class="rb-chip' + (mine ? ' mine' : '') + (!r.holderName ? ' open' : '') + '" title="' + escapeHtml(r.desc) + '">' + Art.emblem(r.key, { size: 22 }) + '<b>' + escapeHtml(r.name) + '</b> ' + escapeHtml(who) + (btn && !mine ? btn : '') + '</span>';
        }
        const single = roles.length === 1;
        const cardBtn = single
          ? ''
          : mine
            ? '<button type="button" class="btn btn-sm btn-ghost" data-pick-role="">Release</button>'
            : heldOnline
              ? ''
              : '<button type="button" class="btn btn-sm btn-primary" data-pick-role="' + r.key + '">Take position</button>';
        return (
          '<div class="pos-card' + (mine || single ? ' mine' : '') + (r.holderName && !mine ? ' taken' : '') + (!r.holderName && !single ? ' open' : '') + '" data-role-key="' + r.key + '">' +
          '<div class="pc-runs">' + escapeHtml(ROLE_RUNS[r.key] || '') + '</div>' +
          '<div class="pc-emblem">' + Art.emblem(r.key, { size: 92 }) + '</div>' +
          '<div class="pc-name">' + escapeHtml(r.name) + '</div>' +
          '<div class="pc-desc">' + escapeHtml(r.desc) + '</div>' +
          '<div class="pc-foot"><div class="pc-who' + (r.holderName || single ? '' : ' open') + '">' + escapeHtml(single ? 'You' : who) + '</div>' + (single ? '' : covered) + cardBtn + '</div>' +
          '</div>'
        );
      })
      .join('');
  }
  function renderRoleBar(me) {
    const bar = $('role-bar');
    const roles = (me && me.roles) || [];
    if (roles.length <= 1) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    bar.innerHTML = '<span class="rb-label">Roles</span>' + roleListHtml(me, true);
    const tag = (id, perm) => {
      const el = $(id);
      const r = roleFor(me, perm);
      if (!el || !r) return;
      const mine = r.actingName === myMemberName;
      el.textContent = r.name + ': ' + (mine ? 'You' : r.actingName || 'Open');
      el.classList.toggle('mine', mine);
    };
    tag('owner-invest', 'invest');
    tag('owner-prod', 'production');
    tag('owner-offer', 'price');
  }
  function clearOwnerTags() {
    ['owner-invest', 'owner-prod', 'owner-offer'].forEach((id) => {
      const el = $(id);
      if (el) el.textContent = '';
    });
  }
  document.addEventListener('click', (e) => {
    let b = e.target.closest('[data-pick-role]');
    // clicking anywhere on a free position card takes it
    if (!b) {
      const card = e.target.closest('.pos-card');
      if (card && !card.classList.contains('mine') && !card.classList.contains('taken')) b = card.querySelector('[data-pick-role]');
    }
    if (!b || !myRoomCode || !myTeamId) return;
    b.disabled = true;
    socket.emit('PICK_ROLE', { roomCode: myRoomCode, teamId: myTeamId, role: b.dataset.pickRole || null }, (res) => {
      b.disabled = false;
      if (!res || !res.ok) appendBlockedNotice((res && res.error) || 'Could not change role.');
      else Sound.click();
    });
  });

  // ---------- order board ----------
  function valueHtml(id, value, lastMap) {
    const prev = lastMap[id];
    let cls = '', arrow = '';
    if (prev != null && prev !== value) {
      const up = value > prev;
      cls = ' pop ' + (up ? 'up' : 'down');
      arrow = '<span class="value-arrow ' + (up ? 'up">▲' : 'down">▼') + '</span>';
    }
    lastMap[id] = value;
    return '<span class="flash-value' + cls + '">' + value + '</span>' + arrow;
  }
  function changePctFor(teamId, currentPrice) {
    if (!lastHistory.length) return null;
    const prev = lastHistory[lastHistory.length - 1].results.find((r) => r.teamId === teamId);
    if (!prev || !prev.price) return null;
    return ((currentPrice - prev.price) / prev.price) * 100;
  }

  function renderTicker(teams) {
    const el = $('ticker');
    el.innerHTML = '';
    teams.forEach((t) => {
      const key = t.price + ':' + t.quantity;
      const changed = lastTicker[t.teamId] != null && lastTicker[t.teamId] !== key;
      lastTicker[t.teamId] = key;
      const sealedRow = !!t.sealed;
      const sealIco = '<span class="seal-ico" title="Frozen when the sealed window opened">' + Icons.lock + '</span>';
      const priceHtml = sealedRow ? '<span class="sealed-val">' + t.price + '</span>' + sealIco : valueHtml(t.teamId, t.price, lastPriceByTeam);
      const qtyHtml = sealedRow ? '<span class="sealed-val">' + t.quantity + '</span>' : valueHtml(t.teamId, t.quantity, lastQtyByTeam);
      const techHtml = valueHtml(t.teamId, t.techLevel, lastTechByTeam);
      const capHtml = valueHtml(t.teamId, t.capacityLevel, lastCapByTeam);
      const justLocked = lastLockByTeam[t.teamId] === false && t.locked === true;
      lastLockByTeam[t.teamId] = t.locked;

      const chgPct = changePctFor(t.teamId, t.price);
      let chgCls = 'chg-flat', chgText = '—';
      if (chgPct != null) {
        if (chgPct > 0.05) (chgCls = 'chg-up'), (chgText = '▲ ' + chgPct.toFixed(1) + '%');
        else if (chgPct < -0.05) (chgCls = 'chg-down'), (chgText = '▼ ' + Math.abs(chgPct).toFixed(1) + '%');
        else chgText = '0.0%';
      }
      const pts = lastHistory.map((h) => h.results.find((r) => r.teamId === t.teamId)).filter(Boolean).map((r) => r.price);
      const settled = priceSettler.get(t.teamId);
      pts.push(settled != null ? settled : t.price);

      const row = document.createElement('div');
      row.className = 'watchlist-row' + (sealedRow ? ' sealed' : '') + (t.teamId === myTeamId ? ' mine' : '') + (changed ? ' flash' : '') + (justLocked ? ' lock-flash' : '') + (!t.connected && !t.isBot ? ' offline' : '');
      row.innerHTML =
        '<div class="sym"><span class="sym-dot" style="background:' + colorFor(t.teamId) + '"></span><span class="nm">' + escapeHtml(t.teamName) + '</span>' +
        (t.teamId === myTeamId ? '<span class="badge badge-you">You</span>' : '') + (t.isBot ? '<span class="badge badge-bot">Bot</span>' : '') + '</div>' +
        '<div>$' + priceHtml + '</div>' +
        '<div><span class="chg ' + chgCls + '">' + chgText + '</span></div>' +
        '<div>' + qtyHtml + '</div>' +
        '<div>' + techHtml + ' · ' + capHtml + '</div>' +
        '<div>' + Candles.deltaBars(pts.slice(-8)) + '</div>' +
        '<div class="lock-cell">' + (t.lockBonus ? '<span class="lock-bonus" title="Early-lock bonus: +' + t.lockBonus + ' Competitive Score">+' + t.lockBonus + '</span>' : '') + '<span class="lock-indicator ' + (t.locked ? 'locked' : 'open') + '" title="' + (t.locked ? 'Locked in' : 'Not locked yet') + '">' + (t.locked ? Icons.lock : Icons.unlock) + '</span></div>';
      el.appendChild(row);
    });
  }

  // ---------- contribution ----------
  function contribTags(c) {
    const s = c.stats || {};
    const tags = [];
    if (s.finalPrice) tags.push('Final price ×' + s.finalPrice);
    if (s.finalQty) tags.push('Final quantity ×' + s.finalQty);
    if (s.finalProduction) tags.push('Production order ×' + s.finalProduction);
    const ups = (s.techBuys || 0) + (s.capBuys || 0);
    if (ups) tags.push(ups + ' upgrade' + (ups > 1 ? 's' : '') + ' (' + money(s.investSpent) + ')');
    if (s.lockIns) tags.push('Locked in ×' + s.lockIns);
    const edits = (s.priceEdits || 0) + (s.qtyEdits || 0);
    if (edits) tags.push(edits + ' edit' + (edits > 1 ? 's' : ''));
    const msgs = (s.teamMsgs || 0) + (s.globalMsgs || 0);
    if (msgs) tags.push(msgs + ' message' + (msgs > 1 ? 's' : ''));
    return tags;
  }
  function contribRowHtml(m, teamTotal, opts) {
    opts = opts || {};
    const c = m.contribution || { total: 0, share: 0, pricing: 0, investment: 0, execution: 0, communication: 0, recent: [], stats: {} };
    const pct = (x) => (teamTotal > 0 ? (x / teamTotal) * 100 : 0).toFixed(1) + '%';
    const tags = contribTags(c);
    const log = (opts.logFilter ? c.recent.filter(opts.logFilter) : c.recent).slice().reverse();
    return (
      '<div class="contrib-row' + (opts.open ? ' open' : '') + '" data-name="' + escapeHtml(m.memberName) + '">' +
      '<div class="contrib-top"><span class="nm">' + escapeHtml(m.memberName) + '</span>' +
      (m.memberName === myMemberName && opts.markMe !== false ? '<span class="badge badge-you">You</span>' : '') +
      (opts.mvp ? '<span class="mvp-tag">' + Icons.award + 'MVP</span>' : '') +
      (m.isLeader ? '<span class="icon-slot" style="color:var(--gold)" title="Team leader">' + Icons.crown + '</span>' : '') +
      '<span class="share">' + c.share + '%</span></div>' +
      '<div class="contrib-bar">' +
      ['pricing', 'investment', 'execution', 'communication'].map((k) => '<span style="width:' + pct(c[k]) + '; background:' + CONTRIB_COLORS[k] + '" title="' + k + ' ' + c[k] + ' pts"></span>').join('') +
      '</div>' +
      '<div class="contrib-tags">' + (tags.length ? tags.map((t) => '<span class="t">' + escapeHtml(t) + '</span>').join('') : '<span class="t">No actions yet</span>') + '<span class="t" style="border-color:transparent; background:none; color:var(--ink-dim)">' + c.total + ' pts</span></div>' +
      (log.length && !opts.hideLog
        ? (opts.alwaysLog ? '' : '<button class="contrib-toggle" type="button">' + (opts.open ? 'Hide' : 'Show') + ' activity</button>') +
          '<div class="contrib-log"' + (opts.alwaysLog ? ' style="display:block"' : '') + '>' + log.map((e) => '<div><b>R' + e.round + '</b>' + escapeHtml(e.text) + '</div>').join('') + '</div>'
        : '') +
      '</div>'
    );
  }
  function renderContribution(me) {
    const list = $('contrib-list');
    if (!me || !me.members) return;
    const members = me.members.slice().sort((a, b) => (b.contribution ? b.contribution.total : 0) - (a.contribution ? a.contribution.total : 0));
    const total = members.reduce((s, m) => s + (m.contribution ? m.contribution.total : 0), 0);
    list.innerHTML = members.map((m) => contribRowHtml(m, total, { open: openContribRows.has(m.memberName) })).join('');
    if (members.length === 1) list.insertAdjacentHTML('beforeend', '<p class="hint-text" style="padding-top:8px;">Playing solo. Share the room code and teammates can join your company.</p>');
  }
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.contrib-toggle');
    if (!btn) return;
    const row = btn.closest('.contrib-row');
    row.classList.toggle('open');
    btn.textContent = (row.classList.contains('open') ? 'Hide' : 'Show') + ' activity';
    if (row.closest('#contrib-list')) {
      const n = row.dataset.name;
      if (row.classList.contains('open')) openContribRows.add(n);
      else openContribRows.delete(n);
    }
  });

  // ---------- game screen ----------
  function renderDots(containerId, level) {
    let html = '';
    for (let i = 0; i < 5; i++) html += '<span class="lvl-dot' + (i < level ? ' filled' : '') + '"></span>';
    $(containerId).innerHTML = html;
  }
  function renderRoundTrack(round, total, phase) {
    let html = '';
    for (let i = 1; i <= total; i++) {
      const cls = i < round || (i === round && phase !== 'round_active') ? 'done' : i === round ? 'now' : '';
      html += '<span class="' + cls + '"></span>';
    }
    $('round-track').innerHTML = html;
  }

  function renderGameState(payload) {
    $('hdr-round').textContent = payload.round;
    $('hdr-total-rounds').textContent = payload.totalRounds;
    renderRoundTrack(payload.round, payload.totalRounds, payload.phase);
    $('hdr-mp').textContent = payload.marketPrice ? payload.marketPrice.toFixed(0) : '—';
    if (payload.totalDemand != null) {
      $('hdr-demand').textContent = payload.totalDemand.toLocaleString();
      $('tip-demand').setAttribute(
        'data-tip',
        'Apple buys ' + payload.totalDemand.toLocaleString() + ' chips in total right now (' + payload.demandPerTeam + ' × ' + payload.teams.length + ' teams), best-scoring sellers first. This moves live: Apple buys more when the average price on the board is low, less when it is high' + (payload.baseDemandPerTeam ? ' (' + payload.baseDemandPerTeam + ' per team at a $50 average)' : '') + '.'
      );
    }
    if (payload.timeLeft != null && lastTimeLeft == null) updateTimer(payload.timeLeft);
    if (payload.phase === 'round_active') renderShock(payload.shock);

    renderTicker(payload.teams);
    if (payload.phase === 'round_active' && payload.stage === 'pricing') sampleChartPoint(payload.teams);

    const me = payload.teams.find((t) => t.teamId === myTeamId);
    if (!me) return;

    $('hdr-me').textContent = me.teamName;
    $('bar-me-name').textContent = myMemberName || 'My team';
    $('my-capital').textContent = money(me.capital);
    $('my-capital').className = 'v' + (me.capital < 0 ? ' neg' : '');
    $('my-inventory').textContent = me.inventory.toLocaleString();
    $('my-value').textContent = money(companyValue(me));

    renderDots('tech-dots', me.techLevel);
    renderDots('cap-dots', me.capacityLevel);
    $('tech-level').textContent = me.techLevel;
    $('cap-level').textContent = me.capacityLevel;
    myPerms = payload.myPerms || { price: true, lock: true, invest: true, production: true, global: true };
    myRoleName = payload.myRole || null;
    sealedNow = !!payload.sealed && (payload.sealedKind || 'pricing') === 'pricing'; // invest/produce hiding is not the sealed window
    $('sealed-pill').hidden = !sealedNow;
    document.body.classList.toggle('is-sealed', sealedNow);
    renderRoleBar(me);
    renderStage(payload, me);
    const investTitle = can('invest') ? '' : (roleFor(me, 'invest') ? roleFor(me, 'invest').name + ' (' + (actingFor(me, 'invest') || 'open') + ') buys upgrades' : '');
    $('btn-buy-tech').disabled = me.locked || me.techLevel >= 5 || !can('invest');
    $('btn-buy-cap').disabled = me.locked || me.capacityLevel >= 5 || !can('invest');
    $('btn-buy-tech').title = investTitle;
    $('btn-buy-cap').title = investTitle;
    $('btn-buy-tech-label').textContent = me.techLevel >= 5 ? 'Maxed' : 'Buy ' + money(me.nextTechCost);
    $('btn-buy-cap-label').textContent = me.capacityLevel >= 5 ? 'Maxed' : 'Buy ' + money(me.nextCapacityCost);
    $('btn-undo-tech').disabled = me.locked || !me.canUndoTech || !can('invest');
    $('btn-undo-cap').disabled = me.locked || !me.canUndoCapacity || !can('invest');

    const wasPricer = amILeader;
    amILeader = can('price'); // (kept name) true = this member sets price/quantity
    if (amILeader && !wasPricer) draftDirty = false; // just took over pricing
    if (draftRound !== payload.round) {
      draftRound = payload.round;
      draftDirty = false;
    }
    myLeaderName = actingFor(me, 'global');
    updateChatComposer();
    renderContribution(me);

    const priceInput = $('in-price');
    const qtyInput = $('in-qty');
    qtyInput.max = me.sellable != null ? me.sellable : me.inventory;
    if (payload.maxPrice) {
      priceInput.max = payload.maxPrice;
      $('price-tip').dataset.tip = 'Ask price per unit. Apple pays at most $' + payload.maxPrice.toLocaleString() + '.';
    }
    const keepDraft = !amILeader && draftDirty;
    if (document.activeElement !== priceInput && !keepDraft && !recentlyEdited('in-price')) priceInput.value = me.price;
    if (document.activeElement !== qtyInput && !keepDraft && !recentlyEdited('in-qty')) qtyInput.value = me.quantity;
    priceInput.disabled = me.locked;
    qtyInput.disabled = me.locked;
    const solo = (me.members || []).length <= 1;
    priceInput.classList.toggle('draft', !amILeader && !solo);
    qtyInput.classList.toggle('draft', !amILeader && !solo);
    renderSuggestions(me);
    renderProduction(me);

    const lockedCount = payload.teams.filter((t) => t.locked).length;
    const nextBonus = payload.lockBonusOn && payload.lockBonusTable ? payload.lockBonusTable[lockedCount] || 0 : 0;
    $('btn-lockin').disabled = me.locked || !can('lock');
    $('btn-lockin-label').textContent = me.locked
      ? 'Locked in' + (me.lockBonus ? ' · +' + me.lockBonus + ' bonus' : '')
      : !can('lock')
        ? (roleFor(me, 'lock') ? roleFor(me, 'lock').name : 'Sales Lead') + ' locks in'
        : 'Lock in' + (nextBonus ? ' · +' + nextBonus + ' bonus' : '');
    $('ticket-state').textContent = me.locked ? 'Locked' : 'Open';
    $('ticket-state').style.color = me.locked ? 'var(--ok)' : '';
    $('ticket-state').style.borderColor = me.locked ? 'rgba(78,159,128,.5)' : '';
    const waiting = payload.teams.filter((t) => !t.locked).length;
    $('lockin-status').textContent = me.locked
      ? (waiting ? 'Waiting for ' + waiting + ' more compan' + (waiting > 1 ? 'ies' : 'y') + ' to lock in.' : 'Everyone is in. Apple is buying…')
      : !can('lock')
        ? (actingFor(me, 'lock') || 'Your Sales Lead') + ' locks in the order. Final once locked.'
        : nextBonus
          ? 'Final once locked. The next company to lock in gets +' + nextBonus + ' Competitive Score.'
          : 'Final for this round once locked.';
    renderRankPreview(payload.phase === 'round_active' ? payload.preview : null);
  }

  function sendInputUpdate() {
    clearTimeout(priceTimer);
    priceTimer = setTimeout(() => {
      // a "make more" change still waiting? send it first so the server
      // knows about the new chips before it clamps the quantity
      if (prodTimer) {
        clearTimeout(prodTimer);
        prodTimer = null;
        socket.emit('UPDATE_INPUT', { roomCode: myRoomCode, teamId: myTeamId, production: Math.max(0, Number($('in-prod').value) || 0) });
      }
      socket.emit('UPDATE_INPUT', { roomCode: myRoomCode, teamId: myTeamId, price: Number($('in-price').value) || 0, quantity: Number($('in-qty').value) || 0 });
    }, 120);
  }
  // Production order is sent on its own so the server can keep "offer
  // everything" in sync when the order changes.
  let prodTimer = null;
  function sendProductionUpdate() {
    clearTimeout(prodTimer);
    prodTimer = setTimeout(() => {
      prodTimer = null;
      socket.emit('UPDATE_INPUT', { roomCode: myRoomCode, teamId: myTeamId, production: Math.max(0, Number($('in-prod').value) || 0) });
    }, 150);
  }

  // ---------- captain / suggestions ----------
  function captainName(me) {
    return actingFor(me, 'price') || 'your Sales Lead';
  }
  function renderSuggestions(me) {
    const area = $('suggest-area');
    const solo = (me.members || []).length <= 1;
    if (solo) {
      area.hidden = true;
      return;
    }
    area.hidden = false;
    area.classList.toggle('captain', amILeader);
    const list = me.suggestions || [];
    const open = list.filter((x) => x.status === 'open');
    const cap = captainName(me);
    const note = $('suggest-note');
    const btn = $('btn-suggest');
    if (amILeader) {
      note.innerHTML = Icons.crown + '<span>You hold pricing authority' + (myRoleName ? ' as ' + escapeHtml(myRoleName) : '') + '.' + (open.length ? '' : ' Teammates\' proposals will appear here.') + '</span>';
      btn.style.display = 'none';
    } else {
      note.innerHTML = Icons.crown + '<span>Pricing authority: <b>' + escapeHtml(cap) + '</b> (' + escapeHtml((roleFor(me, 'price') || {}).name || 'Sales Lead') + '). Enter your figures above and submit them as a proposal.</span>';
      btn.style.display = '';
      const p = Math.round(Number($('in-price').value) || 0), q = Math.round(Number($('in-qty').value) || 0);
      btn.disabled = me.locked || !draftDirty;
      $('btn-suggest-label').textContent = me.locked ? 'Order locked' : draftDirty ? 'Propose $' + p + ' × ' + q + ' to ' + cap : 'Edit the figures to propose';
    }
    const rows = [];
    open.forEach((x) => {
      const mine = x.memberName === myMemberName;
      rows.push(
        '<div class="sug-row">' +
          '<span class="sug-who">' + escapeHtml(x.memberName) + (mine ? ' <span class="badge badge-you">You</span>' : '') + '</span>' +
          '<span class="sug-val">$' + x.price + ' × ' + x.quantity + '</span>' +
          (amILeader && !me.locked
            ? '<span class="sug-act"><button class="btn btn-sm btn-primary" type="button" data-sug="' + x.id + '" data-act="apply">Accept</button><button class="btn btn-sm btn-ghost" type="button" data-sug="' + x.id + '" data-act="dismiss">Decline</button></span>'
            : '<span class="sug-status">' + (mine ? 'Pending review' : 'Pending') + '</span>') +
          '</div>'
      );
    });
    if (!amILeader) {
      const last = list.filter((x) => x.memberName === myMemberName && x.status !== 'open').slice(-1)[0];
      if (last && !open.some((x) => x.memberName === myMemberName)) {
        rows.push('<div class="sug-row done"><span class="sug-who">Your last proposal</span><span class="sug-val">$' + last.price + ' × ' + last.quantity + '</span><span class="sug-status ' + last.status + '">' + (last.status === 'applied' ? 'Accepted' : 'Declined') + '</span></div>');
      }
    }
    $('suggest-list').innerHTML = rows.join('');
  }
  function appendSuggestNotice(msg) {
    const row = document.createElement('div');
    row.className = 'chat-msg suggest-notice';
    row.innerHTML = '<span class="act-icon">' + Icons.send + '</span><span>' + escapeHtml(msg.text) + '</span>';
    appendRow(chatLogEl('team'), row);
  }

  // ---------- production panel ----------
  // "Your chips this round": a bar instead of a wall of numbers.
  //   [ in stock | new (normal cost) | new (overtime) | room left ]
  // plus one plain sentence about profit per chip. Reads the boxes, so a
  // teammate's draft shows its own numbers.
  function renderProduction(me) {
    if (me.unitCost == null) return;
    const prodIn = $('in-prod');
    const maxExtra = me.maxExtraProduction || 0;
    prodIn.max = maxExtra;
    if ((document.activeElement !== prodIn || !can('production')) && !recentlyEdited('in-prod')) prodIn.value = me.extraProduction || 0;
    prodIn.disabled = me.locked || !can('production');
    document.querySelectorAll('.stepper .step').forEach((b) => (b.disabled = me.locked || (b.dataset.for === 'in-prod' && !can('production'))));
    $('btn-sell-all').disabled = me.locked;
    const extraRaw = Number(prodIn.value);
    const extra = Math.max(0, Math.min(Number.isFinite(extraRaw) ? Math.round(extraRaw) : 0, maxExtra));
    const normalLeft = Math.max(0, (me.standardCapacity || 0) - (me.producedThisRound || 0));
    const normal = Math.min(extra, normalLeft), ot = extra - normal;
    const total = Math.max(1, me.inventory + maxExtra);
    const pct = (n) => (100 * n) / total + '%';
    $('bar-stock').style.width = pct(me.inventory);
    $('bar-new').style.width = pct(normal);
    $('bar-ot').style.width = pct(ot);
    const otLine = $('bar-otline');
    otLine.style.display = normalLeft < maxExtra ? '' : 'none';
    otLine.style.left = pct(me.inventory + normalLeft);
    const have = me.inventory + extra;
    $('chip-legend').innerHTML =
      '<span><i class="k stock"></i>Inventory <b>' + me.inventory + '</b></span>' +
      (extra ? '<span><i class="k new"></i>Scheduled <b>' + extra + '</b>' + (ot ? ' <span class="otx">(' + ot + ' overtime)</span>' : '') + '</span>' : '') +
      '<span class="room">' + (maxExtra - extra > 0 ? 'Capacity left <b>' + (maxExtra - extra) + '</b>' : 'At full capacity') + '</span>';
    const cost = Math.round(normal * me.unitCost + ot * me.unitCost * 1.5);
    $('prod-cost').textContent = extra ? money(cost) : '';
    $('my-prodcost').textContent = money((me.forcedCostThisRound || 0) + (me.extraProductionCost || 0));
    // quantity can't go past what you'll have
    $('in-qty').max = have;
    // profit per chip, in words
    const pv = Number($('in-price').value);
    const price = $('in-price').value !== '' && Number.isFinite(pv) ? pv : me.price;
    const keep = price - me.unitCost;
    const line = $('profit-line');
    line.classList.toggle('neg', keep < 0);
    line.innerHTML =
      'Unit cost <b>' + money2(me.unitCost) + '</b> · Unit margin at $' + price + ': ' +
      (keep > 0
        ? '<b class="pos">+' + money2(keep) + '</b>'
        : keep === 0
          ? '<b>$0.00</b> (break-even)'
          : '<b class="neg">−' + money2(-keep) + '</b>. Every unit sold loses money.');
  }


  function updateTimer(timeLeft) {
    lastTimeLeft = timeLeft;
    const m = Math.max(0, Math.floor(timeLeft / 60));
    const s = Math.max(0, timeLeft % 60);
    const el = $('hdr-timer');
    el.textContent = m + ':' + String(s).padStart(2, '0');
    el.classList.remove('warn', 'danger');
    if (timeLeft <= 20) el.classList.add('danger');
    else if (timeLeft <= 60) el.classList.add('warn');
  }

  // ---------- celebration ----------
  function triggerCelebration(revenue) {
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
    $('celebration-sub').textContent = money(revenue) + ' revenue, the most of any team';
    overlay.classList.add('active');
    setTimeout(() => {
      overlay.classList.remove('active');
      rain.innerHTML = '';
    }, 3200);
  }

  // ---------- results ----------
  function renderResults(payload) {
    Sound.results();
    $('res-round').textContent = payload.round;
    $('res-mp').textContent = payload.marketPrice.toFixed(0);
    const shockEl = $('res-shock-banner');
    if (payload.shock) {
      shockEl.classList.add('active');
      fillShock('res-', payload.shock);
    } else shockEl.classList.remove('active');

    const body = $('res-table-body');
    body.innerHTML = '';
    payload.results.forEach((r, idx) => {
      const tr = document.createElement('tr');
      if (r.teamId === myTeamId) tr.classList.add('me');
      if (idx === 0) tr.classList.add('winner');
      const prev = lastHistory.length > 1 ? lastHistory[lastHistory.length - 2].results.find((x) => x.teamId === r.teamId) : null;
      let valCls = '';
      if (prev && prev.companyValue != null && r.companyValue != null) valCls = r.companyValue > prev.companyValue ? 'chg-up' : r.companyValue < prev.companyValue ? 'chg-down' : '';
      tr.innerHTML =
        '<td><b>' + (idx === 0 ? '<span class="star-icon">' + Icons.star + '</span> ' : '') + escapeHtml(r.teamName) + '</b></td>' +
        '<td>$' + r.price + '</td><td>' + r.quantitySold + '<span class="muted">/' + r.quantityOffered + '</span></td><td>' + money(r.revenue) + '</td>' +
        '<td>' + (r.unitsMade != null ? r.unitsMade : '—') + '</td><td>' + (r.productionCost != null ? money(r.productionCost) : '—') + '</td>' +
        '<td class="' + (r.profit > 0 ? 'profit-pos' : r.profit < 0 ? 'profit-neg' : '') + '">' + (r.profit != null ? money(r.profit) : '—') + '</td>' +
        '<td>' + r.unsoldInventory + '</td>' +
        '<td class="' + valCls + '">' + (r.companyValue != null ? money(r.companyValue) : '—') + '</td>';
      body.appendChild(tr);
    });
    const myIdx = payload.results.findIndex((r) => r.teamId === myTeamId);
    const mine = payload.results[myIdx];
    $('res-my-rank').textContent = mine ? '#' + (myIdx + 1) : '—';
    $('res-my-rev').textContent = mine ? money(mine.revenue) : '—';
    $('res-my-value').textContent = mine && mine.companyValue != null ? money(mine.companyValue) : '—';
    $('res-waiting-text').textContent = payload.isFinalRound ? 'Tallying final Company Values…' : 'Round ' + (payload.round + 1) + ' opens automatically in a few seconds.';
    renderRoundContribution(payload.round);
    renderSettlement(payload);
    renderStandings(payload);

    if (mine && myIdx === 0 && mine.revenue > 0) setTimeout(() => triggerCelebration(mine.revenue), 600 + payload.results.length * 500);
  }
  function renderRoundContribution(round) {
    const el = $('res-contrib');
    const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
    if (!me) return (el.innerHTML = '');
    const members = me.members || [];
    const rows = members.map((m) => {
      const acts = ((m.contribution && m.contribution.recent) || []).filter((e) => e.round === round);
      return (
        '<div class="contrib-row open"><div class="contrib-top"><span class="nm">' + escapeHtml(m.memberName) + '</span>' +
        (m.memberName === myMemberName ? '<span class="badge badge-you">You</span>' : '') +
        '<span class="pts" style="margin-left:auto">' + acts.length + ' action' + (acts.length === 1 ? '' : 's') + '</span></div>' +
        '<div class="contrib-log">' + (acts.length ? acts.map((e) => '<div>' + escapeHtml(e.text) + '</div>').join('') : '<div>No decisions this round</div>') + '</div></div>'
      );
    });
    el.innerHTML = rows.join('');
  }

  // ---------- game over ----------
  function renderGameOver(payload) {
    if (payload.winner && payload.winner.teamId === myTeamId) Sound.victory();
    else Sound.results();
    $('final-winner-banner').textContent = payload.winner ? payload.winner.teamName + ' wins' : 'Game over';
    const el = $('final-leaderboard');
    el.innerHTML = '';
    payload.leaderboard.forEach((t, idx) => {
      const mvp = (t.contributions || []).slice().sort((a, b) => b.total - a.total)[0];
      const row = document.createElement('div');
      row.className = 'leaderboard-row' + (idx === 0 ? ' first' : '');
      row.innerHTML =
        '<div class="rank">' + (idx === 0 ? Icons.star : '') + (idx + 1) + '</div>' +
        '<div class="name"><b>' + escapeHtml(t.teamName) + '</b>' + (t.teamId === myTeamId ? ' <span class="badge badge-you">You</span>' : '') +
        '<div class="breakdown">Cash ' + money(t.capital) + ' + ' + t.inventory + ' chips (' + money(t.inventory * 10) + ') + upgrades ' + money((t.upgradeBook || 0) * 0.5) + ' (Tech ' + t.techLevel + ', Capacity ' + t.capacityLevel + ')' +
        (t.totals ? ' · revenue ' + money(t.totals.revenue) + ', production ' + money(t.totals.productionCost) : '') +
        (mvp && mvp.total > 0 ? ' · MVP ' + escapeHtml(mvp.memberName) : '') + '</div></div>' +
        '<div class="value">' + money(t.companyValue) + '</div>';
      el.appendChild(row);
    });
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

  // ---------- post-match charts + CSV ----------
  // All three are candle charts: red = closed higher than the round before,
  // blue = lower. Company value uses the server's intra-round high/low.
  let lastCandles = null;
  function destroyCharts() {
    ['chart-value', 'chart-price'].forEach((id) => {
      const el = $(id);
      if (el) el.innerHTML = '';
    });
  }
  function renderCharts(history) {
    destroyCharts();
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
    // company value: IPO + one candle per round
    const valueLabels = ['IPO'].concat(history.map((h) => 'R' + h.round));
    Candles.board(
      $('chart-value'),
      teamIds.map((id) => {
        const srv = lastCandles && lastCandles[id];
        const candles = srv && srv.length
          ? srv.map((c) => ({ x: c.round, o: c.o, h: c.h, l: c.l, c: c.c, v: c.sold }))
          : Candles.fromSeries(pick(id, (r) => r.companyValue), { offset: 1, first: lastState ? lastState.startingCapital : null });
        return { id, name: teamMeta[id], color: colorFor(id), me: id === myTeamId, candles };
      }),
      { slots: rounds + 1, labels: valueLabels, height: 120, minSpan: 500 }
    );
    // price each team charged
    Candles.board(
      $('chart-price'),
      teamIds.map((id) => ({ id, name: teamMeta[id], color: colorFor(id), me: id === myTeamId, candles: Candles.fromSeries(pick(id, (r) => r.price)) })),
      { slots: rounds, labels: history.map((h) => 'R' + h.round), height: 96, minSpan: 10, fmt: (v) => '$' + Math.round(v), change: 'abs' }
    );
    // market price: a single chart
    const mp = $('chart-mp');
    if (mp) Candles.chart(mp, Candles.fromSeries(history.map((h) => h.marketPrice)), { slots: rounds, labels: history.map((h) => 'R' + h.round), minSpan: 10, fmt: (v) => '$' + Math.round(v) });
  }

  function downloadMatchCSV() {
    if (!lastHistory || !lastHistory.length) return;
    const rows = [['round', 'marketPrice', 'appleDemandPerTeam', 'shockTitle', 'teamName', 'price', 'unitCost', 'unitsMade', 'productionCost', 'quantityOffered', 'quantitySold', 'revenue', 'profit', 'unsoldInventory', 'capital', 'techLevel', 'capacityLevel', 'companyValue', 'competitiveScore']];
    lastHistory.forEach((h) =>
      h.results.forEach((r) => rows.push([h.round, h.marketPrice, h.demandPerTeam, h.shock ? h.shock.title : '', r.teamName, r.price, r.unitCost, r.unitsMade, r.productionCost, r.quantityOffered, r.quantitySold, r.revenue, r.profit, r.unsoldInventory, r.capital, r.techLevel, r.capacityLevel, r.companyValue, r.competitiveScore]))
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

  // ---------- chat ----------
  function chatLogEl(channel) {
    return $(channel === 'global' ? 'chat-log-global' : 'chat-log-team');
  }
  function appendRow(log, row) {
    const empty = log.querySelector('.chat-empty');
    if (empty) empty.remove();
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }
  function appendChatBubble(msg) {
    const log = chatLogEl(msg.channel);
    const row = document.createElement('div');
    const isHost = msg.name === 'HOST' && !msg.teamId;
    row.className = 'chat-msg' + (isHost ? ' host' : '');
    const color = msg.channel === 'team' ? colorFor(msg.name) : colorFor(msg.teamId || msg.name);
    const who = isHost ? 'Host' : escapeHtml(msg.name) + (msg.actor ? ' <small>' + escapeHtml(msg.actor) + '</small>' : '');
    row.innerHTML = '<span class="who" style="color:' + color + '">' + who + '</span>' + escapeHtml(msg.text);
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
  function appendBlockedNotice(reason) {
    Sound.error();
    const row = document.createElement('div');
    row.className = 'chat-msg notice';
    row.textContent = reason;
    appendRow(chatLogEl(activeChannel === 'global' ? 'global' : 'team'), row);
  }
  function routeChatMessage(msg, replay) {
    if (msg.kind === 'system') appendKillfeed(msg);
    else if (msg.kind === 'suggest') {
      appendSuggestNotice(msg);
      if (replay !== true && msg.suggestionId && amILeader) {
        Sound.tick();
        const area = $('suggest-area');
        if (area && !area.hidden) Juice.squish(area);
      }
    } else appendChatBubble(msg);
  }
  function updateChatComposer() {
    document.querySelectorAll('.channel-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.channel === activeChannel));
    const isChat = activeChannel !== 'contrib';
    $('comms-chat').style.display = isChat ? '' : 'none';
    $('comms-contrib').style.display = isChat ? 'none' : '';
    if (!isChat) return;
    chatLogEl('team').style.display = activeChannel === 'team' ? '' : 'none';
    chatLogEl('global').style.display = activeChannel === 'global' ? '' : 'none';
    const input = $('chat-input');
    const canPost = activeChannel === 'team' || can('global');
    input.disabled = !canPost;
    $('btn-chat-send').disabled = !canPost;
    input.placeholder = activeChannel === 'team' ? 'Message your team' : canPost ? 'Negotiate with every company' : 'Only your company\'s spokesperson can post here';
    const hint = $('channel-hint');
    if (activeChannel !== 'global') hint.innerHTML = '';
    else if (can('global')) hint.innerHTML = Icons.crown + '<span>You speak for your company here' + (myRoleName ? ' (' + escapeHtml(myRoleName) + ')' : '') + '.</span>';
    else if (myLeaderName) hint.innerHTML = Icons.crown + '<span><b>' + escapeHtml(myLeaderName) + '</b> speaks for your company here. You can read along.</span>';
    else hint.innerHTML = '<span>Only your company\'s spokesperson can post here.</span>';
  }
  function switchChannel(channel) {
    activeChannel = ['team', 'global', 'contrib'].includes(channel) ? channel : 'team';
    updateChatComposer();
  }
  function sendChat() {
    const input = $('chat-input');
    if (input.disabled) return;
    const text = input.value.trim();
    if (!text) return;
    Sound.tick();
    socket.emit('CHAT_MESSAGE', { roomCode: myRoomCode, teamId: myTeamId, channel: activeChannel, text });
    input.value = '';
  }

  // ---------- wire up ----------
  function invest(kind, btnId) {
    Sound.buy();
    Juice.squish($(btnId));
    Juice.burst($(btnId), { color: 'var(--gold)' });
    socket.emit('TEAM_INVEST', { roomCode: myRoomCode, teamId: myTeamId, kind });
  }
  function undo(kind, btnId) {
    Sound.undo();
    Juice.squish($(btnId));
    socket.emit('TEAM_UNDO_INVEST', { roomCode: myRoomCode, teamId: myTeamId, kind });
  }
  $('btn-buy-tech').addEventListener('click', () => invest('tech', 'btn-buy-tech'));
  $('btn-buy-cap').addEventListener('click', () => invest('capacity', 'btn-buy-cap'));
  $('btn-undo-tech').addEventListener('click', () => undo('tech', 'btn-undo-tech'));
  $('btn-undo-cap').addEventListener('click', () => undo('capacity', 'btn-undo-cap'));
  function onOfferInput() {
    const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
    if (me) renderProduction(me);
    if (amILeader) return sendInputUpdate();
    draftDirty = true;
    if (me) renderSuggestions(me);
  }

  $('in-price').addEventListener('input', () => {
    localEditAt['in-price'] = Date.now();
    onOfferInput();
  });
  $('in-qty').addEventListener('input', () => {
    localEditAt['in-qty'] = Date.now();
    onOfferInput();
  });
  $('btn-suggest').addEventListener('click', () => {
    const price = Math.round(Number($('in-price').value));
    const quantity = Math.round(Number($('in-qty').value));
    if (!Number.isFinite(price) || !Number.isFinite(quantity)) return;
    const btn = $('btn-suggest');
    btn.disabled = true;
    socket.emit('TEAM_SUGGEST', { roomCode: myRoomCode, teamId: myTeamId, price, quantity }, (res) => {
      if (!res || !res.ok) {
        appendBlockedNotice((res && res.error) || 'Could not submit the proposal.');
        btn.disabled = false;
        return;
      }
      Sound.click();
      Juice.squish(btn);
      draftDirty = false;
      if (lastState) renderGameState(lastState);
    });
  });
  $('suggest-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sug]');
    if (!b) return;
    b.disabled = true;
    socket.emit('TEAM_SUGGEST_RESOLVE', { roomCode: myRoomCode, teamId: myTeamId, suggestionId: b.dataset.sug, action: b.dataset.act }, (res) => {
      if (!res || !res.ok) appendBlockedNotice((res && res.error) || 'That proposal is no longer open.');
      else if (b.dataset.act === 'apply') Sound.click();
    });
  });
  $('in-prod').addEventListener('input', () => {
    localEditAt['in-prod'] = Date.now();
    sendProductionUpdate();
    const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
    if (me) renderProduction(me);
  });
  // − / + buttons next to every box
  document.querySelectorAll('.stepper .step').forEach((b) =>
    b.addEventListener('click', () => {
      const input = $(b.dataset.for);
      if (!input || input.disabled) return;
      const max = input.max !== '' ? Number(input.max) : Infinity;
      const min = input.min !== '' ? Number(input.min) : 0;
      input.value = Math.max(min, Math.min(max, (Number(input.value) || 0) + Number(b.dataset.step)));
      localEditAt[input.id] = Date.now();
      Sound.tick();
      if (input.id === 'in-prod') {
        sendProductionUpdate();
        const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
        if (me) renderProduction(me);
      } else onOfferInput();
    })
  );
  $('btn-sell-all').addEventListener('click', () => {
    const q = $('in-qty');
    if (q.disabled) return;
    q.value = Number(q.max) || 0;
    localEditAt['in-qty'] = Date.now();
    Sound.tick();
    onOfferInput();
  });
  // leaving a box snaps it into range, so it shows what will be used
  ['in-price', 'in-qty', 'in-prod'].forEach((id) =>
    $(id).addEventListener('change', () => {
      const el = $(id);
      const v = Number(el.value);
      if (el.value === '' || !Number.isFinite(v)) return;
      const max = el.max !== '' ? Number(el.max) : v;
      const c = Math.max(Number(el.min) || 0, Math.min(Math.round(v), max));
      if (c !== v) {
        el.value = c;
        if (id === 'in-prod') sendProductionUpdate();
        else onOfferInput();
      }
    })
  );
  $('btn-lockin').addEventListener('click', () => {
    const meNow = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
    const useTeam = !amILeader && meNow;
    const price = useTeam ? meNow.price : Number($('in-price').value) || 0;
    const qty = useTeam ? meNow.quantity : Number($('in-qty').value) || 0;
    let warning = null;
    if (qty === 0 && price === 0) warning = "Your price is $0 and you're offering 0 chips. Apple can't buy anything from you this round.";
    else if (qty === 0) warning = "You're offering 0 chips. Apple can't buy anything from you this round.";
    else if (price === 0) warning = 'Your price is $0. Apple would get your chips for free.';
    else {
      const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
      if (me && me.unitCost && price < me.unitCost) warning = 'Your price ($' + price + ') is below what each chip costs you to make (' + money2(me.unitCost) + '). Every chip you sell loses money.';
    }
    const doLock = () => {
      Sound.lockIn();
      Juice.squish($('btn-lockin'));
      Juice.burst($('btn-lockin'), { color: 'var(--ok)', count: 10 });
      socket.emit('LOCK_IN', { roomCode: myRoomCode, teamId: myTeamId });
    };
    if (warning) return showConfirm('Lock in anyway?', warning, 'Lock in anyway', doLock);
    doLock();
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

  // ---------- socket events ----------
  socket.on('HISTORY_SYNC', ({ history }) => {
    lastHistory = history || [];
  });
  socket.on('LOBBY_UPDATE', (payload) => {
    if (!myTeamId || !payload.teams.some((t) => t.teamId === myTeamId)) return;
    if (payload.phase === 'lobby') {
      lastHistory = [];
      resetLiveChart();
    }
    renderLobby(payload);
    routeScreen(payload.phase);
  });
  socket.on('STATE_SYNC', (payload) => {
    if (!myTeamId) return;
    if (!payload.teams.some((t) => t.teamId === myTeamId)) return;
    lastState = payload;
    if (payload.timeLeft != null) lastTimeLeft = payload.timeLeft;
    if (payload.phase === 'draft') {
      renderDraft(payload);
      routeScreen('draft');
      if (payload.timeLeft != null) updateDraftTimer(payload.timeLeft);
    } else renderGameState(payload);
    setPhaseClasses(payload.phase);
    if (payload.phase === 'round_active') routeScreen('round_active');
    if (payload.phase === 'round_results') renderRoundContribution(payload.round);
    analyst.update(analystState());
  });
  socket.on('ROUND_STARTING', () => {
    routeScreen('round_active');
    showShockLoading();
  });
  socket.on('ROUND_START', (payload) => {
    lastTicker = {};
    closeReveal();
    routeScreen('round_active');
    if (payload && payload.timeLeft != null) updateTimer(payload.timeLeft);
    if (payload && payload.shock) {
      renderShock(payload.shock);
      Sound.shock();
      Juice.shake($('shock-banner'));
    }
    const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
    phaseBanner('Round ' + payload.round + ' of ' + (payload.totalRounds || (lastState && lastState.totalRounds) || 6), 'Briefing', STAGE_COPY.briefing.banner, myRoleKey(me));
  });
  socket.on('STAGE_START', (p) => {
    currentStageLength = p.timeLeft || currentStageLength;
    updateTimer(p.timeLeft);
    updateStageBar(p.timeLeft);
    hideLastCall();
    if (p.stage === 'pricing') {
      currentStage = 'pricing';
      resetLiveChart(); // the price chart starts when pricing opens
    }
    if (p.stage === 'briefing') return; // ROUND_START already announced it
    const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
    const copy = STAGE_COPY[p.stage];
    if (!copy) return;
    // phones: bring the phase card into view (it sits at the top on narrow screens)
    if (window.innerWidth <= 860 && document.activeElement && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
      const bar = $('session-bar');
      const pos = getComputedStyle(bar).position;
      const offset = pos === 'fixed' || pos === 'sticky' ? bar.offsetHeight : 0;
      const y = $('stage-track').getBoundingClientRect().top + window.scrollY - offset - 8;
      window.scrollTo({ top: Math.max(0, y), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
    const show = () => phaseBanner('Phase ' + (p.index + 1) + ' of 4', copy.name, copy.banner, stageOwnerKey(me, p.stage));
    // after a reveal, wait for it to close so the two don't overlap
    if (revealOpen) {
      const wait = setInterval(() => {
        if (!revealOpen) {
          clearInterval(wait);
          show();
        }
      }, 150);
    } else show();
  });
  socket.on('STAGE_REVEAL', showStageReveal);
  socket.on('STAGE_LAST_CALL', showLastCall);
  socket.on('DRAFT_START', (p) => {
    draftStrategies = {};
    (p.strategies || []).forEach((s) => (draftStrategies[s.key] = s));
    $('strategy-cards').dataset.built = '';
    draftRevealed = false;
    document.body.classList.remove('draft-revealed');
    routeScreen('draft');
    updateDraftTimer(p.timeLeft);
    Sound.shock();
  });
  socket.on('DRAFT_REVEAL', (p) => {
    draftRevealed = true;
    document.body.classList.add('draft-revealed');
    const picks = (p.picks || []).slice().sort((a, b) => (a.teamId === myTeamId ? -1 : b.teamId === myTeamId ? 1 : 0));
    const html = picks
      .map((t, i) => revealCard(t, '<div class="rc-art">' + Art.card(t.strategy) + '</div><div class="rc-big rc-strat">' + escapeHtml(t.name) + '</div>', i))
      .join('');
    openReveal('Strategy draft closed', 'Every company’s strategy', html, 5000);
    Sound.shock();
  });
  socket.on('TIMER_TICK', ({ timeLeft, stage }) => {
    if (stage === 'draft') return updateDraftTimer(timeLeft);
    updateStageBar(timeLeft);
    updateTimer(timeLeft);
    if (lastState) lastState.timeLeft = timeLeft;
    if (lastTeamsSnapshot && currentStage === 'pricing') sampleChartPoint(lastTeamsSnapshot);
    analyst.update(analystState());
  });
  socket.on('ROUND_RESULT', (payload) => {
    if (!lastHistory.length || lastHistory[lastHistory.length - 1].round !== payload.round) lastHistory.push(payload);
    renderResults(payload);
    routeScreen('round_results');
  });
  socket.on('GAME_OVER', (payload) => {
    renderGameOver(payload);
    routeScreen('game_over');
  });
  socket.on('CHAT_MESSAGE', (m) => {
    routeChatMessage(m);
    if (!document.body.classList.contains('chat-open') && document.body.dataset.stage && m && m.channel === 'team') $('chat-dot').classList.add('on');
  });
  socket.on('CHAT_BLOCKED', ({ reason }) => appendBlockedNotice(reason || 'Message blocked.'));
  socket.on('MARKET_SEALED', () => {
    Sound.tick();
    const pill = $('sealed-pill');
    pill.hidden = false;
    Juice.squish(pill);
  });
  socket.on('CHAT_SYNC', (payload) => {
    chatLogEl('team').innerHTML = '<div class="chat-empty">Plan privately here. Only your teammates can read this channel.</div>';
    chatLogEl('global').innerHTML = '<div class="chat-empty">Every team reads this. Each team\'s leader can post, and every lock-in and upgrade shows up here.</div>';
    (payload.team || []).forEach((m) => routeChatMessage(m, true));
    (payload.global || []).forEach((m) => routeChatMessage(m, true));
  });
  socket.on('ROOM_CLOSED', ({ reason }) => {
    showConfirm('Room closed', reason || 'The host has closed this room.', 'OK', backToJoin, { noCancel: true, neutral: true });
  });
  socket.on('KICKED', ({ reason }) => {
    showConfirm('Removed from the room', reason || 'The host removed your team from this room.', 'OK', backToJoin, { noCancel: true, neutral: true });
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


  // ---------- staged round flow ----------
  // A round runs in four phases that every company plays at the same time:
  // Briefing -> Invest -> Produce -> Pricing, then Settlement. Each phase
  // shows only its own controls, with one card that says what to do.
  const STAGE_ORDER = ['briefing', 'invest', 'produce', 'pricing'];
  const STAGE_PERM = { briefing: null, invest: 'invest', produce: 'production', pricing: 'lock' };
  const STAGE_COPY = {
    briefing: {
      name: 'Briefing',
      title: 'Read the market',
      you: "Read this round's news and check the order board. Press Ready when your team is set.",
      banner: 'Read the news and agree a plan',
      ready: 'Ready'
    },
    invest: {
      name: 'Invest',
      title: 'Upgrade the fab?',
      you: 'Vote below. Rivals see your choice only when this phase ends.',
      crew: 'confirms the team vote. Rivals see the result only when this phase ends.',
      banner: 'Tech or Capacity? Choices stay hidden until the phase ends',
      ready: 'Done investing'
    },
    produce: {
      name: 'Produce',
      title: 'How many chips?',
      you: '50 chips are made automatically. Vote on how many extra to make.',
      crew: 'confirms the team vote. 50 chips are made automatically.',
      banner: 'How many chips will you make? Hidden until the phase ends',
      ready: 'Production set'
    },
    pricing: {
      name: 'Pricing',
      title: 'Set your price',
      you: 'Vote on a price. The leading option shows on the board live. In the last seconds the board is sealed.',
      crew: 'locks in the team vote. The leading option shows on the board live.',
      banner: 'Price, quantity, lock in. Early locks score a bonus',
      ready: null
    }
  };
  let currentStage = null;
  let currentStageLength = 0;
  let heroEmblemKey = null;
  function myRoleKey(me) {
    const r = ((me && me.roles) || []).find((x) => x.holderName === myMemberName);
    return r ? r.key : ((me && me.roles && me.roles.length === 1 && me.roles[0].key) || 'ceo');
  }
  function stageOwnerKey(me, stage) {
    const perm = STAGE_PERM[stage];
    if (!perm) return myRoleKey(me);
    const r = roleFor(me, perm);
    return r ? r.key : 'ceo';
  }
  function renderStage(payload, me) {
    const stage = payload.phase === 'round_active' ? payload.stage || null : null;
    document.body.dataset.stage = stage || '';
    if (!stage) return;
    if (stage !== currentStage) hideLastCall();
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
    const perm = STAGE_PERM[stage];
    const mine = !perm || can(perm);
    const owner = perm ? roleFor(me, perm) : null;
    $('sh-kicker').textContent = 'Phase ' + (idx + 1) + ' of 4 · Round ' + payload.round;
    $('sh-title').textContent = copy.title;
    $('sh-text').textContent = mine || !owner ? copy.you : owner.name + ' (' + (owner.actingName || 'open') + ') ' + copy.crew;
    const key = stageOwnerKey(me, stage);
    if (key !== heroEmblemKey) {
      heroEmblemKey = key;
      $('sh-emblem').innerHTML = Art.emblem(key, { size: 64 });
    }
    const btn = $('btn-stage-ready');
    btn.hidden = !copy.ready;
    if (copy.ready) {
      btn.disabled = !!me.ready || !mine;
      btn.classList.toggle('is-done', !!me.ready);
      btn.classList.toggle('not-mine', !mine && !me.ready);
      $('btn-stage-ready-label').textContent = me.ready ? 'Ready. Waiting for other companies' : mine ? copy.ready : owner ? owner.name + ' confirms this phase' : copy.ready;
    }
    const teams = payload.teams || [];
    const readyN = teams.filter((t) => t.ready).length;
    $('sh-wait').innerHTML =
      '<div class="sw-count"><b>' + readyN + '</b> of ' + teams.length + ' companies ' + (stage === 'pricing' ? 'locked in' : 'ready') + '</div>' +
      '<div class="sw-chips">' +
      teams.map((t) => '<span class="sw-chip' + (t.ready ? ' on' : '') + (t.teamId === myTeamId ? ' me' : '') + '" style="--c:' + colorFor(t.teamId) + '" title="' + escapeHtml(t.teamName) + (t.ready ? ': ready' : ': deciding') + '">' + escapeHtml(symbolFor(t.teamName)) + '</span>').join('') +
      '</div>';
    renderTicketSummary(stage, me);
    renderDecide(payload, me);
    updateStageBar(lastTimeLeft);
  }
  function renderTicketSummary(stage, me) {
    const el = $('ticket-summary');
    const bits = [];
    if (stage === 'produce' || stage === 'pricing') bits.push('<span><i>Upgrades</i><b>Tech ' + me.techLevel + ' · Capacity ' + me.capacityLevel + '</b></span>');
    if (stage === 'pricing') bits.push('<span><i>Chips to sell</i><b>' + (me.inventory + (me.extraProduction || 0)).toLocaleString() + '</b></span>');
    el.innerHTML = bits.join('');
    el.hidden = !bits.length;
  }
  function updateStageBar(timeLeft) {
    const fill = $('st-bar-fill');
    if (!fill || !currentStageLength || timeLeft == null) return;
    fill.style.width = Math.max(0, Math.min(100, (1 - timeLeft / currentStageLength) * 100)) + '%';
    document.body.classList.toggle('stage-hurry', timeLeft <= Math.min(10, Math.ceil(currentStageLength / 4)) && timeLeft > 0);
  }
  $('btn-stage-ready').addEventListener('click', () => {
    const b = $('btn-stage-ready');
    b.disabled = true;
    socket.emit('STAGE_READY', { roomCode: myRoomCode, teamId: myTeamId }, (res) => {
      if (!res || !res.ok) {
        b.disabled = false;
        if (res && res.error) appendBlockedNotice(res.error);
        Sound.error();
      } else Sound.lockIn();
    });
  });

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

  // Reveal: what every company chose in the hidden phase, all at once.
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
        return revealCard(t, lvlHtml('Tech', t.techFrom, t.techTo) + lvlHtml('Capacity', t.capFrom, t.capTo) + (none ? '<div class="rc-note">Saved the cash</div>' : ''), i);
      }).join('');
      openReveal('Invest phase closed', 'Upgrades revealed', html, 3400);
    } else if (p.stage === 'produce') {
      const html = teams.map((t, i) => revealCard(t, '<div class="rc-big">' + t.total.toLocaleString() + '<small>chips ready</small></div><div class="rc-note">' + (t.extra > 0 ? '+' + t.extra + ' extra made' : 'Standard run only') + '</div>', i)).join('');
      openReveal('Produce phase closed', 'Production revealed', html, 3400);
    }
    Sound.shock();
  }

  // Last call: every other company is ready, so the clock is cut.
  function showLastCall(p) {
    let el = $('last-call');
    if (!el) {
      el = document.createElement('div');
      el.id = 'last-call';
      el.className = 'last-call';
      el.setAttribute('role', 'status');
      $('stage-track').after(el);
    }
    const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
    const meWaiting = me && !me.ready;
    el.innerHTML = '<span class="icon-slot">' + Icons.clock + '</span>' + (meWaiting ? '<b>Last call.</b> Every other company is ready. Finish this phase in ' + p.timeLeft + ' seconds.' : '<b>Last call</b> for ' + escapeHtml(p.teamName) + ': ' + p.timeLeft + ' seconds left in this phase.');
    el.classList.toggle('mine', !!meWaiting);
    el.hidden = false;
    Sound.tick();
  }
  function hideLastCall() {
    const el = $('last-call');
    if (el) el.hidden = true;
  }


  // ---------- one decision screen per phase (v13) ----------
  // Each phase shows only the choice to make. Every teammate votes; the
  // option with the most votes leads (a tie goes to the first pick); the
  // position that runs the phase confirms. Graphs stay on screen.
  const STAGE_PERM_V = { briefing: null, invest: 'invest', produce: 'production', pricing: 'lock' };
  function optionCost(me, n) {
    const normalLeft = Math.max(0, (me.standardCapacity || 0) - (me.producedThisRound || 0));
    const normal = Math.min(n, normalLeft);
    return Math.round(normal * me.unitCost + (n - normal) * me.unitCost * 1.5);
  }
  function decideOptions(stage, me, st) {
    if (stage === 'invest') {
      const tc = me.nextTechCost, cc = me.nextCapacityCost;
      const opts = [{ key: 'none', choice: 'none', title: 'Skip', sub: 'Keep the cash for later rounds' }];
      if (tc != null) opts.push({ key: 'tech', choice: 'tech', title: 'Buy Tech → Lv' + (me.techLevel + 1), sub: money(tc) + ' · Apple sees your price 8% cheaper · +$2 per chip' });
      if (cc != null) opts.push({ key: 'capacity', choice: 'capacity', title: 'Buy Capacity → Lv' + (me.capacityLevel + 1), sub: money(cc) + ' · +50 normal-cost chips · −$1 per chip' });
      if (tc != null && cc != null) opts.push({ key: 'both', choice: 'both', title: 'Buy both', sub: money(tc + cc) + ' in total' });
      return opts;
    }
    if (stage === 'produce') {
      const maxE = me.maxExtraProduction || 0;
      const normalLeft = Math.max(0, (me.standardCapacity || 0) - (me.producedThisRound || 0));
      const set = new Map();
      const add = (n, title) => {
        n = Math.max(0, Math.min(Math.round(n), maxE));
        if (!set.has(n)) set.set(n, title);
      };
      add(0, 'Standard run only');
      [25, 50, 100].forEach((n) => n < Math.min(maxE, normalLeft || maxE) && add(n, '+' + n + ' chips'));
      if (normalLeft > 0) add(Math.min(normalLeft, maxE), 'Fill normal capacity');
      if (maxE > normalLeft) add(maxE, 'Maximum (with overtime)');
      return Array.from(set.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([n, title]) => ({
          key: 'x:' + n,
          choice: { extra: n },
          title: n === 0 ? title : title === '+' + n + ' chips' ? title : title + ' (+' + n + ')',
          sub: (n ? money(optionCost(me, n)) + ' · ' : 'No extra cost · ') + (me.inventory + n) + ' chips to sell'
        }));
    }
    if (stage === 'pricing') {
      const M = st.marketPrice > 0 ? st.marketPrice : 50;
      const C = me.unitCost || 0;
      const maxP = st.maxPrice || 90;
      const floor = Math.max(1, Math.ceil(C) + 1);
      const cands = [
        ['Undercut', Math.round(M * 0.9)],
        ['Market price', Math.round(M)],
        ['Premium', Math.round(M * 1.1)],
        ['High margin', Math.round(M * 1.22)],
        ['Near cost', Math.ceil(C * 1.25)]
      ];
      const seen = new Map();
      cands.forEach(([label, p]) => {
        p = Math.max(floor, Math.min(p, maxP));
        if (!seen.has(p)) seen.set(p, label);
      });
      const sellable = me.sellable != null ? me.sellable : me.inventory;
      return Array.from(seen.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([p, label]) => {
          let est = '';
          try {
            const o = Analyst.outcome(st, myTeamId, { [myTeamId]: { price: p, offerAll: true } });
            if (o) est = ' · est. #' + o.rank + ', sells ' + o.sold + '/' + sellable;
          } catch (e) {}
          return { key: 'p:' + p + ':all', choice: { price: p, qty: 'all' }, title: '$' + p + ' · ' + label, sub: 'Margin ' + (p - C >= 0 ? '+' : '−') + money2(Math.abs(p - C)) + ' per chip' + est };
        });
    }
    return [];
  }
  function voteLabel(stage, value) {
    if (stage === 'invest') return { none: 'Skip', tech: 'Buy Tech', capacity: 'Buy Capacity', both: 'Buy both' }[value] || value;
    if (stage === 'produce') return value.extra ? '+' + value.extra + ' chips' : 'Standard run only';
    if (stage === 'pricing') return '$' + value.price + ' × ' + (value.qty === 'all' ? 'all' : value.qty);
    return '';
  }
  let decideStage = null;
  function renderDecide(payload, me) {
    const stage = payload.phase === 'round_active' ? payload.stage : null;
    if (!stage) return;
    const perm = STAGE_PERM_V[stage];
    const canConfirm = !perm || can(perm);
    const owner = perm ? roleFor(me, perm) : null;
    const done = stage === 'pricing' ? !!me.locked : !!me.ready;
    const votes = (me.votes && me.votes.list) || [];
    const leading = me.votes && me.votes.leading;
    const myVote = votes.find((v) => v.memberName === myMemberName);
    const teamSize = (me.members || []).length;
    // options: presets, plus any custom value a teammate voted for
    const opts = decideOptions(stage, me, payload);
    votes.forEach((v) => {
      if (!opts.some((o) => o.key === v.choice)) opts.push({ key: v.choice, choice: v.value, title: voteLabel(stage, v.value), sub: 'Entered by ' + v.memberName, custom: true });
    });
    $('dc-options').innerHTML = opts
      .map((o) => {
        const vs = votes.filter((v) => v.choice === o.key);
        const lead = leading && leading.choice === o.key;
        const mine = myVote && myVote.choice === o.key;
        return (
          '<button type="button" class="dc-opt' + (lead ? ' lead' : '') + (mine ? ' mine' : '') + (o.custom ? ' custom' : '') + '" data-key="' + escapeHtml(o.key) + '"' + (done ? ' disabled' : '') + ' aria-pressed="' + (mine ? 'true' : 'false') + '">' +
          '<span class="dc-opt-main"><span class="dc-opt-title">' + escapeHtml(o.title) + '</span><span class="dc-opt-sub">' + escapeHtml(o.sub || '') + '</span></span>' +
          '<span class="dc-opt-votes">' + (vs.length ? vs.map((v) => '<i title="' + escapeHtml(v.memberName) + '">' + escapeHtml(initials(v.memberName)) + '</i>').join('') : '') + (lead && teamSize > 1 ? '<b>Leading</b>' : '') + '</span>' +
          '</button>'
        );
      })
      .join('');
    $('dc-options').hidden = !opts.length;
    decideStage = stage;
    window.__decideOpts = opts;
    // custom entry for numbers
    const custom = $('dc-custom');
    const wantCustom = (stage === 'produce' || stage === 'pricing') && !done;
    custom.hidden = !wantCustom;
    if (wantCustom && custom.dataset.stage !== stage + payload.round) {
      custom.dataset.stage = stage + payload.round;
      if (stage === 'produce') {
        $('dc-custom-label').textContent = 'Or enter extra chips';
        $('dc-custom-fields').innerHTML = '<label class="dc-f"><span>Extra</span><input id="dc-in-extra" type="number" min="0" max="' + (me.maxExtraProduction || 0) + '" step="5" inputmode="numeric" placeholder="0"></label>';
      } else {
        $('dc-custom-label').textContent = 'Or enter your own price';
        $('dc-custom-fields').innerHTML =
          '<label class="dc-f"><span>Price $</span><input id="dc-in-price" type="number" min="1" max="' + (payload.maxPrice || 90) + '" step="1" inputmode="numeric" placeholder="' + me.price + '"></label>' +
          '<label class="dc-f"><span>Quantity</span><input id="dc-in-qty" type="number" min="0" step="1" inputmode="numeric" placeholder="All"></label>';
      }
    }
    // status line
    const voted = votes.length;
    let status = '';
    if (stage === 'briefing') status = '';
    else if (done) status = 'Confirmed: <b>' + escapeHtml(leading ? voteLabel(stage, leading.value) : stage === 'pricing' ? '$' + me.price + ' × ' + me.quantity : stage === 'invest' ? 'Skip' : 'Standard run only') + '</b>';
    else if (!voted) status = teamSize > 1 ? 'No votes yet. Tap an option to vote; your team sees it live.' : 'Tap an option.';
    else if (teamSize > 1) status = '<b>' + voted + '</b> of ' + teamSize + ' voted · Leading: <b>' + escapeHtml(voteLabel(stage, leading.value)) + '</b>' + (leading.count > 1 ? ' (' + leading.count + ' votes)' : '');
    else status = 'Your pick: <b>' + escapeHtml(voteLabel(stage, leading.value)) + '</b>';
    $('dc-status').innerHTML = status;
    // confirm button
    const btn = $('dc-confirm');
    const ownerName = owner ? owner.name + (owner.actingName ? ' (' + owner.actingName + ')' : '') : 'Team lead';
    btn.classList.toggle('not-mine', !canConfirm && !done);
    btn.classList.toggle('is-done', done);
    if (done) {
      btn.disabled = true;
      $('dc-confirm-label').textContent = stage === 'pricing' ? 'Locked in' : 'Confirmed';
    } else if (!canConfirm) {
      btn.disabled = true;
      $('dc-confirm-label').textContent = ownerName + ' confirms';
    } else {
      btn.disabled = false;
      const pick = leading ? voteLabel(stage, leading.value) : null;
      $('dc-confirm-label').textContent =
        stage === 'briefing' ? 'Ready' : stage === 'pricing' ? 'Lock in ' + (pick || '$' + me.price + ' × ' + me.quantity) : 'Confirm: ' + (pick || (stage === 'invest' ? 'Skip' : 'Standard run only'));
    }
    $('dc-note').textContent = done
      ? ''
      : !canConfirm
        ? 'Your vote counts. ' + ownerName + ' makes it final.'
        : stage === 'pricing'
          ? (payload.lockBonus !== false ? 'The first three companies to lock in earn +3 / +2 / +1 score.' : '')
          : teamSize > 1 && stage !== 'briefing'
            ? 'You make it final for the team. Check the votes first.'
            : '';
    // who is ready across the market
    const teams = payload.teams || [];
    const readyN = teams.filter((t) => t.ready).length;
    $('dc-wait').innerHTML =
      '<span class="sw-count"><b>' + readyN + '</b>/' + teams.length + ' ' + (stage === 'pricing' ? 'locked in' : 'ready') + '</span>' +
      teams.map((t) => '<span class="sw-chip' + (t.ready ? ' on' : '') + (t.teamId === myTeamId ? ' me' : '') + '" style="--c:' + colorFor(t.teamId) + '" title="' + escapeHtml(t.teamName) + '">' + escapeHtml(symbolFor(t.teamName)) + '</span>').join('');
    $('dc-mini').innerHTML =
      '<span><i>Cash</i><b>' + (me.capital != null ? money(me.capital) : '—') + '</b></span>' +
      '<span><i>Chips</i><b>' + (me.inventory + (me.extraProduction || 0)) + '</b></span>' +
      '<span><i>Tech · Cap</i><b>' + me.techLevel + ' · ' + me.capacityLevel + '</b></span>' +
      '<span><i>Unit cost</i><b>' + money2(me.unitCost || 0) + '</b></span>';
  }
  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/);
    return (parts[0][0] + (parts[1] ? parts[1][0] : parts[0][1] || '')).toUpperCase();
  }
  function sendVote(choice) {
    socket.emit('TEAM_VOTE', { roomCode: myRoomCode, teamId: myTeamId, choice }, (res) => {
      if (res && !res.ok) {
        if (res.error) appendBlockedNotice(res.error);
        Sound.error();
      } else Sound.click();
    });
  }
  $('dc-options').addEventListener('click', (e) => {
    const b = e.target.closest('.dc-opt');
    if (!b || b.disabled) return;
    const o = (window.__decideOpts || []).find((x) => x.key === b.dataset.key);
    if (o) sendVote(o.choice);
  });
  $('dc-custom').addEventListener('submit', (e) => {
    e.preventDefault();
    if (decideStage === 'produce') {
      const n = Number($('dc-in-extra').value);
      if (!Number.isFinite(n) || $('dc-in-extra').value === '') return;
      sendVote({ extra: n });
      $('dc-in-extra').value = '';
    } else if (decideStage === 'pricing') {
      const p = Number($('dc-in-price').value);
      if (!Number.isFinite(p) || $('dc-in-price').value === '') return;
      const qv = $('dc-in-qty').value;
      sendVote({ price: p, qty: qv === '' ? 'all' : Number(qv) });
      $('dc-in-price').value = '';
      $('dc-in-qty').value = '';
    }
  });
  $('dc-confirm').addEventListener('click', () => {
    const st = lastState;
    const me = st && st.teams.find((t) => t.teamId === myTeamId);
    if (!me) return;
    const stage = st.stage;
    const go = () => {
      $('dc-confirm').disabled = true;
      socket.emit('STAGE_CONFIRM', { roomCode: myRoomCode, teamId: myTeamId }, (res) => {
        if (!res || !res.ok) {
          $('dc-confirm').disabled = false;
          if (res && res.error) appendBlockedNotice(res.error);
          Sound.error();
        } else Sound.lockIn();
      });
    };
    if (stage === 'briefing') return go();
    const leading = me.votes && me.votes.leading;
    const votes = (me.votes && me.votes.list) || [];
    const teamSize = (me.members || []).length;
    const pick = leading ? voteLabel(stage, leading.value) : stage === 'pricing' ? '$' + me.price + ' × ' + me.quantity : stage === 'invest' ? 'Skip' : 'Standard run only';
    const tally = teamSize > 1 ? (leading ? leading.count + ' of ' + teamSize + ' votes. ' : 'Nobody has voted. ') : '';
    let msg = '';
    if (stage === 'invest') {
      const v = leading ? leading.value : 'none';
      const cost = (v === 'tech' || v === 'both' ? me.nextTechCost || 0 : 0) + (v === 'capacity' || v === 'both' ? me.nextCapacityCost || 0 : 0);
      msg = tally + (cost ? 'This spends ' + money(cost) + ' and cannot be undone.' : 'No upgrades this round.');
    } else if (stage === 'produce') {
      const n = leading ? leading.value.extra : me.extraProduction || 0;
      msg = tally + (n ? 'Making ' + n + ' extra chips costs about ' + money(optionCost(me, n)) + ', paid when the round ends.' : 'Only the automatic 50-chip run this round.');
    } else {
      const unsure = votes.length && teamSize > 1 && leading && leading.count < teamSize ? ' Not everyone agrees yet.' : '';
      msg = tally + 'Your offer becomes final for this round.' + unsure;
    }
    showConfirm(stage === 'pricing' ? 'Lock in ' + pick + '?' : 'Confirm: ' + pick + '?', msg, stage === 'pricing' ? 'Lock in' : 'Confirm', go, { neutral: true });
  });
  // team chat as a drawer during the phases
  $('btn-chat').addEventListener('click', () => {
    const open = !document.body.classList.contains('chat-open');
    document.body.classList.toggle('chat-open', open);
    $('btn-chat').setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) $('chat-dot').classList.remove('on');
  });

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
    const me = payload.teams.find((t) => t.teamId === myTeamId);
    if (!me) return;
    document.querySelectorAll('#strategy-cards .strat-card').forEach((c) => {
      const k = c.dataset.strategy;
      const picked = me.strategy === k;
      c.classList.toggle('picked', picked);
      c.classList.toggle('locked', !!me.draftLocked && picked);
      c.classList.toggle('dim', !!me.draftLocked && !picked);
      c.disabled = !!me.draftLocked;
      c.setAttribute('aria-pressed', picked ? 'true' : 'false');
      const dv = ((me.draftVotes && me.draftVotes.list) || []).filter((v) => v.choice === k);
      c.querySelector('.sc-by').textContent = me.draftLocked && picked ? 'Locked in' : dv.length ? (picked && (me.members || []).length > 1 ? 'Leading · ' : '') + dv.map((v) => (v.memberName === myMemberName ? 'You' : v.memberName)).join(', ') : '';
    });
    const lockBtn = $('btn-draft-lock');
    lockBtn.disabled = !me.strategy || !!me.draftLocked;
    $('btn-draft-lock-label').textContent = me.draftLocked ? 'Strategy locked' : me.strategy ? 'Lock in ' + draftStrategies[me.strategy].name : 'Pick a strategy first';
    $('draft-hint').textContent = draftRevealed
      ? 'Bonuses applied. Round 1 is about to open.'
      : me.draftLocked
        ? 'Locked. Waiting for the other companies.'
        : (me.members || []).length > 1
          ? 'Everyone votes. The most-picked card leads (a tie goes to the first pick). Anyone can lock it in.'
          : 'No pick by the deadline means a random strategy.';
    // your team, with position emblems
    $('draft-lineup').innerHTML = (me.members || [])
      .map((m) => {
        const r = (me.roles || []).find((x) => x.holderName === m.memberName);
        const key = r ? r.key : me.roles && me.roles.length === 1 ? me.roles[0].key : null;
        return '<div class="dl-row' + (m.memberName === myMemberName ? ' me' : '') + '">' + (key ? Art.emblem(key, { size: 40 }) : '<span class="dl-blank"></span>') + '<div><div class="dl-name">' + escapeHtml(m.memberName) + '</div><div class="dl-role">' + escapeHtml(r ? r.name : key ? me.roles[0].name : 'No position picked') + '</div></div></div>';
      })
      .join('');
    // rivals: picking or locked; strategies only after the reveal
    $('draft-rivals').innerHTML = payload.teams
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
  }
  $('strategy-cards').addEventListener('click', (e) => {
    const c = e.target.closest('.strat-card');
    if (!c || c.disabled) return;
    Sound.click();
    socket.emit('DRAFT_PICK', { roomCode: myRoomCode, teamId: myTeamId, strategy: c.dataset.strategy }, (res) => {
      if (res && !res.ok && res.error) appendBlockedNotice(res.error);
    });
  });
  $('btn-draft-lock').addEventListener('click', () => {
    const me = lastState && lastState.teams.find((t) => t.teamId === myTeamId);
    if (!me || !me.strategy || !draftStrategies) return;
    const v = (me.draftVotes && me.draftVotes.list) || [];
    const lead = me.draftVotes && me.draftVotes.leading;
    const n = (me.members || []).length;
    const msg = (n > 1 ? (lead ? lead.count : 0) + ' of ' + n + ' teammates picked it. ' : '') + 'Your strategy cannot be changed after this.';
    showConfirm('Lock in ' + draftStrategies[me.strategy].name + '?', msg, 'Lock in', () => {
      $('btn-draft-lock').disabled = true;
      socket.emit('DRAFT_PICK', { roomCode: myRoomCode, teamId: myTeamId, lock: true }, (res) => {
        if (res && !res.ok) {
          $('btn-draft-lock').disabled = false;
          Sound.error();
        } else Sound.lockIn();
      });
    }, { neutral: true });
  });
  function updateDraftTimer(t) {
    const el = $('draft-timer');
    el.textContent = Math.floor(Math.max(0, t) / 60) + ':' + String(Math.max(0, t) % 60).padStart(2, '0');
    el.classList.toggle('danger', t <= 10);
  }

  // ---------- settlement + standings (results screen) ----------
  function renderSettlement(payload) {
    const rows = payload.results.slice().sort((a, b) => (a.buyOrder || 99) - (b.buyOrder || 99));
    $('settle-demand').textContent = 'Apple bought up to ' + (payload.totalDemand || 0).toLocaleString() + ' chips';
    let left = payload.totalDemand || 0;
    $('settle-rows').innerHTML = rows
      .map((r, i) => {
        const pct = r.quantityOffered ? Math.round((r.quantitySold / r.quantityOffered) * 100) : 0;
        left = Math.max(0, left - r.quantitySold);
        return (
          '<div class="sr' + (r.teamId === myTeamId ? ' me' : '') + '" style="--d:' + (0.35 + i * 0.5).toFixed(2) + 's;--c:' + colorFor(r.teamId) + '">' +
          '<span class="sr-n">' + (i + 1) + '</span>' +
          '<span class="sr-name"><b>' + escapeHtml(r.teamName) + '</b><small>Score ' + (r.competitiveScore != null ? r.competitiveScore : '—') + (r.lockBonus ? ' (incl. +' + r.lockBonus + ' early lock)' : '') + ' · $' + r.price + '</small></span>' +
          '<span class="sr-bar"><i style="--w:' + pct + '%"></i></span>' +
          '<span class="sr-sold"><b>' + r.quantitySold + '</b>/' + r.quantityOffered + ' sold</span>' +
          '<span class="sr-left">' + left.toLocaleString() + ' left</span>' +
          '</div>'
        );
      })
      .join('');
  }
  function renderStandings(payload) {
    const candles = payload.candles || {};
    const order = payload.results.slice().sort((a, b) => (b.companyValue || 0) - (a.companyValue || 0));
    const slots = (payload.round || 1) + 1;
    const labels = ['IPO'];
    for (let r = 1; r < slots; r++) labels.push('R' + r);
    Candles.board(
      $('standings-board'),
      order.map((r) => {
        const srv = candles[r.teamId] || [];
        return { id: r.teamId, name: r.teamName, color: colorFor(r.teamId), me: r.teamId === myTeamId, candles: srv.map((c) => ({ x: c.round, o: c.o, h: c.h, l: c.l, c: c.c, v: c.sold })) };
      }),
      { slots, labels, height: 84, minSpan: 500 }
    );
  }

  // ---------- analyst (in-browser assistant) ----------
  function analystState() {
    if (!lastState) return null;
    return Object.assign({}, lastState, { myTeamId, timeLeft: lastTimeLeft });
  }
  const analyst = Analyst.mount({ mode: 'player', getState: analystState, socket, roomCode: () => myRoomCode });

  // ---------- step-by-step guide ----------
  const coach = Coach.mount({
    toggleButton: $('btn-guide'),
    getState: () => {
      if (!lastState) return null;
      return { round: lastState.round, phase: lastState.phase, stage: lastState.stage || null, stageLength: currentStageLength, timeLeft: lastTimeLeft, roundTimerSeconds: lastState.roundTimerSeconds, amILeader, perms: myPerms, me: lastState.teams.find((t) => t.teamId === myTeamId) || null };
    }
  });

  injectIcons();
  updateSoundToggleIcon();
  updateChatComposer();
  showStep('roomcode');
  if (wafer) wafer.start();
  tryAutoRejoin();
})();
