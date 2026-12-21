// public/js/fab.js
// MSX v17 blueprint art: the chip (Tech 0-5) and the factory (level 0-5),
// drawn as isometric line work, plus the moments that bring them to life:
//   - the factory run: robot arms move, chips travel the conveyor to HQ as
//     small pulses of light;
//   - a Tech upgrade: a scanline sweeps down and the new chip materializes
//     out of its wireframe;
//   - an upgrade completed: a full-screen exploded view, which then settles
//     into its place on the dashboard.
// Everything is generated here (no image files), monochrome on purpose.
(function (root) {
  'use strict';
  const C30 = Math.cos(Math.PI / 6);
  const S30 = 0.5;
  const reduced = () => !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // ---- a tiny isometric SVG builder -------------------------------------------
  // The projection: classic isometric for the chip; the factory uses a
  // flatter axonometric so a long row of halls reads across a wide panel.
  let PX = [C30, S30];
  let PY = [C30, S30];
  function proj(ax, ay, ys) {
    const r = Math.PI / 180;
    PX = [Math.cos(ax * r), Math.sin(ax * r)];
    PY = [Math.cos(ay * r) * (ys || 1), Math.sin(ay * r) * (ys || 1)];
  }
  function P(x, y, z) {
    return [x * PX[0] - y * PY[0], x * PX[1] + y * PY[1] - (z || 0)];
  }
  function f1(n) {
    return Math.round(n * 10) / 10;
  }
  class Iso {
    constructor() {
      this.out = [];
      this.x0 = Infinity;
      this.y0 = Infinity;
      this.x1 = -Infinity;
      this.y1 = -Infinity;
    }
    track(p) {
      if (p[0] < this.x0) this.x0 = p[0];
      if (p[0] > this.x1) this.x1 = p[0];
      if (p[1] < this.y0) this.y0 = p[1];
      if (p[1] > this.y1) this.y1 = p[1];
      return p;
    }
    raw(s) {
      this.out.push(s);
      return this;
    }
    open(attrs) {
      return this.raw('<g' + (attrs ? ' ' + attrs : '') + '>');
    }
    close() {
      return this.raw('</g>');
    }
    poly(list, cls) {
      const p = list.map((q) => this.track(P(q[0], q[1], q[2])));
      return this.raw('<polygon class="' + cls + '" points="' + p.map((q) => f1(q[0]) + ',' + f1(q[1])).join(' ') + '"/>');
    }
    path(list, cls, attrs) {
      const p = list.map((q) => this.track(P(q[0], q[1], q[2])));
      return this.raw('<path class="' + cls + '" d="M' + p.map((q) => f1(q[0]) + ' ' + f1(q[1])).join('L') + '"' + (attrs ? ' ' + attrs : '') + '/>');
    }
    // a flat rectangle on the plane z (x..x+w, y..y+d)
    rect(x, y, z, w, d, cls) {
      return this.poly([[x, y, z], [x + w, y, z], [x + w, y + d, z], [x, y + d, z]], cls);
    }
    // a box: the two faces toward the viewer, then the top
    box(x, y, z, w, d, h, cls) {
      const t = z + h;
      this.open('class="' + cls + '"');
      this.poly([[x, y + d, t], [x + w, y + d, t], [x + w, y + d, z], [x, y + d, z]], 'fl');
      this.poly([[x + w, y, t], [x + w, y + d, t], [x + w, y + d, z], [x + w, y, z]], 'fr');
      this.poly([[x, y, t], [x + w, y, t], [x + w, y + d, t], [x, y + d, t]], 'ft');
      return this.close();
    }
    // the hidden back edges of a box, faint and dashed (blueprint style)
    ghost(x, y, z, w, d, h) {
      return this.path([[x, y, z], [x + w, y, z]], 'gh').path([[x, y, z], [x, y + d, z]], 'gh').path([[x, y, z], [x, y, z + h]], 'gh');
    }
    text(x, y, z, s, cls, anchor) {
      const p = this.track(P(x, y, z));
      return this.raw('<text class="' + cls + '" x="' + f1(p[0]) + '" y="' + f1(p[1]) + '"' + (anchor ? ' text-anchor="' + anchor + '"' : '') + '>' + s + '</text>');
    }
    // text placed in screen space (for callouts), still counted in the bounds
    stext(sx, sy, s, cls, anchor) {
      this.track([sx, sy - 8]);
      this.track([sx + (anchor === 'end' ? -60 : 60), sy + 3]);
      return this.raw('<text class="' + cls + '" x="' + f1(sx) + '" y="' + f1(sy) + '"' + (anchor ? ' text-anchor="' + anchor + '"' : '') + '>' + s + '</text>');
    }
    sline(a, b, cls) {
      this.track(a);
      this.track(b);
      return this.raw('<line class="' + cls + '" x1="' + f1(a[0]) + '" y1="' + f1(a[1]) + '" x2="' + f1(b[0]) + '" y2="' + f1(b[1]) + '"/>');
    }
    svg(cls, pad, extra, parts) {
      const p = pad == null ? 10 : pad;
      const x = f1(this.x0 - p);
      const y = f1(this.y0 - p);
      const w = f1(this.x1 - this.x0 + 2 * p);
      const h = f1(this.y1 - this.y0 + 2 * p);
      return '<svg class="' + cls + '"' + (parts ? ' data-parts="' + parts + '"' : '') + ' viewBox="' + x + ' ' + y + ' ' + w + ' ' + h + '" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' + (extra || '') + this.out.join('') + '</svg>';
    }
  }
  // a small deterministic random sequence (same drawing every time)
  function seq(seed) {
    let s = seed >>> 0 || 1;
    return () => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return (s >>> 0) / 4294967296;
    };
  }

  // ---- the chip --------------------------------------------------------------------
  // Each Tech level is a real step in the drawing: a finer node, more cores,
  // cache, then a neural engine and stacked memory beside the die.
  // Every level changes the silhouette, not just the count: a frame
  // (Tech 2), a neural engine (Tech 3), memory stacks (Tech 4) and two
  // chiplets on an interposer (Tech 5).
  const CHIP = [
    { node: '28 nm', die: 34, grid: [1, 1], pads: 5, traces: 6, cache: 0, npu: 0, hbm: 0, caps: 0, frame: 0, chiplets: 1 },
    { node: '16 nm', die: 42, grid: [2, 1], pads: 8, traces: 12, cache: 1, npu: 0, hbm: 0, caps: 4, frame: 0, chiplets: 1 },
    { node: '10 nm', die: 48, grid: [2, 2], pads: 10, traces: 16, cache: 1, npu: 0, hbm: 0, caps: 8, frame: 1, chiplets: 1 },
    { node: '7 nm', die: 52, grid: [4, 2], pads: 12, traces: 20, cache: 2, npu: 1, hbm: 0, caps: 8, frame: 1, chiplets: 1 },
    { node: '5 nm', die: 50, grid: [4, 4], pads: 14, traces: 24, cache: 2, npu: 1, hbm: 2, caps: 10, frame: 2, chiplets: 1 },
    { node: '3 nm', die: 60, grid: [6, 4], pads: 16, traces: 30, cache: 3, npu: 2, hbm: 4, caps: 12, frame: 2, chiplets: 2 }
  ];
  function chipSpec(tech) {
    return CHIP[Math.max(0, Math.min(5, tech | 0))];
  }
  function coreCount(tech) {
    const g = chipSpec(tech).grid;
    return g[0] * g[1];
  }

  // opts: { explode: px between layers (0 = assembled), callouts: bool, wire: bool }
  function chip(tech, opts) {
    const o = opts || {};
    proj(30, 30, 1);
    const t = Math.max(0, Math.min(5, tech | 0));
    const spec = CHIP[t];
    const ex = o.explode || 0;
    const S = 100; // substrate
    const H = 5;
    const D = spec.die;
    const d0 = (S - D) / 2;
    const g = new Iso();
    const r = seq(97 + t * 31);
    let pi = 0; // assembly order
    const part = (cls) => g.open('class="pt' + (cls ? ' ' + cls : '') + '" style="--i:' + pi++ + '"');

    // layer 1: substrate, pads, traces
    g.open('class="lay lay-sub"');
    g.ghost(0, 0, 0, S, S, H);
    part('pt-sub');
    g.box(0, 0, 0, S, S, H, 'sub');
    g.close();
    part();
    const pads = spec.pads;
    const padAt = (side, k) => {
      const pos = 8 + ((S - 16) * (k + 0.5)) / pads;
      if (side === 0) return [pos, 3];
      if (side === 1) return [S - 3, pos];
      if (side === 2) return [pos, S - 3];
      return [3, pos];
    };
    for (let side = 0; side < 4; side++) {
      for (let k = 0; k < pads; k++) {
        const p = padAt(side, k);
        g.rect(p[0] - 1.1, p[1] - 1.1, H, 2.2, 2.2, 'pad');
      }
    }
    g.close();
    part();
    // traces: from the die edge out to a pad, with a 45-degree jog
    for (let k = 0; k < spec.traces; k++) {
      const side = k % 4;
      const pad = padAt(side, Math.floor(r() * pads));
      const along = d0 + 4 + r() * (D - 8);
      let a;
      let b;
      let c;
      if (side === 0) {
        a = [along, d0];
        b = [along, d0 - 6 - r() * 6];
        c = [pad[0], b[1] - Math.abs(pad[0] - along) * 0.2];
      } else if (side === 1) {
        a = [d0 + D, along];
        b = [d0 + D + 6 + r() * 6, along];
        c = [b[0] + Math.abs(pad[1] - along) * 0.2, pad[1]];
      } else if (side === 2) {
        a = [along, d0 + D];
        b = [along, d0 + D + 6 + r() * 6];
        c = [pad[0], b[1] + Math.abs(pad[0] - along) * 0.2];
      } else {
        a = [d0, along];
        b = [d0 - 6 - r() * 6, along];
        c = [b[0] - Math.abs(pad[1] - along) * 0.2, pad[1]];
      }
      g.path([[a[0], a[1], H], [b[0], b[1], H], [c[0], c[1], H], [pad[0], pad[1], H]], 'trace');
    }
    g.close();
    // a stiffener frame around the die (Tech 2: one, Tech 4+: two)
    for (let k = 0; k < spec.frame; k++) {
      part('pt-frame');
      const m = 6 + k * 4;
      g.path([[d0 - m, d0 - m, H], [d0 + D + m, d0 - m, H], [d0 + D + m, d0 + D + m, H], [d0 - m, d0 + D + m, H], [d0 - m, d0 - m, H]], 'frame');
      g.close();
    }
    // small capacitors around the die (more of them at a higher Tech)
    if (spec.caps) part();
    for (let k = 0; k < spec.caps; k++) {
      const side = k % 4;
      const u = 14 + ((S - 28) * (Math.floor(k / 4) + 0.5 + (k % 2) * 0.35)) / Math.ceil(spec.caps / 4 + 0.5);
      const m = 9;
      const at = side === 0 ? [u, m] : side === 1 ? [S - m - 3, u] : side === 2 ? [u, S - m - 1.6] : [m, u];
      const w = side % 2 === 0 ? 3 : 1.6;
      const dd = side % 2 === 0 ? 1.6 : 3;
      g.box(at[0], at[1], H, w, dd, 1.3, 'cap');
    }
    if (spec.caps) g.close();
    // stacked memory beside the die (Tech 4+)
    for (let k = 0; k < spec.hbm; k++) {
      part('pt-hbm');
      const left = k % 2 === 0;
      const row = Math.floor(k / 2);
      const hx = left ? d0 - 14 : d0 + D + 3;
      const hy = d0 + 6 + row * (D / 2);
      const hd = D / 2 - 10;
      g.box(hx, hy, H, 11, hd, 7, 'hbm');
      for (let l = 1; l < 4; l++) g.path([[hx + 11, hy, H + l * 1.75], [hx + 11, hy + hd, H + l * 1.75]], 'hl');
      g.close();
    }
    g.close();

    // layer 2: the die and what is on it
    g.open('class="lay lay-die" style="transform:translateY(' + -ex + 'px)"');
    const z = H + 4;
    if (spec.chiplets > 1) {
      part('pt-die');
      g.box(d0 - 2, d0 - 2, H, D + 4, D + 4, 1.2, 'interposer');
      g.close();
      const w2 = (D - 3) / 2;
      for (let c = 0; c < 2; c++) {
        part('pt-die');
        g.box(d0 + c * (w2 + 3), d0, H + 1.2, w2, D, 2.8, 'die');
        g.rect(d0 + c * (w2 + 3) + 1.5, d0 + 1.5, z, w2 - 3, D - 3, 'ioring');
        g.close();
      }
    } else {
      part('pt-die');
      g.box(d0, d0, H, D, D, 4, 'die');
      g.rect(d0 + 2, d0 + 2, z, D - 4, D - 4, 'ioring');
      g.close();
    }
    const [gx, gy] = spec.grid;
    const cacheW = spec.cache ? 7 + spec.cache * 2 : 0;
    const npuW = spec.npu ? 8 + spec.npu * 3 : 0;
    const ax = d0 + 5;
    const ay = d0 + 5;
    const aw = D - 10 - cacheW - (cacheW ? 2 : 0);
    const ah = D - 10 - npuW - (npuW ? 2 : 0);
    const cw = aw / gx;
    const ch = ah / gy;
    g.open('class="cores"');
    for (let j = 0; j < gy; j++) {
      for (let i = 0; i < gx; i++) {
        // the gap between two chiplets stays clear of cores
        const split = spec.chiplets > 1 ? (i >= gx / 2 ? 1.5 : -1.5) : 0;
        const cx = ax + i * cw + split;
        const cy = ay + j * ch;
        part('pt-core');
        g.rect(cx + 0.8, cy + 0.8, z, cw - 1.6, ch - 1.6, 'core');
        g.rect(cx + cw * 0.3, cy + ch * 0.3, z, cw * 0.4, ch * 0.4, 'corein');
        g.close();
      }
    }
    g.close();
    if (spec.cache) {
      part();
      const x = ax + aw + 2;
      g.rect(x, ay, z, cacheW, ah, 'cache');
      for (let l = 1; l < 6 + spec.cache * 2; l++) {
        const yy = ay + (ah * l) / (6 + spec.cache * 2);
        g.path([[x, yy, z], [x + cacheW, yy, z]], 'cline');
      }
      g.close();
    }
    if (spec.npu) {
      part('pt-npu');
      const y = ay + ah + 2;
      const w = D - 10;
      g.rect(ax, y, z, w, npuW, 'npu');
      const nx = 6 + spec.npu * 4;
      const ny = 2 + spec.npu;
      for (let i = 0; i < nx; i++) {
        for (let j = 0; j < ny; j++) g.rect(ax + 1 + (i * (w - 2)) / nx, y + 1 + (j * (npuW - 2)) / ny, z, (w - 2) / nx - 0.8, (npuW - 2) / ny - 0.8, 'ncell');
      }
      g.close();
    }
    g.close();

    // layer 3: the lid (only in the exploded view)
    if (ex > 0) {
      g.open('class="lay lay-lid" style="transform:translateY(' + -ex * 2 + 'px)"');
      part();
      const lz = H + 4;
      g.path([[d0 - 3, d0 - 3, lz], [d0 + D + 3, d0 - 3, lz], [d0 + D + 3, d0 + D + 3, lz], [d0 - 3, d0 + D + 3, lz], [d0 - 3, d0 - 3, lz]], 'lid');
      g.path([[d0 - 3, d0 - 3, lz + 2], [d0 + D + 3, d0 - 3, lz + 2], [d0 + D + 3, d0 + D + 3, lz + 2], [d0 - 3, d0 + D + 3, lz + 2], [d0 - 3, d0 - 3, lz + 2]], 'lid');
      g.close();
      g.close();
    }

    // callouts: leader lines from parts of the drawing to short labels
    if (o.callouts !== false) {
      part('pt-cl');
      const dieTop = P(d0 + D, d0, H + 4);
      const left = P(0, S, 0);
      const right = P(S, 0, 0);
      const cTop = [dieTop[0], dieTop[1] - ex];
      const lx = right[0] + 16;
      g.sline(cTop, [lx, cTop[1] - 18], 'lead');
      g.sline([lx, cTop[1] - 18], [lx + 10, cTop[1] - 18], 'lead');
      g.stext(lx + 13, cTop[1] - 15, 'NODE ' + spec.node, 'cl');
      const coreP = P(ax + cw * 0.5, ay + ah - ch * 0.5, z);
      const cp = [coreP[0], coreP[1] - ex];
      const llx = left[0] - 16;
      g.sline(cp, [llx, cp[1] + 6], 'lead');
      g.sline([llx, cp[1] + 6], [llx - 10, cp[1] + 6], 'lead');
      g.stext(llx - 13, cp[1] + 9, coreCount(t) + (coreCount(t) === 1 ? ' CORE' : ' CORES'), 'cl', 'end');
      if (spec.hbm) {
        const hp = P(d0 + D + 8, d0 + D - 8, H + 7);
        g.sline(hp, [lx, hp[1] + 20], 'lead');
        g.sline([lx, hp[1] + 20], [lx + 10, hp[1] + 20], 'lead');
        g.stext(lx + 13, hp[1] + 23, spec.hbm + ' MEMORY STACKS', 'cl');
      } else if (spec.npu) {
        const np = P(d0 + D - 8, d0 + D - 6, z);
        const npp = [np[0], np[1] - ex];
        g.sline(npp, [lx, npp[1] + 22], 'lead');
        g.sline([lx, npp[1] + 22], [lx + 10, npp[1] + 22], 'lead');
        g.stext(lx + 13, npp[1] + 25, 'NEURAL ENGINE', 'cl');
      }
      // a dimension line along the front-left edge
      const a = P(0, S + 7, 0);
      const b = P(S, S + 7, 0);
      g.sline(a, b, 'dim');
      g.sline(P(0, S + 4, 0), P(0, S + 10, 0), 'dim');
      g.sline(P(S, S + 4, 0), P(S, S + 10, 0), 'dim');
      const mid = P(S / 2, S + 7, 0);
      g.stext(mid[0] + 4, mid[1] + 12, 'TECH ' + t, 'cl cl-strong');
      g.close();
    }
    g.raw('<g class="cpulses"></g>');
    return g.svg('bp bp-chip t' + t + (o.wire ? ' wire' : ''), 14, '', pi);
  }

  // ---- the factory ------------------------------------------------------------------
  // Plots for six fab halls along a conveyor that ends at the HQ warehouse.
  // Built halls are solid line work; a hall under construction is dashed,
  // with a crane; the rest of the plots are faint outlines (room to grow).
  const BAY = { w: 20, d: 30, h: 17, gap: 4, x0: 4, y0: 4 };
  const HQ = { x: 152, y: 2, w: 28, d: 38, h: 22 };
  const BELT_Y = 46;
  function bayX(i) {
    return BAY.x0 + i * (BAY.w + BAY.gap);
  }
  function factory(level, next, opts) {
    const o = opts || {};
    proj(13, 40, 0.92);
    const L = Math.max(0, Math.min(5, level | 0));
    const N = Math.max(L, Math.min(5, next == null ? L : next | 0));
    const g = new Iso();
    // ground grid
    g.open('class="ground"');
    for (let x = 0; x <= 184; x += 12) g.path([[x, 0, 0], [x, 56, 0]], 'grid');
    for (let y = 0; y <= 56; y += 14) g.path([[0, y, 0], [184, y, 0]], 'grid');
    g.close();
    // the conveyor along the front of the halls to the HQ door
    g.open('class="belt"');
    g.rect(1, BELT_Y - 2, 0.4, HQ.x + 15 - 1, 4, 'beltbed');
    for (let x = 4; x < HQ.x + 14; x += 5) g.path([[x, BELT_Y - 2, 0.5], [x, BELT_Y + 2, 0.5]], 'beltrib');
    g.rect(HQ.x + 11, HQ.y + HQ.d, 0.4, 8, BELT_Y - 2 - HQ.y - HQ.d, 'beltbed');
    g.close();
    // a pipe rack over the working halls
    if (L > 0) {
      const xa = bayX(0) + 4;
      const xb = bayX(L) + BAY.w - 4;
      g.path([[xa, BAY.y0 + 6, BAY.h + 6], [xb, BAY.y0 + 6, BAY.h + 6]], 'pipe');
      g.path([[xa, BAY.y0 + 9, BAY.h + 6], [xb, BAY.y0 + 9, BAY.h + 6]], 'pipe');
      for (let i = 0; i <= L; i++) g.path([[bayX(i) + BAY.w / 2, BAY.y0 + 7.5, BAY.h + 3], [bayX(i) + BAY.w / 2, BAY.y0 + 7.5, BAY.h + 6]], 'pipe');
    }
    for (let i = 0; i < 6; i++) {
      const x = bayX(i);
      const y = BAY.y0;
      if (i <= L) {
        // a working hall: sawtooth roof, louvers, an exhaust stack, and a
        // robot arm loading chips onto the belt
        g.open('class="hall built" data-bay="' + i + '"');
        g.ghost(x, y, 0, BAY.w, BAY.d, BAY.h);
        g.box(x, y, 0, BAY.w, BAY.d, BAY.h, 'hallbox');
        for (let k = 1; k <= 3; k++) {
          const z = (BAY.h * k) / 4;
          g.path([[x + 2, y + BAY.d, z], [x + BAY.w - 2, y + BAY.d, z]], 'louver');
        }
        g.poly([[x + BAY.w / 2 - 3, y + BAY.d, 0], [x + BAY.w / 2 + 3, y + BAY.d, 0], [x + BAY.w / 2 + 3, y + BAY.d, 6], [x + BAY.w / 2 - 3, y + BAY.d, 6]], 'door');
        for (let k = 0; k < 3; k++) {
          const ry = y + (BAY.d * k) / 3;
          const ry2 = y + (BAY.d * (k + 1)) / 3;
          g.poly([[x, ry, BAY.h], [x + BAY.w, ry, BAY.h], [x + BAY.w, ry2, BAY.h + 3.5], [x, ry2, BAY.h + 3.5]], 'roof');
        }
        if (i % 2 === 0 || i === L) {
          g.box(x + 3, y + 3, BAY.h + 3, 3, 3, 10 + (i % 3) * 3, 'stack');
          g.rect(x + 2.4, y + 2.4, BAY.h + 13 + (i % 3) * 3, 4.2, 4.2, 'ring');
        }
        arm(g, x + BAY.w / 2 + 5, y + BAY.d + 5.5, i);
        g.text(x + 3, y + BAY.d + 10, 0, 'L' + i, 'tag');
        g.close();
      } else if (i <= N) {
        g.open('class="hall building" data-bay="' + i + '"');
        g.box(x, y, 0, BAY.w, BAY.d, BAY.h, 'hallbox');
        g.path([[x, y + BAY.d, 0], [x + BAY.w, y + BAY.d, BAY.h]], 'scaf');
        g.path([[x + BAY.w, y + BAY.d, 0], [x, y + BAY.d, BAY.h]], 'scaf');
        g.path([[x + BAY.w, y, 0], [x + BAY.w, y + BAY.d, BAY.h]], 'scaf');
        // crane
        g.path([[x + BAY.w + 2, y + 4, 0], [x + BAY.w + 2, y + 4, BAY.h + 18]], 'crane');
        g.path([[x - 5, y + 4, BAY.h + 18], [x + BAY.w + 8, y + 4, BAY.h + 18]], 'crane');
        g.path([[x + 5, y + 4, BAY.h + 18], [x + 5, y + 4, BAY.h + 7]], 'cable');
        g.text(x + 3, y + BAY.d + 10, 0, 'L' + i, 'tag tag-build');
        g.close();
      } else {
        g.open('class="hall plot"');
        g.rect(x, y, 0, BAY.w, BAY.d, 'plotline');
        g.close();
      }
    }
    // HQ warehouse with a stepped roof and its door on the belt
    g.open('class="hq"');
    g.ghost(HQ.x, HQ.y, 0, HQ.w, HQ.d, HQ.h);
    g.box(HQ.x, HQ.y, 0, HQ.w, HQ.d, HQ.h, 'hqbox');
    for (let k = 1; k <= 2; k++) g.path([[HQ.x + 2, HQ.y + HQ.d, (HQ.h * k) / 3], [HQ.x + HQ.w - 2, HQ.y + HQ.d, (HQ.h * k) / 3]], 'louver');
    g.box(HQ.x + 5, HQ.y + 6, HQ.h, HQ.w - 10, HQ.d - 12, 5, 'hqtop');
    g.poly([[HQ.x + 9, HQ.y + HQ.d, 0], [HQ.x + 21, HQ.y + HQ.d, 0], [HQ.x + 21, HQ.y + HQ.d, 9], [HQ.x + 9, HQ.y + HQ.d, 9]], 'door');
    g.text(HQ.x + HQ.w / 2 + 6, HQ.y + HQ.d / 2, HQ.h + 9, 'HQ', 'tag tag-hq');
    g.close();
    // the path chips travel: (for the pulses, in screen coordinates)
    const route = beltRoute(L);
    g.raw('<path class="route" d="' + route + '" fill="none"/>');
    g.raw('<g class="pulses"></g><g class="flash"></g>');
    if (o.callouts !== false) {
      if (o.callouts !== 'build') {
        const p = P(bayX(0), BAY.y0, BAY.h + 12);
        g.sline([p[0], p[1]], [p[0] - 18, p[1] - 12], 'lead');
        g.stext(p[0] - 21, p[1] - 15, 'FACTORY LV ' + L, 'cl cl-strong', 'end');
        g.stext(p[0] - 21, p[1] - 4, (o.capacity != null ? o.capacity : 60 + 60 * L) + ' CHIPS A ROUND', 'cl', 'end');
      }
      if (N > L) {
        const q = P(bayX(N) + BAY.w, BAY.y0, BAY.h + 18);
        g.sline([q[0], q[1]], [q[0] + 16, q[1] - 12], 'lead');
        g.stext(q[0] + 19, q[1] - 15, 'BUILDING LV ' + N, 'cl cl-strong');
        g.stext(q[0] + 19, q[1] - 4, 'READY NEXT ROUND', 'cl');
      }
    }
    return g.svg('bp bp-fab', 12);
  }
  // a two-joint robot arm standing at (x, y): base, lower arm, upper arm, gripper
  function arm(g, x, y, i) {
    const base = P(x, y, 0);
    const shoulder = P(x, y, 5);
    const elbow = P(x - 4, y + 2, 13);
    const wrist = P(x + 3, y + 7, 9);
    const b = f1;
    g.raw(
      '<g class="arm" data-i="' + i + '" style="transform-origin:' + b(base[0]) + 'px ' + b(base[1]) + 'px">' +
        '<ellipse class="armbase" cx="' + b(base[0]) + '" cy="' + b(base[1]) + '" rx="4.2" ry="2.4"/>' +
        '<line class="armseg" x1="' + b(base[0]) + '" y1="' + b(base[1]) + '" x2="' + b(shoulder[0]) + '" y2="' + b(shoulder[1]) + '"/>' +
        '<g class="arm-lo" style="transform-origin:' + b(shoulder[0]) + 'px ' + b(shoulder[1]) + 'px">' +
        '<line class="armseg" x1="' + b(shoulder[0]) + '" y1="' + b(shoulder[1]) + '" x2="' + b(elbow[0]) + '" y2="' + b(elbow[1]) + '"/>' +
        '<circle class="joint" cx="' + b(shoulder[0]) + '" cy="' + b(shoulder[1]) + '" r="1.3"/>' +
        '<g class="arm-up" style="transform-origin:' + b(elbow[0]) + 'px ' + b(elbow[1]) + 'px">' +
        '<line class="armseg" x1="' + b(elbow[0]) + '" y1="' + b(elbow[1]) + '" x2="' + b(wrist[0]) + '" y2="' + b(wrist[1]) + '"/>' +
        '<circle class="joint" cx="' + b(elbow[0]) + '" cy="' + b(elbow[1]) + '" r="1.1"/>' +
        '<path class="grip" d="M' + b(wrist[0] - 1.6) + ' ' + b(wrist[1] + 1.8) + 'L' + b(wrist[0]) + ' ' + b(wrist[1]) + 'L' + b(wrist[0] + 1.6) + ' ' + b(wrist[1] + 1.8) + '"/>' +
        '</g></g></g>'
    );
    g.track(P(x - 6, y - 2, 15));
    g.track(P(x + 6, y + 9, 0));
  }
  // The pulses' path for the halls that are working: each hall's door down
  // to the belt, along the belt, into the HQ door. One sub-path per hall.
  function beltRoute(level) {
    const parts = [];
    const door = P(HQ.x + 15, HQ.y + HQ.d, 0.6);
    const corner = P(HQ.x + 15, BELT_Y, 0.6);
    for (let i = 0; i <= level; i++) {
      const x = bayX(i) + BAY.w / 2 + 5;
      const a = P(x, BELT_Y - 1, 6);
      const b = P(x, BELT_Y, 0.6);
      parts.push('M' + f1(a[0]) + ' ' + f1(a[1]) + 'L' + f1(b[0]) + ' ' + f1(b[1]) + 'L' + f1(corner[0]) + ' ' + f1(corner[1]) + 'L' + f1(door[0]) + ' ' + f1(door[1]));
    }
    return parts.join('');
  }

  // ---- views: a chip panel and a factory panel that animate ---------------------
  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }
  // The chip view. setTech(n) redraws; upgrade(from, to) runs the scanline.
  // Assemble a chip drawing part by part. Returns the total time in ms.
  function assemble(svg, opts) {
    const o = opts || {};
    if (!svg) return 0;
    const parts = Array.from(svg.querySelectorAll('.pt'));
    const n = parts.length;
    const total = o.total || 2200;
    const step = Math.max(28, Math.min(130, Math.round(total / Math.max(1, n))));
    svg.style.setProperty('--step', step + 'ms');
    svg.classList.remove('assemble');
    void svg.getBoundingClientRect();
    svg.classList.add('assemble');
    const timers = [];
    if (o.sound !== false && root.Sound && Sound.part) {
      parts.forEach((p, k) => {
        // every structural part clunks; cores only every third, so it never buzzes
        if (p.classList.contains('pt-core') && k % 3) return;
        timers.push(setTimeout(() => Sound.part(k), k * step + 260));
      });
    }
    const end = n * step + 520;
    timers.push(setTimeout(() => svg.classList.add('assembled'), end));
    svg.__stop = () => timers.forEach(clearTimeout);
    return end;
  }

  function mountChip(host) {
    const wrap = el('div', 'bpv bpv-chip');
    const stage = el('div', 'bpv-stage');
    wrap.appendChild(stage);
    host.innerHTML = '';
    host.appendChild(wrap);
    let tech = -1;
    let busy = null;
    function draw(t) {
      stage.innerHTML = '<div class="bpv-layer bpv-now">' + chip(t) + '</div>';
    }
    return {
      el: wrap,
      get tech() {
        return tech;
      },
      setTech(t) {
        if (t === tech || busy) return;
        tech = t;
        draw(t);
      },
      // the new chip is built part by part on top of its blueprint
      upgrade(from, to, done) {
        if (busy) clearTimeout(busy);
        tech = to;
        if (reduced()) {
          draw(to);
          busy = null;
          if (done) done();
          return;
        }
        stage.innerHTML = '<div class="bpv-layer bpv-wire">' + chip(to, { wire: true }) + '</div>' + '<div class="bpv-layer bpv-new">' + chip(to) + '</div>';
        const end = assemble(stage.querySelector('.bpv-new svg'), { total: 1800 });
        busy = setTimeout(() => {
          draw(to);
          busy = null;
          if (done) done();
        }, end + 150);
      },
      // a Build plan in progress: the next chip's blueprint over this one
      preview(t) {
        const cur = stage.querySelector('.bpv-preview');
        if (t == null || t === tech) {
          if (cur) cur.remove();
          return;
        }
        if (cur && cur.dataset.t === String(t)) return;
        if (cur) cur.remove();
        const d = el('div', 'bpv-layer bpv-preview');
        d.dataset.t = String(t);
        d.innerHTML = chip(t, { wire: true, callouts: false }) + '<span class="bpv-tag">Tech ' + t + ' plan</span>';
        stage.appendChild(d);
      },
      // after the full-screen moment: the chip is already built, it just lands
      land(to, done) {
        if (busy) clearTimeout(busy);
        tech = to;
        draw(to);
        wrap.classList.remove('landed');
        void wrap.offsetWidth;
        wrap.classList.add('landed');
        busy = setTimeout(() => {
          busy = null;
          if (done) done();
        }, reduced() ? 0 : 650);
      },
      // data pulses run along the traces into the die (after an upgrade)
      pulse(n) {
        const svg = stage.querySelector('svg');
        if (!svg || reduced()) return;
        const traces = Array.from(svg.querySelectorAll('.lay-sub .trace'));
        const layer = svg.querySelector('.cpulses');
        if (!traces.length || !layer) return;
        const count = Math.max(1, Math.min(40, n || 16));
        const dots = [];
        const t0 = performance.now();
        const travel = 900;
        for (let k = 0; k < count; k++) {
          const p = traces[k % traces.length];
          const len = p.getTotalLength();
          const d = document.createElementNS('http://www.w3.org/2000/svg', 'g');
          d.setAttribute('class', 'pulse');
          d.innerHTML = '<circle class="halo" r="2.6"/><circle class="core" r="1"/>';
          layer.appendChild(d);
          dots.push({ d, p, len, start: t0 + k * 55 });
        }
        const step = (now) => {
          let live = 0;
          dots.forEach((x) => {
            const u = (now - x.start) / travel;
            if (u < 0) {
              x.d.style.opacity = 0;
              live++;
              return;
            }
            if (u >= 1) {
              x.d.style.opacity = 0;
              return;
            }
            live++;
            // from the pad (end of the trace) in to the die (its start)
            const pt = x.p.getPointAtLength((1 - u) * x.len);
            x.d.setAttribute('transform', 'translate(' + f1(pt.x) + ' ' + f1(pt.y) + ')');
            x.d.style.opacity = u < 0.1 ? u / 0.1 : u > 0.85 ? (1 - u) / 0.15 : 1;
          });
          if (live) requestAnimationFrame(step);
          else layer.innerHTML = '';
        };
        requestAnimationFrame(step);
      }
    };
  }
  // The factory view. set(level, next, capacity) redraws; run(chips) plays a
  // production run: arms work, pulses travel to HQ (about one per 6 chips).
  function mountFactory(host) {
    const wrap = el('div', 'bpv bpv-fab');
    const stage = el('div', 'bpv-stage');
    const count = el('div', 'bpv-count');
    wrap.appendChild(stage);
    wrap.appendChild(count);
    host.innerHTML = '';
    host.appendChild(wrap);
    let key = '';
    let raf = 0;
    let runEnd = 0;
    function svgOf() {
      return stage.querySelector('svg');
    }
    function stopPulses() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      const s = svgOf();
      if (s) s.querySelector('.pulses').innerHTML = '';
    }
    function setRunning(on) {
      wrap.classList.toggle('running', !!on);
    }
    return {
      el: wrap,
      set(level, next, capacity) {
        const k = level + ':' + next + ':' + capacity;
        if (k === key) return;
        key = k;
        stopPulses();
        stage.innerHTML = factory(level, next, { capacity, callouts: 'build' });
      },
      idle(on) {
        wrap.classList.toggle('idle', !!on);
      },
      setCount(text) {
        count.textContent = text || '';
        count.hidden = !text;
      },
      // a production run
      run(chips, done) {
        const s = svgOf();
        const n = Math.max(0, Math.min(36, Math.round((chips || 0) / 6)));
        if (!s || reduced() || !n) {
          if (done) done();
          return;
        }
        stopPulses();
        setRunning(true);
        const routes = s.querySelector('.route');
        const layer = s.querySelector('.pulses');
        const flash = s.querySelector('.flash');
        const sub = (routes.getAttribute('d') || '').split('M').filter(Boolean).map((d) => 'M' + d);
        const paths = sub.map((d) => {
          const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          p.setAttribute('d', d);
          return { p, len: 0 };
        });
        paths.forEach((x) => {
          layer.appendChild(x.p);
          x.p.setAttribute('class', 'route-sub');
          x.len = x.p.getTotalLength();
        });
        const dots = [];
        const t0 = performance.now();
        const travel = 1500;
        const spread = Math.min(2600, 280 + n * 70);
        for (let k = 0; k < n; k++) {
          const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
          g.setAttribute('class', 'pulse');
          g.innerHTML = '<circle class="halo" r="3.2"/><circle class="core" r="1.25"/>';
          layer.appendChild(g);
          dots.push({ g, path: paths[k % paths.length], start: t0 + (k * spread) / n, arrived: false });
        }
        runEnd = t0 + spread + travel + 200;
        const step = (now) => {
          let live = 0;
          dots.forEach((d) => {
            const u = (now - d.start) / travel;
            if (u < 0) {
              d.g.style.opacity = 0;
              live++;
              return;
            }
            if (u >= 1) {
              if (!d.arrived) {
                d.arrived = true;
                d.g.style.opacity = 0;
                const pt = d.path.p.getPointAtLength(d.path.len);
                const f = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                f.setAttribute('class', 'arrive');
                f.setAttribute('cx', pt.x);
                f.setAttribute('cy', pt.y);
                f.setAttribute('r', '2');
                flash.appendChild(f);
                setTimeout(() => f.remove(), 700);
              }
              return;
            }
            live++;
            const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
            const pt = d.path.p.getPointAtLength(e * d.path.len);
            d.g.setAttribute('transform', 'translate(' + f1(pt.x) + ' ' + f1(pt.y) + ')');
            d.g.style.opacity = u < 0.08 ? u / 0.08 : 1;
          });
          if (live > 0 && now < runEnd + 400) raf = requestAnimationFrame(step);
          else {
            raf = 0;
            setRunning(false);
            layer.innerHTML = '';
            if (done) done();
          }
        };
        raf = requestAnimationFrame(step);
      },
      stop() {
        stopPulses();
        setRunning(false);
      }
    };
  }

  // ---- the full-screen moment ---------------------------------------------------------
  // kind 'tech' | 'factory'. Shows the new level big (exploded, with the
  // scanline), then flies into `target` (the dashboard panel) and calls done.
  let revealing = null;
  function reveal(kind, level, info, target, done) {
    if (revealing) {
      revealing.finish();
    }
    const finishCb = typeof done === 'function' ? done : () => {};
    if (reduced()) return finishCb();
    const ov = el('div', 'bp-reveal');
    const art = kind === 'tech' ? '<div class="bpr-wire">' + chip(level, { explode: 16, wire: true }) + '</div>' + chip(level, { explode: 16 }) : factory(level, level, { capacity: info && info.capacity });
    ov.innerHTML =
      '<div class="bpr-back"></div>' +
      '<div class="bpr-card">' +
      '<div class="bpr-kicker">' + (kind === 'tech' ? 'Tech upgrade complete' : 'New factory level ready') + '</div>' +
      '<div class="bpr-title">' + (kind === 'tech' ? 'Tech ' + level : 'Factory level ' + level) + '</div>' +
      '<div class="bpr-art"><div class="bpr-tilt">' + art + '</div>' + (kind === 'tech' ? '' : '<div class="bpr-scan"></div>') + '</div>' +
      '<div class="bpr-facts">' + ((info && info.facts) || []).map((f) => '<div' + (f[2] ? ' class="' + f[2] + '"' : '') + '><span>' + f[0] + '</span><b>' + f[1] + '</b></div>').join('') + '</div>' +
      '</div>';
    document.body.appendChild(ov);
    void ov.offsetWidth;
    ov.classList.add('on');
    let finished = false;
    const timers = [];
    // the tech moment builds the chip in front of you, then holds it a beat
    const built = kind === 'tech' ? assemble(ov.querySelector('.bpr-tilt > svg'), { total: 2300 }) : 0;
    const flyAt = kind === 'tech' ? Math.max(2600, built + 700) : 2600;
    const finish = (skipped) => {
      if (finished) return;
      finished = true;
      timers.forEach(clearTimeout);
      const svgEl = ov.querySelector('.bpr-tilt > svg');
      if (svgEl && svgEl.__stop) svgEl.__stop();
      ov.remove();
      revealing = null;
      finishCb(!!skipped);
    };
    revealing = { finish: () => finish(true) };
    ov.addEventListener('click', () => finish(true));
    timers.push(
      setTimeout(() => {
        // fly into the dashboard panel
        const card = ov.querySelector('.bpr-art');
        const r = target && target.getBoundingClientRect ? target.getBoundingClientRect() : null;
        if (r && r.width > 0) {
          const c = card.getBoundingClientRect();
          const sx = r.width / c.width;
          const sy = r.height / c.height;
          const s = Math.min(sx, sy);
          const dx = r.left + r.width / 2 - (c.left + c.width / 2);
          const dy = r.top + r.height / 2 - (c.top + c.height / 2);
          card.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + s + ')';
        }
        ov.classList.add('fly');
      }, flyAt)
    );
    timers.push(setTimeout(() => finish(false), flyAt + 750));
  }

  root.Fab = { chip, factory, chipSpec, coreCount, mountChip, mountFactory, reveal, assemble };
})(typeof window !== 'undefined' ? window : globalThis);
