// tools/engine-tests.js
// Economic invariants for engine.js (validation pass 1).
//   node tools/engine-tests.js
'use strict';
const path = require('path');
const E = require(path.join(__dirname, '..', 'engine'));
const C = E.CONFIG;
let fails = 0;
let checks = 0;
function ok(cond, msg) {
  checks += 1;
  if (!cond) {
    fails += 1;
    console.log('FAIL - ' + msg);
  }
}
function rnd(a, b) {
  return a + Math.random() * (b - a);
}
function ri(a, b) {
  return Math.floor(rnd(a, b + 1));
}
const P = E.marketParams(null);

// ---- 1. production + costs --------------------------------------------------
for (let t = 0; t <= 5; t++) {
  for (let c = 0; c <= 5; c++) {
    const uc = E.calcUnitCost(t, c);
    ok(uc === 15 + 2 * t - c, `unit cost T${t} C${c} = ${uc}`);
    for (const m of [0.6, 1, 1.8]) {
      const salvage = E.calcSalvageValue(t, c);
      ok(salvage < E.calcUnitCost(t, c, m), `salvage $${salvage} below making cost at T${t} C${c} x${m}`);
    }
    const std = E.calcStandardCapacity(c);
    ok(std === 100 + 50 * c && E.calcMaxProduction(c) === Math.floor(std * 1.5), `capacity C${c}`);
  }
}
{
  const a = E.calcProductionCost(60, 50, 100, 10);
  ok(a.normal === 50 && a.overtime === 10 && a.cost === 50 * 10 + 10 * 15, 'overtime starts at standard capacity');
  let prev = -1;
  let monotone = true;
  for (let u = 0; u < 300; u += 7) {
    const k = E.calcProductionCost(u, 50, 150, 12).cost;
    if (k < prev) monotone = false;
    prev = k;
  }
  ok(monotone, 'production cost never falls as you make more');
}
for (const kind of ['tech', 'capacity']) {
  let prev = 0;
  for (let l = 0; l < 5; l++) {
    const k = E.calcUpgradeCost(kind, l);
    ok(k > prev, `${kind} L${l}->${l + 1} costs more than the previous level ($${k})`);
    prev = k;
  }
}

// ---- 2. Apple's order -------------------------------------------------------
ok(E.calcEffectivePrice(50, 0, P, 0) === 50, 'deal price = price at Tech 0');
ok(Math.abs(E.calcEffectivePrice(55, 1, P, 0) - 50) < 1e-9, 'Tech 1: $55 is the same deal as $50 at Tech 0 (10% premium)');
ok(E.calcEffectivePrice(50, 0, P, 3) < 50, 'early lock makes the deal better');
let prevD = Infinity;
let demandMonotone = true;
for (let p = 10; p <= 90; p += 5) {
  const d = E.calcDemandFactor(p);
  if (d > prevD + 1e-12) demandMonotone = false;
  prevD = d;
  ok(d >= C.DEMAND_MIN_FACTOR - 1e-12 && d <= C.DEMAND_MAX_FACTOR + 1e-12, `demand factor at $${p} within bounds`);
}
ok(demandMonotone, "Apple's order never grows when prices rise");

function randomTeams(n) {
  return Array.from({ length: n }, (_, i) => ({
    teamId: 'T' + i,
    price: ri(1, 100),
    quantity: Math.random() < 0.1 ? 0 : ri(0, 400),
    techLevel: ri(0, 5),
    lockBonus: [0, 1, 2, 3][ri(0, 3)],
    lockOrder: i + 1
  }));
}
for (let k = 0; k < 2000; k++) {
  const n = ri(2, 8);
  const teams = randomTeams(n);
  const base = ri(20, 120);
  const out = E.marketOutcome({ teams, baseDemandPerTeam: base, params: P });
  const res = out.results;
  const total = out.totalDemand;
  const sold = res.reduce((s, r) => s + r.purchased, 0);
  const offered = res.filter((r) => r.attraction > 0).reduce((s, r) => s + r.quantity, 0);
  ok(res.every((r) => Number.isInteger(r.purchased) && r.purchased >= 0 && r.purchased <= r.quantity), `fuzz ${k}: sales are whole chips within each offer`);
  ok(sold <= total, `fuzz ${k}: Apple never buys more than it ordered`);
  ok(sold === Math.min(total, offered), `fuzz ${k}: Apple buys min(order, eligible offers) (${sold} vs ${Math.min(total, offered)})`);
  ok(res.filter((r) => r.price > C.APPLE_MAX_PRICE).every((r) => r.purchased === 0), `fuzz ${k}: nothing sells above Apple's max price`);
  const shares = res.reduce((s, r) => s + r.share, 0);
  ok(offered === 0 || Math.abs(shares - 1) < 1e-9, `fuzz ${k}: intended shares sum to 100%`);
  ok(out.demandPerTeam >= Math.round(base * C.DEMAND_MIN_FACTOR) - 1 && out.demandPerTeam <= Math.round(base * C.DEMAND_MAX_FACTOR) + 1, `fuzz ${k}: order size within bounds`);
}
// monotonicity: my sales never fall when I cut my price / raise Tech
for (let k = 0; k < 600; k++) {
  const n = ri(2, 6);
  const teams = randomTeams(n).map((t) => ({ ...t, price: ri(15, 90), quantity: ri(40, 200) }));
  const base = ri(40, 100);
  const me = teams[0];
  const sold = (pr, tech) => {
    const ts = teams.map((t, i) => (i === 0 ? { ...t, price: pr, techLevel: tech } : t));
    return E.marketOutcome({ teams: ts, baseDemandPerTeam: base, params: P }).results.find((r) => r.teamId === me.teamId).purchased;
  };
  const p = me.price;
  if (p > 16) ok(sold(p - 1, me.techLevel) >= sold(p, me.techLevel) - 1, `mono ${k}: cutting price never sells (meaningfully) fewer`);
  if (me.techLevel < 5) ok(sold(p, me.techLevel + 1) >= sold(p, me.techLevel) - 1, `mono ${k}: better Tech never sells (meaningfully) fewer`);
}
// Apple's order never shrinks when anyone cuts a price (best-deals index)
for (let k = 0; k < 400; k++) {
  const n = ri(2, 7);
  const teams = randomTeams(n).map((t) => ({ ...t, price: ri(15, 90), quantity: ri(30, 220) }));
  const base = ri(40, 100);
  const j = ri(0, n - 1);
  const cut = teams.map((t, i) => (i === j ? { ...t, price: Math.max(1, t.price - ri(1, 10)) } : t));
  ok(E.orderSize(cut, base, P).total >= E.orderSize(teams, base, P).total - 1e-6, `order ${k}: a price cut never shrinks Apple's order`);
  const more = teams.map((t, i) => (i === j ? { ...t, techLevel: Math.min(5, (t.techLevel || 0) + 1) } : t));
  ok(E.orderSize(more, base, P).total >= E.orderSize(teams, base, P).total - 1e-6, `order ${k}: more Tech never shrinks Apple's order`);
}
// enough chips for everyone: everybody sells out
{
  const teams = [1, 2, 3, 4].map((i) => ({ teamId: 'S' + i, price: 50, quantity: 20, techLevel: 0 }));
  const res = E.marketOutcome({ teams, baseDemandPerTeam: 70, params: P }).results;
  ok(res.every((r) => r.purchased === 20), 'short supply: every company sells out');
}
// equal offers: equal split
{
  const teams = [1, 2, 3, 4].map((i) => ({ teamId: 'E' + i, price: 50, quantity: 500, techLevel: 1 }));
  const res = E.marketOutcome({ teams, baseDemandPerTeam: 70, params: P }).results;
  const s = res.map((r) => r.purchased);
  ok(Math.max(...s) - Math.min(...s) <= 1, 'identical offers split the order equally');
}
// no winner-take-all: 10% more expensive still sells
{
  const teams = [
    { teamId: 'A', price: 50, quantity: 500, techLevel: 0 },
    { teamId: 'B', price: 55, quantity: 500, techLevel: 0 },
    { teamId: 'C', price: 50, quantity: 500, techLevel: 0 }
  ];
  const res = E.marketOutcome({ teams, baseDemandPerTeam: 70, params: P }).results;
  const b = res.find((r) => r.teamId === 'B').purchased;
  const a = res.find((r) => r.teamId === 'A').purchased;
  ok(b > 0 && b < a, `a 10% dearer offer still sells, just less (${b} vs ${a})`);
}
// live preview agrees with the real resolution
for (let k = 0; k < 200; k++) {
  const teams = randomTeams(ri(2, 7)).map((t) => ({ ...t, inventory: t.quantity, extraProduction: 0 }));
  const prev = E.computeLivePreview({ teams, demandPerTeam: 70, params: P });
  const real = E.marketOutcome({ teams: teams.map((t) => ({ ...t, quantity: Math.min(t.quantity, t.inventory) })), baseDemandPerTeam: 70, params: P }).results;
  ok(real.every((r) => prev[r.teamId].predictedSold === r.purchased), `preview ${k} matches the real purchase`);
}

// ---- 3. money, value, stakes -------------------------------------------------
ok(E.calcInterest(1000) === 0 && E.calcInterest(-1000) === 50, 'interest only on a negative balance (5%)');
ok(E.canAffordUpgrade(0, 3000) && !E.canAffordUpgrade(0, 3001), 'credit line ends at -$3,000');
function company(id, cap, inv) {
  return { teamId: id, capital: cap, inventory: inv, techLevel: ri(0, 5), capacityLevel: ri(0, 5), upgradeBook: ri(0, 8000), lastProfit: ri(-2000, 4000), shareholders: {} };
}
for (let k = 0; k < 500; k++) {
  const n = ri(2, 6);
  const teams = Array.from({ length: n }, (_, i) => company('C' + i, ri(-6000, 20000), ri(0, 300)));
  // random stake purchases within the caps
  for (let j = 0; j < 8; j++) {
    const h = teams[ri(0, n - 1)];
    const t = teams[ri(0, n - 1)];
    if (h === t) continue;
    const max = E.maxStakeAmount(t, h.teamId, teams);
    if (max < C.STAKE.MIN_AMOUNT) continue;
    const amount = ri(C.STAKE.MIN_AMOUNT, max);
    const founderBefore = E.calcWorth(t, teams);
    const holderBefore = E.calcWorth(h, teams);
    const q = E.quoteStake(t, h.teamId, amount, teams);
    t.shareholders[h.teamId] = (t.shareholders[h.teamId] || 0) + q.shares;
    t.capital += amount;
    h.capital -= amount;
    ok(E.holderFraction(t, h.teamId) <= C.STAKE.MAX_PER_HOLDER + 1e-6, `stake ${k}.${j}: holder stays within 25%`);
    ok(E.outsideFraction(t) <= C.STAKE.MAX_OUTSIDE + 1e-6, `stake ${k}.${j}: outsiders stay within 49%`);
    const founderAfter = E.calcWorth(t, teams);
    ok(founderAfter >= founderBefore - 0.01, `stake ${k}.${j}: selling shares never hurts the founders at the moment of sale (${founderBefore.toFixed(1)} -> ${founderAfter.toFixed(1)})`);
    ok(E.calcWorth(h, teams) <= holderBefore + 0.01, `stake ${k}.${j}: an investor never gains instantly (premium) (${holderBefore.toFixed(1)} -> ${E.calcWorth(h, teams).toFixed(1)})`);
  }
  const sumWorth = teams.reduce((s, t) => s + E.calcWorth(t, teams), 0);
  const sumValue = teams.reduce((s, t) => s + E.calcCompanyValue(t), 0);
  ok(Math.abs(sumWorth - sumValue) < 0.01, `stakes ${k}: total worth equals total company value (nothing created or lost)`);
}
{
  const t = company('X', 10000, 0);
  t.lastProfit = 0;
  t.upgradeBook = 0;
  t.techLevel = 0;
  t.capacityLevel = 0;
  const v0 = E.stakeValuation(t, [t]);
  t.lastProfit = 2000;
  ok(E.stakeValuation(t, [t]) > v0, 'a profitable company costs more to buy into');
  t.capital = -500;
  t.lastProfit = 0;
  ok(Math.abs(E.stakeValuation(t, [t]) - C.STAKE.MIN_VALUATION * 1.2) < 1e-9, 'valuation never falls below the floor');
}
{
  const a = company('A', 3000, 0);
  const b = company('B', 9000, 0);
  a.upgradeBook = b.upgradeBook = 0;
  a.inventory = b.inventory = 0;
  ok(E.stakeAllowed(a, b, [a, b]) && !E.stakeAllowed(b, a, [a, b]), 'you may only buy into a company ahead of you');
}

// ---- 4. shocks ---------------------------------------------------------------
for (let k = 0; k < 300; k++) {
  const s = E.pickProceduralShock([]);
  ok(s && s.title && s.description, 'shock has a title and description');
  Object.keys(s.effects).forEach((key) => {
    const [lo, hi] = E.EFFECT_RANGES[key];
    ok(s.effects[key] >= lo && s.effects[key] <= hi, `shock ${s.title}: ${key} within range`);
  });
  ok(typeof E.summarizeShockImpact(s.effects) === 'string', 'shock summary is text');
}
{
  const wild = E.sanitizeShock({ title: 'x', description: 'y', effects: { demandMultiplier: 99, techPremiumMultiplier: -4, weightBias: { tech: 3 } } }, 'ai');
  ok(wild.effects.demandMultiplier === 1.8 && wild.effects.techPremiumMultiplier === 0.4 && !wild.effects.weightBias, 'AI shock values are clamped; unknown fields dropped');
}

console.log(`${checks - fails}/${checks} checks passed`);
if (fails) process.exitCode = 1;
