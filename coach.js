// coach.js
// Step-by-step guide for the player screen. It rings the one thing to do
// next (gold outline), with a small card that says what it is and why, and
// moves on as the player acts. It never blocks the screen: every control
// stays clickable while the guide is up, because the round timer is live.
//
//  - Round 1 walks through every part of the order ticket, with a light
//    spotlight so first-timers know where to look.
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
  const ROUND_STEPS = [
    { id: 'news', target: '#shock-banner', full: { en: ["Market briefing", "Each round opens with one market event. It changes a rule for this round only, such as production cost or how Apple weighs Tech. Review it before setting your figures."] }, short: { en: ["Market briefing", "Review this round's event."] } },
    { id: 'board', target: '#panel-board', full: { en: ["Competitor order book", "Every company's ask price and offer quantity, updated live. Apple buys from the highest Competitive Score down, so benchmark your price against theirs."] }, short: null },
    { id: 'invest', perm: 'invest', target: '#ticket-invest', optional: true, full: { en: ["Capital investment (optional)", "Tech: Apple treats your price as 8% lower per level, but unit cost rises by $2. Capacity: more output at normal cost, and unit cost falls by $1. Purchases can be reversed until you lock in."] }, short: { en: ["Capital investment (optional)", "Buy Tech or Capacity, or skip."] } },
    { id: 'produce', perm: 'production', target: '#ticket-prod', optional: true, full: { en: ["Inventory & production (optional)", "Blue is inventory on hand, including this round's mandatory 50-unit run (already paid for). Use + to schedule additional output (gold). Units past the dashed line are overtime at 1.5x cost. Unsold units are carried at $10 each."] }, short: { en: ["Production (optional)", "Schedule extra output if demand supports it."] } },
    { id: 'qty', target: '#field-qty', full: { en: ["Offer quantity", "Set how many units to offer Apple, or use Offer all. You cannot offer more than you will hold. A low score can leave part of the offer unsold."] }, short: { en: ["Offer quantity", "Usually Offer all."] }, crew: { en: ["Propose an offer quantity", "Only the Sales Lead sets this. Enter the figure you recommend; it stays a draft until you submit it."] }, crewShort: { en: ["Propose a quantity", "Enter the figure you recommend."] } },
    { id: 'price', target: '#field-price', full: { en: ["Unit price", "A lower price raises your score but cuts your margin. The line below shows your unit margin; if it turns red, every unit sold loses money."] }, short: { en: ["Unit price", "Keep the unit margin positive."] }, crew: { en: ["Propose a price and submit", "Enter the price you recommend, then press Propose below. Your Sales Lead can accept it in one click."] }, crewShort: { en: ["Submit your proposal", "Enter a price and press Propose."] }, crewTarget: '#ticket-offer' },
    { id: 'ask', target: '.analyst-fab', optional: true, full: { en: ["Ask the Analyst", "Ask about pricing, upgrades, production or results. It only uses information your team can see."] }, short: null },
    { id: 'lock', perm: 'lock', target: '#btn-lockin', action: true, full: { en: ["Lock in", "Locking in finalises your order. Apple buys once every company has locked in; when time runs out, the figures on screen are submitted."] }, short: { en: ["Lock in", "Finalise your order when ready."] } },
    { id: 'wait', target: '#panel-comms', locked: true, full: { en: ["Order submitted", "Waiting for the other companies. Use the team channel to plan the next round."] }, short: null }
  ];
  const URGENT = { en: ['Lock in now', 'seconds remaining. Lock in, or your current figures will be submitted as they stand.'] };

  const PHASE_STEPS = {
    lobby: [{ id: 'lobby', target: '#lobby-roster-card', full: { en: ["Registered", "Teammates join with the same room code. The match begins when the host opens Round 1; this guide will walk you through each step."] } }],
    results: [
      { id: 'res-table', target: '#res-table-panel', full: { en: ["Settlement", "Apple bought from the highest score down. Review your units sold and profit. Unsold units carry over to the next round."] }, short: { en: ["Settlement", "Review units sold and profit."] } },
      { id: 'res-summary', target: '#res-summary', full: { en: ["Standing", "Company Value after the final round decides the winner. The next round opens automatically."] }, short: null }
    ],
    gameover: [{ id: 'final', target: '#final-leaderboard', full: { en: ["Final standings", "The highest Company Value wins. The contribution panel shows how each member contributed."] } }]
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
      if (id === 'screen-game') return 'round';
      if (id === 'screen-lobby') return 'lobby';
      if (id === 'screen-results') return 'results';
      if (id === 'screen-gameover') return 'gameover';
      return null;
    }

    // A step for something this member's role doesn't cover becomes a
    // "your teammate handles this" note (and never blocks on an action).
    function roleOf(st, perm) {
      const roles = (st && st.me && st.me.roles) || [];
      return roles.find((r) => r.perms.indexOf(perm) >= 0) || null;
    }
    function stepsFor(phase, round, crew, st) {
      const list = phase === 'round' ? ROUND_STEPS : PHASE_STEPS[phase] || [];
      const full = round <= 1 || phase === 'lobby' || phase === 'gameover';
      const team = st && st.me && (st.me.members || []).length > 1;
      return list
        .filter((s) => full || s.short)
        .map((s) => {
          if (team && s.perm && st.perms && !st.perms[s.perm]) {
            const r = roleOf(st, s.perm);
            const who = r ? r.name + (r.holderName && r.holderConnected ? ' (' + r.holderName + ')' : r.actingName ? ' (open, covered by ' + r.actingName + ')' : '') : 'A teammate';
            const title = (full ? s.full : s.short).en[0];
            return { ...s, action: false, optional: true, txt: { en: [title, who + ' handles this. Share your view in the team channel.'] } };
          }
          const useCrew = crew && s.crew;
          const txt = useCrew ? (full ? s.crew : s.crewShort) : full ? s.full : s.short;
          return { ...s, txt, target: useCrew && s.crewTarget ? s.crewTarget : s.target };
        });
    }
    // "Lock in now" kicks in at 30 s, or at a fifth of the round for short
    // rounds (a 30 s round gets 6 s), so short timers don't skip the guide.
    function urgentAt(st) {
      const total = st && st.roundTimerSeconds ? st.roundTimerSeconds : 180;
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
      // the lock step waits for the actual lock; Next on it just nudges.
      const step = current.steps[current.idx];
      if (dir > 0 && step && step.action && !(st.me && st.me.locked)) {
        flashTarget();
        return;
      }
      // never step back past the lock once locked
      if (dir < 0 && st.me && st.me.locked && current.steps[i] && !current.steps[i].locked) return;
      if (i < 0) i = 0;
      if (i >= current.steps.length) i = 'done';
      // skip the post-lock step while not locked
      if (i !== 'done' && current.steps[i].locked && !(st.me && st.me.locked)) i = current.steps.findIndex((x) => x.id === 'lock');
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

    function tick() {
      const phase = screenPhase();
      const st = getState() || {};
      if (off || !phase) return hide();
      const round = st.round || 0;
      const crew = !!(st.me && st.perms && !st.perms.price && (st.me.members || []).length > 1);
      const permSig = st.perms ? ['invest', 'production', 'lock'].map((p) => (st.perms[p] ? 1 : 0)).join('') : '';
      const key = phase + ':' + (phase === 'lobby' ? 0 : round) + (crew ? ':crew' : '') + (permSig ? ':p' + permSig : '');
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
        if (step.action) {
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

    // Position ring + card on every frame while visible (the board reflows
    // constantly as rivals type, and the page may scroll).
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
        ring.style.opacity = '';
        ring.style.left = r.left - pad + 'px';
        ring.style.top = r.top - pad + 'px';
        ring.style.width = r.width + pad * 2 + 'px';
        ring.style.height = r.height + pad * 2 + 'px';
      } else {
        ring.style.opacity = '0';
      }
      const cw = card.offsetWidth, ch = card.offsetHeight;
      let left, top;
      card.classList.toggle('sheet', narrow);
      if (narrow || !r) {
        left = narrow ? 12 : (vw - cw) / 2;
        top = narrow ? vh - ch - 12 : vh - ch - 24;
        // on phones, if the sheet would cover the target, put it at the top
        if (narrow && r && r.bottom > top - 8 && r.top > ch + 24) top = 12;
      } else {
        const gap = 14;
        const below = r.bottom + gap, above = r.top - gap - ch;
        const right = r.right + gap, leftSide = r.left - gap - cw;
        if (below + ch <= vh - 8) {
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
      card.style.left = Math.round(left) + 'px';
      card.style.top = Math.round(top) + 'px';
      raf = requestAnimationFrame(place);
    }

    const interval = setInterval(tick, 300);
    window.addEventListener('resize', () => visible && !raf && (raf = requestAnimationFrame(place)));

    return {
      update: tick,
      destroy() {
        clearInterval(interval);
        cancelAnimationFrame(raf);
        ring.remove();
        card.remove();
      }
    };
  }

  global.Coach = { mount };
})(window);
