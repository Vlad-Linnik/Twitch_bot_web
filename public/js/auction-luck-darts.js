// The auction's luck roll as darts: a board laid out like a real one - 20 sectors, a bull, thin
// treble and double rings - whose cells each carry a multiplier, the big ones on the thin rings
// and the bull beside small ones in the singles, each multiplier's total area its chance
// (AuctionLuck.dartBoard), a wandering aim, a throw.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the throw: the
// point the dart sticks in is inside one of the rolled multiplier's cells (picked by area), away
// from its edges, chosen by the roll's seed.
//
// The aim is where the thrower WANTS the dart, and nobody aims at x0: it settles on a point near
// the hit that lies in a cell of any other multiplier, and the dart lands a little off it - in
// the x0 next door, if that is what was rolled. The aim is drawn from the hit, never the other way
// round, so it changes nothing of the odds or the RTL.
//
// The same donor's earlier darts of this auction (roll.past, anonymous donors have none) stay
// stuck in the board where they hit - the point comes from their seed again.
//
// The thrower is the donor: a stick figure on the left with their name over the head, who cocks
// the arm while the aim drifts and throws from the hand.
//
// Sound: a breath while aiming, a whoosh, the thud into the board, the shaft's twang.
//
// window.AuctionLuckAnimations.darts(stage, roll, { labels, muted, donor }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const W = 800;
  const H = 560;
  const CX = 530;
  const CY = 280;
  const THROWER = { x: 130, y: 505, h: 230 };
  const ARM_MS = 160; // the throwing arm's swing, at the start of the flight
  const R = 230;
  const AIM_MS = 2300;
  const FLY_MS = 420;
  const WOBBLE_MS = 600;
  const ARC = 70; // how high the flight bows above the straight line, px
  // Where the hand is when it lets go, for a dart whose throw was not seen (an old one, a skip).
  const HAND = { x: THROWER.x + 60, y: THROWER.y - 180 };
  // Every multiplier on the board has a colour of its own, so the cells of one can be told from
  // another's at a glance: x0 red and x1 grey as everywhere in the auction, the rest from this
  // list in rising order (up to 12 outcomes, so ten colours always suffice).
  const ZERO = "#b91c1c";
  const ONE = "#64748b";
  const PALETTE = ["#2563eb", "#0d9488", "#16a34a", "#ca8a04", "#ea580c", "#db2777", "#9333ea", "#0891b2", "#65a30d", "#f59e0b"];
  function boardColors(board) {
    const ms = Array.from(new Set(board.cells.map((c) => c.m))).sort((a, b) => a - b);
    const map = new Map();
    let next = 0;
    for (const m of ms) map.set(m, m === 0 ? ZERO : m === 1 ? ONE : PALETTE[next++ % PALETTE.length]);
    return map;
  }
  const S = window.AuctionLuckSound;
  const K = window.AuctionLuckKit;

  function hitPoint(board, m, seed) {
    const mine = board.cells.filter((c) => c.m === m);
    if (!mine.length) return null;
    const rnd = window.AuctionLuck.rng(seed);
    // A cell by area, so a wide single is hit as often as its size says.
    let pick = rnd() * mine.reduce((s, c) => s + c.area, 0);
    let cell = mine[mine.length - 1];
    for (const c of mine) {
      pick -= c.area;
      if (pick <= 0) {
        cell = c;
        break;
      }
    }
    // Inside the cell with a margin from every edge (radius by area, so the cell is hit evenly).
    const span = cell.a1 - cell.a0;
    const a = cell.a0 + span * (cell.sector < 0 ? rnd() : 0.2 + rnd() * 0.6);
    const pad = (cell.r1 - cell.r0) * 0.25;
    const r0 = cell.r0 > 0 ? cell.r0 + pad : 0;
    const r1 = cell.r1 - pad;
    const r = R * Math.sqrt(r0 * r0 + rnd() * (r1 * r1 - r0 * r0));
    return { x: CX + Math.cos(a) * r, y: CY + Math.sin(a) * r, tilt: (rnd() - 0.5) * 0.5, hue: Math.floor(rnd() * 360), cell };
  }

  // The cell under a point of the board, or null off it.
  function cellAt(board, x, y) {
    const r = Math.hypot(x - CX, y - CY) / R;
    if (r >= 1) return null;
    const step = (Math.PI * 2) / board.sectors;
    const a = Math.atan2(y - CY, x - CX);
    const k = Math.floor((((a + Math.PI / 2 + step / 2) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) / step) % board.sectors;
    return board.cells.find((c) => r >= c.r0 && r < c.r1 && (c.sector < 0 || c.sector === k)) || null;
  }

  // Where the thrower aims: a point near the hit, in a cell that is not x0 and away from the
  // board's rim. Usually a short miss (a dart never lands exactly where it was aimed); when the hit
  // is in a wide x0 cell, the nearest other multiplier, searched outwards. A board with nothing but
  // x0 has no such point, and there the aim is the hit itself.
  function aimPoint(board, hit, seed) {
    const rnd = window.AuctionLuck.rng((seed ^ 0x5bd1e995) >>> 0);
    // The whole neighbourhood the settled aim still trembles over should be clear of x0, not just
    // its centre; where the other multipliers are only thin rings too narrow for that, the margin
    // shrinks.
    const clear = (x, y) => {
      const c = cellAt(board, x, y);
      return c && c.m !== 0 && Math.hypot(x - CX, y - CY) < R * 0.96;
    };
    for (const margin of [9, 5, 0]) {
      const ok = (x, y) => clear(x, y) && (!margin || [0, 1, 2, 3, 4, 5, 6, 7].every((i) => clear(x + Math.cos(i * 0.785) * margin, y + Math.sin(i * 0.785) * margin)));
      for (let tries = 0; tries < 400; tries++) {
        // The search radius grows slowly: the first tries stay within a natural miss.
        const reach = 6 + Math.min(tries, 200) * 0.75;
        const d = reach * (0.5 + rnd() * 0.5);
        const a = rnd() * Math.PI * 2;
        const x = hit.x + Math.cos(a) * d;
        const y = hit.y + Math.sin(a) * d;
        if (ok(x, y)) return { x, y };
      }
    }
    return { x: hit.x, y: hit.y };
  }

  function play(stage, roll, opts = {}) {
    S.setMuted(opts.muted && opts.muted());
    const labels = opts.labels || {};
    const odds = roll.odds;
    const board = window.AuctionLuck.dartBoard(odds);
    const colorOf = boardColors(board);
    // A stuck dart keeps the direction it flew in: the tail points back along the flight's last
    // stretch, i.e. towards the thrower and, the arc coming down, a little up. The flight is
    // x = from + dx*u^2, y = from + dy*u^2 - sin(u*PI)*ARC, so at u = 1 it moves along
    // (2dx, 2dy + PI*ARC). The seed's tilt only nudges it, as real darts never land quite alike.
    function stuckAngle(p, from) {
      const f = from || HAND;
      return Math.atan2(2 * (p.y - f.y) + Math.PI * ARC, 2 * (p.x - f.x)) + Math.PI + (p.tilt || 0) * 0.3;
    }

    const hit = hitPoint(board, roll.m, roll.seed || 1) || { x: CX, y: CY, tilt: 0, hue: 30, cell: null };
    const aim = aimPoint(board, hit, roll.seed || 1);
    const past = (roll.past || []).filter((p) => p.animation === "darts").map((p) => hitPoint(board, p.m, p.seed)).filter(Boolean);

    const wrap = document.createElement("div");
    wrap.className = "luck-darts";
    const { el, g } = K.canvas("luck-darts-board", W, H);
    const note = document.createElement("div");
    note.className = "luck-canvas-note";
    note.textContent = past.length ? (labels.dartsPast || "").replace("{{n}}", past.length) : labels.aiming || "";
    wrap.append(el, note);
    stage.replaceChildren(wrap);

    // The aim: a drift around the board that narrows onto the hit point.
    const rnd = Math.random;
    const wob = [rnd() * 6, rnd() * 6, rnd() * 6, rnd() * 6];
    function aimAt(t) {
      const u = Math.min(1, t / AIM_MS);
      const spread = (1 - K.ease.out(u)) * R * 0.75 + 6;
      return {
        x: aim.x + spread * (Math.sin(t / 430 + wob[0]) * 0.7 + Math.sin(t / 170 + wob[1]) * 0.3),
        y: aim.y + spread * (Math.cos(t / 510 + wob[2]) * 0.7 + Math.sin(t / 210 + wob[3]) * 0.3),
      };
    }

    let shake = 0;
    let state = "aim";
    let thrownAt = 0;
    let breath = null;
    let release = null;
    let prevPos = null;

    function drawBoard(now, highlight) {
      g.clearRect(0, 0, W, H);
      const sx = shake > 0 ? (Math.random() - 0.5) * shake : 0;
      const sy = shake > 0 ? (Math.random() - 0.5) * shake : 0;
      g.save();
      g.translate(sx, sy);
      // Cabinet shadow and the black surround.
      g.beginPath();
      g.arc(CX + 6, CY + 10, R + 22, 0, Math.PI * 2);
      g.fillStyle = "rgba(0,0,0,0.5)";
      g.fill();
      g.beginPath();
      g.arc(CX, CY, R + 22, 0, Math.PI * 2);
      g.fillStyle = "#111";
      g.fill();
      // The cells: exactly the multiplier's own colour everywhere, the bull included. No darker
      // shade on every other sector, as a real board has: darkened, yellow reads as brown and blue
      // as navy, i.e. as another multiplier. The wire is what separates the sectors.
      for (const cell of board.cells) {
        cellPath(cell);
        g.fillStyle = colorOf.get(cell.m);
        g.fill("evenodd");
      }
      // The cell the dart is in, lit up (after every fill, so no neighbour paints over its edge).
      if (highlight && hit.cell) {
        cellPath(hit.cell);
        g.fillStyle = "rgba(255,255,255,0.3)";
        g.fill("evenodd");
      }
      // The wire: circles at every band edge and spokes between the sectors.
      g.strokeStyle = "#d1d5db";
      g.lineWidth = 1.5;
      const radii = Array.from(new Set(board.cells.map((c) => c.r1)));
      for (const r of radii) {
        g.beginPath();
        g.arc(CX, CY, r * R, 0, Math.PI * 2);
        g.stroke();
      }
      const spokeFrom = Math.min(...board.cells.filter((c) => c.sector >= 0).map((c) => c.r0));
      for (const cell of board.cells) {
        if (cell.sector < 0 || cell.r0 !== spokeFrom) continue;
        g.beginPath();
        g.moveTo(CX + Math.cos(cell.a0) * spokeFrom * R, CY + Math.sin(cell.a0) * spokeFrom * R);
        g.lineTo(CX + Math.cos(cell.a0) * R, CY + Math.sin(cell.a0) * R);
        g.stroke();
      }
      // Each cell's multiplier at its middle, sized to the cell; the bull's in the centre.
      g.textAlign = "center";
      g.textBaseline = "middle";
      for (const cell of board.cells) {
        const thick = (cell.r1 - cell.r0) * R;
        const label = `×${cell.m}`;
        let x = CX;
        let y = CY;
        let size;
        if (cell.kind === "bull") {
          if (board.cells.some((o) => o.kind === "outerBull" && o.m === cell.m)) continue; // said once, on the outer bull
          size = 9;
        } else if (cell.kind === "outerBull") {
          size = 12;
          const same = board.cells.some((o) => o.kind === "bull" && o.m === cell.m);
          if (!same) y = CY - ((cell.r0 + cell.r1) / 2) * R;
        } else {
          const mid = (cell.a0 + cell.a1) / 2;
          const r = ((cell.r0 + cell.r1) / 2) * R;
          const arc = (cell.a1 - cell.a0) * r;
          x = CX + Math.cos(mid) * r;
          y = CY + Math.sin(mid) * r;
          size = Math.round(Math.max(9, Math.min(18, thick * 0.7, (arc / Math.max(2, label.length)) * 1.6)));
        }
        g.font = `900 ${size}px system-ui, sans-serif`;
        g.fillStyle = "#fff";
        g.strokeStyle = "rgba(0,0,0,0.6)";
        g.lineWidth = 3;
        g.strokeText(label, x, y);
        g.fillText(label, x, y);
      }
      past.forEach((p) => drawDart(p.x, p.y, 1, true, p.hue, stuckAngle(p, null)));
      g.restore();
    }

    function cellPath(cell) {
      g.beginPath();
      if (cell.sector < 0) {
        g.arc(CX, CY, cell.r1 * R, 0, Math.PI * 2);
        if (cell.r0 > 0) g.arc(CX, CY, cell.r0 * R, 0, Math.PI * 2, true);
        return;
      }
      g.arc(CX, CY, cell.r1 * R, cell.a0, cell.a1);
      g.arc(CX, CY, cell.r0 * R, cell.a1, cell.a0, true);
      g.closePath();
    }

    // A dart: the tip at (x, y), the barrel and flights behind it, turned by `rot` (0 = the tail
    // to the right of the tip); `scale` > 1 while it is still close.
    function drawDart(x, y, scale, old, hue, rot) {
      g.save();
      g.translate(x, y);
      // The shadow falls down and to the right on the screen whichever way the dart points.
      g.save();
      g.translate(3, 5);
      g.rotate(rot);
      g.scale(scale, scale);
      g.fillStyle = "rgba(0,0,0,0.35)";
      g.fillRect(4, -2, 46, 4);
      g.restore();
      g.rotate(rot);
      g.scale(scale, scale);
      g.fillStyle = "#9ca3af";
      g.fillRect(0, -1, 12, 2);
      const barrel = g.createLinearGradient(0, -4, 0, 4);
      barrel.addColorStop(0, old ? "#9ca3af" : "#f8fafc");
      barrel.addColorStop(1, old ? "#4b5563" : "#64748b");
      g.fillStyle = barrel;
      g.fillRect(12, -3.5, 22, 7);
      g.fillStyle = "#1f2937";
      g.fillRect(34, -1.5, 12, 3);
      g.fillStyle = `hsl(${hue}, ${old ? 35 : 85}%, ${old ? 40 : 55}%)`;
      g.beginPath();
      g.moveTo(40, 0);
      g.lineTo(56, -10);
      g.lineTo(58, 0);
      g.lineTo(56, 10);
      g.closePath();
      g.fill();
      g.restore();
    }

    // The donor. `swing` 0 = the arm cocked back by the head, 1 = thrown through towards the board.
    function drawThrower(swing, now, holding) {
      const e = K.ease.out(Math.min(1, swing));
      const bob = swing > 0 ? 0 : Math.sin(now / 300) * 0.06;
      const body = K.stickman(g, {
        x: THROWER.x,
        y: THROWER.y,
        h: THROWER.h,
        lean: 0.06 + e * 0.22,
        armR: [-0.45 + e * 0.35 + bob, -2.5 + e * 2.3 + bob],
        armL: [2.3 - e * 0.5, 1.9 - e * 0.4],
        legs: [1.95, 1.22],
      });
      if (holding) {
        // Held between the fingers, tip towards the aim.
        const a = Math.atan2(holding.y - body.handR.y, holding.x - body.handR.x);
        drawDart(body.handR.x + Math.cos(a) * 16, body.handR.y + Math.sin(a) * 16, 0.75, false, hit.hue, a + Math.PI);
      }
      K.nameTag(g, opts.donor, body.head.x, body.headTop.y - 6);
      return body;
    }

    function drawAim(p) {
      g.strokeStyle = "rgba(255,255,255,0.9)";
      g.lineWidth = 2;
      g.beginPath();
      g.arc(p.x, p.y, 16, 0, Math.PI * 2);
      g.moveTo(p.x - 26, p.y);
      g.lineTo(p.x - 8, p.y);
      g.moveTo(p.x + 8, p.y);
      g.lineTo(p.x + 26, p.y);
      g.moveTo(p.x, p.y - 26);
      g.lineTo(p.x, p.y - 8);
      g.moveTo(p.x, p.y + 8);
      g.lineTo(p.x, p.y + 26);
      g.stroke();
    }

    function thud() {
      shake = 7;
      S.noise(90, { filter: "lowpass", freq: 500, gain: 0.55 });
      S.tone(95, 120, { type: "sine", gain: 0.25 });
      // The shaft's twang: a quick vibrato.
      for (let i = 0; i < 5; i++) S.tone(190 + (i % 2) * 18, 70, { type: "triangle", gain: 0.05 - i * 0.008, delay: 40 + i * 60 });
    }

    const run = K.run({
      step(elapsed, dt, now) {
        shake = Math.max(0, shake - dt * 30);
        if (state === "aim") {
          if (!breath) {
            breath = S.loop({ filter: "bandpass", freq: 700, q: 0.8, gain: 0.05 });
          }
          breath.set(0.5 + 0.5 * Math.sin(elapsed / 300), 600 + 200 * Math.sin(elapsed / 300));
          drawBoard(now, false);
          const aim = aimAt(elapsed);
          drawAim(aim);
          release = drawThrower(0, now, aim).handR;
          if (elapsed >= AIM_MS) {
            state = "fly";
            thrownAt = elapsed;
            breath.stop();
            S.noise(FLY_MS, { filter: "bandpass", freq: 500, slide: 2500, q: 1.2, gain: 0.25 });
          }
          return false;
        }
        const t = elapsed - thrownAt;
        if (state === "fly") {
          const u = Math.min(1, t / FLY_MS);
          const e = K.ease.in(u);
          // From the thrower's hand along a low arc into the board, the tip leading.
          const from = release || HAND;
          const x = from.x + (hit.x - from.x) * e;
          const y = from.y + (hit.y - from.y) * e - Math.sin(u * Math.PI) * ARC;
          // Pointing along its own path: the direction of the last step.
          const heading = prevPos ? Math.atan2(y - prevPos.y, x - prevPos.x) : Math.atan2(hit.y - from.y, hit.x - from.x);
          prevPos = { x, y };
          drawBoard(now, false);
          drawThrower(t / ARM_MS, now, null);
          drawDart(x, y, 1 + (1 - e) * 0.4, false, hit.hue, heading + Math.PI);
          if (u >= 1) {
            state = "stuck";
            thud();
            note.textContent = past.length ? note.textContent : "";
          }
          return false;
        }
        const w = Math.max(0, 1 - (t - FLY_MS) / WOBBLE_MS);
        drawBoard(now, true);
        drawThrower(1, now, null);
        drawDart(hit.x, hit.y, 1, false, hit.hue, stuckAngle(hit, release) + Math.sin((t - FLY_MS) / 18) * 0.12 * w);
        return t > FLY_MS + WOBBLE_MS + 500;
      },
      end() {
        if (breath) breath.stop();
        if (state !== "stuck") thud();
        shake = 0;
        drawBoard(performance.now(), true);
        drawThrower(1, performance.now(), null);
        drawDart(hit.x, hit.y, 1, false, hit.hue, stuckAngle(hit, release));
      },
    });
    return run;
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.darts = play;
})();
