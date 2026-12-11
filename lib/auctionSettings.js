// The auction's settings, as the settings page posts them and as AuctionSettings stores them: one
// normalizer for both directions, so a value that could not have been saved cannot be read back
// either. Platform keys are not here - they are written by their own forms (routes/auction.js) and
// stored encrypted (db/auctionRepo.js).
const Luck = require("./auctionLuck");
const { normalizeTimer } = require("./auctionState");

// The currencies a streamer may run the auction in; any donation currency the rates table knows is
// converted into one of these.
const CURRENCIES = ["RUB", "UAH", "USD", "EUR", "KZT", "BYN"];
const RULES_MAX = 2000;

function clampNumber(value, min, max, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const n = Number(String(value).replace(",", "."));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

const bool = (v, fallback) => (v === undefined ? fallback : v === true || v === "on" || v === "1" || v === "true");

function normalizeLuck(input) {
  const src = input && typeof input === "object" ? input : {};
  const animations = {};
  for (const key of Luck.ANIMATION_KEYS) {
    animations[key] = bool(src.animations && src.animations[key], true);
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
    spice: Math.round(clampNumber(src.spice, 0, 100, 20)),
  };
}

function normalizeWheel(input) {
  const src = input && typeof input === "object" ? input : {};
  return {
    mode: src.mode === "elimination" ? "elimination" : "plain",
    durationSec: Math.round(clampNumber(src.durationSec, 3, 300, 20)),
  };
}

function normalizeSettings(input) {
  const src = input && typeof input === "object" ? input : {};
  return {
    currency: CURRENCIES.includes(src.currency) ? src.currency : "RUB",
    luck: normalizeLuck(src.luck),
    timer: normalizeTimer(src.timer),
    wheel: normalizeWheel(src.wheel),
    lookup: bool(src.lookup, true),
    rules: typeof src.rules === "string" ? src.rules.replace(/\r\n?/g, "\n").slice(0, RULES_MAX) : "",
  };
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
    lookup: bool(b.lookup, false),
    rules: b.rules ?? cur.rules,
    luck: {
      enabled: bool(b.luckEnabled, false),
      keywords: b.keywords,
      minAmount: b.minAmount,
      odds: odds.length ? odds : cur.luck.odds,
      animations: { case: bool(b.animCase, false), pinball: bool(b.animPinball, false) },
      donorChoice: bool(b.donorChoice, false),
      spice: b.spice,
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
    wheel: { mode: b.wheelMode, durationSec: b.wheelDuration },
  });
}

module.exports = { normalizeSettings, fromForm, CURRENCIES };
