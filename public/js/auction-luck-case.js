// The auction's luck roll as a case: a strip of multiplier cards runs under a marker and stops on
// the outcome the server already rolled (realtime/auctionManager.js). The strip around it is
// random by the same odds, so it looks like the odds it was rolled from; the outcome card is placed
// at a fixed slot and the strip is aimed at it.
//
// "Spice" (roll.fake): the strip first stops on a wrong card right beside the real one, holds for
// a moment, and creeps over the edge onto the real one. Looks only - the result was fixed before.
//
// Sound (public/js/auction-luck-sound.js): a whoosh as the strip starts, a click per card under the
// marker - louder and higher while it is fast - and a knock when spice tips it over the edge. The
// ending (win, burned) is the page's, the same for every animation.
//
// window.AuctionLuckAnimations.case(stage, roll, { labels, muted }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const CELLS = 64;
  const TARGET = 54;
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const S = window.AuctionLuckSound;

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
    S.setMuted(opts.muted && opts.muted());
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
      S.noise(120, { filter: "lowpass", freq: 900, gain: 0.35 });
      resolve();
    }

    function animate(from, to, ms, ease, then) {
      const t0 = performance.now();
      let lastCell = -1;
      let lastX = from;
      let lastT = t0;
      const w = cellWidth();
      function step(now) {
        const t = Math.min(1, (now - t0) / ms);
        const x = from + (to - from) * ease(t);
        // Cells per second: the click is a ratchet tooth - high and sharp at speed, a dull tick
        // as the strip creeps.
        const speed = Math.abs(x - lastX) / Math.max(1, now - lastT) * 1000 / w;
        lastX = x;
        lastT = now;
        setX(x);
        const cell = Math.floor((x + wrap.clientWidth / 2) / w);
        if (cell !== lastCell) {
          lastCell = cell;
          const fast = Math.min(1, speed / 25);
          S.noise(28, { filter: "bandpass", freq: 1800 + fast * 2200, q: 4, gain: 0.18 + fast * 0.12 });
          S.tone(700 + fast * 600, 35, { type: "square", gain: 0.03 + fast * 0.02 });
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
      S.sweep(180, 900, 500, { type: "sine", gain: 0.06 });
      S.noise(500, { filter: "bandpass", freq: 600, slide: 3000, q: 1.5, gain: 0.12 });
      animate(from, to, 6200, (t) => 1 - Math.pow(1 - t, 4), () => {
        if (fake === null) return finish();
        timers.push(setTimeout(() => {
          S.noise(90, { filter: "lowpass", freq: 500, gain: 0.4 });
          animate(to, centerOffset(realIndex, 0.12 + Math.random() * 0.2), 900, (t) => t * t * (3 - 2 * t), finish);
        }, 900));
      });
    });

    return { done, skip: finish };
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.case = play;
})();
