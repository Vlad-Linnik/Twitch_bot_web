// Web-only (the bot never reads these - see ../CLAUDE.md's shared-collections table): the donation
// auction's collections.
//
// AuctionSettings - one row per channel, written from /:channel/auction/settings:
//   { channelId, channelLogin,
//     donationAlerts: { tokenEnc },            the alert widget's token
//     donatello:      { userIdEnc },           read off any of the streamer's widget pages
//     donatePay:      { tokenEnc, origin },    the alert box's token
//     receiving,                               the auction page's "take donations" switch
//     settings: lib/auctionSettings.js's normalizeSettings() shape,
//     createdAt, updatedAt }
// The platform credentials are encrypted at rest (lib/tokenCrypto.js): each of them reads the
// streamer's donations, donor names included. These are the auction's own keys, separate from
// donation media's (DonationMediaSettings) - the two features listen to different widgets.
//
// AuctionStates - one row per channel: lib/auctionState.js's toStored(), so a deploy loses neither
// the lots nor a donation nobody has placed yet.
//
// AuctionHistory - one row per finished auction: { channelId, summary, at }.
//
// CurrencyRates - one global row (_id "usd"): the last exchange-rate table that loaded
// (lib/currencyRates.js), so a restart while the provider is down still converts.
const { connectWeb } = require("./connection");
const { encrypt, decrypt } = require("../lib/tokenCrypto");
const { normalizeSettings } = require("../lib/auctionSettings");

let cols = null;

async function ensureInitialized() {
  if (cols) return cols;
  const db = await connectWeb();
  const c = {
    settings: db.collection("AuctionSettings"),
    states: db.collection("AuctionStates"),
    history: db.collection("AuctionHistory"),
    rates: db.collection("CurrencyRates"),
  };
  // A failed createIndex must not fail the request that happened to trigger it (../CLAUDE.md,
  // "A repo's ensureInitialized() must not be able to fail a page render").
  try {
    await Promise.all([
      c.settings.createIndex({ channelId: 1 }, { unique: true }),
      c.states.createIndex({ channelId: 1 }, { unique: true }),
      c.history.createIndex({ channelId: 1, at: -1 }),
    ]);
  } catch (err) {
    console.error("[auctionRepo] createIndex failed:", err.message);
  }
  cols = c;
  return cols;
}

function tryDecrypt(value) {
  if (!value) return "";
  try {
    return decrypt(value);
  } catch (err) {
    console.error("[auctionRepo] could not decrypt a stored key:", err.message);
    return "";
  }
}

// The decrypted view: { channelId, channelLogin, receiving, settings, donationAlerts: { token } |
// null, donatello: { userId } | null, donatePay: { token, origin } | null }.
function toConfig(doc, channel) {
  const d = doc || {};
  const da = d.donationAlerts && tryDecrypt(d.donationAlerts.tokenEnc);
  const dn = d.donatello && tryDecrypt(d.donatello.userIdEnc);
  const dp = d.donatePay && tryDecrypt(d.donatePay.tokenEnc);
  return {
    channelId: String(d.channelId || (channel && channel.channelId) || ""),
    channelLogin: d.channelLogin || (channel && channel.channelLogin) || "",
    receiving: d.receiving === true,
    settings: normalizeSettings(d.settings),
    donationAlerts: da ? { token: da } : null,
    donatello: dn ? { userId: dn } : null,
    donatePay: dp ? { token: dp, origin: d.donatePay.origin } : null,
    updatedAt: d.updatedAt || null,
  };
}

async function findByChannelId(channelId, channel) {
  const { settings } = await ensureInitialized();
  return toConfig(await settings.findOne({ channelId: String(channelId) }), channel || { channelId });
}

async function upsert(channel, set) {
  const { settings } = await ensureInitialized();
  await settings.updateOne(
    { channelId: String(channel.channelId) },
    {
      $setOnInsert: { channelId: String(channel.channelId), createdAt: new Date() },
      $set: { channelLogin: channel.channelLogin, ...set, updatedAt: new Date() },
    },
    { upsert: true }
  );
}

const saveSettings = (channel, settings) => upsert(channel, { settings: normalizeSettings(settings) });
const setReceiving = (channel, on) => upsert(channel, { receiving: Boolean(on) });
const setDonationAlerts = (channel, { token }) => upsert(channel, { donationAlerts: { tokenEnc: encrypt(token) } });
const setDonatello = (channel, { userId }) => upsert(channel, { donatello: { userIdEnc: encrypt(userId) } });
const setDonatePay = (channel, { token, origin }) => upsert(channel, { donatePay: { tokenEnc: encrypt(token), origin } });

async function clearPlatform(channel, key) {
  if (!["donationAlerts", "donatello", "donatePay"].includes(key)) return;
  await upsert(channel, { [key]: null });
}

// Channels whose listeners start at boot: receiving on, at least one platform.
async function listReceiving() {
  const { settings } = await ensureInitialized();
  const docs = await settings.find({ receiving: true }).toArray();
  return docs.map((d) => toConfig(d)).filter((c) => c.donationAlerts || c.donatello || c.donatePay);
}

async function loadState(channelId) {
  const { states } = await ensureInitialized();
  const doc = await states.findOne({ channelId: String(channelId) });
  return doc ? doc.state : null;
}

async function saveState(channelId, state) {
  const { states } = await ensureInitialized();
  await states.updateOne({ channelId: String(channelId) }, { $set: { state, updatedAt: new Date() } }, { upsert: true });
}

async function addHistory(channelId, summary) {
  const { history } = await ensureInitialized();
  await history.insertOne({ channelId: String(channelId), summary, at: new Date() });
}

async function listHistory(channelId, limit = 20) {
  const { history } = await ensureInitialized();
  return history.find({ channelId: String(channelId) }).sort({ at: -1 }).limit(limit).toArray();
}

// The store lib/currencyRates.js keeps its last table in.
const ratesStore = {
  async load() {
    const { rates } = await ensureInitialized();
    const doc = await rates.findOne({ _id: "usd" });
    return doc ? { rates: doc.rates, fetchedAt: doc.fetchedAt, updatedAt: doc.updatedAt } : null;
  },
  async save(table) {
    const { rates } = await ensureInitialized();
    await rates.updateOne({ _id: "usd" }, { $set: table }, { upsert: true });
  },
};

module.exports = {
  findByChannelId,
  saveSettings,
  setReceiving,
  setDonationAlerts,
  setDonatello,
  setDonatePay,
  clearPlatform,
  listReceiving,
  loadState,
  saveState,
  addHistory,
  listHistory,
  ratesStore,
};
