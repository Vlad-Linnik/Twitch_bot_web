// The auction's luck roll as a pinball table in the spirit of the old desktop pinball games: a
// plunger, three rollover lanes, pop bumpers, slingshots, a bank of drop targets, a spinner and two
// flippers worked by an auto-player. Every hit scores, and the score at the drain says the
// multiplier - each step of the odds is a band of 3000 points (AuctionLuck.pinballThresholds), the
// last one open-ended.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the ball is
// launched: the physics is real, but what a hit is worth is not - each hit gets a share of the
// points still missing to a score inside the rolled band (award()), so whatever path the ball
// takes, it drains inside that band. The flippers keep the ball alive until the play time is up
// and then stop, and the ball drains; one that drains early is given back ("ball saved").
//
// Flippers are real rotating bodies: the speed of the flipper at the point of contact is passed to
// the ball, so a flip sends it where that part of the flipper was moving.
//
// Sound (public/js/auction-luck-sound.js): plunger spring, launch, flipper solenoids, bumpers,
// slingshots, rollovers, drop targets, the spinner, the ball rolling on the playfield, the drain.
//
// window.AuctionLuckAnimations.pinball(stage, roll, { labels, muted }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const W = 420;
  const H = 680;
  const BALL_R = 9;
  const GRAVITY = 1000; // px/s^2 - the playfield's slope, not free fall
  const PLAY_MS = 10000;
  const MAX_MS = 18000;
  const MID = 210; // the table's axis: the right half mirrors the left one
  const LANE_X = 382; // the shooter lane's inner wall
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const S = window.AuctionLuckSound;
  const mirror = (pts) => pts.map(([x, y]) => [2 * MID - x, y]);

  // --- geometry ------------------------------------------------------------------------------------

  // The top arch: half an ellipse from the left wall over to the right wall.
  const ARCH = [];
  for (let i = 0; i <= 20; i++) {
    const a = Math.PI + (Math.PI * i) / 20;
    ARCH.push([216 + 196 * Math.cos(a), 150 + 130 * Math.sin(a)]);
  }
  function chain(pts) {
    const out = [];
    for (let i = 0; i + 1 < pts.length; i++) out.push([pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]]);
    return out;
  }
  const LEFT_SLING = [[72, 468], [72, 532], [120, 560]];
  const RIGHT_SLING = mirror(LEFT_SLING);
  const WALLS = [
    ...chain([[20, 520], [20, 150], ...ARCH.slice(1, -1), [412, 150], [412, H + 40]]),
    [LANE_X, H + 40, LANE_X, 205], // shooter lane
    [20, 520, 138, 604], // left inlane guide to the flipper
    // The right one at the left one's slope: steeper, it pinches the channel under the slingshot
    // narrower than the ball.
    [LANE_X - 2, 534, 282, 604],
    // rollover lane posts
    [135, 52, 135, 96], [185, 52, 185, 96], [235, 52, 235, 96], [285, 52, 285, 96],
    // slingshots' passive sides
    [LEFT_SLING[0][0], LEFT_SLING[0][1], LEFT_SLING[1][0], LEFT_SLING[1][1]],
    [LEFT_SLING[1][0], LEFT_SLING[1][1], LEFT_SLING[2][0], LEFT_SLING[2][1]],
    [RIGHT_SLING[0][0], RIGHT_SLING[0][1], RIGHT_SLING[1][0], RIGHT_SLING[1][1]],
    [RIGHT_SLING[1][0], RIGHT_SLING[1][1], RIGHT_SLING[2][0], RIGHT_SLING[2][1]],
  ];
  // The lane gate: closed once the ball has left the shooter lane, so it does not fall back in.
  const GATE = [LANE_X, 205, 412, 178];
  const SLINGS = [
    { a: LEFT_SLING[0], b: LEFT_SLING[2], lit: 0 },
    { a: RIGHT_SLING[2], b: RIGHT_SLING[0], lit: 0 },
  ];
  const BUMPERS = [
    { x: 150, y: 200, r: 25 },
    { x: 270, y: 200, r: 25 },
    { x: 210, y: 272, r: 25 },
  ];
  const ROLLOVERS = [{ x: 160 }, { x: 210 }, { x: 260 }];
  const TARGETS = [{ y: 300 }, { y: 334 }, { y: 368 }];
  const TARGET_X = 34;
  const SPINNER = { x: 345, y: 330, w: 30 };
  // Long enough to reach the centre, short enough that the tips at rest leave a gap wider than the
  // ball: a narrower one cradles the ball between them for good.
  const FLIPPER_LEN = 58;

  function closestOnSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;
    let t = ((px - x1) * dx + (py - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return [x1 + dx * t, y1 + dy * t, t];
  }

  // The playfield's printed art, drawn once.
  function paintPlayfield() {
    const c = document.createElement("canvas");
    c.width = W * 2;
    c.height = H * 2;
    const g = c.getContext("2d");
    g.scale(2, 2);
    g.fillStyle = "#07060d";
    g.fillRect(0, 0, W, H);
    g.save();
    g.beginPath();
    g.moveTo(20, H);
    g.lineTo(20, 150);
    ARCH.forEach(([x, y]) => g.lineTo(x, y));
    g.lineTo(412, H);
    g.closePath();
    g.clip();
    const bg = g.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, "#132a63");
    bg.addColorStop(0.55, "#1c1050");
    bg.addColorStop(1, "#2b0a3d");
    g.fillStyle = bg;
    g.fillRect(0, 0, W, H);
    // Starburst behind the bumpers.
    g.translate(210, 235);
    for (let i = 0; i < 24; i++) {
      g.rotate((Math.PI * 2) / 24);
      g.beginPath();
      g.moveTo(0, 0);
      g.lineTo(-14, -220);
      g.lineTo(14, -220);
      g.closePath();
      g.fillStyle = i % 2 ? "rgba(255,255,255,0.035)" : "rgba(250,204,21,0.05)";
      g.fill();
    }
    g.setTransform(2, 0, 0, 2, 0, 0);
    // Printed stars.
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 120; i++) {
      g.fillStyle = `rgba(255,255,255,${0.15 + rnd() * 0.35})`;
      g.fillRect(rnd() * W, rnd() * H, rnd() < 0.15 ? 2 : 1, rnd() < 0.15 ? 2 : 1);
    }
    // Orbit rings painted around the centre medallion.
    g.strokeStyle = "rgba(167,139,250,0.25)";
    g.lineWidth = 2;
    for (const r of [52, 68]) {
      g.beginPath();
      g.ellipse(210, 410, r, r * 0.55, 0, 0, Math.PI * 2);
      g.stroke();
    }
    // Shooter lane floor.
    g.fillStyle = "rgba(0,0,0,0.35)";
    g.fillRect(LANE_X, 200, 412 - LANE_X, H);
    // Inlane arrows.
    g.fillStyle = "rgba(250,204,21,0.18)";
    for (const [x, y, dir] of [[60, 470, 1], [360, 470, -1]]) {
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + dir * 18, y + 26);
      g.lineTo(x - dir * 2, y + 22);
      g.closePath();
      g.fill();
    }
    g.restore();
    return c;
  }
  let PLAYFIELD = null;

  function play(stage, roll, opts = {}) {
    S.setMuted(opts.muted && opts.muted());
    const labels = opts.labels || {};
    const pb = labels.pinball || {};
    const odds = roll.odds;
    const thresholds = window.AuctionLuck.pinballThresholds(odds);
    const idx = roll.index;
    const low = thresholds[idx];
    const high = idx + 1 < thresholds.length ? thresholds[idx + 1] : low + 3000;
    // Where the ball drains: inside the band, away from its edges.
    const target = Math.round(low + (high - low) * (idx === 0 ? 0.15 + Math.random() * 0.6 : 0.1 + Math.random() * 0.8));
    if (!PLAYFIELD) PLAYFIELD = paintPlayfield();

    // --- DOM ---
    const wrap = document.createElement("div");
    wrap.className = "luck-pinball";
    const canvas = document.createElement("canvas");
    canvas.className = "luck-pinball-table";
    const side = document.createElement("div");
    side.className = "luck-pinball-side";
    const scoreBox = document.createElement("div");
    scoreBox.className = "luck-pinball-score";
    const scoreLabel = document.createElement("span");
    scoreLabel.textContent = labels.points || "";
    const scoreValue = document.createElement("b");
    scoreValue.textContent = "0";
    const scoreMult = document.createElement("i");
    const ticker = document.createElement("em");
    ticker.className = "luck-pinball-ticker";
    scoreBox.append(scoreLabel, scoreValue, scoreMult, ticker);
    const nextBox = document.createElement("div");
    nextBox.className = "luck-pinball-next";
    const nextText = document.createElement("span");
    const nextBar = document.createElement("div");
    nextBar.className = "luck-pinball-bar";
    const nextFill = document.createElement("div");
    nextBar.appendChild(nextFill);
    nextBox.append(nextText, nextBar);
    const table = document.createElement("ol");
    table.className = "luck-pinball-mults";
    const rows = odds.map((o, i) => {
      const li = document.createElement("li");
      const a = document.createElement("span");
      a.textContent = `×${o.m}`;
      const b = document.createElement("span");
      b.textContent = i + 1 < odds.length ? thresholds[i].toLocaleString("ru-RU") : `${thresholds[i].toLocaleString("ru-RU")}+`;
      li.append(a, b);
      table.prepend(li);
      return li;
    });
    side.append(scoreBox, nextBox, table);
    wrap.append(canvas, side);
    stage.replaceChildren(wrap);

    const g = canvas.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    // --- state ---
    let score = 0;
    let shown = 0;
    const ball = { x: 397, y: 649, vx: 0, vy: 0, inLane: true };
    const plunger = { pull: 0, state: "pull", t: 0 }; // pull -> fire -> idle
    const flippers = [
      { px: 140, py: 606, rest: 0.52, up: -0.38, side: -1 },
      { px: 280, py: 606, rest: Math.PI - 0.52, up: Math.PI + 0.38, side: 1 },
    ].map((f) => ({ ...f, angle: f.rest, omega: 0, upUntil: 0, readyAt: 0, aim: 0.5 }));
    const flash = new Map(); // bumper index -> time
    const lanes = ROLLOVERS.map(() => ({ on: false, inside: false }));
    const targets = TARGETS.map(() => ({ down: false }));
    let targetsResetAt = 0;
    const spinner = { angle: 0, speed: 0, lastTick: 0, inside: false };
    const popups = [];
    let tickerText = "";
    let tickerUntil = 0;
    let t0 = 0;
    let last = 0;
    let raf = 0;
    let finished = false;
    let resolve;
    const done = new Promise((r) => (resolve = r));
    const stuck = { x: 0, y: 0, at: 0 };
    let gateClosed = false;
    const rolling = S.loop({ filter: "lowpass", freq: 260, gain: 0.22 });
    const spring = S.loop({ filter: "bandpass", freq: 200, q: 6, gain: 0.12 });

    function say(text, now, ms = 1300) {
      if (!text) return;
      tickerText = text;
      tickerUntil = now + ms;
    }

    function bucketOf(points) {
      let b = 0;
      for (let i = 0; i < thresholds.length; i++) if (points >= thresholds[i]) b = i;
      return b;
    }

    function updatePanel(now) {
      shown += (score - shown) * 0.2;
      if (Math.abs(score - shown) < 1) shown = score;
      const s = Math.round(shown);
      scoreValue.textContent = s.toLocaleString("ru-RU");
      const b = bucketOf(s);
      scoreMult.textContent = `×${odds[b].m}`;
      rows.forEach((li, i) => li.classList.toggle("on", i === b));
      if (b + 1 < thresholds.length) {
        const span = thresholds[b + 1] - thresholds[b];
        nextText.textContent = `${(labels.next || "").replace("{{m}}", odds[b + 1].m)} · ${(labels.more || "").replace("{{n}}", (thresholds[b + 1] - s).toLocaleString("ru-RU"))}`;
        nextFill.style.width = `${((s - thresholds[b]) / span) * 100}%`;
      } else {
        nextText.textContent = "";
        nextFill.style.width = "100%";
      }
      ticker.textContent = now < tickerUntil ? tickerText : "";
    }

    // A hit is worth a share of what is still missing, so the score approaches the target over the
    // play time, never past it. `weight` makes a feature (a completed bank, all lanes lit) worth
    // more than a plain bumper.
    function award(x, y, elapsed, weight = 1) {
      const missing = target - score;
      if (missing <= 0) return;
      const timeLeft = Math.max(0, PLAY_MS - elapsed);
      const share = timeLeft < 600 ? 1 : Math.min(0.6, (0.1 + 600 / timeLeft) * weight);
      let pts = Math.max(25, Math.round((missing * share) / 25) * 25);
      pts = Math.min(pts, missing);
      score += pts;
      popups.push({ x, y, text: `+${pts.toLocaleString("ru-RU")}`, t: performance.now() });
    }

    // Ball against a segment; returns the contact normal or null. `kick` is extra speed along the
    // normal (slingshots).
    function collideSegment(x1, y1, x2, y2, bounce = 0.45, kick = 0, thick = 0) {
      const [cx, cy] = closestOnSegment(ball.x, ball.y, x1, y1, x2, y2);
      const dx = ball.x - cx;
      const dy = ball.y - cy;
      const d = Math.hypot(dx, dy);
      const reach = BALL_R + thick;
      if (d >= reach || d === 0) return null;
      const nx = dx / d;
      const ny = dy / d;
      ball.x = cx + nx * reach;
      ball.y = cy + ny * reach;
      const vn = ball.vx * nx + ball.vy * ny;
      if (vn < 0) {
        ball.vx -= (1 + bounce) * vn * nx;
        ball.vy -= (1 + bounce) * vn * ny;
        // Rolling friction along the wall.
        ball.vx *= 0.995;
        ball.vy *= 0.995;
      }
      if (kick) {
        ball.vx += nx * kick;
        ball.vy += ny * kick;
      }
      return { nx, ny, vn };
    }

    function flipperTip(f) {
      return [f.px + Math.cos(f.angle) * FLIPPER_LEN, f.py + Math.sin(f.angle) * FLIPPER_LEN];
    }

    // A moving flipper: the contact point moves at omega x r, and the bounce is worked out in the
    // flipper's frame, then handed back - that is what makes a flip throw the ball.
    function collideFlipper(f) {
      const [tx, ty] = flipperTip(f);
      const [cx, cy, t] = closestOnSegment(ball.x, ball.y, f.px, f.py, tx, ty);
      const thick = 9 - t * 4; // tapers from the pivot to the tip
      const dx = ball.x - cx;
      const dy = ball.y - cy;
      const d = Math.hypot(dx, dy);
      const reach = BALL_R + thick;
      if (d >= reach || d === 0) return false;
      const nx = dx / d;
      const ny = dy / d;
      ball.x = cx + nx * reach;
      ball.y = cy + ny * reach;
      const rx = cx - f.px;
      const ry = cy - f.py;
      const vcx = -f.omega * ry;
      const vcy = f.omega * rx;
      let rvx = ball.vx - vcx;
      let rvy = ball.vy - vcy;
      const vn = rvx * nx + rvy * ny;
      if (vn < 0) {
        rvx -= 1.4 * vn * nx;
        rvy -= 1.4 * vn * ny;
        ball.vx = vcx + rvx;
        ball.vy = vcy + rvy;
        if (Math.abs(vn) > 250) S.noise(30, { filter: "lowpass", freq: 900, gain: Math.min(0.3, Math.abs(vn) / 3000) });
      }
      return true;
    }

    function relaunch() {
      Object.assign(ball, { x: 397, y: 649, vx: 0, vy: 0, inLane: true });
      Object.assign(plunger, { pull: 0, state: "pull", t: 0 });
      gateClosed = false;
    }

    function physics(dt, elapsed, now) {
      // --- the plunger ---
      if (plunger.state === "pull") {
        plunger.t += dt;
        plunger.pull = Math.min(1, plunger.t / 0.7);
        spring.set(plunger.pull * 0.7, 150 + plunger.pull * 500);
        ball.x = 397;
        ball.y = 649 + plunger.pull * 22;
        ball.vx = ball.vy = 0;
        if (plunger.t > 0.85) {
          plunger.state = "fire";
          spring.set(0);
          ball.vy = -(1280 + Math.random() * 140);
          S.noise(90, { filter: "lowpass", freq: 1200, gain: 0.5 });
          S.sweep(140, 60, 160, { type: "square", gain: 0.08 });
          say(pb.launch, now, 900);
        }
        return;
      }
      if (plunger.state === "fire") {
        plunger.pull = Math.max(0, plunger.pull - dt * 14);
        if (plunger.pull === 0) plunger.state = "idle";
      }

      ball.vy += GRAVITY * dt;
      ball.x += ball.vx * dt;
      ball.y += ball.vy * dt;

      for (const [x1, y1, x2, y2] of WALLS) collideSegment(x1, y1, x2, y2, 0.4);
      if (ball.inLane && ball.x < LANE_X - 12) {
        ball.inLane = false;
        gateClosed = true;
      }
      if (gateClosed) collideSegment(...GATE, 0.4);

      // Pop bumpers: a strong kick away from the centre.
      BUMPERS.forEach((b, i) => {
        const dx = ball.x - b.x;
        const dy = ball.y - b.y;
        const d = Math.hypot(dx, dy);
        if (d < b.r + BALL_R && d > 0) {
          const nx = dx / d;
          const ny = dy / d;
          ball.x = b.x + nx * (b.r + BALL_R);
          ball.y = b.y + ny * (b.r + BALL_R);
          const vn = ball.vx * nx + ball.vy * ny;
          if (vn < 0) {
            ball.vx -= 2 * vn * nx;
            ball.vy -= 2 * vn * ny;
          }
          ball.vx += nx * 330;
          ball.vy += ny * 330;
          if (!flash.has(i) || now - flash.get(i) > 90) {
            flash.set(i, now);
            award(b.x, b.y - b.r, elapsed);
            S.tone(240 + i * 30, 120, { type: "square", gain: 0.1, slide: 120 });
            S.noise(60, { filter: "bandpass", freq: 2400, q: 2, gain: 0.25 });
          }
        }
      });

      // Slingshots: the inner face kicks.
      for (const s of SLINGS) {
        const hit = collideSegment(s.a[0], s.a[1], s.b[0], s.b[1], 0.3, 0);
        if (hit && hit.vn < -60 && now - s.lit > 120) {
          ball.vx += hit.nx * 520;
          ball.vy += hit.ny * 520;
          s.lit = now;
          award((s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2 - 20, elapsed, 0.7);
          S.noise(70, { filter: "highpass", freq: 1500, gain: 0.3 });
          S.tone(330, 70, { type: "square", gain: 0.06 });
        }
      }

      // Rollover lanes: rolling through one lights it; all three lit is a bonus.
      ROLLOVERS.forEach((r, i) => {
        const inside = Math.abs(ball.x - r.x) < 18 && Math.abs(ball.y - 76) < 14;
        if (inside && !lanes[i].inside && !lanes[i].on) {
          lanes[i].on = true;
          award(r.x, 60, elapsed, 0.6);
          S.chord([1320, 1760], 160, { step: 50, gain: 0.08 });
          if (lanes.every((l) => l.on)) {
            award(210, 110, elapsed, 1.6);
            say(pb.lanes, now);
            S.chord([784, 988, 1175, 1568], 200, { step: 70, gain: 0.1, delay: 120 });
            setTimeout(() => lanes.forEach((l) => (l.on = false)), 900);
          }
        }
        lanes[i].inside = inside;
      });

      // Drop targets: a hit drops one; the whole bank down is a bonus and it rises again.
      TARGETS.forEach((tg, i) => {
        if (targets[i].down) return;
        const hit = collideSegment(TARGET_X, tg.y - 13, TARGET_X, tg.y + 13, 0.3, 0, 3);
        if (hit && hit.vn < -40) {
          targets[i].down = true;
          award(TARGET_X + 24, tg.y, elapsed, 0.8);
          S.noise(80, { filter: "lowpass", freq: 700, gain: 0.45 });
          S.tone(170, 90, { type: "square", gain: 0.07 });
          if (targets.every((x) => x.down)) {
            award(80, 330, elapsed, 1.6);
            say(pb.targets, now);
            S.chord([523, 659, 784], 220, { step: 90, gain: 0.1, delay: 100 });
            targetsResetAt = now + 1500;
          }
        }
      });
      if (targetsResetAt && now > targetsResetAt) {
        targetsResetAt = 0;
        targets.forEach((x) => (x.down = false));
        S.noise(120, { filter: "lowpass", freq: 400, gain: 0.3 });
      }

      // Spinner: passing under it spins it by the ball's speed.
      const inSpin = Math.abs(ball.x - SPINNER.x) < SPINNER.w / 2 && Math.abs(ball.y - SPINNER.y) < 8;
      if (inSpin && !spinner.inside) {
        spinner.speed = Math.min(40, Math.abs(ball.vy) / 30);
        award(SPINNER.x, SPINNER.y - 20, elapsed, 0.5);
      }
      spinner.inside = inSpin;

      // --- flippers, tapped by the auto-player as a player taps them ---
      const flipping = elapsed < PLAY_MS;
      for (const f of flippers) {
        const along = (ball.x - f.px) * Math.cos(f.rest) + (ball.y - f.py) * Math.sin(f.rest);
        const near = ball.y > f.py - 60 && ball.y < f.py + 14 && Math.sign(ball.x - MID) === f.side && ball.vy > -80 && along > 0 && along < FLIPPER_LEN + 10;
        // It waits for the ball to reach a chosen spot on the flipper, so shots go different ways.
        if (flipping && near && elapsed >= f.readyAt && (along > FLIPPER_LEN * f.aim || ball.y > f.py - 4)) {
          f.upUntil = elapsed + 170;
          f.readyAt = elapsed + 380;
          f.aim = 0.25 + Math.random() * 0.6;
          S.noise(45, { filter: "lowpass", freq: 1800, gain: 0.35 });
          S.tone(110, 60, { type: "square", gain: 0.05 });
        }
        const goal = elapsed < f.upUntil ? f.up : f.rest;
        const prev = f.angle;
        const rate = goal === f.up ? 26 : 12; // rad/s: the solenoid is fast, the spring back slower
        const delta = goal - f.angle;
        f.angle += Math.sign(delta) * Math.min(Math.abs(delta), rate * dt);
        f.omega = (f.angle - prev) / dt;
        collideFlipper(f);
      }

      const speed = Math.hypot(ball.vx, ball.vy);
      if (speed > 1900) {
        ball.vx *= 1900 / speed;
        ball.vy *= 1900 / speed;
      }
      // Back down the shooter lane: the plunger fires it again.
      if (ball.inLane && speed < 30 && ball.y > 600) {
        relaunch();
        return;
      }
      // A ball that has hardly moved for a while is wedged somewhere: it gets the nudge a player
      // would give the table. Judged by distance, not speed - a wedged ball jitters.
      if (!ball.inLane && ball.y < H - 30) {
        if (Math.hypot(ball.x - stuck.x, ball.y - stuck.y) > 8) {
          stuck.x = ball.x;
          stuck.y = ball.y;
          stuck.at = elapsed;
        } else if (elapsed - stuck.at > 700) {
          ball.vy = -520;
          ball.vx = (ball.x < MID ? 1 : -1) * (150 + Math.random() * 200);
          stuck.at = elapsed;
          S.noise(150, { filter: "lowpass", freq: 200, gain: 0.4 });
        }
      }
    }

    // --- drawing ---------------------------------------------------------------------------------

    function rail(x1, y1, x2, y2) {
      g.strokeStyle = "#3b2d6b";
      g.lineWidth = 7;
      g.beginPath();
      g.moveTo(x1, y1);
      g.lineTo(x2, y2);
      g.stroke();
      g.strokeStyle = "#c4b5fd";
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x1 - 1, y1 - 1);
      g.lineTo(x2 - 1, y2 - 1);
      g.stroke();
    }

    function drawTable(now) {
      g.drawImage(PLAYFIELD, 0, 0, W, H);
      g.lineCap = "round";
      g.lineJoin = "round";

      // Lit inserts: lane lights, arrows to the bumpers, the medallion.
      ROLLOVERS.forEach((r, i) => {
        g.beginPath();
        g.arc(r.x, 110, 6, 0, Math.PI * 2);
        g.fillStyle = lanes[i].on ? "#fde047" : "#4b3a12";
        g.shadowColor = "#fde047";
        g.shadowBlur = lanes[i].on ? 14 : 0;
        g.fill();
        g.shadowBlur = 0;
      });
      const pulse = Math.floor(now / 180) % 3;
      for (let i = 0; i < 3; i++) {
        g.beginPath();
        const y = 340 - i * 16;
        g.moveTo(210, y - 9);
        g.lineTo(220, y + 3);
        g.lineTo(200, y + 3);
        g.closePath();
        g.fillStyle = i === pulse ? "#f97316" : "#4a2412";
        g.fill();
      }
      const b = bucketOf(Math.round(shown));
      const medal = g.createRadialGradient(203, 402, 4, 210, 410, 34);
      medal.addColorStop(0, "#fef3c7");
      medal.addColorStop(0.6, "#facc15");
      medal.addColorStop(1, "#a16207");
      g.beginPath();
      g.arc(210, 410, 32, 0, Math.PI * 2);
      g.fillStyle = medal;
      g.fill();
      g.lineWidth = 3;
      g.strokeStyle = "#78350f";
      g.stroke();
      g.fillStyle = "#422006";
      g.font = "800 22px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(`×${odds[b].m}`, 210, 411);

      // Rails.
      for (const [x1, y1, x2, y2] of WALLS) rail(x1, y1, x2, y2);
      if (gateClosed) rail(...GATE);

      // Slingshots: rubber and a plastic cap.
      for (const [pts, s] of [[LEFT_SLING, SLINGS[0]], [RIGHT_SLING, SLINGS[1]]]) {
        const lit = now - s.lit < 120;
        g.beginPath();
        g.moveTo(pts[0][0], pts[0][1]);
        g.lineTo(pts[1][0], pts[1][1]);
        g.lineTo(pts[2][0], pts[2][1]);
        g.closePath();
        g.fillStyle = lit ? "#fca5a5" : "#be123c";
        g.fill();
        g.strokeStyle = "#f8fafc";
        g.lineWidth = 3;
        g.beginPath();
        g.moveTo(s.a[0], s.a[1]);
        g.lineTo(s.b[0], s.b[1]);
        g.stroke();
      }

      // Drop targets.
      TARGETS.forEach((tg, i) => {
        if (targets[i].down) {
          g.fillStyle = "#1f1630";
          g.fillRect(TARGET_X - 4, tg.y - 13, 8, 26);
          return;
        }
        const grad = g.createLinearGradient(TARGET_X - 4, 0, TARGET_X + 5, 0);
        grad.addColorStop(0, "#065f46");
        grad.addColorStop(1, "#34d399");
        g.fillStyle = grad;
        g.fillRect(TARGET_X - 4, tg.y - 13, 9, 26);
      });

      // Spinner: a flat plate seen turning.
      spinner.angle += spinner.speed * 0.016 * Math.PI * 2;
      if (spinner.speed > 0.2) {
        const rev = Math.floor(spinner.angle / Math.PI);
        if (rev !== spinner.lastTick) {
          spinner.lastTick = rev;
          S.tone(2200, 20, { type: "square", gain: 0.04 });
        }
      }
      spinner.speed *= 0.97;
      const plate = Math.abs(Math.cos(spinner.angle)) * 8 + 1;
      g.fillStyle = "#e2e8f0";
      g.fillRect(SPINNER.x - SPINNER.w / 2, SPINNER.y - plate / 2, SPINNER.w, plate);
      g.fillStyle = "#64748b";
      g.fillRect(SPINNER.x - SPINNER.w / 2 - 3, SPINNER.y - 2, 3, 4);
      g.fillRect(SPINNER.x + SPINNER.w / 2, SPINNER.y - 2, 3, 4);

      // Pop bumpers: shadow, skirt, cap.
      BUMPERS.forEach((bp, i) => {
        const lit = flash.has(i) && now - flash.get(i) < 140;
        g.beginPath();
        g.ellipse(bp.x + 5, bp.y + 7, bp.r, bp.r * 0.9, 0, 0, Math.PI * 2);
        g.fillStyle = "rgba(0,0,0,0.45)";
        g.fill();
        g.beginPath();
        g.arc(bp.x, bp.y, bp.r, 0, Math.PI * 2);
        g.fillStyle = lit ? "#fef08a" : "#9f1239";
        g.shadowColor = "#fde047";
        g.shadowBlur = lit ? 26 : 0;
        g.fill();
        g.shadowBlur = 0;
        const cap = g.createRadialGradient(bp.x - 6, bp.y - 7, 2, bp.x, bp.y, bp.r * 0.75);
        cap.addColorStop(0, "#ffffff");
        cap.addColorStop(0.4, lit ? "#fde047" : "#fb7185");
        cap.addColorStop(1, lit ? "#ca8a04" : "#be123c");
        g.beginPath();
        g.arc(bp.x, bp.y - 2, bp.r * 0.72, 0, Math.PI * 2);
        g.fillStyle = cap;
        g.fill();
      });

      // Plunger.
      const py = 662 + plunger.pull * 22;
      g.fillStyle = "#94a3b8";
      g.fillRect(392, py, 10, H - py);
      g.fillStyle = "#e11d48";
      g.fillRect(389, py - 4, 16, 6);

      // Flippers: tapered bats with a highlight.
      for (const f of flippers) {
        const [tx, ty] = flipperTip(f);
        const nx = -Math.sin(f.angle);
        const ny = Math.cos(f.angle);
        g.beginPath();
        g.moveTo(f.px + nx * 10, f.py + ny * 10);
        g.lineTo(tx + nx * 5, ty + ny * 5);
        g.arc(tx, ty, 5, f.angle + Math.PI / 2, f.angle - Math.PI / 2, true);
        g.lineTo(f.px - nx * 10, f.py - ny * 10);
        g.arc(f.px, f.py, 10, f.angle - Math.PI / 2, f.angle + Math.PI / 2, true);
        g.closePath();
        g.fillStyle = "rgba(0,0,0,0.4)";
        g.save();
        g.translate(4, 6);
        g.fill();
        g.restore();
        const fg = g.createLinearGradient(f.px, f.py - 10, f.px, f.py + 10);
        fg.addColorStop(0, "#ffffff");
        fg.addColorStop(1, "#cbd5e1");
        g.fillStyle = fg;
        g.fill();
        g.strokeStyle = "#e11d48";
        g.lineWidth = 2;
        g.stroke();
        g.beginPath();
        g.arc(f.px, f.py, 3, 0, Math.PI * 2);
        g.fillStyle = "#475569";
        g.fill();
      }

      // The ball, its shadow and a chrome highlight.
      g.beginPath();
      g.ellipse(ball.x + 4, ball.y + 6, BALL_R, BALL_R * 0.8, 0, 0, Math.PI * 2);
      g.fillStyle = "rgba(0,0,0,0.5)";
      g.fill();
      const shine = g.createRadialGradient(ball.x - 3, ball.y - 4, 1, ball.x, ball.y, BALL_R);
      shine.addColorStop(0, "#ffffff");
      shine.addColorStop(0.35, "#e2e8f0");
      shine.addColorStop(1, "#475569");
      g.beginPath();
      g.arc(ball.x, ball.y, BALL_R, 0, Math.PI * 2);
      g.fillStyle = shine;
      g.fill();

      g.font = "800 16px system-ui, sans-serif";
      for (let i = popups.length - 1; i >= 0; i--) {
        const p = popups[i];
        const age = (now - p.t) / 900;
        if (age >= 1) {
          popups.splice(i, 1);
          continue;
        }
        g.globalAlpha = 1 - age;
        g.fillStyle = "#fde047";
        g.strokeStyle = "rgba(0,0,0,0.7)";
        g.lineWidth = 3;
        g.strokeText(p.text, p.x, p.y - age * 40);
        g.fillText(p.text, p.x, p.y - age * 40);
      }
      g.globalAlpha = 1;
    }

    function stopLoops() {
      rolling.stop();
      spring.stop();
    }

    function finish() {
      if (finished) return;
      finished = true;
      cancelAnimationFrame(raf);
      stopLoops();
      score = target;
      shown = target;
      updatePanel(performance.now());
      drawTable(performance.now());
      resolve();
    }

    function frame(now) {
      if (finished) return;
      if (!t0) {
        t0 = now;
        last = now;
      }
      const elapsed = now - t0;
      const dt = Math.min(0.033, (now - last) / 1000);
      last = now;
      // Sub-steps keep a fast ball from passing through a thin rail.
      const steps = 6;
      for (let i = 0; i < steps; i++) physics(dt / steps, elapsed, now);
      const speed = Math.hypot(ball.vx, ball.vy);
      rolling.set(plunger.state === "pull" ? 0 : Math.min(1, speed / 900), 160 + speed * 0.25);
      updatePanel(now);
      drawTable(now);
      if (ball.y > H + 15) {
        if (elapsed < PLAY_MS) {
          // Drained early: the ball is given back, as a ball saver does.
          say(pb.saved, now);
          S.chord([660, 880], 140, { step: 90, gain: 0.08 });
          relaunch();
        } else {
          stopLoops();
          S.sweep(600, 80, 700, { type: "sawtooth", gain: 0.06 });
          // The rest of the band as an end-of-ball bonus, counted up on the panel.
          if (score < target) {
            const bonus = target - score;
            popups.push({ x: 210, y: 500, text: `+${bonus.toLocaleString("ru-RU")}`, t: now });
            score = target;
            say(pb.bonus, now, 2000);
            for (let i = 0; i < 8; i++) S.tone(900 + i * 60, 40, { type: "square", gain: 0.04, delay: 200 + i * 70 });
          }
          setTimeout(finish, 1000);
          return drainWait();
        }
      }
      if (elapsed > MAX_MS) return finish();
      raf = requestAnimationFrame(frame);
    }

    // After the drain: the panel's count-up finishes while the table stands still.
    function drainWait() {
      function tick(now) {
        if (finished) return;
        updatePanel(now);
        drawTable(now);
        raf = requestAnimationFrame(tick);
      }
      raf = requestAnimationFrame(tick);
    }

    if (reduceMotion) setTimeout(finish, 50);
    else raf = requestAnimationFrame(frame);

    return { done, skip: finish };
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.pinball = play;
})();
