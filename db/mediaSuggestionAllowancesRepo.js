// Extra room for one person's waiting suggestions (MediaSuggestionAllowances, web db): one doc per
// {channelLogin (no '#'), kind, userId}, {extra, login, updatedBy, updatedAt}. The base limit is
// lib/mediaSuggestions.js's MAX_OPEN_SUGGESTIONS; `extra` is added on top by a moderator, and it is
// room, not a stock of tickets - it stays until a moderator lowers it, and frees up again as the
// person's suggestions are decided. No row = no extra.
const { connectWeb } = require("./connection");
const { cleanExtra } = require("../lib/mediaSuggestions");

let collection;

async function ensureInitialized() {
  if (collection) return collection;
  const db = await connectWeb();
  collection = db.collection("MediaSuggestionAllowances");
  try {
    await collection.createIndex({ channelLogin: 1, kind: 1, userId: 1 }, { unique: true });
  } catch (err) {
    console.error("[mediaSuggestionAllowancesRepo] createIndex failed:", err.message);
  }
  return collection;
}

async function getExtra(channelLogin, kind, userId) {
  if (!userId) return 0;
  const col = await ensureInitialized();
  const doc = await col.findOne({ channelLogin: channelLogin.toLowerCase(), kind, userId: String(userId) });
  return cleanExtra(doc?.extra);
}

// Sets the extra (clamped); 0 removes the row. Returns {before, after}.
async function setExtra(channelLogin, kind, userId, extra, { login, updatedBy }) {
  const col = await ensureInitialized();
  const filter = { channelLogin: channelLogin.toLowerCase(), kind, userId: String(userId) };
  const after = cleanExtra(extra);
  const prev = after === 0
    ? await col.findOneAndDelete(filter)
    : await col.findOneAndUpdate(
        filter,
        { $set: { extra: after, login: login || null, updatedBy: String(updatedBy), updatedAt: new Date() } },
        { upsert: true, returnDocument: "before" }
      );
  return { before: cleanExtra(prev?.extra), after };
}

module.exports = { getExtra, setExtra };
