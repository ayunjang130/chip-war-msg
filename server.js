// server.js
// MSX (Model Semiconductor Exchange) - real-time multiplayer server.
// Stack: Node.js + Express (static hosting) + Socket.io (real-time sync).
// State is in-memory only, per GDD section 1 ("No external database
// required for live gameplay matches").
//
// Optional env var: ANTHROPIC_API_KEY
//   If set, each round's "market shock" (see decideRoundShock below) is
//   generated live by Claude so the flavor text/events never repeat the
//   same fixed pool. If unset, missing, or the API call fails/times out for
//   any reason, the game falls back to a 14-template procedural generator
//   instead - gameplay never blocks on or breaks from this being absent.

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const engine = require('./engine');
const bots = require('./bots');

const app = express();
const server = http.createServer(app);
// Small messages only (the biggest real one is a 240-character chat line),
// and a dead phone connection is noticed within ~25s instead of ~45s.
// No WebSocket compression: with 32 players it doubled the server's CPU
// (4% vs 9% of a core in tools/load-test.js) and the free hosting plan has
// very little CPU. Sending only what changed keeps the traffic small instead
// (about 25 KB/s per device at the busiest, v14 sent 240 KB/s).
const io = new Server(server, {
  maxHttpBufferSize: 1e5,
  pingInterval: 15000,
  pingTimeout: 10000,
  perMessageDeflate: false
});

// The game engine is shared with the browser (Analyst, option estimates).
app.get('/js/engine.js', (req, res) => res.sendFile(path.join(__dirname, 'engine.js')));
app.use(express.static(path.join(__dirname, 'public')));
// Third-party assets are served from node_modules instead of a CDN, so a
// school network that blocks jsdelivr/Google Fonts still gets charts and type.
app.use('/vendor/chart', express.static(path.join(__dirname, 'node_modules', 'chart.js', 'dist')));
app.use('/vendor/fonts/archivo', express.static(path.join(__dirname, 'node_modules', '@fontsource-variable', 'archivo', 'files')));
app.use('/vendor/fonts/plex', express.static(path.join(__dirname, 'node_modules', '@fontsource', 'ibm-plex-mono', 'files')));
// The official guide site lives in its own folder so it can be deployed on
// its own (Netlify, GitHub Pages, ...). It's also served here at /guide so
// the in-game "Game guide" link works out of the box.
app.use('/guide', express.static(path.join(__dirname, 'official-site')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/broadcast', (req, res) => res.sendFile(path.join(__dirname, 'public', 'broadcast.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const PORT = process.env.PORT || 3000;

// roomCode -> room state object
const rooms = Object.create(null); // keyed by room code; null prototype so "__proto__" etc. are just missing keys
// socket.id -> { roomCode, teamId?, memberId?, role: 'player' | 'host' }
const socketMeta = Object.create(null);

// Test knob only: MSX_TIME_SCALE=0.05 runs a whole match 20x faster (used
// by the automated match tests). Leave unset in class.
const TIME_SCALE = Math.max(0.01, Math.min(1, Number(process.env.MSX_TIME_SCALE) || 1));
function ms(x) {
  return Math.max(1, Math.round(x * TIME_SCALE));
}
const FINAL_RESULTS_MS = ms(9000); // last round: settlement on screen this long, then final standings
const NEXT_ROUND_DELAY_MS = ms(20000); // auto-advance this long after results, host can skip it

// ---- Room lifecycle helpers ------------------------------------------------
// A room that was closed (host closed it, or the idle sweep removed it) must
// never act again: every delayed callback checks this first. Before v14.1 a
// timer could restart a round in a deleted room, which then kept ticking and
// sending its events to anyone still subscribed.
function roomAlive(room) {
  return !!room && !room.closed && rooms[room.code] === room;
}
function logError(where, err) {
  console.error('[msx] ' + where + ':', err && err.stack ? err.stack : err);
}
function later(room, fn, delay) {
  return setTimeout(() => {
    if (!roomAlive(room)) return;
    try {
      fn();
    } catch (err) {
      logError('timer in room ' + room.code, err);
    }
  }, delay);
}
function roomInterval(room, fn, every) {
  const handle = setInterval(() => {
    if (!roomAlive(room)) return clearInterval(handle);
    try {
      fn();
    } catch (err) {
      logError('tick in room ' + room.code, err);
    }
  }, every);
  return handle;
}
// Every room event carries its room code, so a page that has moved on to
// another room can tell a stale event apart and ignore it.
function tagged(room, payload) {
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? Object.assign({ roomCode: room.code }, payload) : payload;
}
// Phase changes go out with a fresh state right behind them (not batched).
const URGENT_EVENTS = new Set(['ROUND_START', 'STAGE_START', 'STAGE_REVEAL', 'ROUND_RESULT', 'GAME_OVER', 'DRAFT_START', 'DRAFT_REVEAL', 'MARKET_SEALED', 'GAME_RESET']);
function emitRoom(room, ev, payload) {
  io.to(room.code).emit(ev, tagged(room, payload));
  if (URGENT_EVENTS.has(ev)) room.urgentState = true;
}
function emitTo(target, room, ev, payload) {
  if (target) io.to(target).emit(ev, tagged(room, payload));
}

function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function genRoomCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L, easy to read aloud
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms[code] ? genRoomCode() : code;
}

// ---- Team membership (up to MAX_MEMBERS_PER_TEAM real people sharing one
// company's game state) ------------------------------------------------
function addMember(team, socketId, memberName) {
  const memberId = genId('member');
  let cleanName = String(memberName || '').replace(/\s+/g, ' ').trim().slice(0, 24) || `Member ${team.members.length + 1}`;
  // Two teammates can't share a display name - contribution tracking is
  // shown by name, so "Alex" and "Alex" would be unreadable.
  const taken = new Set(team.members.map((m) => m.memberName.toLowerCase()));
  const base = cleanName;
  let n = 1;
  while (taken.has(cleanName.toLowerCase())) {
    n += 1;
    cleanName = `${base} ${n}`;
  }
  // pid: a public handle for this seat (memberId stays secret: it lets a
  // browser reclaim the seat after a refresh).
  const pid = crypto.randomBytes(4).toString('hex');
  team.members.push({ memberId, pid, socketId, memberName: cleanName, connected: true, joinedAt: Date.now(), stats: newContributionStats(), log: [], roundChatPts: 0 });
  // The creator is the captain; the next person to join is the investor
  // (the captain can hand that job to someone else).
  if (!team.captainId) team.captainId = memberId;
  else if (!team.investorId) team.investorId = memberId;
  return memberId;
}

// ---- Contribution tracking ------------------------------------------------
// Every game-affecting action is attributed to the specific person who did
// it, so a 4-person team can see (and a teacher can grade) who actually
// drove each decision. Points are only awarded for DISCRETE decisions
// (buying an upgrade, pressing Lock In, being the one whose price/quantity
// was final) plus small, per-round-capped credit for activity (editing,
// chatting) - so spamming the price box or the chat can't farm points.
const CONTRIB_POINTS = Object.freeze({
  proposalAdopted: 3, // the team went with your proposal
  confirm: 1, // captain: made a phase final
  stake: 3, // investor: bought a stake in another company
  teamMsg: 0.5,
  globalMsg: 1,
  chatCapPerRound: 3
});
function newContributionStats() {
  return { proposals: 0, adopted: 0, confirms: 0, stakes: 0, stakeSpent: 0, teamMsgs: 0, globalMsgs: 0, chatPoints: 0 };
}
function contributionBreakdown(stats) {
  const s = { ...newContributionStats(), ...(stats || {}) };
  const r = (x) => Math.round(x * 10) / 10;
  const ideas = s.adopted * CONTRIB_POINTS.proposalAdopted;
  const decisions = s.confirms * CONTRIB_POINTS.confirm;
  const investing = s.stakes * CONTRIB_POINTS.stake;
  const talk = s.chatPoints;
  return {
    total: r(ideas + decisions + investing + talk),
    ideas: r(ideas),
    decisions: r(decisions),
    investing: r(investing),
    communication: r(talk),
    // older screens read these names
    pricing: r(ideas),
    investment: r(investing),
    execution: r(decisions)
  };
}
function logContribution(room, member, type, text) {
  if (!member) return;
  member.log = member.log || [];
  member.log.push({ round: room.round, type, text, at: Date.now() });
  if (member.log.length > 60) member.log.shift();
}
// Shape sent to clients: stats + breakdown + share-of-team percent. Only
// ever sent to the member's own team, the host, and (at game over) everyone.
function memberContribution(team, member) {
  const mine = contributionBreakdown(member.stats);
  const teamTotal = team.members.reduce((s, m) => s + contributionBreakdown(m.stats).total, 0);
  return {
    ...mine,
    share: teamTotal > 0 ? Math.round((mine.total / teamTotal) * 100) : 0,
    stats: { ...newContributionStats(), ...member.stats, stakeSpent: Math.round(member.stats.stakeSpent || 0) },
    recent: (member.log || []).slice(-10)
  };
}
function contributionSnapshot(team) {
  return team.members.map((m) => ({ memberName: m.memberName, connected: m.connected, ...memberContribution(team, m) }));
}
function findMember(team, memberId) {
  return team.members.find((m) => m.memberId === memberId);
}
function findMemberBySocket(team, socketId) {
  return team.members.find((m) => m.socketId === socketId);
}
function teamIsConnected(team) {
  return team.members.some((m) => m.connected);
}

// ---- Team positions (v14) ---------------------------------------------------
// Captain: the member who created the team. Only the captain makes a phase
// final (upgrades, production, price, strategy card); everyone else
// proposes. If the captain is offline, the earliest connected member acts
// as captain, so a team is never stuck.
// Investor: one other member (by default the second to join; the captain
// can hand the job to someone else). From round 2 the investor may buy
// stakes in companies that are ahead. Only when investing is on for the
// match (every human company has at least two players).
// Everyone else: advisor - proposes options and talks in the team chat.
function actingCaptain(team) {
  if (!team || !team.members || !team.members.length) return null;
  const c = findMember(team, team.captainId);
  if (c && c.connected) return c;
  return team.members.find((m) => m.connected) || c || team.members[0];
}
function isCaptain(team, member) {
  const c = actingCaptain(team);
  return !!c && !!member && c.memberId === member.memberId;
}
function actingInvestor(team) {
  if (!team || !team.members || !team.members.length) return null;
  const cap = actingCaptain(team);
  const inv = findMember(team, team.investorId);
  if (inv && inv.connected && (!cap || inv.memberId !== cap.memberId)) return inv;
  const other = team.members.find((m) => m.connected && (!cap || m.memberId !== cap.memberId));
  return other || cap; // a lone member does both jobs
}
function isInvestor(team, member) {
  const i = actingInvestor(team);
  return !!i && !!member && i.memberId === member.memberId;
}
function positionOf(team, member) {
  if (!team || team.isBot || !member) return null;
  if (member.memberId === team.captainId) return 'captain';
  if (member.memberId === team.investorId) return 'investor';
  return 'advisor';
}
const POSITION_NAME = { captain: 'Captain', investor: 'Investor', advisor: 'Advisor' };
// Kept for the chat code: the "leader" is the acting captain.
function getTeamLeader(team) {
  return actingCaptain(team);
}
function isTeamLeader(team, memberId) {
  const c = actingCaptain(team);
  return !!c && !!memberId && c.memberId === memberId;
}
// After someone leaves: keep a valid captain and investor.
function fixPositions(team) {
  if (!team || team.isBot) return;
  if (!team.members.length) {
    team.captainId = null;
    team.investorId = null;
    return;
  }
  if (!findMember(team, team.captainId)) team.captainId = team.members[0].memberId;
  if (!findMember(team, team.investorId) || team.investorId === team.captainId) {
    const other = team.members.find((m) => m.memberId !== team.captainId);
    team.investorId = other ? other.memberId : null;
  }
}
// Investing is on for a match only if every human company has 2+ players.
function investingWouldBeOn(room) {
  const humans = Object.values(room.teams).filter((t) => !t.isBot);
  return humans.length > 0 && humans.every((t) => t.members.length >= 2) && Object.keys(room.teams).length >= 2;
}

// ---- Sealed final window ---------------------------------------------------
// For the last N seconds of a round every player sees rival figures frozen
// as they were when the window opened. Enforced here, on the server, so a
// modified client can't peek. The host still sees everything.
function sealedSecondsFor() {
  return engine.CONFIG.SEALED_SECONDS;
}
function isSealed(room) {
  return room.phase === 'round_active' && !!room.sealed;
}
function sealMarket(room) {
  const snap = { demandPerTeam: liveDemandPerTeam(room), teams: {} };
  Object.values(room.teams).forEach((t) => {
    snap.teams[t.teamId] = {
      pub: publicTeam(t, null, false, room, { includeValue: true }),
      raw: {
        teamId: t.teamId,
        price: t.price,
        quantity: offeredNow(room, t),
        inventory: sellableUnits(room, t),
        extraProduction: 0,
        techLevel: t.techLevel,
        capacityLevel: t.capacityLevel
      }
    };
  });
  snap.kind = 'pricing';
  room.sealed = snap;
  emitRoom(room, 'MARKET_SEALED', { seconds: room.timeLeft });
  postGlobalMessage(room, { name: 'MARKET', text: `Sealed bidding: rival figures are hidden for the final ${room.timeLeft} seconds.`, kind: 'system', actionType: 'sealed' });
}
// What a team looks like to a given viewer right now (sealed-aware).
function viewOf(room, t, viewerTeamId) {
  if (!isSealed(room) || t.teamId === viewerTeamId || !room.sealed.teams[t.teamId]) return t;
  return { ...t, ...room.sealed.teams[t.teamId].raw };
}

function createTeamState(teamId, teamName, startingCapital, isBot = false, botStrategy = null) {
  return {
    teamId,
    teamName,
    members: [], // {memberId, socketId, memberName, connected} - up to MAX_MEMBERS_PER_TEAM
    isBot,
    botStrategy,
    chatLog: [], // this team's PRIVATE channel - never broadcast outside its own members
    capital: startingCapital,
    inventory: engine.CONFIG.INITIAL_INVENTORY, // = total of lots (kept in sync)
    lots: [], // unsold chips by the Tech they were made at (engine.addLot)
    sell: null, // this round's offer per batch: null = everything
    holderSince: {}, // holderId -> round of their latest stake purchase
    techLevel: engine.CONFIG.INITIAL_TECH,
    capacityLevel: engine.CONFIG.INITIAL_CAPACITY,
    price: 50,
    quantity: 0,
    locked: false,
    lockOrder: 0,
    lockBonus: 0, // percent: Apple counts an early lock-in's deal this much better
    captainId: null, // memberId of the captain (team creator)
    investorId: null, // memberId of the investor
    lastRoundPrice: 50,
    // ---- v14 economy ----
    shareholders: {}, // teamId -> shares this company issued to that team
    lastProfit: 0, // last round: revenue - production cost (public)
    lastSold: 0,
    lastMade: 0,
    interestThisRound: 0,
    stakesThisRound: 0, // invested in other companies this round
    proposals: {}, // memberId -> { choice, value, at, memberName } (this phase)
    pick: null, // the captain's current choice for this phase
    draftProposals: {},
    draftPick: null,
    profitHistory: [],
    // levels at the start of the round (for the upgrade reveal)
    roundStartTechLevel: 0,
    roundStartCapacityLevel: 0,
    // ---- production & cost (v3) ----
    upgradeBook: 0, // total paid for upgrades still owned; 50% counts toward Company Value
    producedThisRound: 0, // chips made this round (0 until the Produce phase ends)
    forcedCostThisRound: 0,
    extraProduction: 0, // extra units planned this round, made (with the automatic 50) when Produce ends
    totals: { revenue: 0, productionCost: 0, upgradeSpend: 0, unitsMade: 0, unitsSold: 0, interest: 0, staked: 0 }
  };
}

// ---- Seats ------------------------------------------------------------------
// A seat belongs to one page at a time. Rules (v14.1):
//  - joining, hosting or watching anything first detaches this page from
//    whatever it was attached to, so it stops hearing that room;
//  - reopening a seat elsewhere (second tab, other device) moves it there
//    and tells the old page (SEAT_TAKEN) instead of leaving it half-working;
//  - a page that drops offline keeps its seat (refresh/Wi-Fi blip). In the
//    lobby an empty seat is released after a while, or at once if someone
//    needs the place, so abandoned tabs can't fill a team or the room.
const LOBBY_SEAT_GRACE_MS = 90 * 1000;
const EVICT_AFTER_MS = 15 * 1000;
function releaseSeat(room, team, memberId) {
  team.members = team.members.filter((m) => m.memberId !== memberId);
  fixPositions(team);
  if (!team.members.length && room.phase === 'lobby' && !team.isBot && room.teams[team.teamId] === team) {
    delete room.teams[team.teamId];
    if (room.valueCandles) delete room.valueCandles[team.teamId];
  }
}
function markOffline(room, team, m) {
  m.connected = false;
  m.socketId = null;
  m.offlineSince = Date.now();
  if (room.phase !== 'lobby') return;
  later(room, () => {
    if (room.phase !== 'lobby' || room.teams[team.teamId] !== team) return;
    const cur = findMember(team, m.memberId);
    if (!cur || cur.connected || Date.now() - (cur.offlineSince || 0) < LOBBY_SEAT_GRACE_MS - 50) return;
    releaseSeat(room, team, cur.memberId);
    broadcastLobby(room);
    broadcastState(room);
  }, LOBBY_SEAT_GRACE_MS);
}
// Lobby only: free one seat that has been empty a while, if that makes room.
function evictStaleSeat(room, team) {
  if (room.phase !== 'lobby') return false;
  const now = Date.now();
  const stale = team.members.filter((m) => !m.connected && now - (m.offlineSince || 0) >= EVICT_AFTER_MS).sort((a, b) => a.offlineSince - b.offlineSince)[0];
  if (!stale) return false;
  releaseSeat(room, team, stale.memberId);
  return true;
}
function evictStaleTeam(room) {
  if (room.phase !== 'lobby') return false;
  const now = Date.now();
  const stale = Object.values(room.teams)
    .filter((t) => !t.isBot && t.members.every((m) => !m.connected && now - (m.offlineSince || 0) >= EVICT_AFTER_MS))
    .sort((a, b) => Math.max(...a.members.map((m) => m.offlineSince || 0), 0) - Math.max(...b.members.map((m) => m.offlineSince || 0), 0))[0];
  if (!stale) return false;
  delete room.teams[stale.teamId];
  if (room.valueCandles) delete room.valueCandles[stale.teamId];
  return true;
}
// Detach a page that is moving on (or gone) from whatever it was attached to.
// release: give the seat up for good (leaving, or switching teams).
function detachSocket(socket, opts) {
  const meta = socketMeta[socket.id];
  if (!meta) return;
  delete socketMeta[socket.id];
  socket.leave(meta.roomCode);
  const room = rooms[meta.roomCode];
  if (!roomAlive(room)) return;
  if (meta.role === 'player') {
    const team = room.teams[meta.teamId];
    const m = team && findMember(team, meta.memberId);
    if (m && m.socketId === socket.id) {
      if (opts && opts.release) releaseSeat(room, team, m.memberId);
      else markOffline(room, team, m);
      broadcastLobby(room);
      broadcastState(room);
      maybeAdvance(room);
    }
  } else if (meta.role === 'host') {
    if (room.hostSocketId === socket.id) room.hostSocketId = null;
  } else if (meta.role === 'spectator') {
    if (room.spectatorSocketIds) room.spectatorSocketIds.delete(socket.id);
  }
}
// Push another page out of a room (its seat moved, it was kicked...).
function evictSocket(socketId, room, ev, payload) {
  delete socketMeta[socketId];
  const s = io.sockets.sockets.get(socketId);
  if (!s) return;
  s.leave(room.code);
  if (ev) s.emit(ev, tagged(room, payload || {}));
}
function closeRoom(room, reason) {
  if (!room || room.closed) return;
  if (reason) io.to(room.code).emit('ROOM_CLOSED', tagged(room, { reason }));
  room.closed = true;
  if (room.timerHandle) clearInterval(room.timerHandle);
  if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);
  if (room.stateTimer) clearTimeout(room.stateTimer);
  io.in(room.code).socketsLeave(room.code);
  Object.keys(socketMeta).forEach((sid) => {
    if (socketMeta[sid].roomCode === room.code) delete socketMeta[sid];
  });
  if (rooms[room.code] === room) delete rooms[room.code];
}

function createRoom(hostSocketId) {
  const code = genRoomCode();
  rooms[code] = {
    code,
    hostKey: crypto.randomBytes(12).toString('hex'),
    hostSocketId,
    teams: Object.create(null),
    round: 0,
    phase: 'lobby', // lobby | round_active | round_results | game_over
    timeLeft: 0,
    paused: false,
    timerHandle: null,
    nextRoundHandle: null,
    marketPrice: 0,
    globalChatLog: [], // the All-Teams channel: every leader (+ HOST) can post, everyone can read
    history: [],
    lockCounter: 0,
    lastActivityAt: Date.now(),
    activeShock: null,
    shockHistory: [],
    lastResultsPayload: null,
    finalPayload: null,
    // Company-value candles for the broadcast screen: teamId -> [{round, o,
    // h, l, c, sold, revenue}]. round 0 is the "IPO" (starting budget).
    valueCandles: {},
    // Read-only "broadcast" viewers (the classroom-projector screen) - never
    // tied to a team, never see anyone's capital. See SPECTATE_ROOM below.
    spectatorSocketIds: new Set(),
    investingEnabled: false, // decided when the match starts (see investingWouldBeOn)
    config: {
      // Host-adjustable:
      maxTeams: 8,
      lockBonus: true, // the first three to lock in get a 3% / 2% / 1% better deal
      strategyDraft: true, // pick a company strategy card before round 1
      practiceRound: false, // a guided practice round first (it does not count)
      // Fixed (the economy and the bots are tuned for these values):
      demandPerTeam: engine.CONFIG.DEMAND_PER_TEAM,
      startingCapital: engine.CONFIG.INITIAL_CAPITAL,
      appleMaxPrice: engine.CONFIG.APPLE_MAX_PRICE,
      inflationRatePerRound: 0,
      marketVolatility: 1
    }
  };
  return rooms[code];
}

// ---- Hidden-information rules ------------------------------------------------
// Public: price, quantity, levels, chips, company value and team worth (it
// is a stock market: investors need them), who owns what. Private to the
// team and the host: cash, the team's proposals, contribution details.
function round1(x) {
  return Math.round(x * 10) / 10;
}
// Company values and team worths for the whole room, computed once.
function valuation(room) {
  const all = Object.values(room.teams);
  const full = engine.solveValues(all);
  const worth = {};
  all.forEach((t) => {
    const v = full[t.teamId];
    worth[t.teamId] = v - Math.max(0, v) * engine.outsideFraction(t);
  });
  return { all, full, worth };
}
function publicMembers(team, withContribution) {
  return team.members.map((m) => {
    const base = {
      pid: m.pid,
      memberName: m.memberName,
      connected: m.connected,
      position: positionOf(team, m),
      isCaptain: m.memberId === team.captainId,
      isInvestor: m.memberId === team.investorId
    };
    return withContribution ? { ...base, contribution: memberContribution(team, m) } : base;
  });
}
// Another company's crew as everyone else sees it: names and who's online.
function slimMembers(team) {
  return team.members.map((m) => ({ memberName: m.memberName, connected: m.connected, position: positionOf(team, m) }));
}
function publicProposals(room, team) {
  const props = team.proposals || {};
  const pick = team.pick || null;
  const lead = voteLeader(props);
  const effective = pick ? { choice: pick.choice, value: pick.value, source: 'captain' } : lead ? { choice: lead.choice, value: lead.value, source: 'team', count: lead.count } : null;
  return {
    list: Object.values(props)
      .sort((a, b) => a.at - b.at)
      .map((x) => ({ memberName: x.memberName, choice: x.choice, value: x.value })),
    pick: pick ? { choice: pick.choice, value: pick.value, by: pick.memberName } : null,
    effective
  };
}
function publicDraft(team) {
  const props = team.draftProposals || {};
  return {
    list: Object.values(props)
      .sort((a, b) => a.at - b.at)
      .map((x) => ({ memberName: x.memberName, choice: x.choice })),
    pick: team.draftPick || null
  };
}
function publicTeam(team, viewerTeamId, isPrivileged, room, opts) {
  opts = opts || {};
  const isOwn = team.teamId === viewerTeamId;
  // A board seat (10%+ of this company) shows its plans as they are made:
  // live figures in the hidden Invest/Produce phases, plus its cash, chips
  // and current pick. The sealed end of Pricing stays sealed for everyone.
  const seat = !!(room && viewerTeamId && !isOwn && engine.hasBoardSeat(team, viewerTeamId));
  // Sealed window / hidden phase: rivals (and the projector) get the frozen
  // snapshot, with only lock status and connection kept live.
  if (room && isSealed(room) && !isOwn && !isPrivileged && room.sealed.teams[team.teamId] && !(seat && room.sealed.kind !== 'pricing')) {
    const snap = room.sealed.teams[team.teamId].pub;
    return {
      ...snap,
      connected: teamIsConnected(team),
      members: slimMembers(team),
      locked: team.locked,
      lockBonus: team.lockBonus || 0,
      ready: !!team.ready,
      sealed: true
    };
  }
  const val = opts.val || (room ? valuation(room) : null);
  const all = val ? val.all : [team];
  const fullValue = val ? val.full[team.teamId] : engine.calcCompanyValue(team);
  const worth = val ? val.worth[team.teamId] : fullValue;
  const showPrivate = isPrivileged || isOwn;
  const capt = actingCaptain(team);
  const inv = actingInvestor(team);
  const holders = Object.keys(team.shareholders || {})
    .filter((id) => (team.shareholders[id] || 0) > 0)
    .map((id) => ({ teamId: id, teamName: room && room.teams[id] ? room.teams[id].teamName : 'Former company', pct: round1(engine.holderFraction(team, id) * 100) }));
  const stakes = all
    .filter((t) => t.teamId !== team.teamId && engine.holderFraction(t, team.teamId) > 0)
    .map((t) => ({
      teamId: t.teamId,
      teamName: t.teamName,
      pct: round1(engine.holderFraction(t, team.teamId) * 100),
      value: Math.round(Math.max(0, val ? val.full[t.teamId] : engine.calcCompanyValue(t)) * engine.holderFraction(t, team.teamId))
    }));
  const quote = room ? extraProductionQuote(room, team) : { cost: 0, overtime: 0 };
  const params = room ? roomParams(room) : engine.marketParams(null);
  const plan = showPrivate ? engine.sellPlan(team, team.sell) : null;
  return {
    teamId: team.teamId,
    teamName: team.teamName,
    connected: teamIsConnected(team),
    isBot: team.isBot,
    memberCount: team.members.length,
    maxMembers: engine.CONFIG.MAX_MEMBERS_PER_TEAM,
    members: showPrivate ? publicMembers(team, true) : slimMembers(team),
    captainName: capt && !team.isBot ? capt.memberName : null,
    investorName: inv && !team.isBot && room && room.investingEnabled ? inv.memberName : null,
    lockBonus: team.lockBonus || 0,
    sealed: false,
    ready: !!team.ready,
    draftLocked: !!team.draftLocked,
    proposals: showPrivate && room && room.phase === 'round_active' ? publicProposals(room, team) : null,
    draft: showPrivate && room && room.phase === 'draft' ? publicDraft(team) : null,
    strategy: isOwn || isPrivileged || (room && room.draftRevealed) ? team.strategy || null : null,
    strategyBy: isOwn || isPrivileged ? team.strategyBy || null : null,
    companyValue: Math.round(fullValue),
    worth: Math.round(worth),
    outsidePct: round1(engine.outsideFraction(team) * 100),
    holders,
    stakes,
    lastProfit: Math.round(team.lastProfit || 0),
    lastSold: team.lastSold || 0,
    lastMade: team.lastMade || 0,
    price: team.price,
    quantity: room ? offeredNow(room, team) : team.quantity,
    priceCeiling: engine.calcPriceCeiling(team.techLevel, params),
    techLevel: team.techLevel,
    capacityLevel: team.capacityLevel,
    inventory: team.inventory,
    locked: team.locked,
    nextTechCost: team.techLevel < engine.CONFIG.TECH_MAX ? roomUpgradeCost(room, 'tech', team.techLevel) : null,
    nextCapacityCost: team.capacityLevel < engine.CONFIG.CAPACITY_MAX ? roomUpgradeCost(room, 'capacity', team.capacityLevel) : null,
    unitCost: roomUnitCost(room, team),
    salvageValue: engine.calcSalvageValue(team.techLevel, team.capacityLevel),
    standardCapacity: roomStandardCapacity(room, team),
    maxProduction: roomMaxProduction(room, team),
    producedThisRound: team.producedThisRound || 0,
    forcedCostThisRound: Math.round(team.forcedCostThisRound || 0),
    extraProduction: team.extraProduction || 0,
    maxExtraProduction: maxExtraProduction(room, team),
    extraProductionCost: Math.round(quote.cost),
    extraOvertimeUnits: quote.overtime,
    sellable: sellableUnits(room, team),
    madeThisRound: madeThisRound(team),
    // Your own batches (what you hold, by the Tech it was made at), what each
    // goes for at your current price, and how many are on offer.
    lots: showPrivate
      ? (team.lots || []).map((l, i) => ({
          tech: l.tech,
          units: l.units,
          salvage: Math.round(l.salvage * 100) / 100,
          cost: Math.round(l.cost * 100) / 100,
          first: l.first,
          last: l.last,
          price: engine.batchPrice(team.price, team.techLevel, l.tech, params),
          offered: plan[i] ? plan[i].units : l.units
        }))
      : null,
    sell: showPrivate ? team.sell : null,
    run: showPrivate && room && room.phase === 'round_active' && !madeThisRound(team) ? (() => { const q = runQuote(room, team); return { units: q.units, extra: q.extra, cost: Math.round(q.cost), overtime: q.overtime, tech: q.tech }; })() : null,
    inventoryValue: showPrivate ? Math.round(engine.inventoryValue(team)) : null,
    boardSeat: seat,
    insider: seat
      ? {
          capital: Math.round(team.capital),
          chips: (team.lots || []).map((l) => ({ tech: l.tech, units: l.units })),
          plannedExtra: madeThisRound(team) ? null : Math.min(team.extraProduction || 0, maxExtraProduction(room, team)),
          pick: room.phase === 'round_active' && team.pick ? choiceLabel(room.stage, team.pick, team, room) : null,
          stage: room.stage,
          lastProfit: Math.round(team.lastProfit || 0)
        }
      : null,
    capital: showPrivate ? Math.round(team.capital) : null,
    upgradeBook: showPrivate ? Math.round(team.upgradeBook || 0) : null,
    interestThisRound: showPrivate ? Math.round(team.interestThisRound || 0) : null,
    stakesThisRound: showPrivate ? Math.round(team.stakesThisRound || 0) : null,
    creditLeft: showPrivate ? Math.round(team.capital + engine.CONFIG.CREDIT_LIMIT) : null
  };
}

// The stake "market" as one team sees it: which companies it may buy into
// (only those ahead of it), the price, and the most it may put in now.
function stakeMarketFor(room, team, val) {
  // Only while the stake window is open: the table is for the investor's
  // decision, and outside the window nobody can buy anyway.
  if (!room.investingEnabled || team.isBot || !stakeWindowOpen(room)) return null;
  const all = val.all;
  const open = true;
  const myWorth = val.worth[team.teamId];
  const budget = Math.max(0, Math.min(team.capital, engine.CONFIG.STAKE.MAX_PER_ROUND - (team.stakesThisRound || 0)));
  const MARKET = engine.CONFIG.STAKE.MARKET_HOLDER;
  // Stakes this company holds: what selling all of each would pay now.
  const holdings = all
    .filter((t) => t.teamId !== team.teamId && ((t.shareholders || {})[team.teamId] || 0) > 0)
    .map((t) => {
      const q = engine.stakeSaleQuote(t, team.teamId, t.shareholders[team.teamId], all, val.full);
      return {
        teamId: t.teamId,
        teamName: t.teamName,
        pct: round1(q.fraction * 100),
        value: Math.round(q.value),
        payout: q.payout,
        boardSeat: engine.hasBoardSeat(t, team.teamId),
        lockedThisRound: (t.holderSince || {})[team.teamId] === room.round
      };
    });
  // Outside owners of this company: what buying each out would cost now.
  const buybacks = Object.keys(team.shareholders || {})
    .filter((id) => (team.shareholders[id] || 0) > 0)
    .map((id) => {
      const q = engine.buybackQuote(team, id, team.shareholders[id], all, val.full);
      return {
        holderId: id,
        holderName: id === MARKET ? 'Outside investors' : room.teams[id] ? room.teams[id].teamName : 'Former company',
        pct: round1(q.fraction * 100),
        value: Math.round(q.value),
        cost: q.cost,
        boardSeat: engine.hasBoardSeat(team, id),
        lockedThisRound: id !== MARKET && (team.holderSince || {})[id] === room.round
      };
    });
  return {
    open,
    budget: Math.floor(budget),
    cash: Math.floor(Math.max(0, team.capital)),
    investedThisRound: Math.round(team.stakesThisRound || 0),
    exitFee: engine.CONFIG.STAKE.EXIT_FEE,
    buybackAt: 'share price', // buy-backs pay today's share price (engine.buybackQuote)
    boardSeatPct: engine.CONFIG.STAKE.BOARD_SEAT * 100,
    holdings,
    buybacks,
    targets: all
      .filter((t) => t.teamId !== team.teamId)
      .map((t) => {
        const ahead = val.worth[t.teamId] > myWorth;
        const valuationNow = engine.stakeValuation(t, all, val.full);
        const maxCap = engine.maxStakeAmount(t, team.teamId, all, val.full);
        return {
          teamId: t.teamId,
          teamName: t.teamName,
          ahead,
          worth: Math.round(val.worth[t.teamId]),
          companyValue: Math.round(val.full[t.teamId]),
          lastProfit: Math.round(t.lastProfit || 0),
          valuation: Math.round(valuationNow),
          // what $1,000 buys right now, in percent of the company
          pctPer1000: round1((1000 / (valuationNow + 1000)) * 100),
          myPct: round1(engine.holderFraction(t, team.teamId) * 100),
          outsidePct: round1(engine.outsideFraction(t) * 100),
          maxAmount: Math.max(0, Math.floor(Math.min(maxCap, budget))),
          capped: maxCap < engine.CONFIG.STAKE.MIN_AMOUNT
        };
      })
  };
}
function stakeWindowOpen(room) {
  return !!room.investingEnabled && room.phase === 'round_active' && (room.practice || room.round >= engine.CONFIG.STAKE.FIRST_ROUND) && (room.stage === 'briefing' || room.stage === 'invest');
}

// Every change asks for a broadcast; they are batched so a room sends at most
// one state every STATE_GAP_MS. A burst of 30 taps becomes one message per
// device instead of 30 (which is what made screens stutter with a full class).
const STATE_GAP_MS = TIME_SCALE < 0.1 ? 25 : 250;
function broadcastState(room, urgent) {
  if (!roomAlive(room)) return;
  room.lastActivityAt = Date.now();
  room.stateDirty = true;
  if (urgent || room.urgentState) return flushState(room);
  if (room.stateTimer) return;
  const wait = Math.max(0, (room.lastStateAt || 0) + STATE_GAP_MS - Date.now());
  room.stateTimer = setTimeout(() => {
    room.stateTimer = null;
    if (roomAlive(room)) flushState(room);
  }, wait);
}
function broadcastLobby(room) {
  if (!roomAlive(room)) return;
  room.lobbyDirty = true;
  broadcastState(room);
}
function flushState(room) {
  if (room.stateTimer) {
    clearTimeout(room.stateTimer);
    room.stateTimer = null;
  }
  room.urgentState = false;
  room.lastStateAt = Date.now();
  const lobby = room.lobbyDirty;
  const state = room.stateDirty;
  room.lobbyDirty = false;
  room.stateDirty = false;
  try {
    if (lobby) sendLobby(room);
    if (state) sendState(room);
  } catch (err) {
    logError('state broadcast in room ' + room.code, err);
  }
}
// What each team's pages already have, row by row (see sendState).
function sentCacheFor(room, teamId) {
  room.sentCache = room.sentCache || Object.create(null);
  return room.sentCache[teamId] || (room.sentCache[teamId] = { primed: false, rows: Object.create(null) });
}
function resendFull(room, teamId) {
  if (room.sentCache) {
    if (teamId) delete room.sentCache[teamId];
    else room.sentCache = Object.create(null);
  }
}
function sendState(room) {
  const teamList = Object.values(room.teams);
  const baseDemandPerTeam = roomDemandPerTeam(room); // config x shock
  const effectiveDemandPerTeam = liveDemandPerTeam(room); // ... x Apple's reaction to current prices
  const totalDemand = Math.round(effectiveDemandPerTeam * teamList.length);
  const params = roomParams(room);
  const maxPrice = engine.calcPriceCeiling(0, params);
  const val = valuation(room);
  const previewTeams = teamList.map((t) => ({ ...t, inventory: sellableUnits(room, t), extraProduction: 0, quantity: offeredNow(room, t) }));
  const preview =
    room.phase === 'round_active'
      ? engine.computeLivePreview({ teams: previewTeams, params, demandPerTeam: baseDemandPerTeam })
      : {};
  const stageSecondsAll = engine.CONFIG.STAGE_SECONDS;
  const totalRoundSeconds = Object.values(stageSecondsAll).reduce((a, b) => a + b, 0);

  const sealedNow = isSealed(room);
  teamList.forEach((team) => {
    const connectedMembers = team.members.filter((m) => m.socketId && m.connected);
    if (connectedMembers.length === 0) return;
    // During the sealed window each team's preview uses rivals' frozen
    // figures, so the rank preview can't leak their late changes.
    let myPreview = preview[team.teamId] || null;
    if (sealedNow) {
      const viewTeams = previewTeams.map((t) => viewOf(room, t, team.teamId));
      myPreview = engine.computeLivePreview({ teams: viewTeams, params, demandPerTeam: baseDemandPerTeam })[team.teamId] || null;
    }
    const shownDemand = sealedNow ? room.sealed.demandPerTeam : effectiveDemandPerTeam;
    // Who is who on this team, by public seat id: each device picks its own
    // entry, so the whole team shares one encoded message.
    const you = {};
    connectedMembers.forEach((m) => {
      const cap = isCaptain(team, m);
      you[m.pid] = { captain: cap, investor: !!room.investingEnabled && isInvestor(team, m), position: positionOf(team, m) };
    });
    const payload = {
      roomCode: room.code,
      you,
      round: room.round,
      totalRounds: engine.CONFIG.ROUNDS,
      phase: room.phase,
      timeLeft: room.timeLeft,
      paused: room.paused,
      marketPrice: room.marketPrice,
      maxPrice: teamCeiling(room, team), // Apple's ceiling for this team's chips
      maxDeal: params.maxDeal,
      practice: !!room.practice,
      practiceDone: !!room.practiceDone,
      demandPerTeam: shownDemand,
      baseDemandPerTeam,
      totalDemand: Math.round(shownDemand * teamList.length),
      roundTimerSeconds: totalRoundSeconds,
      stageSeconds: stageSecondsAll,
      sealed: sealedNow,
      sealedKind: sealedNow ? room.sealed.kind || 'pricing' : null,
      sealedSeconds: sealedSecondsFor(room),
      stage: room.stage || null,
      stageLength: room.stageLength || null,
      lastCall: !!room.lastCall,
      draftRevealed: !!room.draftRevealed,
      strategies: STRATEGIES,
      lockBonusOn: room.config.lockBonus !== false,
      lockBonusTable: engine.CONFIG.LOCK_ORDER_BONUS,
      // This round's market parameters after the news. Not secret: the
      // in-browser Analyst runs the same purchase the server will run.
      params,
      shock: publicShock(room.activeShock, false),
      preview: myPreview,
      investing: {
        enabled: !!room.investingEnabled,
        open: stakeWindowOpen(room),
        firstRound: engine.CONFIG.STAKE.FIRST_ROUND,
        maxPerRound: engine.CONFIG.STAKE.MAX_PER_ROUND,
        maxPerHolderPct: engine.CONFIG.STAKE.MAX_PER_HOLDER * 100,
        maxOutsidePct: engine.CONFIG.STAKE.MAX_OUTSIDE * 100
      },
      stakeMarket: stakeMarketFor(room, team, val),
      captainName: (actingCaptain(team) || {}).memberName || null,
      investorName: room.investingEnabled ? (actingInvestor(team) || {}).memberName || null : null
    };
    // Only the company rows that changed since this team's last message go
    // out (`order` lists every company, so pages keep the rest). A page that
    // (re)joins makes its team's next message a full one.
    const entries = teamList.map((t) => publicTeam(t, team.teamId, false, room, { val }));
    const cache = sentCacheFor(room, team.teamId);
    const full = !cache.primed;
    const changed = [];
    entries.forEach((e) => {
      const json = JSON.stringify(e);
      if (full || cache.rows[e.teamId] !== json) {
        cache.rows[e.teamId] = json;
        changed.push(e);
      }
    });
    cache.primed = true;
    payload.delta = !full;
    payload.order = entries.map((e) => e.teamId);
    payload.teams = changed;
    if (room.phase !== 'lobby' && room.phase !== 'draft') delete payload.strategies; // only the draft needs the cards
    io.to(connectedMembers.map((m) => m.socketId)).emit('STATE_SYNC', payload);
  });

  if (room.hostSocketId) {
    io.to(room.hostSocketId).emit('STATE_SYNC', {
      roomCode: room.code,
      round: room.round,
      totalRounds: engine.CONFIG.ROUNDS,
      phase: room.phase,
      timeLeft: room.timeLeft,
      paused: room.paused,
      marketPrice: room.marketPrice,
      maxPrice,
      demandPerTeam: effectiveDemandPerTeam,
      baseDemandPerTeam,
      totalDemand,
      params,
      stageSeconds: stageSecondsAll,
      investingEnabled: !!room.investingEnabled,
      shock: publicShock(room.activeShock, true),
      sealed: sealedNow,
      stage: room.stage || null,
      stageLength: room.stageLength || null,
      sealedKind: room.sealed ? room.sealed.kind || 'pricing' : null,
      lastCall: !!room.lastCall,
      strategies: STRATEGIES,
      draftRevealed: !!room.draftRevealed,
      candles: room.valueCandles,
      practice: !!room.practice,
      practiceDone: !!room.practiceDone,
      config: { practiceRound: !!room.config.practiceRound, strategyDraft: room.config.strategyDraft !== false, lockBonus: room.config.lockBonus !== false, maxTeams: room.config.maxTeams },
      teams: teamList.map((t) => publicTeam(t, null, true, room, { val }))
    });
  }

  // Broadcast/spectator view (the shared projector screen): same shape a
  // regular player already sees for every OTHER team - no capital, no
  // privileged host fields. viewerTeamId=null + isPrivileged=false is
  // exactly that "public only" case publicTeam() already implements, so
  // this is the same trust boundary as the live ticker, just fanned out to
  // sockets that aren't on any team.
  if (room.spectatorSocketIds && room.spectatorSocketIds.size) {
    const spectatorPayload = {
      round: room.round,
      totalRounds: engine.CONFIG.ROUNDS,
      phase: room.phase,
      timeLeft: room.timeLeft,
      paused: room.paused,
      marketPrice: room.marketPrice,
      demandPerTeam: sealedNow ? room.sealed.demandPerTeam : effectiveDemandPerTeam,
      totalDemand: Math.round((sealedNow ? room.sealed.demandPerTeam : effectiveDemandPerTeam) * teamList.length),
      sealed: sealedNow,
      stage: room.stage || null,
      stageLength: room.stageLength || null,
      sealedKind: room.sealed ? room.sealed.kind || 'pricing' : null,
      lastCall: !!room.lastCall,
      strategies: STRATEGIES,
      draftRevealed: !!room.draftRevealed,
      roomCode: room.code,
      startingCapital: room.config.startingCapital,
      shock: publicShock(room.activeShock, false),
      // Company value is shown on the projector on purpose (it's the
      // headline number of the whole game). Capital itself is still never
      // sent here - and was already reconstructable from public info
      // (starting budget + public revenue - public upgrade costs).
      candles: room.valueCandles,
      params,
      investingEnabled: !!room.investingEnabled,
      practice: !!room.practice,
      teams: teamList.map((t) => publicTeam(t, null, false, room, { includeValue: true, val }))
    };
    room.spectatorSocketIds.forEach((sid) => io.to(sid).emit('STATE_SYNC', spectatorPayload));
  }
}

function sendLobby(room) {
  const payload = {
    roomCode: room.code,
    config: room.config,
    phase: room.phase,
    teams: Object.values(room.teams).map((t) => {
      const leader = getTeamLeader(t);
      return {
        teamId: t.teamId,
        teamName: t.teamName,
        connected: teamIsConnected(t),
        isBot: t.isBot,
        memberCount: t.members.length,
        maxMembers: engine.CONFIG.MAX_MEMBERS_PER_TEAM,
        members: publicMembers(t, false),
        captainName: leader && !t.isBot ? leader.memberName : null
      };
    }),
    investingWouldBeOn: investingWouldBeOn(room),
    investingEnabled: !!room.investingEnabled
  };
  emitRoom(room, 'LOBBY_UPDATE', payload);
}

// ---- Market Shocks: "flaw 1" fix -------------------------------------------
// Every round gets exactly one shock, decided in decideRoundShock(). AI is
// tried first (if configured); engine.pickProceduralShock() is the always-
// available fallback, so this feature can never take the game down.

function publicShock(shock, detailed) {
  if (!shock) return null;
  const base = { title: shock.title, categoryTag: shock.categoryTag, description: shock.description, source: shock.source, impact: engine.summarizeShockImpact(shock.effects) };
  return detailed ? { ...base, effects: shock.effects } : base;
}

// Small per-room wrappers so call sites don't have to remember to pass
// room.config.weights + room.activeShock into engine.js every time.
//
// "Market Volatility" (Advanced Setting, default 1.0x) scales how far every
// shock effect deviates from "no change" (1.0) - it's how "the difficulty of external variables such as
// inflation, consumer sensitivity and ad efficiency" turned into ONE well-defined
// dial instead of three underspecified ones: at 0.5x a shock that would have
// been "-40% Capacity" becomes "-20%"; at 2.0x it becomes "-80%". 1.0x = the
// shock plays out exactly as generated.
function getVolatilityAdjustedShock(room) {
  return room.activeShock; // volatility is fixed at 1x (balance is tuned for it)
}

// This round's market parameters (Tech premium, price sensitivity) after the news.
function roomParams(room) {
  return engine.marketParams(room ? room.activeShock : null);
}
function roomDemandPerTeam(room) {
  return engine.getEffectiveDemandPerTeam(room.config.demandPerTeam, getVolatilityAdjustedShock(room));
}
function roomCostMultiplier(room, kind) {
  return engine.getCostMultiplier(getVolatilityAdjustedShock(room), kind);
}
function roomCapacityProdMultiplier(room) {
  return engine.getCapacityProdMultiplier(getVolatilityAdjustedShock(room));
}
// The ONE place that decides what a team's next Tech/Capacity upgrade
// actually costs: engine's 1.5x-per-purchase curve, compounded by this
// room's inflation rate (per round elapsed) and this round's shock. Used
// both to charge the team AND to show them the true number beforehand.
function roomUpgradeCost(room, kind, currentLevel) {
  const base = engine.calcUpgradeCost(kind, currentLevel);
  const inflationRate = room.config.inflationRatePerRound || 0;
  const roundsElapsed = Math.max(0, room.round - 1);
  const inflationFactor = Math.pow(1 + inflationRate, roundsElapsed);
  const shockFactor = roomCostMultiplier(room, kind);
  return Math.max(1, Math.round(base * inflationFactor * shockFactor));
}

// ---- Production cost helpers (v3) -----------------------------------------
function roomInflationFactor(room) {
  return Math.pow(1 + (room.config.inflationRatePerRound || 0), Math.max(0, room.round - 1));
}
function roomUnitCost(room, team) {
  const mult = engine.getUnitCostMultiplier(getVolatilityAdjustedShock(room)) * roomInflationFactor(room);
  return engine.calcUnitCost(team.techLevel, team.capacityLevel, mult);
}
function roomStandardCapacity(room, team) {
  return engine.calcStandardCapacity(team.capacityLevel, roomCapacityProdMultiplier(room));
}
function roomMaxProduction(room, team) {
  return engine.calcMaxProduction(team.capacityLevel, roomCapacityProdMultiplier(room));
}
// The round's chips (the automatic 50 + the team's extra) are made when the
// Produce phase ends, after this round's upgrades: they carry the new Tech
// and cost what chips cost at the new levels.
function madeThisRound(team) {
  return (team.producedThisRound || 0) > 0;
}
// How many extra units this team may still order this round.
function maxExtraProduction(room, team) {
  if (madeThisRound(team)) return 0;
  return Math.max(0, roomMaxProduction(room, team) - engine.CONFIG.MIN_PRODUCTION);
}
// Cost of the extra order on top of the automatic 50, at the current unit
// cost (what will be charged if nothing changes before Produce ends).
function extraProductionQuote(room, team) {
  const extra = Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
  return engine.calcProductionCost(extra, engine.CONFIG.MIN_PRODUCTION, roomStandardCapacity(room, team), roomUnitCost(room, team));
}
// The whole run this round (automatic 50 + extra) at the current cost.
function runQuote(room, team) {
  const extra = Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
  const units = engine.CONFIG.MIN_PRODUCTION + extra;
  const q = engine.calcProductionCost(units, 0, roomStandardCapacity(room, team), roomUnitCost(room, team));
  return { ...q, extra, tech: team.techLevel };
}
// Make the round's chips (once per round).
function runProduction(room, team) {
  if (madeThisRound(team)) return;
  const uc = roomUnitCost(room, team);
  const std = roomStandardCapacity(room, team);
  const forced = engine.CONFIG.MIN_PRODUCTION;
  const extra = Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
  const units = forced + extra;
  const run = engine.calcProductionCost(units, 0, std, uc);
  const forcedCost = engine.calcProductionCost(forced, 0, std, uc).cost;
  team.capital -= run.cost;
  engine.addLot(team, team.techLevel, units, { salvage: engine.calcSalvageValue(team.techLevel, team.capacityLevel), unitCost: run.cost / units, round: room.round });
  team.producedThisRound = units;
  team.forcedCostThisRound = forcedCost;
  team.extraMadeThisRound = extra;
  team.extraCostThisRound = Math.round((run.cost - forcedCost) * 100) / 100;
  team.unitCostThisRound = uc;
  team.totals.productionCost += run.cost;
  team.totals.unitsMade += units;
  team.extraProduction = 0;
  team.sell = null;
  team.quantity = engine.offeredUnits(team, null);
}
// Units a team can put in front of Apple this round: before Produce ends,
// what it holds plus the planned run; after, its offer from the batches.
function sellableUnits(room, team) {
  if (madeThisRound(team)) return team.inventory;
  return team.inventory + engine.CONFIG.MIN_PRODUCTION + Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
}
function offeredNow(room, team) {
  if (!madeThisRound(team)) return sellableUnits(room, team);
  return engine.offeredUnits(team, team.sell);
}
// Apple's ceiling for this team's chips (its current Tech, this round's news).
function teamCeiling(room, team) {
  return engine.calcPriceCeiling(team.techLevel, roomParams(room));
}
// Apple's demand per team right now: shock-adjusted base, then reacting to
// the average price on the board (see engine.calcDemandPerTeam).
function liveDemandPerTeam(room) {
  const base = roomDemandPerTeam(room);
  if (room.phase !== 'round_active') return base;
  const offers = Object.values(room.teams).map((t) => ({ teamId: t.teamId, price: t.price, quantity: offeredNow(room, t), techLevel: t.techLevel, lockBonus: t.lockBonus || 0 }));
  return engine.calcDemandPerTeam(base, offers, roomParams(room));
}

const SHOCK_SCHEMA_HINT = `Respond with ONLY one JSON object - no markdown fences, no commentary before or after - shaped exactly like this:
{
  "title": "short punchy name, max 6 words, no emoji",
  "description": "ONE plain sentence, under 140 characters, shaped exactly like 'A war broke out, so tanks are more needed and umbrellas are less useful' - a real-world-sounding cause, a comma, then 'so <plain consequence>'. Write it for a reader who has never taken an economics class and will read it exactly once. The ONLY game words allowed are Price, Tech, Capacity, Apple, and chips - do not use words like multiplier, elasticity, margin, valuation, efficiency, capex, weight, or any other finance/economics jargon. No emoji, no cutesy language.",
  "effects": {
    "capacityProductionMultiplier": number 0.5-1.5 (1 = no change; below 1 hurts teams who invested in Capacity, above 1 helps them),
    "techUpgradeCostMultiplier": number 0.5-2.0 (1 = no change),
    "capacityUpgradeCostMultiplier": number 0.5-2.0 (1 = no change),
    "unitCostMultiplier": number 0.6-1.8 (1 = no change; how much it costs to MAKE each chip this round),
    "demandMultiplier": number 0.6-1.8 (1 = no change; scales how many chips Apple orders this round),
    "techPremiumMultiplier": number 0.4-2.0 (1 = no change; how much extra Apple values each Tech level this round),
    "priceSensitivityMultiplier": number 0.6-1.6 (1 = no change; above 1 a cheaper deal wins an even bigger slice of Apple's order),
    "priceCeilingMultiplier": number 0.8-1.3 (1 = no change; the most Apple will pay per chip this round - above 1 when Apple is desperate for chips, below 1 when it has plenty)
  }
}
Omit any effect field you don't want to change. Most good shocks touch only 1-2 fields, not all of them at once.`;

function buildShockPrompt(room) {
  const teams = Object.values(room.teams);
  const avg = (fn) => (teams.length ? (teams.reduce((s, t) => s + fn(t), 0) / teams.length).toFixed(1) : '0');
  const recent = (room.shockHistory || []).slice(-5).map((s) => s.title);
  return `You are the "market shock" generator for a classroom economics game called MSX (Model Semiconductor Exchange). ${teams.length} teams compete to sell chips to Apple over ${engine.CONFIG.ROUNDS} rounds. Apple splits its order between them: a better deal (price per performance) wins a bigger slice. Teams invest in Tech level (0-5: Apple values the chip more, but it costs more to make) and Capacity level (0-5: cheaper chips and more of them).

This is round ${room.round} of ${engine.CONFIG.ROUNDS}.
Current match snapshot: average Tech level ${avg((t) => t.techLevel)}/5, average Capacity level ${avg((t) => t.capacityLevel)}/5, average price $${avg((t) => t.price || 0)}.
Shocks used in recent rounds - invent something different from these, do not reuse them: ${recent.length ? recent.join(', ') : '(none yet)'}.

Invent ONE fresh, plausible market/news event for this round (supply chains, geopolitics, Apple's shifting priorities, engineering talent, trade policy, competitor news, consumer demand, etc). Prefer surprising, specific flavor over a generic reused idea. If the snapshot above suggests most teams are leaning on one strategy (e.g. everyone maxed Capacity, or everyone priced very low), you may - but don't always have to - pick an event that makes that specific strategy riskier this round, so no single build order is safe to repeat every match.

${SHOCK_SCHEMA_HINT}`;
}

async function generateAIShock(room) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 300,
        temperature: 1,
        messages: [{ role: 'user', content: buildShockPrompt(room) }]
      }),
      signal: controller.signal
    });
    if (!response.ok) return null;
    const data = await response.json();
    const text = (data.content || [])
      .map((block) => (block && block.type === 'text' ? block.text : ''))
      .join('')
      .trim();
    return engine.parseShockResponseText(text);
  } catch (err) {
    return null; // network error, timeout, malformed JSON - any failure just means "no AI shock this round"
  } finally {
    clearTimeout(timer);
  }
}

async function decideRoundShock(room) {
  const aiShock = await generateAIShock(room).catch(() => null);
  if (aiShock) return aiShock;
  const recentTitles = (room.shockHistory || []).slice(-4).map((s) => s.title);
  return engine.pickProceduralShock(recentTitles);
}

// ---- Company-value candles (broadcast screen) ---------------------------
// One candle per team per round, like a daily candle on a stock chart:
// open = value when the round opened (= last round's close), then every
// value-changing event (production, upgrade, undo, Apple's purchase) moves
// close/high/low. Red body = closed higher than it opened, blue = lower.
// Candles track team worth (what decides the winner). Worth depends on
// every company once stakes exist, so a change anywhere updates them all.
function teamWorth(room, team) {
  return Math.round(engine.calcWorth(team, Object.values(room.teams)));
}
function teamValue(team) {
  return Math.round(engine.calcCompanyValue(team));
}
function initIpoCandles(room) {
  room.valueCandles = {};
  Object.values(room.teams).forEach((t) => {
    const v = teamWorth(room, t);
    room.valueCandles[t.teamId] = [{ round: 0, o: v, h: v, l: v, c: v, sold: 0, revenue: 0 }];
  });
}
function openCandle(room, team) {
  const list = (room.valueCandles[team.teamId] = room.valueCandles[team.teamId] || []);
  const prev = list[list.length - 1];
  const o = prev ? prev.c : teamWorth(room, team);
  list.push({ round: room.round, o, h: o, l: o, c: o, sold: 0, revenue: 0 });
}
function touchCandle(room) {
  const W = engine.calcAllWorths(Object.values(room.teams));
  Object.values(room.teams).forEach((t) => {
    const list = room.valueCandles[t.teamId];
    if (!list || !list.length) return;
    const c = list[list.length - 1];
    if (c.round !== room.round) return;
    const v = Math.round(W[t.teamId]);
    c.c = v;
    c.h = Math.max(c.h, v);
    c.l = Math.min(c.l, v);
  });
}

// ---- Round lifecycle -------------------------------------------------------

// ============================================================================
// Match flow (v11). Everyone moves through the same screens together:
//
//   lobby (join; the creator is captain) -> draft (strategy cards)
//   -> each round: briefing -> invest -> produce -> pricing -> results
//   -> game_over
//
// Within a round, `room.stage` says which decision is open. Rivals' upgrade
// and production choices stay hidden until their stage ends and are then
// revealed to everyone at once (STAGE_REVEAL). A stage ends when its timer
// runs out or every company is ready - nobody's clock is ever cut short.
// ============================================================================
// ---- Round structure (v14) ----------------------------------------------------
// Every round: Briefing (the news; investors may buy stakes) -> Invest
// (upgrades) -> Produce (extra chips) -> Pricing (price, then lock in).
// Each phase has a fixed length (engine.CONFIG.STAGE_SECONDS, 30-50 s) and
// ends early only when every company has confirmed it. The host cannot
// change the timings: the bots and the balance are tuned for them.
const STAGES = ['briefing', 'invest', 'produce', 'pricing'];
const DECISION_STAGES = ['invest', 'produce', 'pricing'];
const DRAFT_SECONDS = engine.CONFIG.DRAFT_SECONDS;
const DRAFT_REVEAL_MS = 5500;
function fmtMoney(n) {
  const v = Math.round(Number(n) || 0);
  return (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US');
}
const STRATEGIES = {
  cost: {
    key: 'cost',
    name: 'Cash Reserve',
    desc: 'Start with extra cash: upgrade later, ride out a bad round, or buy stakes in a leader.',
    bonus: '+' + fmtMoney(engine.CONFIG.STRATEGY_CASH_BONUS) + ' starting cash'
  },
  innovator: { key: 'innovator', name: 'Innovator', desc: 'Start at Tech 1. Apple values your chips 10% more from round one.', bonus: 'Start at Tech Lv1' },
  scale: {
    key: 'scale',
    name: 'Mass Producer',
    desc: 'Start at Capacity 1: every chip costs $1 less and you can make 50 more at normal cost.',
    bonus: 'Start at Capacity Lv1 + ' + fmtMoney(engine.CONFIG.STRATEGY_SCALE_CASH)
  }
};

function isStrategy(k) {
  return typeof k === 'string' && Object.prototype.hasOwnProperty.call(STRATEGIES, k);
}
// The practice round (optional, before round 1) runs slower, so every
// step can be read and tried; nothing in it counts.
const PRACTICE_STAGE_SECONDS = Object.freeze({ briefing: 45, invest: 55, produce: 50, pricing: 65 });
const PRACTICE_RESULTS_MS = 30000;
const PRACTICE_SHOCK = Object.freeze({
  title: 'Practice Round',
  description: 'A normal week to learn the ropes: no surprises, and nothing in this round counts.',
  categoryTag: 'MARKET',
  effects: Object.freeze({}),
  source: 'practice'
});
function stageSeconds(room, stage) {
  if (room && room.practice) return PRACTICE_STAGE_SECONDS[stage] || 45;
  return engine.CONFIG.STAGE_SECONDS[stage] || 30;
}
function stageIs(room, stage) {
  return room.phase === 'round_active' && room.stage === stage;
}

// ---- Numbers typed by players --------------------------------------------------
// Accepts 1200, "1,200", " 1200 ", "$1,200". Anything else (empty, NaN,
// Infinity) is null. Callers clamp to the allowed range.
function toNumber(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const s = String(raw).replace(/[$,\s]/g, '').slice(0, 24);
  if (!s || !/^-?\d*(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
function clampInt(n, lo, hi) {
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

// ---- Captain + proposals (v14) -----------------------------------------------
// In each decision phase every member can tap an option. The captain's tap
// is the team's pick (in Pricing it shows on the live board at once). Anyone
// else's tap is a proposal: it shows in the team chat with a Use button for
// the captain. Only the captain confirms. If time runs out, the captain's
// pick stands; with no pick, the option most teammates proposed (a tie goes
// to the earlier one); with nothing at all, the safe default.
function voteLeader(votes) {
  const groups = {};
  Object.values(votes || {}).forEach((v) => {
    const g = groups[v.choice] || (groups[v.choice] = { choice: v.choice, value: v.value, count: 0, first: Infinity, firstMemberId: null });
    g.count += 1;
    if (v.at < g.first) {
      g.first = v.at;
      g.firstMemberId = v.memberId;
    }
  });
  return Object.values(groups).sort((a, b) => b.count - a.count || a.first - b.first)[0] || null;
}
function resetStageChoices(room, team) {
  team.proposalsKey = room.round + ':' + room.stage;
  team.proposals = {};
  team.pick = null;
  team.pickFirstAt = {};
  team.investorDone = false;
}
function stageProposals(room, team) {
  if (team.proposalsKey !== room.round + ':' + room.stage) resetStageChoices(room, team);
  return team.proposals;
}
function upgradePlanCost(room, team, k) {
  let cost = 0;
  if (k === 'tech' || k === 'both') cost += roomUpgradeCost(room, 'tech', team.techLevel);
  if (k === 'capacity' || k === 'both') cost += roomUpgradeCost(room, 'capacity', team.capacityLevel);
  return cost;
}
// A raw pick from a client -> { choice, value } for the stage, clamped to
// what the team can actually do, or { error }.
function parseChoice(room, team, stage, raw) {
  if (stage === 'invest') {
    const k = String(raw || '');
    if (!['none', 'tech', 'capacity', 'both'].includes(k)) return { error: 'That option is not available.' };
    if ((k === 'tech' || k === 'both') && team.techLevel >= engine.CONFIG.TECH_MAX) return { error: 'Tech is already at the top level.' };
    if ((k === 'capacity' || k === 'both') && team.capacityLevel >= engine.CONFIG.CAPACITY_MAX) return { error: 'Capacity is already at the top level.' };
    if (k !== 'none' && !engine.canAffordUpgrade(team.capital, upgradePlanCost(room, team, k))) {
      return { error: 'Over the credit limit: cash can go down to -' + fmtMoney(engine.CONFIG.CREDIT_LIMIT).slice(1) + ' for upgrades, no lower.' };
    }
    return { choice: k, value: k };
  }
  if (stage === 'produce') {
    const n = toNumber(raw && typeof raw === 'object' ? raw.extra : raw);
    if (n == null) return { error: 'Enter a whole number of chips.' };
    const max = maxExtraProduction(room, team);
    const extra = clampInt(n, 0, max);
    return { choice: 'x:' + extra, value: { extra }, clamped: extra !== Math.round(n) ? 'Production is capped at ' + max + ' extra chips this round.' : null };
  }
  if (stage === 'pricing') {
    if (!raw || typeof raw !== 'object') return { error: 'Enter a price.' };
    const p = toNumber(raw.price);
    if (p == null) return { error: 'Enter a price in whole dollars.' };
    const maxP = teamCeiling(room, team);
    const price = clampInt(p, 1, maxP);
    let note = price !== Math.round(p) ? "Apple pays at most $" + maxP + ' for your Tech ' + team.techLevel + ' chips this round.' : null;
    const parsed = parseSell(team, raw);
    if (parsed.error) return { error: parsed.error };
    if (parsed.note) note = note || parsed.note;
    return { choice: 'p:' + price + ':' + sellKey(parsed.sell), value: { price, sell: parsed.sell }, clamped: note };
  }
  return { error: 'Nothing to decide right now.' };
}
// Which chips to offer: { sell: { [tech]: n } } (any batch not listed is
// offered in full), or the older { qty: n | 'all' } (taken from the best
// batch down). Returns { sell } with null = everything, or { error }.
function parseSell(team, raw) {
  const lots = team.lots || [];
  if (raw.sell && typeof raw.sell === 'object' && !Array.isArray(raw.sell)) {
    const out = {};
    let changed = false;
    let note = null;
    lots.forEach((l) => {
      const v = Object.prototype.hasOwnProperty.call(raw.sell, l.tech) ? raw.sell[l.tech] : 'all';
      if (v === 'all') return (out[l.tech] = l.units);
      const n = toNumber(v);
      if (n == null) return (out[l.tech] = l.units);
      const k = clampInt(n, 0, l.units);
      if (k !== Math.round(n)) note = 'You hold ' + l.units + ' Tech ' + l.tech + ' chips.';
      out[l.tech] = k;
      if (k < l.units) changed = true;
    });
    return { sell: changed ? out : null, note };
  }
  if (raw.qty == null || raw.qty === '' || raw.qty === 'all') return { sell: null };
  const q = toNumber(raw.qty);
  if (q == null) return { error: 'Enter how many chips to offer.' };
  const total = engine.lotUnits(team);
  let left = clampInt(q, 0, total);
  if (left >= total) return { sell: null };
  const out = {};
  lots.forEach((l) => {
    const k = Math.min(l.units, left);
    out[l.tech] = k;
    left -= k;
  });
  return { sell: out, note: q > total ? 'You have ' + total + ' chips to sell this round.' : null };
}
function sellKey(sell) {
  if (!sell) return 'all';
  return Object.keys(sell)
    .map(Number)
    .sort((a, b) => b - a)
    .map((t) => 't' + t + '=' + sell[t])
    .join(',');
}
function sellLabel(team, sell) {
  const total = engine.lotUnits(team);
  if (!sell) return 'all ' + total + ' chips';
  const offered = engine.offeredUnits(team, sell);
  const parts = (team.lots || []).filter((l) => (sell[l.tech] != null ? sell[l.tech] : l.units) > 0).map((l) => 'Tech ' + l.tech + ' x' + (sell[l.tech] != null ? sell[l.tech] : l.units));
  return offered + ' of ' + total + ' chips' + (parts.length > 1 ? ' (' + parts.join(', ') + ')' : '');
}
function choiceLabel(stage, c, team, room) {
  if (!c) return '';
  if (stage === 'invest') return { none: 'No upgrade', tech: 'Tech +1', capacity: 'Capacity +1', both: 'Tech +1 and Capacity +1' }[c.value] || c.value;
  if (stage === 'produce') return c.value.extra > 0 ? 'Make ' + c.value.extra + ' extra chips' : 'No extra chips';
  if (stage === 'pricing') {
    if (c.value.qty != null && c.value.sell === undefined) return '$' + c.value.price + ' for ' + (c.value.qty === 'all' ? 'all chips' : c.value.qty + ' chips');
    return '$' + c.value.price + ' for ' + (team ? sellLabel(team, c.value.sell) : 'your chips');
  }
  if (stage === 'draft') return (STRATEGIES[c.value] || {}).name || c.value;
  return String(c.choice);
}
function buyUpgrade(room, team, member, kind) {
  const isTech = kind === 'tech';
  const level = isTech ? team.techLevel : team.capacityLevel;
  if (level >= (isTech ? engine.CONFIG.TECH_MAX : engine.CONFIG.CAPACITY_MAX)) return false;
  const cost = roomUpgradeCost(room, kind, level);
  if (!engine.canAffordUpgrade(team.capital, cost)) return false; // credit line: down to -$3,000
  if (isTech) team.techLevel += 1;
  else team.capacityLevel += 1;
  team.capital -= cost;
  team.upgradeBook = (team.upgradeBook || 0) + cost;
  team.totals.upgradeSpend += cost;
  const newLevel = isTech ? team.techLevel : team.capacityLevel;
  const label = isTech ? 'Tech' : 'Capacity';
  postActivity(room, team, isTech ? 'tech_up' : 'capacity_up', `upgraded ${label} to Lv${newLevel}`, member);
  touchCandle(room);
  return true;
}
function applyInvestChoice(room, team, choice, member) {
  if (choice === 'tech' || choice === 'both') buyUpgrade(room, team, member, 'tech');
  if (choice === 'capacity' || choice === 'both') buyUpgrade(room, team, member, 'capacity');
  team.extraProduction = Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
}
function applyProduceChoice(room, team, extra) {
  team.extraProduction = clampInt(extra || 0, 0, maxExtraProduction(room, team));
  team.quantity = sellableUnits(room, team); // a new production plan offers everything again
}
function applyOffer(room, team, value) {
  team.price = clampInt(value.price, 1, teamCeiling(room, team));
  team.sell = value.sell === undefined ? parseSell(team, { qty: value.qty }).sell : value.sell;
  team.quantity = engine.offeredUnits(team, team.sell);
}
function lockTeam(room, team, member) {
  team.locked = true;
  team.lockOrder = ++room.lockCounter;
  team.lockBonus = lockBonusFor(room, team.lockOrder);
  const bonus = team.lockBonus ? ` (${team.lockBonus}% early bonus)` : '';
  postActivity(room, team, 'lock', `locked in: $${team.price} x ${team.quantity} chips${bonus}`, member);
}
// The team's final answer for this phase: the captain's pick, else the
// most-proposed option, else nothing (the caller uses its default).
function finalChoice(team) {
  if (team.pick) return team.pick;
  const lead = voteLeader(team.proposals);
  return lead ? { choice: lead.choice, value: lead.value } : null;
}
// A teammate's proposal counts as adopted when the team went with it and
// they proposed it before the captain first picked it (copying the
// captain's pick afterwards earns nothing).
function creditAdoption(room, team, stage, c) {
  if (!c || team.isBot) return;
  const capt = actingCaptain(team);
  const before = (team.pickFirstAt && team.pickFirstAt[c.choice]) || Infinity;
  const first = Object.values(team.proposals || {})
    .filter((p) => p.choice === c.choice && p.at < before && (!capt || p.memberId !== capt.memberId))
    .sort((a, b) => a.at - b.at)[0];
  const m = first && findMember(team, first.memberId);
  if (m) {
    m.stats.adopted += 1;
    logContribution(room, m, 'adopted', `Team went with your proposal: ${choiceLabel(stage, c, team, room)}`);
    return;
  }
  // Nobody proposed it first: the idea was the captain's own.
  const own = team.pick && team.pick.choice === c.choice ? team.members.find((x) => x.memberName === team.pick.memberName) : null;
  if (own && team.members.length > 1) {
    own.stats.adopted += 1;
    logContribution(room, own, 'adopted', `Your own call: ${choiceLabel(stage, c, team, room)}`);
  }
}
// Make the phase final for one team. byMember = the captain who confirmed
// (null when time ran out).
function commitStage(room, team, stage, byMember) {
  const c = finalChoice(team);
  if (stage === 'invest') {
    if (c) applyInvestChoice(room, team, c.value, byMember);
    team.ready = true;
  } else if (stage === 'produce') {
    applyProduceChoice(room, team, c ? c.value.extra : team.extraProduction || 0);
    team.ready = true;
  } else if (stage === 'pricing') {
    if (c) applyOffer(room, team, c.value);
  } else {
    team.ready = true;
  }
  creditAdoption(room, team, stage, c);
  if (byMember && !team.isBot) {
    byMember.stats.confirms += 1;
    logContribution(room, byMember, 'confirm', `Confirmed ${stage === 'pricing' ? 'the offer' : 'the ' + stage + ' plan'}${c ? ': ' + choiceLabel(stage, c, team, room) : ''}`);
  }
  return c;
}

// ---- Readiness ----------------------------------------------------------------
// In Invest, a team with a separate investor also waits for the investor to
// say "done" (or for the clock) - the stake window closes with that phase.
function investorPending(room, t) {
  if (t.isBot || room.stage !== 'invest' || !stakeWindowOpen(room)) return false;
  const cap = actingCaptain(t);
  const inv = actingInvestor(t);
  if (!inv || !inv.connected || (cap && inv.memberId === cap.memberId)) return false;
  return !t.investorDone;
}
function teamReady(room, t) {
  if (!t.isBot && !teamIsConnected(t)) return true; // nobody online: don't hold the room up
  if (room.stage === 'pricing') return !!t.locked;
  return !!t.ready && !investorPending(room, t);
}
// Freeze what rivals can see at the start of a hidden stage.
function hideRivals(room) {
  const snap = { demandPerTeam: liveDemandPerTeam(room), teams: {}, kind: room.stage };
  Object.values(room.teams).forEach((t) => {
    snap.teams[t.teamId] = {
      pub: publicTeam(t, null, false, room, { includeValue: true }),
      raw: {
        teamId: t.teamId,
        price: t.price,
        quantity: offeredNow(room, t),
        inventory: sellableUnits(room, t),
        extraProduction: 0,
        techLevel: t.techLevel,
        capacityLevel: t.capacityLevel
      }
    };
  });
  room.sealed = snap;
}

function startStageTimer(room, seconds) {
  if (room.timerHandle) clearInterval(room.timerHandle);
  room.timeLeft = seconds;
  room.stageLength = seconds;
  room.stageStartedAt = Date.now();
  const token = (room.stageToken = (room.stageToken || 0) + 1);
  room.timerHandle = roomInterval(room, () => {
    if (room.paused || room.stageToken !== token) return;
    room.timeLeft -= 1;
    emitRoom(room, 'TIMER_TICK', { timeLeft: room.timeLeft, stage: room.stage });
    if (room.stage === 'pricing') {
      const sealAt = sealedSecondsFor(room);
      if (sealAt && !room.sealed && room.timeLeft > 0 && room.timeLeft <= sealAt && Object.values(room.teams).some((t) => !t.locked)) {
        sealMarket(room);
        broadcastState(room);
      }
    }
    if (room.timeLeft <= 0) {
      clearInterval(room.timerHandle);
      endStage(room);
    }
  }, ms(1000));
}

function enterStage(room, stage) {
  room.stage = stage;
  room.sealed = null;
  Object.values(room.teams).forEach((t) => {
    t.ready = false;
    resetStageChoices(room, t);
  });
  if (stage === 'invest' || stage === 'produce') hideRivals(room);
  startStageTimer(room, stageSeconds(room, stage));
  emitRoom(room, 'STAGE_START', { round: room.round, stage, index: STAGES.indexOf(stage), timeLeft: room.timeLeft, seconds: room.stageLength });
  broadcastState(room);
  scheduleBots(room);
}

// The stage's time is up (or everyone is ready): apply, reveal, move on.
function endStage(room) {
  if (room.phase !== 'round_active') return;
  if (room.timerHandle) clearInterval(room.timerHandle);
  room.stageToken = (room.stageToken || 0) + 1; // cancels any pending advance / bot timers
  const stage = room.stage;
  if (stage === 'pricing') {
    Object.values(room.teams).forEach((t) => {
      if (t.isBot && !t.locked) botPriceAndLock(room, t, true);
    });
    return resolveRound(room);
  }
  Object.values(room.teams).forEach((t) => {
    if (t.isBot && !t.ready) botStage(room, t, stage);
    if (!t.ready) commitStage(room, t, stage, null);
  });
  room.sealed = null;
  if (stage === 'invest') {
    emitRoom(room, 'STAGE_REVEAL', {
      stage,
      teams: Object.values(room.teams).map((t) => ({
        teamId: t.teamId,
        teamName: t.teamName,
        techFrom: t.roundStartTechLevel,
        techTo: t.techLevel,
        capFrom: t.roundStartCapacityLevel,
        capTo: t.capacityLevel
      }))
    });
  } else if (stage === 'produce') {
    // Every fab runs now: the automatic 50 + each team's extra, at the levels
    // after this round's upgrades.
    Object.values(room.teams).forEach((t) => runProduction(room, t));
    touchCandle(room);
    emitRoom(room, 'STAGE_REVEAL', {
      stage,
      teams: Object.values(room.teams).map((t) => ({
        teamId: t.teamId,
        teamName: t.teamName,
        extra: t.extraMadeThisRound || 0,
        made: t.producedThisRound || 0,
        tech: t.techLevel,
        total: t.inventory
      }))
    });
  }
  enterStage(room, STAGES[STAGES.indexOf(stage) + 1]);
}

// Called after anything that can make a team ready.
function maybeAdvance(room) {
  if (room.phase === 'draft') return maybeFinishDraft(room);
  if (room.phase !== 'round_active') return;
  const teams = Object.values(room.teams);
  if (teams.length && teams.every((t) => teamReady(room, t))) {
    // everyone is ready: short beat so the last click registers, then go
    const token = room.stageToken;
    later(room, () => {
      if (room.stageToken === token && room.phase === 'round_active') endStage(room);
    }, ms(900));
  }
}

// ---- Strategy draft (before round 1) ---------------------------------------
function startDraft(room) {
  room.phase = 'draft';
  room.draftRevealed = false;
  Object.values(room.teams).forEach((t) => {
    t.strategy = null;
    t.strategyBy = null;
    t.draftLocked = false;
    t.draftProposals = {};
    t.draftPick = null;
    t.draftPickFirstAt = {};
  });
  if (room.timerHandle) clearInterval(room.timerHandle);
  room.timeLeft = DRAFT_SECONDS;
  room.stageLength = DRAFT_SECONDS;
  const token = (room.stageToken = (room.stageToken || 0) + 1);
  room.timerHandle = roomInterval(room, () => {
    if (room.paused || room.stageToken !== token) return;
    room.timeLeft -= 1;
    emitRoom(room, 'TIMER_TICK', { timeLeft: room.timeLeft, stage: 'draft' });
    if (room.timeLeft <= 0) {
      clearInterval(room.timerHandle);
      finishDraft(room);
    }
  }, ms(1000));
  emitRoom(room, 'DRAFT_START', { timeLeft: room.timeLeft, strategies: Object.values(STRATEGIES) });
  broadcastLobby(room);
  broadcastState(room);
  Object.values(room.teams)
    .filter((t) => t.isBot)
    .forEach((bot) =>
      later(room, () => {
        if (room.phase !== 'draft' || bot.draftLocked || room.stageToken !== token) return;
        bot.strategy = bots.decideDraft({ personality: bot.botStrategy || 'balanced' });
        bot.draftLocked = true;
        broadcastState(room);
        maybeFinishDraft(room);
      }, ms(2500 + Math.random() * 6000))
    );
}
function maybeFinishDraft(room) {
  if (room.phase !== 'draft' || room.draftRevealed) return;
  if (Object.values(room.teams).every((t) => t.draftLocked || (!t.isBot && !teamIsConnected(t)))) {
    const token = room.stageToken;
    later(room, () => {
      if (room.stageToken === token) finishDraft(room);
    }, ms(900));
  }
}
function applyStrategy(room, t) {
  if (t.strategy === 'cost') {
    t.capital += engine.CONFIG.STRATEGY_CASH_BONUS;
  } else if (t.strategy === 'innovator') {
    t.techLevel = Math.max(t.techLevel, 1);
    t.upgradeBook = (t.upgradeBook || 0) + engine.calcUpgradeCost('tech', 0);
  } else if (t.strategy === 'scale') {
    t.capacityLevel = Math.max(t.capacityLevel, 1);
    t.upgradeBook = (t.upgradeBook || 0) + engine.calcUpgradeCost('capacity', 0);
    t.capital += engine.CONFIG.STRATEGY_SCALE_CASH;
  }
}
function finishDraft(room) {
  if (room.phase !== 'draft' || room.draftRevealed) return;
  if (room.timerHandle) clearInterval(room.timerHandle);
  room.stageToken = (room.stageToken || 0) + 1;
  const keys = Object.keys(STRATEGIES);
  Object.values(room.teams).forEach((t) => {
    if (!t.draftLocked) {
      if (t.isBot) t.strategy = bots.decideDraft({ personality: t.botStrategy || 'balanced' });
      else {
        const lead = voteLeader(t.draftProposals);
        t.strategy = t.draftPick || (lead ? lead.choice : null) || keys[Math.floor(Math.random() * keys.length)]; // nothing chosen = random card
        if (!t.draftPick && lead) {
          const m = findMember(t, lead.firstMemberId);
          if (m) {
            m.stats.adopted += 1;
            logContribution(room, m, 'adopted', `Team went with your proposal: ${STRATEGIES[t.strategy].name}`);
          }
        }
      }
    }
    t.draftLocked = true;
    applyStrategy(room, t);
  });
  room.draftRevealed = true;
  emitRoom(room, 'DRAFT_REVEAL', {
    picks: Object.values(room.teams).map((t) => ({ teamId: t.teamId, teamName: t.teamName, strategy: t.strategy, name: STRATEGIES[t.strategy].name }))
  });
  broadcastState(room);
  const revealToken = room.stageToken;
  later(room, () => {
    if (room.phase === 'draft' && room.stageToken === revealToken) startRound(room);
  }, ms(DRAFT_REVEAL_MS));
}

function startRound(room) {
  startRoundNow(room).catch((err) => logError('startRound in room ' + room.code, err));
}
async function startRoundNow(room) {
  if (!roomAlive(room)) return;
  if (room.timerHandle) clearInterval(room.timerHandle);
  if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);

  if (room.round === 0) initIpoCandles(room);
  if (!room.practice) room.round += 1;
  room.phase = 'round_active'; // set synchronously, before any `await`, so a
  // second trigger (e.g. a host double-click) can't re-enter this function
  // while we're still waiting on the shock decision below.
  room.lockCounter = 0;
  room.sealed = null;
  room.stage = 'briefing';
  room.paused = false;

  // Let clients show a brief "deciding this round's news..." beat instead
  // of looking frozen while decideRoundShock() may call the Anthropic API.
  emitRoom(room, 'ROUND_STARTING', { round: room.round });

  const roundToken = (room.stageToken = (room.stageToken || 0) + 1);
  const shock = room.practice ? PRACTICE_SHOCK : await decideRoundShock(room);
  // The host may have reset or closed the room while the news was decided.
  if (!roomAlive(room) || room.stageToken !== roundToken || room.phase !== 'round_active') return;
  room.activeShock = shock;
  room.shockHistory = room.shockHistory || [];
  room.shockHistory.push({ title: shock.title, round: room.round });
  if (room.shockHistory.length > 8) room.shockHistory.shift();

  Object.values(room.teams).forEach((team) => {
    openCandle(room, team);
    team.totals = team.totals || { revenue: 0, productionCost: 0, upgradeSpend: 0, unitsMade: 0, unitsSold: 0, interest: 0, staked: 0 };
    // Interest on last round's debt (5% of negative cash), before anything else.
    const interest = engine.calcInterest(team.capital);
    team.capital -= interest;
    team.interestThisRound = interest;
    team.totals.interest = (team.totals.interest || 0) + interest;
    if (interest > 0) postActivity(room, team, 'interest', `paid ${fmtMoney(interest)} interest on its debt`);
    // The round's chips are made when the Produce phase ends (runProduction),
    // after this round's upgrades.
    team.producedThisRound = 0;
    team.forcedCostThisRound = 0;
    team.extraMadeThisRound = 0;
    team.extraCostThisRound = 0;
    team.extraProduction = 0;
    team.sell = null;
    team.lastSales = null;
    team.stakesThisRound = 0;
    team.stakeCreditedRound = 0;
    team.investorDone = false;
    team.members.forEach((m) => {
      m.roundChatPts = 0;
    });
    team.locked = false;
    team.lockBonus = 0;
    team.roundStartTechLevel = team.techLevel;
    team.roundStartCapacityLevel = team.capacityLevel;
    team.roundStartWorth = null;
    // Default offer = everything you have, at last round's price.
    team.quantity = sellableUnits(room, team);
    if (!team.price) team.price = room.marketPrice > 0 ? Math.round(room.marketPrice) : 50;
    team.price = Math.min(team.price, teamCeiling(room, team));
  });
  const W = engine.calcAllWorths(Object.values(room.teams));
  Object.values(room.teams).forEach((t) => (t.roundStartWorth = W[t.teamId]));
  touchCandle(room); // interest and the automatic run land inside this round's candle

  emitRoom(room, 'ROUND_START', {
    round: room.round,
    practice: !!room.practice,
    totalRounds: engine.CONFIG.ROUNDS,
    timeLeft: stageSeconds(room, 'briefing'),
    stage: 'briefing',
    shock: publicShock(room.activeShock, false)
  });
  enterStage(room, 'briefing');
}

// ---- Bots ------------------------------------------------------------------------
// The thinking lives in bots.js (shared with the balance simulator, so the
// bots tested offline are the bots in class). Here: what a bot may see (only
// what a player on that team could see) and when it acts.
function botView(room, team) {
  const all = Object.values(room.teams);
  const shock = room.activeShock;
  const um = engine.getUnitCostMultiplier(shock) * roomInflationFactor(room);
  const pm = roomCapacityProdMultiplier(room);
  const costAt = (t, c) => ({
    unitCost: engine.calcUnitCost(t, c, um),
    standardCapacity: engine.calcStandardCapacity(c, pm),
    maxProduction: engine.calcMaxProduction(c, pm)
  });
  const mine = costAt(team.techLevel, team.capacityLevel);
  const base = roomDemandPerTeam(room);
  const hidden = isSealed(room) ? room.sealed : null;
  const pricing = room.stage === 'pricing';
  const params = roomParams(room);
  // Before the fab runs, count the automatic 50 as already there (the bots
  // plan the extra on top of it, as they always have).
  const made = madeThisRound(team);
  const MIN = engine.CONFIG.MIN_PRODUCTION;
  // Selling every batch: what a chip fetches on average, vs the price asked.
  const plan = engine.sellPlan(team, null);
  const units = plan.reduce((s, x) => s + x.units, 0);
  const priceFactor = made && units ? plan.reduce((s, x) => s + x.units * engine.batchPrice(1000, team.techLevel, x.tech, params), 0) / units / 1000 : 1;
  return {
    round: room.round,
    totalRounds: engine.CONFIG.ROUNDS,
    params,
    baseDemandPerTeam: base,
    maxPrice: teamCeiling(room, team),
    marketPrice: room.marketPrice > 0 ? room.marketPrice : engine.CONFIG.DEMAND_REFERENCE_PRICE,
    personality: team.botStrategy || 'balanced',
    costAt,
    sealed: pricing && !!hidden,
    me: {
      teamId: team.teamId,
      capital: team.capital,
      inventory: made ? team.inventory : team.inventory + MIN,
      techLevel: team.techLevel,
      capacityLevel: team.capacityLevel,
      unitCost: mine.unitCost,
      standardCapacity: mine.standardCapacity,
      maxProduction: mine.maxProduction,
      producedThisRound: made ? team.producedThisRound : MIN,
      priceFactor,
      sellable: sellableUnits(room, team),
      expectedSales: team.lastSold || base,
      price: team.price,
      nextTechCost: team.techLevel < engine.CONFIG.TECH_MAX ? roomUpgradeCost(room, 'tech', team.techLevel) : null,
      nextCapacityCost: team.capacityLevel < engine.CONFIG.CAPACITY_MAX ? roomUpgradeCost(room, 'capacity', team.capacityLevel) : null
    },
    rivals: all
      .filter((t) => t !== team)
      .map((t) => {
        const seen = hidden && hidden.teams[t.teamId] ? { ...t, ...hidden.teams[t.teamId].raw } : { ...t, inventory: sellableUnits(room, t) };
        return {
          teamId: t.teamId,
          price: seen.price,
          maxPrice: engine.calcPriceCeiling(seen.techLevel, params),
          // a locked rival's offer is final; otherwise assume they offer it all
          quantity: pricing && t.locked && !hidden ? offeredNow(room, t) : undefined,
          sellable: pricing ? seen.inventory : undefined,
          inventory: seen.inventory,
          lastSold: t.lastSold,
          lastMade: t.lastMade,
          techLevel: seen.techLevel,
          capacityLevel: seen.capacityLevel,
          lockBonus: t.locked ? t.lockBonus || 0 : 0,
          locked: !!t.locked
        };
      })
  };
}
function botStage(room, bot, stage) {
  if (stage === 'invest') {
    const v = botView(room, bot);
    const choice = bots.decideUpgrades(v).choice;
    applyInvestChoice(room, bot, choice, null);
    if (stakeWindowOpen(room)) botStakes(room, bot);
  } else if (stage === 'produce') {
    const d = bots.decideProduction(botView(room, bot));
    applyProduceChoice(room, bot, d.extra);
  }
  bot.ready = true;
}
function botStakes(room, bot) {
  const all = Object.values(room.teams);
  const v = botView(room, bot);
  v.investedThisRound = bot.stakesThisRound || 0;
  v.stakeTargets = all
    .filter((x) => x !== bot && engine.stakeAllowed(bot, x, all))
    .map((x) => {
      const recent = (x.profitHistory || []).slice(-2);
      return {
        teamId: x.teamId,
        opValue: engine.calcFullValue(x, all),
        valuation: engine.stakeValuation(x, all),
        maxAmount: engine.maxStakeAmount(x, bot.teamId, all),
        recentProfit: recent.length ? recent.reduce((s, p) => s + p, 0) / recent.length : 0
      };
    });
  bots.decideStakes(v).forEach((d) => buyStake(room, bot, room.teams[d.teamId], d.amount, null));
  // sell stakes in companies set to shrink; buy own shares back when growing
  const recentOf = (x) => {
    const r = (x.profitHistory || []).slice(-2);
    return r.length ? r.reduce((a, b) => a + b, 0) / r.length : 0;
  };
  v.holdings = all
    .filter((x) => x !== bot && ((x.shareholders || {})[bot.teamId] || 0) > 0)
    .map((x) => ({ teamId: x.teamId, value: engine.stakeValue(x, bot.teamId, all), recentProfit: recentOf(x), opValue: engine.calcFullValue(x, all), locked: (x.holderSince || {})[bot.teamId] === room.round }));
  bots.decideStakeSales(v).forEach((d) => sellStake(room, bot, room.teams[d.teamId], d.pct, null));
  v.me.opValue = engine.calcFullValue(bot, all);
  v.me.recentProfit = recentOf(bot);
  v.me.capital = bot.capital;
  v.owners = Object.keys(bot.shareholders || {})
    .filter((id) => (bot.shareholders[id] || 0) > 0)
    .map((id) => ({ holderId: id, fraction: engine.holderFraction(bot, id), cost: engine.buybackQuote(bot, id, bot.shareholders[id], all).cost, locked: id !== engine.CONFIG.STAKE.MARKET_HOLDER && (bot.holderSince || {})[id] === room.round }));
  bots.decideBuybacks(v).forEach((d) => buybackStake(room, bot, d.holderId, d.pct, null));
}
function botPriceAndLock(room, bot, silent) {
  if (bot.locked) return;
  const v = botView(room, bot);
  v.expectedLockBonus = lockBonusFor(room, room.lockCounter + 1);
  const d = bots.decidePrice(v);
  bot.price = clampInt(d.price, 1, teamCeiling(room, bot));
  bot.sell = null;
  bot.quantity = offeredNow(room, bot);
  lockTeam(room, bot, null);
  if (!silent) {
    broadcastState(room);
    maybeAdvance(room);
  }
}
function scheduleBots(room) {
  const stage = room.stage;
  const token = room.stageToken;
  const len = stageSeconds(room, stage);
  Object.values(room.teams)
    .filter((t) => t.isBot)
    .forEach((bot) => {
      // Briefing/Invest/Produce: a few seconds of "thinking". Pricing: a bot
      // locks somewhere between 15% and 75% of the phase - sometimes early
      // for the bonus, sometimes late to see the board.
      const delay =
        stage === 'pricing' ? (len * (0.15 + Math.random() * 0.6)) * 1000 : stage === 'briefing' ? (2 + Math.random() * 4) * 1000 : (3 + Math.random() * 6) * 1000;
      later(room, () => {
        if (room.phase !== 'round_active' || room.stage !== stage || room.stageToken !== token) return;
        if (room.paused) {
          // try again shortly; a paused room keeps its bots waiting too
          return later(room, () => {
            if (room.stageToken === token && room.stage === stage && !room.paused) {
              if (stage === 'pricing') botPriceAndLock(room, bot);
              else if (!bot.ready) {
                botStage(room, bot, stage);
                broadcastState(room);
                maybeAdvance(room);
              }
            }
          }, ms(3000));
        }
        if (stage === 'pricing') return botPriceAndLock(room, bot);
        if (bot.ready) return;
        botStage(room, bot, stage);
        broadcastState(room);
        maybeAdvance(room);
      }, ms(delay));
    });
}

// ---- Stakes ----------------------------------------------------------------------
// Buying new shares in another company: the cash goes INTO that company (it
// can spend it), the buyer gets a slice of that company's value. All the
// caps live in engine.js; this is the one place a stake is ever bought.
// Returns { ok, error?, pct?, amount? }.
function buyStake(room, holder, target, rawAmount, member) {
  const C = engine.CONFIG.STAKE;
  if (!room.investingEnabled) return { ok: false, error: 'Investing is off in this match.' };
  if (!stakeWindowOpen(room)) return { ok: false, error: `Investing is open in the Briefing and Invest phases from round ${C.FIRST_ROUND}.` };
  if (!holder || !target || holder === target) return { ok: false, error: 'Pick another company.' };
  const all = Object.values(room.teams);
  if (!engine.stakeAllowed(holder, target, all)) return { ok: false, error: `${target.teamName} is not ahead of you. You can only invest in companies worth more than yours.` };
  const n = toNumber(rawAmount);
  if (n == null) return { ok: false, error: 'Enter an amount in dollars.' };
  const amount = Math.floor(n);
  const roundLeft = C.MAX_PER_ROUND - (holder.stakesThisRound || 0);
  const capLeft = engine.maxStakeAmount(target, holder.teamId, all);
  const cash = Math.floor(Math.max(0, holder.capital));
  const most = Math.min(roundLeft, capLeft, cash);
  if (amount < C.MIN_AMOUNT) return { ok: false, error: `The smallest investment is ${fmtMoney(C.MIN_AMOUNT)}.` };
  if (most < C.MIN_AMOUNT) {
    if (roundLeft < C.MIN_AMOUNT) return { ok: false, error: `You have used this round's ${fmtMoney(C.MAX_PER_ROUND)} investing limit.` };
    if (capLeft < C.MIN_AMOUNT) return { ok: false, error: `${target.teamName} cannot sell you more: a company keeps at least ${100 - C.MAX_OUTSIDE * 100}% for its founders and one investor may hold ${C.MAX_PER_HOLDER * 100}% at most.` };
    return { ok: false, error: 'Investing uses cash you have, not credit.' };
  }
  if (amount > most) {
    const why = most === cash ? 'your cash' : most === roundLeft ? "this round's limit" : `what ${target.teamName} can still sell you`;
    return { ok: false, error: `The most you can put in right now is ${fmtMoney(most)} (${why}).`, max: most };
  }
  const q = engine.quoteStake(target, holder.teamId, amount, all);
  target.shareholders = target.shareholders || {};
  target.shareholders[holder.teamId] = (target.shareholders[holder.teamId] || 0) + q.shares;
  target.holderSince = target.holderSince || {};
  target.holderSince[holder.teamId] = room.round; // can't be sold or bought out until next round
  target.capital += amount;
  holder.capital -= amount;
  holder.stakesThisRound = (holder.stakesThisRound || 0) + amount;
  holder.totals.staked = (holder.totals.staked || 0) + amount;
  const pct = Math.round(engine.holderFraction(target, holder.teamId) * 1000) / 10;
  if (member && !holder.isBot) {
    member.stats.stakeSpent += amount;
    if (holder.stakeCreditedRound !== room.round) {
      holder.stakeCreditedRound = room.round;
      member.stats.stakes += 1;
    }
    logContribution(room, member, 'stake', `Invested ${fmtMoney(amount)} in ${target.teamName} (now ${pct}%)`);
  }
  postActivity(room, holder, 'stake', `invested ${fmtMoney(amount)} in ${target.teamName} - now owns ${pct}%`, member);
  touchCandle(room);
  return { ok: true, amount, pct };
}

// How many shares a "pct" request means: 'all', or percentage points of the
// company (clamped to what is held).
function sharesFor(company, held, raw) {
  if (raw == null || raw === 'all') return held;
  const n = toNumber(raw);
  if (n == null || n <= 0) return 0;
  return Math.min(held, (n / 100) * engine.sharesOutstanding(company));
}
function creditStakeAction(room, team, member, text) {
  if (!member || team.isBot) return;
  if (team.stakeCreditedRound !== room.round) {
    team.stakeCreditedRound = room.round;
    member.stats.stakes += 1;
  }
  logContribution(room, member, 'stake', text);
}
// Sell (part of) a stake to outside investors: its value now minus the fee.
function sellStake(room, holder, target, rawPct, member) {
  const C = engine.CONFIG.STAKE;
  if (!room.investingEnabled) return { ok: false, error: 'Investing is off in this match.' };
  if (!stakeWindowOpen(room)) return { ok: false, error: 'Stakes can be sold in the Briefing and Invest phases.' };
  if (!holder || !target || holder === target) return { ok: false, error: 'Pick a company you own part of.' };
  const held = (target.shareholders || {})[holder.teamId] || 0;
  if (!(held > 0)) return { ok: false, error: `You don't own any of ${target.teamName}.` };
  if ((target.holderSince || {})[holder.teamId] === room.round) return { ok: false, error: `You bought into ${target.teamName} this round: you can sell from next round.` };
  const shares = sharesFor(target, held, rawPct);
  if (!(shares > 0)) return { ok: false, error: 'Enter how much to sell.' };
  const all = Object.values(room.teams);
  const q = engine.stakeSaleQuote(target, holder.teamId, shares, all);
  if (q.payout <= 0) return { ok: false, error: `Your stake in ${target.teamName} is worth nothing right now.` };
  const left = held - q.shares;
  if (left > 1e-6) target.shareholders[holder.teamId] = left;
  else delete target.shareholders[holder.teamId];
  target.shareholders[C.MARKET_HOLDER] = (target.shareholders[C.MARKET_HOLDER] || 0) + q.shares;
  holder.capital += q.payout;
  holder.totals.stakeSales = (holder.totals.stakeSales || 0) + q.payout;
  const pct = round1(q.fraction * 100);
  creditStakeAction(room, holder, member, `Sold ${pct}% of ${target.teamName} for ${fmtMoney(q.payout)}`);
  postActivity(room, holder, 'stake', `sold ${pct}% of ${target.teamName} to outside investors for ${fmtMoney(q.payout)}`, member);
  touchCandle(room);
  return { ok: true, payout: q.payout, pct };
}
// The company buys shares back from an outside owner (a team or the
// market): value now plus the premium, paid in cash, shares cancelled.
function buybackStake(room, company, holderId, rawPct, member) {
  const C = engine.CONFIG.STAKE;
  if (!room.investingEnabled) return { ok: false, error: 'Investing is off in this match.' };
  if (!stakeWindowOpen(room)) return { ok: false, error: 'Shares can be bought back in the Briefing and Invest phases.' };
  if (!company || typeof holderId !== 'string') return { ok: false, error: 'Pick an owner to buy out.' };
  const held = (company.shareholders || {})[holderId] || 0;
  if (!(held > 0)) return { ok: false, error: 'They no longer own part of your company.' };
  const holder = holderId === C.MARKET_HOLDER ? null : room.teams[holderId];
  const name = holderId === C.MARKET_HOLDER ? 'outside investors' : holder ? holder.teamName : 'that owner';
  if (holderId !== C.MARKET_HOLDER && (company.holderSince || {})[holderId] === room.round) return { ok: false, error: `${name} bought in this round: you can buy them out from next round.` };
  const shares = sharesFor(company, held, rawPct);
  if (!(shares > 0)) return { ok: false, error: 'Enter how much to buy back.' };
  const all = Object.values(room.teams);
  const q = engine.buybackQuote(company, holderId, shares, all);
  if (company.capital < q.cost) return { ok: false, error: `Buying back uses cash you have: this costs ${fmtMoney(q.cost)}.` };
  const left = held - q.shares;
  if (left > 1e-6) company.shareholders[holderId] = left;
  else delete company.shareholders[holderId];
  company.capital -= q.cost;
  if (holder) {
    holder.capital += q.cost;
    holder.totals.stakeSales = (holder.totals.stakeSales || 0) + q.cost;
  }
  company.totals.buybacks = (company.totals.buybacks || 0) + q.cost;
  const pct = round1(q.fraction * 100);
  creditStakeAction(room, company, member, `Bought back ${pct}% from ${name} for ${fmtMoney(q.cost)}`);
  postActivity(room, company, 'stake', `bought back ${pct}% of itself from ${name} for ${fmtMoney(q.cost)}`, member);
  if (holder) postTeamNotice(room, holder, `${company.teamName} bought back your ${pct}% stake for ${fmtMoney(q.cost)}.`, { kind: 'system' });
  touchCandle(room);
  return { ok: true, cost: q.cost, pct };
}

// Phase 5/6/7: Lock In (timeout auto-submit) -> Apple Purchase -> Results
function lockBonusFor(room, order) {
  if (room.config.lockBonus === false) return 0;
  return engine.CONFIG.LOCK_ORDER_BONUS[order - 1] || 0;
}

function resolveRound(room) {
  if (room.phase !== 'round_active') return;
  if (room.timerHandle) clearInterval(room.timerHandle);
  room.sealed = null;
  room.stage = null;
  room.stageToken = (room.stageToken || 0) + 1;
  const all = Object.values(room.teams);

  // Anyone who never locked: the captain's pick (already on the board), else
  // the team's most-proposed offer, else the board as it stands (last
  // round's price, everything for sale). No early bonus.
  all.forEach((team) => {
    if (!team.locked) {
      if (!team.isBot) {
        room.stage = 'pricing';
        commitStage(room, team, 'pricing', null);
        room.stage = null;
      }
      if (!team.price || team.price <= 0) team.price = team.lastRoundPrice || (room.marketPrice > 0 ? Math.round(room.marketPrice) : 50);
      team.locked = true;
      team.lockOrder = ++room.lockCounter;
      team.lockBonus = 0;
    }
    team.price = clampInt(team.price, 1, teamCeiling(room, team));
  });
  // (a team whose fab somehow did not run this round runs now)
  all.forEach((team) => runProduction(room, team));

  const params = roomParams(room);
  const plans = {};
  const entries = all.map((t) => {
    plans[t.teamId] = engine.sellPlan(t, t.sell);
    return {
      teamId: t.teamId,
      price: t.price,
      quantity: plans[t.teamId].reduce((s, x) => s + x.units, 0), // the chips put up for sale
      techLevel: t.techLevel, // the price is for chips of the current Tech
      capacityLevel: t.capacityLevel,
      lockOrder: t.lockOrder,
      lockBonus: t.lockBonus || 0
    };
  });
  const outcome = engine.marketOutcome({ teams: entries, baseDemandPerTeam: roomDemandPerTeam(room), params });
  const demandThisRound = outcome.demandPerTeam;
  const results = outcome.results;
  const totalSold = results.reduce((s, r) => s + r.purchased, 0);

  // Apple takes the same share of every batch on offer; an older batch goes
  // at its own (lower) price, so revenue is counted batch by batch.
  let revenueAll = 0;
  results.forEach((r) => {
    const team = room.teams[r.teamId];
    const sale = engine.sellFromLots(team, engine.splitSale(plans[r.teamId], r.purchased), r.price, params);
    r.revenue = sale.revenue;
    revenueAll += sale.revenue;
    team.lastSales = sale.lines;
    team.capital += sale.revenue;
    team.totals.revenue += sale.revenue;
    team.totals.unitsSold += r.purchased;
    team.lastRoundPrice = r.price;
    const productionCost = (team.forcedCostThisRound || 0) + (team.extraCostThisRound || 0);
    // Operating profit this round: sales minus the chips made this round.
    team.lastProfit = Math.round(sale.revenue - productionCost);
    team.profitHistory = (team.profitHistory || []).concat([team.lastProfit]).slice(-6);
    team.lastSold = r.purchased;
    team.lastMade = team.producedThisRound;
  });
  // Market price = what Apple actually paid per chip on average.
  const newMP = totalSold > 0 ? Math.round((revenueAll / totalSold) * 100) / 100 : engine.calcMarketPrice(results, room.marketPrice);
  touchCandle(room);
  const W = engine.calcAllWorths(all);
  const val = valuation(room);

  const resultRows = results
    .map((r, i) => {
      const team = room.teams[r.teamId];
      const productionCost = Math.round((team.forcedCostThisRound || 0) + (team.extraCostThisRound || 0));
      const candle = (room.valueCandles[team.teamId] || []).slice(-1)[0];
      if (candle && candle.round === room.round) {
        candle.sold = r.purchased;
        candle.revenue = Math.round(r.revenue);
      }
      const offered = entries.find((e) => e.teamId === team.teamId).quantity;
      return {
        teamId: team.teamId,
        teamName: team.teamName,
        price: r.price,
        dealPrice: Math.round(r.effPrice * 100) / 100, // what Apple counts it as (Tech, early bonus)
        quantityOffered: offered,
        quantitySold: r.purchased,
        share: totalSold > 0 ? Math.round((r.purchased / totalSold) * 1000) / 10 : 0, // % of Apple's order
        intendedShare: Math.round((r.share || 0) * 1000) / 10,
        soldOut: offered > 0 && r.purchased >= offered,
        revenue: Math.round(r.revenue),
        batches: (team.lastSales || []).map((x) => ({ tech: x.tech, units: x.units, price: x.price })),
        unitsMade: team.producedThisRound,
        madeTech: team.techLevel,
        unitCost: team.unitCostThisRound,
        productionCost,
        profit: Math.round(r.revenue - productionCost),
        interest: Math.round(team.interestThisRound || 0),
        unsoldInventory: team.inventory,
        capital: Math.round(team.capital),
        techLevel: team.techLevel,
        capacityLevel: team.capacityLevel,
        companyValue: Math.round(val.full[team.teamId]),
        worth: Math.round(W[team.teamId]),
        worthChange: team.roundStartWorth != null ? Math.round(W[team.teamId] - team.roundStartWorth) : null,
        stakesValue: Math.round(val.full[team.teamId] - engine.calcCompanyValue(team)),
        outsidePct: Math.round(engine.outsideFraction(team) * 1000) / 10,
        lockBonus: team.lockBonus || 0,
        buyOrder: i + 1 // best deal first
      };
    })
    .sort((a, b) => b.quantitySold - a.quantitySold || b.revenue - a.revenue);

  room.marketPrice = newMP;
  room.phase = 'round_results';

  const payload = {
    round: room.round,
    practice: !!room.practice,
    nextIn: room.practice ? Math.round(ms(PRACTICE_RESULTS_MS) / 1000) : null,
    totalRounds: engine.CONFIG.ROUNDS,
    marketPrice: newMP,
    demandPerTeam: demandThisRound,
    totalDemand: outcome.totalDemand,
    totalSold,
    totalOffered: entries.reduce((s, e) => s + e.quantity, 0),
    params,
    results: resultRows,
    isFinalRound: !room.practice && room.round >= engine.CONFIG.ROUNDS,
    shock: publicShock(room.activeShock, false),
    candles: room.valueCandles
  };
  if (!room.practice) room.history.push(payload);
  room.lastResultsPayload = payload; // so a reconnecting client can be caught up
  emitRoom(room, 'ROUND_RESULT', payload);
  broadcastState(room);

  if (room.practice) {
    room.nextRoundHandle = later(room, () => {
      if (room.phase === 'round_results' && room.practice) endPractice(room);
    }, ms(PRACTICE_RESULTS_MS));
  } else if (room.round >= engine.CONFIG.ROUNDS) {
    room.nextRoundHandle = later(room, () => {
      if (room.phase === 'round_results') endGame(room);
    }, FINAL_RESULTS_MS);
  } else {
    room.nextRoundHandle = later(room, () => {
      if (room.phase === 'round_results') startRound(room);
    }, NEXT_ROUND_DELAY_MS);
  }
}

function endGame(room) {
  room.phase = 'game_over';
  const all = Object.values(room.teams);
  const val = valuation(room);
  const teams = all
    .map((t) => ({
      teamId: t.teamId,
      teamName: t.teamName,
      capital: Math.round(t.capital),
      inventory: t.inventory,
      techLevel: t.techLevel,
      capacityLevel: t.capacityLevel,
      worth: Math.round(val.worth[t.teamId]),
      companyValue: Math.round(val.full[t.teamId]),
      ownValue: Math.round(engine.calcCompanyValue(t)),
      stakesValue: Math.round(val.full[t.teamId] - engine.calcCompanyValue(t)),
      outsidePct: Math.round(engine.outsideFraction(t) * 1000) / 10,
      // the part sold on to outside investors (no team's worth includes it)
      marketPct: Math.round(engine.holderFraction(t, engine.CONFIG.STAKE.MARKET_HOLDER) * 1000) / 10,
      marketValue: Math.round(Math.max(0, val.full[t.teamId]) * engine.holderFraction(t, engine.CONFIG.STAKE.MARKET_HOLDER)),
      upgradeBook: Math.round(t.upgradeBook || 0),
      strategy: t.strategy || null,
      totals: {
        revenue: Math.round(t.totals.revenue),
        productionCost: Math.round(t.totals.productionCost),
        upgradeSpend: Math.round(t.totals.upgradeSpend),
        interest: Math.round(t.totals.interest || 0),
        staked: Math.round(t.totals.staked || 0),
        unitsMade: t.totals.unitsMade,
        unitsSold: t.totals.unitsSold
      },
      isBot: t.isBot,
      // Revealed to everyone once the match is over - the end-of-game
      // "who carried" moment. Never sent to rival teams mid-match.
      contributions: t.isBot ? [] : contributionSnapshot(t)
    }))
    .sort((a, b) => b.worth - a.worth);
  const payload = { leaderboard: teams, winner: teams[0] || null, history: room.history, candles: room.valueCandles, investingEnabled: !!room.investingEnabled };
  room.finalPayload = payload;
  emitRoom(room, 'GAME_OVER', payload);
  broadcastLobby(room);
  broadcastState(room); // the final state follows (phase game_over), so every page settles
}

// A company back to its starting position (match reset, or after the
// practice round). keepChat: keep the team's chat history.
function resetTeamEconomy(room, t, opts) {
  const o = opts || {};
  t.members.forEach((m) => {
    m.stats = newContributionStats();
    m.log = [];
    m.roundChatPts = 0;
  });
  t.upgradeBook = 0;
  t.producedThisRound = 0;
  t.forcedCostThisRound = 0;
  t.extraProduction = 0;
  t.extraMadeThisRound = 0;
  t.extraCostThisRound = 0;
  t.totals = { revenue: 0, productionCost: 0, upgradeSpend: 0, unitsMade: 0, unitsSold: 0, interest: 0, staked: 0 };
  t.capital = room.config.startingCapital;
  t.lots = [];
  t.sell = null;
  t.lastSales = null;
  engine.syncInventory(t);
  t.techLevel = engine.CONFIG.INITIAL_TECH;
  t.capacityLevel = engine.CONFIG.INITIAL_CAPACITY;
  t.price = 50;
  t.quantity = 0;
  t.locked = false;
  t.ready = false;
  t.lockBonus = 0;
  t.lockOrder = 0;
  t.lastRoundPrice = 50;
  if (!o.keepChat) t.chatLog = [];
  t.shareholders = {};
  t.holderSince = {};
  t.lastProfit = 0;
  t.profitHistory = [];
  t.lastSold = 0;
  t.lastMade = 0;
  t.interestThisRound = 0;
  t.stakesThisRound = 0;
  t.stakeCreditedRound = 0;
  t.investorDone = false;
  t.proposals = {};
  t.pick = null;
  t.proposalsKey = null;
  t.roundStartTechLevel = 0;
  t.roundStartCapacityLevel = 0;
  t.roundStartWorth = null;
  if (!o.keepStrategy) {
    t.strategy = null;
    t.strategyBy = null;
    t.draftLocked = false;
    t.draftProposals = {};
    t.draftPick = null;
  }
}

// The practice round is over: every company back to the start, then the
// real match (strategy draft or round 1).
function endPractice(room) {
  if (!room.practice || !roomAlive(room)) return;
  if (room.timerHandle) clearInterval(room.timerHandle);
  if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);
  room.practice = false;
  room.practiceDone = true;
  room.stageToken = (room.stageToken || 0) + 1;
  room.round = 0;
  room.marketPrice = 0;
  room.history = [];
  room.lockCounter = 0;
  room.activeShock = null;
  room.shockHistory = [];
  room.lastResultsPayload = null;
  room.valueCandles = {};
  room.sealed = null;
  room.stage = null;
  Object.values(room.teams).forEach((t) => resetTeamEconomy(room, t, { keepChat: true }));
  resendFull(room);
  emitRoom(room, 'PRACTICE_OVER', {});
  postGlobalMessage(room, { name: 'MARKET', kind: 'system', actionType: 'practice', text: 'Practice over: every company is back where it started. The real game begins now.' });
  if (room.config.strategyDraft !== false) startDraft(room);
  else startRound(room);
}

function resetRoom(room) {
  if (room.timerHandle) clearInterval(room.timerHandle);
  if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);
  room.stageToken = (room.stageToken || 0) + 1;
  room.round = 0;
  room.phase = 'lobby';
  room.stage = null;
  room.timeLeft = 0;
  room.paused = false;
  room.marketPrice = 0;
  room.history = [];
  room.lockCounter = 0;
  room.activeShock = null;
  room.shockHistory = [];
  room.lastResultsPayload = null;
  room.finalPayload = null;
  room.globalChatLog = [];
  room.valueCandles = {};
  room.sealed = null;
  room.draftRevealed = false;
  room.investingEnabled = false;
  room.practice = false;
  room.practiceDone = false;
  Object.values(room.teams).forEach((t) => resetTeamEconomy(room, t));
  resendFull(room);
  emitRoom(room, 'GAME_RESET', {});
  broadcastLobby(room);
  broadcastState(room);
}

// ---- Socket.io event wiring (event names match GDD section "5. Host
// Dashboard Specifications" table, plus the extra HOST_*/TEAM_INVEST/
// CHAT_MESSAGE events needed to make the loop actually playable) ----------

// ---- Negotiation channels ---------------------------------------------
// Two independent channels per room:
//  - team.chatLog:        private to one team, any of its members can post
//  - room.globalChatLog:  visible to every team + host; only each team's
//                          current leader (see getTeamLeader) can post as
//                          that team - so "who's actually negotiating
//                          across companies" stays a deliberate, visible
//                          choice instead of a free-for-all.
// Activity/"kill feed" entries (kind: 'system') are auto-posted into the
// SAME global channel by postActivity() below, so every team can see what
// every other team just did without anyone having to type it out.
function postGlobalMessage(room, { name, text, kind, actionType, teamId, actor }) {
  const msg = { id: genId('msg'), channel: 'global', kind: kind || 'chat', name, text, actionType: actionType || null, teamId: teamId || null, actor: actor || null, round: room.round, at: Date.now() };
  room.globalChatLog.push(msg);
  if (room.globalChatLog.length > 200) room.globalChatLog.shift();
  emitRoom(room, 'CHAT_MESSAGE', msg);
  return msg;
}
// A line in the team chat written by the game (proposals, confirmations,
// stake notices). Module level: the stake helpers use it too.
function postTeamNotice(room, team, text, extra) {
  if (!team || team.isBot && !(team.members || []).length) return;
  const msg = Object.assign({ id: genId('msg'), channel: 'team', kind: 'notice', name: '', team: team.teamName, text, at: Date.now() }, extra || {});
  team.chatLog = team.chatLog || [];
  team.chatLog.push(msg);
  if (team.chatLog.length > 150) team.chatLog.shift();
  (team.members || []).forEach((m) => {
    if (m.socketId && m.connected) emitTo(m.socketId, room, 'CHAT_MESSAGE', msg);
  });
}
function postActivity(room, team, actionType, text, member) {
  if (isSealed(room)) {
    if (/^(tech|capacity)_(up|down)$/.test(actionType)) return null; // sealed: don't leak upgrades
    if (actionType === 'lock') text = 'locked in (figures sealed)';
  }
  const msg = postGlobalMessage(room, { name: team.teamName, text, kind: 'system', actionType, teamId: team.teamId, actor: member && team.members.length > 1 ? member.memberName : null });
  return msg;
}
function sendChatSync(socketId, room, team) {
  emitTo(socketId, room, 'CHAT_SYNC', { team: team ? team.chatLog || [] : [], global: room.globalChatLog || [] });
}

io.on('connection', (socket) => {
  // Every event goes through this guard: a missing or malformed payload from
  // an old or broken client becomes {}, the callback is always callable, and
  // an exception inside one handler is logged instead of taking the whole
  // server (and every room on it) down.
  function on(event, handler) {
    socket.on(event, (payload, cb) => {
      const reply = typeof cb === 'function' ? cb : () => {};
      const data = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      try {
        const out = handler(data, reply);
        if (out && typeof out.catch === 'function') out.catch((err) => console.error('[msx] ' + event + ' failed:', err && err.stack));
      } catch (err) {
        console.error('[msx] ' + event + ' failed:', err && err.stack);
        try {
          reply({ ok: false, error: 'SERVER_ERROR' });
        } catch (e) {}
      }
    });
  }
  on('HOST_CREATE_ROOM', (_payload, cb) => {
    // A host page that opens a new room stops hosting the old one. An old
    // room nobody has joined yet is closed instead of being left behind.
    const prev = socketMeta[socket.id];
    const prevRoom = prev && prev.role === 'host' ? rooms[prev.roomCode] : null;
    detachSocket(socket);
    if (prevRoom && prevRoom.phase === 'lobby' && !Object.values(prevRoom.teams).some((t) => !t.isBot)) closeRoom(prevRoom);
    const room = createRoom(socket.id);
    socket.join(room.code);
    socketMeta[socket.id] = { roomCode: room.code, role: 'host' };
    cb({ ok: true, roomCode: room.code, hostKey: room.hostKey, config: room.config, aiEnabled: !!process.env.ANTHROPIC_API_KEY });
  });

  // Lets a host reconnect (e.g. page refresh) without losing the room.
  // The host key (given only to the page that created the room) is required:
  // the room code alone is on the projector for everyone to read.
  on('HOST_REJOIN', ({ roomCode, hostKey }, cb) => {
    const room = rooms[roomCode];
    if (!room) return cb({ ok: false, error: 'ROOM_NOT_FOUND' });
    if (typeof hostKey !== 'string' || hostKey !== room.hostKey) return cb({ ok: false, error: 'NOT_HOST' });
    const meta = socketMeta[socket.id];
    if (!(meta && meta.role === 'host' && meta.roomCode === room.code)) detachSocket(socket);
    if (room.hostSocketId && room.hostSocketId !== socket.id) evictSocket(room.hostSocketId, room, 'HOST_TAKEN', { reason: 'This room is now open in another tab or window.' });
    room.hostSocketId = socket.id;
    socket.join(room.code);
    socketMeta[socket.id] = { roomCode: room.code, role: 'host' };
    cb && cb({ ok: true, roomCode: room.code, config: room.config, aiEnabled: !!process.env.ANTHROPIC_API_KEY });
    broadcastLobby(room);
    broadcastState(room);
    sendChatSync(socket.id, room, null);
    if (room.phase === 'round_results' && room.lastResultsPayload) {
      emitTo(socket.id, room, 'ROUND_RESULT', room.lastResultsPayload);
    } else if (room.phase === 'game_over' && room.finalPayload) {
      emitTo(socket.id, room, 'GAME_OVER', room.finalPayload);
    }
  });

  // Read-only: lets the join screen show "who's already in this room" (and
  // how full each team is) BEFORE actually joining anything. Works at any
  // phase - browsing doesn't commit to anything, so it's harmless mid-match.
  // A page whose copy of the board got out of step asks for a full one.
  on('SYNC_ME', () => {
    const meta = socketMeta[socket.id];
    const room = meta && rooms[meta.roomCode];
    if (!room || meta.role !== 'player') return;
    resendFull(room, meta.teamId);
    broadcastState(room);
  });

  on('LOOKUP_ROOM', ({ roomCode }, cb) => {
    const room = rooms[roomCode];
    if (!room) return cb && cb({ ok: false, error: 'ROOM_NOT_FOUND' });
    cb &&
      cb({
        ok: true,
        phase: room.phase,
        teams: Object.values(room.teams)
          .filter((t) => !t.isBot)
          .map((t) => ({ teamId: t.teamId, teamName: t.teamName, memberCount: t.members.length, maxMembers: engine.CONFIG.MAX_MEMBERS_PER_TEAM, memberNames: t.members.map((m) => m.memberName) }))
      });
  });

  // Read-only "broadcast" join - the classroom-projector screen. No teamId,
  // no host privileges: just a socket that watches the same public state
  // everyone already sees on the live ticker.
  on('SPECTATE_ROOM', ({ roomCode }, cb) => {
    const room = rooms[roomCode];
    if (!room) return cb({ ok: false, error: 'ROOM_NOT_FOUND' });
    const meta = socketMeta[socket.id];
    if (!(meta && meta.role === 'spectator' && meta.roomCode === room.code)) detachSocket(socket);
    socket.join(room.code);
    socketMeta[socket.id] = { roomCode: room.code, role: 'spectator' };
    room.spectatorSocketIds = room.spectatorSocketIds || new Set();
    room.spectatorSocketIds.add(socket.id);
    cb && cb({ ok: true, roomCode: room.code });
    broadcastState(room);
    sendChatSync(socket.id, room, null); // activity feed backlog for a late-opened projector
    if (room.phase === 'round_results' && room.lastResultsPayload) {
      emitTo(socket.id, room, 'ROUND_RESULT', room.lastResultsPayload);
    } else if (room.phase === 'game_over' && room.finalPayload) {
      emitTo(socket.id, room, 'GAME_OVER', room.finalPayload);
    }
  });

  on('JOIN_ROOM', ({ roomCode, teamName, teamId, memberId, memberName }, cb) => {
    const room = rooms[roomCode];
    if (!room) return cb({ ok: false, error: 'ROOM_NOT_FOUND' });
    const meta = socketMeta[socket.id];
    const here = meta && meta.role === 'player' && meta.roomCode === room.code ? meta : null;

    function finishJoin(team, mId) {
      resendFull(room, team.teamId);
      socket.join(room.code);
      socketMeta[socket.id] = { roomCode: room.code, teamId: team.teamId, memberId: mId, role: 'player' };
      const seat = findMember(team, mId);
      cb({ ok: true, teamId: team.teamId, memberId: mId, pid: seat ? seat.pid : null, memberName: seat ? seat.memberName : null, teamName: team.teamName, roomCode: room.code, phase: room.phase });
      broadcastLobby(room);
      broadcastState(room);
      sendChatSync(socket.id, room, team);
      // Round-by-round history for the live price chart/watchlist sparklines
      // - without this, a reconnect mid-match would show a chart with a gap
      // for every round that happened before the reconnect.
      emitTo(socket.id, room, 'HISTORY_SYNC', { history: room.history });
      // Catch up a (re)joining client on whatever already happened - without
      // this, reconnecting mid/after a round showed an empty results/game-
      // over screen, since those only ever populate from their one-shot
      // events, which a fresh STATE_SYNC doesn't resend.
      if (room.phase === 'round_results' && room.lastResultsPayload) {
        emitTo(socket.id, room, 'ROUND_RESULT', room.lastResultsPayload);
      } else if (room.phase === 'game_over' && room.finalPayload) {
        emitTo(socket.id, room, 'GAME_OVER', room.finalPayload);
      }
    }

    // Reopening a seat (refresh, reconnect, another tab). The secret memberId
    // proves it is yours. A page that still holds it is told it moved.
    if (teamId && memberId) {
      const team = room.teams[teamId];
      const member = team && !team.isBot ? findMember(team, memberId) : null;
      if (!member) return cb({ ok: false, error: 'SEAT_GONE' });
      if (!(here && here.memberId === member.memberId)) detachSocket(socket);
      if (member.socketId && member.socketId !== socket.id) evictSocket(member.socketId, room, 'SEAT_TAKEN', { reason: 'Your seat is now open in another tab or on another device.' });
      member.socketId = socket.id;
      member.connected = true;
      member.offlineSince = null;
      return finishJoin(team, member.memberId);
    }

    // Asking for a new seat while already holding one in this room: the same
    // request twice (double tap) gets the same seat back; anything else is
    // a switch, so the old seat is given up first.
    if (here) {
      const cur = room.teams[here.teamId];
      const seat = cur && findMember(cur, here.memberId);
      const wanted = teamId ? teamId === here.teamId : String(teamName || '').replace(/\s+/g, ' ').trim().slice(0, 24) === (cur && cur.teamName);
      if (seat && wanted) return finishJoin(cur, seat.memberId);
      detachSocket(socket, { release: true });
    } else {
      detachSocket(socket);
    }

    if (teamId) {
      const team = room.teams[teamId];
      if (!team || team.isBot) return cb({ ok: false, error: 'TEAM_GONE' });
      // Joining an EXISTING team as a brand-new teammate. Allowed at any
      // phase, including mid-match - unlike spawning a whole new team,
      // adding a hand to a company that's already playing doesn't touch
      // production/investment history or game balance.
      if (team.members.length >= engine.CONFIG.MAX_MEMBERS_PER_TEAM && !evictStaleSeat(room, team)) {
        return cb({ ok: false, error: 'TEAM_FULL' });
      }
      const newMemberId = addMember(team, socket.id, memberName);
      return finishJoin(team, newMemberId);
    }

    // Creating a brand-new team - lobby only, same reasoning as above but
    // in reverse: a fresh team has no inventory/investment yet, so it can
    // only start fair at the top of a match.
    if (room.phase !== 'lobby') {
      return cb({ ok: false, error: 'GAME_IN_PROGRESS' });
    }
    if (Object.keys(room.teams).length >= room.config.maxTeams && !evictStaleTeam(room)) {
      return cb({ ok: false, error: 'ROOM_FULL' });
    }
    const id = genId('team');
    const base = String(teamName || '').replace(/\s+/g, ' ').trim().slice(0, 24) || `Team ${Object.keys(room.teams).length + 1}`;
    const taken = new Set(Object.values(room.teams).map((t) => t.teamName));
    let candidate = base;
    let suffix = 1;
    while (taken.has(candidate)) {
      suffix += 1;
      candidate = `${base} ${suffix}`;
    }
    const team = createTeamState(id, candidate, room.config.startingCapital);
    room.teams[id] = team;
    // Team name and the creator's own name are separate fields on the
    // create form. The team name is only a fallback for older clients that
    // don't send memberName.
    const newMemberId = addMember(team, socket.id, memberName || candidate);
    finishJoin(team, newMemberId);
  });

  // A player leaving mid-member (this specific person exits their seat -
  // if teammates remain, the company keeps going exactly as before). Now
  // allowed at ANY phase, including mid-round: leaving doesn't touch the
  // team's game state (capital/inventory/price), it just removes one
  // person's seat, so it's no more disruptive than that person simply
  // disconnecting - which was already always allowed.
  on('LEAVE_ROOM', ({ roomCode, teamId, memberId }, cb) => {
    const meta = socketMeta[socket.id];
    // This page's own seat.
    if (meta && meta.role === 'player' && (!roomCode || meta.roomCode === roomCode)) {
      detachSocket(socket, { release: true });
      return cb({ ok: true });
    }
    // A seat this page can prove is its own (its secret memberId), e.g. when
    // Leave is pressed while the page is still reconnecting.
    const room = rooms[roomCode];
    const team = room && typeof teamId === 'string' ? room.teams[teamId] : null;
    const seat = team && typeof memberId === 'string' ? findMember(team, memberId) : null;
    if (!seat) return cb({ ok: false });
    if (seat.socketId && seat.socketId !== socket.id) evictSocket(seat.socketId, room, 'SEAT_CLOSED', { reason: 'You left this game from another tab.' });
    socket.leave(room.code);
    releaseSeat(room, team, seat.memberId);
    broadcastLobby(room);
    broadcastState(room);
    maybeAdvance(room);
    cb({ ok: true });
  });

  // Every team action is attributed to the person (socket) who sent it.
  // It also doubles as an auth check: a socket that isn't seated on this
  // team can no longer act for it just by knowing its teamId.
  function actingMember(team) {
    return findMemberBySocket(team, socket.id) || null;
  }

  function creditChat(room, member, channel) {
    if (channel === 'team') member.stats.teamMsgs += 1;
    else member.stats.globalMsgs += 1;
    if (room.phase !== 'round_active') return; // lobby small talk doesn't count
    const value = channel === 'team' ? CONTRIB_POINTS.teamMsg : CONTRIB_POINTS.globalMsg;
    const add = Math.min(value, Math.max(0, CONTRIB_POINTS.chatCapPerRound - (member.roundChatPts || 0)));
    member.roundChatPts = (member.roundChatPts || 0) + add;
    member.stats.chatPoints = Math.round((member.stats.chatPoints + add) * 100) / 100;
  }
  // What a captain's client sends back to TEAM_PICK when "Use" is pressed.
  function rawFor(stage, value) {
    if (stage === 'produce') return { extra: value.extra };
    if (stage === 'pricing') return value.sell === undefined && value.qty != null ? { price: value.price, qty: value.qty } : { price: value.price, sell: value.sell || null };
    return value;
  }
  function captainBlocked(team) {
    const c = actingCaptain(team);
    return 'Only the captain' + (c ? ' (' + c.memberName + ')' : '') + ' can confirm. Your pick goes to them as a proposal.';
  }

  // ---- Pick: the captain's tap is the team's pick; anyone else's tap is a
  // proposal (shown in the team chat with a Use button for the captain).
  on('TEAM_PICK', ({ roomCode, teamId, choice }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active' || !DECISION_STAGES.includes(room.stage)) return reply({ ok: false, error: 'Nothing to decide right now.' });
    const member = actingMember(team);
    if (!member) return reply({ ok: false, error: 'You are not on this team.' });
    if (room.stage === 'pricing' ? team.locked : team.ready) return reply({ ok: false, error: 'Your captain already confirmed this phase.' });
    const parsed = parseChoice(room, team, room.stage, choice);
    if (parsed.error) return reply({ ok: false, error: parsed.error });
    const props = stageProposals(room, team);
    const now = Date.now();
    if (isCaptain(team, member)) {
      team.pick = { choice: parsed.choice, value: parsed.value, memberName: member.memberName, at: now };
      team.pickFirstAt[parsed.choice] = team.pickFirstAt[parsed.choice] || now;
      if (room.stage === 'pricing') applyOffer(room, team, parsed.value); // on the live board at once
      reply({ ok: true, as: 'captain', value: parsed.value, note: parsed.clamped || null });
    } else {
      const prev = props[member.memberId];
      if (!prev || prev.choice !== parsed.choice) {
        props[member.memberId] = { memberId: member.memberId, memberName: member.memberName, choice: parsed.choice, value: parsed.value, at: now };
        member.stats.proposals += 1;
        if (!member.lastProposalMsgAt || now - member.lastProposalMsgAt > 1500) {
          member.lastProposalMsgAt = now;
          postTeamNotice(room, team, `${member.memberName} proposes ${choiceLabel(room.stage, parsed, team, room)}`, {
            kind: 'proposal',
            name: member.memberName,
            proposal: { stage: room.stage, round: room.round, choice: parsed.choice, raw: rawFor(room.stage, parsed.value), label: choiceLabel(room.stage, parsed, team, room) }
          });
        }
      }
      reply({ ok: true, as: 'proposal', value: parsed.value, note: parsed.clamped || null });
    }
    broadcastState(room);
  });

  // ---- Confirm: only the captain. Optionally carries the final choice.
  on('STAGE_CONFIRM', ({ roomCode, teamId, choice }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active' || !room.stage) return reply({ ok: false, error: 'Nothing to confirm right now.' });
    const member = actingMember(team);
    if (!member) return reply({ ok: false, error: 'You are not on this team.' });
    const stage = room.stage;
    if (stage === 'pricing' ? team.locked : team.ready) return reply({ ok: false, error: 'Already confirmed.' });
    if (!isCaptain(team, member)) return reply({ ok: false, error: captainBlocked(team) });
    if (choice != null && DECISION_STAGES.includes(stage)) {
      const parsed = parseChoice(room, team, stage, choice);
      if (parsed.error) return reply({ ok: false, error: parsed.error });
      stageProposals(room, team);
      team.pick = { choice: parsed.choice, value: parsed.value, memberName: member.memberName, at: Date.now() };
      team.pickFirstAt[parsed.choice] = team.pickFirstAt[parsed.choice] || Date.now();
    }
    if (stage === 'invest' && team.pick && team.pick.value !== 'none' && !engine.canAffordUpgrade(team.capital, upgradePlanCost(room, team, team.pick.value))) {
      return reply({ ok: false, error: 'Not enough cash or credit for that any more. Pick again.' });
    }
    const c = commitStage(room, team, stage, member);
    if (stage === 'pricing') lockTeam(room, team, member);
    if (DECISION_STAGES.includes(stage)) postTeamNotice(room, team, `Captain ${member.memberName} confirmed: ${c ? choiceLabel(stage, c, team, room) : stage === 'pricing' ? '$' + team.price + ' for ' + team.quantity + ' chips' : stage === 'invest' ? 'No upgrade' : 'No extra chips'}`, { kind: 'confirm' });
    reply({ ok: true });
    broadcastState(room);
    maybeAdvance(room);
  });
  // Older clients: "ready" in the briefing = confirm.
  on('STAGE_READY', ({ roomCode, teamId }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active' || room.stage !== 'briefing') return reply({ ok: false });
    const member = actingMember(team);
    if (!member) return reply({ ok: false });
    if (!isCaptain(team, member)) return reply({ ok: false, error: captainBlocked(team) });
    team.ready = true;
    reply({ ok: true });
    broadcastState(room);
    maybeAdvance(room);
  });

  // ---- Investor -------------------------------------------------------------
  on('STAKE_BUY', ({ roomCode, teamId, targetTeamId, amount }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team) return reply({ ok: false, error: 'Team not found.' });
    const member = actingMember(team);
    if (!member) return reply({ ok: false, error: 'You are not on this team.' });
    if (!isInvestor(team, member)) {
      const inv = actingInvestor(team);
      return reply({ ok: false, error: 'Only your investor' + (inv ? ' (' + inv.memberName + ')' : '') + ' can buy stakes.' });
    }
    const result = buyStake(room, team, room.teams[targetTeamId], amount, member);
    if (result.ok) postTeamNotice(room, team, `${member.memberName} invested ${fmtMoney(result.amount)} in ${room.teams[targetTeamId].teamName} (now ${result.pct}%)`, { kind: 'confirm' });
    reply(result);
    if (result.ok) broadcastState(room);
  });
  on('STAKE_SELL', ({ roomCode, teamId, targetTeamId, pct }, cb) => {
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team) return cb({ ok: false, error: 'Team not found.' });
    const member = actingMember(team);
    if (!member) return cb({ ok: false, error: 'You are not on this team.' });
    if (!isInvestor(team, member)) return cb({ ok: false, error: 'Only your investor can sell stakes.' });
    const target = typeof targetTeamId === 'string' ? room.teams[targetTeamId] : null;
    const result = sellStake(room, team, target, pct, member);
    if (result.ok) postTeamNotice(room, team, `${member.memberName} sold ${result.pct}% of ${target.teamName} for ${fmtMoney(result.payout)}`, { kind: 'confirm' });
    cb(result);
    if (result.ok) broadcastState(room);
  });
  on('STAKE_BUYBACK', ({ roomCode, teamId, holderId, pct }, cb) => {
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team) return cb({ ok: false, error: 'Team not found.' });
    const member = actingMember(team);
    if (!member) return cb({ ok: false, error: 'You are not on this team.' });
    if (!isInvestor(team, member)) return cb({ ok: false, error: 'Only your investor can buy shares back.' });
    const result = buybackStake(room, team, holderId, pct, member);
    if (result.ok) postTeamNotice(room, team, `${member.memberName} bought back ${result.pct}% of your company for ${fmtMoney(result.cost)}`, { kind: 'confirm' });
    cb(result);
    if (result.ok) broadcastState(room);
  });
  on('INVESTOR_DONE', ({ roomCode, teamId, done }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active') return reply({ ok: false });
    const member = actingMember(team);
    if (!member || !isInvestor(team, member)) return reply({ ok: false, error: 'Only your investor can do that.' });
    team.investorDone = done !== false;
    reply({ ok: true });
    broadcastState(room);
    maybeAdvance(room);
  });
  // The captain hands the investor job to another teammate.
  on('SET_INVESTOR', ({ roomCode, teamId, pid }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team) return reply({ ok: false, error: 'Team not found.' });
    const member = actingMember(team);
    if (!member || (member.memberId !== team.captainId && !isCaptain(team, member))) return reply({ ok: false, error: 'Only the captain can choose the investor.' });
    const target = team.members.find((m) => m.pid === pid);
    if (!target) return reply({ ok: false, error: 'That player is no longer on the team.' });
    if (target.memberId === team.captainId) return reply({ ok: false, error: 'The captain cannot also be the investor.' });
    team.investorId = target.memberId;
    reply({ ok: true });
    postTeamNotice(room, team, `${target.memberName} is now the team's investor`, { kind: 'confirm' });
    broadcastLobby(room);
    broadcastState(room);
  });

  // ---- Strategy draft: the captain picks and locks; teammates propose.
  on('DRAFT_PICK', ({ roomCode, teamId, strategy, lock }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'draft' || room.draftRevealed) return reply({ ok: false, error: 'The draft is closed.' });
    const member = actingMember(team);
    if (!member) return reply({ ok: false, error: 'You are not on this team.' });
    if (team.draftLocked) return reply({ ok: false, error: 'Your card is already locked.' });
    const captain = isCaptain(team, member);
    const now = Date.now();
    if (strategy != null) {
      if (!isStrategy(strategy)) return reply({ ok: false, error: 'Unknown card.' });
      if (captain) {
        team.draftPick = strategy;
        team.strategy = strategy;
        team.strategyBy = member.memberName;
        team.draftPickFirstAt = team.draftPickFirstAt || {};
        team.draftPickFirstAt[strategy] = team.draftPickFirstAt[strategy] || now;
      } else {
        team.draftProposals = team.draftProposals || {};
        const prev = team.draftProposals[member.memberId];
        if (!prev || prev.choice !== strategy) {
          team.draftProposals[member.memberId] = { memberId: member.memberId, memberName: member.memberName, choice: strategy, value: strategy, at: now };
          member.stats.proposals += 1;
          if (!member.lastProposalMsgAt || now - member.lastProposalMsgAt > 1500) {
            member.lastProposalMsgAt = now;
            postTeamNotice(room, team, `${member.memberName} proposes ${STRATEGIES[strategy].name}`, {
              kind: 'proposal',
              name: member.memberName,
              proposal: { stage: 'draft', round: 0, choice: strategy, raw: strategy, label: STRATEGIES[strategy].name }
            });
          }
        }
      }
    }
    if (lock) {
      if (!captain) return reply({ ok: false, error: captainBlocked(team) });
      if (!team.draftPick) return reply({ ok: false, error: 'Pick a card first.' });
      team.draftLocked = true;
      // credit the teammate who suggested this card first (before the captain picked it)
      const before = (team.draftPickFirstAt || {})[team.draftPick] || Infinity;
      const first = Object.values(team.draftProposals || {})
        .filter((p) => p.choice === team.draftPick && p.at < before && p.memberId !== member.memberId)
        .sort((a, b) => a.at - b.at)[0];
      const m = first && findMember(team, first.memberId);
      if (m) {
        m.stats.adopted += 1;
        logContribution(room, m, 'adopted', `Team went with your proposal: ${STRATEGIES[team.draftPick].name}`);
      } else if (team.members.length > 1) {
        member.stats.adopted += 1; // the captain's own call
      }
      member.stats.confirms += 1;
      logContribution(room, member, 'confirm', `Locked the ${STRATEGIES[team.draftPick].name} card`);
      postTeamNotice(room, team, `Captain ${member.memberName} locked ${STRATEGIES[team.draftPick].name}`, { kind: 'confirm' });
    }
    reply({ ok: true, as: captain ? 'captain' : 'proposal' });
    broadcastState(room);
    maybeFinishDraft(room);
  });

  on('CHAT_MESSAGE', ({ roomCode, teamId, channel, text }) => {
    const room = rooms[roomCode];
    if (!room || text == null || typeof text === 'object' || !String(text).trim()) return;
    const trimmed = String(text).replace(/\s+/g, ' ').trim().slice(0, 240);
    // Flood guard: at most 6 messages in 4 seconds from one connection.
    const now = Date.now();
    socket.chatTimes = (socket.chatTimes || []).filter((t) => now - t < 4000);
    if (socket.chatTimes.length >= 6) {
      io.to(socket.id).emit('CHAT_BLOCKED', { reason: 'Slow down: too many messages at once.' });
      return;
    }
    socket.chatTimes.push(now);
    if (engine.containsProfanity(trimmed)) {
      io.to(socket.id).emit('CHAT_BLOCKED', { reason: 'Message blocked - please keep the chat appropriate.' });
      return;
    }
    const sender = teamId ? room.teams[teamId] : null;

    // ---- Team channel: private to this team, any connected member can post ----
    if (channel === 'team') {
      if (!sender) return; // only real teams have a private channel (not HOST)
      const member = findMemberBySocket(sender, socket.id);
      if (!member) return; // must actually be on this team to post here
      const msg = { id: genId('msg'), channel: 'team', kind: 'chat', name: member.memberName, team: sender.teamName, text: trimmed, at: Date.now() };
      sender.chatLog = sender.chatLog || [];
      sender.chatLog.push(msg);
      if (sender.chatLog.length > 150) sender.chatLog.shift();
      creditChat(room, member, 'team');
      sender.members.forEach((m) => {
        if (m.socketId && m.connected) emitTo(m.socketId, room, 'CHAT_MESSAGE', msg);
      });
      return;
    }

    // ---- All-teams channel: anyone in the room may post (as "Team · Name"),
    // with a short cool-down so one person can't flood it.
    let name = 'HOST';
    let actor = null;
    if (sender) {
      const member = findMemberBySocket(sender, socket.id);
      if (!member) return;
      const now = Date.now();
      if (member.lastGlobalAt && now - member.lastGlobalAt < 2000) {
        io.to(socket.id).emit('CHAT_BLOCKED', { reason: 'One message every 2 seconds in All teams.' });
        return;
      }
      member.lastGlobalAt = now;
      name = sender.teamName;
      actor = member.memberName;
      creditChat(room, member, 'global');
    } else if (socket.id !== room.hostSocketId) {
      return; // only the host may post without a team
    }
    postGlobalMessage(room, { name, text: trimmed, kind: 'chat', teamId: sender ? sender.teamId : null, actor });
  });

  // The economy and the timings are fixed (the bots and the balance are
  // tuned for them). The host can only set room size and two switches,
  // before the match starts.
  on('HOST_UPDATE_CONFIG', ({ roomCode, config }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId || !config || room.phase !== 'lobby') return;
    if (config.lockBonus != null) room.config.lockBonus = !!config.lockBonus;
    if (config.strategyDraft != null) room.config.strategyDraft = !!config.strategyDraft;
    if (config.practiceRound != null) room.config.practiceRound = !!config.practiceRound;
    if (config.maxTeams != null) room.config.maxTeams = Math.min(8, Math.max(3, Math.round(Number(config.maxTeams)) || 8));
    broadcastLobby(room);
    broadcastState(room);
  });

  on('HOST_ADD_BOT', ({ roomCode, strategy }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId || room.phase !== 'lobby') return;
    if (Object.keys(room.teams).length >= room.config.maxTeams) return;
    // Bots keep the chip-company-flavored names on purpose - it's the one
    // place those identities still make sense, now that human teams pick
    // their own plain team name instead of a cosmetic company skin.
    const label = strategy === 'tech' ? 'NVIDIA-Bot' : strategy === 'capacity' ? 'TSMC-Bot' : 'Samsung-Bot';
    const taken = new Set(Object.values(room.teams).map((t) => t.teamName));
    let name = label;
    let n = 1;
    while (taken.has(name)) {
      n += 1;
      name = `${label} ${n}`;
    }
    const id = genId('bot');
    room.teams[id] = createTeamState(id, name, room.config.startingCapital, true, ['tech', 'capacity', 'balanced'].includes(strategy) ? strategy : 'balanced');
    broadcastLobby(room);
    broadcastState(room);
  });

  on('HOST_KICK_TEAM', ({ roomCode, teamId }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    const team = room.teams[teamId];
    if (team) {
      team.members.forEach((m) => {
        if (m.socketId) evictSocket(m.socketId, room, 'KICKED', { reason: 'The host removed you from this room.' });
      });
    }
    delete room.teams[teamId];
    if (room.valueCandles) delete room.valueCandles[teamId];
    Object.values(room.teams).forEach((t) => {
      if (t.shareholders) delete t.shareholders[teamId];
    });
    broadcastLobby(room);
    broadcastState(room);
  });

  // Closes the room outright: every connected player/host gets a heads-up,
  // then the room is wiped from memory. This is the fix for "host removes
  // the room but the player is still stuck in it" - previously there was no
  // explicit close, so a connected client just never heard about it.
  on('HOST_DESTROY_ROOM', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    closeRoom(room, 'The host has closed this room.');
  });

  on('HOST_START_GAME', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId || room.phase !== 'lobby') return;
    if (Object.keys(room.teams).length < 3) return; // GDD 2.2: minimum 3 teams
    // Investing is on only if every human company has two or more players.
    room.investingEnabled = investingWouldBeOn(room);
    postGlobalMessage(room, {
      name: 'MARKET',
      kind: 'system',
      actionType: 'investing',
      text: room.investingEnabled
        ? `Investing is on: from round ${engine.CONFIG.STAKE.FIRST_ROUND}, each company's investor can buy stakes in companies worth more than theirs.`
        : 'Investing is off this match: at least one company has a single player.'
    });
    room.practiceDone = false;
    if (room.config.practiceRound) {
      // practice first (round 0, slower, calm news); then reset and play
      room.practice = true;
      postGlobalMessage(room, { name: 'MARKET', kind: 'system', actionType: 'practice', text: 'Practice round: try every step. Nothing in this round counts; everything resets before round 1.' });
      return startRound(room);
    }
    if (room.config.strategyDraft !== false) startDraft(room);
    else startRound(room);
  });

  on('HOST_NEXT_ROUND', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId || room.phase !== 'round_results') return;
    if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);
    if (room.practice) endPractice(room);
    else if (room.round >= engine.CONFIG.ROUNDS) endGame(room);
    else startRound(room);
  });

  on('HOST_PAUSE_TIMER', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    room.paused = true;
    broadcastState(room);
  });

  on('HOST_RESUME_TIMER', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    room.paused = false;
    broadcastState(room);
  });

  on('HOST_FORCE_SKIP', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    if (room.phase === 'draft') return finishDraft(room);
    if (room.phase !== 'round_active') return;
    endStage(room); // skips the current phase; in pricing this resolves the round
  });

  on('HOST_RESET_GAME', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    resetRoom(room);
  });

  on('disconnect', () => {
    // Only this page's own seat goes offline - if the seat has already moved
    // to a newer connection (phones often reconnect before the old one is
    // noticed as dead), it is left alone.
    detachSocket(socket);
  });
});

// ---- Many independent hosts, many independent rooms ----------------------
// Nothing extra is needed to support this: every HOST_CREATE_ROOM call runs
// genRoomCode() fresh and adds a brand new entry to `rooms`, keyed by that
// random code. Two hosts on opposite sides of the world calling it at the
// same moment get two different codes and two completely separate game
// states (own teams, own timer, own history) - there is no shared/global
// game anywhere in this file. The only shared thing is server memory, which
// is why the cleanup sweep below matters once this runs 24/7 for strangers.

const STALE_ROOM_MS = 30 * 60 * 1000; // 30 minutes with nobody connected
setInterval(() => {
  const now = Date.now();
  Object.keys(rooms).forEach((code) => {
    const room = rooms[code];
    const hostConnected = !!room.hostSocketId;
    const anyPlayerConnected = Object.values(room.teams).some((t) => teamIsConnected(t));
    const idleTooLong = now - room.lastActivityAt > STALE_ROOM_MS;
    if (!hostConnected && !anyPlayerConnected && idleTooLong) closeRoom(room);
  });
}, 5 * 60 * 1000); // sweep every 5 minutes

// Last line of defence. Every room lives in this one process, so one bad
// event must never take the whole class down: log it and keep serving.
process.on('uncaughtException', (err) => logError('uncaught exception', err));
process.on('unhandledRejection', (err) => logError('unhandled rejection', err));
// Render stops the old server with SIGTERM on every deploy: exit cleanly.
['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => process.exit(0)));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`MSX server running at http://localhost:${PORT}`);
  console.log(`Host dashboard:                 http://localhost:${PORT}/host`);
});
