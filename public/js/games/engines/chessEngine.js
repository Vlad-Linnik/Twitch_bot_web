// Chess rules: one file for the server, the page and the computer opponent's worker.
//
// realtime/quickMatchManager.js validates online moves with it (through lib/chessMatch.js), the
// page uses it to show legal targets and to write moves down, and public/js/games/chess-ai-worker.js
// searches with it. One copy means the three can never disagree about what is legal - the same
// reason lib/variableTemplate.js is served to the browser as-is. It assigns module.exports under
// Node and self.ChessEngine in a page or a worker.
//
// The board is 0x88 (128 squares, rank * 16 + file, a1 = 0, h8 = 119): a square is off the board
// exactly when `sq & 0x88` is non-zero, which keeps move generation free of bounds tables. Moves
// are plain integers (from | to << 7 | promotion << 14 | flags << 17), and makeMove/unmakeMove
// work in place on one Position, because the search makes millions of them and an object per move
// would spend its time in the garbage collector.
//
// Draws follow what online play usually does rather than the over-the-board claim procedure:
// threefold repetition and the fifty-move rule end the game by themselves, nobody has to claim.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ChessEngine = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const WHITE = 0;
  const BLACK = 1;
  const PAWN = 1;
  const KNIGHT = 2;
  const BISHOP = 3;
  const ROOK = 4;
  const QUEEN = 5;
  const KING = 6;

  const FLAG_CAPTURE = 1;
  const FLAG_EP = 2;
  const FLAG_CASTLE = 4;
  const FLAG_DOUBLE = 8;
  const FLAG_PROMO = 16;

  const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

  const KNIGHT_STEPS = [33, 31, 18, 14, -33, -31, -18, -14];
  const BISHOP_DIRS = [17, 15, -17, -15];
  const ROOK_DIRS = [16, -16, 1, -1];
  const KING_STEPS = [17, 15, -17, -15, 16, -16, 1, -1];

  const PIECE_CHARS = " pnbrqk";

  function makePiece(color, type) {
    return type | (color << 3);
  }
  function pieceType(p) {
    return p & 7;
  }
  function pieceColor(p) {
    return p >> 3;
  }

  function encodeMove(from, to, promo, flags) {
    return from | (to << 7) | (promo << 14) | (flags << 17);
  }
  function moveFrom(m) {
    return m & 127;
  }
  function moveTo(m) {
    return (m >> 7) & 127;
  }
  function movePromo(m) {
    return (m >> 14) & 7;
  }
  function moveFlags(m) {
    return m >> 17;
  }

  function squareName(sq) {
    return "abcdefgh"[sq & 7] + String((sq >> 4) + 1);
  }
  function parseSquare(name) {
    if (typeof name !== "string" || name.length !== 2) return -1;
    const file = name.charCodeAt(0) - 97;
    const rank = name.charCodeAt(1) - 49;
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return -1;
    return rank * 16 + file;
  }

  function moveToUci(m) {
    const promo = movePromo(m);
    return squareName(moveFrom(m)) + squareName(moveTo(m)) + (promo ? PIECE_CHARS[promo] : "");
  }

  // --- Zobrist keys --------------------------------------------------------
  // 64 bits as two 32-bit halves: JavaScript bitwise operators are 32-bit, and a single 32-bit
  // key collides often enough to matter in a transposition table holding a million positions. A
  // fixed seed keeps the keys identical in every process, so a hash means the same thing on the
  // server and in the browser.
  let seed = 0x9e3779b9;
  function rand32() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed | 0;
  }
  const Z_PIECE_LO = new Int32Array(16 * 128);
  const Z_PIECE_HI = new Int32Array(16 * 128);
  for (let i = 0; i < 16 * 128; i++) {
    Z_PIECE_LO[i] = rand32();
    Z_PIECE_HI[i] = rand32();
  }
  const Z_CASTLE_LO = new Int32Array(16);
  const Z_CASTLE_HI = new Int32Array(16);
  for (let i = 0; i < 16; i++) {
    Z_CASTLE_LO[i] = rand32();
    Z_CASTLE_HI[i] = rand32();
  }
  const Z_EP_LO = new Int32Array(8);
  const Z_EP_HI = new Int32Array(8);
  for (let i = 0; i < 8; i++) {
    Z_EP_LO[i] = rand32();
    Z_EP_HI[i] = rand32();
  }
  const Z_SIDE_LO = rand32();
  const Z_SIDE_HI = rand32();

  // Castling rights: 1 = white short, 2 = white long, 4 = black short, 8 = black long. Moving
  // from or to one of these squares (a king leaving, a rook leaving or being captured) clears
  // the rights the square guards.
  const CASTLE_MASK = new Int8Array(128).fill(15);
  CASTLE_MASK[0] = 15 & ~2; // a1
  CASTLE_MASK[7] = 15 & ~1; // h1
  CASTLE_MASK[4] = 15 & ~3; // e1
  CASTLE_MASK[112] = 15 & ~8; // a8
  CASTLE_MASK[119] = 15 & ~4; // h8
  CASTLE_MASK[116] = 15 & ~12; // e8

  const MAX_PLY = 4096;

  function Position(fen) {
    this.board = new Int8Array(128);
    this.side = WHITE;
    this.castle = 0;
    this.ep = -1;
    this.halfmove = 0;
    this.fullmove = 1;
    this.kings = [-1, -1];
    this.hashLo = 0;
    this.hashHi = 0;
    // Undo stack, as parallel arrays rather than an object per move (see the header).
    this.sp = 0;
    this.uMove = new Int32Array(MAX_PLY);
    this.uCaptured = new Int8Array(MAX_PLY);
    this.uCastle = new Int8Array(MAX_PLY);
    this.uEp = new Int16Array(MAX_PLY);
    this.uHalf = new Int16Array(MAX_PLY);
    this.uLo = new Int32Array(MAX_PLY);
    this.uHi = new Int32Array(MAX_PLY);
    // Hash of every position since the game started (or since the FEN it was set up from), for
    // repetition. histLen counts positions, so it is always sp + 1 plus the plies before the FEN.
    this.histLo = new Int32Array(MAX_PLY + 1);
    this.histHi = new Int32Array(MAX_PLY + 1);
    this.histLen = 0;
    this.load(fen || START_FEN);
  }

  Position.prototype.load = function (fen) {
    const parts = String(fen).trim().split(/\s+/);
    if (parts.length < 4) throw new Error("bad fen");
    this.board.fill(0);
    this.kings[0] = this.kings[1] = -1;
    const rows = parts[0].split("/");
    if (rows.length !== 8) throw new Error("bad fen");
    for (let r = 0; r < 8; r++) {
      let file = 0;
      const rank = 7 - r;
      for (const ch of rows[r]) {
        if (ch >= "1" && ch <= "8") {
          file += ch.charCodeAt(0) - 48;
          continue;
        }
        const type = PIECE_CHARS.indexOf(ch.toLowerCase());
        if (type <= 0 || file > 7) throw new Error("bad fen");
        const color = ch === ch.toLowerCase() ? BLACK : WHITE;
        const sq = rank * 16 + file;
        this.board[sq] = makePiece(color, type);
        if (type === KING) this.kings[color] = sq;
        file++;
      }
      if (file !== 8) throw new Error("bad fen");
    }
    if (this.kings[0] < 0 || this.kings[1] < 0) throw new Error("bad fen");
    this.side = parts[1] === "b" ? BLACK : WHITE;
    this.castle = 0;
    if (parts[2] !== "-") {
      for (const ch of parts[2]) {
        if (ch === "K") this.castle |= 1;
        else if (ch === "Q") this.castle |= 2;
        else if (ch === "k") this.castle |= 4;
        else if (ch === "q") this.castle |= 8;
      }
    }
    // A right whose king or rook is not on its square cannot be used; dropping it here keeps
    // move generation from having to check for the pieces.
    const b = this.board;
    if (b[4] !== makePiece(WHITE, KING)) this.castle &= ~3;
    if (b[7] !== makePiece(WHITE, ROOK)) this.castle &= ~1;
    if (b[0] !== makePiece(WHITE, ROOK)) this.castle &= ~2;
    if (b[116] !== makePiece(BLACK, KING)) this.castle &= ~12;
    if (b[119] !== makePiece(BLACK, ROOK)) this.castle &= ~4;
    if (b[112] !== makePiece(BLACK, ROOK)) this.castle &= ~8;
    this.ep = parts[3] === "-" ? -1 : parseSquare(parts[3]);
    if (this.ep >= 0 && !this.epCapturable(this.ep, this.side)) this.ep = -1;
    this.halfmove = parts[4] ? Math.max(0, parseInt(parts[4], 10) || 0) : 0;
    this.fullmove = parts[5] ? Math.max(1, parseInt(parts[5], 10) || 1) : 1;
    this.sp = 0;
    this.computeHash();
    this.histLen = 1;
    this.histLo[0] = this.hashLo;
    this.histHi[0] = this.hashHi;
  };

  Position.prototype.computeHash = function () {
    let lo = 0;
    let hi = 0;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      const p = this.board[sq];
      if (p) {
        lo ^= Z_PIECE_LO[p * 128 + sq];
        hi ^= Z_PIECE_HI[p * 128 + sq];
      }
    }
    lo ^= Z_CASTLE_LO[this.castle];
    hi ^= Z_CASTLE_HI[this.castle];
    if (this.ep >= 0) {
      lo ^= Z_EP_LO[this.ep & 7];
      hi ^= Z_EP_HI[this.ep & 7];
    }
    if (this.side === BLACK) {
      lo ^= Z_SIDE_LO;
      hi ^= Z_SIDE_HI;
    }
    this.hashLo = lo;
    this.hashHi = hi;
  };

  // The en-passant square only counts when a pawn of `side` could actually take on it. FIDE
  // calls two positions the same when the same moves are possible in them, so a double step
  // nobody can capture must not make the position after it differ from an otherwise identical
  // one - it would hide a real threefold repetition.
  Position.prototype.epCapturable = function (epSq, side) {
    const pawn = makePiece(side, PAWN);
    const from1 = side === WHITE ? epSq - 15 : epSq + 15;
    const from2 = side === WHITE ? epSq - 17 : epSq + 17;
    return (!(from1 & 0x88) && this.board[from1] === pawn) || (!(from2 & 0x88) && this.board[from2] === pawn);
  };

  Position.prototype.fen = function () {
    let out = "";
    for (let rank = 7; rank >= 0; rank--) {
      let empty = 0;
      for (let file = 0; file < 8; file++) {
        const p = this.board[rank * 16 + file];
        if (!p) {
          empty++;
          continue;
        }
        if (empty) {
          out += empty;
          empty = 0;
        }
        const ch = PIECE_CHARS[pieceType(p)];
        out += pieceColor(p) === WHITE ? ch.toUpperCase() : ch;
      }
      if (empty) out += empty;
      if (rank) out += "/";
    }
    let castle = "";
    if (this.castle & 1) castle += "K";
    if (this.castle & 2) castle += "Q";
    if (this.castle & 4) castle += "k";
    if (this.castle & 8) castle += "q";
    return [
      out,
      this.side === WHITE ? "w" : "b",
      castle || "-",
      this.ep >= 0 ? squareName(this.ep) : "-",
      this.halfmove,
      this.fullmove,
    ].join(" ");
  };

  Position.prototype.isAttacked = function (sq, by) {
    const b = this.board;
    // Pawns: a white pawn attacks up-left/up-right, so one attacking `sq` stands below it.
    if (by === WHITE) {
      const p = makePiece(WHITE, PAWN);
      if (!((sq - 15) & 0x88) && b[sq - 15] === p) return true;
      if (!((sq - 17) & 0x88) && b[sq - 17] === p) return true;
    } else {
      const p = makePiece(BLACK, PAWN);
      if (!((sq + 15) & 0x88) && b[sq + 15] === p) return true;
      if (!((sq + 17) & 0x88) && b[sq + 17] === p) return true;
    }
    const knight = makePiece(by, KNIGHT);
    for (let i = 0; i < 8; i++) {
      const t = sq + KNIGHT_STEPS[i];
      if (!(t & 0x88) && b[t] === knight) return true;
    }
    const king = makePiece(by, KING);
    for (let i = 0; i < 8; i++) {
      const t = sq + KING_STEPS[i];
      if (!(t & 0x88) && b[t] === king) return true;
    }
    const bishop = makePiece(by, BISHOP);
    const rook = makePiece(by, ROOK);
    const queen = makePiece(by, QUEEN);
    for (let i = 0; i < 4; i++) {
      const d = BISHOP_DIRS[i];
      let t = sq + d;
      while (!(t & 0x88)) {
        const p = b[t];
        if (p) {
          if (p === bishop || p === queen) return true;
          break;
        }
        t += d;
      }
    }
    for (let i = 0; i < 4; i++) {
      const d = ROOK_DIRS[i];
      let t = sq + d;
      while (!(t & 0x88)) {
        const p = b[t];
        if (p) {
          if (p === rook || p === queen) return true;
          break;
        }
        t += d;
      }
    }
    return false;
  };

  Position.prototype.inCheck = function () {
    return this.isAttacked(this.kings[this.side], this.side ^ 1);
  };

  function pushPromotions(out, from, to, flags, queenOnly) {
    out.push(encodeMove(from, to, QUEEN, flags | FLAG_PROMO));
    if (queenOnly) return;
    out.push(encodeMove(from, to, KNIGHT, flags | FLAG_PROMO));
    out.push(encodeMove(from, to, ROOK, flags | FLAG_PROMO));
    out.push(encodeMove(from, to, BISHOP, flags | FLAG_PROMO));
  }

  // Pseudo-legal moves (the king may be left in check - makeMove refuses those). With
  // capturesOnly, the tactical moves the quiescence search looks at: captures and queen
  // promotions.
  Position.prototype.generatePseudo = function (out, capturesOnly) {
    const b = this.board;
    const us = this.side;
    const them = us ^ 1;
    const fwd = us === WHITE ? 16 : -16;
    const startRank = us === WHITE ? 1 : 6;
    const lastRank = us === WHITE ? 7 : 0;
    for (let from = 0; from < 128; from++) {
      if (from & 0x88) {
        from += 7;
        continue;
      }
      const p = b[from];
      if (!p || pieceColor(p) !== us) continue;
      const type = pieceType(p);
      if (type === PAWN) {
        const one = from + fwd;
        if (!(one & 0x88) && !b[one]) {
          if (one >> 4 === lastRank) pushPromotions(out, from, one, 0, capturesOnly);
          else if (!capturesOnly) {
            out.push(encodeMove(from, one, 0, 0));
            const two = one + fwd;
            if (from >> 4 === startRank && !b[two]) out.push(encodeMove(from, two, 0, FLAG_DOUBLE));
          }
        }
        for (let side = -1; side <= 1; side += 2) {
          const to = one + side;
          if (to & 0x88) continue;
          const target = b[to];
          if (target && pieceColor(target) === them) {
            if (to >> 4 === lastRank) pushPromotions(out, from, to, FLAG_CAPTURE, false);
            else out.push(encodeMove(from, to, 0, FLAG_CAPTURE));
          } else if (to === this.ep) {
            out.push(encodeMove(from, to, 0, FLAG_CAPTURE | FLAG_EP));
          }
        }
        continue;
      }
      if (type === KNIGHT || type === KING) {
        const steps = type === KNIGHT ? KNIGHT_STEPS : KING_STEPS;
        for (let i = 0; i < 8; i++) {
          const to = from + steps[i];
          if (to & 0x88) continue;
          const target = b[to];
          if (!target) {
            if (!capturesOnly) out.push(encodeMove(from, to, 0, 0));
          } else if (pieceColor(target) === them) out.push(encodeMove(from, to, 0, FLAG_CAPTURE));
        }
        continue;
      }
      const dirs = type === BISHOP ? BISHOP_DIRS : type === ROOK ? ROOK_DIRS : KING_STEPS;
      for (let i = 0; i < dirs.length; i++) {
        const d = dirs[i];
        let to = from + d;
        while (!(to & 0x88)) {
          const target = b[to];
          if (!target) {
            if (!capturesOnly) out.push(encodeMove(from, to, 0, 0));
          } else {
            if (pieceColor(target) === them) out.push(encodeMove(from, to, 0, FLAG_CAPTURE));
            break;
          }
          to += d;
        }
      }
    }
    if (capturesOnly) return out;
    // Castling: the king may not be in check, pass through an attacked square, or land on one.
    if (us === WHITE) {
      if (this.castle & 1 && !b[5] && !b[6] && !this.isAttacked(4, BLACK) && !this.isAttacked(5, BLACK) && !this.isAttacked(6, BLACK)) {
        out.push(encodeMove(4, 6, 0, FLAG_CASTLE));
      }
      if (this.castle & 2 && !b[3] && !b[2] && !b[1] && !this.isAttacked(4, BLACK) && !this.isAttacked(3, BLACK) && !this.isAttacked(2, BLACK)) {
        out.push(encodeMove(4, 2, 0, FLAG_CASTLE));
      }
    } else {
      if (this.castle & 4 && !b[117] && !b[118] && !this.isAttacked(116, WHITE) && !this.isAttacked(117, WHITE) && !this.isAttacked(118, WHITE)) {
        out.push(encodeMove(116, 118, 0, FLAG_CASTLE));
      }
      if (this.castle & 8 && !b[115] && !b[114] && !b[113] && !this.isAttacked(116, WHITE) && !this.isAttacked(115, WHITE) && !this.isAttacked(114, WHITE)) {
        out.push(encodeMove(116, 114, 0, FLAG_CASTLE));
      }
    }
    return out;
  };

  function xorPiece(pos, p, sq) {
    pos.hashLo ^= Z_PIECE_LO[p * 128 + sq];
    pos.hashHi ^= Z_PIECE_HI[p * 128 + sq];
  }

  // Plays `m` if it is legal and returns true; otherwise leaves the position as it was and
  // returns false. `m` must come from generatePseudo for this position.
  Position.prototype.makeMove = function (m) {
    const b = this.board;
    const us = this.side;
    const from = moveFrom(m);
    const to = moveTo(m);
    const flags = moveFlags(m);
    const piece = b[from];
    const sp = this.sp;
    this.uMove[sp] = m;
    this.uCastle[sp] = this.castle;
    this.uEp[sp] = this.ep;
    this.uHalf[sp] = this.halfmove;
    this.uLo[sp] = this.hashLo;
    this.uHi[sp] = this.hashHi;

    let captured = b[to];
    if (flags & FLAG_EP) {
      const capSq = us === WHITE ? to - 16 : to + 16;
      captured = b[capSq];
      b[capSq] = 0;
      xorPiece(this, captured, capSq);
    } else if (captured) {
      xorPiece(this, captured, to);
    }
    this.uCaptured[sp] = captured;

    const placed = flags & FLAG_PROMO ? makePiece(us, movePromo(m)) : piece;
    xorPiece(this, piece, from);
    xorPiece(this, placed, to);
    b[to] = placed;
    b[from] = 0;

    if (flags & FLAG_CASTLE) {
      const rook = makePiece(us, ROOK);
      const rFrom = to > from ? from + 3 : from - 4;
      const rTo = to > from ? from + 1 : from - 1;
      b[rTo] = rook;
      b[rFrom] = 0;
      xorPiece(this, rook, rFrom);
      xorPiece(this, rook, rTo);
    }
    if (pieceType(piece) === KING) this.kings[us] = to;

    const newCastle = this.castle & CASTLE_MASK[from] & CASTLE_MASK[to];
    if (newCastle !== this.castle) {
      this.hashLo ^= Z_CASTLE_LO[this.castle] ^ Z_CASTLE_LO[newCastle];
      this.hashHi ^= Z_CASTLE_HI[this.castle] ^ Z_CASTLE_HI[newCastle];
      this.castle = newCastle;
    }
    if (this.ep >= 0) {
      this.hashLo ^= Z_EP_LO[this.ep & 7];
      this.hashHi ^= Z_EP_HI[this.ep & 7];
    }
    this.ep = -1;
    if (flags & FLAG_DOUBLE) {
      const epSq = (from + to) >> 1;
      if (this.epCapturable(epSq, us ^ 1)) {
        this.ep = epSq;
        this.hashLo ^= Z_EP_LO[epSq & 7];
        this.hashHi ^= Z_EP_HI[epSq & 7];
      }
    }
    this.halfmove = pieceType(piece) === PAWN || captured ? 0 : this.halfmove + 1;
    if (us === BLACK) this.fullmove++;
    this.side = us ^ 1;
    this.hashLo ^= Z_SIDE_LO;
    this.hashHi ^= Z_SIDE_HI;
    this.sp = sp + 1;
    this.histLo[this.histLen] = this.hashLo;
    this.histHi[this.histLen] = this.hashHi;
    this.histLen++;

    if (this.isAttacked(this.kings[us], us ^ 1)) {
      this.unmakeMove();
      return false;
    }
    return true;
  };

  Position.prototype.unmakeMove = function () {
    const sp = --this.sp;
    this.histLen--;
    const m = this.uMove[sp];
    const b = this.board;
    this.side ^= 1;
    const us = this.side;
    const from = moveFrom(m);
    const to = moveTo(m);
    const flags = moveFlags(m);
    const captured = this.uCaptured[sp];
    const piece = flags & FLAG_PROMO ? makePiece(us, PAWN) : b[to];
    b[from] = piece;
    if (flags & FLAG_EP) {
      b[to] = 0;
      b[us === WHITE ? to - 16 : to + 16] = captured;
    } else {
      b[to] = captured;
    }
    if (flags & FLAG_CASTLE) {
      const rook = makePiece(us, ROOK);
      const rFrom = to > from ? from + 3 : from - 4;
      const rTo = to > from ? from + 1 : from - 1;
      b[rFrom] = rook;
      b[rTo] = 0;
    }
    if (pieceType(piece) === KING) this.kings[us] = from;
    this.castle = this.uCastle[sp];
    this.ep = this.uEp[sp];
    this.halfmove = this.uHalf[sp];
    this.hashLo = this.uLo[sp];
    this.hashHi = this.uHi[sp];
    if (us === BLACK) this.fullmove--;
  };

  // Passing the move, for the search's null-move pruning only. Recorded on the same stacks as a
  // real move (move 0, which no real move encodes to) so repetition detection stays consistent.
  Position.prototype.makeNullMove = function () {
    const sp = this.sp;
    this.uMove[sp] = 0;
    this.uCastle[sp] = this.castle;
    this.uEp[sp] = this.ep;
    this.uHalf[sp] = this.halfmove;
    this.uLo[sp] = this.hashLo;
    this.uHi[sp] = this.hashHi;
    this.uCaptured[sp] = 0;
    if (this.ep >= 0) {
      this.hashLo ^= Z_EP_LO[this.ep & 7];
      this.hashHi ^= Z_EP_HI[this.ep & 7];
      this.ep = -1;
    }
    this.halfmove++;
    this.side ^= 1;
    this.hashLo ^= Z_SIDE_LO;
    this.hashHi ^= Z_SIDE_HI;
    this.sp = sp + 1;
    this.histLo[this.histLen] = this.hashLo;
    this.histHi[this.histLen] = this.hashHi;
    this.histLen++;
  };

  Position.prototype.unmakeNullMove = function () {
    const sp = --this.sp;
    this.histLen--;
    this.side ^= 1;
    this.ep = this.uEp[sp];
    this.halfmove = this.uHalf[sp];
    this.hashLo = this.uLo[sp];
    this.hashHi = this.uHi[sp];
  };

  Position.prototype.legalMoves = function () {
    const pseudo = this.generatePseudo([], false);
    const out = [];
    for (let i = 0; i < pseudo.length; i++) {
      if (this.makeMove(pseudo[i])) {
        out.push(pseudo[i]);
        this.unmakeMove();
      }
    }
    return out;
  };

  Position.prototype.hasLegalMove = function () {
    const pseudo = this.generatePseudo([], false);
    for (let i = 0; i < pseudo.length; i++) {
      if (this.makeMove(pseudo[i])) {
        this.unmakeMove();
        return true;
      }
    }
    return false;
  };

  // How many times the current position has occurred, this one included. Only positions since
  // the last capture or pawn move can repeat it, and only those with the same side to move.
  Position.prototype.repetitionCount = function () {
    let count = 1;
    const last = this.histLen - 1;
    const stop = Math.max(0, last - this.halfmove);
    for (let i = last - 2; i >= stop; i -= 2) {
      if (this.histLo[i] === this.hashLo && this.histHi[i] === this.hashHi) count++;
    }
    return count;
  };

  // Neither side can possibly mate: bare kings, a single minor piece, or bishops only, all on
  // squares of one colour. Anything else (two knights included - a mate exists, if only with
  // help) plays on.
  Position.prototype.insufficientMaterial = function () {
    let minors = 0;
    let knights = 0;
    let bishopSquareColors = 0; // bit 1: a bishop on a light square, bit 2: on a dark one
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = this.board[sq];
      if (!p) continue;
      const t = pieceType(p);
      if (t === KING) continue;
      if (t === PAWN || t === ROOK || t === QUEEN) return false;
      minors++;
      if (t === KNIGHT) knights++;
      else bishopSquareColors |= ((sq >> 4) + (sq & 7)) % 2 ? 1 : 2;
    }
    if (minors <= 1) return true;
    return knights === 0 && bishopSquareColors !== 3;
  };

  // null while the game goes on, else { result: "checkmate" | "stalemate" | "insufficient" |
  // "fifty" | "threefold", winner: WHITE | BLACK | null }. Mate is checked first: a mate on the
  // move that reaches the fiftieth is still a mate.
  Position.prototype.status = function () {
    if (!this.hasLegalMove()) {
      return this.inCheck() ? { result: "checkmate", winner: this.side ^ 1 } : { result: "stalemate", winner: null };
    }
    if (this.insufficientMaterial()) return { result: "insufficient", winner: null };
    if (this.halfmove >= 100) return { result: "fifty", winner: null };
    if (this.repetitionCount() >= 3) return { result: "threefold", winner: null };
    return null;
  };

  // Can `color` still mate with what it has, against anything? Decides a flag fall: running out
  // of time loses only if the opponent has something to mate with, otherwise it is a draw.
  Position.prototype.canMate = function (color) {
    let minors = 0;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = this.board[sq];
      if (!p || pieceColor(p) !== color) continue;
      const t = pieceType(p);
      if (t === PAWN || t === ROOK || t === QUEEN) return true;
      if (t === KNIGHT || t === BISHOP) minors++;
    }
    return minors >= 2;
  };

  Position.prototype.findUci = function (uci) {
    if (typeof uci !== "string" || uci.length < 4 || uci.length > 5) return 0;
    const from = parseSquare(uci.slice(0, 2));
    const to = parseSquare(uci.slice(2, 4));
    const promo = uci.length === 5 ? PIECE_CHARS.indexOf(uci[4]) : 0;
    if (from < 0 || to < 0 || promo < 0 || promo === PAWN || promo === KING) return 0;
    const moves = this.legalMoves();
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      if (moveFrom(m) === from && moveTo(m) === to && movePromo(m) === promo) return m;
    }
    return 0;
  };

  // Standard algebraic notation of a legal move, written before it is played.
  Position.prototype.san = function (m) {
    const from = moveFrom(m);
    const to = moveTo(m);
    const flags = moveFlags(m);
    const piece = this.board[from];
    const type = pieceType(piece);
    let out;
    if (flags & FLAG_CASTLE) {
      out = to > from ? "O-O" : "O-O-O";
    } else if (type === PAWN) {
      out = flags & FLAG_CAPTURE ? squareName(from)[0] + "x" + squareName(to) : squareName(to);
      if (flags & FLAG_PROMO) out += "=" + PIECE_CHARS[movePromo(m)].toUpperCase();
    } else {
      out = PIECE_CHARS[type].toUpperCase();
      const rivals = this.legalMoves().filter(
        (o) => o !== m && moveTo(o) === to && this.board[moveFrom(o)] === piece
      );
      if (rivals.length) {
        const sameFile = rivals.some((o) => (moveFrom(o) & 7) === (from & 7));
        const sameRank = rivals.some((o) => moveFrom(o) >> 4 === from >> 4);
        if (!sameFile) out += squareName(from)[0];
        else if (!sameRank) out += squareName(from)[1];
        else out += squareName(from);
      }
      if (flags & FLAG_CAPTURE) out += "x";
      out += squareName(to);
    }
    if (this.makeMove(m)) {
      if (this.inCheck()) out += this.hasLegalMove() ? "+" : "#";
      this.unmakeMove();
    }
    return out;
  };

  // Every non-empty square as { sq: "e4", color: "w" | "b", type: "p".."k" } - what a page draws.
  Position.prototype.pieces = function () {
    const out = [];
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = this.board[sq];
      if (p) out.push({ sq: squareName(sq), color: pieceColor(p) === WHITE ? "w" : "b", type: PIECE_CHARS[pieceType(p)] });
    }
    return out;
  };

  // A whole game replayed from the start position: the position after `ucis`, or null at the
  // first move that is not legal. The server keeps games this way (a list of moves) and so does
  // the page, so either can rebuild repetition history exactly.
  function replay(ucis, fen) {
    const pos = new Position(fen || START_FEN);
    for (const uci of ucis) {
      const m = pos.findUci(uci);
      if (!m || !pos.makeMove(m)) return null;
    }
    return pos;
  }

  return {
    WHITE,
    BLACK,
    PAWN,
    KNIGHT,
    BISHOP,
    ROOK,
    QUEEN,
    KING,
    FLAG_CAPTURE,
    FLAG_EP,
    FLAG_CASTLE,
    FLAG_DOUBLE,
    FLAG_PROMO,
    START_FEN,
    Position,
    replay,
    makePiece,
    pieceType,
    pieceColor,
    encodeMove,
    moveFrom,
    moveTo,
    movePromo,
    moveFlags,
    moveToUci,
    squareName,
    parseSquare,
  };
});
