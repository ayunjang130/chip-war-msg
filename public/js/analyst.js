// analyst.js
// "MSX Analyst" - the in-game assistant. Runs in the browser: no API key, no
// outside AI service. Every number comes from the game's own engine
// (window.MSXEngine, the same file the server runs), fed with only what this
// player's screen already shows. Players pick preset questions that change
// with the phase of the round; every answer is computed or written here.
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
  function signedMoney(n) {
    n = Math.round(Number(n) || 0);
    return (n >= 0 ? '+' : '-') + '$' + Math.abs(n).toLocaleString('en-US');
  }

  // ------------------------------------------------------------------
  // Knowledge base (rules, in plain English)
  // ------------------------------------------------------------------
  const KB = {
    goal: '<p>The team with the highest <b>team worth</b> after round 6 wins.</p><ul><li>Your company: cash + unsold chips at half their making cost + half of what you paid for upgrades.</li><li>Plus the value of any stakes you hold in other companies.</li><li>Minus the slice outside investors own of yours.</li></ul><p>Debt counts against you, and costs 5% interest a round.</p>',
    phases: '<p>Every round has four phases, each with a fixed clock:</p><ul><li><b>Briefing</b> (30s): read the news; investors may buy stakes.</li><li><b>Invest</b> (40s): Tech or Capacity upgrades. Hidden until the phase ends.</li><li><b>Produce</b> (35s): choose how many extra chips to make on top of the automatic 50. Your fab makes them all when this phase ends. Hidden until then.</li><li><b>Pricing</b> (50s): set your price in the open, then lock in. The last 15 seconds are sealed.</li></ul><p>A phase ends early only when every company has confirmed it.</p>',
    team: '<ul><li><b>Captain</b> (whoever created the team): confirms every decision. If they go offline, the next player online stands in.</li><li><b>Investor</b> (the second player, or whoever the captain names): from round 2, buys stakes in companies ahead. Only when every company has 2+ players.</li><li><b>Everyone</b>: tap options to propose them; they show up in the team chat with a Use button for the captain.</li></ul><p>If time runs out, the captain\u2019s pick counts; with no pick, the most-proposed option.</p>',
    draft: '<ul><li><b>Cash Reserve</b>: +$1,100. Flexible: upgrade later, survive a bad round, or buy stakes.</li><li><b>Innovator</b>: start at Tech 1. Apple values your chips 10% more from round one; each chip costs $2 more.</li><li><b>Mass Producer</b>: start at Capacity 1 + $100. Chips $1 cheaper and 30 more a round at normal cost.</li></ul><p>In thousands of simulated matches each card wins about as often as the others. Pick the one that suits your plan.</p>',
    split: '<p>Apple orders about 70 chips per company (the news can change that), more when prices on the board are low and fewer when they are high.</p><p>It splits the order by <b>deal</b>: your price, made cheaper in Apple\u2019s eyes by Tech (10% of value per level) and by an early lock-in (3%, 2%, 1%). A better deal wins a bigger slice, but nobody takes everything: 10% cheaper wins roughly a third more.</p><p>A company that runs out of chips passes the rest of its slice to the others.</p><p>Apple has a top price, and it depends on the chip: <b>$90 for Tech 0</b>, about 10% more per Tech level ($99, $108, $117, $126, $135 for Tech 5). The news can move it. It is the same deal limit for everyone: the most Apple pays for a chip, valued by its Tech.</p>',
    tech: '<p>Each Tech level makes Apple value the chips you make <b>from now on</b> 10% more (the news can change that), so the same deal is worth a higher price, and Apple\u2019s top price rises with it. Each chip costs $2 more to make.</p><p>Chips already in stock keep the Tech they were made at. Tech pays when you keep selling a lot at a good price.</p>',
    capacity: '<p>At Capacity 0 your fab makes up to <b>60 chips</b> a round at normal cost. Each Capacity level adds <b>30 more</b> at normal cost and makes every chip $1 cheaper. Beyond normal output, overtime chips cost 1.5\u00d7, up to 1.5\u00d7 your normal output.</p><p>Capacity pays when you make and sell many chips: it is the volume plan, Tech is the margin plan.</p>',
    cost: '<p>A chip costs $15 to make, +$2 per Tech level, -$1 per Capacity level (the news can move this). Your fab makes this round\u2019s chips (the automatic 50 plus any extra) when the Produce phase ends, after upgrades, and pays for them then. Past your normal capacity they cost 1.5\u00d7.</p>',
    unsold: '<p>Unsold chips stay in stock for next round, each batch keeping the Tech it was made at. For team worth they count at <b>half</b> of what they cost to make, so making far more than you can sell loses money.</p><p>In Pricing you choose which batches to offer. Your price is for your newest chips; older ones go at the same value for Apple, so for less.</p>',
    batches: '<p>Your chips are kept by batch, by the Tech they were made at (see <b>Your chips</b> on your screen).</p><ul><li>Your price is for chips of your current Tech. An older batch is offered at the same deal for Apple: price \u00d7 its Tech value \u00f7 yours. A Tech 1 chip next to your Tech 3 price of $72 goes for about $66.</li><li>If Apple buys less than you offer, it takes the same share of every batch you offer.</li><li>Use \u2212 and + to keep a batch back for later.</li></ul>',
    debt: '<p>You can spend into debt for upgrades, down to -$3,000 cash. Debt costs 5% interest at the start of each round, and counts against team worth.</p>',
    lockbonus: '<p>The first three companies to lock in get a better deal in Apple\u2019s eyes: 3%, 2% and 1%. Locking early also shows your price to everyone who has not locked yet, so they can react.</p>',
    sealed: '<p>In the last 15 seconds of Pricing the board is sealed: rivals\u2019 figures freeze, and changes made now stay hidden until the results.</p>',
    stakes: '<p>From round 2, a company\u2019s investor can buy new shares in any company worth more than theirs, in the Briefing and Invest phases.</p><ul><li>The cash goes <b>into</b> that company: they can spend it. Your stake\u2019s value counts toward your team worth.</li><li>The price is the company\u2019s value plus twice its last profit, plus 20%: you pay for growth, so a stake pays off only if they keep growing.</li><li><b>Sell</b>: from the round after you buy, you can sell a stake to outside investors for what it is worth now, minus a 10% fee.</li><li><b>Buy back</b>: a company can buy its own shares back from any owner at today\u2019s share price (what a new investor would pay), with its cash.</li><li><b>Board seat</b>: own 10% or more of a company and you see its cash, chips and plans as they make them (not its sealed final price).</li><li>Limits: $100 to $2,000 a round per investor; one investor may own up to 25%; outsiders together up to 49%.</li></ul>',
    contrib: '<p>Credit points: an idea the team went with (3), a captain\u2019s confirmation (1), buying a stake that round (3), and chatting (a little, capped per round). They show who drove the decisions; they don\u2019t change the score.</p>'
  };

  // ------------------------------------------------------------------
  // Calculations (shared engine)
  // ------------------------------------------------------------------
  function meOf(st) {
    return st && st.teams ? st.teams.find((t) => t.teamId === st.myTeamId) : null;
  }
  function boardTeams(st, overrides) {
    return st.teams.map((t) => {
      const sell = t.sellable != null ? t.sellable : t.inventory;
      const o = (overrides && overrides[t.teamId]) || {};
      const inv = o.sellable != null ? o.sellable : sell;
      return {
        teamId: t.teamId,
        teamName: t.teamName,
        price: o.price != null ? o.price : t.price,
        quantity: o.offerAll || o.sellable != null ? inv : Math.min(t.quantity, inv),
        inventory: inv,
        extraProduction: 0,
        techLevel: o.techLevel != null ? o.techLevel : t.techLevel,
        lockBonus: t.lockBonus || 0
      };
    });
  }
  function previewFor(st, overrides) {
    return E.computeLivePreview({ teams: boardTeams(st, overrides), params: st.params, demandPerTeam: st.baseDemandPerTeam });
  }
  function roundsLeft(st) {
    return Math.max(1, (st.totalRounds || 6) - (st.round || 1) + 1);
  }
  function salvage(me) {
    return E.calcSalvageValue(me.techLevel, me.capacityLevel);
  }
  function techFactor(st, t) {
    const tp = st && st.params && st.params.techPremium != null ? st.params.techPremium : 0.1;
    return 1 + tp * (t || 0);
  }
  // The batches on offer now: [{ tech, units, salvage }] (your sell plan)
  function offeredLots(me) {
    const lots = me.lots || [];
    if (!lots.length) return [{ tech: me.techLevel, units: me.sellable != null ? me.sellable : me.inventory, salvage: salvage(me) }];
    return lots.map((l) => ({ tech: l.tech, units: me.sell && me.sell[l.tech] != null ? Math.min(l.units, me.sell[l.tech]) : l.units, salvage: l.salvage })).filter((l) => l.units > 0);
  }
  // The going rate for a standard (Tech 0) chip on the board now.
  function marketDeal(st) {
    const rivals = st.teams.filter((t) => t.teamId !== st.myTeamId && t.price > 0);
    if (!rivals.length) return st.marketPrice > 0 ? st.marketPrice : 50;
    return rivals.reduce((s, t) => s + t.price / techFactor(st, t.techLevel), 0) / rivals.length;
  }

  // Price scan: what each price would bring if rivals stay as shown.
  function priceScan(st) {
    const me = meOf(st);
    const lots = offeredLots(me);
    const sell = lots.reduce((s, l) => s + l.units, 0);
    // older batches go at the same deal, so the average price a chip brings
    // is price x (offered-weighted Tech value / yours)
    const fT = techFactor(st, me.techLevel);
    const avgF = sell ? lots.reduce((s, l) => s + l.units * techFactor(st, l.tech), 0) / sell / fT : 1;
    const sv = sell ? lots.reduce((s, l) => s + l.units * l.salvage, 0) / sell : salvage(me);
    const lo = Math.max(1, Math.ceil(me.unitCost || 1));
    const hi = st.maxPrice || 90;
    const keep = st.round >= (st.totalRounds || 6) ? sv : Math.max(sv, Math.min((me.unitCost || 15) * 0.7, 25));
    const rows = [];
    for (let p = lo; p <= hi; p += 1) {
      const r = previewFor(st, { [me.teamId]: { price: p, sellable: sell, offerAll: true } })[me.teamId];
      if (!r) continue;
      const revenue = Math.round(p * avgF * r.predictedSold);
      const value = revenue + keep * (sell - r.predictedSold);
      rows.push({ p, sold: r.predictedSold, share: r.share, revenue, value });
    }
    rows.sort((a, b) => b.value - a.value);
    return { rows, sell, keep, older: avgF < 0.999 };
  }
  // Production: expected sales for each extra amount, rivals assumed to bring
  // what they had plus last round's extra run.
  function productionScan(st) {
    const me = meOf(st);
    const AUTO = (C && C.MIN_PRODUCTION) || 50;
    // price near the market's going rate for a chip of your Tech
    const price = Math.min(st.maxPrice || 90, Math.round(marketDeal(st) * techFactor(st, me.techLevel)));
    const maxE = me.maxExtraProduction || 0;
    const steps = [];
    for (let x = 0; x <= maxE; x += Math.max(10, Math.round(maxE / 8 / 10) * 10 || 10)) steps.push(x);
    if (steps[steps.length - 1] !== maxE) steps.push(maxE);
    // the run (automatic 50 + extra) is made when Produce ends
    const made = !!me.madeThisRound;
    const normalLeft = Math.max(0, (me.standardCapacity || 0) - (made ? me.producedThisRound || 0 : AUTO));
    const cost = (x) => Math.min(x, normalLeft) * me.unitCost + Math.max(0, x - normalLeft) * me.unitCost * 1.5;
    const sv = salvage(me);
    const base = me.sellable != null ? me.sellable : (me.inventory || 0) + (made ? 0 : AUTO);
    const overrides = {};
    st.teams.forEach((t) => {
      if (t.teamId === me.teamId) return;
      const lastExtra = Math.max(0, (t.lastMade || AUTO) - AUTO);
      const rivalBase = t.sellable != null ? t.sellable : (t.inventory || 0) + AUTO;
      overrides[t.teamId] = { sellable: rivalBase + lastExtra, offerAll: true };
    });
    const out = steps.map((x) => {
      const o = Object.assign({}, overrides, { [me.teamId]: { sellable: base + x, price, offerAll: true } });
      const r = previewFor(st, o)[me.teamId] || { predictedSold: 0 };
      const unsold = base + x - r.predictedSold;
      return { x, sold: r.predictedSold, profit: price * r.predictedSold - cost(x) + unsold * sv - base * sv };
    });
    const best = out.slice().sort((a, b) => b.profit - a.profit)[0];
    return { out, best, price };
  }
  // Upgrade check: gain per round at today's prices, times rounds left,
  // plus the half that stays in worth, against the cost.
  function upgradeEval(st, kind) {
    const me = meOf(st);
    const cost = kind === 'tech' ? me.nextTechCost : me.nextCapacityCost;
    if (cost == null) return { maxed: true };
    const price = me.price || Math.round(st.marketPrice || 50);
    const r0 = previewFor(st, { [me.teamId]: { price, offerAll: true } })[me.teamId] || { predictedSold: 0 };
    const sold = Math.max(r0.predictedSold, Math.round((me.lastSold || 0) * 0.9));
    const made = Math.max(50, me.lastMade || 50);
    let gain;
    let how;
    if (kind === 'tech') {
      const premium = (st.params && st.params.techPremium) || 0.1;
      const t = me.techLevel || 0;
      const cap = E.calcPriceCeiling ? E.calcPriceCeiling(t + 1, st.params || {}) : Infinity;
      const priceLift = Math.max(0, Math.min(price * (1 + premium * (t + 1)) / (1 + premium * t), cap) - price);
      gain = sold * priceLift - made * 2;
      how = 'Apple would pay about <b>' + money(priceLift) + '</b> more a chip for the same slice (' + sold + ' chips), while every chip you make costs $2 more.';
    } else {
      const step = (C && C.PRODUCTION_PER_LEVEL) || 30;
      const overtimeNow = Math.max(0, made - (me.standardCapacity || 60));
      gain = made * 1 + Math.min(overtimeNow, step) * (me.unitCost || 15) * 0.5;
      how = 'Every chip gets $1 cheaper (about ' + made + ' a round), and you can make ' + step + ' more at normal cost' + (overtimeNow ? ': ' + Math.min(overtimeNow, step) + ' of last round\u2019s overtime chips would have been normal cost' : '') + '.';
    }
    const n = roundsLeft(st);
    const total = gain * n + cost * 0.5 - cost - Math.max(0, cost - Math.max(0, me.capital)) * 0.05 * n;
    return { cost, gain, total, n, how, affordable: me.capital - cost >= -(C.CREDIT_LIMIT || 3000) };
  }

  // ------------------------------------------------------------------
  // UI
  // ------------------------------------------------------------------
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
    panel.querySelector('.analyst-head .s').textContent = mode === 'host' ? 'Exact figures from the live match.' : 'Exact figures, using only what your team can see.';

    function chipSet(st) {
      if (mode === 'host') {
        if (!st || st.phase === 'lobby') return ['Before the match', [['How a round works', 'kb:phases'], ['Teams and positions', 'kb:team'], ['Investing between teams', 'kb:stakes'], ['Pacing tips', 'pacing']]];
        return ['About the match', [['Match status', 'status'], ['Supply vs demand', 'supply'], ["This round's news", 'shock'], ['Who is investing?', 'stakeboard'], ['Top contributors', 'contributors'], ['Pacing tips', 'pacing']]];
      }
      const ph = st && st.phase;
      const inv = st && st.investing && st.investing.enabled;
      if (!st || ph === 'lobby') return ['Before the match', [['How do we win?', 'kb:goal'], ['How a round works', 'kb:phases'], ['Captain, investor, everyone', 'kb:team'], ['Strategy cards', 'kb:draft']]];
      if (ph === 'draft') return ['Strategy draft', [['Which card should we pick?', 'kb:draft'], ['How do we win?', 'kb:goal'], ['How a round works', 'kb:phases']]];
      if (ph === 'round_results') return ['Between rounds', [['Brief me', 'brief'], ['Why did we sell that much?', 'why'], ['How Apple splits its order', 'kb:split'], ['What happens to unsold chips?', 'kb:unsold']]];
      if (ph === 'game_over') return ['After the match', [['How the winner is decided', 'kb:goal'], ['Credit points', 'kb:contrib']]];
      const stage = st.stage;
      if (stage === 'briefing') return ['Briefing', [['Brief me', 'brief'], ['What does this news change?', 'shock'], ['Who is ahead?', 'rivals']].concat(inv ? [['How do stakes work?', 'kb:stakes']] : [])];
      if (stage === 'invest') return ['Invest phase', [['Should we buy Tech?', 'tech'], ['Should we buy Capacity?', 'capacity'], ['What does Tech do?', 'kb:tech'], ['Debt and interest', 'kb:debt']].concat(inv ? [['How do stakes work?', 'kb:stakes']] : [])];
      if (stage === 'produce') return ['Produce phase', [['How many should we make?', 'production'], ['What does a chip cost us?', 'kb:cost'], ['What does Capacity do?', 'kb:capacity'], ['What if we don\u2019t sell them?', 'kb:unsold']]];
      return ['Pricing phase', [['Best price for us', 'price'], ['Old and new chips', 'kb:batches'], ['How Apple splits its order', 'kb:split'], ['Early lock-in', 'kb:lockbonus'], ['Sealed board', 'kb:sealed']]];
    }
    function renderChips(st) {
      const set = chipSet(st);
      const key = set[0] + '|' + set[1].map((c) => c[1]).join(',');
      if (key === chipKey) return;
      chipKey = key;
      chipLabel.textContent = 'Questions for now · ' + set[0];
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
      }, 260);
    }
    function ask(text, intent) {
      add(esc(text), 'me');
      say(answer(intent, getState()));
    }
    function intro(st) {
      if (mode === 'host') return '<p>I read the same live data as your dashboard and compute every figure with the game\u2019s own engine. Pick a question below.</p>';
      if (st && st.phase === 'round_active') {
        greetedRound = st.round;
        return answer('brief', st);
      }
      return '<p>I\u2019m the MSX Analyst. Pick a question below: the questions change with each phase, and every number comes from the game\u2019s own engine.</p>';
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
        const lead = ranked[0];
        let html = '<p>Round <b>' + st.round + '</b> of ' + (st.totalRounds || 6) + '. Your team worth is <b>' + money(me.worth) + '</b>, #' + rank + ' of ' + ranked.length + (lead && lead.teamId !== me.teamId ? ' (leader ' + esc(lead.teamName) + ' at ' + money(lead.worth) + ')' : ' - you lead') + '.</p>';
        const stock = (me.lots || []).map((l) => 'T' + l.tech + ' \u00d7' + l.units).join(', ');
        html += '<p>Cash ' + money(me.capital) + (me.capital < 0 ? ' (5% interest a round on the debt)' : '') + ' · chips in stock: ' + (stock || 'none') + (me.run ? ' (+' + me.run.units + ' Tech ' + me.run.tech + ' made when Produce ends)' : '') + ' · Tech ' + me.techLevel + ' · Capacity ' + me.capacityLevel + ' · a chip costs you ' + money(me.unitCost) + ' · Apple pays at most $' + (st.maxPrice || 90) + ' for your chips this round.</p>';
        if (st.shock) html += '<p>News: <b>' + esc(st.shock.title) + '</b>. ' + esc(st.shock.impact || '') + '</p>';
        if (st.investing && st.investing.enabled && st.investing.open && st.stakeMarket) {
          const n = st.stakeMarket.targets.filter((t) => t.ahead).length;
          html += '<p>The stake market is open: ' + n + ' compan' + (n === 1 ? 'y is' : 'ies are') + ' ahead of you.</p>';
        }
        return html;
      }
      if (intent === 'shock') {
        if (!st || !st.shock) return '<p>No news this round yet.</p>';
        const lines = String(st.shock.impact || '').split(' · ').filter((x) => x && !/No numeric/.test(x));
        const meaning = {
          'Capacity output': 'how many chips each Capacity level adds at normal cost',
          'Chip cost': 'what every chip costs to make this round',
          'Tech upgrade cost': 'the price of a Tech upgrade',
          'Capacity upgrade cost': 'the price of a Capacity upgrade',
          "Apple's order": 'how many chips Apple wants',
          'Tech premium': 'how much extra Apple values each Tech level',
          'Price sensitivity': 'how strongly a cheaper deal wins a bigger slice'
        };
        return '<p><b>' + esc(st.shock.title) + '</b>: ' + esc(st.shock.description) + '</p>' + (lines.length ? '<ul>' + lines.map((l) => {
          const k = Object.keys(meaning).find((m) => l.indexOf(m) === 0);
          return '<li><b>' + esc(l) + '</b>' + (k ? ': ' + meaning[k] : '') + '</li>';
        }).join('') + '</ul>' : '<p>No numbers change this round.</p>') + '<p class="muted">This round only.</p>';
      }
      if (intent === 'rivals') {
        if (!st || !st.teams) return KB.goal;
        const rows = st.teams.slice().sort((a, b) => (b.worth || 0) - (a.worth || 0)).map((t) => '<tr' + (t.teamId === st.myTeamId ? ' class="best"' : '') + '><td>' + esc(t.teamName) + '</td><td>' + money(t.worth) + '</td><td>$' + t.price + '</td><td>T' + t.techLevel + ' C' + t.capacityLevel + '</td><td>' + (t.locked ? Icons.lock : '') + '</td></tr>');
        return '<table class="a-table"><thead><tr><th>Company</th><th>Worth</th><th>Price</th><th>Lv</th><th></th></tr></thead><tbody>' + rows.join('') + '</tbody></table>';
      }
      if (intent === 'tech' || intent === 'capacity') {
        if (needLive(st)) return '<p>Ask me during a round.</p>';
        const r = upgradeEval(st, intent);
        const label = intent === 'tech' ? 'Tech' : 'Capacity';
        if (r.maxed) return '<p>' + label + ' is already at the top level.</p>';
        const verdict = !r.affordable ? 'Over your credit limit right now.' : r.total > 150 ? '<b>Worth it</b> at today\u2019s prices.' : r.total > -150 ? '<b>Roughly break-even.</b> Buy it only if you plan to sell a lot.' : '<b>Not worth it</b> at today\u2019s prices.';
        return '<p>' + label + ' \u2192 Lv' + ((intent === 'tech' ? me.techLevel : me.capacityLevel) + 1) + ' costs <b>' + money(r.cost) + '</b>. ' + r.how + '</p>' +
          '<p>About <b>' + signedMoney(r.gain) + '</b> a round \u00d7 ' + r.n + ' round' + (r.n > 1 ? 's' : '') + ' left, plus half the cost that stays in your worth: <b>' + signedMoney(r.total) + '</b> overall.</p><p>' + verdict + '</p>';
      }
      if (intent === 'production') {
        if (needLive(st)) return '<p>Ask me during a round.</p>';
        const r = productionScan(st);
        const rows = r.out.map((o) => '<tr' + (o === r.best ? ' class="best"' : '') + '><td>+' + o.x + '</td><td>' + o.sold + '</td><td>' + signedMoney(o.profit) + '</td></tr>').join('');
        return '<p>If rivals bring about what they brought last round and everyone prices near $' + r.price + ':</p><table class="a-table"><thead><tr><th>Extra</th><th>Sells</th><th>This round</th></tr></thead><tbody>' + rows + '</tbody></table><p>Best guess: <b>+' + r.best.x + '</b> extra chips. Unsold chips keep only half their cost.</p>';
      }
      if (intent === 'price') {
        if (needLive(st) || st.stage !== 'pricing') return '<p>Ask me in the Pricing phase.</p>';
        const r = priceScan(st);
        const top = r.rows.slice(0, 3);
        const fmt = (o) => '<tr><td>$' + o.p + '</td><td>' + o.sold + '/' + r.sell + '</td><td>' + Math.round(o.share * 100) + '%</td><td>' + money(o.revenue) + '</td></tr>';
        return '<p>If rivals keep the prices on the board now' + (st.sealed ? ' (sealed: their last visible figures)' : '') + ':</p><table class="a-table"><thead><tr><th>Price</th><th>Sells</th><th>Slice</th><th>Revenue</th></tr></thead><tbody>' + top.map(fmt).join('') + '</tbody></table>' +
          '<p>Best: <b>$' + top[0].p + '</b>. That counts unsold chips at ' + money(r.keep) + ' each (kept for next round)' + (r.older ? '; revenue includes your older batches at their lower price' : '') + '. Apple pays at most $' + (st.maxPrice || 90) + ' for your Tech ' + me.techLevel + ' chips. Rivals who haven\u2019t locked can still move.</p>';
      }
      if (intent === 'why') {
        const h = st && st.history && st.history[st.history.length - 1];
        const r = h && h.results.find((x) => x.teamId === st.myTeamId);
        if (!r) return KB.split;
        return '<p>Last round you offered <b>' + r.quantityOffered + '</b> at $' + r.price + '. Apple counted it as a deal of <b>$' + r.dealPrice + '</b> (Tech ' + r.techLevel + (r.lockBonus ? ', ' + r.lockBonus + '% early lock' : '') + ') and gave you <b>' + r.share + '%</b> of its order: ' + r.quantitySold + ' chips' + (r.soldOut ? ' - you sold out' : '') + '.</p>' + (r.soldOut ? '<p>Selling out means you could have charged more, or made more chips.</p>' : '<p>A cheaper deal (lower price, more Tech, or an earlier lock-in) wins a bigger slice.</p>');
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
        let html = '<p>Round ' + st.round + ', ' + esc(st.stage) + ', ' + (st.timeLeft != null ? st.timeLeft + 's' : '—') + ' left. ' + (st.teams.length - open.length) + ' of ' + st.teams.length + ' done.</p>';
        if (open.length) html += '<p>Still deciding: ' + open.map((x) => '<b>' + esc(x.teamName) + '</b>').join(', ') + '</p>';
        if (offline.length) html += '<p class="up">Offline: ' + offline.map((x) => esc(x.teamName)).join(', ') + '</p>';
        return html;
      }
      if (intent === 'supply') {
        if (!live) return '<p>No teams yet.</p>';
        const supply = st.teams.reduce((s, t) => s + (t.sellable != null ? t.sellable : t.inventory || 0), 0);
        return '<p>Apple would order about <b>' + Number(st.totalDemand || 0).toLocaleString('en-US') + '</b> chips at today\u2019s prices; companies have <b>' + supply.toLocaleString('en-US') + '</b> to sell.</p><p>' + (supply > (st.totalDemand || 0) ? 'More chips than Apple wants: expect price cuts and unsold stock.' : 'Apple wants more than is offered: prices can rise.') + '</p>';
      }
      if (intent === 'shock') {
        if (!st || !st.shock) return '<p>No news this round yet.</p>';
        return '<p><b>' + esc(st.shock.title) + '</b> (' + (st.shock.source === 'ai' ? 'written by AI' : 'template') + ')</p><p>' + esc(st.shock.description) + '</p><p class="mono">' + esc(st.shock.impact || '') + '</p>';
      }
      if (intent === 'stakeboard') {
        if (!live) return '<p>No teams yet.</p>';
        if (!st.investingEnabled) return '<p>Investing is off this match (a company had a single player at the start).</p>';
        const rows = st.teams.filter((t) => (t.stakes || []).length).map((t) => '<li><b>' + esc(t.teamName) + '</b>: ' + t.stakes.map((s) => esc(s.teamName) + ' ' + s.pct + '%').join(', ') + '</li>');
        return rows.length ? '<ul>' + rows.join('') + '</ul>' : '<p>No stakes bought yet. Investors can buy from round 2, in the Briefing and Invest phases.</p>';
      }
      if (intent === 'contributors') {
        if (!live) return '<p>No teams yet.</p>';
        const rows = [];
        st.teams.forEach((t) => {
          if (t.isBot) return;
          const ms = (t.members || []).filter((m) => m.contribution).slice().sort((a, b) => b.contribution.total - a.contribution.total);
          if (!ms.length) return;
          const quiet = ms.length > 1 ? ms[ms.length - 1] : null;
          rows.push('<li><b>' + esc(t.teamName) + '</b>: ' + esc(ms[0].memberName) + ' ' + ms[0].contribution.share + '%' + (quiet && quiet.contribution.share < 15 ? ' · quiet: ' + esc(quiet.memberName) + ' ' + quiet.contribution.share + '%' : '') + '</li>');
        });
        return rows.length ? '<ul>' + rows.join('') + '</ul>' : '<p>No contribution data yet.</p>';
      }
      if (intent === 'pacing') {
        return '<ul><li>Phases have fixed clocks (30-50s) and end early when every company has confirmed.</li><li>A team with nobody online never holds the room up.</li><li>Pause freezes the clock; Skip phase ends the current phase for everyone.</li><li>Results move on after 20s; press Start next round to go sooner.</li></ul>';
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
