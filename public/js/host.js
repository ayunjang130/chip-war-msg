(function () {
  const TEAM_COLORS = ['#e6dfcf', '#5fa8b3', '#c8a45c', '#b98bc4', '#8fb36e', '#9a8fd6', '#d39a62', '#8b9bb4'];
  const CONTRIB_COLORS = { ideas: '#c8a45c', decisions: '#4e9f80', investing: '#9a8fd6', communication: '#5fa8b3' };
  // The room you host, with its host key (only this browser got it). A
  // refresh or a dropped connection reopens it; the room code alone can't.
  const HOST_SESSION_KEY = 'msx_host_room';
  const OLD_HOST_KEY = 'chipwar_host_room';

  const socket = io();
  let myRoomCode = null;
  let hostKey = null;
  let hostLive = false; // attached as host on the current connection
  let hostMoved = false; // another tab took the room: don't grab it back
  let lastPhase = 'lobby';
  let lastHistory = [];
  let lastState = null;
  let lastTimeLeft = null;
  let lastFinal = null;
  let charts = {};
  let currentTeamCount = 0;
  let confirmCallback = null;
  let lastLockByTeam = {};
  let openTeamRows = new Set();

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
  function money2(n) {
    const v = Number(n) || 0;
    return (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }
  function kmoney(n) {
    const v = Number(n) || 0, a = Math.abs(v), sign = v < 0 ? '-' : '';
    if (a >= 1e6) return sign + '$' + (a / 1e6).toFixed(1) + 'M';
    if (a >= 1e4) return sign + '$' + (a / 1e3).toFixed(1) + 'k';
    return sign + '$' + Math.round(a).toLocaleString('en-US');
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
  function joinUrl() {
    return location.origin + '/';
  }

  const wafer = window.WaferMap ? WaferMap($('wafer')) : null;
  function showScreen(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    $(id).classList.add('active');
    $('session-bar').style.display = id === 'screen-setup' ? 'none' : '';
    if (wafer) (id === 'screen-setup' ? wafer.start() : wafer.stop());
  }
  function routeScreen(phase) {
    const map = { lobby: 'screen-lobby', draft: 'screen-live', round_active: 'screen-live', round_results: 'screen-live', game_over: 'screen-gameover' };
    const target = map[phase];
    if (!target) return;
    document.body.classList.toggle('in-round', phase !== 'lobby');
    document.body.classList.toggle('is-live', phase === 'round_active' || phase === 'draft');
    if (phase !== 'round_active') document.body.dataset.stage = '';
    $('host-draft').hidden = phase !== 'draft';
    $('btn-skip-label').textContent = phase === 'draft' ? 'Close draft' : 'Skip phase';
    if (!$(target).classList.contains('active')) showScreen(target);
    $('live-results-card').style.display = phase === 'round_results' ? '' : 'none';
    lastPhase = phase;
  }

  // ---------- confirm modal ----------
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

  function renderAiStatus(aiEnabled) {
    $('ai-shock-status').textContent = aiEnabled
      ? 'Market news is written live by an AI model each round.'
      : 'Market news comes from the built-in library of 16 events (no ANTHROPIC_API_KEY on the server).';
  }

  // ---------- shock ----------
  function showShockLoading() {
    $('shock-loading').style.display = 'flex';
    $('shock-banner').classList.remove('active');
  }
  function renderShock(shock) {
    $('shock-loading').style.display = 'none';
    const el = $('shock-banner');
    if (!shock) return el.classList.remove('active');
    el.classList.add('active');
    const tag = shock.categoryTag || 'MARKET';
    $('shock-tag').innerHTML = Icons[CATEGORY_ICON[tag] || 'trending'] + (CATEGORY_LABEL[tag] || tag);
    $('shock-title').textContent = shock.title;
    $('shock-desc').textContent = shock.description;
    $('shock-effects').textContent = shock.impact || 'No change to the numbers';
  }

  // ---------- setup ----------
  function setOffline(on, text) {
    $('conn-banner').hidden = !on;
    if (text) $('conn-text').textContent = text;
  }
  function saveHost() {
    try {
      localStorage.setItem(HOST_SESSION_KEY, JSON.stringify({ roomCode: myRoomCode, hostKey }));
    } catch (e) {}
  }
  function forgetHost() {
    try {
      localStorage.removeItem(HOST_SESSION_KEY);
      localStorage.removeItem(OLD_HOST_KEY);
    } catch (e) {}
    myRoomCode = null;
    hostKey = null;
    hostLive = false;
  }
  // Host controls: refused while reconnecting (they would be ignored).
  function hostAct(ev, data, cb) {
    if (!socket.connected || !hostLive) {
      setOffline(true, 'Reconnecting… try again in a moment.');
      return false;
    }
    socket.emit(ev, Object.assign({ roomCode: myRoomCode }, data || {}), cb || undefined);
    return true;
  }
  function attachHost() {
    if (!myRoomCode || !hostKey || hostMoved) return;
    const code = myRoomCode;
    socket.emit('HOST_REJOIN', { roomCode: myRoomCode, hostKey }, (res) => {
      if (code !== myRoomCode) return;
      if (res && res.ok) {
        adoptRoom(res);
        routeScreen(lastPhase);
        return;
      }
      if (res && (res.error === 'ROOM_NOT_FOUND' || res.error === 'NOT_HOST')) {
        forgetHost();
        setOffline(false);
        showScreen('screen-setup');
        $('setup-error').textContent = 'That room has ended (it was closed, or the server restarted). Open a new room.';
      }
    });
  }
  function adoptRoom(res) {
    myRoomCode = res.roomCode;
    if (res.hostKey) hostKey = res.hostKey;
    hostLive = true;
    hostMoved = false;
    setOffline(false);
    saveHost();
    $('lobby-roomcode').textContent = myRoomCode;
    $('bar-room').textContent = myRoomCode;
    $('join-url').textContent = joinUrl().replace(/^https?:\/\//, '');
    renderAiStatus(res.aiEnabled);
    if (res.config) applyConfigToInputs(res.config);
  }
  $('btn-create-room').addEventListener('click', () => {
    if (!socket.connected) return ($('setup-error').textContent = 'Connecting to the server… try again in a moment.');
    socket.emit('HOST_CREATE_ROOM', {}, (res) => {
      if (!res || !res.ok) return ($('setup-error').textContent = "Couldn't open a room. Refresh the page and try again.");
      adoptRoom(res);
      routeScreen('lobby');
    });
  });
  function tryAutoRejoin() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(HOST_SESSION_KEY) || 'null');
      localStorage.removeItem(OLD_HOST_KEY); // v14 kept only the code: no key, can't reopen
    } catch (e) {}
    if (!saved || !saved.roomCode || !saved.hostKey) return;
    myRoomCode = saved.roomCode;
    hostKey = saved.hostKey;
    setOffline(true, 'Reopening your room…');
    if (socket.connected) attachHost();
  }

  function applyConfigToInputs(config) {
    if (!config) return;
    document.querySelectorAll('input[name="game-mode"]').forEach((r) => (r.checked = r.value === (config.practiceRound ? 'practice' : 'play')));
    $('btn-start-label').textContent = config.practiceRound ? 'Start the practice round' : 'Ring the opening bell';
    if (document.activeElement !== $('cfg-maxteams')) $('cfg-maxteams').value = config.maxTeams;
    $('cfg-draft').checked = config.strategyDraft !== false;
    $('team-max').textContent = config.maxTeams;
  }
  $('cfg-maxteams').addEventListener('input', (e) => (e.target.value = e.target.value.replace(/[^\d]/g, '').slice(0, 1)));
  // the start mode saves at once (it changes what the start button does)
  document.querySelectorAll('input[name="game-mode"]').forEach((r) =>
    r.addEventListener('change', () => {
      const practiceRound = r.value === 'practice' && r.checked;
      $('btn-start-label').textContent = practiceRound ? 'Start the practice round' : 'Ring the opening bell';
      hostAct('HOST_UPDATE_CONFIG', { config: { practiceRound } });
      flash('config-saved-hint', practiceRound ? 'Practice round on' : 'Practice round off');
    })
  );
  function flash(id, text) {
    $(id).textContent = text;
    setTimeout(() => ($(id).textContent = ''), 2200);
  }
  $('btn-save-config').addEventListener('click', () => {
    const n = Number($('cfg-maxteams').value);
    const maxTeams = Number.isFinite(n) && n > 0 ? Math.max(3, Math.min(8, Math.round(n))) : 8;
    $('cfg-maxteams').value = maxTeams;
    const practiceRound = !!document.querySelector('input[name="game-mode"][value="practice"]:checked');
    hostAct('HOST_UPDATE_CONFIG', { config: { maxTeams, practiceRound, strategyDraft: $('cfg-draft').checked } });
    flash('config-saved-hint', n !== maxTeams ? 'Saved (max teams is 3 to 8)' : 'Saved');
  });

  function confirmDestroyRoom() {
    showConfirm('Close this room?', 'Every player is disconnected and the match is deleted. This can\'t be undone.', 'Close room', () => {
      hostAct('HOST_DESTROY_ROOM');
      forgetHost();
      showScreen('screen-setup');
    });
  }
  $('btn-destroy-room-lobby').addEventListener('click', confirmDestroyRoom);
  $('btn-destroy-room-live').addEventListener('click', confirmDestroyRoom);
  document.querySelectorAll('[data-bot]').forEach((btn) => btn.addEventListener('click', () => hostAct('HOST_ADD_BOT', { strategy: btn.dataset.bot })));
  $('btn-start-game').addEventListener('click', () => {
    $('start-error').textContent = '';
    hostAct('HOST_START_GAME', {});
  });
  $('btn-copy-link').addEventListener('click', () => {
    const text = joinUrl();
    const done = () => {
      $('btn-copy-label').textContent = 'Copied';
      setTimeout(() => ($('btn-copy-label').textContent = 'Copy join link'), 1600);
    };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, done);
    else done();
  });
  function openBroadcast() {
    if (myRoomCode) window.open('/broadcast?room=' + encodeURIComponent(myRoomCode), '_blank');
  }
  $('btn-open-broadcast').addEventListener('click', openBroadcast);
  $('btn-open-broadcast-bar').addEventListener('click', openBroadcast);

  // ---------- lobby ----------
  function kickHandler(teamId, name) {
    showConfirm('Remove ' + name + '?', 'Everyone on this team is disconnected from the room.', 'Remove team', () => hostAct('HOST_KICK_TEAM', { teamId }));
  }
  function renderTeamList(payload) {
    $('team-count').textContent = payload.teams.length;
    $('team-max').textContent = payload.config.maxTeams;
    currentTeamCount = payload.teams.length;
    const solo = payload.teams.filter((t) => !t.isBot && t.memberCount < 2).map((t) => t.teamName);
    $('investing-hint').innerHTML = payload.investingWouldBeOn
      ? '<b>Investing between companies: on.</b> Every human company has two or more players.'
      : '<b>Investing between companies: off</b>' + (solo.length ? ' (single-player: ' + escapeHtml(solo.join(', ')) + ')' : '') + '. It turns on when every human company has two or more players at the start.';
    const list = $('team-list');
    if (!payload.teams.length) {
      list.innerHTML = '<div class="empty-state">No teams yet. Put the room code on screen and players will appear here as they join.</div>';
    } else {
      list.innerHTML = payload.teams
        .map(
          (t) =>
            '<div class="host-team-row"><span class="dot" style="background:' + colorFor(t.teamId) + '"></span><div style="min-width:0;"><div class="nm">' + escapeHtml(t.teamName) + '</div>' +
            '<div class="who">' + (t.isBot ? 'Computer player' : t.members.map((m) => escapeHtml(m.memberName) + (m.position === 'captain' ? ' (captain)' : m.position === 'investor' ? ' (investor)' : '') + (m.connected ? '' : ' (offline)')).join(', ') || 'No one connected') + '</div></div>' +
            '<div class="right">' + (t.isBot ? '<span class="badge badge-bot">' + Icons.bot + 'Bot</span>' : '<span class="pill">' + t.memberCount + '/' + t.maxMembers + '</span>') +
            '<button class="btn btn-ghost btn-sm" data-kick="' + t.teamId + '" data-name="' + escapeHtml(t.teamName) + '" type="button">Remove</button></div></div>'
        )
        .join('');
      list.querySelectorAll('[data-kick]').forEach((b) => b.addEventListener('click', () => kickHandler(b.dataset.kick, b.dataset.name)));
    }
    const n = payload.teams.length;
    const minCo = (window.MSXEngine && MSXEngine.CONFIG.MIN_COMPANIES) || 4;
    $('btn-start-game').disabled = n < 1;
    $('start-error').textContent = n < 1 ? 'Waiting for the first team.' : n < minCo ? (minCo - n) + (minCo - n === 1 ? ' bot joins' : ' bots join') + ' at the start: the market needs ' + minCo + ' companies.' : '';
  }

  // ---------- live ----------
  // Replace an element's HTML only when it changed: rebuilding the whole
  // table and every contribution card on each update kept the browser busy
  // with layout most of the time during a full-class match.
  function setHTML(el, html) {
    if (!el || el.__html === html) return false;
    el.__html = html;
    el.innerHTML = html;
    return true;
  }
  // Keyed update: only the rows/cards whose HTML changed are replaced, so one
  // company locking in doesn't re-lay-out the whole table.
  function setKeyed(container, items, wrapTag) {
    container.__html = null;
    const map = container.__keyed || (container.__keyed = {});
    const want = new Set(items.map((x) => x.id));
    Object.keys(map).forEach((id) => {
      if (!want.has(id)) {
        map[id].el.remove();
        delete map[id];
      }
    });
    if (!container.__keyedOnce) {
      container.innerHTML = '';
      container.__keyedOnce = true;
    }
    items.forEach((x, i) => {
      let entry = map[x.id];
      if (!entry || entry.html !== x.html) {
        const holder = document.createElement(wrapTag);
        holder.innerHTML = x.html;
        const el = holder.firstElementChild;
        if (entry) entry.el.replaceWith(el);
        entry = map[x.id] = { el, html: x.html };
      }
      if (container.children[i] !== entry.el) container.insertBefore(entry.el, container.children[i] || null);
    });
  }
  function resetKeyed(container) {
    container.__keyed = null;
    container.__keyedOnce = false;
  }
  function renderRoundTrack(round, phase) {
    let html = '';
    for (let i = 1; i <= 6; i++) html += '<span class="' + (i < round || (i === round && phase !== 'round_active') ? 'done' : i === round ? 'now' : '') + '"></span>';
    setHTML($('round-track'), html);
  }
  function renderLiveTable(payload) {
    $('live-round').textContent = payload.practice ? 'Practice' : payload.round;
    $('live-round-of').hidden = !!payload.practice;
    renderRoundTrack(payload.round, payload.phase);
    $('live-mp').textContent = payload.marketPrice ? Math.round(payload.marketPrice) : '—';
    if (payload.appleOrder != null) $('live-demand').textContent = Number(payload.appleOrder).toLocaleString('en-US') + ' chips';
    currentTeamCount = payload.teams.length;
    if (payload.phase === 'round_active') renderShock(payload.shock);
    const sp = $('host-sealed-pill');
    if (sp) sp.hidden = !payload.sealed || (payload.sealedKind && payload.sealedKind !== 'pricing');
    const body = $('live-table-body');
    const rows = [];
    payload.teams.forEach((t) => {
      const justLocked = lastLockByTeam[t.teamId] === false && t.locked === true;
      lastLockByTeam[t.teamId] = t.locked;
      const online = (t.members || []).filter((m) => m.connected).length;
      const positions = !t.isBot && t.members && t.members.length > 1 ? '<div class="host-roles"><span>Captain: ' + escapeHtml(t.captainName || '—') + '</span>' + (payload.investingEnabled && t.investorName ? '<span>Investor: ' + escapeHtml(t.investorName) + '</span>' : '') + '</div>' : '';
      const props = t.proposals && t.proposals.list && t.proposals.list.length ? ' <span class="muted" style="font-size:11.5px;">' + t.proposals.list.length + ' proposal' + (t.proposals.list.length > 1 ? 's' : '') + '</span>' : '';
      const stakes = (t.stakes || []).map((x) => escapeHtml(x.teamName) + ' ' + x.pct + '%').join(', ');
      rows.push({ id: t.teamId, html:
        '<tr' + (justLocked ? ' class="lock-flash"' : '') + '><td><span class="dot" style="background:' + colorFor(t.teamId) + '; margin-right:7px;"></span><b>' + escapeHtml(t.teamName) + '</b>' +
        (t.isBot ? ' <span class="badge badge-bot">Bot</span>' : ' <span class="muted" style="font-size:12px;">' + online + '/' + t.memberCount + ' online</span>') + positions + '</td>' +
        '<td>' + (payload.phase === 'round_active' && payload.stage && payload.stage !== 'pricing'
          ? '<span class="ready-tag' + (t.ready ? ' on' : '') + '">' + (t.ready ? 'Ready' : 'Deciding') + '</span>' + props
          : '<span class="lock-indicator ' + (t.locked ? 'locked' : 'open') + '">' + (t.locked ? Icons.lock : Icons.unlock) + '</span>' + props) + (t.restructuring ? ' <span class="badge badge-offline" title="Debt over the credit limit">Restructuring</span>' : '') + '</td>' +
        '<td>$' + t.price + (t.bestValue != null ? ' <span class="muted" style="font-size:11.5px;">' + Math.round(t.bestValue * 100) + '%</span>' : '') + '</td><td>' + (t.unitCost != null ? money2(t.unitCost) : '—') + '</td>' +
        '<td>' + (t.made != null ? t.made + ' made' : (t.make || 0) + '<span class="muted"> planned</span>') + '</td>' +
        '<td>' + (t.offered || 0) + '</td><td>' + t.techLevel + '</td><td>' + t.capacityLevel + (t.capacityNext > t.capacityLevel ? '<span class="muted">→' + t.capacityNext + '</span>' : '') + '</td>' +
        '<td class="' + (t.capital < 0 ? 'profit-neg' : '') + '">' + (t.capital != null ? money(t.capital) : '—') + '</td>' +
        '<td title="Company ' + money(t.companyValue) + (t.outsidePct ? ', ' + t.outsidePct + '% owned by investors' : '') + '">' + money(t.worth) + '</td>' +
        '<td style="font-size:12px;">' + (stakes || '—') + (t.outsidePct ? '<div class="muted">' + t.outsidePct + '% held by others</div>' : '') + '</td>' +
        '<td><button class="btn btn-ghost btn-sm" data-kick-live="' + t.teamId + '" data-name="' + escapeHtml(t.teamName) + '" type="button">Remove</button></td></tr>' });
    });
    setKeyed(body, rows, 'tbody');
    renderHostContrib(payload.teams, $('host-contrib'));
    renderHostStakes(payload);
  }
  function renderHostStakes(payload) {
    const pill = $('host-investing-pill');
    pill.textContent = payload.investingEnabled ? 'On' : 'Off';
    const el = $('host-stakes');
    if (!payload.investingEnabled) return setHTML(el, '<div class="empty-state">Off this match: a company had a single player at the start.</div>');
    const rows = payload.teams
      .filter((t) => (t.holders || []).length)
      .map((t) => '<div class="kv"><span class="k"><span class="dot" style="background:' + colorFor(t.teamId) + '; margin-right:6px;"></span>' + escapeHtml(t.teamName) + '</span><span class="v" style="font-size:12.5px;">' + t.holders.map((h) => escapeHtml(h.teamName) + ' ' + h.pct + '%').join(', ') + '</span></div>');
    setHTML(el, rows.length ? '<div class="hint-text" style="margin:0 0 6px;">Who owns a slice of whom</div>' + rows.join('') : '<div class="empty-state">No stakes yet. Investors can buy from round 2, in the Briefing and Build phases.</div>');
  }

  function contribCard(teamName, teamId, members) {
    const total = Math.round(members.reduce((s, m) => s + (m.total || 0), 0) * 10) / 10;
    const sorted = members.slice().sort((a, b) => (b.total || 0) - (a.total || 0));
    return (
      '<div><div style="display:flex; align-items:center; gap:8px; margin-bottom:6px;"><span class="dot" style="background:' + colorFor(teamId) + '"></span><b>' + escapeHtml(teamName) + '</b><span class="muted" style="margin-left:auto; font-size:12px;">' + total + ' pts</span></div>' +
      sorted
        .map((m, i) => {
          const pct = (x) => (total > 0 ? (x / total) * 100 : 0).toFixed(1) + '%';
          const s = m.stats || {};
          const bits = [];
          if (s.adopted) bits.push('ideas used ×' + s.adopted);
          if (s.proposals) bits.push(s.proposals + ' proposal' + (s.proposals > 1 ? 's' : ''));
          if (s.confirms) bits.push('confirmed ×' + s.confirms);
          if (s.stakes) bits.push('invested ' + money(s.stakeSpent));
          const msgs = (s.teamMsgs || 0) + (s.globalMsgs || 0);
          if (msgs) bits.push(msgs + ' msg');
          return (
            '<div class="contrib-row" style="padding:7px 0;"><div class="contrib-top"><span class="nm" style="font-size:13.5px;">' + escapeHtml(m.memberName) + '</span>' +
            (i === 0 && total > 0 && sorted.length > 1 ? '<span class="mvp-tag">' + Icons.award + 'MVP</span>' : '') +
            (m.connected === false ? '<span class="badge badge-offline">Offline</span>' : '') +
            '<span class="share" style="font-size:15px;">' + (m.share || 0) + '%</span></div>' +
            '<div class="contrib-bar">' + ['ideas', 'decisions', 'investing', 'communication'].map((k) => '<span style="width:' + pct(m[k] || 0) + '; background:' + CONTRIB_COLORS[k] + '"></span>').join('') + '</div>' +
            '<div class="hint-text" style="margin-top:4px;">' + (bits.length ? bits.join(', ') : 'No decisions yet') + '</div></div>'
          );
        })
        .join('') +
      '</div>'
    );
  }
  function renderHostContrib(teams, el) {
    const humans = teams.filter((t) => !t.isBot);
    if (!humans.length) {
      resetKeyed(el);
      return setHTML(el, '<div class="empty-state">Bots only - nothing to attribute.</div>');
    }
    setKeyed(el, humans.map((t) => ({ id: t.teamId, html: contribCard(t.teamName, t.teamId, (t.members || []).map((m) => Object.assign({ memberName: m.memberName, connected: m.connected }, m.contribution || {}))) })), 'div');
  }

  function updateTimer(timeLeft) {
    lastTimeLeft = timeLeft;
    const m = Math.max(0, Math.floor(timeLeft / 60)), s = Math.max(0, timeLeft % 60);
    const el = $('live-timer');
    el.textContent = m + ':' + String(s).padStart(2, '0');
    el.classList.remove('warn', 'danger');
    if (timeLeft <= 10) el.classList.add('danger');
    else if (timeLeft <= 20) el.classList.add('warn');
  }

  function renderRoundResults(payload) {
    Sound.results();
    $('res-round-label').innerHTML = payload.practice ? 'Practice round results <span class="muted">(not counted)</span>' : 'Round <span id="res-round">' + payload.round + '</span> results';
    $('next-round-hint').textContent = payload.practice
      ? 'Next, every company resets to the start and the real game begins by itself in about ' + (payload.nextIn || 30) + ' seconds.'
      : payload.isFinalRound
        ? 'That was the last round. Final standings are coming up.'
        : 'Otherwise the next round starts by itself in about 20 seconds.';
    $('btn-next-round').style.display = payload.isFinalRound ? 'none' : '';
    $('btn-next-round-label').textContent = payload.practice ? 'Start the real game now' : 'Start next round now';
    const body = $('live-results-body');
    body.innerHTML = '';
    payload.results.forEach((r, i) => {
      const tr = document.createElement('tr');
      if (i === 0) tr.classList.add('winner');
      tr.innerHTML =
        '<td><span class="dot" style="background:' + colorFor(r.teamId) + '; margin-right:7px;"></span><b>' + escapeHtml(r.teamName) + '</b></td>' +
        '<td>$' + r.price + '</td><td>' + (r.bestValue != null ? Math.round(r.bestValue * 100) + '%' : '—') + '</td><td>' + r.share + '%</td><td>' + r.sold + '<span class="muted">/' + r.offered + '</span></td><td>' + money(r.revenue) + '</td>' +
        '<td class="' + (r.profit > 0 ? 'profit-pos' : r.profit < 0 ? 'profit-neg' : '') + '">' + money(r.profit) + '</td>' +
        '<td>' + r.left + '</td><td>' + money(r.worth) + (r.worthChange != null ? ' <span class="' + (r.worthChange >= 0 ? 'chg-up' : 'chg-down') + '" style="font-size:11.5px;">' + (r.worthChange >= 0 ? '+' : '') + kmoney(r.worthChange) + '</span>' : '') + '</td>';
      body.appendChild(tr);
    });
  }

  function renderGameOver(payload) {
    lastFinal = payload;
    Sound.victory();
    $('final-winner-banner').textContent = payload.winner ? payload.winner.teamName + ' wins' : 'Game over';
    const el = $('final-leaderboard');
    el.innerHTML = '';
    payload.leaderboard.forEach((t, idx) => {
      const row = document.createElement('div');
      row.className = 'leaderboard-row' + (idx === 0 ? ' first' : '');
      row.innerHTML =
        '<div class="rank">' + (idx === 0 ? Icons.star : '') + (idx + 1) + '</div>' +
        '<div class="name"><b>' + escapeHtml(t.teamName) + '</b>' + (t.isBot ? ' <span class="badge badge-bot">Bot</span>' : '') +
        '<div class="breakdown">Company ' + money(t.ownValue) + ' (cash ' + money(t.capital) + ', ' + t.inventory + ' chips, Tech ' + t.techLevel + ' · Factory ' + t.capacityLevel + ')' +
        (t.stakesValue ? ' + stakes ' + money(t.stakesValue) : '') + (t.outsidePct ? ' − ' + t.outsidePct + '% owned by investors' : '') +
        (t.totals ? ' · sales ' + money(t.totals.revenue) + ', chips ' + money(t.totals.productionCost) + ', upgrades ' + money(t.totals.upgradeSpend) + (t.totals.upkeep ? ', upkeep ' + money(t.totals.upkeep) : '') + (t.totals.interest ? ', interest ' + money(t.totals.interest) : '') : '') + '</div></div>' +
        '<div class="value">' + money(t.worth) + '</div>';
      el.appendChild(row);
    });
    const humans = payload.leaderboard.filter((t) => !t.isBot && t.contributions && t.contributions.length);
    $('final-contrib').innerHTML = humans.length ? humans.map((t) => contribCard(t.teamName, t.teamId, t.contributions)).join('') : '<div class="empty-state">No human teams.</div>';
    lastHistory = payload.history || [];
    lastCandles = payload.candles || null;
    renderCharts(lastHistory);
  }

  // ---------- charts + CSV ----------
  // Candle charts, same style as the projector: red = up on the round
  // before, blue = down. Company value uses the server's intra-round high/low.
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
    Candles.board(
      $('chart-value'),
      teamIds.map((id) => {
        const srv = lastCandles && lastCandles[id];
        const candles = srv && srv.length
          ? srv.map((c) => ({ x: c.round, o: c.o, h: c.h, l: c.l, c: c.c, v: c.sold }))
          : Candles.fromSeries(pick(id, (r) => r.worth), { offset: 1 });
        return { id, name: teamMeta[id], color: colorFor(id), candles };
      }),
      { slots: rounds + 1, labels: ['Start'].concat(history.map((h) => 'R' + h.round)), height: 130, minSpan: 500, fmt: kmoney }
    );
    Candles.board(
      $('chart-price'),
      teamIds.map((id) => ({ id, name: teamMeta[id], color: colorFor(id), candles: Candles.fromSeries(pick(id, (r) => r.price)) })),
      { slots: rounds, labels: history.map((h) => 'R' + h.round), height: 100, minSpan: 10, fmt: (v) => '$' + Math.round(v), change: 'abs' }
    );
    const mp = $('chart-mp');
    if (mp) Candles.chart(mp, Candles.fromSeries(history.map((h) => h.marketPrice)), { slots: rounds, labels: history.map((h) => 'R' + h.round), minSpan: 10, fmt: (v) => '$' + Math.round(v) });
  }
  function downloadCSV(rows, name) {
    const csv = rows.map((row) => row.map((cell) => { const s = String(cell == null ? '' : cell); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
  $('btn-download-csv').addEventListener('click', () => {
    if (!lastHistory.length) return;
    const rows = [['round', 'appleOrder', 'filledAtValue', 'marketPrice', 'news', 'company', 'price', 'bestValue', 'shareOfOrder', 'offered', 'sold', 'revenue', 'chipsMade', 'unitCost', 'chipCost', 'upkeep', 'interest', 'profit', 'upgrades', 'unsold', 'cash', 'debt', 'restructuring', 'tech', 'factory', 'factoryNext', 'companyValue', 'worth', 'ownedByInvestorsPct']];
    lastHistory.forEach((h) => h.results.forEach((r) => rows.push([h.round, h.order, h.marginalValue, h.marketPrice, h.shock ? h.shock.title : '', r.teamName, r.price, r.bestValue, r.share, r.offered, r.sold, r.revenue, r.made, r.unitCost, r.chipCost, r.upkeep, r.interest, r.profit, r.buildSpend, r.left, r.capital, r.debt, r.restructuring ? 'yes' : 'no', r.techLevel, r.capacityLevel, r.capacityNext, r.companyValue, r.worth, r.outsidePct])));
    downloadCSV(rows, 'msx-match-' + (myRoomCode || 'data') + '.csv');
  });
  // Contribution report - one row per person, ready for grading or the
  // club's point ledger.
  $('btn-download-contrib').addEventListener('click', () => {
    if (!lastFinal) return;
    const rows = [['team', 'finalRank', 'teamWorth', 'member', 'sharePct', 'totalPts', 'ideasPts', 'decisionsPts', 'investingPts', 'talkPts', 'proposals', 'ideasUsed', 'confirms', 'stakeRounds', 'stakeSpent', 'teamMsgs', 'allTeamsMsgs']];
    lastFinal.leaderboard.forEach((t, idx) => {
      (t.contributions || []).forEach((m) => {
        const s = m.stats || {};
        rows.push([t.teamName, idx + 1, t.worth, m.memberName, m.share, m.total, m.ideas, m.decisions, m.investing, m.communication, s.proposals, s.adopted, s.confirms, s.stakes, s.stakeSpent, s.teamMsgs, s.globalMsgs]);
      });
    });
    downloadCSV(rows, 'msx-contribution-' + (myRoomCode || 'data') + '.csv');
  });

  // ---------- chat ----------
  function appendRow(row) {
    const log = $('chat-log');
    const empty = log.querySelector('.chat-empty');
    if (empty) empty.remove();
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }
  function routeChatMessage(msg) {
    const row = document.createElement('div');
    if (msg.kind === 'system') {
      row.className = 'chat-msg system act-' + (msg.actionType || '');
      row.innerHTML = '<span class="act-icon">' + (Icons[ACTION_ICON[msg.actionType]] || Icons.trending) + '</span><span><b>' + escapeHtml(msg.name) + '</b>' + (msg.actor ? ' (' + escapeHtml(msg.actor) + ')' : '') + ' ' + escapeHtml(msg.text) + '</span>';
    } else {
      const isHost = msg.name === 'HOST' && !msg.teamId;
      row.className = 'chat-msg' + (isHost ? ' host' : '');
      row.innerHTML = '<span class="who" style="color:' + colorFor(msg.teamId || msg.name) + '">' + (isHost ? 'Host' : escapeHtml(msg.name) + (msg.actor ? ' <small>' + escapeHtml(msg.actor) + '</small>' : '')) + '</span>' + escapeHtml(msg.text);
    }
    appendRow(row);
  }
  $('btn-chat-send').addEventListener('click', () => {
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text) return;
    hostAct('CHAT_MESSAGE', { channel: 'global', text });
    input.value = '';
  });
  $('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('btn-chat-send').click();
  });

  // ---------- controls ----------
  $('btn-pause').addEventListener('click', () => hostAct('HOST_PAUSE_TIMER', {}));
  $('btn-resume').addEventListener('click', () => hostAct('HOST_RESUME_TIMER', {}));
  const SKIP_TEXT = {
    draft: ['Close the draft now?', 'A company without a locked card gets its captain\u2019s pick, else its most-proposed card, else a random one.', 'Close draft'],
    briefing: ['Skip to Build?', 'Every company moves to the Build phase now.', 'Skip phase'],
    invest: ['Close the Build phase?', 'Each company gets its captain\u2019s pick, or else its most-proposed option. Revealed now. The stake market closes too.', 'Skip phase'],
    produce: ['Close the Produce phase?', 'Each company gets its captain\u2019s pick, or else its most-proposed option. Revealed now.', 'Skip phase'],
    pricing: ['End the round now?', 'Companies that haven\'t locked in are submitted with the captain\u2019s pick, or else the most-proposed price.', 'End round']
  };
  $('btn-skip').addEventListener('click', () => {
    const k = lastState && lastState.phase === 'draft' ? 'draft' : (lastState && lastState.stage) || 'pricing';
    const t = SKIP_TEXT[k] || SKIP_TEXT.pricing;
    showConfirm(t[0], t[1], t[2], () => hostAct('HOST_FORCE_SKIP', {}));
  });

  // ---------- phases + draft ----------
  const STAGE_ORDER = ['briefing', 'invest', 'produce', 'pricing'];
  let stageLen = 0;
  function renderHostStage(payload) {
    const stage = payload.phase === 'round_active' ? payload.stage : payload.phase === 'round_results' ? 'settlement' : null;
    document.body.dataset.stage = payload.phase === 'round_active' ? payload.stage || '' : '';
    if (payload.stageLength) stageLen = payload.stageLength;
    const idx = stage === 'settlement' ? 4 : STAGE_ORDER.indexOf(stage);
    document.querySelectorAll('#stage-track .st-step').forEach((el) => {
      const i = el.dataset.stage === 'settlement' ? 4 : STAGE_ORDER.indexOf(el.dataset.stage);
      el.classList.toggle('done', idx >= 0 && i < idx);
      el.classList.toggle('now', i === idx);
    });
  }
  function updateHostStageBar(timeLeft) {
    const fill = $('st-bar-fill');
    if (fill && stageLen && timeLeft != null) fill.style.transform = 'scaleX(' + Math.max(0, Math.min(1, 1 - timeLeft / stageLen)).toFixed(4) + ')';
  }
  function renderHostDraft(payload) {
    const strategies = payload.strategies || {};
    const teams = payload.teams || [];
    const locked = teams.filter((t) => t.draftLocked).length;
    $('host-draft-count').textContent = locked + ' of ' + teams.length + ' locked';
    $('host-draft-grid').innerHTML = teams
      .map((t) => {
        const s = t.strategy && strategies[t.strategy];
        return (
          '<div class="hd-card' + (t.draftLocked ? ' locked' : '') + '">' +
          (s ? Art.card(t.strategy) : '<span class="hd-blank"></span>') +
          '<div class="hd-name"><span class="dot" style="background:' + colorFor(t.teamId) + '"></span>' + escapeHtml(t.teamName) + '</div>' +
          '<div class="hd-pick">' + (s ? escapeHtml(s.name) : 'No pick yet') + ' · ' + (t.draftLocked ? 'locked' : 'choosing') + (t.draft && t.draft.list && t.draft.list.length ? ' · ' + t.draft.list.length + ' proposal' + (t.draft.list.length > 1 ? 's' : '') : '') + '</div>' +
          '</div>'
        );
      })
      .join('');
  }
  $('btn-next-round').addEventListener('click', () => hostAct('HOST_NEXT_ROUND', {}));
  $('btn-reset').addEventListener('click', () =>
    showConfirm('Reset the room?', 'Teams stay in the room, but every company goes back to its starting budget and all contribution scores are cleared.', 'Reset room', () => hostAct('HOST_RESET_GAME', {}), { neutral: true })
  );

  $('live-table-body').addEventListener('click', (e) => {
    const b = e.target.closest('[data-kick-live]');
    if (b) kickHandler(b.dataset.kickLive, b.dataset.name);
  });

  // ---------- socket events ----------
  function onRoom(ev, fn) {
    socket.on(ev, (p) => {
      if (myRoomCode && p && (p.roomCode == null || p.roomCode === myRoomCode)) fn(p);
    });
  }
  socket.on('connect', () => attachHost()); // first connection and every reconnection
  socket.on('disconnect', () => {
    hostLive = false;
    if (myRoomCode && !hostMoved) setOffline(true, 'Connection lost. Reconnecting…');
  });
  onRoom('HOST_TAKEN', ({ reason }) => {
    hostLive = false;
    hostMoved = true;
    showConfirm('Open in another tab', reason || 'This room is now open in another tab or window.', 'Use it here', () => {
      hostMoved = false;
      attachHost();
    }, { neutral: true });
  });
  onRoom('GAME_RESET', () => location.reload()); // back to a clean lobby
  onRoom('LOBBY_UPDATE', (payload) => {
    renderTeamList(payload);
    applyConfigToInputs(payload.config);
    if (payload.phase === 'lobby') routeScreen('lobby');
  });
  onRoom('ROOM_CLOSED', () => {
    forgetHost();
    setOffline(false);
    showScreen('screen-setup');
  });
  // One render per frame; after a phase event (results, new round) wait for
  // the state that follows it, so an older state can't flip the screen back.
  // The teacher's dashboard redraws at most ~2.5 times a second.
  let hostRenderQueued = false;
  let hostHold = false;
  let hostDrawnAt = 0;
  onRoom('STATE_SYNC', (payload) => {
    const phaseChanged = !lastState || lastState.phase !== payload.phase || lastState.stage !== payload.stage;
    lastState = payload;
    hostHold = false;
    if (hostRenderQueued) return;
    hostRenderQueued = true;
    const wait = phaseChanged ? 0 : Math.max(0, 400 - (Date.now() - hostDrawnAt));
    setTimeout(() => {
      requestAnimationFrame(() => {
        hostRenderQueued = false;
        hostDrawnAt = Date.now();
        if (lastState && !hostHold) renderHostState(lastState);
      });
    }, wait);
  });
  ['ROUND_START', 'ROUND_RESULT', 'GAME_OVER'].forEach((ev) => onRoom(ev, () => (hostHold = true)));
  function renderHostState(payload) {
    if (payload.timeLeft != null && (payload.phase === 'round_active' || payload.phase === 'draft')) updateTimer(payload.timeLeft);
    renderHostStage(payload);
    if (payload.phase === 'draft') renderHostDraft(payload);
    $('btn-pause').disabled = !!payload.paused;
    $('btn-resume').disabled = !payload.paused;
    if (payload.phase !== 'lobby') renderLiveTable(payload);
    routeScreen(payload.phase);
    analyst.update(analystState());
  }
  onRoom('ROUND_STARTING', () => {
    routeScreen('round_active');
    showShockLoading();
  });
  onRoom('ROUND_START', (payload) => {
    routeScreen('round_active');
    if (payload && payload.shock) {
      Sound.shock();
      Juice.shake($('shock-banner'));
    }
  });
  onRoom('STAGE_START', (p) => {
    stageLen = p.seconds || p.timeLeft;
    updateHostStageBar(p.timeLeft);
  });
  onRoom('TIMER_TICK', ({ timeLeft, stage }) => {
    updateTimer(timeLeft);
    if (stage !== 'draft') updateHostStageBar(timeLeft);
    if (lastState) lastState.timeLeft = timeLeft;
  });
  onRoom('ROUND_RESULT', (payload) => {
    renderRoundResults(payload);
    routeScreen('round_results');
  });
  onRoom('PRACTICE_OVER', () => {
    lastHistory = [];
    lastCandles = null;
    lastLockByTeam = {};
  });
  onRoom('GAME_OVER', (payload) => {
    renderGameOver(payload);
    routeScreen('game_over');
  });
  onRoom('CHAT_MESSAGE', routeChatMessage);
  onRoom('CHAT_SYNC', (payload) => {
    $('chat-log').innerHTML = '<div class="chat-empty">Lock-ins, upgrades, investments and messages appear here.</div>';
    (payload.global || []).forEach(routeChatMessage);
  });

  document.addEventListener('click', (e) => {
    const tip = e.target.closest('.info-tip');
    if (tip) {
      e.stopPropagation();
      document.querySelectorAll('.info-tip.show').forEach((o) => o !== tip && o.classList.remove('show'));
      tip.classList.toggle('show');
    } else document.querySelectorAll('.info-tip.show').forEach((o) => o.classList.remove('show'));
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

  function analystState() {
    if (!lastState) return null;
    return Object.assign({}, lastState, { timeLeft: lastTimeLeft });
  }
  const analyst = Analyst.mount({ mode: 'host', getState: analystState });

  injectIcons();
  updateSoundToggleIcon();
  if (wafer) wafer.start();
  tryAutoRejoin();
})();
