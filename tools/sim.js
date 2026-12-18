// tools/sim.js
// Headless match simulator for balance work. Plays full MSX matches with the
// real engine and the real bot brain (bots.js), plus a few scripted "human"
// styles to probe for exploits.
//
//   node tools/sim.js                       # default report
//   N=500 TEAMS=4 node tools/sim.js mirror  # one experiment
//
// Experiments: mirror, mix, draft, scripted, stakes, all (default)
'use strict';
const path = require('path');
const engine = require(path.join(__dirname, '..', 'engine'));
const bots = require(path.join(__dirname, '..', 'bots'));
const C = engine.CONFIG;

const STRATEGIES = {
  cost: { cash: C.STRATEGY_CASH_BONUS },
  innovator: { tech: 1 },
  scale: { cap: 1 }
};

function newTeam(id, policy, personality) {
  return {
    teamId: id,
    policy, // 'bot' | scripted name
    personality: personality || 'balanced',
    capital: C.INITIAL_CAPITAL,
    inventory: 0,
    lots: [],
    techLevel: 0,
    capacityLevel: 0,
    upgradeBook: 0,
    price: 50,
    lastPrice: 50,
    lastSold: 0,
    lastProfit: 0,
    profits: [],
    shareholders: {},
    holderSince: {},
    strategy: null,
    interestPaid: 0,
    soldTotal: 0,
    revenueTotal: 0
  };
}

// Production figures (tunable here for balance work: CAP_BASE, CAP_STEP).
const CAP_BASE = process.env.CAP_BASE != null ? Number(process.env.CAP_BASE) : C.STANDARD_CAPACITY_BASE;
const CAP_STEP = process.env.CAP_STEP != null ? Number(process.env.CAP_STEP) : C.PRODUCTION_PER_LEVEL;
function stdCap(c, m) {
  return Math.round(CAP_BASE + Math.max(0, Math.min(c, C.CAPACITY_MAX)) * CAP_STEP * (Number.isFinite(m) ? m : 1));
}
function costAtFactory(shock) {
  const um = engine.getUnitCostMultiplier(shock);
  const pm = engine.getCapacityProdMultiplier(shock);
  return (t, c) => ({
    unitCost: engine.calcUnitCost(t, c, um),
    standardCapacity: stdCap(c, pm),
    maxProduction: Math.floor(stdCap(c, pm) * C.MAX_PRODUCTION_MULTIPLIER)
  });
}

function upgradeCost(shock, kind, level) {
  return Math.max(1, Math.round(engine.calcUpgradeCost(kind, level) * engine.getCostMultiplier(shock, kind)));
}

// What a team sees (mirrors server.botView). Before the fab runs, the
// automatic 50 counts as already there, which is how the bots plan.
function viewFor(state, team, extra) {
  const { round, shock, params, base, mp } = state;
  const costAt = costAtFactory(shock);
  const mine = costAt(team.techLevel, team.capacityLevel);
  const made = !!team.made;
  const MIN = C.MIN_PRODUCTION;
  const plan = engine.sellPlan(team, null);
  const units = plan.reduce((s, x) => s + x.units, 0);
  const priceFactor = made && units ? plan.reduce((s, x) => s + x.units * engine.batchPrice(1000, team.techLevel, x.tech, params), 0) / units / 1000 : 1;
  return {
    round,
    totalRounds: C.ROUNDS,
    params,
    baseDemandPerTeam: base,
    maxPrice: engine.calcPriceCeiling(team.techLevel, params),
    marketPrice: mp,
    personality: team.personality,
    costAt,
    me: {
      teamId: team.teamId,
      capital: team.capital,
      inventory: made ? team.inventory : team.inventory + MIN,
      techLevel: team.techLevel,
      capacityLevel: team.capacityLevel,
      unitCost: mine.unitCost,
      standardCapacity: mine.standardCapacity,
      maxProduction: mine.maxProduction,
      producedThisRound: made ? team.made : MIN,
      priceFactor,
      sellable: made ? team.inventory : team.inventory + MIN + (team.extra || 0),
      expectedSales: team.lastSold || base,
      price: team.lastPrice,
      nextTechCost: team.techLevel < C.TECH_MAX ? upgradeCost(shock, 'tech', team.techLevel) : null,
      nextCapacityCost: team.capacityLevel < C.CAPACITY_MAX ? upgradeCost(shock, 'capacity', team.capacityLevel) : null
    },
    rivals: state.teams
      .filter((t) => t !== team)
      .map((t) => ({
        teamId: t.teamId,
        price: t.locked ? t.price : t.lastPrice,
        maxPrice: engine.calcPriceCeiling(t.techLevel, params),
        quantity: t.locked ? t.offer : undefined,
        sellable: extra && extra.revealed ? t.inventory : undefined,
        inventory: t.made ? t.inventory : t.inventory + MIN,
        lastSold: t.lastSold,
        lastMade: t.lastMade,
        techLevel: t.techLevel,
        capacityLevel: t.capacityLevel,
        lockBonus: t.locked ? t.lockBonus : 0,
        locked: !!t.locked
      }))
  };
}

// ---- scripted "human" styles (for exploit probing) --------------------------
const SCRIPTED = {
  // prices at last market price, offers all, never upgrades, makes 70 chips
  naive: { upgrades: () => 'none', extra: () => 20, price: (s) => Math.round(s.mp || 50) },
  // always Apple's ceiling for its chips
  maxprice: { upgrades: () => 'none', extra: () => 0, price: (s, t, v) => v.maxPrice },
  // dumps at $12
  dumper: { upgrades: () => 'none', extra: (s, t, v) => v.me.maxProduction - 50, price: () => 12 },
  // buys Tech every round while credit allows, prices +20% over market
  techrush: { upgrades: () => 'tech', extra: () => 20, price: (s, t, v) => Math.min(v.maxPrice, Math.round((s.mp || 50) * 1.2)) },
  // buys Capacity every round, makes max at normal cost, undercuts 10%
  caprush: { upgrades: () => 'capacity', extra: (s, t, v) => Math.max(0, v.me.standardCapacity - 50), price: (s) => Math.round((s.mp || 50) * 0.9) },
  // overproduces to the hard limit every round at market price
  flood: { upgrades: () => 'none', extra: (s, t, v) => v.me.maxProduction - 50, price: (s) => Math.round(s.mp || 50) },
  // hoards: makes the maximum early, sells only its newest batch at a premium
  hoarder: { upgrades: () => 'tech', extra: (s, t, v) => v.me.maxProduction - 50, price: (s, t, v) => Math.min(v.maxPrice, Math.round((s.mp || 50) * 1.15)), sellNewestOnly: true }
};

function applyUpgrade(state, team, choice) {
  const doOne = (kind) => {
    const lv = kind === 'tech' ? team.techLevel : team.capacityLevel;
    if (lv >= (kind === 'tech' ? C.TECH_MAX : C.CAPACITY_MAX)) return;
    const cost = upgradeCost(state.shock, kind, lv);
    if (!engine.canAffordUpgrade(team.capital, cost)) return;
    team.capital -= cost;
    team.upgradeBook += cost;
    if (kind === 'tech') team.techLevel += 1;
    else team.capacityLevel += 1;
    team.upgradeSpend = (team.upgradeSpend || 0) + cost;
  };
  if (choice === 'tech' || choice === 'both') doOne('tech');
  if (choice === 'capacity' || choice === 'both') doOne('capacity');
}

function recentProfit(t) {
  return t.profits.length ? t.profits.slice(-2).reduce((s, p) => s + p, 0) / Math.min(2, t.profits.length) : 0;
}

function playMatch(cfg) {
  const teams = cfg.teams.map((t, i) => newTeam('T' + i, t.policy || 'bot', t.personality));
  const state = { teams, round: 0, mp: 0, history: [], stakesOn: !!cfg.stakes };
  const MARKET = C.STAKE.MARKET_HOLDER;
  // draft
  teams.forEach((t, i) => {
    const card = (cfg.teams[i].card) || (t.policy === 'bot' ? bots.decideDraft({ personality: t.personality }) : 'cost');
    t.strategy = card;
    if (card === 'cost') t.capital += Number(process.env.COST_CASH || C.STRATEGY_CASH_BONUS);
    if (card === 'innovator') {
      t.techLevel = 1;
      t.upgradeBook += C.TECH_UPGRADE_COST;
      t.capital += Number(process.env.INNOV_CASH || 0);
    }
    if (card === 'scale') {
      t.capacityLevel = 1;
      t.upgradeBook += C.CAPACITY_UPGRADE_COST;
      t.capital += Number(process.env.SCALE_CASH != null ? process.env.SCALE_CASH : C.STRATEGY_SCALE_CASH);
    }
  });
  for (let round = 1; round <= C.ROUNDS; round++) {
    state.round = round;
    state.shock = cfg.calm ? engine.NEUTRAL_SHOCK : engine.pickProceduralShock([]);
    state.params = engine.marketParams(state.shock);
    state.base = engine.getEffectiveDemandPerTeam(C.DEMAND_PER_TEAM, state.shock);
    const costAt = costAtFactory(state.shock);
    // interest; the fab runs later, after the upgrades
    teams.forEach((t) => {
      const interest = engine.calcInterest(t.capital);
      t.capital -= interest;
      t.interestPaid += interest;
      t.made = 0;
      t.extra = 0;
      t.locked = false;
      t.lockBonus = 0;
      t.startValue = engine.calcWorth(t, teams);
    });
    // invest: everyone decides on what they saw at the start of the phase
    const choices = teams.map((t) => {
      const v = viewFor(state, t);
      return t.policy === 'bot' ? bots.decideUpgrades(v).choice : SCRIPTED[t.policy].upgrades(state, t, v);
    });
    teams.forEach((t, i) => applyUpgrade(state, t, choices[i]));
    // stakes: buy, then sell / buy back (bots only)
    if (state.stakesOn && round >= C.STAKE.FIRST_ROUND) {
      teams.forEach((t) => {
        if (t.policy !== 'bot') return;
        const v = viewFor(state, t);
        v.stakeTargets = teams
          .filter((x) => x !== t && (process.env.STAKE_ANY ? true : engine.stakeAllowed(t, x, teams)))
          .map((x) => ({
            teamId: x.teamId,
            opValue: engine.calcFullValue(x, teams),
            valuation: engine.stakeValuation(x, teams),
            maxAmount: engine.maxStakeAmount(x, t.teamId, teams),
            recentProfit: recentProfit(x)
          }));
        bots.decideStakes(v).forEach((d) => {
          const target = teams.find((x) => x.teamId === d.teamId);
          if (!engine.stakeAllowed(t, target, teams) && !process.env.STAKE_ANY) return;
          const amount = Math.min(d.amount, engine.maxStakeAmount(target, t.teamId, teams), Math.max(0, t.capital));
          if (amount < C.STAKE.MIN_AMOUNT) return;
          const q = engine.quoteStake(target, t.teamId, amount, teams);
          target.shareholders[t.teamId] = (target.shareholders[t.teamId] || 0) + q.shares;
          target.holderSince[t.teamId] = round;
          target.capital += amount;
          t.capital -= amount;
          t.staked = (t.staked || 0) + amount;
        });
        if (process.env.NO_EXITS) return;
        v.holdings = teams
          .filter((x) => x !== t && (x.shareholders[t.teamId] || 0) > 0)
          .map((x) => ({ teamId: x.teamId, value: engine.stakeValue(x, t.teamId, teams), recentProfit: recentProfit(x), opValue: engine.calcFullValue(x, teams), locked: x.holderSince[t.teamId] === round }));
        bots.decideStakeSales(v).forEach((d) => {
          const target = teams.find((x) => x.teamId === d.teamId);
          const q = engine.stakeSaleQuote(target, t.teamId, target.shareholders[t.teamId], teams);
          if (q.payout <= 0) return;
          delete target.shareholders[t.teamId];
          target.shareholders[MARKET] = (target.shareholders[MARKET] || 0) + q.shares;
          t.capital += q.payout;
          t.sold = (t.sold || 0) + q.payout;
        });
        v.me.opValue = engine.calcFullValue(t, teams);
        v.me.recentProfit = recentProfit(t);
        v.me.capital = t.capital;
        v.owners = Object.keys(t.shareholders)
          .filter((id) => (t.shareholders[id] || 0) > 0)
          .map((id) => ({ holderId: id, fraction: engine.holderFraction(t, id), cost: engine.buybackQuote(t, id, t.shareholders[id], teams).cost, locked: id !== MARKET && t.holderSince[id] === round }));
        bots.decideBuybacks(v).forEach((d) => {
          const q = engine.buybackQuote(t, d.holderId, t.shareholders[d.holderId], teams);
          if (t.capital < q.cost) return;
          delete t.shareholders[d.holderId];
          t.capital -= q.cost;
          const h = teams.find((x) => x.teamId === d.holderId);
          if (h) h.capital += q.cost;
          t.boughtBack = (t.boughtBack || 0) + q.cost;
        });
      });
    }
    // produce: everyone plans on the same snapshot, then every fab runs
    const extras = teams.map((t) => {
      const v = viewFor(state, t);
      const maxE = Math.max(0, v.me.maxProduction - C.MIN_PRODUCTION);
      const e = t.policy === 'bot' ? bots.decideProduction(v).extra : SCRIPTED[t.policy].extra(state, t, v);
      return Math.max(0, Math.min(maxE, Math.round(e)));
    });
    teams.forEach((t, i) => {
      const s = costAt(t.techLevel, t.capacityLevel);
      const units = C.MIN_PRODUCTION + extras[i];
      const run = engine.calcProductionCost(units, 0, s.standardCapacity, s.unitCost);
      t.capital -= run.cost;
      engine.addLot(t, t.techLevel, units, { salvage: engine.calcSalvageValue(t.techLevel, t.capacityLevel), unitCost: run.cost / units, round });
      t.extra = extras[i];
      t.made = units;
      t.roundCost = run.cost;
      t.lastMade = units;
    });
    // pricing: random order, each sees earlier lock-ins
    const order = teams.slice().sort(() => Math.random() - 0.5);
    let lockN = 0;
    order.forEach((t) => {
      const v = viewFor(state, t, { revealed: true });
      lockN += 1;
      const bonus = C.LOCK_ORDER_BONUS[lockN - 1] || 0;
      v.expectedLockBonus = bonus;
      v.me.sellable = t.inventory;
      const price = t.policy === 'bot' ? bots.decidePrice(v).price : SCRIPTED[t.policy].price(state, t, v);
      t.price = Math.max(1, Math.min(v.maxPrice, Math.round(price)));
      t.sell = t.policy !== 'bot' && SCRIPTED[t.policy].sellNewestOnly ? Object.fromEntries(t.lots.map((l) => [l.tech, l.tech === t.techLevel ? 'all' : 0])) : null;
      t.offer = engine.offeredUnits(t, t.sell);
      t.locked = true;
      t.lockBonus = bonus;
      t.lockOrder = lockN;
    });
    // resolve: Apple's order, then each team sells from its batches
    const plans = {};
    const entries = teams.map((t) => {
      plans[t.teamId] = engine.sellPlan(t, t.sell);
      return { teamId: t.teamId, price: t.price, quantity: t.offer, techLevel: t.techLevel, lockBonus: t.lockBonus, lockOrder: t.lockOrder };
    });
    const out = engine.marketOutcome({ teams: entries, baseDemandPerTeam: state.base, params: state.params });
    const res = out.results;
    let revenueAll = 0;
    res.forEach((r) => {
      const t = teams.find((x) => x.teamId === r.teamId);
      const sale = engine.sellFromLots(t, engine.splitSale(plans[t.teamId], r.purchased), r.price, state.params);
      t.capital += sale.revenue;
      revenueAll += sale.revenue;
      t.lastSold = r.purchased;
      t.lastPrice = r.price;
      t.soldTotal += r.purchased;
      t.revenueTotal += sale.revenue;
      t.lastProfit = sale.revenue - t.roundCost;
      t.profits.push(t.lastProfit);
    });
    const soldAll = res.reduce((s, r) => s + r.purchased, 0);
    state.mp = soldAll > 0 ? Math.round((revenueAll / soldAll) * 100) / 100 : engine.calcMarketPrice(res, state.mp);
    state.history.push({
      round,
      mp: state.mp,
      demand: out.totalDemand,
      sold: soldAll,
      offered: entries.reduce((s, e) => s + e.quantity, 0),
      prices: teams.map((t) => t.price),
      shock: state.shock.title,
      worth: teams.map((t) => Math.round(engine.calcWorth(t, teams))),
      detail: teams.map((t) => ({ id: t.teamId, extra: t.extra, offer: t.offer, sold: t.lastSold, price: t.price, inv: t.inventory, tech: t.techLevel, cap: t.capacityLevel, cash: Math.round(t.capital), made: t.made }))
    });
  }
  const final = teams.map((t) => ({
    teamId: t.teamId,
    policy: t.policy,
    personality: t.personality,
    strategy: t.strategy,
    worth: engine.calcWorth(t, teams),
    opValue: engine.calcCompanyValue(t),
    tech: t.techLevel,
    cap: t.capacityLevel,
    inventory: t.inventory,
    capital: t.capital,
    sold: t.soldTotal,
    staked: t.staked || 0,
    stakeSales: t.sold || 0,
    boughtBack: t.boughtBack || 0,
    interest: t.interestPaid
  }));
  return { final, history: state.history };
}

// ---- reporting -------------------------------------------------------------
function mean(a) {
  return a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
}
function pctl(a, q) {
  const s = a.slice().sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0;
}
function gini(xs) {
  const a = xs.map((x) => Math.max(0, x)).sort((x, y) => x - y);
  const n = a.length;
  const sum = a.reduce((s, x) => s + x, 0);
  if (!sum) return 0;
  let cum = 0;
  a.forEach((x, i) => (cum += (2 * (i + 1) - n - 1) * x));
  return cum / (n * sum);
}

function runMany(n, makeCfg) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(playMatch(makeCfg(i)));
  return out;
}

function reportMarket(label, games) {
  const rounds = C.ROUNDS;
  const mpByRound = [];
  const fillByRound = [];
  for (let r = 0; r < rounds; r++) {
    mpByRound.push(mean(games.map((g) => g.history[r].mp)));
    fillByRound.push(mean(games.map((g) => g.history[r].sold / Math.max(1, g.history[r].offered))));
  }
  const worths = games.flatMap((g) => g.final.map((f) => f.worth));
  const ginis = games.map((g) => gini(g.final.map((f) => f.worth)));
  const leaderChanges = games.map((g) => {
    let changes = 0;
    let prev = null;
    g.history.forEach((h) => {
      const lead = h.worth.indexOf(Math.max(...h.worth));
      if (prev != null && lead !== prev) changes += 1;
      prev = lead;
    });
    return changes;
  });
  const zeroSales = games.map((g) => g.history.filter((h) => h.sold === 0).length);
  const ranks = (arr) => {
    const idx = arr.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]);
    const r = new Array(arr.length);
    idx.forEach((x, k) => (r[x[1]] = k + 1));
    return r;
  };
  const spearman = games.map((g) => {
    const a = ranks(g.history[1].worth);
    const b = ranks(g.final.map((f) => f.worth));
    const n = a.length;
    const d2 = a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0);
    return 1 - (6 * d2) / (n * (n * n - 1));
  });
  const comeback = games.filter((g) => {
    const a = ranks(g.history[1].worth);
    const b = ranks(g.final.map((f) => f.worth));
    const lastIdx = a.indexOf(a.length);
    return b[lastIdx] <= 2;
  }).length / games.length;
  console.log(`\n== ${label} (${games.length} matches)`);
  console.log('  market price by round :', mpByRound.map((x) => '$' + x.toFixed(1)).join('  '));
  console.log('  sell-through by round :', fillByRound.map((x) => (x * 100).toFixed(0) + '%').join('  '));
  console.log('  final worth  mean $' + mean(worths).toFixed(0) + '  p10 $' + pctl(worths, 0.1).toFixed(0) + '  p90 $' + pctl(worths, 0.9).toFixed(0) + '  min $' + Math.min(...worths).toFixed(0));
  console.log('  inequality (Gini) mean ' + mean(ginis).toFixed(3) + ' | lead changes per match ' + mean(leaderChanges).toFixed(2) + ' | rounds with no sales ' + mean(zeroSales).toFixed(2));
  console.log('  rank after R2 vs final (Spearman) ' + mean(spearman).toFixed(2) + ' | last after R2 finishes top-2: ' + (comeback * 100).toFixed(0) + '%');
  const tech = mean(games.flatMap((g) => g.final.map((f) => f.tech)));
  const cap = mean(games.flatMap((g) => g.final.map((f) => f.cap)));
  const inv = mean(games.flatMap((g) => g.final.map((f) => f.inventory)));
  console.log('  end levels: Tech ' + tech.toFixed(2) + '  Capacity ' + cap.toFixed(2) + '  unsold chips ' + inv.toFixed(0));
  const det = games.flatMap((g) => g.history.flatMap((h) => h.detail));
  const capHit = det.filter((d) => d.made > stdCap(d.cap, 1)).length / Math.max(1, det.length);
  console.log('  sold per company per round ' + mean(det.map((d) => d.sold)).toFixed(1) + ' | made beyond normal capacity (overtime) in ' + (capHit * 100).toFixed(0) + '% of company-rounds');
}

function winShare(games, key) {
  const wins = {};
  const count = {};
  const worth = {};
  games.forEach((g) => {
    const best = Math.max(...g.final.map((f) => f.worth));
    const winners = g.final.filter((f) => f.worth === best);
    g.final.forEach((f) => {
      const k = f[key];
      count[k] = (count[k] || 0) + 1;
      worth[k] = (worth[k] || 0) + f.worth;
    });
    winners.forEach((f) => (wins[f[key]] = (wins[f[key]] || 0) + 1 / winners.length));
  });
  const n = games[0].final.length;
  Object.keys(count)
    .sort()
    .forEach((k) => {
      console.log(`  ${k.padEnd(12)} win share per entry ${((wins[k] || 0) / count[k] * 100).toFixed(1)}% (fair ${(100 / n).toFixed(1)}%) · mean worth $${(worth[k] / count[k]).toFixed(0)}`);
    });
}

if (require.main !== module) { module.exports = { playMatch }; return; }
const N = Number(process.env.N || 300);
const TEAMS = Number(process.env.TEAMS || 4);
const which = process.argv[2] || 'all';
const pers = ['balanced', 'tech', 'capacity'];
const t0 = Date.now();

if (which === 'mirror' || which === 'all') {
  const g = runMany(N, () => ({ teams: Array.from({ length: TEAMS }, () => ({ personality: 'balanced' })) }));
  reportMarket(`Mirror: ${TEAMS} balanced bots`, g);
}
if (which === 'mix' || which === 'all') {
  const g = runMany(N, () => ({ teams: Array.from({ length: TEAMS }, (_, i) => ({ personality: pers[i % 3] })) }));
  reportMarket(`Mix of personalities (${TEAMS})`, g);
  winShare(g, 'personality');
}
if (which === 'draft' || which === 'all') {
  const cards = ['cost', 'innovator', 'scale'];
  const g = runMany(N, (i) => ({ teams: Array.from({ length: TEAMS }, (_, j) => ({ personality: 'balanced', card: cards[(i + j) % 3] })) }));
  console.log(`\n== Draft cards (${N} matches, ${TEAMS} balanced bots, cards rotated)`);
  winShare(g, 'strategy');
}
if (which === 'scripted' || which === 'all') {
  Object.keys(SCRIPTED).forEach((name) => {
    const g = runMany(Math.max(50, Math.round(N / 3)), () => ({ teams: [{ policy: name }].concat(Array.from({ length: TEAMS - 1 }, (_, i) => ({ personality: pers[i % 3] }))) }));
    const mine = g.map((x) => x.final[0].worth);
    const rest = g.flatMap((x) => x.final.slice(1).map((f) => f.worth));
    const wins = g.filter((x) => x.final[0].worth >= Math.max(...x.final.map((f) => f.worth))).length;
    console.log(`  scripted ${name.padEnd(9)} vs bots: worth $${mean(mine).toFixed(0)} vs bots $${mean(rest).toFixed(0)} · wins ${((wins / g.length) * 100).toFixed(0)}% (fair ${(100 / TEAMS).toFixed(0)}%)`);
  });
}
if (which === 'stakes' || which === 'all') {
  const g0 = runMany(N, () => ({ teams: Array.from({ length: TEAMS }, (_, i) => ({ personality: pers[i % 3] })) }));
  const g1 = runMany(N, () => ({ stakes: true, teams: Array.from({ length: TEAMS }, (_, i) => ({ personality: pers[i % 3] })) }));
  console.log(`\n== Stakes off vs on (${N} matches each)`);
  reportMarket('stakes OFF', g0);
  reportMarket('stakes ON', g1);
  const inv = g1.flatMap((x) => x.final).filter((f) => f.staked > 0);
  console.log('  teams that bought stakes: ' + ((inv.length / (g1.length * TEAMS)) * 100).toFixed(0) + '% · avg staked $' + mean(inv.map((f) => f.staked)).toFixed(0));
  const fin = g1.flatMap((x) => x.final);
  console.log('  stake sales: ' + ((fin.filter((f) => f.stakeSales > 0).length / fin.length) * 100).toFixed(0) + '% of teams · buy-backs: ' + ((fin.filter((f) => f.boughtBack > 0).length / fin.length) * 100).toFixed(0) + '% of teams');
}
console.log('\n(' + ((Date.now() - t0) / 1000).toFixed(1) + 's)');

module.exports = { playMatch };
