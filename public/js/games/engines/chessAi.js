// The computer opponent for /games/chess: an alpha-beta search over chessEngine.js's Position.
//
// It runs in the visitor's browser, inside public/js/games/chess-ai-worker.js, so a game against
// the computer costs the server nothing and the page stays responsive while it thinks. The file is
// written to load under Node as well, which is how tests/chessAi.test.js checks that it finds
// mates and that its levels are in order.
//
// Strength is set by LEVELS below, one row per level (1..10), and comes from three knobs:
//  - depth and time: how far it looks;
//  - noise: centipawns of random error added to each root move's score, so a weak level misjudges
//    positions rather than playing perfectly and then throwing a piece at random;
//  - blunder: the chance of simply playing a random legal move, which is what makes the first
//    levels beatable by somebody who has just learnt the rules.
// Levels with noise score every root move with a full window (exact scores are what the noise is
// added to); the noise-free top levels run an ordinary iterative-deepening search. Even the top
// levels add a little noise during the opening, or every game against them would be the same game.
(function (root, factory) {
  const api = factory(root.ChessEngine || (typeof require === "function" ? require("./chessEngine") : null));
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ChessAi = api;
})(typeof self !== "undefined" ? self : this, function (Chess) {
  "use strict";

  const LEVELS = [
    null,
    { depth: 1, quiesce: false, noise: 250, blunder: 0.3, timeMs: 300 },
    { depth: 1, quiesce: true, noise: 160, blunder: 0.18, timeMs: 300 },
    { depth: 2, quiesce: true, noise: 110, blunder: 0.1, timeMs: 400 },
    { depth: 2, quiesce: true, noise: 70, blunder: 0.05, timeMs: 500 },
    { depth: 3, quiesce: true, noise: 45, blunder: 0.02, timeMs: 700 },
    { depth: 3, quiesce: true, noise: 25, blunder: 0, timeMs: 900 },
    { depth: 4, quiesce: true, noise: 12, blunder: 0, timeMs: 1200 },
    { depth: 5, quiesce: true, noise: 0, blunder: 0, timeMs: 1500 },
    { depth: 7, quiesce: true, noise: 0, blunder: 0, timeMs: 2500 },
    { depth: 64, quiesce: true, noise: 0, blunder: 0, timeMs: 4000 },
  ];
  const MAX_LEVEL = LEVELS.length - 1;
  // Plies of the game during which the noise-free levels still vary their choice a little.
  const OPENING_PLIES = 10;
  const OPENING_NOISE = 15;
  const OPENING_DEPTH = 4;

  const { WHITE, PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING, FLAG_CAPTURE, FLAG_PROMO } = Chess;
  const { moveFrom, moveTo, moveFlags, movePromo, pieceType, pieceColor } = Chess;

  const VALUE = [0, 100, 320, 330, 500, 900, 0];
  const MATE = 100000;
  const MATE_BOUND = MATE - 1000;
  const INF = 1000000;

  // Piece-square tables, white's view, a8 first (the usual way they are printed). The well-known
  // "simplified evaluation" set: plain, cheap, and enough to give the search a sense of
  // development, centre and king safety.
  /* eslint-disable */
  const PST = [];
  PST[PAWN] = [
      0,  0,  0,  0,  0,  0,  0,  0,
     50, 50, 50, 50, 50, 50, 50, 50,
     10, 10, 20, 30, 30, 20, 10, 10,
      5,  5, 10, 25, 25, 10,  5,  5,
      0,  0,  0, 20, 20,  0,  0,  0,
      5, -5,-10,  0,  0,-10, -5,  5,
      5, 10, 10,-20,-20, 10, 10,  5,
      0,  0,  0,  0,  0,  0,  0,  0];
  PST[KNIGHT] = [
    -50,-40,-30,-30,-30,-30,-40,-50,
    -40,-20,  0,  0,  0,  0,-20,-40,
    -30,  0, 10, 15, 15, 10,  0,-30,
    -30,  5, 15, 20, 20, 15,  5,-30,
    -30,  0, 15, 20, 20, 15,  0,-30,
    -30,  5, 10, 15, 15, 10,  5,-30,
    -40,-20,  0,  5,  5,  0,-20,-40,
    -50,-40,-30,-30,-30,-30,-40,-50];
  PST[BISHOP] = [
    -20,-10,-10,-10,-10,-10,-10,-20,
    -10,  0,  0,  0,  0,  0,  0,-10,
    -10,  0,  5, 10, 10,  5,  0,-10,
    -10,  5,  5, 10, 10,  5,  5,-10,
    -10,  0, 10, 10, 10, 10,  0,-10,
    -10, 10, 10, 10, 10, 10, 10,-10,
    -10,  5,  0,  0,  0,  0,  5,-10,
    -20,-10,-10,-10,-10,-10,-10,-20];
  PST[ROOK] = [
      0,  0,  0,  0,  0,  0,  0,  0,
      5, 10, 10, 10, 10, 10, 10,  5,
     -5,  0,  0,  0,  0,  0,  0, -5,
     -5,  0,  0,  0,  0,  0,  0, -5,
     -5,  0,  0,  0,  0,  0,  0, -5,
     -5,  0,  0,  0,  0,  0,  0, -5,
     -5,  0,  0,  0,  0,  0,  0, -5,
      0,  0,  0,  5,  5,  0,  0,  0];
  PST[QUEEN] = [
    -20,-10,-10, -5, -5,-10,-10,-20,
    -10,  0,  0,  0,  0,  0,  0,-10,
    -10,  0,  5,  5,  5,  5,  0,-10,
     -5,  0,  5,  5,  5,  5,  0, -5,
      0,  0,  5,  5,  5,  5,  0, -5,
    -10,  5,  5,  5,  5,  5,  0,-10,
    -10,  0,  5,  0,  0,  0,  0,-10,
    -20,-10,-10, -5, -5,-10,-10,-20];
  const KING_MID = [
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -20,-30,-30,-40,-40,-30,-30,-20,
    -10,-20,-20,-20,-20,-20,-20,-10,
     20, 20,  0,  0,  0,  0, 20, 20,
     20, 30, 10,  0,  0, 10, 30, 20];
  const KING_END = [
    -50,-40,-30,-20,-20,-30,-40,-50,
    -30,-20,-10,  0,  0,-10,-20,-30,
    -30,-10, 20, 30, 30, 20,-10,-30,
    -30,-10, 30, 40, 40, 30,-10,-30,
    -30,-10, 30, 40, 40, 30,-10,-30,
    -30,-10, 20, 30, 30, 20,-10,-30,
    -30,-30,  0,  0,  0,  0,-30,-30,
    -50,-30,-30,-30,-30,-30,-30,-50];
  /* eslint-enable */
  const PASSED_BONUS = [0, 10, 15, 25, 45, 75, 120, 0]; // by ranks advanced
  const PHASE_WEIGHT = [0, 0, 1, 1, 2, 4, 0];

  // Index into a table above for a 0x88 square, from the side of `color`.
  function pstIndex(sq, color) {
    const rank = sq >> 4;
    const file = sq & 7;
    return color === WHITE ? (7 - rank) * 8 + file : rank * 8 + file;
  }

  const pawnFiles = [new Int8Array(8), new Int8Array(8)];
  const pawnMostAdvanced = [new Int8Array(8), new Int8Array(8)]; // per file, rank (from own side)
  const pawnLeastAdvanced = [new Int8Array(8), new Int8Array(8)];

  // Static evaluation in centipawns, from the side to move's point of view.
  function evaluate(pos) {
    const b = pos.board;
    let mg = 0;
    let eg = 0; // only the parts that differ between middlegame and endgame
    let phase = 0;
    const bishops = [0, 0];
    const material = [0, 0];
    for (let c = 0; c < 2; c++) {
      pawnFiles[c].fill(0);
      pawnMostAdvanced[c].fill(-1);
      pawnLeastAdvanced[c].fill(8);
    }
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = b[sq];
      if (!p) continue;
      const t = pieceType(p);
      const c = pieceColor(p);
      const sign = c === WHITE ? 1 : -1;
      const idx = pstIndex(sq, c);
      phase += PHASE_WEIGHT[t];
      if (t === KING) {
        mg += sign * KING_MID[idx];
        eg += sign * KING_END[idx];
        continue;
      }
      material[c] += VALUE[t];
      const v = VALUE[t] + PST[t][idx];
      mg += sign * v;
      eg += sign * v;
      if (t === BISHOP) bishops[c]++;
      else if (t === PAWN) {
        const file = sq & 7;
        const rel = c === WHITE ? sq >> 4 : 7 - (sq >> 4);
        pawnFiles[c][file]++;
        if (rel > pawnMostAdvanced[c][file]) pawnMostAdvanced[c][file] = rel;
        if (rel < pawnLeastAdvanced[c][file]) pawnLeastAdvanced[c][file] = rel;
      }
    }
    let score = 0;
    for (let c = 0; c < 2; c++) {
      const sign = c === WHITE ? 1 : -1;
      const them = c ^ 1;
      if (bishops[c] >= 2) score += sign * 30;
      for (let f = 0; f < 8; f++) {
        const n = pawnFiles[c][f];
        if (!n) continue;
        if (n > 1) score -= sign * 12 * (n - 1);
        const left = f > 0 ? pawnFiles[c][f - 1] : 0;
        const right = f < 7 ? pawnFiles[c][f + 1] : 0;
        if (!left && !right) score -= sign * 12;
        // Passed: no enemy pawn ahead of it on its own or a neighbouring file. An enemy pawn's
        // rank from our side is 7 minus its rank from theirs.
        const rel = pawnMostAdvanced[c][f];
        let passed = true;
        for (let g = Math.max(0, f - 1); g <= Math.min(7, f + 1) && passed; g++) {
          if (pawnFiles[them][g] && 7 - pawnLeastAdvanced[them][g] > rel) passed = false;
        }
        if (passed) {
          mg += sign * (PASSED_BONUS[rel] >> 1);
          eg += sign * PASSED_BONUS[rel];
        }
      }
    }
    // Rooks on open and half-open files.
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = b[sq];
      if (!p || pieceType(p) !== ROOK) continue;
      const c = pieceColor(p);
      const f = sq & 7;
      if (!pawnFiles[c][f]) score += (c === WHITE ? 1 : -1) * (pawnFiles[c ^ 1][f] ? 8 : 16);
    }
    if (phase > 24) phase = 24;
    let total = score + Math.round((mg * phase + eg * (24 - phase)) / 24);

    // Mop-up: with a clear material lead and few pieces left, drive the lone king to the edge
    // and bring our own king close - without it the search cannot see a K+Q or K+R mate that is
    // more moves away than its depth and shuffles forever.
    if (phase <= 8 && Math.abs(material[0] - material[1]) >= 400) {
      const strong = material[0] > material[1] ? 0 : 1;
      const weakKing = pos.kings[strong ^ 1];
      const strongKing = pos.kings[strong];
      const wf = weakKing & 7;
      const wr = weakKing >> 4;
      const centre = Math.max(3 - wf, wf - 4) + Math.max(3 - wr, wr - 4);
      const dist = Math.abs(wf - (strongKing & 7)) + Math.abs(wr - (strongKing >> 4));
      total += (strong === WHITE ? 1 : -1) * (centre * 10 + (14 - dist) * 4);
    }
    return pos.side === WHITE ? total : -total;
  }

  // --- Search -------------------------------------------------------------------------------

  const TT_BITS = 19;
  const TT_SIZE = 1 << TT_BITS;
  const TT_MASK = TT_SIZE - 1;
  const TT_EXACT = 1;
  const TT_LOWER = 2;
  const TT_UPPER = 3;
  let ttLo = null;
  let ttHi;
  let ttScore;
  let ttMove;
  let ttDepth;
  let ttFlag;
  function ensureTable() {
    if (ttLo) return;
    ttLo = new Int32Array(TT_SIZE);
    ttHi = new Int32Array(TT_SIZE);
    ttScore = new Int32Array(TT_SIZE);
    ttMove = new Int32Array(TT_SIZE);
    ttDepth = new Int8Array(TT_SIZE);
    ttFlag = new Int8Array(TT_SIZE);
  }
  function clearTable() {
    ensureTable();
    ttFlag.fill(0);
  }

  function Searcher(pos, deadline, quiesceOn) {
    this.pos = pos;
    this.deadline = deadline;
    this.quiesceOn = quiesceOn;
    this.nodes = 0;
    this.stopped = false;
    this.killers = new Int32Array(256 * 2);
    this.history = new Int32Array(16 * 128);
    this.rootPly = 0;
  }

  const STOP = { stop: true };

  Searcher.prototype.checkTime = function () {
    if ((++this.nodes & 2047) === 0 && Date.now() > this.deadline) {
      this.stopped = true;
      throw STOP;
    }
  };

  // Ordering score: the hash move first, then captures by most valuable victim / least valuable
  // attacker, promotions, killers, then quiet moves by history.
  Searcher.prototype.scoreMoves = function (moves, scores, ttm, ply) {
    const b = this.pos.board;
    const k1 = this.killers[ply * 2];
    const k2 = this.killers[ply * 2 + 1];
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      let s;
      if (m === ttm) s = 10000000;
      else {
        const f = moveFlags(m);
        if (f & FLAG_CAPTURE) {
          const victim = f & Chess.FLAG_EP ? PAWN : pieceType(b[moveTo(m)]);
          s = 1000000 + VALUE[victim] * 10 - pieceType(b[moveFrom(m)]);
        } else if (f & FLAG_PROMO) s = 900000 + movePromo(m);
        else if (m === k1) s = 800000;
        else if (m === k2) s = 790000;
        else s = this.history[b[moveFrom(m)] * 128 + moveTo(m)];
      }
      scores[i] = s;
    }
  };

  function pickNext(moves, scores, from) {
    let best = from;
    for (let j = from + 1; j < moves.length; j++) if (scores[j] > scores[best]) best = j;
    if (best !== from) {
      const m = moves[from];
      moves[from] = moves[best];
      moves[best] = m;
      const s = scores[from];
      scores[from] = scores[best];
      scores[best] = s;
    }
    return moves[from];
  }

  Searcher.prototype.quiesce = function (alpha, beta, ply) {
    this.checkTime();
    const pos = this.pos;
    const standPat = evaluate(pos);
    if (!this.quiesceOn || ply > 60) return standPat;
    if (standPat >= beta) return standPat;
    if (standPat > alpha) alpha = standPat;
    const moves = pos.generatePseudo([], true);
    const scores = new Int32Array(moves.length);
    this.scoreMoves(moves, scores, 0, Math.min(ply, 255));
    for (let i = 0; i < moves.length; i++) {
      const m = pickNext(moves, scores, i);
      // Delta pruning: even winning this piece outright would not lift us to alpha.
      const f = moveFlags(m);
      if (!(f & FLAG_PROMO)) {
        const victim = f & Chess.FLAG_EP ? PAWN : pieceType(pos.board[moveTo(m)]);
        if (standPat + VALUE[victim] + 200 < alpha) continue;
      }
      if (!pos.makeMove(m)) continue;
      let score;
      try {
        score = -this.quiesce(-beta, -alpha, ply + 1);
      } finally {
        pos.unmakeMove();
      }
      if (score >= beta) return score;
      if (score > alpha) alpha = score;
    }
    return alpha;
  };

  function hasNonPawnMaterial(pos) {
    const b = pos.board;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = b[sq];
      if (p && pieceColor(p) === pos.side) {
        const t = pieceType(p);
        if (t !== PAWN && t !== KING) return true;
      }
    }
    return false;
  }

  // Within the search a single earlier occurrence counts as a draw: if a position can repeat
  // once, the side that is worse off can repeat it again.
  function isDrawInSearch(pos) {
    if (pos.halfmove >= 100) return true;
    const last = pos.histLen - 1;
    const stop = Math.max(0, last - pos.halfmove);
    for (let i = last - 2; i >= stop; i -= 2) {
      if (pos.histLo[i] === pos.hashLo && pos.histHi[i] === pos.hashHi) return true;
    }
    return pos.insufficientMaterial();
  }

  Searcher.prototype.search = function (depth, alpha, beta, ply, allowNull) {
    this.checkTime();
    const pos = this.pos;
    if (ply > 0 && isDrawInSearch(pos)) return 0;
    const inCheck = pos.inCheck();
    if (inCheck) depth++;
    if (depth <= 0) return this.quiesce(alpha, beta, ply);
    if (ply >= 120) return evaluate(pos);

    // Mate distance pruning.
    const mateAlpha = Math.max(alpha, -MATE + ply);
    const mateBeta = Math.min(beta, MATE - ply - 1);
    if (mateAlpha >= mateBeta) return mateAlpha;

    const idx = pos.hashLo & TT_MASK;
    let ttm = 0;
    if (ttFlag[idx] && ttLo[idx] === pos.hashLo && ttHi[idx] === pos.hashHi) {
      ttm = ttMove[idx];
      if (ply > 0 && ttDepth[idx] >= depth) {
        let s = ttScore[idx];
        if (s > MATE_BOUND) s -= ply;
        else if (s < -MATE_BOUND) s += ply;
        const flag = ttFlag[idx];
        if (flag === TT_EXACT) return s;
        if (flag === TT_LOWER && s >= beta) return s;
        if (flag === TT_UPPER && s <= alpha) return s;
      }
    }

    const pvNode = beta - alpha > 1;
    if (allowNull && !pvNode && !inCheck && depth >= 3 && hasNonPawnMaterial(pos) && evaluate(pos) >= beta) {
      const r = depth >= 6 ? 3 : 2;
      pos.makeNullMove();
      let s;
      try {
        s = -this.search(depth - 1 - r, -beta, -beta + 1, ply + 1, false);
      } finally {
        pos.unmakeNullMove();
      }
      if (s >= beta && s < MATE_BOUND) return beta;
    }

    const moves = pos.generatePseudo([], false);
    const scores = new Int32Array(moves.length);
    const kply = Math.min(ply, 255);
    this.scoreMoves(moves, scores, ttm, kply);
    const alphaStart = alpha;
    let best = -INF;
    let bestMove = 0;
    let legal = 0;
    for (let i = 0; i < moves.length; i++) {
      const m = pickNext(moves, scores, i);
      if (!pos.makeMove(m)) continue;
      legal++;
      const quiet = !(moveFlags(m) & (FLAG_CAPTURE | FLAG_PROMO));
      let score;
      try {
        if (legal === 1) {
          score = -this.search(depth - 1, -beta, -alpha, ply + 1, true);
        } else {
          // Late move reduction for quiet moves far down the ordering, then a null-window
          // probe, widened only if the move turns out to matter.
          let reduction = 0;
          if (quiet && depth >= 3 && legal > 3 && !inCheck && !pos.inCheck()) reduction = legal > 8 ? 2 : 1;
          score = -this.search(depth - 1 - reduction, -alpha - 1, -alpha, ply + 1, true);
          if (score > alpha && reduction) score = -this.search(depth - 1, -alpha - 1, -alpha, ply + 1, true);
          if (score > alpha && score < beta) score = -this.search(depth - 1, -beta, -alpha, ply + 1, true);
        }
      } finally {
        pos.unmakeMove();
      }
      if (score > best) {
        best = score;
        bestMove = m;
      }
      if (score > alpha) {
        alpha = score;
        if (alpha >= beta) {
          if (quiet) {
            if (this.killers[kply * 2] !== m) {
              this.killers[kply * 2 + 1] = this.killers[kply * 2];
              this.killers[kply * 2] = m;
            }
            const h = pos.board[moveFrom(m)] * 128 + moveTo(m);
            this.history[h] = Math.min(700000, this.history[h] + depth * depth);
          }
          break;
        }
      }
    }
    if (!legal) return inCheck ? -MATE + ply : 0;

    let stored = best;
    if (stored > MATE_BOUND) stored += ply;
    else if (stored < -MATE_BOUND) stored -= ply;
    ttLo[idx] = pos.hashLo;
    ttHi[idx] = pos.hashHi;
    ttScore[idx] = stored;
    ttMove[idx] = bestMove;
    ttDepth[idx] = depth;
    ttFlag[idx] = best >= beta ? TT_LOWER : best <= alphaStart ? TT_UPPER : TT_EXACT;
    return best;
  };

  // Every root move with an exact score at `depth`, for the noisy levels.
  function scoreRootMoves(searcher, moves, depth) {
    const pos = searcher.pos;
    const out = [];
    for (const m of moves) {
      pos.makeMove(m);
      let s;
      try {
        s = -searcher.search(depth - 1, -INF, INF, 1, true);
      } finally {
        pos.unmakeMove();
      }
      out.push({ move: m, score: s });
    }
    return out;
  }

  function rootIterative(searcher, moves, maxDepth) {
    const pos = searcher.pos;
    let bestMove = moves[0];
    let bestScore = 0;
    let depthDone = 0;
    let order = moves.slice();
    for (let depth = 1; depth <= maxDepth; depth++) {
      let alpha = -INF;
      let iterBest = 0;
      const scored = [];
      try {
        for (const m of order) {
          pos.makeMove(m);
          let s;
          try {
            if (!iterBest) s = -searcher.search(depth - 1, -INF, -alpha, 1, true);
            else {
              s = -searcher.search(depth - 1, -alpha - 1, -alpha, 1, true);
              if (s > alpha) s = -searcher.search(depth - 1, -INF, -alpha, 1, true);
            }
          } finally {
            pos.unmakeMove();
          }
          scored.push({ m, s });
          if (!iterBest || s > alpha) {
            alpha = s;
            iterBest = m;
          }
        }
      } catch (e) {
        if (e !== STOP) throw e;
        // An unfinished iteration still improved on the last one if its first (previous best)
        // move was searched and something beat it.
        if (iterBest && iterBest !== bestMove && alpha > bestScore) {
          bestMove = iterBest;
          bestScore = alpha;
        }
        break;
      }
      bestMove = iterBest;
      bestScore = alpha;
      depthDone = depth;
      // Next iteration: best move first, then the rest by this iteration's scores.
      scored.sort((a, b) => b.s - a.s);
      order = scored.map((x) => x.m);
      if (Math.abs(bestScore) > MATE_BOUND) break; // a forced mate was found; looking deeper adds nothing
    }
    return { move: bestMove, score: bestScore, depth: depthDone };
  }

  // Chooses a move for the side to move in `pos` (which it leaves unchanged). Returns
  // { move, uci, score, depth, nodes } or null when there is no legal move.
  //   level  1..10
  //   opts.random  () => [0, 1), for tests
  //   opts.timeMs  overrides the level's time budget
  let lastLevel = 0;
  function think(pos, level, opts) {
    opts = opts || {};
    const rnd = opts.random || Math.random;
    const cfg = LEVELS[Math.max(1, Math.min(MAX_LEVEL, level | 0))];
    const moves = pos.legalMoves();
    if (!moves.length) return null;
    const result = (move, score, depth, nodes) => ({ move, uci: Chess.moveToUci(move), score, depth, nodes });
    if (moves.length === 1) return result(moves[0], 0, 0, 0);
    if (cfg.blunder && rnd() < cfg.blunder) {
      return result(moves[Math.floor(rnd() * moves.length)], 0, 0, 0);
    }
    ensureTable();
    // Table entries carry scores of one level's search (level 1 has no quiescence, say); reusing
    // them at another level would lend it the other's judgement.
    if (level !== lastLevel) {
      clearTable();
      lastLevel = level;
    }
    const timeMs = opts.timeMs || cfg.timeMs;
    const searcher = new Searcher(pos, Date.now() + timeMs, cfg.quiesce);
    const gamePly = pos.histLen - 1;
    let noise = cfg.noise;
    let depth = cfg.depth;
    if (!noise && gamePly < OPENING_PLIES) {
      noise = OPENING_NOISE;
      depth = Math.min(depth, OPENING_DEPTH);
    }
    if (noise) {
      // Exact scores per root move, deepened while time allows, then the noise.
      let scored = null;
      let reached = 0;
      for (let d = 1; d <= depth; d++) {
        try {
          scored = scoreRootMoves(searcher, moves, d);
          reached = d;
        } catch (e) {
          if (e !== STOP) throw e;
          break;
        }
      }
      if (!scored) scored = moves.map((m) => ({ move: m, score: 0 }));
      let best = null;
      for (const x of scored) {
        // A forced mate is never hidden by the noise - a level that sees one plays it, and one
        // that sees itself mated avoids it; misjudging a quiet position is the weakness wanted.
        const mateish = Math.abs(x.score) > MATE_BOUND;
        const noisy = x.score + (mateish ? 0 : Math.round((rnd() * 2 - 1) * noise));
        if (!best || noisy > best.noisy) best = { move: x.move, score: x.score, noisy };
      }
      return result(best.move, best.score, reached, searcher.nodes);
    }
    const r = rootIterative(searcher, moves, depth);
    return result(r.move, r.score, r.depth, searcher.nodes);
  }

  return { LEVELS, MAX_LEVEL, think, evaluate, clearTable, MATE };
});
