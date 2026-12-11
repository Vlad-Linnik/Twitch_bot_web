// WebSocket bootstrap - owns the one WebSocketServer for the whole app and the
// http server's "upgrade" event. Dispatches by URL path to whichever handler
// is registered for it (durakRoomManager for multiplayer Durak, a
// quickMatchManager instance per new online game) - everything downstream
// (rooms, matchmaking, game state) lives in those handler modules, which
// never touch sockets/HTTP directly except through the thin handle this hands
// them (handleConnection(ws, user)).
"use strict";

const { WebSocketServer } = require("ws");
const durakRoomManager = require("./durakRoomManager");
const { createQuickMatchManager } = require("./quickMatchManager");
const spectatorHubManager = require("./spectatorHubManager");
const donationMediaManager = require("./donationMediaManager");
const auctionManager = require("./auctionManager");
const battleshipEngine = require("../lib/battleshipEngine");
const chessMatch = require("../lib/chessMatch");
const gameCatalogRepo = require("../db/gameCatalogRepo");
const chessTopRepo = require("../db/chessTopRepo");
const chessRecorder = require("./chessRecorder");
const gameBansRepo = require("../db/gameBansRepo");

const HEARTBEAT_MS = 30 * 1000;

// path -> { handleConnection(ws, user) }. Every online game
// is rated (see the implementation plan) - a plain createQuickMatchManager
// call per game, same factory, different engine/mode.
function buildHandlers() {
  const handlers = new Map();
  handlers.set("/ws/durak-multiplayer", durakRoomManager);
  // Read the chess time control once now, so the first game after a restart does not start on
  // the default while the setting is still on its way from the database.
  gameCatalogRepo.getTimeControl("chess").catch((err) => console.error("[socketServer] chess time control:", err.message));
  chessTopRepo.startChessTopPublisher();
  gameBansRepo.start();
  handlers.set(
    "/ws/battleship",
    createQuickMatchManager({ game: "battleship", rated: true, mode: "turn-based", engine: battleshipEngine })
  );
  // Chess runs on a real clock, so a dropped player keeps losing time while away. A player who
  // closed the tab and did not come back within 30 s loses rather than making the opponent sit
  // out their whole clock; a reload or a short network drop comes back well inside that (the
  // page reconnects after 2, 4, 8 s). A link that dies without a close is noticed by the
  // heartbeat sweep first, so for that case the 30 s start a little later.
  handlers.set(
    "/ws/chess",
    chessRecorder.setManager(createQuickMatchManager({
      game: "chess",
      rated: true,
      mode: "turn-based",
      // Each game starts on the time control in force at that moment (an admin setting on
      // /admin/games) and keeps it, so changing the setting never touches a game in progress.
      engine: { ...chessMatch, createInitialState: () => chessMatch.createInitialState(gameCatalogRepo.peekTimeControl("chess")) },
      disconnectGraceMs: 30 * 1000,
      playerInfo: true,
      // The bot's #chesstop variables read the top from the shared db; a game changes it.
      onRated: () => chessTopRepo.publishChessTop(),
      invites: true,
      // The same reactions as online Durak (public/images/games/durak/stickers/).
      stickers: ["subprise", "bloodtrail", "jokerge", "latege"],
      chat: true,
      // Match history, report evidence and the admin's download for the analyser.
      recorder: chessRecorder.recorder,
      spectatorEmotes: true,
      // An admin's bans on chat and on online play (/admin/game-bans).
      restrictions: (userId, kind) => gameBansRepo.activeBan(userId, kind),
    }))
  );
  // The cross-game spectator hub feed (directory only, no game state) backing
  // the /games/watch page - see realtime/spectatorHubManager.js. Every quick-
  // match manager above, plus durakRoomManager, publishes its live matches to
  // realtime/liveMatchRegistry.js, which this handler aggregates.
  handlers.set("/ws/spectator-hub", spectatorHubManager);
  // Donation media (realtime/donationMediaManager.js): the OBS player and panel dock connect here
  // with the key from their link and no session, so this handler decides admission itself - see
  // authorizeUpgrade below.
  handlers.set("/ws/donation-media", donationMediaManager);
  handlers.set("/ws/auction", auctionManager);
  return handlers;
}

// A stub `res` for running the upgrade request through the real
// express-session middleware instance (the standard "share the session
// middleware between Express and a raw ws server" trick - see app.js's
// createApp() comment for why it has to be the SAME instance, not just the
// same config). Read-only session checks never touch these, but express-
// session's internals could reasonably call any of them, so they're
// no-ops rather than left undefined.
function makeFakeResponse() {
  return {
    getHeader() {
      return undefined;
    },
    setHeader() {},
    writeHead() {},
    end() {},
  };
}

// A WebSocket handshake isn't subject to the browser's same-origin/CORS
// restrictions the way fetch/XHR are, and the session cookie is
// `sameSite: "lax"` (permits top-level cross-site navigations, which a
// WS handshake counts as) - so without this check, a malicious page on any
// other origin could open an authenticated socket to this site using the
// visitor's own session cookie. This is the WS equivalent of what
// middleware/csrf.js's token already does for form POSTs.
function isSameOriginUpgrade(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch (_) {
    return false;
  }
}

function attachSocketServer(httpServer, sessionMiddleware) {
  const wss = new WebSocketServer({ noServer: true });
  const handlers = buildHandlers();

  httpServer.on("upgrade", (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url, "http://placeholder").pathname;
    } catch (_) {
      socket.destroy();
      return;
    }
    const handler = handlers.get(pathname);
    if (!handler) {
      socket.destroy();
      return;
    }
    if (!isSameOriginUpgrade(req)) {
      socket.destroy();
      return;
    }

    const accept = (principal) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.isAlive = true;
        ws.on("pong", () => {
          ws.isAlive = true;
        });
        handler.handleConnection(ws, principal, req);
      });
    };

    sessionMiddleware(req, makeFakeResponse(), () => {
      const user = req.session && req.session.user;
      // A handler with its own admission rule (authorizeUpgrade(req, sessionUserOrNull) ->
      // principal | null) may admit a client without a session - the same-origin check above
      // still applies to it. Every other handler requires a logged-in user, as before.
      if (typeof handler.authorizeUpgrade === "function") {
        Promise.resolve(handler.authorizeUpgrade(req, user && user.userId ? user : null))
          .then((principal) => (principal ? accept(principal) : socket.destroy()))
          .catch((err) => {
            console.error("[socketServer] authorizeUpgrade failed:", err);
            socket.destroy();
          });
        return;
      }
      if (!user || !user.userId) {
        socket.destroy();
        return;
      }
      accept(user);
    });
  });

  // Dead sockets (sleep, backgrounding, a yanked network cable) don't always
  // fire a "close" event - without this sweep a stale-but-open socket could
  // hold a room seat forever. unref()'d so it never keeps the process alive.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return wss;
}

module.exports = attachSocketServer;
