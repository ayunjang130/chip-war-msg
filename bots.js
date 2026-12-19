// bots.js
// Company bots for the v17 market. Pure functions: they read a "view" (only
// what a real team could see) and return a decision. The server and the
// balance simulator (tools/sim.js) build the view with the same function
// (buildView), so the bots tested offline are exactly the bots in class.
//
// How a bot thinks
//  - Pricing: Apple buys the best value for money first (price / top price
//    for the chip's Tech) and pays each seller its own price. The bot tries
//    every price on the board it can see (rivals that have locked are final;
//    the others may still undercut a little) and keeps the one that earns
//    the most, counting what unsold chips are still worth.
//  - Making chips: as many as it expects to sell (Capacity at most), less
//    what is already in the warehouse, never more than it can pay for.
//  - Upgrades: the extra profit an upgrade should bring over the rounds left
//    against what it really costs (half stays on the books). Capacity is
//    judged against the forecast: next round's order vs every factory.
//    A factory level that keeps standing idle is torn down.
//  - Stakes: buys into a company (worth more than itself) whose expected
//    growth beats the 20% premium by a margin, using only spare cash.
// Personalities (tech / capacity / balanced) only lean on these sums.
'use strict';
const engine = require('./engine');
const C = engine.CONFIG;

function rng(seed) {
  if (seed == null) return Math.random;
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
const LEAN = {
  tech: { tech: 1.0, cap: 0.35, appetite: 0.6, aggr: 0.01 },
  capacity: { tech: 0.2, cap: 1.0, appetite: 0.6, aggr: 0.02 },
  balanced: { tech: 0.6, cap: 0.6, appetite: 0.5, aggr: 0.0 }
};
function leanOf(view) {
  return LEAN[view.personality] || LEAN.balanced;
}

/**
 * What a team can see, in one shape for the server and the simulator.
 * me / rivals: team objects (engine shape). market: { round, totalRounds,
 * params, order, companies, marketValue (last round's marginal value),
 * unitCostMult, capMult, techCostMult, capCostMult, sealed }.
 * offers: { [teamId]: [{ tech, units, price }] } as shown on the board now
 * (frozen for rivals in the sealed window), locked: { [teamId]: bool }.
 */
function buildView({ me, rivals, market, offers, locked, personality }) {
  const m = market || {};
  const capNow = engine.calcCapacity(me.capacityLevel, m.capMult);
  const nextIdx = Math.min(C.ORDER_PER_COMPANY.length - 1, (m.round || 1));
  const nextOrder = (m.round || 1) >= (m.totalRounds || C.ROUNDS) ? 0 : C.ORDER_PER_COMPANY[nextIdx] * (m.companies || 1 + (rivals || []).length);
  const teamView = (t) => ({
    teamId: t.teamId,
    techLevel: t.techLevel || 0,
    capacityLevel: t.capacityLevel || 0,
    capacityNext: engine.capacityNextOf(t),
    capacity: engine.calcCapacity(t.capacityLevel, m.capMult),
    inventory: t.inventory || 0,
    lastSold: t.lastSold || 0,
    lastOffered: t.lastOffered || 0,
    offers: offers && offers[t.teamId] ? offers[t.teamId] : null,
    locked: !!(locked && locked[t.teamId])
  });
  return {
    round: m.round || 1,
    totalRounds: m.totalRounds || C.ROUNDS,
    params: m.params || engine.marketParams(null),
    order: m.order || 0,
    nextOrder,
    companies: m.companies || 1 + (rivals || []).length,
    marketValue: m.marketValue != null ? m.marketValue : null,
    sealed: !!m.sealed,
    personality: personality || 'balanced',
    mult: { unit: m.unitCostMult || 1, cap: m.capMult || 1, tech: m.techCostMult || 1, capCost: m.capCostMult || 1 },
    me: Object.assign(teamView(me), {
      capital: me.capital,
      lots: (me.lots || []).map((l) => ({ tech: l.tech, units: l.units, salvage: l.salvage })),
      restructuring: !!me.restructuring,
      capacity: capNow,
      unitCost: engine.calcUnitCost(me.techLevel, m.unitCostMult),
      creditLimit: engine.calcCreditLimit(me),
      spendRoom: engine.spendRoom(me),
      team: me
    }),
    rivals: (rivals || []).map(teamView)
  };
}

// Every bot wants an upgrade to pay for itself; a personality only makes it
// a little keener on its own kind (x0.92 .. x1.2 of the expected gain).
function eager(lean) {
  return 0.85 + 0.35 * (lean || 0);
}
// The value level the market is likely to clear at (share of top price).
function expectedValue(view) {
  return view.marketValue != null ? Math.max(0.3, Math.min(1, view.marketValue)) : 0.65;
}
function lastFill(view) {
  const me = view.me;
  return me.lastOffered > 0 ? me.lastSold / me.lastOffered : 1;
}
function expectedSales(view) {
  const me = view.me;
  const fair = view.order / Math.max(1, view.companies);
  if (view.round <= 1 || !me.lastOffered) return Math.min(me.capacity, Math.round(fair * 1.15));
  const fill = lastFill(view);
  if (fill >= 0.999) return me.capacity;
  return Math.max(10, Math.min(me.capacity, Math.round(me.lastSold * 1.1 + 8)));
}

/** Upgrades: { tech, cap, demolish } (levels). */
function decideUpgrades(view, seed) {
  const me = view.me;
  const lean = leanOf(view);
  const R = Math.max(1, view.totalRounds - view.round + 1); // rounds left, this one included
  const out = { tech: 0, cap: 0, demolish: 0 };
  const m = expectedValue(view);
  const fill = lastFill(view);
  const ceil = view.params.ceilings;
  const unitStep = C.TECH_UNIT_COST_STEP * view.mult.unit;
  // tear down a top level that keeps standing idle
  const capLevel = me.capacityNext;
  if (capLevel > 0 && view.round > 1 && fill < 0.6) {
    const marginChip = Math.max(0, m * ceil[me.techLevel] - me.unitCost);
    const idleCost = engine.calcUpkeep(capLevel, me.restructuring) - engine.calcUpkeep(capLevel - 1, me.restructuring);
    const topEarns = C.CAPACITY_PER_LEVEL * view.mult.cap * Math.max(0.1, fill) * marginChip;
    if (idleCost > topEarns || me.restructuring) out.demolish = 1;
  }
  if (me.restructuring || out.demolish) return out;
  let room = me.spendRoom - me.creditLimit * (1 - lean.appetite); // keep part of the credit line unused
  const sales = Math.max(10, expectedSales(view));
  // Tech: more per chip (and a better place in Apple's queue) for the rounds left
  if (me.techLevel < C.TECH_MAX && lean.tech > 0) {
    const nt = me.techLevel + 1;
    const cost = engine.upgradeCost('tech', me.techLevel, 1, view.mult.tech);
    const gain = (m * (ceil[nt] - ceil[me.techLevel]) - unitStep) * sales * R * 1.15;
    const real = cost * (1 - C.UPGRADE_BOOK_RATE);
    if (gain * eager(lean.tech) > real && cost <= room) {
      out.tech = 1;
      room -= cost;
    }
  }
  // Capacity: ready next round, so only worth it when the forecast is tight
  if (capLevel < C.CAPACITY_MAX && lean.cap > 0 && R > 1 && view.nextOrder > 0) {
    const nl = capLevel + 1;
    const cost = engine.upgradeCost('capacity', capLevel, 1, view.mult.capCost);
    // Apple buys the best value first: the extra chips sell if the chips of
    // the rivals ahead of us in the queue (better Tech, half of equal Tech)
    // plus ours leave room in next round's order.
    const myTech = me.techLevel + out.tech;
    const ahead = view.rivals.reduce((s, r) => s + engine.calcCapacity(r.capacityNext) * (r.techLevel > myTech ? 0.9 : r.techLevel === myTech ? 0.45 : 0.1), 0);
    const queueRoom = view.nextOrder - ahead - engine.calcCapacity(capLevel) * 0.9;
    const everyone = view.rivals.reduce((s, r) => s + engine.calcCapacity(r.capacityNext), 0) + engine.calcCapacity(nl);
    // ...softened by how oversupplied the whole industry will be (others build too)
    const T = (0.9 * everyone) / view.nextOrder;
    const industry = Math.max(0.15, Math.min(1, (1.45 - T) / 0.45));
    const p = Math.max(0.05, Math.min(0.9, queueRoom / C.CAPACITY_PER_LEVEL)) * industry * (fill >= 0.95 ? 1 : 0.5 + 0.5 * fill);
    const mGlut = everyone > view.nextOrder * 1.35 ? Math.max(0, m - 0.08) : m; // a glut pushes prices down
    const margin = Math.max(0, mGlut * ceil[me.techLevel + out.tech] - me.unitCost - out.tech * unitStep);
    const gain = (C.CAPACITY_PER_LEVEL * p * margin - (engine.calcUpkeep(nl) - engine.calcUpkeep(capLevel))) * (R - 1);
    const real = cost * (1 - C.UPGRADE_BOOK_RATE);
    if (gain * eager(lean.cap) > real && cost <= room) {
      out.cap = 1;
      room -= cost;
    }
  }
  return out;
}

/** Making chips: { make }. */
function decideProduction(view) {
  const me = view.me;
  const cap = me.capacity;
  const stock = Math.min(me.inventory, cap);
  const m = expectedValue(view);
  const price = m * view.params.ceilings[me.techLevel];
  let target = expectedSales(view);
  if (view.round >= view.totalRounds) target = Math.min(target, Math.round(view.order / Math.max(1, view.companies) * 1.3));
  if (price < me.unitCost * 1.05) target = Math.round(target * 0.5); // chips would barely pay
  let make = Math.max(0, Math.min(cap, target) - stock);
  make = Math.min(make, engine.maxAffordableUnits(me.team, me.unitCost, cap));
  return { make: Math.max(0, Math.floor(make)) };
}

// What an unsold chip is still worth to us (book value, or a sale next round).
function holdValue(view, lot) {
  const salvage = lot.salvage;
  if (view.round >= view.totalRounds) return salvage;
  const m = expectedValue(view);
  return Math.max(salvage * C.INVENTORY_DECAY, Math.min(view.me.unitCost * 0.9, m * view.params.ceilings[lot.tech] * 0.6));
}

/**
 * Pricing: { price, prices, sell }. price is for chips of the current Tech;
 * older batches go at the same value for money (prices: none).
 */
function decidePrice(view, seed) {
  const me = view.me;
  const lean = leanOf(view);
  const r = rng(seed);
  const P = view.params;
  const lots = me.lots.filter((l) => l.units > 0);
  if (!lots.length) return { price: Math.round(expectedValue(view) * P.ceilings[me.techLevel]), prices: null, sell: null };
  // rivals as seen: locked = final; open ones may still shave a little off
  const rivalTeams = view.rivals
    .filter((x) => x.offers && x.offers.length)
    .map((x) => ({
      teamId: x.teamId,
      offers: x.offers.map((o) => ({ tech: o.tech, units: o.units, price: x.locked || view.sealed ? o.price : Math.max(1, Math.round(o.price * (0.97 + r() * 0.02))) }))
    }));
  const topNew = P.ceilings[me.techLevel];
  const cheapest = Math.max(1, Math.ceil(me.unitCost * 1.02));
  const minV = Math.min(1, cheapest / topNew);
  const team = me.team;
  const cands = [];
  for (let v = minV; v <= 1.0001; v += 0.01) {
    const price = Math.max(cheapest, Math.min(topNew, Math.round(v * topNew)));
    const offers = engine.buildOffers(team, { price, shipCap: me.capacity, params: P });
    const out = engine.marketOutcome({ teams: rivalTeams.concat([{ teamId: me.teamId, offers }]), order: view.order, params: P, seed: 'bot' });
    const mine = out.byTeam[me.teamId];
    let value = mine.revenue;
    // unsold chips keep some value
    mine.batches.forEach((b) => {
      const lot = lots.find((l) => l.tech === b.tech);
      if (lot) value += (b.units - b.sold) * holdValue(view, lot);
    });
    lots.forEach((l) => {
      const offered = offers.find((o) => o.tech === l.tech);
      const kept = l.units - (offered ? offered.units : 0);
      if (kept > 0) value += kept * holdValue(view, l);
    });
    cands.push({ price, value, sold: mine.sold });
  }
  if (view.personality === 'undercut' || (view.personality === 'undercut1' && view.round === 1)) {
    // test personalities (tools/pricewar.js): dump 15 points under the market,
    // never below cost - every round, or only in round 1
    const price = Math.max(cheapest, Math.min(topNew, Math.round((expectedValue(view) - 0.15) * topNew)));
    return { price, prices: null, sell: null };
  }
  cands.sort((a, b) => b.value - a.value);
  const best = cands[0];
  // a little variety: any price within 1.5% of the best, leaning cheaper for
  // aggressive personalities
  const near = cands.filter((c) => c.value >= best.value * (1 - 0.015));
  near.sort((a, b) => a.price - b.price);
  const pick = near[Math.min(near.length - 1, Math.floor(r() * near.length * (1 - lean.aggr * 10)))] || best;
  return { price: pick.price, prices: null, sell: null, expectedSold: pick.sold };
}

function decideDraft(view, seed) {
  const r = rng(seed)();
  const bias = view.personality || 'balanced';
  if (bias === 'tech') return r < 0.7 ? 'innovator' : r < 0.85 ? 'cost' : 'scale';
  if (bias === 'capacity') return r < 0.7 ? 'scale' : r < 0.85 ? 'cost' : 'innovator';
  return r < 0.5 ? 'cost' : r < 0.75 ? 'innovator' : 'scale';
}

/**
 * Stakes. view.stakeTargets: [{ teamId, opValue, valuation, maxAmount,
 * recentProfit }]. Returns [{ teamId, amount }].
 */
function decideStakes(view) {
  const me = view.me;
  const targets = view.stakeTargets || [];
  if (!targets.length || me.restructuring) return [];
  const roundsLeft = Math.max(0, view.totalRounds - view.round + 1);
  const reserve = 1500 + (view.plannedUpgradeSpend || 0);
  let spare = Math.max(0, Math.min(me.capital - reserve, C.STAKE.MAX_PER_ROUND - (view.investedThisRound || 0)));
  const out = [];
  const ranked = targets
    .map((t) => ({ ...t, growth: Math.max(-0.5, (t.recentProfit * roundsLeft * 0.8) / Math.max(1000, t.opValue)) }))
    .sort((a, b) => b.growth - a.growth);
  for (const t of ranked) {
    if (spare < C.STAKE.MIN_AMOUNT) break;
    const amount = Math.floor(Math.min(spare * 0.5, t.maxAmount, 2500) / 50) * 50;
    if (amount < C.STAKE.MIN_AMOUNT) continue;
    const fraction = amount / (t.valuation + amount);
    const endValue = fraction * Math.max(0, t.opValue + amount) * (1 + t.growth);
    const ret = endValue / amount - 1;
    if (ret > 0.25) {
      out.push({ teamId: t.teamId, amount, expectedReturn: Math.round(ret * 100) / 100 });
      spare -= amount;
    }
  }
  return out;
}
/**
 * Selling stakes. view.holdings: [{ teamId, value, recentProfit, opValue,
 * locked }]. Sells all of a stake whose company looks set to lose more
 * than the 10% fee by the end (never in the last round).
 */
function decideStakeSales(view) {
  const roundsLeft = Math.max(0, view.totalRounds - view.round + 1);
  if (roundsLeft <= 1) return [];
  return (view.holdings || [])
    .filter((h) => !h.locked && h.value > 0)
    .filter((h) => (h.recentProfit * roundsLeft * 0.8) / Math.max(1000, h.opValue) < -C.STAKE.EXIT_FEE)
    .map((h) => ({ teamId: h.teamId, pct: 'all' }));
}
/**
 * Buying own shares back. view.owners: [{ holderId, fraction, cost, locked }];
 * view.me.opValue, view.me.recentProfit. Only when that slice should be
 * worth 10% more than today's price at the end, with cash to spare.
 */
function decideBuybacks(view) {
  const me = view.me;
  const roundsLeft = Math.max(0, view.totalRounds - view.round + 1);
  if (roundsLeft <= 1 || me.restructuring) return [];
  const endValue = Math.max(0, me.opValue || 0) + Math.max(0, me.recentProfit || 0) * roundsLeft * 0.8;
  let spare = Math.max(0, me.capital - 1500 - (view.plannedUpgradeSpend || 0));
  const out = [];
  (view.owners || [])
    .filter((o) => !o.locked && o.cost > 0 && o.fraction * endValue > o.cost * 1.1)
    .sort((a, b) => b.fraction - a.fraction)
    .forEach((o) => {
      if (o.cost <= spare) {
        out.push({ holderId: o.holderId, pct: 'all' });
        spare -= o.cost;
      }
    });
  return out;
}

module.exports = { buildView, decideDraft, decideUpgrades, decideProduction, decidePrice, decideStakes, decideStakeSales, decideBuybacks, expectedSales, expectedValue, holdValue, LEAN };
