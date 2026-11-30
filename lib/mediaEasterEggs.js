"use strict";

// Easter eggs on media cards: a card whose title matches an egg shows the egg's icon wherever its
// ratings would show stars (views/partials/rateIcon.ejs draws it). The eggs are the site admin's
// (/admin/media/eggs, db/mediaEasterEggsRepo.js); this module is the pure part - the matching rule
// and the shape of a stored egg.
//
// An egg is { id, match, icon, note }. `match` is the words a title must contain, in any order and
// anywhere in it, so "последний богатырь колобок" catches «Последний богатырь. Колобок» and its
// original title alike, and leaves the other films of the series alone. Matched by title rather
// than by a source id, so a card filled by hand counts the same as one filled from TMDB.
// `icon` is "spider" (the built-in drawing) or the URL of an uploaded picture.

const BUILTIN_ICONS = ["spider"];
const UPLOAD_ICON_RE = /^\/uploads\/media\/eggs\/[a-f0-9]{32}\.webp$/;
const MATCH_MAX = 120;
const NOTE_MAX = 200;
const MAX_WORDS = 8;

const fold = (s) => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// The words of a match phrase, folded the way titles are: "Последний богатырь. Колобок" ->
// ["последний", "богатырь", "колобок"]. Empty when there is nothing to match on.
function matchWords(match) {
  const words = fold(match).split(" ").filter(Boolean);
  return [...new Set(words)].slice(0, MAX_WORDS);
}

function isValidIcon(icon) {
  return BUILTIN_ICONS.includes(icon) || (typeof icon === "string" && UPLOAD_ICON_RE.test(icon));
}

// A stored or submitted egg -> its clean shape, or null when it cannot match anything.
function normalizeEgg(raw) {
  if (!raw || typeof raw !== "object") return null;
  const match = typeof raw.match === "string" ? raw.match.replace(/\s+/g, " ").trim().slice(0, MATCH_MAX) : "";
  if (matchWords(match).length === 0) return null;
  if (!isValidIcon(raw.icon)) return null;
  const note = typeof raw.note === "string" ? raw.note.replace(/\s+/g, " ").trim().slice(0, NOTE_MAX) : "";
  return { match, icon: raw.icon, note };
}

// Whether a title (folded) holds every word of the phrase as a whole word.
function titleMatches(title, words) {
  const padded = ` ${fold(title)} `;
  return words.every((w) => padded.includes(` ${w} `));
}

// The icon a card's ratings are drawn with: an egg's icon, or "star". With several matching eggs
// the one with more words wins (the more specific phrase), then the first in the list.
function rateIconOf(eggs, item) {
  if (!item || !Array.isArray(eggs) || eggs.length === 0) return "star";
  let best = null;
  let bestWords = 0;
  for (const egg of eggs) {
    const words = matchWords(egg && egg.match);
    if (!words.length || words.length <= bestWords || !isValidIcon(egg.icon)) continue;
    if (titleMatches(item.title, words) || titleMatches(item.originalTitle, words)) {
      best = egg;
      bestWords = words.length;
    }
  }
  return best ? best.icon : "star";
}

module.exports = { rateIconOf, normalizeEgg, matchWords, isValidIcon, BUILTIN_ICONS, MATCH_MAX, NOTE_MAX };
