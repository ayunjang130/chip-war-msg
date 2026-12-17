// engine.js
// MSX (Model Semiconductor Exchange) - pure game-logic engine, zero dependencies.
// Every formula here is taken directly from the GDD v2.0 "Final Effective
// Price System (v3.0)" and "Default Economic Balancing Table" sections.
// Kept dependency-free on purpose so it can be unit-tested with plain
// `node engine.js` and reused unchanged by server.js.

const CONFIG = Object.freeze({
  ROUNDS: 6,
  ROUND_TIMER_SECONDS: 150, // whole round, split into briefing / invest / produce / pricing phases (v11)

  INITIAL_CAPITAL: 5000, // default Starting Budget (host-configurable per room)
  INITIAL_INVENTORY: 0,
  INITIAL_TECH: 0,
  INITIAL_CAPACITY: 0,

  // ---- Production & cost system (v3) -----------------------------------
  // Chips are no longer free. Every round:
  //  1. A forced MINIMUM run (MIN_PRODUCTION units) is made and paid for
  //     automatically - the fixed cost of keeping the fab running.
  //  2. The team may order EXTRA units on top, up to MAX_PRODUCTION.
  // Unit cost depends on the company:
  //   unit cost = BASE_UNIT_COST + TECH_UNIT_COST_STEP x Tech
  //               - CAPACITY_UNIT_SAVING x Capacity   (x shock, x inflation)
  //   (advanced chips cost more to make; a bigger fab makes each one cheaper)
  // Units beyond the fab's STANDARD capacity cost OVERTIME_MULTIPLIER more,
  // so producing more gets progressively more expensive.
  STANDARD_CAPACITY_BASE: 100, // standard (normal-cost) output at Capacity 0
  PRODUCTION_PER_LEVEL: 50, // + standard output per Capacity level
  MIN_PRODUCTION: 50, // forced run every round, paid automatically
  MAX_PRODUCTION_MULTIPLIER: 1.5, // hard max = standard capacity x 1.5
  OVERTIME_MULTIPLIER: 1.5, // units above standard capacity cost 1.5x
  BASE_UNIT_COST: 15,
  TECH_UNIT_COST_STEP: 2, // +$2 per unit per Tech level
  CAPACITY_UNIT_SAVING: 1, // -$1 per unit per Capacity level
  MIN_UNIT_COST: 1,

  // Apple compares price PER PERFORMANCE: each Tech level makes a chip 8%
  // better, so Apple scores it as if it were that much cheaper. This is
  // what lets a Tech company charge more and still win orders - and pays
  // for its higher production cost.
  TECH_PERFORMANCE_BONUS: 0.08,

  TECH_UPGRADE_COST: 1000, // cost of the FIRST tech upgrade (0->1)
  CAPACITY_UPGRADE_COST: 800, // cost of the FIRST capacity upgrade (0->1)
  UPGRADE_COST_GROWTH: 1.5, // each purchase makes the next one 1.5x more expensive
  UPGRADE_BOOK_RATE: 0.5, // an upgrade stays on the books at 50% of what was paid

  TECH_MAX: 5, // Developer note: Tmax fixed at 5
  CAPACITY_MAX: 5, // Developer note: Cmax fixed at 5
  Q_BASE: 0, // Developer note: Qbase fixed at 0

  // Default demand pool per team. Deliberately LOWER than the free
  // production floor (BASE_PRODUCTION=100/round) on purpose: with 70 units
  // of demand per team but at least 100 units of supply per team, total
  // industry supply outstrips total demand by default, so Competitive
  // Score actually decides who sells and who doesn't - instead of demand
  // being so generous that nearly everyone sells everything regardless of
  // rank. Total Apple Demand is always DEMAND_PER_TEAM x number of teams
  // (see resolveApplePurchase) - never hardcoded per team-count.
  DEMAND_PER_TEAM: 70,

  // Apple's demand reacts to price. DEMAND_PER_TEAM is what Apple buys when
  // the average offered price is DEMAND_REFERENCE_PRICE. Cheaper market ->
  // Apple buys more; pricier market -> less (elasticity 0.8, clamped to
  // 40%-160% of base). Without this, a market where supply is short sends
  // every price straight to the ceiling (verified in simulation).
  DEMAND_REFERENCE_PRICE: 50,
  DEMAND_ELASTICITY: 0.8,
  DEMAND_MIN_FACTOR: 0.4,
  DEMAND_MAX_FACTOR: 1.6,

  // Apple's walk-away price: no chip sells above this (host-configurable).
  // Replaces the old "3x last Market Price" cap, which compounded round
  // after round once production became a cost (prices tripled each round).
  APPLE_MAX_PRICE: 90,
  // Competitive Score bonus for the 1st, 2nd and 3rd company to lock in
  // (explicitly, before the timer runs out). Rewards committing early
  // instead of waiting to undercut at the last second.
  LOCK_ORDER_BONUS: [3, 2, 1],
  // Strategy draft: the Cost Leader card's starting cash (balanced against
  // a free Tech Lv1 / Capacity Lv1, see tools/draft-balance.js).
  STRATEGY_CASH_BONUS: 1000,
  // Final seconds of each round during which rival figures are hidden
  // ("sealed bids"). Capped at a third of the round timer.
  SEALED_SECONDS: 20,

  // How many real people can share control of one team/company. A "team" is
  // one shared game state (capital, inventory, price, investments) that any
  // of its connected members can act on - this is a room-membership cap,
  // not a game-math concept, so nothing here affects the formulas above.
  MAX_MEMBERS_PER_TEAM: 4,

  WEIGHTS_DEFAULT: Object.freeze({ price: 0.5, tech: 0.3, capacity: 0.2 }),

  ASSET_RATES: Object.freeze({
    inventory: 10 // $ per remaining unit (salvage value, below unit cost on purpose)
  })
});

/** Force Wp+Wt+Wc = 1.0 no matter what the host typed in. */
function normalizeWeights(w) {
  const price = Number(w && w.price) || 0;
  const tech = Number(w && w.tech) || 0;
  const capacity = Number(w && w.capacity) || 0;
  const sum = price + tech + capacity;
  if (sum <= 0) return { ...CONFIG.WEIGHTS_DEFAULT };
  return { price: price / sum, tech: tech / sum, capacity: capacity / sum };
}

/**
 * Standard capacity = how many chips the fab makes at normal cost.
 * 100 + CapacityLevel x 50, where a production shock scales only the
 * per-level bonus (a "Supply Chain Crisis" hurts Capacity investment
 * specifically, not every team equally).
 */
function calcStandardCapacity(capacityLevel, multiplier = 1) {
  const c = Math.max(0, Math.min(capacityLevel, CONFIG.CAPACITY_MAX));
  const m = Number.isFinite(multiplier) ? multiplier : 1;
  return Math.round(CONFIG.STANDARD_CAPACITY_BASE + c * CONFIG.PRODUCTION_PER_LEVEL * m);
}
/** Hard production limit per round (standard capacity + 50% overtime). */
function calcMaxProduction(capacityLevel, multiplier = 1) {
  return Math.floor(calcStandardCapacity(capacityLevel, multiplier) * CONFIG.MAX_PRODUCTION_MULTIPLIER);
}
/** Kept for compatibility: the old name now means standard capacity. */
function calcProduction(capacityLevel, multiplier = 1) {
  return calcStandardCapacity(capacityLevel, multiplier);
}

/**
 * Cost to make ONE chip: base + Tech premium - Capacity scale saving,
 * times any shock/inflation multiplier. Rounded to cents.
 */
function calcUnitCost(techLevel, capacityLevel, multiplier = 1) {
  const t = Math.max(0, Math.min(techLevel || 0, CONFIG.TECH_MAX));
  const c = Math.max(0, Math.min(capacityLevel || 0, CONFIG.CAPACITY_MAX));
  const raw = Math.max(CONFIG.MIN_UNIT_COST, CONFIG.BASE_UNIT_COST + CONFIG.TECH_UNIT_COST_STEP * t - CONFIG.CAPACITY_UNIT_SAVING * c);
  const m = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  return Math.round(raw * m * 100) / 100;
}

/**
 * Cost of producing `units` more chips this round when `alreadyMade` have
 * been made already (the forced run counts toward standard capacity).
 * Units up to standard capacity cost unitCost; units above it cost
 * unitCost x OVERTIME_MULTIPLIER.
 */
function calcProductionCost(units, alreadyMade, standardCapacity, unitCost) {
  const n = Math.max(0, Math.round(units || 0));
  const start = Math.max(0, alreadyMade || 0);
  const normal = Math.max(0, Math.min(n, standardCapacity - start));
  const overtime = n - normal;
  const cost = normal * unitCost + overtime * unitCost * CONFIG.OVERTIME_MULTIPLIER;
  return { units: n, normal, overtime, cost: Math.round(cost * 100) / 100 };
}

/**
 * Demand per team after Apple reacts to price: base x (1 + e x (ref - avg)/ref),
 * clamped to [DEMAND_MIN_FACTOR, DEMAND_MAX_FACTOR]. avg = average price of
 * teams actually offering chips (all teams if nobody offers).
 */
function calcDemandFactor(avgPrice) {
  if (!(avgPrice > 0)) return 1;
  const ref = CONFIG.DEMAND_REFERENCE_PRICE;
  const f = 1 + CONFIG.DEMAND_ELASTICITY * ((ref - avgPrice) / ref);
  return Math.max(CONFIG.DEMAND_MIN_FACTOR, Math.min(CONFIG.DEMAND_MAX_FACTOR, f));
}
function averageOfferPrice(offers) {
  const live = (offers || []).filter((o) => (o.quantity || 0) > 0);
  const use = live.length ? live : offers || [];
  if (!use.length) return 0;
  return use.reduce((s, o) => s + (o.price || 0), 0) / use.length;
}
function calcDemandPerTeam(baseDemandPerTeam, offers) {
  return Math.max(1, Math.round(baseDemandPerTeam * calcDemandFactor(averageOfferPrice(offers))));
}

/** Price Apple "sees" after the Tech performance bonus. */
function calcEffectivePrice(price, techLevel) {
  const t = Math.max(0, Math.min(techLevel || 0, CONFIG.TECH_MAX));
  return price / (1 + CONFIG.TECH_PERFORMANCE_BONUS * t);
}

/** The highest price a team may set: Apple's walk-away price. */
function calcMaxPrice(appleMaxPrice) {
  return Math.round(appleMaxPrice > 0 ? appleMaxPrice : CONFIG.APPLE_MAX_PRICE);
}

/**
 * Cost of a team's NEXT Tech/Capacity upgrade. Each purchase makes the next
 * one UPGRADE_COST_GROWTH (1.5x) more expensive: level 0->1 costs the base
 * price, 1->2 costs base*1.5, 2->3 costs base*1.5^2, and so on. Callers may
 * layer additional situational multipliers (inflation, a shock) on top of
 * this return value - this function only owns the level-based curve.
 */
function calcUpgradeCost(kind, currentLevel) {
  const base = kind === 'tech' ? CONFIG.TECH_UPGRADE_COST : CONFIG.CAPACITY_UPGRADE_COST;
  const max = kind === 'tech' ? CONFIG.TECH_MAX : CONFIG.CAPACITY_MAX;
  const level = Math.max(0, Math.min(currentLevel, max));
  return Math.round(base * Math.pow(CONFIG.UPGRADE_COST_GROWTH, level));
}

/** Qt = Qbase + (Ti/Tmax) x (100-Qbase); with Qbase=0 this is (Ti/5)*100 */
function calcTechScore(techLevel) {
  const t = Math.max(0, Math.min(techLevel, CONFIG.TECH_MAX));
  return CONFIG.Q_BASE + (t / CONFIG.TECH_MAX) * (100 - CONFIG.Q_BASE);
}

/** Qc = Qbase + (Ci/Cmax) x (100-Qbase) */
function calcCapacityScore(capacityLevel) {
  const c = Math.max(0, Math.min(capacityLevel, CONFIG.CAPACITY_MAX));
  return CONFIG.Q_BASE + (c / CONFIG.CAPACITY_MAX) * (100 - CONFIG.Q_BASE);
}

/**
 * Qp = (Pmax-Pi)/(Pmax-Pmin) x 100, with the Division-by-Zero Protection
 * rule: if every team submitted the same price, Qp = 100 for everyone.
 * entries: [{ teamId, price }]
 * returns: { [teamId]: Qp }
 */
function calcPriceScores(entries) {
  const prices = entries.map((e) => e.price);
  const pMax = Math.max(...prices);
  const pMin = Math.min(...prices);
  const scores = {};
  for (const e of entries) {
    scores[e.teamId] = pMax === pMin ? 100 : ((pMax - e.price) / (pMax - pMin)) * 100;
  }
  return scores;
}

/** CS = (Qp x Wp) + (Qt x Wt) + (Qc x Wc) */
function calcCompetitiveScore(Qp, Qt, Qc, weights) {
  return Qp * weights.price + Qt * weights.tech + Qc * weights.capacity;
}

/**
 * Runs Apple's full purchase algorithm for one round.
 * teams: [{ teamId, price, quantity, techLevel, capacityLevel, lockOrder? }]
 * weights: { price, tech, capacity } (will be re-normalized defensively)
 * demandPerTeam: units of demand contributed by each participating team
 *
 * Returns each team enriched with { Qp, Qt, Qc, CS, purchased, revenue },
 * sorted by purchase priority (highest CS first). Any demand left over
 * after every team's offered quantity is exhausted is discarded, per the
 * "Apple Unsold Demand Handling" rule - it is never force-assigned.
 */
function resolveApplePurchase({ teams, weights, demandPerTeam }) {
  if (!teams || teams.length === 0) return [];
  const w = normalizeWeights(weights);
  // Price score uses the performance-adjusted price (Tech bonus); revenue
  // below still uses the real price.
  const qpMap = calcPriceScores(teams.map((t) => ({ teamId: t.teamId, price: calcEffectivePrice(t.price, t.techLevel) })));

  const scored = teams.map((t) => {
    const Qp = qpMap[t.teamId];
    const Qt = calcTechScore(t.techLevel);
    const Qc = calcCapacityScore(t.capacityLevel);
    // + early-lock bonus (1st/2nd/3rd team to lock in, see LOCK_ORDER_BONUS)
    const CS = calcCompetitiveScore(Qp, Qt, Qc, w) + (t.lockBonus || 0);
    return { ...t, Qp, Qt, Qc, CS };
  });

  // Highest Competitive Score buys first. Ties broken by whoever locked in
  // earlier (lower lockOrder) - rewards committing instead of stalling.
  scored.sort((a, b) => b.CS - a.CS || (a.lockOrder || 0) - (b.lockOrder || 0));

  let remainingDemand = teams.length * demandPerTeam;
  return scored.map((t) => {
    const purchased = Math.max(0, Math.min(t.quantity, remainingDemand));
    remainingDemand -= purchased;
    const revenue = purchased * t.price;
    return { ...t, purchased, revenue };
  });
}

/** MP = sum(Price_i x Purchased_i) / sum(Purchased_i), with a safe fallback. */
function calcMarketPrice(results, previousMP) {
  if (!results || results.length === 0) return previousMP || 0;
  const totalPurchased = results.reduce((s, r) => s + r.purchased, 0);
  if (totalPurchased === 0) {
    // Nobody sold anything (e.g. an all-zero-quantity round) - fall back to
    // the plain average of submitted prices instead of dividing by zero.
    const avg = results.reduce((s, r) => s + r.price, 0) / results.length;
    return Math.round(avg * 100) / 100;
  }
  const weighted = results.reduce((s, r) => s + r.price * r.purchased, 0);
  return Math.round((weighted / totalPurchased) * 100) / 100;
}

/**
 * CompanyValue = Cash + unsold chips x $10 + 50% of everything paid for
 * upgrades (book value after depreciation).
 */
function calcCompanyValue(team) {
  return team.capital + team.inventory * CONFIG.ASSET_RATES.inventory + (team.upgradeBook || 0) * CONFIG.UPGRADE_BOOK_RATE;
}

/* ============================================================================
 * MARKET SHOCKS ("flaw 1" fix) - a per-round modifier that stops every match
 * from converging on the same "max invest early, dump late" build order.
 *
 * A shock is: { title, description, categoryTag, effects, source }
 * effects is always the same shape regardless of where the shock came from
 * (hand-written template below, or an AI-generated one in server.js), which
 * is what lets sanitizeShock() validate AI output with the exact same rules
 * a template already has to satisfy:
 *   capacityProductionMultiplier  0.4 - 1.6   (hits pure-Capacity rush builds)
 *   techUpgradeCostMultiplier     0.5 - 2.0
 *   capacityUpgradeCostMultiplier 0.5 - 2.0
 *   unitCostMultiplier            0.6 - 1.8   (production cost per chip)
 *   demandMultiplier              0.6 - 1.8
 *   weightBias { price, tech, capacity }  0.4 - 2.5 each (hits pure-price
 *     dumping builds when price gets biased down, or tech/capacity up)
 * ==========================================================================*/

const NEUTRAL_SHOCK = Object.freeze({
  title: 'Calm Market',
  description: 'No major disruptions this round — standard rules apply.',
  effects: Object.freeze({
    capacityProductionMultiplier: 1,
    techUpgradeCostMultiplier: 1,
    capacityUpgradeCostMultiplier: 1,
    unitCostMultiplier: 1,
    demandMultiplier: 1,
    weightBias: Object.freeze({ price: 1, tech: 1, capacity: 1 })
  }),
  source: 'neutral'
});

function roll(min, max) {
  return Math.round((min + Math.random() * (max - min)) * 100) / 100;
}
function pct(multiplier) {
  return Math.round(Math.abs(1 - multiplier) * 100);
}

// 13 dramatic templates + Calm Market (weighted heavier so chaos isn't
// constant). Magnitudes re-roll every time a template is picked, so even a
// template repeating later in a long match reads a little differently.
// Copy follows one fixed narrative shape on purpose - "<something plain
// happened>, so <plain-word consequence using only Price/Tech/Capacity/
// chips/Apple>" - the same "war broke out, so X is more needed and Y is
// less useful" shape a reader with zero economics background can parse in
// one pass. No finance/econ jargon (no "efficiency", "elasticity", "margin"
// etc.) and no idiom left unexplained - see summarizeShockImpact() for the
// plain-numbers line shown right alongside every one of these.
function getShockTemplates() {
  return [
    {
      id: 'supply_crisis',
      title: 'Supply Chain Crisis',
      build() {
        const m = roll(0.45, 0.75);
        return { effects: { capacityProductionMultiplier: m }, description: `A key supplier just went dark, so factory upgrades give ${pct(m)}% less normal-cost output this round - big orders hit overtime sooner.` };
      }
    },
    {
      id: 'capacity_boom',
      title: 'Logistics Breakthrough',
      build() {
        const m = roll(1.15, 1.45);
        return { effects: { capacityProductionMultiplier: m }, description: `A new shipping shortcut just opened up, so factory upgrades give ${pct(m)}% more normal-cost output this round.` };
      }
    },
    {
      id: 'apple_quality_push',
      title: "Apple's Quality Push",
      build() {
        const m = roll(1.5, 2.3);
        return { effects: { weightBias: { tech: m } }, description: `Apple's engineers are obsessing over specs, so Tech matters even more when Apple picks who to buy from this round.` };
      }
    },
    {
      id: 'apple_value_push',
      title: "Apple's Value Push",
      build() {
        const m = roll(1.4, 2.0);
        return { effects: { weightBias: { price: m } }, description: `Apple's CFO is on a cost-cutting rampage, so the cheapest price wins even harder this round.` };
      }
    },
    {
      id: 'reliability_focus',
      title: 'Reliability Focus',
      build() {
        const m = roll(1.5, 2.2);
        return { effects: { weightBias: { capacity: m } }, description: `Apple wants proof you can deliver at scale, so Capacity matters even more when Apple picks who to buy from this round.` };
      }
    },
    {
      id: 'chip_glut',
      title: 'Chip Glut',
      build() {
        const m = roll(0.55, 0.75);
        return { effects: { demandMultiplier: m }, description: `Apple's warehouses are already stuffed, so Apple buys ${pct(m)}% fewer chips this round.` };
      }
    },
    {
      id: 'emergency_restock',
      title: 'Emergency Restock',
      build() {
        const m = roll(1.3, 1.75);
        return { effects: { demandMultiplier: m }, description: `A surprise hit product just sold out, so Apple is scrambling to buy ${pct(m)}% more chips this round.` };
      }
    },
    {
      id: 'talent_war',
      title: 'Talent War',
      build() {
        const m = roll(1.4, 1.9);
        return { effects: { techUpgradeCostMultiplier: m }, description: `Rivals are poaching engineers left and right, so Tech upgrades cost ${pct(m)}% more this round.` };
      }
    },
    {
      id: 'rd_grant',
      title: 'R&D Grant',
      build() {
        const m = roll(0.5, 0.7);
        return { effects: { techUpgradeCostMultiplier: m }, description: `A fat government grant just landed, so Tech upgrades cost ${pct(m)}% less this round.` };
      }
    },
    {
      id: 'factory_subsidy',
      title: 'Factory Subsidy',
      build() {
        const m = roll(0.5, 0.7);
        return { effects: { capacityUpgradeCostMultiplier: m }, description: `The local government is handing out free money, so Capacity upgrades cost ${pct(m)}% less this round.` };
      }
    },
    {
      id: 'import_tariff',
      title: 'Import Tariff',
      build() {
        const m = roll(1.4, 1.9);
        return { effects: { capacityUpgradeCostMultiplier: m }, description: `New tariffs just hit factory equipment, so Capacity upgrades cost ${pct(m)}% more this round.` };
      }
    },
    {
      id: 'quality_scandal',
      title: "Rival's Quality Scandal",
      build() {
        const m = roll(0.5, 0.7);
        return { effects: { weightBias: { tech: m } }, description: `A competitor just got caught cutting corners, so buyers are distracted and Tech matters a bit less this round.` };
      }
    },
    {
      id: 'budget_slack',
      title: 'Budget Slack',
      build() {
        const m = roll(0.5, 0.7);
        return { effects: { weightBias: { price: m } }, description: `Apple found some spare change in the couch cushions, so price matters a little less this round.` };
      }
    },
    {
      id: 'wafer_shortage',
      title: 'Wafer Shortage',
      build() {
        const m = roll(1.3, 1.6);
        return { effects: { unitCostMultiplier: m }, description: `Raw silicon wafers ran short, so every chip costs ${pct(m)}% more to make this round.` };
      }
    },
    {
      id: 'yield_breakthrough',
      title: 'Yield Breakthrough',
      build() {
        const m = roll(0.65, 0.8);
        return { effects: { unitCostMultiplier: m }, description: `Engineers cut the defect rate, so every chip costs ${pct(m)}% less to make this round.` };
      }
    },
    { id: 'calm_market', title: NEUTRAL_SHOCK.title, weight: 4, build: () => ({ effects: {}, description: 'Nothing dramatic in the news today — standard rules apply.' }) }
  ];
}

/**
 * A short, ALWAYS-consistent category tag derived from a shock's actual
 * numeric effects - never a free-text or emoji field from a template or
 * the AI, so it can never look like a random pictograph or drift out of
 * sync with what the shock actually does. Priority order below just picks
 * the most prominent lever when a shock happens to touch more than one.
 */
function shockCategoryTag(effects) {
  if (!effects) return 'MARKET';
  if (effects.capacityProductionMultiplier != null && effects.capacityProductionMultiplier !== 1) return 'CAPACITY';
  if (
    (effects.techUpgradeCostMultiplier != null && effects.techUpgradeCostMultiplier !== 1) ||
    (effects.capacityUpgradeCostMultiplier != null && effects.capacityUpgradeCostMultiplier !== 1) ||
    (effects.unitCostMultiplier != null && effects.unitCostMultiplier !== 1)
  ) {
    return 'COST';
  }
  if (effects.demandMultiplier != null && effects.demandMultiplier !== 1) return 'DEMAND';
  const b = effects.weightBias || {};
  if ((b.price != null && b.price !== 1) || (b.tech != null && b.tech !== 1) || (b.capacity != null && b.capacity !== 1)) return 'PRIORITY';
  return 'MARKET';
}

/**
 * Turns a shock's raw effects object into ONE short, plain-language line
 * that always exactly matches the real numbers (auto-derived, never goes
 * stale like hand-written flavor text could) - e.g. "Capacity payoff -42%
 * · Tech upgrade cost +65%". Shown to every player, not just the host, so
 * nobody has to reverse-engineer the flavor text to know what actually
 * changed.
 */
function summarizeShockImpact(effects) {
  if (!effects) return '';
  const delta = (m) => Math.round(((m != null ? m : 1) - 1) * 100);
  const fmt = (label, m) => {
    const d = delta(m);
    return d === 0 ? null : `${label} ${d > 0 ? '+' : ''}${d}%`;
  };
  // Labels are plain, everyday words on purpose (no "weight"/"elasticity"/
  // "multiplier") - "Tech matters +80%" reads as "Tech counts for more in
  // Apple's decision", no scoring-formula background required.
  const b = effects.weightBias || {};
  const parts = [
    fmt('Capacity output', effects.capacityProductionMultiplier),
    fmt('Production cost', effects.unitCostMultiplier),
    fmt('Tech upgrade cost', effects.techUpgradeCostMultiplier),
    fmt('Capacity upgrade cost', effects.capacityUpgradeCostMultiplier),
    fmt("Apple's orders", effects.demandMultiplier),
    fmt('Price matters', b.price),
    fmt('Tech matters', b.tech),
    fmt('Capacity matters', b.capacity)
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'No numeric change this round.';
}

/** Clamp + validate a raw shock object from ANY source (template or AI JSON). */
function sanitizeShock(raw, source) {
  if (!raw || typeof raw !== 'object') return null;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 60) : '';
  const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 220) : '';
  if (!title || !description) return null;
  const e = raw.effects && typeof raw.effects === 'object' ? raw.effects : {};
  const bias = e.weightBias && typeof e.weightBias === 'object' ? e.weightBias : {};
  const clamp = (v, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 1;
  };
  const effects = {
    capacityProductionMultiplier: clamp(e.capacityProductionMultiplier, 0.4, 1.6),
    techUpgradeCostMultiplier: clamp(e.techUpgradeCostMultiplier, 0.5, 2.0),
    capacityUpgradeCostMultiplier: clamp(e.capacityUpgradeCostMultiplier, 0.5, 2.0),
    unitCostMultiplier: clamp(e.unitCostMultiplier, 0.6, 1.8),
    demandMultiplier: clamp(e.demandMultiplier, 0.6, 1.8),
    weightBias: {
      price: clamp(bias.price, 0.4, 2.5),
      tech: clamp(bias.tech, 0.4, 2.5),
      capacity: clamp(bias.capacity, 0.4, 2.5)
    }
  };
  return {
    title,
    description,
    categoryTag: shockCategoryTag(effects),
    effects,
    source: source || 'procedural'
  };
}

/** Picks a template (skipping recently-used titles where possible) and rolls it. */
function pickProceduralShock(recentTitles) {
  const avoid = new Set(recentTitles || []);
  const templates = getShockTemplates();
  let pool = [];
  templates.forEach((t) => {
    if (avoid.has(t.title)) return;
    for (let i = 0; i < (t.weight || 1); i++) pool.push(t);
  });
  if (pool.length === 0) pool = templates; // everything was used recently - allow a repeat rather than break
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  const built = chosen.build();
  return sanitizeShock({ title: chosen.title, description: built.description, effects: built.effects }, 'procedural');
}

function getEffectiveWeights(baseWeights, shock) {
  const bias = (shock && shock.effects && shock.effects.weightBias) || { price: 1, tech: 1, capacity: 1 };
  return normalizeWeights({
    price: baseWeights.price * (bias.price || 1),
    tech: baseWeights.tech * (bias.tech || 1),
    capacity: baseWeights.capacity * (bias.capacity || 1)
  });
}
function getEffectiveDemandPerTeam(baseDemand, shock) {
  const mult = (shock && shock.effects && shock.effects.demandMultiplier) || 1;
  return Math.max(1, Math.round(baseDemand * mult));
}
function getCostMultiplier(shock, kind) {
  if (!shock || !shock.effects) return 1;
  return kind === 'tech' ? shock.effects.techUpgradeCostMultiplier || 1 : shock.effects.capacityUpgradeCostMultiplier || 1;
}
function getCapacityProdMultiplier(shock) {
  return (shock && shock.effects && shock.effects.capacityProductionMultiplier) || 1;
}
function getUnitCostMultiplier(shock) {
  return (shock && shock.effects && shock.effects.unitCostMultiplier) || 1;
}

/* ============================================================================
 * LIVE PURCHASE-RANK PREVIEW ("flaw 2" fix) - pure math, no AI needed. Reuses
 * resolveApplePurchase() as a read-only simulation: "if the round ended on
 * these currently-visible numbers right now, who would Apple buy from?"
 * Safe to call on every keystroke - it does not mutate anything.
 * ==========================================================================*/
function computeLivePreview({ teams, weights, demandPerTeam }) {
  if (!teams || teams.length === 0) return {};
  const entries = teams.map((t) => ({
    teamId: t.teamId,
    price: t.price,
    // stock on hand + extra units ordered this round (produced before Apple buys)
    quantity: Math.max(0, Math.min(t.quantity, t.inventory + (t.extraProduction || 0))),
    techLevel: t.techLevel,
    capacityLevel: t.capacityLevel,
    lockOrder: t.lockOrder || 0,
    lockBonus: t.lockBonus || 0
  }));
  // demandPerTeam here is the BASE (shock-adjusted) figure; Apple then
  // reacts to the prices currently on the board.
  const results = resolveApplePurchase({ teams: entries, weights, demandPerTeam: calcDemandPerTeam(demandPerTeam, entries) });
  const preview = {};
  results.forEach((r, idx) => {
    const offered = entries.find((e) => e.teamId === r.teamId).quantity;
    let status = 'risk';
    if (offered > 0 && r.purchased >= offered) status = 'safe';
    else if (r.purchased > 0) status = 'caution';
    preview[r.teamId] = { rank: idx + 1, totalTeams: teams.length, predictedSold: r.purchased, offered, status };
  });
  return preview;
}

/**
 * Pulls the first {...} JSON object out of a raw LLM text response (tolerant
 * of stray prose or ```json fences around it) and runs it through
 * sanitizeShock(). Returns null on ANY parse/validation failure - this is
 * the one function standing between "whatever the model said" and the
 * actual game state, so it never throws, it just declines.
 */
function parseShockResponseText(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    return sanitizeShock(parsed, 'ai');
  } catch (err) {
    return null;
  }
}

/* ============================================================================
 * BASIC ENGLISH PROFANITY FILTER - a plain word-list check, not an NLP
 * moderation system. Whole-word matching only (so "class" never matches
 * "ass") on a normalized (lowercased, punctuation-stripped) copy of the
 * text. Easy to bypass with creative spelling; good enough to stop the
 * common case in a classroom chat. Swap in a real moderation API later if
 * stronger coverage is needed - see README "what to expand next".
 * ==========================================================================*/
const PROFANITY_WORDLIST = [
  'fuck', 'fucking', 'fucker', 'motherfucker', 'shit', 'bullshit', 'bitch', 'asshole', 'ass',
  'bastard', 'dick', 'pussy', 'cunt', 'whore', 'slut', 'retard', 'retarded', 'cock', 'twat',
  'wanker', 'douchebag', 'nigger', 'nigga', 'faggot', 'fag', 'dumbass'
];
function containsProfanity(text) {
  if (typeof text !== 'string' || !text) return false;
  const normalized = text.toLowerCase().replace(/[^a-z\s]/g, ' ');
  const words = normalized.split(/\s+/).filter(Boolean);
  return words.some((w) => PROFANITY_WORDLIST.includes(w));
}

module.exports = {
  CONFIG,
  normalizeWeights,
  calcProduction,
  calcStandardCapacity,
  calcMaxProduction,
  calcUnitCost,
  calcProductionCost,
  calcDemandFactor,
  averageOfferPrice,
  calcDemandPerTeam,
  calcEffectivePrice,
  calcUpgradeCost,
  calcMaxPrice,
  calcTechScore,
  calcCapacityScore,
  calcPriceScores,
  calcCompetitiveScore,
  resolveApplePurchase,
  calcMarketPrice,
  calcCompanyValue,
  NEUTRAL_SHOCK,
  sanitizeShock,
  pickProceduralShock,
  shockCategoryTag,
  summarizeShockImpact,
  parseShockResponseText,
  getEffectiveWeights,
  getEffectiveDemandPerTeam,
  getCostMultiplier,
  getCapacityProdMultiplier,
  getUnitCostMultiplier,
  computeLivePreview,
  containsProfanity
};
