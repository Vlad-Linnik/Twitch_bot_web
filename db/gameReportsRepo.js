// Player reports about an online game: an insult in the game chat, or cheating. Filed from the
// game page (routes/games.js), reviewed by a site admin on /admin/game-reports. Web db.
//
// GameReports:
//   { _id, game: "chess", gameId: ObjectId, kind: "chat" | "cheat",
//     reporterId, reporterName, accusedId, accusedName,
//     comment,                     the reporter's own words, cleaned (lib/gameReports.js)
//     chat: [{ userId, seat, name, text, at }] | absent,
//                                  kind "chat" only: the game's whole chat, copied at report time.
//                                  This copy is the only lasting record of a game chat
//                                  (db/chessGamesRepo.js lets the rest expire) and only admins
//                                  ever see it.
//     createdAt,
//     status: "open" | "dismissed" | "actioned", resolvedBy: { userId, login }, resolvedAt }
//
// A cheat report keeps no copy of the game: the ChessGames document is never deleted by the
// site, and the admin downloads it from there for the local analyser.
const { connectWeb } = require("./connection");

const STATUSES = ["open", "dismissed", "actioned"];
const PAGE = 50;

let collection;

async function ensureInitialized() {
  if (collection) return collection;
  const db = await connectWeb();
  collection = db.collection("GameReports");
  try {
    await collection.createIndex({ gameId: 1, reporterId: 1, kind: 1 }, { unique: true });
    await collection.createIndex({ status: 1, createdAt: -1 });
    await collection.createIndex({ accusedId: 1, createdAt: -1 });
  } catch (err) {
    console.error("[gameReportsRepo] index creation failed:", err.message);
  }
  return collection;
}

// -> { created: true, report } | { created: false } when this reporter already filed this kind.
async function createReport(doc) {
  const col = await ensureInitialized();
  const report = { ...doc, createdAt: new Date(), status: "open" };
  try {
    const r = await col.insertOne(report);
    return { created: true, report: { ...report, _id: r.insertedId } };
  } catch (err) {
    if (err && err.code === 11000) return { created: false };
    throw err;
  }
}

// What this player already reported in one game: ["chat", "cheat"] subset.
async function kindsReportedBy(gameId, reporterId) {
  const col = await ensureInitialized();
  const rows = await col.find({ gameId, reporterId: String(reporterId) }, { projection: { kind: 1 } }).toArray();
  return rows.map((r) => r.kind);
}

async function list({ status = "open", kind = null, before = null } = {}) {
  const col = await ensureInitialized();
  const query = {};
  if (STATUSES.includes(status)) query.status = status;
  if (kind === "chat" || kind === "cheat") query.kind = kind;
  if (before instanceof Date && !Number.isNaN(before.getTime())) query.createdAt = { $lt: before };
  const rows = await col.find(query).sort({ createdAt: -1 }).limit(PAGE + 1).toArray();
  return { rows: rows.slice(0, PAGE), hasMore: rows.length > PAGE };
}

async function countOpen() {
  const col = await ensureInitialized();
  return col.countDocuments({ status: "open" });
}

// How often the accused has been reported, by kind, over all time - shown next to each report so
// an admin sees a pattern rather than one complaint.
async function countsForAccused(accusedIds) {
  const col = await ensureInitialized();
  const ids = [...new Set(accusedIds.map(String))];
  if (!ids.length) return new Map();
  const rows = await col
    .aggregate([{ $match: { accusedId: { $in: ids } } }, { $group: { _id: { a: "$accusedId", k: "$kind" }, n: { $sum: 1 } } }])
    .toArray();
  const out = new Map();
  for (const r of rows) {
    const e = out.get(r._id.a) || { chat: 0, cheat: 0 };
    e[r._id.k] = r.n;
    out.set(r._id.a, e);
  }
  return out;
}

async function listForAccused(accusedId, kind) {
  const col = await ensureInitialized();
  return col.find({ accusedId: String(accusedId), kind }, { projection: { chat: 0 } }).sort({ createdAt: -1 }).limit(200).toArray();
}

async function getReport(oid) {
  const col = await ensureInitialized();
  return col.findOne({ _id: oid });
}

async function resolve(oid, status, admin) {
  if (!STATUSES.includes(status)) return false;
  const col = await ensureInitialized();
  const set =
    status === "open"
      ? { status, resolvedBy: null, resolvedAt: null }
      : { status, resolvedBy: { userId: String(admin.userId), login: admin.login }, resolvedAt: new Date() };
  const r = await col.updateOne({ _id: oid }, { $set: set });
  return r.matchedCount > 0;
}

async function deleteForUsers(userIds) {
  const col = await ensureInitialized();
  const ids = userIds.map(String);
  return (await col.deleteMany({ $or: [{ reporterId: { $in: ids } }, { accusedId: { $in: ids } }] })).deletedCount;
}

module.exports = { STATUSES, PAGE, createReport, kindsReportedBy, list, countOpen, countsForAccused, listForAccused, getReport, resolve, deleteForUsers };
