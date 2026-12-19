// tools/sim.js
// Balance simulator for the v17 market: whole games with the real engine and
// the real bots (bots.js), played the way the server plays them: news and
// Apple's order -> stakes (from round 2) -> upgrades -> making chips ->
// pricing (bots lock one after another and see the board; the last seconds
// are sealed) -> Apple buys -> next round.
//   node tools/sim.js            (report)
//   node tools/sim.js --games 4000 --cards
'use strict';
const path = require('path');
const engine = require(path.join(__dirname, '..', 'engine'));
const bots = require(path.join(__dirname, '..', 'bots'));
const C = engine.CONFIG;

function rng(seed) {
  // mix the seed first: small or neighbouring seeds would otherwise start
  // with tiny, correlated numbers (which quietly favoured the first seat)
  let s = (seed >>> 0) ^ 0x9e3779b9;
  s = Math.imul(s ^ (s >>> 16), 0x85ebca6b);
  s = Math.imul(s ^ (s >>> 13), 0xc2b2ae35);
  s = (s ^ (s >>> 16)) >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296; // uniform in [0, 1)
  };
  next();
  next();
  return next;
}
const PERSONALITIES = ['tech', 'capacity', 'balanced'];
// 'undercut' (tests only): always prices 15 points under last round's value
// a fair shuffle (sorting with a random comparator is biased)
function shuffled(list, r) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function newTeam(id, personality) {
  return {
    teamId: id, personality, capital: C.INITIAL_CAPITAL, techLevel: 0, capacityLevel: 0, capacityNext: 0,
    lots: [], inventory: 0, techSpend: 0, capSpend: [], upgradeBook: 0, shareholders: {}, holderSince: {},
    restructuring: false, everRestructured: false, lastSold: 0, lastOffered: 0, lastProfit: 0, profitHistory: [],
    stakesThisRound: 0, worth: [], totals: { revenue: 0 }
  };
}
function applyCard(t, card) {
  t.card = card;
  const K = globalThis.MSX_CARD_OVERRIDE || C; // tuning runs only
  if (card === 'cost') t.capital += K.STRATEGY_CASH_BONUS;
  else if (card === 'innovator') {
    t.techLevel = 1;
    t.techSpend = C.TECH_UPGRADE_COSTS[0];
    t.capital += K.STRATEGY_INNOV_CASH || 0;
  } else if (card === 'scale') {
    t.capacityLevel = K.SCALE_LATE ? 0 : 1; // late: built during round 1, ready in round 2
    t.capacityNext = 1;
    t.capSpend = [C.CAPACITY_UPGRADE_COSTS[0]];
    t.capital += K.STRATEGY_SCALE_CASH;
  }
  engine.syncBook(t);
}

function playGame(n, seed, opts) {
  const o = opts || {};
  const r = rng(seed);
  const teams = [];
  for (let i = 0; i < n; i++) {
    const p = o.personalities ? o.personalities[i] : PERSONALITIES[Math.floor(r() * 3)];
    const t = newTeam('T' + i, p);
    const card = o.cards ? o.cards[i] : o.noCards ? null : bots.decideDraft({ personality: p }, Math.floor(r() * 1e9));
    if (card) applyCard(t, card);
    teams.push(t);
  }
  const log = { teams, rounds: [] };
  let marketValue = null;
  const recent = [];
  for (let round = 1; round <= C.ROUNDS; round++) {
    const shock = o.noNews ? engine.NEUTRAL_SHOCK : engine.pickProceduralShock(recent);
    recent.push(shock.title);
    if (recent.length > 3) recent.shift();
    const params = engine.marketParams(shock);
    const market = {
      round, totalRounds: C.ROUNDS, params, companies: n,
      order: engine.orderSize(n, round, shock, marketValue),
      marketValue,
      unitCostMult: engine.getUnitCostMultiplier(shock),
      capMult: engine.getCapacityProdMultiplier(shock),
      techCostMult: engine.getCostMultiplier(shock, 'tech'),
      capCostMult: engine.getCostMultiplier(shock, 'capacity')
    };
    // ---- round start: building done, chips age, interest, upkeep, restructuring
    teams.forEach((t) => {
      engine.finishBuilding(t);
      engine.decayLots(t);
      t.interestNow = engine.calcInterest(t);
      t.capital -= t.interestNow;
      t.upkeepNow = engine.calcUpkeep(t.capacityLevel, t.restructuring);
      t.capital -= t.upkeepNow;
      t.restructuring = engine.isOverLimit(t);
      if (t.restructuring) t.everRestructured = true;
      t.stakesThisRound = 0;
      t.startWorth = null;
    });
    const view = (t, extra) => bots.buildView(Object.assign({ me: t, rivals: teams.filter((x) => x !== t), market, personality: t.personality }, extra || {}));
    // ---- stakes (round 2+): only into companies worth more than yours
    if (!o.noStakes && round >= C.STAKE.FIRST_ROUND) {
      shuffled(teams, r).forEach((t) => {
        if (t.restructuring) return;
        const v = view(t);
        v.investedThisRound = t.stakesThisRound;
        v.stakeTargets = teams
          .filter((x) => x !== t && engine.stakeAllowed(t, x, teams))
          .map((x) => {
            const rec = x.profitHistory.slice(-2);
            return { teamId: x.teamId, opValue: engine.calcFullValue(x, teams), valuation: engine.stakeValuation(x, teams), maxAmount: engine.maxStakeAmount(x, t.teamId, teams), recentProfit: rec.length ? rec.reduce((a, b) => a + b, 0) / rec.length : 0 };
          });
        bots.decideStakes(v).forEach((d) => {
          const target = teams.find((x) => x.teamId === d.teamId);
          const most = Math.min(C.STAKE.MAX_PER_ROUND - t.stakesThisRound, engine.maxStakeAmount(target, t.teamId, teams), Math.floor(Math.max(0, t.capital)));
          const amount = Math.min(d.amount, most);
          if (amount < C.STAKE.MIN_AMOUNT) return;
          const q = engine.quoteStake(target, t.teamId, amount, teams);
          target.shareholders[t.teamId] = (target.shareholders[t.teamId] || 0) + q.shares;
          target.holderSince[t.teamId] = round;
          target.capital += amount;
          t.capital -= amount;
          t.stakesThisRound += amount;
          t.staked = (t.staked || 0) + amount;
        });
      });
    }
    // ---- upgrades
    shuffled(teams, r).forEach((t) => {
      const d = bots.decideUpgrades(view(t), Math.floor(r() * 1e9));
      if (d.demolish) engine.applyDemolish(t, d.demolish);
      if (d.tech && !t.restructuring && engine.canSpend(t, engine.upgradeCost('tech', t.techLevel, d.tech, market.techCostMult))) engine.applyTechUpgrade(t, d.tech, market.techCostMult);
      if (d.cap && !t.restructuring && engine.canSpend(t, engine.upgradeCost('capacity', engine.capacityNextOf(t), d.cap, market.capCostMult))) engine.applyCapacityBuild(t, d.cap, market.capCostMult);
    });
    // ---- making chips
    teams.forEach((t) => {
      const v = view(t);
      const d = bots.decideProduction(v);
      const uc = engine.calcUnitCost(t.techLevel, market.unitCostMult);
      const cap = engine.calcCapacity(t.capacityLevel, market.capMult);
      const make = Math.min(d.make, engine.maxAffordableUnits(t, uc, cap));
      t.capital -= make * uc;
      t.madeCost = make * uc;
      if (make > 0) engine.addLot(t, t.techLevel, make, { unitCost: uc, round });
    });
    // ---- pricing: lock one by one, rivals' open offers visible until sealed
    const offers = {};
    const locked = {};
    teams.forEach((t) => {
      const cap = engine.calcCapacity(t.capacityLevel, market.capMult);
      const last = t.lastPrice || Math.round(0.65 * params.ceilings[t.techLevel]);
      offers[t.teamId] = engine.buildOffers(t, { price: last, shipCap: cap, params });
    });
    const orderOfLocks = shuffled(teams, r);
    orderOfLocks.forEach((t, i) => {
      const sealed = i >= Math.floor(n * 0.6); // the last ones lock in the sealed window
      const shown = {};
      teams.forEach((x) => (shown[x.teamId] = x === t || !sealed || locked[x.teamId] ? offers[x.teamId] : x.sealedOffers || offers[x.teamId]));
      const v = view(t, { offers: shown, locked });
      v.sealed = sealed;
      const d = bots.decidePrice(v, Math.floor(r() * 1e9));
      const cap = engine.calcCapacity(t.capacityLevel, market.capMult);
      offers[t.teamId] = engine.buildOffers(t, { price: d.price, prices: d.prices, sell: d.sell, shipCap: cap, params });
      t.lastPrice = d.price;
      locked[t.teamId] = true;
      if (i === Math.floor(n * 0.6) - 1) teams.forEach((x) => (x.sealedOffers = offers[x.teamId]));
    });
    // ---- Apple buys
    const out = engine.marketOutcome({ teams: teams.map((t) => ({ teamId: t.teamId, offers: offers[t.teamId] })), order: market.order, params, seed: 'g' + seed + 'r' + round });
    teams.forEach((t) => {
      const b = out.byTeam[t.teamId];
      const sale = engine.sellFromLots(t, b.batches.filter((x) => x.sold > 0).map((x) => ({ tech: x.tech, units: x.sold, price: x.price })));
      t.capital += sale.revenue;
      t.totals.revenue += sale.revenue;
      t.lastProfit = Math.round(sale.revenue - (t.madeCost || 0) - (t.upkeepNow || 0) - (t.interestNow || 0)); // as the server
      t.profitHistory.push(t.lastProfit);
      t.lastSold = b.sold;
      t.lastOffered = b.offered;
    });
    marketValue = out.shortage ? Math.min(1, (out.marginalValue || 0.7) + 0.05) : out.marginalValue != null ? out.marginalValue : marketValue;
    const W = engine.calcAllWorths(teams);
    teams.forEach((t) => t.worth.push(W[t.teamId]));
    const soldRows = out.rows.filter((x) => x.sold > 0);
    const soldUnits = soldRows.reduce((s, x) => s + x.sold, 0);
    log.rounds.push({
      order: out.order, offered: out.offered, sold: out.sold, shortage: out.shortage,
      avgValue: soldUnits ? soldRows.reduce((s, x) => s + x.sold * x.value, 0) / soldUnits : 0,
      maxShare: Math.max(...teams.map((t) => out.byTeam[t.teamId].sold)) / out.order,
      avgTech: teams.reduce((s, t) => s + t.techLevel, 0) / n,
      avgCapLevel: teams.reduce((s, t) => s + t.capacityLevel, 0) / n,
      restructuring: teams.filter((t) => t.restructuring).length
    });
  }
  return log;
}

function evaluate(games, seed, opts) {
  const o = opts || {};
  const NS = o.ns || [4, 6, 8];
  const st = { games: 0, teams: 0, wins: {}, count: {}, cardWins: {}, cardCount: {}, r3: 0, bottom: 0, bottomBase: 0, base: 0, restr: 0, neg: 0, half: 0, rounds6: 0, short: 0, value: new Array(C.ROUNDS).fill(0), ratio: new Array(C.ROUNDS).fill(0), tech: new Array(C.ROUNDS).fill(0), cap: new Array(C.ROUNDS).fill(0), maxTech: 0, staked: 0 };
  for (let g = 0; g < games; g++) {
    const n = NS[g % NS.length];
    const log = playGame(n, seed + g * 7919, o);
    st.games++;
    st.teams += n;
    st.base += 1 / n;
    const final = log.teams.map((t) => t.worth[C.ROUNDS - 1]);
    const best = Math.max(...final);
    const winners = log.teams.filter((t, i) => final[i] === best);
    log.teams.forEach((t) => {
      st.count[t.personality] = (st.count[t.personality] || 0) + 1;
      if (t.card) st.cardCount[t.card] = (st.cardCount[t.card] || 0) + 1;
      if (t.everRestructured) st.restr++;
      if (t.worth[C.ROUNDS - 1] < 0) st.neg++;
      if (t.staked) st.staked++;
    });
    winners.forEach((w) => {
      st.wins[w.personality] = (st.wins[w.personality] || 0) + 1 / winners.length;
      if (w.card) st.cardWins[w.card] = (st.cardWins[w.card] || 0) + 1 / winners.length;
    });
    const r3 = log.teams.map((t) => t.worth[2]);
    const order3 = r3.map((w, i) => [w, i]).sort((a, b) => b[0] - a[0]);
    if (winners.includes(log.teams[order3[0][1]])) st.r3++;
    const bottom = order3.slice(Math.ceil(n / 2)).map((x) => log.teams[x[1]]);
    if (winners.some((w) => bottom.includes(w))) st.bottom++;
    st.bottomBase += Math.floor(n / 2) / n;
    st.maxTech += Math.max(...log.teams.map((t) => t.techLevel));
    log.rounds.forEach((rd, i) => {
      st.value[i] += rd.avgValue;
      st.ratio[i] += rd.offered / rd.order;
      st.tech[i] += rd.avgTech;
      st.cap[i] += rd.avgCapLevel;
      if (rd.shortage) st.short++;
      if (n >= 6) {
        st.rounds6++;
        if (rd.maxShare >= 0.5) st.half++;
      }
    });
  }
  const G = st.games;
  const share = (w, c) => {
    const out = {};
    Object.keys(c).forEach((k) => (out[k] = +(((w[k] || 0) / G) / (c[k] / st.teams)).toFixed(2)));
    return out;
  };
  return {
    games: G,
    winShare: share(st.wins, st.count),
    cardShare: share(st.cardWins, st.cardCount),
    value: st.value.map((x) => Math.round((x / G) * 100)),
    supplyRatio: st.ratio.map((x) => +(x / G).toFixed(2)),
    shortage: +(st.short / (G * C.ROUNDS)).toFixed(3),
    avgTech: st.tech.map((x) => +(x / G).toFixed(2)),
    avgCapLevel: st.cap.map((x) => +(x / G).toFixed(2)),
    maxTech: +(st.maxTech / G).toFixed(2),
    restructured: +(st.restr / st.teams).toFixed(3),
    negativeWorth: +(st.neg / st.teams).toFixed(3),
    halfOrder: +(st.half / Math.max(1, st.rounds6)).toFixed(3),
    r3LeaderWins: +(st.r3 / G).toFixed(3),
    bottomHalfWins: +(st.bottom / G).toFixed(3),
    randomBaseline: +(st.base / G).toFixed(3),
    investors: +(st.staked / st.teams).toFixed(3)
  };
}

module.exports = { playGame, evaluate, newTeam, applyCard };

if (require.main === module) {
  const args = process.argv.slice(2);
  const games = Number((args[args.indexOf('--games') + 1]) || 0) > 0 && args.includes('--games') ? Number(args[args.indexOf('--games') + 1]) : 2000;
  const t0 = Date.now();
  const opts = {};
  if (args.includes('--no-cards')) opts.noCards = true;
  if (args.includes('--no-stakes')) opts.noStakes = true;
  const e = evaluate(games, 1001, opts);
  console.log(JSON.stringify(e, null, 1));
  if (args.includes('--cards')) {
    // each card forced on one team against random cards
    const cards = ['cost', 'innovator', 'scale'];
    const res = {};
    const fair = {};
    cards.forEach((c) => ((res[c] = 0), (fair[c] = 0)));
    for (let g = 0; g < games; g++) {
      const n = [4, 6, 8][g % 3];
      const rr = rng(77 + g);
      const forced = cards[g % 3];
      const list = [forced].concat(Array.from({ length: n - 1 }, () => cards[Math.floor(rr() * 3)]));
      const log = playGame(n, 5000 + g, { cards: list });
      const final = log.teams.map((t) => t.worth[C.ROUNDS - 1]);
      const best = Math.max(...final);
      fair[forced] += 1 / n;
      if (final[0] === best) res[forced] += 1;
    }
    console.log('card win rate x fair share (forced team vs random cards):', cards.map((c) => c + ' ' + (res[c] / fair[c]).toFixed(2)).join(', '));
  }
  console.log('ms', Date.now() - t0);
}
