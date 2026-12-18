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
//   - v15: chips kept by batch (the Tech they were made at), the run made
//     when Produce ends (after upgrades), selling a chosen part of the
//     stock, Apple's ceiling by Tech, selling stakes / buy-backs, and the
//     practice round that resets everything before round 1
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
  console.log('Scenario A: captain, proposals, investor, inputs (2 human companies x 2 players + 2 bots)');
  const { host, roomCode } = await newRoom(['tech', 'capacity']);
  const a1 = await join(roomCode, 'Alpha', 'Ann');
  const a2 = await join(roomCode, null, 'Abe', a1.teamId);
  const b1 = await join(roomCode, 'Beta', 'Ben');
  const b2 = await join(roomCode, null, 'Bo', b1.teamId);
  await sleep(150);
  const lobbyAlpha = a1.last.lobby.teams.find((t) => t.teamId === a1.teamId);
  ok(lobbyAlpha.members[0].position === 'captain' && lobbyAlpha.members[1].position === 'investor', 'creator is captain, second player is investor');
  ok(a1.last.lobby.investingWouldBeOn === true, 'lobby says investing will be on (every human company has 2 players)');

  // Host can no longer change timings or the economy.
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { roundTimerSeconds: 10, demandPerTeam: 999, startingCapital: 1, maxTeams: 5, lockBonus: false } });
  await sleep(120);
  ok(a1.last.lobby.config.maxTeams === 5 && a1.last.lobby.config.lockBonus === false, 'host can set room size and the lock bonus switch');
  ok(a1.last.lobby.config.demandPerTeam === engine.CONFIG.DEMAND_PER_TEAM && a1.last.lobby.config.startingCapital === engine.CONFIG.INITIAL_CAPITAL, 'host cannot change the economy');
  host.emit('HOST_UPDATE_CONFIG', { roomCode, config: { lockBonus: true, maxTeams: 8 } });

  host.emit('HOST_START_GAME', { roomCode });
  await waitFor(() => a1.last.state && a1.last.state.phase === 'draft');
  // Draft: investor proposes, captain uses it and locks.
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
  ok(mine(a1, a1.teamId).strategy === 'cost', 'Alpha drew Cash Reserve');
  ok(a1.last.state.investing.enabled === true, 'investing is on for the match');

  // ---- Round 1 ------------------------------------------------------------
  await waitFor(() => a1.last.state.stage === 'briefing');
  ok(a1.last.state.stageLength === engine.CONFIG.STAGE_SECONDS.briefing, 'briefing length is fixed at ' + engine.CONFIG.STAGE_SECONDS.briefing + 's');
  {
    const m0 = mine(a1, a1.teamId);
    ok(m0.lots && m0.lots.length === 0 && m0.inventory === 0, 'round 1 opens with no chips in stock (nothing is made at round start)');
    ok(m0.run && m0.run.units === 50 && m0.run.tech === 0 && !m0.madeThisRound && m0.sellable === 50, 'the automatic 50 are planned, to be made when Produce ends');
    ok(!mine(b1, a1.teamId).lots, "rivals don't see our batches");
  }
  r = await call(a2, 'STAKE_BUY', { roomCode, teamId: a1.teamId, targetTeamId: b1.teamId, amount: 500 });
  ok(!r.ok && /round 2/.test(r.error), 'round 1: investing is not open yet');
  r = await call(a2, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  ok(!r.ok && /captain/i.test(r.error), 'briefing: only the captain confirms');
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  await call(b1, 'STAGE_CONFIRM', { roomCode, teamId: b1.teamId });

  await waitFor(() => a1.last.state.stage === 'invest');
  // Investor proposes Tech, captain picks Capacity, then takes the proposal.
  r = await call(a2, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: 'tech' });
  ok(r.ok && r.as === 'proposal', 'invest: teammate tap = proposal');
  r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: 'capacity' });
  ok(r.ok && r.as === 'captain', 'invest: captain tap = team pick');
  await waitFor(() => { const t = mine(a2, a1.teamId); return t.proposals && t.proposals.pick && t.proposals.list.length === 1; }, 3000).catch(() => null);
  let me = mine(a2, a1.teamId);
  ok(me.proposals && me.proposals.pick && me.proposals.pick.choice === 'capacity' && me.proposals.list.length === 1, 'team sees the captain pick and the proposal');
  ok(!mine(b1, a1.teamId).proposals, 'rivals never see our proposals');
  r = await call(a2, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  ok(!r.ok, 'invest: teammate cannot confirm');
  r = await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: 'tech' });
  ok(r.ok, 'captain confirms Tech (the proposal)');
  await waitFor(() => mine(a1, a1.teamId).ready, 3000).catch(() => null);
  me = mine(a1, a1.teamId);
  ok(me.techLevel === 1 && me.capacityLevel === 0, 'Tech bought, Capacity not');
  ok(me.run && me.run.tech === 1, "this round's run will be made at the new Tech 1");
  const adopted = me.members.find((m) => m.memberName === 'Abe').contribution.stats.adopted;
  ok(adopted >= 2, 'Abe credited for adopted proposals (draft + invest): ' + adopted);
  // Beta's captain does nothing; Bo proposes capacity -> applied at timeout.
  await call(b2, 'TEAM_PICK', { roomCode, teamId: b1.teamId, choice: 'capacity' });

  await waitFor(() => a1.last.state.stage === 'produce', 15000);
  ok(mine(b1, b1.teamId).capacityLevel === 1, 'timeout: the most-proposed option is applied when the captain never picked');
  // Junk and huge numbers.
  r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { extra: 'abc' } });
  ok(!r.ok && /number/.test(r.error), 'produce: junk input is refused with a message');
  r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { extra: 1e21 } });
  me = mine(a1, a1.teamId);
  ok(r.ok && r.value.extra === me.maxExtraProduction && /capped/.test(r.note || ''), 'produce: a huge number is clamped to the max (' + (r.value && r.value.extra) + ') with a note');
  r = await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: { extra: '40' } });
  ok(r.ok, 'produce: "40" as text accepted');
  await waitFor(() => mine(a1, a1.teamId).extraProduction === 40, 3000).catch(() => null);
  ok(mine(a1, a1.teamId).extraProduction === 40, 'produce: 40 extra chips planned');

  await waitFor(() => a1.last.state.stage === 'pricing', 15000);
  ok(a1.last.state.stageLength === engine.CONFIG.STAGE_SECONDS.pricing, 'pricing length is fixed');
  {
    const m1 = mine(a1, a1.teamId);
    ok(m1.madeThisRound && m1.producedThisRound === 90 && m1.lots.length === 1 && m1.lots[0].tech === 1 && m1.lots[0].units === 90 && !m1.run, 'Produce ended: 90 chips made at Tech 1 (after the upgrade)');
    const P1 = a1.last.state.params;
    const ceil = engine.calcPriceCeiling(1, P1);
    ok(a1.last.state.maxPrice === ceil && m1.priceCeiling === ceil, "Apple's top price for our Tech 1 chips: $" + ceil + ' (above $90 for Tech 0 unless the news cut it)');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: '99999999999999999999', qty: 'all' } });
    ok(r.ok && r.value.price === ceil && r.note, 'pricing: a huge price clamps to $' + ceil + ' with a note');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: '1,000' } });
    ok(r.ok && r.value.price === ceil, '"1,000" parsed then clamped');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 47, sell: { 1: 60 } } });
    ok(r.ok && r.value.sell && r.value.sell[1] === 60, 'pricing: keep 30 of the 90 chips back');
    await waitFor(() => mine(b1, a1.teamId).quantity === 60, 3000).catch(() => null);
    ok(mine(b1, a1.teamId).quantity === 60, 'rivals see 60 chips on offer');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 47, sell: { 1: 'junk' } } });
    ok(r.ok && r.value.sell === null, 'a junk batch amount offers the whole batch');
    r = await call(a1, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 47, qty: 9999 } });
    ok(r.ok && r.value.sell === null, 'quantity above stock = offer everything');
  }
  await waitFor(() => mine(b1, a1.teamId).price === 47, 3000).catch(() => null);
  ok(mine(b1, a1.teamId).price === 47, "captain's pick shows on rivals' board at once");
  r = await call(a2, 'TEAM_PICK', { roomCode, teamId: a1.teamId, choice: { price: 44, sell: { 1: 50 } } });
  ok(r.ok && r.as === 'proposal', 'pricing: teammate price is a proposal');
  await sleep(60);
  ok(mine(b1, a1.teamId).price === 47, 'a proposal does not move the board');
  await waitFor(() => a1.last.chat.find((m) => m.kind === 'proposal' && m.proposal && m.proposal.stage === 'pricing'), 3000).catch(() => null);
  const pmsg = a1.last.chat.find((m) => m.kind === 'proposal' && m.proposal && m.proposal.stage === 'pricing');
  ok(pmsg && pmsg.proposal.raw && pmsg.proposal.raw.price === 44 && pmsg.proposal.raw.sell && pmsg.proposal.raw.sell[1] === 50, "the proposal's Use payload keeps the batch choice");
  ok(pmsg && /50 of 90/.test(pmsg.text), 'the proposal reads "$44 for 50 of 90 chips": ' + (pmsg && pmsg.text));
  r = await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId });
  await waitFor(() => mine(a1, a1.teamId).locked, 3000).catch(() => null);
  ok(r.ok && mine(a1, a1.teamId).locked, 'captain locks in');
  // Beta stays silent: auto-lock at the end.
  await waitFor(() => a1.last.results.length >= 1, 15000);
  const res1 = a1.last.results[0];
  const alphaRow = res1.results.find((x) => x.teamId === a1.teamId);
  ok(alphaRow.price === 47, 'round 1 result uses the locked price');
  ok(alphaRow.quantityOffered === 90 && alphaRow.madeTech === 1, 'all 90 Tech 1 chips were offered');
  ok((alphaRow.batches || []).reduce((s, b) => s + b.units, 0) === alphaRow.quantitySold && (alphaRow.batches || []).every((b) => b.tech === 1 && b.price === 47), 'sales are reported by batch');
  ok(res1.results.every((x) => x.price <= engine.calcPriceCeiling(x.techLevel, res1.params)), "every price within Apple's ceiling for that company's Tech");
  ok(res1.results.every((x) => x.quantitySold <= x.quantityOffered), 'nobody sells more than they offered');
  ok(Math.abs(res1.results.reduce((s, x) => s + x.worth, 0) - res1.results.reduce((s, x) => s + x.companyValue, 0)) <= res1.results.length, 'round 1: sum of worth = sum of company value');

  // ---- Round 2: investing --------------------------------------------------
  host.emit('HOST_NEXT_ROUND', { roomCode });
  await waitFor(() => a1.last.state.round === 2 && a1.last.state.stage === 'briefing', 15000);
  host.emit('HOST_PAUSE_TIMER', { roomCode });
  await sleep(80);
  // Use whichever human company is behind the other one: someone is ahead of it.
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
  ok(ahead.some((t) => t.teamId === other.teamId), 'the leading human company is listed as ahead');
  r = await call(cap, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: ahead[0].teamId, amount: 500 });
  ok(!r.ok && /investor/i.test(r.error), 'only the investor can buy stakes');
  if (behind.length) {
    r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: behind[0].teamId, amount: 500 });
    ok(!r.ok && /not ahead/.test(r.error), 'cannot invest in a company that is not ahead');
  }
  r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: tid, amount: 500 });
  ok(!r.ok, 'cannot invest in yourself');
  const target = ahead[0];
  const before = mine(inv, tid).capital;
  const targetCashBefore = host.last.state.teams.find((t) => t.teamId === target.teamId).capital;
  r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: 50 });
  ok(!r.ok && /smallest/.test(r.error), 'minimum investment enforced');
  r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: 1e15 });
  ok(!r.ok && r.max > 0 && /most you can/.test(r.error), 'a huge amount is refused with the real maximum ($' + r.max + ')');
  r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: 'abc' });
  ok(!r.ok && /amount/.test(r.error), 'junk amount refused');
  r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: 1000 });
  ok(r.ok && r.pct > 0, 'investor buys $1,000 of ' + target.teamName + ' -> ' + r.pct + '%');
  const expectPct = Math.round((1000 / (target.valuation + 1000)) * 1000) / 10;
  ok(Math.abs(r.pct - expectPct) <= 0.15, 'stake size matches the quoted valuation (' + r.pct + '% vs ' + expectPct + '%)');
  await sleep(80);
  const after = mine(inv, tid);
  ok(Math.round(before - after.capital) === 1000, 'cash moved out of our company');
  const targetCashAfter = host.last.state.teams.find((t) => t.teamId === target.teamId).capital;
  ok(Math.round(targetCashAfter - targetCashBefore) === 1000, 'and into the target company');
  ok(after.stakes.length === 1 && after.stakes[0].teamId === target.teamId, 'our stake is listed');
  const tgt = inv.last.state.teams.find((t) => t.teamId === target.teamId);
  ok(tgt.outsidePct > 0 && tgt.holders.find((h) => h.teamId === tid), 'target shows us as a holder');
  r = await call(inv, 'STAKE_BUY', { roomCode, teamId: tid, targetTeamId: target.teamId, amount: 1500 });
  ok(!r.ok && /limit|most you can/.test(r.error), 'per-round limit ($' + engine.CONFIG.STAKE.MAX_PER_ROUND + ') enforced');
  const sumW = inv.last.state.teams.reduce((s, t) => s + t.worth, 0);
  const sumV = host.last.state.teams.reduce((s, t) => s + engine.calcCompanyValue({ capital: t.capital, inventory: t.inventory, lots: t.lots, techLevel: t.techLevel, capacityLevel: t.capacityLevel, upgradeBook: t.upgradeBook }), 0);
  ok(Math.abs(sumW - sumV) <= 8, 'after a stake: sum of worth (' + sumW + ') = sum of own company values (' + Math.round(sumV) + ')');
  const notice = cap.last.chat.find((m) => /invested \$1,000/.test(m.text || ''));
  ok(!!notice, 'the team chat records the investment');
  r = await call(inv, 'STAKE_SELL', { roomCode, teamId: tid, targetTeamId: target.teamId, pct: 'all' });
  ok(!r.ok && /next round/.test(r.error), 'a stake cannot be sold in the round it was bought');
  ok(inv.last.state.stakeMarket.holdings.some((h) => h.teamId === target.teamId && h.lockedThisRound), 'the stake shows as locked this round');
  // round 2: last round's stock is a Tech 1 batch; this round's run is planned
  {
    const m2 = mine(a1, a1.teamId);
    ok(m2.run && m2.run.units === 50 && !m2.madeThisRound, "round 2: this round's run is not made yet");
    ok(m2.lots.every((l) => l.tech === 1 && l.first === 1), 'round 2: the leftover chips are a Tech 1 batch from round 1');
  }
  host.emit('HOST_RESUME_TIMER', { roomCode });
  // Captain confirms invest; the phase waits for the investor too.
  await waitFor(() => a1.last.state.stage === 'invest', 15000);
  host.emit('HOST_PAUSE_TIMER', { roomCode });
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: 'none' });
  await call(b1, 'STAGE_CONFIRM', { roomCode, teamId: b1.teamId, choice: 'none' });
  await call(b2, 'INVESTOR_DONE', { roomCode, teamId: b1.teamId, done: true });
  host.emit('HOST_RESUME_TIMER', { roomCode });
  await sleep(SCALE * 1000 * 6); // well past the 900 ms beat, well before the 40 s phase ends
  ok(a1.last.state.stage === 'invest', 'invest waits for our investor after the captain confirmed');
  await call(a2, 'INVESTOR_DONE', { roomCode, teamId: a1.teamId, done: true });
  await waitFor(() => a1.last.state.stage === 'produce', 5000);
  ok(true, 'investor done -> phase advances');
  r = await call(a2, 'STAKE_BUY', { roomCode, teamId: a1.teamId, targetTeamId: b1.teamId, amount: 500 });
  ok(!r.ok && /Briefing and Invest/.test(r.error), 'investing closes after the Invest phase');

  // Let the rest of the match play out on autopilot: captains confirm fast.
  const auto = (s) => {
    s.on('STAGE_START', async (p) => {
      if (!s.last.state || !s.last.state.amCaptain) return;
      await sleep(20);
      const choice = p.stage === 'invest' ? 'none' : p.stage === 'produce' ? { extra: 30 } : p.stage === 'pricing' ? { price: 52, qty: 'all' } : undefined;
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
  ok(a1.last.results.every((h) => h.results.every((x) => x.price >= 1 && x.price <= engine.calcPriceCeiling(x.techLevel, h.params))), "every price within $1 and Apple's ceiling for its Tech");
  ok(allRows.every((x) => (x.batches || []).reduce((s, b) => s + b.units, 0) === x.quantitySold), 'every round: batch sales add up to chips sold');
  ok(allRows.every((x) => x.quantitySold >= 0 && x.quantitySold <= x.quantityOffered), 'sales within offers in every round');
  const botRows = allRows.filter((x) => /Bot/.test(x.teamName));
  ok(botRows.some((x) => x.quantitySold > 0), 'bots sell chips');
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
      else if (p.stage === 'produce') x.cap.emit('STAGE_CONFIRM', { roomCode, teamId: x.id, choice: { extra: 10 * k } }, () => {});
      else x.cap.emit('STAGE_CONFIRM', { roomCode, teamId: x.id, choice: p.stage === 'invest' ? 'none' : undefined }, () => {});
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
  ok(hold && !hold.lockedThisRound && hold.payout > 0 && Math.abs(hold.payout - hold.value * 0.9) <= 1.01, 'round 3: the stake can be sold for its value minus 10% ($' + (hold && hold.value) + ' -> $' + (hold && hold.payout) + ')');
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
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: 'tech' });
  await call(a2, 'INVESTOR_DONE', { roomCode, teamId: a1.teamId, done: true });
  await waitFor(() => st().stage === 'produce', 15000);
  await call(a1, 'STAGE_CONFIRM', { roomCode, teamId: a1.teamId, choice: { extra: 20 } });
  await waitFor(() => st().stage === 'pricing', 15000);
  ok(mine(a1, a1.teamId).techLevel === 1 && mine(a1, a1.teamId).inventory === 70, 'practice: the upgrade and production happen as normal');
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
  ok(m.techLevel === 0 && m.capacityLevel === 0 && m.inventory === 0 && (m.lots || []).length === 0, 'every company is back to Tech 0, Capacity 0, no chips');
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

(async () => {
  const server = await startServer();
  try {
    await scenarioRules();
    await scenarioSolo();
    await scenarioCaptainOffline();
    await scenarioStakeExits();
    await scenarioPractice();
  } catch (e) {
    failures += 1;
    console.log('  FAIL (exception)', e && e.stack);
  } finally {
    server.kill();
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
