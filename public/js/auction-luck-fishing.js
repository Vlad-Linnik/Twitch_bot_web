// The auction's luck roll as fishing: a pond seen from the side, fish tagged with multipliers (the
// bigger the multiplier, the bigger and rarer the fish), a cast, a bobber, nibbles, a bite, the
// reel, and the catch into the bucket.
//
// ×0 has no fish of its own in the pond: on ×0 some fish of the school bites all the same, and the
// catch is lost on the way in - either it slips the hook halfway to the pier and the line flies back
// empty, or, almost at the pier, a crab shoots up from the bottom, snips the line and carries the
// fish down to the sand.
//
// Each kind has its own look, by rank among the multipliers above zero: perch, carp, trout, and the
// top multiplier is the golden fish - glow, shimmer, veil tail, a rippling dorsal fin, barbels and a
// trail of sparkles. Crabs walk the sand and bubbles rise; scenery, but for the ×0 thief.
//
// The outcome is the server's (realtime/auctionManager.js) and is fixed before the cast: the fish
// that takes the bait is one of the rolled multiplier's; the others only come close and leave.
// Sometimes a bigger fish than the rolled one swims up to the bait first and hovers there, and a
// small one darts in and spooks it (the small one then bites). When the rolled fish IS the biggest,
// the same opening can end the other way: the big one chases the small one off and bites. The two
// look the same until the last moment, so neither gives the result away - and neither changes it.
//
// The same donor's earlier catches of this auction (roll.past, anonymous donors have none) are in
// the bucket already.
//
// Sound: only the events that tell the story, one sound each, made of water - splashes are noise
// falling in pitch with droplets after them (a droplet is a sine whose pitch RISES, which is what
// the ear reads as "plip"), the underwater moves are low swells of noise. The cast's whoosh and
// the bobber's plop, nibbles, the big fish's swell, the swirl when a fish bolts, the bite, the
// reel (ratchet over the drag of water), drips as the fish leaves the water, the wet landing (and
// a soft chime for gold); on ×0 the line snapping, or the crab's rush, its snip and the thud on
// the sand. Scenery - bubbles, crabs walking, sparkles - is silent on purpose: with it the pond
// was a din in which the story could not be heard.
//
// The angler is the donor: their name is over the angler's head.
//
// window.AuctionLuckAnimations.fishing(stage, roll, { labels, muted, donor }) -> { done: Promise, skip() }
(function () {
  "use strict";
  const W = 680;
  const H = 460;
  const WATER = 130;
  const SAND = H - 26;
  const TIP = { x: 150, y: 40 };
  const CAST_MS = 900;
  const REEL_MS = 2000;
  const LIFT_MS = 800;
  // The teasing opening: the big fish starts over, hovers at the bait, the small one is staged on the
  // other side, dashes, and at REACT one of the two leaves.
  const T_APPROACH = 1300;
  const T_HOVER = 2900;
  const T_DASH = 3500;
  const T_REACT = 4100;
  const S = window.AuctionLuckSound;
  const K = window.AuctionLuckKit;

  const KINDS = {
    perch: { fat: 0.27, back: "#365314", side: "#84cc16", belly: "#f7fee7", fin: "rgba(249,115,22,0.85)", iris: "#facc15", spiky: true },
    carp: { fat: 0.3, back: "#713f12", side: "#ca8a04", belly: "#fef3c7", fin: "rgba(180,83,9,0.8)", iris: "#fbbf24" },
    trout: { fat: 0.22, back: "#2f5753", side: "#a7c4bc", belly: "#f8fafc", fin: "rgba(148,163,184,0.75)", iris: "#e2e8f0" },
    gold: { fat: 0.3, back: "#b45309", side: "#facc15", belly: "#fffbeb", fin: "rgba(251,191,36,0.6)", iris: "#fde047" },
  };

  // The kinds in the pond: every multiplier above zero that can come up. If none can (the odds give
  // all the weight to ×0), the positive ones anyway, so there is something to bite.
  function schoolOf(odds) {
    let pos = odds.filter((o) => o.m > 0 && o.w > 0);
    if (!pos.length) pos = odds.filter((o) => o.m > 0).map((o) => ({ m: o.m, w: 1 }));
    if (!pos.length) pos = [{ m: 1, w: 1 }];
    return pos;
  }

  function liveMs(school) {
    return [...new Set(school.map((o) => o.m))].sort((a, b) => a - b);
  }

  function sizeOf(ms, m) {
    const rank = Math.max(0, ms.indexOf(m));
    return 22 + (rank / Math.max(1, ms.length - 1)) * 34;
  }

  function kindOf(ms, m) {
    const pos = ms.filter((x) => x > 0);
    const top = pos[pos.length - 1];
    if (m >= top) return "gold";
    const rest = pos.slice(0, -1);
    const r = rest.length > 1 ? Math.max(0, rest.indexOf(m)) / (rest.length - 1) : 0;
    return r < 0.34 ? "perch" : r < 0.67 ? "carp" : "trout";
  }

  function play(stage, roll, opts = {}) {
    S.setMuted(opts.muted && opts.muted());
    const labels = opts.labels || {};
    const odds = roll.odds;
    const school = schoolOf(odds);
    const ms = liveMs(school);
    const total = school.reduce((s, o) => s + o.w, 0) || 1;
    const past = (roll.past || []).filter((p) => p.animation === "fishing");

    // The school: as many of each kind as its share of a dozen, at least one.
    const fish = [];
    for (const o of school) {
      const count = Math.max(1, Math.round((o.w / total) * 12));
      const m = o.m;
      const kind = kindOf(ms, m);
      for (let k = 0; k < count; k++) {
        const dir = Math.random() < 0.5 ? -1 : 1;
        const speed = 25 + Math.random() * 45;
        fish.push({
          m,
          kind,
          len: sizeOf(ms, m) - (kind === "gold" ? 14 : 0),
          x: 60 + Math.random() * (W - 120),
          y: WATER + 50 + Math.random() * (SAND - WATER - 100),
          vx: dir * speed,
          vy: 0,
          cruise: speed,
          face: dir,
          phase: Math.random() * 6,
          seed: Math.floor(Math.random() * 1e9),
        });
      }
    }
    const bobber = { x: 360 + Math.random() * 180, y: WATER - 2, dip: 0 };
    const HOOK = { x: bobber.x, y: WATER + 36 };

    // Only fish near the hook react to it: every fish that has a part to play (the one that bites,
    // the two in the tease, the decoys) is the nearest of its pool, and one that is still farther
    // than NEAR is moved within reach before the first frame - nobody has seen where it was.
    const NEAR = 190;
    const dist = (f) => Math.hypot(f.x - HOOK.x, f.y - HOOK.y);
    const nearest = (pool) => pool.slice().sort((a, b) => dist(a) - dist(b))[0];
    function bringNear(f) {
      if (dist(f) <= NEAR) return;
      for (let tries = 0; tries < 20; tries++) {
        const a = Math.random() * Math.PI * 2;
        const r = 90 + Math.random() * (NEAR - 100);
        const x = HOOK.x + Math.cos(a) * r;
        const y = HOOK.y + 30 + Math.abs(Math.sin(a)) * r * 0.8;
        if (x < 40 || x > W - 40 || y > SAND - 40) continue;
        f.x = x;
        f.y = y;
        return;
      }
      f.x = HOOK.x + (f.x < HOOK.x ? -1 : 1) * 120;
      f.y = HOOK.y + 70;
    }

    // On ×0 the fish that bites is any of the school (half the time one of the top kind, for the
    // heartbreak), and how it is lost is picked here: slipping the hook or the crab.
    const escape = roll.m === 0;
    let catchFish = nearest(fish.filter((f) => f.m === roll.m));
    if (!catchFish) {
      const topM = ms[ms.length - 1];
      catchFish = nearest(Math.random() < 0.5 ? fish.filter((f) => f.m === topM) : fish);
    }
    bringNear(catchFish);
    const loss = escape ? (Math.random() < 0.5 ? "slip" : "crab") : null;

    // The tease, decided up front and only for the show.
    let scenario = null;
    let teaser = null;
    let spooker = null;
    const bigger = fish.filter((f) => f.m > catchFish.m);
    const smaller = fish.filter((f) => f.m < catchFish.m);
    if (bigger.length && Math.random() < 0.8) {
      scenario = "spooked";
      const topM = Math.max(...bigger.map((f) => f.m));
      const pool = Math.random() < 0.65 ? bigger.filter((f) => f.m === topM) : bigger;
      teaser = nearest(pool);
      spooker = catchFish;
    } else if (!bigger.length && smaller.length && Math.random() < 0.6) {
      scenario = "chase";
      teaser = catchFish;
      spooker = nearest(smaller);
    }
    if (teaser) bringNear(teaser);
    if (spooker) bringNear(spooker);
    const BITE_MS = scenario === "spooked" ? 4700 : scenario === "chase" ? 4900 : 4000;
    const ESCAPE_AT = REEL_MS * 0.55;
    // The crab: walks under the spot by CRAB_RISE, shoots up, snips at CRAB_CUT (reel time), sinks
    // with the fish over CRAB_SINK.
    const CRAB_CUT = REEL_MS * 0.74;
    const CRAB_RISE = 650;
    const CRAB_SINK = 1100;
    const END_MS =
      loss === "slip" ? BITE_MS + ESCAPE_AT + 1500
        : loss === "crab" ? BITE_MS + CRAB_CUT + CRAB_SINK + 1300
          : BITE_MS + REEL_MS + LIFT_MS + 700;
    const teaseSide = teaser ? (teaser.x < HOOK.x ? 1 : -1) : 1; // which way the big one faces
    const nibbles = scenario
      ? [3150, 3650, BITE_MS - 350]
      : [1700 + Math.random() * 300, 2500 + Math.random() * 300, 3200 + Math.random() * 300];
    const decoys = scenario ? [] : fish.filter((f) => f !== catchFish).sort((a, b) => dist(a) - dist(b)).slice(0, 2);
    decoys.forEach(bringNear);

    // Scenery.
    const ripples = [];
    const bubbles = [];
    const sparkles = [];
    const pebbles = [];
    for (let i = 0; i < 46; i++) {
      const shade = 90 + Math.floor(Math.random() * 70);
      pebbles.push({ x: Math.random() * W, y: SAND + 6 + Math.random() * 18, r: 1.5 + Math.random() * 3.5, c: `rgb(${shade},${shade - 12},${shade - 30})` });
    }
    const shells = [0, 1, 2].map(() => ({ x: 170 + Math.random() * (W - 220), y: SAND + 12 + Math.random() * 8, rot: Math.random() - 0.5 }));
    const crabs = [0, 1].map((i) => ({
      x: 120 + i * 300 + Math.random() * 120,
      dir: Math.random() < 0.5 ? -1 : 1,
      speed: 18 + Math.random() * 16,
      size: 15 + Math.random() * 6,
      step: Math.random() * 6,
      pauseUntil: 0,
      snap: 0,
      hue: i ? "#dc2626" : "#ea580c",
      id: i,
      lift: 0,
    }));
    // The thief starts within a short walk of the pier end of the pond, where the catch will be.
    const thief = loss === "crab" ? crabs[0] : null;
    if (thief) {
      thief.x = 260 + Math.random() * 140;
      thief.size = 21;
    }
    let cut = null; // { x, y } where the line is snipped, known once the fish is hooked
    let cutAt = 0;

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
      const icon = m === 0 ? (fresh && loss === "crab" ? "🦀" : "🎣") : kindOf(ms, m) === "gold" ? "✨🐟" : "🐟";
      li.textContent = `${icon} ×${m}`;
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
    let escaped = null;
    const fired = new Set();
    const once = (key) => (fired.has(key) ? false : (fired.add(key), true));

    // ---- Sound helpers ---------------------------------------------------------------------------

    // A droplet: a short sine gliding UP.
    function drop(freq, gain, delay) {
      S.tone(freq, 55 + Math.random() * 30, { type: "sine", gain, slide: freq * (2 + Math.random()), attack: 0.003, delay });
    }

    // Droplets scattered over `spread` ms.
    function droplets(n, spread, gain, low, high) {
      for (let i = 0; i < n; i++) drop(low + Math.random() * (high - low), gain * (0.6 + Math.random() * 0.4), 40 + Math.random() * spread);
    }

    // Water broken at the surface: the body of the splash (noise sliding down), a little spray on top,
    // then the droplets falling back.
    function splashSound(size) {
      const big = size === "big";
      const small = size === "small";
      S.noise(big ? 520 : small ? 160 : 300, { filter: "lowpass", freq: big ? 2600 : 3400, slide: big ? 300 : 700, q: 0.7, gain: big ? 0.4 : small ? 0.12 : 0.22 });
      S.noise(big ? 260 : 120, { filter: "highpass", freq: 4500, gain: big ? 0.06 : 0.03, attack: 0.01 });
      droplets(big ? 6 : small ? 1 : 3, big ? 520 : 260, big ? 0.07 : 0.05, 500, 1400);
    }

    // Water pushed aside under the surface: a low swell of noise, with a bubble or two.
    function swell(ms, gain, from, to) {
      S.noise(ms, { filter: "lowpass", freq: from, slide: to, q: 1.2, gain, attack: ms / 3000 });
    }

    // ---- Particles -------------------------------------------------------------------------------

    function bubble(x, y, big) {
      if (bubbles.length > 160) return;
      bubbles.push({ x, y, r: big ? 2 + Math.random() * 3.5 : 1 + Math.random() * 2, vy: -(30 + Math.random() * 40), ph: Math.random() * 6 });
    }

    function burst(x, y, n) {
      for (let i = 0; i < n; i++) bubble(x + (Math.random() - 0.5) * 20, y + (Math.random() - 0.5) * 14, true);
    }

    function sparkle(x, y, spread, fast) {
      if (sparkles.length > 140) return;
      const a = Math.random() * Math.PI * 2;
      const v = fast ? 60 + Math.random() * 120 : 8 + Math.random() * 20;
      sparkles.push({ x: x + (Math.random() - 0.5) * spread, y: y + (Math.random() - 0.5) * spread, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 10, life: 0, max: 0.6 + Math.random() * 0.7, s: 2 + Math.random() * 3.5, rot: Math.random() * 3 });
    }

    function stepParticles(dt, now) {
      for (let i = bubbles.length - 1; i >= 0; i--) {
        const b = bubbles[i];
        b.y += b.vy * dt;
        b.x += Math.sin(now / 200 + b.ph) * 12 * dt;
        b.r = Math.min(b.r + dt * 0.6, 6);
        if (b.y < WATER + 2) {
          bubbles.splice(i, 1);
          if (b.r > 3 && ripples.length < 30) ripples.push({ x: b.x, t: now, small: true });
        }
      }
      for (let i = sparkles.length - 1; i >= 0; i--) {
        const p = sparkles[i];
        p.life += dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vx *= Math.pow(0.15, dt);
        p.vy *= Math.pow(0.15, dt);
        p.rot += dt * 3;
        if (p.life > p.max) sparkles.splice(i, 1);
      }
    }

    function drawParticles() {
      for (const b of bubbles) {
        g.strokeStyle = "rgba(224,242,254,0.55)";
        g.lineWidth = 1;
        g.beginPath();
        g.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        g.stroke();
        g.fillStyle = "rgba(224,242,254,0.12)";
        g.fill();
        g.fillStyle = "rgba(255,255,255,0.8)";
        g.beginPath();
        g.arc(b.x - b.r * 0.35, b.y - b.r * 0.35, Math.max(0.6, b.r * 0.28), 0, Math.PI * 2);
        g.fill();
      }
      for (const p of sparkles) {
        const a = Math.sin((p.life / p.max) * Math.PI);
        g.save();
        g.translate(p.x, p.y);
        g.rotate(p.rot);
        g.globalAlpha = a;
        g.fillStyle = "#fef08a";
        g.shadowColor = "#facc15";
        g.shadowBlur = 6;
        g.beginPath();
        for (let i = 0; i < 8; i++) {
          const r = i % 2 ? p.s * 0.28 : p.s;
          const an = (i * Math.PI) / 4;
          g.lineTo(Math.cos(an) * r, Math.sin(an) * r);
        }
        g.closePath();
        g.fill();
        g.restore();
      }
    }

    // ---- Scene -----------------------------------------------------------------------------------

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
      water.addColorStop(0.6, "#0b4a6b");
      water.addColorStop(1, "#082f49");
      g.fillStyle = water;
      g.fillRect(0, WATER, W, H - WATER);
      // Light shafts.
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
      // Sand, pebbles, shells.
      const sand = g.createLinearGradient(0, SAND, 0, H);
      sand.addColorStop(0, "#a8895a");
      sand.addColorStop(1, "#6b5434");
      g.fillStyle = sand;
      g.beginPath();
      g.moveTo(0, SAND + 4);
      for (let x = 0; x <= W; x += 20) g.lineTo(x, SAND + Math.sin(x / 55) * 4);
      g.lineTo(W, H);
      g.lineTo(0, H);
      g.closePath();
      g.fill();
      for (const p of pebbles) {
        g.fillStyle = p.c;
        g.beginPath();
        g.ellipse(p.x, p.y, p.r * 1.3, p.r, 0, 0, Math.PI * 2);
        g.fill();
      }
      for (const s of shells) {
        g.save();
        g.translate(s.x, s.y);
        g.rotate(s.rot);
        g.fillStyle = "#fde2e4";
        g.beginPath();
        g.arc(0, 0, 6, Math.PI, 0);
        g.closePath();
        g.fill();
        g.strokeStyle = "rgba(190,120,130,0.8)";
        g.lineWidth = 0.8;
        for (let k = -2; k <= 2; k++) {
          g.beginPath();
          g.moveTo(0, 0);
          g.lineTo(k * 2.6, -5.5 + Math.abs(k) * 0.8);
          g.stroke();
        }
        g.restore();
      }
      // Weed.
      for (let i = 0; i < 9; i++) {
        const x = 40 + i * 75;
        g.strokeStyle = i % 2 ? "#166534" : "#15803d";
        g.lineWidth = 4;
        g.beginPath();
        g.moveTo(x, SAND + 6);
        g.quadraticCurveTo(x + Math.sin(now / 700 + i) * 14, SAND - 40, x + Math.sin(now / 500 + i) * 10, SAND - 76 - (i % 3) * 16);
        g.stroke();
        g.lineWidth = 3;
        g.beginPath();
        g.moveTo(x + 6, SAND + 6);
        g.quadraticCurveTo(x + 10 + Math.sin(now / 640 + i * 2) * 10, SAND - 24, x + 8 + Math.sin(now / 460 + i) * 8, SAND - 46);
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
      // A folding chair: crossed legs on the planks, a canvas seat and back.
      const P = WATER - 14; // the planks' top
      g.lineCap = "round";
      g.strokeStyle = "#9ca3af";
      g.lineWidth = 2.5;
      g.beginPath();
      g.moveTo(68, P - 12);
      g.lineTo(90, P);
      g.moveTo(90, P - 12);
      g.lineTo(68, P);
      g.moveTo(69, P - 12);
      g.lineTo(66, P - 40);
      g.stroke();
      g.fillStyle = "#15803d";
      g.beginPath();
      g.moveTo(65, P - 40);
      g.lineTo(71, P - 40);
      g.lineTo(73, P - 15);
      g.lineTo(68, P - 15);
      g.closePath();
      g.fill();
      g.fillRect(66, P - 15, 27, 4);
      // The angler: seated, legs forward and down to the planks, a hand on the rod.
      g.fillStyle = "#1f2937";
      g.beginPath();
      g.arc(80, WATER - 62, 10, 0, Math.PI * 2);
      g.fill();
      g.fillRect(74, WATER - 52, 12, 24);
      g.strokeStyle = "#334155";
      g.lineWidth = 6;
      g.beginPath();
      g.moveTo(80, P - 15);
      g.lineTo(101, P - 16);
      g.lineTo(104, P - 2);
      g.stroke();
      g.fillStyle = "#111827";
      g.beginPath();
      g.ellipse(107, P - 2, 6, 3, 0, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = "#1f2937";
      g.lineWidth = 4;
      g.beginPath();
      g.moveTo(84, WATER - 47);
      g.lineTo(95, WATER - 37);
      g.lineTo(92, WATER - 45);
      g.stroke();
      g.lineCap = "butt";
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
      for (let i = ripples.length - 1; i >= 0; i--) {
        const r = ripples[i];
        const age = (now - r.t) / (r.small ? 600 : 900);
        if (age > 1) {
          ripples.splice(i, 1);
          continue;
        }
        const k = r.small ? 0.35 : 1;
        g.strokeStyle = `rgba(255,255,255,${0.6 * (1 - age)})`;
        g.lineWidth = 1.5;
        g.beginPath();
        g.ellipse(r.x, WATER, 6 * k + age * 40 * k, 2 * k + age * 6 * k, 0, 0, Math.PI * 2);
        g.stroke();
      }
    }

    // ---- Crabs -----------------------------------------------------------------------------------

    function stepCrab(c, dt, now) {
      if (now < c.pauseUntil) {
        c.snap = Math.max(0, Math.sin(now / 90)) * 0.6;
        if (Math.random() < dt * 0.6) bubble(c.x + c.size * 0.2, SAND - c.size, false);
        return;
      }
      c.snap *= 0.9;
      c.x += c.dir * c.speed * dt;
      c.step += dt * 13;
      if (c.x < 30 && c.dir < 0) c.dir = 1;
      if (c.x > W - 30 && c.dir > 0) c.dir = -1;
      if (Math.random() < dt * 0.35) {
        c.pauseUntil = now + 900 + Math.random() * 1800;
        if (Math.random() < 0.4) c.dir = -c.dir;
      }
    }

    function drawCrab(c) {
      const s = c.size;
      const lift = c.lift || 0;
      // The shadow stays on the sand and shrinks as the crab leaves it.
      const sk = Math.max(0.3, 1 - lift / 300);
      g.fillStyle = `rgba(0,0,0,${0.25 * sk})`;
      g.beginPath();
      g.ellipse(c.x, SAND + 6, s * 0.9 * sk, s * 0.15 * sk, 0, 0, Math.PI * 2);
      g.fill();
      g.save();
      g.translate(c.x, SAND + 4 - lift);
      g.lineCap = "round";
      // Legs, three a side, stepping in turn.
      g.strokeStyle = "#7f1d1d";
      g.lineWidth = Math.max(1.6, s * 0.11);
      for (const sd of [-1, 1]) {
        for (let k = 0; k < 3; k++) {
          const lift = Math.max(0, Math.sin(c.step + k * 2.1 + (sd > 0 ? Math.PI : 0)));
          const bx = sd * s * 0.4;
          const by = -s * 0.32 + k * s * 0.1;
          const kx = sd * (s * 0.78 + k * s * 0.04);
          const ky = -s * 0.55 + k * s * 0.08 - lift * s * 0.12;
          const fx = sd * (s * 0.95 + k * s * 0.05);
          g.beginPath();
          g.moveTo(bx, by);
          g.lineTo(kx, ky);
          g.lineTo(fx, -lift * s * 0.1);
          g.stroke();
        }
      }
      // Claws.
      for (const sd of [-1, 1]) {
        const ax = sd * s * 0.5;
        const ay = -s * 0.5;
        const cx = sd * s * 0.85;
        const cy = -s * 0.95;
        g.strokeStyle = "#991b1b";
        g.lineWidth = Math.max(2, s * 0.14);
        g.beginPath();
        g.moveTo(ax, ay);
        g.quadraticCurveTo(sd * s * 0.85, -s * 0.6, cx, cy);
        g.stroke();
        g.save();
        g.translate(cx, cy);
        g.rotate(sd * -0.4);
        g.fillStyle = c.hue;
        g.beginPath();
        g.ellipse(0, -s * 0.12, s * 0.2, s * 0.15, 0, 0, Math.PI * 2);
        g.fill();
        const open = 0.25 + c.snap;
        g.beginPath();
        g.moveTo(-s * 0.08, -s * 0.22);
        g.quadraticCurveTo(-s * 0.18, -s * 0.48, -s * 0.02 - open * s * 0.2, -s * 0.5);
        g.lineTo(0, -s * 0.24);
        g.moveTo(s * 0.08, -s * 0.22);
        g.quadraticCurveTo(s * 0.2, -s * 0.46, s * 0.06 + open * s * 0.18, -s * 0.46);
        g.lineTo(s * 0.02, -s * 0.24);
        g.fill();
        g.restore();
      }
      // Shell.
      const shell = g.createRadialGradient(-s * 0.15, -s * 0.5, s * 0.05, 0, -s * 0.35, s * 0.7);
      shell.addColorStop(0, "#fca5a5");
      shell.addColorStop(0.45, c.hue);
      shell.addColorStop(1, "#7f1d1d");
      g.fillStyle = shell;
      g.beginPath();
      g.ellipse(0, -s * 0.35, s * 0.6, s * 0.36, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "rgba(127,29,29,0.55)";
      for (const [dx, dy] of [[-0.25, -0.45], [0.2, -0.5], [0, -0.3], [0.32, -0.32], [-0.35, -0.28]]) {
        g.beginPath();
        g.arc(dx * s, dy * s, s * 0.05, 0, Math.PI * 2);
        g.fill();
      }
      // Eye stalks.
      for (const sd of [-1, 1]) {
        g.strokeStyle = "#7f1d1d";
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(sd * s * 0.14, -s * 0.66);
        g.lineTo(sd * s * 0.2, -s * 0.9);
        g.stroke();
        g.fillStyle = "#0a0a0a";
        g.beginPath();
        g.arc(sd * s * 0.2, -s * 0.92, s * 0.08, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = "#fff";
        g.beginPath();
        g.arc(sd * s * 0.2 - s * 0.025, -s * 0.95, s * 0.025, 0, Math.PI * 2);
        g.fill();
      }
      g.strokeStyle = "rgba(60,10,10,0.8)";
      g.lineWidth = 1;
      g.beginPath();
      g.arc(0, -s * 0.28, s * 0.12, 0.2, Math.PI - 0.2);
      g.stroke();
      g.restore();
    }

    // ---- Fish ------------------------------------------------------------------------------------

    function bodyPath(L, h) {
      const nose = L * 0.55;
      const tailX = -L * 0.42;
      g.beginPath();
      g.moveTo(nose, L * 0.02);
      g.bezierCurveTo(nose * 0.9, -h * 1.0, L * 0.05, -h * 1.25, tailX, -h * 0.28);
      g.lineTo(tailX, h * 0.28);
      g.bezierCurveTo(L * 0.05, h * 1.15, nose * 0.85, h * 0.95, nose, L * 0.02);
      g.closePath();
    }

    // A small seeded random so a fish keeps the same spots from frame to frame.
    function rnd(seed) {
      let s = seed >>> 0 || 1;
      return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    }

    function drawFish(f, wiggle, now) {
      const k = KINDS[f.kind];
      const L = f.len;
      const h = L * k.fat;
      const face = f.face || 1;
      const gold = f.kind === "gold";
      const sw = Math.sin(wiggle);
      g.save();
      g.translate(f.x, f.y);
      g.scale(face, 1);
      if (f.angle) g.rotate(f.angle * face);

      if (gold) {
        const pulse = 0.75 + 0.25 * Math.sin(now / 260);
        const gr = g.createRadialGradient(0, 0, L * 0.1, 0, 0, L * 1.15);
        gr.addColorStop(0, `rgba(253,224,71,${0.38 * pulse})`);
        gr.addColorStop(1, "rgba(253,224,71,0)");
        g.fillStyle = gr;
        g.beginPath();
        g.arc(0, 0, L * 1.15, 0, Math.PI * 2);
        g.fill();
      }

      // Tail.
      g.save();
      g.translate(-L * 0.4, 0);
      g.rotate(sw * 0.28);
      if (gold) {
        for (let j = -1; j <= 1; j++) {
          const wv = Math.sin(now / 170 + j * 1.3) * h * 0.25;
          const len = L * (0.6 - Math.abs(j) * 0.08);
          const tg = g.createLinearGradient(0, 0, -len, 0);
          tg.addColorStop(0, "rgba(245,158,11,0.95)");
          tg.addColorStop(1, "rgba(254,240,138,0.25)");
          g.fillStyle = tg;
          g.beginPath();
          g.moveTo(0, j * h * 0.15 - h * 0.1);
          g.bezierCurveTo(-len * 0.4, j * h * 0.6 - h * 0.4 + wv, -len * 0.8, j * h * 1.1 - h * 0.3 + wv * 1.5, -len, j * h * 1.25 + wv * 2);
          g.bezierCurveTo(-len * 0.7, j * h * 1.2 + h * 0.5 + wv, -len * 0.3, j * h * 0.5 + h * 0.3, 0, j * h * 0.15 + h * 0.12);
          g.closePath();
          g.fill();
          g.strokeStyle = "rgba(180,83,9,0.35)";
          g.lineWidth = 0.7;
          for (let r = 0.3; r < 1; r += 0.23) {
            g.beginPath();
            g.moveTo(0, j * h * 0.15);
            g.lineTo(-len * (0.5 + r * 0.45), j * h * 1.1 + (r - 0.5) * h * 0.8 + wv * 1.6);
            g.stroke();
          }
        }
      } else {
        g.fillStyle = k.fin;
        g.beginPath();
        g.moveTo(0, -h * 0.22);
        g.quadraticCurveTo(-L * 0.15, -h * 0.6, -L * 0.32, -h * 1.05);
        g.quadraticCurveTo(-L * 0.2, 0, -L * 0.32, h * 1.05);
        g.quadraticCurveTo(-L * 0.15, h * 0.6, 0, h * 0.22);
        g.closePath();
        g.fill();
        g.strokeStyle = "rgba(0,0,0,0.25)";
        g.lineWidth = 0.6;
        for (const t of [-0.85, -0.45, 0.45, 0.85]) {
          g.beginPath();
          g.moveTo(0, t * h * 0.15);
          g.lineTo(-L * 0.28, t * h);
          g.stroke();
        }
      }
      g.restore();

      // Dorsal, pelvic and anal fins - under the body.
      g.fillStyle = k.fin;
      if (k.spiky) {
        g.beginPath();
        g.moveTo(L * 0.24, -h * 0.72);
        for (let i = 0; i < 6; i++) {
          const x = L * 0.24 - i * L * 0.08;
          g.lineTo(x - L * 0.02, -h * (1.5 + (i % 2 ? 0 : 0.12) - i * 0.06));
          g.lineTo(x - L * 0.06, -h * 0.9);
        }
        g.lineTo(-L * 0.26, -h * 0.45);
        g.closePath();
        g.fill();
        g.strokeStyle = "rgba(0,0,0,0.4)";
        g.lineWidth = 0.7;
        for (let i = 0; i < 6; i++) {
          const x = L * 0.24 - i * L * 0.08;
          g.beginPath();
          g.moveTo(x - L * 0.03, -h * 0.75);
          g.lineTo(x - L * 0.02, -h * (1.5 + (i % 2 ? 0 : 0.12) - i * 0.06));
          g.stroke();
        }
      } else if (gold) {
        const dg = g.createLinearGradient(0, -h * 2, 0, -h * 0.6);
        dg.addColorStop(0, "rgba(254,240,138,0.35)");
        dg.addColorStop(1, "rgba(245,158,11,0.9)");
        g.fillStyle = dg;
        g.beginPath();
        g.moveTo(L * 0.26, -h * 0.75);
        for (let t = 0; t <= 1.001; t += 0.1) {
          const x = L * 0.26 - t * L * 0.62;
          const y = -h * (0.8 + Math.sin(t * Math.PI) * 0.95 + Math.sin(now / 190 + t * 7) * 0.14 * t);
          g.lineTo(x, y);
        }
        g.lineTo(-L * 0.36, -h * 0.3);
        g.closePath();
        g.fill();
      } else {
        g.beginPath();
        g.moveTo(L * 0.14, -h * 0.8);
        g.quadraticCurveTo(-L * 0.02, -h * 1.55, -L * 0.22, -h * 0.55);
        g.closePath();
        g.fill();
      }
      g.fillStyle = k.fin;
      const flap = Math.sin(wiggle * 0.7) * h * 0.08;
      g.beginPath();
      g.moveTo(L * 0.08, h * 0.75);
      g.quadraticCurveTo(-L * 0.02, h * 1.4 + flap, -L * 0.18, h * 0.62);
      g.closePath();
      g.fill();
      g.beginPath();
      g.moveTo(-L * 0.16, h * 0.55);
      g.quadraticCurveTo(-L * 0.25, h * (gold ? 1.5 : 1.12) + flap, -L * 0.34, h * 0.35);
      g.closePath();
      g.fill();

      // Body.
      bodyPath(L, h);
      const bg = g.createLinearGradient(0, -h, 0, h);
      bg.addColorStop(0, k.back);
      bg.addColorStop(0.45, k.side);
      bg.addColorStop(0.85, k.belly);
      g.fillStyle = bg;
      g.fill();

      g.save();
      bodyPath(L, h);
      g.clip();
      const r = rnd(f.seed);
      if (f.kind === "perch") {
        g.fillStyle = "rgba(20,40,10,0.42)";
        for (let i = 0; i < 5; i++) {
          const x = L * (0.27 - i * 0.14);
          g.beginPath();
          g.moveTo(x, -h * 1.2);
          g.lineTo(x + L * 0.06, -h * 1.2);
          g.lineTo(x + L * 0.02, h * 0.35);
          g.lineTo(x - L * 0.02, h * 0.35);
          g.closePath();
          g.fill();
        }
      } else if (f.kind === "trout") {
        const pg = g.createLinearGradient(0, -h * 0.3, 0, h * 0.3);
        pg.addColorStop(0, "rgba(244,114,182,0)");
        pg.addColorStop(0.5, "rgba(244,114,182,0.6)");
        pg.addColorStop(1, "rgba(244,114,182,0)");
        g.fillStyle = pg;
        g.fillRect(-L * 0.5, -h * 0.3, L, h * 0.6);
        g.fillStyle = "rgba(15,23,42,0.75)";
        for (let i = 0; i < 16; i++) {
          g.beginPath();
          g.arc(L * (0.35 - r() * 0.75), -h * (0.1 + r() * 0.8), Math.max(0.7, L * 0.018), 0, Math.PI * 2);
          g.fill();
        }
      }
      if (L >= 18) {
        const st = L * (f.kind === "carp" || gold ? 0.13 : 0.095);
        g.strokeStyle = gold ? "rgba(255,247,200,0.6)" : f.kind === "carp" ? "rgba(69,26,3,0.4)" : "rgba(0,0,0,0.2)";
        g.lineWidth = gold ? 0.9 : 0.7;
        for (let row = -3; row <= 3; row++) {
          const ox = row & 1 ? st / 2 : 0;
          for (let x = L * 0.28; x > -L * 0.5; x -= st) {
            g.beginPath();
            g.arc(x - ox, row * st * 0.75, st * 0.55, Math.PI / 2, (Math.PI * 3) / 2);
            g.stroke();
          }
        }
      }
      if (gold) {
        // A sheen that sweeps from head to tail.
        const span = L * 2.6;
        const sx = L * 1.3 - ((now / 5) % span);
        const sh = g.createLinearGradient(sx - L * 0.25, -h, sx + L * 0.25, h);
        sh.addColorStop(0, "rgba(255,255,255,0)");
        sh.addColorStop(0.5, "rgba(255,255,255,0.65)");
        sh.addColorStop(1, "rgba(255,255,255,0)");
        g.fillStyle = sh;
        g.fillRect(-L, -h * 2, L * 2, h * 4);
      }
      g.fillStyle = "rgba(255,255,255,0.16)";
      g.beginPath();
      g.ellipse(L * 0.1, -h * 0.45, L * 0.3, h * 0.22, -0.05, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = gold ? "rgba(146,64,14,0.45)" : "rgba(0,0,0,0.25)";
      g.lineWidth = 0.8;
      g.beginPath();
      g.moveTo(L * 0.32, -h * 0.18);
      g.quadraticCurveTo(0, -h * 0.25, -L * 0.42, 0);
      g.stroke();
      // Gill cover.
      g.strokeStyle = "rgba(0,0,0,0.35)";
      g.lineWidth = 1;
      g.beginPath();
      g.arc(L * 0.52, 0, h * 0.95, Math.PI * 0.72, Math.PI * 1.28);
      g.stroke();
      g.restore();

      bodyPath(L, h);
      g.strokeStyle = gold ? "rgba(146,64,14,0.6)" : "rgba(0,0,0,0.35)";
      g.lineWidth = 1;
      g.stroke();

      // Pectoral fin, paddling.
      g.save();
      g.translate(L * 0.24, h * 0.3);
      g.rotate(0.5 + Math.sin(wiggle * 1.5) * 0.35);
      g.fillStyle = k.fin;
      g.beginPath();
      g.ellipse(-L * 0.08, 0, L * (gold ? 0.14 : 0.11), h * 0.28, 0, 0, Math.PI * 2);
      g.fill();
      g.restore();

      if (gold) {
        // Barbels.
        g.strokeStyle = "rgba(253,230,138,0.9)";
        g.lineWidth = 1;
        for (const k2 of [0, 1]) {
          g.beginPath();
          g.moveTo(L * 0.52, h * 0.12);
          g.quadraticCurveTo(L * 0.62, h * (0.35 + k2 * 0.2) + Math.sin(now / 220 + k2) * 2, L * (0.58 + k2 * 0.04), h * (0.65 + k2 * 0.15) + Math.sin(now / 180 + k2) * 3);
          g.stroke();
        }
      }

      // Eye and mouth.
      const er = Math.max(2, L * 0.058);
      g.fillStyle = "#f8fafc";
      g.beginPath();
      g.arc(L * 0.4, -h * 0.25, er, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = k.iris;
      g.beginPath();
      g.arc(L * 0.41, -h * 0.25, er * 0.75, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "#020617";
      g.beginPath();
      g.arc(L * 0.415, -h * 0.25, er * 0.45, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "#fff";
      g.beginPath();
      g.arc(L * 0.4, -h * 0.25 - er * 0.35, Math.max(0.6, er * 0.25), 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = "rgba(0,0,0,0.6)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(L * 0.55, L * 0.02);
      g.quadraticCurveTo(L * 0.5, h * 0.18, L * 0.45, h * 0.16);
      g.stroke();
      g.restore();

      // The tag, always upright.
      const c = K.colors(f.m);
      g.font = "800 12px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      const label = `×${f.m}`;
      const w = g.measureText(label).width + 8;
      const ty = f.y - h * (gold ? 2.2 : 1.7) - 14;
      g.fillStyle = c.fill;
      g.strokeStyle = c.edge;
      g.lineWidth = 1;
      g.fillRect(f.x - w / 2, ty - 7, w, 15);
      g.strokeRect(f.x - w / 2, ty - 7, w, 15);
      g.fillStyle = c.text;
      g.fillText(label, f.x, ty + 1);
    }

    function mouth(f) {
      return { x: f.x + (f.face || 1) * f.len * 0.55, y: f.y + f.len * 0.02 };
    }

    function drawBobber(now, withHook) {
      const y = bobber.y + bobber.dip + Math.sin(now / 300) * 1.2;
      g.strokeStyle = "rgba(255,255,255,0.7)";
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(TIP.x, TIP.y);
      g.quadraticCurveTo((TIP.x + bobber.x) / 2, Math.max(TIP.y, y) + 40, bobber.x, y);
      g.stroke();
      if (withHook) {
        // Leader, hook and worm.
        const hy = HOOK.y + bobber.dip * 0.6;
        g.strokeStyle = "rgba(255,255,255,0.35)";
        g.beginPath();
        g.moveTo(bobber.x, y + 3);
        g.lineTo(HOOK.x, hy);
        g.stroke();
        g.strokeStyle = "#cbd5e1";
        g.lineWidth = 1.4;
        g.beginPath();
        g.arc(HOOK.x - 3, hy, 3, 0, Math.PI);
        g.stroke();
        g.strokeStyle = "#f472b6";
        g.lineWidth = 3;
        g.lineCap = "round";
        g.beginPath();
        g.moveTo(HOOK.x - 1, hy - 2);
        g.quadraticCurveTo(HOOK.x + 6 + Math.sin(now / 150) * 2, hy + 3, HOOK.x + 1, hy + 7);
        g.quadraticCurveTo(HOOK.x - 5, hy + 10 + Math.sin(now / 170) * 2, HOOK.x + 2, hy + 12);
        g.stroke();
        g.lineCap = "butt";
      }
      g.fillStyle = "#ef4444";
      g.beginPath();
      g.arc(bobber.x, y - 3, 6, Math.PI, 0);
      g.fill();
      g.fillStyle = "#f8fafc";
      g.beginPath();
      g.arc(bobber.x, y - 3, 6, 0, Math.PI);
      g.fill();
      g.fillStyle = "#1f2937";
      g.fillRect(bobber.x - 1, y - 14, 2, 6);
    }

    // ---- Movement --------------------------------------------------------------------------------

    function swim(f, dt, now) {
      // A fish that was sent off faster than it cruises (spooked, chased, slipped the hook) slows down.
      if (Math.abs(f.vx) > f.cruise) f.vx *= Math.pow(0.35, dt);
      f.x += f.vx * dt;
      f.y += Math.sin(now / 600 + f.phase) * 0.2 + f.vy * dt;
      f.vy *= Math.pow(0.2, dt);
      f.angle = (f.angle || 0) * Math.pow(0.05, dt);
      f.y = Math.max(WATER + 40, Math.min(SAND - 30, f.y));
      if (f.x < 20 && f.vx < 0) f.vx = -f.vx;
      if (f.x > W - 20 && f.vx > 0) f.vx = -f.vx;
      f.face = f.vx < 0 ? -1 : 1;
    }

    // Glide from wherever the fish was when this leg began to (tx, ty) over [t0, t0 + dur].
    function go(f, name, tx, ty, t0, dur, elapsed, ease) {
      if (!f.leg || f.leg.name !== name) f.leg = { name, x: f.x, y: f.y };
      const u = Math.max(0, Math.min(1, (elapsed - t0) / dur));
      const e = (ease || K.ease.inOut)(u);
      f.x = f.leg.x + (tx - f.leg.x) * e;
      f.y = f.leg.y + (ty - f.leg.y) * e;
      return u;
    }

    function atBait(f, face, extra) {
      return { x: HOOK.x - face * (f.len * 0.55 + (extra || 0)), y: HOOK.y + 4 };
    }

    function flee(f, dir, speed) {
      f.leg = null;
      f.vx = dir * speed;
      f.vy = 50 + Math.random() * 40;
      f.angle = 0.35;
      f.face = dir;
      const mo = mouth(f);
      burst(mo.x, mo.y, 10);
      swell(380, 0.3, 900, 220);
      droplets(2, 200, 0.04, 350, 700);
    }

    // The two in the tease. Returns true when it moved the fish itself.
    function tease(f, elapsed, dt, now) {
      if (!scenario || elapsed >= BITE_MS) return false;
      if (f === teaser) {
        if (elapsed < T_APPROACH) return false;
        const bait = atBait(f, teaseSide, 8);
        if (elapsed < T_HOVER) {
          f.face = teaseSide;
          go(f, "in", bait.x, bait.y + 6, T_APPROACH, T_HOVER - T_APPROACH, elapsed);
          return true;
        }
        if (elapsed < T_REACT) {
          f.face = teaseSide;
          f.x = bait.x + Math.sin(elapsed / 300) * 3;
          f.y = bait.y + 6 + Math.sin(elapsed / 420) * 3;
          return true;
        }
        if (scenario === "spooked") {
          if (once("spook")) flee(f, -teaseSide, 320);
          swim(f, dt, now);
          return true;
        }
        // Chase: a lunge at the small one, then back to the bait.
        if (elapsed < T_REACT + 260) {
          f.face = teaseSide;
          go(f, "lunge", HOOK.x - teaseSide * f.len * 0.1, HOOK.y + 2, T_REACT, 260, elapsed, K.ease.out);
          return true;
        }
        f.face = teaseSide;
        const b = atBait(f, teaseSide, 0);
        go(f, "back", b.x, b.y, T_REACT + 260, BITE_MS - T_REACT - 360, elapsed);
        return true;
      }
      if (f === spooker) {
        const face = -teaseSide;
        if (elapsed < T_APPROACH) return false;
        if (elapsed < T_DASH) {
          f.face = face;
          const sx = Math.max(40, Math.min(W - 40, HOOK.x + teaseSide * 170));
          go(f, "stage", sx, HOOK.y + 40, T_APPROACH, 2000, elapsed);
          return true;
        }
        const b = atBait(f, face, 0);
        if (elapsed < T_REACT || scenario === "spooked") {
          f.face = face;
          go(f, "dash", b.x, b.y, T_DASH, T_REACT - T_DASH, elapsed, K.ease.out);
          if (elapsed > T_REACT) f.x += Math.sin(elapsed / 60) * 1.2;
          return true;
        }
        if (once("chased")) flee(f, teaseSide, 340);
        swim(f, dt, now);
        return true;
      }
      return false;
    }

    // The thief grabs with its left claw; the fish hangs there.
    function clawOf(c) {
      return { x: c.x - c.size * 0.85, y: SAND + 4 - c.lift - c.size * 1.1 };
    }

    // The thief's part of the reel: hurry under the spot, then shoot up with the claws open.
    function stepThief(re, dt) {
      const c = thief;
      const rise = CRAB_CUT - CRAB_RISE;
      const tx = cut.x + c.size * 0.85;
      if (re < rise) {
        const d = tx - c.x;
        c.x += Math.sign(d) * Math.min(Math.abs(d), 150 * dt);
        c.step += dt * 22;
        c.snap = 0.2;
        return;
      }
      if (once("rise")) {
        swell(650, 0.35, 180, 900);
        droplets(4, 500, 0.04, 300, 700);
        burst(c.x, SAND - 8, 14);
      }
      c.x += (tx - c.x) * Math.min(1, dt * 12);
      const u = Math.min(1, (re - rise) / CRAB_RISE);
      c.lift = K.ease.in(u) * (SAND + 4 - (cut.y + c.size * 1.1));
      c.snap = 0.4 + Math.sin(re / 45) * 0.4;
      if (Math.random() < 0.5) bubble(c.x + (Math.random() - 0.5) * c.size, SAND + 4 - c.lift + 4, true);
    }

    function drawLooseLine(from, at, elapsed) {
      const u = Math.min(1, (elapsed - at) / 600);
      const e = K.ease.out(u);
      const x = from.x + (TIP.x + 30 - from.x) * e;
      const y = from.y + (WATER - 8 - from.y) * e + Math.sin(elapsed / 50) * 6 * (1 - u);
      g.strokeStyle = "rgba(255,255,255,0.85)";
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(TIP.x, TIP.y);
      g.quadraticCurveTo((TIP.x + x) / 2 + Math.sin(elapsed / 40) * 10 * (1 - u), (TIP.y + y) / 2 + 30, x, y);
      g.stroke();
      return { x, y };
    }

    function splash(x, big, silent) {
      ripples.push({ x, t: performance.now() });
      if (!silent) splashSound(big ? "big" : "mid");
    }

    function land() {
      if (caught) return;
      caught = true;
      if (reel) reel.stop();
      delete list.dataset.empty;
      addToBucket(roll.m, true);
      if (escape) return;
      S.noise(140, { filter: "lowpass", freq: 1100, slide: 250, gain: 0.4 });
      S.noise(220, { filter: "bandpass", freq: 1800, slide: 700, q: 0.8, gain: 0.1, delay: 30 });
      droplets(2, 160, 0.05, 600, 1100);
      if (catchFish.kind === "gold") {
        for (let i = 0; i < 40; i++) sparkle(38, WATER - 44, 20, true);
        [1320, 1760, 2640].forEach((fr, i) => S.tone(fr, 420, { type: "sine", gain: 0.05, attack: 0.01, delay: 200 + i * 120 }));
      }
    }

    function ambient(dt, now) {
      if (Math.random() < dt * 2.5) {
        const x = 40 + Math.floor(Math.random() * 9) * 75;
        bubble(x + Math.random() * 10, SAND - 10, false);
      }
      for (const f of fish) {
        if (f === hooked) continue;
        if (Math.random() < dt * 0.18) {
          const mo = mouth(f);
          bubble(mo.x, mo.y - 2, false);
        }
        if (f.kind === "gold" && Math.random() < dt * 9) {
          sparkle(f.x, f.y, f.len * 1.2, false);
        }
      }
    }

    const run = K.run({
      step(elapsed, dt, now) {
        drawScene(now);
        stepParticles(dt, now);
        ambient(dt, now);
        for (const c of crabs) {
          // The thief is moved by the reel once the fish is hooked, and drawn over the fish it takes.
          if (c === thief && cut) continue;
          stepCrab(c, dt, now);
          drawCrab(c);
        }
        const bitten = elapsed >= BITE_MS;

        // Sound and words for the tease.
        if (scenario && elapsed >= T_APPROACH && once("approach")) swell(1400, 0.22, 140, 420);
        if (scenario && elapsed >= T_HOVER && once("hover")) note.textContent = labels.fishingBig || "";
        if (scenario && elapsed >= T_REACT && once("react")) {
          note.textContent = (scenario === "spooked" ? labels.fishingSpooked : labels.fishingChase) || "";
        }

        for (const f of fish) {
          if (f === hooked) continue;
          if (tease(f, elapsed, dt, now)) {
            // moved by the tease
          } else if (!scenario && f === catchFish && elapsed > BITE_MS - 1800 && !bitten) {
            if (!f.approachFace) f.approachFace = HOOK.x >= f.x ? 1 : -1;
            f.face = f.approachFace;
            const b = atBait(f, f.face, 0);
            go(f, "bite", b.x, b.y, BITE_MS - 1800, 1600, elapsed);
          } else if (decoys.includes(f) && elapsed > 1500 && elapsed < BITE_MS - 400 && !bitten) {
            const toward = elapsed < 2800 + decoys.indexOf(f) * 500;
            if (toward) {
              const gx = HOOK.x - (f.face || 1) * f.len * 0.9;
              f.x += (gx - f.x) * dt * 0.9;
              f.y += (HOOK.y + 14 - f.y) * dt * 0.9;
              f.face = HOOK.x >= f.x ? 1 : -1;
            } else {
              f.vx = -(f.face || 1) * Math.abs(f.vx);
              swim(f, dt, now);
            }
          } else swim(f, dt, now);
          drawFish(f, now / 120 + f.phase, now);
        }

        if (state === "cast") {
          drawParticles();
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
            splash(bobber.x, false, true);
            drop(300, 0.14);
            splashSound("small");
            note.textContent = labels.fishingWait || "";
          }
          return false;
        }

        if (state === "wait") {
          drawParticles();
          if (nibbleNo < nibbles.length && elapsed > nibbles[nibbleNo]) {
            nibbleNo++;
            bobber.dip = 6;
            drop(520 + Math.random() * 200, 0.09);
            S.noise(70, { filter: "lowpass", freq: 1600, slide: 600, gain: 0.06 });
          }
          bobber.dip *= 0.9;
          drawBobber(now, true);
          if (bitten) {
            state = "reel";
            hooked = catchFish;
            fromHook = { x: catchFish.x, y: catchFish.y };
            if (thief) {
              const ce = K.ease.inOut(CRAB_CUT / REEL_MS);
              cut = { x: fromHook.x + (150 - fromHook.x) * ce, y: fromHook.y + (WATER + 18 - fromHook.y) * ce };
            }
            bobber.dip = 24;
            splash(bobber.x, true);
            burst(HOOK.x, HOOK.y, 8);
            note.textContent = labels.fishingBite || "";
            reel = S.loop({ filter: "lowpass", freq: 700, q: 0.8, gain: 0.14 });
          }
          return false;
        }

        if (state === "reel") {
          const re = elapsed - BITE_MS;
          const u = Math.min(1, re / REEL_MS);
          const e = K.ease.inOut(u);
          // Towards the pier, fighting.
          hooked.x = fromHook.x + (150 - fromHook.x) * e + Math.sin(elapsed / 70) * 8 * (1 - u);
          hooked.y = fromHook.y + (WATER + 18 - fromHook.y) * e + Math.cos(elapsed / 90) * 6 * (1 - u);
          hooked.face = -1;
          hooked.angle = Math.sin(elapsed / 60) * 0.3;
          if (elapsed - lastTick > 55) {
            lastTick = elapsed;
            S.noise(12, { filter: "highpass", freq: 3200, gain: 0.03 });
            if (Math.random() < 0.15) splash(hooked.x, false, true);
            if (Math.random() < 0.3) bubble(hooked.x, hooked.y, true);
          }
          if (hooked.kind === "gold" && Math.random() < dt * 30) sparkle(hooked.x, hooked.y, hooked.len, true);
          reel.set(0.55 + Math.sin(elapsed / 130) * 0.3, 500 + Math.sin(elapsed / 90) * 250);
          g.strokeStyle = "rgba(255,255,255,0.85)";
          g.lineWidth = 1.2;
          g.beginPath();
          g.moveTo(TIP.x, TIP.y);
          const mo = mouth(hooked);
          g.lineTo(mo.x, mo.y);
          g.stroke();
          drawFish(hooked, elapsed / 40, now);
          if (thief) {
            stepThief(re, dt);
            drawCrab(thief);
          }
          drawParticles();
          if (thief && re >= CRAB_CUT) {
            // Snip: the line flies back cut, the crab has the fish.
            state = "crab";
            reel.stop();
            cutAt = elapsed;
            escaped = { at: elapsed, from: mouth(hooked) };
            for (let i = 0; i < 12; i++) sparkle(escaped.from.x, escaped.from.y, 6, true);
            note.textContent = labels.fishingCrab || "";
            S.noise(18, { filter: "highpass", freq: 3500, gain: 0.16 });
            S.noise(22, { filter: "highpass", freq: 3000, gain: 0.14, delay: 70 });
            S.tone(700, 260, { type: "triangle", gain: 0.06, slide: 160, delay: 70 });
            return false;
          }
          if (loss === "slip" && re >= ESCAPE_AT) {
            // Off the hook: the line flies back empty, the fish bolts.
            state = "escape";
            reel.stop();
            escaped = { at: elapsed, from: mouth(hooked) };
            const f = hooked;
            hooked = null;
            f.cruise = 40;
            flee(f, 1, 380);
            splash(f.x, false);
            note.textContent = labels.fishingEscape || "";
            S.noise(25, { filter: "highpass", freq: 2800, gain: 0.18 });
            S.tone(600, 280, { type: "triangle", gain: 0.07, slide: 140 });
            return false;
          }
          if (u >= 1) {
            state = "lift";
            [140, 300, 470, 680].forEach((d, i) => drop(900 - i * 90 + Math.random() * 120, 0.06 - i * 0.008, d));
            reel.stop();
            splash(hooked.x, true);
          }
          return false;
        }

        if (state === "crab") {
          // Down to the sand with the fish, then off along the bottom with it.
          const t = elapsed - cutAt;
          const c = thief;
          if (!c.top) c.top = c.lift;
          const u = Math.min(1, t / CRAB_SINK);
          c.lift = c.top * (1 - K.ease.inOut(u));
          c.snap = 0;
          if (u >= 1) {
            if (once("touchdown")) {
              burst(c.x, SAND - 4, 10);
              S.noise(260, { filter: "lowpass", freq: 380, slide: 120, gain: 0.35 });
            }
            c.x += 32 * dt;
            c.step += dt * 13;
          } else if (Math.random() < 0.4) bubble(c.x, SAND + 4 - c.lift, false);
          const cl = clawOf(c);
          hooked.x = cl.x;
          hooked.y = cl.y + hooked.len * 0.15;
          hooked.face = -1;
          hooked.angle = Math.sin(elapsed / 55) * 0.45 - 0.5;
          drawFish(hooked, elapsed / 30, now);
          drawCrab(c);
          drawParticles();
          drawLooseLine(escaped.from, escaped.at, elapsed);
          if (t > CRAB_SINK + 300) land();
          return elapsed > END_MS;
        }

        if (state === "escape") {
          drawParticles();
          const { x, y } = drawLooseLine(escaped.from, escaped.at, elapsed);
          g.strokeStyle = "#cbd5e1";
          g.lineWidth = 1.4;
          g.beginPath();
          g.arc(x - 3, y + 4, 3, 0, Math.PI);
          g.stroke();
          if (elapsed - escaped.at > 900) land();
          return elapsed > END_MS;
        }

        // Out of the water and over into the bucket.
        drawParticles();
        const u = Math.min(1, (elapsed - BITE_MS - REEL_MS) / LIFT_MS);
        const x = 150 + (38 - 150) * u;
        const y = WATER + 18 + (WATER - 50 - (WATER + 18)) * u - Math.sin(u * Math.PI) * 110;
        g.strokeStyle = "rgba(255,255,255,0.85)";
        g.lineWidth = 1.2;
        g.beginPath();
        g.moveTo(TIP.x, TIP.y);
        g.lineTo(x, y);
        g.stroke();
        if (u < 1) {
          if (hooked.kind === "gold" && Math.random() < dt * 40) sparkle(x, y, hooked.len, true);
          drawFish({ ...hooked, x, y, face: -1, angle: -u * 2 }, elapsed / 30, now);
        } else land();
        return elapsed > END_MS;
      },
      end() {
        if (reel) reel.stop();
        land();
        note.textContent = loss === "crab" ? labels.fishingCrab || "" : loss === "slip" ? labels.fishingEscape || "" : "";
        const now = performance.now();
        drawScene(now);
        fish.filter((f) => f !== catchFish).forEach((f) => drawFish(f, f.phase, now));
        crabs.forEach((c) => {
          if (c === thief) {
            // On the sand, with the catch.
            c.lift = 0;
            c.snap = 0;
            const cl = clawOf(c);
            drawFish({ ...catchFish, x: cl.x, y: cl.y + catchFish.len * 0.15, face: -1, angle: -0.5 }, catchFish.phase, now);
          }
          drawCrab(c);
        });
      },
    });
    return run;
  }

  window.AuctionLuckAnimations = window.AuctionLuckAnimations || {};
  window.AuctionLuckAnimations.fishing = play;
})();
