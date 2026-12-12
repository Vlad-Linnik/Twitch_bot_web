// The auction's settings, as the settings page posts them and as AuctionSettings stores them: one
// normalizer for both directions, so a value that could not have been saved cannot be read back
// either. Platform keys are not here - they are written by their own forms (routes/auction.js) and
// stored encrypted (db/auctionRepo.js).
const Luck = require("./auctionLuck");
const { normalizeTimer, AUTO_ADD } = require("./auctionState");
const AuctionRules = require("./auctionRules");

// The currencies a streamer may run the auction in; any donation currency the rates table knows is
// converted into one of these.
const CURRENCIES = ["RUB", "UAH", "USD", "EUR", "KZT", "BYN"];
// How often (%) the "Case" luck animation stops on a wrong multiplier before slipping onto the rolled one.
const CASE_SPICE_PERCENT = 20;

function clampNumber(value, min, max, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const n = Number(String(value).replace(",", "."));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

const bool = (v, fallback) => (v === undefined ? fallback : v === true || v === "on" || v === "1" || v === "true");

const animField = (key) => `anim${key[0].toUpperCase()}${key.slice(1)}`;

function normalizeLuck(input) {
  const src = input && typeof input === "object" ? input : {};
  const animations = {};
  const saved = src.animations && typeof src.animations === "object" ? src.animations : null;
  for (const key of Luck.ANIMATION_KEYS) {
    animations[key] = bool(saved ? saved[key] : undefined, !saved || Luck.FIRST_ANIMATIONS.includes(key));
  }
  if (!Luck.ANIMATION_KEYS.some((k) => animations[k])) animations.case = true;
  return {
    enabled: bool(src.enabled, true),
    keywords: Luck.normalizeKeywords(src.keywords),
    minAmount: clampNumber(src.minAmount, 0, 1e7, 0),
    odds: Luck.normalizeOdds(src.odds),
    animations,
    donorChoice: bool(src.donorChoice, true),
    // Chance (%) that the case stops on a wrong cell first and then slips onto the real one.
    // Fixed, not a setting: a value saved while it was one is ignored.
    spice: CASE_SPICE_PERCENT,
  };
}

function normalizeWheel(input) {
  const src = input && typeof input === "object" ? input : {};
  return {
    mode: src.mode === "elimination" ? "elimination" : "plain",
    durationSec: Math.round(clampNumber(src.durationSec, 3, 300, 20)),
    // Chance (%) that a spin ends with a jerk over a sector edge (public/js/auction-wheel.js). The
    // winner is picked before the spin, so this is the show, not the odds.
    surprise: Math.round(clampNumber(src.surprise, 0, 100, 30)),
  };
}

// Which kinds of card a lot's name is looked up as (lib/auctionLotLookup.js): the "games" mode and
// the "films" mode, each a switch of its own. A channel saved when this was one switch reads its
// old value into both.
function normalizeLookup(input) {
  if (input === undefined || input === null || typeof input !== "object") {
    const on = bool(input, true);
    return { games: on, films: on };
  }
  return { games: bool(input.games, true), films: bool(input.films, true) };
}

function normalizeSettings(input) {
  const src = input && typeof input === "object" ? input : {};
  return {
    currency: CURRENCIES.includes(src.currency) ? src.currency : "RUB",
    luck: normalizeLuck(src.luck),
    timer: normalizeTimer(src.timer),
    wheel: normalizeWheel(src.wheel),
    lookup: normalizeLookup(src.lookup),
    // The formatted rules (lib/auctionRules.js); a plain string from before formatting still reads.
    rules: AuctionRules.normalize(src.rules || ""),
    // What happens to a donation as it arrives (lib/auctionState.js, addDonation).
    autoAdd: AUTO_ADD.includes(src.autoAdd) ? src.autoAdd : "off",
  };
}

// The rules editor posts its document as JSON in a hidden field; anything unreadable keeps the old.
function readRules(raw, current) {
  if (typeof raw !== "string" || !raw) return current;
  try {
    return AuctionRules.normalize(JSON.parse(raw));
  } catch (_) {
    return current;
  }
}

// The settings form's flat fields -> the nested shape. Odds come as two parallel lists.
function fromForm(body, current) {
  const b = body || {};
  const list = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
  const ms = list(b.oddsM);
  const ws = list(b.oddsW);
  const odds = ms.map((m, i) => ({ m: Number(m), w: Number(String(ws[i] ?? "").replace(",", ".")) }));
  const cur = normalizeSettings(current);
  return normalizeSettings({
    currency: b.currency,
    lookup: { games: bool(b.lookupGames, false), films: bool(b.lookupFilms, false) },
    rules: readRules(b.rulesDoc, cur.rules),
    autoAdd: cur.autoAdd,
    luck: {
      enabled: bool(b.luckEnabled, false),
      keywords: b.keywords,
      minAmount: b.minAmount,
      odds: odds.length ? odds : cur.luck.odds,
      // One checkbox per animation, named anim + Key: animCase, animPinball, animPlinko...
      animations: Object.fromEntries(Luck.ANIMATION_KEYS.map((k) => [k, bool(b[animField(k)], false)])),
      donorChoice: bool(b.donorChoice, false),
    },
    timer: {
      startMin: b.startMin,
      maxMin: b.maxMin,
      rules: {
        donation: { sec: b.ruleDonationSec, ifLeftMin: b.ruleDonationMin },
        leader: { sec: b.ruleLeaderSec, ifLeftMin: b.ruleLeaderMin },
        lot: { sec: b.ruleLotSec, ifLeftMin: b.ruleLotMin },
      },
    },
    wheel: { mode: b.wheelMode, durationSec: b.wheelDuration, surprise: b.wheelSurprise },
  });
}

module.exports = { normalizeSettings, fromForm, animField, CURRENCIES };
