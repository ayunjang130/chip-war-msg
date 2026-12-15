// art.js
// Original artwork for the match flow, drawn as SVG in the game's own
// style: brass line-work on dark, no colour fills.
//
//   Art.emblem(roleKey, { size })  -> position emblem: a framed diamond
//                                     with a line glyph for the role
//   Art.card(strategyKey)          -> engraved illustration for a strategy card
//
// Parts carry classes (em-frame, em-inner, em-glyph) so the page CSS can
// dim or brighten an emblem by state (open / taken / yours).
(function (global) {
  'use strict';
  let uid = 0;
  const BRASS = '#c8a45c';
  const BRASS_HI = '#e8d3a0';
  const BRASS_LO = '#6e5a33';

  function gearPath(cx, cy, r1, r2, teeth) {
    const pts = [];
    for (let i = 0; i < teeth * 2; i++) {
      const a0 = (Math.PI * i) / teeth - Math.PI / (teeth * 4);
      const a1 = (Math.PI * i) / teeth + Math.PI / (teeth * 4);
      const r = i % 2 === 0 ? r2 : r1;
      pts.push([cx + r * Math.cos(a0), cy + r * Math.sin(a0)], [cx + r * Math.cos(a1), cy + r * Math.sin(a1)]);
    }
    return 'M' + pts.map((p) => p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' L') + ' Z';
  }

  // Line glyphs, centred on (50, 50) inside a 34 x 34 box.
  const GLYPH = {
    ceo: '<path d="M34 61 L36.5 41 L44 50 L50 37 L56 50 L63.5 41 L66 61 Z"/><path d="M34 66.5 H66"/><circle cx="50" cy="54" r="2.2"/>',
    sales: '<path d="M35 50 L50 35 H65 V50 L50 65 Z"/><circle cx="58.5" cy="41.5" r="2.4"/><path d="M44.5 55.5 L55.5 44.5"/>',
    operations: '<path d="' + gearPath(50, 50, 10.5, 15, 8) + '"/><circle cx="50" cy="50" r="5"/>',
    investment: '<path d="M37 66 V58 M45 66 V53 M53 66 V48 M61 66 V42"/><path d="M35 47 L45 39 L52 43 L64 33"/><path d="M58 33 H64 V39"/>',
    production: '<path d="M34 65 V49 L42 44 V49 L50 44 V49 L57 44 V49 H66 V65 Z"/><path d="M59 49 V35 H64 V49"/><path d="M40 57 H44 M48 57 H52 M56 57 H60"/>',
    intel: '<circle cx="50" cy="50" r="15"/><circle cx="50" cy="50" r="7.5"/><path class="sweep" d="M50 50 L50 35"/><circle cx="58" cy="43" r="1.8"/><circle cx="43" cy="58" r="1.4"/>'
  };

  // A framed diamond, like a crest: outer frame, inner rule, corner ticks.
  function emblem(key, opts) {
    opts = opts || {};
    const id = 'em' + ++uid;
    const size = opts.size || 72;
    const glyph = GLYPH[key] || GLYPH.ceo;
    return (
      '<svg class="emblem emblem-' + key + '" viewBox="0 0 100 100" width="' + size + '" height="' + size + '" aria-hidden="true">' +
      '<defs><linearGradient id="' + id + 'f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#18212c"/><stop offset="1" stop-color="#0b1017"/></linearGradient>' +
      '<linearGradient id="' + id + 's" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + BRASS_HI + '"/><stop offset=".5" stop-color="' + BRASS + '"/><stop offset="1" stop-color="' + BRASS_LO + '"/></linearGradient></defs>' +
      '<polygon class="em-frame" points="50,3 97,50 50,97 3,50" fill="url(#' + id + 'f)" stroke="url(#' + id + 's)" stroke-width="2"/>' +
      '<polygon class="em-inner" points="50,11 89,50 50,89 11,50" fill="none" stroke="' + BRASS_LO + '" stroke-width="1"/>' +
      '<path class="em-ticks" d="M50 0 V6 M100 50 H94 M50 100 V94 M0 50 H6" stroke="' + BRASS + '" stroke-width="1.4"/>' +
      '<g class="em-glyph" fill="none" stroke="' + BRASS_HI + '" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">' + glyph + '</g>' +
      '</svg>'
    );
  }

  // Engraved strategy illustrations, 240 x 150: thin brass lines on dark.
  function frame(id, inner) {
    let grid = '';
    for (let x = 20; x < 240; x += 20) grid += 'M' + x + ' 0 V150 ';
    for (let y = 15; y < 150; y += 20) grid += 'M0 ' + y + ' H240 ';
    return (
      '<svg class="card-art" viewBox="0 0 240 150" aria-hidden="true"><defs>' +
      '<radialGradient id="' + id + 'g" cx=".5" cy=".45" r=".6"><stop offset="0" stop-color="' + BRASS + '" stop-opacity=".16"/><stop offset="1" stop-color="' + BRASS + '" stop-opacity="0"/></radialGradient></defs>' +
      '<rect width="240" height="150" fill="#0c1219"/>' +
      '<path d="' + grid + '" stroke="#1a232e" stroke-width="1"/>' +
      '<rect width="240" height="150" fill="url(#' + id + 'g)"/>' +
      '<g fill="none" stroke="' + BRASS + '" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + inner + '</g>' +
      '</svg>'
    );
  }
  const CARD = {
    // coin stack beside a falling cost line
    cost: () => {
      let coins = '';
      for (let i = 0; i < 5; i++) {
        const y = 108 - i * 12;
        coins += '<path d="M66 ' + y + ' v8 a30 8 0 0 0 60 0 v-8"/><ellipse cx="96" cy="' + y + '" rx="30" ry="8"' + (i === 4 ? ' fill="#c8a45c" fill-opacity=".12"' : '') + '/>';
      }
      return frame('cc' + ++uid,
        coins +
        '<path d="M96 52 v-6" stroke="#e8d3a0"/><path d="M91 60 q5 -4 10 0" stroke="#e8d3a0"/>' +
        '<path d="M146 46 L166 62 L182 56 L204 90" stroke="#e8d3a0" stroke-width="2"/>' +
        '<path d="M196 90 H205 V81" stroke="#e8d3a0" stroke-width="2"/>' +
        '<path d="M146 112 H210" stroke-dasharray="2 5"/>'
      );
    },
    // a die with radiating traces
    innovator: () => {
      let pins = '';
      for (let i = 0; i < 6; i++) {
        const o = 82 + i * 15;
        pins += 'M' + o + ' 30 V38 M' + o + ' 112 V120 ';
      }
      for (let i = 0; i < 4; i++) {
        const o = 52 + i * 15;
        pins += 'M62 ' + o + ' H70 M170 ' + o + ' H178 ';
      }
      return frame('ci' + ++uid,
        '<path d="' + pins + '"/>' +
        '<rect x="70" y="38" width="100" height="74" rx="3"/>' +
        '<rect x="90" y="52" width="60" height="46" rx="2" fill="#c8a45c" fill-opacity=".08"/>' +
        '<path d="M124 57 L110 77 H121 L115 93 L132 71 H121 Z" stroke="#e8d3a0" stroke-width="1.8"/>' +
        '<path d="M20 45 H52 L62 52 M20 105 H52 L62 97 M220 45 H188 L178 52 M220 105 H188 L178 97" stroke-opacity=".55"/>' +
        '<circle cx="20" cy="45" r="2.5"/><circle cx="20" cy="105" r="2.5"/><circle cx="220" cy="45" r="2.5"/><circle cx="220" cy="105" r="2.5"/>'
      );
    },
    // a wafer and a production line
    scale: () => {
      let dies = '';
      for (let r = -3; r <= 3; r++) {
        for (let c = -3; c <= 3; c++) {
          const x = 84 + c * 9, y = 66 + r * 9;
          if ((x - 84) ** 2 + (y - 66) ** 2 < 30 * 30) dies += '<rect x="' + (x - 3.6) + '" y="' + (y - 3.6) + '" width="7.2" height="7.2" stroke-width="1"' + ((r + c) % 3 === 0 ? ' fill="#c8a45c" fill-opacity=".22"' : '') + '/>';
        }
      }
      let belt = '';
      for (let i = 0; i < 4; i++) belt += '<rect x="' + (140 + i * 20) + '" y="101" width="12" height="9" rx="1"/>';
      return frame('cs' + ++uid,
        '<circle cx="84" cy="66" r="38"/><path d="M78 104 h12" stroke="#0c1219" stroke-width="3"/>' + dies +
        '<path d="M132 114 H224"/><circle cx="138" cy="118" r="4"/><circle cx="218" cy="118" r="4"/>' + belt +
        '<path d="M150 76 V58 L162 52 V58 L174 52 V58 L186 52 V58 H202 V76 Z" stroke="#e8d3a0"/><path d="M190 58 V40 H196 V58" stroke="#e8d3a0"/>'
      );
    }
  };
  function card(key) {
    return (CARD[key] || CARD.cost)();
  }

  global.Art = { emblem, card };
})(window);
