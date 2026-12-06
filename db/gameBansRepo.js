// GameBans - restrictions on online chess players, set and lifted by a site admin
// (/admin/game-bans, and the buttons on /admin/game-reports). Web db; the rules are
// lib/gameBans.js.
//
//   { _id, game: "chess", userId, login, displayName,
//     kind: "chat" | "online", until: Date | null (for good), reason,
//     createdBy: { userId, login }, createdAt,
//     reportId: ObjectId | null,           the report it was given for, if any
//     liftedAt: Date | null, liftedBy: { userId, login } | null }
//
// A row is never deleted: lifted and expired ones are the history the panel shows. A new ban of a
// kind replaces the one in force (that one is lifted at the same moment), so there is at most one
// active row per player and kind.
//
// The game server asks "is this player barred?" on every queue and chat message, so the answer
// must be synchronous: the active rows are mirrored in memory, loaded at boot, re-read every
// REFRESH_MS (a ban set by another process, an expiry) and updated at once by every write here -
// the admin pages and the sockets live in the same process, so a ban bites on the next message.
const { connectWeb } = require("./connection");
const { isActive } = require("../lib/gameBans");

const GAME = "chess";
const REFRESH_MS = 60 * 1000;
const HISTORY_LIMIT = 100;

let collection;
// userId -> { chat: row | undefined, online: row | undefined }
let active = new Map();
let refreshTimer = null;

async function ensureInitialized() {
  if (collection) return collection;
  const db = await connectWeb();
  collection = db.collection("GameBans");
  try {
    await collection.createIndex({ game: 1, userId: 1, kind: 1, liftedAt: 1 });
    await collection.createIndex({ game: 1, createdAt: -1 });
  } catch (err) {
    console.error("[gameBansRepo] index creation failed:", err.message);
  }
  return collection;
}

function rebuild(rows) {
  const next = new Map();
  const now = Date.now();
  for (const r of rows) {
    if (!isActive(r, now)) continue;
    const e = next.get(r.userId) || {};
    e[r.kind] = r;
    next.set(r.userId, e);
  }
  active = next;
}

async function refresh() {
  const col = await ensureInitialized();
  const rows = await col
    .find({ game: GAME, liftedAt: null, $or: [{ until: null }, { until: { $gt: new Date() } }] })
    .toArray();
  rebuild(rows);
}

function start() {
  if (refreshTimer) return;
  refresh().catch((err) => console.error("[gameBansRepo] initial load failed:", err.message));
  refreshTimer = setInterval(() => refresh().catch((err) => console.error("[gameBansRepo] refresh failed:", err.message)), REFRESH_MS);
  refreshTimer.unref();
}

// Synchronous, from the mirror: the active row of this kind, or null.
function activeBan(userId, kind) {
  const e = active.get(String(userId));
  const row = e && e[kind];
  return row && isActive(row) ? row : null;
}

function activeFor(userId) {
  return { chat: activeBan(userId, "chat"), online: activeBan(userId, "online") };
}

// target: { userId, login, displayName }; admin: req.user.
async function ban({ target, kinds, until, reason, admin, reportId = null }) {
  const col = await ensureInitialized();
  const now = new Date();
  const userId = String(target.userId);
  const by = { userId: String(admin.userId), login: admin.login };
  for (const kind of kinds) {
    await col.updateMany({ game: GAME, userId, kind, liftedAt: null }, { $set: { liftedAt: now, liftedBy: by, replaced: true } });
    await col.insertOne({
      game: GAME,
      userId,
      login: target.login || null,
      displayName: target.displayName || target.login || userId,
      kind,
      until,
      reason: reason || "",
      createdBy: by,
      createdAt: now,
      reportId,
      liftedAt: null,
      liftedBy: null,
    });
  }
  await refresh();
}

async function lift(oid, admin) {
  const col = await ensureInitialized();
  const row = await col.findOne({ _id: oid, game: GAME });
  if (!row || row.liftedAt) return null;
  await col.updateOne({ _id: oid }, { $set: { liftedAt: new Date(), liftedBy: { userId: String(admin.userId), login: admin.login } } });
  await refresh();
  return row;
}

async function listActive() {
  await refresh();
  const rows = [];
  for (const e of active.values()) for (const k of ["online", "chat"]) if (e[k]) rows.push(e[k]);
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

// Lifted, replaced and expired rows, newest first.
async function listHistory() {
  const col = await ensureInitialized();
  const now = new Date();
  return col
    .find({ game: GAME, $or: [{ liftedAt: { $ne: null } }, { until: { $ne: null, $lte: now } }] })
    .sort({ createdAt: -1 })
    .limit(HISTORY_LIMIT)
    .toArray();
}

async function deleteForUsers(userIds) {
  const col = await ensureInitialized();
  const r = await col.deleteMany({ userId: { $in: userIds.map(String) } });
  await refresh();
  return r.deletedCount;
}

module.exports = { GAME, start, refresh, activeBan, activeFor, ban, lift, listActive, listHistory, deleteForUsers };
