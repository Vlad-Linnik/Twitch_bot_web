// Who plays whom in a quick-match queue (realtime/quickMatchManager.js): close ratings first,
// and nobody waits long for a perfect opponent.
//
// Each player accepts a rating gap that widens with their wait: BASE_GAP at once, STEP_GAP more
// every STEP_MS, anyone at all from ANYONE_AFTER_MS. A pair forms when the gap between two
// players fits the window of the one who has waited longer - the newcomer is matched to someone
// who has been patient, rather than both waiting for the newcomer's window to catch up. The
// longest-waiting player picks first and takes the closest rating in reach (ties: who came
// first), so a fresh arrival near someone's rating does not jump the queue past them.
//
// Pure: the caller passes the moment; ratings are plain numbers (a player with none counts as
// the hidden starting rating, which the caller supplies).

const BASE_GAP = 100;
const STEP_GAP = 50;
const STEP_MS = 3 * 1000;
const ANYONE_AFTER_MS = 30 * 1000;

function gapAllowed(waitedMs) {
  if (waitedMs >= ANYONE_AFTER_MS) return Infinity;
  return BASE_GAP + STEP_GAP * Math.floor(Math.max(0, waitedMs) / STEP_MS);
}

// entries: [{ rating: number, queuedAt: ms }] in any order. Returns [[i, j], ...] - indices into
// `entries`, the player picking first. Every entry is in at most one pair.
function pickPairs(entries, now) {
  const order = entries.map((_, i) => i).sort((a, b) => entries[a].queuedAt - entries[b].queuedAt || a - b);
  const taken = new Set();
  const pairs = [];
  for (const i of order) {
    if (taken.has(i)) continue;
    let best = -1;
    let bestGap = Infinity;
    for (const j of order) {
      if (j === i || taken.has(j)) continue;
      const gap = Math.abs(entries[i].rating - entries[j].rating);
      const longer = Math.min(entries[i].queuedAt, entries[j].queuedAt);
      if (gap > gapAllowed(now - longer)) continue;
      if (gap < bestGap) {
        best = j;
        bestGap = gap;
      }
    }
    if (best < 0) continue;
    taken.add(i);
    taken.add(best);
    pairs.push([i, best]);
  }
  return pairs;
}

module.exports = { pickPairs, gapAllowed, BASE_GAP, STEP_GAP, STEP_MS, ANYONE_AFTER_MS };
