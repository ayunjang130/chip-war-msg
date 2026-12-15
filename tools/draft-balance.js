// Strategy-draft balance check (v11). Same bots as tools/balance.js, but
// every company also starts with a random strategy card:
//   cost = +$CASH starting cash, innovator = Tech Lv1, scale = Capacity Lv1
// (free levels are booked at their normal price, like the game does).
// Usage: N=2000 CASH=1000 node tools/draft-balance.js .
//
// Original header from tools/balance.js:
// Balance simulator used to tune the v3 production-cost numbers.
// Bots best-respond on price each round (profit-maximising against rivals'
// last prices, with noise) and follow a fixed investment style.
//
// Usage (from the project root):
//   N=300 node tools/balance.js . '[{"U0":15,"step":2,"capStep":1,"ot":1.5,"maxMult":1.5,"minRun":50,"R":90,
//     "elastic":{"ref":50,"e":0.8,"min":0.4,"max":1.6},"qa":0.08,"tc":1000,"cc":800,"book":0.5}]'
// That config is what ships.
const path = require('path').resolve(process.argv[2] || '.');
const E = require(path + '/engine.js');

function rnd(a, b) { return a + Math.random() * (b - a); }

const STYLES = {
  price:    { tech: [0, 0, 0, 0, 0, 0], cap: [0, 0, 0, 0, 0, 0] },
  tech:     { tech: [1, 1, 1, 0, 0, 0], cap: [0, 0, 0, 0, 0, 0] },
  techMax:  { tech: [2, 1, 1, 1, 0, 0], cap: [0, 0, 0, 0, 0, 0] },
  capacity: { tech: [0, 0, 0, 0, 0, 0], cap: [1, 1, 1, 0, 0, 0] },
  balanced: { tech: [1, 0, 1, 0, 0, 0], cap: [1, 0, 1, 0, 0, 0] }
};

function makeModel(p) {
  // p: null = old model (free production). Otherwise cost-model params.
  return {
    p,
    unitCost(T, shockMult = 1, C = 0) { return p ? Math.max(1, (p.U0 + p.step * T - (p.capStep || 0) * C)) * shockMult : 0; },
    stdCap(C) { return 100 + 50 * C; },
    // marginal cost of the k-th unit this round (1-based) for production decision
    prodCost(q, T, C) {
      if (!p) return 0;
      const u = this.unitCost(T, 1, C), S = this.stdCap(C);
      return Math.min(q, S) * u + Math.max(0, q - S) * u * p.ot;
    },
    maxProd(C) { return p ? Math.floor(this.stdCap(C) * p.maxMult) : this.stdCap(C); },
    minProd(C) { return p ? p.minRun : this.stdCap(C); }
  };
}

function demandPerTeamFor(M, entries, base) {
  const p = M.p;
  if (!p || !p.elastic) return base;
  const avg = entries.reduce((s, e) => s + e.price, 0) / entries.length;
  const f = Math.max(p.elastic.min, Math.min(p.elastic.max, 1 + p.elastic.e * (p.elastic.ref - avg) / p.elastic.ref));
  return Math.round(base * f);
}
function buy(M, entries, W, base) {
  const d = demandPerTeamFor(M, entries, base);
  const R = M.p && M.p.R;
  // The shipped engine applies the Tech performance bonus inside
  // resolveApplePurchase; only apply it here when testing an engine without it.
  const qa = E.calcEffectivePrice ? 0 : (M.p && M.p.qa) || 0;
  // score on performance-adjusted price, but revenue on the real price
  const adj = entries.map((e) => ({ ...e, realPrice: e.price, price: e.price / (1 + qa * e.techLevel), quantity: R && e.price > R ? 0 : e.quantity }));
  return E.resolveApplePurchase({ teams: adj, weights: W, demandPerTeam: d }).map((r) => ({ ...r, price: r.realPrice, revenue: r.purchased * r.realPrice }));
}
function simulateMatch(M, styles, opts = {}) {
  const nTeams = styles.length, demandPer = 70, W = { price: 0.5, tech: 0.3, capacity: 0.2 };
  const CASH = +process.env.CASH || 1000;
  const teams = styles.map((s, i) => {
    const card = opts.cards[i];
    const t = { id: 't' + i, style: s, card, cap: 5000, inv: 0, T: 0, C: 0, price: 50, lastSold: demandPer, book: 0 };
    if (card === 'cost') t.cap += CASH;
    if (card === 'innovator') { t.T = 1; t.book += M.p.tc; }
    if (card === 'scale') { t.C = 1; t.book += M.p.cc; }
    return t;
  });
  let mp = 0; const mps = [];
  for (let r = 0; r < 6; r++) {
    // investments
    teams.forEach((t) => {
      const st = STYLES[t.style];
      const up = (kind, lvl) => Math.round(((M.p && M.p[kind === 'tech' ? 'tc' : 'cc']) || (kind === 'tech' ? 2000 : 1500)) * Math.pow(1.5, lvl));
      for (let k = 0; k < st.tech[r] && t.T < 5; k++) { const c = up('tech', t.T); t.cap -= c; t.book = (t.book || 0) + c; t.T++; }
      for (let k = 0; k < st.cap[r] && t.C < 5; k++) { const c = up('capacity', t.C); t.cap -= c; t.book = (t.book || 0) + c; t.C++; }
    });
    // production decision: aim to have ~expected sales available
    teams.forEach((t) => {
      const expect = Math.round(t.lastSold * rnd(0.9, 1.25));
      let q = Math.max(M.minProd(t.C), Math.min(M.maxProd(t.C), expect - t.inv));
      if (!M.p) q = M.stdCap(t.C); // old model: everything is free + automatic
      t.cap -= M.prodCost(q, t.T, t.C);
      t.inv += q;
      t.q = q;
    });
    // price: best response vs rivals' last prices
    const cap = M.p && M.p.R ? M.p.R : E.calcMaxPrice(mp);
    const last = teams.map((t) => ({ ...t }));
    teams.forEach((t) => {
      const mc = M.p ? M.unitCost(t.T, 1, t.C) : 10; // floor: unit cost (new) or $10 salvage (old)
      let best = { p: Math.max(mc, 1), prof: -Infinity };
      for (let p = Math.max(1, Math.ceil(mc)); p <= cap; p++) {
        const entries = last.map((o) => ({ teamId: o.id, price: o.id === t.id ? p : o.price, quantity: o.id === t.id ? t.inv : o.inv, techLevel: o.T, capacityLevel: o.C }));
        const res = buy(M, entries, W, demandPer).find((x) => x.teamId === t.id);
        const prof = res.purchased * (p - mc);
        if (prof > best.prof) best = { p, prof };
      }
      t.price = Math.max(1, Math.round(best.p * rnd(0.92, 1.08)));
    });
    const res = buy(M, teams.map((t) => ({ teamId: t.id, price: t.price, quantity: t.inv, techLevel: t.T, capacityLevel: t.C })), W, demandPer);
    res.forEach((r) => { const t = teams.find((x) => x.id === r.teamId); t.inv -= r.purchased; t.cap += r.revenue; t.lastSold = Math.max(20, r.purchased); });
    mp = E.calcMarketPrice(res, mp); mps.push(mp);
  }
  const value = (t) => t.cap + t.inv * 10 + (M.p && M.p.book != null ? (t.book || 0) * M.p.book : t.T * 500 + t.C * 500);
  return { teams: teams.map((t) => ({ style: t.style, card: t.card, value: value(t), T: t.T, C: t.C, inv: t.inv })), mps };
}

function run(params, N = +process.env.N || 2000) {
  const M = makeModel(params);
  const CARDS = ['cost', 'innovator', 'scale'];
  const wins = {}, played = {}, valSum = {}, byStyle = {};
  for (let i = 0; i < N; i++) {
    const styles = Object.keys(STYLES).slice().sort(() => Math.random() - 0.5);
    const cards = styles.map(() => CARDS[Math.floor(Math.random() * 3)]);
    const out = simulateMatch(M, styles, { cards });
    const top = out.teams.slice().sort((a, b) => b.value - a.value)[0];
    wins[top.card] = (wins[top.card] || 0) + 1;
    out.teams.forEach((t) => {
      played[t.card] = (played[t.card] || 0) + 1;
      valSum[t.card] = (valSum[t.card] || 0) + t.value;
      const k = t.style + '|' + t.card;
      byStyle[k] = byStyle[k] || { n: 0, v: 0 };
      byStyle[k].n++; byStyle[k].v += t.value;
    });
  }
  console.log('CASH=' + (process.env.CASH || 1000) + '  N=' + N);
  CARDS.forEach((c) => console.log(c.padEnd(10), 'win share per pick', ((wins[c] || 0) / (played[c] || 1) * 5 * 100 / 5).toFixed(2).padStart(6) + '%  (fair = ' + (100 / 5).toFixed(0) + '%)', '  avg value $' + Math.round(valSum[c] / played[c]).toLocaleString()));
  console.log('avg value by style x card:');
  Object.keys(STYLES).forEach((st) => console.log('  ' + st.padEnd(9) + CARDS.map((c) => c + ' $' + Math.round((byStyle[st + '|' + c] || { v: 0, n: 1 }).v / ((byStyle[st + '|' + c] || { n: 1 }).n)).toLocaleString()).join('   ')));
}
run({ U0: 15, step: 2, capStep: 1, ot: 1.5, maxMult: 1.5, minRun: 50, R: 90, elastic: { ref: 50, e: 0.8, min: 0.4, max: 1.6 }, qa: 0.08, tc: 1000, cc: 800, book: 0.5 });
