// Online chess games, kept for the players' match history (/games/chess/history), for reviewing a
// finished game on the board, and as the evidence a cheating report is judged on. Web db - the
// bot never reads it.
//
// ChessGames, one document per game, written by realtime/quickMatchManager.js's recorder hooks
// (see socketServer.js) and only by this module:
//   { _id: ObjectId,
//     roomId, rated, fromInvite, status: "playing" | "finished" | "aborted",
//     timeControl: { initialMs, incrementMs },
//     startedAt, endedAt,
//     players: [{ seat, userId, login, displayName, ratingBefore, ratingDelta }],  seat 0 = white
//     playerIds: [userId of seat 0, userId of seat 1],   the history's index
//     moves: [uci], sans: [san],
//     thinkMs: [ms | null], clockAfter: [ms | null],     per ply, see lib/chessMatch.js
//     result: { winnerSeat: 0 | 1 | null, draw, reason } }
//
// The insert at the start and the update at the end are both upserts, so the order they land in
// does not matter. An aborted game (no first move) is kept - somebody may have reported the chat
// in it - but never listed in a history.
//
// ChessGameChats - the game chat, one row per line, written as it is said: a report of an insult
// copies the lines into the report (db/gameReportsRepo.js), and that copy is the only one that
// lasts. These rows expire on their own CHAT_RETENTION_MS after they were written, which is the
// window in which a chat report can still be filed (lib/gameReports.js's CHAT_REPORT_WINDOW_MS
// is shorter, so a report never finds the chat already gone). Nobody but a report reads them.
const { ObjectId } = require("mongodb");
const { connectWeb } = require("./connection");

const CHAT_RETENTION_MS = 48 * 60 * 60 * 1000;
const HISTORY_PAGE = 30;

let games;
let chats;

async function ensureInitialized() {
  if (games) return { games, chats };
  const db = await connectWeb();
  games = db.collection("ChessGames");
  chats = db.collection("ChessGameChats");
  try {
    await games.createIndex({ playerIds: 1, startedAt: -1 });
    await chats.createIndex({ gameId: 1, at: 1 });
    await chats.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  } catch (err) {
    console.error("[chessGamesRepo] index creation failed:", err.message);
  }
  return { games, chats };
}

function toObjectId(id) {
  if (id instanceof ObjectId) return id;
  return typeof id === "string" && ObjectId.isValid(id) && id.length === 24 ? new ObjectId(id) : null;
}

function newGameId() {
  return new ObjectId();
}

async function recordStart(id, info) {
  const { games: col } = await ensureInitialized();
  await col.updateOne(
    { _id: id },
    {
      $setOnInsert: {
        roomId: info.roomId,
        rated: !!info.rated,
        fromInvite: !!info.fromInvite,
        timeControl: info.timeControl,
        startedAt: info.startedAt || new Date(),
        playerIds: info.players.map((p) => String(p.userId)),
        players: info.players,
        status: "playing",
      },
    },
    { upsert: true }
  );
}

// info: { moves, sans, thinkMs, clockAfter, result, aborted, ratingsBefore, ratingDeltas, players }
async function recordFinish(id, info) {
  const { games: col } = await ensureInitialized();
  const players = info.players.map((p, i) => ({
    ...p,
    ratingBefore: info.ratingsBefore ? info.ratingsBefore[i] : null,
    ratingDelta: info.ratingDeltas ? info.ratingDeltas[i] : null,
  }));
  await col.updateOne(
    { _id: id },
    {
      $set: {
        status: info.aborted ? "aborted" : "finished",
        endedAt: new Date(),
        players,
        playerIds: players.map((p) => String(p.userId)),
        moves: info.moves,
        sans: info.sans,
        thinkMs: info.thinkMs,
        clockAfter: info.clockAfter,
        result: info.result,
      },
      $setOnInsert: {
        roomId: info.roomId,
        rated: !!info.rated,
        fromInvite: !!info.fromInvite,
        timeControl: info.timeControl,
        startedAt: info.startedAt || new Date(),
      },
    },
    { upsert: true }
  );
}

async function recordChatLine(gameId, line) {
  const { chats: col } = await ensureInitialized();
  const at = new Date(line.at || Date.now());
  await col.insertOne({
    gameId,
    userId: String(line.userId),
    seat: line.seat,
    name: line.name,
    text: line.text,
    at,
    expiresAt: new Date(at.getTime() + CHAT_RETENTION_MS),
  });
}

async function getChat(gameId) {
  const oid = toObjectId(gameId);
  if (!oid) return [];
  const { chats: col } = await ensureInitialized();
  const rows = await col.find({ gameId: oid }).sort({ at: 1 }).limit(500).toArray();
  return rows.map((r) => ({ userId: r.userId, seat: r.seat, name: r.name, text: r.text, at: r.at }));
}

async function getGame(id) {
  const oid = toObjectId(id);
  if (!oid) return null;
  const { games: col } = await ensureInitialized();
  return col.findOne({ _id: oid });
}

async function getGames(ids) {
  const oids = ids.map(toObjectId).filter(Boolean);
  if (!oids.length) return [];
  const { games: col } = await ensureInitialized();
  return col.find({ _id: { $in: oids } }).toArray();
}

// A player's games, newest first, keyset-paged by startedAt (lib/cursorPaging.js's rule: never
// skip/limit). `before` is the startedAt of the last row already shown.
async function listForUser(userId, { before = null, limit = HISTORY_PAGE } = {}) {
  const { games: col } = await ensureInitialized();
  const query = { playerIds: String(userId), status: "finished" };
  if (before instanceof Date && !Number.isNaN(before.getTime())) query.startedAt = { $lt: before };
  const rows = await col
    .find(query, { projection: { moves: 0, thinkMs: 0, clockAfter: 0 } })
    .sort({ startedAt: -1 })
    .limit(limit + 1)
    .toArray();
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
}

// The accused's most recent finished games, for the analyser's bundle (several games say far more
// about a player than one).
async function recentForUser(userId, limit) {
  const { games: col } = await ensureInitialized();
  return col
    .find({ playerIds: String(userId), status: "finished" })
    .sort({ startedAt: -1 })
    .limit(limit)
    .toArray();
}

// A player of online chess by login, display name or numeric id, from their latest game - the
// admin's way to name somebody to ban without a report. null if they never played online.
async function findPlayer(query) {
  const q = String(query || "").trim().replace(/^@/, "");
  if (!q) return null;
  const { games: col } = await ensureInitialized();
  const esc = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rx = new RegExp("^" + esc + "$", "i");
  const game = await col.findOne(
    { $or: [{ playerIds: q }, { "players.login": rx }, { "players.displayName": rx }] },
    { sort: { startedAt: -1 }, projection: { players: 1 } }
  );
  if (!game) return null;
  const p = (game.players || []).find((x) => x.userId === q || rx.test(x.login || "") || rx.test(x.displayName || ""));
  return p ? { userId: String(p.userId), login: p.login || null, displayName: p.displayName || p.login || String(p.userId) } : null;
}

async function deleteForUsers(userIds) {
  const { games: g, chats: c } = await ensureInitialized();
  const ids = userIds.map(String);
  await c.deleteMany({ userId: { $in: ids } });
  return (await g.deleteMany({ playerIds: { $in: ids } })).deletedCount;
}

module.exports = {
  CHAT_RETENTION_MS,
  HISTORY_PAGE,
  newGameId,
  toObjectId,
  recordStart,
  recordFinish,
  recordChatLine,
  getChat,
  getGame,
  getGames,
  listForUser,
  recentForUser,
  findPlayer,
  deleteForUsers,
};
