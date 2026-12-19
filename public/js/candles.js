// candles.js
// One chart style for the whole game, the same one the projector uses:
// a candle per period, RED when the value closed higher than it opened,
// BLUE when it closed lower, grey when flat (Korean market colours).
//
//   Candles.chart(canvas, candles, opts)   one chart on a canvas
//   Candles.board(container, items, opts)  one small chart per team, shared scale
//   Candles.deltaBars(values)              tiny up/down bars as an <svg> string
//   Candles.fromSeries(values, opts)       closes -> candles (open = previous close)
(function (global) {
  'use strict';

  const UP = '#d64b4f', DOWN = '#3e80d6', FLAT = '#7f8ba0';
  const GRID = '#1d2838', AXIS = '#6f7b90', GOLD = '#c8a45c';

  function money(n) {
    n = Math.round(n || 0);
    return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US');
  }
  function compact(n) {
    const a = Math.abs(n);
    if (a >= 10000) return (n < 0 ? '-' : '') + '$' + (a / 1000).toFixed(a >= 100000 ? 0 : 1) + 'k';
    return money(n);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function colorOf(c) {
    if (c.flat) return FLAT;
    const d = c.c - c.o;
    return d > 0 ? UP : d < 0 ? DOWN : FLAT;
  }

  // Canvas sizes are cached and kept fresh by a ResizeObserver: reading
  // clientWidth right after the page changed forces a full layout, and with
  // a dozen charts that was most of the projector's time.
  const canvasSizes = new WeakMap();
  const canvasRO =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver((entries) =>
          entries.forEach((e) => {
            const r = e.contentRect;
            canvasSizes.set(e.target, { w: r.width, h: r.height });
          })
        )
      : null;
  function sizeCanvas(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let size = canvasRO ? canvasSizes.get(canvas) : null;
    if (!size) {
      size = { w: canvas.clientWidth, h: canvas.clientHeight };
      if (canvasRO) {
        canvasSizes.set(canvas, size);
        canvasRO.observe(canvas);
      }
    }
    const w = size.w, h = size.h;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }
  function niceTicks(min, max, count) {
    const span = max - min || 1;
    const raw = span / count;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || 10 * mag;
    const ticks = [];
    for (let v = Math.ceil(min / step) * step; v <= max + 1e-6; v += step) ticks.push(v);
    return ticks;
  }

  // Range over a set of candle lists, padded, with a minimum span so a $1
  // nudge doesn't look like a crash.
  function rangeOf(lists, minSpan) {
    let min = Infinity, max = -Infinity, maxVol = 0;
    lists.forEach((cs) =>
      (cs || []).forEach((c) => {
        min = Math.min(min, c.l != null ? c.l : Math.min(c.o, c.c));
        max = Math.max(max, c.h != null ? c.h : Math.max(c.o, c.c));
        if (c.v) maxVol = Math.max(maxVol, c.v);
      })
    );
    if (!isFinite(min)) return { min: 0, max: 1, maxVol: 0 };
    const span = Math.max(max - min, minSpan || 0);
    const mid = (max + min) / 2;
    min = Math.min(min, mid - span / 2);
    max = Math.max(max, mid + span / 2);
    const pad = (max - min) * 0.08;
    return { min: min - pad, max: max + pad, maxVol };
  }

  // closes -> candles; each candle opens at the previous close.
  // opts.first: value the first period opened at (default: its own close)
  function fromSeries(values, opts) {
    opts = opts || {};
    const out = [];
    let prev = opts.first != null ? opts.first : null;
    values.forEach((v, i) => {
      if (v == null || !isFinite(v)) return;
      const o = prev == null ? v : prev;
      out.push({ x: opts.offset != null ? opts.offset + i : i, o, c: v, h: Math.max(o, v), l: Math.min(o, v), v: opts.volumes ? opts.volumes[i] : undefined });
      prev = v;
    });
    return out;
  }

  // candles: [{x (slot index), o, h, l, c, v?, flat?}]
  // opts: { slots, labels[], range, live (slot), fmt, line (colour), axis (bool), small (bool) }
  // Redraw a chart whenever its box changes size (window resize, or a
  // screen that was hidden when the chart was first drawn).
  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) =>
        entries.forEach((e) => {
          const c = e.target;
          if (c._cbArgs && c.clientWidth && c.clientHeight) draw(c, c._cbArgs[0], c._cbArgs[1]);
        })
      )
    : null;
  function chart(canvas, candles, opts) {
    canvas._cbArgs = [candles, opts];
    if (ro && !canvas._cbObserved) {
      ro.observe(canvas);
      canvas._cbObserved = true;
    }
    draw(canvas, candles, opts);
  }
  function draw(canvas, candles, opts) {
    opts = opts || {};
    const { ctx, w, h } = sizeCanvas(canvas);
    ctx.clearRect(0, 0, w, h);
    if (!w || !h) return;
    const small = !!opts.small;
    const fmt = opts.fmt || compact;
    const range = opts.range || rangeOf([candles], opts.minSpan);
    const hasVol = !small && candles.some((c) => c.v);
    const axisW = opts.axis === false ? 0 : small ? 44 : 60;
    const padTop = small ? 6 : 8, labelH = opts.labels ? (small ? 13 : 16) : 2;
    const volH = hasVol ? Math.max(22, h * 0.18) : 0, gap = hasVol ? 6 : 0;
    const priceH = Math.max(10, h - padTop - volH - gap - labelH);
    const left = small ? 4 : 8;
    const plotW = Math.max(10, w - axisW - left - 4);
    const slots = Math.max(1, opts.slots || candles.length || 1);
    const slotW = plotW / slots;
    const bodyW = Math.max(small ? 3 : 5, Math.min(small ? 16 : 30, slotW * 0.56));
    const y = (v) => padTop + (1 - (v - range.min) / (range.max - range.min || 1)) * priceH;
    const xc = (i) => left + slotW * (i + 0.5);

    // grid + axis
    ctx.font = (small ? '500 10px' : '500 11.5px') + ' Archivo, sans-serif';
    ctx.textBaseline = 'middle';
    niceTicks(range.min, range.max, small ? 2 : 4).forEach((v) => {
      const yy = Math.round(y(v)) + 0.5;
      ctx.strokeStyle = GRID;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(left, yy);
      ctx.lineTo(left + plotW, yy);
      ctx.stroke();
      if (axisW) {
        ctx.fillStyle = AXIS;
        ctx.textAlign = 'left';
        ctx.fillText(fmt(v), left + plotW + 6, yy);
      }
    });

    // slot labels + placeholders for periods that haven't happened yet
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    for (let i = 0; i < slots; i++) {
      const has = candles.some((c) => c.x === i);
      if (!has && opts.placeholders !== false) {
        ctx.strokeStyle = '#1f2a3a';
        ctx.setLineDash([3, 4]);
        ctx.strokeRect(xc(i) - bodyW / 2 + 0.5, padTop + priceH * 0.35, bodyW - 1, priceH * 0.3);
        ctx.setLineDash([]);
      }
    }
    if (opts.labels) {
      // thin the labels so they never run into each other on narrow cards;
      // the live slot and (on big charts) the last slot win a tie
      ctx.font = '700 ' + (small ? '10px' : '11.5px') + ' Archivo, sans-serif';
      let widest = 0;
      opts.labels.forEach((l) => l != null && (widest = Math.max(widest, ctx.measureText(String(l)).width)));
      const need = Math.max(1, Math.ceil((widest + 6) / slotW));
      const every = Math.max(opts.labelEvery || (slots > 8 && small ? Math.ceil(slots / 4) : 1), need);
      const cand = [];
      if (opts.live != null) cand.push(opts.live);
      if (!small) cand.push(slots - 1);
      for (let i = 0; i < slots; i += every) cand.push(i);
      const shown = [];
      cand.forEach((i) => {
        if (i >= 0 && i < slots && opts.labels[i] != null && shown.indexOf(i) < 0 && shown.every((a) => Math.abs(a - i) >= need)) shown.push(i);
      });
      shown.forEach((i) => {
        ctx.fillStyle = opts.live === i ? GOLD : AXIS;
        ctx.font = (opts.live === i ? '700 ' : '500 ') + (small ? '10px' : '11.5px') + ' Archivo, sans-serif';
        const tw = ctx.measureText(String(opts.labels[i])).width;
        ctx.fillText(opts.labels[i], Math.max(left + tw / 2, Math.min(left + plotW - tw / 2, xc(i))), h - 3);
      });
    }

    // volume bars
    if (hasVol) {
      const volTop = padTop + priceH + gap;
      candles.forEach((c) => {
        if (!c.v) return;
        const bh = (c.v / (range.maxVol || 1)) * volH;
        const col = colorOf(c);
        ctx.fillStyle = col === UP ? 'rgba(214,75,79,.55)' : col === DOWN ? 'rgba(62,128,214,.55)' : 'rgba(127,139,160,.5)';
        ctx.fillRect(xc(c.x) - bodyW / 2, volTop + volH - bh, bodyW, bh);
      });
      ctx.strokeStyle = GRID;
      ctx.beginPath();
      ctx.moveTo(left, volTop + volH + 0.5);
      ctx.lineTo(left + plotW, volTop + volH + 0.5);
      ctx.stroke();
    }

    // closing line in the series colour (like a moving average)
    if (opts.line && candles.length > 1) {
      ctx.strokeStyle = opts.line;
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      candles.forEach((c, i) => (i ? ctx.lineTo(xc(c.x), y(c.c)) : ctx.moveTo(xc(c.x), y(c.c))));
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // candles
    candles.forEach((c) => {
      const col = colorOf(c);
      const x = xc(c.x);
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = small ? 1 : 1.4;
      const hi = c.h != null ? c.h : Math.max(c.o, c.c), lo = c.l != null ? c.l : Math.min(c.o, c.c);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, y(hi));
      ctx.lineTo(Math.round(x) + 0.5, y(lo));
      ctx.stroke();
      const top = y(Math.max(c.o, c.c)), bot = y(Math.min(c.o, c.c));
      ctx.fillRect(x - bodyW / 2, top, bodyW, Math.max(2, bot - top));
      if (opts.live === c.x && !small) {
        ctx.strokeStyle = GOLD;
        ctx.lineWidth = 1.3;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x - bodyW / 2 - 4, Math.min(y(hi), top) - 4, bodyW + 8, Math.max(y(lo), bot) - Math.min(y(hi), top) + 8);
        ctx.setLineDash([]);
      }
    });

    // last-value tag on the axis
    const last = candles[candles.length - 1];
    if (last && axisW) {
      const col = colorOf(last) === FLAT ? '#3a4960' : colorOf(last);
      const ly = y(last.c);
      const ty = Math.max(padTop + 8, Math.min(padTop + priceH - 8, ly));
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xc(last.x) + bodyW / 2 + 2, Math.round(ly) + 0.5);
      ctx.lineTo(left + plotW, Math.round(ly) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = col;
      const tagH = small ? 16 : 20;
      ctx.fillRect(left + plotW + 2, ty - tagH / 2, axisW - 2, tagH);
      ctx.fillStyle = '#fff';
      ctx.font = (small ? '700 10px' : '700 12px') + ' Archivo, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(fmt(last.c), left + plotW + 6, ty);
    }
  }

  // Columns follow the room there is: a narrow phone gets one card a row.
  function boardCols(container) {
    const n = container._cbN || 1;
    const o = container._cbOpts || {};
    let cols = o.cols || (n <= 2 ? n || 1 : n <= 4 ? 2 : n <= 6 ? 3 : 4);
    const cw = container.clientWidth || 0;
    if (!o.cols && cw) cols = Math.min(cols, Math.max(1, Math.floor(cw / (o.minCard || 190))));
    if (String(cols) !== container.style.getPropertyValue('--cb-cols')) container.style.setProperty('--cb-cols', cols);
  }
  const roBoard = typeof ResizeObserver !== 'undefined' ? new ResizeObserver((entries) => entries.forEach((e) => boardCols(e.target))) : null;

  // Small multiples: one card per series, all on the same scale so they
  // can be compared at a glance. Cards are reused between redraws.
  // items: [{id, name, color, candles, me}]
  // opts:  { slots, labels, live, fmt, minSpan, height, change: 'pct'|'abs' }
  function board(container, items, opts) {
    opts = opts || {};
    const fmt = opts.fmt || compact;
    const range = rangeOf(items.map((i) => i.candles), opts.minSpan);
    const n = items.length;
    container.classList.add('cboard');
    container._cbN = n;
    container._cbOpts = opts;
    boardCols(container);
    if (roBoard && !container._cbObserved) {
      roBoard.observe(container);
      container._cbObserved = true;
    }
    const keep = new Set(items.map((i) => String(i.id)));
    Array.from(container.children).forEach((el) => {
      if (!keep.has(el.dataset.id)) el.remove();
    });
    items.forEach((it, idx) => {
      let card = container.querySelector('.cb-card[data-id="' + CSS.escape(String(it.id)) + '"]');
      if (!card) {
        card = document.createElement('div');
        card.className = 'cb-card';
        card.dataset.id = String(it.id);
        card.innerHTML = '<div class="cb-head"><span class="cb-dot"></span><span class="cb-name"></span><span class="cb-px"></span><span class="cb-ch"></span></div><canvas class="cb-canvas"></canvas>';
        container.appendChild(card);
      }
      if (container.children[idx] !== card) container.insertBefore(card, container.children[idx] || null);
      card.classList.toggle('me', !!it.me);
      card.querySelector('.cb-dot').style.background = it.color || FLAT;
      card.querySelector('.cb-name').textContent = it.name;
      const cs = it.candles || [];
      const last = cs[cs.length - 1];
      const first = cs[0];
      card.querySelector('.cb-px').textContent = last ? fmt(last.c) : '—';
      const ch = card.querySelector('.cb-ch');
      if (last && first && opts.change !== false) {
        const base = opts.changeFrom === 'last' ? last.o : first.o;
        const d = last.c - base;
        const pct = base ? (d / base) * 100 : 0;
        ch.textContent = (d > 0 ? '▲ ' : d < 0 ? '▼ ' : '') + (opts.change === 'abs' ? fmt(Math.abs(d)) : Math.abs(pct).toFixed(1) + '%');
        ch.className = 'cb-ch ' + (d > 0 ? 'up' : d < 0 ? 'down' : '');
      } else {
        ch.textContent = '';
        ch.className = 'cb-ch';
      }
      const canvas = card.querySelector('canvas');
      canvas.style.height = (opts.height || 110) + 'px';
      chart(canvas, cs, { slots: opts.slots, labels: opts.labels, live: opts.live, fmt, range, small: true, line: opts.line ? it.color : null, labelEvery: opts.labelEvery });
    });
  }

  // Tiny up/down bars for a table cell: one bar per change between
  // consecutive values, red up, blue down, grey tick when unchanged.
  function deltaBars(values, w, h) {
    w = w || 60;
    h = h || 22;
    const pts = (values || []).filter((v) => v != null && isFinite(v));
    if (pts.length < 2) return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '"><line x1="0" y1="' + h / 2 + '" x2="' + w + '" y2="' + h / 2 + '" stroke="#26324a" stroke-width="1"/></svg>';
    const deltas = [];
    for (let i = 1; i < pts.length; i++) deltas.push(pts[i] - pts[i - 1]);
    const maxAbs = Math.max.apply(null, deltas.map(Math.abs)) || 1;
    const bw = w / deltas.length;
    const mid = h / 2;
    let out = '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '"><line x1="0" y1="' + mid + '" x2="' + w + '" y2="' + mid + '" stroke="#26324a" stroke-width="1"/>';
    deltas.forEach((d, i) => {
      const x = i * bw + bw * 0.18, bwid = Math.max(2, bw * 0.64);
      if (d === 0) {
        out += '<rect x="' + x.toFixed(1) + '" y="' + (mid - 1) + '" width="' + bwid.toFixed(1) + '" height="2" fill="' + FLAT + '" opacity=".6"/>';
        return;
      }
      const bh = Math.max(2, (Math.abs(d) / maxAbs) * (mid - 1));
      out += '<rect x="' + x.toFixed(1) + '" y="' + (d > 0 ? mid - bh : mid).toFixed(1) + '" width="' + bwid.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="1" fill="' + (d > 0 ? UP : DOWN) + '"/>';
    });
    return out + '</svg>';
  }

  // Live price charts only record a price once it has stayed put for a
  // few seconds, so typing (4 -> 45) and quick -/+ clicks don't draw spikes.
  // A team that locks in is recorded immediately (its price is final).
  //   const s = settler(4000);
  //   s.observe(id, price, { final, ignore }) -> { value, changed, at }
  //   s.get(id) -> last settled value (or null)
  const SETTLE_MS = 2000;
  function settler(holdMs) {
    const hold = holdMs == null ? SETTLE_MS : holdMs;
    let st = {};
    return {
      observe(id, value, opts) {
        opts = opts || {};
        const now = Date.now();
        let s = st[id];
        if (!s) {
          // first sighting: the price carried in from the last round
          if (opts.ignore) return { value: null, changed: false };
          s = st[id] = { settled: value, pending: value, since: now };
          return { value, changed: true, at: now };
        }
        if (!opts.ignore && value !== s.pending) {
          s.pending = value;
          s.since = now;
        }
        if (s.pending !== s.settled && (opts.final || now - s.since >= hold)) {
          s.settled = s.pending;
          return { value: s.settled, changed: true, at: s.since };
        }
        return { value: s.settled, changed: false };
      },
      get(id) {
        return st[id] ? st[id].settled : null;
      },
      // ms until the next waiting price is due to show (null if none)
      nextDue() {
        const now = Date.now();
        let best = null;
        Object.keys(st).forEach((id) => {
          const s = st[id];
          if (s.pending === s.settled) return;
          const d = Math.max(0, s.since + hold - now);
          if (best == null || d < best) best = d;
        });
        return best;
      },
      reset() {
        st = {};
      }
    };
  }

  global.Candles = { chart, board, deltaBars, fromSeries, rangeOf, settler, SETTLE_MS, UP, DOWN, FLAT, money, compact, esc };
})(window);
