// The auction's luck roll as a putt: a green seen from above among trees, a pond and a bunker, one
// hole per multiplier with a flag in each, and the donor - a stick figure with their name over the
// head - putting a ball that breaks along the slope and drops into one of them.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the stroke: the
// ball's line is drawn backwards from the rolled multiplier's hole - a curve that stays clear of
// every other cup - so the putt only shows it.
//
// Sound: the backswing, the click of the putter, the ball rolling on grass, the rattle and plonk
// in the cup.
//
// window.AuctionLuckAnimations.golf(stage, roll, { labels, muted, donor }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const W = 800;
  const H = 480;
  const BALL_R = 7;
  const CUP_R = 13;
  const GREEN = { x: 455, y: 250, rx: 315, ry: 195 };
  const START = { x: 215, y: 300 };
  const GOLFER = { x: 178, y: 318, h: 150 };
  const SWING_MS = 1300;
  const ROLL_MS = 3300;
  const DROP_MS = 500;
  const S = window.AuctionLuckSound;
  const K = window.AuctionLuckKit;

  const bez = (a, c, b, t) => ({
    x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * c.x + t * t * b.x,
    y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * c.y + t * t * b.y,
  });

  // The green's edge wobbles a little, as a real one is cut: radius factor at angle a.
  const edge = (a) => 1 + 0.05 * Math.sin(a * 3 + 0.7) + 0.03 * Math.sin(a * 5 + 2.1);
  function onGreen(p, margin) {
    const dx = (p.x - GREEN.x) / (GREEN.rx - margin);
    const dy = (p.y - GREEN.y) / (GREEN.ry - margin);
    return Math.hypot(dx, dy) < edge(Math.atan2(dy, dx)) * 0.98;
  }

  // Holes for every multiplier that can come up, all on the green and right of the ball, and a
  // line to the rolled one that passes no other cup. Several tries; the last kept if none is clean.
  function plan(odds, index) {
    const live = odds.map((o, i) => i).filter((i) => odds[i].w > 0);
    let best = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      const holes = [];
      for (const i of live) {
        let spot = null;
        for (let k = 0; k < 200 && !spot; k++) {
          const p = { x: START.x + 130 + Math.random() * (GREEN.x + GREEN.rx - START.x - 170), y: GREEN.y - GREEN.ry + 60 + Math.random() * (GREEN.ry * 2 - 90) };
          if (onGreen(p, 40) && holes.every((h) => Math.hypot(h.x - p.x, h.y - p.y) > 80)) spot = p;
        }
        holes.push({ ...(spot || { x: GREEN.x + (Math.random() - 0.3) * 200, y: GREEN.y + (Math.random() - 0.5) * 150 }), index: i, m: odds[i].m });
      }
      const goal = holes.find((h) => h.index === index) || holes[0];
      const dx = goal.x - START.x;
      const dy = goal.y - START.y;
      const len = Math.hypot(dx, dy) || 1;
      const bend = (Math.random() - 0.5) * 0.6 * len;
      const ctrl = { x: START.x + dx / 2 - (dy / len) * bend, y: START.y + dy / 2 + (dx / len) * bend };
      let clean = true;
      for (let t = 0; t <= 0.97 && clean; t += 0.01) {
        const p = bez(START, ctrl, goal, t);
        if (!onGreen(p, 4)) clean = false;
        for (const h of holes) if (h !== goal && Math.hypot(h.x - p.x, h.y - p.y) < CUP_R + BALL_R + 10) clean = false;
      }
      best = { holes, goal, ctrl };
      if (clean) break;
    }
    return best;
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
    const odds = roll.odds;
    const { holes, goal, ctrl } = plan(odds, roll.index);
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
    let sunk = false;
    let lastRattle = 0;
    let whooshed = false;
    const trail = [];

    function drawHole(h, win, now) {
      // Cup: a white liner rim and depth inside.
      g.beginPath();
      g.arc(h.x, h.y, CUP_R + 2.5, 0, Math.PI * 2);
      g.fillStyle = "#f1f5f9";
      g.fill();
      const cup = g.createRadialGradient(h.x - 3, h.y - 4, 2, h.x, h.y, CUP_R);
      cup.addColorStop(0, "#020403");
      cup.addColorStop(1, "#1d2b20");
      g.beginPath();
      g.arc(h.x, h.y, CUP_R, 0, Math.PI * 2);
      g.fillStyle = cup;
      g.fill();
      if (win) {
        g.beginPath();
        g.arc(h.x, h.y, CUP_R + 10 + Math.sin(now / 150) * 3, 0, Math.PI * 2);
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

    function drawBall(p, scale = 1) {
      g.beginPath();
      g.ellipse(p.x + 3, p.y + 4, BALL_R * scale, BALL_R * 0.7 * scale, 0, 0, Math.PI * 2);
      g.fillStyle = "rgba(0,0,0,0.35)";
      g.fill();
      const sh = g.createRadialGradient(p.x - 2, p.y - 2, 1, p.x, p.y, BALL_R * scale);
      sh.addColorStop(0, "#ffffff");
      sh.addColorStop(1, "#cbd5e1");
      g.beginPath();
      g.arc(p.x, p.y, BALL_R * scale, 0, Math.PI * 2);
      g.fillStyle = sh;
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

    // The read of the putt: a dotted line along the first part of the break.
    function drawAimLine(alpha) {
      g.save();
      g.setLineDash([4, 7]);
      g.strokeStyle = `rgba(255,255,255,${alpha})`;
      g.lineWidth = 2;
      g.beginPath();
      for (let t = 0; t <= 0.35; t += 0.02) {
        const p = bez(START, ctrl, goal, t);
        if (t) g.lineTo(p.x, p.y);
        else g.moveTo(p.x, p.y);
      }
      g.stroke();
      g.restore();
    }

    function sink() {
      sunk = true;
      if (rolling) rolling.stop();
      S.tone(1250, 50, { type: "triangle", gain: 0.08 });
      S.tone(980, 50, { type: "triangle", gain: 0.07, delay: 70 });
      S.tone(300, 220, { type: "sine", gain: 0.25, slide: 150, delay: 140 });
      S.noise(120, { filter: "lowpass", freq: 600, gain: 0.3, delay: 140 });
    }

    // Distance along the line: the ball slows as grass takes its speed.
    const along = (u) => 1 - Math.pow(1 - u, 2.2);

    const run = K.run({
      step(elapsed, dt, now) {
        if (state === "swing") {
          const u = elapsed / SWING_MS;
          // A look at the hole, the backswing, then through the ball.
          const phi = u < 0.3 ? 0 : u < 0.8 ? -0.55 * K.ease.out((u - 0.3) / 0.5) : -0.55 + 0.8 * K.ease.in((u - 0.8) / 0.2);
          if (u > 0.3 && !whooshed) {
            whooshed = true;
            S.noise(500, { filter: "bandpass", freq: 300, slide: 900, q: 1, gain: 0.06 });
          }
          drawScene(now, false);
          drawAimLine(0.5 * Math.min(1, u * 3));
          drawGolfer(phi);
          drawBall(START);
          if (u >= 1) {
            state = "roll";
            S.tone(1500, 40, { type: "square", gain: 0.08 });
            S.noise(40, { filter: "highpass", freq: 2500, gain: 0.35 });
            rolling = S.loop({ filter: "lowpass", freq: 500, gain: 0.18 });
            note.textContent = "";
          }
          return false;
        }
        const t = elapsed - SWING_MS;
        if (state === "roll") {
          const u = Math.min(1, t / ROLL_MS);
          const p = bez(START, ctrl, goal, Math.min(1, along(u)));
          trail.push(p);
          rolling.set(1 - u * 0.9, 500 - u * 300);
          drawScene(now, false);
          drawGolfer(0.25 * Math.max(0, 1 - t / 600));
          drawBall(p);
          // Over the cup's edge the ball rattles round the rim before it drops.
          if (u > 0.92 && t - lastRattle > 90) {
            lastRattle = t;
            S.tone(1600 + Math.random() * 300, 25, { type: "triangle", gain: 0.03 });
          }
          if (u >= 1) state = "drop";
          return false;
        }
        const d = Math.min(1, (t - ROLL_MS) / DROP_MS);
        if (!sunk) sink();
        drawScene(now, true);
        drawGolfer(0);
        if (d < 1) drawBall(goal, 1 - d * 0.6);
        return t > ROLL_MS + DROP_MS + 600;
      },
      end() {
        if (!sunk) sink();
        if (!trail.length) for (let i = 0; i <= 40; i++) trail.push(bez(START, ctrl, goal, i / 40));
        drawScene(performance.now(), true);
        drawGolfer(0);
      },
    });
    return run;
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.golf = play;
})();
