// The auction's luck roll as a pinball table in the spirit of the old desktop pinball games: a
// plunger, three rollover lanes, pop bumpers of different sizes, slingshots, a ramp on the left, an
// accelerator lane with a spinner on the right and two flippers worked by an auto-player. Every hit scores, and the score at the drain says the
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
// slingshots, rollovers, the ramp, the accelerator, the spinner, the ball rolling, the drain.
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
  // The table is simulated flat, in the coordinates above, and drawn through a perspective camera
  // onto a canvas of its own size.
  const CW = 480;
  const CH = 640;
  const FLOOR_SCALE = 2; // floor texture pixels per table pixel
  const NEAR = 30; // nothing closer to the camera than this is drawn
  const WALL_H = 28;
  const CAM_WIDE_DIST = 640;
  const CAM_WIDE_PITCH = 0.98; // rad below the horizon
  const CAM_CLOSE_DIST = 290;
  const CAM_CLOSE_PITCH = 0.8;
  const CAM_SMOOTH = 0.2; // s: the camera spring's smooth time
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
  const SPINNER = { x: 345, y: 330, w: 30 };
  const SPINNER_LANE = 19; // half the width of the spinner's lane, wall to wall
  const SPINNER_WALLS = [
    // Short posts the axle hangs on: a lane walled all the way would only take a ball coming
    // straight up, and the shots come at it diagonally.
    [SPINNER.x - SPINNER_LANE, SPINNER.y - 4, SPINNER.x - SPINNER_LANE, SPINNER.y + 4],
    [SPINNER.x + SPINNER_LANE, SPINNER.y - 4, SPINNER.x + SPINNER_LANE, SPINNER.y + 4],
  ];
  // The ramp: the ball rolling up its mouth is taken off the playfield, rides the ramp up the
  // left side and over the top, speeding up as it goes, and is dropped back above the bumpers.
  // The first point is where the ramp leaves the floor, the ride starts at the second.
  const RAMP = [[118, 410, 0], [80, 342, 5], [72, 290, 16], [70, 230, 28], [76, 175, 38], [96, 132, 44], [128, 108, 40], [160, 110, 26], [182, 128, 8]];
  const RAMP_HALF = 14; // half the ramp's width
  // The mouth is a channel turned along the shot from the right flipper: from m0 up along d,
  // half as wide as `half` on each side of the axis.
  const RAMP_MOUTH = (() => {
    const m0 = [118, 410];
    const m1 = [78, 338];
    const len = Math.hypot(m1[0] - m0[0], m1[1] - m0[1]);
    const d = [(m1[0] - m0[0]) / len, (m1[1] - m0[1]) / len];
    return { m0, m1, len, d, n: [-d[1], d[0]], half: 23 };
  })();
  const RAMP_ACCEL = 900; // px/s^2 along the ramp
  const RAMP_MAX = 1150;
  const RAMP_SEGS = [];
  let RAMP_LEN = 0;
  for (let i = 1; i + 1 < RAMP.length; i++) {
    const [ax, ay, az] = RAMP[i];
    const [bx, by, bz] = RAMP[i + 1];
    const len = Math.hypot(bx - ax, by - ay, bz - az);
    RAMP_SEGS.push({ a: RAMP[i], b: RAMP[i + 1], from: RAMP_LEN, len });
    RAMP_LEN += len;
  }
  const RAMP_WALLS = [1, -1].map((k) => {
    const { m0, m1, n, half } = RAMP_MOUTH;
    return [m0[0] + n[0] * half * k, m0[1] + n[1] * half * k, m1[0] + n[0] * half * k, m1[1] + n[1] * half * k];
  });
  // The accelerator: a ball going up through the spinner's lane is fired on up the table.
  const BOOST_SPEED = 1100;
  // Where an aimed flip sends the ball: just past the ramp's mouth, just past the spinner.
  const RAMP_AIM = [RAMP_MOUTH.m1[0] + RAMP_MOUTH.d[0] * 40, RAMP_MOUTH.m1[1] + RAMP_MOUTH.d[1] * 40];
  const BOOST_AIM = [352, 300];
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
    ...SPINNER_WALLS,
    ...RAMP_WALLS,
  ];
  // The lane gate: closed once the ball has left the shooter lane, so it does not fall back in.
  const GATE = [LANE_X, 205, 412, 178];

  // The walls as drawn: each with its height and colours, long ones cut into short pieces so a
  // piece passing behind the camera in a close-up drops out alone. Slingshot sides are drawn by
  // the slingshots themselves. Sorted far to near.
  function wallPieces(list, h, face, top) {
    const out = [];
    for (const [x1, y1, x2, y2] of list) {
      const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 40));
      for (let i = 0; i < n; i++) {
        const w = [x1 + ((x2 - x1) * i) / n, y1 + ((y2 - y1) * i) / n, x1 + ((x2 - x1) * (i + 1)) / n, y1 + ((y2 - y1) * (i + 1)) / n];
        Object.assign(w, { h, face, top });
        out.push(w);
      }
    }
    return out;
  }
  const DRAW_WALLS = [
    ...wallPieces(chain([[20, 520], [20, 150], ...ARCH.slice(1, -1), [412, 150], [412, H + 40]]), WALL_H, "#2a1f55", "#67e8f9"),
    ...wallPieces([[LANE_X, H + 40, LANE_X, 205]], 22, "#352a66", "#c4b5fd"),
    ...wallPieces([[20, 520, 138, 604], [LANE_X - 2, 534, 282, 604]], 14, "#3b2d6b", "#c4b5fd"),
    ...wallPieces([[135, 52, 135, 96], [185, 52, 185, 96], [235, 52, 235, 96], [285, 52, 285, 96]], 16, "#3b2d6b", "#fde68a"),
    ...wallPieces(SPINNER_WALLS, 22, "#0c4a6e", "#7dd3fc"),
    ...wallPieces(RAMP_WALLS, 14, "#334155", "#e2e8f0"),
  ].sort((a, b) => Math.max(a[1], a[3]) - Math.max(b[1], b[3]));
  const GATE_WALL = wallPieces([GATE], 16, "#3b2d6b", "#c4b5fd")[0];
  const SLINGS = [
    { a: LEFT_SLING[0], b: LEFT_SLING[2], lit: 0 },
    { a: RIGHT_SLING[2], b: RIGHT_SLING[0], lit: 0 },
  ];
  // Sized so that every gap between two bumpers, and between a bumper and a wall, is wider than
  // the ball.
  const BUMPERS = [
    { x: 210, y: 150, r: 20 },
    { x: 148, y: 205, r: 28 },
    { x: 272, y: 205, r: 24 },
    { x: 210, y: 275, r: 30 },
    { x: 140, y: 300, r: 18 },
    { x: 282, y: 298, r: 21 },
  ];
  const ROLLOVERS = [{ x: 160 }, { x: 210 }, { x: 260 }];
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
    // Transparent outside the cabinet: the perspective view shows the room behind it there.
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
    // The apron under the flippers, and the drain between them.
    g.fillStyle = "#3a0d22";
    g.beginPath();
    g.moveTo(20, 520);
    g.lineTo(138, 604);
    g.lineTo(282, 604);
    g.lineTo(LANE_X - 2, 534);
    g.lineTo(LANE_X, H);
    g.lineTo(20, H);
    g.closePath();
    g.fill();
    const drain = g.createLinearGradient(0, 610, 0, H);
    drain.addColorStop(0, "rgba(0,0,0,0.2)");
    drain.addColorStop(1, "rgba(0,0,0,0.95)");
    g.fillStyle = drain;
    g.fillRect(170, 610, 80, H - 610);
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
    canvas.width = CW * dpr;
    canvas.height = CH * dpr;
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
    let rampLitAt = -1e9;
    let boostLitAt = -1e9;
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
        // An aimed flip: the auto-player meant this shot for the ramp or the accelerator, so it
        // leaves towards it, lifted by the drop gravity will take off on the way.
        if (f.shot && f.omega * f.side > 3) {
          const [gx, gy] = f.shot === "ramp" ? RAMP_AIM : BOOST_AIM;
          const spd = Math.max(1050, Math.hypot(ball.vx, ball.vy));
          const dx = gx - ball.x;
          const flight = Math.hypot(dx, gy - ball.y) / spd;
          const dy = gy - ball.y - 0.5 * GRAVITY * flight * flight;
          const d = Math.hypot(dx, dy);
          ball.vx = (dx / d) * spd;
          ball.vy = (dy / d) * spd;
          f.shot = null;
        }
      }
      return true;
    }

    function relaunch() {
      Object.assign(ball, { x: 397, y: 649, vx: 0, vy: 0, z: 0, ramp: null, inLane: true });
      Object.assign(plunger, { pull: 0, state: "pull", t: 0 });
      gateClosed = false;
    }

    // On the ramp the ball follows its centre line and speeds up; off its end it is thrown along
    // the last stretch's direction.
    function rideRamp(dt, elapsed, now) {
      const r = ball.ramp;
      r.speed = Math.min(RAMP_MAX, r.speed + RAMP_ACCEL * dt);
      r.s += r.speed * dt;
      rampLitAt = now;
      if (r.s >= RAMP_LEN) {
        const last = RAMP_SEGS[RAMP_SEGS.length - 1];
        const dx = last.b[0] - last.a[0];
        const dy = last.b[1] - last.a[1];
        const d = Math.hypot(dx, dy);
        Object.assign(ball, { x: last.b[0], y: last.b[1], z: 0, vx: (dx / d) * r.speed * 0.8, vy: (dy / d) * r.speed * 0.8, ramp: null });
        stuck.at = elapsed;
        award(last.b[0], last.b[1] - 10, elapsed, 1.2);
        say(pb.ramp, now);
        S.chord([660, 880, 1320], 160, { step: 60, gain: 0.08 });
        return;
      }
      const seg = RAMP_SEGS.find((sg) => r.s < sg.from + sg.len) || RAMP_SEGS[RAMP_SEGS.length - 1];
      const t = (r.s - seg.from) / seg.len;
      ball.x = seg.a[0] + (seg.b[0] - seg.a[0]) * t;
      ball.y = seg.a[1] + (seg.b[1] - seg.a[1]) * t;
      ball.z = seg.a[2] + (seg.b[2] - seg.a[2]) * t;
      ball.vx = ball.vy = 0;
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
      if (ball.ramp) return rideRamp(dt, elapsed, now);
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

      // The ramp's mouth: rolling up into it puts the ball on the ramp.
      const along = (ball.x - RAMP_MOUTH.m0[0]) * RAMP_MOUTH.d[0] + (ball.y - RAMP_MOUTH.m0[1]) * RAMP_MOUTH.d[1];
      const across = (ball.x - RAMP_MOUTH.m0[0]) * RAMP_MOUTH.n[0] + (ball.y - RAMP_MOUTH.m0[1]) * RAMP_MOUTH.n[1];
      const climb = ball.vx * RAMP_MOUTH.d[0] + ball.vy * RAMP_MOUTH.d[1];
      if (climb > 150 && Math.abs(across) < RAMP_MOUTH.half && along > RAMP_MOUTH.len - 24 && along < RAMP_MOUTH.len + 6) {
        ball.ramp = { s: 0, speed: Math.max(380, Math.min(700, climb)) };
        rampLitAt = now;
        award(RAMP[1][0], RAMP[1][1] - 10, elapsed, 0.6);
        S.sweep(260, 900, 520, { type: "sawtooth", gain: 0.05 });
        return;
      }

      // The spinner spins by the ball's speed; a ball going up through it is accelerated.
      const inSpin = Math.abs(ball.x - SPINNER.x) < SPINNER.w / 2 && Math.abs(ball.y - SPINNER.y) < 8;
      if (inSpin && !spinner.inside) {
        if (ball.vy < 0) {
          ball.vy = Math.min(ball.vy, -BOOST_SPEED);
          ball.vx *= 0.3;
          boostLitAt = now;
          say(pb.boost, now, 900);
          S.sweep(400, 1400, 260, { type: "square", gain: 0.05 });
        }
        spinner.speed = Math.min(40, Math.abs(ball.vy) / 30);
        award(SPINNER.x, SPINNER.y - 20, elapsed, ball.vy < 0 ? 0.8 : 0.5);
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
          // Some flips are aimed across the table: the right flipper at the ramp, the left one at
          // the accelerator.
          f.shot = Math.random() < (f.side > 0 ? 0.45 : 0.6) ? (f.side > 0 ? "ramp" : "boost") : null;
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

    // --- camera ------------------------------------------------------------------------------------
    // A pinhole camera behind the bottom of the table, pitched down onto it; it has no yaw and no
    // roll, so a row of the playfield stays a horizontal row on screen and the floor can be drawn
    // as strips (drawFloor). The pose is a look-at point on the floor, a distance and a pitch.
    const cam = { tx: MID, ty: 330, dist: CAM_WIDE_DIST, pitch: CAM_WIDE_PITCH, ox: CW / 2, oy: CH / 2 };
    const camVel = { tx: 0, ty: 0, dist: 0, pitch: 0, ox: 0, oy: 0 };
    const eye = { x: 0, y: 0, z: 0, c: 1, s: 0 };
    let lens = 1;
    let wideOffset = [CW / 2, CH / 2];
    let camReady = false;
    let lastDraw = 0;

    function setEye() {
      eye.c = Math.cos(cam.pitch);
      eye.s = Math.sin(cam.pitch);
      eye.x = cam.tx;
      eye.y = cam.ty + cam.dist * eye.c;
      eye.z = cam.dist * eye.s;
    }

    // Table point (z up off the playfield) -> [screen x, screen y, depth].
    function proj(x, y, z) {
      const dx = x - eye.x;
      const dy = y - eye.y;
      const dz = z - eye.z;
      const zc = -dy * eye.c - dz * eye.s;
      const yc = -dy * eye.s + dz * eye.c;
      return [cam.ox + (lens * dx) / zc, cam.oy - (lens * yc) / zc, zc];
    }

    // The lens is fitted once, so the wide pose shows the whole cabinet with a margin.
    (function fitLens() {
      Object.assign(cam, { tx: MID, ty: 330, dist: CAM_WIDE_DIST, pitch: CAM_WIDE_PITCH, ox: 0, oy: 0 });
      setEye();
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [x, y] of [[20, 150], [412, 150], [20, H + 30], [412, H + 30], ...ARCH]) {
        for (const z of [0, WALL_H]) {
          const [sx, sy] = proj(x, y, z);
          x0 = Math.min(x0, sx); x1 = Math.max(x1, sx);
          y0 = Math.min(y0, sy); y1 = Math.max(y1, sy);
        }
      }
      lens = Math.min((CW - 30) / (x1 - x0), (CH - 30) / (y1 - y0));
      wideOffset = [CW / 2 - (lens * (x0 + x1)) / 2, CH / 2 - (lens * (y0 + y1)) / 2];
    })();

    // Where the camera wants to be: the whole table while the ball is up the field, close on the
    // ball as it nears the drain. The closeness is an eased curve of the distance to the drain, so
    // the zoom does not start the moment the ball crosses some line.
    function cameraGoal() {
      const bx = ball.x;
      const by = Math.min(ball.y, H);
      let k = 0;
      if (!ball.inLane && plunger.state !== "pull") {
        const d = Math.hypot((bx - MID) * 0.8, by - 640);
        k = Math.max(0, Math.min(1, 1 - (d - 40) / 180));
        k = k * k * (3 - 2 * k);
      }
      const wide = { tx: MID + (bx - MID) * 0.12, ty: 330 + (by - 340) * 0.1, dist: CAM_WIDE_DIST, pitch: CAM_WIDE_PITCH, ox: wideOffset[0], oy: wideOffset[1] };
      const close = { tx: bx, ty: by - 30, dist: CAM_CLOSE_DIST, pitch: CAM_CLOSE_PITCH, ox: CW / 2, oy: CH * 0.55 };
      const out = {};
      for (const key in wide) out[key] = wide[key] + (close[key] - wide[key]) * k;
      return out;
    }

    // A critically damped spring per parameter: it speeds up out of rest and slows into the goal,
    // so the move is quick without a jerk at either end.
    function smoothDamp(key, goal, dt) {
      const omega = 2 / CAM_SMOOTH;
      const x = omega * dt;
      const decay = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
      const change = cam[key] - goal;
      const temp = (camVel[key] + omega * change) * dt;
      camVel[key] = (camVel[key] - omega * temp) * decay;
      cam[key] = goal + (change + temp) * decay;
    }

    function updateCamera(dt) {
      const goal = cameraGoal();
      if (!camReady) {
        Object.assign(cam, goal);
        camReady = true;
      } else {
        for (const key in goal) smoothDamp(key, goal[key], dt);
      }
      setEye();
    }

    // --- drawing ---------------------------------------------------------------------------------

    // The flat layer - printed art, lamps, shadows - is painted in table coordinates every frame
    // and then laid on the floor in perspective.
    const floor = document.createElement("canvas");
    floor.width = W * FLOOR_SCALE;
    floor.height = H * FLOOR_SCALE;
    const fg = floor.getContext("2d");

    function lamp(x, y, r, on, color, off) {
      fg.beginPath();
      fg.arc(x, y, r, 0, Math.PI * 2);
      fg.fillStyle = on ? color : off;
      fg.shadowColor = color;
      fg.shadowBlur = on ? 12 : 0;
      fg.fill();
      fg.shadowBlur = 0;
    }

    function chevron(x, y, dx, dy, size, color) {
      // An arrow head pointing along (dx, dy).
      const px = -dy;
      const py = dx;
      fg.beginPath();
      fg.moveTo(x + dx * size, y + dy * size);
      fg.lineTo(x + px * size - dx * size * 0.2, y + py * size - dy * size * 0.2);
      fg.lineTo(x + px * size * 0.45, y + py * size * 0.45);
      fg.lineTo(x - px * size * 0.45, y - py * size * 0.45);
      fg.lineTo(x - px * size - dx * size * 0.2, y - py * size - dy * size * 0.2);
      fg.closePath();
      fg.fillStyle = color;
      fg.fill();
    }

    function paintFloor(now) {
      fg.setTransform(FLOOR_SCALE, 0, 0, FLOOR_SCALE, 0, 0);
      fg.clearRect(0, 0, W, H);
      fg.drawImage(PLAYFIELD, 0, 0, W, H);
      fg.textAlign = "center";
      fg.textBaseline = "middle";

      // Rollover lanes: a lamp under each lane, lit once the ball rolled through.
      ROLLOVERS.forEach((r, i) => lamp(r.x, 112, 6, lanes[i].on, "#fde047", "#4b3a12"));
      fg.font = "900 13px system-ui, sans-serif";
      fg.fillStyle = "rgba(253,224,71,0.85)";
      fg.fillText(pb.lanesSign || "", MID, 44);

      // Arrows up to the bumpers.
      const pulse = Math.floor(now / 180) % 3;
      for (let i = 0; i < 3; i++) chevron(MID, 352 - i * 15, 0, -1, 9, i === pulse ? "#f97316" : "#4a2412");

      // The ramp's mouth: a lit strip with arrows running up into it and its name under it.
      const rampLit = now - rampLitAt < 700;
      fg.fillStyle = rampLit ? "rgba(250,204,21,0.3)" : "rgba(250,204,21,0.1)";
      fg.beginPath();
      fg.moveTo(RAMP_WALLS[0][0], RAMP_WALLS[0][1]);
      fg.lineTo(RAMP_WALLS[0][2], RAMP_WALLS[0][3]);
      fg.lineTo(RAMP_WALLS[1][2], RAMP_WALLS[1][3]);
      fg.lineTo(RAMP_WALLS[1][0], RAMP_WALLS[1][1]);
      fg.closePath();
      fg.fill();
      const rampPulse = Math.floor(now / 140) % 4;
      const { m0, d } = RAMP_MOUTH;
      for (let i = 0; i < 4; i++) chevron(m0[0] + d[0] * (14 + i * 16), m0[1] + d[1] * (14 + i * 16), d[0], d[1], 8, rampLit || i === rampPulse ? "#facc15" : "#4a3a0a");
      fg.font = "900 13px system-ui, sans-serif";
      fg.fillStyle = "rgba(253,224,71,0.9)";
      fg.fillText(pb.rampSign || "", m0[0] + 4, m0[1] + 24);

      // The accelerator's lane: a strip with arrows into the gate and its name under it.
      fg.fillStyle = now - boostLitAt < 500 ? "rgba(56,189,248,0.35)" : "rgba(56,189,248,0.12)";
      fg.fillRect(SPINNER.x - SPINNER_LANE, SPINNER.y - 40, SPINNER_LANE * 2, 110);
      const spinPulse = Math.floor(now / 160) % 3;
      for (let i = 0; i < 3; i++) chevron(SPINNER.x, SPINNER.y + 56 - i * 13, 0, -1, 7, i === spinPulse ? "#38bdf8" : "#0c3a52");
      fg.font = "900 11px system-ui, sans-serif";
      fg.fillStyle = "rgba(125,211,252,0.9)";
      fg.fillText(pb.boostSign || "", SPINNER.x - 8, SPINNER.y + 82);

      // The medallion with the multiplier the score is on now.
      const b = bucketOf(Math.round(shown));
      const medal = fg.createRadialGradient(203, 402, 4, 210, 410, 34);
      medal.addColorStop(0, "#fef3c7");
      medal.addColorStop(0.6, "#facc15");
      medal.addColorStop(1, "#a16207");
      fg.beginPath();
      fg.arc(210, 410, 32, 0, Math.PI * 2);
      fg.fillStyle = medal;
      fg.fill();
      fg.lineWidth = 3;
      fg.strokeStyle = "#78350f";
      fg.stroke();
      fg.fillStyle = "#422006";
      fg.font = "800 22px system-ui, sans-serif";
      fg.fillText(`×${odds[b].m}`, 210, 411);

      // Contact shadows: the light is overhead, so they sit right under what casts them.
      fg.fillStyle = "rgba(0,0,0,0.45)";
      for (const bp of BUMPERS) {
        fg.beginPath();
        fg.arc(bp.x + 3, bp.y + 5, bp.r + 3, 0, Math.PI * 2);
        fg.fill();
      }
      if (ball.y < H + 10 && !ball.ramp) {
        fg.beginPath();
        fg.ellipse(ball.x + 2, ball.y + 4, BALL_R, BALL_R * 0.85, 0, 0, Math.PI * 2);
        fg.fillStyle = "rgba(0,0,0,0.5)";
        fg.fill();
      }
    }

    // The floor row by row: the camera neither yaws nor rolls, so a screen row is one table row,
    // only scaled - each strip is a single drawImage.
    function floorRow(sy) {
      const k = (cam.oy - sy) / lens;
      const den = eye.s - k * eye.c;
      if (den <= 1e-6) return null; // above the horizon
      const t = (-eye.z * (eye.c + k * eye.s)) / den;
      const zc = -t * eye.c + eye.z * eye.s;
      if (zc < NEAR) return null;
      return eye.y + t;
    }

    function drawFloor() {
      const step = 2;
      for (let sy = 0; sy < CH; sy += step) {
        const ya = floorRow(sy);
        const yb = floorRow(sy + step);
        if (ya === null || yb === null) continue;
        const a = Math.max(0, ya);
        const b = Math.min(H, yb);
        if (b <= a) continue;
        const zc = -(a - eye.y) * eye.c + eye.z * eye.s;
        const scale = lens / zc;
        g.drawImage(floor, 0, a * FLOOR_SCALE, W * FLOOR_SCALE, Math.max(0.5, (b - a) * FLOOR_SCALE), cam.ox + (0 - eye.x) * scale, sy, W * scale, step + 0.7);
      }
    }

    function path(pts) {
      g.beginPath();
      pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
      g.closePath();
    }
    const visible = (pts) => pts.every((p) => p[2] > NEAR);

    // A wall is a vertical face with a lit top edge.
    function wallFace(w) {
      const a = proj(w[0], w[1], 0);
      const b = proj(w[2], w[3], 0);
      const c = proj(w[2], w[3], w.h);
      const d = proj(w[0], w[1], w.h);
      if (!visible([a, b, c, d])) return;
      path([a, b, c, d]);
      g.fillStyle = w.face;
      g.fill();
      g.strokeStyle = w.top;
      g.lineWidth = Math.max(1.5, (w.h > 20 ? 5 : 3.5) * (lens / ((c[2] + d[2]) / 2)));
      g.beginPath();
      g.moveTo(c[0], c[1]);
      g.lineTo(d[0], d[1]);
      g.stroke();
    }

    // A vertical prism over a convex outline: sides far-first, then the top.
    function prism(pts2, z0, z1, side, top) {
      const lo = pts2.map(([x, y]) => proj(x, y, z0));
      const hi = pts2.map(([x, y]) => proj(x, y, z1));
      if (!visible(lo) || !visible(hi)) return null;
      const order = pts2.map((p, i) => i).sort((i, j) => {
        const mi = pts2[i][1] + pts2[(i + 1) % pts2.length][1];
        const mj = pts2[j][1] + pts2[(j + 1) % pts2.length][1];
        return mi - mj;
      });
      for (const i of order) {
        const j = (i + 1) % pts2.length;
        path([lo[i], lo[j], hi[j], hi[i]]);
        g.fillStyle = typeof side === "function" ? side(i) : side;
        g.fill();
      }
      path(hi);
      g.fillStyle = top;
      g.fill();
      return hi;
    }

    function ring(x, y, r, z) {
      const out = [];
      for (let i = 0; i < 20; i++) {
        const a = (Math.PI * 2 * i) / 20;
        out.push(proj(x + Math.cos(a) * r, y + Math.sin(a) * r, z));
      }
      return out;
    }

    // An upright cylinder: base ring, the band between the rings' outer edges, top ring.
    function cylinder(x, y, r, z0, z1, side, top) {
      const lo = ring(x, y, r, z0);
      const hi = ring(x, y, r, z1);
      if (!visible(lo) || !visible(hi)) return null;
      const left = (a) => a.reduce((m, p) => (p[0] < m[0] ? p : m));
      const right = (a) => a.reduce((m, p) => (p[0] > m[0] ? p : m));
      g.fillStyle = side;
      path(lo);
      g.fill();
      path([left(lo), right(lo), right(hi), left(hi)]);
      g.fill();
      g.fillStyle = top;
      path(hi);
      g.fill();
      return hi;
    }

    function drawBumper(bp, i, now) {
      const lit = flash.has(i) && now - flash.get(i) < 140;
      cylinder(bp.x, bp.y, bp.r, 0, 7, lit ? "#facc15" : "#7f1d1d", lit ? "#fef08a" : "#be123c");
      cylinder(bp.x, bp.y, bp.r * 0.6, 7, 19, "#e2e8f0", "#f8fafc");
      if (lit) {
        g.shadowColor = "#fde047";
        g.shadowBlur = 24;
      }
      const top = cylinder(bp.x, bp.y, bp.r * 0.92, 19, 25, lit ? "#ca8a04" : "#9f1239", lit ? "#fde047" : "#fb7185");
      g.shadowBlur = 0;
      if (!top) return;
      const [cx, cy] = proj(bp.x, bp.y, 25);
      const rr = (lens * bp.r) / proj(bp.x, bp.y, 25)[2];
      const shine = g.createRadialGradient(cx - rr * 0.3, cy - rr * 0.25, 1, cx, cy, rr);
      shine.addColorStop(0, "rgba(255,255,255,0.9)");
      shine.addColorStop(0.45, "rgba(255,255,255,0.15)");
      shine.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = shine;
      path(top);
      g.fill();
    }

    function drawSling(pts, s, now) {
      const lit = now - s.lit < 120;
      prism(pts, 0, 18, (i) => (i === 2 ? (lit ? "#fde68a" : "#f8fafc") : "#7f1d1d"), lit ? "#fca5a5" : "#e11d48");
    }

    // The ramp: a see-through plate between two chrome rails, on posts.
    function drawRamp(now) {
      const lit = now - rampLitAt < 700;
      const edge = (i, side) => {
        const a = RAMP[Math.max(0, i - 1)];
        const b = RAMP[Math.min(RAMP.length - 1, i + 1)];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const d = Math.hypot(dx, dy) || 1;
        return [RAMP[i][0] - (dy / d) * RAMP_HALF * side, RAMP[i][1] + (dx / d) * RAMP_HALF * side, RAMP[i][2]];
      };
      const L = RAMP.map((p, i) => edge(i, 1));
      const R = RAMP.map((p, i) => edge(i, -1));
      for (const side of [L, R]) {
        for (let i = 1; i < side.length; i++) {
          const [x, y, z] = side[i];
          if (z < 12) continue;
          const a = proj(x, y, 0);
          const b = proj(x, y, z);
          if (!visible([a, b])) continue;
          g.strokeStyle = "#475569";
          g.lineWidth = Math.max(1.2, (2.5 * lens) / a[2]);
          g.beginPath();
          g.moveTo(a[0], a[1]);
          g.lineTo(b[0], b[1]);
          g.stroke();
        }
      }
      for (let i = 0; i + 1 < RAMP.length; i++) {
        const q = [proj(...L[i]), proj(...L[i + 1]), proj(...R[i + 1]), proj(...R[i])];
        if (!visible(q)) continue;
        path(q);
        g.fillStyle = lit ? "rgba(250,204,21,0.32)" : "rgba(125,211,252,0.22)";
        g.fill();
      }
      for (const side of [L, R]) {
        const pts = side.map(([x, y, z]) => proj(x, y, z + 8));
        if (!visible(pts)) continue;
        g.strokeStyle = lit ? "#fde047" : "#e2e8f0";
        g.lineWidth = Math.max(1.5, (3 * lens) / pts[0][2]);
        g.beginPath();
        pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
        g.stroke();
      }
    }

    // The spinner: a plate turning on an axle across its lane.
    function drawSpinner() {
      const axleZ = 16;
      const half = 8;
      const ca = Math.cos(spinner.angle);
      const sa = Math.sin(spinner.angle);
      const l = SPINNER.x - SPINNER.w / 2;
      const r = SPINNER.x + SPINNER.w / 2;
      const p = [
        proj(l, SPINNER.y + half * ca, axleZ + half * sa),
        proj(r, SPINNER.y + half * ca, axleZ + half * sa),
        proj(r, SPINNER.y - half * ca, axleZ - half * sa),
        proj(l, SPINNER.y - half * ca, axleZ - half * sa),
      ];
      const a1 = proj(SPINNER.x - SPINNER_LANE, SPINNER.y, axleZ);
      const a2 = proj(SPINNER.x + SPINNER_LANE, SPINNER.y, axleZ);
      if (!visible([...p, a1, a2])) return;
      g.strokeStyle = "#94a3b8";
      g.lineWidth = Math.max(1.5, (3 * lens) / a1[2]);
      g.beginPath();
      g.moveTo(a1[0], a1[1]);
      g.lineTo(a2[0], a2[1]);
      g.stroke();
      path(p);
      const lightness = 55 + Math.abs(sa) * 35;
      g.fillStyle = `hsl(199 85% ${lightness}%)`;
      g.fill();
      g.strokeStyle = "#e0f2fe";
      g.lineWidth = 1;
      g.stroke();
    }

    function drawPlunger() {
      const py = 662 + plunger.pull * 22;
      prism([[392, py], [402, py], [402, H + 30], [392, H + 30]], 3, 11, "#64748b", "#94a3b8");
      prism([[388, py - 5], [406, py - 5], [406, py + 2], [388, py + 2]], 2, 14, "#9f1239", "#e11d48");
    }

    function flipperOutline(f) {
      const [tx, ty] = flipperTip(f);
      const pts = [];
      for (let i = 0; i <= 6; i++) {
        const a = f.angle + Math.PI / 2 + (Math.PI * i) / 6;
        pts.push([f.px + Math.cos(a) * 10, f.py + Math.sin(a) * 10]);
      }
      for (let i = 0; i <= 6; i++) {
        const a = f.angle - Math.PI / 2 + (Math.PI * i) / 6;
        pts.push([tx + Math.cos(a) * 5, ty + Math.sin(a) * 5]);
      }
      return pts;
    }

    function drawFlipper(f) {
      prism(flipperOutline(f), 0, 13, "#be123c", "#f1f5f9");
      const pin = proj(f.px, f.py, 13.5);
      if (pin[2] > NEAR) {
        g.beginPath();
        g.arc(pin[0], pin[1], Math.max(1.5, (3 * lens) / pin[2]), 0, Math.PI * 2);
        g.fillStyle = "#475569";
        g.fill();
      }
    }

    function drawBall() {
      if (ball.y > H + 25) return;
      const [cx, cy, zc] = proj(ball.x, ball.y, BALL_R + (ball.z || 0));
      if (zc < NEAR) return;
      const r = (lens * BALL_R) / zc;
      const shine = g.createRadialGradient(cx - r * 0.35, cy - r * 0.45, r * 0.1, cx, cy, r);
      shine.addColorStop(0, "#ffffff");
      shine.addColorStop(0.35, "#e2e8f0");
      shine.addColorStop(0.8, "#64748b");
      shine.addColorStop(1, "#1e293b");
      g.beginPath();
      g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fillStyle = shine;
      g.fill();
    }

    function updateSpinner() {
      spinner.angle += spinner.speed * 0.016 * Math.PI * 2;
      if (spinner.speed > 0.2) {
        const rev = Math.floor(spinner.angle / Math.PI);
        if (rev !== spinner.lastTick) {
          spinner.lastTick = rev;
          S.tone(2200, 20, { type: "square", gain: 0.04 });
        }
      }
      spinner.speed *= 0.97;
    }

    function drawTable(now) {
      const dt = lastDraw ? Math.min(0.05, (now - lastDraw) / 1000) : 0.016;
      lastDraw = now;
      updateCamera(dt);
      updateSpinner();
      paintFloor(now);

      const bg = g.createRadialGradient(CW / 2, CH * 0.45, 40, CW / 2, CH * 0.45, CH * 0.8);
      bg.addColorStop(0, "#151230");
      bg.addColorStop(1, "#04030a");
      g.fillStyle = bg;
      g.fillRect(0, 0, CW, CH);
      g.lineCap = "round";
      g.lineJoin = "round";
      drawFloor();

      // Walls first, far to near: they stand at the edges and along the guides, and nothing on
      // the playfield is ever behind one as seen from the camera.
      for (const w of DRAW_WALLS) wallFace(w);
      if (gateClosed) wallFace(GATE_WALL);

      // Everything that stands on the playfield, far to near.
      const items = [
        ...BUMPERS.map((bp, i) => [bp.y, () => drawBumper(bp, i, now)]),
        [LEFT_SLING[2][1], () => drawSling(LEFT_SLING, SLINGS[0], now)],
        [RIGHT_SLING[2][1], () => drawSling(RIGHT_SLING, SLINGS[1], now)],
        [SPINNER.y, drawSpinner],
        [H, drawPlunger],
        ...flippers.map((f) => [f.py + 8, () => drawFlipper(f)]),
        ...(ball.ramp ? [] : [[ball.y, drawBall]]),
      ].sort((a, b) => a[0] - b[0]);
      for (const [, draw] of items) draw();
      // The ramp is above everything under it; a ball riding it is above the ramp.
      drawRamp(now);
      if (ball.ramp) drawBall();

      g.textAlign = "center";
      g.textBaseline = "middle";
      for (let i = popups.length - 1; i >= 0; i--) {
        const p = popups[i];
        const age = (now - p.t) / 900;
        if (age >= 1) {
          popups.splice(i, 1);
          continue;
        }
        const [sx, sy, zc] = proj(p.x, p.y, 30 + age * 30);
        if (zc < NEAR) continue;
        const size = Math.max(11, Math.min(32, (15 * CAM_WIDE_DIST) / zc));
        g.font = `800 ${size.toFixed(1)}px system-ui, sans-serif`;
        g.globalAlpha = 1 - age;
        g.fillStyle = "#fde047";
        g.strokeStyle = "rgba(0,0,0,0.7)";
        g.lineWidth = 3;
        g.strokeText(p.text, sx, sy);
        g.fillText(p.text, sx, sy);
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
