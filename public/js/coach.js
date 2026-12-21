// coach.js
// Step-by-step guide for the player screen. It rings the one thing to do
// next (gold outline), with a small card that says what it is and why, and
// moves on as the player acts. It never blocks the screen: every control
// stays clickable while the guide is up, because the round timer is live.
//
//  - The practice round (if the host turned it on), or round 1 without one,
//    walks through every part of the order ticket, with a light spotlight
//    so first-timers know where to look.
//  - Later rounds keep the same order but with one-line cards and no dimming.
//  - "Guide" in the top bar turns it off or back on (remembered per browser).
(function (global) {
  'use strict';

  const STORE = 'msg.coach.v1';
  function load() {
    try {
      return JSON.parse(localStorage.getItem(STORE)) || {};
    } catch (e) {
      return {};
    }
  }
  function save(p) {
    try {
      localStorage.setItem(STORE, JSON.stringify(p));
    } catch (e) {}
  }

  // ------------------------------------------------------------------
  // Steps. `full` = round 1 text, `short` = later rounds (null = skip).
  // ------------------------------------------------------------------
  // Steps. `full` = round 1 copy, `short` = later rounds (null = skip).
  // `crew` = wording for teammates who aren't the captain.
  // Each step belongs to one phase of the round (`stage`); the guide only
  // shows the steps of the phase that is open right now.
  const ROUND_STEPS = [
    { id: 'practice', stage: 'briefing', practiceOnly: true, target: '#practice-strip', full: { en: ['Practice round', 'Nothing here counts. The gold outline shows what to do next.'] }, short: null },
    { id: 'news', stage: 'briefing', target: '#shock-banner', full: { en: ['Market news', 'One event a round. It changes this round only.'] }, short: { en: ['News', 'Read this round\u2019s event.'] } },
    { id: 'market', stage: 'briefing', target: '#pnl-market', full: { en: ['The market', 'Every company. Apple buys the best value for money first, until its order is full.'] }, short: null },
    { id: 'floor', stage: 'briefing', target: '#pnl-fabview', optional: true, full: { en: ['Your factory', 'It grows with every level you build. Chips travel to HQ when it runs.'] }, short: null },
    { id: 'chat', stage: 'briefing', target: '#panel-comms', full: { en: ['Team chat', 'Plan here. Proposals and confirmations show up here too.'] }, short: null },
    { id: 'stakes', stage: 'briefing', investorOnly: true, target: '#pnl-invest', optional: true, full: { en: ['Investors', 'Buy into a company worth more than yours.'] }, short: { en: ['Investors', 'Open until Build ends.'] } },
    { id: 'ready-b', stage: 'briefing', captainOnly: true, target: '#ab-go', ready: true, full: { en: ['Ready', 'Press when your team has read the news.'] }, short: { en: ['Ready', 'Press to move on.'] } },
    { id: 'tech-i', stage: 'invest', target: '#pnl-tech', full: { en: ['Tech', 'Works this round: Apple pays more per chip, each chip costs a little more.'] }, crew: { en: ['Tech', 'Set a plan, then press Propose.'] }, short: { en: ['Tech', 'Upgrade?'] } },
    { id: 'fac-i', stage: 'invest', target: '#pnl-factory', full: { en: ['Factory', 'More chips a round from next round. Upkeep every round.'] }, short: { en: ['Factory', 'Build a level?'] } },
    { id: 'ok-i', stage: 'invest', captainOnly: true, target: '#ab-go', ready: true, full: { en: ['Confirm', 'Makes the build final. A loan always asks first.'] }, short: { en: ['Confirm', 'Make it final.'] } },
    { id: 'make-p', stage: 'produce', target: '#fc-make', full: { en: ['How many chips?', 'Up to your capacity. Unsold chips count at half the normal chip cost.'] }, crew: { en: ['How many chips?', 'Set a number, then press Propose.'] }, short: { en: ['How many?', 'Set the run.'] } },
    { id: 'ok-p', stage: 'produce', captainOnly: true, target: '#ab-go', ready: true, full: { en: ['Confirm', 'Your factory runs when this phase ends.'] }, short: { en: ['Confirm', 'Make it final.'] } },
    { id: 'price-$', stage: 'pricing', target: '#pnl-sell', full: { en: ['Set a price', 'Value = price \u00f7 Apple\u2019s top price. The lower your value, the sooner Apple buys.'] }, crew: { en: ['Set a price', 'Set one, then press Propose.'] }, short: { en: ['Price', 'Watch the forecast.'] } },
    { id: 'lock', stage: 'pricing', captainOnly: true, target: '#ab-go', action: true, ready: true, full: { en: ['Lock in', 'Final for this round. The last 20 seconds are sealed.'] }, short: { en: ['Lock in', 'Make it final.'] } },
    { id: 'ask', stage: 'pricing', target: '.analyst-fab', optional: true, full: { en: ['Analyst', 'Exact numbers for your team, such as the best price now.'] }, short: null }
  ];

  const URGENT = { en: ['Lock in now', 'seconds left. Lock in, or your figures go as they stand.'] };

  const PHASE_STEPS = {
    lobby: [{ id: 'lobby', target: '.team-setup', full: { en: ['Your team', 'The creator is captain and confirms. The second player is the investor. Everyone proposes.'] } }],
    draft: [
      { id: 'cards', target: '#strategy-cards', full: { en: ['Pick a strategy', 'A different head start each. Rivals\u2019 picks stay hidden until everyone has chosen.'] } },
      { id: 'dlock', target: '#btn-draft-lock', captainOnly: true, full: { en: ['Lock it in', 'Only the captain locks the card.'] } }
    ],
    results: [{ id: 'res-line', target: '#pnl-results', full: { en: ['Apple\u2019s line', 'Each bar is one offer. Apple bought from the left until its order was full.'] }, short: { en: ['Results', 'Who sold what.'] } }],
    gameover: [{ id: 'final', target: '#final-leaderboard', notInCup: true, full: { en: ['Final standings', 'Highest team worth wins. Credit shows who drove each decision.'] } }]
  };


  function mount(opts) {
    const getState = opts.getState; // () => { phase, round, me, timeLeft }
    const prefs = load();
    const lang = 'en'; // the game is English-only
    let off = !!prefs.off;
    // progress: key = phase + round -> index of current step, or 'done'
    const progress = {};
    let current = null; // { key, steps, idx }
    let visible = false;
    let raf = 0;
    let lastTargetEl = null;

    const ring = document.createElement('div');
    ring.className = 'coach-ring';
    ring.setAttribute('aria-hidden', 'true');
    const card = document.createElement('div');
    card.className = 'coach-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-live', 'polite');
    card.innerHTML =
      '<div class="coach-top"><span class="coach-count"></span><span class="coach-dots"></span></div>' +
      '<div class="coach-title"></div><div class="coach-text"></div>' +
      '<div class="coach-actions"><button type="button" class="coach-skip"></button><span class="coach-gap"></span><button type="button" class="btn btn-sm coach-back"></button><button type="button" class="btn btn-sm btn-primary coach-next"></button></div>';
    document.body.appendChild(ring);
    document.body.appendChild(card);
    const el = (c) => card.querySelector(c);
    const toggleBtn = opts.toggleButton || null;

    el('.coach-next').addEventListener('click', () => go(+1));
    el('.coach-back').addEventListener('click', () => go(-1));
    el('.coach-skip').addEventListener('click', () => setOff(true));
    if (toggleBtn) toggleBtn.addEventListener('click', () => setOff(!off));
    syncToggle();

    function syncToggle() {
      if (!toggleBtn) return;
      toggleBtn.setAttribute('aria-pressed', off ? 'false' : 'true');
      toggleBtn.classList.toggle('on', !off);
      toggleBtn.title = off ? 'Turn the step-by-step guide on' : 'Turn the step-by-step guide off';
    }
    function setOff(v) {
      off = v;
      prefs.off = v;
      save(prefs);
      syncToggle();
      if (!v && current) {
        // turning it back on restarts this phase from the first step that still applies
        delete progress[current.key];
        current = null;
      }
      tick();
    }

    function screenPhase() {
      const active = document.querySelector('.screen.active');
      const id = active ? active.id : '';
      if (id === 'screen-game') return document.body.dataset.stage === 'results' ? 'results' : 'round';
      if (id === 'screen-lobby') return 'lobby';
      if (id === 'screen-draft') return 'draft';
      if (id === 'screen-results') return 'results';
      if (id === 'screen-gameover') return 'gameover';
      return null;
    }

    // Steps that only the captain can do become a short "your captain does
    // this" note for everyone else (never blocking); investor steps only
    // show to the investor while the stake market is open.
    function stepsFor(phase, round, crew, st) {
      const list = phase === 'round' ? ROUND_STEPS.filter((s) => s.stage === (st && st.stage)) : PHASE_STEPS[phase] || [];
      // the full tour in the practice round, or in round 1 if there was none
      const full = (st && st.practice) || (round <= 1 && !(st && st.practiceDone)) || phase === 'lobby' || phase === 'gameover' || phase === 'draft';
      return list
        .filter((s) => !s.practiceOnly || (st && st.practice))
        .filter((s) => !s.notInCup || !(st && st.cup)) // the tournament banner says it
        .filter((s) => full || s.short)
        .filter((s) => !s.investorOnly || (st && st.amInvestor && st.investing && st.investing.open))
        .map((s) => {
          if (crew && s.captainOnly) return null; // the captain confirms
          const txt = crew && s.crew ? s.crew : full ? s.full : s.short;
          return { ...s, txt };
        })
        .filter(Boolean);
    }
    // "Lock in now" kicks in at 30 s, or at a fifth of the round for short
    // rounds (a 30 s round gets 6 s), so short timers don't skip the guide.
    function urgentAt(st) {
      const total = st && st.stageLength ? st.stageLength : st && st.roundTimerSeconds ? st.roundTimerSeconds : 180;
      return Math.min(30, Math.max(5, Math.round(total * 0.2)));
    }

    function isVisible(node) {
      if (!node) return false;
      const r = node.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const cs = getComputedStyle(node);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity !== 0;
    }

    // Moves to the step the player should be on given the live state:
    // locked -> past the lock step; timer nearly out -> the lock step.
    function reconcile(st) {
      if (!current || current.idx === 'done') return;
      const steps = current.steps;
      const lockIdx = steps.findIndex((x) => x.id === 'lock');
      const waitIdx = steps.findIndex((x) => x.id === 'wait');
      if (current.phase === 'round' && st && st.me && st.stage !== 'pricing') {
        // a confirmed phase needs no more guiding
        if (st.me.ready) current.idx = 'done';
        progress[current.key] = current.idx;
        return;
      }
      if (current.phase === 'round' && st && st.me) {
        if (st.me.locked) {
          if (current.idx <= lockIdx) current.idx = waitIdx >= 0 ? waitIdx : 'done';
        } else if (lockIdx >= 0 && st.timeLeft != null && st.timeLeft > 0 && st.timeLeft <= urgentAt(st) && current.idx < lockIdx) {
          current.urgent = true;
          current.idx = lockIdx;
        }
        if (!st.me.locked && current.idx !== 'done' && steps[current.idx] && steps[current.idx].locked) current.idx = lockIdx; // unlocked again (round reset)
      }
      progress[current.key] = current.idx;
    }

    function go(dir) {
      if (!current || current.idx === 'done') return;
      let i = current.idx + dir;
      const st = getState() || {};
      // "Got it" always moves on (it used to wait on the Lock in step until
      // the team locked, so it looked broken)
      const step = current.steps[current.idx];
      if (dir > 0 && step && step.action && !(st.me && st.me.locked)) flashTarget();
      // never step back past the lock once locked
      if (dir < 0 && st.me && st.me.locked && current.steps[i] && !current.steps[i].locked) return;
      if (i < 0) i = 0;
      if (i >= current.steps.length) i = 'done';
      // skip a post-lock step while not locked
      while (i !== 'done' && current.steps[i] && current.steps[i].locked && !(st.me && st.me.locked)) i = i + 1 >= current.steps.length ? 'done' : i + 1;
      current.idx = i;
      current.urgent = false;
      progress[current.key] = i;
      render(true);
    }

    function flashTarget() {
      ring.classList.remove('flash');
      void ring.offsetWidth;
      ring.classList.add('flash');
    }

    let practiceSeen = false;
    function tick() {
      const phase = screenPhase();
      const st = getState() || {};
      if (st.practice && !practiceSeen) {
        practiceSeen = true; // the practice round is the tutorial: show the guide
        if (off) {
          off = false;
          syncToggle();
        }
      }
      if (off || !phase) return hide();
      const round = st.round || 0;
      const crew = !!(st.me && !st.amCaptain && (st.me.members || []).length > 1);
      const key = phase + ':' + (phase === 'lobby' || phase === 'draft' ? 0 : st.practice ? 'p' : round) + (phase === 'round' ? '.' + (st.stage || '') : '') + (crew ? ':crew' : '') + (st.amInvestor && st.investing && st.investing.open ? ':inv' : '');
      if (!current || current.key !== key) {
        const prevKey = current && current.key;
        const steps = stepsFor(phase, round, crew, st);
        // captaincy changed mid-phase: keep the position
        const base = (k) => k.split(':').slice(0, 2).join(':');
        if (prevKey && base(prevKey) === base(key) && progress[key] == null) progress[key] = progress[prevKey];
        current = { key, phase, steps, idx: progress[key] != null ? progress[key] : 0, urgent: false };
        if (!steps.length) current.idx = 'done';
        reconcile(st);
        render(true);
      } else {
        const before = current.idx;
        reconcile(st);
        render(before !== current.idx);
      }
    }

    function hide() {
      if (!visible) return;
      visible = false;
      ring.classList.remove('show', 'dim');
      card.classList.remove('show');
      // park them at 0,0 so a stale desktop position can't widen the page
      ring.style.left = ring.style.top = card.style.left = card.style.top = '0px';
      ring.style.width = ring.style.height = '0px';
      cancelAnimationFrame(raf);
      raf = 0;
    }

    function render(changed) {
      if (!current || current.idx === 'done') return hide();
      const step = current.steps[current.idx];
      if (!step) return hide();
      const st = getState() || {};
      const target = document.querySelector(step.target);
      const urgent = current.urgent && step.id === 'lock' && !!step.action;
      if (urgent) {
        const secs = st.timeLeft != null ? Math.max(0, st.timeLeft) : 30;
        el('.coach-text').textContent = secs + ' ' + URGENT.en[1];
      }
      if (changed || !visible) {
        const [title, text] = urgent ? [URGENT[lang][0], (st.timeLeft != null ? st.timeLeft : 30) + (' ' + URGENT.en[1])] : step.txt[lang];
        el('.coach-title').textContent = title;
        el('.coach-text').textContent = text;
        const n = current.steps.length;
        el('.coach-count').textContent = n > 1 ? 'Step ' + (current.idx + 1) + ' of ' + n : 'Guide';
        el('.coach-dots').innerHTML = n > 1 ? current.steps.map((_, i) => '<i class="' + (i < current.idx ? 'done' : i === current.idx ? 'now' : '') + '"></i>').join('') : '';
        el('.coach-skip').textContent = 'Turn off guide';
        const back = el('.coach-back');
        back.textContent = 'Back';
        back.style.display = current.idx > 0 && !step.locked ? '' : 'none';
        const next = el('.coach-next');
        const last = current.idx === n - 1;
        if (step.ready) {
          next.classList.remove('ghosty');
          next.textContent = 'Got it';
        } else if (step.action) {
          next.textContent = 'Press Lock in';
          next.classList.add('ghosty');
        } else {
          next.classList.remove('ghosty');
          next.textContent = step.optional ? 'Next (or skip)' : last ? 'Got it' : 'Next';
        }
        card.classList.toggle('urgent', !!urgent);
        ring.classList.toggle('urgent', !!urgent);
        // Spotlight dimming only on the very first walk-through.
        ring.classList.toggle('dim', (current.phase === 'round' && (st.round || 0) <= 1) || current.phase === 'lobby');
        if (target && target !== lastTargetEl && isVisible(target) && changed) {
          const r = target.getBoundingClientRect();
          if (r.top < 70 || r.bottom > window.innerHeight - 20) target.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        }
        lastTargetEl = target;
      }
      if (!visible) {
        visible = true;
        ring.classList.add('show');
        card.classList.add('show');
      }
      if (!raf) raf = requestAnimationFrame(place);
    }

    // Position ring + card on each guide tick (every 300ms) and on scroll or
    // resize. It used to run on every frame, forcing a full layout 60 times
    // a second on every phone for the whole match.
    const placed = {};
    function setPos(node, key, prop, value) {
      const k = key + prop;
      if (placed[k] === value) return;
      placed[k] = value;
      node.style[prop] = value;
    }
    function place() {
      raf = 0;
      if (!visible || !current || current.idx === 'done') return;
      const step = current.steps[current.idx];
      const target = step && document.querySelector(step.target);
      const vw = window.innerWidth, vh = window.innerHeight;
      const narrow = vw < 760;
      const pad = 6;
      let r = null;
      if (target && isVisible(target)) r = target.getBoundingClientRect();
      if (r) {
        setPos(ring, 'r', 'opacity', '');
        setPos(ring, 'r', 'left', Math.round(r.left - pad) + 'px');
        setPos(ring, 'r', 'top', Math.round(r.top - pad) + 'px');
        setPos(ring, 'r', 'width', Math.round(r.width + pad * 2) + 'px');
        setPos(ring, 'r', 'height', Math.round(r.height + pad * 2) + 'px');
      } else {
        setPos(ring, 'r', 'opacity', '0');
      }
      const cw = card.offsetWidth, ch = card.offsetHeight;
      let left, top;
      card.classList.toggle('sheet', narrow);
      if (narrow || !r) {
        left = narrow ? 12 : (vw - cw) / 2;
        // stay above the bars fixed to the bottom of a phone (action button, chat)
        let floor = vh;
        ['#action-box', '#chat-sheet-bar', '.analyst-fab'].forEach((sel) => {
          const b = document.querySelector(sel);
          if (!b || getComputedStyle(b).position !== 'fixed' || !isVisible(b)) return;
          const br = b.getBoundingClientRect();
          if (br.top > vh * 0.5) floor = Math.min(floor, br.top);
        });
        top = narrow ? floor - ch - 10 : vh - ch - 24;
        // on phones, if the sheet would cover the target, put it at the top
        if (narrow && r && r.bottom > top - 8 && r.top > ch + 24) top = 12;
      } else {
        const gap = 14;
        const below = r.bottom + gap, above = r.top - gap - ch;
        const right = r.right + gap, leftSide = r.left - gap - cw;
        if (r.right < vw * 0.3 && right + cw <= vw - 8) {
          // a left-column card (Factory, Tech): beside it, over the drawings, not over the controls
          left = right;
          top = r.top + Math.min(r.height / 2, 120) - ch / 2;
        } else if (below + ch <= vh - 8) {
          top = below;
          left = r.left + r.width / 2 - cw / 2;
        } else if (above >= 8) {
          top = above;
          left = r.left + r.width / 2 - cw / 2;
        } else if (leftSide >= 8) {
          left = leftSide;
          top = r.top + r.height / 2 - ch / 2;
        } else if (right + cw <= vw - 8) {
          left = right;
          top = r.top + r.height / 2 - ch / 2;
        } else {
          left = (vw - cw) / 2;
          top = vh - ch - 16;
        }
        left = Math.max(8, Math.min(vw - cw - 8, left));
        top = Math.max(8, Math.min(vh - ch - 8, top));
      }
      setPos(card, 'c', 'left', Math.round(left) + 'px');
      setPos(card, 'c', 'top', Math.round(top) + 'px');
    }

    const interval = setInterval(tick, 300);
    const replace = () => visible && !raf && (raf = requestAnimationFrame(place));
    window.addEventListener('resize', replace);
    window.addEventListener('scroll', replace, { passive: true, capture: true });

    return {
      update: tick,
      // after practice: round 1 starts its own guide from the top
      practiceOver() {
        Object.keys(progress).forEach((k) => delete progress[k]);
        current = null;
        tick();
      },
      destroy() {
        clearInterval(interval);
        cancelAnimationFrame(raf);
        ring.remove();
        card.remove();
      }
    };
  }

  global.Coach = {
    mount(opts) {
      const api = mount(opts);
      global.Coach.practiceOver = api && api.practiceOver;
      return api;
    }
  };
})(window);
