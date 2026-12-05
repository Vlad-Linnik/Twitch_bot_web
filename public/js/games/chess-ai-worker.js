// Web Worker for the computer opponent on /games/chess (public/js/games/chess.js starts it).
// The search itself is public/js/games/engines/chessAi.js; this file only rebuilds the game from
// its move list - so repetition history is exact - and answers with the chosen move.
//
// The page passes the two engine scripts' fingerprinted URLs (lib/assetVersion.js) in the worker's
// own query string: a worker cannot call the page's asset() helper, and loading them unversioned
// would let a cached old engine run next to a new page after a deploy. Only paths under the
// engines folder are accepted, so the query cannot point the worker at anything else.
/* global importScripts, ChessEngine, ChessAi */
"use strict";

(function () {
  const params = new URLSearchParams(self.location.search);
  function enginePath(name, fallback) {
    const v = params.get(name);
    return v && /^\/js\/games\/engines\/[\w.-]+\.js(\?v=[\w-]+)?$/.test(v) ? v : fallback;
  }
  importScripts(
    enginePath("engine", "/js/games/engines/chessEngine.js"),
    enginePath("ai", "/js/games/engines/chessAi.js")
  );
})();

self.onmessage = function (event) {
  const msg = event.data || {};
  if (msg.type !== "think") return;
  const pos = ChessEngine.replay(Array.isArray(msg.moves) ? msg.moves : []);
  if (!pos) {
    self.postMessage({ type: "error", id: msg.id, error: "bad-game" });
    return;
  }
  const started = Date.now();
  const res = ChessAi.think(pos, msg.level);
  self.postMessage({
    type: "move",
    id: msg.id,
    uci: res ? res.uci : null,
    score: res ? res.score : 0,
    depth: res ? res.depth : 0,
    nodes: res ? res.nodes : 0,
    ms: Date.now() - started,
  });
};
