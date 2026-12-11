// The auction's "luck" (удача): a donation whose text carries a keyword can be rolled once, and its
// sum is multiplied by what comes up - x0 burns it, x1 leaves it as it was, the rest multiply.
// One file for the server's tests, the server's roll and the settings page's RTL preview:
// lib/sharedScripts.js serves it at /js/shared/auction-luck.js, and it assigns module.exports under
// Node and window.AuctionLuck in a plain <script>.
//
// The outcome is decided by the server (realtime/auctionManager.js) before any animation starts;
// the case strip and the pinball table only show a result that is already written down, so a tab
// closed mid-spin or a "skip" changes nothing.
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
  };
  const ANIMATION_KEYS = Object.keys(ANIMATIONS);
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

  const api = {
    DEFAULT_KEYWORDS,
    DEFAULT_ODDS,
    ANIMATIONS,
    ANIMATION_KEYS,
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
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AuctionLuck = api;
})(typeof window !== "undefined" ? window : globalThis);
