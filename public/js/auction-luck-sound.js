// The sound of the auction's luck animations, synthesised with WebAudio - no sound files.
//
// One AudioContext per page. A browser keeps a context made without a user gesture suspended, and
// a luck roll arrives over the socket, not from a click - so the page calls unlock() on the first
// pointerdown/keydown (public/js/auction.js) and the context is resumed then. `blocked()` says
// whether sound is still waiting for that click, so the page can say so.
//
// Every voice goes through one compressor, so a burst of pinball hits does not clip. Volume is the
// auction's own (window.auctionVolume, auction-volume.js), the games' shared one only on a page
// without it.
//
// window.AuctionLuckSound: { unlock, blocked, setMuted, tone, noise, sweep, chord, loop, verdict, raw }
//
// raw() is for an animation that builds its own voices (golf): { c, out, noise } - the context, the
// node to connect to (volume and compressor after it) and a second of white noise - or null while
// silent, so a muted or locked page builds nothing.
(function () {
  "use strict";
  let ctx = null;
  let master = null;
  let noiseBuf = null;
  let muted = false;

  function volume() {
    try {
      if (window.auctionVolume) return window.auctionVolume.get();
      return window.gameVolume ? window.gameVolume.get() : 0.6;
    } catch (_) {
      return 0.6;
    }
  }

  function context() {
    if (ctx) return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.ratio.value = 6;
    master = ctx.createGain();
    master.connect(comp).connect(ctx.destination);
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    return ctx;
  }

  // The context and a gain node with the master volume applied, or null when silent.
  function voice() {
    if (muted) return null;
    const vol = volume();
    if (!(vol > 0)) return null;
    const c = context();
    if (!c || c.state !== "running") {
      if (c && c.state === "suspended") c.resume().catch(() => {});
      if (!c || c.state !== "running") return null;
    }
    master.gain.value = vol;
    return c;
  }

  function envelope(c, gain, attack, ms) {
    const g = c.createGain();
    const t = c.currentTime;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + ms / 1000);
    g.connect(master);
    return g;
  }

  // A pitched note: freq in Hz, ms of decay. opts: { type, gain, attack, slide (Hz to glide to), delay }
  function tone(freq, ms, opts = {}) {
    const c = voice();
    if (!c) return;
    const start = () => {
      const o = c.createOscillator();
      o.type = opts.type || "triangle";
      o.frequency.setValueAtTime(freq, c.currentTime);
      if (opts.slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, opts.slide), c.currentTime + ms / 1000);
      o.connect(envelope(c, opts.gain == null ? 0.2 : opts.gain, opts.attack || 0.004, ms));
      o.start();
      o.stop(c.currentTime + ms / 1000 + 0.05);
    };
    if (opts.delay) setTimeout(start, opts.delay);
    else start();
  }

  // A burst of filtered noise: hits, thuds, splashes, rustle.
  // opts: { filter: "lowpass"|"highpass"|"bandpass", freq, q, gain, attack, slide, delay }
  function noise(ms, opts = {}) {
    const c = voice();
    if (!c) return;
    const start = () => {
      const src = c.createBufferSource();
      src.buffer = noiseBuf;
      src.loop = true;
      const f = c.createBiquadFilter();
      f.type = opts.filter || "bandpass";
      f.frequency.setValueAtTime(opts.freq || 1200, c.currentTime);
      if (opts.slide) f.frequency.exponentialRampToValueAtTime(Math.max(20, opts.slide), c.currentTime + ms / 1000);
      f.Q.value = opts.q == null ? 1 : opts.q;
      src.connect(f).connect(envelope(c, opts.gain == null ? 0.3 : opts.gain, opts.attack || 0.002, ms));
      src.start(0, Math.random() * 0.5);
      src.stop(c.currentTime + ms / 1000 + 0.05);
    };
    if (opts.delay) setTimeout(start, opts.delay);
    else start();
  }

  // A glide from one pitch to another: whistles, springs, whooshes with type "sine".
  function sweep(from, to, ms, opts = {}) {
    tone(from, ms, { ...opts, slide: to, attack: opts.attack || 0.02 });
  }

  // Notes one after another (step ms apart), or together with step 0.
  function chord(freqs, ms, opts = {}) {
    const step = opts.step == null ? 0 : opts.step;
    freqs.forEach((f, i) => tone(f, ms, { ...opts, delay: (opts.delay || 0) + i * step }));
  }

  // A continuous sound whose level and pitch follow the animation: a rolling ball, a reel's
  // ratchet. set(level 0..1, freq) every frame; stop() at the end.
  function loop(opts = {}) {
    const c = voice();
    if (!c) return { set() {}, stop() {} };
    const src = c.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = true;
    const f = c.createBiquadFilter();
    f.type = opts.filter || "lowpass";
    f.frequency.value = opts.freq || 400;
    f.Q.value = opts.q == null ? 0.7 : opts.q;
    const g = c.createGain();
    g.gain.value = 0;
    src.connect(f).connect(g).connect(master);
    src.start();
    const max = opts.gain == null ? 0.15 : opts.gain;
    let stopped = false;
    return {
      set(level, freq) {
        if (stopped) return;
        const t = c.currentTime;
        g.gain.setTargetAtTime(Math.max(0, Math.min(1, level)) * max, t, 0.03);
        if (freq) f.frequency.setTargetAtTime(freq, t, 0.03);
      },
      stop() {
        if (stopped) return;
        stopped = true;
        g.gain.setTargetAtTime(0, c.currentTime, 0.05);
        setTimeout(() => {
          try {
            src.stop();
          } catch (_) {}
        }, 300);
      },
    };
  }

  // The ending every animation shares: burned, unchanged, a win, a jackpot.
  function verdict(m) {
    if (m === 0) {
      sweep(420, 90, 900, { type: "sawtooth", gain: 0.12 });
      noise(700, { filter: "lowpass", freq: 300, gain: 0.25, delay: 80 });
      return;
    }
    if (m === 1) {
      chord([440, 440], 220, { step: 160, gain: 0.12 });
      return;
    }
    if (m < 8) {
      chord([523, 659, 784, 1047], 260, { step: 90, gain: 0.14 });
      return;
    }
    chord([523, 659, 784, 1047, 1319], 300, { step: 85, gain: 0.15 });
    chord([523, 659, 784, 1047], 1400, { gain: 0.1, delay: 520, type: "sawtooth" });
    noise(1600, { filter: "highpass", freq: 5000, gain: 0.06, delay: 500 });
  }

  function raw() {
    const c = voice();
    return c ? { c, out: master, noise: noiseBuf } : null;
  }

  function unlock() {
    const c = context();
    if (c && c.state === "suspended") return c.resume().catch(() => {});
    return Promise.resolve();
  }

  window.AuctionLuckSound = {
    unlock,
    blocked: () => !ctx || ctx.state !== "running",
    setMuted(v) {
      muted = !!v;
    },
    isMuted: () => muted,
    tone,
    noise,
    sweep,
    chord,
    loop,
    verdict,
    raw,
  };
})();
