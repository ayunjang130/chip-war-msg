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

const app = express();
const server = http.createServer(app);
const io = new Server(server);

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
const rooms = {};
// socket.id -> { roomCode, teamId?, memberId?, role: 'player' | 'host' }
const socketMeta = {};

const FINAL_RESULTS_MS = 9000; // last round: settlement on screen this long, then final standings
const NEXT_ROUND_DELAY_MS = 20000; // auto-advance this long after results, host can skip it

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
  let cleanName = (memberName || '').trim().slice(0, 24) || `Member ${team.members.length + 1}`;
  // Two teammates can't share a display name - contribution tracking is
  // shown by name, so "Alex" and "Alex" would be unreadable.
  const taken = new Set(team.members.map((m) => m.memberName.toLowerCase()));
  const base = cleanName;
  let n = 1;
  while (taken.has(cleanName.toLowerCase())) {
    n += 1;
    cleanName = `${base} ${n}`;
  }
  team.members.push({ memberId, socketId, memberName: cleanName, connected: true, joinedAt: Date.now(), stats: newContributionStats(), log: [], roundEditPts: 0, roundChatPts: 0 });
  normalizeRoles(team);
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
  finalPrice: 3, // your number was the one locked in
  finalQty: 2,
  finalProduction: 2, // your extra-production order was the one made
  upgrade: 4, // each Tech/Capacity purchase that wasn't undone
  lockIn: 3,
  editEach: 0.1, // per actual change to price/quantity...
  editCapPerRound: 2, // ...capped per round
  teamMsg: 0.5,
  globalMsg: 1,
  chatCapPerRound: 3
});
function newContributionStats() {
  return { priceEdits: 0, qtyEdits: 0, prodEdits: 0, finalPrice: 0, finalQty: 0, finalProduction: 0, techBuys: 0, capBuys: 0, investSpent: 0, undos: 0, lockIns: 0, teamMsgs: 0, globalMsgs: 0, editPoints: 0, chatPoints: 0 };
}
function contributionBreakdown(stats) {
  const s = stats || newContributionStats();
  const pricing = s.finalPrice * CONTRIB_POINTS.finalPrice + s.finalQty * CONTRIB_POINTS.finalQty + (s.finalProduction || 0) * CONTRIB_POINTS.finalProduction + s.editPoints;
  const investment = (s.techBuys + s.capBuys) * CONTRIB_POINTS.upgrade;
  const execution = s.lockIns * CONTRIB_POINTS.lockIn;
  const communication = s.chatPoints;
  const r = (x) => Math.round(x * 10) / 10;
  return { total: r(pricing + investment + execution + communication), pricing: r(pricing), investment: r(investment), execution: r(execution), communication: r(communication) };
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
    stats: { ...member.stats, investSpent: Math.round(member.stats.investSpent) },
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

// ---- Team "leader" (GDD extension: team-private + all-teams channels) ----
// No stored/assignable field on purpose - the leader is always just
// "whichever of this team's members is currently connected, earliest in
// the roster" (falling back to the first member at all if nobody's
// connected). That means leadership auto-hands-off the moment the current
// leader disconnects, instead of a classroom negotiation going silent
// because the one person who could speak for the team stepped away.
function getTeamLeader(team) {
  if (!team || !team.members || team.members.length === 0) return null;
  return team.members.find((m) => m.connected) || team.members[0];
}
function isTeamLeader(team, memberId) {
  const leader = getTeamLeader(team);
  return !!leader && !!memberId && leader.memberId === memberId;
}

// ---- Team roles ------------------------------------------------------------
// Members pick their own role. The set of roles depends on how many people
// are on the team, so every member always has a real job:
//   1 member : Chief Executive (everything)
//   2 members: Sales Lead | Operations Lead (investment + production)
//   3 members: Sales Lead | Investment Lead | Production Lead
//   4 members: Sales Lead | Investment Lead | Production Lead | Market Intelligence
// Permissions: price (price + quantity + proposals), lock, invest,
// production, global (post in the All Teams channel).
// A role nobody has picked, or whose holder is offline, is covered by the
// team lead (the creator, or the earliest connected member) so the
// company is never stuck.
const ROLE_INFO = {
  ceo: { name: 'Chief Executive', desc: 'Runs the whole company: pricing, investment, production and negotiation.' },
  sales: { name: 'Sales Lead', desc: 'Sets unit price and offer quantity, reviews proposals and locks in the order.' },
  operations: { name: 'Operations Lead', desc: 'Buys Tech and Capacity upgrades and schedules production.' },
  investment: { name: 'Investment Lead', desc: 'Buys and reverses Tech and Capacity upgrades.' },
  production: { name: 'Production Lead', desc: 'Schedules additional production each round.' },
  intel: { name: 'Market Intelligence', desc: 'Speaks for the company in the All Teams channel and tracks rival moves.' }
};
function roleSet(n) {
  if (n <= 1) return [{ key: 'ceo', perms: ['price', 'lock', 'invest', 'production', 'global'] }];
  if (n === 2) return [{ key: 'sales', perms: ['price', 'lock', 'global'] }, { key: 'operations', perms: ['invest', 'production'] }];
  if (n === 3) return [{ key: 'sales', perms: ['price', 'lock', 'global'] }, { key: 'investment', perms: ['invest'] }, { key: 'production', perms: ['production'] }];
  return [{ key: 'sales', perms: ['price', 'lock'] }, { key: 'investment', perms: ['invest'] }, { key: 'production', perms: ['production'] }, { key: 'intel', perms: ['global'] }];
}
// Keep picks valid when the team grows or shrinks: a pick that still
// exists stays; operations <-> investment carry over; anything else is
// released so the member can choose again.
function normalizeRoles(team) {
  if (!team || team.isBot) return;
  team.roles = team.roles || {};
  const keys = roleSet(team.members.length).map((r) => r.key);
  const carry = { operations: 'investment', investment: 'operations', production: 'operations' };
  const taken = new Set();
  const next = {};
  team.members.forEach((m) => {
    let k = team.roles[m.memberId];
    if (!k) return;
    if (!keys.includes(k)) k = carry[k] && keys.includes(carry[k]) ? carry[k] : null;
    if (k && !taken.has(k)) {
      next[m.memberId] = k;
      taken.add(k);
    }
  });
  if (team.members.length === 1) next[team.members[0].memberId] = 'ceo';
  team.roles = next;
}
function roleKeyFor(team, perm) {
  const r = roleSet(team.members.length).find((x) => x.perms.includes(perm));
  return r ? r.key : null;
}
function roleHolder(team, key) {
  const mid = Object.keys(team.roles || {}).find((id) => team.roles[id] === key);
  const m = mid ? findMember(team, mid) : null;
  return m && m.connected ? m : getTeamLeader(team);
}
function canAct(team, member, perm) {
  if (!team || !member) return false;
  if (team.members.length <= 1) return true;
  const key = roleKeyFor(team, perm);
  if (!key) return false;
  const h = roleHolder(team, key);
  return !!h && h.memberId === member.memberId;
}
function permsFor(team, member) {
  const out = {};
  ['price', 'lock', 'invest', 'production', 'global'].forEach((p) => (out[p] = canAct(team, member, p)));
  return out;
}
// Public role list: names only, never memberIds (memberId is a secret).
function publicRoles(team) {
  if (!team || team.isBot) return [];
  return roleSet(team.members.length).map((r) => {
    const mid = Object.keys(team.roles || {}).find((id) => team.roles[id] === r.key);
    const m = mid ? findMember(team, mid) : null;
    const eff = roleHolder(team, r.key);
    return {
      key: r.key,
      name: ROLE_INFO[r.key].name,
      desc: ROLE_INFO[r.key].desc,
      perms: r.perms,
      holderName: m ? m.memberName : null,
      holderConnected: m ? !!m.connected : false,
      actingName: eff ? eff.memberName : null // who actually acts right now
    };
  });
}
function roleOfMember(team, member) {
  const k = team.roles && team.roles[member.memberId];
  return k ? ROLE_INFO[k].name : null;
}

// ---- Sealed final window ---------------------------------------------------
// For the last N seconds of a round every player sees rival figures frozen
// as they were when the window opened. Enforced here, on the server, so a
// modified client can't peek. The host still sees everything.
function sealedSecondsFor(room) {
  const s = Number(room.config.sealedSeconds);
  if (!s || s <= 0) return 0;
  return Math.max(5, Math.min(s, Math.floor(stageSeconds(room, 'pricing') / 3)));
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
        quantity: t.quantity,
        inventory: t.inventory,
        extraProduction: Math.min(t.extraProduction || 0, maxExtraProduction(room, t)),
        techLevel: t.techLevel,
        capacityLevel: t.capacityLevel
      }
    };
  });
  snap.kind = 'pricing';
  room.sealed = snap;
  io.to(room.code).emit('MARKET_SEALED', { seconds: room.timeLeft });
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
    inventory: engine.CONFIG.INITIAL_INVENTORY,
    techLevel: engine.CONFIG.INITIAL_TECH,
    capacityLevel: engine.CONFIG.INITIAL_CAPACITY,
    price: 50,
    quantity: 0,
    locked: false,
    lockOrder: 0,
    lockBonus: 0,
    roles: {}, // memberId -> role key (see ROLE SETS below)
    lastRoundPrice: 50,
    // Snapshot of levels at the START of the current round + a stack of what
    // was paid for each purchase made THIS round - together these are what
    // let TEAM_UNDO_INVEST reverse only this round's buys, never eating
    // into levels the team already owned before this round began.
    roundStartTechLevel: 0,
    roundStartCapacityLevel: 0,
    techPurchasesThisRound: [], // [{cost, memberId}] - memberId so an undo un-credits the right person
    capacityPurchasesThisRound: [],
    // Who last changed price / quantity THIS round - whoever it is when the
    // round resolves gets credit for "set the final number".
    lastPriceEditor: null,
    lastQtyEditor: null,
    lastProductionEditor: null,
    // Teammates' price/quantity suggestions for the captain this round:
    // [{id, memberId, memberName, price, quantity, status: open|applied|dismissed, at}]
    suggestions: [],
    // ---- production & cost (v3) ----
    upgradeBook: 0, // total paid for upgrades still owned; 50% counts toward Company Value
    producedThisRound: 0, // forced run made at round start
    forcedCostThisRound: 0,
    extraProduction: 0, // extra units ordered this round, produced + paid at resolution
    totals: { revenue: 0, productionCost: 0, upgradeSpend: 0, unitsMade: 0, unitsSold: 0 }
  };
}

function createRoom(hostSocketId) {
  const code = genRoomCode();
  rooms[code] = {
    code,
    hostSocketId,
    teams: {},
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
    config: {
      weights: { ...engine.CONFIG.WEIGHTS_DEFAULT },
      demandPerTeam: engine.CONFIG.DEMAND_PER_TEAM,
      roundTimerSeconds: engine.CONFIG.ROUND_TIMER_SECONDS,
      maxTeams: 8,
      startingCapital: engine.CONFIG.INITIAL_CAPITAL, // Starting Budget, default $5,000
      inflationRatePerRound: 0, // compounds onto upgrade AND production costs each round, 0-0.5
      appleMaxPrice: engine.CONFIG.APPLE_MAX_PRICE, // Apple's walk-away price = the price cap
      marketVolatility: 1, // scales how far each round's shock swings from neutral, 0.5-2.0
      sealedSeconds: engine.CONFIG.SEALED_SECONDS, // final N seconds: rival figures hidden (0 = off)
      lockBonus: true, // +3/+2/+1 Competitive Score for the first three teams to lock in
      strategyDraft: true // pick a company strategy card before round 1
    }
  };
  return rooms[code];
}

// ---- Hidden-information rules (GDD 2.10 / 2.11) --------------------------
// Price, quantity, tech level and capacity level are always public.
// Capital ("cash reserves") is only shown to the owning team and to the host.
function publicTeam(team, viewerTeamId, isPrivileged, room, opts) {
  opts = opts || {};
  const isOwn = team.teamId === viewerTeamId;
  // Sealed window: rivals (and the projector) get the frozen snapshot,
  // with only lock status and connection kept live.
  if (room && isSealed(room) && !isOwn && !isPrivileged && room.sealed.teams[team.teamId]) {
    const snap = room.sealed.teams[team.teamId].pub;
    const leaderNow = getTeamLeader(team);
    return {
      ...snap,
      companyValue: opts.includeValue ? snap.companyValue : null,
      connected: teamIsConnected(team),
      members: team.members.map((m) => ({ memberName: m.memberName, connected: m.connected, isLeader: !!leaderNow && m === leaderNow })),
      locked: team.locked,
      lockBonus: team.lockBonus || 0,
      ready: !!team.ready,
      sealed: true
    };
  }
  const showCapital = isPrivileged || isOwn;
  // isLeader is a boolean, never the raw memberId - memberId doubles as the
  // reconnection secret (see JOIN_ROOM), so it must never leave the server
  // for anyone but its own owning socket.
  const leader = getTeamLeader(team);
  // Per-person contribution is team-internal: your own team and the host
  // see it, rival teams only see names.
  const showContribution = isPrivileged || isOwn;
  return {
    teamId: team.teamId,
    teamName: team.teamName,
    connected: teamIsConnected(team),
    isBot: team.isBot,
    memberCount: team.members.length,
    maxMembers: engine.CONFIG.MAX_MEMBERS_PER_TEAM,
    members: team.members.map((m) => {
      const base = { memberName: m.memberName, connected: m.connected, isLeader: !!leader && m === leader, role: roleOfMember(team, m) };
      return showContribution ? { ...base, contribution: memberContribution(team, m) } : base;
    }),
    roles: publicRoles(team),
    lockBonus: team.lockBonus || 0,
    sealed: false,
    ready: !!team.ready,
    draftLocked: !!team.draftLocked,
    votes: (isOwn || isPrivileged) && room && room.phase === 'round_active' && team.votesKey === room.round + ':' + room.stage ? publicVotes(room, team, team.votes) : null,
    draftVotes: (isOwn || isPrivileged) && room && room.phase === 'draft' ? publicVotes(room, team, team.draftVotes) : null,
    strategy: isOwn || isPrivileged || (room && room.draftRevealed) ? team.strategy || null : null,
    strategyBy: isOwn || isPrivileged ? team.strategyBy || null : null,
    companyValue: isPrivileged || opts.includeValue ? Math.round(engine.calcCompanyValue(team)) : null,
    price: team.price,
    quantity: team.quantity,
    techLevel: team.techLevel,
    capacityLevel: team.capacityLevel,
    inventory: team.inventory,
    locked: team.locked,
    nextTechCost: team.techLevel < engine.CONFIG.TECH_MAX ? roomUpgradeCost(room, 'tech', team.techLevel) : null,
    nextCapacityCost: team.capacityLevel < engine.CONFIG.CAPACITY_MAX ? roomUpgradeCost(room, 'capacity', team.capacityLevel) : null,
    // production (public: rivals can already infer it from the order board)
    unitCost: roomUnitCost(room, team),
    standardCapacity: roomStandardCapacity(room, team),
    maxProduction: roomMaxProduction(room, team),
    producedThisRound: team.producedThisRound || 0,
    forcedCostThisRound: Math.round(team.forcedCostThisRound || 0),
    extraProduction: team.extraProduction || 0,
    maxExtraProduction: maxExtraProduction(room, team),
    extraProductionCost: Math.round(extraProductionQuote(room, team).cost),
    extraOvertimeUnits: extraProductionQuote(room, team).overtime,
    sellable: sellableUnits(room, team),
    canUndoTech: (team.techPurchasesThisRound || []).length > 0,
    canUndoCapacity: (team.capacityPurchasesThisRound || []).length > 0,
    capital: showCapital ? Math.round(team.capital) : null,
    upgradeBook: showCapital ? Math.round(team.upgradeBook || 0) : null,
    // Suggestions are team-internal, like contribution.
    suggestions: showContribution
      ? (team.suggestions || []).map((x) => ({ id: x.id, memberName: x.memberName, price: x.price, quantity: x.quantity, status: x.status }))
      : null
  };
}

function broadcastState(room) {
  room.lastActivityAt = Date.now();
  const teamList = Object.values(room.teams);
  const baseDemandPerTeam = roomDemandPerTeam(room); // config x shock
  const effectiveDemandPerTeam = liveDemandPerTeam(room); // ... x Apple's reaction to current prices
  const totalDemand = effectiveDemandPerTeam * teamList.length;
  const maxPrice = engine.calcMaxPrice(room.config.appleMaxPrice);
  const previewTeams = teamList.map((t) => ({ ...t, extraProduction: Math.min(t.extraProduction || 0, maxExtraProduction(room, t)) }));
  const preview =
    room.phase === 'round_active'
      ? engine.computeLivePreview({ teams: previewTeams, weights: roomWeights(room), demandPerTeam: baseDemandPerTeam })
      : {};

  const sealedNow = isSealed(room);
  teamList.forEach((team) => {
    const connectedMembers = team.members.filter((m) => m.socketId && m.connected);
    if (connectedMembers.length === 0) return;
    // During the sealed window each team's preview uses rivals' frozen
    // figures, so the rank preview can't leak their late changes.
    let myPreview = preview[team.teamId] || null;
    if (sealedNow) {
      const viewTeams = previewTeams.map((t) => viewOf(room, t, team.teamId));
      myPreview = engine.computeLivePreview({ teams: viewTeams, weights: roomWeights(room), demandPerTeam: baseDemandPerTeam })[team.teamId] || null;
    }
    const shownDemand = sealedNow ? room.sealed.demandPerTeam : effectiveDemandPerTeam;
    const payload = {
      round: room.round,
      totalRounds: engine.CONFIG.ROUNDS,
      phase: room.phase,
      timeLeft: room.timeLeft,
      paused: room.paused,
      marketPrice: room.marketPrice,
      maxPrice,
      demandPerTeam: shownDemand,
      baseDemandPerTeam,
      totalDemand: shownDemand * teamList.length,
      roundTimerSeconds: room.config.roundTimerSeconds,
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
      // This round's real scoring weights (config x shock x volatility).
      // Not secret - it's what lets the in-browser analyst run the exact
      // same purchase simulation the server will run.
      weights: roomWeights(room),
      shock: publicShock(room.activeShock, false),
      preview: myPreview,
      teams: teamList.map((t) => publicTeam(t, team.teamId, false, room))
    };
    // Same payload object, fanned out to every device this team currently
    // has connected - any of them can act on it, per the "up to 4 people,
    // one shared company" design. amILeader is the one field that's NOT
    // shared verbatim: it's computed fresh per socket, since exactly one
    // connected member of the team is ever the leader.
    connectedMembers.forEach((m) =>
      io.to(m.socketId).emit('STATE_SYNC', { ...payload, amILeader: isTeamLeader(team, m.memberId), myPerms: permsFor(team, m), myRole: roleOfMember(team, m) })
    );
  });

  if (room.hostSocketId) {
    io.to(room.hostSocketId).emit('STATE_SYNC', {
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
      weights: roomWeights(room),
      shock: publicShock(room.activeShock, true),
      sealed: sealedNow,
      stage: room.stage || null,
      stageLength: room.stageLength || null,
      sealedKind: room.sealed ? room.sealed.kind || 'pricing' : null,
      lastCall: !!room.lastCall,
      strategies: STRATEGIES,
      draftRevealed: !!room.draftRevealed,
      candles: room.valueCandles,
      teams: teamList.map((t) => publicTeam(t, null, true, room))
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
      totalDemand: (sealedNow ? room.sealed.demandPerTeam : effectiveDemandPerTeam) * teamList.length,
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
      teams: teamList.map((t) => publicTeam(t, null, false, room, { includeValue: true }))
    };
    room.spectatorSocketIds.forEach((sid) => io.to(sid).emit('STATE_SYNC', spectatorPayload));
  }
}

function broadcastLobby(room) {
  room.lastActivityAt = Date.now();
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
        members: t.members.map((m) => ({ memberName: m.memberName, connected: m.connected, isLeader: !!leader && m === leader, role: roleOfMember(t, m) })),
        roles: publicRoles(t)
      };
    })
  };
  io.to(room.code).emit('LOBBY_UPDATE', payload);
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
  const shock = room.activeShock;
  const v = room.config.marketVolatility != null ? room.config.marketVolatility : 1;
  if (!shock || v === 1) return shock;
  const dev = (x) => 1 + ((x != null ? x : 1) - 1) * v;
  const b = shock.effects.weightBias || {};
  return {
    ...shock,
    effects: {
      capacityProductionMultiplier: dev(shock.effects.capacityProductionMultiplier),
      techUpgradeCostMultiplier: dev(shock.effects.techUpgradeCostMultiplier),
      capacityUpgradeCostMultiplier: dev(shock.effects.capacityUpgradeCostMultiplier),
      unitCostMultiplier: dev(shock.effects.unitCostMultiplier),
      demandMultiplier: dev(shock.effects.demandMultiplier),
      weightBias: { price: dev(b.price), tech: dev(b.tech), capacity: dev(b.capacity) }
    }
  };
}

function roomWeights(room) {
  return engine.getEffectiveWeights(room.config.weights, getVolatilityAdjustedShock(room));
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
// How many extra units this team may still order this round.
function maxExtraProduction(room, team) {
  return Math.max(0, roomMaxProduction(room, team) - (team.producedThisRound || 0));
}
// Cost of the extra order at the CURRENT unit cost (what will be charged if
// nothing changes before the round resolves).
function extraProductionQuote(room, team) {
  const extra = Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
  return engine.calcProductionCost(extra, team.producedThisRound || 0, roomStandardCapacity(room, team), roomUnitCost(room, team));
}
// Units a team can actually put in front of Apple this round.
function sellableUnits(room, team) {
  return team.inventory + Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
}
// Apple's demand per team right now: shock-adjusted base, then reacting to
// the average price on the board (see engine.calcDemandPerTeam).
function liveDemandPerTeam(room) {
  const base = roomDemandPerTeam(room);
  if (room.phase !== 'round_active') return base;
  const offers = Object.values(room.teams).map((t) => ({ price: t.price, quantity: Math.min(t.quantity, sellableUnits(room, t)) }));
  return engine.calcDemandPerTeam(base, offers);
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
    "demandMultiplier": number 0.6-1.8 (1 = no change; scales how many chips Apple buys this round),
    "weightBias": { "price": number 0.5-2.0, "tech": number 0.5-2.0, "capacity": number 0.5-2.0 } (1 = no change each; how much MORE that factor counts in Apple's purchase decision this round)
  }
}
Omit any effect field you don't want to change. Most good shocks touch only 1-2 fields, not all five at once.`;

function buildShockPrompt(room) {
  const teams = Object.values(room.teams);
  const avg = (fn) => (teams.length ? (teams.reduce((s, t) => s + fn(t), 0) / teams.length).toFixed(1) : '0');
  const recent = (room.shockHistory || []).slice(-5).map((s) => s.title);
  return `You are the "market shock" generator for a classroom economics game called MSX (Model Semiconductor Exchange). ${teams.length} teams compete to sell chips to Apple over ${engine.CONFIG.ROUNDS} rounds by setting a Price and investing in Tech level (0-5) and Capacity level (0-5).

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
function teamValue(team) {
  return Math.round(engine.calcCompanyValue(team));
}
function initIpoCandles(room) {
  room.valueCandles = {};
  Object.values(room.teams).forEach((t) => {
    const v = teamValue(t);
    room.valueCandles[t.teamId] = [{ round: 0, o: v, h: v, l: v, c: v, sold: 0, revenue: 0 }];
  });
}
function openCandle(room, team) {
  const list = (room.valueCandles[team.teamId] = room.valueCandles[team.teamId] || []);
  const prev = list[list.length - 1];
  const o = prev ? prev.c : teamValue(team);
  list.push({ round: room.round, o, h: o, l: o, c: o, sold: 0, revenue: 0 });
}
function touchCandle(room, team) {
  const list = room.valueCandles[team.teamId];
  if (!list || !list.length) return;
  const c = list[list.length - 1];
  if (c.round !== room.round) return;
  const v = teamValue(team);
  c.c = v;
  c.h = Math.max(c.h, v);
  c.l = Math.min(c.l, v);
}

// ---- Round lifecycle -------------------------------------------------------

// ============================================================================
// Match flow (v11). Everyone moves through the same screens together:
//
//   lobby (join + pick roles) -> draft (strategy cards, revealed together)
//   -> each round: briefing -> invest -> produce -> pricing -> results
//   -> game_over
//
// Within a round, `room.stage` says which decision is open. Rivals' upgrade
// and production choices stay hidden until their stage ends and are then
// revealed to everyone at once (STAGE_REVEAL). A stage ends when its timer
// runs out or every company is ready. When only one company is still
// deciding, its clock drops to LAST_CALL_SECONDS, but never below half the
// stage, so early teams don't wait long and the slow one is never rushed.
// ============================================================================
const STAGES = ['briefing', 'invest', 'produce', 'pricing'];
const STAGE_SHARE = { briefing: 0.08, invest: 0.25, produce: 0.17, pricing: 0.5 };
const STAGE_MIN = { briefing: 8, invest: 20, produce: 15, pricing: 40 };
const LAST_CALL_SECONDS = 15;
const DRAFT_SECONDS = 30;
const DRAFT_REVEAL_MS = 5500;
const STRATEGIES = {
  cost: { key: 'cost', name: 'Cost Leader', desc: 'Start with extra cash. Win on price and keep your options open.', bonus: '+$' + engine.CONFIG.STRATEGY_CASH_BONUS.toLocaleString('en-US') + ' starting cash' },
  innovator: { key: 'innovator', name: 'Innovator', desc: 'Start at Tech 1. Apple sees your price as 8% cheaper from round one.', bonus: 'Start at Tech Lv1' },
  scale: { key: 'scale', name: 'Mass Producer', desc: 'Start at Capacity 1. More output at normal cost and cheaper chips.', bonus: 'Start at Capacity Lv1' }
};

function stageSeconds(room, stage) {
  return Math.max(STAGE_MIN[stage], Math.round((room.config.roundTimerSeconds || 150) * STAGE_SHARE[stage]));
}
function stageIs(room, stage) {
  return room.phase === 'round_active' && room.stage === stage;
}
// Who on a team marks it ready in each stage.
// ---------- team voting (v13) ----------
// In each decision phase (and in the strategy draft) every member votes
// for one option. The option with the most votes leads; a tie goes to the
// option that was picked first, so in a pair the first click stands until
// the other agrees on something else. The phase owner (the position that
// runs the phase, or the team lead covering it) confirms the leading
// option. When time runs out, the leading option is applied anyway.
const VOTE_STAGES = ['invest', 'produce', 'pricing'];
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
function stageVotes(room, team) {
  const key = room.round + ':' + room.stage;
  if (team.votesKey !== key) {
    team.votesKey = key;
    team.votes = {};
  }
  return team.votes;
}
function publicVotes(room, team, votes) {
  const v = votes || {};
  const leader = voteLeader(v);
  return {
    list: Object.values(v)
      .sort((a, b) => a.at - b.at)
      .map((x) => ({ memberName: x.memberName, choice: x.choice, value: x.value })),
    leading: leader ? { choice: leader.choice, value: leader.value, count: leader.count } : null
  };
}
// Turn a client's raw pick into a canonical { choice, value } for the
// stage, clamped to what the team can actually do.
function parseVote(room, team, stage, raw) {
  if (stage === 'invest') {
    const k = String(raw || '');
    if (!['none', 'tech', 'capacity', 'both'].includes(k)) return null;
    if ((k === 'tech' || k === 'both') && team.techLevel >= engine.CONFIG.TECH_MAX) return null;
    if ((k === 'capacity' || k === 'both') && team.capacityLevel >= engine.CONFIG.CAPACITY_MAX) return null;
    return { choice: k, value: k };
  }
  if (stage === 'produce') {
    const n = Number(raw && typeof raw === 'object' ? raw.extra : raw);
    if (!Number.isFinite(n)) return null;
    const extra = Math.max(0, Math.min(Math.round(n), maxExtraProduction(room, team)));
    return { choice: 'x:' + extra, value: { extra } };
  }
  if (stage === 'pricing') {
    if (!raw || typeof raw !== 'object') return null;
    const p = Number(raw.price);
    if (!Number.isFinite(p)) return null;
    const price = Math.max(1, Math.min(Math.round(p), engine.calcMaxPrice(room.config.appleMaxPrice)));
    let qty = raw.qty === 'all' || raw.qty == null ? 'all' : Number(raw.qty);
    if (qty !== 'all') {
      if (!Number.isFinite(qty)) return null;
      qty = Math.max(0, Math.min(Math.round(qty), sellableUnits(room, team)));
    }
    return { choice: 'p:' + price + ':' + qty, value: { price, qty } };
  }
  return null;
}
function buyUpgrade(room, team, member, kind) {
  const isTech = kind === 'tech';
  const level = isTech ? team.techLevel : team.capacityLevel;
  if (level >= (isTech ? engine.CONFIG.TECH_MAX : engine.CONFIG.CAPACITY_MAX)) return false;
  // Debt & Comeback Handling: negative capital is allowed; only the level cap gates.
  const cost = roomUpgradeCost(room, kind, level);
  if (isTech) team.techLevel += 1;
  else team.capacityLevel += 1;
  team.capital -= cost;
  team.upgradeBook = (team.upgradeBook || 0) + cost;
  team.totals.upgradeSpend += cost;
  const ledgerKey = isTech ? 'techPurchasesThisRound' : 'capacityPurchasesThisRound';
  team[ledgerKey] = team[ledgerKey] || [];
  team[ledgerKey].push({ cost, memberId: member ? member.memberId : null });
  const newLevel = isTech ? team.techLevel : team.capacityLevel;
  const label = isTech ? 'Tech' : 'Capacity';
  if (member) {
    if (isTech) member.stats.techBuys += 1;
    else member.stats.capBuys += 1;
    member.stats.investSpent += cost;
    logContribution(room, member, isTech ? 'tech_up' : 'capacity_up', `Bought ${label} Lv${newLevel} ($${cost.toLocaleString()})`);
  }
  postActivity(room, team, isTech ? 'tech_up' : 'capacity_up', `upgraded ${label} to Lv${newLevel}`, member);
  touchCandle(room, team);
  return true;
}
function applyInvestChoice(room, team, choice, member) {
  if (choice === 'tech' || choice === 'both') buyUpgrade(room, team, member, 'tech');
  if (choice === 'capacity' || choice === 'both') buyUpgrade(room, team, member, 'capacity');
  team.extraProduction = Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
}
function applyProduceChoice(room, team, extra, member) {
  const before = sellableUnits(room, team);
  const wasAll = team.quantity >= before;
  team.extraProduction = Math.max(0, Math.min(Math.round(extra || 0), maxExtraProduction(room, team)));
  if (member) team.lastProductionEditor = member.memberId;
  if (wasAll) team.quantity = sellableUnits(room, team);
  team.quantity = Math.min(team.quantity, sellableUnits(room, team));
}
function applyOffer(room, team, value, member) {
  team.price = Math.max(1, Math.min(value.price, engine.calcMaxPrice(room.config.appleMaxPrice)));
  team.quantity = value.qty === 'all' ? sellableUnits(room, team) : Math.max(0, Math.min(value.qty, sellableUnits(room, team)));
  if (member) {
    team.lastPriceEditor = member.memberId;
    team.lastQtyEditor = member.memberId;
  }
}
function lockTeam(room, team, member) {
  team.locked = true;
  team.lockOrder = ++room.lockCounter;
  team.lockBonus = lockBonusFor(room, team.lockOrder);
  if (member) {
    member.stats.lockIns += 1;
    logContribution(room, member, 'lock', `Locked in R${room.round}: $${team.price} × ${team.quantity}`);
  }
  postActivity(room, team, 'lock', `locked in — $${team.price} × ${team.quantity} units`, member);
}
// Time ran out on a hidden phase: the team's leading vote still counts.
function autoApplyVotes(room, team, stage) {
  if (team.ready || team.votesKey !== room.round + ':' + stage) return;
  const leader = voteLeader(team.votes);
  if (!leader) return;
  const who = leader.firstMemberId ? findMember(team, leader.firstMemberId) : null;
  if (stage === 'invest') applyInvestChoice(room, team, leader.value, who);
  else if (stage === 'produce') applyProduceChoice(room, team, leader.value.extra, who);
  team.ready = true;
}

function stagePerm(stage) {
  return stage === 'invest' ? 'invest' : stage === 'produce' ? 'production' : stage === 'pricing' ? 'lock' : null;
}
function teamReady(room, t) {
  return room.stage === 'pricing' ? !!t.locked : !!t.ready;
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
        quantity: t.quantity,
        inventory: t.inventory,
        extraProduction: Math.min(t.extraProduction || 0, maxExtraProduction(room, t)),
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
  room.lastCall = false;
  const token = (room.stageToken = (room.stageToken || 0) + 1);
  room.timerHandle = setInterval(() => {
    if (room.paused || room.stageToken !== token) return;
    room.timeLeft -= 1;
    io.to(room.code).emit('TIMER_TICK', { timeLeft: room.timeLeft, stage: room.stage });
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
  }, 1000);
}

function enterStage(room, stage) {
  room.stage = stage;
  room.sealed = null;
  Object.values(room.teams).forEach((t) => {
    t.ready = false;
    t.votes = {};
    t.votesKey = room.round + ':' + stage;
  });
  if (stage === 'invest' || stage === 'produce') hideRivals(room);
  startStageTimer(room, stageSeconds(room, stage));
  io.to(room.code).emit('STAGE_START', { round: room.round, stage, index: STAGES.indexOf(stage), timeLeft: room.timeLeft });
  broadcastState(room);
  scheduleBots(room);
}

// The stage's time is up (or everyone is ready): reveal and move on.
function endStage(room) {
  if (room.phase !== 'round_active') return;
  if (room.timerHandle) clearInterval(room.timerHandle);
  room.stageToken = (room.stageToken || 0) + 1; // cancels any pending advance
  const stage = room.stage;
  if (stage === 'pricing') return resolveRound(room);
  if (stage === 'invest' || stage === 'produce') Object.values(room.teams).forEach((t) => autoApplyVotes(room, t, stage));
  room.sealed = null;
  if (stage === 'invest') {
    io.to(room.code).emit('STAGE_REVEAL', {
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
    io.to(room.code).emit('STAGE_REVEAL', {
      stage,
      teams: Object.values(room.teams).map((t) => ({
        teamId: t.teamId,
        teamName: t.teamName,
        extra: Math.min(t.extraProduction || 0, maxExtraProduction(room, t)),
        total: sellableUnits(room, t)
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
  const waiting = teams.filter((t) => !teamReady(room, t));
  if (teams.length && waiting.length === 0) {
    // everyone is ready: short beat so the last click registers, then go
    const token = room.stageToken;
    setTimeout(() => {
      if (room.stageToken === token && room.phase === 'round_active') endStage(room);
    }, 900);
    return;
  }
  if (waiting.length === 1 && teams.length > 1 && !room.lastCall) {
    const elapsed = Math.round((Date.now() - (room.stageStartedAt || Date.now())) / 1000);
    const floor = Math.max(LAST_CALL_SECONDS, Math.ceil((room.stageLength || 0) / 2) - elapsed);
    if (room.timeLeft > floor) {
      room.lastCall = true;
      room.timeLeft = floor;
      io.to(room.code).emit('STAGE_LAST_CALL', { stage: room.stage, timeLeft: room.timeLeft, teamName: waiting[0].teamName });
      io.to(room.code).emit('TIMER_TICK', { timeLeft: room.timeLeft, stage: room.stage });
    }
  }
}

// ---- Strategy draft (before round 1) --------------------------------------
function startDraft(room) {
  room.phase = 'draft';
  room.draftRevealed = false;
  Object.values(room.teams).forEach((t) => {
    t.strategy = null;
    t.draftLocked = false;
    t.draftVotes = {};
  });
  if (room.timerHandle) clearInterval(room.timerHandle);
  room.timeLeft = DRAFT_SECONDS;
  const token = (room.stageToken = (room.stageToken || 0) + 1);
  room.timerHandle = setInterval(() => {
    if (room.paused || room.stageToken !== token) return;
    room.timeLeft -= 1;
    io.to(room.code).emit('TIMER_TICK', { timeLeft: room.timeLeft, stage: 'draft' });
    if (room.timeLeft <= 0) {
      clearInterval(room.timerHandle);
      finishDraft(room);
    }
  }, 1000);
  io.to(room.code).emit('DRAFT_START', { timeLeft: room.timeLeft, strategies: Object.values(STRATEGIES) });
  broadcastLobby(room);
  broadcastState(room);
  // bots pick after a moment
  Object.values(room.teams)
    .filter((t) => t.isBot)
    .forEach((bot) =>
      setTimeout(() => {
        if (room.phase !== 'draft' || bot.draftLocked) return;
        const pref = { tech: 'innovator', capacity: 'scale', balanced: 'cost' }[bot.botStrategy] || 'cost';
        bot.strategy = Math.random() < 0.7 ? pref : Object.keys(STRATEGIES)[Math.floor(Math.random() * 3)];
        bot.draftLocked = true;
        broadcastState(room);
        maybeFinishDraft(room);
      }, 2000 + Math.random() * 4000)
    );
}
function maybeFinishDraft(room) {
  if (room.phase !== 'draft' || room.draftRevealed) return;
  if (Object.values(room.teams).every((t) => t.draftLocked)) {
    const token = room.stageToken;
    setTimeout(() => {
      if (room.stageToken === token) finishDraft(room);
    }, 900);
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
  }
}
function finishDraft(room) {
  if (room.phase !== 'draft' || room.draftRevealed) return;
  if (room.timerHandle) clearInterval(room.timerHandle);
  room.stageToken = (room.stageToken || 0) + 1;
  const keys = Object.keys(STRATEGIES);
  Object.values(room.teams).forEach((t) => {
    if (!t.strategy) t.strategy = keys[Math.floor(Math.random() * keys.length)]; // no pick = random, like a random champion
    t.draftLocked = true;
    applyStrategy(room, t);
  });
  room.draftRevealed = true;
  io.to(room.code).emit('DRAFT_REVEAL', {
    picks: Object.values(room.teams).map((t) => ({ teamId: t.teamId, teamName: t.teamName, strategy: t.strategy, name: STRATEGIES[t.strategy].name }))
  });
  broadcastState(room);
  setTimeout(() => {
    if (room.phase === 'draft') startRound(room);
  }, DRAFT_REVEAL_MS);
}

async function startRound(room) {
  if (room.timerHandle) clearInterval(room.timerHandle);
  if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);

  if (room.round === 0) initIpoCandles(room);
  room.round += 1;
  room.phase = 'round_active'; // set synchronously, before any `await`, so a
  // second trigger (e.g. a host double-click) can't re-enter this function
  // while we're still waiting on the shock decision below.
  room.lockCounter = 0;
  room.sealed = null;
  room.stage = 'briefing';
  room.paused = false;

  // Let clients show a brief "deciding this round's market shock..." beat
  // instead of looking frozen while decideRoundShock() may be calling out
  // to the Anthropic API (capped at 7s, usually much faster or instant).
  io.to(room.code).emit('ROUND_STARTING', { round: room.round });

  const shock = await decideRoundShock(room);
  room.activeShock = shock;
  room.shockHistory = room.shockHistory || [];
  room.shockHistory.push({ title: shock.title, round: room.round });
  if (room.shockHistory.length > 8) room.shockHistory.shift();

  // Phase 1: the forced production run. Every company makes MIN_PRODUCTION
  // chips and pays for them right now, whether or not it wants them - the
  // fixed cost of keeping the fab open. Anything beyond that is the team's
  // own production order, paid when the round resolves.
  Object.values(room.teams).forEach((team) => {
    openCandle(room, team);
    const forced = engine.CONFIG.MIN_PRODUCTION;
    const run = engine.calcProductionCost(forced, 0, roomStandardCapacity(room, team), roomUnitCost(room, team));
    team.capital -= run.cost;
    team.inventory += forced;
    team.producedThisRound = forced;
    team.forcedCostThisRound = run.cost;
    team.extraProduction = 0;
    team.totals = team.totals || { revenue: 0, productionCost: 0, upgradeSpend: 0, unitsMade: 0, unitsSold: 0 };
    team.totals.productionCost += run.cost;
    team.totals.unitsMade += forced;
    team.lastPriceEditor = null;
    team.lastQtyEditor = null;
    team.lastProductionEditor = null;
    team.suggestions = [];
    team.members.forEach((m) => {
      m.roundEditPts = 0;
      m.roundChatPts = 0;
    });
    team.locked = false;
    team.lockBonus = 0;
    // Fresh snapshot + ledger for this round's undo support - last round's
    // purchases are already permanent, only THIS round's are reversible.
    team.roundStartTechLevel = team.techLevel;
    team.roundStartCapacityLevel = team.capacityLevel;
    team.techPurchasesThisRound = [];
    team.capacityPurchasesThisRound = [];
    // Default offer = everything you have. Resetting this to 0 every round
    // was a trap: players who only touched the Price field would silently
    // lock in a 0-quantity offer. Defaulting to "offer it all" means doing
    // nothing is still a real (if aggressive) strategy, not an accident.
    team.quantity = team.inventory;
    if (!team.price) team.price = room.marketPrice > 0 ? room.marketPrice : 50;
    team.price = Math.min(team.price, engine.calcMaxPrice(room.config.appleMaxPrice));
    touchCandle(room, team); // the forced run's cost lands inside this round's candle
  });

  io.to(room.code).emit('ROUND_START', {
    round: room.round,
    totalRounds: engine.CONFIG.ROUNDS,
    timeLeft: stageSeconds(room, 'briefing'),
    stage: 'briefing',
    shock: publicShock(room.activeShock, false)
  });
  enterStage(room, 'briefing');
}

// ---- AI bots (prototype-only convenience, not in the original GDD) -------
// Lets one person load-test or solo-test the full 3-8 team loop without
// needing a full classroom. Each bot commits once, at a random point during
// the round, following one of three simple heuristics mirroring the GDD's
// "Three Strategic Paths".
function scheduleBots(room) {
  const stage = room.stage;
  const token = room.stageToken;
  Object.values(room.teams)
    .filter((t) => t.isBot)
    .forEach((bot) => {
      const delay = (1.5 + Math.random() * 4.5) * 1000 * (stage === 'pricing' ? 2 : 1);
      setTimeout(() => {
        if (room.phase !== 'round_active' || room.stage !== stage || room.stageToken !== token) return;
        if (stage === 'pricing') {
          if (!bot.locked) botAct(room, bot);
          return;
        }
        if (stage === 'invest') botInvest(room, bot);
        if (stage === 'produce') botProduce(room, bot);
        bot.ready = true;
        broadcastState(room);
        maybeAdvance(room);
      }, delay);
    });
}

function botInvest(room, team) {
  const strat = team.botStrategy || 'balanced';
  let budget = Math.max(0, team.capital) * (strat === 'balanced' ? 0.35 : 0.55);
  const priority =
    strat === 'tech' ? ['tech', 'capacity'] : strat === 'capacity' ? ['capacity', 'tech'] : Math.random() < 0.5 ? ['tech', 'capacity'] : ['capacity', 'tech'];

  for (let guard = 0; guard < 10 && budget > 0; guard++) {
    let bought = false;
    for (const kind of priority) {
      const level = kind === 'tech' ? team.techLevel : team.capacityLevel;
      const max = kind === 'tech' ? engine.CONFIG.TECH_MAX : engine.CONFIG.CAPACITY_MAX;
      const cost = roomUpgradeCost(room, kind, level);
      if (budget >= cost && level < max && Math.random() < 0.7) {
        if (kind === 'tech') team.techLevel += 1;
        else team.capacityLevel += 1;
        team.capital -= cost;
        team.upgradeBook = (team.upgradeBook || 0) + cost;
        if (team.totals) team.totals.upgradeSpend += cost;
        budget -= cost;
        bought = true;
        touchCandle(room, team);
        postActivity(room, team, kind === 'tech' ? 'tech_up' : 'capacity_up', `upgraded ${kind === 'tech' ? 'Tech' : 'Capacity'} to Lv${kind === 'tech' ? team.techLevel : team.capacityLevel}`);
        break;
      }
    }
    if (!bought) break;
  }
}

function botProduce(room, team) {
  const strat = team.botStrategy || 'balanced';
  const share = roomDemandPerTeam(room) * (strat === 'capacity' ? 1.3 : strat === 'tech' ? 0.9 : 1.05);
  team.extraProduction = Math.max(0, Math.min(maxExtraProduction(room, team), Math.round(share - team.inventory)));
  team.quantity = sellableUnits(room, team);
}

function botAct(room, team) {
  const strat = team.botStrategy || 'balanced';
  // Price: around the going rate, never below cost + 20%.
  const unitCost = roomUnitCost(room, team);
  const base = room.marketPrice > 0 ? room.marketPrice : 50;
  const jitter = Math.round(Math.random() * 10 - 5);
  const priceMultiplier = strat === 'tech' ? 1.15 : strat === 'capacity' ? 0.9 : 1.0;
  team.price = Math.min(engine.calcMaxPrice(room.config.appleMaxPrice), Math.max(Math.ceil(unitCost * 1.2), Math.round(base * priceMultiplier + jitter)));

  team.quantity = sellableUnits(room, team);

  team.locked = true;
  team.lockOrder = ++room.lockCounter;
  team.lockBonus = lockBonusFor(room, team.lockOrder);
  postActivity(room, team, 'lock', `locked in — $${team.price} × ${team.quantity} units`);
  broadcastState(room);
  maybeEarlyResolve(room);
}

function maybeEarlyResolve(room) {
  maybeAdvance(room);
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

  // Timeout Auto-Submit Rule: anyone who never locked gets a safe default -
  // last round's price (else current MP, else $50) and quantity 0, so a
  // silent/disconnected team can never crash the round or dump inventory
  // at a stale price by accident.
  Object.values(room.teams).forEach((team) => {
    if (!team.locked) {
      if (!team.price || team.price <= 0) {
        team.price = team.lastRoundPrice || (room.marketPrice > 0 ? room.marketPrice : 50);
      }
      if (team.quantity == null) team.quantity = 0;
      team.locked = true;
      team.lockOrder = ++room.lockCounter;
    }
    // Defensive re-clamp: UPDATE_INPUT already enforces this, but a value
    // carried over from team.lastRoundPrice above could in principle be
    // stale if the ceiling moved since - never let a locked price through
    // above the cap.
    team.price = Math.min(team.price, engine.calcMaxPrice(room.config.appleMaxPrice));
  });

  // Make (and pay for) every team's extra production order before Apple
  // buys - the chips have to exist before they can be sold.
  Object.values(room.teams).forEach((team) => {
    const quote = extraProductionQuote(room, team);
    team.extraMadeThisRound = quote.units;
    team.extraCostThisRound = quote.cost;
    team.unitCostThisRound = roomUnitCost(room, team);
    if (quote.units > 0) {
      team.capital -= quote.cost;
      team.inventory += quote.units;
      team.producedThisRound += quote.units;
      team.totals.productionCost += quote.cost;
      team.totals.unitsMade += quote.units;
    }
    team.extraProduction = 0;
    if (!team.isBot && team.lastProductionEditor) {
      const m = findMember(team, team.lastProductionEditor);
      if (m) {
        m.stats.finalProduction = (m.stats.finalProduction || 0) + 1;
        logContribution(room, m, 'final_production', `Set the production order (+${quote.units} units, $${Math.round(quote.cost).toLocaleString()})`);
      }
    }
  });

  // Contribution: whoever last touched price / quantity this round owns
  // the number that actually went to Apple.
  Object.values(room.teams).forEach((team) => {
    if (team.isBot) return;
    const pm = team.lastPriceEditor && findMember(team, team.lastPriceEditor);
    if (pm) {
      pm.stats.finalPrice += 1;
      logContribution(room, pm, 'final_price', `Set the final price ($${team.price})`);
    }
    const qm = team.lastQtyEditor && findMember(team, team.lastQtyEditor);
    if (qm) {
      qm.stats.finalQty += 1;
      logContribution(room, qm, 'final_qty', `Set the final quantity (${Math.max(0, Math.min(team.quantity, team.inventory))} units)`);
    }
  });

  const entries = Object.values(room.teams).map((t) => ({
    teamId: t.teamId,
    price: t.price,
    quantity: Math.max(0, Math.min(t.quantity, t.inventory)), // Offer Validation
    techLevel: t.techLevel,
    capacityLevel: t.capacityLevel,
    lockOrder: t.lockOrder,
    lockBonus: t.lockBonus || 0
  }));

  const demandThisRound = engine.calcDemandPerTeam(roomDemandPerTeam(room), entries);
  const results = engine.resolveApplePurchase({
    teams: entries,
    weights: roomWeights(room),
    demandPerTeam: demandThisRound
  });
  const newMP = engine.calcMarketPrice(results, room.marketPrice);

  const resultRows = results
    .map((r) => {
      const team = room.teams[r.teamId];
      team.inventory -= r.purchased;
      team.capital += r.revenue;
      team.totals.revenue += r.revenue;
      team.totals.unitsSold += r.purchased;
      team.lastRoundPrice = r.price;
      const productionCost = Math.round((team.forcedCostThisRound || 0) + (team.extraCostThisRound || 0));
      touchCandle(room, team);
      const candle = (room.valueCandles[team.teamId] || []).slice(-1)[0];
      if (candle && candle.round === room.round) {
        candle.sold = r.purchased;
        candle.revenue = Math.round(r.revenue);
      }
      return {
        teamId: team.teamId,
        teamName: team.teamName,
        price: r.price,
        quantityOffered: entries.find((e) => e.teamId === team.teamId).quantity,
        quantitySold: r.purchased,
        revenue: Math.round(r.revenue),
        unitsMade: team.producedThisRound,
        unitCost: team.unitCostThisRound,
        productionCost,
        profit: Math.round(r.revenue - productionCost),
        unsoldInventory: team.inventory,
        capital: Math.round(team.capital),
        techLevel: team.techLevel,
        capacityLevel: team.capacityLevel,
        companyValue: teamValue(team),
        competitiveScore: Math.round(r.CS * 10) / 10,
        lockBonus: team.lockBonus || 0,
        buyOrder: results.indexOf(r) + 1 // Apple's purchase order (highest score first)
      };
    })
    .sort((a, b) => b.revenue - a.revenue);

  room.marketPrice = newMP;
  room.phase = 'round_results';

  const payload = {
    round: room.round,
    totalRounds: engine.CONFIG.ROUNDS,
    marketPrice: newMP,
    demandPerTeam: demandThisRound,
    totalDemand: demandThisRound * entries.length,
    results: resultRows,
    isFinalRound: room.round >= engine.CONFIG.ROUNDS,
    shock: publicShock(room.activeShock, false),
    candles: room.valueCandles
  };
  room.history.push(payload);
  room.lastResultsPayload = payload; // so a reconnecting client can be caught up
  io.to(room.code).emit('ROUND_RESULT', payload);
  broadcastState(room);

  if (room.round >= engine.CONFIG.ROUNDS) {
    // short pause so players see the final settlement before the podium
    room.nextRoundHandle = setTimeout(() => {
      if (room.phase === 'round_results') endGame(room);
    }, FINAL_RESULTS_MS);
  } else {
    room.nextRoundHandle = setTimeout(() => {
      if (room.phase === 'round_results') startRound(room);
    }, NEXT_ROUND_DELAY_MS);
  }
}

function endGame(room) {
  room.phase = 'game_over';
  const teams = Object.values(room.teams)
    .map((t) => ({
      teamId: t.teamId,
      teamName: t.teamName,
      capital: Math.round(t.capital),
      inventory: t.inventory,
      techLevel: t.techLevel,
      capacityLevel: t.capacityLevel,
      companyValue: Math.round(engine.calcCompanyValue(t)),
      upgradeBook: Math.round(t.upgradeBook || 0),
      totals: { revenue: Math.round(t.totals.revenue), productionCost: Math.round(t.totals.productionCost), upgradeSpend: Math.round(t.totals.upgradeSpend), unitsMade: t.totals.unitsMade, unitsSold: t.totals.unitsSold },
      isBot: t.isBot,
      // Revealed to everyone once the match is over - the end-of-game
      // "who carried" moment. Never sent to rival teams mid-match.
      contributions: t.isBot ? [] : contributionSnapshot(t)
    }))
    .sort((a, b) => b.companyValue - a.companyValue);
  const payload = { leaderboard: teams, winner: teams[0] || null, history: room.history, candles: room.valueCandles };
  room.finalPayload = payload;
  io.to(room.code).emit('GAME_OVER', payload);
}

function resetRoom(room) {
  if (room.timerHandle) clearInterval(room.timerHandle);
  if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);
  room.round = 0;
  room.phase = 'lobby';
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
  Object.values(room.teams).forEach((t) => {
    t.members.forEach((m) => {
      m.stats = newContributionStats();
      m.log = [];
    });
    t.lastPriceEditor = null;
    t.lastQtyEditor = null;
    t.lastProductionEditor = null;
    t.suggestions = [];
    t.upgradeBook = 0;
    t.producedThisRound = 0;
    t.forcedCostThisRound = 0;
    t.extraProduction = 0;
    t.totals = { revenue: 0, productionCost: 0, upgradeSpend: 0, unitsMade: 0, unitsSold: 0 };
    t.techPurchasesThisRound = [];
    t.capacityPurchasesThisRound = [];
    t.capital = room.config.startingCapital;
    t.inventory = engine.CONFIG.INITIAL_INVENTORY;
    t.techLevel = engine.CONFIG.INITIAL_TECH;
    t.capacityLevel = engine.CONFIG.INITIAL_CAPACITY;
    t.price = 50;
    t.quantity = 0;
    t.locked = false;
    t.lastRoundPrice = 50;
    t.chatLog = [];
  });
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
  io.to(room.code).emit('CHAT_MESSAGE', msg);
  return msg;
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
  io.to(socketId).emit('CHAT_SYNC', { team: team ? team.chatLog || [] : [], global: room.globalChatLog || [] });
}

io.on('connection', (socket) => {
  socket.on('HOST_CREATE_ROOM', (_payload, cb) => {
    const room = createRoom(socket.id);
    socket.join(room.code);
    socketMeta[socket.id] = { roomCode: room.code, role: 'host' };
    if (typeof cb === 'function') cb({ ok: true, roomCode: room.code, config: room.config, aiEnabled: !!process.env.ANTHROPIC_API_KEY });
  });

  // Lets a host reconnect (e.g. page refresh) without losing the room.
  socket.on('HOST_REJOIN', ({ roomCode }, cb) => {
    const room = rooms[roomCode];
    if (!room) return cb && cb({ ok: false, error: 'ROOM_NOT_FOUND' });
    room.hostSocketId = socket.id;
    socket.join(room.code);
    socketMeta[socket.id] = { roomCode, role: 'host' };
    cb && cb({ ok: true, roomCode: room.code, config: room.config, aiEnabled: !!process.env.ANTHROPIC_API_KEY });
    broadcastLobby(room);
    broadcastState(room);
    sendChatSync(socket.id, room, null);
    if (room.phase === 'round_results' && room.lastResultsPayload) {
      io.to(socket.id).emit('ROUND_RESULT', room.lastResultsPayload);
    } else if (room.phase === 'game_over' && room.finalPayload) {
      io.to(socket.id).emit('GAME_OVER', room.finalPayload);
    }
  });

  // Read-only: lets the join screen show "who's already in this room" (and
  // how full each team is) BEFORE actually joining anything. Works at any
  // phase - browsing doesn't commit to anything, so it's harmless mid-match.
  socket.on('LOOKUP_ROOM', ({ roomCode }, cb) => {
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
  socket.on('SPECTATE_ROOM', ({ roomCode }, cb) => {
    const room = rooms[roomCode];
    if (!room) return cb && cb({ ok: false, error: 'ROOM_NOT_FOUND' });
    socket.join(room.code);
    socketMeta[socket.id] = { roomCode, role: 'spectator' };
    room.spectatorSocketIds = room.spectatorSocketIds || new Set();
    room.spectatorSocketIds.add(socket.id);
    cb && cb({ ok: true, roomCode: room.code });
    broadcastState(room);
    sendChatSync(socket.id, room, null); // activity feed backlog for a late-opened projector
    if (room.phase === 'round_results' && room.lastResultsPayload) {
      io.to(socket.id).emit('ROUND_RESULT', room.lastResultsPayload);
    } else if (room.phase === 'game_over' && room.finalPayload) {
      io.to(socket.id).emit('GAME_OVER', room.finalPayload);
    }
  });

  socket.on('JOIN_ROOM', ({ roomCode, teamName, teamId, memberId, memberName }, cb) => {
    const room = rooms[roomCode];
    if (!room) return cb && cb({ ok: false, error: 'ROOM_NOT_FOUND' });

    function finishJoin(team, mId) {
      socket.join(roomCode);
      socketMeta[socket.id] = { roomCode, teamId: team.teamId, memberId: mId, role: 'player' };
      const seat = findMember(team, mId);
      cb && cb({ ok: true, teamId: team.teamId, memberId: mId, memberName: seat ? seat.memberName : null, roomCode });
      broadcastLobby(room);
      broadcastState(room);
      sendChatSync(socket.id, room, team);
      // Round-by-round history for the live price chart/watchlist sparklines
      // - without this, a reconnect mid-match would show a chart with a gap
      // for every round that happened before the reconnect.
      io.to(socket.id).emit('HISTORY_SYNC', { history: room.history });
      // Catch up a (re)joining client on whatever already happened - without
      // this, reconnecting mid/after a round showed an empty results/game-
      // over screen, since those only ever populate from their one-shot
      // events, which a fresh STATE_SYNC doesn't resend.
      if (room.phase === 'round_results' && room.lastResultsPayload) {
        io.to(socket.id).emit('ROUND_RESULT', room.lastResultsPayload);
      } else if (room.phase === 'game_over' && room.finalPayload) {
        io.to(socket.id).emit('GAME_OVER', room.finalPayload);
      }
    }

    if (teamId) {
      const team = room.teams[teamId];
      if (!team) return cb && cb({ ok: false, error: 'ROOM_NOT_FOUND' });

      if (memberId) {
        // Reconnection Session Recovery: same memberId found, restore the socket.
        const member = findMember(team, memberId);
        if (!member) return cb && cb({ ok: false, error: 'ROOM_NOT_FOUND' });
        member.socketId = socket.id;
        member.connected = true;
        return finishJoin(team, member.memberId);
      }

      // Joining an EXISTING team as a brand-new teammate. Allowed at any
      // phase, including mid-match - unlike spawning a whole new team,
      // adding a hand to a company that's already playing doesn't touch
      // production/investment history or game balance.
      if (team.members.length >= engine.CONFIG.MAX_MEMBERS_PER_TEAM) {
        return cb && cb({ ok: false, error: 'TEAM_FULL' });
      }
      const newMemberId = addMember(team, socket.id, memberName);
      return finishJoin(team, newMemberId);
    }

    // Creating a brand-new team - lobby only, same reasoning as above but
    // in reverse: a fresh team has no inventory/investment yet, so it can
    // only start fair at the top of a match.
    if (room.phase !== 'lobby') {
      return cb && cb({ ok: false, error: 'GAME_IN_PROGRESS' });
    }
    if (Object.keys(room.teams).length >= room.config.maxTeams) {
      return cb && cb({ ok: false, error: 'ROOM_FULL' });
    }
    const id = genId('team');
    const base = (teamName || `Team ${Object.keys(room.teams).length + 1}`).trim() || `Team ${Object.keys(room.teams).length + 1}`;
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
  socket.on('LEAVE_ROOM', ({ roomCode, teamId, memberId }) => {
    const room = rooms[roomCode];
    if (!room) return;
    const team = room.teams[teamId];
    if (!team) return;
    team.members = team.members.filter((m) => m.memberId !== memberId);
    normalizeRoles(team);
    delete socketMeta[socket.id];
    // Only delete the team object itself pre-match, when an empty team has
    // no history/results tied to it yet. Once a match is running, a team
    // that loses its last member just keeps existing in an unmanned state
    // (identical to a fully-disconnected team), so round history, the CSV
    // export, and the leaderboard all stay consistent.
    if (team.members.length === 0 && room.phase === 'lobby') delete room.teams[teamId];
    broadcastLobby(room);
    broadcastState(room);
  });

  // Every team action is attributed to the person (socket) who sent it.
  // It also doubles as an auth check: a socket that isn't seated on this
  // team can no longer act for it just by knowing its teamId.
  function actingMember(team) {
    return findMemberBySocket(team, socket.id) || null;
  }

  // Live typed price/quantity - broadcast immediately so opponents can see
  // (and be bluffed by) it, per the "Real-time visible bluffing" pillar.
  socket.on('UPDATE_INPUT', ({ roomCode, teamId, price, quantity, production }) => {
    const room = rooms[roomCode];
    if (!room) return;
    const team = room.teams[teamId];
    if (!team || team.locked || room.phase !== 'round_active') return;
    const member = actingMember(team);
    if (!member) return;
    // Price and quantity belong to the captain (the team's creator, or the
    // earliest connected member if the creator is offline). Everyone else
    // sends a suggestion instead (TEAM_SUGGEST). Production stays shared.
    if (!canAct(team, member, 'price') || room.stage !== 'pricing') {
      price = null;
      quantity = null;
    }
    if (!canAct(team, member, 'production') || room.stage !== 'produce') production = null;
    let changed = false;
    if (price != null) {
      const p = Number(price);
      // Anti-exploit price ceiling: see engine.calcMaxPrice. Clamped here
      // (not just validated) so a submitted value can never exceed it,
      // even from a modified client.
      if (!Number.isNaN(p)) {
        const next = Math.max(0, Math.min(p, engine.calcMaxPrice(room.config.appleMaxPrice)));
        if (next !== team.price) {
          team.price = next;
          team.lastPriceEditor = member.memberId;
          member.stats.priceEdits += 1;
          changed = true;
        }
      }
    }
    if (production != null) {
      const x = Number(production);
      if (!Number.isNaN(x)) {
        const before = sellableUnits(room, team);
        const wasAll = team.quantity >= before;
        const next = Math.max(0, Math.min(Math.round(x), maxExtraProduction(room, team)));
        if (next !== team.extraProduction) {
          team.extraProduction = next;
          team.lastProductionEditor = member.memberId;
          member.stats.prodEdits = (member.stats.prodEdits || 0) + 1;
          changed = true;
          // If the team was offering everything, keep offering everything.
          if (wasAll && quantity == null) team.quantity = sellableUnits(room, team);
          team.quantity = Math.min(team.quantity, sellableUnits(room, team));
        }
      }
    }
    if (quantity != null) {
      const q = Number(quantity);
      if (!Number.isNaN(q)) {
        const next = Math.max(0, Math.min(Math.round(q), sellableUnits(room, team)));
        if (next !== team.quantity) {
          team.quantity = next;
          team.lastQtyEditor = member.memberId;
          member.stats.qtyEdits += 1;
          changed = true;
        }
      }
    }
    if (changed && member.roundEditPts < CONTRIB_POINTS.editCapPerRound) {
      const add = Math.min(CONTRIB_POINTS.editEach, CONTRIB_POINTS.editCapPerRound - member.roundEditPts);
      member.roundEditPts += add;
      member.stats.editPoints = Math.round((member.stats.editPoints + add) * 100) / 100;
    }
    broadcastState(room);
  });

  socket.on('TEAM_INVEST', ({ roomCode, teamId, kind }) => {
    const room = rooms[roomCode];
    if (!room) return;
    const team = room.teams[teamId];
    if (!team || team.locked || room.phase !== 'round_active') return;
    const member = actingMember(team);
    if (room.stage !== 'invest') return;
    if (member && !canAct(team, member, 'invest')) {
      const h = roleHolder(team, roleKeyFor(team, 'invest'));
      io.to(socket.id).emit('CHAT_BLOCKED', { reason: 'Only the ' + ROLE_INFO[roleKeyFor(team, 'invest')].name + (h ? ' (' + h.memberName + ')' : '') + ' can buy upgrades.' });
      return;
    }
    if (!member) return;
    if (kind !== 'tech' && kind !== 'capacity') return;
    if (!buyUpgrade(room, team, member, kind)) return;
    broadcastState(room);
  });

  // Undo one Tech/Capacity purchase made THIS round only - a convenience,
  // not a strategy tool. Once LOCK_IN happens, purchases become permanent
  // (the purchases-this-round ledger gets wiped at the next round start
  // regardless), so there is no way to undo anything from a past round.
  socket.on('TEAM_UNDO_INVEST', ({ roomCode, teamId, kind }) => {
    const room = rooms[roomCode];
    if (!room) return;
    const team = room.teams[teamId];
    if (!team || team.locked || room.phase !== 'round_active') return;
    const member = actingMember(team);
    if (room.stage !== 'invest' || (member && !canAct(team, member, 'invest'))) return;
    if (!member) return;
    const ledger = kind === 'tech' ? team.techPurchasesThisRound : team.capacityPurchasesThisRound;
    const roundStartLevel = kind === 'tech' ? team.roundStartTechLevel : team.roundStartCapacityLevel;
    const currentLevel = kind === 'tech' ? team.techLevel : team.capacityLevel;
    if (!ledger || ledger.length === 0 || currentLevel <= roundStartLevel) return;
    const entry = ledger.pop();
    const refund = typeof entry === 'number' ? entry : entry.cost;
    team.capital += refund;
    team.upgradeBook = Math.max(0, (team.upgradeBook || 0) - refund);
    team.totals.upgradeSpend = Math.max(0, team.totals.upgradeSpend - refund);
    if (kind === 'tech') team.techLevel -= 1;
    else team.capacityLevel -= 1;
    // a Capacity undo can shrink the production limit
    team.extraProduction = Math.min(team.extraProduction || 0, maxExtraProduction(room, team));
    team.quantity = Math.min(team.quantity, sellableUnits(room, team));
    // The purchase no longer counts for whoever made it.
    const buyer = entry && entry.memberId ? findMember(team, entry.memberId) : null;
    if (buyer) {
      if (kind === 'tech') buyer.stats.techBuys = Math.max(0, buyer.stats.techBuys - 1);
      else buyer.stats.capBuys = Math.max(0, buyer.stats.capBuys - 1);
      buyer.stats.investSpent = Math.max(0, buyer.stats.investSpent - refund);
    }
    member.stats.undos += 1;
    logContribution(room, member, 'undo', `Undid a ${kind === 'tech' ? 'Tech' : 'Capacity'} upgrade`);
    touchCandle(room, team);
    postActivity(room, team, kind === 'tech' ? 'tech_down' : 'capacity_down', `undid a ${kind === 'tech' ? 'Tech' : 'Capacity'} upgrade (back to Lv${kind === 'tech' ? team.techLevel : team.capacityLevel})`, member);
    broadcastState(room);
  });

  socket.on('LOCK_IN', ({ roomCode, teamId }) => {
    const room = rooms[roomCode];
    if (!room) return;
    const team = room.teams[teamId];
    if (!team || team.locked || room.phase !== 'round_active') return;
    const member = actingMember(team);
    if (!member) return;
    if (room.stage !== 'pricing') return;
    if (!canAct(team, member, 'lock')) {
      const h = roleHolder(team, roleKeyFor(team, 'lock'));
      io.to(socket.id).emit('CHAT_BLOCKED', { reason: 'Only the ' + ROLE_INFO[roleKeyFor(team, 'lock')].name + (h ? ' (' + h.memberName + ')' : '') + ' can lock in.' });
      return;
    }
    lockTeam(room, team, member);
    broadcastState(room);
    maybeEarlyResolve(room);
  });

  function creditChat(room, member, channel) {
    if (channel === 'team') member.stats.teamMsgs += 1;
    else member.stats.globalMsgs += 1;
    if (room.phase !== 'round_active') return; // lobby small talk doesn't count
    const value = channel === 'team' ? CONTRIB_POINTS.teamMsg : CONTRIB_POINTS.globalMsg;
    const add = Math.min(value, Math.max(0, CONTRIB_POINTS.chatCapPerRound - member.roundChatPts));
    member.roundChatPts += add;
    member.stats.chatPoints = Math.round((member.stats.chatPoints + add) * 100) / 100;
  }

  // ---- Team vote: any member picks an option for the open phase.
  socket.on('TEAM_VOTE', ({ roomCode, teamId, choice }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active' || !VOTE_STAGES.includes(room.stage)) return reply({ ok: false, error: 'Nothing to vote on right now.' });
    const member = actingMember(team);
    if (!member) return reply({ ok: false });
    if (team.ready || team.locked) return reply({ ok: false, error: 'Your team already confirmed this phase.' });
    const parsed = parseVote(room, team, room.stage, choice);
    if (!parsed) return reply({ ok: false, error: 'That option is not available.' });
    const votes = stageVotes(room, team);
    const prev = votes[member.memberId];
    if (!prev || prev.choice !== parsed.choice) {
      votes[member.memberId] = { memberId: member.memberId, memberName: member.memberName, choice: parsed.choice, value: parsed.value, at: Date.now() };
      member.stats.votes = (member.stats.votes || 0) + 1;
    }
    // Pricing is played in the open: the leading offer is what rivals see.
    if (room.stage === 'pricing') {
      const leader = voteLeader(votes);
      if (leader) applyOffer(room, team, leader.value, findMember(team, leader.firstMemberId));
    }
    reply({ ok: true });
    broadcastState(room);
  });

  // ---- Confirm: the phase owner makes the leading option final.
  socket.on('STAGE_CONFIRM', ({ roomCode, teamId }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active' || !room.stage) return reply({ ok: false });
    const member = actingMember(team);
    if (!member) return reply({ ok: false });
    if (team.ready || team.locked) return reply({ ok: false, error: 'Already confirmed.' });
    const stage = room.stage;
    const perm = stagePerm(stage);
    if (perm && !canAct(team, member, perm)) {
      const k = roleKeyFor(team, perm);
      const h = k ? roleHolder(team, k) : null;
      return reply({ ok: false, error: 'The ' + (k ? ROLE_INFO[k].name : 'team lead') + (h ? ' (' + h.memberName + ')' : '') + ' confirms this phase. Your vote still counts.' });
    }
    const votes = VOTE_STAGES.includes(stage) ? stageVotes(room, team) : {};
    const leader = voteLeader(votes);
    const proposer = leader && leader.firstMemberId ? findMember(team, leader.firstMemberId) : null;
    if (stage === 'invest') {
      if (leader) applyInvestChoice(room, team, leader.value, proposer);
      team.ready = true;
    } else if (stage === 'produce') {
      applyProduceChoice(room, team, leader ? leader.value.extra : team.extraProduction || 0, proposer);
      team.ready = true;
    } else if (stage === 'pricing') {
      if (leader) applyOffer(room, team, leader.value, proposer);
      lockTeam(room, team, member);
    } else {
      team.ready = true;
    }
    reply({ ok: true });
    broadcastState(room);
    maybeAdvance(room);
  });

  // ---- Stage ready: the member responsible for this stage says "done".
  socket.on('STAGE_READY', ({ roomCode, teamId }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active' || room.stage === 'pricing') return reply({ ok: false });
    const member = actingMember(team);
    if (!member) return reply({ ok: false });
    const perm = stagePerm(room.stage);
    if (perm && !canAct(team, member, perm)) {
      const k = roleKeyFor(team, perm);
      return reply({ ok: false, error: 'The ' + (k ? ROLE_INFO[k].name : 'responsible member') + ' confirms this phase.' });
    }
    team.ready = true;
    reply({ ok: true });
    broadcastState(room);
    maybeAdvance(room);
  });

  // ---- Strategy draft: any member picks; any member locks the pick in.
  socket.on('DRAFT_PICK', ({ roomCode, teamId, strategy, lock }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'draft' || room.draftRevealed) return reply({ ok: false, error: 'The draft is closed.' });
    const member = actingMember(team);
    if (!member) return reply({ ok: false });
    if (team.draftLocked) return reply({ ok: false, error: 'Your strategy is already locked.' });
    if (strategy != null) {
      if (!STRATEGIES[strategy]) return reply({ ok: false, error: 'Unknown strategy.' });
      team.draftVotes = team.draftVotes || {};
      const prev = team.draftVotes[member.memberId];
      if (!prev || prev.choice !== strategy) team.draftVotes[member.memberId] = { memberId: member.memberId, memberName: member.memberName, choice: strategy, value: strategy, at: Date.now() };
      const leader = voteLeader(team.draftVotes);
      team.strategy = leader.choice;
      const first = findMember(team, leader.firstMemberId);
      team.strategyBy = first ? first.memberName : member.memberName;
    }
    if (lock) {
      if (!team.strategy) return reply({ ok: false, error: 'Pick a strategy first.' });
      team.draftLocked = true;
    }
    reply({ ok: true });
    broadcastState(room);
    maybeFinishDraft(room);
  });

  socket.on('HOST_EXTEND_TIMER', ({ roomCode, seconds }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    if (room.phase !== 'round_active' && room.phase !== 'draft') return;
    room.timeLeft += Math.max(5, Math.min(60, Number(seconds) || 15));
    room.lastCall = true; // don't cut it back down
    io.to(room.code).emit('TIMER_TICK', { timeLeft: room.timeLeft, stage: room.stage || room.phase });
    broadcastState(room);
  });

  // ---- Roles: a member claims one of the roles available for the team's
  // current size. A role held by someone who is online can't be taken;
  // picking a new role releases your old one. role: null = release.
  socket.on('PICK_ROLE', ({ roomCode, teamId, role }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team) return reply({ ok: false, error: 'Team not found.' });
    const member = actingMember(team);
    if (!member) return reply({ ok: false, error: 'You are not on this team.' });
    normalizeRoles(team);
    if (role == null) {
      delete team.roles[member.memberId];
    } else {
      const keys = roleSet(team.members.length).map((r) => r.key);
      if (!keys.includes(role)) return reply({ ok: false, error: 'That role is not available for a team of this size.' });
      const holderId = Object.keys(team.roles).find((id) => team.roles[id] === role && id !== member.memberId);
      const holder = holderId ? findMember(team, holderId) : null;
      if (holder && holder.connected) return reply({ ok: false, error: holder.memberName + ' already holds that role.' });
      if (holderId) delete team.roles[holderId]; // offline holder: role is free to take
      team.roles[member.memberId] = role;
    }
    reply({ ok: true });
    postTeamNotice(team, role == null ? `${member.memberName} stepped down from their role` : `${member.memberName} is now ${ROLE_INFO[role].name}`);
    broadcastLobby(room);
    broadcastState(room);
  });

  // ---- Suggestions: teammates propose a price/quantity, the captain
  // applies or dismisses it. An applied suggestion credits its author if
  // it's still the number that goes to Apple. ---------------------------
  function postTeamNotice(team, text, extra) {
    const msg = Object.assign({ id: genId('msg'), channel: 'team', kind: 'suggest', name: '', team: team.teamName, text, at: Date.now() }, extra || {});
    team.chatLog = team.chatLog || [];
    team.chatLog.push(msg);
    if (team.chatLog.length > 150) team.chatLog.shift();
    team.members.forEach((m) => {
      if (m.socketId && m.connected) io.to(m.socketId).emit('CHAT_MESSAGE', msg);
    });
  }

  socket.on('TEAM_SUGGEST', ({ roomCode, teamId, price, quantity }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active') return reply({ ok: false, error: 'The round is not open.' });
    if (room.stage !== 'pricing') return reply({ ok: false, error: 'Proposals open in the pricing phase.' });
    if (team.locked) return reply({ ok: false, error: 'Your team is already locked in.' });
    const member = actingMember(team);
    if (!member) return reply({ ok: false, error: 'You are not on this team.' });
    if (canAct(team, member, 'price')) return reply({ ok: false, error: 'You hold the Sales role. Set the figures directly.' });
    const p = Number(price), q = Number(quantity);
    if (Number.isNaN(p) || Number.isNaN(q)) return reply({ ok: false, error: 'Enter a price and a quantity.' });
    const s = {
      id: genId('sug'),
      memberId: member.memberId,
      memberName: member.memberName,
      price: Math.max(0, Math.min(Math.round(p), engine.calcMaxPrice(room.config.appleMaxPrice))),
      quantity: Math.max(0, Math.min(Math.round(q), sellableUnits(room, team))),
      status: 'open',
      at: Date.now()
    };
    // one open suggestion per person: a new one replaces their last
    team.suggestions = (team.suggestions || []).filter((x) => !(x.memberId === member.memberId && x.status === 'open'));
    team.suggestions.push(s);
    if (team.suggestions.length > 20) team.suggestions.shift();
    creditChat(room, member, 'team');
    logContribution(room, member, 'suggest', `Proposed $${s.price} × ${s.quantity}`);
    postTeamNotice(team, `${member.memberName} proposed $${s.price} × ${s.quantity} units`, { suggestionId: s.id });
    reply({ ok: true, suggestion: { id: s.id, price: s.price, quantity: s.quantity } });
    broadcastState(room);
  });

  socket.on('TEAM_SUGGEST_RESOLVE', ({ roomCode, teamId, suggestionId, action }, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    const room = rooms[roomCode];
    const team = room && room.teams[teamId];
    if (!team || room.phase !== 'round_active') return reply({ ok: false, error: 'The round is not open.' });
    const member = actingMember(team);
    if (!member || !canAct(team, member, 'price')) return reply({ ok: false, error: 'Only the Sales Lead can do that.' });
    const s = (team.suggestions || []).find((x) => x.id === suggestionId);
    if (!s || s.status !== 'open') return reply({ ok: false, error: 'That proposal is no longer open.' });
    if (action === 'apply') {
      if (team.locked) return reply({ ok: false, error: 'Your team is already locked in.' });
      team.price = Math.max(0, Math.min(s.price, engine.calcMaxPrice(room.config.appleMaxPrice)));
      team.quantity = Math.max(0, Math.min(s.quantity, sellableUnits(room, team)));
      // credit goes to whoever proposed it (still subject to "final at lock")
      const author = findMember(team, s.memberId);
      team.lastPriceEditor = author ? author.memberId : member.memberId;
      team.lastQtyEditor = author ? author.memberId : member.memberId;
      s.status = 'applied';
      // other open suggestions stay open; the captain can still switch
      postTeamNotice(team, `${member.memberName} accepted ${s.memberName}'s proposal: $${team.price} × ${team.quantity}`);
    } else {
      s.status = 'dismissed';
      postTeamNotice(team, `${member.memberName} declined ${s.memberName}'s proposal`);
    }
    reply({ ok: true });
    broadcastState(room);
  });

  socket.on('CHAT_MESSAGE', ({ roomCode, teamId, channel, text }) => {
    const room = rooms[roomCode];
    if (!room || !text || !String(text).trim()) return;
    const trimmed = String(text).slice(0, 240);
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
        if (m.socketId && m.connected) io.to(m.socketId).emit('CHAT_MESSAGE', msg);
      });
      return;
    }

    // ---- All-Teams (global) channel: HOST always allowed; a player must
    // be their team's CURRENT leader to post - everyone on every team can
    // still read it, per the "leader negotiates, team watches" design. ----
    let name = 'HOST';
    let actor = null;
    if (sender) {
      const member = findMemberBySocket(sender, socket.id);
      if (!member || !canAct(sender, member, 'global')) {
        const k = roleKeyFor(sender, 'global');
        io.to(socket.id).emit('CHAT_BLOCKED', { reason: 'Only your ' + (k ? ROLE_INFO[k].name : 'team lead') + ' can post in the All Teams channel.' });
        return;
      }
      name = sender.teamName;
      actor = sender.members.length > 1 ? member.memberName : null;
      creditChat(room, member, 'global');
    } else if (socket.id !== room.hostSocketId) {
      return; // only the host may post without a team
    }
    postGlobalMessage(room, { name, text: trimmed, kind: 'chat', teamId: sender ? sender.teamId : null, actor });
  });

  socket.on('HOST_UPDATE_CONFIG', ({ roomCode, config }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId || !config) return;
    // These two are safe to change mid-match: they're only ever read fresh
    // at the moment they matter (round start / round resolution), so a
    // change here takes effect on the very next thing that reads it - no
    // more "the number changes in the box but never actually applies".
    if (config.demandPerTeam != null) {
      room.config.demandPerTeam = Math.max(1, Number(config.demandPerTeam) || engine.CONFIG.DEMAND_PER_TEAM);
    }
    if (config.roundTimerSeconds != null) {
      room.config.roundTimerSeconds = Math.max(30, Number(config.roundTimerSeconds) || engine.CONFIG.ROUND_TIMER_SECONDS);
    }
    if (config.marketVolatility != null) {
      room.config.marketVolatility = Math.min(2, Math.max(0.5, Number(config.marketVolatility) || 1));
    }
    if (config.sealedSeconds != null) {
      room.config.sealedSeconds = Math.min(60, Math.max(0, Math.round(Number(config.sealedSeconds) || 0)));
    }
    if (config.lockBonus != null) room.config.lockBonus = !!config.lockBonus;
    if (config.strategyDraft != null) room.config.strategyDraft = !!config.strategyDraft;
    if (config.appleMaxPrice != null) {
      room.config.appleMaxPrice = Math.min(500, Math.max(20, Math.round(Number(config.appleMaxPrice) || engine.CONFIG.APPLE_MAX_PRICE)));
      // nobody may sit above a lowered cap
      Object.values(room.teams).forEach((t) => {
        if (!t.locked) t.price = Math.min(t.price, room.config.appleMaxPrice);
      });
    }
    // Everything else only makes sense before teams start playing with it.
    if (room.phase === 'lobby') {
      if (config.weights) room.config.weights = engine.normalizeWeights(config.weights);
      if (config.maxTeams != null) {
        room.config.maxTeams = Math.min(8, Math.max(3, Number(config.maxTeams) || 8));
      }
      if (config.startingCapital != null) {
        room.config.startingCapital = Math.max(500, Number(config.startingCapital) || engine.CONFIG.INITIAL_CAPITAL);
      }
      if (config.inflationRatePerRound != null) {
        room.config.inflationRatePerRound = Math.min(0.5, Math.max(0, Number(config.inflationRatePerRound) || 0));
      }
    }
    broadcastLobby(room);
    broadcastState(room);
  });

  socket.on('HOST_ADD_BOT', ({ roomCode, strategy }) => {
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
    room.teams[id] = createTeamState(id, name, room.config.startingCapital, true, strategy || 'balanced');
    broadcastLobby(room);
    broadcastState(room);
  });

  socket.on('HOST_KICK_TEAM', ({ roomCode, teamId }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    const team = room.teams[teamId];
    if (team) {
      team.members.forEach((m) => {
        if (m.socketId) {
          io.to(m.socketId).emit('KICKED', { reason: 'The host removed you from this room.' });
          delete socketMeta[m.socketId];
        }
      });
    }
    delete room.teams[teamId];
    if (room.valueCandles) delete room.valueCandles[teamId];
    broadcastLobby(room);
    broadcastState(room);
  });

  // Closes the room outright: every connected player/host gets a heads-up,
  // then the room is wiped from memory. This is the fix for "host removes
  // the room but the player is still stuck in it" - previously there was no
  // explicit close, so a connected client just never heard about it.
  socket.on('HOST_DESTROY_ROOM', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    if (room.timerHandle) clearInterval(room.timerHandle);
    if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);
    io.to(room.code).emit('ROOM_CLOSED', { reason: 'The host has closed this room.' });
    Object.values(room.teams).forEach((t) => {
      t.members.forEach((m) => {
        if (m.socketId) delete socketMeta[m.socketId];
      });
    });
    if (room.spectatorSocketIds) room.spectatorSocketIds.forEach((sid) => delete socketMeta[sid]);
    delete socketMeta[socket.id];
    delete rooms[roomCode];
  });

  socket.on('HOST_START_GAME', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId || room.phase !== 'lobby') return;
    if (Object.keys(room.teams).length < 3) return; // GDD 2.2: minimum 3 teams
    if (room.config.strategyDraft !== false) startDraft(room);
    else startRound(room);
  });

  socket.on('HOST_NEXT_ROUND', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId || room.phase !== 'round_results') return;
    if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);
    if (room.round >= engine.CONFIG.ROUNDS) endGame(room);
    else startRound(room);
  });

  socket.on('HOST_PAUSE_TIMER', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    room.paused = true;
    broadcastState(room);
  });

  socket.on('HOST_RESUME_TIMER', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    room.paused = false;
    broadcastState(room);
  });

  socket.on('HOST_FORCE_SKIP', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    if (room.phase === 'draft') return finishDraft(room);
    if (room.phase !== 'round_active') return;
    endStage(room); // skips the current phase; in pricing this resolves the round
  });

  socket.on('HOST_RESET_GAME', ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || socket.id !== room.hostSocketId) return;
    resetRoom(room);
  });

  socket.on('disconnect', () => {
    const meta = socketMeta[socket.id];
    if (!meta) return;
    const room = rooms[meta.roomCode];
    if (room) {
      if (meta.role === 'player' && meta.teamId && room.teams[meta.teamId]) {
        const team = room.teams[meta.teamId];
        const member = meta.memberId ? findMember(team, meta.memberId) : findMemberBySocket(team, socket.id);
        if (member) {
          member.connected = false;
          member.socketId = null;
        }
        broadcastLobby(room);
        broadcastState(room);
      } else if (meta.role === 'host' && room.hostSocketId === socket.id) {
        room.hostSocketId = null;
      } else if (meta.role === 'spectator' && room.spectatorSocketIds) {
        room.spectatorSocketIds.delete(socket.id);
      }
    }
    delete socketMeta[socket.id];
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
    if (!hostConnected && !anyPlayerConnected && idleTooLong) {
      if (room.timerHandle) clearInterval(room.timerHandle);
      if (room.nextRoundHandle) clearTimeout(room.nextRoundHandle);
      delete rooms[code];
    }
  });
}, 5 * 60 * 1000); // sweep every 5 minutes

server.listen(PORT, '0.0.0.0', () => {
  console.log(`MSX server running at http://localhost:${PORT}`);
  console.log(`Host dashboard:                 http://localhost:${PORT}/host`);
});
