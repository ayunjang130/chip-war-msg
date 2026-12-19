// engine.js
// MSX (Model Semiconductor Exchange) - pure game-logic engine, no dependencies.
// The same file runs on the server (require('./engine')) and in the browser
// (served at /js/engine.js as window.MSXEngine), so the screens, the bots and
// the server all use exactly the same math.
//
// ECONOMIC MODEL (v17)
// --------------------
// 1. Apple's order. Every round Apple needs a fixed number of chips:
//        order = ORDER_PER_COMPANY[round] x companies x this round's news
//    It is announced when the round opens and never moves during the round:
//    Apple builds phones to a plan, so prices do not change how many it needs.
// 2. Who sells. Apple looks at three things per offer: the chip's Tech, how
//    many chips, and the price. Value for money = price / Apple's top price
//    for that Tech (lower is better). Apple buys the best value first - all
//    of that offer - then the next best, until its order is filled. Offers of
//    equal value share what is left in proportion to their chips. Each seller
//    is paid its own price. Above the top price Apple does not buy at all.
//    Top price by Tech: 60 / 78 / 100 / 125 / 155 / 190 (news can move it).
// 3. Making chips. A company makes 0 to Capacity chips a round and pays
//    15 + 4 x Tech for each (news can move it). Capacity = 60 + 60 per level.
//    It can ship at most Capacity chips a round, new and old together.
// 4. Upgrades. Tech levels cost 2,300 / 3,500 / 5,200 / 7,800 / 11,700 and work
//    at once. Capacity levels cost 800 / 1,400 / 2,400 / 4,000 / 6,500 and are
//    ready next round (a factory takes time to build). A factory costs upkeep
//    every round (0 / 150 / 350 / 600 / 900 / 1,300 by level). A level can be
//    torn down in any round for 200 + 50 x its level; it then leaves the books.
// 5. Unsold chips keep their Tech. They count at half their making cost and
//    lose 10% of that every round they wait. Each batch has its own price (by
//    default the same value for money as the newest chips).
// 6. Money. Cash below 0 is a loan, allowed up to half of what the company
//    owns (cash, chips on the books, upgrades on the books). Interest every
//    round: 5% on the debt up to half that limit, 10% on the rest. A company
//    whose debt is over the limit is in restructuring: no upgrades and no
//    stakes, interest 5%, half upkeep, and it may still borrow to make chips
//    up to its Capacity - until the debt is back under the limit.
// 7. Stakes (optional, as in v15): a company may buy new shares in a company
//    worth more than itself at that company's value (+ earnings) + 20%. From
//    the next round a stake can be sold to outside investors (value - 10%),
//    the company can buy its shares back at today's share price, and 10%+
//    gives a board seat (see that company's plans as it makes them).
//
//  Company value = cash + unsold chips on the books + 50% of upgrade spend.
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
    STAGE_SECONDS: Object.freeze({ briefing: 30, invest: 45, produce: 35, pricing: 55 }),
    DRAFT_SECONDS: 40,
    SEALED_SECONDS: 20, // last seconds of Pricing: rivals' changes are hidden

    INITIAL_CAPITAL: 5000,
    INITIAL_INVENTORY: 0,
    INITIAL_TECH: 0,
    INITIAL_CAPACITY: 0,

    // ---- making chips --------------------------------------------------------
    CAPACITY_BASE: 60, // chips a round at Capacity 0
    CAPACITY_PER_LEVEL: 60, // + per Capacity level
    BASE_UNIT_COST: 15,
    TECH_UNIT_COST_STEP: 4, // each Tech level: $4 more per chip
    MIN_UNIT_COST: 1,

    // ---- Apple ----------------------------------------------------------------
    // Top price Apple pays for a chip of each Tech (and the yardstick for
    // value for money). Each level is worth ~25-30% more than the last, while
    // a chip costs only $4 more to make: better Tech wins a price war.
    APPLE_CEILING: Object.freeze([60, 78, 100, 125, 155, 190]),
    // Chips Apple needs per company, by round (x companies x the news). Sized
    // in the balance simulation so that the industry can make ~25% more than
    // Apple needs: always some competition, never a collapse.
    ORDER_PER_COMPANY: Object.freeze([45, 47, 50, 52, 55, 58]),
    MIN_COMPANIES: 4, // fewer teams: bots fill the market up to 4 companies
    // Demand answers last round's prices: Apple orders more after a cheap
    // round and less after a dear one (set at round start, fixed in the round).
    // Order x (1 + RESPONSE x (REF - last round's clearing value)), within +/-SWING.
    DEMAND_REF_VALUE: 0.6,
    DEMAND_RESPONSE: 0.8, // 10 points cheaper -> +8% chips
    DEMAND_SWING: 0.2,

    // ---- upgrades ---------------------------------------------------------------
    TECH_UPGRADE_COSTS: Object.freeze([2300, 3500, 5200, 7800, 11700]), // to reach Tech 1..5
    CAPACITY_UPGRADE_COSTS: Object.freeze([800, 1400, 2400, 4000, 6500]), // to reach Capacity 1..5
    UPKEEP: Object.freeze([0, 150, 350, 600, 900, 1300]), // per round, by Capacity level
    DEMOLISH_BASE: 200, // tearing a level down: 200 + 50 x that level
    DEMOLISH_PER_LEVEL: 50,
    UPGRADE_BOOK_RATE: 0.5, // half of upgrade spend stays on the books
    TECH_MAX: 5,
    CAPACITY_MAX: 5,

    // ---- money --------------------------------------------------------------------
    CREDIT_RATE: 0.5, // loans up to 50% of what the company owns
    INTEREST_LOW: 0.05, // per round, on debt up to half the limit
    INTEREST_HIGH: 0.1, // per round, on the rest
    RESTRUCTURE_UPKEEP_RATE: 0.5, // upkeep in restructuring
    // Unsold chips count at half of what one costs to make (normal cost, no
    // news) and lose 10% of that every round they wait.
    INVENTORY_SALVAGE_RATE: 0.5,
    INVENTORY_DECAY: 0.9,

    // Strategy cards (balanced in tools/sim.js: equal win share with smart bots)
    STRATEGY_CASH_BONUS: 5000, // "Cash Reserve": +$5,000
    STRATEGY_SCALE_CASH: 2000, // "Mass Producer": Factory level 1 from the start + $2,000
    // ("Innovator": Tech 1 from the start.) Tuned with tools/sim.js so each
    // card wins about as often as the others.

    // ---- stakes in other companies (unchanged from v15) --------------------------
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

    MAX_MEMBERS_PER_TEAM: 4
  });

  function lvl(x, max) {
    return Math.max(0, Math.min(Math.round(Number(x) || 0), max));
  }
  function money(x) {
    return Math.round((Number(x) || 0) * 100) / 100;
  }
  function mult(m) {
    return Number.isFinite(m) && m > 0 ? m : 1;
  }

  // ---- making chips ---------------------------------------------------------
  // Chips a factory can make (and ship) in a round. News may shrink or grow
  // what each level adds.
  function calcCapacity(capacityLevel, multiplier) {
    const c = lvl(capacityLevel, CONFIG.CAPACITY_MAX);
    return Math.round(CONFIG.CAPACITY_BASE + c * CONFIG.CAPACITY_PER_LEVEL * mult(multiplier));
  }
  function calcUnitCost(techLevel, multiplier) {
    const t = lvl(techLevel, CONFIG.TECH_MAX);
    return money(Math.max(CONFIG.MIN_UNIT_COST, CONFIG.BASE_UNIT_COST + CONFIG.TECH_UNIT_COST_STEP * t) * mult(multiplier));
  }
  function calcProductionCost(units, unitCost) {
    return money(Math.max(0, Math.round(units || 0)) * (unitCost || 0));
  }
  // Cost of the next `levels` levels above `fromLevel` (news multiplier).
  function upgradeCost(kind, fromLevel, levels, multiplier) {
    const table = kind === 'tech' ? CONFIG.TECH_UPGRADE_COSTS : CONFIG.CAPACITY_UPGRADE_COSTS;
    const max = kind === 'tech' ? CONFIG.TECH_MAX : CONFIG.CAPACITY_MAX;
    const from = lvl(fromLevel, max);
    const n = Math.max(0, Math.min(Math.round(levels == null ? 1 : levels), max - from));
    let cost = 0;
    for (let i = 0; i < n; i++) cost += table[from + i];
    return Math.round(cost * mult(multiplier));
  }
  // The next single level (kept for older callers).
  function calcUpgradeCost(kind, currentLevel) {
    return upgradeCost(kind, currentLevel, 1, 1);
  }
  function calcUpkeep(capacityLevel, restructuring) {
    const u = CONFIG.UPKEEP[lvl(capacityLevel, CONFIG.CAPACITY_MAX)] || 0;
    return Math.round(u * (restructuring ? CONFIG.RESTRUCTURE_UPKEEP_RATE : 1));
  }
  function demolishFee(level) {
    return CONFIG.DEMOLISH_BASE + CONFIG.DEMOLISH_PER_LEVEL * lvl(level, CONFIG.CAPACITY_MAX);
  }

  // ---- Apple ----------------------------------------------------------------
  // This round's top prices after the news: the gap above Tech 0 can be
  // stretched or squeezed (techPremiumMultiplier), and every price moved
  // together (priceCeilingMultiplier).
  function marketParams(shock) {
    const e = (shock && shock.effects) || {};
    const tm = Number(e.techPremiumMultiplier) > 0 ? Number(e.techPremiumMultiplier) : 1;
    const cm = Number(e.priceCeilingMultiplier) > 0 ? Number(e.priceCeilingMultiplier) : 1;
    const base = CONFIG.APPLE_CEILING;
    const ceilings = base.map((c) => Math.max(1, Math.floor((base[0] + (c - base[0]) * tm) * cm + 1e-9)));
    return { ceilings, techPremiumMultiplier: tm, ceilingMultiplier: cm };
  }
  function paramsOr(params) {
    return params && Array.isArray(params.ceilings) ? params : marketParams(null);
  }
  function calcPriceCeiling(techLevel, params) {
    return paramsOr(params).ceilings[lvl(techLevel, CONFIG.TECH_MAX)];
  }
  function calcMaxPrice(techLevel, params) {
    return calcPriceCeiling(techLevel || 0, params);
  }
  function withinCeiling(price, techLevel, params) {
    return price > 0 && price <= calcPriceCeiling(techLevel, params);
  }
  // Value for money: the price as a share of what that chip is worth to Apple
  // (its top price). 0.55 = asking 55% of the top price. Lower is better.
  function calcValue(price, techLevel, params) {
    return (Number(price) || 0) / calcPriceCeiling(techLevel, params);
  }
  // Apple's order this round. round: 1..ROUNDS (0 = practice, sized like round 1).
  // How last round's prices move this round's order (1 = no change).
  function demandResponse(lastValue) {
    if (lastValue == null || !isFinite(lastValue)) return 1;
    const m = 1 + CONFIG.DEMAND_RESPONSE * (CONFIG.DEMAND_REF_VALUE - Number(lastValue));
    return Math.max(1 - CONFIG.DEMAND_SWING, Math.min(1 + CONFIG.DEMAND_SWING, Math.round(m * 1000) / 1000));
  }
  function orderSize(companies, round, shock, lastValue) {
    const t = CONFIG.ORDER_PER_COMPANY;
    const per = t[Math.max(0, Math.min(t.length - 1, (Number(round) || 1) - 1))];
    const d = shock && shock.effects && Number(shock.effects.demandMultiplier) > 0 ? Number(shock.effects.demandMultiplier) : 1;
    return Math.max(1, Math.round(per * Math.max(0, Number(companies) || 0) * d * demandResponse(lastValue)));
  }
  // An older batch priced at the same value for money as the newest chips.
  function batchPrice(price, mainTech, lotTech, params) {
    const p = paramsOr(params);
    const v = (Number(price) || 0) / calcPriceCeiling(mainTech, p);
    const cap = calcPriceCeiling(lotTech, p);
    return Math.max(1, Math.min(cap, Math.round(v * cap)));
  }
  function hashOf(s) {
    let h = 2166136261;
    const str = String(s);
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    // final mix, so the last characters (the team id) reach every bit and no
    // team name keeps winning the odd chip
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
  }

  /**
   * Apple buys. offers: [{ teamId, tech, units, price }] (one per batch).
   * order: chips Apple needs. seed: any string - decides who gets an odd
   * chip when offers of equal value share the last chips (fair and repeatable).
   * Returns { order, sold, offered, marginalValue, shortage, rows } where each
   * row is the offer plus { value, eligible, sold, revenue }, best value first.
   */
  function resolveApplePurchase({ offers, order, params, seed }) {
    const p = paramsOr(params);
    const need = Math.max(0, Math.round(order || 0));
    const rows = (offers || []).map((o, i) => {
      const units = Math.max(0, Math.floor(Number(o.units) || 0));
      const price = Math.round(Number(o.price) || 0);
      const tech = lvl(o.tech, CONFIG.TECH_MAX);
      const eligible = units > 0 && price >= 1 && price <= calcPriceCeiling(tech, p);
      return { ...o, tech, units, price, value: price / calcPriceCeiling(tech, p), eligible, sold: 0, revenue: 0, _i: i };
    });
    const queue = rows.filter((r) => r.eligible).sort((a, b) => a.value - b.value || a._i - b._i);
    let left = need;
    let marginal = null;
    for (let i = 0; i < queue.length && left > 0; ) {
      let j = i;
      while (j < queue.length && Math.abs(queue[j].value - queue[i].value) < 1e-9) j++;
      const group = queue.slice(i, j);
      i = j;
      marginal = group[0].value;
      const units = group.reduce((s, r) => s + r.units, 0);
      if (units <= left) {
        group.forEach((r) => (r.sold = r.units));
        left -= units;
        continue;
      }
      // share the last chips in proportion to the chips offered
      let given = 0;
      const parts = group.map((r) => {
        const exact = (left * r.units) / units;
        const whole = Math.floor(exact + 1e-9);
        given += whole;
        return { r, whole, frac: exact - whole, h: hashOf(String(seed || '') + '|' + r.teamId + '|' + r.tech) };
      });
      let odd = left - given;
      parts.sort((a, b) => b.frac - a.frac || a.h - b.h);
      parts.forEach((x) => {
        x.r.sold = x.whole + (odd > 0 && x.whole < x.r.units ? 1 : 0);
        if (odd > 0 && x.whole < x.r.units) odd -= 1;
      });
      left = 0;
    }
    rows.forEach((r) => (r.revenue = r.sold * r.price));
    const offered = rows.reduce((s, r) => s + (r.eligible ? r.units : 0), 0);
    const sold = rows.reduce((s, r) => s + r.sold, 0);
    rows.sort((a, b) => (a.eligible === b.eligible ? a.value - b.value || a._i - b._i : a.eligible ? -1 : 1));
    rows.forEach((r) => delete r._i);
    return { order: need, sold, offered, marginalValue: marginal, shortage: offered <= need, rows };
  }

  /**
   * The whole round by company. teams: [{ teamId, offers: [{ tech, units, price }] }]
   * Returns { order, sold, offered, marginalValue, shortage, rows, byTeam } where
   * byTeam[teamId] = { offered, sold, revenue, bestValue, rank, batches }.
   */
  function marketOutcome({ teams, order, params, seed }) {
    const offers = [];
    (teams || []).forEach((t) => (t.offers || []).forEach((o) => offers.push({ teamId: t.teamId, tech: o.tech, units: o.units, price: o.price })));
    const res = resolveApplePurchase({ offers, order, params, seed });
    const byTeam = {};
    (teams || []).forEach((t) => (byTeam[t.teamId] = { offered: 0, sold: 0, revenue: 0, bestValue: null, rank: null, batches: [] }));
    let rank = 0;
    const ranked = new Set();
    res.rows.forEach((r) => {
      const b = byTeam[r.teamId];
      if (!b) return;
      b.batches.push({ tech: r.tech, units: r.units, price: r.price, value: r.value, eligible: r.eligible, sold: r.sold });
      if (!r.eligible) return;
      b.offered += r.units;
      b.sold += r.sold;
      b.revenue += r.revenue;
      if (b.bestValue == null || r.value < b.bestValue) b.bestValue = r.value;
      if (!ranked.has(r.teamId)) {
        ranked.add(r.teamId);
        b.rank = ++rank;
      }
    });
    return { ...res, byTeam };
  }

  /**
   * "If the round ended on the numbers on the board now."
   * Returns { [teamId]: { predictedSold, offered, share, rank, bestValue, status } }
   * status: safe (all would sell), caution (60%+), risk (less).
   */
  function computeLivePreview({ teams, order, params, seed }) {
    if (!teams || !teams.length) return {};
    const out = marketOutcome({ teams, order, params, seed });
    const res = {};
    Object.keys(out.byTeam).forEach((id) => {
      const b = out.byTeam[id];
      let status = 'risk';
      if (b.offered > 0 && b.sold >= b.offered) status = 'safe';
      else if (b.offered > 0 && b.sold >= b.offered * 0.6) status = 'caution';
      res[id] = { predictedSold: b.sold, offered: b.offered, share: out.order > 0 ? b.sold / out.order : 0, rank: b.rank, bestValue: b.bestValue, status };
    });
    return res;
  }

  /** Market price = sales-weighted average price (plain average if nothing sold). */
  function calcMarketPrice(results, previousMP) {
    if (!results || results.length === 0) return previousMP || 0;
    const sold = results.reduce((s, r) => s + (r.purchased || r.sold || 0), 0);
    if (sold === 0) {
      const avg = results.reduce((s, r) => s + r.price, 0) / results.length;
      return money(avg);
    }
    return money(results.reduce((s, r) => s + r.price * (r.purchased || r.sold || 0), 0) / sold);
  }

  // ---- chip batches -----------------------------------------------------------
  // Unsold chips wait in batches, one per Tech level they were made at:
  //   team.lots = [{ tech, units, salvage, cost, first, last }]   (best first)
  // salvage = what one chip of the batch counts for on the books right now
  // (half its normal making cost, then -10% each round it waits), cost = what
  // was paid per chip (for display), first/last = rounds it was made in.
  // team.inventory is kept = total units.
  function lotUnits(team) {
    return (team && team.lots ? team.lots : []).reduce((s, l) => s + l.units, 0);
  }
  function syncInventory(team) {
    team.inventory = lotUnits(team);
    return team.inventory;
  }
  function calcSalvageValue(techLevel) {
    return money(calcUnitCost(techLevel, 1) * CONFIG.INVENTORY_SALVAGE_RATE);
  }
  function addLot(team, techLevel, units, opts) {
    const n = Math.max(0, Math.floor(Number(units) || 0));
    if (!n) return;
    const o = opts || {};
    const tech = lvl(techLevel, CONFIG.TECH_MAX);
    const salvage = Number.isFinite(o.salvage) ? o.salvage : calcSalvageValue(tech);
    const cost = Number.isFinite(o.unitCost) ? o.unitCost : calcUnitCost(tech, 1);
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
  // A round passes: every chip still waiting loses 10% of its book value.
  function decayLots(team) {
    (team.lots || []).forEach((l) => (l.salvage = l.salvage * CONFIG.INVENTORY_DECAY));
  }
  // How many chips of each batch go up for sale. sell: null = everything,
  // else { [tech]: 'all' | n } (a batch not mentioned is offered in full).
  // At most `shipCap` chips in all (newest Tech kept first).
  function sellPlan(team, sell, shipCap) {
    let room = Number.isFinite(shipCap) ? Math.max(0, Math.floor(shipCap)) : Infinity;
    return (team && team.lots ? team.lots.slice().sort((a, b) => b.tech - a.tech) : []).map((l) => {
      const raw = sell && Object.prototype.hasOwnProperty.call(sell, l.tech) ? sell[l.tech] : 'all';
      let n = raw === 'all' ? l.units : Math.max(0, Math.min(l.units, Math.floor(Number(raw) || 0)));
      n = Math.min(n, room);
      room -= n;
      return { tech: l.tech, units: n, of: l.units };
    });
  }
  function offeredUnits(team, sell, shipCap) {
    return sellPlan(team, sell, shipCap).reduce((s, x) => s + x.units, 0);
  }
  /**
   * A company's offers to Apple: one per batch put up for sale.
   * price: for chips of the company's current Tech; prices: { [tech]: price }
   * overrides for other batches (default: the same value for money).
   * Prices are whole dollars, 1..that Tech's top price.
   */
  function buildOffers(team, { price, prices, sell, shipCap, params }) {
    const p = paramsOr(params);
    return sellPlan(team, sell, shipCap)
      .filter((x) => x.units > 0)
      .map((x) => {
        const cap = calcPriceCeiling(x.tech, p);
        const own = prices && prices[x.tech] != null ? Math.round(Number(prices[x.tech])) : null;
        const pr = own != null && Number.isFinite(own) && own > 0 ? own : batchPrice(price, team.techLevel, x.tech, p);
        return { tech: x.tech, units: x.units, price: Math.max(1, Math.min(cap, pr)) };
      });
  }
  // Take sold chips out of their batches. sold: [{ tech, units, price }].
  // Returns { revenue, lines }.
  function sellFromLots(team, sold) {
    let revenue = 0;
    const lines = [];
    (sold || []).forEach((s) => {
      if (!s.units) return;
      const lot = (team.lots || []).find((l) => l.tech === s.tech);
      if (!lot) return;
      const n = Math.min(lot.units, s.units);
      lot.units -= n;
      revenue += n * s.price;
      lines.push({ tech: s.tech, units: n, price: s.price });
    });
    team.lots = (team.lots || []).filter((l) => l.units > 0);
    syncInventory(team);
    return { revenue: money(revenue), lines };
  }

  // ---- upgrades and the factory -----------------------------------------------
  // team fields: techLevel, capacityLevel (working now), capacityNext (after
  // building finishes; >= capacityLevel), techSpend, capSpend [spend per
  // Capacity level, index 0 = level 1], upgradeBook (= techSpend + capSpend).
  function syncBook(team) {
    team.capSpend = team.capSpend || [];
    team.upgradeBook = (team.techSpend || 0) + team.capSpend.reduce((s, x) => s + (x || 0), 0);
    return team.upgradeBook;
  }
  function capacityNextOf(team) {
    return Math.max(team.capacityLevel || 0, team.capacityNext == null ? team.capacityLevel || 0 : team.capacityNext);
  }
  // Buy `levels` Tech levels now (they work this round). Returns the cost.
  function applyTechUpgrade(team, levels, multiplier) {
    const n = Math.max(0, Math.min(Math.round(levels || 0), CONFIG.TECH_MAX - (team.techLevel || 0)));
    if (!n) return 0;
    const cost = upgradeCost('tech', team.techLevel || 0, n, multiplier);
    team.capital -= cost;
    team.techSpend = (team.techSpend || 0) + cost;
    team.techLevel = (team.techLevel || 0) + n;
    syncBook(team);
    return cost;
  }
  // Start building `levels` Capacity levels (ready next round). Returns the cost.
  function applyCapacityBuild(team, levels, multiplier) {
    const from = capacityNextOf(team);
    const n = Math.max(0, Math.min(Math.round(levels || 0), CONFIG.CAPACITY_MAX - from));
    if (!n) return 0;
    let cost = 0;
    team.capSpend = team.capSpend || [];
    for (let i = 0; i < n; i++) {
      const c = Math.round(CONFIG.CAPACITY_UPGRADE_COSTS[from + i] * mult(multiplier));
      team.capSpend[from + i] = c;
      cost += c;
    }
    team.capital -= cost;
    team.capacityNext = from + n;
    syncBook(team);
    return cost;
  }
  // Tear down the top `levels` levels (one being built goes first). The fee is
  // paid, the levels leave the books and stop counting for upkeep at once.
  // Returns the fee.
  function applyDemolish(team, levels) {
    let n = Math.max(0, Math.min(Math.round(levels || 0), capacityNextOf(team)));
    let fee = 0;
    team.capSpend = team.capSpend || [];
    while (n-- > 0) {
      const top = capacityNextOf(team);
      if (top <= 0) break;
      fee += demolishFee(top);
      team.capSpend[top - 1] = 0;
      team.capSpend.length = top - 1;
      team.capacityNext = top - 1;
      if ((team.capacityLevel || 0) > top - 1) team.capacityLevel = top - 1;
    }
    team.capital -= fee;
    syncBook(team);
    return fee;
  }
  // A new round: levels that were being built are ready.
  function finishBuilding(team) {
    const next = capacityNextOf(team);
    const done = next > (team.capacityLevel || 0);
    team.capacityLevel = next;
    team.capacityNext = next;
    return done;
  }

  // ---- value, debt -------------------------------------------------------------
  function inventoryValue(team) {
    if (team && Array.isArray(team.lots)) return team.lots.reduce((s, l) => s + l.units * l.salvage, 0);
    return ((team && team.inventory) || 0) * calcSalvageValue(team ? team.techLevel : 0);
  }
  function calcCompanyValue(team) {
    return (team.capital || 0) + inventoryValue(team) + (team.upgradeBook || 0) * CONFIG.UPGRADE_BOOK_RATE;
  }
  // What a bank lends against: cash (if any), chips and upgrades on the books.
  function calcAssets(team) {
    return Math.max(0, team.capital || 0) + inventoryValue(team) + (team.upgradeBook || 0) * CONFIG.UPGRADE_BOOK_RATE;
  }
  function calcCreditLimit(team) {
    return Math.round(calcAssets(team) * CONFIG.CREDIT_RATE);
  }
  function calcDebt(team) {
    return Math.max(0, -(team.capital || 0));
  }
  // May the company spend `cost` now (upgrades, stakes, chips) on credit?
  // In restructuring only chips may be financed (see canFinanceProduction).
  function canSpend(team, cost) {
    if (team.restructuring) return (team.capital || 0) - cost >= -1e-9;
    return (team.capital || 0) - cost >= -calcCreditLimit(team) - 1e-9;
  }
  // The most the company can spend now without passing its credit limit.
  function spendRoom(team) {
    if (team.restructuring) return Math.max(0, team.capital || 0);
    return Math.max(0, (team.capital || 0) + calcCreditLimit(team));
  }
  // Chips: a company in restructuring may borrow to make chips up to its
  // Capacity (so it can earn its way out); otherwise within the credit limit.
  function maxAffordableUnits(team, unitCost, capacity) {
    const cap = Math.max(0, Math.floor(capacity || 0));
    if (team.restructuring) return cap;
    if (!(unitCost > 0)) return cap;
    return Math.max(0, Math.min(cap, Math.floor((spendRoom(team) + 1e-9) / unitCost)));
  }
  // Interest for a round on the debt: 5% up to half the limit, 10% beyond
  // (restructuring: 5% on all of it).
  function calcInterest(team) {
    const debt = calcDebt(team);
    if (!debt) return 0;
    if (team.restructuring) return money(debt * CONFIG.INTEREST_LOW);
    const half = calcCreditLimit(team) / 2;
    return money(Math.min(debt, half) * CONFIG.INTEREST_LOW + Math.max(0, debt - half) * CONFIG.INTEREST_HIGH);
  }
  function isOverLimit(team) {
    return calcDebt(team) > calcCreditLimit(team) + 1e-9;
  }
  // Kept for older callers: may `capital` pay `cost` (no team context)?
  function canAffordUpgrade(capital, cost) {
    return capital - cost >= -1e-9;
  }

  // ---- stakes (unchanged from v15) ----------------------------------------------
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
  // effects (all multipliers, 1 = no change), fixed for the whole round:
  //   capacityProductionMultiplier  0.5-1.4  chips each Capacity level adds
  //   techUpgradeCostMultiplier     0.5-2.0
  //   capacityUpgradeCostMultiplier 0.5-2.0
  //   unitCostMultiplier            0.6-1.8  cost to make a chip
  //   demandMultiplier              0.7-1.4  size of Apple's order
  //   techPremiumMultiplier         0.5-1.6  the gap in top price above Tech 0
  //   priceCeilingMultiplier        0.85-1.25 every top price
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
      { id: 'supply_crisis', title: 'Supply Chain Crisis', build() { const m = roll(0.55, 0.8); return { effects: { capacityProductionMultiplier: m }, description: `A key supplier went dark: each factory level adds ${pct(m)}% fewer chips this round.` }; } },
      { id: 'capacity_boom', title: 'Logistics Breakthrough', build() { const m = roll(1.1, 1.3); return { effects: { capacityProductionMultiplier: m }, description: `A new shipping route opened: each factory level adds ${pct(m)}% more chips this round.` }; } },
      { id: 'apple_quality_push', title: "Apple's Quality Push", build() { const m = roll(1.25, 1.5); return { effects: { techPremiumMultiplier: m }, description: `Apple is chasing specs: the extra it pays for better Tech is ${pct(m)}% bigger this round.` }; } },
      { id: 'quality_scandal', title: "Rival's Quality Scandal", build() { const m = roll(0.6, 0.8); return { effects: { techPremiumMultiplier: m }, description: `Buyers trust spec sheets less: the extra Apple pays for better Tech is ${pct(m)}% smaller this round.` }; } },
      { id: 'apple_value_push', title: "Apple's Value Push", build() { const c = roll(0.88, 0.95); return { effects: { priceCeilingMultiplier: c }, description: `Apple's finance team is cutting costs: every top price is ${pct(c)}% lower this round.` }; } },
      { id: 'budget_slack', title: 'Budget Slack', build() { const c = roll(1.05, 1.12); return { effects: { priceCeilingMultiplier: c }, description: `Apple found spare budget: every top price is ${pct(c)}% higher this round.` }; } },
      { id: 'rush_order', title: 'Rush Order', build() { const d = roll(1.15, 1.3); const c = roll(1.05, 1.15); return { effects: { demandMultiplier: d, priceCeilingMultiplier: c }, description: `A launch date moved up: Apple needs ${pct(d)}% more chips and pays up to ${pct(c)}% more this round.` }; } },
      { id: 'chip_glut', title: 'Chip Glut', build() { const m = roll(0.75, 0.85); const c = roll(0.88, 0.95); return { effects: { demandMultiplier: m, priceCeilingMultiplier: c }, description: `Apple's warehouses are full: it needs ${pct(m)}% fewer chips and its top prices are ${pct(c)}% lower this round.` }; } },
      { id: 'emergency_restock', title: 'Emergency Restock', build() { const m = roll(1.2, 1.35); const c = roll(1.05, 1.2); return { effects: { demandMultiplier: m, priceCeilingMultiplier: c }, description: `A new phone sold out: Apple needs ${pct(m)}% more chips and pays up to ${pct(c)}% more this round.` }; } },
      { id: 'talent_war', title: 'Talent War', build() { const m = roll(1.3, 1.7); return { effects: { techUpgradeCostMultiplier: m }, description: `Rivals are poaching engineers: Tech upgrades cost ${pct(m)}% more this round.` }; } },
      { id: 'rd_grant', title: 'R&D Grant', build() { const m = roll(0.6, 0.8); return { effects: { techUpgradeCostMultiplier: m }, description: `A government grant landed: Tech upgrades cost ${pct(m)}% less this round.` }; } },
      { id: 'factory_subsidy', title: 'Factory Subsidy', build() { const m = roll(0.6, 0.8); return { effects: { capacityUpgradeCostMultiplier: m }, description: `The government is subsidising fabs: factory upgrades cost ${pct(m)}% less this round.` }; } },
      { id: 'import_tariff', title: 'Import Tariff', build() { const m = roll(1.3, 1.7); return { effects: { capacityUpgradeCostMultiplier: m }, description: `New tariffs hit factory equipment: factory upgrades cost ${pct(m)}% more this round.` }; } },
      { id: 'wafer_shortage', title: 'Wafer Shortage', build() { const m = roll(1.2, 1.4); return { effects: { unitCostMultiplier: m }, description: `Silicon wafers ran short: every chip costs ${pct(m)}% more to make this round.` }; } },
      { id: 'yield_breakthrough', title: 'Yield Breakthrough', build() { const m = roll(0.75, 0.85); return { effects: { unitCostMultiplier: m }, description: `Engineers cut the defect rate: every chip costs ${pct(m)}% less to make this round.` }; } },
      { id: 'calm_market', title: NEUTRAL_SHOCK.title, weight: 4, build: () => ({ effects: {}, description: 'Nothing dramatic in the news today — standard rules apply.' }) }
    ];
  }
  const EFFECT_RANGES = Object.freeze({
    capacityProductionMultiplier: [0.5, 1.4],
    techUpgradeCostMultiplier: [0.5, 2.0],
    capacityUpgradeCostMultiplier: [0.5, 2.0],
    unitCostMultiplier: [0.6, 1.8],
    demandMultiplier: [0.7, 1.4],
    techPremiumMultiplier: [0.5, 1.6],
    priceCeilingMultiplier: [0.85, 1.25]
  });
  function shockCategoryTag(effects) {
    const e = effects || {};
    const on = (k) => e[k] != null && e[k] !== 1;
    if (on('capacityProductionMultiplier')) return 'CAPACITY';
    if (on('techUpgradeCostMultiplier') || on('capacityUpgradeCostMultiplier') || on('unitCostMultiplier')) return 'COST';
    if (on('demandMultiplier') || on('priceCeilingMultiplier')) return 'DEMAND';
    if (on('techPremiumMultiplier')) return 'PRIORITY';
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
      fmt('Chips per factory level', e.capacityProductionMultiplier),
      fmt('Chip cost', e.unitCostMultiplier),
      fmt('Tech upgrade cost', e.techUpgradeCostMultiplier),
      fmt('Factory upgrade cost', e.capacityUpgradeCostMultiplier),
      fmt("Apple's order", e.demandMultiplier),
      fmt('Tech price gap', e.techPremiumMultiplier),
      fmt('Top prices', e.priceCeilingMultiplier)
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
  function getCostMultiplier(shock, kind) {
    return effectOf(shock, kind === 'tech' ? 'techUpgradeCostMultiplier' : 'capacityUpgradeCostMultiplier');
  }
  function getCapacityProdMultiplier(shock) {
    return effectOf(shock, 'capacityProductionMultiplier');
  }
  function getUnitCostMultiplier(shock) {
    return effectOf(shock, 'unitCostMultiplier');
  }
  function getDemandMultiplier(shock) {
    return effectOf(shock, 'demandMultiplier');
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
    calcCapacity,
    calcStandardCapacity: calcCapacity,
    calcMaxProduction: calcCapacity,
    calcUnitCost,
    calcProductionCost,
    upgradeCost,
    calcUpgradeCost,
    calcUpkeep,
    demolishFee,
    marketParams,
    calcPriceCeiling,
    calcMaxPrice,
    withinCeiling,
    calcValue,
    orderSize,
    demandResponse,
    batchPrice,
    resolveApplePurchase,
    marketOutcome,
    computeLivePreview,
    calcMarketPrice,
    lotUnits,
    syncInventory,
    calcSalvageValue,
    addLot,
    decayLots,
    sellPlan,
    offeredUnits,
    buildOffers,
    sellFromLots,
    syncBook,
    capacityNextOf,
    applyTechUpgrade,
    applyCapacityBuild,
    applyDemolish,
    finishBuilding,
    inventoryValue,
    calcCompanyValue,
    calcAssets,
    calcCreditLimit,
    calcDebt,
    canSpend,
    spendRoom,
    maxAffordableUnits,
    calcInterest,
    isOverLimit,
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
    getCostMultiplier,
    getCapacityProdMultiplier,
    getUnitCostMultiplier,
    getDemandMultiplier,
    containsProfanity
  };
});
