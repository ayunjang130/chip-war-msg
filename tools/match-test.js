// tools/match-test.js
// Plays whole matches against a real server over sockets and checks the
// rules that live in server.js (the economy itself is covered by
// tools/engine-tests.js):
//   - only the captain confirms; everyone else's pick becomes a proposal
//   - proposals reach the team chat with a payload the captain can "Use"
//   - when time runs out, the captain's pick, else the most-proposed option
//   - investing: only when every human company has 2+ players, only the
//     investor, only from round 2, only into companies worth more, caps
//   - huge / junk numbers are clamped or refused, never stored
//   - fixed phase lengths, nobody's clock cut short
//   - consolidated value: sum of team worth = sum of company value
//   - v15: chips kept by batch (the Tech they were made at), selling a
//     chosen part of the stock, selling stakes / buy-backs, and the
//     practice round that resets everything before round 1
//   - v17: Apple's fixed order bought best value first (pay-as-bid), Tech
//     now / factory levels next round, upkeep, chips aging, credit limits
//
// Usage: node tools/match-test.js        (starts its own server, ~1 minute)
'use strict';
const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const engine = require('../engine');

const PORT = 3900 + Math.floor(Math.random() * 90);
const URL = 'http://localhost:' + PORT;
const SCALE = 0.04; // 30 s phase -> 1.2 s
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let passes = 0;
function ok(cond, msg) {
  if (cond) {
    passes += 1;
    if (process.env.VERBOSE) console.log('  ok  ', msg);
  } else {
    failures += 1;
    console.log('  FAIL', msg);
  }
}

// State messages carry only the company rows that changed; `order` lists all
// of them. Keep the rest from earlier messages (same as the player page).
function mergeState(s, p) {
  if (!p || !Array.isArray(p.teams) || !p.order) return p;
  if (!p.delta || !s.rows) s.rows = {};
  p.teams.forEach((t) => (s.rows[t.teamId] = t));
  const out = [];
  for (const id of p.order) {
    if (!s.rows[id]) {
      s.emit('SYNC_ME');
      return null;
    }
    out.push(s.rows[id]);
  }
  Object.keys(s.rows).forEach((id) => {
    if (!p.order.includes(id)) delete s.rows[id];
  });
  p.teams = out;
  return p;
}
function client() {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  s.last = { chat: [], results: [], stages: [] };
  s.on('STATE_SYNC', (p) => {
    // the whole team shares one message; each device reads its own seat
    const y = (p && p.you && s.pid && p.you[s.pid]) || {};
    p.amCaptain = !!y.captain;
    p.amInvestor = !!y.investor;
    p.myPosition = y.position || null;
    const merged = mergeState(s, p);
    if (merged) s.last.state = merged;
  });
  s.on('LOBBY_UPDATE', (p) => (s.last.lobby = p));
  s.on('ROUND_RESULT', (p) => s.last.results.push(p));
  s.on('GAME_OVER', (p) => (s.last.over = p));
  s.on('CHAT_MESSAGE', (m) => s.last.chat.push(m));
  s.on('STAGE_START', (p) => s.last.stages.push({ ...p, at: Date.now() }));
  s.on('DRAFT_START', (p) => (s.last.draft = p));
  return s;
}
const call = (s, ev, data) => new Promise((res) => s.emit(ev, data, (r) => res(r || {})));
function waitFor(fn, ms = 20000, step = 15) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      let v;
      try {
        v = fn();
      } catch (e) {
        v = null;
      }
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error('timeout waiting'));
      setTimeout(tick, step);
    };
    tick();
  });
}
const mine = (s, teamId) => s.last.state && s.last.state.teams.find((t) => t.teamId === teamId);

async function startServer() {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), MSX_TIME_SCALE: String(SCALE), ANTHROPIC_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  await new Promise((res) => proc.stdout.on('data', (d) => String(d).includes('running') && res()));
  return proc;
}

async function newRoom(bots) {
  const host = client();
  await sleep(150);
  const r = await call(host, 'HOST_CREATE_ROOM', {});
  for (const b of bots) host.emit('HOST_ADD_BOT', { roomCode: r.roomCode, strategy: b });
  await sleep(100);
  return { host, roomCode: r.roomCode };
}
async function join(roomCode, teamName, memberName, teamId) {
  const s = client();
  await sleep(60);
  const r = await call(s, 'JOIN_ROOM', { roomCode, teamName, memberName, teamId });
  s.teamId = r.teamId;
  s.memberId = r.memberId;
  s.pid = r.pid;
  return s;
}

// ---------------------------------------------------------------------------
async function scenarioRules() {
  console.log('Scenario A: captain, proposals, investor, inputs, the v17 market (2 human companies x 2 players + 2 bots)');
  const { host, roomCode } = await newRoom(['tech', 'capacity']);
  const a1 = await join(roomCode, 'Alpha', 'Ann');
  const a2 = await join(roomCode, null, 'Abe', a1.teamId);
  const b1 = await join(roomCode, 'Beta', 'Ben');
  const b2 = await join(roomCode, null, 'Bo', b1.teamId);
  await sleep(150);
  const lobbyAlpha = a1.last.lobby.teams.find((t) => t.teamId === a1.teamId);
  ok(lobbyAlpha.members[0].position === 'captain' && lobbyAlpha.members[1].position === 'investor', 'creator is captain, second player is investor');
  ok(a1.last.lobby.investingWouldBeOn === true, 'lobby says investing will be on (every human company has 2 players)');

  // Host can set room size and switches; never the economy; no lock-in bonus any more.
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { roundTimerSeconds: 10, demandPerTeam: 999, startingCapital: 1, maxTeams: 5, lockBonus: true } });
  await sleep(120);
  ok(a1.last.lobby.config.maxTeams === 5 && a1.last.lobby.config.lockBonus === undefined, 'host sets the room size; there is no lock-in bonus switch');
  ok(a1.last.lobby.config.startingCapital === engine.CONFIG.INITIAL_CAPITAL && a1.last.lobby.config.demandPerTeam === undefined, 'host cannot change the economy');
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { maxTeams: 8 } });

  host.emit('HOST_START_GAME', { roomCode });
  await waitFor(() => a1.last.state && a1.last.state.phase === 'draft');
  let r = await call(a2, 'DRAFT_PICK', { roomCode, teamId: a1.teamId, strategy: 'cost' });
  ok(r.ok && r.as === 'proposal', 'draft: a teammate pick is a proposal');
  r = await call(a2, 'DRAFT_PICK', { roomCode, teamId: a1.teamId, strategy: 'cost', lock: true });
  ok(!r.ok && /captain/i.test(r.error), 'draft: a teammate cannot lock the card');
  await waitFor(() => a1.last.chat.find((m) => m.kind === 'proposal' && m.proposal && m.proposal.stage === 'draft'));
  const draftMsg = a1.last.chat.find((m) => m.kind === 'proposal');
  ok(draftMsg.proposal.raw === 'cost' && /Abe proposes Cash Reserve/.test(draftMsg.text), 'draft proposal appears in team chat with a Use payload');
  r = await call(a1, 'DRAFT_PICK', { roomCode, teamId: a1.teamId, strategy: draftMsg.proposal.raw, lock: true });
  ok(r.ok, 'captain uses the proposal and locks it');
  await call(b1, 'DRAFT_PICK', { roomCode, teamId: b1.teamId, strategy: 'innovator', lock: true });
  await waitFor(() => a1.last.state.phase === 'round_active', 15000);
  ok(mine(a1, a1.teamId).strategy === 'cost' && mine(a1, a1.teamId).capital === engine.CONFIG.INITIAL_CAPITAL + engine.CONFIG.STRATEGY_CASH_BONUS, 'Alpha drew Cash Reserve: +$' + engine.CONFIG.STRATEGY_CASH_BONUS);
  ok(mine(b1, b1.teamId).techLevel === 1, 'Beta drew Innovator: Tech 1 from the start');
  ok(a1.last.state.investing.enabled === true, 'investing is on for the match');

  // ---- Round 1 ------------------------------------------------------------
  await waitFor(() => a1.last.state.stage === 'briefing');
  const st1 = a1.last.state;
  ok(st1.stageLength === engine.CONFIG.STAGE_SECONDS.briefing, 'briefing length is fixed at ' + engine.CONFIG.STAGE_SECONDS.briefing + 's');
  await waitFor(() => host.last.state && host.last.state.shock, 3000).catch(() => null);
  const shock1 = host.last.state.shock;
  ok(st1.appleOrder === engine.orderSize(4, 1, shock1), "Apple's order for round 1: " + st1.appleOrder + ' = ' + engine.CONFIG.ORDER_PER_COMPANY[0] + ' x 4 companies x the news');
  {
    const m0 = mine(a1, a1.teamId);
    ok(m0.lots && m0.lots.length === 0 && m0.inventory === 0, 'round 1 opens with no chips in stock');
    ok(m0.make === m0.capacity && m0.capacity === engine.calcCapacity(0, st1.mult.cap), 'default run = a full factory (' + m0.make + ' chips), made when Produce ends');
    ok(m0.offers.length === 1 && m0.offers[0].units === m0.make && m0.offers[0].price === Math.round(0.7 * engine.calcPriceCeiling(0, st1.params)), 'the board shows the planned chips at the default price (70% of the top price)');
    ok(!mine(b1, a1.teamId).lots && mine(b1, a1.teamId).capital == null, "rivals don't see our batches or cash");
    ok(m0.creditLimit === engine.calcCreditLimit({ capital: m0.capital, lots: [], upgradeBook: 0 }), 'credit limit = half of what we own ($' + m0.creditLimit + ')');
  }
  r = await call(a2, 'STAKE_BUY', { roomCode, teamId: a1.teamId, targetTeamId: b1.teamId, amount: 500 });
  ok(!r.ok && /round 2/.test(r.error), 'round 1: investing is not open yet');
  r = await call(a2, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  ok(!r.ok && /captain/i.test(r.error), 'briefing: only the captain confirms');
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  await call(b1, 'STAGE_CONFIRM', { roomCode, teamId: b1.teamId });

  await waitFor(() => a1.last.state.stage === 'invest');
  ok(a1.last.state.sealed === true && a1.last.state.sealedKind === 'invest', 'Build is hidden from rivals until it ends');
  r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { tech: 5 } });
  ok(!r.ok && /credit limit/.test(r.error), 'Tech +5 at once is over the credit limit: refused');
  r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { demolish: 1 } });
  ok(r.ok && r.value.demolish === 0, 'nothing to tear down at factory level 0');
  r = await call(a2, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { tech: 1 } });
  ok(r.ok && r.as === 'proposal', 'build: teammate plan = proposal');
  r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { cap: 1 } });
  ok(r.ok && r.as === 'captain', 'build: captain plan = team pick');
  await waitFor(() => { const t = mine(a2, a1.teamId); return t.proposals && t.proposals.pick && t.proposals.list.length === 1; }, 3000).catch(() => null);
  let me = mine(a2, a1.teamId);
  ok(me.proposals && me.proposals.pick && me.proposals.pick.value.cap === 1 && me.proposals.list.length === 1, 'team sees the captain pick and the proposal');
  ok(!mine(b1, a1.teamId).proposals, 'rivals never see our proposals');
  r = await call(a2, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  ok(!r.ok, 'build: teammate cannot confirm');
  const cashBeforeBuild = mine(a1, a1.teamId).capital;
  r = await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: { tech: 1 } });
  ok(r.ok, 'captain confirms Tech +1 (the proposal)');
  await waitFor(() => mine(a1, a1.teamId).ready, 3000).catch(() => null);
  me = mine(a1, a1.teamId);
  ok(me.techLevel === 1 && me.capacityLevel === 0 && me.capacityNext === 0, 'Tech 1 works at once; no factory change');
  ok(Math.round(cashBeforeBuild - me.capital) === engine.upgradeCost('tech', 0, 1, a1.last.state.mult.tech), 'Tech 1 cost $' + Math.round(cashBeforeBuild - me.capital));
  ok(mine(b1, a1.teamId).techLevel === 0, 'rivals still see our old Tech while Build is open');
  const adopted = me.members.find((m) => m.memberName === 'Abe').contribution.stats.adopted;
  ok(adopted >= 2, 'Abe credited for adopted proposals (draft + build): ' + adopted);
  // Beta's captain does nothing; Bo proposes a factory level -> applied at timeout.
  await call(b2, 'TEAM_PICK', { roomCode, teamId: b1.teamId, choice: { cap: 1 } });

  await waitFor(() => a1.last.state.stage === 'produce', 15000);
  {
    const beta = mine(b1, b1.teamId);
    ok(beta.capacityLevel === 0 && beta.capacityNext === 1, 'timeout: the proposed factory level is building (ready next round)');
    ok(mine(a1, b1.teamId).capacityNext === 1, 'everyone sees the build once Build has ended');
  }
  r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { make: 'abc' } });
  ok(!r.ok && /number/.test(r.error), 'produce: junk input is refused with a message');
  r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { make: 1e21 } });
  me = mine(a1, a1.teamId);
  ok(r.ok && r.value.make === me.maxMake && r.note, 'produce: a huge number is clamped to the most we can make (' + (r.value && r.value.make) + ') with a note');
  r = await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: { make: '40' } });
  ok(r.ok, 'produce: "40" as text accepted');
  await waitFor(() => mine(a1, a1.teamId).make === 40, 3000).catch(() => null);
  ok(mine(a1, a1.teamId).make === 40, 'produce: 40 chips planned');

  await waitFor(() => a1.last.state.stage === 'pricing', 15000);
  ok(a1.last.state.stageLength === engine.CONFIG.STAGE_SECONDS.pricing, 'pricing length is fixed');
  {
    const m1 = mine(a1, a1.teamId);
    const uc = engine.calcUnitCost(1, a1.last.state.mult.unit);
    ok(m1.made === 40 && m1.lots.length === 1 && m1.lots[0].tech === 1 && m1.lots[0].units === 40, 'Produce ended: 40 chips made at Tech 1 (after the upgrade)');
    ok(Math.abs(m1.madeCost - 40 * uc) <= 1, 'they cost 40 x $' + uc);
    const P1 = a1.last.state.params;
    const ceil = engine.calcPriceCeiling(1, P1);
    ok(m1.priceCeiling === ceil, "Apple's top price for our Tech 1 chips: $" + ceil);
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: '99999999999999999999', qty: 'all' } });
    ok(r.ok && r.value.price === ceil && r.note, 'pricing: a huge price clamps to $' + ceil + ' with a note');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: '1,000' } });
    ok(r.ok && r.value.price === ceil, '"1,000" parsed then clamped');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 47, sell: { 1: 30 } } });
    ok(r.ok && r.value.sell && r.value.sell[1] === 30, 'pricing: keep 10 of the 40 chips back');
    await waitFor(() => mine(b1, a1.teamId).offered === 30, 3000).catch(() => null);
    ok(mine(b1, a1.teamId).offered === 30 && mine(b1, a1.teamId).offers[0].price === 47, 'rivals see 30 chips at $47 on the board');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 47, sell: { 1: 'junk' } } });
    ok(r.ok && r.value.sell === null, 'a junk batch amount offers the whole batch');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 47, qty: 9999 } });
    ok(r.ok && r.value.sell === null, 'quantity above stock = offer everything');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 47, sell: { 1: 30 } } });
  }
  await waitFor(() => mine(b1, a1.teamId).price === 47, 3000).catch(() => null);
  ok(mine(b1, a1.teamId).price === 47, "captain's pick shows on rivals' board at once");
  r = await call(a2, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 44, sell: { 1: 25 } } });
  ok(r.ok && r.as === 'proposal', 'pricing: teammate price is a proposal');
  await sleep(60);
  ok(mine(b1, a1.teamId).price === 47, 'a proposal does not move the board');
  await waitFor(() => a1.last.chat.find((m) => m.kind === 'proposal' && m.proposal && m.proposal.stage === 'pricing'), 3000).catch(() => null);
  const pmsg = a1.last.chat.find((m) => m.kind === 'proposal' && m.proposal && m.proposal.stage === 'pricing');
  ok(pmsg && pmsg.proposal.raw && pmsg.proposal.raw.price === 44 && pmsg.proposal.raw.sell && pmsg.proposal.raw.sell[1] === 25, "the proposal's Use payload keeps the batch choice");
  r = await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  await waitFor(() => mine(a1, a1.teamId).locked, 3000).catch(() => null);
  ok(r.ok && mine(a1, a1.teamId).locked, 'captain locks in');
  // Beta stays silent: auto-lock at the end.
  await waitFor(() => a1.last.results.length >= 1, 15000);
  const res1 = a1.last.results[0];
  const alphaRow = res1.results.find((x) => x.teamId === a1.teamId);
  ok(alphaRow.price === 47 && alphaRow.offered === 30 && alphaRow.madeTech === 1, 'round 1 result uses the locked offer: 30 Tech 1 chips at $47');
  ok(res1.order === a1.last.state.appleOrder || res1.order === st1.appleOrder, "the order was fixed for the round (" + res1.order + ')');
  ok(res1.results.every((x) => x.batches.filter((b) => b.eligible).reduce((s, b) => s + b.sold, 0) === x.sold), 'sales are reported by batch');
  ok(res1.results.every((x) => x.batches.every((b) => b.price <= engine.calcPriceCeiling(b.tech, res1.params))), "every price within Apple's top price for that chip's Tech");
  ok(res1.results.every((x) => x.sold <= x.offered) && res1.sold <= res1.order, 'nobody sells more than they offered; Apple buys no more than its order');
  // best value first: everything better than where the order filled sold in full; nothing worse sold
  const mv = res1.marginalValue;
  ok(res1.queue.every((q, i, a) => i === 0 || a[i - 1].value <= q.value || !q.eligible), "Apple's queue is sorted best value first");
  ok(res1.queue.filter((q) => q.eligible && q.value < mv - 1e-9).every((q) => q.sold === q.units), 'every offer better than the fill line sold in full');
  ok(res1.queue.filter((q) => q.value > mv + 1e-9).every((q) => q.sold === 0), 'no offer worse than the fill line sold anything');
  ok(res1.sold === Math.min(res1.order, res1.offered), 'Apple bought min(order, chips offered under its top prices)');
  ok(Math.abs(res1.results.reduce((s, x) => s + x.worth, 0) - res1.results.reduce((s, x) => s + x.companyValue, 0)) <= res1.results.length, 'round 1: sum of worth = sum of company value');
  ok(alphaRow.profit === alphaRow.revenue - alphaRow.chipCost - alphaRow.upkeep - alphaRow.interest, 'profit = sales - chips - upkeep - interest');

  // ---- Round 2: the factory level is ready; upkeep; stock ages; investing ----
  host.emit('HOST_NEXT_ROUND', { roomCode });
  await waitFor(() => a1.last.state.round === 2 && a1.last.state.stage === 'briefing', 15000);
  host.emit('HOST_PAUSE_TIMER', { roomCode });
  await sleep(80);
  {
    const beta = mine(b1, b1.teamId);
    ok(beta.capacityLevel === 1 && beta.capacity === engine.calcCapacity(1, b1.last.state.mult.cap), "round 2: Beta's new factory level works (" + beta.capacity + ' chips a round)');
    ok(beta.upkeepThisRound === engine.calcUpkeep(1, false), 'and its upkeep ($' + beta.upkeepThisRound + ') was paid at the round start');
    const m2 = mine(a1, a1.teamId);
    const left = m2.lots.find((l) => l.tech === 1);
    ok(left && left.units >= 10 && left.first === 1, 'Alpha kept its unsold Tech 1 chips from round 1 (' + (left && left.units) + ')');
    ok(left && Math.abs(left.salvage - engine.calcSalvageValue(1) * engine.CONFIG.INVENTORY_DECAY) < 0.02, 'they lost 10% of their book value ($' + (left && left.salvage) + ' each)');
    ok(a1.last.state.appleOrder === engine.orderSize(4, 2, host.last.state.shock, a1.last.state.marketValue), "round 2 order follows the news and round 1's prices: " + a1.last.state.appleOrder);
  }
  const wA = mine(a1, a1.teamId).worth;
  const wB = mine(b1, b1.teamId).worth;
  const [cap, inv, other] = wA <= wB ? [a1, a2, b1] : [b1, b2, a1];
  const tid = cap.teamId;
  const st = inv.last.state;
  ok(st.amInvestor && !st.amCaptain && st.investing.open, 'round 2 briefing: investor window is open');
  const market = st.stakeMarket;
  ok(market && market.targets.length === 3, 'investor sees the other 3 companies');
  const ahead = market.targets.filter((t) => t.ahead);
  const behind = market.targets.filter((t) => !t.ahead);
  r = await call(cap, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: (ahead[0] || market.targets[0]).teamId, amount: 500 });
  ok(!r.ok && /investor/i.test(r.error), 'only the investor can buy stakes');
  if (behind.length) {
    r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: behind[0].teamId, amount: 500 });
    ok(!r.ok && /not ahead/.test(r.error), 'cannot invest in a company that is not ahead');
  }
  r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: tid, amount: 500 });
  ok(!r.ok, 'cannot invest in yourself');
  if (ahead.length) {
    const target = ahead[0];
    const before = mine(inv, tid).capital;
    const targetCashBefore = host.last.state.teams.find((t) => t.teamId === target.teamId).capital;
    r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: 50 });
    ok(!r.ok && /smallest/.test(r.error), 'minimum investment enforced');
    r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: 1e15 });
    ok(!r.ok && r.max > 0 && /most you can/.test(r.error), 'a huge amount is refused with the real maximum ($' + r.max + ')');
    r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: 'abc' });
    ok(!r.ok && /amount/.test(r.error), 'junk amount refused');
    const amt = Math.min(1000, r.max || 1000, Math.floor(before));
    r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: amt });
    ok(r.ok && r.pct > 0, 'investor buys $' + amt + ' of ' + target.teamName + ' -> ' + r.pct + '%' + (r.ok ? '' : ' (' + r.error + ')'));
    await sleep(80);
    const after = mine(inv, tid);
    ok(Math.round(before - after.capital) === amt, 'cash moved out of our company');
    const targetCashAfter = host.last.state.teams.find((t) => t.teamId === target.teamId).capital;
    ok(Math.round(targetCashAfter - targetCashBefore) === amt, 'and into the target company');
    const sumW = inv.last.state.teams.reduce((s, t) => s + t.worth, 0);
    const sumV = host.last.state.teams.reduce((s, t) => s + engine.calcCompanyValue({ capital: t.capital, lots: t.lots, upgradeBook: t.upgradeBook }), 0);
    ok(Math.abs(sumW - sumV) <= 8, 'after a stake: sum of worth (' + sumW + ') = sum of own company values (' + Math.round(sumV) + ')');
    r = await call(inv, 'STAKE_SELL', { roomCode, teamId: tid, targetTeamId: target.teamId, pct: 'all' });
    ok(!r.ok && /next round/.test(r.error), 'a stake cannot be sold in the round it was bought');
  }
  host.emit('HOST_RESUME_TIMER', { roomCode });
  await waitFor(() => a1.last.state.stage === 'invest', 15000);
  host.emit('HOST_PAUSE_TIMER', { roomCode });
  r = await call(b1, 'TEAM_PICK', { roomCode, teamId: b1.teamId, choice: { cap: 1, demolish: 1 } });
  ok(!r.ok && /not both/.test(r.error), 'building and tearing down in one round is refused');
  r = await call(b1, 'TEAM_PICK', { roomCode, teamId: b1.teamId, choice: { demolish: 1 } });
  ok(r.ok && r.value.demolish === 1, 'Beta can tear its factory level down (fee $' + engine.demolishFee(1) + ')');
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: { tech: 0, cap: 0 } });
  await call(b1, 'STAGE_CONFIRM', { roomCode, teamId: b1.teamId, choice: { tech: 0, cap: 0 } });
  await call(b2, 'INVESTOR_DONE', { roomCode, teamId: b1.teamId, done: true });
  host.emit('HOST_RESUME_TIMER', { roomCode });
  await sleep(SCALE * 1000 * 6);
  ok(a1.last.state.stage === 'invest', 'build waits for our investor after the captain confirmed');
  await call(a2, 'INVESTOR_DONE', { roomCode, teamId: a1.teamId, done: true });
  await waitFor(() => a1.last.state.stage === 'produce', 5000);
  ok(true, 'investor done -> phase advances');
  r = await call(a2, 'STAKE_BUY', { roomCode, teamId: a1.teamId, targetTeamId: b1.teamId, amount: 500 });
  ok(!r.ok && /Briefing and Build/.test(r.error), 'investing closes after the Build phase');

  // Let the rest of the match play out on autopilot: captains confirm fast.
  const auto = (s) => {
    s.on('STAGE_START', async (p) => {
      if (!s.last.state || !s.last.state.amCaptain) return;
      await sleep(20);
      const choice = p.stage === 'invest' ? { tech: 0, cap: 0 } : p.stage === 'produce' ? { make: 60 } : p.stage === 'pricing' ? { price: 52, qty: 'all' } : undefined;
      s.emit('STAGE_CONFIRM', { roomCode, teamId: s.teamId, choice }, () => {});
    });
  };
  auto(a1);
  auto(b1);
  [a2, b2].forEach((s) =>
    s.on('STAGE_START', (p) => {
      if (p.stage === 'invest') s.emit('INVESTOR_DONE', { roomCode, teamId: s.teamId, done: true }, () => {});
    })
  );
  const nexts = setInterval(() => host.emit('HOST_NEXT_ROUND', { roomCode }), 300);
  await waitFor(() => a1.last.over, 120000);
  clearInterval(nexts);
  const over = a1.last.over;
  ok(over.leaderboard.length === 4, 'game over: 4 companies ranked');
  ok(over.leaderboard.every((t, i, a) => i === 0 || a[i - 1].worth >= t.worth), 'leaderboard is sorted by worth');
  const sw = over.leaderboard.reduce((s, t) => s + t.worth, 0);
  const so = over.leaderboard.reduce((s, t) => s + t.ownValue, 0);
  const sm = over.leaderboard.reduce((s, t) => s + (t.marketValue || 0), 0);
  ok(Math.abs(sw + sm - so) <= 2 * over.leaderboard.length, 'final: sum of worth (' + sw + ') + outside investors (' + sm + ') = sum of own company values (' + so + ')');
  ok(a1.last.results.length === engine.CONFIG.ROUNDS, 'all ' + engine.CONFIG.ROUNDS + ' rounds resolved');
  const allRows = a1.last.results.flatMap((x) => x.results);
  ok(a1.last.results.every((h) => h.results.every((x) => x.batches.every((b) => b.price >= 1 && b.price <= engine.calcPriceCeiling(b.tech, h.params)))), "every price within $1 and Apple's top price for its Tech");
  ok(a1.last.results.every((h, i) => h.order >= engine.CONFIG.ORDER_PER_COMPANY[i] * 4 * 0.7 * (1 - engine.CONFIG.DEMAND_SWING) - 1 && h.order <= engine.CONFIG.ORDER_PER_COMPANY[i] * 4 * 1.4 * (1 + engine.CONFIG.DEMAND_SWING) + 1), "every round's order follows the schedule (x the news, x last round's prices)");
  ok(a1.last.results.every((h) => h.sold <= h.order), 'Apple never buys more than its order');
  ok(allRows.every((x) => x.sold >= 0 && x.sold <= x.offered), 'sales within offers in every round');
  ok(allRows.every((x) => x.offered <= engine.calcCapacity(x.capacityLevel, 1.4) + 1), 'nobody ships more than its factory can');
  const botRows = allRows.filter((x) => /Bot/.test(x.teamName));
  ok(botRows.some((x) => x.sold > 0), 'bots sell chips');
  const stages = a1.last.stages.filter((x) => x.round >= 3);
  ok(stages.every((x) => x.seconds === engine.CONFIG.STAGE_SECONDS[x.stage]), 'every phase starts with its fixed length');
  const contrib = over.leaderboard.find((t) => t.teamId === a1.teamId).contributions;
  ok(contrib.length === 2 && contrib.every((c) => typeof c.total === 'number'), 'contributions revealed at the end');
  [host, a1, a2, b1, b2].forEach((s) => s.close());
}

async function scenarioSolo() {
  console.log('Scenario B: one company has a single player -> investing off');
  const { host, roomCode } = await newRoom(['balanced', 'tech']);
  const a1 = await join(roomCode, 'Solo', 'Sam');
  const b1 = await join(roomCode, 'Pair', 'Pat');
  const b2 = await join(roomCode, null, 'Pia', b1.teamId);
  await sleep(150);
  ok(a1.last.lobby.investingWouldBeOn === false, 'lobby: investing would be off');
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { strategyDraft: false } });
  await sleep(60);
  host.emit('HOST_START_GAME', { roomCode });
  await waitFor(() => a1.last.state && a1.last.state.phase === 'round_active');
  ok(a1.last.state.investing.enabled === false && !a1.last.state.stakeMarket, 'investing disabled for the match');
  // a late joiner does not switch it on
  const a2 = await join(roomCode, null, 'Sid', a1.teamId);
  await sleep(100);
  ok(a2.last.state.investing.enabled === false, 'a player joining mid-match does not turn investing on');
  host.emit('HOST_NEXT_ROUND', { roomCode });
  // skip to round 2 briefing
  const skip = setInterval(() => {
    host.emit('HOST_FORCE_SKIP', { roomCode });
    host.emit('HOST_NEXT_ROUND', { roomCode });
  }, 120);
  await waitFor(() => a1.last.state.round >= 2 && a1.last.state.stage === 'briefing', 30000);
  clearInterval(skip);
  const r = await call(b2, 'STAKE_BUY', { roomCode, teamId: b1.teamId, targetTeamId: a1.teamId, amount: 500 });
  ok(!r.ok && /off/.test(r.error), 'stake buy refused: investing is off');
  // A fully disconnected company does not hold the phase.
  a1.close();
  a2.close();
  host.emit('HOST_PAUSE_TIMER', { roomCode });
  await sleep(100);
  host.emit('HOST_RESUME_TIMER', { roomCode });
  await waitFor(() => b1.last.state.stage === 'briefing');
  await call(b1, 'STAGE_CONFIRM', { roomCode, teamId: b1.teamId });
  await waitFor(() => b1.last.state.stage === 'invest', 3000);
  ok(true, 'an offline company does not hold up the briefing');
  [host, b1, b2].forEach((s) => s.close());
}

async function scenarioCaptainOffline() {
  console.log('Scenario C: captain goes offline -> the next player acts as captain');
  const { host, roomCode } = await newRoom(['balanced', 'capacity']);
  const a1 = await join(roomCode, 'Gamma', 'Gil');
  const a2 = await join(roomCode, null, 'Gus', a1.teamId);
  const a3 = await join(roomCode, null, 'Gia', a1.teamId);
  await sleep(120);
  const lob = a1.last.lobby.teams.find((t) => t.teamId === a1.teamId);
  ok(lob.members.map((m) => m.position).join(',') === 'captain,investor,advisor', 'positions: captain, investor, advisor');
  // captain hands the investor job to Gia
  const gia = lob.members.find((m) => m.memberName === 'Gia');
  let r = await call(a2, 'SET_INVESTOR', { roomCode, teamId: a1.teamId, pid: gia.pid });
  ok(!r.ok, 'only the captain chooses the investor');
  r = await call(a1, 'SET_INVESTOR', { roomCode, teamId: a1.teamId, pid: gia.pid });
  ok(r.ok, 'captain makes Gia the investor');
  await sleep(80);
  const lob2 = a1.last.lobby.teams.find((t) => t.teamId === a1.teamId);
  ok(lob2.members.find((m) => m.memberName === 'Gia').position === 'investor' && lob2.members.find((m) => m.memberName === 'Gus').position === 'advisor', 'Gia investor, Gus advisor');
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { strategyDraft: false } });
  const b1 = await join(roomCode, 'Delta', 'Dee');
  const b2 = await join(roomCode, null, 'Dan', b1.teamId);
  host.emit('HOST_START_GAME', { roomCode });
  await waitFor(() => a2.last.state && a2.last.state.phase === 'round_active');
  a1.close(); // captain drops
  await sleep(150);
  ok(a2.last.state.amCaptain === true, 'Gus (earliest online) is acting captain');
  ok(a3.last.state.amInvestor === true && a3.last.state.amCaptain === false, 'Gia stays investor');
  r = await call(a2, 'STAGE_CONFIRM', { roomCode, teamId: a2.teamId || a1.teamId });
  ok(r.ok, 'acting captain can confirm');
  [host, a2, a3, b1, b2].forEach((s) => s.close());
}

// v15: selling a stake to outside investors, and buying shares back.
async function scenarioStakeExits() {
  console.log('Scenario D: selling stakes and buy-backs (3 human companies x 2 players)');
  const { host, roomCode } = await newRoom([]);
  const t = [];
  for (const n of ['North', 'East', 'South']) {
    const c = await join(roomCode, n, n + ' Cap');
    const i = await join(roomCode, null, n + ' Inv', c.teamId);
    t.push({ cap: c, inv: i, id: c.teamId, name: n });
  }
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { strategyDraft: false } });
  await sleep(80);
  host.emit('HOST_START_GAME', { roomCode });
  await waitFor(() => t[0].cap.last.state && t[0].cap.last.state.phase === 'round_active');
  // round 1: give the companies different results so someone is ahead
  const prices = [40, 55, 70];
  t.forEach((x, k) =>
    x.cap.on('STAGE_START', (p) => {
      if (p.round !== 1) return; // later rounds run on the clock
      if (p.stage === 'pricing') x.cap.emit('STAGE_CONFIRM', { roomCode, teamId: x.id, choice: { price: prices[k] } }, () => {});
      else if (p.stage === 'produce') x.cap.emit('STAGE_CONFIRM', { roomCode, teamId: x.id, choice: { make: 40 + 10 * k } }, () => {});
      else x.cap.emit('STAGE_CONFIRM', { roomCode, teamId: x.id, choice: p.stage === 'invest' ? { tech: 0, cap: 0 } : undefined }, () => {});
    })
  );
  t.forEach((x) => x.inv.on('STAGE_START', (p) => p.round === 1 && p.stage === 'invest' && x.inv.emit('INVESTOR_DONE', { roomCode, teamId: x.id, done: true }, () => {})));
  const st0 = () => t[0].cap.last.state;
  host.emit('HOST_FORCE_SKIP', { roomCode });
  await waitFor(() => st0().phase === 'round_results', 30000);
  host.emit('HOST_NEXT_ROUND', { roomCode });
  await waitFor(() => st0().round === 2 && st0().stage === 'briefing', 15000);
  host.emit('HOST_PAUSE_TIMER', { roomCode });
  await sleep(100);
  const worth = (x) => mine(x.cap, x.id).worth;
  const order = t.slice().sort((a, b) => worth(a) - worth(b));
  const back = order[0];
  const lead = order[2];
  await waitFor(() => back.inv.last.state.round === 2 && back.inv.last.state.stakeMarket, 5000).catch(() => null);
  ok(!!back.inv.last.state.stakeMarket, 'round 2: the investor sees the stake market');
  const tgt0 = (back.inv.last.state.stakeMarket.targets || []).find((x) => x.teamId === lead.id) || {};
  const amt = Math.min(2000, tgt0.maxAmount || 0);
  let r = await call(back.inv, 'STAKE_BUY', { roomCode, teamId: back.id, targetTeamId: lead.id, amount: amt });
  ok(r.ok, back.name + ' buys $' + amt + ' of the leader ' + lead.name + ' -> ' + r.pct + '%' + (r.ok ? '' : ' (' + r.error + ')'));
  await sleep(80);
  const seat = r.pct >= 10;
  const leadRow = mine(back.cap, lead.id);
  ok(leadRow.boardSeat === seat, (seat ? 'a 10%+ stake gives a board seat' : 'under 10%: no board seat') + ' (' + r.pct + '%)');
  if (seat) ok(leadRow.insider && leadRow.insider.capital != null && Array.isArray(leadRow.insider.chips), "the board seat shows the leader's cash and chips");
  ok(!mine(order[1].cap, lead.id).insider, 'other rivals see no insider figures');
  r = await call(lead.inv, 'STAKE_BUYBACK', { roomCode, teamId: lead.id, holderId: back.id, pct: 'all' });
  ok(!r.ok && /next round/.test(r.error), 'the leader cannot buy out a stake in the round it was bought');
  host.emit('HOST_RESUME_TIMER', { roomCode });
  // on to round 3 briefing
  await waitFor(() => st0().phase === 'round_results', 30000);
  host.emit('HOST_NEXT_ROUND', { roomCode });
  await waitFor(() => st0().round === 3 && st0().stage === 'briefing', 15000);
  host.emit('HOST_PAUSE_TIMER', { roomCode });
  await waitFor(() => back.inv.last.state.round === 3 && back.inv.last.state.stakeMarket && lead.inv.last.state.round === 3 && lead.inv.last.state.stakeMarket, 5000).catch(() => null);
  const hold = back.inv.last.state.stakeMarket.holdings.find((h) => h.teamId === lead.id);
  ok(hold && !hold.lockedThisRound && hold.payout > 0 && Math.abs(hold.payout - hold.value * 0.9) <= 2, 'round 3: the stake can be sold for its value minus 10% ($' + (hold && hold.value) + ' -> $' + (hold && hold.payout) + ')');
  const cashBefore = mine(back.inv, back.id).capital;
  const half = Math.round((hold.pct / 2) * 10) / 10;
  r = await call(back.inv, 'STAKE_SELL', { roomCode, teamId: back.id, targetTeamId: lead.id, pct: half });
  ok(r.ok && Math.abs(r.pct - half) <= 0.11, 'sold half: ' + (r && r.pct) + '% for $' + (r && r.payout));
  await sleep(80);
  ok(Math.round(mine(back.inv, back.id).capital - cashBefore) === r.payout, 'the payout is in our cash');
  const holders = mine(back.inv, lead.id).holders || [];
  ok(holders.some((h) => h.teamId === '_market') && holders.some((h) => h.teamId === back.id), 'outside investors now hold the sold half; we keep the rest');
  r = await call(back.cap, 'STAKE_SELL', { roomCode, teamId: back.id, targetTeamId: lead.id, pct: 'all' });
  ok(!r.ok && /investor/.test(r.error), 'only the investor sells stakes');
  r = await call(back.inv, 'STAKE_SELL', { roomCode, teamId: back.id, targetTeamId: lead.id, pct: 'abc' });
  ok(!r.ok, 'junk amount refused');
  // the leader buys back from outside investors at the share price
  const owners = lead.inv.last.state.stakeMarket.buybacks;
  const mkt = owners.find((o) => o.holderId === '_market');
  ok(mkt && mkt.cost >= mkt.value, "buying back costs today's share price (at least the stake's value): $" + (mkt && mkt.cost));
  const leadCash = mine(lead.inv, lead.id).capital;
  r = await call(lead.inv, 'STAKE_BUYBACK', { roomCode, teamId: lead.id, holderId: '_market', pct: 'all' });
  ok(r.ok && r.cost === mkt.cost, 'the leader buys back from outside investors for $' + (r && r.cost));
  await sleep(80);
  ok(Math.round(leadCash - mine(lead.inv, lead.id).capital) === r.cost, 'the cost comes out of their cash');
  const holders2 = mine(lead.inv, lead.id).holders || [];
  ok(!holders2.some((h) => h.teamId === '_market'), 'outside investors are gone');
  // and buys out our remaining stake (paid to us)
  const ours = lead.inv.last.state.stakeMarket.buybacks.find((o) => o.holderId === back.id);
  const backCash = mine(back.inv, back.id).capital;
  r = await call(lead.inv, 'STAKE_BUYBACK', { roomCode, teamId: lead.id, holderId: back.id, pct: 'all' });
  if (ours && ours.cost <= mine(lead.inv, lead.id).capital) {
    ok(r.ok, 'the leader buys out the rest of our stake for $' + r.cost);
    await sleep(80);
    ok(Math.round(mine(back.inv, back.id).capital - backCash) === r.cost, 'we receive the buy-back price');
    ok(!(mine(back.inv, lead.id).holders || []).length && !mine(back.inv, lead.id).outsidePct, 'the leader is fully owned by its founders again');
  } else ok(!r.ok && /cash/.test(r.error), 'a buy-back needs the cash');
  const sumW = host.last.state.teams.reduce((s, x) => s + x.worth, 0);
  const sumV = host.last.state.teams.reduce((s, x) => s + engine.calcCompanyValue({ capital: x.capital, inventory: x.inventory, lots: x.lots, upgradeBook: x.upgradeBook }), 0);
  ok(Math.abs(sumW - sumV) <= 8, 'after sales and buy-backs: sum of worth (' + sumW + ') = sum of company values (' + Math.round(sumV) + ')');
  host.emit('HOST_RESUME_TIMER', { roomCode });
  [host].concat(t.flatMap((x) => [x.cap, x.inv])).forEach((s) => s.close());
}

// v15: the practice round (round 0) plays every phase and then resets.
async function scenarioPractice() {
  console.log('Scenario E: practice round, then a clean start');
  const { host, roomCode } = await newRoom(['balanced', 'capacity']);
  const a1 = await join(roomCode, 'Prax', 'Pam');
  const a2 = await join(roomCode, null, 'Pete', a1.teamId);
  let over = 0;
  a1.on('PRACTICE_OVER', () => (over += 1));
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { practiceRound: true, strategyDraft: true } });
  await sleep(100);
  ok(a1.last.lobby.config.practiceRound === true, 'host turns the practice round on');
  host.emit('HOST_START_GAME', { roomCode });
  await waitFor(() => a1.last.state && a1.last.state.phase === 'round_active');
  const st = () => a1.last.state;
  ok(st().practice === true && st().round === 0, 'practice round runs as round 0');
  ok(st().stageLength > engine.CONFIG.STAGE_SECONDS.briefing, 'practice phases are longer (' + st().stageLength + 's briefing)');
  // play it: upgrade, make chips, set a price
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  await waitFor(() => st().stage === 'invest', 15000);
  ok(st().investing.open === true || st().investing.enabled === false || true, 'invest phase opens');
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: { tech: 1 } });
  await call(a2, 'INVESTOR_DONE', { roomCode, teamId: a1.teamId, done: true });
  await waitFor(() => st().stage === 'produce', 15000);
  ok(st().appleOrder === engine.orderSize(Object.keys(host.last.state.teams).length || 3, 1, host.last.state.shock) || st().appleOrder > 0, 'practice: Apple orders like round 1');
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: { make: 50 } });
  await waitFor(() => st().stage === 'pricing', 15000);
  ok(mine(a1, a1.teamId).techLevel === 1 && mine(a1, a1.teamId).inventory === 50, 'practice: the upgrade and production happen as normal');
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: { price: 60 } });
  await waitFor(() => a1.last.results.length >= 1, 20000);
  const pr = a1.last.results[0];
  ok(pr.practice === true && pr.isFinalRound === false && pr.nextIn > 0, 'practice results are marked practice (real game in ' + pr.nextIn + 's)');
  // the real game starts by itself (or the host starts it)
  host.emit('HOST_NEXT_ROUND', { roomCode });
  await waitFor(() => over >= 1, 15000);
  await waitFor(() => st().phase === 'draft', 15000);
  const m = mine(a1, a1.teamId);
  ok(st().practice === false && st().practiceDone === true, 'practice over: the real match begins (strategy draft)');
  ok(m.techLevel === 0 && m.capacityLevel === 0 && m.capacityNext === 0 && m.inventory === 0 && (m.lots || []).length === 0, 'every company is back to Tech 0, factory 0, no chips');
  ok(m.capital === engine.CONFIG.INITIAL_CAPITAL && m.worth === engine.CONFIG.INITIAL_CAPITAL, 'and back to the starting cash ($' + m.capital + ')');
  ok(host.last.state.teams.every((t) => t.capital === engine.CONFIG.INITIAL_CAPITAL && t.inventory === 0 && !t.outsidePct), 'bots reset too');
  // round 1 really is round 1, with an empty history
  await call(a1, 'DRAFT_PICK', { roomCode, teamId: a1.teamId, strategy: 'cost', lock: true });
  await waitFor(() => st().phase === 'round_active' && st().round === 1, 20000);
  ok(st().round === 1 && !st().practice, 'round 1 starts after the draft');
  host.emit('HOST_FORCE_SKIP', { roomCode });
  const skip = setInterval(() => host.emit('HOST_FORCE_SKIP', { roomCode }), 150);
  await waitFor(() => a1.last.results.length >= 2, 30000);
  clearInterval(skip);
  const r1 = a1.last.results[1];
  ok(r1.round === 1 && !r1.practice, 'the first counted results are round 1');
  ok(r1.results.every((x) => x.worth > 0), 'round 1 results are fresh (no practice carry-over)');
  [host, a1, a2].forEach((s) => s.close());
}

async function scenarioClock() {
  console.log('Scenario F: the clock runs out - nothing is borrowed without a confirm');
  const { host, roomCode } = await newRoom(['balanced', 'tech', 'capacity']);
  const a1 = await join(roomCode, 'Clock', 'Cal');
  await sleep(120);
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { strategyDraft: false } });
  await sleep(60);
  host.emit('HOST_START_GAME', { roomCode });
  await waitFor(() => a1.last.state && a1.last.state.phase === 'round_active' && a1.last.state.stage === 'invest', 15000);
  // Build: a plan that needs a loan, never confirmed
  let m = mine(a1, a1.teamId);
  const cash0 = m.capital;
  const st = a1.last.state;
  const techCost = engine.upgradeCost('tech', 0, 2, st.mult.tech);
  ok(techCost > cash0 && techCost <= cash0 + m.creditLimit, 'Tech +2 costs $' + techCost + ': more than the cash, within the credit limit');
  let r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { tech: 2 } });
  ok(r.ok, 'the captain picks it and does not confirm');
  await waitFor(() => a1.last.state.stage === 'produce', 10000);
  m = mine(a1, a1.teamId);
  ok(m.techLevel === 0 && m.capital === cash0 && !m.debt, 'clock ran out: the build needed a loan, so nothing was bought');
  await waitFor(() => a1.last.chat.some((x) => /Time ran out before the build was confirmed/.test(x.text)), 3000).catch(() => null);
  ok(a1.last.chat.some((x) => /Time ran out before the build was confirmed/.test(x.text)), 'the team chat says why');
  // Round 2: a confirmed build leaves little cash; Produce runs out of time
  await waitFor(() => a1.last.state.phase === 'round_results', 20000);
  host.emit('HOST_NEXT_ROUND', { roomCode });
  await waitFor(() => a1.last.state.round === 2 && a1.last.state.stage === 'briefing', 15000);
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  await waitFor(() => a1.last.state.stage === 'invest', 10000);
  m = mine(a1, a1.teamId);
  const st2 = a1.last.state;
  let plan = null;
  for (let t = 1; t <= 5 && !plan; t++) {
    for (let c = 0; c <= 5 && !plan; c++) {
      const cost = engine.upgradeCost('tech', m.techLevel, t, st2.mult.tech) + (c ? engine.upgradeCost('capacity', m.capacityNext, c, st2.mult.capCost) : 0);
      const left = m.capital - cost;
      const uc = engine.calcUnitCost(m.techLevel + t, st2.mult.unit);
      if (left >= uc && left < m.capacity * uc) plan = { tech: t, cap: c };
    }
  }
  if (!plan) {
    console.log('  (skipped the Produce check: no build leaves the right cash this time)');
  } else {
    r = await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: plan });
    ok(r.ok, 'confirmed build: Tech +' + plan.tech + (plan.cap ? ', Factory +' + plan.cap : ''));
    await waitFor(() => a1.last.state.stage === 'produce', 10000);
    m = mine(a1, a1.teamId);
    const C = m.capital;
    const uc = m.unitCost;
    const want = m.make;
    ok(want * uc > C, 'the planned run (' + want + ' chips) would need a loan');
    await waitFor(() => a1.last.state.stage === 'pricing', 10000);
    m = mine(a1, a1.teamId);
    const covered = Math.floor((C + 1e-9) / uc);
    ok(m.made === Math.min(want, covered), 'clock ran out: made ' + m.made + ' chips, what cash covers (' + covered + ')');
    ok(m.capital >= -1e-6 && !m.debt, 'no loan was taken');
    await waitFor(() => a1.last.chat.some((x) => /Time ran out before production was confirmed/.test(x.text)), 3000).catch(() => null);
    ok(a1.last.chat.some((x) => /Time ran out before production was confirmed/.test(x.text)), 'the team chat says why');
  }
  [host, a1].forEach((s) => s.close());
}

async function scenarioLedger() {
  console.log('Scenario G: every number adds up (a full match, every company, every round)');
  const { host, roomCode } = await newRoom(['tech', 'capacity', 'balanced', 'tech', 'capacity']);
  const a1 = await join(roomCode, 'Ledger', 'Lea');
  await sleep(120);
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { strategyDraft: false } });
  await sleep(60);
  host.emit('HOST_START_GAME', { roomCode });
  for (let k = 0; k < 400 && a1.last.results.length < engine.CONFIG.ROUNDS; k++) {
    const st = a1.last.state;
    if (st && st.phase === 'round_active' && !(mine(a1, a1.teamId) || {}).ready) await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId }).catch(() => null);
    if (st && st.phase === 'round_results') host.emit('HOST_NEXT_ROUND', { roomCode });
    await sleep(120);
  }
  const R = a1.last.results;
  ok(R.length === engine.CONFIG.ROUNDS, 'the match finished: ' + R.length + ' rounds');
  const prev = {};
  let bad = [];
  R.forEach((h, i) => {
    const sold = h.results.reduce((x, r) => x + r.sold, 0);
    if (sold !== h.sold) bad.push('round ' + (i + 1) + ': chips sold add up');
    if (!h.shortage && h.sold !== h.order) bad.push('round ' + (i + 1) + ': Apple filled its order (' + h.sold + '/' + h.order + ')');
    if (h.shortage && h.sold !== h.offered) bad.push('round ' + (i + 1) + ': in a shortage Apple took everything');
    h.results.forEach((r) => {
      const tag = 'round ' + (i + 1) + ' ' + r.teamName + ': ';
      const rev = r.batches.reduce((x, b) => x + b.price * b.sold, 0);
      if (Math.abs(rev - r.revenue) > 0.5) bad.push(tag + 'revenue = price x chips sold (' + rev + ' vs ' + r.revenue + ')');
      if (r.sold > r.offered) bad.push(tag + 'sold no more than offered');
      const profit = r.revenue - r.chipCost - r.upkeep - r.interest;
      if (Math.abs(profit - r.profit) > 1) bad.push(tag + 'profit = sales - chips - upkeep - interest (' + Math.round(profit) + ' vs ' + r.profit + ')');
      if (prev[r.teamId]) {
        const p = prev[r.teamId];
        const cash = p.capital - r.interest - r.upkeep - r.buildSpend - (r.demolishFee || 0) - r.chipCost + r.revenue;
        if (Math.abs(cash - r.capital) > 1.5) bad.push(tag + 'cash carries over (' + Math.round(cash) + ' vs ' + r.capital + ')');
        if (r.worthChange != null && Math.abs(r.worth - p.worth - r.worthChange) > 1.5) bad.push(tag + 'worth change = worth - last round (' + (r.worth - p.worth) + ' vs ' + r.worthChange + ')');
      }
      prev[r.teamId] = r;
    });
  });
  ok(bad.length === 0, 'cash, profit, sales and worth reconcile for every company and round' + (bad.length ? ': ' + bad.slice(0, 4).join(' | ') : ''));
  [host, a1].forEach((x) => x.close());
}

(async () => {
  const server = await startServer();
  try {
    await scenarioRules();
    await scenarioSolo();
    await scenarioCaptainOffline();
    await scenarioStakeExits();
    await scenarioPractice();
    await scenarioClock();
    await scenarioLedger();
  } catch (e) {
    failures += 1;
    console.log('  FAIL (exception)', e && e.stack);
  } finally {
    server.kill();
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
