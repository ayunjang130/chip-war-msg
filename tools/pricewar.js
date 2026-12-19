'use strict';
// Price-war check (run before shipping an economy change):
//   node tools/pricewar.js [games]
// A. one team dumps 15 points under the market every round (or only in
//    round 1) against smart bots, paired with the same game played normally;
// B. every team dumps;  C. normal play.
// Each is run with Apple's demand answering last round's prices (the rule)
// and without it, to show what the rule changes.
const engine = require('../engine');
const sim = require('./sim.js');
const C = engine.CONFIG;
const games = Number(process.argv[2] || 900);
const realOrder = engine.orderSize;
const flatOrder = (n, round, shock) => realOrder(n, round, shock, null);
const realRandom = Math.random;
function seeded(seed) {
  let s = (seed >>> 0) ^ 0x9e3779b9;
  s = Math.imul(s ^ (s >>> 16), 0x85ebca6b);
  s = Math.imul(s ^ (s >>> 13), 0xc2b2ae35);
  s = (s ^ (s >>> 16)) >>> 0 || 1;
  const f = () => ((s ^= s << 13), (s ^= s >>> 17), (s ^= s << 5), (s >>> 0) / 4294967296);
  f();
  f();
  return f;
}
const pct = (x) => Math.round(x * 100);
function play(n, g, personalities) {
  Math.random = seeded(99 + g); // same news in every replay
  const log = sim.playGame(n, 1000 + g, { personalities });
  Math.random = realRandom;
  return log;
}
function finalWorth(log) {
  return log.teams.map((t) => t.worth[C.ROUNDS - 1]);
}
function values(log) {
  return log.rounds.map((r) => (r.avgValue ? r.avgValue : null));
}
function run(curve) {
  engine.orderSize = curve ? realOrder : flatOrder;
  const out = { solo: {}, all: { v: Array(C.ROUNDS).fill(0), k: 0, profit: 0, restr: 0, teams: 0 }, normal: { v: Array(C.ROUNDS).fill(0), k: 0, order: Array(C.ROUNDS).fill(0) } };
  for (const who of ['undercut', 'undercut1']) {
    let wins = 0, base = 0, fair = 0, edge = 0, edgeBase = 0;
    for (let g = 0; g < games; g++) {
      const n = [4, 6, 8][g % 3];
      const r = seeded(4242 + g);
      const pers = Array.from({ length: n }, () => ['tech', 'capacity', 'balanced'][Math.floor(r() * 3)]);
      fair += 1 / n;
      const a = finalWorth(play(n, g, [who].concat(pers.slice(1))));
      const b = finalWorth(play(n, g, pers));
      if (a[0] === Math.max(...a)) wins += 1;
      if (b[0] === Math.max(...b)) base += 1;
      edge += a[0] - a.slice(1).reduce((x, y) => x + y, 0) / (n - 1);
      edgeBase += b[0] - b.slice(1).reduce((x, y) => x + y, 0) / (n - 1);
    }
    out.solo[who] = { winVsFair: +(wins / fair).toFixed(2), sameSeatNormal: +(base / fair).toFixed(2), worthVsRivals: Math.round(edge / games), normalWorthVsRivals: Math.round(edgeBase / games) };
  }
  for (let g = 0; g < Math.round(games / 3); g++) {
    const n = [4, 6, 8][g % 3];
    const log = play(n, g, Array(n).fill('undercut'));
    values(log).forEach((v, i) => v != null && (out.all.v[i] += v));
    out.all.k += 1;
    log.teams.forEach((t) => {
      out.all.profit += t.worth[C.ROUNDS - 1] - C.INITIAL_CAPITAL;
      out.all.restr += t.everRestructured ? 1 : 0;
      out.all.teams += 1;
    });
    const r = seeded(7 + g);
    const nl = play(n, g + 50000, Array.from({ length: n }, () => ['tech', 'capacity', 'balanced'][Math.floor(r() * 3)]));
    values(nl).forEach((v, i) => v != null && (out.normal.v[i] += v));
    nl.rounds.forEach((rr, i) => (out.normal.order[i] += (rr.order || 0) / n));
    out.normal.k += 1;
  }
  engine.orderSize = realOrder;
  return {
    oneDumper: out.solo,
    everyoneDumps: { valueByRound: out.all.v.map((v) => pct(v / out.all.k)), avgWorthChange: Math.round(out.all.profit / out.all.teams), restructured: +(out.all.restr / out.all.teams).toFixed(3) },
    normalPlay: { valueByRound: out.normal.v.map((v) => pct(v / out.normal.k)), orderPerCompany: out.normal.order.map((o) => Math.round(o / out.normal.k)) }
  };
}
const t0 = Date.now();
console.log(JSON.stringify({ games, withDemandCurve: run(true), withoutDemandCurve: run(false) }, null, 1));
console.log('ms', Date.now() - t0);
