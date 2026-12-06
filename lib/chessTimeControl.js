// Online chess time control: what the admin may set on /admin/games, and what a stored value
// reads as. A game takes the control in force when it is created and keeps it to the end
// (lib/chessMatch.js stores it in the game's state), so changing it never touches a game in
// progress.
"use strict";

const DEFAULT_TIME_CONTROL = Object.freeze({ initialMs: 5 * 60 * 1000, incrementMs: 3 * 1000 });

// Whole minutes and whole seconds: what a player reads as "5+3". Bounds keep a typo from making
// a game nobody can finish (a ten-hour clock) or nobody can play (a zero clock).
const MIN_MINUTES = 1;
const MAX_MINUTES = 60;
const MIN_INCREMENT_S = 0;
const MAX_INCREMENT_S = 60;

function wholeIn(value, min, max) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

// Form fields -> { initialMs, incrementMs } or null when either is out of bounds.
function parseTimeControl({ minutes, increment } = {}) {
  const m = wholeIn(minutes, MIN_MINUTES, MAX_MINUTES);
  const s = wholeIn(increment, MIN_INCREMENT_S, MAX_INCREMENT_S);
  if (m == null || s == null) return null;
  return { initialMs: m * 60 * 1000, incrementMs: s * 1000 };
}

// A stored value (or nothing) -> a valid control; anything malformed reads as the default.
function normalizeTimeControl(stored) {
  if (!stored || typeof stored !== "object") return { ...DEFAULT_TIME_CONTROL };
  const parsed = parseTimeControl({ minutes: stored.initialMs / 60000, increment: stored.incrementMs / 1000 });
  return parsed || { ...DEFAULT_TIME_CONTROL };
}

// For the page's texts: { minutes, increment } in the units the player reads.
function timeControlParts(tc) {
  return { minutes: Math.round(tc.initialMs / 60000), increment: Math.round(tc.incrementMs / 1000) };
}

module.exports = {
  DEFAULT_TIME_CONTROL,
  MIN_MINUTES,
  MAX_MINUTES,
  MIN_INCREMENT_S,
  MAX_INCREMENT_S,
  parseTimeControl,
  normalizeTimeControl,
  timeControlParts,
};
