// cup/bracket.js
// MSX Cup bracket rules (pure functions, no I/O).
//
// Format
//   - A match is one normal MSX game with up to 8 teams. The top 4 move on.
//   - The top 4 of two matches meet in one match of the next stage (the
//     tree the organizer drew), down to one 8-team Semifinal, whose top 4
//     play the Final. The Final decides places 1-4 (prizes for 1st and 2nd).
//   - Stages: ... Round of 64, Round of 32 (qualifiers), Quarterfinals,
//     Semifinal, Final (main event).
//
// Team counts that don't fill the bracket
//   The bracket is the smallest of 4, 8, 16, 32, 64, 128 ... that holds
//   every team. When fewer teams sign up than that, the empty seats are
//   spread as evenly as possible over the first stage's matches, so every
//   first-stage match has the same number of teams give or take one, and
//   every match still sends 4 up. A first-stage match that ends up with 4
//   teams or fewer has nothing to decide: its teams go through without
//   playing (a bye).
//   Why not hand out byes by lottery: a lottery bye skips a whole match
//   with a 50% chance of going out, so the luck of the draw would decide a
//   lot. Spreading the empty seats keeps everyone's odds nearly equal
//   (e.g. 50 teams: 8 matches of 6 or 7, top 4 of each).
'use strict';

const GAME_SIZE = 8;
const ADVANCE = 4;
const FINAL_SIZE = 4;
const MAX_TEAMS = 256;

function bracketSize(n) {
  let p = FINAL_SIZE;
  while (p < n) p *= 2;
  return p;
}

function stageName(cap) {
  if (cap <= FINAL_SIZE) return 'Final';
  if (cap === 8) return 'Semifinal';
  if (cap === 16) return 'Quarterfinals';
  return 'Round of ' + cap;
}
// Quarterfinals, Semifinal and Final are the main event; earlier stages
// are qualifiers.
function stageGroup(cap) {
  return cap <= 16 ? 'main' : 'qualifiers';
}

// 0 -> A, 25 -> Z, 26 -> AA
function letters(i) {
  let s = '';
  let k = i + 1;
  while (k > 0) {
    const r = (k - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    k = Math.floor((k - 1) / 26);
  }
  return s;
}

// Every stage, first to Final, for n teams.
function planBracket(n) {
  n = Math.floor(Number(n));
  if (!(n >= 2)) throw new Error('A tournament needs at least 2 teams.');
  if (n > MAX_TEAMS) throw new Error('At most ' + MAX_TEAMS + ' teams.');
  const P = bracketSize(n);
  const stages = [];
  for (let cap = P; cap >= FINAL_SIZE; cap /= 2) {
    const isFinal = cap === FINAL_SIZE;
    stages.push({
      index: stages.length,
      cap,
      name: stageName(cap),
      group: stageGroup(cap),
      isFinal,
      games: isFinal ? 1 : cap / GAME_SIZE,
      advance: isFinal ? 0 : ADVANCE
    });
  }
  const first = stages[0];
  const base = Math.floor(n / first.games);
  const extra = n % first.games;
  // larger matches first, so match A is never the small one
  first.sizes = Array.from({ length: first.games }, (_, i) => base + (i < extra ? 1 : 0));
  return { teams: n, bracket: P, stages };
}

// A small seeded generator (mulberry32): the same seed gives the same
// draw, so a draw can be checked afterwards.
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle(list, rand) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
  return a;
}
function seedOf(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// The full draw: every match of every stage. First-stage matches get
// their teams now (in a random order from the seed); later matches list
// the matches that feed them (two, or the one Semifinal for the Final).
function buildDraw(teamIds, seed) {
  const plan = planBracket(teamIds.length);
  const order = shuffle(teamIds, rng(seed));
  const matches = [];
  const stages = plan.stages.map((st) => ({ index: st.index, cap: st.cap, name: st.name, group: st.group, isFinal: st.isFinal, advance: st.advance, matchIds: [] }));
  plan.stages.forEach((st, s) => {
    for (let j = 0; j < st.games; j++) {
      const id = 'm' + s + letters(j);
      const m = {
        id,
        stage: s,
        slot: j,
        label: st.isFinal || st.games === 1 ? st.name : st.name + ' ' + letters(j),
        letter: st.games === 1 ? '' : letters(j),
        advance: st.advance,
        isFinal: st.isFinal,
        teamIds: [],
        feeders: []
      };
      if (s === 0) {
        const start = st.sizes.slice(0, j).reduce((a, b) => a + b, 0);
        m.teamIds = order.slice(start, start + st.sizes[j]);
      } else {
        const prev = plan.stages[s - 1];
        const k = prev.games / st.games;
        for (let q = j * k; q < (j + 1) * k; q++) m.feeders.push('m' + (s - 1) + letters(q));
      }
      matches.push(m);
      stages[s].matchIds.push(id);
    }
  });
  return { seed, plan: { teams: plan.teams, bracket: plan.bracket, firstSizes: plan.stages[0].sizes }, stages, matches };
}

// A match whose teams all go through without playing.
function isBye(match, teamCount) {
  return !match.isFinal && teamCount <= match.advance;
}

// Places in a finished match, from the game's final leaderboard. Bots
// don't take places. Ties (same team worth to the dollar) go to the
// company with more of its own value, then more revenue, then a coin
// flip seeded by the match, so the order is fixed and can be rechecked.
function rankMatch(leaderboard, teamIds, matchId, excluded) {
  const want = new Set(teamIds);
  const skip = new Set(excluded || []);
  // each team's coin depends only on the match and the team, not on order
  const flips = {};
  teamIds.forEach((id) => (flips[id] = rng(seedOf(String(matchId) + '|' + id))()));
  const rows = (leaderboard || []).filter((r) => r && !r.isBot && want.has(r.teamId));
  const seen = new Set(rows.map((r) => r.teamId));
  // a team missing from the leaderboard (should not happen) goes last
  teamIds.forEach((id) => {
    if (!seen.has(id)) rows.push({ teamId: id, worth: -Infinity, ownValue: -Infinity, totals: { revenue: -Infinity }, missing: true });
  });
  rows.sort((a, b) => {
    const ax = skip.has(a.teamId) ? 1 : 0;
    const bx = skip.has(b.teamId) ? 1 : 0;
    if (ax !== bx) return ax - bx; // disqualified teams last
    if (b.worth !== a.worth) return b.worth - a.worth;
    if ((b.ownValue || 0) !== (a.ownValue || 0)) return (b.ownValue || 0) - (a.ownValue || 0);
    const ra = (a.totals && a.totals.revenue) || 0;
    const rb = (b.totals && b.totals.revenue) || 0;
    if (rb !== ra) return rb - ra;
    return flips[a.teamId] - flips[b.teamId];
  });
  return rows.map((r, i) => ({
    teamId: r.teamId,
    place: i + 1,
    worth: Number.isFinite(r.worth) ? Math.round(r.worth) : null,
    disqualified: skip.has(r.teamId) || undefined
  }));
}

// Which teams move on from a ranked match.
function advancersOf(match, places) {
  if (match.isFinal) return [];
  return places.filter((p) => !p.disqualified).slice(0, match.advance).map((p) => p.teamId);
}

module.exports = { GAME_SIZE, ADVANCE, FINAL_SIZE, MAX_TEAMS, bracketSize, stageName, stageGroup, letters, planBracket, buildDraw, isBye, rankMatch, advancersOf, rng, shuffle, seedOf };
