// The auction's luck roll as darts: a board of rings, the biggest multiplier the bull in the
// middle and smaller ones outwards, each ring's area its chance (AuctionLuck.dartRings), a
// wandering aim, a throw.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the throw: the
// point the dart sticks in is inside the rolled multiplier's ring, away from its edges, chosen
// by the roll's seed. The aim drifts around and settles there; it never decides anything.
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
  const S = window.AuctionLuckSound;
  const K = window.AuctionLuckKit;

  function hitPoint(rings, m, seed) {
    const ring = rings.find((x) => x.m === m);
    if (!ring) return null;
    const rnd = window.AuctionLuck.rng(seed);
    const a = rnd() * Math.PI * 2;
    // Inside the ring with a margin from both edges (by area, so a wide ring is hit evenly).
    const pad = Math.min(0.2, (ring.outer - ring.inner) * 0.2);
    const r0 = ring.inner + (ring.inner > 0 ? pad : 0);
    const r1 = ring.outer - pad;
    const r = R * Math.sqrt(r0 * r0 + rnd() * (r1 * r1 - r0 * r0));
    return { x: CX + Math.cos(a) * r, y: CY + Math.sin(a) * r, tilt: (rnd() - 0.5) * 0.5, hue: Math.floor(rnd() * 360) };
  }

  function play(stage, roll, opts = {}) {
    S.setMuted(opts.muted && opts.muted());
    const labels = opts.labels || {};
    const odds = roll.odds;
    const rings = window.AuctionLuck.dartRings(odds);
    const hit = hitPoint(rings, roll.m, roll.seed || 1) || { x: CX, y: CY, tilt: 0, hue: 30 };
    const past = (roll.past || []).filter((p) => p.animation === "darts").map((p) => hitPoint(rings, p.m, p.seed)).filter(Boolean);
    const winRing = rings.find((x) => x.m === roll.m);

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
        x: hit.x + spread * (Math.sin(t / 430 + wob[0]) * 0.7 + Math.sin(t / 170 + wob[1]) * 0.3),
        y: hit.y + spread * (Math.cos(t / 510 + wob[2]) * 0.7 + Math.sin(t / 210 + wob[3]) * 0.3),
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
      // Rings from the outside in, so each inner one paints over the middle of the last.
      for (let i = rings.length - 1; i >= 0; i--) {
        const ring = rings[i];
        const c = K.colors(ring.m);
        g.beginPath();
        g.arc(CX, CY, ring.outer * R, 0, Math.PI * 2);
        g.fillStyle = i % 2 ? shade(c.fill) : c.fill;
        g.fill();
        if (highlight && ring === winRing) {
          g.beginPath();
          g.arc(CX, CY, ring.outer * R, 0, Math.PI * 2);
          if (ring.inner > 0) g.arc(CX, CY, ring.inner * R, 0, Math.PI * 2, true);
          g.fillStyle = "rgba(253,224,71,0.3)";
          g.fill("evenodd");
        }
        g.strokeStyle = "#d1d5db";
        g.lineWidth = 2;
        g.beginPath();
        g.arc(CX, CY, ring.outer * R, 0, Math.PI * 2);
        g.stroke();
      }
      // Each ring's multiplier, in the middle of its width: in four places on a wide ring, once at
      // the top on a narrow one, in the centre for the bull.
      g.textAlign = "center";
      g.textBaseline = "middle";
      rings.forEach((ring) => {
        const c = K.colors(ring.m);
        const width = (ring.outer - ring.inner) * R;
        const size = Math.round(Math.max(11, Math.min(30, width * 0.55)));
        g.font = `900 ${size}px system-ui, sans-serif`;
        g.fillStyle = c.text;
        g.strokeStyle = "rgba(0,0,0,0.55)";
        g.lineWidth = 3;
        const label = `×${ring.m}`;
        if (ring.inner === 0) {
          g.strokeText(label, CX, CY);
          g.fillText(label, CX, CY);
          return;
        }
        const r = ((ring.inner + ring.outer) / 2) * R;
        const spots = width > 22 ? [-Math.PI / 2, 0, Math.PI / 2, Math.PI] : [-Math.PI / 2];
        for (const a of spots) {
          g.strokeText(label, CX + Math.cos(a) * r, CY + Math.sin(a) * r);
          g.fillText(label, CX + Math.cos(a) * r, CY + Math.sin(a) * r);
        }
      });
      // Wire spokes, as on a real board (decoration).
      g.strokeStyle = "rgba(209,213,219,0.35)";
      g.lineWidth = 1;
      for (let k = 0; k < 20; k++) {
        const a = (k / 20) * Math.PI * 2 + Math.PI / 20;
        g.beginPath();
        g.moveTo(CX + Math.cos(a) * rings[0].outer * R, CY + Math.sin(a) * rings[0].outer * R);
        g.lineTo(CX + Math.cos(a) * R, CY + Math.sin(a) * R);
        g.stroke();
      }
      past.forEach((p) => drawDart(p.x, p.y, 1, p.tilt, 0, true, p.hue));
      g.restore();
    }

    function shade(hex) {
      const n = parseInt(hex.slice(1), 16);
      const f = (v) => Math.max(0, Math.round(v * 0.72));
      return `rgb(${f(n >> 16)},${f((n >> 8) & 255)},${f(n & 255)})`;
    }

    // A dart: the tip at (x, y), the barrel and flights behind it. Stuck in the board it points
    // out towards the viewer (up and to the right); `rot` overrides that for a dart in the hand or
    // in the air, `scale` > 1 while it is still close.
    function drawDart(x, y, scale, tilt, wobble, old, hue, rot) {
      g.save();
      g.translate(x, y);
      g.rotate(rot == null ? -0.75 + tilt + wobble : rot);
      g.scale(scale, scale);
      g.fillStyle = "rgba(0,0,0,0.35)";
      g.fillRect(4, 2, 46, 4);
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
        drawDart(body.handR.x + Math.cos(a) * 16, body.handR.y + Math.sin(a) * 16, 0.75, 0, 0, false, hit.hue, a + Math.PI);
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
          const from = release || { x: THROWER.x + 60, y: THROWER.y - 180 };
          const x = from.x + (hit.x - from.x) * e;
          const y = from.y + (hit.y - from.y) * e - Math.sin(u * Math.PI) * 70;
          // Pointing along its own path: the direction of the last step.
          const heading = prevPos ? Math.atan2(y - prevPos.y, x - prevPos.x) : Math.atan2(hit.y - from.y, hit.x - from.x);
          prevPos = { x, y };
          drawBoard(now, false);
          drawThrower(t / ARM_MS, now, null);
          drawDart(x, y, 1 + (1 - e) * 0.4, 0, 0, false, hit.hue, heading + Math.PI);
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
        drawDart(hit.x, hit.y, 1, hit.tilt, Math.sin((t - FLY_MS) / 18) * 0.12 * w, false, hit.hue);
        return t > FLY_MS + WOBBLE_MS + 500;
      },
      end() {
        if (breath) breath.stop();
        if (state !== "stuck") thud();
        shake = 0;
        drawBoard(performance.now(), true);
        drawThrower(1, performance.now(), null);
        drawDart(hit.x, hit.y, 1, hit.tilt, 0, false, hit.hue);
      },
    });
    return run;
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.darts = play;
})();
