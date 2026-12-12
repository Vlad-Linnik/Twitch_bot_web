// The auction's luck roll as a putt: a green seen from above among trees, a pond and a bunker, one
// hole per multiplier above zero with a flag in each, and the donor - a stick figure with their name
// over the head - putting a ball that breaks along the slope.
//
// The bigger the multiplier, the further its hole from the ball and the smaller its cup, and the
// small ones sit near the line to the big ones - so a ball heading for ×16 that drops into ×2 on
// the way reads as the small hole getting in the way. There is no hole for ×0: ×0 is a putt that
// finds no hole at all - round a rim and out, past every cup, into the pond, or off the course.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the stroke: the
// ball's line is drawn backwards from it, so the putt only shows it. Where the holes stand and which
// way the ball rolls change nothing of the chances.
//
// Sound: the backswing, the click of the putter, the ball rolling on grass, a tick as it shaves
// another cup, the rattle and plonk in the cup, the splash, the rustle in the trees.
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
  const S = window.AuctionLuckSound;
  const K = window.AuctionLuckKit;
  const rnd = Math.random;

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
  function planHit(holes, goal) {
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
    return (rnd() < 0.35 && toLip(shot, goal, "hit")) || shot;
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
  function planPast(holes) {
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

  function planMiss(holes) {
    const u = rnd();
    let p = null;
    if (holes.length && u < 0.25) p = planLip(holes);
    else if (holes.length && u < 0.42) {
      const target = tempting(holes);
      p = toLip(planHit(holes, target), target, "hang");
    } else if (u < 0.6) p = planPast(holes);
    else if (u < 0.82) p = planShank(holes, "water");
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

    const missNote = { lip: "golfLip", hang: "golfHang", past: "golfPast", water: "golfWater", out: "golfOut" };

    function finish() {
      if (finished) return;
      finished = true;
      if (rolling) rolling.stop();
      if (goal) {
        if (shot.end > 0) S.tone(820, 45, { type: "square", gain: 0.06 }); // the back of the cup
        S.tone(1250, 50, { type: "triangle", gain: 0.08 });
        S.tone(980, 50, { type: "triangle", gain: 0.07, delay: 70 });
        S.tone(300, 220, { type: "sine", gain: 0.25, slide: 150, delay: 140 });
        S.noise(120, { filter: "lowpass", freq: 600, gain: 0.3, delay: 140 });
        return;
      }
      note.textContent = labels[missNote[shot.kind]] || "";
      if (shot.kind === "water") {
        S.noise(600, { filter: "lowpass", freq: 1400, slide: 300, gain: 0.45 });
        S.tone(500, 260, { type: "sine", gain: 0.12, slide: 140, delay: 40 });
        for (let i = 0; i < 12; i++) drops.push({ vx: (rnd() - 0.5) * 140, vy: -140 - rnd() * 160 });
      } else if (shot.kind === "out") {
        S.noise(380, { filter: "bandpass", freq: 2400, q: 0.6, gain: 0.08, delay: 350 }); // somewhere in the trees
        S.tone(140, 120, { type: "sine", gain: 0.08, delay: 520 });
      } else {
        S.tone(220, 260, { type: "sine", gain: 0.1, slide: 160 });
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

    function ending(now, u) {
      drawScene(now, !!goal);
      drawGolfer(0);
      if (shot.kind === "water") drawSplash(landedAt, u);
      else if (!goal && shot.kind !== "out") drawBall(landedAt);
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
          if (u > 0.3 && !whooshed) {
            whooshed = true;
            S.noise(500, { filter: "bandpass", freq: 300, slide: 900, q: 1, gain: 0.06 });
          }
          drawScene(now, false);
          drawAimLine(0.5 * Math.min(1, u * 3));
          drawGolfer(phi);
          drawBall(START);
          if (u >= 1) {
            state = "move";
            note.textContent = "";
            if (flying) {
              S.tone(700, 60, { type: "square", gain: 0.1 });
              S.noise(70, { filter: "lowpass", freq: 900, gain: 0.35 });
              S.noise(shot.ms, { filter: "bandpass", freq: 600, slide: 2400, q: 0.8, gain: 0.07 });
            } else {
              S.tone(1500, 40, { type: "square", gain: 0.08 });
              S.noise(40, { filter: "highpass", freq: 2500, gain: 0.35 });
              rolling = S.loop({ filter: "lowpass", freq: 500, gain: 0.18 });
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
            rolling.set(speed, 200 + 300 * speed);
            drawScene(now, false);
            drawGolfer(swingPhi);
            drawBall(p);
            // Shaving another cup's edge: a tick off the liner.
            for (const h of holes) {
              if (h === goal || h === shot.hang || shaved.has(h) || dist(p, h) > h.r + BALL_R + 7) continue;
              shaved.add(h);
              S.tone(1900, 30, { type: "triangle", gain: 0.05 });
            }
            // Over the cup's edge the ball rattles round the rim.
            const rim = shot.lip ? dist(p, shot.lip) <= shot.lip.r + 3 : (goal || shot.hang) && shot.end === 0 && u > 0.92;
            if (rim && t - lastRattle > 85) {
              lastRattle = t;
              S.tone(1600 + rnd() * 300, 25, { type: "triangle", gain: 0.035 });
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
        const e = t - shot.ms - (shot.hang ? HANG_MS : 0);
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
        if (!landedAt) landedAt = goal ? goal : flying ? (shot.kind === "water" ? shot.fly.to : exitPoint()) : shot.rest;
        finish();
        if (!flying && trail.length < shot.path.pts.length) trail.splice(0, trail.length, ...shot.path.pts);
        ending(performance.now(), 1);
      },
    });
    return run;
  }


  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.golf = play;
})();
