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
  const ROUND_STEPS = [
    {
      id: 'news',
      target: '#shock-banner',
      full: {
        en: ['Read this round\'s news', 'Every round starts with one market event. It changes the rules for this round only, for example cheaper chips or Apple caring more about Tech.'],
        ko: ['이번 라운드 뉴스 확인', '매 라운드 시장 이벤트가 하나 터져요. 이번 라운드에만 규칙이 바뀝니다. 예: 칩 생산비 하락, 애플이 Tech를 더 중시.']
      },
      short: { en: ['New round, new news', 'Check what changed this round.'], ko: ['새 라운드 뉴스', '이번 라운드에 뭐가 바뀌었는지 확인하세요.'] }
    },
    {
      id: 'board',
      target: '#panel-board',
      full: {
        en: ['Watch your rivals', 'Every team\'s price and quantity, live as they type. Apple buys from the best score first, so compare your price with theirs.'],
        ko: ['경쟁팀 보기', '모든 팀의 가격과 수량이 입력하는 대로 실시간으로 보여요. 애플은 점수 높은 팀부터 사니까 내 가격을 남들과 비교하세요.']
      },
      short: null
    },
    {
      id: 'invest',
      target: '#ticket-invest',
      optional: true,
      full: {
        en: ['Upgrade (optional)', 'Tech: Apple sees your price as 8% cheaper per level, but each chip costs $2 more to make. Capacity: you can make more, and each chip costs $1 less. You can undo before you lock in.'],
        ko: ['업그레이드 (선택)', 'Tech: 레벨마다 애플이 내 가격을 8% 싸게 봐요. 대신 칩 생산비 +$2. Capacity: 더 많이 만들 수 있고 칩 생산비 −$1. 락인 전까지 취소 가능.']
      },
      short: { en: ['Upgrade? (optional)', 'Buy Tech or Capacity now, or skip.'], ko: ['업그레이드? (선택)', '지금 Tech나 Capacity를 살지 정하세요. 건너뛰어도 돼요.'] }
    },
    {
      id: 'produce',
      target: '#ticket-prod',
      optional: true,
      full: {
        en: ['Decide how many chips to make', 'Your fab already made 50 chips and paid for them. Order extra here if you expect to sell more. Chips you don\'t sell only count $10 each, less than they cost.'],
        ko: ['몇 개 만들지 정하기', '공장이 이미 50개를 만들고 돈을 냈어요. 더 팔 수 있을 것 같으면 여기서 추가 주문하세요. 못 판 칩은 개당 $10로만 쳐줘요 (생산비보다 낮음).']
      },
      short: { en: ['Make more chips? (optional)', 'Order extra if you expect to sell more than you have.'], ko: ['추가 생산? (선택)', '가진 것보다 더 팔 것 같으면 추가 주문하세요.'] }
    },
    {
      id: 'price',
      target: '#field-price',
      full: {
        en: ['Set your price', 'Lower price = higher score, but less money per chip. Keep it above your unit cost (in Production) or every sale loses money. The margin shows right under the box.'],
        ko: ['가격 정하기', '가격이 낮을수록 점수가 높지만 칩당 버는 돈은 줄어요. Production에 있는 단가보다 높게 잡아야 팔수록 손해가 안 나요. 칩당 마진이 칸 아래에 보여요.']
      },
      short: { en: ['Set your price', 'Watch the margin under the box.'], ko: ['가격 정하기', '칸 아래 마진을 확인하세요.'] },
      // teammates who aren't the captain
      crew: {
        en: ['Suggest a price', 'Only your captain sets the price. Type the price you think is right; your box is a draft until you send it.'],
        ko: ['가격 제안하기', '가격은 팀장만 정할 수 있어요. 적당하다고 생각하는 가격을 입력하세요. 보내기 전까지는 초안이에요.']
      },
      crewShort: { en: ['Suggest a price', 'Type the price you\'d pick.'], ko: ['가격 제안', '원하는 가격을 입력하세요.'] }
    },
    {
      id: 'qty',
      target: '#field-qty',
      full: {
        en: ['Set how many to offer', 'How many chips you put up for sale. It can\'t be more than "Can sell". Apple may buy fewer if your score is low.'],
        ko: ['몇 개 팔지 정하기', '애플에게 내놓을 칩 수예요. "Can sell"보다 많을 수 없어요. 점수가 낮으면 애플이 덜 살 수도 있어요.']
      },
      short: { en: ['Set quantity', 'How many chips to offer.'], ko: ['수량 정하기', '내놓을 칩 수를 정하세요.'] },
      crew: {
        en: ['Send your suggestion', 'Type a quantity, then press the Suggest button below. Your captain can apply it with one click.'],
        ko: ['제안 보내기', '수량을 입력하고 아래 Suggest 버튼을 누르세요. 팀장이 한 번에 적용할 수 있어요.']
      },
      crewShort: { en: ['Suggest to your captain', 'Type a quantity and press Suggest.'], ko: ['팀장에게 제안', '수량을 입력하고 Suggest를 누르세요.'] },
      crewTarget: '#ticket-offer'
    },
    {
      id: 'ask',
      target: '.analyst-fab',
      optional: true,
      full: {
        en: ['Stuck? Ask the Analyst', 'Ask anything: best price, whether to buy Tech, why you didn\'t sell. It only sees what your team sees.'],
        ko: ['막히면 Analyst에게', '최적 가격, Tech 살지 말지, 왜 못 팔았는지 등 뭐든 물어보세요. 우리 팀이 볼 수 있는 정보만 봐요.']
      },
      short: null
    },
    {
      id: 'lock',
      target: '#btn-lockin',
      action: true,
      full: {
        en: ['Lock in', 'Makes your numbers final. When every team has locked in, Apple buys. If the timer runs out, whatever is in your boxes is submitted.'],
        ko: ['Lock in 누르기', '숫자를 확정해요. 모든 팀이 락인하면 애플이 구매합니다. 시간이 끝나면 지금 칸에 있는 값 그대로 제출돼요.']
      },
      short: { en: ['Lock in', 'Make it final when you\'re ready.'], ko: ['Lock in', '준비되면 확정하세요.'] }
    },
    {
      id: 'wait',
      target: '#panel-comms',
      locked: true,
      full: {
        en: ['Done for this round', 'Waiting for the other teams. Talk strategy with your team here in the meantime.'],
        ko: ['이번 라운드 끝', '다른 팀을 기다리는 중이에요. 그동안 여기서 팀원과 전략을 이야기하세요.']
      },
      short: null
    }
  ];
  const URGENT = { en: ['Lock in now', 'seconds left. Lock in, or your current numbers are submitted as they are.'], ko: ['지금 Lock in', '초 남았어요. 락인하지 않으면 지금 숫자 그대로 제출돼요.'] };

  const PHASE_STEPS = {
    lobby: [
      {
        id: 'lobby',
        target: '#lobby-roster-card',
        full: {
          en: ['You\'re in', 'Teammates can join with the same room code. The match starts when the host opens Round 1. This guide will show you what to do, one step at a time.'],
          ko: ['입장 완료', '팀원은 같은 방 코드로 들어올 수 있어요. 호스트가 1라운드를 시작하면 게임이 시작되고, 이 가이드가 할 일을 하나씩 알려드려요.']
        }
      }
    ],
    results: [
      {
        id: 'res-table',
        target: '#res-table-panel',
        full: {
          en: ['How Apple bought', 'Apple bought from the top score down. Check your Sold and Profit. Unsold chips stay in stock for next round.'],
          ko: ['애플이 산 결과', '애플은 점수 높은 팀부터 샀어요. 내 판매량(Sold)과 이익(Profit)을 확인하세요. 못 판 칩은 다음 라운드로 넘어가요.']
        },
        short: { en: ['Results', 'Check your Sold and Profit.'], ko: ['결과', '판매량과 이익을 확인하세요.'] }
      },
      {
        id: 'res-summary',
        target: '#res-summary',
        full: {
          en: ['Your score so far', 'Company Value decides the winner after the last round. The next round starts automatically.'],
          ko: ['지금까지 성적', '마지막 라운드가 끝났을 때 Company Value가 가장 높은 팀이 이겨요. 다음 라운드는 자동으로 시작돼요.']
        },
        short: null
      }
    ],
    gameover: [
      {
        id: 'final',
        target: '#final-leaderboard',
        full: {
          en: ['Final standings', 'The highest Company Value wins. "Who carried your team" shows each person\'s contribution.'],
          ko: ['최종 순위', 'Company Value가 가장 높은 팀이 우승이에요. 오른쪽에서 팀원별 기여도를 볼 수 있어요.']
        }
      }
    ]
  };

  function mount(opts) {
    const getState = opts.getState; // () => { phase, round, me, timeLeft }
    const prefs = load();
    const defaultLang = /^ko/i.test(navigator.language || '') ? 'ko' : 'en';
    let lang = prefs.lang || defaultLang;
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
      '<div class="coach-top"><span class="coach-count"></span><span class="coach-dots"></span><button type="button" class="coach-lang"></button></div>' +
      '<div class="coach-title"></div><div class="coach-text"></div>' +
      '<div class="coach-actions"><button type="button" class="coach-skip"></button><span class="coach-gap"></span><button type="button" class="btn btn-sm coach-back"></button><button type="button" class="btn btn-sm btn-primary coach-next"></button></div>';
    document.body.appendChild(ring);
    document.body.appendChild(card);
    const el = (c) => card.querySelector(c);
    const toggleBtn = opts.toggleButton || null;

    el('.coach-next').addEventListener('click', () => go(+1));
    el('.coach-back').addEventListener('click', () => go(-1));
    el('.coach-skip').addEventListener('click', () => setOff(true));
    el('.coach-lang').addEventListener('click', () => {
      lang = lang === 'ko' ? 'en' : 'ko';
      prefs.lang = lang;
      save(prefs);
      render(true);
    });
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

    function stepsFor(phase, round, crew) {
      const list = phase === 'round' ? ROUND_STEPS : PHASE_STEPS[phase] || [];
      const full = round <= 1 || phase === 'lobby' || phase === 'gameover';
      return list
        .filter((s) => full || s.short)
        .map((s) => {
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
      const crew = !!(st.me && st.amILeader === false && (st.me.members || []).length > 1);
      const key = phase + ':' + (phase === 'lobby' ? 0 : round) + (crew ? ':crew' : '');
      if (!current || current.key !== key) {
        const prevKey = current && current.key;
        const steps = stepsFor(phase, round, crew);
        // captaincy changed mid-phase: keep the position
        if (prevKey && prevKey.split(':crew')[0] === key.split(':crew')[0] && progress[key] == null) progress[key] = progress[prevKey];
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
      cancelAnimationFrame(raf);
      raf = 0;
    }

    function render(changed) {
      if (!current || current.idx === 'done') return hide();
      const step = current.steps[current.idx];
      if (!step) return hide();
      const st = getState() || {};
      const target = document.querySelector(step.target);
      const urgent = current.urgent && step.id === 'lock';
      if (urgent) {
        const secs = st.timeLeft != null ? Math.max(0, st.timeLeft) : 30;
        el('.coach-text').textContent = lang === 'ko' ? secs + URGENT.ko[1] : secs + ' ' + URGENT.en[1];
      }
      if (changed || !visible) {
        const [title, text] = urgent ? [URGENT[lang][0], (st.timeLeft != null ? st.timeLeft : 30) + (lang === 'ko' ? URGENT.ko[1] : ' ' + URGENT.en[1])] : step.txt[lang];
        el('.coach-title').textContent = title;
        el('.coach-text').textContent = text;
        const n = current.steps.length;
        el('.coach-count').textContent = n > 1 ? (lang === 'ko' ? n + '단계 중 ' + (current.idx + 1) : 'Step ' + (current.idx + 1) + ' of ' + n) : lang === 'ko' ? '가이드' : 'Guide';
        el('.coach-dots').innerHTML = n > 1 ? current.steps.map((_, i) => '<i class="' + (i < current.idx ? 'done' : i === current.idx ? 'now' : '') + '"></i>').join('') : '';
        el('.coach-lang').textContent = lang === 'ko' ? 'EN' : '한국어';
        el('.coach-lang').setAttribute('aria-label', lang === 'ko' ? 'Show the guide in English' : '가이드를 한국어로 보기');
        el('.coach-skip').textContent = lang === 'ko' ? '가이드 끄기' : 'Turn off guide';
        const back = el('.coach-back');
        back.textContent = lang === 'ko' ? '이전' : 'Back';
        back.style.display = current.idx > 0 && !step.locked ? '' : 'none';
        const next = el('.coach-next');
        const last = current.idx === n - 1;
        if (step.action) {
          next.textContent = lang === 'ko' ? 'Lock in 버튼을 누르세요' : 'Press Lock in';
          next.classList.add('ghosty');
        } else {
          next.classList.remove('ghosty');
          next.textContent = step.optional ? (lang === 'ko' ? '다음 (건너뛰기 가능)' : 'Next (or skip)') : last ? (lang === 'ko' ? '알겠어요' : 'Got it') : lang === 'ko' ? '다음' : 'Next';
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
