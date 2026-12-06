// A stored online chess game (db/chessGamesRepo.js) as files an admin downloads: PGN for any
// chess program, and a JSON bundle for the local cheat analyser (ChessCheatAnalyzer/ at the
// project root, which reads this exact shape - FORMAT/VERSION are its contract, bump VERSION on
// any change it would have to know about).
//
// The bundle carries what PGN cannot say cleanly: the think time of every move in milliseconds
// (thinkMs, null where unknown) and the clock after it (clockAfter), the ratings before the game,
// and which of the players the report was about (`suspect`), so the analyser knows whose moves
// to judge.
"use strict";

const FORMAT = "chesswizard-games";
const VERSION = 1;

function pad2(n) {
  return String(n).padStart(2, "0");
}

// PGN's %clk / %emt: h:mm:ss, with tenths for %emt.
function clk(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return Math.floor(s / 3600) + ":" + pad2(Math.floor((s % 3600) / 60)) + ":" + pad2(s % 60);
}
function emt(ms) {
  const t = Math.max(0, Math.round(ms / 100));
  const s = Math.floor(t / 10);
  return Math.floor(s / 3600) + ":" + pad2(Math.floor((s % 3600) / 60)) + ":" + pad2(s % 60) + "." + (t % 10);
}

function pgnDate(d) {
  const x = new Date(d);
  return x.getUTCFullYear() + "." + pad2(x.getUTCMonth() + 1) + "." + pad2(x.getUTCDate());
}

// A tag value: PGN escapes backslash and quote.
function tag(name, value) {
  return "[" + name + ' "' + String(value == null ? "?" : value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"]';
}

function resultToken(game) {
  const r = game.result || {};
  if (game.status === "aborted") return "*";
  if (r.winnerSeat === 0) return "1-0";
  if (r.winnerSeat === 1) return "0-1";
  if (r.draw) return "1/2-1/2";
  return "*";
}

const TERMINATION = {
  checkmate: "Normal",
  resign: "Normal",
  agreement: "Normal",
  stalemate: "Normal",
  insufficient: "Normal",
  fifty: "Normal",
  threefold: "Normal",
  time: "Time forfeit",
  timeDraw: "Time forfeit",
  disconnect: "Abandoned",
  abort: "Abandoned",
  maxLength: "Rules infraction",
};

function playerName(p) {
  return (p && (p.login || p.displayName)) || "?";
}

function toPgn(game) {
  const players = game.players || [];
  const white = players.find((p) => p.seat === 0) || players[0];
  const black = players.find((p) => p.seat === 1) || players[1];
  const tc = game.timeControl || {};
  const result = resultToken(game);
  const lines = [
    tag("Event", game.rated ? "Rated online game" : "Casual online game"),
    tag("Site", "ChatWizardBot"),
    tag("Date", game.startedAt ? pgnDate(game.startedAt) : "????.??.??"),
    tag("Round", "-"),
    tag("White", playerName(white)),
    tag("Black", playerName(black)),
    tag("Result", result),
  ];
  if (white && typeof white.ratingBefore === "number") lines.push(tag("WhiteElo", white.ratingBefore));
  if (black && typeof black.ratingBefore === "number") lines.push(tag("BlackElo", black.ratingBefore));
  if (tc.initialMs != null) lines.push(tag("TimeControl", Math.round(tc.initialMs / 1000) + "+" + Math.round((tc.incrementMs || 0) / 1000)));
  const reason = game.result && game.result.reason;
  if (reason) lines.push(tag("Termination", TERMINATION[reason] || reason));
  lines.push(tag("GameId", String(game._id)));

  const sans = game.sans || [];
  const tokens = [];
  for (let i = 0; i < sans.length; i++) {
    if (i % 2 === 0) tokens.push(i / 2 + 1 + ".");
    tokens.push(sans[i]);
    const notes = [];
    const c = game.clockAfter && game.clockAfter[i];
    const t = game.thinkMs && game.thinkMs[i];
    if (typeof c === "number") notes.push("[%clk " + clk(c) + "]");
    if (typeof t === "number") notes.push("[%emt " + emt(t) + "]");
    if (notes.length) tokens.push("{ " + notes.join(" ") + " }");
  }
  tokens.push(result);
  // Movetext wrapped at 80 columns, as the standard asks.
  const body = [];
  let line = "";
  for (const tk of tokens) {
    if (line && line.length + 1 + tk.length > 80) {
      body.push(line);
      line = tk;
    } else line = line ? line + " " + tk : tk;
  }
  if (line) body.push(line);
  return lines.join("\n") + "\n\n" + body.join("\n") + "\n";
}

function side(p) {
  if (!p) return null;
  return {
    userId: p.userId,
    login: p.login || null,
    displayName: p.displayName || null,
    ratingBefore: typeof p.ratingBefore === "number" ? p.ratingBefore : null,
    ratingDelta: typeof p.ratingDelta === "number" ? p.ratingDelta : null,
  };
}

function gameForExport(game) {
  const players = game.players || [];
  const r = game.result || {};
  return {
    id: String(game._id),
    startedAt: game.startedAt || null,
    endedAt: game.endedAt || null,
    rated: !!game.rated,
    timeControl: game.timeControl || null,
    white: side(players.find((p) => p.seat === 0)),
    black: side(players.find((p) => p.seat === 1)),
    result: {
      winner: r.winnerSeat === 0 ? "white" : r.winnerSeat === 1 ? "black" : null,
      draw: !!r.draw,
      reason: r.reason || null,
    },
    moves: game.moves || [],
    sans: game.sans || [],
    thinkMs: game.thinkMs || [],
    clockAfter: game.clockAfter || [],
    pgn: toPgn(game),
  };
}

// games: ChessGames documents, newest first; suspect: { userId, login, displayName } | null;
// reports: GameReports documents about these games (only id/kind/date/comment are exported).
function exportBundle({ games, suspect = null, reports = [], reportedGameIds = [] }) {
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    suspect: suspect ? { userId: String(suspect.userId), login: suspect.login || null, displayName: suspect.displayName || null } : null,
    reportedGameIds: reportedGameIds.map(String),
    reports: reports.map((r) => ({
      id: String(r._id),
      gameId: String(r.gameId),
      kind: r.kind,
      createdAt: r.createdAt,
      comment: r.comment || "",
    })),
    games: games.map(gameForExport),
  };
}

function safeFileName(s) {
  return String(s || "game").replace(/[^\w.-]+/g, "_").slice(0, 60);
}

module.exports = { FORMAT, VERSION, toPgn, gameForExport, exportBundle, safeFileName, clk, emt };
