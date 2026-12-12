// The auction's wheel renderer (views/auction.ejs): a canvas of weighted sectors with the lots'
// covers in them, that morph when the weights change and spin to an outcome decided before the spin
// starts. Which sector wins is not decided here - public/js/auction.js picks it with WheelMath
// (lib/wheelMath.js) and hands the lot's id over; this file only aims the animation at it.
//
// Surprises (`twist`): sometimes the wheel stops on a neighbour of the winner and, after a beat,
// jerks over the edge onto it - or overshoots the winner and snaps back. Only the path changes: the
// sector the wheel ends on is the one picked before the spin, so the chances are untouched.
//
// window.AuctionWheel.create(canvas, { pointer, hub }) -> {
//   setOptions([{ id, label, sub, weight, color, image }]),  shares morph to the new weights;
//                                                             weight 0 collapses a sector away
//   spin(id, seconds, { rand, twist }) -> Promise             ends with sector `id` under the pointer
//   celebrate(id | null), busy(), redraw()
// }
(function () {
  "use strict";
  const TAU = Math.PI * 2;
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function easeInOut(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }
  // A jerk: quick, with a small overshoot that settles.
  function easeOutBack(t) {
    const c1 = 2.2;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  }
  function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3.2);
  }

  function tone(freq, ms, gain = 0.06, type = "square") {
    try {
      const vol = window.auctionVolume ? window.auctionVolume.get() : window.gameVolume ? window.gameVolume.get() : 0.5;
      if (!(vol > 0)) return;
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

  // A cover is far larger than its sector; a canvas shrinking it in one step samples few pixels and
  // the turning cover shimmers. So each is pre-shrunk in halving steps to the power-of-two height at
  // or above what is drawn (the movie wheel's technique, public/js/media-wheel.js).
  const posterCache = new WeakMap();
  function scaledPoster(img, px) {
    const target = Math.max(32, 2 ** Math.ceil(Math.log2(Math.max(1, px))));
    if (target >= img.naturalHeight) return img;
    let byImg = posterCache.get(img);
    if (!byImg) posterCache.set(img, (byImg = new Map()));
    let out = byImg.get(target);
    if (out) return out;
    let cur = img;
    let cw = img.naturalWidth;
    let ch = img.naturalHeight;
    while (ch > target) {
      const nh = Math.max(target, Math.ceil(ch / 2));
      const nw = Math.max(1, Math.round((cw * nh) / ch));
      const c = document.createElement("canvas");
      c.width = nw;
      c.height = nh;
      const cx = c.getContext("2d");
      cx.imageSmoothingQuality = "high";
      cx.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
      cur = c;
      cw = nw;
      ch = nh;
    }
    byImg.set(target, cur);
    return cur;
  }

  // Pictures by URL, loaded once; a failed one is remembered as failed.
  const images = new Map();
  function imageFor(url, onLoad) {
    if (!url) return null;
    let entry = images.get(url);
    if (!entry) {
      const img = new Image();
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      entry = { img, ok: false, failed: false, waiting: [] };
      img.onload = () => {
        entry.ok = true;
        entry.waiting.splice(0).forEach((f) => f());
      };
      img.onerror = () => (entry.failed = true);
      img.src = url;
      images.set(url, entry);
    }
    if (!entry.ok && !entry.failed) entry.waiting.push(onLoad);
    return entry.ok ? entry.img : null;
  }

  function create(canvas, { pointer = null, hub = null } = {}) {
    const ctx = canvas.getContext("2d");
    let options = []; // { id, label, sub, weight, color, image, frac, from, to }
    let rotation = 0;
    let anim = null; // the spin: a list of legs { from, to, ms, ease, pause }
    let morph = null;
    let raf = 0;
    let lastEdge = -1;
    let party = null; // { id, t0, sparks: [] }

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth;
      if (!w) return;
      if (canvas.width !== Math.round(w * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(w * dpr);
      }
      draw(performance.now());
    }

    function shares() {
      const total = options.reduce((s, o) => s + Math.max(0, o.weight), 0);
      return options.map((o) => (total > 0 ? Math.max(0, o.weight) / total : 0));
    }

    function fitText(text, max) {
      if (ctx.measureText(text).width <= max) return text;
      let lo = 0;
      let hi = text.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (ctx.measureText(text.slice(0, mid) + "…").width <= max) lo = mid;
        else hi = mid - 1;
      }
      return lo ? text.slice(0, lo) + "…" : "";
    }

    // The cover: top at the rim, long side along the sector's middle, filling the sector's width at
    // the rim, darkened towards the rim so the label stays readable.
    function drawPoster(img, r, theta) {
      let w = theta >= Math.PI ? 2 * r : Math.max(r * 0.7, 2 * r * Math.sin(theta / 2) * 1.08);
      let h = w * 1.5;
      if (h < r * 1.04) {
        h = r * 1.04;
        w = h / 1.5;
      }
      const src = scaledPoster(img, h * (window.devicePixelRatio || 1));
      const iw = src.width;
      const ih = src.height;
      const scale = Math.max(w / iw, h / ih);
      const sw = w / scale;
      const sh = h / scale;
      ctx.drawImage(src, (iw - sw) / 2, 0, sw, sh, -w / 2, -r, w, h);
    }

    function draw(now) {
      const size = canvas.width;
      if (!size) return;
      const r = size / 2 - size * 0.035;
      const c = size / 2;
      ctx.clearRect(0, 0, size, size);
      ctx.save();
      ctx.translate(c, c);
      const visible = options.filter((o) => o.frac > 0.0005);
      if (!visible.length) {
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, TAU);
        ctx.fillStyle = "#1c1917";
        ctx.fill();
        ctx.restore();
        return;
      }
      const base = -Math.PI / 2 + rotation;
      const winnerT = party ? Math.min(1, (now - party.t0) / 500) : 0;
      let acc = 0;
      for (const o of options) {
        if (!(o.frac > 0.0005)) {
          acc += o.frac;
          continue;
        }
        const a0 = base + acc * TAU;
        const a1 = base + (acc + o.frac) * TAU;
        acc += o.frac;
        const mid = (a0 + a1) / 2;
        const isWinner = party && party.id === o.id;
        ctx.save();
        // The winner slides out of the wheel a little, the rest fade.
        if (isWinner) ctx.translate(Math.cos(mid) * r * 0.05 * easeOutBack(winnerT), Math.sin(mid) * r * 0.05 * easeOutBack(winnerT));
        ctx.globalAlpha = party && !isWinner ? 1 - 0.6 * winnerT : 1;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, r, a0, a1);
        ctx.closePath();
        ctx.fillStyle = o.color;
        ctx.fill();
        const span = a1 - a0;
        const img = o.image ? imageFor(o.image, () => draw(performance.now())) : null;
        if (img && span * r > size * 0.05) {
          ctx.save();
          ctx.clip();
          ctx.rotate(mid + Math.PI / 2);
          ctx.globalAlpha *= 0.9;
          drawPoster(img, r, span);
          ctx.restore();
          // A veil in the sector's colour, so neighbouring covers stay told apart and text reads.
          const veil = ctx.createRadialGradient(0, 0, r * 0.15, 0, 0, r);
          veil.addColorStop(0, "rgba(0,0,0,.05)");
          veil.addColorStop(1, "rgba(0,0,0,.55)");
          ctx.fillStyle = veil;
          ctx.fill();
        }
        ctx.strokeStyle = "rgba(12,10,9,.6)";
        ctx.lineWidth = Math.max(1, size / 380);
        ctx.stroke();
        if (isWinner) {
          ctx.lineWidth = size / 90;
          ctx.strokeStyle = `rgba(250,204,21,${0.5 + 0.5 * Math.sin(now / 160)})`;
          ctx.stroke();
        }

        if (span * r >= size * 0.035) {
          ctx.rotate(mid);
          const font = Math.max(10, Math.min(size * 0.042, span * r * 0.42));
          ctx.font = `800 ${font}px system-ui, sans-serif`;
          ctx.textAlign = "right";
          ctx.textBaseline = "middle";
          ctx.fillStyle = "#fff";
          ctx.shadowColor = "rgba(0,0,0,.85)";
          ctx.shadowBlur = 6;
          const maxW = r - r * 0.24 - size * 0.04;
          const hasSub = o.sub && span * r > font * 2.6;
          ctx.fillText(fitText(o.label, maxW), r - size * 0.03, hasSub ? -font * 0.35 : 0);
          if (hasSub) {
            ctx.font = `700 ${font * 0.62}px system-ui, sans-serif`;
            ctx.globalAlpha *= 0.85;
            ctx.fillText(o.sub, r - size * 0.03, font * 0.55);
          }
        }
        ctx.restore();
      }

      // The rim with its bulbs; they chase while the wheel turns and blink for a winner.
      ctx.beginPath();
      ctx.arc(0, 0, r + size * 0.018, 0, TAU);
      ctx.lineWidth = size * 0.03;
      ctx.strokeStyle = "#1c1917";
      ctx.stroke();
      const bulbs = 24;
      const phase = anim ? Math.floor(rotation * 4) : party ? Math.floor(now / 180) : 0;
      for (let i = 0; i < bulbs; i++) {
        const a = (i / bulbs) * TAU;
        const lit = party ? (i + phase) % 2 === 0 : anim ? (i + phase) % 3 === 0 : i % 2 === 0;
        ctx.beginPath();
        ctx.arc(Math.cos(a) * (r + size * 0.018), Math.sin(a) * (r + size * 0.018), size * 0.0075, 0, TAU);
        ctx.fillStyle = lit ? "#fde68a" : "#57534e";
        ctx.shadowColor = lit ? "#facc15" : "transparent";
        ctx.shadowBlur = lit ? size * 0.012 : 0;
        ctx.fill();
      }
      ctx.shadowBlur = 0;

      if (party) drawSparks(now, r);
      ctx.restore();
      if (hub) hub.style.transform = `translate(-50%, -50%) rotate(${rotation}rad)`;
    }

    // A burst of confetti from the winner's sector.
    function drawSparks(now, r) {
      const t = (now - party.t0) / 1000;
      if (t > 2.4) return;
      for (const s of party.sparks) {
        const x = s.x + s.vx * t;
        const y = s.y + s.vy * t + 380 * t * t * (r / 300);
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(s.spin * t);
        ctx.globalAlpha = Math.max(0, 1 - t / 2.4);
        ctx.fillStyle = s.color;
        ctx.fillRect(-s.size / 2, -s.size / 4, s.size, s.size / 2);
        ctx.restore();
      }
    }

    function indexAtPointer() {
      let f = (-rotation / TAU) % 1;
      if (f < 0) f += 1;
      let acc = 0;
      for (let i = 0; i < options.length; i++) {
        acc += options[i].frac;
        if (f < acc) return i;
      }
      return options.length - 1;
    }

    function flick() {
      if (!pointer || reduceMotion) return;
      pointer.classList.remove("flick");
      void pointer.offsetWidth;
      pointer.classList.add("flick");
    }

    function frame(now) {
      raf = 0;
      let again = false;
      if (morph) {
        const t = Math.min(1, (now - morph.t0) / morph.ms);
        const e = easeInOut(t);
        for (const o of options) o.frac = o.from + (o.to - o.from) * e;
        if (t < 1) again = true;
        else {
          morph = null;
          options = options.filter((o) => o.to > 0 || o.keep);
        }
      }
      if (anim) {
        const leg = anim.legs[anim.i];
        if (!leg.t0) leg.t0 = now;
        const t = Math.min(1, (now - leg.t0) / leg.ms);
        if (leg.pause) {
          if (t >= 1) anim.i++;
        } else {
          rotation = leg.from + (leg.to - leg.from) * leg.ease(t);
          const edge = indexAtPointer();
          if (edge !== lastEdge) {
            lastEdge = edge;
            flick();
            tone(leg.jerk ? 900 : 1400, leg.jerk ? 70 : 35, leg.jerk ? 0.09 : 0.05);
          }
          if (t >= 1) {
            rotation = leg.to;
            if (leg.jerk) tone(520, 120, 0.07, "triangle");
            anim.i++;
          }
        }
        if (anim.i < anim.legs.length) again = true;
        else {
          const done = anim.done;
          anim = null;
          done();
        }
      }
      if (party && now - party.t0 < 2600) again = true;
      draw(now);
      if (again) raf = requestAnimationFrame(frame);
    }

    function kick() {
      if (!raf) raf = requestAnimationFrame(frame);
    }

    window.addEventListener("resize", resize);
    if (window.ResizeObserver) new ResizeObserver(resize).observe(canvas);

    // Where sector i starts and ends, as fractions of a turn, once the shares settle.
    function spanOf(i) {
      let start = 0;
      for (let k = 0; k < i; k++) start += options[k].to;
      return { start, end: start + options[i].to };
    }

    return {
      setOptions(list) {
        const old = new Map(options.map((o) => [o.id, o]));
        const next = list.map((o) => ({ ...o, frac: old.has(o.id) ? old.get(o.id).frac : 0 }));
        // A sector that left the list collapses rather than vanishing.
        const ids = new Set(list.map((o) => o.id));
        options.forEach((o, i) => {
          if (!ids.has(o.id) && o.frac > 0.0005) next.splice(Math.min(i, next.length), 0, { ...o, weight: 0 });
        });
        options = next;
        const s = shares();
        options.forEach((o, i) => {
          o.from = o.frac;
          o.to = s[i];
        });
        if (reduceMotion || anim) {
          for (const o of options) o.frac = o.to;
          options = options.filter((o) => o.to > 0 || ids.has(o.id));
          draw(performance.now());
        } else {
          morph = { t0: performance.now(), ms: 700 };
          kick();
        }
        resize();
      },

      // Turns several times and stops with a random point of sector `id` under the pointer. With
      // `twist`, the last moment holds a surprise (see the header) - the end point is the same.
      spin(id, seconds, { rand = Math.random, twist = false } = {}) {
        return new Promise((resolve) => {
          for (const o of options) o.frac = o.to;
          options = options.filter((o) => o.to > 0);
          morph = null;
          party = null;
          const index = options.findIndex((o) => o.id === id);
          if (index < 0) return resolve();
          const { start, end } = spanOf(index);
          const width = end - start;
          const n = options.length;
          const ms = reduceMotion ? 300 : Math.max(1, seconds) * 1000;
          const turns = Math.max(2, Math.round(seconds * 0.6));
          const from = rotation;
          // The rotation that puts fraction f under the pointer, past `after`, plus whole turns.
          const aim = (f, after, extra) => {
            let to = -f * TAU;
            to += Math.ceil((after - to) / TAU) * TAU;
            return to + extra * TAU;
          };

          let f = start + width * (0.08 + 0.84 * rand());
          const legs = [];
          let kind = twist && n > 1 && !reduceMotion ? (rand() < 0.5 ? "late" : "back") : null;
          if (kind) {
            // The sector the pointer meets just before the winner is the next one in the list; the
            // one just after is the previous. The fake stop sits a little inside it, the real end a
            // little inside the winner, so the jerk crosses one edge.
            const nb = kind === "late" ? options[(index + 1) % n] : options[(index - 1 + n) % n];
            const nbWidth = nb.to;
            const depth = Math.min(nbWidth * 0.45, 0.06) * (0.35 + 0.65 * rand());
            const inside = Math.min(width * 0.45, 0.05) * (0.3 + 0.7 * rand());
            let fake;
            if (kind === "late") {
              fake = (end + depth) % 1;
              f = end - inside;
            } else {
              fake = (start - depth + 1) % 1;
              f = start + inside;
            }
            const stop = aim(fake, from, turns);
            legs.push({ from, to: stop, ms: ms * 0.92, ease: easeOutCubic });
            legs.push({ pause: true, ms: 350 + 650 * rand() });
            // "late": a forward jerk; "back": a jerk back against the turn.
            const real = kind === "late" ? aim(f, stop, 0) : aim(f, stop - TAU, 0);
            legs.push({ from: stop, to: real, ms: 260 + 160 * rand(), ease: easeOutBack, jerk: true });
          } else {
            legs.push({ from, to: aim(f, from, turns), ms, ease: easeOutCubic });
          }
          lastEdge = indexAtPointer();
          anim = { legs, i: 0, done: resolve };
          kick();
        });
      },

      // The winner's moment: the sector slides out, the bulbs blink, confetti. null clears it.
      celebrate(id) {
        if (id === null) {
          party = null;
          draw(performance.now());
          return;
        }
        const size = canvas.width;
        const r = size / 2;
        const i = options.findIndex((o) => o.id === id);
        let start = 0;
        for (let k = 0; k < i; k++) start += options[k].frac;
        const mid = -Math.PI / 2 + rotation + (start + (options[i] ? options[i].frac / 2 : 0)) * TAU;
        const colors = ["#facc15", "#f97316", "#22c55e", "#3b82f6", "#ec4899", "#fafaf9"];
        const sparks = reduceMotion
          ? []
          : Array.from({ length: 90 }, () => {
              const a = mid + (Math.random() - 0.5) * 1.6;
              const v = r * (0.6 + Math.random() * 1.2);
              return { x: Math.cos(mid) * r * 0.5, y: Math.sin(mid) * r * 0.5, vx: Math.cos(a) * v, vy: Math.sin(a) * v - r * 0.5, spin: (Math.random() - 0.5) * 12, size: size * (0.008 + Math.random() * 0.01), color: colors[(Math.random() * colors.length) | 0] };
            });
        party = { id, t0: performance.now(), sparks };
        tone(660, 160, 0.07, "triangle");
        setTimeout(() => tone(880, 260, 0.07, "triangle"), 140);
        kick();
      },

      busy() {
        return Boolean(anim);
      },
      redraw: resize,
    };
  }

  window.AuctionWheel = { create };
})();
