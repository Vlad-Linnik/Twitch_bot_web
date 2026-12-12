// The auction's luck roll as fishing: a pond seen from the side, fish tagged with multipliers (the
// bigger the multiplier, the bigger and rarer the fish; ×0 is an old boot), a cast, a bobber,
// nibbles, a bite, the reel, and the catch into the bucket.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the cast: the fish
// that takes the bait is one of the rolled multiplier's; the others only come close and leave.
//
// The same donor's earlier catches of this auction (roll.past, anonymous donors have none) are in
// the bucket already.
//
// Sound: the rod's whoosh, the bobber's plop, nibbles, the bite's splash, the reel's ratchet, the
// fish leaving the water and landing in the bucket.
//
// The angler is the donor: their name is over the angler's head.
//
// window.AuctionLuckAnimations.fishing(stage, roll, { labels, muted, donor }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const W = 680;
  const H = 460;
  const WATER = 130;
  const TIP = { x: 150, y: 40 };
  const CAST_MS = 900;
  const BITE_MS = 4000;
  const REEL_MS = 2000;
  const LIFT_MS = 800;
  const END_MS = BITE_MS + REEL_MS + LIFT_MS + 700;
  const S = window.AuctionLuckSound;
  const K = window.AuctionLuckKit;

  function sizeOf(odds, m) {
    const ms = odds.filter((o) => o.w > 0).map((o) => o.m).sort((a, b) => a - b);
    const rank = Math.max(0, ms.indexOf(m));
    return 16 + (rank / Math.max(1, ms.length - 1)) * 30;
  }

  function play(stage, roll, opts = {}) {
    S.setMuted(opts.muted && opts.muted());
    const labels = opts.labels || {};
    const odds = roll.odds;
    const live = odds.map((o, i) => i).filter((i) => odds[i].w > 0);
    const total = live.reduce((s, i) => s + odds[i].w, 0) || 1;
    const past = (roll.past || []).filter((p) => p.animation === "fishing");

    // The school: as many of each kind as its share of a dozen, at least one.
    const fish = [];
    for (const i of live) {
      const count = Math.max(1, Math.round((odds[i].w / total) * 12));
      for (let k = 0; k < count; k++) {
        const dir = Math.random() < 0.5 ? -1 : 1;
        fish.push({
          m: odds[i].m,
          len: sizeOf(odds, odds[i].m),
          x: 60 + Math.random() * (W - 120),
          y: WATER + 50 + Math.random() * (H - WATER - 80),
          vx: dir * (25 + Math.random() * 45),
          phase: Math.random() * 6,
          hue: 20 + Math.random() * 200,
        });
      }
    }
    const catchFish = fish.find((f) => f.m === roll.m) || fish[0];
    const bobber = { x: 360 + Math.random() * 180, y: WATER - 2, dip: 0 };
    const nibbles = [1700 + Math.random() * 300, 2500 + Math.random() * 300, 3200 + Math.random() * 300];
    const decoys = fish.filter((f) => f !== catchFish).sort(() => Math.random() - 0.5).slice(0, 2);
    const ripples = [];

    const wrap = document.createElement("div");
    wrap.className = "luck-fishing";
    const { el, g } = K.canvas("luck-fishing-pond", W, H);
    const side = document.createElement("div");
    side.className = "luck-fishing-bucket";
    const head = document.createElement("div");
    head.className = "luck-fishing-bucket-head";
    head.textContent = labels.bucket || "";
    const list = document.createElement("ul");
    side.append(head, list);
    const note = document.createElement("div");
    note.className = "luck-canvas-note";
    const col = document.createElement("div");
    col.className = "luck-fishing-main";
    col.append(el, note);
    wrap.append(col, side);
    stage.replaceChildren(wrap);

    function addToBucket(m, fresh) {
      const li = document.createElement("li");
      const c = K.colors(m);
      li.textContent = `${m === 0 ? "🥾" : "🐟"} ×${m}`;
      li.style.color = c.text;
      li.style.borderColor = c.edge;
      if (fresh) li.className = "is-new";
      list.appendChild(li);
    }
    past.forEach((p) => addToBucket(p.m, false));
    if (!past.length) list.dataset.empty = labels.bucketEmpty || "";

    let state = "cast";
    let reel = null;
    let lastTick = 0;
    let caught = false;
    let nibbleNo = 0;
    let hooked = null;
    let fromHook = null;
    let castSound = false;

    function drawScene(now) {
      const sky = g.createLinearGradient(0, 0, 0, WATER);
      sky.addColorStop(0, "#fca5a5");
      sky.addColorStop(1, "#fde68a");
      g.fillStyle = sky;
      g.fillRect(0, 0, W, WATER);
      g.beginPath();
      g.arc(560, WATER - 10, 40, Math.PI, 0);
      g.fillStyle = "#fb923c";
      g.fill();
      // Far shore.
      g.fillStyle = "#3f6212";
      g.beginPath();
      g.moveTo(180, WATER);
      g.quadraticCurveTo(420, WATER - 40, W, WATER - 20);
      g.lineTo(W, WATER);
      g.closePath();
      g.fill();
      const water = g.createLinearGradient(0, WATER, 0, H);
      water.addColorStop(0, "#0e7490");
      water.addColorStop(1, "#082f49");
      g.fillStyle = water;
      g.fillRect(0, WATER, W, H - WATER);
      // Light shafts and weed.
      g.fillStyle = "rgba(255,255,255,0.04)";
      for (let i = 0; i < 5; i++) {
        const x = 120 + i * 120 + Math.sin(now / 1500 + i) * 20;
        g.beginPath();
        g.moveTo(x, WATER);
        g.lineTo(x + 40, WATER);
        g.lineTo(x - 30, H);
        g.lineTo(x - 90, H);
        g.closePath();
        g.fill();
      }
      g.strokeStyle = "#166534";
      g.lineWidth = 4;
      for (let i = 0; i < 9; i++) {
        const x = 40 + i * 75;
        g.beginPath();
        g.moveTo(x, H);
        g.quadraticCurveTo(x + Math.sin(now / 700 + i) * 14, H - 40, x + Math.sin(now / 500 + i) * 10, H - 70 - (i % 3) * 15);
        g.stroke();
      }
      // Surface line.
      g.strokeStyle = "rgba(255,255,255,0.45)";
      g.lineWidth = 2;
      g.beginPath();
      for (let x = 0; x <= W; x += 10) g.lineTo(x, WATER + Math.sin(x / 30 + now / 400) * 1.5);
      g.stroke();
      // Pier, angler and bucket.
      g.fillStyle = "#78350f";
      g.fillRect(0, WATER - 14, 130, 12);
      for (const x of [20, 70, 120]) g.fillRect(x, WATER - 4, 6, 40);
      g.fillStyle = "#1f2937";
      g.beginPath();
      g.arc(80, WATER - 62, 10, 0, Math.PI * 2);
      g.fill();
      g.fillRect(74, WATER - 52, 12, 30);
      g.fillStyle = "#b45309";
      g.beginPath();
      g.moveTo(66, WATER - 70);
      g.lineTo(94, WATER - 70);
      g.lineTo(80, WATER - 82);
      g.closePath();
      g.fill();
      g.fillStyle = "#64748b";
      g.beginPath();
      g.moveTo(22, WATER - 40);
      g.lineTo(54, WATER - 40);
      g.lineTo(50, WATER - 14);
      g.lineTo(26, WATER - 14);
      g.closePath();
      g.fill();
      g.strokeStyle = "#94a3b8";
      g.lineWidth = 2;
      g.beginPath();
      g.arc(38, WATER - 40, 16, Math.PI, 0);
      g.stroke();
      K.nameTag(g, opts.donor, 80, WATER - 86);
      // Rod.
      g.strokeStyle = "#451a03";
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(88, WATER - 40);
      g.quadraticCurveTo(120, WATER - 80, TIP.x, TIP.y);
      g.stroke();
      ripples.forEach((r) => {
        const age = (now - r.t) / 900;
        if (age > 1) return;
        g.strokeStyle = `rgba(255,255,255,${0.6 * (1 - age)})`;
        g.lineWidth = 1.5;
        g.beginPath();
        g.ellipse(r.x, WATER, 6 + age * 40, 2 + age * 6, 0, 0, Math.PI * 2);
        g.stroke();
      });
    }

    function drawFish(f, wiggle) {
      const dir = f.vx < 0 ? -1 : 1;
      g.save();
      g.translate(f.x, f.y);
      g.scale(dir, 1);
      if (f.angle) g.rotate(f.angle * dir);
      const c = K.colors(f.m);
      if (f.m === 0) {
        // An old boot.
        g.fillStyle = "#57534e";
        g.beginPath();
        g.moveTo(-f.len * 0.5, -f.len * 0.7);
        g.lineTo(-f.len * 0.1, -f.len * 0.7);
        g.lineTo(-f.len * 0.1, -f.len * 0.1);
        g.lineTo(f.len * 0.6, 0);
        g.lineTo(f.len * 0.6, f.len * 0.3);
        g.lineTo(-f.len * 0.5, f.len * 0.3);
        g.closePath();
        g.fill();
        g.fillStyle = "#292524";
        g.fillRect(-f.len * 0.5, f.len * 0.22, f.len * 1.1, f.len * 0.1);
      } else {
        const tail = Math.sin(wiggle) * f.len * 0.12;
        g.fillStyle = `hsl(${f.hue}, 55%, ${f.m >= 8 ? 55 : 42}%)`;
        g.beginPath();
        g.ellipse(0, 0, f.len * 0.55, f.len * 0.24, 0, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.moveTo(-f.len * 0.45, 0);
        g.lineTo(-f.len * 0.85, -f.len * 0.22 + tail);
        g.lineTo(-f.len * 0.85, f.len * 0.22 + tail);
        g.closePath();
        g.fill();
        g.fillStyle = "#f8fafc";
        g.beginPath();
        g.arc(f.len * 0.32, -f.len * 0.05, Math.max(2, f.len * 0.06), 0, Math.PI * 2);
        g.fill();
        g.fillStyle = "#020617";
        g.beginPath();
        g.arc(f.len * 0.34, -f.len * 0.05, Math.max(1, f.len * 0.03), 0, Math.PI * 2);
        g.fill();
      }
      g.restore();
      // The tag, always upright.
      g.font = "800 12px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      const label = `×${f.m}`;
      const w = g.measureText(label).width + 8;
      g.fillStyle = c.fill;
      g.strokeStyle = c.edge;
      g.lineWidth = 1;
      g.fillRect(f.x - w / 2, f.y - f.len * 0.3 - 18, w, 15);
      g.strokeRect(f.x - w / 2, f.y - f.len * 0.3 - 18, w, 15);
      g.fillStyle = c.text;
      g.fillText(label, f.x, f.y - f.len * 0.3 - 10);
    }

    function drawBobber(now) {
      const y = bobber.y + bobber.dip + Math.sin(now / 300) * 1.2;
      g.strokeStyle = "rgba(255,255,255,0.7)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(TIP.x, TIP.y);
      g.quadraticCurveTo((TIP.x + bobber.x) / 2, Math.max(TIP.y, y) + 40, bobber.x, y);
      g.stroke();
      g.fillStyle = "#ef4444";
      g.beginPath();
      g.arc(bobber.x, y - 3, 6, Math.PI, 0);
      g.fill();
      g.fillStyle = "#f8fafc";
      g.beginPath();
      g.arc(bobber.x, y - 3, 6, 0, Math.PI);
      g.fill();
    }

    function swim(f, dt, now) {
      f.x += f.vx * dt;
      f.y += Math.sin(now / 600 + f.phase) * 0.2;
      if (f.x < 20 && f.vx < 0) f.vx = -f.vx;
      if (f.x > W - 20 && f.vx > 0) f.vx = -f.vx;
    }

    function splash(x, big) {
      ripples.push({ x, t: performance.now() });
      S.noise(big ? 380 : 160, { filter: "bandpass", freq: big ? 900 : 1500, slide: big ? 300 : 700, q: 0.8, gain: big ? 0.4 : 0.22 });
      S.tone(big ? 220 : 520, 90, { type: "sine", gain: 0.12, slide: big ? 90 : 260 });
    }

    function land() {
      if (caught) return;
      caught = true;
      if (reel) reel.stop();
      delete list.dataset.empty;
      addToBucket(roll.m, true);
      S.noise(120, { filter: "lowpass", freq: 900, gain: 0.35 });
      S.tone(roll.m === 0 ? 140 : 700, 120, { type: "triangle", gain: 0.1 });
    }

    const run = K.run({
      step(elapsed, dt, now) {
        drawScene(now);
        const bitten = elapsed >= BITE_MS;
        for (const f of fish) {
          if (f === hooked) continue;
          // The rolled kind's fish comes for the bait; two others come close and turn away.
          if (f === catchFish && elapsed > BITE_MS - 1800 && !bitten) {
            const u = Math.min(1, (elapsed - (BITE_MS - 1800)) / 1800);
            f.x += (bobber.x - f.len * 0.4 * Math.sign(f.vx || 1) - f.x) * Math.min(1, u * dt * 6);
            f.y += (WATER + 26 - f.y) * Math.min(1, u * dt * 6);
            f.vx = Math.sign(bobber.x - f.x || f.vx) * Math.abs(f.vx);
          } else if (decoys.includes(f) && elapsed > 1500 && elapsed < BITE_MS - 400 && !bitten) {
            const toward = elapsed < 2800 + decoys.indexOf(f) * 500;
            const gx = toward ? bobber.x : f.x + f.vx;
            f.x += (gx - f.x) * dt * 0.9;
            f.y += ((toward ? WATER + 40 : f.y) - f.y) * dt * 0.9;
            if (!toward) swim(f, dt, now);
          } else swim(f, dt, now);
          drawFish(f, now / 120 + f.phase);
        }

        if (state === "cast") {
          const u = Math.min(1, elapsed / CAST_MS);
          if (!castSound) castSound = true, S.noise(500, { filter: "bandpass", freq: 400, slide: 2200, q: 1, gain: 0.12 });
          const x = TIP.x + (bobber.x - TIP.x) * u;
          const y = TIP.y + (bobber.y - TIP.y) * u - Math.sin(u * Math.PI) * 90;
          g.strokeStyle = "rgba(255,255,255,0.7)";
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(TIP.x, TIP.y);
          g.lineTo(x, y);
          g.stroke();
          g.fillStyle = "#ef4444";
          g.beginPath();
          g.arc(x, y, 6, 0, Math.PI * 2);
          g.fill();
          if (u >= 1) {
            state = "wait";
            splash(bobber.x, false);
            note.textContent = labels.fishingWait || "";
          }
          return false;
        }

        if (state === "wait") {
          if (nibbleNo < nibbles.length && elapsed > nibbles[nibbleNo]) {
            nibbleNo++;
            bobber.dip = 6;
            S.tone(880, 40, { type: "sine", gain: 0.08 });
            S.noise(60, { filter: "bandpass", freq: 1800, q: 2, gain: 0.08 });
          }
          bobber.dip *= 0.9;
          drawBobber(now);
          if (bitten) {
            state = "reel";
            hooked = catchFish;
            fromHook = { x: catchFish.x, y: catchFish.y };
            bobber.dip = 24;
            splash(bobber.x, true);
            note.textContent = labels.fishingBite || "";
            reel = S.loop({ filter: "bandpass", freq: 2600, q: 3, gain: 0.08 });
          }
          return false;
        }

        if (state === "reel") {
          const u = Math.min(1, (elapsed - BITE_MS) / REEL_MS);
          const e = K.ease.inOut(u);
          // Towards the pier, fighting.
          hooked.x = fromHook.x + (150 - fromHook.x) * e + Math.sin(elapsed / 70) * 8 * (1 - u);
          hooked.y = fromHook.y + (WATER + 18 - fromHook.y) * e + Math.cos(elapsed / 90) * 6 * (1 - u);
          hooked.vx = -1;
          hooked.angle = Math.sin(elapsed / 60) * 0.3;
          if (elapsed - lastTick > 55) {
            lastTick = elapsed;
            S.tone(2400 + Math.random() * 400, 15, { type: "square", gain: 0.035 });
            if (Math.random() < 0.15) splash(hooked.x, false);
          }
          reel.set(0.6 + Math.sin(elapsed / 80) * 0.3);
          g.strokeStyle = "rgba(255,255,255,0.85)";
          g.lineWidth = 1.2;
          g.beginPath();
          g.moveTo(TIP.x, TIP.y);
          g.lineTo(hooked.x + 10, hooked.y - 4);
          g.stroke();
          drawFish(hooked, elapsed / 40);
          if (u >= 1) {
            state = "lift";
            reel.stop();
            splash(hooked.x, true);
          }
          return false;
        }

        // Out of the water and over into the bucket.
        const u = Math.min(1, (elapsed - BITE_MS - REEL_MS) / LIFT_MS);
        const x = 150 + (38 - 150) * u;
        const y = WATER + 18 + (WATER - 50 - (WATER + 18)) * u - Math.sin(u * Math.PI) * 110;
        g.strokeStyle = "rgba(255,255,255,0.85)";
        g.lineWidth = 1.2;
        g.beginPath();
        g.moveTo(TIP.x, TIP.y);
        g.lineTo(x, y);
        g.stroke();
        if (u < 1) drawFish({ ...hooked, x, y, angle: -u * 2 }, elapsed / 30);
        else land();
        return elapsed > END_MS;
      },
      end() {
        if (reel) reel.stop();
        land();
        note.textContent = "";
        drawScene(performance.now());
        fish.filter((f) => f !== catchFish).forEach((f) => drawFish(f, f.phase));
      },
    });
    return run;
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.fishing = play;
})();
