// tools/engine-tests.js
// Rules of the v17 economy, checked against engine.js. Every rule agreed for
// v17 has a check here, so a change that bends a rule fails loudly.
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
let seed = 12345;
function rand() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
function ri(a, b) {
  return Math.floor(a + rand() * (b - a + 1));
}
const P = E.marketParams(null);
function team(extra) {
  return Object.assign({ teamId: 't' + ri(1, 1e6), capital: 5000, techLevel: 0, capacityLevel: 0, capacityNext: 0, lots: [], inventory: 0, techSpend: 0, capSpend: [], upgradeBook: 0, shareholders: {} }, extra || {});
}

// ---- 1. the agreed numbers ----------------------------------------------------
ok(JSON.stringify(P.ceilings) === '[60,78,100,125,155,190]', 'top prices 60/78/100/125/155/190');
ok([0, 1, 2, 3, 4, 5].map((t) => E.calcUnitCost(t)).join() === '15,19,23,27,31,35', 'chip cost 15 + 4 x Tech');
ok([0, 1, 2, 3, 4, 5].map((l) => E.calcCapacity(l)).join() === '60,120,180,240,300,360', 'capacity 60 + 60 per level');
ok(C.TECH_UPGRADE_COSTS.join() === '2300,3500,5200,7800,11700', 'Tech upgrade costs');
ok(C.CAPACITY_UPGRADE_COSTS.join() === '800,1400,2400,4000,6500', 'Capacity upgrade costs');
ok([0, 1, 2, 3, 4, 5].map((l) => E.calcUpkeep(l)).join() === '0,150,350,600,900,1300', 'upkeep by level');
ok([0, 1, 2, 3, 4, 5].map((l) => E.calcUpkeep(l, true)).join() === '0,75,175,300,450,650', 'restructuring pays half upkeep');
ok([1, 2, 3, 4, 5].map((l) => E.demolishFee(l)).join() === '250,300,350,400,450', 'tear-down fee 200 + 50 x level');
ok(C.ORDER_PER_COMPANY.join() === '45,47,50,52,55,58', 'order per company by round');
ok(C.INITIAL_CAPITAL === 5000 && C.SEALED_SECONDS === 20, 'start $5,000; last 20 s sealed');
ok(C.LOCK_ORDER_BONUS === undefined, 'no early lock-in bonus anywhere in the rules');
// the cost of a chip as a share of its top price falls with Tech (Tech wins a price war)
for (let t = 1; t <= 5; t++) ok(E.calcUnitCost(t) / P.ceilings[t] < E.calcUnitCost(t - 1) / P.ceilings[t - 1], `Tech ${t}: lower cost per top price than Tech ${t - 1}`);
for (let t = 1; t <= 5; t++) ok(P.ceilings[t] / P.ceilings[t - 1] >= 1.2 && P.ceilings[t] / P.ceilings[t - 1] <= 1.31, `Tech ${t} top price ${Math.round((P.ceilings[t] / P.ceilings[t - 1] - 1) * 100)}% above Tech ${t - 1}`);

// ---- 2. Apple's order: fixed, by round and companies, news only ----------------
for (let n = 1; n <= 12; n++) {
  for (let r = 1; r <= 6; r++) {
    ok(E.orderSize(n, r, null) === C.ORDER_PER_COMPANY[r - 1] * n, `order ${n} companies round ${r}`);
    ok(E.orderSize(n, r, { effects: { demandMultiplier: 1.2 } }) === Math.round(C.ORDER_PER_COMPANY[r - 1] * n * 1.2), 'news moves the order');
  }
}
ok(E.orderSize(4, 0, null) === 180, 'practice round sized like round 1');
ok(E.demandResponse(null) === 1 && E.demandResponse(0.6) === 1, 'no change before any sale, or at the reference value');
ok(E.demandResponse(0.5) === 1.08 && E.demandResponse(0.7) === 0.92, '10 points cheaper = 8% more chips, dearer = fewer');
ok(E.demandResponse(0) === 1.2 && E.demandResponse(1) === 0.8, 'the swing stays within 20%');
ok(E.orderSize(4, 1, null, 0.5) === Math.round(180 * 1.08), "last round's prices move the order");
// the purchase never changes the order, whatever the prices
for (let k = 0; k < 300; k++) {
  const order = ri(50, 600);
  const offers = [];
  for (let i = 0; i < ri(2, 8); i++) offers.push({ teamId: 'c' + i, tech: ri(0, 5), units: ri(0, 300), price: ri(1, 220) });
  const r = E.resolveApplePurchase({ order, offers, params: P, seed: 's' + k });
  ok(r.order === order, 'order unchanged by prices');
  ok(r.sold <= order, `never buys more than the order (${r.sold}/${order})`);
  ok(r.sold === Math.min(order, r.offered), `buys min(order, eligible offers): ${r.sold} vs ${Math.min(order, r.offered)}`);
  // value order: no unsold eligible chip is better value than a sold one
  const sold = r.rows.filter((x) => x.sold > 0);
  const unsold = r.rows.filter((x) => x.eligible && x.sold < x.units);
  const worstSold = sold.length ? Math.max(...sold.map((x) => x.value)) : -1;
  const bestUnsold = unsold.length ? Math.min(...unsold.map((x) => x.value)) : 9;
  ok(bestUnsold >= worstSold - 1e-9, `best value first (${bestUnsold.toFixed(3)} vs ${worstSold.toFixed(3)})`);
  // at most one value level is partly filled
  const partial = r.rows.filter((x) => x.eligible && x.sold > 0 && x.sold < x.units);
  ok(new Set(partial.map((x) => x.value.toFixed(9))).size <= 1, 'only the last value level is shared');
  // over the top price: never bought
  r.rows.forEach((x) => {
    if (x.price > P.ceilings[x.tech]) ok(!x.eligible && x.sold === 0, 'over the top price: not bought');
    ok(x.sold <= x.units && x.sold >= 0, 'sold within the offer');
    ok(x.revenue === x.sold * x.price, 'each seller paid its own price');
  });
}
// the user's example: Tech 1 at $60 beats Tech 0 at $50
{
  const r = E.resolveApplePurchase({ order: 100, offers: [{ teamId: 'a', tech: 0, units: 60, price: 50 }, { teamId: 'b', tech: 1, units: 60, price: 60 }], params: P });
  const b = r.rows.find((x) => x.teamId === 'b');
  const a = r.rows.find((x) => x.teamId === 'a');
  ok(b.sold === 60 && a.sold === 40, 'Tech 1 at $60 (77%) is bought before Tech 0 at $50 (83%)');
}
// a cheap seller can only sell what it offers: the rest goes to the next
{
  const r = E.resolveApplePurchase({ order: 300, offers: [{ teamId: 'cheap', tech: 0, units: 120, price: 20 }, { teamId: 'mid', tech: 0, units: 200, price: 45 }], params: P });
  ok(r.rows[0].sold === 120 && r.rows[1].sold === 180, 'cheapest sells all it offers, the next fills the rest');
}
// equal value shares in proportion to chips; odd chips are repeatable
{
  const offers = [{ teamId: 'x', tech: 0, units: 100, price: 40 }, { teamId: 'y', tech: 0, units: 50, price: 40 }];
  const r1 = E.resolveApplePurchase({ order: 31, offers, params: P, seed: 'q' });
  const r2 = E.resolveApplePurchase({ order: 31, offers, params: P, seed: 'q' });
  const sx = r1.rows.find((x) => x.teamId === 'x').sold;
  ok(sx === 21 || sx === 20, 'shared 2:1 by chips offered');
  ok(r1.rows.reduce((s, x) => s + x.sold, 0) === 31, 'all 31 chips given');
  ok(JSON.stringify(r1.rows) === JSON.stringify(r2.rows), 'same seed, same split');
}
// marketOutcome sums batches per company and ranks by best value
{
  const out = E.marketOutcome({ order: 200, params: P, teams: [{ teamId: 'a', offers: [{ tech: 2, units: 50, price: 70 }, { tech: 0, units: 40, price: 40 }] }, { teamId: 'b', offers: [{ tech: 1, units: 120, price: 55 }] }] });
  ok(out.byTeam.a.offered === 90 && out.byTeam.b.offered === 120, 'offers summed by company');
  ok(out.byTeam.a.sold + out.byTeam.b.sold === 200, 'order filled');
  ok(out.byTeam.a.rank === 1 && out.byTeam.b.rank === 2, 'rank = best value (a: 70% beats b: 71%)');
}

// ---- 3. news can move top prices; value follows ----------------------------------
{
  const hot = E.marketParams({ effects: { techPremiumMultiplier: 1.5, priceCeilingMultiplier: 1.1 } });
  ok(hot.ceilings[0] === Math.floor(60 * 1.1), 'top price Tech 0 x1.1');
  ok(hot.ceilings[5] === Math.floor((60 + 130 * 1.5) * 1.1), 'Tech gap stretched x1.5');
  ok(E.calcValue(50, 0, hot) === 50 / hot.ceilings[0], 'value uses this round\'s top price');
  const glut = E.marketParams({ effects: { priceCeilingMultiplier: 0.9 } });
  ok(glut.ceilings.every((c, i) => c === Math.floor(P.ceilings[i] * 0.9 + 1e-9)), 'every top price -10%');
}

// ---- 4. batches: own price, same value by default, capacity caps shipping -------
{
  const t = team({ techLevel: 3 });
  E.addLot(t, 3, 100, { round: 2 });
  E.addLot(t, 1, 80, { round: 1 });
  const offers = E.buildOffers(t, { price: 100, shipCap: 150, params: P });
  ok(offers.length === 2 && offers[0].tech === 3 && offers[0].units === 100 && offers[1].units === 50, 'ships at most Capacity (newest first)');
  ok(offers[1].price === Math.round((100 / 125) * 78), 'older batch defaults to the same value for money');
  const own = E.buildOffers(t, { price: 100, prices: { 1: 30 }, shipCap: 200, params: P });
  ok(own[1].price === 30, 'an older batch can have its own price');
  const capped = E.buildOffers(t, { price: 999, prices: { 1: 999 }, shipCap: 200, params: P });
  ok(capped[0].price === 125 && capped[1].price === 78, 'prices capped at the top price');
  const kept = E.buildOffers(t, { price: 100, sell: { 3: 30, 1: 0 }, shipCap: 500, params: P });
  ok(kept.length === 1 && kept[0].units === 30, 'chips can be kept back');
}
// selling takes chips out of the right batch at its own price
{
  const t = team({ techLevel: 2 });
  E.addLot(t, 2, 50);
  E.addLot(t, 0, 20);
  const s = E.sellFromLots(t, [{ tech: 2, units: 30, price: 70 }, { tech: 0, units: 20, price: 30 }]);
  ok(s.revenue === 30 * 70 + 20 * 30 && t.inventory === 20 && t.lots.length === 1, 'sold chips leave their batch');
}
// inventory book value: half the cost, -10% each round waiting
{
  const t = team();
  E.addLot(t, 2, 100);
  ok(Math.abs(E.inventoryValue(t) - 100 * 23 * 0.5) < 1e-9, 'new chips count at half their cost');
  E.decayLots(t);
  ok(Math.abs(E.inventoryValue(t) - 100 * 11.5 * 0.9) < 1e-9, 'one round later: -10%');
  E.decayLots(t);
  ok(Math.abs(E.inventoryValue(t) - 100 * 11.5 * 0.81) < 1e-9, 'two rounds later: -19%');
  for (let k = 0; k < 6; k++) ok(E.calcSalvageValue(k) < E.calcUnitCost(k, 0.6), 'book value always below making cost');
}

// ---- 5. upgrades, building time, tear-down ---------------------------------------
{
  const t = team({ capital: 50000 });
  const c1 = E.applyTechUpgrade(t, 2, 1);
  ok(c1 === 2300 + 3500 && t.techLevel === 2, 'two Tech levels at once, working now');
  ok(t.upgradeBook === 5800, 'Tech spend on the books');
  const c2 = E.applyCapacityBuild(t, 3, 1);
  ok(c2 === 800 + 1400 + 2400 && t.capacityLevel === 0 && t.capacityNext === 3, 'three Capacity levels bought: building');
  ok(E.calcCapacity(t.capacityLevel) === 60, 'not usable this round');
  ok(E.finishBuilding(t) === true && t.capacityLevel === 3, 'ready next round');
  const book = t.upgradeBook;
  const fee = E.applyDemolish(t, 1);
  ok(fee === 350 && t.capacityLevel === 2 && t.capacityNext === 2, 'tear down Level 3: $350, works at once');
  ok(t.upgradeBook === book - 2400, 'torn-down level leaves the books');
  E.applyCapacityBuild(t, 1, 0.5);
  ok(t.capSpend[2] === 1200 && t.capacityNext === 3, 'a subsidised level is booked at what was paid');
  const fee2 = E.applyDemolish(t, 1);
  ok(fee2 === 350 && t.capacityLevel === 2 && t.capacityNext === 2, 'a level being built is torn down first (no upkeep, book removed)');
  ok(E.applyTechUpgrade(t, 9, 1) === 5200 + 7800 + 11700 && t.techLevel === 5, 'Tech stops at 5');
  ok(E.applyTechUpgrade(t, 1, 1) === 0, 'nothing above Tech 5');
  ok(E.upgradeCost('capacity', 0, 5, 1) === 15100 && E.upgradeCost('tech', 0, 5, 1) === 30500, 'full ladders: $15,100 Capacity, $30,500 Tech');
  ok(E.upgradeCost('tech', 1, 1, 0.6) === Math.round(3500 * 0.6), 'news multiplier on upgrades');
}

// ---- 6. loans, interest, restructuring -------------------------------------------
{
  const t = team({ capital: 4000 });
  ok(E.calcCreditLimit(t) === 2000, 'limit = 50% of what it owns');
  ok(E.canSpend(t, 6000) && !E.canSpend(t, 6001), 'can spend cash + limit, not more');
  t.capital = -1500;
  E.addLot(t, 0, 200); // 1,500 on the books
  t.upgradeBook = 2000; // 1,000 on the books
  ok(E.calcCreditLimit(t) === 1250, 'limit counts chips and upgrades on the books');
  const half = 625;
  ok(Math.abs(E.calcInterest(t) - (half * 0.05 + (1500 - half) * 0.1)) < 0.01, '5% up to half the limit, 10% beyond');
  ok(E.isOverLimit(t), 'debt 1,500 > limit 1,250: over the limit');
  t.restructuring = true;
  ok(Math.abs(E.calcInterest(t) - 75) < 0.01, 'restructuring: 5% on all debt');
  ok(!E.canSpend(t, 1), 'restructuring: no spending on credit');
  ok(E.maxAffordableUnits(t, 15, 120) === 120, 'restructuring: chips up to Capacity can still be financed');
  t.restructuring = false;
  ok(E.maxAffordableUnits(team({ capital: 300 }), 15, 120) === 30, 'normally: only what cash + credit can pay (300 + 150 = 450 -> 30 chips)');
  ok(E.calcInterest(team({ capital: 10 })) === 0, 'no debt, no interest');
}
// company value: cash + chips (book) + half of upgrades
{
  const t = team({ capital: 1000 });
  E.addLot(t, 1, 10);
  E.applyTechUpgrade(t, 1, 1);
  ok(Math.abs(E.calcCompanyValue(t) - (1000 - 2300 + 10 * 9.5 + 2300 * 0.5)) < 1e-6, 'value = cash + chips + 50% upgrades');
}

// ---- 7. preview = the real purchase on the board ---------------------------------
for (let k = 0; k < 100; k++) {
  const teams = [];
  for (let i = 0; i < ri(2, 8); i++) teams.push({ teamId: 'p' + i, offers: [{ tech: ri(0, 5), units: ri(0, 200), price: ri(10, 200) }] });
  const order = ri(50, 500);
  const pv = E.computeLivePreview({ teams, order, params: P, seed: 'k' + k });
  const out = E.marketOutcome({ teams, order, params: P, seed: 'k' + k });
  ok(teams.every((t) => pv[t.teamId].predictedSold === out.byTeam[t.teamId].sold), 'preview = purchase');
}

// ---- 8. news templates only use live effects -------------------------------------
for (let k = 0; k < 200; k++) {
  const s = E.pickProceduralShock([]);
  Object.keys(s.effects).forEach((key) => ok(E.EFFECT_RANGES[key], 'effect ' + key + ' is a live rule'));
  ok(!/slice|sensitiv|split/i.test(s.description), 'news text does not mention the old split rules: ' + s.title);
}
ok(E.sanitizeShock({ title: 'x', description: 'y', effects: { priceSensitivityMultiplier: 1.5 } }).effects.priceSensitivityMultiplier === undefined, 'old effects are dropped');

// ---- 9. stakes still work (unchanged rules) ---------------------------------------
{
  const a = team({ teamId: 'A', capital: 20000 });
  const b = team({ teamId: 'B', capital: 3000 });
  const all = [a, b];
  ok(E.stakeAllowed(b, a, all) && !E.stakeAllowed(a, b, all), 'only into a company worth more than yours');
  const q = E.quoteStake(a, 'B', 1000, all);
  ok(q && q.shares > 0, 'a stake can be quoted');
}

// ---- 10. Apple's order answers last round's prices ---------------------------------
{
  ok(E.demandResponse(null) === 1 && E.demandResponse(undefined) === 1, 'round 1 (no prices yet): no change');
  ok(E.demandResponse(0.6) === 1, 'at the normal 60%: no change');
  ok(Math.abs(E.demandResponse(0.5) - 1.08) < 1e-9, '10 points cheaper: 8% more chips');
  ok(Math.abs(E.demandResponse(0.7) - 0.92) < 1e-9, '10 points dearer: 8% fewer chips');
  ok(E.demandResponse(0.1) === 1.2 && E.demandResponse(1) === 0.8, 'never more than 20% either way');
  ok(E.orderSize(4, 1, null, 0.5) === Math.round(45 * 4 * 1.08), 'the order uses it');
  for (let v = 0; v <= 1.0001; v += 0.05) ok(E.demandResponse(v) >= 0.8 && E.demandResponse(v) <= 1.2, 'bounded at value ' + v.toFixed(2));
}

console.log(`${checks - fails}/${checks} checks passed`);
if (fails) process.exit(1);
