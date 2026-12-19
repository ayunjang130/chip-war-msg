// analyst.js
// "MSX Analyst" - the in-game assistant. Runs in the browser: no API key, no
// outside AI service. Every number comes from the game's own engine
// (window.MSXEngine, the same file the server runs), fed with only what this
// player's screen already shows. Short answers; the numbers go in tables.
(function (global) {
  'use strict';
  const E = global.MSXEngine;
  const C = (E && E.CONFIG) || {};

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function money(n) {
    n = Math.round(Number(n) || 0);
    return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US');
  }
  function signed(n) {
    n = Math.round(Number(n) || 0);
    return (n >= 0 ? '+' : '-') + '$' + Math.abs(n).toLocaleString('en-US');
  }
  const pct = (v) => Math.round(v * 100) + '%';
  function table(head, rows, bestIndex) {
    return '<table class="a-table"><thead><tr>' + head.map((h) => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' + rows.map((r, i) => '<tr' + (i === bestIndex ? ' class="best"' : '') + '>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
  }

  // ------------------------------------------------------------------
  // The rules, short (numbers come from the engine's CONFIG)
  // ------------------------------------------------------------------
  const CEIL = C.APPLE_CEILING || [60, 78, 100, 125, 155, 190];
  const KB = {
    goal: '<p>Highest <b>team worth</b> after round ' + (C.ROUNDS || 6) + ' wins.</p>' + table(['Counts', ''], [['Cash', 'all of it (a loan counts against you)'], ['Unsold chips', 'half their making cost, \u221210% a round'], ['Upgrades', 'half of what you paid'], ['Stakes', 'your share of other companies']]),
    phases: table(['Phase', 'What you decide'], [['Briefing', 'read the news; stakes from round 2'], ['Build', 'Tech (works now), factory (ready next round)'], ['Produce', 'how many chips, up to Capacity'], ['Price', 'your price, then lock in (last 20 s sealed)']]) + '<p>Rivals see your Build and Produce choices when the phase ends.</p>',
    team: table(['Who', 'Does'], [['Captain', 'confirms every decision'], ['Investor', 'buys stakes (from round 2)'], ['Everyone', 'proposes; the captain can tap Use']]),
    draft: table(['Card', 'Start with'], [['Cash Reserve', '+' + money(C.STRATEGY_CASH_BONUS)], ['Innovator', 'Tech 1 (top price $' + CEIL[1] + ')'], ['Mass Producer', 'factory Lv 1 + ' + money(C.STRATEGY_SCALE_CASH)]]) + '<p>In thousands of simulated games each card wins about as often.</p>',
    apple: '<p>Apple needs a fixed number of chips this round. It lines up every offer by <b>value for money</b> (your price \u00f7 its top price for that Tech) and buys from the best, all of it, until the order is full. Ties share. Each seller gets its own price.</p>' + table(['Tech', '0', '1', '2', '3', '4', '5'], [['Top price'].concat(CEIL.map((c) => '$' + c))]) + '<p>Over the top price: no sale. Prices also move the next round\u2019s order: a cheap round makes Apple order up to 20% more, a dear one up to 20% fewer.</p>',
    tech: table(['Tech', 'Top price', 'Chip cost', 'Upgrade'], CEIL.map((c, t) => [String(t), '$' + c, '$' + (C.BASE_UNIT_COST + C.TECH_UNIT_COST_STEP * t), t ? money(C.TECH_UPGRADE_COSTS[t - 1]) : '\u2014'])) + '<p>Each level raises the top price far more than the chip cost: better Tech wins a price war.</p>',
    factory: table(['Level', 'Chips/round', 'Upkeep', 'Build'], [0, 1, 2, 3, 4, 5].map((l) => [String(l), String(C.CAPACITY_BASE + C.CAPACITY_PER_LEVEL * l), money(C.UPKEEP[l]) + '/rd', l ? money(C.CAPACITY_UPGRADE_COSTS[l - 1]) : '\u2014'])) + '<p>A new level is ready next round. Tearing one down: fee ' + money(C.DEMOLISH_BASE) + ' + ' + money(C.DEMOLISH_PER_LEVEL) + ' \u00d7 level.</p>',
    unsold: '<p>Unsold chips stay in stock, by the Tech they were made at. They count at half their making cost, \u221210% every round they wait. Your factory ships up to its Capacity a round (old and new chips together).</p>',
    debt: '<p>You can borrow up to <b>half of what you own</b> (cash, chips, half your upgrades).</p>' + table(['Debt', 'Interest a round'], [['up to half your limit', '5%'], ['above that', '10%']]) + '<p>A loan happens only when your captain confirms it: if time runs out first, nothing is borrowed.</p><p>Over the limit: <b>restructuring</b> (no upgrades, loans or stakes; 5% on all debt; half upkeep; your factory can still run on credit). You are out as soon as the debt is back under the limit.</p>',
    sealed: '<p>In the last 20 seconds of Price, rivals\u2019 figures freeze for everyone. Changes made now stay hidden until the results.</p>',
    stakes: '<p>From round 2, the investor can buy new shares in a company <b>worth more than yours</b> (Briefing and Build).</p>' + table(['Rule', ''], [['Price', 'value + 2\u00d7 last profit, +20%'], ['Per round', 'up to ' + money((C.STAKE && C.STAKE.MAX_PER_ROUND) || 2000)], ['Limits', '25% per investor, 49% outsiders'], ['Sell', 'from next round, \u221210% fee'], ['Board seat', '10%+: see their plans']]),
    contrib: '<p>Credit points show who drove the decisions: an idea the team used (3), a captain\u2019s confirmation (1), a stake (3), chat (a little). They don\u2019t change the score.</p>'
  };

  // ------------------------------------------------------------------
  // Calculations (shared engine)
  // ------------------------------------------------------------------
  function meOf(st) {
    return st && st.teams ? st.teams.find((t) => t.teamId === st.myTeamId) : null;
  }
  function roundsLeft(st) {
    return Math.max(1, (st.totalRounds || 6) - (st.round || 1) + 1);
  }
  function expValue(st) {
    return st.marketValue != null ? Math.max(0.3, Math.min(1, st.marketValue)) : 0.7;
  }
  function outcome(st, myOffers) {
    const teams = st.teams.map((t) => ({ teamId: t.teamId, offers: t.teamId === st.myTeamId ? myOffers : t.offers || [] }));
    return E.marketOutcome({ teams, order: st.appleOrder || 0, params: st.params, seed: 'analyst' }).byTeam[st.myTeamId] || { sold: 0, revenue: 0 };
  }
  // Price: for each candidate, what sells and what it earns; unsold chips
  // are counted at their book value (kept for next round).
  function priceScan(st) {
    const me = meOf(st);
    const top = me.priceCeiling;
    const rows = [];
    for (let v = 0.4; v <= 1.0001; v += 0.05) {
      const price = Math.max(1, Math.round(v * top));
      const src = { techLevel: me.techLevel, lots: (me.lots || []).map((l) => Object.assign({}, l)) };
      const offers = E.buildOffers(src, { price, shipCap: me.capacity, params: st.params });
      const n = offers.reduce((s, o) => s + o.units, 0);
      const b = outcome(st, offers);
      const keep = (me.lots || []).reduce((s, l) => s + l.units * (l.salvage || 0), 0) * (n ? (n - b.sold) / n : 1);
      rows.push({ price, value: price / top, sold: b.sold, n, revenue: b.revenue, total: b.revenue + keep });
    }
    rows.sort((a, b) => b.total - a.total);
    return rows;
  }
  // Production: sales for a few amounts, at last round's clearing value, if
  // rivals bring what the board shows.
  function productionScan(st) {
    const me = meOf(st);
    const v = expValue(st);
    const price = Math.max(1, Math.round(v * me.priceCeiling));
    const fair = Math.round((st.appleOrder || 0) / Math.max(1, st.companies || st.teams.length));
    const max = me.maxMake || me.capacity;
    const set = [0, Math.round(fair * 0.6), fair, Math.round(fair * 1.4), max].filter((x, i, a) => x >= 0 && x <= max && a.indexOf(x) === i).sort((a, b) => a - b);
    return {
      price,
      rows: set.map((make) => {
        const src = { techLevel: me.techLevel, lots: (me.lots || []).map((l) => Object.assign({}, l)) };
        if (make) E.addLot(src, me.techLevel, make, {});
        const offers = E.buildOffers(src, { price, shipCap: me.capacity, params: st.params });
        const b = outcome(st, offers);
        const cost = make * me.unitCost;
        const left = offers.reduce((s, o) => s + o.units, 0) - b.sold;
        return { make, sold: b.sold, revenue: b.revenue, cost, left, result: b.revenue - cost + Math.max(0, Math.min(left, make)) * E.calcSalvageValue(me.techLevel) };
      })
    };
  }
  // Upgrades: rough payback over the rounds left (book value counted).
  function upgradeEval(st, kind) {
    const me = meOf(st);
    const m = st.mult || { unit: 1, cap: 1, tech: 1, capCost: 1 };
    const R = roundsLeft(st);
    const v = expValue(st);
    if (kind === 'tech') {
      if (me.techLevel >= 5) return null;
      const t = me.techLevel;
      const cost = E.upgradeCost('tech', t, 1, m.tech);
      const sales = Math.max(20, me.lastSold || Math.round((st.appleOrder || 0) / Math.max(1, st.teams.length)));
      const perChip = v * (E.calcPriceCeiling(t + 1, st.params) - E.calcPriceCeiling(t, st.params)) - C.TECH_UNIT_COST_STEP * m.unit;
      const gain = perChip * sales * R;
      return { cost, rows: [['Extra per chip', signed(perChip)], ['Chips a round', String(sales)], ['Rounds left', String(R)], ['Gain', signed(gain)], ['Cost (half stays as value)', signed(-cost * 0.5)], ['Net', '<b>' + signed(gain - cost * 0.5) + '</b>']], net: gain - cost * 0.5 };
    }
    const next = me.capacityNext;
    if (next >= 5) return null;
    const cost = E.upgradeCost('capacity', next, 1, m.capCost);
    const R2 = Math.max(0, R - 1); // ready next round
    const margin = v * me.priceCeiling - me.unitCost;
    const supply = st.teams.reduce((s, t) => s + (t.capacity || 0), 0);
    const room = Math.max(0, Math.min(1, ((st.appleOrder || 0) * 1.04 - supply + E.calcCapacity(next, m.cap)) / (C.CAPACITY_PER_LEVEL * m.cap)));
    const extraSold = Math.round(C.CAPACITY_PER_LEVEL * m.cap * Math.max(0.2, room));
    const upkeep = E.calcUpkeep(next + 1) - E.calcUpkeep(next);
    const gain = (extraSold * margin - upkeep) * R2;
    return { cost, rows: [['Extra chips sold a round (estimate)', String(extraSold)], ['Margin per chip', money(margin)], ['Extra upkeep', signed(-upkeep) + '/rd'], ['Rounds it works', String(R2)], ['Gain', signed(gain)], ['Cost (half stays as value)', signed(-cost * 0.5)], ['Net', '<b>' + signed(gain - cost * 0.5) + '</b>']], net: gain - cost * 0.5 };
  }

  function mount(opts) {
    const mode = opts.mode || 'player';
    const getState = opts.getState;
    let greetedRound = null;
    let alertedRound = null;
    let chipKey = null;

    const fab = document.createElement('button');
    fab.className = 'analyst-fab';
    fab.type = 'button';
    fab.innerHTML = '<span class="orb">' + Icons.spark + '</span>Analyst<span class="ping"></span>';
    fab.setAttribute('aria-label', 'Open the MSX Analyst');
    const panel = document.createElement('div');
    panel.className = 'analyst-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'MSX Analyst');
    panel.innerHTML =
      '<div class="analyst-head"><span class="orb">' + Icons.spark + '</span><div><div class="t">MSX Analyst</div><div class="s"></div></div><button class="btn btn-ghost btn-sm close" type="button" aria-label="Close">' + Icons.close + '</button></div>' +
      '<div class="analyst-log" aria-live="polite"></div>' +
      '<div class="a-ask"><div class="a-ask-label"></div><div class="a-chips"></div></div>';
    document.body.appendChild(fab);
    document.body.appendChild(panel);
    const log = panel.querySelector('.analyst-log');
    const chips = panel.querySelector('.a-chips');
    const chipLabel = panel.querySelector('.a-ask-label');
    panel.querySelector('.analyst-head .s').textContent = mode === 'host' ? 'Figures from the live match.' : 'Figures from what your team can see.';

    function chipSet(st) {
      if (mode === 'host') {
        if (!st || st.phase === 'lobby') return ['Before the match', [['How a round works', 'kb:phases'], ['How Apple buys', 'kb:apple'], ['Teams and positions', 'kb:team'], ['Pacing tips', 'pacing']]];
        return ['About the match', [['Match status', 'status'], ['Supply vs order', 'supply'], ["This round's news", 'shock'], ['Who is investing?', 'stakeboard'], ['Top contributors', 'contributors'], ['Pacing tips', 'pacing']]];
      }
      const ph = st && st.phase;
      const inv = st && st.investing && st.investing.enabled;
      if (!st || ph === 'lobby') return ['Before the match', [['How do we win?', 'kb:goal'], ['How a round works', 'kb:phases'], ['How Apple buys', 'kb:apple'], ['Strategy cards', 'kb:draft']]];
      if (ph === 'draft') return ['Strategy draft', [['The three cards', 'kb:draft'], ['How do we win?', 'kb:goal'], ['How Apple buys', 'kb:apple']]];
      if (ph === 'round_results') return ['Between rounds', [['Why did we sell that much?', 'why'], ['How Apple buys', 'kb:apple'], ['Unsold chips', 'kb:unsold'], ['Loans', 'kb:debt']]];
      if (ph === 'game_over') return ['After the match', [['How the winner is decided', 'kb:goal'], ['Credit points', 'kb:contrib']]];
      const stage = st.stage;
      if (stage === 'briefing') return ['Briefing', [['Brief me', 'brief'], ['What does the news change?', 'shock'], ['How Apple buys', 'kb:apple']].concat(inv ? [['Stakes', 'kb:stakes']] : [])];
      if (stage === 'invest') return ['Build', [['Tech +1: worth it?', 'tech'], ['Factory +1: worth it?', 'capacity'], ['Tech table', 'kb:tech'], ['Factory table', 'kb:factory'], ['Loans', 'kb:debt']]];
      if (stage === 'produce') return ['Produce', [['How many should we make?', 'production'], ['Unsold chips', 'kb:unsold'], ['Factory table', 'kb:factory']]];
      return ['Price', [['Best price for us', 'price'], ['How Apple buys', 'kb:apple'], ['Sealed board', 'kb:sealed']]];
    }
    function renderChips(st) {
      const set = chipSet(st);
      const key = set[0] + '|' + set[1].map((c) => c[1]).join(',');
      if (key === chipKey) return;
      chipKey = key;
      chipLabel.textContent = 'Questions for now \u00b7 ' + set[0];
      chips.innerHTML = set[1].map((c) => '<button type="button" class="a-chip" data-q="' + c[1] + '">' + esc(c[0]) + '</button>').join('');
    }
    chips.addEventListener('click', (e) => {
      const b = e.target.closest('.a-chip');
      if (b) ask(b.textContent, b.dataset.q);
    });
    renderChips(null);

    function open() {
      const st = getState();
      renderChips(st);
      panel.classList.add('open');
      fab.style.display = 'none';
      fab.classList.remove('has-alert');
      if (!log.childElementCount) say(intro(st));
      else if (st && st.phase === 'round_active' && greetedRound !== st.round && mode === 'player') {
        greetedRound = st.round;
        say(answer('brief', st));
      }
      setTimeout(() => {
        const first = chips.querySelector('.a-chip');
        if (first) first.focus();
      }, 50);
    }
    function close() {
      panel.classList.remove('open');
      fab.style.display = '';
    }
    fab.addEventListener('click', open);
    panel.querySelector('.close').addEventListener('click', close);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && panel.classList.contains('open')) close();
    });
    function add(html, who) {
      const div = document.createElement('div');
      div.className = 'a-msg ' + who;
      div.innerHTML = html;
      log.appendChild(div);
      log.scrollTop = log.scrollHeight;
      return div;
    }
    function say(html) {
      const typing = add('<span class="a-typing"><i></i><i></i><i></i></span>', 'bot');
      setTimeout(() => {
        typing.innerHTML = html;
        log.scrollTop = log.scrollHeight;
      }, 220);
    }
    function ask(text, intent) {
      add(esc(text), 'me');
      say(answer(intent, getState()));
    }
    function intro(st) {
      if (mode === 'host') return '<p>Pick a question. Every figure comes from the game\u2019s own engine.</p>';
      if (st && st.phase === 'round_active') {
        greetedRound = st.round;
        return answer('brief', st);
      }
      return '<p>Pick a question. The list changes with each phase.</p>';
    }
    function needLive(st) {
      return !st || st.phase !== 'round_active' || !meOf(st) || !E;
    }
    function answer(intent, st) {
      try {
        if (intent.startsWith('kb:')) return KB[intent.slice(3)] || '';
        return mode === 'host' ? hostAnswer(intent, st) : playerAnswer(intent, st);
      } catch (err) {
        return '<p>I can\u2019t work that out from the current screen. Try again while a round is running.</p>';
      }
    }

    function playerAnswer(intent, st) {
      const me = meOf(st);
      if (intent === 'brief') {
        if (!me) return KB.goal;
        const ranked = st.teams.slice().sort((a, b) => (b.worth || 0) - (a.worth || 0));
        const rank = ranked.findIndex((t) => t.teamId === me.teamId) + 1;
        return (
          '<p>Round <b>' + st.round + '</b> of ' + (st.totalRounds || 6) + ' \u00b7 you are <b>#' + rank + '</b> of ' + ranked.length + '.</p>' +
          table(['', ''], [
            ['Worth', money(me.worth)],
            ['Cash', money(me.capital) + (me.debt ? ' (loan)' : '')],
            ['Tech \u00b7 factory', 'T' + me.techLevel + ' \u00b7 Lv ' + me.capacityLevel + (me.capacityNext > me.capacityLevel ? ' (\u2192' + me.capacityNext + ')' : '')],
            ['Apple buys', (st.appleOrder || 0) + ' chips (~' + Math.round((st.appleOrder || 0) / Math.max(1, st.teams.length)) + ' each)'],
            ['Your top price', '$' + me.priceCeiling + ' \u00b7 chip costs ' + money(me.unitCost)]
          ]) + (me.restructuring ? '<p class="up">Restructuring: no upgrades, loans or stakes this round.</p>' : '')
        );
      }
      if (intent === 'shock') {
        if (!st || !st.shock) return '<p>No news this round yet.</p>';
        const lines = String(st.shock.impact || '').split(' \u00b7 ').filter((x) => x && !/No numeric/.test(x));
        return '<p><b>' + esc(st.shock.title) + '</b></p>' + (lines.length ? table(['This round only', ''], lines.map((l) => [esc(l.replace(/ [+-]\d+%$/, '')), esc((l.match(/[+-]\d+%$/) || [''])[0])])) : '<p>No numbers change.</p>');
      }
      if (intent === 'tech' || intent === 'capacity') {
        if (needLive(st)) return '<p>Ask me during a round.</p>';
        const r = upgradeEval(st, intent);
        if (!r) return '<p>Already at the top level.</p>';
        const verdict = r.net > 300 ? 'Pays off at today\u2019s prices.' : r.net > -300 ? 'About break-even.' : 'Doesn\u2019t pay off at today\u2019s prices.';
        return '<p>' + (intent === 'tech' ? 'Tech ' + (me.techLevel + 1) : 'Factory Lv ' + (me.capacityNext + 1)) + ': <b>' + money(r.cost) + '</b>. ' + verdict + '</p>' + table(['Estimate', ''], r.rows);
      }
      if (intent === 'production') {
        if (needLive(st)) return '<p>Ask me during a round.</p>';
        const r = productionScan(st);
        let best = 0;
        r.rows.forEach((o, i) => (o.result > r.rows[best].result ? (best = i) : 0));
        return '<p>At $' + r.price + ' (last round\u2019s value) with rivals as the board shows:</p>' + table(['Make', 'Sells', 'Sales', 'Chips cost', 'Result'], r.rows.map((o) => [String(o.make), String(o.sold), money(o.revenue), money(o.cost), signed(o.result)]), best) + '<p class="muted">Result counts unsold new chips at half their cost.</p>';
      }
      if (intent === 'price') {
        if (needLive(st) || st.stage !== 'pricing') return '<p>Ask me in the Price phase.</p>';
        const rows = priceScan(st);
        const top = rows.slice(0, 4);
        return '<p>If rivals keep the board as it is' + (st.sealed ? ' (sealed: last visible figures)' : '') + ':</p>' + table(['Price', 'Value', 'Sells', 'Sales'], top.map((o) => ['$' + o.price, pct(o.value), o.sold + '/' + o.n, money(o.revenue)]), 0) + '<p class="muted">Unsold chips counted at book value. Rivals who haven\u2019t locked can still move.</p>';
      }
      if (intent === 'why') {
        const h = st && st.history && st.history[st.history.length - 1];
        const r = h && h.results.find((x) => x.teamId === st.myTeamId);
        if (!r) return KB.apple;
        const line = h.marginalValue != null ? 'Apple filled its order at <b>' + pct(h.marginalValue) + '</b> of top price.' : '';
        return '<p>' + line + '</p>' + table(['You', ''], [['Price', '$' + r.price + (r.bestValue != null ? ' (' + pct(r.bestValue) + ')' : '')], ['Offered', String(r.offered)], ['Sold', String(r.sold)], ['Place in line', r.rank ? '#' + r.rank : '\u2014']]) + '<p>' + (r.soldOut ? 'Sold out: you could have charged more or made more.' : r.bestValue != null && h.marginalValue != null && r.bestValue > h.marginalValue ? 'Your value was worse than where Apple stopped buying.' : 'You were at the edge of Apple\u2019s order.') + '</p>';
      }
      return '<p>Pick one of the questions below.</p>';
    }

    function hostAnswer(intent, st) {
      const live = st && st.teams && st.teams.length;
      if (intent === 'status') {
        if (!live) return '<p>No teams yet.</p>';
        if (st.phase !== 'round_active') return '<p>Phase: ' + esc(st.phase) + '.</p>';
        const open = st.teams.filter((t) => (st.stage === 'pricing' ? !t.locked : !t.ready));
        const offline = st.teams.filter((t) => !t.connected && !t.isBot);
        let html = '<p>Round ' + st.round + ', ' + esc(st.stage === 'invest' ? 'build' : st.stage) + ', ' + (st.timeLeft != null ? st.timeLeft + 's' : '\u2014') + ' left. ' + (st.teams.length - open.length) + ' of ' + st.teams.length + ' done.</p>';
        if (open.length) html += '<p>Still deciding: ' + open.map((x) => '<b>' + esc(x.teamName) + '</b>').join(', ') + '</p>';
        if (offline.length) html += '<p class="up">Offline: ' + offline.map((x) => esc(x.teamName)).join(', ') + '</p>';
        return html;
      }
      if (intent === 'supply') {
        if (!live) return '<p>No teams yet.</p>';
        const offered = st.teams.reduce((s, t) => s + (t.offered || 0), 0);
        const cap = st.teams.reduce((s, t) => s + (t.capacity || 0), 0);
        return table(['', 'Chips'], [['Apple buys', String(st.appleOrder || 0)], ['On offer now', String(offered)], ['Factories can make', String(cap)]]) + '<p>' + (offered > (st.appleOrder || 0) ? 'More chips than Apple needs: the best value sells first.' : 'Apple needs more than is offered: prices can rise.') + '</p>';
      }
      if (intent === 'shock') {
        if (!st || !st.shock) return '<p>No news this round yet.</p>';
        return '<p><b>' + esc(st.shock.title) + '</b> (' + (st.shock.source === 'ai' ? 'written by AI' : 'template') + ')</p><p>' + esc(st.shock.description) + '</p><p class="mono">' + esc(st.shock.impact || '') + '</p>';
      }
      if (intent === 'stakeboard') {
        if (!live) return '<p>No teams yet.</p>';
        if (!st.investingEnabled) return '<p>Investing is off this match.</p>';
        const rows = st.teams.filter((t) => (t.stakes || []).length).map((t) => [esc(t.teamName), t.stakes.map((s) => esc(s.teamName) + ' ' + s.pct + '%').join(', ')]);
        return rows.length ? table(['Investor', 'Owns'], rows) : '<p>No stakes yet (from round 2, in Briefing and Build).</p>';
      }
      if (intent === 'contributors') {
        if (!live) return '<p>No teams yet.</p>';
        const rows = [];
        st.teams.forEach((t) => {
          if (t.isBot) return;
          const ms = (t.members || []).filter((m) => m.contribution).slice().sort((a, b) => b.contribution.total - a.contribution.total);
          if (!ms.length) return;
          const quiet = ms.length > 1 ? ms[ms.length - 1] : null;
          rows.push([esc(t.teamName), esc(ms[0].memberName) + ' ' + ms[0].contribution.share + '%', quiet && quiet.contribution.share < 15 ? esc(quiet.memberName) + ' ' + quiet.contribution.share + '%' : '\u2014']);
        });
        return rows.length ? table(['Team', 'Top', 'Quiet'], rows) : '<p>No contribution data yet.</p>';
      }
      if (intent === 'pacing') {
        return '<ul><li>Phases have fixed clocks and end early when every company has confirmed.</li><li>A team with nobody online never holds the room up.</li><li>Pause freezes the clock; Skip ends the phase for everyone.</li><li>Results move on after 20 s; Start next round goes sooner.</li></ul>';
      }
      return '<p>Pick one of the questions below.</p>';
    }

    // nudge: pricing nearly over and not locked
    function update(st) {
      renderChips(st);
      if (!st || st.phase !== 'round_active' || mode !== 'player') return;
      const me = meOf(st);
      if (st.stage === 'pricing' && me && !me.locked && st.timeLeft != null && st.timeLeft > 0 && st.timeLeft <= 15 && alertedRound !== st.round) {
        alertedRound = st.round;
        if (!panel.classList.contains('open')) fab.classList.add('has-alert');
      }
    }
    return { open, close, update };
  }

  global.Analyst = { mount };
})(window);
