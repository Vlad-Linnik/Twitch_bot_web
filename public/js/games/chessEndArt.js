// The picture over the board when a chess game ends: one small animated scene per way a game can
// end - a crowned king for a win, a king splitting in two for a loss, a king tipped over for a
// resignation, an hourglass running out for a loss on time, a king bumping between two walls for
// stalemate, two kings bowing to each other for a draw. The motion is CSS (public/css/chess.css,
// "End-of-game art"); this file only builds the SVG and says which scene and which sound fit.
//
// The markup is fixed text built here, never anything from the server or the chat, which is why
// it may go in through innerHTML. Element ids are prefixed, there is one overlay per page.
(function () {
  "use strict";

  // A king and a pawn, 60 wide and 96 tall, standing on y = 96. Drawn as one path each so a clip
  // or a transform treats the piece as one thing.
  const KING =
    "M27 0h6v8h7v6h-7v7h-6v-7h-7v-6h7Z" +
    "M14 40C12 27 21 20 30 20S48 27 46 40Z" +
    "M11 39h38a3 3 0 0 1 0 6h-38a3 3 0 0 1 0-6Z" +
    "M16 45h28l6 35h-40Z" +
    "M4 80h52a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-52a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4Z";
  const PAWN =
    "M30 8a12 12 0 1 1 0 24a12 12 0 1 1 0-24Z" +
    "M19 34h22a3 3 0 0 1 0 6h-22a3 3 0 0 1 0-6Z" +
    "M22 40h16l7 40h-30Z" +
    "M4 80h52a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-52a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4Z";
  const CROWN = "M12 24L15 6L23 15L30 2L37 15L45 6L48 24Z";
  // The crack runs down the middle of the king; the two halves are the king clipped either side.
  const CRACK = [
    [32, -4],
    [28, 12],
    [34, 30],
    [26, 48],
    [35, 64],
    [27, 82],
    [31, 100],
  ];
  const crackPts = CRACK.map((p) => p.join(",")).join(" ");
  const leftClip = "-20,-20 " + crackPts + " -20,110";
  const rightClip = "80,-20 " + crackPts + " 80,110";

  const piece = (d, color, cls) => `<path class="cea-piece is-${color}${cls ? " " + cls : ""}" d="${d}"/>`;
  const at = (x, y, inner, cls, scale) =>
    `<g transform="translate(${x} ${y})${scale ? ` scale(${scale})` : ""}"><g class="${cls || ""}">${inner}</g></g>`;

  function win(color) {
    let rays = "";
    for (let i = 0; i < 12; i++) rays += `<path d="M80 60L71 2L89 2Z" transform="rotate(${i * 30} 80 60)"/>`;
    const colors = ["#facc15", "#f472b6", "#60a5fa", "#4ade80", "#c084fc", "#fb923c"];
    let confetti = "";
    for (let i = 0; i < 16; i++) {
      const dx = Math.round(Math.cos((i / 16) * Math.PI * 2) * (55 + (i % 3) * 12));
      const dy = Math.round(-30 - (i % 4) * 12);
      const style = `--dx:${dx}px;--dy:${dy}px;--r:${(i % 2 ? 1 : -1) * (180 + i * 25)}deg;animation-delay:${0.45 + (i % 5) * 0.03}s`;
      confetti += `<rect class="cea-confetti" x="78" y="40" width="4" height="7" rx="1" fill="${colors[i % colors.length]}" style="${style}"/>`;
    }
    const stars = [
      [26, 30, 0.9],
      [134, 24, 1.3],
      [142, 78, 0.6],
      [18, 82, 1.6],
    ]
      .map(([x, y, d]) => `<path class="cea-star" style="animation-delay:${d}s" d="M${x} ${y - 6}L${x + 1.6} ${y - 1.6}L${x + 6} ${y}L${x + 1.6} ${y + 1.6}L${x} ${y + 6}L${x - 1.6} ${y + 1.6}L${x - 6} ${y}L${x - 1.6} ${y - 1.6}Z"/>`)
      .join("");
    return (
      `<defs><radialGradient id="cea-rays-fill" gradientUnits="userSpaceOnUse" cx="80" cy="60" r="58">` +
      `<stop offset="0" class="cea-ray-stop"/><stop offset="1" class="cea-ray-stop" stop-opacity="0"/></radialGradient></defs>` +
      `<g class="cea-rays" fill="url(#cea-rays-fill)">${rays}</g>` +
      stars +
      at(50, 16, piece(KING, color) + `<g class="cea-crown"><path d="${CROWN}"/><circle cx="30" cy="17" r="2.4"/><circle cx="19" cy="19" r="1.8"/><circle cx="41" cy="19" r="1.8"/></g>`, "cea-rise") +
      confetti
    );
  }

  function lose(color) {
    let shards = "";
    [
      [30, 22, -18, -14],
      [31, 44, 16, -20],
      [30, 60, -20, 4],
      [31, 74, 18, 10],
      [29, 34, 6, -26],
    ].forEach(([x, y, dx, dy], i) => {
      shards += `<path class="cea-shard is-${color}" style="--dx:${dx}px;--dy:${dy}px;--r:${(i % 2 ? 1 : -1) * 220}deg" d="M${x} ${y}l4 2l-3 4Z"/>`;
    });
    const inner =
      `<defs><clipPath id="cea-clip-l"><polygon points="${leftClip}"/></clipPath><clipPath id="cea-clip-r"><polygon points="${rightClip}"/></clipPath></defs>` +
      `<g class="cea-half is-left"><g clip-path="url(#cea-clip-l)">${piece(KING, color)}</g></g>` +
      `<g class="cea-half is-right"><g clip-path="url(#cea-clip-r)">${piece(KING, color)}</g></g>` +
      `<polyline class="cea-crack" points="${crackPts}"/>` +
      shards;
    return at(50, 16, inner, "cea-drop");
  }

  function resign(color) {
    const dust = [0, 1, 2, 3]
      .map((i) => `<circle class="cea-dust" cx="${40 + i * 26}" cy="110" r="${5 + (i % 2) * 2}" style="animation-delay:${0.95 + i * 0.04}s"/>`)
      .join("");
    return at(50, 16, piece(KING, color), "cea-topple") + dust;
  }

  function time() {
    return (
      `<g class="cea-glass">` +
      `<rect class="cea-glass-bar" x="50" y="6" width="60" height="7" rx="3"/>` +
      `<rect class="cea-glass-bar" x="50" y="107" width="60" height="7" rx="3"/>` +
      `<path class="cea-glass-body" d="M57 13H103L84 56V64L103 107H57L76 64V56Z"/>` +
      `<path class="cea-sand cea-sand-top" d="M62 20H98L82 53H78Z"/>` +
      `<path class="cea-sand cea-sand-bottom" d="M62 106H98L80 82Z"/>` +
      `<line class="cea-stream" x1="80" y1="56" x2="80" y2="104"/>` +
      `</g>`
    );
  }

  function stalemate(color) {
    return (
      `<rect class="cea-wall is-left" x="30" y="22" width="8" height="88" rx="2"/>` +
      `<rect class="cea-wall is-right" x="122" y="22" width="8" height="88" rx="2"/>` +
      at(58, 32, piece(KING, color), "cea-bump", 0.75)
    );
  }

  function draw() {
    return (
      at(12, 30, piece(KING, "w"), "cea-bow is-left", 0.8) +
      at(100, 30, piece(KING, "b"), "cea-bow is-right", 0.8) +
      `<text class="cea-half-sign" x="80" y="24" text-anchor="middle">½</text>`
    );
  }

  function abort() {
    return at(50, 16, piece(PAWN, "w"), "cea-ghost");
  }

  const SCENES = { win, lose, resign, time, stalemate, draw, abort };

  // outcome: win | lose | draw | neutral; reason: the result's reason key; winner: "w" | "b" | null.
  function pick(outcome, reason, winner) {
    if (outcome === "win") return { kind: "win", sound: "win" };
    if (outcome === "lose") {
      const kind = reason === "resign" ? "resign" : reason === "time" ? "time" : "lose";
      return { kind, sound: "lose" };
    }
    if (outcome === "draw") return reason === "stalemate" ? { kind: "stalemate", sound: "stalemate" } : { kind: "draw", sound: "draw" };
    // A spectator: the winner's king takes the crown; an aborted game is a pale pawn.
    if (winner === "w" || winner === "b") return { kind: "win", sound: "end", color: winner };
    return { kind: "abort", sound: "end" };
  }

  function drawArt(el, art, myColor) {
    const color = art.color || (myColor === "b" ? "b" : "w");
    el.className = "chess-result-icon chess-end-art is-" + art.kind;
    // Replacing the markup restarts every animation, so a second result plays its scene again.
    el.innerHTML = `<svg viewBox="0 0 160 120" aria-hidden="true">${SCENES[art.kind](color)}</svg>`;
  }

  window.ChessEndArt = { pick, draw: drawArt };
})();
