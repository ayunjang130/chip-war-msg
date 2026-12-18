// engine.js
// MSX (Model Semiconductor Exchange) - pure game-logic engine, no dependencies.
// The same file runs on the server (require('./engine')) and in the browser
// (served at /js/engine.js as window.MSXEngine), so the Analyst, the option
// estimates and the server all use exactly the same math.
//
// ECONOMIC MODEL (v15)
// --------------------
// Every round Apple buys chips from all companies.
//
//  1. Order size. Apple starts from DEMAND_PER_TEAM chips per company (x this
//     round's news), then reacts to the price level: cheaper chips -> a bigger
//     order, dearer chips -> a smaller one.
//  2. The split. Apple judges each offer by its "deal price":
//         deal = price / (1 + 10% x Tech)  x  (1 - early-lock edge)
//     (a better chip is worth more per dollar, so a Tech company can charge
//     more for the same deal). Each company's slice of the order is
//     proportional to (1 / deal) ^ SHARE_ELASTICITY: the better the deal, the
//     bigger the slice, but nobody takes everything just for being cheapest.
//     A company that cannot fill its slice sells everything it offered and the
//     rest of its slice goes to the others.
//     Apple's ceiling is a value cap: at most $90 for a standard chip, 10%
//     more per Tech level (news can move it). Above it Apple does not buy.
//  2b. Chip batches. A chip keeps the Tech it was made with: unsold chips
//     wait in batches, and an upgrade makes only NEW chips better. The price
//     a company sets is for chips of its current Tech; an older batch is
//     offered at the same value for Apple (priced down by its Tech gap), and
//     Apple takes the same share of every batch put up for sale.
//  3. Costs. A chip costs 15 + 2 x Tech - 1 x Capacity to make (advanced chips
//     are harder to make; a bigger fab is more efficient). The fab makes 50
//     chips every round automatically (its running cost). Extra chips cost the
//     unit cost up to the fab's standard capacity (60 + 30 per Capacity
//     level), 1.5x beyond it (overtime), and no fab makes more than 1.5x its
//     standard capacity.
//     The round's chips are made at the end of the Produce phase, after that
//     round's upgrades.
//  4. Upgrades are one-off investments that pay back over the remaining
//     rounds. Tech: charge more for the same slice. Capacity: cheaper chips and
//     more of them without overtime. Half of what was paid stays on the books.
//  5. Cash below $0 is a loan: 5% interest per round. Upgrades may draw on a
//     credit line down to -$3,000.
//  6. Stakes (optional): a company may buy new shares in another company at
//     that company's value + 20%. A stake rises and falls with that company.
//     From the next round it can be sold to outside investors (value - 10%),
//     the company can buy it back at today's share price, and 10%+ gives a
//     board seat (see that company's plans as it makes them).
//
//  Company value = cash + each unsold batch x half what it cost to make
//                  + 50% of upgrade spend.
//  Team worth    = your share of your own company + your stakes in others.
//  The highest team worth after the last round wins.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MSXEngine = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CONFIG = Object.freeze({
    ROUNDS: 6,
    // Fixed phase lengths (seconds). Not host-configurable: the economy and
    // the bots are tuned for these.
    STAGE_SECONDS: Object.freeze({ briefing: 30, invest: 40, produce: 35, pricing: 50 }),
    DRAFT_SECONDS: 40,
    SEALED_SECONDS: 15, // last seconds of Pricing: rivals' changes are hidden

    INITIAL_CAPITAL: 5000,
    INITIAL_INVENTORY: 0,
    INITIAL_TECH: 0,
    INITIAL_CAPACITY: 0,

    // ---- production ------------------------------------------------------
    // v15: a fab at Capacity 0 makes 60 chips at normal cost (90 at most with
    // overtime). A company sells ~75 a round, so volume needs Capacity
    // (before, 100/150 at Capacity 0 meant the extra output never mattered).
    STANDARD_CAPACITY_BASE: 60, // normal-cost output at Capacity 0
    PRODUCTION_PER_LEVEL: 30, // + normal-cost output per Capacity level
    MIN_PRODUCTION: 50, // made and paid automatically every round
    MAX_PRODUCTION_MULTIPLIER: 1.5, // hard limit = standard capacity x 1.5
    OVERTIME_MULTIPLIER: 1.5, // chips beyond standard capacity cost 1.5x
    BASE_UNIT_COST: 15,
    TECH_UNIT_COST_STEP: 2, // advanced chips cost $2 more per Tech level
    CAPACITY_UNIT_SAVING: 1, // a bigger fab saves $1 per chip per level
    MIN_UNIT_COST: 1,

    // ---- Apple's order -----------------------------------------------------
    TECH_PREMIUM: 0.1, // each Tech level: Apple values the chip 10% more
    SHARE_ELASTICITY: 3, // how strongly a better deal wins a bigger slice
    DEMAND_PER_TEAM: 70, // chips per company at the reference price
    DEMAND_REFERENCE_PRICE: 50,
    DEMAND_ELASTICITY: 0.8, // order size reacts to the price level
    DEMAND_MIN_FACTOR: 0.4,
    DEMAND_MAX_FACTOR: 1.6,
    // Apple's ceiling, as a deal price: it pays at most this for a standard
    // (Tech 0) chip, and 10% more per Tech level, the same value cap for
    // everyone. News can move it (rush order up, chip glut down).
    APPLE_MAX_PRICE: 90,
    // Early lock-in: Apple counts the first three companies' deal price this
    // many percent lower (rewards committing instead of waiting to undercut).
    LOCK_ORDER_BONUS: Object.freeze([3, 2, 1]),

    // ---- upgrades ---------------------------------------------------------
    TECH_UPGRADE_COST: 1000,
    CAPACITY_UPGRADE_COST: 800,
    UPGRADE_COST_GROWTH: 1.5, // each level costs 1.5x the previous one
    UPGRADE_BOOK_RATE: 0.5, // half of upgrade spend stays on the books
    TECH_MAX: 5,
    CAPACITY_MAX: 5,

    // ---- money ------------------------------------------------------------
    DEBT_INTEREST_RATE: 0.05, // per round, on a negative cash balance
    CREDIT_LIMIT: 3000, // upgrades may take cash down to -$3,000
    // Strategy cards (balanced in tools/sim.js: equal win share with smart bots)
    STRATEGY_CASH_BONUS: 1100, // "Cash Reserve": +$1,100
    STRATEGY_SCALE_CASH: 100, // "Mass Producer": Capacity Lv1 + $100 (balanced by simulation)

    // ---- stakes in other companies ---------------------------------------
    STAKE: Object.freeze({
      PREMIUM: 0.2, // new shares cost (value + earnings) + 20%
      EARNINGS_MULTIPLE: 2, // a company is valued at what it owns + 2x last round's profit
      MIN_VALUATION: 2000, // a company is never valued below this for a stake
      MAX_PER_HOLDER: 0.25, // one company may own at most 25% of another
      MAX_OUTSIDE: 0.49, // outsiders may own at most 49% of a company
      FOUNDER_SHARES: 1000,
      MIN_AMOUNT: 100,
      MAX_PER_ROUND: 2000, // a company may invest at most this much per round
      FIRST_ROUND: 2, // investing opens in round 2
      EXIT_FEE: 0.1, // selling a stake to outside investors: its value - 10%
      // A company buying its shares back pays today's share price (what a new
      // investor would pay: value + earnings + 20%), so an investor is never
      // bought out below what their stake could fetch.
      BOARD_SEAT: 0.1, // 10%+ of a company: see its plans live
      MARKET_HOLDER: '_market' // shares sold to outside investors (no team)
    }),

    MAX_MEMBERS_PER_TEAM: 4,
    // Unsold chips count at half of what one costs this company to make (at
    // normal cost, before news effects). Always below cost, so making chips
    // nobody buys can never add value.
    INVENTORY_SALVAGE_RATE: 0.5
  });

  function lvl(x, max) {
    return Math.max(0, Math.min(Math.round(Number(x) || 0), max));
  }

  // ---- production ----------------------------------------------------------
  function calcStandardCapacity(capacityLevel, multiplier) {
    const c = lvl(capacityLevel, CONFIG.CAPACITY_MAX);
    const m = Number.isFinite(multiplier) ? multiplier : 1;
    return Math.round(CONFIG.STANDARD_CAPACITY_BASE + c * CONFIG.PRODUCTION_PER_LEVEL * m);
  }
  function calcMaxProduction(capacityLevel, multiplier) {
    return Math.floor(calcStandardCapacity(capacityLevel, multiplier) * CONFIG.MAX_PRODUCTION_MULTIPLIER);
  }
  function calcProduction(capacityLevel, multiplier) {
    return calcStandardCapacity(capacityLevel, multiplier);
  }
  function calcUnitCost(techLevel, capacityLevel, multiplier) {
    const t = lvl(techLevel, CONFIG.TECH_MAX);
    const c = lvl(capacityLevel, CONFIG.CAPACITY_MAX);
    const raw = Math.max(CONFIG.MIN_UNIT_COST, CONFIG.BASE_UNIT_COST + CONFIG.TECH_UNIT_COST_STEP * t - CONFIG.CAPACITY_UNIT_SAVING * c);
    const m = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
    return Math.round(raw * m * 100) / 100;
  }
  // Cost of `units` more chips when `alreadyMade` were made this round.
  function calcProductionCost(units, alreadyMade, standardCapacity, unitCost) {
    const n = Math.max(0, Math.round(units || 0));
    const start = Math.max(0, alreadyMade || 0);
    const normal = Math.max(0, Math.min(n, standardCapacity - start));
    const overtime = n - normal;
    const cost = normal * unitCost + overtime * unitCost * CONFIG.OVERTIME_MULTIPLIER;
    return { units: n, normal, overtime, cost: Math.round(cost * 100) / 100 };
  }
  function calcUpgradeCost(kind, currentLevel) {
    const base = kind === 'tech' ? CONFIG.TECH_UPGRADE_COST : CONFIG.CAPACITY_UPGRADE_COST;
    const max = kind === 'tech' ? CONFIG.TECH_MAX : CONFIG.CAPACITY_MAX;
    return Math.round(base * Math.pow(CONFIG.UPGRADE_COST_GROWTH, lvl(currentLevel, max)));
  }

  // ---- Apple's order ---------------------------------------------------------
  // This round's market parameters after the news (shock).
  function marketParams(shock) {
    const e = (shock && shock.effects) || {};
    return {
      techPremium: CONFIG.TECH_PREMIUM * (Number(e.techPremiumMultiplier) || 1),
      shareElasticity: CONFIG.SHARE_ELASTICITY * (Number(e.priceSensitivityMultiplier) || 1),
      // Apple's ceiling as a deal price (see calcPriceCeiling)
      maxDeal: Math.round(CONFIG.APPLE_MAX_PRICE * (Number(e.priceCeilingMultiplier) || 1) * 100) / 100
    };
  }
  function paramsOr(params) {
    return params && params.techPremium != null ? params : marketParams(null);
  }
  function maxDealOf(params) {
    const p = paramsOr(params);
    return p.maxDeal > 0 ? p.maxDeal : CONFIG.APPLE_MAX_PRICE;
  }
  // Apple's ceiling for a chip of this Tech, in whole dollars: the same value
  // cap for everyone, so a better chip may ask proportionally more
  // ($90 at Tech 0, $135 at Tech 5 in a normal round).
  function calcPriceCeiling(techLevel, params) {
    const p = paramsOr(params);
    return Math.floor(maxDealOf(p) * (1 + p.techPremium * lvl(techLevel, CONFIG.TECH_MAX)) + 1e-9);
  }
  // Kept for older callers: the ceiling for a Tech level (Tech 0 by default).
  function calcMaxPrice(techLevel, params) {
    return calcPriceCeiling(techLevel || 0, params);
  }
  function withinCeiling(price, techLevel, params) {
    return price > 0 && price <= calcPriceCeiling(techLevel, params);
  }
  // The price Apple compares: price per unit of performance, minus the
  // early-lock edge (lockBonus is in percent: 3 = 3%).
  function calcEffectivePrice(price, techLevel, params, lockBonus) {
    const p = paramsOr(params);
    const t = lvl(techLevel, CONFIG.TECH_MAX);
    const edge = Math.max(0, Math.min(20, Number(lockBonus) || 0)) / 100;
    return ((Number(price) || 0) / (1 + p.techPremium * t)) * (1 - edge);
  }
  function calcAttraction(effPrice, params) {
    if (!(effPrice > 0)) return 0;
    return Math.pow(CONFIG.DEMAND_REFERENCE_PRICE / effPrice, paramsOr(params).shareElasticity);
  }
  // Apple's order size reacts to the price level it faces.
  function calcDemandFactor(priceIndex) {
    if (!(priceIndex > 0)) return 1;
    const ref = CONFIG.DEMAND_REFERENCE_PRICE;
    const f = 1 + CONFIG.DEMAND_ELASTICITY * ((ref - priceIndex) / ref);
    return Math.max(CONFIG.DEMAND_MIN_FACTOR, Math.min(CONFIG.DEMAND_MAX_FACTOR, f));
  }
  // Price level = Apple's expected deal price: the slice-weighted average of
  // deal prices among companies offering chips (no early-lock edge).
  function priceIndexOf(entries, params) {
    const p = paramsOr(params);
    const live = (entries || []).filter((e) => (e.quantity || 0) > 0 && withinCeiling(e.price, e.techLevel, p));
    if (!live.length) {
      const all = (entries || []).filter((e) => e.price > 0);
      return all.length ? all.reduce((s, e) => s + e.price, 0) / all.length : 0;
    }
    let num = 0;
    let den = 0;
    live.forEach((e) => {
      const eff = calcEffectivePrice(e.price, e.techLevel, p, 0);
      const a = calcAttraction(eff, p);
      num += a * eff;
      den += a;
    });
    return den > 0 ? num / den : 0;
  }
  function calcDemandPerTeam(baseDemandPerTeam, entries, params) {
    return marketOutcome({ teams: entries, baseDemandPerTeam, params }).demandPerTeam;
  }

  /**
   * Apple's purchase for one round.
   * teams: [{ teamId, price, quantity, techLevel, lockBonus?, lockOrder? }]
   * demandPerTeam: chips per company (already reacting to price);
   *   total order = demandPerTeam x number of companies.
   * Returns rows sorted best deal first, each with
   *   { effPrice, attraction, share (Apple's intended split), purchased, revenue }.
   */
  function resolveApplePurchase({ teams, demandPerTeam, params }) {
    if (!teams || !teams.length) return [];
    const p = paramsOr(params);
    const totalDemand = Math.max(0, Math.round((demandPerTeam || 0) * teams.length));
    const rows = teams.map((t) => {
      const quantity = Math.max(0, Math.floor(Number(t.quantity) || 0));
      const price = Number(t.price) || 0;
      const eligible = quantity > 0 && withinCeiling(price, t.techLevel, p);
      const effPrice = calcEffectivePrice(price, t.techLevel, p, t.lockBonus);
      return { ...t, price, quantity, effPrice, attraction: eligible ? calcAttraction(effPrice, p) : 0, purchased: 0 };
    });
    const sumA = rows.reduce((s, r) => s + r.attraction, 0);
    rows.forEach((r) => (r.share = sumA > 0 ? r.attraction / sumA : 0));

    // Water-filling: split what is left among companies that still have
    // chips, in proportion to their attraction; anyone whose slice exceeds
    // their offer sells out and drops out of the next pass.
    const alloc = new Map(rows.map((r) => [r.teamId, 0]));
    let remaining = totalDemand;
    let pool = rows.filter((r) => r.attraction > 0);
    for (let guard = 0; remaining > 1e-9 && pool.length && guard < 50; guard++) {
      const A = pool.reduce((s, r) => s + r.attraction, 0);
      const full = pool.filter((r) => (remaining * r.attraction) / A >= r.quantity - alloc.get(r.teamId) - 1e-9);
      if (full.length) {
        full.forEach((r) => {
          remaining -= r.quantity - alloc.get(r.teamId);
          alloc.set(r.teamId, r.quantity);
        });
        pool = pool.filter((r) => !full.includes(r));
      } else {
        pool.forEach((r) => alloc.set(r.teamId, alloc.get(r.teamId) + (remaining * r.attraction) / A));
        remaining = 0;
      }
    }
    // Whole chips: floor, then hand out the remainder by largest fraction.
    const target = Math.round(rows.reduce((s, r) => s + alloc.get(r.teamId), 0));
    rows.forEach((r) => (r.purchased = Math.min(r.quantity, Math.floor(alloc.get(r.teamId) + 1e-9))));
    let left = target - rows.reduce((s, r) => s + r.purchased, 0);
    const byFrac = rows
      .filter((r) => r.attraction > 0)
      .sort((a, b) => alloc.get(b.teamId) - Math.floor(alloc.get(b.teamId) + 1e-9) - (alloc.get(a.teamId) - Math.floor(alloc.get(a.teamId) + 1e-9)) || a.effPrice - b.effPrice || (a.lockOrder || 0) - (b.lockOrder || 0));
    for (let i = 0; left > 0 && i < byFrac.length * 2; i++) {
      const r = byFrac[i % byFrac.length];
      if (r.purchased < r.quantity) {
        r.purchased += 1;
        left -= 1;
      }
    }
    rows.forEach((r) => (r.revenue = r.purchased * r.price));
    return rows.sort((a, b) => {
      const ea = a.attraction > 0 ? a.effPrice : Infinity;
      const eb = b.attraction > 0 ? b.effPrice : Infinity;
      return ea - eb || (a.lockOrder || 0) - (b.lockOrder || 0);
    });
  }

  // ---- Apple's order size ----------------------------------------------------
  // Apple looks at the best deals on the table. For an order of D chips: what
  // would the D best-value chips on offer cost on average (deal terms: price
  // per unit of value, Tech included)? The cheaper that is, the more chips it
  // orders. A price cut anywhere can only make that cheaper, so the order can
  // only grow; and a cheap seller with only a few chips can't talk Apple into
  // a big order it would have to fill at high prices.
  function supplyCurve(entries, params) {
    const p = paramsOr(params);
    return (entries || [])
      .filter((e) => (e.quantity || 0) > 0 && withinCeiling(e.price, e.techLevel, p))
      .map((e) => ({ eff: calcEffectivePrice(e.price, e.techLevel, p, 0), q: Math.floor(e.quantity) }))
      .filter((s) => s.q > 0)
      .sort((a, b) => a.eff - b.eff);
  }
  function bestDealsAverage(curve, D) {
    let left = D, cost = 0, got = 0;
    for (let i = 0; i < curve.length && left > 0; i++) {
      const take = Math.min(curve[i].q, left);
      cost += take * curve[i].eff;
      got += take;
      left -= take;
    }
    return got > 0 ? cost / got : 0;
  }
  // Total order (fractional) and the price level it was based on.
  function orderSize(entries, baseDemandPerTeam, params) {
    const n = (entries || []).length;
    const base = Math.max(0, Number(baseDemandPerTeam) || 0) * n;
    const curve = supplyCurve(entries, params);
    if (!curve.length) {
      const idx = priceIndexOf(entries, params); // nothing for sale: go by the asking prices
      return { total: base * calcDemandFactor(idx), index: idx };
    }
    // D = base x factor(average of the best D deals): one crossing, found by halving.
    const g = (D) => base * calcDemandFactor(bestDealsAverage(curve, D));
    let lo = base * CONFIG.DEMAND_MIN_FACTOR;
    let hi = base * CONFIG.DEMAND_MAX_FACTOR;
    for (let i = 0; i < 48; i++) {
      const mid = (lo + hi) / 2;
      if (g(mid) > mid) lo = mid;
      else hi = mid;
    }
    const D = (lo + hi) / 2;
    return { total: D, index: bestDealsAverage(curve, D) };
  }

  /**
   * The whole round in one call: Apple's order size, then the split.
   * Returns { demandPerTeam (1 decimal), totalDemand (whole chips), results, priceIndex }.
   */
  function marketOutcome({ teams, baseDemandPerTeam, params }) {
    const p = paramsOr(params);
    if (!teams || !teams.length) return { demandPerTeam: 0, totalDemand: 0, results: [], priceIndex: 0 };
    const o = orderSize(teams, baseDemandPerTeam, p);
    const totalDemand = Math.max(1, Math.round(o.total));
    const results = resolveApplePurchase({ teams, demandPerTeam: totalDemand / teams.length, params: p });
    return { demandPerTeam: Math.round((totalDemand / teams.length) * 10) / 10, totalDemand, results, priceIndex: Math.round(o.index * 100) / 100 };
  }

  /** Market price = sales-weighted average price (plain average if nothing sold). */
  function calcMarketPrice(results, previousMP) {
    if (!results || results.length === 0) return previousMP || 0;
    const sold = results.reduce((s, r) => s + r.purchased, 0);
    if (sold === 0) {
      const avg = results.reduce((s, r) => s + r.price, 0) / results.length;
      return Math.round(avg * 100) / 100;
    }
    return Math.round((results.reduce((s, r) => s + r.price * r.purchased, 0) / sold) * 100) / 100;
  }

  // ---- chip batches -----------------------------------------------------------
  // Unsold chips wait in batches, one per Tech level they were made at:
  //   team.lots = [{ tech, units, salvage, cost, first, last }]   (best first)
  // salvage = what one chip of the batch counts for (half its normal making
  // cost when it was made), cost = what was paid per chip (for display),
  // first/last = rounds it was made in. team.inventory is kept = total units.
  function lotUnits(team) {
    return (team && team.lots ? team.lots : []).reduce((s, l) => s + l.units, 0);
  }
  function syncInventory(team) {
    team.inventory = lotUnits(team);
    return team.inventory;
  }
  function addLot(team, techLevel, units, opts) {
    const n = Math.max(0, Math.floor(Number(units) || 0));
    if (!n) return;
    const o = opts || {};
    const tech = lvl(techLevel, CONFIG.TECH_MAX);
    const salvage = Number.isFinite(o.salvage) ? o.salvage : calcSalvageValue(tech, o.capacityLevel || 0);
    const cost = Number.isFinite(o.unitCost) ? o.unitCost : salvage / CONFIG.INVENTORY_SALVAGE_RATE;
    team.lots = team.lots || [];
    const lot = team.lots.find((l) => l.tech === tech);
    if (lot) {
      const total = lot.units + n;
      lot.salvage = (lot.salvage * lot.units + salvage * n) / total;
      lot.cost = (lot.cost * lot.units + cost * n) / total;
      lot.units = total;
      if (o.round != null) lot.last = o.round;
    } else {
      team.lots.push({ tech, units: n, salvage, cost, first: o.round != null ? o.round : null, last: o.round != null ? o.round : null });
    }
    team.lots.sort((a, b) => b.tech - a.tech);
    syncInventory(team);
  }
  // How many chips of each batch go up for sale. sell: null = everything,
  // else { [tech]: 'all' | n } (a batch not mentioned is offered in full).
  function sellPlan(team, sell) {
    return (team && team.lots ? team.lots : []).map((l) => {
      const raw = sell && Object.prototype.hasOwnProperty.call(sell, l.tech) ? sell[l.tech] : 'all';
      const n = raw === 'all' ? l.units : Math.max(0, Math.min(l.units, Math.floor(Number(raw) || 0)));
      return { tech: l.tech, units: n, of: l.units };
    });
  }
  function offeredUnits(team, sell) {
    return sellPlan(team, sell).reduce((s, x) => s + x.units, 0);
  }
  // The price of a batch when the company asks `price` for chips of its
  // current Tech: the same value for money, so Apple sees one deal.
  function batchPrice(price, teamTech, lotTech, params) {
    const p = paramsOr(params);
    const k = (1 + p.techPremium * lvl(lotTech, CONFIG.TECH_MAX)) / (1 + p.techPremium * lvl(teamTech, CONFIG.TECH_MAX));
    return Math.round((Number(price) || 0) * k * 100) / 100;
  }
  // Apple buys `sold` chips of an offer: the same share of every batch
  // (largest remainders get the odd chips, the better batch first on a tie).
  function splitSale(plan, sold) {
    const total = (plan || []).reduce((s, x) => s + x.units, 0);
    const k = Math.max(0, Math.min(Math.floor(sold || 0), total));
    if (!total || !k) return (plan || []).map((x) => ({ tech: x.tech, units: 0 }));
    const rows = plan.map((x) => {
      const exact = (x.units * k) / total;
      return { tech: x.tech, cap: x.units, exact, units: Math.floor(exact + 1e-9) };
    });
    let left = k - rows.reduce((s, r) => s + r.units, 0);
    rows
      .slice()
      .sort((a, b) => b.exact - Math.floor(b.exact + 1e-9) - (a.exact - Math.floor(a.exact + 1e-9)) || b.tech - a.tech)
      .forEach((r) => {
        if (left > 0 && r.units < r.cap) {
          r.units += 1;
          left -= 1;
        }
      });
    return rows.map((r) => ({ tech: r.tech, units: r.units }));
  }
  // Take sold chips out of their batches; returns { revenue, lines }.
  function sellFromLots(team, split, price, params) {
    let revenue = 0;
    const lines = [];
    (split || []).forEach((s) => {
      if (!s.units) return;
      const lot = (team.lots || []).find((l) => l.tech === s.tech);
      if (!lot) return;
      const n = Math.min(lot.units, s.units);
      const each = batchPrice(price, team.techLevel, s.tech, params);
      lot.units -= n;
      revenue += n * each;
      lines.push({ tech: s.tech, units: n, price: each });
    });
    team.lots = (team.lots || []).filter((l) => l.units > 0);
    syncInventory(team);
    return { revenue: Math.round(revenue * 100) / 100, lines };
  }

  // ---- value, debt, stakes ---------------------------------------------------
  // What one chip made now counts for: half its normal making cost (no news
  // effects). A batch keeps the value it had when it was made.
  function calcSalvageValue(techLevel, capacityLevel) {
    return Math.round(calcUnitCost(techLevel, capacityLevel, 1) * CONFIG.INVENTORY_SALVAGE_RATE * 100) / 100;
  }
  function inventoryValue(team) {
    if (team && Array.isArray(team.lots)) return team.lots.reduce((s, l) => s + l.units * l.salvage, 0);
    return ((team && team.inventory) || 0) * calcSalvageValue(team.techLevel, team.capacityLevel); // (no batches recorded)
  }
  function calcCompanyValue(team) {
    return (team.capital || 0) + inventoryValue(team) + (team.upgradeBook || 0) * CONFIG.UPGRADE_BOOK_RATE;
  }
  function calcInterest(capital) {
    return capital < 0 ? Math.round(-capital * CONFIG.DEBT_INTEREST_RATE * 100) / 100 : 0;
  }
  // Can a team pay `cost` for an upgrade without breaking the credit line?
  function canAffordUpgrade(capital, cost) {
    return capital - cost >= -CONFIG.CREDIT_LIMIT - 1e-9;
  }
  function sharesOutstanding(team) {
    const holders = (team && team.shareholders) || {};
    return CONFIG.STAKE.FOUNDER_SHARES + Object.values(holders).reduce((s, n) => s + n, 0);
  }
  function holderFraction(team, holderId) {
    const n = (team && team.shareholders && team.shareholders[holderId]) || 0;
    return n ? n / sharesOutstanding(team) : 0;
  }
  function outsideFraction(team) {
    const S = sharesOutstanding(team);
    return (S - CONFIG.STAKE.FOUNDER_SHARES) / S;
  }
  /**
   * Full value of every company, stakes included (consolidated):
   *   V_i = (cash + chips + book)_i + sum_j (i's fraction of j) x max(0, V_j)
   * Solved by iteration; outsiders never own more than 49% of anyone, so it
   * converges quickly. Stakes are limited liability: a stake in a company
   * worth less than nothing is worth 0, never negative.
   * Returns { [teamId]: V }.
   */
  function solveValues(allTeams) {
    const teams = allTeams || [];
    const O = {};
    teams.forEach((t) => (O[t.teamId] = calcCompanyValue(t)));
    let V = { ...O };
    const anyStakes = teams.some((t) => t.shareholders && Object.keys(t.shareholders).length);
    if (!anyStakes) return V;
    for (let k = 0; k < 80; k++) {
      const next = {};
      let moved = 0;
      teams.forEach((i) => {
        let v = O[i.teamId];
        teams.forEach((j) => {
          if (j.teamId !== i.teamId) v += holderFraction(j, i.teamId) * Math.max(0, V[j.teamId]);
        });
        next[i.teamId] = v;
        moved = Math.max(moved, Math.abs(v - V[i.teamId]));
      });
      V = next;
      if (moved < 1e-7) break;
    }
    return V;
  }
  // A company's full value (its own business + its stakes in others).
  // `values` (optional): solveValues(allTeams) already computed by the
  // caller, so a table of many companies doesn't re-solve it for each one.
  function calcFullValue(team, allTeams, values) {
    if (values && values[team.teamId] != null) return values[team.teamId];
    if (!allTeams || !allTeams.length) return calcCompanyValue(team);
    const V = solveValues(allTeams);
    return V[team.teamId] != null ? V[team.teamId] : calcCompanyValue(team);
  }
  // Price of new shares: what the company is worth (stakes included, never
  // below the floor) plus a value for what it is earning (2 x last round's
  // profit, if positive), plus 20%. A fast-growing company costs more.
  function stakeValuation(team, allTeams, values) {
    const base = Math.max(calcFullValue(team, allTeams, values), CONFIG.STAKE.MIN_VALUATION);
    const earnings = Math.max(0, Number(team.lastProfit) || 0) * CONFIG.STAKE.EARNINGS_MULTIPLE;
    return (base + earnings) * (1 + CONFIG.STAKE.PREMIUM);
  }
  // Most a holder may invest in `team` right now without breaking a cap.
  function maxStakeAmount(team, holderId, allTeams, values) {
    const s = CONFIG.STAKE;
    const S = sharesOutstanding(team);
    const H = (team.shareholders && team.shareholders[holderId]) || 0;
    const O = S - s.FOUNDER_SHARES;
    const nHolder = (s.MAX_PER_HOLDER * S - H) / (1 - s.MAX_PER_HOLDER);
    const nOutside = (s.MAX_OUTSIDE * S - O) / (1 - s.MAX_OUTSIDE);
    const n = Math.min(nHolder, nOutside);
    if (!(n > 0)) return 0;
    return Math.floor((n * stakeValuation(team, allTeams, values)) / S);
  }
  // Shares issued for `amount` and the resulting ownership (pure; caller applies).
  function quoteStake(team, holderId, amount, allTeams) {
    const S = sharesOutstanding(team);
    const V = stakeValuation(team, allTeams);
    const shares = (amount * S) / V;
    const H = ((team.shareholders && team.shareholders[holderId]) || 0) + shares;
    const after = H / (S + shares);
    const valueNow = Math.max(0, calcFullValue(team, allTeams) + amount) * after;
    return { shares, fractionAfter: after, fractionAdded: shares / (S + shares), valueNow, pricePerPercent: V / S * (S / 100) };
  }
  // Value of holderId's stake in team.
  function stakeValue(team, holderId, allTeams) {
    return Math.max(0, calcFullValue(team, allTeams)) * holderFraction(team, holderId);
  }
  // Selling `shares` of team (held by holderId) to outside investors: they
  // pay what those shares are worth now, minus the exit fee. The shares stay
  // issued (held by the market), so the founders' share does not change.
  function stakeSaleQuote(team, holderId, shares, allTeams, values) {
    const held = (team.shareholders && team.shareholders[holderId]) || 0;
    const n = Math.max(0, Math.min(held, Number(shares) || 0));
    const fraction = n / sharesOutstanding(team);
    const value = Math.max(0, calcFullValue(team, allTeams, values)) * fraction;
    const fee = value * CONFIG.STAKE.EXIT_FEE;
    return { shares: n, fraction, value, fee, payout: Math.floor(value - fee) };
  }
  // The company buying back `shares` held by holderId (a team or the
  // market) at today's share price - the price new shares would be issued
  // at (stakeValuation) - and the shares are cancelled, so the founders own
  // more again. The owner always gets at least what the stake could fetch.
  function buybackQuote(team, holderId, shares, allTeams, values) {
    const held = (team.shareholders && team.shareholders[holderId]) || 0;
    const n = Math.max(0, Math.min(held, Number(shares) || 0));
    const fraction = n / sharesOutstanding(team);
    const value = Math.max(0, calcFullValue(team, allTeams, values)) * fraction;
    const cost = Math.ceil(stakeValuation(team, allTeams, values) * fraction);
    return { shares: n, fraction, value, premium: cost - value, cost };
  }
  function hasBoardSeat(team, holderId) {
    return !!holderId && holderId !== CONFIG.STAKE.MARKET_HOLDER && holderFraction(team, holderId) >= CONFIG.STAKE.BOARD_SEAT - 1e-9;
  }
  // Stakes are a catch-up tool: you may only buy into a company whose team
  // worth is currently higher than yours (the leader cannot buy anyone).
  function stakeAllowed(holder, target, allTeams) {
    if (!holder || !target || holder.teamId === target.teamId) return false;
    return calcWorth(target, allTeams) > calcWorth(holder, allTeams);
  }
  /**
   * Team worth = the founders' share of their company's full value. Outside
   * holders only ever share in a positive value (they can lose at most what
   * they put in). Summed over all teams it always equals the sum of plain
   * company values: stakes move value around, they never create it.
   */
  function calcWorth(team, allTeams) {
    const V = calcFullValue(team, allTeams);
    return V - Math.max(0, V) * outsideFraction(team);
  }
  function calcAllWorths(allTeams) {
    const V = solveValues(allTeams);
    const out = {};
    (allTeams || []).forEach((t) => {
      const v = V[t.teamId];
      out[t.teamId] = v - Math.max(0, v) * outsideFraction(t);
    });
    return out;
  }

  // ---- market news (shocks) ---------------------------------------------------
  // effects (all multipliers, 1 = no change):
  //   capacityProductionMultiplier  0.4-1.6  output per Capacity level
  //   techUpgradeCostMultiplier     0.5-2.0
  //   capacityUpgradeCostMultiplier 0.5-2.0
  //   unitCostMultiplier            0.6-1.8  cost to make a chip
  //   demandMultiplier              0.6-1.8  size of Apple's order
  //   techPremiumMultiplier         0.4-2.0  how much extra Apple values Tech
  //   priceSensitivityMultiplier    0.6-1.6  how strongly a cheaper deal wins share
  //   priceCeilingMultiplier        0.8-1.3  the most Apple will pay per chip
  const NEUTRAL_SHOCK = Object.freeze({
    title: 'Calm Market',
    description: 'No major disruptions this round — standard rules apply.',
    categoryTag: 'MARKET',
    effects: Object.freeze({}),
    source: 'neutral'
  });
  function roll(min, max) {
    return Math.round((min + Math.random() * (max - min)) * 100) / 100;
  }
  function pct(m) {
    return Math.round(Math.abs(1 - m) * 100);
  }
  function getShockTemplates() {
    return [
      { id: 'supply_crisis', title: 'Supply Chain Crisis', build() { const m = roll(0.45, 0.75); return { effects: { capacityProductionMultiplier: m }, description: `A key supplier went dark, so each Capacity level adds ${pct(m)}% less normal-cost output this round and big orders hit overtime sooner.` }; } },
      { id: 'capacity_boom', title: 'Logistics Breakthrough', build() { const m = roll(1.15, 1.45); return { effects: { capacityProductionMultiplier: m }, description: `A new shipping route opened, so each Capacity level adds ${pct(m)}% more normal-cost output this round.` }; } },
      { id: 'apple_quality_push', title: "Apple's Quality Push", build() { const m = roll(1.5, 2.0); return { effects: { techPremiumMultiplier: m }, description: `Apple's engineers are chasing specs, so Apple values each Tech level ${pct(m)}% more than usual this round.` }; } },
      { id: 'quality_scandal', title: "Rival's Quality Scandal", build() { const m = roll(0.4, 0.6); return { effects: { techPremiumMultiplier: m }, description: `A competitor was caught cutting corners, so buyers trust spec sheets less and Tech earns ${pct(m)}% less premium this round.` }; } },
      { id: 'apple_value_push', title: "Apple's Value Push", build() { const m = roll(1.3, 1.6); const c = roll(0.88, 0.95); return { effects: { priceSensitivityMultiplier: m, priceCeilingMultiplier: c }, description: `Apple's finance team is cutting costs: a cheaper deal wins an even bigger slice, and Apple's top price is ${pct(c)}% lower this round.` }; } },
      { id: 'budget_slack', title: 'Budget Slack', build() { const m = roll(0.6, 0.8); const c = roll(1.05, 1.12); return { effects: { priceSensitivityMultiplier: m, priceCeilingMultiplier: c }, description: `Apple found spare budget: price differences move its order a little less, and it will pay up to ${pct(c)}% more per chip this round.` }; } },
      { id: 'rush_order', title: 'Rush Order', build() { const d = roll(1.2, 1.4); const s = roll(0.75, 0.9); const c = roll(1.1, 1.2); return { effects: { demandMultiplier: d, priceSensitivityMultiplier: s, priceCeilingMultiplier: c }, description: `A launch date moved up: Apple orders ${pct(d)}% more chips, worries less about price, and will pay up to ${pct(c)}% more per chip this round.` }; } },
      { id: 'chip_glut', title: 'Chip Glut', build() { const m = roll(0.6, 0.78); const c = roll(0.85, 0.92); return { effects: { demandMultiplier: m, priceCeilingMultiplier: c }, description: `Apple's warehouses are already full: it orders ${pct(m)}% fewer chips and its top price is ${pct(c)}% lower this round.` }; } },
      { id: 'emergency_restock', title: 'Emergency Restock', build() { const m = roll(1.25, 1.6); const c = roll(1.1, 1.25); return { effects: { demandMultiplier: m, priceCeilingMultiplier: c }, description: `A new phone sold out: Apple orders ${pct(m)}% more chips and will pay up to ${pct(c)}% more per chip this round.` }; } },
      { id: 'talent_war', title: 'Talent War', build() { const m = roll(1.4, 1.9); return { effects: { techUpgradeCostMultiplier: m }, description: `Rivals are poaching engineers, so Tech upgrades cost ${pct(m)}% more this round.` }; } },
      { id: 'rd_grant', title: 'R&D Grant', build() { const m = roll(0.5, 0.7); return { effects: { techUpgradeCostMultiplier: m }, description: `A government grant landed, so Tech upgrades cost ${pct(m)}% less this round.` }; } },
      { id: 'factory_subsidy', title: 'Factory Subsidy', build() { const m = roll(0.5, 0.7); return { effects: { capacityUpgradeCostMultiplier: m }, description: `The local government is subsidising fabs, so Capacity upgrades cost ${pct(m)}% less this round.` }; } },
      { id: 'import_tariff', title: 'Import Tariff', build() { const m = roll(1.4, 1.9); return { effects: { capacityUpgradeCostMultiplier: m }, description: `New tariffs hit factory equipment, so Capacity upgrades cost ${pct(m)}% more this round.` }; } },
      { id: 'wafer_shortage', title: 'Wafer Shortage', build() { const m = roll(1.25, 1.5); return { effects: { unitCostMultiplier: m }, description: `Raw silicon wafers ran short, so every chip costs ${pct(m)}% more to make this round.` }; } },
      { id: 'yield_breakthrough', title: 'Yield Breakthrough', build() { const m = roll(0.7, 0.82); return { effects: { unitCostMultiplier: m }, description: `Engineers cut the defect rate, so every chip costs ${pct(m)}% less to make this round.` }; } },
      { id: 'calm_market', title: NEUTRAL_SHOCK.title, weight: 4, build: () => ({ effects: {}, description: 'Nothing dramatic in the news today — standard rules apply.' }) }
    ];
  }
  const EFFECT_RANGES = Object.freeze({
    capacityProductionMultiplier: [0.4, 1.6],
    techUpgradeCostMultiplier: [0.5, 2.0],
    capacityUpgradeCostMultiplier: [0.5, 2.0],
    unitCostMultiplier: [0.6, 1.8],
    demandMultiplier: [0.6, 1.8],
    techPremiumMultiplier: [0.4, 2.0],
    priceSensitivityMultiplier: [0.6, 1.6],
    priceCeilingMultiplier: [0.8, 1.3]
  });
  function shockCategoryTag(effects) {
    const e = effects || {};
    const on = (k) => e[k] != null && e[k] !== 1;
    if (on('capacityProductionMultiplier')) return 'CAPACITY';
    if (on('techUpgradeCostMultiplier') || on('capacityUpgradeCostMultiplier') || on('unitCostMultiplier')) return 'COST';
    if (on('demandMultiplier') || on('priceCeilingMultiplier')) return 'DEMAND';
    if (on('techPremiumMultiplier') || on('priceSensitivityMultiplier')) return 'PRIORITY';
    return 'MARKET';
  }
  // One plain line that always matches the real numbers.
  function summarizeShockImpact(effects) {
    const e = effects || {};
    const fmt = (label, m) => {
      const d = Math.round(((m != null ? m : 1) - 1) * 100);
      return d === 0 ? null : `${label} ${d > 0 ? '+' : ''}${d}%`;
    };
    const parts = [
      fmt('Capacity output', e.capacityProductionMultiplier),
      fmt('Chip cost', e.unitCostMultiplier),
      fmt('Tech upgrade cost', e.techUpgradeCostMultiplier),
      fmt('Capacity upgrade cost', e.capacityUpgradeCostMultiplier),
      fmt("Apple's order", e.demandMultiplier),
      fmt('Tech premium', e.techPremiumMultiplier),
      fmt('Price sensitivity', e.priceSensitivityMultiplier),
      fmt("Apple's top price", e.priceCeilingMultiplier)
    ].filter(Boolean);
    return parts.length ? parts.join(' · ') : 'No numeric change this round.';
  }
  function sanitizeShock(raw, source) {
    if (!raw || typeof raw !== 'object') return null;
    const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 60) : '';
    const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 220) : '';
    if (!title || !description) return null;
    const e = raw.effects && typeof raw.effects === 'object' ? raw.effects : {};
    const effects = {};
    Object.keys(EFFECT_RANGES).forEach((k) => {
      const n = Number(e[k]);
      if (Number.isFinite(n) && n !== 1) effects[k] = Math.round(Math.min(EFFECT_RANGES[k][1], Math.max(EFFECT_RANGES[k][0], n)) * 100) / 100;
    });
    return { title, description, categoryTag: shockCategoryTag(effects), effects, source: source || 'procedural' };
  }
  function pickProceduralShock(recentTitles) {
    const avoid = new Set(recentTitles || []);
    const templates = getShockTemplates();
    let pool = [];
    templates.forEach((t) => {
      if (avoid.has(t.title)) return;
      for (let i = 0; i < (t.weight || 1); i++) pool.push(t);
    });
    if (!pool.length) pool = templates;
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    const built = chosen.build();
    return sanitizeShock({ title: chosen.title, description: built.description, effects: built.effects }, 'procedural');
  }
  function parseShockResponseText(text) {
    if (typeof text !== 'string') return null;
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return sanitizeShock(JSON.parse(match[0]), 'ai');
    } catch (err) {
      return null;
    }
  }
  function effectOf(shock, key) {
    const v = shock && shock.effects && shock.effects[key];
    return Number.isFinite(v) && v > 0 ? v : 1;
  }
  function getEffectiveDemandPerTeam(baseDemand, shock) {
    return Math.max(1, Math.round(baseDemand * effectOf(shock, 'demandMultiplier')));
  }
  function getCostMultiplier(shock, kind) {
    return effectOf(shock, kind === 'tech' ? 'techUpgradeCostMultiplier' : 'capacityUpgradeCostMultiplier');
  }
  function getCapacityProdMultiplier(shock) {
    return effectOf(shock, 'capacityProductionMultiplier');
  }
  function getUnitCostMultiplier(shock) {
    return effectOf(shock, 'unitCostMultiplier');
  }

  /**
   * Live preview: "if the round ended on the numbers on the board now".
   * teams: [{ teamId, price, quantity, inventory, extraProduction, techLevel, lockBonus }]
   * Returns { [teamId]: { rank, totalTeams, predictedSold, offered, share, status } }.
   */
  function computeLivePreview({ teams, demandPerTeam, params }) {
    if (!teams || !teams.length) return {};
    const entries = teams.map((t) => ({
      teamId: t.teamId,
      price: t.price,
      quantity: Math.max(0, Math.min(t.quantity, (t.inventory || 0) + (t.extraProduction || 0))),
      techLevel: t.techLevel,
      lockBonus: t.lockBonus || 0,
      lockOrder: t.lockOrder || 0
    }));
    const results = marketOutcome({ teams: entries, baseDemandPerTeam: demandPerTeam, params }).results;
    const totalSold = results.reduce((s, r) => s + r.purchased, 0);
    const out = {};
    results.forEach((r, i) => {
      const offered = r.quantity;
      let status = 'risk';
      if (offered > 0 && r.purchased >= offered) status = 'safe';
      else if (offered > 0 && r.purchased >= offered * 0.6) status = 'caution';
      out[r.teamId] = {
        rank: i + 1,
        totalTeams: teams.length,
        predictedSold: r.purchased,
        offered,
        share: totalSold > 0 ? r.purchased / totalSold : 0,
        effPrice: Math.round(r.effPrice * 100) / 100,
        status
      };
    });
    return out;
  }

  // ---- chat filter --------------------------------------------------------------
  const PROFANITY_WORDLIST = [
    'fuck', 'fucking', 'fucker', 'motherfucker', 'shit', 'bullshit', 'bitch', 'asshole', 'ass',
    'bastard', 'dick', 'pussy', 'cunt', 'whore', 'slut', 'retard', 'retarded', 'cock', 'twat',
    'wanker', 'douchebag', 'nigger', 'nigga', 'faggot', 'fag', 'dumbass'
  ];
  function containsProfanity(text) {
    if (typeof text !== 'string' || !text) return false;
    const words = text.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
    return words.some((w) => PROFANITY_WORDLIST.includes(w));
  }

  return {
    CONFIG,
    calcProduction,
    calcStandardCapacity,
    calcMaxProduction,
    calcUnitCost,
    calcProductionCost,
    calcUpgradeCost,
    calcMaxPrice,
    calcPriceCeiling,
    withinCeiling,
    marketParams,
    calcEffectivePrice,
    calcAttraction,
    calcDemandFactor,
    priceIndexOf,
    orderSize,
    calcDemandPerTeam,
    marketOutcome,
    resolveApplePurchase,
    calcMarketPrice,
    calcCompanyValue,
    calcSalvageValue,
    inventoryValue,
    lotUnits,
    syncInventory,
    addLot,
    sellPlan,
    offeredUnits,
    batchPrice,
    splitSale,
    sellFromLots,
    calcInterest,
    canAffordUpgrade,
    sharesOutstanding,
    holderFraction,
    outsideFraction,
    stakeValuation,
    maxStakeAmount,
    quoteStake,
    stakeValue,
    stakeSaleQuote,
    buybackQuote,
    hasBoardSeat,
    solveValues,
    calcFullValue,
    calcWorth,
    calcAllWorths,
    stakeAllowed,
    NEUTRAL_SHOCK,
    EFFECT_RANGES,
    sanitizeShock,
    pickProceduralShock,
    shockCategoryTag,
    summarizeShockImpact,
    parseShockResponseText,
    getEffectiveDemandPerTeam,
    getCostMultiplier,
    getCapacityProdMultiplier,
    getUnitCostMultiplier,
    computeLivePreview,
    containsProfanity
  };
});
