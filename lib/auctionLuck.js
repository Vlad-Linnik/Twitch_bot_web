// The auction's "luck" (удача): a donation whose text carries a keyword can be rolled once, and its
// sum is multiplied by what comes up - x0 burns it, x1 leaves it as it was, the rest multiply.
// One file for the server's tests, the server's roll and the settings page's RTL preview:
// lib/sharedScripts.js serves it at /js/shared/auction-luck.js, and it assigns module.exports under
// Node and window.AuctionLuck in a plain <script>.
//
// The outcome is decided by the server (realtime/auctionManager.js) before any animation starts;
// every animation (case, pinball, plinko, darts, golf, fishing) only shows a result that is already
// written down - its path is worked out backwards from that result - so a tab closed mid-spin or a
// "skip" changes nothing.
//
// Odds are weights, not percentages: each outcome's chance is its weight over the sum. RTL ("return
// to lot") is the expected multiplier, sum(w * m) / sum(w) - what 100 rubles of lucky donations turn
// into on average.
(function (root) {
  "use strict";

  // Any ending: "удачи", "гемблим", "шансик". A keyword is matched by its stem - the keyword
  // without a final vowel or soft sign - at the start of a word, so "неудача" does not count.
  const DEFAULT_KEYWORDS = ["+удача", "удача", "гембл", "шанс"];
  // The donor may name the animation right after the keyword: "удача пинбол".
  const ANIMATIONS = {
    case: ["кейс", "case", "кейз"],
    pinball: ["пинбол", "пинбал", "пинбалл", "pinball"],
    plinko: ["плинко", "плинк", "plinko"],
    darts: ["дартс", "дротик", "дарц", "darts", "dart"],
    golf: ["гольф", "golf"],
    fishing: ["рыбалк", "рыбк", "рыба", "fishing", "fish"],
  };
  const ANIMATION_KEYS = Object.keys(ANIMATIONS);
  // The two that existed before the rest: a channel whose settings were saved then keeps them as
  // they were, and the later ones start switched off there rather than appearing unasked.
  const FIRST_ANIMATIONS = ["case", "pinball"];
  const DEFAULT_ODDS = [
    { m: 0, w: 22.4 },
    { m: 1, w: 20.8 },
    { m: 2, w: 24.3 },
    { m: 4, w: 15.3 },
    { m: 8, w: 7.3 },
    { m: 16, w: 9.9 },
  ];
  const MAX_ODDS = 12;
  const MAX_MULTIPLIER = 100;
  const MAX_KEYWORDS = 10;

  const WORD = "[\\p{L}\\p{N}]";

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function stemOf(keyword) {
    const k = String(keyword || "").trim().toLowerCase().replace(/^\+/, "").replace(/ё/g, "е");
    if (!/^[\p{L}\p{N}]{2,20}$/u.test(k)) return null;
    return k.length > 3 ? k.replace(/[аеиоуыэюяйь]+$/u, "") || k : k;
  }

  function keywordRegex(keywords) {
    const stems = Array.from(new Set((keywords || []).map(stemOf).filter(Boolean)));
    if (!stems.length) return null;
    stems.sort((a, b) => b.length - a.length);
    // \b knows only ASCII in JS, so word edges are spelled with \p{L}.
    return new RegExp(`(?<!${WORD})\\+?(?:${stems.map(escapeRe).join("|")})${WORD}*`, "iu");
  }

  // The animation word directly after the keyword, or null.
  function animationAt(rest) {
    const m = rest.match(/^[\s,.:;!-]*([\p{L}]+)/u);
    if (!m) return null;
    const word = m[1].toLowerCase();
    for (const key of ANIMATION_KEYS) {
      if (ANIMATIONS[key].some((alias) => word.startsWith(alias))) return { key, length: m[0].length };
    }
    return null;
  }

  // { lucky, animation, rest } - `rest` is the text with the keyword (and the animation word after
  // it) cut out, which is what the lot's name is guessed from.
  function readLuck(text, keywords = DEFAULT_KEYWORDS) {
    const source = String(text || "");
    const re = keywordRegex(keywords);
    const m = re ? source.replace(/ё/gi, (c) => (c === "Ё" ? "Е" : "е")).match(re) : null;
    if (!m) return { lucky: false, animation: null, rest: source.trim() };
    const start = m.index;
    let end = start + m[0].length;
    const anim = animationAt(source.slice(end));
    if (anim) end += anim.length;
    const rest = (source.slice(0, start) + " " + source.slice(end)).replace(/\s+/g, " ").trim();
    return { lucky: true, animation: anim ? anim.key : null, rest };
  }

  // Odds as stored: [{ m, w }], m a whole multiplier 0..MAX, w a weight >= 0; at least one weight
  // above zero. Anything else falls back to the defaults.
  function normalizeOdds(input) {
    if (!Array.isArray(input)) return DEFAULT_ODDS.map((o) => ({ ...o }));
    const seen = new Set();
    const out = [];
    for (const o of input.slice(0, MAX_ODDS)) {
      const m = Number(o && o.m);
      const w = Number(o && o.w);
      if (!Number.isInteger(m) || m < 0 || m > MAX_MULTIPLIER || seen.has(m)) continue;
      if (!Number.isFinite(w) || w < 0) continue;
      seen.add(m);
      out.push({ m, w: Math.round(w * 100) / 100 });
    }
    out.sort((a, b) => a.m - b.m);
    return out.some((o) => o.w > 0) ? out : DEFAULT_ODDS.map((o) => ({ ...o }));
  }

  function normalizeKeywords(input) {
    const list = Array.isArray(input) ? input : String(input || "").split(/[,\n]/);
    const out = [];
    for (const raw of list) {
      const k = String(raw || "").trim().toLowerCase().slice(0, 20);
      if (k && stemOf(k) && !out.includes(k)) out.push(k);
      if (out.length >= MAX_KEYWORDS) break;
    }
    return out.length ? out : DEFAULT_KEYWORDS.slice();
  }

  function totalWeight(odds) {
    return odds.reduce((s, o) => s + (o.w > 0 ? o.w : 0), 0);
  }

  function rtl(odds) {
    const total = totalWeight(odds);
    return total > 0 ? odds.reduce((s, o) => s + (o.w > 0 ? o.w * o.m : 0), 0) / total : 0;
  }

  function chances(odds) {
    const total = totalWeight(odds);
    return odds.map((o) => (total > 0 && o.w > 0 ? o.w / total : 0));
  }

  // The outcome's index for a uniform u in [0, 1).
  function pick(odds, u) {
    const total = totalWeight(odds);
    if (!(total > 0)) return -1;
    let x = u * total;
    let last = -1;
    for (let i = 0; i < odds.length; i++) {
      if (!(odds[i].w > 0)) continue;
      last = i;
      if (x < odds[i].w) return i;
      x -= odds[i].w;
    }
    return last;
  }

  // The donation's sum after the roll, rounded to kopecks.
  function apply(value, multiplier) {
    return Math.round(Number(value) * multiplier * 100) / 100;
  }

  // Pinball: the score the table stops at for multiplier index i - one bucket of 3000 points per
  // step of the odds, the last bucket open-ended.
  const PINBALL_STEP = 3000;
  function pinballThresholds(odds) {
    return odds.map((o, i) => i * PINBALL_STEP);
  }

  // --- what the animations draw ------------------------------------------------------------------
  // Pure layouts, so the page, the settings preview and the tests agree on them. None of them
  // decides anything: the outcome index comes from pick() on the server.

  // A small seeded generator (mulberry32): the roll's `seed` makes where a dart sticks or which
  // fish is pulled out the same on every tab and on the next roll of the same donor.
  function rng(seed) {
    let a = (Number(seed) >>> 0) || 1;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Indexes of the outcomes that can come up (weight above zero), in order.
  function liveIndexes(odds) {
    return odds.map((o, i) => i).filter((i) => odds[i].w > 0);
  }

  // Plinko: { rows, slots } - `slots[j]` is the odds index of bottom slot j. Symmetric, the lowest
  // multiplier in the middle and the highest at the edges, as on a real board; every outcome that
  // can come up gets at least a pair of slots (the middle one alone for the lowest when the count
  // is odd).
  function plinkoLayout(odds) {
    const live = liveIndexes(odds).sort((a, b) => odds[a].m - odds[b].m);
    const k = Math.max(1, live.length);
    const rows = Math.max(8, 2 * k);
    const n = rows + 1;
    const rings = Math.ceil(n / 2);
    const mid = (n - 1) / 2;
    const slots = [];
    for (let j = 0; j < n; j++) {
      // Distance from the middle in slots: 0,1,2.. for an odd count, .5,1.5.. for an even one.
      const ring = Math.floor(Math.abs(j - mid));
      slots.push(live[Math.min(k - 1, Math.floor((ring * k) / rings))]);
    }
    return { rows, slots };
  }

  // Darts: a board laid out like a real one - 20 equal sectors (20 at the top), a bull, an outer
  // bull, two wide single bands and two thin ones (treble, double) - where every cell carries a
  // multiplier and the cells of one multiplier are scattered over the board, not stacked in rings.
  // The thin rings and the bull go to the biggest multipliers first, as the treble and the double
  // do on a real board, so a big one sits next to a small one in the single beside it; two cells
  // side by side in a band take different multipliers whenever the odds leave a choice.
  // A multiplier's total AREA is still its chance (with a floor, so a rare one is still a
  // target), to within about half of the thinnest cell. Deterministic from the odds alone, so the
  // board and the old darts in it look the same on every screen.
  //
  // Radii are fractions of the board (the double's outer edge = 1); the thin rings are a little
  // wider than a real board's so a label fits. Sector k spans angles a0..a1 (canvas radians).
  // -> { sectors: 20, cells: [{ index, m, kind, sector, a0, a1, r0, r1, area }] }
  const DART_BANDS = [
    { kind: "bull", r0: 0, r1: 10 / 170 },
    { kind: "outerBull", r0: 10 / 170, r1: 24 / 170 },
    { kind: "single", r0: 24 / 170, r1: 98 / 170 },
    { kind: "treble", r0: 98 / 170, r1: 112 / 170 },
    { kind: "single", r0: 112 / 170, r1: 158 / 170 },
    { kind: "double", r0: 158 / 170, r1: 1 },
  ];
  const DART_SECTORS = 20;

  function dartBoard(odds) {
    const live = liveIndexes(odds).sort((a, b) => odds[b].m - odds[a].m);
    if (!live.length) return { sectors: DART_SECTORS, cells: [] };
    const total = live.reduce((s, i) => s + odds[i].w, 0) || 1;
    const MIN = 0.02;
    let shares = live.map((i) => Math.max(MIN, odds[i].w / total));
    const sum = shares.reduce((s, x) => s + x, 0);
    shares = shares.map((x) => x / sum);

    const step = (Math.PI * 2) / DART_SECTORS;
    const cells = [];
    DART_BANDS.forEach((b, band) => {
      const ringArea = b.r1 * b.r1 - b.r0 * b.r0;
      if (b.kind === "bull" || b.kind === "outerBull") {
        cells.push({ kind: b.kind, band, sector: -1, a0: 0, a1: Math.PI * 2, r0: b.r0, r1: b.r1, area: ringArea, owner: -1 });
        return;
      }
      for (let k = 0; k < DART_SECTORS; k++) {
        const a0 = -Math.PI / 2 - step / 2 + k * step;
        cells.push({ kind: b.kind, band, sector: k, a0, a1: a0 + step, r0: b.r0, r1: b.r1, area: ringArea / DART_SECTORS, owner: -1 });
      }
    });
    const at = (band, k) => cells.find((c) => c.band === band && c.sector === ((k + DART_SECTORS) % DART_SECTORS));
    const premium = cells.filter((c) => c.kind !== "single");
    const singles = cells.filter((c) => c.kind === "single");
    const got = shares.map(() => 0);

    // The thin rings and the bull are budgeted to the biggest multipliers first; the rest of each
    // share is what it needs from the wide bands.
    let left = premium.reduce((s, c) => s + c.area, 0);
    const premiumQuota = shares.map((s) => {
      const q = Math.min(s, left);
      left -= q;
      return q;
    });

    // Sectors visited in a stride that is coprime with 20, so whoever has the biggest need does
    // not take a run of neighbours.
    const order = [];
    for (let i = 0; i < DART_SECTORS; i++) order.push((i * 7) % DART_SECTORS);

    function differsFrom(cell, j) {
      if (cell.sector < 0) return true;
      const near = [at(cell.band, cell.sector - 1), at(cell.band, cell.sector + 1)];
      // The single beside a thin ring cell, and the thin cell beside a single, count as neighbours too.
      for (const d of [-1, 1]) {
        const c = at(cell.band + d, cell.sector);
        if (c) near.push(c);
      }
      return near.every((c) => !c || c.owner !== j);
    }

    function give(cell, need, opts = {}) {
      let best = -1;
      let bestNeed = -Infinity;
      for (let pass = 0; pass < 2 && best < 0; pass++) {
        for (let j = 0; j < shares.length; j++) {
          const n = need(j);
          if (pass === 0 && (n < cell.area * (opts.half ? 0.5 : 0) || !differsFrom(cell, j))) continue;
          if (n > bestNeed + 1e-12) {
            best = j;
            bestNeed = n;
          }
        }
      }
      cell.owner = best;
      got[best] += cell.area;
    }

    // Wide bands: inner single then outer single for each sector in the stride order.
    for (const k of order) {
      for (const band of [2, 4]) give(at(band, k), (j) => shares[j] - premiumQuota[j] - got[j], { half: true });
    }
    // The bull is the biggest multiplier's, the outer bull the next one that still needs area.
    const bull = cells.find((c) => c.kind === "bull");
    bull.owner = 0;
    got[0] += bull.area;
    give(cells.find((c) => c.kind === "outerBull"), (j) => shares[j] - got[j]);
    // Thin rings: treble and double alternately, by what each share still lacks.
    for (const k of order) {
      for (const band of [3, 5]) give(at(band, k), (j) => shares[j] - got[j]);
    }
    // A rare one the rounding left with nothing still gets a cell: the thin cell of whoever has
    // the most.
    shares.forEach((s, j) => {
      if (cells.some((c) => c.owner === j)) return;
      const rich = got.indexOf(Math.max(...got));
      const cell = premium.filter((c) => c.owner === rich && c.sector >= 0).sort((a, b) => a.area - b.area)[0];
      if (!cell) return;
      got[rich] -= cell.area;
      cell.owner = j;
      got[j] += cell.area;
    });

    return {
      sectors: DART_SECTORS,
      cells: cells.map((c) => ({
        index: live[c.owner],
        m: odds[live[c.owner]].m,
        kind: c.kind,
        sector: c.sector,
        a0: c.a0,
        a1: c.a1,
        r0: c.r0,
        r1: c.r1,
        area: c.area,
      })),
    };
  }

  // A donor whose rolls are remembered for the rest of the auction (the darts left in the board,
  // the fish in the bucket, the balls at the bottom of the plinko). Nameless and anonymous
  // donations are each somebody else, so they get no key.
  function donorKey(donor) {
    const k = String(donor || "").trim().toLowerCase().replace(/ё/g, "е");
    if (!k) return null;
    if (/^(аноним\p{L}*|anonym\p{L}*|anon|аноним|неизвестн\p{L}*|unknown|гость|guest)$/u.test(k)) return null;
    return k;
  }

  const api = {
    DEFAULT_KEYWORDS,
    DEFAULT_ODDS,
    ANIMATIONS,
    ANIMATION_KEYS,
    FIRST_ANIMATIONS,
    MAX_ODDS,
    MAX_MULTIPLIER,
    PINBALL_STEP,
    stemOf,
    readLuck,
    normalizeOdds,
    normalizeKeywords,
    rtl,
    chances,
    pick,
    apply,
    pinballThresholds,
    rng,
    plinkoLayout,
    dartBoard,
    donorKey,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AuctionLuck = api;
})(typeof window !== "undefined" ? window : globalThis);
