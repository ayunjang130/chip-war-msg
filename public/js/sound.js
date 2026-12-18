// sound.js
// MSX sound design. Every sound is synthesized with the Web Audio API, so
// there are no audio files to host or load. The palette aims at a trading
// floor or a broadcast desk rather than an arcade: soft attacks, sine and
// FM-bell tones, filtered noise for tactile clicks, and a short room reverb
// on a shared bus (gentle low-pass and a compressor keep it smooth and even).
// Loaded as a plain global (`Sound`) before player.js/host.js.
//
// API (unchanged since v1, plus reveal):
//   click tick buy undo error lockIn shock reveal results victory
//   isEnabled setEnabled
(function (global) {
  'use strict';

  let ctx = null;
  let bus = null; // { input, wet }
  let noiseBuf = null;
  let enabled = true;
  const STORAGE_KEY = 'msg_sound_enabled';
  try {
    const saved = global.localStorage ? localStorage.getItem(STORAGE_KEY) : null;
    if (saved != null) enabled = saved === '1';
  } catch (e) {
    /* storage unavailable (private mode etc.): default stays on */
  }

  // A short, dark room: decaying stereo noise, smoothed so it has no hiss.
  function makeImpulse(c, seconds) {
    const rate = c.sampleRate;
    const len = Math.floor(rate * seconds);
    const buf = c.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / len;
        lp += (Math.random() * 2 - 1 - lp) * 0.22; // one-pole low-pass
        d[i] = lp * Math.pow(1 - t, 3.2) * (i < rate * 0.004 ? i / (rate * 0.004) : 1);
      }
    }
    return buf;
  }

  function ensureCtx() {
    const AC = global.AudioContext || global.webkitAudioContext;
    if (!AC) return null;
    if (!ctx) {
      try {
        ctx = new AC();
      } catch (e) {
        return null;
      }
      // master: input -> low-pass -> compressor -> out, plus a reverb send
      const input = ctx.createGain();
      input.gain.value = 0.85;
      const tone = ctx.createBiquadFilter();
      tone.type = 'lowpass';
      tone.frequency.value = 7200;
      tone.Q.value = 0.5;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -20;
      comp.knee.value = 12;
      comp.ratio.value = 3;
      comp.attack.value = 0.004;
      comp.release.value = 0.2;
      input.connect(tone).connect(comp).connect(ctx.destination);
      const wet = ctx.createGain();
      wet.gain.value = 1;
      try {
        const verb = ctx.createConvolver();
        verb.buffer = makeImpulse(ctx, 1.3);
        const verbOut = ctx.createGain();
        verbOut.gain.value = 0.32;
        wet.connect(verb).connect(verbOut).connect(tone);
      } catch (e) {
        /* no convolver: dry only */
      }
      bus = { input, wet };
      const len = Math.floor(ctx.sampleRate * 0.5);
      noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
      const nd = noiseBuf.getChannelData(0);
      for (let i = 0; i < len; i++) nd[i] = Math.random() * 2 - 1;
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  // Browsers block audio until a real user gesture: grab the first one,
  // anywhere on the page, so every Sound.x() call after that just works.
  ['pointerdown', 'keydown', 'touchend'].forEach((evt) => {
    document.addEventListener(evt, ensureCtx, { once: true, passive: true });
  });

  function out(node, wetLevel) {
    node.connect(bus.input);
    if (wetLevel) {
      const send = ctx.createGain();
      send.gain.value = wetLevel;
      node.connect(send).connect(bus.wet);
    }
  }
  function cleanup(src, nodes) {
    src.onended = () => nodes.forEach((n) => n && n.disconnect && n.disconnect());
  }

  // One voice: a sine/triangle tone with a soft attack and exponential
  // decay; optional FM (for bells and mallets), pitch glide and filter.
  function voice(freq, dur, o) {
    if (!enabled) return;
    const c = ensureCtx();
    if (!c || !bus) return;
    o = o || {};
    const t0 = c.currentTime + 0.005 + (o.delay || 0);
    const osc = c.createOscillator();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(freq, t0);
    if (o.slideTo) osc.frequency.exponentialRampToValueAtTime(o.slideTo, t0 + (o.slideTime || dur));
    const amp = c.createGain();
    const peak = o.gain != null ? o.gain : 0.12;
    const atk = o.attack != null ? o.attack : 0.006;
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.exponentialRampToValueAtTime(peak, t0 + atk);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    const nodes = [osc, amp];
    let mod = null;
    if (o.fm) {
      // modulator -> carrier frequency; index decays fast for a struck sound
      mod = c.createOscillator();
      mod.frequency.setValueAtTime(freq * o.fm.ratio, t0);
      const depth = c.createGain();
      depth.gain.setValueAtTime(freq * o.fm.index, t0);
      depth.gain.exponentialRampToValueAtTime(Math.max(0.01, freq * o.fm.index * 0.02), t0 + (o.fm.decay || dur * 0.5));
      mod.connect(depth).connect(osc.frequency);
      nodes.push(mod, depth);
    }
    let last = amp;
    osc.connect(amp);
    if (o.filter) {
      const f = c.createBiquadFilter();
      f.type = o.filter.type || 'lowpass';
      f.frequency.setValueAtTime(o.filter.freq, t0);
      if (o.filter.to) f.frequency.exponentialRampToValueAtTime(o.filter.to, t0 + (o.filter.time || dur));
      f.Q.value = o.filter.q != null ? o.filter.q : 0.7;
      amp.connect(f);
      last = f;
      nodes.push(f);
    }
    out(last, o.wet != null ? o.wet : 0.25);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
    if (mod) {
      mod.start(t0);
      mod.stop(t0 + dur + 0.05);
    }
    cleanup(osc, nodes);
  }

  // A burst of filtered noise: the tactile part of clicks, latches, swishes.
  function noise(dur, o) {
    if (!enabled) return;
    const c = ensureCtx();
    if (!c || !bus || !noiseBuf) return;
    o = o || {};
    const t0 = c.currentTime + 0.005 + (o.delay || 0);
    const src = c.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;
    src.playbackRate.value = o.rate || 1;
    const f = c.createBiquadFilter();
    f.type = o.type || 'bandpass';
    f.frequency.setValueAtTime(o.freq || 2000, t0);
    if (o.to) f.frequency.exponentialRampToValueAtTime(o.to, t0 + dur);
    f.Q.value = o.q != null ? o.q : 1.2;
    const amp = c.createGain();
    const peak = o.gain != null ? o.gain : 0.08;
    const atk = o.attack != null ? o.attack : 0.002;
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.exponentialRampToValueAtTime(peak, t0 + atk);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f).connect(amp);
    out(amp, o.wet != null ? o.wet : 0.12);
    src.start(t0, Math.random() * 0.3);
    src.stop(t0 + dur + 0.05);
    cleanup(src, [src, f, amp]);
  }

  // rapid taps (steppers, tabs) don't pile up into a buzz
  const lastAt = {};
  function gate(name, ms) {
    const now = global.performance && performance.now ? performance.now() : Date.now();
    if (lastAt[name] && now - lastAt[name] < ms) return false;
    lastAt[name] = now;
    return true;
  }

  // a struck bell: inharmonic FM, long soft tail
  function bell(freq, o) {
    o = o || {};
    voice(freq, o.dur || 1.6, { fm: { ratio: 2.76, index: o.index || 1.6, decay: 0.35 }, gain: o.gain || 0.06, attack: 0.003, delay: o.delay, wet: o.wet != null ? o.wet : 0.45 });
    voice(freq * 2, (o.dur || 1.6) * 0.5, { gain: (o.gain || 0.06) * 0.25, attack: 0.003, delay: o.delay, wet: 0.4 });
  }
  // a wooden mallet: quick FM attack that settles to a sine
  function mallet(freq, o) {
    o = o || {};
    voice(freq, o.dur || 0.42, { fm: { ratio: 4, index: 1.1, decay: 0.05 }, gain: o.gain || 0.09, attack: 0.002, delay: o.delay, wet: 0.22 });
  }

  const Sound = {
    setEnabled(v) {
      enabled = !!v;
      try {
        if (global.localStorage) localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
      } catch (e) {
        /* ignore */
      }
    },
    isEnabled() {
      return enabled;
    },
    // light UI taps: a crisp, quiet key click
    click() {
      if (!gate('click', 35)) return;
      noise(0.022, { freq: 2600, q: 1.1, gain: 0.26, wet: 0.05 });
      voice(1900, 0.04, { gain: 0.045, wet: 0 });
    },
    // a chat message sent or received: a soft wooden tock
    tick() {
      if (!gate('tick', 60)) return;
      voice(1180, 0.08, { fm: { ratio: 1.5, index: 0.6, decay: 0.02 }, gain: 0.065, attack: 0.002, wet: 0.1 });
    },
    // an upgrade bought or a stake traded: two mallet notes, a fourth up
    buy() {
      mallet(659.25, { gain: 0.08 });
      mallet(880, { gain: 0.085, delay: 0.075 });
    },
    // undo: the same notes coming back down, quieter
    undo() {
      mallet(880, { gain: 0.06 });
      mallet(659.25, { gain: 0.055, delay: 0.07 });
    },
    // blocked or failed action: a low, muted double bump (no buzzer)
    error() {
      if (!gate('error', 120)) return;
      // a muted minor second (E4 then D#4): clearly "no", never a buzzer
      voice(329.63, 0.17, { type: 'triangle', gain: 0.07, attack: 0.004, filter: { type: 'lowpass', freq: 900 }, wet: 0.08 });
      voice(311.13, 0.22, { type: 'triangle', gain: 0.06, attack: 0.004, delay: 0.09, filter: { type: 'lowpass', freq: 800 }, wet: 0.08 });
    },
    // locking in or confirming: a vault latch, then a small clear chime
    lockIn() {
      noise(0.04, { freq: 1500, q: 1.2, gain: 0.16, wet: 0.1 });
      // the thud, with harmonics so it still lands on phone and laptop speakers
      voice(196, 0.26, { slideTo: 98, slideTime: 0.2, gain: 0.2, attack: 0.003, wet: 0.12 });
      voice(392, 0.16, { type: 'triangle', slideTo: 196, slideTime: 0.14, gain: 0.06, attack: 0.003, wet: 0.08 });
      bell(1567.98, { gain: 0.04, dur: 0.9, delay: 0.06, index: 1.1 });
    },
    // market news: a broadcast-desk sting (low pulse under an opening chord)
    shock() {
      voice(82.4, 0.5, { slideTo: 55, slideTime: 0.4, gain: 0.14, attack: 0.004, wet: 0.2 });
      [220, 329.63, 392, 493.88].forEach((f, i) =>
        voice(f, 1.3, { type: 'triangle', gain: 0.03, attack: 0.05, delay: 0.02 * i, filter: { type: 'lowpass', freq: 500, to: 2600, time: 0.45, q: 0.9 }, wet: 0.45 })
      );
      bell(987.77, { gain: 0.03, dur: 1.4, delay: 0.12 });
    },
    // a phase closing and its choices turning over: a soft swish and a note
    reveal() {
      noise(0.22, { type: 'highpass', freq: 1800, to: 5200, q: 0.5, gain: 0.03, attack: 0.08, wet: 0.3 });
      bell(783.99, { gain: 0.035, dur: 1.1, delay: 0.14, index: 1.2 });
    },
    // round results: the market's closing bell, two strikes
    results() {
      bell(523.25, { gain: 0.07, dur: 2.0 });
      bell(523.25, { gain: 0.05, dur: 1.8, delay: 0.42 });
    },
    // a round won or the final winner: a warm, open major-ninth chord
    victory() {
      [261.63, 329.63, 392, 493.88, 587.33].forEach((f, i) => voice(f, 2.4, { type: 'triangle', gain: 0.035, attack: 0.04, delay: i * 0.045, filter: { type: 'lowpass', freq: 2400 }, wet: 0.5 }));
      voice(130.81, 2.2, { gain: 0.05, attack: 0.06, wet: 0.35 });
      bell(1046.5, { gain: 0.03, dur: 2.0, delay: 0.25 });
    }
  };

  global.Sound = Sound;
})(window);
