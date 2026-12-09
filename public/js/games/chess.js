// /games/chess - one board for three ways of using it:
//  - against the computer: everything runs here, the search in a Web Worker
//    (public/js/games/chess-ai-worker.js), the game kept in localStorage so a reload resumes it;
//  - online: realtime/quickMatchManager.js + lib/chessMatch.js decide everything, this file sends
//    moves and draws whatever state comes back (a move is shown at once and corrected if the
//    server says otherwise);
//  - spectating, including inside the /games/watch hub's iframe (?watch=<roomId>).
// The rules are public/js/games/engines/chessEngine.js, the same file the server validates with.
(function () {
  "use strict";

  const root = document.getElementById("chess-root");
  if (!root || !window.ChessEngine) return;
  const Chess = window.ChessEngine;
  const i18n = JSON.parse(document.getElementById("chess-i18n").textContent);

  const embedRoom = root.dataset.watchRoom || null;
  const wsPath = root.dataset.wsPath || "";
  const myName = root.dataset.me || i18n.you;
  const myAvatar = root.dataset.meAvatar || "";
  // The visitor's online rating for the menu: a number, null before the first rated game, or
  // undefined when not logged in. Kept up to date after each online game.
  let myRating = root.dataset.myRating === "" ? undefined : root.dataset.myRating === "new" ? null : Number(root.dataset.myRating);

  // Solid glyphs for both colours (the CSS fills and outlines them), each followed by U+FE0E so
  // no platform swaps the pawn for its emoji.
  const GLYPH = { k: "♚︎", q: "♛︎", r: "♜︎", b: "♝︎", n: "♞︎", p: "♟︎" };
  const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  const START_COUNT = { p: 8, n: 2, b: 2, r: 2, q: 1 };
  const TYPE_CHAR = " pnbrqk";

  const STORAGE_GAME = "chess.computer.game.v1";
  const STORAGE_SETTINGS = "chess.computer.settings.v1";
  const STORAGE_BEST = "chess.computer.bestLevel.v1";

  const $ = (id) => document.getElementById(id);
  // The board is always there; beside it the side panel shows the menu (with the board in free
  // play) or the game.
  const panels = { setup: $("chess-menu"), game: $("chess-play") };
  const gameSection = $("chess-screen-game");
  const boardEl = $("chess-board");
  const statusEl = $("chess-status");
  const movesEl = $("chess-moves");
  const promotionEl = $("chess-promotion");
  const resultEl = $("chess-result");
  const overlayEl = $("chess-result-overlay");
  const bars = { top: $("chess-player-top"), bottom: $("chess-player-bottom") };
  const btn = {
    takeback: $("chess-takeback"),
    offerDraw: $("chess-offer-draw"),
    resign: $("chess-resign"),
    flip: $("chess-flip"),
    playAgain: $("chess-play-again"),
    toMenu: $("chess-to-menu"),
  };

  function fill(tpl, vars) {
    return String(tpl || "").replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] != null ? vars[k] : ""));
  }
  function readJson(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || "null");
    } catch (_) {
      return null;
    }
  }
  function writeJson(key, value) {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {
      /* storage full or disabled - the game still plays, it just won't survive a reload */
    }
  }

  // --- Sound ----------------------------------------------------------------------------------
  // move/capture/castle/check are the same wooden knock (capture and castle are built from
  // move.wav), so the board sounds like one set of pieces; the end of the game has one per outcome.
  function sound(name, volume) {
    const a = new Audio("/sounds/games/chess/" + name + ".wav");
    a.volume = volume;
    return a;
  }
  const SOUND = {
    move: sound("move", 0.35),
    capture: sound("capture", 0.6),
    castle: sound("castle", 0.45),
    check: sound("check", 0.5),
    win: sound("win", 0.5),
    lose: sound("lose", 0.5),
    draw: sound("draw", 0.45),
    stalemate: sound("stalemate", 0.45),
    end: sound("game-over", 0.5),
  };
  function playSound(base) {
    try {
      const node = base.cloneNode(true);
      node.volume = base.volume * (window.gameVolume ? window.gameVolume.get() : 1);
      node.play().catch(() => {});
    } catch (_) {
      /* audio blocked or unsupported */
    }
  }

  // --- Game state -------------------------------------------------------------------------------
  let mode = null; // "sandbox" | "computer" | "online" | "spectate" | "review"
  // The online game's record id (db/chessGamesRepo.js), from "matched": what a report is about.
  let gameId = null;
  let pos = new Chess.Position();
  let moves = [];
  let sans = [];
  let myColor = "w";
  let orientation = "w";
  let gameOver = false;
  let selected = -1;
  let targets = []; // legal moves of the selected piece
  let targetSqs = new Set(); // squares the selected piece may go to (a move now, or a premove)
  // Premoves: moves queued while it is the opponent's turn, played the instant it becomes ours -
  // the first that turns out illegal then drops the whole queue. Shown on the board as if made.
  let premoves = []; // [{ from, to }] 0x88 squares
  let names = { w: "", b: "" };
  let avatars = { w: "", b: "" };
  // Online only: a number, null for a player with no rated game yet, undefined while unknown.
  let ratings = { w: undefined, b: undefined };
  // Online and spectating only: whether each side is connected, from the server's "presence".
  // { connected, forfeitAt } where forfeitAt is on performance.now()'s clock; null = not shown.
  let presence = { w: null, b: null };
  // Our own socket is down (the page is reconnecting): our own badge says so, whatever the
  // server last told us.
  let selfOffline = false;
  let netTimer = null;

  // Computer
  let level = 5;
  let chosenColor = "r";
  let thinking = false;
  let thinkId = 0;
  let worker = null;

  // Online
  let client = null;
  let mySeat = 0;
  let serverState = null;
  let clockSnap = null; // { remaining: [w, b], running, firstMove, recvAt, firstMoveEndsAt }
  let clockTimer = null;

  function colorOfSide(side) {
    return side === Chess.WHITE ? "w" : "b";
  }
  function sideToMove() {
    return colorOfSide(pos.side);
  }

  function showScreen(name) {
    panels.setup.hidden = name !== "setup";
    panels.game.hidden = name !== "game";
    window.scrollTo(0, 0);
    requestAnimationFrame(fitBoard);
  }

  // Which part of the menu is open: the two blocks, the bot's settings, or online play.
  function menuView(name) {
    $("chess-menu-home").hidden = name !== "home";
    $("chess-menu-bot").hidden = name !== "bot";
    $("chess-menu-online").hidden = name !== "online";
  }

  function inMenu() {
    return mode === "sandbox";
  }

  // The board takes the largest square that leaves both player bars inside the window, and on a
  // wide screen also room for the side panel beside it - the same at 100% and at 150% zoom
  // (browser zoom changes innerWidth/innerHeight, so "resize" covers it). The side panel is
  // made exactly as tall as the board column; its move list takes whatever is left in it.
  const WIDE = window.matchMedia("(min-width: 900px)");
  const SIDE_MIN = 240;
  function fitBoard() {
    const col = boardEl.closest(".chess-board-col");
    const side = document.querySelector(".chess-side");
    const wide = WIDE.matches;
    document.documentElement.classList.toggle("chess-fullscreen", wide);
    const section = gameSection;
    const gap = parseFloat(getComputedStyle(section).columnGap) || 16;
    const maxW = wide ? section.clientWidth - SIDE_MIN - gap : section.clientWidth;
    const barsH = bars.top.offsetHeight + bars.bottom.offsetHeight;
    const top = section.getBoundingClientRect().top + window.scrollY;
    const maxH = window.innerHeight - top - barsH - 10;
    const size = Math.floor(Math.max(200, Math.min(maxW, maxH)));
    col.style.width = size + "px";
    side.style.height = wide ? size + barsH + "px" : "";
    placeMargins();
  }

  // The two margins beside the board and the panel, used while the menu is open (during a game
  // the left one is the spectators' pile): the rating table on the left, the games being played
  // now on the right (#qm-lobby-panel, which only a logged-in visitor's page has). Each panel is
  // MARGIN_MIN_W..MARGIN_MAX_W wide, and where one margin is narrower than the other the board
  // and the panel step sideways (the step is kept during a game, so the board does not jump when
  // one starts). What does not fit goes back to the menu: the table to its end, the live games
  // into the online part of it. The table has the first claim on the room.
  const MARGIN_MAX_W = 288; // px
  const MARGIN_MIN_W = 200;
  const MARGIN_GAP = 28; // px between a margin panel and the board or the panel
  const MARGIN_EDGE = 16; // px kept free at the window's edges
  // The spectators' pile (views/partials/spectatorCluster.ejs's fixed variant, shown from the xl
  // breakpoint up) stands in the left margin during a game. Its column is w-40; the board steps
  // right when the margin is narrower than that, and the pile is centred in whatever margin there is.
  const PILE_W = 160;
  const PILE_SHOWN = window.matchMedia("(min-width: 1280px)");
  function placeMargins() {
    const top = $("chess-top-block");
    const topSlot = $("chess-top-left");
    const topHome = $("chess-top-menu-slot");
    // A spectator's embedded page (the /games/watch hub's frame) never shows the menu, so the live
    // games panel has no place there - reserving its margin only pushed the board onto the pile
    // and left a hole on the right.
    const live = embedRoom ? null : $("qm-lobby-panel");
    const liveSlot = $("chess-live-right");
    const liveHome = $("chess-online-idle");
    const col = boardEl.closest(".chess-board-col");
    const side = document.querySelector(".chess-side");
    gameSection.style.transform = "";
    const colRect = col.getBoundingClientRect();
    const sideRect = side.getBoundingClientRect();
    const secRect = gameSection.getBoundingClientRect();
    const L = colRect.left - MARGIN_EDGE - MARGIN_GAP;
    const R = document.documentElement.clientWidth - sideRect.right - MARGIN_EDGE - MARGIN_GAP;
    const total = L + Math.max(0, R);
    const wide = WIDE.matches;
    let topW = 0;
    let liveW = 0;
    if (wide && top && total >= MARGIN_MIN_W) {
      if (live && total >= 2 * MARGIN_MIN_W) topW = liveW = Math.min(MARGIN_MAX_W, Math.floor(total / 2));
      else topW = Math.min(MARGIN_MAX_W, total);
    } else if (wide && live && total >= MARGIN_MIN_W) liveW = Math.min(MARGIN_MAX_W, total);
    // Positive: the content steps right to free the left margin; negative: left, for the right one.
    let shift = 0;
    if (topW) shift = Math.max(0, topW - L);
    if (liveW) {
      const needRight = liveW - (R - shift);
      if (needRight > 0) shift -= needRight;
    }
    const inMenuNow = !panels.setup.hidden;
    const pile = $("spectator-cluster");
    // Inside the /games/watch hub this page's own pile stays hidden (the hub draws it in its panel).
    const inHub = !!embedRoom && window.parent !== window;
    const pileShown = !!pile && wide && !inMenuNow && !inHub && PILE_SHOWN.matches;
    if (pileShown) {
      const needL = PILE_W + MARGIN_EDGE + MARGIN_GAP;
      const roomRight = Math.max(0, R - shift);
      if (L + MARGIN_EDGE + MARGIN_GAP + shift < needL) shift += Math.min(roomRight, needL - (L + MARGIN_EDGE + MARGIN_GAP + shift));
    }
    shift = Math.round(shift);
    if (shift) gameSection.style.transform = "translateX(" + shift + "px)";
    if (pile) {
      if (pileShown) {
        const free = colRect.left + shift - MARGIN_GAP;
        pile.style.left = Math.max(MARGIN_EDGE, Math.round((free - PILE_W) / 2)) + "px";
      } else pile.style.left = "";
    }

    if (top && topSlot && topHome) {
      const target = topW ? topSlot : topHome;
      if (top.parentNode !== target) target.appendChild(top);
      topSlot.hidden = !topW || !inMenuNow;
      if (topW) {
        const b = boardEl.getBoundingClientRect();
        topSlot.style.width = topW + "px";
        topSlot.style.right = "calc(100% + " + MARGIN_GAP + "px)";
        topSlot.style.top = b.top - colRect.top + "px";
        topSlot.style.maxHeight = b.height + "px";
      }
    }
    if (live && liveSlot && liveHome) {
      const target = liveW ? liveSlot : liveHome;
      if (live.parentNode !== target) target.appendChild(live);
      liveSlot.hidden = !liveW || !inMenuNow;
      if (liveW) {
        const b = boardEl.getBoundingClientRect();
        liveSlot.style.width = liveW + "px";
        liveSlot.style.left = sideRect.right - secRect.left + MARGIN_GAP + "px";
        liveSlot.style.top = b.top - secRect.top + "px";
        liveSlot.style.maxHeight = b.height + "px";
      }
    }
  }
  window.addEventListener("resize", () => requestAnimationFrame(fitBoard));

  // --- Board ------------------------------------------------------------------------------------
  const squareEls = new Array(128).fill(null);

  // Squares are rebuilt only when the orientation changes; pieces on every render.
  function buildSquares() {
    boardEl.textContent = "";
    squareEls.fill(null);
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const rank = orientation === "w" ? 7 - row : row;
        const file = orientation === "w" ? col : 7 - col;
        const sq = rank * 16 + file;
        const el = document.createElement("div");
        el.className = "chess-sq " + ((rank + file) % 2 ? "is-light" : "is-dark");
        el.dataset.sq = String(sq);
        if (col === 0) {
          const c = document.createElement("span");
          c.className = "chess-coord chess-coord-rank";
          c.textContent = String(rank + 1);
          el.appendChild(c);
        }
        if (row === 7) {
          const c = document.createElement("span");
          c.className = "chess-coord chess-coord-file";
          c.textContent = "abcdefgh"[file];
          el.appendChild(c);
        }
        squareEls[sq] = el;
        boardEl.appendChild(el);
      }
    }
  }

  // --- Looking back -------------------------------------------------------------------------
  // A click on a move in the list shows the position after it on this page's board only: the
  // game, the clocks and the opponent stay where they are, and any click on the board (or the
  // last move in the list) returns to the current position. null = the current position.
  let viewPly = null;
  let viewCache = null; // { key, pos } - the replayed position for viewPly

  function reviewing() {
    return viewPly !== null && viewPly < moves.length;
  }

  function shownPosition() {
    if (!reviewing()) return pos;
    const key = moves.slice(0, viewPly).join(" ");
    if (viewCache && viewCache.key === key) return viewCache.pos;
    const p = new Chess.Position();
    for (let i = 0; i < viewPly; i++) {
      const m = p.findUci(moves[i]);
      if (!m) break;
      p.makeMove(m);
    }
    viewCache = { key, pos: p };
    return p;
  }

  function setView(ply) {
    viewPly = ply === null || ply >= moves.length ? null : Math.max(0, ply);
    if (viewPly !== null) {
      selected = -1;
      targets = [];
      targetSqs = new Set();
    }
    renderBoard(false);
    renderMoves();
  }

  function lastMove() {
    const n = reviewing() ? viewPly : moves.length;
    if (!n) return null;
    const u = moves[n - 1];
    return { from: Chess.parseSquare(u.slice(0, 2)), to: Chess.parseSquare(u.slice(2, 4)) };
  }

  // Enemy pieces the selected piece can take right now (nothing selected - nothing marked) - the
  // squares of the pieces themselves, so an en-passant capture marks the pawn that goes, not the
  // empty square the taker lands on.
  function captureSquares() {
    const out = new Set();
    for (const m of targets) {
      const flags = Chess.moveFlags(m);
      if (!(flags & Chess.FLAG_CAPTURE)) continue;
      const to = Chess.moveTo(m);
      out.add(flags & Chess.FLAG_EP ? (Chess.moveFrom(m) & 0x70) | (to & 7) : to);
    }
    return out;
  }

  // Slides the piece that just moved in from where it came from. Percentages of the piece's own
  // box are squares, so no measuring is needed.
  function animateArrival(from, to) {
    const el = squareEls[to] && squareEls[to].querySelector(".chess-piece");
    if (!el || !el.animate) return;
    const sign = orientation === "w" ? 1 : -1;
    const dx = ((from & 7) - (to & 7)) * 100 * sign;
    const dy = ((to >> 4) - (from >> 4)) * 100 * sign;
    try {
      el.animate([{ transform: `translate(${dx}%, ${dy}%)` }, { transform: "translate(0, 0)" }], {
        duration: 180,
        easing: "cubic-bezier(0.2, 0.7, 0.3, 1)",
      });
    } catch (_) {
      /* no Web Animations - the piece is already where it belongs */
    }
  }

  // The board as the player sees it: the real position with the queued premoves played on it
  // (no legality, just the pieces moved - castling takes its rook along, a pawn on the last rank
  // becomes a queen).
  function displayBoard() {
    if (!premoves.length) return pos.board;
    const b = Int8Array.from(pos.board);
    for (const { from, to } of premoves) {
      let piece = b[from];
      if (!piece) continue;
      const type = Chess.pieceType(piece);
      if (type === Chess.KING && Math.abs(to - from) === 2) {
        const rFrom = to > from ? from + 3 : from - 4;
        const rTo = to > from ? from + 1 : from - 1;
        b[rTo] = b[rFrom];
        b[rFrom] = 0;
      }
      if (type === Chess.PAWN && (to >> 4 === 7 || to >> 4 === 0)) {
        piece = Chess.makePiece(Chess.pieceColor(piece), Chess.QUEEN);
      }
      b[to] = piece;
      b[from] = 0;
    }
    return b;
  }

  function renderBoard(animate) {
    const lm = lastMove();
    const shown = shownPosition();
    const live = shown === pos;
    const board = live ? displayBoard() : shown.board;
    const checkSq = shown.inCheck() ? shown.kings[shown.side] : -1;
    const preSquares = new Set();
    if (live) {
      for (const pm of premoves) {
        preSquares.add(pm.from);
        preSquares.add(pm.to);
      }
    }
    const captures = live && canMoveNow() ? captureSquares() : new Set();
    for (let sq = 0; sq < 128; sq++) {
      const el = squareEls[sq];
      if (!el) continue;
      const old = el.querySelector(".chess-piece");
      if (old) old.remove();
      const p = board[sq];
      el.classList.toggle("is-last", !!lm && (sq === lm.from || sq === lm.to));
      el.classList.toggle("is-premove", preSquares.has(sq));
      el.classList.toggle("is-selected", live && sq === selected);
      el.classList.toggle("is-check", sq === checkSq);
      el.classList.toggle("is-target", live && targetSqs.has(sq));
      el.classList.toggle("is-capturable", captures.has(sq));
      el.classList.toggle("has-piece", !!p);
      if (!p) continue;
      const color = Chess.pieceColor(p) === Chess.WHITE ? "w" : "b";
      const span = document.createElement("span");
      span.className = "chess-piece is-" + color;
      // The type, for CSS that dresses one kind of piece (the seasonal skins in chess.css).
      span.dataset.piece = TYPE_CHAR[Chess.pieceType(p)];
      span.textContent = GLYPH[span.dataset.piece];
      el.appendChild(span);
    }
    boardEl.classList.toggle("is-locked", !canMoveNow() && !canPremove());
    boardEl.classList.toggle("is-reviewing", !live);
    // Not when a premove has put something else on that square: the slide would be of the wrong piece.
    if (animate && live && lm && board[lm.to] === pos.board[lm.to]) animateArrival(lm.from, lm.to);
    renderArrows();
  }

  function renderMoves() {
    movesEl.textContent = "";
    const current = (reviewing() ? viewPly : sans.length) - 1;
    let currentEl = null;
    for (let i = 0; i < sans.length; i += 2) {
      const li = document.createElement("li");
      const no = document.createElement("span");
      no.className = "chess-move-no";
      no.textContent = i / 2 + 1 + ".";
      li.appendChild(no);
      for (let j = i; j < i + 2; j++) {
        const s = document.createElement("span");
        s.className = "chess-move" + (j === current ? " is-current" : "");
        s.textContent = sans[j] || "";
        if (sans[j]) {
          s.dataset.ply = String(j + 1);
          s.tabIndex = 0;
          s.setAttribute("role", "button");
        }
        if (j === current) currentEl = s;
        li.appendChild(s);
      }
      movesEl.appendChild(li);
    }
    // Scrolls the list only, never the page (scrollIntoView would move the page as well).
    if (!reviewing() || !currentEl) movesEl.scrollTop = movesEl.scrollHeight;
    else {
      const r = currentEl.getBoundingClientRect();
      const box = movesEl.getBoundingClientRect();
      if (r.top < box.top) movesEl.scrollTop -= box.top - r.top;
      else if (r.bottom > box.bottom) movesEl.scrollTop += r.bottom - box.bottom;
    }
    $("chess-live").hidden = !reviewing();
  }

  movesEl.addEventListener("click", (e) => {
    const el = e.target.closest("[data-ply]");
    if (!el) return;
    overlayEl.hidden = true;
    setView(Number(el.dataset.ply));
  });
  movesEl.addEventListener("keydown", (e) => {
    const el = e.target.closest("[data-ply]");
    if (!el || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    overlayEl.hidden = true;
    setView(Number(el.dataset.ply));
  });
  $("chess-live").addEventListener("click", () => setView(null));

  // Captured pieces per side and the material balance, read off the board itself.
  function renderPlayers() {
    const count = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };
    let material = 0;
    for (const pc of pos.pieces()) {
      if (pc.type === "k") continue;
      count[pc.color][pc.type]++;
      material += (pc.color === "w" ? 1 : -1) * VALUE[pc.type];
    }
    const bottomColor = orientation;
    const topColor = orientation === "w" ? "b" : "w";
    for (const [bar, color] of [
      [bars.bottom, bottomColor],
      [bars.top, topColor],
    ]) {
      bar.dataset.color = color;
      bar.classList.toggle("is-empty", !names[color]);
      bar.querySelector(".chess-player-name").textContent = names[color] || "";
      const img = bar.querySelector(".chess-player-avatar");
      if (avatars[color]) {
        if (img.getAttribute("src") !== avatars[color]) img.src = avatars[color];
        img.hidden = false;
      } else {
        img.hidden = true;
        img.removeAttribute("src");
      }
      const r = ratings[color];
      bar.querySelector(".chess-player-rating").textContent =
        typeof r === "number" ? "(" + r + ")" : r === null ? "(" + i18n.newPlayer + ")" : "";
      renderNet(bar, color);
      const capturedEl = bar.querySelector(".chess-player-captured");
      capturedEl.textContent = "";
      const enemy = color === "w" ? "b" : "w";
      // A piece beyond the starting set is a promoted pawn: that pawn was not captured.
      let promoted = 0;
      for (const t of ["q", "r", "b", "n"]) promoted += Math.max(0, count[enemy][t] - START_COUNT[t]);
      let glyphs = "";
      for (const t of ["q", "r", "b", "n", "p"]) {
        const lost = Math.max(0, START_COUNT[t] - count[enemy][t] - (t === "p" ? promoted : 0));
        glyphs += GLYPH[t].repeat(lost);
      }
      capturedEl.append(glyphs);
      const adv = color === "w" ? material : -material;
      if (adv > 0) {
        const a = document.createElement("span");
        a.className = "chess-adv";
        a.textContent = "+" + adv;
        capturedEl.appendChild(a);
      }
    }
    renderClocks();
  }

  function setStatus(text, isCheck) {
    statusEl.textContent = text;
    statusEl.classList.toggle("is-check", !!isCheck);
  }

  function renderStatus() {
    if (gameOver) return; // the result panel says it
    const check = pos.inCheck();
    let text;
    if (mode === "spectate") text = sideToMove() === "w" ? i18n.whiteToMove : i18n.blackToMove;
    else if (mode === "computer" && thinking) text = i18n.computerThinking;
    else text = sideToMove() === myColor ? i18n.yourTurn : i18n.opponentTurn;
    if (mode === "online" || mode === "spectate") {
      const left = firstMoveSecondsLeft();
      if (left != null) text += " · " + fill(i18n.firstMoveTpl, { seconds: left });
    }
    if (check) text += " " + i18n.check;
    setStatus(text, check);
  }

  // --- Stickers and chat (online) ----------------------------------------------------------------
  // The server checks the sticker id against its own set and cleans the chat text; this side
  // still draws a chat line with textContent only - it is the other player's text.
  const STICKER_FILES = { subprise: "subprise.png", bloodtrail: "bloodtrail.png", jokerge: "jokerge.png", latege: "latege.webp" };
  const STICKER_POP_MS = 1400; // the durak-sticker-pop animation's length (public/css/input.css)
  const CHAT_KEEP = 100;
  const socialEl = $("chess-social");
  const chatLogEl = $("chess-chat-log");
  const chatFormEl = $("chess-chat-form");
  const chatInputEl = $("chess-chat-input");
  const stickersEl = $("chess-stickers");
  const socialErrorEl = $("chess-social-error");
  let socialErrorTimer = null;
  // Hiding the chat is the reader's own choice and outlives the game: kept in localStorage.
  // Lines keep arriving while it is hidden; the toggle counts them instead of showing them.
  const STORAGE_CHAT_HIDDEN = "chess.chatHidden.v1";
  const chatBodyEl = $("chess-chat-body");
  const chatToggleEl = $("chess-chat-toggle");
  let chatHidden = readJson(STORAGE_CHAT_HIDDEN) === true;
  let chatUnread = 0;

  function renderChatToggle() {
    chatBodyEl.hidden = chatHidden;
    chatToggleEl.setAttribute("aria-expanded", String(!chatHidden));
    chatToggleEl.classList.toggle("has-unread", chatHidden && chatUnread > 0);
    chatToggleEl.textContent = !chatHidden
      ? chatToggleEl.dataset.hide
      : chatUnread > 0
        ? fill(chatToggleEl.dataset.unreadTpl, { count: chatUnread })
        : chatToggleEl.dataset.show;
  }

  chatToggleEl.addEventListener("click", () => {
    chatHidden = !chatHidden;
    if (!chatHidden) chatUnread = 0;
    writeJson(STORAGE_CHAT_HIDDEN, chatHidden ? true : null);
    renderChatToggle();
    if (!chatHidden) chatLogEl.scrollTop = chatLogEl.scrollHeight;
  });
  renderChatToggle();

  function renderSocial() {
    const online = mode === "online" || mode === "spectate";
    socialEl.hidden = !online;
    // The room is gone once the game is over, and a spectator only reads.
    const canSend = mode === "online" && !gameOver;
    stickersEl.hidden = !canSend;
    chatFormEl.hidden = !canSend;
    renderBans();
  }

  function showSocialError(text) {
    socialErrorEl.textContent = text;
    socialErrorEl.hidden = false;
    clearTimeout(socialErrorTimer);
    socialErrorTimer = setTimeout(() => (socialErrorEl.hidden = true), 3000);
  }

  function addChatLine(line) {
    if (!line || typeof line.text !== "string") return;
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.className = "chess-chat-name " + (line.seat === 0 ? "is-w" : "is-b");
    name.textContent = String(line.name || "") + ":";
    const text = document.createElement("span");
    text.className = "chess-chat-text";
    text.textContent = line.text;
    li.append(name, text);
    chatLogEl.appendChild(li);
    while (chatLogEl.children.length > CHAT_KEEP) chatLogEl.firstElementChild.remove();
    chatLogEl.scrollTop = chatLogEl.scrollHeight;
    if (chatHidden) {
      chatUnread++;
      renderChatToggle();
    }
  }

  // Pops over the edge of the board next to the sender's bar: above the bottom one, below the top.
  function showSticker(seat, stickerId) {
    const file = STICKER_FILES[stickerId];
    if (!file) return;
    const color = seat === 0 ? "w" : "b";
    const bar = bars.bottom.dataset.color === color ? bars.bottom : bars.top;
    const col = boardEl.closest(".chess-board-col");
    const img = document.createElement("img");
    img.src = "/images/games/durak/stickers/" + file;
    img.alt = "";
    img.className = "chess-sticker-pop durak-sticker-pop";
    img.style.left = bar.offsetLeft + 12 + "px";
    img.style.top = bar === bars.bottom ? bar.offsetTop - 62 + "px" : bar.offsetTop + bar.offsetHeight + 6 + "px";
    col.appendChild(img);
    setTimeout(() => img.remove(), STICKER_POP_MS);
  }

  function renderControls() {
    renderSocial();
    renderReport();
    const playing = !gameOver;
    btn.takeback.hidden = mode !== "computer" || !playing;
    btn.takeback.disabled = !canTakeBack();
    btn.offerDraw.hidden = mode !== "online" || !playing;
    btn.resign.hidden = mode === "spectate" || !playing;
    const offer = mode === "online" && serverState ? serverState.drawOffer : null;
    btn.offerDraw.disabled = offer === mySeat || moves.length < 2;
    $("chess-draw-sent").hidden = !(playing && offer === mySeat);
    $("chess-draw-offer").hidden = !(playing && offer === (mySeat ^ 1));
  }

  // The network badge next to a name. Hidden outside online play and after the game ends - the
  // server stops reporting presence once the room is gone.
  function renderNet(bar, color) {
    const el = bar.querySelector(".chess-player-net");
    if (!el) return;
    let p = presence[color];
    const live = (mode === "online" || mode === "spectate") && !gameOver;
    const own = mode === "online" && color === myColor;
    if (!live || (!p && !own)) {
      el.hidden = true;
      return;
    }
    if (own && selfOffline) p = { state: "reconnecting" };
    else if (!p) p = { connected: true };
    const state = p.state || (p.connected ? "online" : "offline");
    el.hidden = false;
    el.dataset.state = state;
    const timeEl = el.querySelector(".chess-player-net-time");
    let title = i18n.net.online;
    timeEl.textContent = "";
    if (state === "reconnecting") title = i18n.net.reconnecting;
    else if (state === "offline") {
      const sec = p.forfeitAt != null ? Math.max(0, Math.ceil((p.forfeitAt - performance.now()) / 1000)) : null;
      if (sec != null) timeEl.textContent = fmtCountdown(sec);
      title = fill(i18n.net.offlineTpl, { s: sec != null ? sec : "?" });
    }
    el.title = title;
    el.setAttribute("aria-label", title);
  }

  function fmtCountdown(sec) {
    return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
  }

  // The opponent's countdown, in the badge and the banner, while somebody is away.
  function renderNetAll() {
    for (const bar of [bars.top, bars.bottom]) renderNet(bar, bar.dataset.color);
    const opp = myColor === "w" ? "b" : "w";
    const op = mode === "online" && !gameOver ? presence[opp] : null;
    const away = !!(op && !op.connected);
    $("chess-opponent-banner").hidden = !away;
    const cd = $("chess-opponent-countdown");
    if (cd) {
      cd.textContent =
        away && op.forfeitAt != null
          ? fill(i18n.net.forfeitTpl, { time: fmtCountdown(Math.max(0, Math.ceil((op.forfeitAt - performance.now()) / 1000))) })
          : "";
    }
    const anyAway = ["w", "b"].some((c) => presence[c] && !presence[c].connected);
    if (anyAway && !gameOver && !netTimer) netTimer = setInterval(renderNetAll, 250);
    else if ((!anyAway || gameOver) && netTimer) {
      clearInterval(netTimer);
      netTimer = null;
    }
  }

  function resetPresence() {
    presence = { w: null, b: null };
    if (netTimer) clearInterval(netTimer);
    netTimer = null;
  }

  function render(animate) {
    renderBoard(animate);
    renderMoves();
    renderPlayers();
    renderStatus();
    renderControls();
  }

  // --- Clocks (online) -------------------------------------------------------------------------
  function fmtClock(ms) {
    const total = Math.max(0, ms);
    if (total < 10000) {
      const s = Math.floor(total / 1000);
      return "0:" + String(s).padStart(2, "0") + "." + Math.floor((total % 1000) / 100);
    }
    const sec = Math.ceil(total / 1000);
    return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
  }

  function clockMs(seat) {
    if (!clockSnap) return 0;
    let ms = clockSnap.remaining[seat];
    if (!gameOver && clockSnap.running === seat) ms -= performance.now() - clockSnap.recvAt;
    return Math.max(0, ms);
  }

  function firstMoveSecondsLeft() {
    if (!clockSnap || !clockSnap.firstMove || clockSnap.firstMoveEndsAt == null || gameOver) return null;
    return Math.max(0, Math.ceil((clockSnap.firstMoveEndsAt - performance.now()) / 1000));
  }

  function renderClocks() {
    const show = (mode === "online" || mode === "spectate") && !!clockSnap;
    for (const bar of [bars.top, bars.bottom]) {
      const el = bar.querySelector(".chess-clock");
      el.hidden = !show;
      if (!show) continue;
      const seat = bar.dataset.color === "w" ? 0 : 1;
      const ms = clockMs(seat);
      el.textContent = fmtClock(ms);
      el.classList.toggle("is-running", !gameOver && clockSnap.running === seat);
      el.classList.toggle("is-low", !gameOver && clockSnap.running === seat && ms < 20000);
    }
  }

  function startClockTimer() {
    if (clockTimer) return;
    clockTimer = setInterval(() => {
      renderClocks();
      if (clockSnap && clockSnap.firstMove) renderStatus();
    }, 100);
  }
  function stopClockTimer() {
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = null;
  }

  // --- Input ------------------------------------------------------------------------------------
  function canMoveNow() {
    if (gameOver || mode === "spectate" || !mode) return false;
    if (mode === "sandbox") return true;
    if (mode === "online" && serverState && serverState.result) return false;
    if (sideToMove() !== myColor) return false;
    if (mode === "computer" && thinking) return false;
    return true;
  }

  // The opponent is to move (or the computer is thinking): what the player does now is a premove.
  function canPremove() {
    if (gameOver || mode === "spectate" || !mode) return false;
    if (mode === "online" && serverState && serverState.result) return false;
    return !canMoveNow();
  }

  function select(sq) {
    selected = sq;
    if (sq < 0) {
      targets = [];
      targetSqs = new Set();
    } else if (canMoveNow()) {
      targets = pos.legalMoves().filter((m) => Chess.moveFrom(m) === sq);
      targetSqs = new Set(targets.map((m) => Chess.moveTo(m)));
    } else {
      targets = [];
      targetSqs = premoveSquares(sq);
    }
    renderBoard(false);
  }

  // Where a piece could go once the opponent has moved (a pawn may also take diagonally - the
  // opponent may yet put something there), plus castling while the right is there. The opponent
  // makes one move: an enemy piece may step out of the way, but only one, and an own piece never
  // leaves its square - taken, it is replaced by the taker. So a line runs through at most one
  // enemy piece and stops on an own one (that square stays: it is the recapture). Whether the move
  // is legal is decided when it is played.
  function premoveSquares(from) {
    const b = displayBoard();
    const p = b[from];
    const out = new Set();
    if (!p) return out;
    const type = Chess.pieceType(p);
    const color = Chess.pieceColor(p);
    const white = color === Chess.WHITE;
    const own = (sq) => !!b[sq] && Chess.pieceColor(b[sq]) === color;
    const add = (sq) => {
      if (!(sq & 0x88) && sq !== from) out.add(sq);
    };
    const ray = (d) => {
      let passed = 0;
      for (let sq = from + d; !(sq & 0x88); sq += d) {
        out.add(sq);
        if (!b[sq]) continue;
        if (own(sq) || ++passed > 1) break;
      }
    };
    if (type === Chess.PAWN) {
      const d = white ? 16 : -16;
      const one = from + d;
      if (!(one & 0x88) && !own(one)) {
        add(one);
        const two = from + 2 * d;
        if (from >> 4 === (white ? 1 : 6) && !own(two) && !(b[one] && b[two])) add(two);
      }
      add(from + d - 1);
      add(from + d + 1);
    } else if (type === Chess.KNIGHT) {
      for (const k of [33, 31, 18, 14, -33, -31, -18, -14]) add(from + k);
    } else if (type === Chess.KING) {
      for (const k of [17, 15, -17, -15, 16, -16, 1, -1]) add(from + k);
      if (white && from === 4) {
        if (pos.castle & 1) add(6);
        if (pos.castle & 2) add(2);
      } else if (!white && from === 116) {
        if (pos.castle & 4) add(118);
        if (pos.castle & 8) add(114);
      }
    } else {
      const diag = [17, 15, -17, -15];
      const line = [16, -16, 1, -1];
      if (type === Chess.BISHOP || type === Chess.QUEEN) diag.forEach(ray);
      if (type === Chess.ROOK || type === Chess.QUEEN) line.forEach(ray);
    }
    return out;
  }

  // The selection's targets belong to the turn they were computed in: a premove's squares are no
  // use once it is the player's move, and the other way round.
  function refreshSelection() {
    if (selected < 0) return;
    if (isOwnPiece(selected)) select(selected);
    else {
      selected = -1;
      targets = [];
      targetSqs = new Set();
    }
  }

  function clearPremoves() {
    if (!premoves.length && selected < 0) return;
    premoves = [];
    selected = -1;
    targets = [];
    targetSqs = new Set();
    renderBoard(false);
  }

  // Called whenever it has just become the player's turn.
  function runPremove() {
    if (!premoves.length || !canMoveNow()) return;
    const next = premoves.shift();
    const candidates = pos.legalMoves().filter((m) => Chess.moveFrom(m) === next.from && Chess.moveTo(m) === next.to);
    const m = candidates.find((c) => !Chess.movePromo(c) || Chess.movePromo(c) === Chess.QUEEN);
    if (!m) {
      premoves = [];
      renderBoard(false);
      return;
    }
    playerMove(m, false);
  }

  // --- Arrows and marks (right button) -------------------------------------------------------
  // Right click on a square marks it, right drag draws an arrow, the same gesture again removes
  // it, any left click on the board clears them all. Shift / Ctrl / Alt pick another colour.
  const SVG_NS = "http://www.w3.org/2000/svg";
  const arrowsSvg = document.createElementNS(SVG_NS, "svg");
  arrowsSvg.setAttribute("viewBox", "0 0 800 800");
  arrowsSvg.setAttribute("class", "chess-arrows");
  arrowsSvg.setAttribute("aria-hidden", "true");
  boardEl.parentElement.appendChild(arrowsSvg);
  const ARROW_COLORS = { o: "rgba(255, 170, 0, 0.8)", g: "rgba(30, 160, 60, 0.8)", r: "rgba(225, 40, 40, 0.8)", b: "rgba(40, 120, 235, 0.8)" };
  const MARK_COLORS = { o: "rgba(235, 97, 80, 0.75)", g: "rgba(30, 160, 60, 0.6)", r: "rgba(225, 40, 40, 0.65)", b: "rgba(40, 120, 235, 0.6)" };
  const arrows = new Map(); // "from-to" -> { from, to, color }
  const marks = new Map(); // sq -> color
  let rightDrag = null; // { from, to, color, pointerId }

  function arrowColor(e) {
    if (e.shiftKey) return "g";
    if (e.ctrlKey || e.metaKey) return "r";
    if (e.altKey) return "b";
    return "o";
  }

  function squareCenter(sq) {
    const file = sq & 7;
    const rank = sq >> 4;
    const col = orientation === "w" ? file : 7 - file;
    const row = orientation === "w" ? 7 - rank : rank;
    return [col * 100 + 50, row * 100 + 50];
  }

  function svgEl(name, attrs) {
    const el = document.createElementNS(SVG_NS, name);
    for (const k of Object.keys(attrs)) el.setAttribute(k, attrs[k]);
    return el;
  }

  // A knight's jump is drawn as an L, long leg first, like the move itself.
  function drawArrow(from, to, color, preview) {
    const start = squareCenter(from);
    const end = squareCenter(to);
    const df = Math.abs((to & 7) - (from & 7));
    const dr = Math.abs((to >> 4) - (from >> 4));
    const pts = [start];
    if ((df === 1 && dr === 2) || (df === 2 && dr === 1)) {
      pts.push(dr === 2 ? [start[0], end[1]] : [end[0], start[1]]);
    }
    const last = pts[pts.length - 1];
    const len = Math.hypot(end[0] - last[0], end[1] - last[1]) || 1;
    const ux = (end[0] - last[0]) / len;
    const uy = (end[1] - last[1]) / len;
    const HEAD = 38;
    const HALF = 24;
    const tip = [end[0] - ux * 6, end[1] - uy * 6];
    const base = [tip[0] - ux * HEAD, tip[1] - uy * HEAD];
    pts.push(base);
    const fillColor = ARROW_COLORS[color];
    const g = svgEl("g", { opacity: preview ? "0.6" : "1" });
    g.appendChild(
      svgEl("polyline", {
        points: pts.map((p) => p.join(",")).join(" "),
        fill: "none",
        stroke: fillColor,
        "stroke-width": "17",
        "stroke-linejoin": "round",
      })
    );
    g.appendChild(
      svgEl("polygon", {
        points: [tip, [base[0] - uy * HALF, base[1] + ux * HALF], [base[0] + uy * HALF, base[1] - ux * HALF]]
          .map((p) => p.join(","))
          .join(" "),
        fill: fillColor,
      })
    );
    arrowsSvg.appendChild(g);
  }

  function renderArrows() {
    arrowsSvg.textContent = "";
    for (const [sq, color] of marks) {
      const [cx, cy] = squareCenter(sq);
      arrowsSvg.appendChild(svgEl("rect", { x: cx - 50, y: cy - 50, width: 100, height: 100, fill: MARK_COLORS[color] }));
    }
    for (const a of arrows.values()) drawArrow(a.from, a.to, a.color, false);
    if (rightDrag && rightDrag.to >= 0 && rightDrag.to !== rightDrag.from) drawArrow(rightDrag.from, rightDrag.to, rightDrag.color, true);
  }

  function clearAnnotations() {
    if (!arrows.size && !marks.size) return;
    arrows.clear();
    marks.clear();
    renderArrows();
  }

  function finishRightDrag(to) {
    const d = rightDrag;
    rightDrag = null;
    if (to >= 0) {
      if (to === d.from) {
        if (marks.get(to) === d.color) marks.delete(to);
        else marks.set(to, d.color);
      } else {
        const key = d.from + "-" + to;
        if (arrows.has(key) && arrows.get(key).color === d.color) arrows.delete(key);
        else arrows.set(key, { from: d.from, to, color: d.color });
      }
    }
    renderArrows();
  }

  boardEl.addEventListener("contextmenu", (e) => e.preventDefault());

  function squareFromPoint(x, y) {
    const el = document.elementFromPoint(x, y);
    const sqEl = el && el.closest ? el.closest(".chess-sq") : null;
    return sqEl && boardEl.contains(sqEl) ? Number(sqEl.dataset.sq) : -1;
  }

  function isOwnPiece(sq) {
    const p = displayBoard()[sq];
    return !!p && colorOfSide(Chess.pieceColor(p)) === myColor;
  }

  let drag = null; // { from, startX, startY, ghost, wasSelected, pointerId }
  let hoverSq = -1;

  function setHover(sq) {
    if (hoverSq === sq) return;
    if (hoverSq >= 0 && squareEls[hoverSq]) squareEls[hoverSq].classList.remove("is-hover");
    hoverSq = sq;
    if (sq >= 0 && squareEls[sq]) squareEls[sq].classList.add("is-hover");
  }

  function endDrag() {
    if (!drag) return;
    if (drag.ghost) drag.ghost.remove();
    const src = squareEls[drag.from] && squareEls[drag.from].querySelector(".chess-piece");
    if (src) src.classList.remove("is-dragging-source");
    setHover(-1);
    drag = null;
  }

  boardEl.addEventListener("pointerdown", (e) => {
    const sq = squareFromPoint(e.clientX, e.clientY);
    if (e.button === 2) {
      e.preventDefault();
      // The right button first takes back queued premoves; only with none queued does it draw.
      if (premoves.length) {
        clearPremoves();
        return;
      }
      if (sq < 0 || drag) return;
      rightDrag = { from: sq, to: sq, color: arrowColor(e), pointerId: e.pointerId };
      try {
        boardEl.setPointerCapture(e.pointerId);
      } catch (_) {
        /* capture is a nicety */
      }
      return;
    }
    if (e.button !== 0 || !promotionEl.hidden) return;
    if (reviewing()) setView(null);
    clearAnnotations();
    if (sq < 0 || (!canMoveNow() && !canPremove())) return;
    e.preventDefault();
    if (selected >= 0 && targetSqs.has(sq)) {
      tryMove(selected, sq, true);
      return;
    }
    if (!isOwnPiece(sq)) {
      if (canPremove()) clearPremoves();
      else select(-1);
      return;
    }
    const wasSelected = selected === sq;
    select(sq);
    drag = { from: sq, startX: e.clientX, startY: e.clientY, ghost: null, wasSelected, pointerId: e.pointerId };
    try {
      boardEl.setPointerCapture(e.pointerId);
    } catch (_) {
      /* capture is a nicety */
    }
  });

  boardEl.addEventListener("pointermove", (e) => {
    if (rightDrag && e.pointerId === rightDrag.pointerId) {
      const to = squareFromPoint(e.clientX, e.clientY);
      if (to !== rightDrag.to) {
        rightDrag.to = to;
        renderArrows();
      }
      return;
    }
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.ghost) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) return;
      const src = squareEls[drag.from].querySelector(".chess-piece");
      if (!src) return;
      const size = squareEls[drag.from].getBoundingClientRect().width;
      const ghost = document.createElement("div");
      ghost.className = "chess-drag " + (src.classList.contains("is-w") ? "is-w" : "is-b");
      ghost.style.width = ghost.style.height = size + "px";
      ghost.style.fontSize = size * 0.82 + "px";
      ghost.textContent = src.textContent;
      ghost.dataset.piece = src.dataset.piece || "";
      document.body.appendChild(ghost);
      src.classList.add("is-dragging-source");
      drag.ghost = ghost;
    }
    drag.ghost.style.left = e.clientX + "px";
    drag.ghost.style.top = e.clientY + "px";
    setHover(squareFromPoint(e.clientX, e.clientY));
  });

  boardEl.addEventListener("pointerup", (e) => {
    if (rightDrag && e.pointerId === rightDrag.pointerId) {
      finishRightDrag(squareFromPoint(e.clientX, e.clientY));
      return;
    }
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag;
    const dest = d.ghost ? squareFromPoint(e.clientX, e.clientY) : -1;
    endDrag();
    if (d.ghost) {
      if (dest >= 0 && dest !== d.from && targetSqs.has(dest)) tryMove(d.from, dest, false);
      else renderBoard(false);
      return;
    }
    if (d.wasSelected) select(-1); // a second click on the selected piece puts it down
  });

  boardEl.addEventListener("pointercancel", () => {
    endDrag();
    rightDrag = null;
    renderBoard(false);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      clearPremoves();
      clearAnnotations();
      return;
    }
    // Left / right step through the moves on this page's board, Home / End jump to either end.
    if (!mode || !moves.length || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.target.closest && e.target.closest("input, textarea, select, [contenteditable]")) return;
    const at = reviewing() ? viewPly : moves.length;
    let to = null;
    if (e.key === "ArrowLeft") to = at - 1;
    else if (e.key === "ArrowRight") to = at + 1;
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = moves.length;
    else return;
    e.preventDefault();
    setView(Math.max(0, to));
  });

  function tryMove(from, to, animate) {
    if (!canMoveNow()) {
      if (canPremove()) {
        premoves.push({ from, to });
        selected = -1;
        targets = [];
        targetSqs = new Set();
        renderBoard(false);
      }
      return;
    }
    const candidates = targets.filter((m) => Chess.moveFrom(m) === from && Chess.moveTo(m) === to);
    if (!candidates.length) return;
    if (candidates.length === 1) {
      playerMove(candidates[0], animate);
      return;
    }
    // A promotion: one candidate per piece.
    const box = promotionEl.querySelector(".chess-promotion-pieces");
    box.textContent = "";
    for (const type of [Chess.QUEEN, Chess.ROOK, Chess.BISHOP, Chess.KNIGHT]) {
      const m = candidates.find((c) => Chess.movePromo(c) === type);
      if (!m) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chess-piece-choice is-" + myColor;
      b.dataset.piece = TYPE_CHAR[type];
      b.textContent = GLYPH[TYPE_CHAR[type]];
      b.addEventListener("click", () => {
        promotionEl.hidden = true;
        playerMove(m, animate);
      });
      box.appendChild(b);
    }
    promotionEl.hidden = false;
  }

  promotionEl.addEventListener("click", (e) => {
    if (e.target === promotionEl) {
      promotionEl.hidden = true;
      select(-1);
    }
  });

  // Plays a legal move on the local board. Returns the SAN.
  function applyLocal(m) {
    const san = pos.san(m);
    const flags = Chess.moveFlags(m);
    pos.makeMove(m);
    moves.push(Chess.moveToUci(m));
    sans.push(san);
    // One sound per move, the most telling one: check over capture over castling.
    if (pos.inCheck()) playSound(SOUND.check);
    else if (flags & Chess.FLAG_CAPTURE) playSound(SOUND.capture);
    else if (flags & Chess.FLAG_CASTLE) playSound(SOUND.castle);
    else playSound(SOUND.move);
    return san;
  }

  function playerMove(m, animate) {
    viewPly = null;
    selected = -1;
    targets = [];
    targetSqs = new Set();
    const uci = Chess.moveToUci(m);
    applyLocal(m);
    if (mode === "computer") {
      saveComputerGame();
      render(animate);
      if (!checkComputerOver()) computerTurn();
    } else if (mode === "online") {
      render(animate);
      client.send("move", { move: { uci } });
    } else if (mode === "sandbox") {
      // Free play: whoever is to move next is "the player".
      myColor = sideToMove();
      $("chess-sandbox-reset").hidden = false;
      render(animate);
    }
  }

  // --- Against the computer ------------------------------------------------------------------
  function tierOf(l) {
    const tiers = ($("chess-levels").dataset.tiers || "").split("|");
    return tiers[Math.min(tiers.length - 1, Math.floor((l - 1) / 2))] || "";
  }

  function renderSetup() {
    for (const b of document.querySelectorAll("#chess-levels [data-level]")) {
      b.setAttribute("aria-checked", String(Number(b.dataset.level) === level));
    }
    for (const b of document.querySelectorAll("#chess-colors [data-color]")) {
      b.setAttribute("aria-checked", String(b.dataset.color === chosenColor));
    }
    $("chess-level-value").textContent = String(level);
    $("chess-level-tier").textContent = "· " + tierOf(level);
    const best = Number(readJson(STORAGE_BEST)) || 0;
    const bestEl = $("chess-best-level");
    bestEl.hidden = !best;
    if (best) bestEl.textContent = fill(bestEl.dataset.tpl, { level: best });
    const saved = loadSavedGame();
    $("chess-resume-computer").hidden = !saved;
    const ratingEl = $("chess-my-rating");
    if (ratingEl) ratingEl.textContent = myRating === null ? ratingEl.dataset.new : String(myRating);
  }

  function loadSavedGame() {
    const saved = readJson(STORAGE_GAME);
    if (!saved || !Array.isArray(saved.moves) || !saved.level || (saved.color !== "w" && saved.color !== "b")) return null;
    const p = Chess.replay(saved.moves);
    if (!p || p.status()) return null;
    return saved;
  }

  function saveComputerGame() {
    writeJson(STORAGE_GAME, gameOver ? null : { level, color: myColor, moves });
  }

  function getWorker() {
    if (worker) return worker;
    const enc = encodeURIComponent;
    const src = root.dataset.workerSrc;
    const url = src + (src.includes("?") ? "&" : "?") + "engine=" + enc(root.dataset.engineSrc) + "&ai=" + enc(root.dataset.aiSrc);
    worker = new Worker(url);
    worker.onmessage = (e) => onComputerMove(e.data);
    worker.onerror = (e) => {
      // A broken worker must not freeze the game: answer with any legal move instead.
      console.error("[chess] computer worker failed:", e.message || e);
      worker = null;
      const legal = pos.legalMoves();
      if (legal.length) onComputerMove({ type: "move", id: thinkId, uci: Chess.moveToUci(legal[Math.floor(Math.random() * legal.length)]), ms: 0 });
    };
    return worker;
  }

  function computerTurn() {
    if (gameOver || sideToMove() === myColor) return;
    thinking = true;
    const id = ++thinkId;
    thinkStartedAt = performance.now();
    render(false);
    getWorker().postMessage({ type: "think", id, level, moves: moves.slice() });
  }
  let thinkStartedAt = 0;

  function onComputerMove(msg) {
    if (!msg || msg.type !== "move" || msg.id !== thinkId || mode !== "computer") return;
    // The quick levels answer in a few milliseconds; a pause makes the reply readable as a move.
    const minDelay = 350 + Math.random() * 350;
    const wait = Math.max(0, minDelay - (performance.now() - thinkStartedAt));
    const id = msg.id;
    setTimeout(() => {
      if (id !== thinkId || mode !== "computer" || gameOver) return;
      thinking = false;
      const m = msg.uci ? pos.findUci(msg.uci) : 0;
      if (!m) {
        render(false);
        return;
      }
      applyLocal(m);
      saveComputerGame();
      refreshSelection();
      render(true);
      if (!checkComputerOver()) runPremove();
    }, wait);
  }

  function checkComputerOver() {
    const st = pos.status();
    if (!st) return false;
    const winner = st.winner == null ? null : colorOfSide(st.winner);
    finishComputer(winner, st.result);
    return true;
  }

  function finishComputer(winner, reason) {
    gameOver = true;
    premoves = [];
    thinking = false;
    thinkId++;
    saveComputerGame();
    let extra = "";
    if (winner === myColor) {
      const best = Number(readJson(STORAGE_BEST)) || 0;
      if (level > best) {
        writeJson(STORAGE_BEST, level);
        extra = fill(i18n.newBestLevelTpl, { level });
      }
    }
    const outcome = winner == null ? "draw" : winner === myColor ? "win" : "lose";
    showResult(outcome, i18n[outcome === "draw" ? "draw" : outcome === "win" ? "youWin" : "youLose"], reason, extra, winner);
  }

  function canTakeBack() {
    if (mode !== "computer" || gameOver) return false;
    // At least one of the player's own moves must be on the board.
    const firstMine = myColor === "w" ? 0 : 1;
    return moves.length > firstMine;
  }

  btn.takeback.addEventListener("click", () => {
    if (!canTakeBack()) return;
    thinkId++; // drop a reply that is still being computed
    thinking = false;
    // Back to the position before the player's last move.
    const mineParity = myColor === "w" ? 0 : 1;
    let n = moves.length - 1;
    while (n >= 0 && n % 2 !== mineParity) n--;
    moves = moves.slice(0, Math.max(0, n));
    premoves = [];
    rebuildFromMoves();
    saveComputerGame();
    render(false);
  });

  function rebuildFromMoves() {
    const p = new Chess.Position();
    const s = [];
    for (const u of moves) {
      const m = p.findUci(u);
      if (!m) break;
      s.push(p.san(m));
      p.makeMove(m);
    }
    pos = p;
    sans = s;
    moves = moves.slice(0, s.length);
    viewPly = null;
    selected = -1;
    targets = [];
    targetSqs = new Set();
  }

  function startComputer(saved) {
    mode = "computer";
    premoves = [];
    arrows.clear();
    marks.clear();
    gameOver = false;
    thinking = false;
    thinkId++;
    if (saved) {
      level = saved.level;
      myColor = saved.color;
      moves = saved.moves.slice();
    } else {
      myColor = chosenColor === "r" ? (Math.random() < 0.5 ? "w" : "b") : chosenColor;
      moves = [];
      writeJson(STORAGE_SETTINGS, { level, color: chosenColor });
    }
    rebuildFromMoves();
    orientation = myColor;
    const opp = myColor === "w" ? "b" : "w";
    names = { [myColor]: myName, [opp]: fill(i18n.computerTpl, { level }) };
    avatars = { [myColor]: myAvatar, [opp]: "" };
    ratings = { w: undefined, b: undefined };
    resetPresence();
    clockSnap = null;
    hideResult();
    promotionEl.hidden = true;
    $("chess-opponent-banner").hidden = true;
    buildSquares();
    showScreen("game");
    saveComputerGame();
    render(false);
    computerTurn();
  }

  // --- Online -------------------------------------------------------------------------------------
  function syncFromServer(state, animate) {
    serverState = state;
    const target = state.moves || [];
    const same = target.length === moves.length && target.every((u, i) => u === moves[i]);
    const oneMore = !same && target.length === moves.length + 1 && moves.every((u, i) => u === target[i]);
    if (oneMore) {
      const m = pos.findUci(target[target.length - 1]);
      if (m) applyLocal(m);
      else {
        moves = target.slice();
        rebuildFromMoves();
      }
    } else if (!same) {
      moves = target.slice();
      rebuildFromMoves();
    }
    // The server's notation is the record; ours only stood in for the move just played.
    if (Array.isArray(state.sans) && state.sans.length === moves.length) sans = state.sans.slice();
    const c = state.clock || {};
    clockSnap = {
      remaining: c.remaining || [0, 0],
      running: c.running,
      firstMove: !!c.firstMove,
      recvAt: performance.now(),
      firstMoveEndsAt: null,
    };
    if (c.firstMove && lastDeadline && typeof lastDeadline.at === "number" && typeof state.serverNow === "number") {
      clockSnap.firstMoveEndsAt = performance.now() + (lastDeadline.at - state.serverNow);
    }
    startClockTimer();
    refreshSelection();
    render(animate && oneMore);
    if (premoves.length && !state.result) runPremove();
  }
  let lastDeadline = null;

  function enterGame(newMode) {
    mode = newMode;
    chatLogEl.textContent = "";
    chatInputEl.value = "";
    chatUnread = 0;
    renderChatToggle();
    $("chess-unrated-badge").hidden = true;
    resetPresence();
    resetReports();
    premoves = [];
    arrows.clear();
    marks.clear();
    gameOver = false;
    moves = [];
    rebuildFromMoves();
    hideResult();
    promotionEl.hidden = true;
    $("chess-opponent-banner").hidden = true;
    buildSquares();
    showScreen("game");
  }

  function onlinePanel(which) {
    for (const [id, name] of [
      ["chess-online-idle", "idle"],
      ["chess-online-queued", "queued"],
      ["chess-online-invite", "invite"],
    ]) {
      const el = $(id);
      if (el) el.hidden = which !== name;
    }
  }

  // --- Invite links -----------------------------------------------------------------------------
  // The host's side: create (rated or not), show and copy the link, cancel. The server keeps the
  // invite through a reload and re-announces it ("inviteCreated") when the host's page returns.
  const inviteCard = $("chess-invite-card");
  let inviteLink = "";

  function wireInvites() {
    client.on("inviteCreated", (msg) => {
      inviteLink = location.origin + "/games/chess?invite=" + encodeURIComponent(msg.code);
      $("chess-invite-link").value = inviteLink;
      const terms = $("chess-invite-waiting-terms");
      terms.textContent = msg.rated ? terms.dataset.rated : terms.dataset.unrated;
      if (inMenu()) {
        onlinePanel("invite");
        menuView("online");
      }
    });
    // Somebody took the link (the server dropped the invite as it paired us): it is spent.
    client.on("matchFound", () => {
      inviteLink = "";
    });
    client.on("inviteClosed", () => {
      inviteLink = "";
      if (inMenu()) onlinePanel("idle");
    });
    $("chess-invite-create").addEventListener("click", () => {
      client.send("createInvite", { rated: $("chess-invite-rated").checked });
    });
    $("chess-invite-cancel").addEventListener("click", () => client.send("cancelInvite"));
    $("chess-invite-copy").addEventListener("click", () => {
      const b = $("chess-invite-copy");
      const label = b.dataset.label || b.textContent;
      b.dataset.label = label;
      const done = () => {
        b.textContent = b.dataset.copied;
        setTimeout(() => (b.textContent = label), 1500);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(inviteLink).then(done, () => selectLink());
      else selectLink();
    });
    function selectLink() {
      const input = $("chess-invite-link");
      input.focus();
      input.select();
    }

    // The guest's side: the page was opened on a link. Ask who sent it, show it, join on a click.
    if (!inviteCard) return;
    const code = inviteCard.dataset.code;
    const errEl = $("chess-invite-error");
    const showError = (text) => {
      errEl.textContent = text;
      errEl.hidden = !text;
    };
    // A used or dead link must not come back on a reload.
    const forgetLink = () => {
      if (inviteCard) inviteCard.hidden = true;
      const url = new URL(location.href);
      if (url.searchParams.has("invite")) {
        url.searchParams.delete("invite");
        history.replaceState(history.state, "", url.pathname + url.search + url.hash);
      }
    };
    client.on("_open", () => {
      if (!inviteCard.hidden && inMenu()) client.send("peekInvite", { code });
    });
    client.on("invite", (msg) => {
      if (msg.code !== code) return;
      if (msg.own) {
        forgetLink();
        return;
      }
      $("chess-invite-loading").hidden = true;
      $("chess-invite-ready").hidden = false;
      const from = $("chess-invite-from");
      from.textContent = fill(from.dataset.tpl, { name: (msg.host && msg.host.displayName) || "" });
      const terms = $("chess-invite-terms");
      terms.textContent = msg.rated ? terms.dataset.rated : terms.dataset.unrated;
      const img = $("chess-invite-avatar");
      const av = msg.host && msg.host.avatarUrl;
      if (typeof av === "string" && /^https:\/\//.test(av)) {
        img.src = av;
        img.hidden = false;
      }
      showError("");
    });
    client.on("error", (msg) => {
      const e = msg && msg.error;
      if (inviteCard.hidden) return;
      if (e === "invite-not-found") {
        $("chess-invite-loading").hidden = true;
        $("chess-invite-ready").hidden = true;
        showError(errEl.dataset.invalid);
      } else if (e === "host-away") {
        $("chess-invite-accept").disabled = false;
        showError(errEl.dataset.away);
      } else if (e === "own-invite") {
        forgetLink();
      }
    });
    client.on("matchFound", forgetLink);
    $("chess-invite-accept").addEventListener("click", () => {
      $("chess-invite-accept").disabled = true;
      showError("");
      client.send("joinInvite", { code });
    });
  }

  // The menu: the board back at the start, free for either side to move.
  function backToSetup() {
    // Leaving a reviewed game: the address goes back to the page's own.
    if (mode === "review" && /\/games\/chess\/game\//.test(location.pathname)) history.replaceState(null, "", "/games/chess");
    mode = "sandbox";
    gameId = null;
    gameOver = false;
    thinking = false;
    thinkId++;
    stopClockTimer();
    serverState = null;
    clockSnap = null;
    premoves = [];
    arrows.clear();
    marks.clear();
    moves = [];
    rebuildFromMoves();
    orientation = "w";
    myColor = "w";
    names = { w: "", b: "" };
    avatars = { w: "", b: "" };
    ratings = { w: undefined, b: undefined };
    resetPresence();
    hideResult();
    promotionEl.hidden = true;
    $("chess-opponent-banner").hidden = true;
    $("chess-sandbox-reset").hidden = true;
    onlinePanel(inviteLink ? "invite" : "idle");
    menuView(inviteLink ? "online" : "home");
    renderSetup();
    buildSquares();
    showScreen("setup");
    render(false);
  }

  function reasonText(reason) {
    return (reason && i18n.reason[reason]) || "";
  }

  function finishOnline(msg) {
    gameOver = true;
    premoves = [];
    renderNetAll();
    const reason = msg.reason || (serverState && serverState.result && serverState.result.reason) || "";
    let title;
    let outcome;
    if (msg.result === "aborted") [title, outcome] = [i18n.aborted, "neutral"];
    else if (msg.result === "draw") [title, outcome] = [i18n.draw, "draw"];
    // A spectator has no side: the result is said by colour (seat 0 plays white).
    else if (mode === "spectate") [title, outcome] = [msg.winnerSeat === 0 ? i18n.whiteWins : i18n.blackWins, "neutral"];
    else if (msg.winnerSeat === mySeat) [title, outcome] = [i18n.youWin, "win"];
    else [title, outcome] = [i18n.youLose, "lose"];
    const extra = typeof msg.ratingDelta === "number" ? fill(i18n.ratingTpl, { delta: (msg.ratingDelta >= 0 ? "+" : "") + msg.ratingDelta }) : "";
    const winner = msg.winnerSeat === 0 ? "w" : msg.winnerSeat === 1 ? "b" : null;
    showResult(msg.result === "aborted" ? "neutral" : outcome, title, msg.result === "aborted" ? "abort" : reason, extra, winner);
  }

  // The result is said twice: large over the board when the game ends (closable, to look at the
  // final position), and in the side panel, where it stays until the next game.
  function hideResult() {
    resultEl.hidden = true;
    overlayEl.hidden = true;
  }

  // outcome: win | lose | draw | neutral (a spectator, or an aborted game); reason: the key of
  // i18n.reason; winner: "w" | "b" | null.
  function showResult(outcome, title, reasonKey, extra, winner) {
    const reason = reasonText(reasonKey);
    const art = window.ChessEndArt ? window.ChessEndArt.pick(outcome, reasonKey, winner) : null;
    playSound(SOUND[art ? art.sound : "end"] || SOUND.end);
    viewPly = null; // the game is over: the board shows how it ended
    for (const [prefix, root] of [
      ["chess-result", resultEl],
      ["chess-overlay", overlayEl],
    ]) {
      root.dataset.outcome = outcome;
      $(prefix + "-title").textContent = title;
      $(prefix + "-reason").textContent = reason;
      $(prefix + "-extra").textContent = extra || "";
    }
    const icon = $("chess-overlay-icon");
    if (art) window.ChessEndArt.draw(icon, art, myColor);
    else icon.textContent = "♟";
    $("chess-overlay-again").hidden = mode === "spectate";
    btn.playAgain.hidden = mode === "spectate";
    resultEl.hidden = false;
    overlayEl.hidden = false;
    setStatus("", false);
    render(false);
    renderClocks();
  }

  function setupOnline() {
    if (!wsPath || !window.createQuickMatchClient) {
      // No online play (a guest): the viewers' pile is never fed, so put it in its empty state,
      // which hides it - otherwise its caption hangs in the margin on its own.
      if (window.initSpectatorCluster) window.initSpectatorCluster();
      return;
    }
    client = window.createQuickMatchClient(wsPath);
    if (!embedRoom) {
      window.wireQuickMatchQueueDisplay(client, { countEl: $("chess-queue-count"), timeEl: $("chess-queue-time") });
      // Watching goes through the /games/watch hub, which opens exactly the game clicked.
      window.wireQuickMatchLobby(client, { watchHref: (r) => "/games/watch?game=chess&room=" + encodeURIComponent(r.id) });
      window.wireQuickMatchReadyCheck(client);
      window.wireQuickMatchSpectating(client, {
        badgeEl: $("chess-spectating-badge"),
        stopBtn: $("chess-stop-watching-btn"),
        // The server evicts spectators the moment a game ends; a finished game stays on the board
        // with its result until the viewer leaves through the menu button.
        onExit: () => {
          if (mode === "spectate" && !gameOver) backToSetup();
        },
      });
    }
    wireSpectators();

    client.on("matched", (msg) => {
      gameId = typeof msg.gameId === "string" ? msg.gameId : null;
      mySeat = msg.youAreSeat;
      myColor = mySeat === 0 ? "w" : "b";
      orientation = myColor;
      const opp = myColor === "w" ? "b" : "w";
      names = { [myColor]: myName, [opp]: (msg.opponent && msg.opponent.displayName) || "" };
      avatars = { [myColor]: myAvatar, [opp]: "" };
      ratings = { w: undefined, b: undefined };
      lastDeadline = msg.deadline || null;
      enterGame("online");
      $("chess-unrated-badge").hidden = msg.rated !== false;
      render(false);
    });

    client.on("state", (msg) => {
      lastDeadline = msg.deadline || null;
      if (msg.spectating && mode !== "spectate") {
        mySeat = -1;
        myColor = null;
        orientation = "w";
        const players = msg.players || [];
        names = { w: (players[0] && players[0].displayName) || "", b: (players[1] && players[1].displayName) || "" };
        avatars = { w: "", b: "" };
        ratings = { w: undefined, b: undefined };
        enterGame("spectate");
      }
      if (mode !== "online" && mode !== "spectate") return;
      syncFromServer(msg.state, true);
    });

    // Seat 0 is white. Arrives a moment after the game starts (the server looks the profiles up).
    client.on("playersInfo", (msg) => {
      if ((mode !== "online" && mode !== "spectate") || !Array.isArray(msg.players)) return;
      msg.players.forEach((p, seat) => {
        const color = seat === 0 ? "w" : "b";
        if (!p) return;
        if (p.displayName) names[color] = p.displayName;
        avatars[color] = typeof p.avatarUrl === "string" && /^https:\/\//.test(p.avatarUrl) ? p.avatarUrl : "";
        ratings[color] = typeof p.rating === "number" ? p.rating : null;
      });
      renderPlayers();
    });

    client.on("gameOver", (msg) => {
      if (mode !== "online") return;
      // The new ratings, so the bars agree with the result. A two-player game is zero-sum, and a
      // first rated game starts from the hidden 300 (realtime/durakElo.js's DEFAULT_RATING).
      if (typeof msg.ratingDelta === "number") {
        const opp = myColor === "w" ? "b" : "w";
        if (ratings[myColor] !== undefined) ratings[myColor] = (ratings[myColor] == null ? 300 : ratings[myColor]) + msg.ratingDelta;
        if (ratings[opp] !== undefined) ratings[opp] = (ratings[opp] == null ? 300 : ratings[opp]) - msg.ratingDelta;
        myRating = (myRating == null ? 300 : myRating) + msg.ratingDelta;
      }
      finishOnline(msg);
    });

    // The rating table is drawn with the page; a game ending changes it, so it is fetched again
    // then - after the player's own game, and when a game drops off the live list (the server
    // saves the new ratings before it takes the room off the list).
    let refreshTimer = null;
    function refreshLeaderboard() {
      if (!$("chess-leaderboard")) return;
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        fetch("/games/chess/leaderboard", { credentials: "same-origin" })
          .then((r) => (r.ok ? r.text() : null))
          .then((html) => {
            const el = $("chess-leaderboard");
            if (html && el) el.outerHTML = html;
          })
          .catch(() => {});
      }, 300);
    }
    client.on("gameOver", refreshLeaderboard);
    let liveRoomIds = null;
    client.on("lobbyState", (msg) => {
      const ids = new Set((msg.playingRooms || []).map((r) => r.id));
      if (liveRoomIds && [...liveRoomIds].some((id) => !ids.has(id))) refreshLeaderboard();
      liveRoomIds = ids;
    });

    client.on("spectatorGameOver", (msg) => {
      if (mode === "spectate" && !gameOver) finishOnline(msg);
    });

    client.on("error", (msg) => {
      const e = msg && msg.error;
      // A move the server refused (late, or our picture was stale): back to its state.
      if (mode === "online" && serverState && (e === "illegal-move" || e === "not-your-turn" || e === "game-over")) {
        syncFromServer(serverState, false);
      }
      if (e) console.warn("[chess] server:", e);
    });

    client.on("sticker", (msg) => {
      if (mode === "online" || mode === "spectate") showSticker(msg.seat, msg.stickerId);
    });
    client.on("chat", (msg) => {
      if (mode === "online" || mode === "spectate") addChatLine(msg);
    });
    client.on("chatHistory", (msg) => {
      if ((mode !== "online" && mode !== "spectate") || !Array.isArray(msg.lines)) return;
      chatLogEl.textContent = "";
      chatUnread = 0;
      msg.lines.forEach(addChatLine);
    });
    client.on("error", (msg) => {
      const e = msg && msg.error;
      if (e === "chat-rate-limited" || e === "sticker-rate-limited") showSocialError(socialErrorEl.dataset.rate);
      if (e === "chat-banned" || e === "online-banned") {
        const kind = e === "chat-banned" ? "chat" : "online";
        bans[kind] = msg.until || "forever";
        if (kind === "chat") showSocialError(banText("chat", bans.chat));
        else if (inMenu()) {
          onlinePanel("idle");
          menuView("online");
        }
        renderBans();
      }
    });
    for (const b of stickersEl.querySelectorAll("[data-sticker-id]")) {
      b.addEventListener("click", () => {
        if (mode === "online" && !gameOver) client.send("sticker", { stickerId: b.dataset.stickerId });
        b.blur();
      });
    }
    chatFormEl.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = chatInputEl.value.trim();
      if (!text || mode !== "online" || gameOver) return;
      client.send("chat", { text });
      chatInputEl.value = "";
    });

    // Seat 0 is white. forfeitAt is the server's clock: carried over to ours through serverNow.
    client.on("presence", (msg) => {
      if ((mode !== "online" && mode !== "spectate") || !Array.isArray(msg.players)) return;
      const now = performance.now();
      msg.players.forEach((p, seat) => {
        if (!p) return;
        const forfeitAt =
          !p.connected && typeof p.forfeitAt === "number" && typeof msg.serverNow === "number"
            ? now + (p.forfeitAt - msg.serverNow)
            : null;
        presence[seat === 0 ? "w" : "b"] = { connected: !!p.connected, forfeitAt };
      });
      renderNetAll();
    });
    client.on("_close", () => {
      selfOffline = true;
      renderNetAll();
    });
    client.on("_open", () => {
      selfOffline = false;
      renderNetAll();
    });

    if (!embedRoom) {
      wireInvites();
      client.on("queued", () => onlinePanel("queued"));
      client.on("matchCancelled", () => onlinePanel("idle"));
      $("chess-queue-button").addEventListener("click", () => {
        onlinePanel("queued");
        client.send("queue");
      });
      $("chess-cancel-queue").addEventListener("click", () => {
        client.send("cancelQueue");
        onlinePanel("idle");
      });
    } else {
      window.wireQuickMatchEmbeddedSpectator(client, { roomId: embedRoom });
    }
    client.connect();
  }

  // --- Admin bans (db/gameBansRepo.js) -------------------------------------------------------------
  // The page knows the visitor's bans from the server's render (data-ban-*), and the socket repeats
  // them as "online-banned" / "chat-banned" errors when one bites, with the end date.
  const bans = { online: root.dataset.banOnline || "", chat: root.dataset.banChat || "" };

  function banText(kind, until) {
    const when =
      !until || until === "forever"
        ? i18n.ban.forever
        : fill(i18n.ban.untilTpl, { date: new Date(until).toLocaleString(document.documentElement.lang || undefined, { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) });
    return fill(kind === "online" ? i18n.ban.onlineTpl : i18n.ban.chatTpl, { until: when });
  }

  // A ban that has run out while the page was open no longer counts.
  function banActive(kind) {
    const v = bans[kind];
    if (!v) return false;
    if (v === "forever") return true;
    if (new Date(v).getTime() > Date.now()) return true;
    bans[kind] = "";
    return false;
  }

  function renderBans() {
    const notice = $("chess-ban-notice");
    if (!notice) return;
    const online = banActive("online");
    notice.hidden = !online;
    if (online) notice.textContent = banText("online", bans.online);
    const queueBtn = $("chess-queue-button");
    const inviteBtn = $("chess-invite-create");
    if (queueBtn) queueBtn.disabled = online;
    if (inviteBtn) inviteBtn.disabled = online;
    const chatInput = $("chess-chat-input");
    if (chatInput) {
      const chat = banActive("chat");
      chatInput.disabled = chat;
      chatInput.placeholder = chat ? banText("chat", bans.chat) : chatInput.getAttribute("aria-label");
    }
  }

  // --- Spectators ---------------------------------------------------------------------------------
  // The pile of viewer icons, each spectator's own pick among realtime/spectatorEmotes.js's set.
  // Inside the /games/watch hub the hub draws the pile and the picker beside the frame (this page
  // has no margin there), so this page only reports to it and relays the hub's picks back.
  const isHubEmbed = !!(embedRoom && window.parent && window.parent !== window);
  function postToHub(msg) {
    try {
      window.parent.postMessage(Object.assign({ roomId: embedRoom }, msg), location.origin);
    } catch (_) {
      /* same-origin frame: does not throw */
    }
  }
  function wireSpectators() {
    if (isHubEmbed) {
      client.on("spectators", (msg) => {
        postToHub({
          type: "spectatorEmoteState",
          spectatorEmotes: msg.emotes || [],
          yourEmoteId: msg.yourEmoteId || null,
          isSpectating: mode === "spectate" && !!msg.yourEmoteId,
        });
      });
      window.addEventListener("message", (event) => {
        if (event.origin !== location.origin) return;
        const m = event.data;
        if (m && m.type === "setSpectatorEmote" && typeof m.emoteId === "string") client.send("setSpectatorEmote", { emoteId: m.emoteId });
      });
      return;
    }
    const picker = window.initSpectatorEmotePicker
      ? window.initSpectatorEmotePicker({ onSelect: (emoteId) => client.send("setSpectatorEmote", { emoteId }) })
      : { show() {}, hide() {} };
    window.wireQuickMatchSpectatorCluster(client, {
      onSpectators: (msg) => {
        if (mode === "spectate" && msg.yourEmoteId) picker.show(msg.yourEmoteId);
        else picker.hide();
      },
      onReset: () => picker.hide(),
    });
  }

  // --- Reports ------------------------------------------------------------------------------------
  // A player reports the opponent: an insult in the chat, cheating, or both. During an online game,
  // after it, and on the game's own page (review) for its two players. Each reason chosen is its own
  // report (one request each): the two are judged apart and each has its own rules on the server.
  const reportBtn = $("chess-report-btn");
  const reportEl = $("chess-report");
  const reportMsgEl = $("chess-report-msg");
  const reportSendEl = $("chess-report-send");
  const reportCommentEl = $("chess-report-comment");
  const csrf = root.dataset.csrf || "";
  let reportKinds = new Set();
  let reportedKinds = new Set();
  let reportBusy = false;

  function reportGameId() {
    if (mode === "online" && gameId && mySeat >= 0) return gameId;
    if (mode === "review" && review && review.mySeat >= 0) return review.id;
    return null;
  }

  function renderReport() {
    const id = reportGameId();
    reportBtn.hidden = !id || !csrf;
    if (reportBtn.hidden) reportEl.hidden = true;
    reportBtn.setAttribute("aria-expanded", String(!reportEl.hidden));
    for (const b of reportEl.querySelectorAll("[data-report-kind]")) {
      const k = b.dataset.reportKind;
      const done = reportedKinds.has(k);
      b.disabled = done;
      b.classList.toggle("is-done", done);
      b.setAttribute("aria-checked", String(reportKinds.has(k) && !done));
    }
    reportSendEl.disabled = reportBusy || !pendingKinds().length;
  }

  // The chosen reasons not yet sent, in the buttons' order.
  function pendingKinds() {
    return [...reportEl.querySelectorAll("[data-report-kind]")]
      .map((b) => b.dataset.reportKind)
      .filter((k) => reportKinds.has(k) && !reportedKinds.has(k));
  }

  function kindLabel(kind) {
    const b = reportEl.querySelector('[data-report-kind="' + kind + '"] span');
    return b ? b.textContent.trim() : kind;
  }

  function showReportMsg(text, ok) {
    reportMsgEl.textContent = text;
    reportMsgEl.hidden = !text;
    reportMsgEl.className = "text-xs mt-2 " + (ok ? "text-emerald-300" : "text-amber-300");
  }

  // A short rising "sent" chime, made on the spot: no file to load for a sound heard rarely.
  function playReportSound() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const vol = 0.18 * (window.gameVolume ? window.gameVolume.get() : 1);
      if (vol <= 0) return;
      const now = ctx.currentTime;
      [[660, 0], [990, 0.09], [1320, 0.18]].forEach(([freq, at]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, now + at);
        gain.gain.setValueAtTime(0.0001, now + at);
        gain.gain.exponentialRampToValueAtTime(vol, now + at + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.22);
        osc.connect(gain).connect(ctx.destination);
        osc.start(now + at);
        osc.stop(now + at + 0.25);
      });
      setTimeout(() => ctx.close(), 800);
    } catch (_) {
      /* no sound is fine */
    }
  }

  function resetReports() {
    reportKinds = new Set();
    reportedKinds = new Set();
    reportBusy = false;
    reportCommentEl.value = "";
    reportEl.hidden = true;
    showReportMsg("", true);
  }

  reportBtn.addEventListener("click", () => {
    reportEl.hidden = !reportEl.hidden;
    if (!reportEl.hidden) showReportMsg("", true);
    renderReport();
  });
  $("chess-report-cancel").addEventListener("click", () => {
    reportEl.hidden = true;
    renderReport();
  });
  for (const b of reportEl.querySelectorAll("[data-report-kind]")) {
    b.addEventListener("click", () => {
      const k = b.dataset.reportKind;
      if (reportKinds.has(k)) reportKinds.delete(k);
      else reportKinds.add(k);
      showReportMsg("", true);
      renderReport();
    });
  }
  async function sendReport(id, kind, comment) {
    try {
      const body = new URLSearchParams({ _csrf: csrf, kind, comment });
      const r = await fetch("/games/chess/game/" + encodeURIComponent(id) + "/report", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok && data.ok) return null;
      return data.error || "generic";
    } catch (_) {
      return "generic";
    }
  }

  reportSendEl.addEventListener("click", async () => {
    const id = reportGameId();
    const kinds = pendingKinds();
    if (!id || !kinds.length || reportBusy) return;
    reportBusy = true;
    renderReport();
    const comment = reportCommentEl.value;
    const failed = [];
    let sent = 0;
    // One after another, not at once: the server's per-user limiter and the unique index are
    // simpler to reason about with requests that do not overlap.
    for (const kind of kinds) {
      const error = await sendReport(id, kind, comment);
      if (!error) {
        sent++;
        reportedKinds.add(kind);
        reportKinds.delete(kind);
      } else {
        if (error === "already-reported") {
          reportedKinds.add(kind);
          reportKinds.delete(kind);
        }
        failed.push({ kind, error });
      }
    }
    if (sent) playReportSound();
    if (!failed.length) {
      reportCommentEl.value = "";
      showReportMsg(i18n.report.sent, true);
    } else {
      const errText = (e) => i18n.report.errors[e] || i18n.report.errors.generic;
      // With one reason chosen the error speaks for itself; with two, say which one it is about.
      const lines = failed.map((f) => (kinds.length > 1 ? kindLabel(f.kind) + ": " : "") + errText(f.error));
      if (sent) lines.unshift(i18n.report.sent);
      showReportMsg(lines.join(" "), false);
    }
    reportBusy = false;
    renderReport();
  });

  // --- Review: a finished online game from the history (/games/chess/game/:id) -------------------
  const reviewEl = document.getElementById("chess-review");
  let review = null;
  try {
    review = reviewEl ? JSON.parse(reviewEl.textContent) : null;
  } catch (_) {
    review = null;
  }

  function enterReview() {
    enterGame("review");
    resetReports();
    reportedKinds = new Set(review.reported || []);
    mySeat = review.mySeat;
    myColor = review.mySeat === 1 ? "b" : "w";
    orientation = myColor;
    const [pw, pb] = review.players;
    names = { w: pw.displayName, b: pb.displayName };
    avatars = { w: "", b: "" };
    ratings = { w: pw.ratingBefore, b: pb.ratingBefore };
    moves = review.moves.slice();
    rebuildFromMoves();
    gameOver = true;
    clockSnap = null;
    buildSquares();
    const r = review.result || {};
    const winner = r.winnerSeat === 0 ? "w" : r.winnerSeat === 1 ? "b" : null;
    let title;
    let outcome = "neutral";
    if (r.draw || winner == null) [title, outcome] = [i18n.draw, review.mySeat >= 0 ? "draw" : "neutral"];
    else if (review.mySeat >= 0) [title, outcome] = r.winnerSeat === review.mySeat ? [i18n.youWin, "win"] : [i18n.youLose, "lose"];
    else title = winner === "w" ? i18n.whiteWins : i18n.blackWins;
    resultEl.dataset.outcome = outcome;
    $("chess-result-title").textContent = title;
    $("chess-result-reason").textContent = reasonText(r.reason);
    const mine = review.mySeat >= 0 ? review.players[review.mySeat] : null;
    $("chess-result-extra").textContent =
      mine && typeof mine.ratingDelta === "number" ? fill(i18n.ratingTpl, { delta: (mine.ratingDelta >= 0 ? "+" : "") + mine.ratingDelta }) : "";
    resultEl.hidden = false;
    btn.playAgain.hidden = true;
    const when = review.startedAt ? new Date(review.startedAt).toLocaleString(document.documentElement.lang || undefined) : "";
    setStatus(i18n.reviewTitle + (when ? " · " + when : ""), false);
    render(false);
  }

  // --- Buttons ------------------------------------------------------------------------------------
  btn.flip.addEventListener("click", () => {
    orientation = orientation === "w" ? "b" : "w";
    buildSquares();
    render(false);
  });

  btn.resign.addEventListener("click", () => {
    if (gameOver || !window.confirm(btn.resign.dataset.confirm)) return;
    if (mode === "computer") finishComputer(myColor === "w" ? "b" : "w", "resign");
    else if (mode === "online") client.send("resign");
  });

  btn.offerDraw.addEventListener("click", () => {
    if (mode === "online" && !gameOver) client.send("move", { move: { action: "offerDraw" } });
  });
  $("chess-accept-draw").addEventListener("click", () => {
    if (mode === "online") client.send("move", { move: { action: "offerDraw" } });
  });
  $("chess-decline-draw").addEventListener("click", () => {
    if (mode === "online") client.send("move", { move: { action: "declineDraw" } });
  });

  btn.playAgain.addEventListener("click", () => {
    if (mode === "computer") {
      writeJson(STORAGE_GAME, null);
      startComputer(null);
    } else if (mode === "online" && client) {
      backToSetup();
      menuView("online");
      onlinePanel("queued");
      client.send("queue");
    } else backToSetup();
  });
  btn.toMenu.addEventListener("click", backToSetup);
  $("chess-overlay-again").addEventListener("click", () => btn.playAgain.click());
  $("chess-overlay-menu").addEventListener("click", backToSetup);
  $("chess-overlay-view").addEventListener("click", () => {
    overlayEl.hidden = true;
  });

  for (const b of document.querySelectorAll("#chess-levels [data-level]")) {
    b.addEventListener("click", () => {
      level = Number(b.dataset.level);
      renderSetup();
    });
  }
  for (const b of document.querySelectorAll("#chess-colors [data-color]")) {
    b.addEventListener("click", () => {
      chosenColor = b.dataset.color;
      renderSetup();
    });
  }
  $("chess-start-computer").addEventListener("click", () => startComputer(null));
  $("chess-open-online").addEventListener("click", () => menuView("online"));
  $("chess-open-bot").addEventListener("click", () => menuView("bot"));
  for (const b of document.querySelectorAll("[data-menu-back]")) b.addEventListener("click", () => menuView("home"));
  // Back to the starting position, without leaving whichever part of the menu is open.
  $("chess-sandbox-reset").addEventListener("click", () => {
    if (mode !== "sandbox") return;
    moves = [];
    rebuildFromMoves();
    premoves = [];
    myColor = "w";
    clearAnnotations();
    $("chess-sandbox-reset").hidden = true;
    render(false);
  });
  $("chess-resume-computer").addEventListener("click", () => {
    const saved = loadSavedGame();
    if (saved) startComputer(saved);
  });

  // --- Board and piece skins: the visitor's own, kept in this browser ----------------------------
  // The colours live in chess.css under html[data-chess-board] / html[data-chess-pieces]; "classic"
  // removes the attribute, which also lets a seasonal skin show through.
  const STORAGE_SKINS = "chess.skins.v1";
  const BOARD_SKINS = ["classic", "green", "blue", "gray", "purple", "coral"];
  // The illustrated sets (the first five after "classic") swap the glyph for a picture
  // (public/img/chess/pieces/<set>/<w|b><piece>.svg), the glyph staying underneath as its text;
  // the rest recolour the font's glyphs.
  const PIECE_SKINS = ["classic", "starsvoid", "darklegion", "ancientguard", "darkfantasy", "ancients", "ivory", "metal", "redblue"];
  // motion: whether the animated sets move (false = their still twins, for a slow computer).
  const skins = { board: "classic", pieces: "classic", motion: true };
  function applySkins() {
    const html = document.documentElement;
    if (skins.board === "classic") delete html.dataset.chessBoard;
    else html.dataset.chessBoard = skins.board;
    if (skins.pieces === "classic") delete html.dataset.chessPieces;
    else html.dataset.chessPieces = skins.pieces;
    if (skins.motion) delete html.dataset.chessMotion;
    else html.dataset.chessMotion = "off";
    const motionBox = document.getElementById("chess-skin-motion");
    if (motionBox) motionBox.checked = skins.motion;
    for (const b of document.querySelectorAll("[data-board-skin]")) b.setAttribute("aria-checked", String(b.dataset.boardSkin === skins.board));
    for (const b of document.querySelectorAll("[data-piece-skin]")) b.setAttribute("aria-checked", String(b.dataset.pieceSkin === skins.pieces));
  }
  const savedSkins = readJson(STORAGE_SKINS);
  if (savedSkins) {
    if (BOARD_SKINS.includes(savedSkins.board)) skins.board = savedSkins.board;
    if (PIECE_SKINS.includes(savedSkins.pieces)) skins.pieces = savedSkins.pieces;
    if (savedSkins.motion === false) skins.motion = false;
  }
  applySkins();
  for (const b of document.querySelectorAll("[data-board-skin]")) {
    b.addEventListener("click", () => {
      skins.board = b.dataset.boardSkin;
      writeJson(STORAGE_SKINS, skins);
      applySkins();
    });
  }
  for (const b of document.querySelectorAll("[data-piece-skin]")) {
    b.addEventListener("click", () => {
      skins.pieces = b.dataset.pieceSkin;
      writeJson(STORAGE_SKINS, skins);
      applySkins();
    });
  }
  const motionBox = document.getElementById("chess-skin-motion");
  if (motionBox) {
    motionBox.addEventListener("change", () => {
      skins.motion = motionBox.checked;
      writeJson(STORAGE_SKINS, skins);
      applySkins();
    });
  }

  // --- Boot ---------------------------------------------------------------------------------------
  const settings = readJson(STORAGE_SETTINGS);
  if (settings) {
    if (settings.level >= 1 && settings.level <= 10) level = settings.level | 0;
    if (["w", "b", "r"].includes(settings.color)) chosenColor = settings.color;
  }
  buildSquares();
  if (embedRoom) {
    showScreen("game");
    btn.flip.hidden = false;
  } else if (review) {
    enterReview();
  } else {
    backToSetup();
  }
  renderBans();
  setupOnline();
})();
