// The auction's luck roll as plinko: a ball drops through a pyramid of pegs into a row of slots
// labelled with multipliers (AuctionLuck.plinkoLayout: symmetric, the lowest in the middle).
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the ball drops: the
// slot is one of those carrying the rolled multiplier, chosen by the roll's seed, and the path is
// a random order of exactly as many right bounces as that slot needs. The bounces only show it.
//
// The same donor's earlier balls of this auction (roll.past, anonymous donors have none) lie at
// the bottom of their slots, recomputed from their seeds, so they sit where they fell.
//
// Sound: a tick per peg, higher row by row, a clatter as the ball lands, a ding for the slot.
//
// window.AuctionLuckAnimations.plinko(stage, roll, { labels, muted }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const W = 560;
  const H = 640;
  const BALL_R = 8;
  const PEG_R = 4;
  const TOP = 70;
  const SLOT_H = 96;
  const S = window.AuctionLuckSound;
  const K = window.AuctionLuckKit;

  // Where a seed's ball lands and the bounces that take it there.
  function landing(layout, odds, m, seed) {
    const rnd = window.AuctionLuck.rng(seed);
    const candidates = layout.slots.map((oi, j) => (odds[oi] && odds[oi].m === m ? j : -1)).filter((j) => j >= 0);
    if (!candidates.length) return null;
    const slot = candidates[Math.floor(rnd() * candidates.length)];
    const steps = [];
    for (let i = 0; i < layout.rows; i++) steps.push(i < slot ? 1 : 0);
    for (let i = steps.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [steps[i], steps[j]] = [steps[j], steps[i]];
    }
    return { slot, steps, jitter: Array.from({ length: layout.rows + 1 }, () => (rnd() - 0.5) * 6), x0: (rnd() - 0.5) * 10 };
  }

  function play(stage, roll, opts = {}) {
    S.setMuted(opts.muted && opts.muted());
    const labels = opts.labels || {};
    const odds = roll.odds;
    const layout = window.AuctionLuck.plinkoLayout(odds);
    const R = layout.rows;
    const n = R + 1;
    const sx = Math.min(42, (W - 30) / (n + 1));
    const sy = (H - TOP - SLOT_H - 30) / R;
    const cx = W / 2;
    const pegX = (r, i) => cx + (i - r / 2) * sx;
    const pegY = (r) => TOP + r * sy;
    const slotX = (k) => cx + (k - R / 2) * sx;
    const slotTop = TOP + R * sy - 4;

    const path = landing(layout, odds, roll.m, roll.seed || 1);
    const past = (roll.past || []).filter((p) => p.animation === "plinko").map((p) => landing(layout, odds, p.m, p.seed)).filter(Boolean);
    const piles = new Array(n).fill(0);
    past.forEach((p) => piles[p.slot]++);

    const wrap = document.createElement("div");
    wrap.className = "luck-plinko";
    const { el, g } = K.canvas("luck-plinko-board", W, H);
    const note = document.createElement("div");
    note.className = "luck-canvas-note";
    if (past.length) note.textContent = (labels.plinkoPast || "").replace("{{n}}", past.length);
    wrap.append(el, note);
    stage.replaceChildren(wrap);

    // The ball's keyframes: above the first peg, then on top of each row's peg, then the slot.
    const keys = [{ x: cx + path.x0, y: TOP - 50 }];
    let k = 0;
    for (let r = 0; r < R; r++) {
      keys.push({ x: pegX(r, k) + path.jitter[r] * 0.4, y: pegY(r) - PEG_R - BALL_R, row: r });
      k += path.steps[r];
    }
    const restY = (pile) => H - 14 - BALL_R - pile * (BALL_R * 2 - 1);
    keys.push({ x: slotX(path.slot) + path.jitter[R], y: restY(piles[path.slot]), land: true });
    // Each hop's duration: a little faster as the ball gathers speed, the last fall the longest.
    const hopMs = keys.map((_, i) => (i === 0 ? 380 : i === keys.length - 1 ? 420 : Math.max(120, 210 - i * 6)));
    const total = hopMs.slice(1).reduce((s, x) => s + x, 0) + 900;
    let lastHop = 0;
    let lit = -1;
    let litAt = 0;
    let landed = false;

    function drawBoard(now) {
      const bg = g.createLinearGradient(0, 0, 0, H);
      bg.addColorStop(0, "#111827");
      bg.addColorStop(1, "#1e1b4b");
      g.fillStyle = bg;
      g.fillRect(0, 0, W, H);
      // Pegs, with the decorative outer ones of each row.
      for (let r = 0; r < R; r++) {
        for (let i = -1; i <= r + 1; i++) {
          const x = pegX(r, i);
          if (x < 8 || x > W - 8) continue;
          const hot = lit >= 0 && keys[lit] && keys[lit].row === r && Math.abs(keys[lit].x - x) < sx / 2 && now - litAt < 160;
          g.beginPath();
          g.arc(x, pegY(r), hot ? PEG_R + 2 : PEG_R, 0, Math.PI * 2);
          g.fillStyle = hot ? "#fde047" : "#cbd5e1";
          g.shadowColor = "#fde047";
          g.shadowBlur = hot ? 12 : 0;
          g.fill();
          g.shadowBlur = 0;
        }
      }
      // Slots.
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.font = `800 ${Math.round(Math.min(15, sx * 0.4))}px system-ui, sans-serif`;
      for (let j = 0; j < n; j++) {
        const o = odds[layout.slots[j]];
        const c = K.colors(o.m);
        const x = slotX(j) - sx / 2 + 2;
        const win = landed && j === path.slot;
        g.fillStyle = c.fill;
        g.globalAlpha = win ? 1 : 0.85;
        g.fillRect(x, slotTop, sx - 4, H - slotTop - 6);
        g.globalAlpha = 1;
        g.strokeStyle = win ? "#fde047" : c.edge;
        g.lineWidth = win ? 3 : 1.5;
        g.strokeRect(x, slotTop, sx - 4, H - slotTop - 6);
        g.fillStyle = c.text;
        g.fillText(`×${o.m}`, slotX(j), slotTop + 16);
      }
      // The donor's earlier balls.
      const pile = new Array(n).fill(0);
      past.forEach((p) => {
        drawBall(slotX(p.slot) + p.jitter[R] * 0.5, restY(pile[p.slot]++), true);
      });
    }

    function drawBall(x, y, old) {
      const shine = g.createRadialGradient(x - 3, y - 3, 1, x, y, BALL_R);
      shine.addColorStop(0, old ? "#e5e7eb" : "#ffffff");
      shine.addColorStop(1, old ? "#6b7280" : "#f59e0b");
      g.beginPath();
      g.arc(x, y, BALL_R, 0, Math.PI * 2);
      g.fillStyle = shine;
      g.fill();
    }

    function positionAt(elapsed) {
      let t = elapsed;
      for (let i = 1; i < keys.length; i++) {
        if (t < hopMs[i] || i === keys.length - 1) {
          const a = keys[i - 1];
          const b = keys[i];
          const u = Math.min(1, t / hopMs[i]);
          // A hop: up off the peg and down onto the next one; the first and last are plain falls.
          const plain = i === 1 || b.land;
          const y = plain ? a.y + (b.y - a.y) * u * u : a.y + (b.y - a.y) * u - 14 * 4 * u * (1 - u);
          return { x: a.x + (b.x - a.x) * (plain ? u : Math.sin((u * Math.PI) / 2)), y, hop: i, done: u >= 1 };
        }
        t -= hopMs[i];
      }
      const end = keys[keys.length - 1];
      return { x: end.x, y: end.y, hop: keys.length - 1, done: true };
    }

    function land() {
      landed = true;
      S.noise(70, { filter: "lowpass", freq: 900, gain: 0.35 });
      S.tone(1400, 120, { type: "triangle", gain: 0.08 });
      S.tone(1050, 160, { type: "triangle", gain: 0.06, delay: 60 });
    }

    const run = K.run({
      step(elapsed, dt, now) {
        const p = positionAt(elapsed);
        // A new hop began: the ball just struck the previous key's peg.
        if (p.hop !== lastHop) {
          const hit = p.hop - 1;
          if (keys[hit] && keys[hit].row !== undefined) {
            lit = hit;
            litAt = now;
            S.tone(420 + keys[hit].row * 38, 50, { type: "triangle", gain: 0.09 });
            S.noise(18, { filter: "bandpass", freq: 3200, q: 3, gain: 0.12 });
          }
          lastHop = p.hop;
        }
        if (p.done && !landed) land();
        drawBoard(now);
        drawBall(p.x, p.y, false);
        return elapsed > total;
      },
      end() {
        if (!landed) land();
        const end = keys[keys.length - 1];
        drawBoard(performance.now());
        drawBall(end.x, end.y, false);
      },
    });
    return run;
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.plinko = play;
})();
