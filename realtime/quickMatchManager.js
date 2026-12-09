// Generic auto-matchmaking room manager for the new online-only 1v1 games
// (Battleship, chess) - createQuickMatchManager(config)
// returns { handleConnection(ws, user) }, the same shape realtime/
// durakRoomManager.js exports, so realtime/socketServer.js's path registry
// can treat every handler uniformly.
//
// Deliberately much lighter than durakRoomManager.js: no lobby/room-code UI,
// no ready-check owned by the room itself (that part IS shared, see below),
// no host privileges, no per-turn chess clock - just auto-matchmaking
// (queue -> pair close ratings, the allowed gap widening with the wait; see
// lib/matchmaking.js and tryMatch below), a room, and a
// disconnect-grace-then-forfeit. Durak's room/lobby machinery isn't reused
// directly (this repo's convention favors a fresh, purpose-built module over
// forcing a new feature through code that already has plenty of
// game-specific branching) - what IS reused verbatim is the session-auth
// story (socketServer.js hands both managers the same `user` shape) and the
// rating math (realtime/durakElo.js, db/gameScoresRepo.js's getRatings/
// applyEloDelta - unchanged, called exactly like durakRoomManager.js's
// updateRatings does for a plain 2-player case).
//
// Spectating (added later) DOES mirror durakRoomManager.js's shape fairly
// closely - lobbySockets/broadcastLobby/enterLobby/evictSpectators are named
// and behave the same way there and here, just scoped per-game (this factory
// runs once per game, so "the lobby" here only ever means "this one game's
// idle/queued viewers"). See handleWatchRoom/handleLeaveWatch below.
"use strict";

const crypto = require("crypto");
const gameScoresRepo = require("../db/gameScoresRepo");
const gameSessionStatsRepo = require("../db/gameSessionStatsRepo");
const profileCacheRepo = require("../db/profileCacheRepo");
const { cleanChatText } = require("../lib/gameChat");
const { pickPairs } = require("../lib/matchmaking");
const durakElo = require("./durakElo");
const liveMatchRegistry = require("./liveMatchRegistry");
const { createSimpleLimiter } = require("../middleware/rateLimiters");
const { isValidSpectatorEmote } = require("./spectatorEmotes");

// Queueing is a low-frequency lobby action, same spirit as
// durakRoomCreateLimiter - bounds a misbehaving client spamming "queue"
// without affecting a legitimate player who queues, plays, and queues again.
const QUEUE_WINDOW_MS = 10 * 60 * 1000;
const QUEUE_MAX = 30;

// After two players are paired, both must explicitly Accept within this window
// before the game actually starts (mirrors durakRoomManager.js's ready check -
// catches the player who queued, walked away, and would otherwise be dragged
// into a live rated game). Anyone who accepts but whose match then falls
// through (the other side declined/timed out/disconnected) is auto-re-queued.
const READY_CHECK_MS = 20 * 1000;

// How often a waiting queue is looked at again: the allowed rating gap widens in steps of
// seconds (lib/matchmaking.js), so a pair that does not fit now may fit shortly.
const MATCH_RECHECK_MS = 1000;

function safeSend(ws, payload) {
  if (ws && ws.readyState === 1 /* WebSocket.OPEN */) {
    ws.send(JSON.stringify(payload));
  }
}

function sendError(ws, error) {
  safeSend(ws, { type: "error", error });
}

// config: { game, rated, mode: "turn-based"|"tick", engine, tickMs?, disconnectGraceMs?, playerInfo? }
//
// stickers: [ids] - the sticker reactions a seated player may send ("sticker"), popped on every
// screen in the room; the page owns the pictures, the server only the closed set of ids.
// chat: true - a text chat between the two players, shown to spectators as well ("chat"),
// cleaned by lib/gameChat.js; the room keeps the last CHAT_HISTORY lines for whoever arrives late.
// spectatorEmotes: true - a spectator may pick the icon that stands for them in the viewers'
// pile (realtime/spectatorEmotes.js's closed set, as in online Durak): "setSpectatorEmote", and a
// "spectators" message { count, emotes, yourEmoteId? } to everyone in the room on every change.
// restrictions: (userId, kind) => null | { until: Date | null } - an admin's ban (chess:
// db/gameBansRepo.js, synchronous). kind "online" refuses queueing and invite links with
// { type: "error", error: "online-banned", until }, and a banned player already waiting in the
// queue is never paired; kind "chat" refuses chat lines with "chat-banned". A game already on is
// played to the end.
// onRated: () => void - called after a finished rated game's new ratings are saved.
// recorder: { begin(room) -> id, chat(room, line), finish(room, info) } - keeps a record of each
// game (chess: db/chessGamesRepo.js). begin() runs as the game starts and returns the record's id
// synchronously (the players get it as `gameId`, so a page can link to the game or report it while
// it is still on); chat() sees every chat line; finish() gets { winnerSeat, draw, aborted, reason,
// ratingsBefore: [n|null], ratingDeltas: [n]|null }. Each call is the recorder's to make safe: a
// failure there is logged and never touches the game.
// invites: true lets a player create a private link instead of queueing (createInvite /
// cancelInvite, and peekInvite / joinInvite for whoever opens it), rated or not as the host chose
// - see "Invites" below. playerInfo: true sends both seats' avatar and rating ("playersInfo", once the lookups return)
// to the players and the spectators, for a page that draws them next to the board (chess). Off by
// default: it costs a profile lookup per game, which may reach Helix.
//
// engine interface (see lib/*Engine.js for each game's implementation):
//   createInitialState() -> state
//   serializeForSeat(state, seat) -> plain object safe to send to that seat
//   checkGameOver(state) -> null | { winnerSeat } | { draw: true }
//   turn-based only: applyMove(state, seat, move) -> { ok, error? }
//   tick only:       applyInput(state, seat, input); step(state, dtMs)
function createQuickMatchManager(config) {
  const { game, rated, mode, engine } = config;
  const playerInfo = !!config.playerInfo;
  // Called once the ratings of a finished rated game are saved (chess republishes its top for the
  // bot's chat variables, db/chessTopRepo.js).
  const onRated = typeof config.onRated === "function" ? config.onRated : null;
  const recorder = config.recorder || null;
  const restrictedBy = typeof config.restrictions === "function" ? config.restrictions : null;
  function restriction(userId, kind) {
    if (!restrictedBy) return null;
    try {
      return restrictedBy(String(userId), kind) || null;
    } catch (err) {
      console.error(`[quickMatchManager:${game}] restrictions failed:`, err);
      return null;
    }
  }
  function sendBanned(ws, kind, ban) {
    safeSend(ws, { type: "error", error: kind + "-banned", until: ban.until ? new Date(ban.until).toISOString() : null });
  }
  function record(fn, ...args) {
    if (!recorder || typeof recorder[fn] !== "function") return undefined;
    try {
      return recorder[fn](...args);
    } catch (err) {
      console.error(`[quickMatchManager:${game}] recorder.${fn} failed:`, err);
      return undefined;
    }
  }
  const invitesEnabled = !!config.invites;
  const stickerIds = new Set(config.stickers || []);
  const chatEnabled = !!config.chat;
  const spectatorEmotesEnabled = !!config.spectatorEmotes;
  const spectatorEmoteLimiter = createSimpleLimiter({ windowMs: 4000, max: 6 });
  const CHAT_HISTORY = 50;
  // Bursts, not a conversation's pace: a reaction or a line now and then goes through, a script
  // flooding the opponent's screen does not.
  const stickerLimiter = createSimpleLimiter({ windowMs: 8 * 1000, max: 4 });
  const chatLimiter = createSimpleLimiter({ windowMs: 10 * 1000, max: 5 });
  const tickMs = config.tickMs || 33;
  const disconnectGraceMs = config.disconnectGraceMs != null ? config.disconnectGraceMs : mode === "tick" ? 10 * 1000 : 20 * 1000;

  const queueLimiter = createSimpleLimiter({ windowMs: QUEUE_WINDOW_MS, max: QUEUE_MAX });

  const rooms = new Map(); // roomId -> room
  const userActiveRoom = new Map(); // userId -> roomId, only while that room is playing
  const queue = []; // [{ userId, ws, meta, queuedAt }]
  const lobbySockets = new Set(); // sockets on the idle/queued screen - not seated, not spectating

  function genRoomId() {
    let id;
    do {
      id = crypto.randomBytes(4).toString("hex");
    } while (rooms.has(id));
    return id;
  }

  function otherSeat(seat) {
    return seat === 0 ? 1 : 0;
  }

  function broadcastQueueSize() {
    const payload = { type: "queueUpdate", queueSize: queue.length };
    for (const entry of queue) safeSend(entry.ws, payload);
  }

  // --- Lobby (idle-screen queue count + "who's playing now" list) ---------
  // Mirrors durakRoomManager.js's own lobbySockets/buildLobbySnapshot/
  // broadcastLobby/enterLobby/evictSpectators, scoped to this one game.

  function buildLobbySnapshot() {
    const playingRooms = [...rooms.values()]
      .filter((r) => r.status === "playing")
      .map((r) => ({
        id: r.id,
        players: r.players.map((p) => ({ displayName: p.meta.displayName, connected: p.connected })),
        spectatorCount: spectatorCount(r),
      }));
    return { type: "lobbyState", queueSize: queue.length, playingRooms };
  }

  function sendLobbySnapshot(ws) {
    safeSend(ws, buildLobbySnapshot());
  }

  function broadcastLobby() {
    const snapshot = buildLobbySnapshot();
    for (const ws of lobbySockets) safeSend(ws, snapshot);
    // The cross-game spectator hub (/games/watch) is driven off the same set
    // of transitions as the per-game lobby list, so notify it here rather than
    // hunting down every lifecycle call site separately.
    liveMatchRegistry.notifyChange();
  }

  // The shape realtime/liveMatchRegistry.js aggregates for this one game - the
  // same "playing rooms" set buildLobbySnapshot() advertises, keyed as the
  // registry expects (roomId, players:[{displayName,connected}]).
  function listLiveMatches() {
    return [...rooms.values()]
      .filter((r) => r.status === "playing")
      .map((r) => ({
        roomId: r.id,
        players: r.players.map((p) => ({ displayName: p.meta.displayName, connected: p.connected })),
        spectatorCount: spectatorCount(r),
      }));
  }
  liveMatchRegistry.registerSource(game, listLiveMatches);

  function enterLobby(ws, meta) {
    meta.roomId = null;
    lobbySockets.add(ws);
    sendLobbySnapshot(ws);
  }

  // A room with spectators is torn down (cleanupRoom) - there's no game left
  // to watch, so every spectator drops straight back into the lobby view,
  // same reasoning as durakRoomManager.js's own evictSpectators.
  function evictSpectators(room) {
    if (!room.spectators.size) return;
    for (const [ws, m] of room.spectators) {
      m.watchRoomId = null;
      enterLobby(ws, m);
    }
    room.spectators.clear();
  }

  // Queue size affects two different audiences: sockets already queued (the
  // existing "queueUpdate" broadcast, unchanged) and idle-screen viewers who
  // haven't queued yet (the new lobbyState broadcast) - without this second
  // half, the idle "N players searching" label could never update itself.
  function queueSizeChanged() {
    broadcastQueueSize();
    broadcastLobby();
  }

  function opponentInfoFor(room, seat) {
    const opp = room.players[otherSeat(seat)];
    return { displayName: opp.meta.displayName, login: opp.meta.login };
  }

  // --- Spectating ------------------------------------------------------------
  // Read-only: a spectator is never added to room.players and never touches
  // engine state. engine.serializeForSpectator (when the engine defines one -
  // only battleshipEngine.js needs to, see its own comments) is what keeps
  // hidden information away from a spectator; engines
  // with nothing to hide fall back to serializeForSeat,
  // which for them is already seat-agnostic.
  // A spectator is an account, not a socket: the same viewer re-opening the match (a reload, the
  // hub switching back to this game, a second tab) has a new socket at once while the old one may
  // take a while to close, and counting sockets grew the number by one per re-entry. Sockets with
  // no account (none should reach here, but meta is not ours to trust) count one each. Where one
  // viewer has several sockets, the icon of the one that joined last stands for them.
  function distinctSpectators(room) {
    const byViewer = new Map();
    for (const [ws, m] of room.spectators) byViewer.set(m && m.userId ? "u:" + m.userId : ws, m);
    return [...byViewer.values()];
  }
  function spectatorCount(room) {
    return distinctSpectators(room).length;
  }
  function spectatorEmotesOf(room) {
    return distinctSpectators(room).map((m) => m.emoteId || "default");
  }

  function spectatorPayloadFor(room) {
    const serialize = engine.serializeForSpectator || ((s) => engine.serializeForSeat(s, 0));
    return {
      state: serialize(room.state),
      spectating: true,
      players: room.players.map((p) => ({ displayName: p.meta.displayName })),
      spectatorCount: spectatorCount(room),
    };
  }

  function broadcastSpectatorState(room, type, deadline) {
    if (!room.spectators.size) return;
    const payload = Object.assign({ type }, spectatorPayloadFor(room));
    if (deadline !== undefined) payload.deadline = deadline;
    for (const ws of room.spectators.keys()) safeSend(ws, payload);
  }

  function handleWatchRoom(ws, meta, roomId) {
    if (meta.roomId || meta.watchRoomId) return sendError(ws, "already-in-room");
    // A queued player watching would be matched mid-watch: the queue does not look at spectators.
    if (queue.some((e) => e.ws === ws)) return sendError(ws, "already-queued");
    if (typeof roomId !== "string") return sendError(ws, "bad-request");
    const room = rooms.get(roomId);
    if (!room) return sendError(ws, "room-not-found");
    // Only a room with a game actually in progress is watchable - "readycheck"
    // has no state object worth showing yet, and "finished" is a stray race
    // (the room fell out of buildLobbySnapshot's playingRooms the instant the
    // game ended, so the UI shouldn't be offering a Watch button for it).
    if (room.status !== "playing") return sendError(ws, "room-not-watchable");
    lobbySockets.delete(ws);
    room.spectators.set(ws, meta);
    meta.watchRoomId = room.id;
    meta.emoteId = "default";
    safeSend(
      ws,
      Object.assign({ type: mode === "tick" ? "tick" : "state", deadline: deadlinePayload(room) }, spectatorPayloadFor(room))
    );
    if (room.playersInfo) safeSend(ws, { type: "playersInfo", players: room.playersInfo });
    safeSend(ws, presencePayload(room));
    sendChatHistory(ws, room);
    broadcastSpectators(room);
    broadcastLobby();
  }

  // Who is watching, as the pile of icons draws it. Each spectator also hears which icon is theirs.
  function broadcastSpectators(room) {
    if (!spectatorEmotesEnabled) return;
    const emotes = spectatorEmotesOf(room);
    const payload = { type: "spectators", count: emotes.length, emotes };
    for (const p of room.players) sendToPlayer(p, payload);
    for (const [ws, m] of room.spectators) safeSend(ws, Object.assign({}, payload, { yourEmoteId: m.emoteId || "default" }));
  }

  function handleSetSpectatorEmote(ws, meta, emoteId) {
    if (!isValidSpectatorEmote(emoteId)) return sendError(ws, "bad-request");
    const room = meta.watchRoomId ? rooms.get(meta.watchRoomId) : null;
    if (!room || !room.spectators.has(ws)) return sendError(ws, "not-spectating");
    if (!spectatorEmoteLimiter(meta.userId)) return sendError(ws, "spectator-emote-rate-limited");
    meta.emoteId = emoteId;
    broadcastSpectators(room);
  }

  function handleLeaveWatch(ws, meta) {
    const room = meta.watchRoomId ? rooms.get(meta.watchRoomId) : null;
    meta.watchRoomId = null;
    if (room && room.spectators.delete(ws)) {
      broadcastSpectators(room);
      broadcastLobby();
    }
    enterLobby(ws, meta);
  }

  // Who of the two is online right now, and for a dropped one when the game is forfeited if they
  // do not come back (forfeitAt, epoch ms) - so a page can mark the player and count down.
  // Sent to both seats and the spectators on every change, and with every resume/watch.
  function presencePayload(room) {
    return {
      type: "presence",
      players: room.players.map((p) => ({ connected: !!p.connected, forfeitAt: p.connected ? null : p.forfeitAt || null })),
      serverNow: Date.now(),
    };
  }

  function broadcastPresence(room) {
    const payload = presencePayload(room);
    for (const p of room.players) sendToPlayer(p, payload);
    for (const ws of room.spectators.keys()) safeSend(ws, payload);
  }

  function sendToPlayer(p, payload) {
    safeSend(p.ws, payload);
    if (p.extra) for (const ws of p.extra.keys()) safeSend(ws, payload);
  }

  function broadcastState(room) {
    const deadline = deadlinePayload(room);
    for (const p of room.players) {
      sendToPlayer(p, { type: "state", state: engine.serializeForSeat(room.state, p.seat), deadline, spectatorCount: spectatorCount(room) });
    }
    broadcastSpectatorState(room, "state", deadline);
  }

  // --- Phase deadlines (optional engine interface) -------------------------
  // An engine that exposes deadlineTagFor/deadlineMsForTag/onDeadline (only
  // battleshipEngine.js so far - its 1-minute placement and 5-minute battle
  // limits) gets a wall-clock timer per phase, driven from here. The manager
  // owns the clock; the engine only names the current phase's deadline and
  // mutates state when told it elapsed. Tick/other engines lack these hooks,
  // so deadlinePayload stays null and none of this ever runs for them.

  function deadlinePayload(room) {
    return room.deadlineTag ? { tag: room.deadlineTag, at: room.deadlineAt } : null;
  }

  function clearDeadline(room) {
    if (room.deadlineTimer) {
      clearTimeout(room.deadlineTimer);
      room.deadlineTimer = null;
    }
    room.deadlineTag = null;
    room.deadlineAt = null;
  }

  function refreshDeadline(room) {
    if (typeof engine.deadlineTagFor !== "function") return;
    const tag = engine.deadlineTagFor(room.state);
    if (tag === room.deadlineTag) return; // same phase - keep the running timer
    if (room.deadlineTimer) {
      clearTimeout(room.deadlineTimer);
      room.deadlineTimer = null;
    }
    room.deadlineTag = tag;
    if (!tag) {
      room.deadlineAt = null;
      return;
    }
    // The state rides along for an engine whose deadline depends on more than the phase (chess:
    // the remaining time of the side to move) - phase-only engines ignore it.
    const ms = engine.deadlineMsForTag(tag, room.state);
    room.deadlineAt = Date.now() + ms;
    room.deadlineTimer = setTimeout(() => onDeadlineFired(room), ms);
    room.deadlineTimer.unref();
  }

  function onDeadlineFired(room) {
    if (room.status !== "playing") return;
    room.deadlineTimer = null;
    room.deadlineTag = null; // clear so refreshDeadline re-arms for the new phase
    room.deadlineAt = null;
    const res = engine.onDeadline(room.state) || {};
    refreshDeadline(room);
    broadcastState(room);
    const over = res.gameOver || engine.checkGameOver(room.state);
    if (over) finishGame(room, over.draw ? null : over.winnerSeat, !!over.draw, over);
  }

  function startTick(room) {
    room.lastTick = Date.now();
    room.tickTimer = setInterval(() => {
      const now = Date.now();
      const dt = now - room.lastTick;
      room.lastTick = now;
      engine.step(room.state, dt);
      for (const p of room.players) {
        sendToPlayer(p, { type: "tick", state: engine.serializeForSeat(room.state, p.seat), spectatorCount: spectatorCount(room) });
      }
      broadcastSpectatorState(room, "tick");
      const result = engine.checkGameOver(room.state);
      if (result) finishGame(room, result.draw ? null : result.winnerSeat, !!result.draw);
    }, tickMs);
    room.tickTimer.unref();
  }

  function pauseTick(room) {
    if (room.tickTimer) {
      clearInterval(room.tickTimer);
      room.tickTimer = null;
    }
  }

  function resumeTick(room) {
    if (!room.tickTimer) startTick(room);
  }

  // Pairing no longer starts the game outright - it opens a ready check. The
  // game only begins once both players Accept (beginPlay), or the match is
  // cancelled (cancelReadyCheck) if someone doesn't in time.
  // opts: { rated?: false - an unrated invite game in a rated game; fromInvite?: true - a
  //         cancelled ready check sends nobody back to the public queue }
  // The guest of an invite is not counted as accepted for having opened the link: both sides
  // confirm in the ready check, as in a match from the queue.
  function createRoom(a, b, opts = {}) {
    // Randomized seat assignment - who queued first shouldn't determine who
    // gets the first move.
    const [p0, p1] = Math.random() < 0.5 ? [a, b] : [b, a];
    const roomId = genRoomId();
    const room = {
      id: roomId,
      rated: !!rated && opts.rated !== false,
      fromInvite: !!opts.fromInvite,
      status: "readycheck",
      state: engine.createInitialState(),
      tickTimer: null,
      deadlineTimer: null,
      deadlineTag: null,
      deadlineAt: null,
      readyCheck: { deadline: Date.now() + READY_CHECK_MS, accepted: new Set(), timer: null },
      players: [
        // ws is the seat's main socket; extra holds the player's other tabs (ws -> meta), see
        // handleConnection - every message to the seat goes to all of them (sendToPlayer).
        { userId: p0.userId, meta: p0.meta, ws: p0.ws, extra: new Map(), connected: true, seat: 0, disconnectTimer: null },
        { userId: p1.userId, meta: p1.meta, ws: p1.ws, extra: new Map(), connected: true, seat: 1, disconnectTimer: null },
      ],
      spectators: new Map(), // ws -> meta, see handleWatchRoom
    };
    rooms.set(roomId, room);
    for (const p of room.players) p.meta.roomId = roomId;
    lobbySockets.delete(a.ws);
    lobbySockets.delete(b.ws);
    room.readyCheck.timer = setTimeout(() => resolveReadyCheckTimeout(room), READY_CHECK_MS);
    room.readyCheck.timer.unref();
    for (const p of room.players) {
      safeSend(p.ws, {
        type: "matchFound",
        roomId,
        youAreSeat: p.seat,
        rated: room.rated,
        opponent: opponentInfoFor(room, p.seat),
        deadline: room.readyCheck.deadline,
        acceptedCount: 0,
        totalCount: room.players.length,
      });
    }
    return room;
  }

  // Avatars from the profile cache, ratings as stored - a player who has never finished a rated
  // game has none (null), so the page can call them new instead of showing the hidden default.
  async function loadPlayersInfo(room) {
    const ids = room.players.map((p) => p.userId);
    try {
      const [ratings, profiles] = await Promise.all([
        rated ? gameScoresRepo.getRawRatings(game, ids) : Promise.resolve(new Map()),
        profileCacheRepo.getOrFetchProfiles(ids),
      ]);
      room.playersInfo = room.players.map((p) => {
        const profile = profiles.get(String(p.userId));
        const rating = ratings.get(String(p.userId));
        return {
          displayName: p.meta.displayName,
          login: p.meta.login,
          avatarUrl: (profile && profile.avatarUrl) || p.meta.avatarUrl || null,
          rating: typeof rating === "number" ? rating : null,
        };
      });
    } catch (err) {
      console.error(`[quickMatchManager:${game}] failed to load player info:`, err);
      return;
    }
    if (room.status !== "playing") return;
    const payload = { type: "playersInfo", players: room.playersInfo };
    for (const p of room.players) sendToPlayer(p, payload);
    for (const ws of room.spectators.keys()) safeSend(ws, payload);
  }

  function broadcastReadyCheck(room) {
    if (!room.readyCheck) return;
    for (const p of room.players) {
      safeSend(p.ws, {
        type: "matchReadyUpdate",
        acceptedCount: room.readyCheck.accepted.size,
        totalCount: room.players.length,
        youAccepted: room.readyCheck.accepted.has(p.userId),
      });
    }
  }

  function handleAcceptMatch(ws, meta) {
    const room = meta.roomId ? rooms.get(meta.roomId) : null;
    if (!room || room.status !== "readycheck") return;
    const player = findSelf(room, meta);
    if (!player) return;
    room.readyCheck.accepted.add(player.userId);
    if (room.players.every((p) => room.readyCheck.accepted.has(p.userId))) {
      beginPlay(room);
    } else {
      broadcastReadyCheck(room);
    }
  }

  // Both sides accepted - the game genuinely starts here (the work createRoom
  // used to do inline). Rating snapshot + userActiveRoom registration happen
  // now, not at pairing, so a cancelled ready check costs neither.
  function beginPlay(room) {
    if (room.readyCheck && room.readyCheck.timer) clearTimeout(room.readyCheck.timer);
    room.readyCheck = null;
    room.status = "playing";
    room.startedAt = new Date();
    for (const p of room.players) userActiveRoom.set(p.userId, room.id);
    if (room.rated) {
      const userIds = room.players.map((p) => p.userId);
      room.preGameRatingsPromise = gameScoresRepo.getRatings(game, userIds, durakElo.DEFAULT_RATING);
    }
    refreshDeadline(room);
    room.recordId = record("begin", room) || null;
    for (const p of room.players) {
      safeSend(p.ws, {
        type: "matched",
        gameId: room.recordId,
        roomId: room.id,
        youAreSeat: p.seat,
        rated: room.rated,
        opponent: opponentInfoFor(room, p.seat),
        deadline: deadlinePayload(room),
      });
    }
    broadcastState(room);
    broadcastPresence(room);
    if (mode === "tick") startTick(room);
    broadcastLobby(); // room just entered playingRooms
    if (playerInfo) loadPlayersInfo(room);
  }

  function resolveReadyCheckTimeout(room) {
    if (!rooms.has(room.id) || room.status !== "readycheck") return;
    cancelReadyCheck(room, null);
  }

  // Tears down a match that never started. Everyone who accepted (and is still
  // connected, and isn't the player who just left) is put back in the queue so
  // they don't have to re-click Find opponent; everyone else drops to idle.
  function cancelReadyCheck(room, excludeUserId) {
    if (room.status !== "readycheck") return;
    if (room.readyCheck.timer) clearTimeout(room.readyCheck.timer);
    const accepted = room.readyCheck.accepted;
    room.status = "cancelled";
    rooms.delete(room.id);
    const requeue = [];
    for (const p of room.players) {
      p.meta.roomId = null;
      if (!p.connected || p.userId === excludeUserId) continue;
      // An invite game falling through is over: neither side asked for a stranger.
      if (accepted.has(p.userId) && !room.fromInvite) requeue.push(p);
      else {
        safeSend(p.ws, { type: "matchCancelled" });
        enterLobby(p.ws, p.meta);
      }
    }
    for (const p of requeue) {
      const entry = { userId: p.userId, ws: p.ws, meta: p.meta, queuedAt: Date.now(), rating: queueRatings.get(p.userId) };
      queue.push(entry);
      lobbySockets.add(p.ws);
      safeSend(p.ws, { type: "queued", queueSize: queue.length, queuedAt: entry.queuedAt });
    }
    tryMatch(true);
  }

  // Pairs by rating (lib/matchmaking.js): close ratings first, the allowed gap widening with the
  // wait. Run on every arrival and once a second while two or more wait, since a pair that does
  // not fit now may fit a few seconds later. A player who has never played rated - or whose rating
  // could not be read at all (the database did not answer) - counts as the hidden starting one.
  function tryMatch(sizeChanged) {
    // Only players whose rating is known take part: matched as "300" before the read returns,
    // a 100 and a 300 who queue together would meet at once, which is what the window is for.
    const ready = (rated ? queue.filter((e) => typeof e.rating === "number") : queue.slice()).filter(
      (e) => !restriction(e.userId, "online")
    );
    if (ready.length >= 2) {
      const now = Date.now();
      const pairs = pickPairs(
        ready.map((e) => ({ rating: typeof e.rating === "number" ? e.rating : durakElo.DEFAULT_RATING, queuedAt: e.queuedAt })),
        now
      );
      if (pairs.length) {
        const chosen = pairs.map(([i, j]) => [ready[i], ready[j]]);
        const paired = new Set(chosen.flat());
        for (let k = queue.length - 1; k >= 0; k--) if (paired.has(queue[k])) queue.splice(k, 1);
        for (const [a, b] of chosen) createRoom(a, b);
        sizeChanged = true;
      }
    }
    if (sizeChanged) queueSizeChanged();
  }
  const matchTimer = setInterval(() => {
    if (queue.length >= 2) tryMatch(false);
  }, MATCH_RECHECK_MS);
  matchTimer.unref();

  // userId -> rating as last read for the queue; also what a player put back in the queue after a
  // failed ready check is matched by. Unrated games (none today) pair everyone as equals.
  const queueRatings = new Map();
  function loadQueueRating(entry) {
    if (!rated) return;
    gameScoresRepo
      .getRawRatings(game, [entry.userId])
      .then((ratings) => {
        const r = ratings.get(String(entry.userId));
        const value = typeof r === "number" ? r : durakElo.DEFAULT_RATING;
        queueRatings.set(entry.userId, value);
        entry.rating = value;
        if (queue.includes(entry)) tryMatch(false);
      })
      .catch((err) => {
        // Never matched would be worse than matched loosely.
        console.error(`[quickMatchManager:${game}] failed to read a queue rating:`, err.message);
        entry.rating = durakElo.DEFAULT_RATING;
        if (queue.includes(entry)) tryMatch(false);
      });
  }

  function handleQueue(ws, meta) {
    if (meta.roomId || meta.watchRoomId || userActiveRoom.has(meta.userId)) return sendError(ws, "already-in-room");
    if (queue.some((e) => e.userId === meta.userId)) return sendError(ws, "already-queued");
    const ban = restriction(meta.userId, "online");
    if (ban) return sendBanned(ws, "online", ban);
    if (!queueLimiter(meta.userId)) return sendError(ws, "rate-limited");
    dropInviteOf(meta.userId, "cancelled");
    const entry = { userId: meta.userId, ws, meta, queuedAt: Date.now(), rating: queueRatings.get(meta.userId) };
    queue.push(entry);
    safeSend(ws, { type: "queued", queueSize: queue.length, queuedAt: entry.queuedAt });
    loadQueueRating(entry);
    tryMatch(true);
  }

  function handleCancelQueue(ws, meta) {
    const idx = queue.findIndex((e) => e.userId === meta.userId);
    if (idx < 0) return;
    queue.splice(idx, 1);
    queueSizeChanged();
  }

  // --- Invites ---------------------------------------------------------------------------------
  // A private link to a game with whoever opens it: no queue, the host chooses rated or not. The
  // invite lives in memory (a restart ends it, as it ends every room), is single-use, and lasts
  // INVITE_TTL_MS or until the host has been away for INVITE_HOST_GONE_MS - a reload or a
  // dropped connection does not lose it, closing the tab for good does. Queueing and holding an
  // invite exclude each other. The guest's click on the invite counts as their Accept in the
  // ready check; the host still has to accept, which is what catches a host who walked away.
  const INVITE_TTL_MS = 30 * 60 * 1000;
  const INVITE_HOST_GONE_MS = 2 * 60 * 1000;
  const invites = new Map(); // code -> { code, hostUserId, hostMeta, hostWs, rated, ttlTimer, goneTimer }
  const inviteByUser = new Map(); // host userId -> code

  function genInviteCode() {
    let code;
    do {
      code = crypto.randomBytes(6).toString("base64url");
    } while (invites.has(code));
    return code;
  }

  function dropInvite(code, reason) {
    const inv = invites.get(code);
    if (!inv) return;
    clearTimeout(inv.ttlTimer);
    clearTimeout(inv.goneTimer);
    invites.delete(code);
    if (inviteByUser.get(inv.hostUserId) === code) inviteByUser.delete(inv.hostUserId);
    if (reason) safeSend(inv.hostWs, { type: "inviteClosed", reason });
  }

  function dropInviteOf(userId, reason) {
    const code = inviteByUser.get(String(userId));
    if (code) dropInvite(code, reason);
  }

  function invitePayload(inv) {
    return { type: "inviteCreated", code: inv.code, rated: inv.rated };
  }

  function handleCreateInvite(ws, meta, opts) {
    if (meta.roomId || meta.watchRoomId || userActiveRoom.has(meta.userId)) return sendError(ws, "already-in-room");
    const ban = restriction(meta.userId, "online");
    if (ban) return sendBanned(ws, "online", ban);
    if (!queueLimiter(meta.userId)) return sendError(ws, "rate-limited");
    const qIdx = queue.findIndex((e) => e.userId === meta.userId);
    if (qIdx >= 0) {
      queue.splice(qIdx, 1);
      queueSizeChanged();
    }
    dropInviteOf(meta.userId, null);
    const inv = {
      code: genInviteCode(),
      hostUserId: meta.userId,
      hostMeta: meta,
      hostWs: ws,
      rated: !!rated && !!(opts && opts.rated),
      ttlTimer: null,
      goneTimer: null,
    };
    inv.ttlTimer = setTimeout(() => dropInvite(inv.code, "expired"), INVITE_TTL_MS);
    inv.ttlTimer.unref();
    invites.set(inv.code, inv);
    inviteByUser.set(meta.userId, inv.code);
    safeSend(ws, invitePayload(inv));
  }

  function handleCancelInvite(ws, meta) {
    dropInviteOf(meta.userId, null);
    safeSend(ws, { type: "inviteClosed", reason: "cancelled" });
  }

  // What the invited page shows before its visitor decides: who invites and on what terms.
  function handlePeekInvite(ws, meta, code) {
    const inv = typeof code === "string" ? invites.get(code) : null;
    if (!inv) return sendError(ws, "invite-not-found");
    safeSend(ws, {
      type: "invite",
      code: inv.code,
      rated: inv.rated,
      own: inv.hostUserId === meta.userId,
      host: { displayName: inv.hostMeta.displayName, login: inv.hostMeta.login, avatarUrl: inv.hostMeta.avatarUrl || null },
    });
  }

  function handleJoinInvite(ws, meta, code) {
    const inv = typeof code === "string" ? invites.get(code) : null;
    if (!inv) return sendError(ws, "invite-not-found");
    if (inv.hostUserId === meta.userId) return sendError(ws, "own-invite");
    const ban = restriction(meta.userId, "online");
    if (ban) return sendBanned(ws, "online", ban);
    if (meta.roomId || meta.watchRoomId || userActiveRoom.has(meta.userId)) return sendError(ws, "already-in-room");
    if (!inv.hostWs || inv.hostWs.readyState !== 1 || inv.hostMeta.roomId || inv.hostMeta.watchRoomId) {
      return sendError(ws, "host-away");
    }
    const qIdx = queue.findIndex((e) => e.userId === meta.userId);
    if (qIdx >= 0) queue.splice(qIdx, 1);
    dropInviteOf(meta.userId, "cancelled");
    dropInvite(inv.code, null);
    createRoom(
      { userId: inv.hostUserId, ws: inv.hostWs, meta: inv.hostMeta },
      { userId: meta.userId, ws, meta },
      { rated: inv.rated, fromInvite: true }
    );
    queueSizeChanged();
  }

  // The host's socket closed: keep the invite for a while, a reload comes straight back.
  function inviteHostLeft(ws, meta) {
    const code = inviteByUser.get(meta.userId);
    const inv = code ? invites.get(code) : null;
    if (!inv || inv.hostWs !== ws) return;
    inv.hostWs = null;
    clearTimeout(inv.goneTimer);
    inv.goneTimer = setTimeout(() => dropInvite(inv.code, null), INVITE_HOST_GONE_MS);
    inv.goneTimer.unref();
  }

  function inviteHostBack(ws, meta) {
    const code = inviteByUser.get(meta.userId);
    const inv = code ? invites.get(code) : null;
    if (!inv) return;
    inv.hostWs = ws;
    inv.hostMeta = meta;
    clearTimeout(inv.goneTimer);
    inv.goneTimer = null;
    safeSend(ws, invitePayload(inv));
  }

  // --- Stickers and chat --------------------------------------------------------------------
  // Only a seated player of a game in progress may send either; both go to the two players and
  // every spectator. A room's chat ends with the room.
  function broadcastToRoom(room, payload) {
    for (const p of room.players) sendToPlayer(p, payload);
    for (const ws of room.spectators.keys()) safeSend(ws, payload);
  }

  function seatedPlayerOf(ws, meta) {
    const room = meta.roomId ? rooms.get(meta.roomId) : null;
    if (!room || room.status !== "playing") return null;
    const player = findSelf(room, meta);
    return player ? { room, player } : null;
  }

  function handleSticker(ws, meta, stickerId) {
    if (typeof stickerId !== "string" || !stickerIds.has(stickerId)) return sendError(ws, "bad-request");
    const seated = seatedPlayerOf(ws, meta);
    if (!seated) return sendError(ws, "not-playing");
    if (!stickerLimiter(meta.userId)) return sendError(ws, "sticker-rate-limited");
    broadcastToRoom(seated.room, { type: "sticker", seat: seated.player.seat, stickerId });
  }

  function handleChat(ws, meta, text) {
    const clean = cleanChatText(text);
    if (!clean) return sendError(ws, "bad-request");
    const seated = seatedPlayerOf(ws, meta);
    if (!seated) return sendError(ws, "not-playing");
    const chatBan = restriction(meta.userId, "chat");
    if (chatBan) return sendBanned(ws, "chat", chatBan);
    if (!chatLimiter(meta.userId)) return sendError(ws, "chat-rate-limited");
    const { room, player } = seated;
    const line = { seat: player.seat, name: player.meta.displayName, text: clean, at: Date.now() };
    room.chat = room.chat || [];
    room.chat.push(line);
    if (room.chat.length > CHAT_HISTORY) room.chat.splice(0, room.chat.length - CHAT_HISTORY);
    broadcastToRoom(room, Object.assign({ type: "chat" }, line));
    record("chat", room, Object.assign({ userId: player.userId }, line));
  }

  function sendChatHistory(ws, room) {
    if (chatEnabled && room.chat && room.chat.length) safeSend(ws, { type: "chatHistory", lines: room.chat });
  }

  function findSelf(room, meta) {
    return room.players.find((p) => p.userId === meta.userId);
  }

  function handleMove(ws, meta, move) {
    if (mode !== "turn-based") return;
    const room = meta.roomId ? rooms.get(meta.roomId) : null;
    if (!room || room.status !== "playing") return sendError(ws, "no-active-game");
    const player = findSelf(room, meta);
    if (!player) return sendError(ws, "not-in-room");
    const result = engine.applyMove(room.state, player.seat, move);
    if (!result || !result.ok) return sendError(ws, (result && result.error) || "invalid-move");
    refreshDeadline(room); // a move may have advanced the phase (placement -> battle)
    broadcastState(room);
    const over = engine.checkGameOver(room.state);
    if (over) finishGame(room, over.draw ? null : over.winnerSeat, !!over.draw, over);
  }

  function handleInput(ws, meta, input) {
    if (mode !== "tick") return;
    const room = meta.roomId ? rooms.get(meta.roomId) : null;
    if (!room || room.status !== "playing") return;
    const player = findSelf(room, meta);
    if (!player) return;
    engine.applyInput(room.state, player.seat, input);
  }

  function handleResign(ws, meta) {
    const room = meta.roomId ? rooms.get(meta.roomId) : null;
    if (!room || room.status !== "playing") return;
    const player = findSelf(room, meta);
    if (!player) return;
    finishGame(room, otherSeat(player.seat), false, { reason: "resign" });
  }

  // `outcome` is what the engine's checkGameOver returned (or the manager's own reason for a
  // resignation/forfeit): its `reason` is passed on to the players so a page can say how the game
  // ended, and `aborted` (chess: a first move never came) ends the game with no rating change and
  // no play counted - a game that never started has nobody to reward.
  async function finishGame(room, winnerSeat, isDraw, outcome) {
    if (room.status !== "playing") return;
    room.status = "finished";
    pauseTick(room);
    clearDeadline(room);
    const aborted = !!(outcome && outcome.aborted);
    const reason = outcome && typeof outcome.reason === "string" ? outcome.reason : null;

    // Spectators learn the result before cleanupRoom evicts them to the lobby. A message of its own,
    // not "gameOver": a game client that reads "gameOver" as its own seat's result would tell a
    // spectator they lost. Only clients that listen for it (chess) keep the final position up.
    if (room.spectators.size) {
      const payload = {
        type: "spectatorGameOver",
        result: aborted ? "aborted" : isDraw ? "draw" : "decided",
        winnerSeat: isDraw || aborted ? null : winnerSeat,
      };
      if (reason) payload.reason = reason;
      for (const ws of room.spectators.keys()) safeSend(ws, payload);
    }

    let deltas = null;
    let ratingsBefore = [null, null];
    if (room.rated && !aborted) {
      try {
        const ratings = await room.preGameRatingsPromise;
        ratingsBefore = room.players.map((p) => {
          const r = ratings.get(String(p.userId));
          return typeof r === "number" ? r : null;
        });
        const entries = room.players.map((p) => ({
          rating: ratings.get(String(p.userId)),
          place: isDraw ? 1 : p.seat === winnerSeat ? 1 : 2,
        }));
        deltas = durakElo.computeEloDeltas(entries);
        await Promise.all(
          room.players.map((p, i) => gameScoresRepo.applyEloDelta(game, p.userId, deltas[i], durakElo.DEFAULT_RATING))
        );
        if (onRated) onRated();
      } catch (err) {
        console.error(`[quickMatchManager:${game}] failed to update rating:`, err);
        deltas = null;
      }
    }

    for (let i = 0; i < room.players.length; i++) {
      const payload = {
        type: "gameOver",
        result: aborted ? "aborted" : isDraw ? "draw" : "decided",
        winnerSeat: isDraw || aborted ? null : winnerSeat,
      };
      if (reason) payload.reason = reason;
      if (deltas) payload.ratingDelta = deltas[i];
      sendToPlayer(room.players[i], payload);
    }

    record("finish", room, {
      winnerSeat: isDraw || aborted ? null : winnerSeat,
      draw: !!isDraw && !aborted,
      aborted,
      reason,
      ratingsBefore,
      ratingDeltas: deltas,
    });

    if (!aborted) {
      try {
        await gameSessionStatsRepo.recordPlay(game);
      } catch (err) {
        console.error(`[quickMatchManager:${game}] failed to record play:`, err);
      }
    }

    cleanupRoom(room);
  }

  function cleanupRoom(room) {
    for (const p of room.players) {
      if (p.disconnectTimer) clearTimeout(p.disconnectTimer);
      p.meta.roomId = null;
      if (userActiveRoom.get(p.userId) === room.id) userActiveRoom.delete(p.userId);
    }
    rooms.delete(room.id);
    evictSpectators(room);
    for (const p of room.players) {
      if (p.connected && p.ws) enterLobby(p.ws, p.meta);
      if (!p.extra) continue;
      for (const [ws, m] of p.extra) {
        m.roomId = null;
        enterLobby(ws, m);
      }
      p.extra.clear();
    }
    broadcastLobby();
  }

  function onMessage(ws, meta, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "queue":
        return handleQueue(ws, meta);
      case "cancelQueue":
        return handleCancelQueue(ws, meta);
      case "acceptMatch":
        return handleAcceptMatch(ws, meta);
      case "move":
        return handleMove(ws, meta, msg.move);
      case "input":
        return handleInput(ws, meta, msg.input);
      case "resign":
        return handleResign(ws, meta);
      case "watchRoom":
        return handleWatchRoom(ws, meta, msg.roomId);
      case "leaveWatch":
        return handleLeaveWatch(ws, meta);
      case "sticker":
        return stickerIds.size ? handleSticker(ws, meta, msg.stickerId) : undefined;
      case "chat":
        return chatEnabled ? handleChat(ws, meta, msg.text) : undefined;
      case "setSpectatorEmote":
        return spectatorEmotesEnabled ? handleSetSpectatorEmote(ws, meta, msg.emoteId) : undefined;
      case "createInvite":
        return invitesEnabled ? handleCreateInvite(ws, meta, msg) : undefined;
      case "cancelInvite":
        return invitesEnabled ? handleCancelInvite(ws, meta) : undefined;
      case "peekInvite":
        return invitesEnabled ? handlePeekInvite(ws, meta, msg.code) : undefined;
      case "joinInvite":
        return invitesEnabled ? handleJoinInvite(ws, meta, msg.code) : undefined;
      default:
        return;
    }
  }

  function onClose(ws, meta) {
    lobbySockets.delete(ws);
    if (invitesEnabled) inviteHostLeft(ws, meta);

    const qIdx = queue.findIndex((e) => e.ws === ws);
    if (qIdx >= 0) {
      queue.splice(qIdx, 1);
      queueSizeChanged();
    }

    if (meta.watchRoomId) {
      const watched = rooms.get(meta.watchRoomId);
      meta.watchRoomId = null;
      if (watched && watched.spectators.delete(ws)) {
        broadcastSpectators(watched);
        broadcastLobby();
      }
    }

    const room = meta.roomId ? rooms.get(meta.roomId) : null;
    if (!room) return;

    // Disconnecting during the ready check cancels the match outright - the
    // other side (if they'd accepted) is auto-re-queued by cancelReadyCheck.
    if (room.status === "readycheck") {
      const self = findSelf(room, meta);
      if (self) {
        self.connected = false;
        self.ws = null;
      }
      cancelReadyCheck(room, meta.userId);
      return;
    }

    if (room.status !== "playing") return;
    const player = findSelf(room, meta);
    if (!player) return;
    // One of the player's other tabs closed: the game goes on in the rest.
    if (player.extra && player.extra.delete(ws)) return;
    if (ws !== player.ws || !player.connected) return;
    // The main tab closed while another is open (a reload, say): that one becomes the main.
    if (player.extra && player.extra.size) {
      const [nextWs, nextMeta] = player.extra.entries().next().value;
      player.extra.delete(nextWs);
      player.ws = nextWs;
      player.meta = nextMeta;
      return;
    }

    player.connected = false;
    player.ws = null;
    player.forfeitAt = Date.now() + disconnectGraceMs;
    const opponent = room.players[otherSeat(player.seat)];
    sendToPlayer(opponent, { type: "opponentDisconnected", forfeitAt: player.forfeitAt });
    broadcastPresence(room);
    if (mode === "tick") pauseTick(room);
    broadcastLobby(); // freshens this room's "connected" badge for spectators/lobby viewers

    player.disconnectTimer = setTimeout(() => {
      if (player.connected) return; // reconnected before the timer fired
      finishGame(room, otherSeat(player.seat), false, { reason: "disconnect" });
    }, disconnectGraceMs);
    player.disconnectTimer.unref();
  }

  // What a tab needs to pick up a game already in progress.
  function sendResume(ws, room, player) {
    safeSend(ws, {
      type: "matched",
      gameId: room.recordId || null,
      roomId: room.id,
      youAreSeat: player.seat,
      rated: room.rated,
      opponent: opponentInfoFor(room, player.seat),
      deadline: deadlinePayload(room),
    });
    safeSend(ws, {
      type: "state",
      state: engine.serializeForSeat(room.state, player.seat),
      deadline: deadlinePayload(room),
      spectatorCount: spectatorCount(room),
    });
    if (room.playersInfo) safeSend(ws, { type: "playersInfo", players: room.playersInfo });
    safeSend(ws, presencePayload(room));
    if (spectatorEmotesEnabled) {
      const emotes = spectatorEmotesOf(room);
      safeSend(ws, { type: "spectators", count: emotes.length, emotes });
    }
    sendChatHistory(ws, room);
  }

  // A player may have the game open in several tabs: each socket of theirs is joined to the seat,
  // and none takes it away from another. A socket that only watches (the /games/watch hub's
  // embedded page, ?watchOnly=1) is never joined - it would show the player's own game instead of
  // the one it was opened for, and closing it would count as the player leaving.
  function handleConnection(ws, user, req) {
    const watchOnly = !!(req && typeof req.url === "string" && /[?&]watchOnly=1(&|$)/.test(req.url));
    const meta = {
      userId: String(user.userId),
      login: user.login,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl || null,
      roomId: null,
      watchRoomId: null,
    };
    ws.on("message", (raw) => onMessage(ws, meta, raw));
    ws.on("close", () => onClose(ws, meta));

    const existingRoomId = watchOnly ? null : userActiveRoom.get(meta.userId);
    const room = existingRoomId ? rooms.get(existingRoomId) : null;
    if (room && room.status === "playing") {
      const player = findSelf(room, meta);
      if (player && player.connected && player.ws && player.ws.readyState === 1) {
        // Another tab of a player who is still here.
        meta.roomId = room.id;
        player.extra.set(ws, meta);
        sendResume(ws, room, player);
        return;
      }
      if (player) {
        meta.roomId = room.id;
        player.ws = ws;
        player.meta = meta;
        player.connected = true;
        player.forfeitAt = null;
        if (player.disconnectTimer) {
          clearTimeout(player.disconnectTimer);
          player.disconnectTimer = null;
        }
        const opponent = room.players[otherSeat(player.seat)];
        sendToPlayer(opponent, { type: "opponentReconnected" });
        broadcastPresence(room);
        if (mode === "tick") resumeTick(room);
        sendResume(ws, room, player);
        broadcastLobby();
        return;
      }
    }
    // Otherwise a fresh connection (or a stale userActiveRoom entry with no
    // matching seat) - drop into the lobby view so the idle screen has a live
    // queue count and match list right away, before the client ever sends
    // {type:"queue"}.
    enterLobby(ws, meta);
    if (invitesEnabled && !watchOnly) inviteHostBack(ws, meta);
  }

  // The engine state of a game still being played, looked up by its record id (recorder.begin's
  // return) - for a route that needs what only the live game knows yet (a cheating report during
  // the game needs the moves played so far). null once the game is over.
  function liveStateByRecordId(recordId) {
    if (!recordId) return null;
    for (const room of rooms.values()) {
      if (room.status === "playing" && room.recordId && String(room.recordId) === String(recordId)) return room.state;
    }
    return null;
  }

  return { handleConnection, liveStateByRecordId };
}

module.exports = { createQuickMatchManager };
