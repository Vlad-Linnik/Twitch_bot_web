// The auction's luck roll as a putt: a green seen from above among trees, a pond and a bunker, one
// hole per multiplier above zero with a flag in each, and the donor - a stick figure with their name
// over the head - putting a ball that breaks along the slope.
//
// The bigger the multiplier, the further its hole from the ball and the smaller its cup, and the
// small ones sit near the line to the big ones - so a ball heading for ×16 that drops into ×2 on
// the way reads as the small hole getting in the way. There is no hole for ×0: ×0 is a putt that
// finds no hole at all - round a rim and out, stopped on a rim, past every cup, into the pond, off
// the course, or snatched on the move by a squirrel that carries the ball off into the trees.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the stroke: the
// ball's line is drawn backwards from it, so the putt only shows it. Where the holes stand and which
// way the ball rolls change nothing of the chances.
//
// Sound (Sfx below, synthesised like the rest): the club through the air, the tock of the putter,
// grass under the ball, a tick as it brushes another cup's liner, the rattle round a rim and the
// hollow plunk at the bottom, a splash with bubbles, leaves.
//
// window.AuctionLuckAnimations.golf(stage, roll, { labels, muted, donor }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const W = 800;
  const H = 480;
  const BALL_R = 7;
  const GREEN = { x: 455, y: 250, rx: 315, ry: 195 };
  const START = { x: 215, y: 300 };
  const GOLFER = { x: 178, y: 318, h: 150 };
  const SWING_MS = 1300;
  const DROP_MS = 550;
  const SETTLE_MS = 1100;
  const HANG_MS = 1500;
  const SQ_K = 1.45; // the squirrel is drawn larger than life next to the ball, as a cartoon would
  const S = window.AuctionLuckSound;
  const K = window.AuctionLuckKit;
  const rnd = Math.random;

  // Golf's own sounds, built on the shared context (AuctionLuckSound.raw) because a putt is made of
  // sounds the shared voices cannot shape: the putter's soft tock, grass under a rolling ball, the
  // plastic of a cup liner, the hollow plunk at the bottom of the cup, water, leaves. Each is a few
  // short layers: a filtered noise burst for the contact and a decaying tone for what rings after it.
  const Sfx = (() => {
    const ready = () => (S.raw ? S.raw() : null);
    const at0 = (a, delay = 0) => a.c.currentTime + delay;
    // A gain envelope from `at`: up to `peak` in `attack` s, then down over `decay` s.
    function env(a, at, peak, attack, decay) {
      const g = a.c.createGain();
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), at + attack);
      g.gain.exponentialRampToValueAtTime(0.0001, at + attack + decay);
      g.connect(a.out);
      return g;
    }
    function noiseSrc(a, at, len) {
      const src = a.c.createBufferSource();
      src.buffer = a.noise;
      src.loop = true;
      src.start(at, rnd() * 0.8);
      src.stop(at + len + 0.05);
      return src;
    }
    function burst(a, at, { type = "bandpass", freq = 1000, to = 0, q = 1, peak = 0.3, attack = 0.002, decay = 0.05 }) {
      const f = a.c.createBiquadFilter();
      f.type = type;
      f.frequency.setValueAtTime(freq, at);
      if (to) f.frequency.exponentialRampToValueAtTime(to, at + attack + decay);
      f.Q.value = q;
      noiseSrc(a, at, attack + decay).connect(f).connect(env(a, at, peak, attack, decay));
    }
    function ping(a, at, { type = "sine", freq, to = 0, peak = 0.2, attack = 0.002, decay = 0.1 }) {
      const o = a.c.createOscillator();
      o.type = type;
      o.frequency.setValueAtTime(freq, at);
      if (to) o.frequency.exponentialRampToValueAtTime(to, at + attack + decay);
      o.connect(env(a, at, peak, attack, decay));
      o.start(at);
      o.stop(at + attack + decay + 0.05);
    }

    // The club through the air: band-passed noise rising and falling in pitch and loudness.
    function swoosh(ms, top, peak) {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      const d = ms / 1000;
      const f = a.c.createBiquadFilter();
      f.type = "bandpass";
      f.Q.value = 2.2;
      f.frequency.setValueAtTime(top * 0.25, t);
      f.frequency.linearRampToValueAtTime(top, t + d * 0.65);
      f.frequency.linearRampToValueAtTime(top * 0.35, t + d);
      const g = a.c.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + d * 0.65);
      g.gain.linearRampToValueAtTime(0.0001, t + d);
      g.connect(a.out);
      noiseSrc(a, t, d).connect(f).connect(g);
    }
    // A putter on the ball: a short dull tock, the ball's own ring, a soft body under it.
    function putt(power) {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      burst(a, t, { freq: 2400, q: 1.3, peak: 0.12 + 0.3 * power, decay: 0.022 });
      ping(a, t, { type: "triangle", freq: 1150, to: 930, peak: 0.1 + 0.06 * power, decay: 0.05 });
      ping(a, t, { freq: 200, to: 140, peak: 0.16, decay: 0.06 });
    }
    // A beginner's full whack: a sharp crack, then the turf it took with it.
    function thwack() {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      burst(a, t, { freq: 3400, q: 0.9, peak: 0.5, decay: 0.03 });
      ping(a, t, { type: "triangle", freq: 880, to: 560, peak: 0.16, decay: 0.07 });
      burst(a, t + 0.01, { type: "lowpass", freq: 900, to: 300, q: 0.7, peak: 0.32, attack: 0.006, decay: 0.16 });
    }
    // The ball whistling away and fading.
    function flight(ms) {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      burst(a, t, { freq: 2300, to: 800, q: 5, peak: 0.07, attack: 0.05, decay: ms / 1000 });
    }
    // Grass under the ball: a low grainy rumble and a faint brush of blades, both following speed
    // with a little unevenness, as a green is never quite smooth.
    function roller() {
      const low = S.loop({ filter: "bandpass", freq: 320, q: 0.9, gain: 0.07 });
      const hiss = S.loop({ filter: "highpass", freq: 3500, gain: 0.012 });
      return {
        set(speed) {
          low.set(speed * (0.75 + rnd() * 0.5), 170 + 260 * speed);
          hiss.set(speed * (0.5 + rnd() * 0.9), 3000 + 1500 * speed);
        },
        stop() {
          low.stop();
          hiss.stop();
        },
      };
    }
    // The ball brushing a cup's plastic liner on its way past.
    function tick() {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      burst(a, t, { freq: 3700, q: 6, peak: 0.14, decay: 0.016 });
      ping(a, t, { freq: 2900, peak: 0.03, decay: 0.04 });
    }
    // Round the rim: irregular plastic clicks, now and then with a ring of the metal under it.
    function rattle() {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      burst(a, t, { freq: 2700 + rnd() * 1000, q: 5, peak: 0.1 + rnd() * 0.08, decay: 0.018 });
      if (rnd() < 0.4) ping(a, t, { freq: 2300 + rnd() * 600, peak: 0.025, decay: 0.06 });
    }
    // Into the cup: a fast ball first knocks the back wall; then the fall and a hollow plunk at the
    // bottom, with two smaller bounces after it.
    function drop(fast) {
      const a = ready();
      if (!a) return;
      let t = at0(a);
      if (fast) {
        burst(a, t, { freq: 3000, q: 3, peak: 0.28, decay: 0.02 });
        ping(a, t, { freq: 2100, peak: 0.05, decay: 0.04 });
        t += 0.07;
      }
      t += 0.08;
      [[0, 1], [0.11, 0.45], [0.19, 0.2]].forEach(([dt, k]) => {
        burst(a, t + dt, { freq: 700, q: 2.5, peak: 0.32 * k, decay: 0.04 });
        ping(a, t + dt, { freq: 430, to: 380, peak: 0.2 * k, decay: 0.2 });
        ping(a, t + dt, { freq: 130, to: 90, peak: 0.25 * k, decay: 0.08 });
      });
    }
    // Into the pond: the slap of the water closing, its body, bubbles coming up, drops falling back.
    function splash() {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      burst(a, t, { type: "lowpass", freq: 5200, to: 450, q: 0.7, peak: 0.5, attack: 0.004, decay: 0.45 });
      burst(a, t, { freq: 260, q: 1, peak: 0.3, decay: 0.15 });
      for (let i = 0; i < 9; i++) {
        const dt = 0.06 + rnd() * 0.75;
        const f = 260 + rnd() * 380;
        ping(a, t + dt, { freq: f, to: f * 2.6, peak: 0.08 * (1 - dt), attack: 0.004, decay: 0.05 });
      }
      for (let i = 0; i < 6; i++) {
        const f = 1400 + rnd() * 1600;
        ping(a, t + 0.25 + rnd() * 0.6, { freq: f, to: f * 1.3, peak: 0.025, decay: 0.03 });
      }
    }
    // Off the course: through the leaves, a knock on a branch, then two faint bounces somewhere far.
    function trees() {
      const a = ready();
      if (!a) return;
      const t = at0(a, 0.1);
      for (let i = 0; i < 8; i++) burst(a, t + i * 0.045 + rnd() * 0.02, { type: "highpass", freq: 2600, q: 0.7, peak: 0.12 * (1 - i / 9), decay: 0.05 });
      ping(a, t + 0.09, { type: "triangle", freq: 240, to: 200, peak: 0.1, decay: 0.05 });
      burst(a, t + 0.09, { freq: 900, q: 2, peak: 0.12, decay: 0.03 });
      ping(a, t + 0.75, { freq: 110, to: 80, peak: 0.05, decay: 0.06 });
      ping(a, t + 1.0, { freq: 110, to: 80, peak: 0.025, decay: 0.05 });
    }
    // A squirrel's feet: two soft pats, the front paws and then the hind ones.
    function patter() {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      burst(a, t, { type: "lowpass", freq: 900, q: 0.7, peak: 0.05, decay: 0.02 });
      burst(a, t + 0.035, { type: "lowpass", freq: 700, q: 0.7, peak: 0.04, decay: 0.02 });
    }
    // Its scolding chatter: quick dry "chuk"s and a squeak at the end.
    function chatter(n) {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      let at = t;
      for (let i = 0; i < n; i++) {
        burst(a, at, { freq: 2400 + rnd() * 700, q: 4, peak: 0.09, decay: 0.022 });
        ping(a, at, { type: "triangle", freq: 1800 + rnd() * 300, to: 1150, peak: 0.045, decay: 0.03 });
        at += 0.065 + rnd() * 0.02;
      }
      ping(a, at + 0.03, { freq: 3300, to: 2500, peak: 0.035, attack: 0.01, decay: 0.08 });
    }
    // Leaves closing behind it.
    function rustle() {
      const a = ready();
      if (!a) return;
      const t = at0(a);
      for (let i = 0; i < 6; i++) burst(a, t + i * 0.05 + rnd() * 0.02, { type: "highpass", freq: 2800, q: 0.7, peak: 0.07 * (1 - i / 7), decay: 0.05 });
    }
    return { swoosh, putt, thwack, flight, roller, tick, rattle, drop, splash, trees, patter, chatter, rustle };
  })();

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const norm = (a, b) => {
    const l = dist(a, b) || 1;
    return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
  };
  const bez = (a, c, b, t) => ({
    x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * c.x + t * t * b.x,
    y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * c.y + t * t * b.y,
  });
  // The control point of a quadratic curve from a to b that passes through p at parameter t.
  function through(a, p, b, t) {
    const u = 1 - t;
    return { x: (p.x - u * u * a.x - t * t * b.x) / (2 * u * t), y: (p.y - u * u * a.y - t * t * b.y) / (2 * u * t) };
  }
  // A curve from a to b bent sideways by `bend` pixels at the middle.
  function bent(a, b, bend) {
    const d = norm(a, b);
    return { x: (a.x + b.x) / 2 - d.y * bend, y: (a.y + b.y) / 2 + d.x * bend };
  }
  function sample(a, c, b, t1 = 1, n = 100) {
    const out = [];
    for (let i = 0; i <= n; i++) out.push(bez(a, c, b, (t1 * i) / n));
    return out;
  }
  // Rounds the corners where two pieces of a path meet (Chaikin), keeping both ends.
  function smooth(pts, times = 2) {
    for (let k = 0; k < times; k++) {
      const out = [pts[0]];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        out.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 }, { x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
      }
      out.push(pts[pts.length - 1]);
      pts = out;
    }
    return pts;
  }
  // A path walked by distance: at(d) is the point d pixels along it.
  function polyline(pts) {
    const acc = [0];
    for (let i = 1; i < pts.length; i++) acc.push(acc[i - 1] + dist(pts[i - 1], pts[i]));
    const len = acc[acc.length - 1];
    function at(d) {
      d = Math.max(0, Math.min(len, d));
      let lo = 0;
      let hi = acc.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (acc[mid] <= d) lo = mid;
        else hi = mid;
      }
      const seg = acc[hi] - acc[lo] || 1;
      const f = (d - acc[lo]) / seg;
      return { x: pts[lo].x + (pts[hi].x - pts[lo].x) * f, y: pts[lo].y + (pts[hi].y - pts[lo].y) * f };
    }
    return { pts, len, at };
  }
  // Share of the path covered at time share `u` for a ball slowing evenly from full speed to `end`
  // of it: 0 dies into the cup or stops, 0.5 is still running when the cup catches it.
  const covered = (u, end) => (u - ((1 - end) * u * u) / 2) / (1 - (1 - end) / 2);

  // The green's edge wobbles a little, as a real one is cut: radius factor at angle a.
  const edge = (a) => 1 + 0.05 * Math.sin(a * 3 + 0.7) + 0.03 * Math.sin(a * 5 + 2.1);
  function onGreen(p, margin) {
    const dx = (p.x - GREEN.x) / (GREEN.rx - margin);
    const dy = (p.y - GREEN.y) / (GREEN.ry - margin);
    return Math.hypot(dx, dy) < edge(Math.atan2(dy, dx)) * 0.98;
  }
  const inPond = (p) => Math.hypot((p.x - 95) / 155, (p.y - 430) / 90) < 1;
  const onCanvas = (p, m) => p.x > m && p.x < W - m && p.y > m && p.y < H - m;

  // How near a path comes to touching any cup but `except`: the gap between ball and cup edge.
  function clearance(pts, holes, except) {
    let min = Infinity;
    for (const h of holes) {
      if (h === except) continue;
      for (const p of pts) min = Math.min(min, dist(p, h) - h.r - BALL_R);
    }
    return min;
  }
  // The most nerve-racking of the clean lines: the one that shaves another cup closest.
  const tension = (gap) => Math.min(gap, 40) + rnd() * 8;
  // A hole to aim at, the big ones more often: that is where a donor would aim.
  const tempting = (holes) => holes[Math.min(holes.length - 1, Math.floor(Math.sqrt(rnd()) * holes.length))];

  // One hole per multiplier above zero, ranked by multiplier: the further down the lane, the bigger
  // the multiplier and the smaller the cup. Neighbours alternate sides of the lane and the near
  // ones keep close to it, so they stand in the way of the far ones.
  function layout(odds) {
    const ranked = odds
      .map((o, i) => ({ i, m: o.m, w: o.w }))
      .filter((o) => o.w > 0 && o.m > 0)
      .sort((a, b) => a.m - b.m || a.i - b.i);
    const n = ranked.length;
    let best = [];
    let bestBad = Infinity;
    for (let attempt = 0; attempt < 120 && bestBad > 0; attempt++) {
      const spread = Math.min(170, 40 + attempt * 1.5);
      const a0 = -0.09 + (rnd() - 0.5) * 0.12;
      const dir = { x: Math.cos(a0), y: Math.sin(a0) };
      const first = rnd() < 0.5 ? 1 : -1;
      const holes = ranked.map((o, k) => {
        const f = n > 1 ? k / (n - 1) : 0.5;
        const d = 150 + Math.pow(f, 0.9) * 340 + (rnd() - 0.5) * 24;
        const side = n === 1 ? 0 : k % 2 ? first : -first;
        const lat = side * spread * (0.3 + 0.7 * f) * (0.55 + 0.45 * rnd());
        return { x: START.x + dir.x * d - dir.y * lat, y: START.y + dir.y * d + dir.x * lat, index: o.i, m: o.m, rank: k, r: n > 1 ? 15 - 5 * f : 13 };
      });
      let bad = 0;
      for (const h of holes) if (!onGreen(h, 34)) bad += 2;
      for (let a = 0; a < holes.length; a++)
        for (let b = a + 1; b < holes.length; b++) if (dist(holes[a], holes[b]) < holes[a].r + holes[b].r + 44) bad++;
      if (bad < bestBad) {
        best = holes;
        bestBad = bad;
      }
    }
    return best;
  }

  // Into the rolled hole. With a bigger hole further on, the line is aimed at that one and the
  // rolled cup catches the ball on its way, still running; into the biggest it dies in at walking
  // pace. Either way the line shaves another cup if it can.
  function planHit(holes, goal, noHang) {
    const bigger = holes.filter((h) => h.rank > goal.rank);
    let best = null;
    for (let k = 0; k < 160; k++) {
      let pts;
      let aim;
      let fast = false;
      if (bigger.length && k < 60) {
        const decoy = rnd() < 0.5 ? bigger[bigger.length - 1] : bigger[Math.floor(rnd() * bigger.length)];
        const t0 = 0.45 + rnd() * 0.35;
        const c = through(START, goal, decoy, t0);
        const mid = { x: (START.x + decoy.x) / 2, y: (START.y + decoy.y) / 2 };
        if (dist(c, mid) > 0.6 * dist(START, decoy)) continue;
        pts = sample(START, c, decoy, t0);
        aim = sample(START, c, decoy);
        fast = true;
      } else {
        const c = bent(START, goal, (rnd() - 0.5) * (k < 100 ? 0.7 : 1.3) * dist(START, goal));
        pts = aim = sample(START, c, goal);
      }
      if (!pts.every((p) => onGreen(p, 4))) continue;
      const gap = clearance(pts.slice(0, -3), holes, goal);
      if (gap < 2) continue;
      const score = tension(gap);
      // A line aimed past the rolled cup at a bigger one wins over any other.
      if (!best || fast > best.fast || (fast === best.fast && score < best.score)) best = { pts, aim, fast, score };
    }
    if (!best) best = { pts: sample(START, bent(START, goal, 0), goal), fast: false };
    const shot = { kind: "hit", path: polyline(best.pts), aim: best.aim || best.pts, end: best.fast ? 0.5 : 0, ms: best.fast ? 2700 : 3400 };
    // Now and then the ball stops dead on the rolled cup's edge and only drops after a pause.
    return (!noHang && rnd() < 0.35 && toLip(shot, goal, "hit")) || shot;
  }

  // Cuts a line short where the ball reaches a cup's edge: it slows to a stop there, half over
  // the hole - and then drops (a hit) or stays (×0, "hang").
  function toLip(shot, hole, kind) {
    const pts = shot.path.pts;
    const i = pts.findIndex((p) => dist(p, hole) <= hole.r + 3);
    if (i < 10) return null;
    const cut = pts.slice(0, i + 1);
    return { ...shot, kind, path: polyline(cut), end: 0, ms: 3600, hang: hole, rest: cut[cut.length - 1] };
  }

  // ×0, the cruellest way: the ball reaches a cup, runs round its rim and spins out.
  function planLip(holes) {
    for (let k = 0; k < 80; k++) {
      const target = tempting(holes);
      const side = rnd() < 0.5 ? 1 : -1;
      const d = norm(START, target);
      const graze = { x: target.x - d.y * side * target.r * 0.7, y: target.y + d.x * side * target.r * 0.7 };
      const aim = sample(START, bent(START, graze, (rnd() - 0.5) * 0.5 * dist(START, graze)), graze, 1, 140);
      const cut = aim.findIndex((p) => dist(p, target) <= target.r + 1);
      if (cut < 10) continue;
      const approach = aim.slice(0, cut + 1);
      const e = approach[approach.length - 1];
      const v = norm(approach[approach.length - 5], e);
      const th = Math.atan2(e.y - target.y, e.x - target.x);
      const turn = -Math.sin(th) * v.x + Math.cos(th) * v.y >= 0 ? 1 : -1;
      const sweep = (2.4 + rnd() * 2.4) * turn;
      const rim = [];
      for (let i = 1; i <= 40; i++) {
        const a = th + (sweep * i) / 40;
        rim.push({ x: target.x + Math.cos(a) * (target.r + 1), y: target.y + Math.sin(a) * (target.r + 1) });
      }
      const a1 = th + sweep;
      const out = { x: -Math.sin(a1) * turn, y: Math.cos(a1) * turn };
      const from = rim[rim.length - 1];
      const len = 40 + rnd() * 50;
      const exit = [];
      for (let i = 1; i <= 20; i++) exit.push({ x: from.x + out.x * len * (i / 20), y: from.y + out.y * len * (i / 20) });
      const rest = exit[exit.length - 1];
      if (dist(rest, target) < target.r + BALL_R + 6) continue;
      if (![...approach, ...exit].every((p) => onGreen(p, 4))) continue;
      if (clearance([...approach, ...exit], holes, target) < 4) continue;
      return { kind: "lip", path: polyline(smooth([...approach, ...rim, ...exit])), aim, end: 0, ms: 4200, lip: target, rest };
    }
    return null;
  }

  // ×0: a line that slips between the cups and runs off the green.
  function planPast(holes, onGreenEnd) {
    const pool = holes.length ? holes : [{ x: 600, y: 250, r: 13 }];
    let best = null;
    for (let k = 0; k < 80; k++) {
      const target = tempting(pool);
      const side = rnd() < 0.5 ? 1 : -1;
      const d = norm(START, target);
      const gap = target.r + BALL_R + 4 + rnd() * 12;
      const by = { x: target.x - d.y * side * gap, y: target.y + d.x * side * gap };
      const reach = 50 + rnd() * 100;
      const end = { x: by.x + d.x * reach - d.y * side * rnd() * 30, y: by.y + d.y * reach + d.x * side * rnd() * 30 };
      const c = through(START, by, end, 0.72 + rnd() * 0.12);
      if (dist(c, { x: (START.x + end.x) / 2, y: (START.y + end.y) / 2 }) > 0.5 * dist(START, end)) continue;
      const pts = sample(START, c, end, 1, 120);
      if (!pts.every((p) => onCanvas(p, 24) && !inPond(p))) continue;
      if (onGreenEnd && (!onGreen(end, 50) || dist(end, START) < 170)) continue;
      const g = clearance(pts, holes, null);
      if (g < 2) continue;
      const score = tension(g);
      if (!best || score < best.score) best = { pts, score };
    }
    if (!best) return null;
    return { kind: "past", path: polyline(best.pts), aim: best.pts, end: 0, ms: 3400, rest: best.pts[best.pts.length - 1] };
  }

  // ×0, a beginner's stroke: the putter digs in and the ball flies - into the pond or off the course.
  function planShank(holes, kind) {
    const to = kind === "water" ? { x: 60 + rnd() * 80, y: 405 + rnd() * 35 } : rnd() < 0.5 ? { x: 300 + rnd() * 380, y: -130 } : { x: W + 130, y: 60 + rnd() * 300 };
    const target = holes.length ? holes[holes.length - 1] : GREEN;
    const aim = sample(START, bent(START, target, 0), target);
    return { kind, fly: { from: START, to, peak: kind === "water" ? 60 + rnd() * 30 : 150 + rnd() * 60 }, aim, ms: kind === "water" ? 1100 : 1500 };
  }

  // The trees a squirrel lives in: round the right of the course, away from the golfer.
  const SQUIRREL_TREES = [{ x: 760, y: 60 }, { x: 700, y: 18 }, { x: 772, y: 300 }, { x: 765, y: 440 }, { x: 640, y: 466 }, { x: 330, y: 466 }];

  // ×0, by a squirrel: the putt runs at the biggest multiplier, and a squirrel darts out of the
  // trees and snatches the ball on the move - it took it for a nut - then carries it off to another
  // tree. Planned from the catch backwards: where the ball is at that moment, and a tree close
  // enough for the squirrel to get there in time without having come out before the stroke.
  const SQUIRREL_SPEED = 0.42; // px per ms on the dash in
  function planSquirrel(holes) {
    if (!holes.length) return null;
    const target = holes.length > 1 && rnd() < 0.3 ? holes[holes.length - 2] : holes[holes.length - 1];
    const shot = planHit(holes, target, true);
    for (let k = 0; k < 40; k++) {
      const share = 0.5 + rnd() * 0.22;
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 30; i++) {
        const mid = (lo + hi) / 2;
        if (covered(mid, shot.end) < share) lo = mid;
        else hi = mid;
      }
      const catchAt = hi * shot.ms;
      const ball = shot.path.at(share * shot.path.len);
      if (clearance([ball], holes, null) < 10) continue;
      const near = SQUIRREL_TREES.slice().sort((a, b) => dist(a, ball) - dist(b, ball)).slice(0, 4);
      for (const from of near.sort(() => rnd() - 0.5)) {
        const face = ball.x >= from.x ? 1 : -1;
        const stand = { x: ball.x - face * 26 * SQ_K, y: ball.y + BALL_R - 1 };
        const runMs = dist(from, stand) / SQUIRREL_SPEED;
        if (catchAt - runMs < 250) continue;
        const others = SQUIRREL_TREES.filter((t) => t !== from).sort((a, b) => dist(a, stand) - dist(b, stand));
        const to = others[Math.floor(rnd() * 2)];
        return { ...shot, kind: "squirrel", rest: ball, squirrel: { from, stand, face, ball, catchAt, share, runMs, to } };
      }
    }
    return null;
  }

  function planMiss(holes) {
    const u = rnd();
    let p = null;
    if (holes.length && u < 0.22) p = planLip(holes);
    else if (holes.length && u < 0.36) {
      const target = tempting(holes);
      p = toLip(planHit(holes, target), target, "hang");
    } else if (u < 0.5) p = planSquirrel(holes);
    else if (u < 0.64) p = planPast(holes);
    else if (u < 0.84) p = planShank(holes, "water");
    else p = planShank(holes, "out");
    return p || planPast(holes) || planShank(holes, "water");
  }

  // The course around the green, painted once: rough with texture, trees, a pond, a bunker, the
  // green with mowing stripes, a fringe and the light falling across it.
  let COURSE = null;
  function paintCourse() {
    const c = document.createElement("canvas");
    c.width = W * 2;
    c.height = H * 2;
    const g = c.getContext("2d");
    g.scale(2, 2);
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

    const rough = g.createLinearGradient(0, 0, W, H);
    rough.addColorStop(0, "#1f5a2c");
    rough.addColorStop(1, "#174822");
    g.fillStyle = rough;
    g.fillRect(0, 0, W, H);
    for (let i = 0; i < 2600; i++) {
      g.fillStyle = rnd() < 0.5 ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.09)";
      g.fillRect(rnd() * W, rnd() * H, 1 + rnd() * 2, 1 + rnd() * 3);
    }

    // The pond, bottom left.
    g.save();
    g.beginPath();
    g.ellipse(95, 430, 150, 85, -0.2, 0, Math.PI * 2);
    g.fillStyle = "#5b4a2a";
    g.fill();
    g.beginPath();
    g.ellipse(95, 432, 138, 75, -0.2, 0, Math.PI * 2);
    const water = g.createRadialGradient(70, 410, 10, 95, 432, 140);
    water.addColorStop(0, "#38bdf8");
    water.addColorStop(1, "#0c4a6e");
    g.fillStyle = water;
    g.fill();
    g.strokeStyle = "rgba(255,255,255,0.35)";
    g.lineWidth = 1.5;
    for (const [x, y, r] of [[60, 410, 22], [120, 445, 14], [150, 420, 9]]) {
      g.beginPath();
      g.ellipse(x, y, r, r * 0.35, -0.2, 0, Math.PI * 2);
      g.stroke();
    }
    g.restore();

    // The green.
    g.save();
    g.beginPath();
    for (let i = 0; i <= 64; i++) {
      const a = (i / 64) * Math.PI * 2;
      const f = edge(a);
      const x = GREEN.x + Math.cos(a) * GREEN.rx * f;
      const y = GREEN.y + Math.sin(a) * GREEN.ry * f;
      if (i) g.lineTo(x, y);
      else g.moveTo(x, y);
    }
    g.closePath();
    g.shadowColor = "rgba(0,0,0,0.35)";
    g.shadowBlur = 18;
    g.fillStyle = "#2f8f3e";
    g.fill();
    g.shadowBlur = 0;
    g.lineWidth = 14;
    g.strokeStyle = "#2a7a37"; // the fringe
    g.stroke();
    g.clip();
    // Mowing: a checker of two stripe directions.
    for (let x = -H; x < W + H; x += 30) {
      g.fillStyle = Math.round(x / 30) % 2 ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)";
      g.beginPath();
      g.moveTo(x, 0);
      g.lineTo(x + 15, 0);
      g.lineTo(x + 15 + H * 0.6, H);
      g.lineTo(x + H * 0.6, H);
      g.closePath();
      g.fill();
    }
    for (let i = 0; i < 1800; i++) {
      g.fillStyle = rnd() < 0.5 ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.05)";
      g.fillRect(GREEN.x - GREEN.rx + rnd() * GREEN.rx * 2, GREEN.y - GREEN.ry + rnd() * GREEN.ry * 2, 1, 1);
    }
    const light = g.createRadialGradient(560, 140, 20, 520, 220, 420);
    light.addColorStop(0, "rgba(217,249,157,0.28)");
    light.addColorStop(1, "rgba(0,0,0,0.18)");
    g.fillStyle = light;
    g.fillRect(0, 0, W, H);
    g.restore();

    // The bunker, top left of the green.
    g.save();
    g.beginPath();
    g.ellipse(205, 120, 80, 42, 0.35, 0, Math.PI * 2);
    g.fillStyle = "#c9b27c";
    g.fill();
    g.beginPath();
    g.ellipse(208, 124, 72, 35, 0.35, 0, Math.PI * 2);
    const sand = g.createRadialGradient(200, 112, 6, 208, 124, 80);
    sand.addColorStop(0, "#fdf6dd");
    sand.addColorStop(1, "#e3cf98");
    g.fillStyle = sand;
    g.fill();
    for (let i = 0; i < 260; i++) {
      g.fillStyle = "rgba(120,90,40,0.25)";
      const a = rnd() * Math.PI * 2;
      const r = Math.sqrt(rnd());
      g.fillRect(208 + Math.cos(a) * 66 * r, 124 + Math.sin(a) * 30 * r, 1, 1);
    }
    g.restore();

    // Trees round the edge: a shadow, then a canopy lit from the top right.
    const trees = [[40, 60, 46], [110, 20, 38], [760, 50, 52], [700, 10, 34], [775, 300, 44], [770, 440, 50], [640, 470, 36], [20, 250, 40], [330, 470, 30]];
    for (const [x, y, r] of trees) {
      g.beginPath();
      g.ellipse(x - r * 0.35, y + r * 0.45, r, r * 0.8, 0, 0, Math.PI * 2);
      g.fillStyle = "rgba(0,0,0,0.3)";
      g.fill();
    }
    for (const [x, y, r] of trees) {
      for (const [ox, oy, f] of [[0, 0, 1], [-r * 0.35, r * 0.2, 0.7], [r * 0.3, -r * 0.25, 0.6]]) {
        const leaf = g.createRadialGradient(x + ox + r * 0.3 * f, y + oy - r * 0.3 * f, 2, x + ox, y + oy, r * f);
        leaf.addColorStop(0, "#4ade80");
        leaf.addColorStop(0.6, "#15803d");
        leaf.addColorStop(1, "#0b3d1b");
        g.beginPath();
        g.arc(x + ox, y + oy, r * f, 0, Math.PI * 2);
        g.fillStyle = leaf;
        g.fill();
      }
    }
    return c;
  }

  function play(stage, roll, opts = {}) {
    S.setMuted(opts.muted && opts.muted());
    const labels = opts.labels || {};
    const holes = layout(roll.odds);
    const goal = holes.find((h) => h.index === roll.index) || null;
    const shot = goal ? planHit(holes, goal) : planMiss(holes);
    const flying = !!shot.fly;
    if (!COURSE) COURSE = paintCourse();

    const wrap = document.createElement("div");
    wrap.className = "luck-golf";
    const { el, g } = K.canvas("luck-golf-green", W, H);
    const note = document.createElement("div");
    note.className = "luck-canvas-note";
    note.textContent = labels.golfAim || "";
    wrap.append(el, note);
    stage.replaceChildren(wrap);

    let rolling = null;
    let state = "swing";
    let finished = false;
    let lastRattle = 0;
    let whooshed = false;
    let swung = false;
    let landedAt = null; // where a ×0 ends up: the ball's rest, the splash, the edge it flew over
    const shaved = new Set();
    const trail = [];
    const drops = [];

    function drawHole(h, win, now) {
      // Cup: a white liner rim and depth inside.
      g.beginPath();
      g.arc(h.x, h.y, h.r + 2.5, 0, Math.PI * 2);
      g.fillStyle = "#f1f5f9";
      g.fill();
      const cup = g.createRadialGradient(h.x - 3, h.y - 4, 2, h.x, h.y, h.r);
      cup.addColorStop(0, "#020403");
      cup.addColorStop(1, "#1d2b20");
      g.beginPath();
      g.arc(h.x, h.y, h.r, 0, Math.PI * 2);
      g.fillStyle = cup;
      g.fill();
      if (win) {
        g.beginPath();
        g.arc(h.x, h.y, h.r + 10 + Math.sin(now / 150) * 3, 0, Math.PI * 2);
        g.strokeStyle = "rgba(253,224,71,0.8)";
        g.lineWidth = 3;
        g.stroke();
      }
      // The pin's shadow on the grass, then the pin and the cloth with the multiplier.
      g.strokeStyle = "rgba(0,0,0,0.3)";
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(h.x, h.y);
      g.lineTo(h.x + 40, h.y + 22);
      g.stroke();
      const c = K.colors(h.m);
      g.strokeStyle = "#f8fafc";
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(h.x, h.y);
      g.lineTo(h.x + 10, h.y - 66);
      g.stroke();
      const wave = Math.sin(now / 260 + h.x) * 3;
      g.beginPath();
      g.moveTo(h.x + 10, h.y - 66);
      g.quadraticCurveTo(h.x + 36, h.y - 62 + wave, h.x + 62, h.y - 56 + wave);
      g.lineTo(h.x + 8, h.y - 40);
      g.closePath();
      g.fillStyle = win ? "#fde047" : c.edge;
      g.shadowColor = "rgba(0,0,0,0.4)";
      g.shadowBlur = 6;
      g.fill();
      g.shadowBlur = 0;
      g.fillStyle = win ? "#422006" : "#111827";
      g.font = "900 15px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(`×${h.m}`, h.x + 30, h.y - 53 + wave / 2);
    }

    // The ball `lift` pixels above the grass: the shadow stays on the ground and fades, the ball
    // rises and grows towards the camera.
    function drawBall(p, scale = 1, lift = 0) {
      const sh = Math.max(0.35, 1 - lift / 260);
      g.beginPath();
      g.ellipse(p.x + 3, p.y + 4, BALL_R * scale * sh, BALL_R * 0.7 * scale * sh, 0, 0, Math.PI * 2);
      g.fillStyle = `rgba(0,0,0,${0.35 * sh})`;
      g.fill();
      const big = scale * (1 + lift / 140);
      const q = { x: p.x, y: p.y - lift };
      const grad = g.createRadialGradient(q.x - 2 * big, q.y - 2 * big, 1, q.x, q.y, BALL_R * big);
      grad.addColorStop(0, "#ffffff");
      grad.addColorStop(1, "#cbd5e1");
      g.beginPath();
      g.arc(q.x, q.y, BALL_R * big, 0, Math.PI * 2);
      g.fillStyle = grad;
      g.fill();
    }

    // The donor with the putter. `phi` swings the club about the hands: negative = back.
    function drawGolfer(phi) {
      const body = K.stickman(g, {
        x: GOLFER.x,
        y: GOLFER.y,
        h: GOLFER.h,
        lean: 0.22,
        armR: [1.05 + phi * 0.5, 1.2 + phi * 0.7],
        armL: [0.95 + phi * 0.5, 1.15 + phi * 0.7],
        legs: [1.85, 1.3],
      });
      const hand = { x: (body.handL.x + body.handR.x) / 2, y: (body.handL.y + body.handR.y) / 2 };
      const rest = Math.atan2(START.y + 2 - hand.y, START.x - 11 - hand.x);
      const len = Math.hypot(START.x - 11 - hand.x, START.y + 2 - hand.y);
      const a = rest - phi;
      const head = { x: hand.x + Math.cos(a) * len, y: hand.y + Math.sin(a) * len };
      g.strokeStyle = "#cbd5e1";
      g.lineWidth = 3;
      g.lineCap = "round";
      g.beginPath();
      g.moveTo(hand.x, hand.y);
      g.lineTo(head.x, head.y);
      g.stroke();
      g.fillStyle = "#94a3b8";
      g.save();
      g.translate(head.x, head.y);
      g.rotate(a + Math.PI / 2);
      g.fillRect(-4, -9, 8, 18);
      g.restore();
      K.nameTag(g, opts.donor, body.head.x, body.headTop.y - 6);
    }

    function drawScene(now, highlight) {
      g.drawImage(COURSE, 0, 0, W, H);
      if (trail.length > 1) {
        g.strokeStyle = "rgba(255,255,255,0.22)";
        g.lineWidth = 3;
        g.beginPath();
        g.moveTo(trail[0].x, trail[0].y);
        trail.forEach((p) => g.lineTo(p.x, p.y));
        g.stroke();
      }
      holes.forEach((h) => drawHole(h, highlight && h === goal, now));
    }

    // The read of the putt: a dotted line along the first part of where the donor aims.
    function drawAimLine(alpha) {
      g.save();
      g.setLineDash([4, 7]);
      g.strokeStyle = `rgba(255,255,255,${alpha})`;
      g.lineWidth = 2;
      g.beginPath();
      const n = Math.max(2, Math.floor(shot.aim.length * 0.35));
      for (let i = 0; i < n; i++) {
        const p = shot.aim[i];
        if (i) g.lineTo(p.x, p.y);
        else g.moveTo(p.x, p.y);
      }
      g.stroke();
      g.restore();
    }

    // Splash rings and drops where the ball went in the water; `u` 0..1 over the settle.
    function drawSplash(p, u) {
      for (let i = 0; i < 3; i++) {
        const k = Math.max(0, u * 1.4 - i * 0.2);
        if (k <= 0 || k >= 1) continue;
        g.beginPath();
        g.ellipse(p.x, p.y, 6 + k * 46, (6 + k * 46) * 0.4, -0.2, 0, Math.PI * 2);
        g.strokeStyle = `rgba(224,242,254,${0.8 * (1 - k)})`;
        g.lineWidth = 2;
        g.stroke();
      }
      const t = u * SETTLE_MS / 1000;
      for (const d of drops) {
        const y = d.vy * t + 300 * t * t;
        if (y > 0) continue;
        g.beginPath();
        g.arc(p.x + d.vx * t, p.y + y, 2.2, 0, Math.PI * 2);
        g.fillStyle = "rgba(224,242,254,0.85)";
        g.fill();
      }
    }

    // Where a ×0 ended: a red flag of ×0 on the spot.
    function drawZero(p, alpha) {
      const c = K.colors(0);
      const x = Math.max(30, Math.min(W - 30, p.x));
      const y = Math.max(40, Math.min(H - 14, p.y - 22));
      g.save();
      g.globalAlpha = alpha;
      g.fillStyle = c.fill;
      g.strokeStyle = c.edge;
      g.lineWidth = 2;
      g.beginPath();
      if (g.roundRect) g.roundRect(x - 24, y - 14, 48, 26, 9);
      else g.rect(x - 24, y - 14, 48, 26);
      g.fill();
      g.stroke();
      g.fillStyle = c.text;
      g.font = "900 16px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText("×0", x, y);
      g.restore();
    }

    const missNote = { lip: "golfLip", hang: "golfHang", squirrel: "golfSquirrel", past: "golfPast", water: "golfWater", out: "golfOut" };

    function finish() {
      if (finished) return;
      finished = true;
      if (rolling) rolling.stop();
      if (goal) {
        Sfx.drop(shot.end > 0);
        return;
      }
      note.textContent = labels[missNote[shot.kind]] || "";
      if (shot.kind === "water") {
        Sfx.splash();
        for (let i = 0; i < 12; i++) drops.push({ vx: (rnd() - 0.5) * 140, vy: -140 - rnd() * 160 });
      } else if (shot.kind === "out") {
        Sfx.trees();
      } else if (SQ) {
        Sfx.rustle();
      }
    }

    // Where a flying ball is `u` of the way: its point on the ground and how high it is.
    function flight(u) {
      const f = shot.fly;
      const k = u * 0.7 + u * (2 - u) * 0.3;
      return { p: { x: f.from.x + (f.to.x - f.from.x) * k, y: f.from.y + (f.to.y - f.from.y) * k }, lift: 4 * f.peak * u * (1 - u) };
    }
    // The last point of a flight still over the course, for the ×0 flag.
    function exitPoint() {
      let last = shot.fly.from;
      for (let i = 0; i <= 100; i++) {
        const { p } = flight(i / 100);
        if (!onCanvas(p, 26)) break;
        last = p;
      }
      return last;
    }

    // The squirrel's run for a ×0 "squirrel": where it is and what it does at each moment.
    const SQ = shot.squirrel ? squirrelRoute(shot.squirrel) : null;
    function squirrelRoute(q) {
      const away = q.to.x >= q.stand.x ? 1 : -1;
      // Times are from the stroke: hidden, then the dash in that ends where the ball is.
      const legs = [
        { k: "wait", ms: q.catchAt - q.runMs, at: q.from, face: q.face },
        { k: "run", a: q.from, b: q.stand, ms: q.runMs, face: q.face, fadeIn: true, dash: true },
        { k: "grab", ms: 180, at: q.stand, face: q.face },
        { k: "hold", ms: 1100, at: q.stand, face: q.face },
        { k: "run", a: q.stand, b: q.to, face: away, carry: true, fadeOut: true, speed: 0.36 },
      ];
      let t = 0;
      for (const l of legs) {
        if (l.ms == null) l.ms = dist(l.a, l.b) / l.speed;
        l.t0 = t;
        t += l.ms;
      }
      return { legs, total: t, catchAt: q.catchAt };
    }

    const FUR = "#c4602a";
    const FUR_DARK = "#8b3a14";
    const FUR_LIGHT = "#f0a062";
    const BELLY = "#f8e6c8";
    const blinkSeed = rnd() * 3000;

    // A red squirrel from the side, its feet on the ground at `at`, facing right when `face` is 1.
    // pose: { pitch (nose up +), stretch (-1 gathered .. 1 stretched out), lift, crouch, front, hind
    // (leg swing, + forward), up (0 on all fours .. 1 sitting up), headDown, tailWave, tailUp }.
    // Returns where its mouth and front paws are, in canvas coordinates, for the ball it carries.
    function drawSquirrel(at, face, p, alpha, now) {
      const up = p.up || 0;
      const st = (p.stretch || 0) * (1 - up);
      const pitch = (p.pitch || 0) * (1 - up) + 1.2 * up;
      const rx = 16 * (1 + 0.12 * st);
      const ry = 10 * (1 - 0.1 * st) + 0.5 * up;
      const C = { x: -5 * up, y: -(15 + (p.lift || 0) - (p.crouch || 0)) * (1 - up) - 22 * up };
      const ca = Math.cos(-pitch);
      const sa = Math.sin(-pitch);
      const B = (x, y) => ({ x: C.x + x * ca - y * sa, y: C.y + x * sa + y * ca });
      const mix = (a, b, k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
      const world = (q) => ({ x: at.x + face * q.x * SQ_K, y: at.y + q.y * SQ_K });
      const disc = (x, y, r) => {
        g.beginPath();
        g.arc(x, y, r, 0, Math.PI * 2);
        g.fill();
      };
      g.save();
      g.globalAlpha = alpha;
      g.fillStyle = "rgba(0,0,0,0.22)";
      g.beginPath();
      g.ellipse(at.x - face * 4 * SQ_K, at.y + 1, (19 + 3 * st) * SQ_K, 4 * SQ_K, 0, 0, Math.PI * 2);
      g.fill();
      g.translate(at.x, at.y);
      g.scale(face * SQ_K, SQ_K);
      g.lineCap = "round";
      g.lineJoin = "round";

      // The tail: streaming behind in an S while it runs, up along the back and curled over the
      // head when it sits. Thin at the root, full in the middle, a round tip; fur tufts on the edge.
      const T0 = B(-rx * 0.85, -ry * 0.15);
      const runShape = [[-13, -3], [-28, -14], [-27, -34], [-14, -42]];
      const sitShape = [[-9, -6], [-16, -26], [-10, -46], [6, -52]];
      const m = Math.min(1, up + (p.tailUp || 0) * 0.5);
      const wave = p.tailWave || 0;
      const knots = [T0];
      runShape.forEach((r, i) => {
        const s = sitShape[i];
        const k = (i + 1) / 4;
        knots.push({ x: T0.x + r[0] + (s[0] - r[0]) * m + wave * 0.3 * k, y: T0.y + r[1] + (s[1] - r[1]) * m + wave * k });
      });
      const P = [knots[0], ...knots, knots[knots.length - 1]];
      const tail = [];
      for (let i = 1; i < P.length - 2; i++) {
        for (let j = 0; j < 8; j++) {
          const t = j / 8;
          const cr = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (-a + 3 * b - 3 * c + d) * t * t * t);
          tail.push({ x: cr(P[i - 1].x, P[i].x, P[i + 1].x, P[i + 2].x), y: cr(P[i - 1].y, P[i].y, P[i + 1].y, P[i + 2].y) });
        }
      }
      tail.push(knots[knots.length - 1]);
      const n = tail.length;
      const rad = (i) => 2.5 + 9.5 * Math.sin(Math.PI * (0.08 + (0.75 * i) / (n - 1)));
      const normal = (i) => {
        const d = norm(tail[Math.max(0, i - 1)], tail[Math.min(n - 1, i + 1)]);
        return { x: -d.y, y: d.x };
      };
      g.fillStyle = FUR_DARK;
      tail.forEach((q, i) => disc(q.x, q.y, rad(i) + 1.6));
      for (let i = 2; i < n; i += 2) {
        const nr = normal(i);
        const r = rad(i) + Math.sin(i * 1.7 + now / 260) * 0.8;
        for (const s of [1, -1]) disc(tail[i].x + nr.x * s * r, tail[i].y + nr.y * s * r, 2.7);
      }
      g.fillStyle = FUR;
      tail.forEach((q, i) => disc(q.x, q.y, rad(i)));
      for (let i = 3; i < n; i += 3) {
        const nr = normal(i);
        const r = rad(i);
        for (const s of [1, -1]) disc(tail[i].x + nr.x * s * (r - 0.5), tail[i].y + nr.y * s * (r - 0.5), 2.2);
      }
      g.fillStyle = FUR_LIGHT;
      g.globalAlpha = alpha * 0.85;
      tail.forEach((q, i) => {
        if (i < 3) return;
        let nr = normal(i);
        if (nr.y > 0) nr = { x: -nr.x, y: -nr.y };
        disc(q.x + nr.x * rad(i) * 0.3, q.y + nr.y * rad(i) * 0.3, rad(i) * 0.45);
      });
      g.globalAlpha = alpha;

      const front = (ang, col, w) => {
        const A = B(rx * 0.45, ry * 0.5);
        const E = mix({ x: A.x + Math.sin(ang) * 11, y: A.y + Math.cos(ang) * 11 }, B(rx * 0.95 + 2, ry * 0.2), up);
        g.strokeStyle = col;
        g.lineWidth = w;
        g.beginPath();
        g.moveTo(A.x, A.y);
        g.lineTo(E.x, E.y);
        g.stroke();
        g.fillStyle = col;
        disc(E.x, E.y, 2.3);
        return E;
      };
      const hind = (ang, col) => {
        const A = B(-rx * 0.45, ry * 0.45);
        const heel = mix({ x: A.x + Math.sin(ang) * 8, y: A.y + Math.cos(ang) * 8 }, { x: C.x - 6, y: -1.5 }, up);
        g.strokeStyle = col;
        g.lineWidth = 5;
        g.beginPath();
        g.moveTo(A.x, A.y);
        g.lineTo(heel.x, heel.y);
        g.stroke();
        g.lineWidth = 3.5;
        g.beginPath();
        g.moveTo(heel.x, heel.y);
        g.lineTo(heel.x + 8, heel.y + (1 - up));
        g.stroke();
      };
      // The far legs, a step out of time with the near ones.
      front((p.front || 0) * 0.7 - 0.2, FUR_DARK, 3);
      hind((p.hind || 0) * 0.8 + 0.15, FUR_DARK);

      // The body, lit from above, with a pale belly.
      g.save();
      g.translate(C.x, C.y);
      g.rotate(-pitch);
      const shade = g.createRadialGradient(-2, -ry * 0.6, 2, 0, 0, rx * 1.1);
      shade.addColorStop(0, FUR_LIGHT);
      shade.addColorStop(0.55, FUR);
      shade.addColorStop(1, FUR_DARK);
      g.fillStyle = shade;
      g.beginPath();
      g.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
      g.fill();
      g.clip();
      g.fillStyle = BELLY;
      g.beginPath();
      g.ellipse(rx * 0.25, ry * 0.75, rx * 0.72, ry * 0.5, 0, 0, Math.PI * 2);
      g.fill();
      g.restore();
      // The haunch over the hind leg.
      const hc = B(-rx * 0.42, ry * 0.1);
      g.save();
      g.translate(hc.x, hc.y);
      g.rotate(-pitch);
      g.fillStyle = FUR;
      g.beginPath();
      g.ellipse(0, 0, 9, 8, 0, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = FUR_DARK;
      g.lineWidth = 1.2;
      g.beginPath();
      g.arc(0, 0, 8, -0.6, 1.4);
      g.stroke();
      g.restore();
      hind(p.hind || 0, FUR);
      const paw = front(p.front || 0, FUR, 3.4);

      // The head: ear with its tuft, round cheek, snout, a big dark eye that blinks now and then.
      const Hc = B(rx * 0.95, -ry * 0.7);
      const ha = -pitch * 0.15 + (p.headDown || 0);
      g.save();
      g.translate(Hc.x, Hc.y);
      g.rotate(ha);
      g.fillStyle = FUR;
      g.beginPath();
      g.moveTo(-4.5, -4.5);
      g.lineTo(-2.5, -15);
      g.lineTo(1.5, -5);
      g.closePath();
      g.fill();
      g.fillStyle = "#f4b48c";
      g.beginPath();
      g.moveTo(-3.3, -5.5);
      g.lineTo(-2.4, -12);
      g.lineTo(0, -5.5);
      g.closePath();
      g.fill();
      g.strokeStyle = FUR_DARK;
      g.lineWidth = 1.2;
      for (const [x, y] of [[-4.2, -19], [-2.4, -19.8], [-0.6, -18.6]]) {
        g.beginPath();
        g.moveTo(-2.5, -14.5);
        g.lineTo(x, y);
        g.stroke();
      }
      const face1 = g.createRadialGradient(-1, -3, 1, 0, 0, 9);
      face1.addColorStop(0, FUR_LIGHT);
      face1.addColorStop(1, FUR);
      g.fillStyle = face1;
      g.beginPath();
      g.ellipse(0, 0, 8.5, 7.5, 0, 0, Math.PI * 2);
      g.fill();
      g.beginPath();
      g.ellipse(7.5, 1.5, 4.6, 3.7, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = BELLY;
      g.beginPath();
      g.ellipse(3.5, 3.8, 5, 3.4, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "#3a1a0c";
      disc(11.7, 0.6, 1.7);
      if ((now + blinkSeed) % 2800 < 120) {
        g.strokeStyle = "#140a05";
        g.lineWidth = 1.4;
        g.beginPath();
        g.moveTo(1, -1.6);
        g.lineTo(5.4, -1.6);
        g.stroke();
      } else {
        g.fillStyle = "#140a05";
        disc(3.2, -1.8, 2.7);
        g.fillStyle = "#ffffff";
        disc(4.2, -2.8, 1);
        disc(2.6, -0.8, 0.5);
      }
      g.restore();
      g.restore();
      const mouthLocal = { x: Hc.x + Math.cos(ha) * 11 - Math.sin(ha) * 3.5, y: Hc.y + Math.sin(ha) * 11 + Math.cos(ha) * 3.5 };
      return { mouth: world(mouthLocal), paws: world({ x: paw.x + 2, y: paw.y - 3 }) };
    }

    let lastStride = 0;
    const chattered = new Set();
    // One frame of the squirrel's visit, `h` ms after the ball stopped.
    function drawSquirrelVisit(h, now) {
      const legs = SQ.legs;
      const leg = legs.find((l) => h < l.t0 + l.ms) || legs[legs.length - 1];
      const u = Math.max(0, Math.min(1, (h - leg.t0) / leg.ms));
      let pos = leg.at || leg.a;
      let pose = { headDown: 0.05, tailWave: Math.sin(now / 300) * 2, tailUp: 0.2, front: 0.1, hind: 0.2 };
      let alpha = 1;
      let hold = null; // "grab" | "paws" | "mouth"
      if (leg.k === "wait") alpha = 0;
      else if (leg.k === "run") {
        // A run is a string of bounds: the hind feet land past the front ones, the back arches,
        // then it stretches out in the air; the tail follows the body a beat late.
        // The dash in keeps its speed to the very end - it is catching a moving ball.
        const s = leg.dash ? Math.min(1, u * 1.04 - 0.04 * u * u) : 0.65 * u + 0.35 * (0.5 - 0.5 * Math.cos(Math.PI * u));
        pos = { x: leg.a.x + (leg.b.x - leg.a.x) * s, y: leg.a.y + (leg.b.y - leg.a.y) * s };
        const phase = (s * dist(leg.a, leg.b)) / (34 * SQ_K);
        const k = Math.PI * 2 * phase;
        const sk = Math.sin(k);
        pose = { pitch: -0.12 * Math.cos(k), stretch: sk, lift: Math.max(0, Math.sin(k + 0.5)) * 6, front: sk * 0.85, hind: -sk * 0.95, headDown: 0.05, tailWave: Math.sin(k - 1.3) * 5, tailUp: 0.15 + 0.25 * Math.max(0, -sk) };
        const stride = Math.floor(phase + 0.25);
        if (stride !== lastStride && u < 1) {
          lastStride = stride;
          Sfx.patter();
        }
        if (leg.fadeIn) alpha = Math.min(1, u / 0.15);
        if (leg.fadeOut) alpha = Math.min(1, (1 - u) / 0.22);
        if (leg.carry) hold = "mouth";
      } else if (leg.k === "grab") {
        // A snap of the head down onto the ball, the tail thrown up by the stop.
        pose = { pitch: -0.3, crouch: 5, headDown: 0.55, tailWave: Math.sin(h / 30) * 5 * (1 - u), tailUp: 0.6, front: 0.5, hind: 0.6 };
        hold = "grab";
        if (!chattered.has("snap")) {
          chattered.add("snap");
          Sfx.tick();
          Sfx.chatter(4);
        }
      } else if (leg.k === "hold") {
        // Sits up with the ball in its front paws, turns it, nibbles - it took it for a nut.
        const flick = u > 0.5 && u < 0.68 ? Math.sin(h / 28) * 6 : Math.sin(h / 250) * 1.5;
        pose = { up: K.ease.out(Math.min(1, u / 0.2)), headDown: -0.05 + Math.sin(h / 90) * 0.06, tailWave: flick, tailUp: 0.5, front: 0.3 };
        hold = u < 0.15 ? "mouth" : "paws";
        if (u > 0.55 && !chattered.has("hold")) {
          chattered.add("hold");
          Sfx.chatter(3);
        }
      }
      const body = drawSquirrel(pos, leg.face, pose, alpha, now);
      if (hold) {
        const to = hold === "paws" ? body.paws : body.mouth;
        const k = hold === "grab" ? K.ease.inOut(u) : 1;
        g.save();
        g.globalAlpha = alpha;
        drawBall({ x: shot.rest.x + (to.x - shot.rest.x) * k, y: shot.rest.y + (to.y - shot.rest.y) * k }, hold === "grab" ? 1 - 0.15 * k : 0.85);
        g.restore();
      }
    }

    function ending(now, u) {
      drawScene(now, !!goal);
      drawGolfer(0);
      if (shot.kind === "water") drawSplash(landedAt, u);
      else if (!goal && shot.kind !== "out" && !SQ) drawBall(landedAt);
      if (!goal) drawZero(landedAt, Math.min(1, u * 3));
    }

    const run = K.run({
      step(elapsed, dt, now) {
        if (state === "swing") {
          const u = elapsed / SWING_MS;
          // A look at the hole, the backswing, then through the ball - wildly, for a beginner's flier.
          const back = flying ? 1.05 : 0.55;
          const thru = flying ? 2 : 0.8;
          const phi = u < 0.3 ? 0 : u < 0.8 ? -back * K.ease.out((u - 0.3) / 0.5) : -back + thru * K.ease.in((u - 0.8) / 0.2);
          // A putter goes back almost silently; the club is heard coming down, a wild swing loudly.
          if (u > 0.3 && !whooshed) {
            whooshed = true;
            Sfx.swoosh(600, 700, flying ? 0.05 : 0.015);
          }
          if (u > 0.8 && !swung) {
            swung = true;
            Sfx.swoosh(260, flying ? 2200 : 1100, flying ? 0.22 : 0.04);
          }
          drawScene(now, false);
          drawAimLine(0.5 * Math.min(1, u * 3));
          drawGolfer(phi);
          drawBall(START);
          if (u >= 1) {
            state = "move";
            note.textContent = "";
            if (flying) {
              Sfx.thwack();
              Sfx.flight(shot.ms);
            } else {
              Sfx.putt(Math.min(1, shot.path.len / 480));
              rolling = Sfx.roller();
            }
          }
          return false;
        }
        const t = elapsed - SWING_MS;
        if (state === "move") {
          const u = Math.min(1, t / shot.ms);
          const swingPhi = (flying ? 1.2 : 0.25) * Math.max(0, 1 - t / 600);
          if (flying) {
            const { p, lift } = flight(u);
            drawScene(now, false);
            drawGolfer(swingPhi);
            if (onCanvas({ x: p.x, y: p.y - lift }, -20)) drawBall(p, 1, lift);
          } else {
            const p = shot.path.at(covered(u, shot.end) * shot.path.len);
            trail.push(p);
            const speed = 1 - (1 - shot.end) * u;
            rolling.set(speed);
            drawScene(now, false);
            drawGolfer(swingPhi);
            drawBall(p);
            if (SQ) {
              drawSquirrelVisit(t, now);
              if (t >= SQ.catchAt) {
                state = "squirrel";
                rolling.stop();
                return false;
              }
            }
            // Shaving another cup's edge: a tick off the liner.
            for (const h of holes) {
              if (h === goal || h === shot.hang || shaved.has(h) || dist(p, h) > h.r + BALL_R + 7) continue;
              shaved.add(h);
              Sfx.tick();
            }
            // Over the cup's edge the ball rattles round the rim.
            const rim = shot.lip ? dist(p, shot.lip) <= shot.lip.r + 3 : (goal || shot.hang) && shot.end === 0 && u > 0.92;
            if (rim && t - lastRattle > 55 + rnd() * 70) {
              lastRattle = t;
              Sfx.rattle();
            }
          }
          if (u >= 1 && shot.hang) {
            state = "hang";
            rolling.stop();
          } else if (u >= 1) {
            state = "end";
            landedAt = goal ? goal : flying ? (shot.kind === "water" ? shot.fly.to : exitPoint()) : shot.rest;
            finish();
          }
          return false;
        }
        if (state === "squirrel") {
          drawScene(now, false);
          drawGolfer(0);
          drawSquirrelVisit(Math.min(t, SQ.total), now);
          if (t >= SQ.total) {
            state = "end";
            landedAt = shot.squirrel.to;
            finish();
          }
          return false;
        }
        if (state === "hang") {
          // Stopped on the edge: it quivers, leans over the cup once, goes still - and only then
          // the verdict. A hit and a ×0 hang look the same until it.
          const h = t - shot.ms;
          const inward = norm(shot.rest, shot.hang);
          const lean = (h < HANG_MS * 0.5 ? Math.sin((h / (HANG_MS * 0.5)) * Math.PI) * 1.8 : 0) + Math.sin(h / 23) * 0.35;
          drawScene(now, false);
          drawGolfer(0);
          drawBall({ x: shot.rest.x + inward.x * lean, y: shot.rest.y + inward.y * lean });
          if (h >= HANG_MS) {
            state = "end";
            landedAt = goal || shot.rest;
            finish();
          }
          return false;
        }
        const e = SQ ? t - SQ.total : t - shot.ms - (shot.hang ? HANG_MS : 0);
        if (goal) {
          const d = Math.min(1, e / DROP_MS);
          drawScene(now, true);
          drawGolfer(0);
          // Caught at speed, the ball pops off the back of the cup before it drops.
          const pop = shot.end > 0 && d < 0.35 ? 1 + 0.25 * Math.sin((Math.PI * d) / 0.35) : 1;
          // From the edge it first tips over into the middle of the cup.
          const k = shot.hang ? Math.min(1, d / 0.3) : 1;
          const at = shot.hang ? shot.rest : goal;
          const ball = { x: at.x + (goal.x - at.x) * K.ease.in(k), y: at.y + (goal.y - at.y) * K.ease.in(k) };
          const late = shot.end > 0 ? 0.35 : shot.hang ? 0.3 : 0;
          if (d < 1) drawBall(ball, pop * (1 - Math.max(0, d - late) * 0.6));
          return e > DROP_MS + 600;
        }
        const u = Math.min(1, e / SETTLE_MS);
        ending(now, u);
        return e > SETTLE_MS + 300;
      },
      end() {
        if (!landedAt) landedAt = goal ? goal : flying ? (shot.kind === "water" ? shot.fly.to : exitPoint()) : SQ ? shot.squirrel.to : shot.rest;
        finish();
        if (SQ) {
          // The line only as far as the squirrel let the ball get.
          const upto = SQ.catchAt ? shot.squirrel.share * shot.path.len : 0;
          const part = [];
          for (let d = 0; d <= upto; d += 4) part.push(shot.path.at(d));
          trail.splice(0, trail.length, ...part);
        } else if (!flying && trail.length < shot.path.pts.length) trail.splice(0, trail.length, ...shot.path.pts);
        ending(performance.now(), 1);
      },
    });
    return run;
  }


  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.golf = play;
})();
