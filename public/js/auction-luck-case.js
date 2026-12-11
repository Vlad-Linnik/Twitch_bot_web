// The auction's luck roll as a case: a strip of multiplier cards runs under a marker and stops on
// the outcome the server already rolled (realtime/auctionManager.js). The strip around it is
// random by the same odds, so it looks like the odds it was rolled from; the outcome card is placed
// at a fixed slot and the strip is aimed at it.
//
// "Spice" (roll.fake): the strip first stops on a wrong card right beside the real one, holds for
// a moment, and creeps over the edge onto the real one. Looks only - the result was fixed before.
//
// window.AuctionLuckAnimations.case(stage, roll, { sound }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const CELLS = 64;
  const TARGET = 54;
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function tone(freq, ms, type = "triangle", gain = 0.05) {
    try {
      const vol = window.gameVolume ? window.gameVolume.get() : 0.5;
      if (!(vol > 0) || tone.muted) return;
      const ctx = tone.ctx || (tone.ctx = new (window.AudioContext || window.webkitAudioContext)());
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = type;
      o.frequency.value = freq;
      g.gain.setValueAtTime(gain * vol, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + ms / 1000);
      o.connect(g).connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + ms / 1000 + 0.02);
    } catch (_) {}
  }

  function cellClass(m) {
    if (m === 0) return "luck-cell luck-cell-zero";
    if (m === 1) return "luck-cell luck-cell-one";
    if (m >= 16) return "luck-cell luck-cell-top";
    if (m >= 4) return "luck-cell luck-cell-high";
    return "luck-cell luck-cell-low";
  }

  function pickRandom(odds) {
    const total = odds.reduce((s, o) => s + (o.w > 0 ? o.w : 0), 0);
    let x = Math.random() * total;
    for (const o of odds) {
      if (!(o.w > 0)) continue;
      if (x < o.w) return o.m;
      x -= o.w;
    }
    return odds[odds.length - 1].m;
  }

  function play(stage, roll, opts = {}) {
    tone.muted = opts.muted && opts.muted();
    const odds = roll.odds;
    const real = odds[roll.index].m;
    const fake = Number.isInteger(roll.fake) && odds[roll.fake] ? odds[roll.fake].m : null;

    const wrap = document.createElement("div");
    wrap.className = "luck-case";
    const strip = document.createElement("div");
    strip.className = "luck-case-strip";
    const marker = document.createElement("div");
    marker.className = "luck-case-marker";
    const caption = document.createElement("div");
    caption.className = "luck-case-caption";
    caption.textContent = (opts.labels && opts.labels.opening) || "";

    const values = [];
    for (let i = 0; i < CELLS; i++) values.push(pickRandom(odds));
    // The cell the strip stops on first: the fake one when there is spice, the real one after it.
    const firstStop = TARGET;
    if (fake !== null) {
      values[TARGET] = fake;
      values[TARGET + 1] = real;
    } else values[TARGET] = real;
    const realIndex = fake !== null ? TARGET + 1 : TARGET;

    const cells = values.map((m) => {
      const el = document.createElement("div");
      el.className = cellClass(m);
      el.textContent = `×${m}`;
      strip.appendChild(el);
      return el;
    });
    wrap.append(strip, marker);
    stage.replaceChildren(wrap, caption);

    let raf = 0;
    let resolve;
    const done = new Promise((r) => (resolve = r));
    let finished = false;
    let timers = [];

    const cellWidth = () => cells[0].getBoundingClientRect().width + parseFloat(getComputedStyle(strip).columnGap || "0");
    const centerOffset = (index, within = 0.5) => {
      const w = cellWidth();
      return index * w + w * within - wrap.clientWidth / 2;
    };

    function setX(x) {
      strip.style.transform = `translate3d(${-x}px,0,0)`;
    }

    function finish() {
      if (finished) return;
      finished = true;
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
      setX(centerOffset(realIndex));
      cells[realIndex].classList.add("luck-cell-win");
      caption.textContent = "";
      tone(real === 0 ? 180 : 880, real === 0 ? 400 : 260, real === 0 ? "sawtooth" : "triangle", 0.08);
      resolve();
    }

    function animate(from, to, ms, ease, then) {
      const t0 = performance.now();
      let lastCell = -1;
      const w = cellWidth();
      function step(now) {
        const t = Math.min(1, (now - t0) / ms);
        const x = from + (to - from) * ease(t);
        setX(x);
        const cell = Math.floor((x + wrap.clientWidth / 2) / w);
        if (cell !== lastCell) {
          lastCell = cell;
          tone(1200 + (cell % 2) * 120, 30, "square", 0.025);
        }
        if (t < 1) raf = requestAnimationFrame(step);
        else then();
      }
      raf = requestAnimationFrame(step);
    }

    requestAnimationFrame(() => {
      if (finished) return;
      if (reduceMotion) return finish();
      // Stop at a random point of the first stop's card; with spice, near its far edge.
      const within = fake !== null ? 0.86 + Math.random() * 0.08 : 0.15 + Math.random() * 0.7;
      const from = centerOffset(4);
      const to = centerOffset(firstStop, within);
      setX(from);
      animate(from, to, 6200, (t) => 1 - Math.pow(1 - t, 4), () => {
        if (fake === null) return finish();
        timers.push(setTimeout(() => {
          animate(to, centerOffset(realIndex, 0.12 + Math.random() * 0.2), 900, (t) => t * t * (3 - 2 * t), finish);
        }, 900));
      });
    });

    return { done, skip: finish };
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.case = play;
})();
