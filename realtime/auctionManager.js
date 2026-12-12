// The donation auction: the live half. One Session per channel holds the auction's state
// (lib/auctionState.js), the platform listeners (realtime/auctionConnectors.js) and the sockets of
// /ws/auction - every tab the channel owner (or a site admin) has the auction open in.
//
// Only levels 0-1 connect: the auction decides where the viewers' money goes, which is the
// streamer's call, not a moderator's. The level is re-checked once a minute on the next command.
//
// Everything is in this process's memory, like donation media's queues: one web process serves every
// channel. The state is written to Mongo on every change (debounced), and the listeners restart at
// boot for every channel that had "take donations" switched on.
//
// Luck is rolled HERE, with crypto randomness, and written into the state before any tab animates
// it: every animation (case, pinball, plinko, darts, golf, fishing) shows a result that already
// exists. A roll also gets a `seed`, which fixes the look that is not the outcome - where the dart
// sticks, which fish of that multiplier is pulled out - so the same donor's later rolls can draw
// the earlier ones where they were (`past`, see pastRolls in lib/auctionState.js).
const crypto = require("crypto");
const auctionRepo = require("../db/auctionRepo");
const channelsRepo = require("../db/channelsRepo");
const { computePermission } = require("../middleware/permissions");
const { AuctionState, AUTO_ADD } = require("../lib/auctionState");
const Luck = require("../lib/auctionLuck");
const { CONNECTORS } = require("./auctionConnectors");
const { createCurrencyRates } = require("../lib/currencyRates");
const { createLotLookup } = require("../lib/auctionLotLookup");
const { createIgdb } = require("../lib/igdb");
const { ensureAppAccessToken } = require("../twitch/appToken");
const env = require("../config/env");

const SAVE_DEBOUNCE_MS = 1000;
// The commands undo can take back (lib/auctionState.js, checkpoint/undoLast).
const UNDOABLE = new Set([
  "lot.add", "lot.adjust", "lot.rename", "lot.remove", "lot.card", "lot.alias",
  "donation.add", "donation.assign", "donation.newLot", "donation.split", "donation.random",
  "donation.dismiss", "donation.undo", "donation.setValue",
]);
const BROADCAST_DEBOUNCE_MS = 40;
const PERMISSION_RECHECK_MS = 60 * 1000;
const MAX_MESSAGE_BYTES = 8192;
const RATE_WINDOW_MS = 10 * 1000;
const RATE_MAX = 60;
const MAX_LEVEL = 1;
// How long a donation's sum waits for the rates table before it is shown without one.
const CONVERT_TIMEOUT_MS = 12 * 1000;

const sessions = new Map(); // channelId -> Session
const rates = createCurrencyRates({ store: auctionRepo.ratesStore });
let lookup = null; // created on first use - reads TMDB_READ_TOKEN from the environment

function lotLookup() {
  if (!lookup) {
    // Game cards come from IGDB through the site's own Twitch app (lib/igdb.js); without a client id
    // the lookup falls back to Steam's store search.
    const igdb = env.twitchClientId ? createIgdb({ clientId: env.twitchClientId, getToken: ensureAppAccessToken }) : null;
    lookup = createLotLookup({ tmdbToken: process.env.TMDB_READ_TOKEN || null, igdb });
  }
  return lookup;
}

// crypto.randomInt takes a range below 2^48, hence 47 bits.
const uniform = () => crypto.randomInt(0, 2 ** 47) / 2 ** 47;

class Session {
  constructor(channelId, channelLogin) {
    this.channelId = String(channelId);
    this.channelLogin = channelLogin;
    this.sockets = new Set(); // ws
    this.connectors = {};
    this.status = {}; // platform -> { connected, error }
    this.config = null; // auctionRepo.findByChannelId()
    this.saveTimer = null;
    this.broadcastTimer = null;
    this.lookedUp = new Map(); // lotId -> the name a lookup was started for
    this.state = new AuctionState({ onChange: () => this.changed() });
    this.ready = Promise.resolve()
      .then(() => auctionRepo.findByChannelId(this.channelId, { channelId: this.channelId, channelLogin }))
      .then((config) => {
        this.config = config;
        this.state.setTimerConfig(config.settings.timer);
        return auctionRepo.loadState(this.channelId);
      })
      .then((stored) => {
        this.state.restore(stored);
        // Lots whose lookup never finished before a restart get another one.
        for (const lot of this.state.lots) if (lot.info) this.lookedUp.set(lot.id, lot.name);
      })
      .catch((err) => console.error(`[auction] ${channelLogin}: could not load:`, err.message));
  }

  get settings() {
    return this.config ? this.config.settings : null;
  }

  changed() {
    this.scheduleSave();
    this.scheduleBroadcast();
    this.lookupLots();
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      auctionRepo.saveState(this.channelId, this.state.toStored()).catch((err) => console.error(`[auction] ${this.channelLogin}: save failed:`, err.message));
    }, SAVE_DEBOUNCE_MS);
  }

  scheduleBroadcast() {
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      this.broadcast({ type: "state", ...this.view() });
    }, BROADCAST_DEBOUNCE_MS);
  }

  view() {
    return {
      state: this.state.snapshot(Date.now()),
      status: this.status,
      receiving: Boolean(this.config && this.config.receiving),
      autoAdd: this.config ? this.config.settings.autoAdd : "off",
      platforms: this.platformsConfigured(),
      serverNow: Date.now(),
    };
  }

  platformsConfigured() {
    const c = this.config || {};
    return Object.entries(CONNECTORS).filter(([, { configKey }]) => c[configKey]).map(([name]) => name);
  }

  broadcast(message) {
    const text = JSON.stringify(message);
    for (const ws of this.sockets) if (ws.readyState === 1) ws.send(text);
  }

  // --- listeners ---------------------------------------------------------------------------------

  applyConfig(config) {
    this.stopConnectors();
    this.config = config;
    this.state.setTimerConfig(config.settings.timer);
    if (config.receiving) {
      for (const [platform, { configKey, connect }] of Object.entries(CONNECTORS)) {
        const platformConfig = config[configKey];
        if (!platformConfig) continue;
        this.status[platform] = { connected: false, error: null };
        try {
          this.connectors[platform] = connect(platformConfig, {
            onDonation: (donation) => this.onDonation(donation).catch((err) => console.error(`[auction] ${this.channelLogin}: donation failed:`, err)),
            onStatus: (status) => this.setStatus(platform, status),
          });
        } catch (err) {
          console.error(`[auction] ${this.channelLogin}: ${platform} failed to start:`, err);
          this.status[platform] = { connected: false, error: err.message };
        }
      }
    }
    this.scheduleBroadcast();
  }

  stopConnectors() {
    for (const connector of Object.values(this.connectors)) {
      try {
        connector.stop();
      } catch (err) {
        console.error(`[auction] ${this.channelLogin}: stopping a listener failed:`, err.message);
      }
    }
    this.connectors = {};
    this.status = {};
  }

  setStatus(platform, { connected, error }) {
    const before = this.status[platform];
    if (!before) return;
    if (before.connected === connected && before.error === (error || null)) return;
    if (before.connected !== connected) console.log(`[auction] ${this.channelLogin}: ${platform} ${connected ? "connected" : "disconnected"}${error ? ` (${error})` : ""}`);
    this.status[platform] = { connected, error: error || null };
    this.scheduleBroadcast();
  }

  async onDonation(parsed) {
    const settings = this.settings;
    if (!settings || !this.config.receiving) return;
    const original = parsed.amount;
    let value = null;
    if (original) {
      const target = settings.currency;
      const from = original.currency || target;
      value = await Promise.race([
        rates.convert(original.value, from, target),
        new Promise((resolve) => setTimeout(() => resolve(null), CONVERT_TIMEOUT_MS).unref()),
      ]);
    }
    this.state.addDonation(
      { dedupeKey: parsed.dedupeKey, testKey: parsed.testKey, platform: parsed.platform, donor: parsed.donor, message: parsed.message, original, value, test: parsed.test },
      { luck: settings.luck, now: Date.now(), autoAdd: settings.autoAdd }
    );
  }

  // --- lot cards ---------------------------------------------------------------------------------

  lookupLots() {
    const kinds = this.settings && this.settings.lookup;
    if (!kinds || (!kinds.games && !kinds.films)) return;
    for (const lot of this.state.lots) {
      if (lot.info || lot.infoOff || this.lookedUp.get(lot.id) === lot.name) continue;
      const { id, name } = lot;
      this.lookedUp.set(id, name);
      lotLookup()
        .guess(name, kinds)
        .then((info) => info && this.state.setLotInfo(id, info, name))
        .catch((err) => console.error(`[auction] ${this.channelLogin}: lookup failed:`, err.message));
    }
  }
}

function getSession(channelId, channelLogin) {
  const key = String(channelId);
  let session = sessions.get(key);
  if (!session) {
    session = new Session(key, channelLogin);
    sessions.set(key, session);
  }
  return session;
}

// Boot: start listening for every channel that had the switch on.
async function start() {
  try {
    const configs = await auctionRepo.listReceiving();
    for (const config of configs) {
      const session = getSession(config.channelId, config.channelLogin);
      await session.ready;
      session.applyConfig(config);
    }
    if (configs.length) console.log(`[auction] listening for ${configs.length} channel(s)`);
  } catch (err) {
    console.error("[auction] start failed:", err);
  }
}

// After the settings page saved something for this channel.
async function reload(channel) {
  const session = getSession(channel.channelId, channel.channelLogin);
  await session.ready;
  session.applyConfig(await auctionRepo.findByChannelId(channel.channelId, channel));
}

function statusOf(channelId) {
  const session = sessions.get(String(channelId));
  return session ? JSON.parse(JSON.stringify(session.status)) : {};
}

function ratesInfo() {
  return rates.info();
}

// --- the socket ----------------------------------------------------------------------------------

async function authorizeUpgrade(req, sessionUser) {
  let query;
  try {
    query = new URL(req.url, "http://placeholder").searchParams;
  } catch (_) {
    return null;
  }
  const login = (query.get("channel") || "").toLowerCase();
  if (!sessionUser || !sessionUser.userId || !/^[a-z0-9_]{1,25}$/.test(login)) return null;
  const channel = await channelsRepo.findByLogin(login);
  if (!channel) return null;
  const level = await computePermission(sessionUser.userId, login);
  if (level > MAX_LEVEL) return null;
  return {
    channelId: String(channel.channelId),
    channelLogin: channel.channelLogin,
    userId: String(sessionUser.userId),
    checkedAt: Date.now(),
  };
}

async function stillAllowed(principal) {
  if (Date.now() - principal.checkedAt < PERMISSION_RECHECK_MS) return true;
  const level = await computePermission(principal.userId, principal.channelLogin);
  principal.checkedAt = Date.now();
  return level <= MAX_LEVEL;
}

function rateLimited(ws) {
  const now = Date.now();
  if (!ws.rate || now - ws.rate.start > RATE_WINDOW_MS) ws.rate = { start: now, count: 0 };
  ws.rate.count++;
  return ws.rate.count > RATE_MAX;
}

function parseMessage(data) {
  if (!data || data.length > MAX_MESSAGE_BYTES) return null;
  try {
    const msg = JSON.parse(String(data));
    return msg && typeof msg.type === "string" ? msg : null;
  } catch (_) {
    return null;
  }
}

const asId = (v) => (Number.isInteger(v) && v > 0 ? v : null);
const asText = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
const asNumber = (v) => {
  const n = Number(typeof v === "string" ? v.replace(",", ".") : v);
  return Number.isFinite(n) ? n : NaN;
};

// The animation of a roll: the donor's word when allowed and switched on, else a random one of
// those switched on. `fake` (the case's "spice") is the index of a wrong outcome the strip stops on
// first before slipping onto the real one.
function chooseAnimation(luck, donation, odds, index) {
  const on = Luck.ANIMATION_KEYS.filter((k) => luck.animations[k]);
  let animation = luck.donorChoice && donation.animation && luck.animations[donation.animation] ? donation.animation : null;
  if (!animation) animation = on[crypto.randomInt(0, on.length)] || "case";
  let fake = null;
  if (animation === "case" && luck.spice > 0 && crypto.randomInt(0, 100) < luck.spice) {
    const others = odds.map((o, i) => i).filter((i) => i !== index && odds[i].w > 0);
    if (others.length) fake = others[crypto.randomInt(0, others.length)];
  }
  return { animation, fake };
}

async function handleCommand(session, ws, principal, msg) {
  const reply = (body) => ws.readyState === 1 && ws.send(JSON.stringify({ type: "reply", for: msg.type, req: msg.req, ...body }));
  if (!(await stillAllowed(principal))) {
    ws.close(4003, "forbidden");
    return;
  }
  const s = session.state;
  const now = Date.now();
  // Everything the streamer changes can be taken back with undo - except a luck roll, which is
  // rolled once.
  const undoable = UNDOABLE.has(msg.type);
  if (undoable) s.checkpoint();
  let result;
  switch (msg.type) {
    case "lot.add":
      result = s.addLot(asText(msg.name, 200), msg.amount === "" || msg.amount === undefined ? 0 : asNumber(msg.amount), now);
      break;
    case "lot.adjust":
      result = s.adjustLot(asId(msg.id), asText(msg.expr, 30), now);
      break;
    case "lot.rename":
      result = s.renameLot(asId(msg.id), asText(msg.name, 200));
      if (result.ok) session.lookedUp.delete(result.lot.id);
      break;
    case "lot.remove":
      result = s.removeLot(asId(msg.id));
      break;
    case "lot.card": {
      const id = asId(msg.id);
      if (msg.ref === null) {
        result = s.setLotInfo(id, null);
        break;
      }
      const info = await lotLookup().byRef(asText(msg.ref, 40));
      result = info ? s.setLotInfo(id, info) : { ok: false, error: "notFound" };
      break;
    }
    case "lot.candidates": {
      const lot = s.lot(asId(msg.id));
      if (!lot) return reply({ ok: false, error: "noLot" });
      return reply({ ok: true, id: lot.id, candidates: await lotLookup().candidates(asText(msg.query, 100) || lot.name, session.settings.lookup) });
    }
    case "donation.add": {
      // "Add as a donation": the streamer's own test of the luck and the placing, typed by hand.
      const value = asNumber(msg.amount);
      if (!(value > 0)) return reply({ ok: false, error: "bad" });
      result = s.addDonation(
        { platform: "manual", donor: asText(msg.donor, 64), message: asText(msg.message, 500), original: { value, currency: session.settings.currency }, value, manual: true },
        { luck: session.settings.luck, now, autoAdd: session.settings.autoAdd }
      );
      break;
    }
    case "donation.assign":
      result = s.assign(asId(msg.id), asId(msg.lotId), now);
      break;
    case "donation.newLot":
      result = s.newLotFrom(asId(msg.id), asText(msg.name, 200), now);
      break;
    case "donation.split": {
      const parts = Array.isArray(msg.parts)
        ? msg.parts.slice(0, 20).map((p) => ({ lotId: asId(p && p.lotId) || undefined, newName: asText(p && p.newName, 200), value: asNumber(p && p.value) }))
        : null;
      result = s.place(asId(msg.id), parts, now);
      break;
    }
    case "donation.random":
      result = s.random(asId(msg.id), uniform(), now);
      break;
    case "donation.dismiss":
      result = s.dismiss(asId(msg.id), now);
      break;
    case "donation.undo":
      result = s.undo(asId(msg.id));
      break;
    case "donation.setValue":
      result = s.setValue(asId(msg.id), asNumber(msg.value));
      break;
    case "donation.roll": {
      const luck = session.settings.luck;
      if (!luck.enabled) return reply({ ok: false, error: "luckOff" });
      result = s.roll(asId(msg.id), { odds: luck.odds, u: uniform(), now });
      if (result.ok) {
        const d = result.donation;
        Object.assign(d.roll, chooseAnimation(luck, d, d.roll.odds, d.roll.index), { seed: crypto.randomInt(1, 2 ** 31 - 1) });
        // Every open tab plays it; the one that pressed the button is told it was its own.
        const roll = { ...d.roll, past: s.pastRolls(d) };
        session.broadcast({ type: "rolled", donationId: d.id, donor: d.donor, message: d.message, roll });
        result = { ok: true };
      }
      break;
    }
    case "timer.start":
      result = s.timerStart(now);
      break;
    case "timer.pause":
      result = s.timerPause(now);
      break;
    case "timer.add":
      result = s.timerAdd(asNumber(msg.seconds), now);
      break;
    case "timer.reset":
      result = s.timerReset();
      break;
    case "wheel.winner":
      result = s.setWinner(asId(msg.lotId), asText(msg.mode, 20), now);
      break;
    case "auction.finish": {
      result = s.finish(now);
      if (result.ok) {
        session.lookedUp.clear();
        auctionRepo.addHistory(session.channelId, result.summary).catch((err) => console.error(`[auction] ${session.channelLogin}: history write failed:`, err.message));
        result = { ok: true };
      }
      break;
    }
    case "undo":
      result = s.undoLast();
      break;
    case "lot.alias":
      result = s.learnAlias(asText(msg.term, 60), asId(msg.lotId));
      break;
    case "autoAdd": {
      const mode = AUTO_ADD.includes(msg.mode) ? msg.mode : null;
      if (!mode) return reply({ ok: false, error: "bad" });
      const channel = { channelId: session.channelId, channelLogin: session.channelLogin };
      const settings = { ...session.config.settings, autoAdd: mode };
      await auctionRepo.saveSettings(channel, settings);
      session.config = { ...session.config, settings };
      session.scheduleBroadcast();
      result = { ok: true };
      break;
    }
    case "receiving": {
      const on = msg.on === true;
      await auctionRepo.setReceiving({ channelId: session.channelId, channelLogin: session.channelLogin }, on);
      session.applyConfig({ ...session.config, receiving: on });
      result = { ok: true };
      break;
    }
    default:
      return;
  }
  if (undoable && !(result && result.ok)) s.dropCheckpoint();
  reply({ ok: Boolean(result && result.ok), error: result && result.error });
}

async function handleConnection(ws, principal) {
  const session = getSession(principal.channelId, principal.channelLogin);
  const pending = [];
  let ready = false;

  const onMessage = async (data) => {
    if (rateLimited(ws)) return;
    const msg = parseMessage(data);
    if (!msg) return;
    try {
      await handleCommand(session, ws, principal, msg);
    } catch (err) {
      console.error(`[auction] ${session.channelLogin}: command ${msg.type} failed:`, err);
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "reply", for: msg.type, req: msg.req, ok: false, error: "server" }));
    }
  };

  ws.on("message", (data) => (ready ? onMessage(data) : pending.push(data)));
  ws.on("error", () => {});

  await session.ready;
  if (ws.readyState !== 1) return;
  session.sockets.add(ws);
  ws.on("close", () => session.sockets.delete(ws));
  ws.send(JSON.stringify({ type: "state", ...session.view() }));
  ready = true;
  for (const data of pending.splice(0)) onMessage(data);
}

module.exports = {
  start,
  reload,
  statusOf,
  ratesInfo,
  authorizeUpgrade,
  handleConnection,
  _sessions: sessions,
};
