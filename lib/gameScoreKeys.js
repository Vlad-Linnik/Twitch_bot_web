// A GameScores `game` value is a LEADERBOARD key, not a game identity, and for one game the two
// differ. "Выше — ниже" keeps a separate board per (mode, channel) - a score on #mistercop's
// emotes says nothing about a score on another channel's words, so they cannot share a ranking -
// which means it writes keys like "higher-lower-emotes-mistercop". Everything that asks "which
// game is this" (the admin panel's per-game figures) must fold those back, or one game reports
// itself as 2xN unnamed games whose player counts never line up with its single session counter.
//
// Kept as a table rather than a regex so the fold is a list of known prefixes: a key that merely
// starts with a game's id is not automatically that game's board, and a new composite key has to
// be added here deliberately.
const COMPOSITE_SCORE_KEYS = [{ prefix: "higher-lower-", gameId: "higher-lower" }];

const HIGHER_LOWER_SCORE_PREFIX = "higher-lower-";

// The inverse of whatever built the key. Any key not in the table is already a game id.
function gameIdFromScoreKey(key) {
  const match = COMPOSITE_SCORE_KEYS.find((entry) => String(key).startsWith(entry.prefix));
  return match ? match.gameId : key;
}

// Games whose boards are kept per channel: the key ends in "-<channelLogin>". A channel's year recap
// may show only its own boards. Keys of these games without a channel suffix ("higher-lower-words")
// are left from the first day of "Выше — ниже", before boards were split by channel; no leaderboard
// reads them, so they belong to no channel at all.
const PER_CHANNEL_BOARD = /^(higher-lower|guess-chatter)(?:-|$)/;
const CHANNEL_BOARD_KEY = /^(?:higher-lower-(?:words|emotes)|guess-chatter)-(.+)$/;

function isBoardOfChannel(key, channelLogin) {
  const k = String(key);
  if (!PER_CHANNEL_BOARD.test(k)) return true;
  const m = CHANNEL_BOARD_KEY.exec(k);
  return Boolean(m && m[1] === String(channelLogin).toLowerCase());
}

module.exports = { COMPOSITE_SCORE_KEYS, HIGHER_LOWER_SCORE_PREFIX, gameIdFromScoreKey, isBoardOfChannel };
