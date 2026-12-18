// bots.js
// Profit-maximising company bots. Pure functions: they read a "view" of the
// market (only what a real team could see) and return a decision. The server
// and the balance simulator (tools/sim.js) both use this file, so the bots
// tested offline are exactly the bots that play in class.
//
// How a bot thinks
//  - Planning (production, upgrades): Apple's order shrinks as prices rise,
//    so the more chips everyone brings, the lower the price that sells them
//    all (a market-clearing price). The bot estimates what rivals will bring,
//    then picks the amount that maximises its own profit at the price that
//    clears the market - the classic "how much should we make" trade-off.
//  - Pricing: the bot runs Apple's real purchase (engine.marketOutcome) for
//    every candidate price. It does not assume rivals sit still: it first
//    works out how each rival that has not locked in would best respond to
//    the board, then best-responds to that (with a little weight on "they
//    don't move"). It also values unsold chips: worth making again next
//    round only up to what it can sell, salvage beyond that.
//  - Upgrades: one round of profit with and without the upgrade, times the
//    rounds left, plus the half that stays on the books, minus the cost and
//    any loan interest. It buys only when that clearly pays.
//  - Stakes: buys into a company whose expected growth beats the 20% premium
//    by a margin, using only spare cash. Sells a stake (10% fee) when that
//    company looks set to shrink by more than the fee; buys its own shares
//    back (at today's share price) only when its own growth clearly beats it.
// Personalities (tech / capacity / balanced) only nudge these sums.
'use strict';
const engine = require('./engine');
const C = engine.CONFIG;

function rng(seed) {
  if (seed == null) return Math.random;
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1e9) / 1e9;
  };
}

// ---- unsold chips ---------------------------------------------------------
function salvageOf(unitCost) {
  return (unitCost || 15) * C.INVENTORY_SALVAGE_RATE;
}
function holdValue(view, unitCost) {
  const uc = unitCost || view.me.unitCost;
  if (view.round >= view.totalRounds) return salvageOf(uc);
  return Math.max(salvageOf(uc), Math.min(uc * 0.7, 25));
}
// Value of u unsold chips: useful carry-over up to what we can sell next
// round on top of the automatic 50, salvage-minus beyond that.
function holdSchedule(view, unitCost, expectedSales) {
  const salvage = salvageOf(unitCost || view.me.unitCost);
  if (view.round >= view.totalRounds) return (u) => u * salvage;
  const useful = Math.max(0, Math.round((expectedSales || view.baseDemandPerTeam || 60) - C.MIN_PRODUCTION));
  const hv = holdValue(view, unitCost);
  return (u) => Math.min(u, useful) * hv + Math.max(0, u - useful) * salvage * 0.8;
}

// ---- planning: market-clearing price for a total supply --------------------
// Apple's order at deal price P: N x base x (1 + e (ref - P)/ref), clamped.
// Inverse: the deal price at which Apple takes S chips.
function clearing(view, totalSupply) {
  const N = (view.rivals ? view.rivals.length : 0) + 1;
  const Dref = N * view.baseDemandPerTeam;
  const f = Math.max(C.DEMAND_MIN_FACTOR, Math.min(C.DEMAND_MAX_FACTOR, totalSupply / Math.max(1, Dref)));
  const P = C.DEMAND_REFERENCE_PRICE * (1 - (f - 1) / C.DEMAND_ELASTICITY);
  const maxSold = C.DEMAND_MAX_FACTOR * Dref;
  return { dealPrice: P, sellFraction: Math.min(1, maxSold / Math.max(1, totalSupply)) };
}
// Rivals' supply before they decide: what they hold + last round's extra run.
function rivalSupply(view) {
  return view.rivals.reduce((s, r) => {
    if (r.sellable != null) return s + r.sellable;
    const lastExtra = r.lastMade != null ? Math.max(0, r.lastMade - C.MIN_PRODUCTION) : Math.max(0, (r.lastSold || 0) - C.MIN_PRODUCTION);
    return s + Math.max(C.MIN_PRODUCTION, (r.inventory || 0) + lastExtra);
  }, 0);
}
/**
 * Best extra production for a setup, Cournot style.
 * setup: { techLevel, unitCost, standardCapacity, maxProduction,
 *          producedThisRound, inventory, forcedCost }
 * Returns { extra, profit, price, sold }.
 */
function planRound(view, setup, otherSupply) {
  const premium = view.params.techPremium;
  const tf = 1 + premium * setup.techLevel;
  const maxP = view.maxPrice || C.APPLE_MAX_PRICE;
  const maxExtra = Math.max(0, setup.maxProduction - setup.producedThisRound);
  const So = otherSupply != null ? otherSupply : rivalSupply(view);
  const hold = holdSchedule(view, setup.unitCost, setup.expectedSales != null ? setup.expectedSales : view.me.expectedSales);
  let best = { extra: 0, profit: -Infinity, price: 0, sold: 0 };
  for (let e = 0; e <= maxExtra; e += 5) {
    const q = setup.inventory + e;
    const cl = clearing(view, So + q);
    // a company with better Tech gets the same deal at a higher sticker price
    const price = Math.min(maxP, cl.dealPrice * tf);
    const sold = q * cl.sellFraction;
    const cost = engine.calcProductionCost(e, setup.producedThisRound, setup.standardCapacity, setup.unitCost).cost;
    const profit = price * sold + hold(q - sold) - cost - (setup.forcedCost || 0);
    if (profit > best.profit + 1e-6) best = { extra: e, profit, price: Math.round(price), sold: Math.round(sold) };
  }
  return best;
}

// Everyone is planning at the same time. Instead of assuming rivals repeat
// last round (which makes everyone over- then under-produce, round after
// round), find the supplies where each company's plan is the best answer to
// everyone else's plan (a Cournot equilibrium), using only public facts:
// each rival's chips on hand, levels and therefore costs.
function equilibriumPlans(view, mySetup) {
  const rivals = view.rivals.map((r) => {
    const s = view.costAt(r.techLevel, r.capacityLevel || 0);
    return {
      techLevel: r.techLevel,
      unitCost: s.unitCost,
      standardCapacity: s.standardCapacity,
      maxProduction: s.maxProduction,
      producedThisRound: C.MIN_PRODUCTION,
      inventory: r.inventory != null ? r.inventory : C.MIN_PRODUCTION,
      forcedCost: 0,
      expectedSales: r.lastSold || view.baseDemandPerTeam,
      fixed: r.sellable != null ? r.sellable : null // already known (revealed)
    };
  });
  const all = [mySetup].concat(rivals);
  let supply = all.map((s, i) => (s.fixed != null ? s.fixed : s.inventory + (i === 0 ? 0 : Math.max(0, (view.rivals[i - 1].lastMade || C.MIN_PRODUCTION) - C.MIN_PRODUCTION))));
  let plans = [];
  for (let k = 0; k < 10; k++) {
    const total = supply.reduce((a, b) => a + b, 0);
    plans = all.map((s, i) => (s.fixed != null ? { extra: s.fixed - s.inventory } : planRound(view, s, total - supply[i])));
    const next = all.map((s, i) => (s.fixed != null ? s.fixed : s.inventory + plans[i].extra));
    const moved = next.reduce((m, x, i) => Math.max(m, Math.abs(x - supply[i])), 0);
    supply = supply.map((x, i) => 0.5 * x + 0.5 * next[i]);
    if (moved < 3) break;
  }
  const total = supply.reduce((a, b) => a + b, 0);
  return { mine: planRound(view, mySetup, total - supply[0]), otherSupply: total - supply[0] };
}

// ---- pricing: Apple's real purchase, level-k ---------------------------------
function outcomeFor(view, players) {
  return engine.marketOutcome({
    teams: players.map((p) => ({ teamId: p.teamId, price: p.price, quantity: p.quantity, techLevel: p.techLevel, lockBonus: p.lockBonus || 0 })),
    baseDemandPerTeam: view.baseDemandPerTeam,
    params: view.params
  }).results;
}
// Best price for players[i] given everyone else's prices (several boards
// with weights). Returns { price, value, sold }.
function bestResponse(view, players, i, boards, step) {
  const me = players[i];
  const maxP = me.maxPrice || view.maxPrice || C.APPLE_MAX_PRICE;
  const lo = Math.max(1, Math.ceil(holdValue(view, me.unitCost)) + 1);
  const hold = holdSchedule(view, me.unitCost, me.expectedSales);
  const pf = me.priceFactor || 1; // older batches sell below the asked price
  const evalAt = (p) => {
    let value = 0;
    let sold = 0;
    boards.forEach((b) => {
      const ps = b.players.map((x, j) => (j === i ? { ...x, price: p } : x));
      const s = (outcomeFor(view, ps).find((r) => r.teamId === me.teamId) || { purchased: 0 }).purchased;
      value += b.weight * (p * pf * s + hold(me.quantity - s));
      sold += b.weight * s;
    });
    return { price: p, value, sold };
  };
  let best = { price: Math.min(maxP, Math.max(lo, me.price || lo)), value: -Infinity, sold: 0 };
  if (me.quantity <= 0) return { price: best.price, value: 0, sold: 0 };
  const st = step || 1;
  for (let p = lo; p <= maxP; p += st) {
    const r = evalAt(p);
    if (r.value > best.value + 1e-6) best = r;
  }
  if (st > 1) {
    for (let p = Math.max(lo, best.price - st + 1); p <= Math.min(maxP, best.price + st - 1); p++) {
      const r = evalAt(p);
      if (r.value > best.value + 1e-6) best = r;
    }
  }
  return best;
}

// What a full board is worth to player i: sales at its price plus the value
// of whatever it does not sell.
function valueOn(view, board, i, hold) {
  const me = board[i];
  const s = (outcomeFor(view, board).find((r) => r.teamId === me.teamId) || { purchased: 0 }).purchased;
  return { value: me.price * (me.priceFactor || 1) * s + hold(me.quantity - s), sold: s };
}
function decidePrice(view) {
  const me = view.me;
  const maxP = view.maxPrice || C.APPLE_MAX_PRICE;
  const players = [
    { teamId: me.teamId, price: Math.min(maxP, me.price || view.marketPrice || C.DEMAND_REFERENCE_PRICE), quantity: me.sellable, techLevel: me.techLevel, lockBonus: view.expectedLockBonus || 0, unitCost: me.unitCost, expectedSales: me.expectedSales, locked: false, maxPrice: maxP, priceFactor: me.priceFactor || 1 }
  ].concat(
    view.rivals.map((r) => ({
      teamId: r.teamId,
      maxPrice: r.maxPrice || maxP,
      price: Math.min(r.maxPrice || maxP, r.price > 0 ? r.price : view.marketPrice || C.DEMAND_REFERENCE_PRICE),
      quantity: r.quantity != null ? r.quantity : r.sellable != null ? r.sellable : Math.max(C.MIN_PRODUCTION, r.inventory || 0),
      techLevel: r.techLevel,
      lockBonus: r.lockBonus || 0,
      unitCost: engine.calcUnitCost(r.techLevel, r.capacityLevel || 0),
      expectedSales: r.lastSold || view.baseDemandPerTeam,
      locked: !!r.locked
    }))
  );
  if (me.sellable <= 0) return { price: Math.min(maxP, Math.round(players[0].price)), quantity: 0, expectedSold: 0 };
  const movers = players.map((p, j) => j > 0 && !p.locked);
  const level1 = (board) =>
    board.map((p, j) => (movers[j] ? { ...p, price: bestResponse(view, board, j, [{ players: board, weight: 1 }], 3).price } : p));

  // Sealed window (or nobody left to react): rivals cannot see our price, so
  // best-respond to what they are likely to do anyway.
  if (view.sealed || !movers.some(Boolean)) {
    const board = players.map((p) => ({ ...p }));
    const boards = movers.some(Boolean) ? [{ players: level1(board), weight: 0.7 }, { players: board, weight: 0.3 }] : [{ players: board, weight: 1 }];
    const br = bestResponse(view, boards[0].players, 0, boards, 1);
    return { price: br.price, quantity: me.sellable, expectedSold: Math.round(br.sold) };
  }

  // Open board: we lock now, and everyone who has not locked yet will see
  // our price before they decide (we move first). So for each price we
  // might post, work out how each of them would answer it, then score the
  // price on: they answer (60%), they answer and shade 6% lower (20%),
  // nobody reacts (20%). A sky-high price looks good only if rivals cannot
  // cover Apple's order even after they have seen it - which is rare.
  const hold = holdSchedule(view, me.unitCost, me.expectedSales);
  const lo = Math.max(1, Math.ceil(holdValue(view, me.unitCost)) + 1);
  const score = (p, answered) => {
    const a = answered.map((x, j) => (j === 0 ? { ...x, price: p } : x));
    const u = a.map((x, j) => (movers[j] ? { ...x, price: Math.max(1, Math.round(x.price * 0.94)) } : x));
    const n = players.map((x, j) => (j === 0 ? { ...x, price: p } : x));
    const A = valueOn(view, a, 0, hold);
    const U = valueOn(view, u, 0, hold);
    const N = valueOn(view, n, 0, hold);
    return { value: 0.6 * A.value + 0.2 * U.value + 0.2 * N.value, sold: 0.6 * A.sold + 0.2 * U.sold + 0.2 * N.sold };
  };
  const anchors = [];
  for (let p = lo; p < maxP; p += 4) anchors.push(p);
  anchors.push(maxP);
  let best = null;
  anchors.forEach((p) => {
    const posted = players.map((x, j) => (j === 0 ? { ...x, price: p, locked: true } : x));
    const answered = level1(posted);
    const r = score(p, answered);
    if (!best || r.value > best.value + 1e-6) best = { price: p, value: r.value, sold: r.sold, answered };
  });
  for (let p = Math.max(lo, best.price - 3); p <= Math.min(maxP, best.price + 3); p++) {
    const r = score(p, best.answered);
    if (r.value > best.value + 1e-6) best = { ...best, price: p, value: r.value, sold: r.sold };
  }
  return { price: best.price, quantity: me.sellable, expectedSold: Math.round(best.sold) };
}

// ---- decisions ----------------------------------------------------------------
function decideDraft(view, seed) {
  const r = rng(seed)();
  const bias = view.personality || 'balanced';
  if (bias === 'tech') return r < 0.7 ? 'innovator' : r < 0.85 ? 'cost' : 'scale';
  if (bias === 'capacity') return r < 0.7 ? 'scale' : r < 0.85 ? 'cost' : 'innovator';
  return r < 0.5 ? 'cost' : r < 0.75 ? 'innovator' : 'scale';
}

function setupFor(view, techLevel, capacityLevel) {
  const s = view.costAt(techLevel, capacityLevel);
  return {
    techLevel,
    capacityLevel,
    unitCost: s.unitCost,
    standardCapacity: s.standardCapacity,
    maxProduction: s.maxProduction,
    producedThisRound: C.MIN_PRODUCTION,
    // a steady round: the automatic run is part of the cost of operating
    forcedCost: C.MIN_PRODUCTION * s.unitCost,
    inventory: C.MIN_PRODUCTION
  };
}

/**
 * Upgrades: 'none' | 'tech' | 'capacity' | 'both'.
 * NPV = (steady profit per round with - without) x rounds left
 *       + half the cost (stays on the books) - cost - loan interest.
 */
function decideUpgrades(view) {
  const me = view.me;
  const roundsLeft = Math.max(0, view.totalRounds - view.round + 1);
  const bias = view.personality || 'balanced';
  const opts = [{ key: 'none', t: me.techLevel, c: me.capacityLevel, cost: 0 }];
  const techOk = me.techLevel < C.TECH_MAX && me.nextTechCost != null;
  const capOk = me.capacityLevel < C.CAPACITY_MAX && me.nextCapacityCost != null;
  if (techOk) opts.push({ key: 'tech', t: me.techLevel + 1, c: me.capacityLevel, cost: me.nextTechCost });
  if (capOk) opts.push({ key: 'capacity', t: me.techLevel, c: me.capacityLevel + 1, cost: me.nextCapacityCost });
  if (techOk && capOk) opts.push({ key: 'both', t: me.techLevel + 1, c: me.capacityLevel + 1, cost: me.nextTechCost + me.nextCapacityCost });
  const steady = { ...view, round: Math.min(view.round, view.totalRounds - 1) };
  const profit = {};
  opts.forEach((o) => {
    profit[o.key] = equilibriumPlans(steady, setupFor(view, o.t, o.c)).mine.profit;
  });
  const npv = { none: 0 };
  let best = { key: 'none', value: 0 };
  opts.forEach((o) => {
    if (o.key === 'none') return;
    if (!engine.canAffordUpgrade(me.capital, o.cost)) return;
    const gain = (profit[o.key] - profit.none) * roundsLeft;
    const borrowed = Math.max(0, o.cost - Math.max(0, me.capital));
    const interest = borrowed * C.DEBT_INTEREST_RATE * roundsLeft;
    let value = gain + o.cost * C.UPGRADE_BOOK_RATE - o.cost - interest;
    if (bias === 'tech' && (o.key === 'tech' || o.key === 'both')) value += 0.1 * o.cost;
    if (bias === 'capacity' && (o.key === 'capacity' || o.key === 'both')) value += 0.1 * o.cost;
    npv[o.key] = Math.round(value);
    if (value > Math.max(150, 0.1 * o.cost) && value > best.value) best = { key: o.key, value };
  });
  return { choice: best.key, npv, profit };
}

/** Extra chips to make this round. */
function decideProduction(view) {
  const me = view.me;
  const plan = equilibriumPlans(view, {
    techLevel: me.techLevel,
    unitCost: me.unitCost,
    standardCapacity: me.standardCapacity,
    maxProduction: me.maxProduction,
    producedThisRound: me.producedThisRound,
    inventory: me.inventory,
    forcedCost: 0,
    expectedSales: me.expectedSales
  }).mine;
  return { extra: plan.extra, plannedPrice: plan.price };
}

/**
 * Stakes. view.stakeTargets: [{ teamId, opValue, valuation, maxAmount,
 * recentProfit }]. Returns [{ teamId, amount }].
 */
function decideStakes(view) {
  const me = view.me;
  const targets = view.stakeTargets || [];
  if (!targets.length) return [];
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
 * than the 10% fee by the end (never in the last round: the fee is a sure
 * loss and the stake counts at full value anyway).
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
 * Buying own shares back. view.owners: [{ holderId, fraction, cost,
 * locked }]; view.me.opValue = own company value, view.me.recentProfit.
 * Buys an owner out only when what that slice should be worth at the end
 * beats today's share price by 10%, with cash to spare.
 */
function decideBuybacks(view) {
  const me = view.me;
  const roundsLeft = Math.max(0, view.totalRounds - view.round + 1);
  if (roundsLeft <= 1) return [];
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

module.exports = { equilibriumPlans, decideDraft, decideUpgrades, decideProduction, decidePrice, decideStakes, decideStakeSales, decideBuybacks, planRound, clearing, rivalSupply, bestResponse, holdValue, holdSchedule };
