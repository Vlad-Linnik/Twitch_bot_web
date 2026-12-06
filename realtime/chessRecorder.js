// The recorder quickMatchManager.js calls for online chess (config.recorder): writes each game to
// ChessGames and its chat to ChessGameChats (db/chessGamesRepo.js). It also keeps the chess
// manager reachable by id, so a route can ask about a game that is still on
// (liveStateByRecordId) - the routes and the sockets live in different modules and this is the
// one place they meet.
//
// Every write is fire-and-forget with its own catch: a database hiccup costs a history row, never
// a move.
"use strict";

const chessGamesRepo = require("../db/chessGamesRepo");

let manager = null;

function playersOf(room) {
  return room.players.map((p) => ({
    seat: p.seat,
    userId: String(p.userId),
    login: p.meta.login || null,
    displayName: p.meta.displayName || p.meta.login || "",
  }));
}

function timeControlOf(state) {
  return { initialMs: state.initialMs, incrementMs: state.incrementMs };
}

function logError(what) {
  return (err) => console.error(`[chessRecorder] ${what} failed:`, err.message);
}

const recorder = {
  begin(room) {
    const id = chessGamesRepo.newGameId();
    room.recordOid = id;
    chessGamesRepo
      .recordStart(id, {
        roomId: room.id,
        rated: room.rated,
        fromInvite: room.fromInvite,
        timeControl: timeControlOf(room.state),
        startedAt: room.startedAt,
        players: playersOf(room),
      })
      .catch(logError("recordStart"));
    return String(id);
  },
  chat(room, line) {
    if (!room.recordOid) return;
    chessGamesRepo.recordChatLine(room.recordOid, line).catch(logError("recordChatLine"));
  },
  finish(room, info) {
    if (!room.recordOid) return;
    const st = room.state;
    chessGamesRepo
      .recordFinish(room.recordOid, {
        roomId: room.id,
        rated: room.rated,
        fromInvite: room.fromInvite,
        timeControl: timeControlOf(st),
        startedAt: room.startedAt,
        players: playersOf(room),
        moves: st.moves.slice(),
        sans: st.sans.slice(),
        thinkMs: (st.thinkMs || []).slice(),
        clockAfter: (st.clockAfter || []).slice(),
        result: { winnerSeat: info.winnerSeat, draw: info.draw, reason: info.reason },
        aborted: info.aborted,
        ratingsBefore: room.rated ? info.ratingsBefore : null,
        ratingDeltas: info.ratingDeltas,
      })
      .catch(logError("recordFinish"));
  },
};

function setManager(m) {
  manager = m;
  return m;
}

// The moves of a game still on, or null.
function liveMoves(gameId) {
  const st = manager && manager.liveStateByRecordId ? manager.liveStateByRecordId(gameId) : null;
  return st ? st.moves.slice() : null;
}

module.exports = { recorder, setManager, liveMoves };
