// Online chess as a realtime/quickMatchManager.js engine: the rules come from
// public/js/games/engines/chessEngine.js (the same file the page and the computer opponent use),
// this module adds what only an online game has - the clock, draw offers, resignation reasons
// and aborting a game nobody started.
//
// Seat 0 plays white. quickMatchManager.js seats the pair at random, so that is also who gets
// white.
//
// The clock is Fischer: the game's initialMs each plus its incrementMs after every move (the
// control in force when the game was created, see createInitialState). It does not run for
// either side's first move; instead each first move has FIRST_MOVE_MS, and a game in which one
// of them never comes is aborted - no result, no rating change. Somebody who accepted the match
// and walked away should not hand the other player rating points, nor take theirs.
//
// Time is charged when a move arrives (`now - turnStartedAt`), and the manager's deadline timer
// is armed for exactly the remaining time of the side to move, so a flag falls even when nobody
// sends anything. A flag fall loses only if the opponent could still mate with what they have -
// otherwise it is a draw, as over the board.
//
// `now` is a parameter everywhere so the tests can drive the clock; the manager passes nothing and
// gets Date.now().
"use strict";

const Chess = require("../public/js/games/engines/chessEngine");

const { DEFAULT_TIME_CONTROL, normalizeTimeControl } = require("./chessTimeControl");

// The default control; the one in force is an admin setting (lib/chessTimeControl.js), and each
// game carries its own copy in its state from the moment it is created.
const TIME_MS = DEFAULT_TIME_CONTROL.initialMs;
const INCREMENT_MS = DEFAULT_TIME_CONTROL.incrementMs;
const FIRST_MOVE_MS = 30 * 1000;
// A guard against a game that never ends, far beyond any real one: the fifty-move rule and the
// repetition rule end every normal game long before this.
const MAX_PLIES = 1500;

// timeControl: { initialMs, incrementMs } in force when the game is created; kept in the state,
// so a later change of the setting leaves this game alone.
function createInitialState(timeControl) {
  const tc = normalizeTimeControl(timeControl);
  return {
    pos: new Chess.Position(),
    moves: [],
    sans: [],
    // Per ply, for the game record (db/chessGamesRepo.js) and the anti-cheat review: how long the
    // mover thought (null for the very first move, which has no start to count from) and what was
    // left on their clock after the move, increment included (null for the two unclocked first moves).
    thinkMs: [],
    clockAfter: [],
    initialMs: tc.initialMs,
    incrementMs: tc.incrementMs,
    remaining: [tc.initialMs, tc.initialMs],
    turnStartedAt: null,
    // null while the game goes on, else { winnerSeat: 0|1|null, reason, aborted? }.
    result: null,
    // The seat whose draw offer is on the table, or null. An offer stands until the other side
    // accepts it, declines it, or makes a move - the last counts as declining.
    drawOffer: null,
    // The ply at which each seat last offered a draw: one offer per move, so it cannot be spammed.
    lastOfferPly: [-1, -1],
  };
}

function seatToMove(state) {
  return state.pos.side; // WHITE = 0 = seat 0
}

function clockRunning(state) {
  return !state.result && state.moves.length >= 2;
}

// Remaining time of the side to move, as of `now`.
function liveRemaining(state, seat, now) {
  if (clockRunning(state) && seat === seatToMove(state) && state.turnStartedAt != null) {
    return Math.max(0, state.remaining[seat] - (now - state.turnStartedAt));
  }
  return state.remaining[seat];
}

function flag(state, seat) {
  state.remaining[seat] = 0;
  const opponent = seat ^ 1;
  state.result = state.pos.canMate(opponent)
    ? { winnerSeat: opponent, reason: "time" }
    : { winnerSeat: null, reason: "timeDraw" };
}

function applyChessMove(state, seat, uci, now) {
  if (seat !== seatToMove(state)) return { ok: false, error: "not-your-turn" };
  const m = state.pos.findUci(uci);
  if (!m) return { ok: false, error: "illegal-move" };
  const ply = state.moves.length;
  const thought = state.turnStartedAt != null ? Math.max(0, now - state.turnStartedAt) : null;
  if (ply >= 2) {
    state.remaining[seat] -= Math.max(0, now - state.turnStartedAt);
    if (state.remaining[seat] <= 0) {
      // The move came after the flag fell. The state did change (the game is over), so this is
      // not an error: the manager broadcasts it and ends the game.
      flag(state, seat);
      return { ok: true };
    }
    state.remaining[seat] += state.incrementMs != null ? state.incrementMs : INCREMENT_MS;
  }
  const san = state.pos.san(m);
  state.pos.makeMove(m);
  state.moves.push(uci);
  state.sans.push(san);
  state.thinkMs.push(thought);
  state.clockAfter.push(ply >= 2 ? state.remaining[seat] : null);
  state.turnStartedAt = now;
  if (state.drawOffer != null && state.drawOffer !== seat) state.drawOffer = null;

  const status = state.pos.status();
  if (status) {
    state.result = {
      winnerSeat: status.winner == null ? null : status.winner,
      reason: status.result,
    };
  } else if (state.moves.length >= MAX_PLIES) {
    state.result = { winnerSeat: null, reason: "maxLength" };
  }
  return { ok: true };
}

// move: { uci: "e2e4" } | { action: "offerDraw" } | { action: "declineDraw" }
function applyMove(state, seat, move, now = Date.now()) {
  if (state.result) return { ok: false, error: "game-over" };
  if (!move || typeof move !== "object") return { ok: false, error: "bad-move" };
  if (move.action === "offerDraw") {
    if (state.moves.length < 2) return { ok: false, error: "too-early" };
    if (state.drawOffer === (seat ^ 1)) {
      state.result = { winnerSeat: null, reason: "agreement" };
      return { ok: true };
    }
    if (state.drawOffer === seat) return { ok: false, error: "already-offered" };
    if (state.lastOfferPly[seat] === state.moves.length) return { ok: false, error: "offer-limit" };
    state.drawOffer = seat;
    state.lastOfferPly[seat] = state.moves.length;
    return { ok: true };
  }
  if (move.action === "declineDraw") {
    if (state.drawOffer !== (seat ^ 1)) return { ok: false, error: "no-offer" };
    state.drawOffer = null;
    return { ok: true };
  }
  if (typeof move.uci !== "string") return { ok: false, error: "bad-move" };
  return applyChessMove(state, seat, move.uci, now);
}

function checkGameOver(state) {
  const r = state.result;
  if (!r) return null;
  if (r.aborted) return { draw: true, aborted: true, reason: r.reason };
  if (r.winnerSeat == null) return { draw: true, reason: r.reason };
  return { winnerSeat: r.winnerSeat, reason: r.reason };
}

// --- Deadline hooks (see quickMatchManager.js's refreshDeadline) ------------------------------
// The tag changes with every ply, so the manager re-arms its timer after each move; within one
// ply (a draw offer, say) the running timer is kept.
function deadlineTagFor(state) {
  return state.result ? null : "ply" + state.moves.length;
}

function deadlineMsForTag(tag, state) {
  if (!state || state.moves.length < 2) return FIRST_MOVE_MS;
  return Math.max(0, state.remaining[seatToMove(state)]);
}

function onDeadline(state, now = Date.now()) {
  if (state.result) return {};
  if (state.moves.length < 2) {
    state.result = { winnerSeat: null, reason: "abort", aborted: true };
    return {};
  }
  const seat = seatToMove(state);
  state.remaining[seat] -= Math.max(0, now - state.turnStartedAt);
  state.turnStartedAt = now;
  // A timer can fire a millisecond or two before it is due; anything under that is a flag.
  if (state.remaining[seat] <= 5) flag(state, seat);
  return {};
}

// Nothing in chess is hidden, so every seat and every spectator gets the same picture. Times are
// sent as "milliseconds left as of this message" plus the server's clock, so a page counts down
// from when it received them and never needs its own clock to agree with ours.
function serializeForSeat(state, _seat, now = Date.now()) {
  const pos = state.pos;
  return {
    fen: pos.fen(),
    moves: state.moves.slice(),
    sans: state.sans.slice(),
    turn: pos.side === Chess.WHITE ? "w" : "b",
    check: pos.inCheck(),
    clock: {
      remaining: [liveRemaining(state, 0, now), liveRemaining(state, 1, now)],
      running: clockRunning(state) ? seatToMove(state) : null,
      firstMove: !state.result && state.moves.length < 2,
      initialMs: state.initialMs != null ? state.initialMs : TIME_MS,
      incrementMs: state.incrementMs != null ? state.incrementMs : INCREMENT_MS,
    },
    serverNow: now,
    drawOffer: state.drawOffer,
    result: state.result,
  };
}

module.exports = {
  TIME_MS,
  INCREMENT_MS,
  FIRST_MOVE_MS,
  MAX_PLIES,
  createInitialState,
  applyMove,
  checkGameOver,
  deadlineTagFor,
  deadlineMsForTag,
  onDeadline,
  serializeForSeat,
};
