// Who may report what about an online chess game. Pure, so the rules are tested
// (tests/gameReports.test.js) rather than living in the route.
//
// Two kinds of report, both by one player against the other one of the same game - spectators
// watch, they do not judge:
//   chat  - the opponent insulted them in the game chat. Only while the chat still exists
//           (db/chessGamesRepo.js keeps it CHAT_RETENTION_MS), and only if the opponent said
//           anything at all - a report of an empty chat has nothing for an admin to read.
//   cheat - the opponent played with help. Needs moves of theirs to judge, i.e. a game that
//           was actually played (not aborted) with at least MIN_ACCUSED_MOVES of the
//           opponent's moves; possible during the game and for a while after it.
// One report of each kind per reporter per game (a unique index in db/gameReportsRepo.js holds
// that even against a double click).
"use strict";

const KINDS = ["chat", "cheat"];
const COMMENT_MAX = 500;
const CHAT_REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;
const CHEAT_REPORT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_ACCUSED_MOVES = 5;

function cleanComment(raw) {
  if (typeof raw !== "string") return "";
  // Control characters out, runs of whitespace folded: it is shown to an admin as plain text.
  return raw
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, COMMENT_MAX);
}

// Moves made by one seat: seat 0 (white) plays the even plies.
function movesBySeat(game, seat) {
  const n = Array.isArray(game.moves) ? game.moves.length : 0;
  return seat === 0 ? Math.ceil(n / 2) : Math.floor(n / 2);
}

// game: a ChessGames document; chat: its lines ([{ userId }]); now: ms.
// -> { ok: true, reporterSeat, accusedSeat } | { ok: false, error }
function checkReport({ game, reporterId, kind, chat, now = Date.now(), liveMoves = null }) {
  if (!KINDS.includes(kind)) return { ok: false, error: "bad-kind" };
  if (!game) return { ok: false, error: "game-not-found" };
  const ids = (game.playerIds || []).map(String);
  const reporterSeat = ids.indexOf(String(reporterId));
  if (reporterSeat < 0) return { ok: false, error: "not-a-player" };
  const accusedSeat = reporterSeat ^ 1;
  const accusedId = ids[accusedSeat];
  if (!accusedId || accusedId === String(reporterId)) return { ok: false, error: "not-a-player" };
  const endedAt = game.endedAt ? new Date(game.endedAt).getTime() : null;

  if (kind === "chat") {
    if (endedAt != null && now - endedAt > CHAT_REPORT_WINDOW_MS) return { ok: false, error: "too-late" };
    if (!(chat || []).some((l) => String(l.userId) === accusedId)) return { ok: false, error: "nothing-said" };
  } else {
    if (game.status === "aborted") return { ok: false, error: "not-played" };
    if (endedAt != null && now - endedAt > CHEAT_REPORT_WINDOW_MS) return { ok: false, error: "too-late" };
    // A game still on is judged by the moves the server has right now (the stored record only
    // gets them at the end).
    const moves = liveMoves || game.moves || [];
    if (movesBySeat({ moves }, accusedSeat) < MIN_ACCUSED_MOVES) return { ok: false, error: "too-few-moves" };
  }
  return { ok: true, reporterSeat, accusedSeat };
}

module.exports = {
  KINDS,
  COMMENT_MAX,
  CHAT_REPORT_WINDOW_MS,
  CHEAT_REPORT_WINDOW_MS,
  MIN_ACCUSED_MOVES,
  cleanComment,
  movesBySeat,
  checkReport,
};
