// The auction's luck roll as a pinball table: a ball bounces off bumpers, every hit scores, and the
// score at the drain says the multiplier - each step of the odds is a band of 3000 points
// (AuctionLuck.pinballThresholds), the last one open-ended.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the ball is
// launched: the physics is real, but what a hit is worth is not - each hit gets a share of the
// points still missing to a score inside the rolled band, so whatever path the ball takes, it
// drains inside that band. The flippers keep the ball alive until the play time is up and then
// stop, and the ball drains.
//
// window.AuctionLuckAnimations.pinball(stage, roll, { labels }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const W = 400;
  const H = 620;
  const BALL_R = 9;
  const GRAVITY = 900; // px/s^2
  const PLAY_MS = 9000;
  const MAX_MS = 16000;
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

  const BUMPERS = [
    { x: 130, y: 150, r: 26 },
    { x: 270, y: 150, r: 26 },
    { x: 200, y: 225, r: 28 },
    { x: 115, y: 300, r: 20 },
    { x: 285, y: 300, r: 20 },
  ];
  // Static walls as segments: the outer shell, the shooter lane's wall, the slopes to the flippers.
  const WALLS = [
    [20, 620, 20, 110],
    [370, 620, 370, 120],
    [395, 620, 395, 90],
    [20, 110, 60, 50],
    [60, 50, 140, 20],
    [140, 20, 260, 20],
    [260, 20, 340, 50],
    [340, 50, 395, 90],
    [20, 470, 120, 540],
    [370, 470, 280, 540],
    [60, 360, 60, 440],
    [330, 360, 330, 440],
  ];
  const FLIPPERS = [
    { px: 122, py: 542, len: 62, rest: 0.5, up: -0.45, side: -1, angle: 0.5, active: 0 },
    { px: 278, py: 542, len: 62, rest: Math.PI - 0.5, up: Math.PI + 0.45, side: 1, angle: Math.PI - 0.5, active: 0 },
  ];

  function closestOnSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;
    let t = ((px - x1) * dx + (py - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return [x1 + dx * t, y1 + dy * t];
  }

  function play(stage, roll, opts = {}) {
    tone.muted = opts.muted && opts.muted();
    const labels = opts.labels || {};
    const odds = roll.odds;
    const thresholds = window.AuctionLuck.pinballThresholds(odds);
    const idx = roll.index;
    const low = thresholds[idx];
    const high = idx + 1 < thresholds.length ? thresholds[idx + 1] : low + 3000;
    // Where the ball drains: inside the band, away from its edges.
    const target = Math.round(low + (high - low) * (idx === 0 ? 0.15 + Math.random() * 0.6 : 0.1 + Math.random() * 0.8));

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
    scoreBox.append(scoreLabel, scoreValue, scoreMult);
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
    function fit() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    fit();

    // --- state ---
    let score = 0;
    let shown = 0;
    const ball = { x: 383, y: 580, vx: 0, vy: -1250 - Math.random() * 120 };
    const flash = new Map(); // bumper index -> time
    const popups = []; // { x, y, text, t }
    let t0 = 0;
    let last = 0;
    let raf = 0;
    let finished = false;
    let resolve;
    const done = new Promise((r) => (resolve = r));
    let stuckSince = 0;

    function bucketOf(points) {
      let b = 0;
      for (let i = 0; i < thresholds.length; i++) if (points >= thresholds[i]) b = i;
      return b;
    }

    function updatePanel() {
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
    }

    // A hit is worth a share of what is still missing, so the score approaches the target over the
    // play time, never past it.
    function award(x, y, elapsed) {
      const missing = target - score;
      if (missing <= 0) return;
      const timeLeft = Math.max(0, PLAY_MS - elapsed);
      const share = timeLeft < 600 ? 1 : Math.min(0.5, 0.12 + 700 / timeLeft);
      let pts = Math.max(25, Math.round((missing * share) / 25) * 25);
      pts = Math.min(pts, missing);
      score += pts;
      popups.push({ x, y, text: `+${pts}`, t: performance.now() });
      tone(500 + Math.random() * 500, 80, "square", 0.035);
    }

    function collideSegment(x1, y1, x2, y2, bounce = 0.55, kick = null) {
      const [cx, cy] = closestOnSegment(ball.x, ball.y, x1, y1, x2, y2);
      const dx = ball.x - cx;
      const dy = ball.y - cy;
      const d = Math.hypot(dx, dy);
      if (d >= BALL_R || d === 0) return false;
      const nx = dx / d;
      const ny = dy / d;
      ball.x = cx + nx * BALL_R;
      ball.y = cy + ny * BALL_R;
      const vn = ball.vx * nx + ball.vy * ny;
      if (vn < 0) {
        ball.vx -= (1 + bounce) * vn * nx;
        ball.vy -= (1 + bounce) * vn * ny;
      }
      if (kick) {
        ball.vx += nx * kick;
        ball.vy += ny * kick;
      }
      return true;
    }

    function physics(dt, elapsed) {
      ball.vy += GRAVITY * dt;
      ball.x += ball.vx * dt;
      ball.y += ball.vy * dt;

      for (const [x1, y1, x2, y2] of WALLS) collideSegment(x1, y1, x2, y2, 0.5);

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
          ball.vx -= 2 * vn * nx;
          ball.vy -= 2 * vn * ny;
          ball.vx += nx * 260;
          ball.vy += ny * 260;
          flash.set(i, performance.now());
          award(b.x, b.y - b.r, elapsed);
        }
      });

      // The flippers are tapped, as a player taps them: a short pulse when the ball comes near,
      // then down again - a flipper held up forms a pocket the ball can rest in.
      const flipping = elapsed < PLAY_MS;
      for (const f of FLIPPERS) {
        const near = ball.y > f.py - 70 && Math.sign(ball.x - 200) === f.side && ball.vy > -50;
        if (flipping && near && elapsed >= (f.readyAt || 0)) {
          f.upUntil = elapsed + 160;
          f.readyAt = elapsed + 420;
        }
        f.active = elapsed < (f.upUntil || 0) ? 1 : 0;
        const goal = f.active ? f.up : f.rest;
        const prev = f.angle;
        f.angle += (goal - f.angle) * Math.min(1, dt * 28);
        const moving = Math.abs(f.angle - prev) > 0.01;
        const ex = f.px + Math.cos(f.angle) * f.len;
        const ey = f.py + Math.sin(f.angle) * f.len;
        if (collideSegment(f.px, f.py, ex, ey, 0.35, moving && f.active ? 720 : null) && moving && f.active) {
          ball.vy = Math.min(ball.vy, -820 - Math.random() * 260);
          ball.vx += -f.side * (80 + Math.random() * 160);
        }
      }

      const speed = Math.hypot(ball.vx, ball.vy);
      if (speed > 1700) {
        ball.vx *= 1700 / speed;
        ball.vy *= 1700 / speed;
      }
      // A ball resting somewhere it should not gets a nudge.
      if (speed < 40 && ball.y < H - 30) {
        if (!stuckSince) stuckSince = elapsed;
        else if (elapsed - stuckSince > 500) {
          ball.vy = -650;
          ball.vx = (Math.random() - 0.5) * 400;
          stuckSince = 0;
        }
      } else stuckSince = 0;
    }

    function drawTable(now) {
      const bg = g.createLinearGradient(0, 0, 0, H);
      bg.addColorStop(0, "#1e1b4b");
      bg.addColorStop(1, "#3b0764");
      g.fillStyle = "#0c0a09";
      g.fillRect(0, 0, W, H);
      g.beginPath();
      g.moveTo(20, 620);
      g.lineTo(20, 110);
      g.lineTo(60, 50);
      g.lineTo(140, 20);
      g.lineTo(260, 20);
      g.lineTo(340, 50);
      g.lineTo(395, 90);
      g.lineTo(395, 620);
      g.closePath();
      g.fillStyle = bg;
      g.fill();

      g.strokeStyle = "#a78bfa";
      g.lineWidth = 4;
      g.lineCap = "round";
      for (const [x1, y1, x2, y2] of WALLS) {
        g.beginPath();
        g.moveTo(x1, y1);
        g.lineTo(x2, y2);
        g.stroke();
      }

      // The centre medallion: the multiplier the score is in now.
      const b = bucketOf(Math.round(shown));
      g.beginPath();
      g.arc(200, 410, 34, 0, Math.PI * 2);
      g.fillStyle = "#facc15";
      g.fill();
      g.lineWidth = 4;
      g.strokeStyle = "#92400e";
      g.stroke();
      g.fillStyle = "#422006";
      g.font = "800 22px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(`×${odds[b].m}`, 200, 411);

      BUMPERS.forEach((bp, i) => {
        const lit = flash.has(i) && now - flash.get(i) < 160;
        g.beginPath();
        g.arc(bp.x, bp.y, bp.r, 0, Math.PI * 2);
        g.fillStyle = lit ? "#fef08a" : "#e11d48";
        g.shadowColor = lit ? "#fde047" : "transparent";
        g.shadowBlur = lit ? 24 : 0;
        g.fill();
        g.shadowBlur = 0;
        g.beginPath();
        g.arc(bp.x, bp.y, bp.r * 0.55, 0, Math.PI * 2);
        g.fillStyle = lit ? "#fff" : "#fecdd3";
        g.fill();
      });

      g.lineWidth = 11;
      g.strokeStyle = "#f9fafb";
      for (const f of FLIPPERS) {
        g.beginPath();
        g.moveTo(f.px, f.py);
        g.lineTo(f.px + Math.cos(f.angle) * f.len, f.py + Math.sin(f.angle) * f.len);
        g.stroke();
      }

      const shine = g.createRadialGradient(ball.x - 3, ball.y - 3, 1, ball.x, ball.y, BALL_R);
      shine.addColorStop(0, "#ffffff");
      shine.addColorStop(1, "#94a3b8");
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
        g.fillText(p.text, p.x, p.y - age * 40);
      }
      g.globalAlpha = 1;
    }

    function finish() {
      if (finished) return;
      finished = true;
      cancelAnimationFrame(raf);
      score = target;
      shown = target;
      updatePanel();
      drawTable(performance.now());
      tone(odds[idx].m === 0 ? 160 : 990, 380, odds[idx].m === 0 ? "sawtooth" : "triangle", 0.08);
      resolve();
    }

    function frame(now) {
      if (finished) return;
      if (!t0) {
        t0 = now;
        last = now;
      }
      const elapsed = now - t0;
      let dt = Math.min(0.033, (now - last) / 1000);
      last = now;
      // Sub-steps keep a fast ball from passing through a thin wall.
      const steps = 4;
      for (let i = 0; i < steps; i++) physics(dt / steps, elapsed);
      updatePanel();
      drawTable(now);
      const drained = ball.y > H + 20 || (ball.x < 370 && ball.y > 600);
      if (drained && elapsed > 1500) {
        if (elapsed < PLAY_MS) {
          // Drained early: a new ball from the lane, as a real table gives one.
          Object.assign(ball, { x: 383, y: 580, vx: 0, vy: -1250 - Math.random() * 120 });
        } else {
          // The rest of the band as a drain bonus, counted up on the panel.
          if (score < target) {
            popups.push({ x: 200, y: 480, text: `+${target - score}`, t: now });
            score = target;
          }
          setTimeout(finish, 900);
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
        updatePanel();
        drawTable(now);
        raf = requestAnimationFrame(tick);
      }
      raf = requestAnimationFrame(tick);
    }

    if (reduceMotion) setTimeout(finish, 50);
    else raf = requestAnimationFrame(frame);
    tone(320, 120, "sawtooth", 0.04);

    return { done, skip: finish };
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.pinball = play;
})();
