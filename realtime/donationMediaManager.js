// Donation media: the live half. One Session per channel holds the queue
// (lib/donationMediaQueue.js), the platform listeners (realtime/donationMediaConnectors.js) and the
// sockets of /ws/donation-media - the OBS players, the OBS panel docks and the moderators' panels on
// the site.
//
// Who may connect is decided in authorizeUpgrade (called by realtime/socketServer.js before the
// handshake), because two of the three kinds of client have no session: an OBS browser source and
// an OBS dock carry no login cookie, so they authenticate with the secret key in their link
// (DonationMediaSettings.playerKey / panelKey). A moderator on the site authenticates with the
// session like every other socket here, and gets control only while middleware/permissions.js's
// section check for "donationMedia" says yes - otherwise a read-only view.
//
// Everything is in this process's memory, as the Durak rooms are: one web process serves every
// channel. The queue is written to Mongo on every change (debounced), so a restart loses at most
// the last second, and the listeners are restarted at boot for every configured channel.
const donationMediaRepo = require("../db/donationMediaRepo");
const donationMediaActionsRepo = require("../db/donationMediaActionsRepo");
const actionLog = require("../lib/donationMediaActionLog");
const donationMediaNowPlayingRepo = require("../db/donationMediaNowPlayingRepo");
const donationMediaChatCommandsRepo = require("../db/donationMediaChatCommandsRepo");
const chatCommand = require("../lib/donationMediaChatCommand");
const channelsRepo = require("../db/channelsRepo");
const channelConfigRepo = require("../db/channelConfigRepo");
const { computePermission, canEditSectionAt } = require("../middleware/permissions");
const { MediaQueue } = require("../lib/donationMediaQueue");
const { extractVideoId } = require("../lib/donationMedia");
const { CONNECTORS } = require("./donationMediaConnectors");
const radioSources = require("../lib/radioSources");
const { MusicRadio } = require("../lib/musicRadio");
const musicGraphRepo = require("../db/musicGraphRepo");
const musicArtistsRepo = require("../db/musicArtistsRepo");
const musicFeaturesRepo = require("../db/musicFeaturesRepo");
const musicEventsRepo = require("../db/musicEventsRepo");
const musicInterestRepo = require("../db/musicInterestRepo");
const musicDonationsRepo = require("../db/musicDonationsRepo");
const { donationOf } = require("../lib/musicDonations");
const { readChat } = require("../lib/musicInterest");
const streamSessionsRepo = require("../db/streamSessionsRepo");
const { MusicTagRegistry } = require("../lib/musicTagRegistry");
const musicModels = require("../lib/musicModels");
const { MusicEnergy } = require("../lib/musicEnergy");
const { MusicFeatures } = require("../lib/musicFeatures");
const { eventOf } = require("../lib/musicJournal");
const { songId, artistOf } = require("../lib/musicGraph");
const icons = require("../lib/donationMediaIcons");
const { failureReason } = require("../lib/youtubeAvailability");

const SAVE_DEBOUNCE_MS = 1000;
const PERMISSION_RECHECK_MS = 60 * 1000;
const MAX_MESSAGE_BYTES = 4096;
// Per socket: a panel button is a click, not a stream. Generous for a human, a wall for a script.
const RATE_WINDOW_MS = 10 * 1000;
const RATE_MAX = 40;
const OEMBED_TIMEOUT_MS = 8000;
// While a clip plays, the bot's "what is playing" row (db/donationMediaNowPlayingRepo.js) is
// re-written this often even when nothing about it changed, so the bot can tell a live row from
// one left behind by a web process that died mid-clip. The bot's staleness limit is a hand-kept
// multiple of this (TwitchBot commands/nowPlaying.js, STALE_MS).
const NOW_PLAYING_REFRESH_MS = 60 * 1000;
// How often DonationMediaChatCommands is looked at for a moderator's `!clip ...` from chat. The
// bot waits for the outcome to say it in chat (TwitchBot commands/donationMediaControl.js,
// RESULT_WAIT_MS - a hand-kept multiple of this), so this is most of the delay a moderator sees.
const CHAT_COMMAND_POLL_MS = 1000;
// At most this many commands per tick: a burst is drained over a few ticks rather than in one loop.
const CHAT_COMMAND_BATCH = 20;
// Between two lookups of how long the own playlist's tracks are (a whole YouTube page each, once per
// track), and how long a track whose page did not say is left alone.
const LENGTH_PAUSE_MS = 5 * 1000;
const LENGTH_RETRY_MS = 6 * 60 * 60 * 1000;
// A radio top-up that found nothing new is not retried before this: the Mix of the same track
// would answer the same, and a source that is down should not be asked every second.
const RADIO_RETRY_MS = 2 * 60 * 1000;
// The chat during a song is read this long after it, once the bot has written it: the messages from as
// much after its start as after its end, because the viewers hear it that much later. A playing shorter
// than the minimum is not looked at.
const INTEREST_DELAY_MS = 90 * 1000;
const INTEREST_LATER_MS = 8 * 1000;
const INTEREST_MIN_MS = 10 * 1000;
const EVENTS_KEPT = 20;

const sessions = new Map(); // channelId -> Session
// The site admin's Easter eggs, for every channel: videoId -> { slot: [icon] }. Loaded at boot and
// after every edit (reloadEggs).
let eggs = new Map();

// Every channel's: the artists' tags, the songs' energy, and which changes of the choosing are on (loaded at boot and set by
// the admin's page).
const musicTags = new MusicTagRegistry({ repo: musicArtistsRepo, source: radioSources.artistTags });
const musicEnergy = new MusicEnergy({ source: radioSources.songEnergy, repo: musicGraphRepo });
const musicFeatures = new MusicFeatures();

class Session {
  constructor(channelId, channelLogin) {
    this.channelId = String(channelId);
    this.channelLogin = channelLogin;
    this.players = new Set();
    this.panels = new Set(); // { ws, principal }
    this.connectors = {}; // platform -> { stop }
    this.status = {}; // platform -> { connected, error }
    this.keys = { playerKey: null, panelKey: null };
    this.saveTimer = null;
    this.published = null; // { key, at, itemId, startedAt } - the last now-playing row written
    this.publishChain = Promise.resolve();
    this.radioRetryAt = 0;
    this.learningLengths = false;
    this.lengthTried = new Map(); // videoId -> when
    this.live = { live: null }; // streamSessionsRepo.liveState(), as of the last minute
    this.touchedAt = null; // the last panel command
    this.playing = null; // { item, startedAt } - what the viewers hear now, see trackInterest
    this.events = new Map(); // videoId -> { id: Promise, at } - journal rows just written
    this.interest = new Map(); // videoId -> { asked, chat } - counted before its row was written
    this.radioStarting = false; // startRadio's own first fetch is running; no top-up beside it
    this.buttons = icons.normalizeButtons(null);
    // The channel's placeholder pictures and the one picked (its url, null = the built-in card);
    // null until loaded.
    this.placeholders = null;
    this.placeholderUrl = null;
    this.placeholderChain = Promise.resolve();
    this.lastAction = null; // the last row of the action log
    this.actionChain = Promise.resolve();
    this.queue = new MediaQueue({
      // The panel's icons follow the clip: an Easter egg is for one video.
      decorate: (snap) => ({ ...snap, icons: icons.resolveIcons(this.buttons, snap.current ? eggs.get(snap.current.videoId) : null), ...this.placeholderState() }),
      send: (target, message) => this.send(target, message),
      onChange: () => {
        this.scheduleSave();
        this.topUpRadio();
      },
      onFinished: (item, how) => this.onFinished(item, how),
    });
    this.music = new MusicRadio({ channelId: this.channelId, sources: radioSources, repo: musicGraphRepo, tags: musicTags, features: musicFeatures, energy: musicEnergy, models: musicModels });
    this.ready = Promise.resolve()
      // A failure here costs the theme, not the queue.
      .then(() => this.loadPanelSettings().catch((err) => console.error(`[donationMedia] ${channelLogin}: could not load panel settings:`, err.message)))
      .then(() => donationMediaRepo.loadQueue(this.channelId))
      .then((stored) => {
        this.queue.restore(stored);
        // What the history still holds and the donations' graph may not: written before there was one,
        // or while Mongo was away.
        this.recordDonations(this.queue.history.map((h) => [h, { status: h.status, at: h.finishedAt }]));
        // A clip queued moments before a restart may not have had its name looked up yet.
        for (const item of this.queue.queue) {
          if (!item.title) fetchTitle(item.videoId).then((title) => title && this.queue.setTitle(item.id, title));
        }
        for (const entry of this.queue.playlist) {
          if (!entry.title) fetchTitle(entry.videoId).then((title) => title && this.queue.setPlaylistTitle(entry.id, title));
        }
      })
      .catch((err) => console.error(`[donationMedia] ${channelLogin}: could not load the queue:`, err.message))
      // Nothing plays right after a load (the clip that was playing went back into the queue), and
      // a row left by the previous process may still say otherwise.
      .then(() => this.publishNowPlaying())
      .then(() => this.music.load())
      // A radio saved as on with a nearly empty feed carries on after a restart.
      .then(() => this.topUpRadio());
  }

  send(target, message) {
    // Every change of what plays, and every second of progress while it plays, is announced to the
    // panels - so this is the one place the now-playing row is kept in step, instead of a call
    // after every queue transition.
    if (target === "panels") this.publishNowPlaying();
    const data = JSON.stringify(message);
    const sockets = target === "players" ? this.players : [...this.panels].map((p) => p.ws);
    for (const ws of sockets) {
      if (ws.readyState === 1) ws.send(data);
    }
  }

  // Writes the bot's now-playing row when what plays changed, or when the row is due a refresh.
  // Writes are chained, so a skip right after a start cannot land before it.
  publishNowPlaying() {
    const current = this.queue.current;
    const paused = Boolean(current && this.queue.paused);
    const author = current ? channelNameFor(current.videoId, () => this.publishNowPlaying()) : null;
    const key = current ? `${current.id}|${paused ? 1 : 0}|${current.title || ""}|${author || ""}` : "none";
    const now = Date.now();
    const prev = this.published;
    if (prev && prev.key === key && (!current || now - prev.at < NOW_PLAYING_REFRESH_MS)) return;

    this.refreshLive();
    this.trackInterest(current, now);
    const startedAt = current && prev && prev.itemId === current.id ? prev.startedAt : new Date(now);
    this.published = { key, at: now, itemId: current ? current.id : null, startedAt };
    const item = current
      ? {
          // The bot sends it back with a `!clip` command, so the command applies only to this clip
          // (lib/donationMediaChatCommand.js).
          id: current.id,
          videoId: current.videoId,
          title: current.title || null,
          // The YouTube channel the clip is from - none of the platforms send it, so it is looked
          // up here and arrives a moment after the clip starts (the row is re-written then).
          author: author || null,
          donor: current.donor || null,
          amount: current.amount ? { ...current.amount } : null,
          platform: current.platform || null,
          // A clip added from the OBS dock is the streamer's own; "OBS" is not a name to put in chat.
          addedBy: current.addedBy && current.addedBy !== "OBS" ? current.addedBy : null,
        }
      : null;
    this.publishChain = this.publishChain
      .then(() => donationMediaNowPlayingRepo.setNowPlaying(this.channelId, this.channelLogin, { item, paused, startedAt }))
      // Left as is on failure: a playing row is retried by the refresh above, and a stopped one
      // that failed to land goes stale on the bot's side.
      .catch((err) => console.error(`[donationMedia] ${this.channelLogin}: could not write now-playing:`, err.message));
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      donationMediaRepo
        .saveQueue(this.channelId, this.queue.toStored())
        .catch((err) => console.error(`[donationMedia] ${this.channelLogin}: could not save the queue:`, err.message));
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref();
  }

  // (Re)start the listeners from a decrypted config (db/donationMediaRepo.js's toConfig). Called at
  // boot and after every save on the setup page; the queue is untouched.
  applyConfig(config) {
    this.stopConnectors();
    if (!config) {
      this.queue.setPlatforms(this.status);
      return;
    }
    this.keys = { playerKey: config.playerKey, panelKey: config.panelKey };

    for (const [platform, { configKey, connect }] of Object.entries(CONNECTORS)) {
      const platformConfig = config[configKey];
      if (!platformConfig) continue;
      this.status[platform] = { connected: false, error: null };
      try {
        this.connectors[platform] = connect(platformConfig, {
          onMedia: ({ media, dedupeKey }) => this.onMedia(platform, media, dedupeKey),
          onStatus: (status) => this.setStatus(platform, status),
        });
      } catch (err) {
        console.error(`[donationMedia] ${this.channelLogin}: ${platform} failed to start:`, err);
        this.status[platform] = { connected: false, error: err.message };
      }
    }
    this.queue.setPlatforms(this.status);

    // Sockets that came in with a key that is no longer this channel's (the owner made new links).
    for (const ws of this.players) {
      if (ws.principal.key && ws.principal.key !== this.keys.playerKey) ws.close(4001, "key replaced");
    }
    for (const { ws, principal } of this.panels) {
      if (principal.key && principal.key !== this.keys.panelKey) ws.close(4001, "key replaced");
    }
  }

  stopConnectors() {
    for (const connector of Object.values(this.connectors)) {
      try {
        connector.stop();
      } catch (err) {
        console.error(`[donationMedia] ${this.channelLogin}: stopping a listener failed:`, err.message);
      }
    }
    this.connectors = {};
    this.status = {};
  }

  setStatus(platform, { connected, error }) {
    const before = this.status[platform];
    if (!before) return; // a late event from a listener already replaced
    if (before.connected === connected && before.error === error) return;
    if (before.connected !== connected) {
      console.log(`[donationMedia] ${this.channelLogin}: ${platform} ${connected ? "connected" : "disconnected"}${error ? ` (${error})` : ""}`);
    }
    this.status[platform] = { connected, error: error || null };
    this.queue.setPlatforms(this.status);
  }

  // What the panel's placeholder picker shows: the own pictures and the id of the one picked.
  placeholderState() {
    const list = this.placeholders || [];
    const picked = list.find((p) => p.url === this.placeholderUrl);
    return { placeholders: list.map(({ id, thumb }) => ({ id, thumb })), placeholder: picked ? picked.id : null };
  }

  // A moderator picked a picture in the panel (id, or "builtin"). It stays picked for later clips.
  // One that is gone meanwhile changes nothing: the clip is covered with what was picked before.
  selectPlaceholder(id) {
    if (!this.placeholders) return;
    const entry = this.placeholders.find((p) => p.id === id);
    if (!entry && id !== "builtin") return;
    const url = entry ? entry.url : null;
    if (url === this.placeholderUrl) return;
    this.placeholderUrl = url;
    this.send("players", { type: "placeholder", url });
    this.queue.broadcastState();
    // Chained, so the last of two quick picks is the one saved.
    this.placeholderChain = this.placeholderChain
      .then(() => donationMediaRepo.selectPlaceholder(this.channelId, url))
      .catch((err) => console.error(`[donationMedia] ${this.channelLogin}: could not save the placeholder picked:`, err.message));
  }

  // One row of the action log, or (a slider still moving) more of the last one. `who` is { by, byId,
  // via }. Nothing waits for it: a failure costs the row, never the command.
  logAction(entry, { by, byId = null, via }) {
    if (!entry) return;
    const next = { channelId: this.channelId, at: new Date(), by, byId, via, action: entry.action, video: entry.video || null, detail: entry.detail || null };
    const row = { _id: actionLog.continues(this.lastAction, next) ? this.lastAction._id : donationMediaActionsRepo.newId(), ...next };
    this.lastAction = row;
    this.writeAction(row);
    // The name of a clip added by its link comes later.
    if (row.video && !row.video.title) {
      fetchTitle(row.video.videoId).then((title) => {
        if (!title) return;
        row.video.title = title;
        this.writeAction(row);
      });
    }
  }

  writeAction(row) {
    this.actionChain = this.actionChain
      .then(() => donationMediaActionsRepo.save(row))
      .then(() => this.send("panels", { type: "logEntry", entry: logView(row) }))
      .catch((err) => console.error(`[donationMedia] ${this.channelLogin}: could not write the action log:`, err.message));
  }

  // The panel settings: the button theme, the history length, the placeholder pictures.
  async loadPanelSettings() {
    await this.placeholderChain;
    const config = await donationMediaRepo.findByChannelId(this.channelId);
    if (!config) return;
    this.buttons = config.buttons;
    const changed = this.placeholders !== null && this.placeholderUrl !== config.placeholderUrl;
    this.placeholders = config.placeholders;
    this.placeholderUrl = config.placeholderUrl;
    // OBS players open now switch to it without a reload.
    if (changed) this.send("players", { type: "placeholder", url: this.placeholderUrl });
    this.queue.setHistoryLimit(config.historyLimit);
  }

  // --- the "up next" feed (lib/radioSources.js does the asking) ----------------------------------

  // Runs one fetch of a kind at a time; the panel shows the kind as busy meanwhile. Resolves to the
  // tracks, or null when one of this kind was already running or it failed.
  async fetchInto(kind, load, { repeats = false } = {}) {
    if (this.queue.radioBusy[kind]) return null;
    this.queue.setRadioBusy(kind, true);
    try {
      return await load(this.queue.feedExclusions({ repeats }));
    } catch (err) {
      console.error(`[donationMedia] ${this.channelLogin}: ${kind} fetch failed:`, err.message);
      return null;
    } finally {
      this.queue.setRadioBusy(kind, false);
    }
  }

  // Called after every change: while the radio (or endless music) is on and the feed runs low, the
  // music graph tops it up. When it has nothing (YouTube would not open its root), plain Mixes are
  // tried - see MediaQueue.topUpSeeds - and then tracks played long enough ago (REPEAT_AFTER_MS) are
  // let in again: an empty feed would hand its turn to the own playlist, and the same Mix asked again
  // would answer the same until it is restarted.
  topUpRadio() {
    if (this.queue.endlessPlaylistPossible()) this.learnLengths().catch((err) => console.error(`[donationMedia] ${this.channelLogin}: playlist lengths:`, err.message));
    const seeds = this.queue.topUpSeeds();
    if (seeds.length === 0 || this.radioStarting || this.queue.radioBusy.radio || Date.now() < this.radioRetryAt) return;
    const radio = this.queue.radio;
    this.topUpFrom(radio, [...seeds.map((s) => ({ seed: s, repeats: false })), ...seeds.map((s) => ({ seed: s, repeats: true }))]);
  }

  async topUpFrom(radio, attempts) {
    const chosen = await this.fetchInto("radio", (ex) => this.music.next(this.queue, ex), { repeats: true });
    if (this.queue.radio !== radio) return;
    if (chosen && this.queue.addUpNext(chosen, "radio", { repeats: true }) > 0) return;
    for (const { seed, repeats } of attempts) {
      const tracks = await this.fetchInto("radio", (ex) => radioSources.radioFor(seed, ex), { repeats });
      if (tracks) this.music.learn(seed, tracks);
      // The radio may have been switched off or restarted from another track meanwhile (and its
      // first fetch may be what is running now).
      if (this.queue.radio !== radio || !tracks) return;
      if (this.queue.addUpNext(tracks, "radio", { repeats }) > 0) return;
    }
    this.radioRetryAt = Date.now() + RADIO_RETRY_MS;
  }

  // How long the own playlist's tracks are, one by one in the background: which of them endless music
  // may take depends on it. From what the music graph has stored, else YouTube; never asked again.
  async learnLengths() {
    if (this.learningLengths) return;
    const unknown = () => this.queue.playlist.find((p) => !p.seconds && !(Date.now() - (this.lengthTried.get(p.videoId) || 0) < LENGTH_RETRY_MS));
    if (!unknown()) return;
    this.learningLengths = true;
    try {
      for (let entry = unknown(); entry && this.queue.endlessPlaylistPossible(); entry = unknown()) {
        const { videoId } = entry;
        this.lengthTried.set(videoId, Date.now());
        const stored = await musicGraphRepo.findTrack(videoId).catch(() => null);
        let seconds = (stored && stored.duration) || 0;
        const author = (stored && stored.author) || ((await radioSources.embedInfo(videoId).catch(() => null)) || {}).author || "";
        if (!seconds) {
          seconds = await radioSources.videoLength(videoId).catch(() => 0);
          await new Promise((r) => setTimeout(r, LENGTH_PAUSE_MS).unref());
        }
        this.queue.setPlaylistInfo(videoId, { author, seconds });
      }
    } finally {
      this.learningLengths = false;
    }
  }

  // A queue item ended; the next one has not been chosen yet. After a skip the radio's part of the
  // feed is chosen anew at once, or the branch just skipped would go on from it.
  onFinished(item, how) {
    const q = this.queue;
    if (how.status === "error" && !item.fromPlaylist && !item.upNextEntry) this.explainFailure(item, how.failure).catch(() => {});
    const known = authorCache.get(item.videoId);
    const author = (known && known.author) || "";
    this.recordDonations([[item, { status: how.status, at: Date.now(), author }]]);
    const outcome = this.music.finished(item, how, author, { live: this.live.live });
    if (item.fromPlaylist) this.journal(item, how, outcome, author);
    // Not the background's own track: neither its tail nor its growth is the radio's business.
    if (!outcome || outcome === "heard" || outcome === "chosen" || !(q.radio || q.infinite)) return;
    const tail = q.upNext.filter((u) => q.isRadioTail(u)).length;
    if (tail > 0 && (outcome === "skipEarly" || outcome === "skipMid")) {
      q.replaceRadioTail(this.music.nextNow(q, { ...q.feedExclusions({ repeats: true, tail: false }), limit: tail }));
    }
    this.music.grow(q);
  }

  // A clip in the history failed: why, in words the panel can show. YouTube's code alone cannot tell
  // a country block from embedding switched off (lib/youtubeAvailability.js), the watch page can.
  async explainFailure(item, failure) {
    const code = failure && Number.isInteger(failure.code) ? failure.code : undefined;
    const page = await radioSources.availability(item.videoId);
    const reason = failureReason(code, page);
    console.log(`[donationMedia] ${this.channelLogin}: ${item.videoId} failed (code ${code === undefined ? "?" : code}): ${JSON.stringify(reason)}`);
    this.queue.setFailure(item.id, reason);
  }

  // The donations' graph. Never in the queue's way: a failure costs the rows.
  recordDonations(ended) {
    const rows = ended.map(([item, how]) => donationOf(this.channelId, item, how)).filter(Boolean);
    musicDonationsRepo.record(rows).catch((err) => console.error(`[donationMedia] ${this.channelLogin}: could not write the donations' graph:`, err.message));
  }

  // What the music leans to has changed: the radio's own part of the feed is chosen anew, at once out of
  // what is known to play and then, when that has been looked into, again.
  async rechoose() {
    const q = this.queue;
    if (!(q.radio || q.infinite)) return;
    const tail = () => q.upNext.filter((u) => q.isRadioTail(u)).length;
    const want = tail();
    if (want === 0) return;
    const around = (ex) => ({ ...ex, ...q.feedExclusions({ repeats: true, tail: false }), limit: want });
    q.replaceRadioTail(this.music.nextNow(q, around({})));
    q.changed();
    const { radio, musicMode } = q;
    const chosen = await this.fetchInto("radio", (ex) => this.music.next(q, { ...around(ex), tail: false }));
    if (!chosen || chosen.length === 0 || q.radio !== radio || q.musicMode !== musicMode || tail() === 0) return;
    q.replaceRadioTail(chosen);
    q.changed();
  }

  // A track taken out of the feed before it played.
  dropped(entry) {
    this.music.noted(entry, "dropped");
    this.journal({ videoId: entry.videoId, title: entry.title, upNextEntry: entry }, { by: "panel" }, "dropped");
  }

  // Never in the music's way: nothing waits for it, and a failure costs the row.
  journal(item, how, outcome, author = "") {
    const q = this.queue;
    const entry = item.upNextEntry;
    const track = { videoId: item.videoId, title: item.title, author: (entry && entry.author) || author };
    const state = this.live;
    const event = eventOf({
      channelId: this.channelId,
      item,
      how,
      outcome,
      author,
      node: (entry && entry.node) || songId(track),
      artist: artistOf(track.title, track.author),
      mode: !entry ? "playlist" : entry.via !== "radio" ? "feed" : q.radio ? "radio" : "endless",
      live: state.live,
      idleMs: this.touchedAt ? Date.now() - this.touchedAt : null,
    });
    if (state.live) {
      event.category = state.category;
      event.viewers = state.viewers;
      event.hour = this.streamHour();
    }
    // Counted while it was cut off by a donation.
    const before = this.interest.get(item.videoId);
    if (before) Object.assign(event, before);
    this.interest.delete(item.videoId);
    const id = musicEventsRepo.add(event);
    id.catch((err) => console.error(`[donationMedia] ${this.channelLogin}: could not write the journal:`, err.message));
    this.events.delete(item.videoId);
    this.events.set(item.videoId, { id, at: Date.now() });
    if (this.events.size > EVENTS_KEPT) this.events.delete(this.events.keys().next().value);
  }

  // Called whenever what plays may have changed: the clip that stopped is looked at once the chat has
  // been written.
  trackInterest(current, now) {
    const last = this.playing;
    if (last && current && last.item.id === current.id) {
      last.item = current;
      return;
    }
    this.playing = current ? { item: current, startedAt: now } : null;
    if (!last || now - last.startedAt < INTEREST_MIN_MS) return;
    const author = channelNameFor(last.item.videoId, () => {}) || "";
    setTimeout(() => {
      this.countInterest(last.item, author, last.startedAt, now).catch((err) => console.error(`[donationMedia] ${this.channelLogin}: could not read the chat:`, err.message));
    }, INTEREST_DELAY_MS).unref();
  }

  async countInterest(item, author, from, to) {
    const config = await channelConfigRepo.getConfig(this.channelLogin);
    const command = config.commands && config.commands.track;
    const [messages, emotes] = await Promise.all([
      musicInterestRepo.messagesBetween(this.channelLogin, from + INTEREST_LATER_MS, to + INTEREST_LATER_MS),
      musicInterestRepo.emoteWords(this.channelLogin),
    ]);
    const { askers, chat } = readChat(messages, { channelId: this.channelId, signature: command && command.enabled ? command.signature : "", emotes });
    const entry = item.upNextEntry;
    const track = { videoId: item.videoId, title: item.title || "", author: (entry && entry.author) || author };
    await musicInterestRepo.record(this.channelId, { ...track, id: (entry && entry.node) || songId(track), donation: !item.fromPlaylist }, askers);
    if (!item.fromPlaylist || messages.length === 0) return;
    const asked = askers.length;
    const row = this.events.get(item.videoId);
    if (row && row.at >= from) {
      const id = await row.id;
      await musicEventsRepo.update(id, { inc: { asked, "chat.n": chat.n, "chat.emotes": chat.emotes } });
      return;
    }
    const before = this.interest.get(item.videoId) || { asked: 0, chat: { n: 0, emotes: 0 } };
    this.interest.set(item.videoId, { asked: before.asked + asked, chat: { n: before.chat.n + chat.n, emotes: before.chat.emotes + chat.emotes } });
    if (this.interest.size > EVENTS_KEPT) this.interest.delete(this.interest.keys().next().value);
  }

  refreshLive() {
    streamSessionsRepo
      .liveState(this.channelId)
      .then((state) => { this.live = state; })
      .catch(() => { this.live = { live: null }; })
      .then(() => { this.music.context = { hour: this.streamHour() }; });
  }

  // Hours into the stream; null off air.
  streamHour() {
    return this.live.live ? Math.round(((Date.now() - new Date(this.live.startedAt).getTime()) / 3600000) * 100) / 100 : null;
  }

  // The track a panel pointed at, with a name for the seed: from wherever the panel saw it, else
  // oEmbed.
  async trackInfo(videoId) {
    const q = this.queue;
    const known = [q.current, ...q.queue, ...q.history, ...q.playlist, ...q.upNext].find((i) => i && i.videoId === videoId && i.title);
    const info = known && known.author ? null : await radioSources.embedInfo(videoId);
    return {
      videoId,
      title: (known && known.title) || (info && info.title) || "",
      author: (known && known.author) || (info && info.author) || "",
    };
  }

  async startRadio(videoId) {
    const seed = await this.trackInfo(videoId);
    this.radioStarting = true;
    try {
      this.queue.startRadio(seed);
      const radio = this.queue.radio;
      this.radioRetryAt = 0;
      this.music.restart();
      this.music.noted(seed, "liked");
      // fetchInto refuses while a top-up of the previous radio is still running; that one's answer
      // is dropped (the radio object changed), and this waits it out.
      for (let i = 0; i < 30 && this.queue.radioBusy.radio; i++) await new Promise((r) => setTimeout(r, 500));
      const chosen = await this.fetchInto("radio", (ex) => this.music.next(this.queue, ex), { repeats: true });
      if (this.queue.radio !== radio) return 0;
      const tracks = chosen && chosen.length > 0 ? chosen : await this.fetchInto("radio", (ex) => radioSources.radioFor(seed, ex));
      if (this.queue.radio !== radio) return 0;
      if (tracks && tracks !== chosen) this.music.learn(seed, tracks);
      // Whatever plays now plays out, and the radio comes after it.
      const added = tracks ? this.queue.addUpNext(tracks, "radio", { repeats: tracks === chosen, first: true }) : 0;
      if (added === 0) this.queue.stopRadio();
      return added;
    } finally {
      this.radioStarting = false;
    }
  }

  async moreFromArtist(videoId) {
    const seed = await this.trackInfo(videoId);
    // From the graph when it knows enough of them. Such tracks may have played before - the graph
    // keeps its own count of when - hence `repeats`.
    const known = await this.fetchInto("artist", (ex) => this.music.byArtist(seed, this.queue, ex), { repeats: true });
    if (known && known.length > 0) return this.queue.addUpNext(known, "artist", { repeats: true });
    const tracks = await this.fetchInto("artist", (ex) => radioSources.moreFromArtist(seed, ex));
    if (tracks) this.music.learn(seed, tracks);
    return tracks ? this.queue.addUpNext(tracks, "artist") : 0;
  }

  // { added, error } - error "noKey" | "failed" | "busy" | null.
  async aiWish(text) {
    const q = this.queue;
    if (q.radioBusy.ai) return { added: 0, error: "busy" };
    let error = null;
    const tracks = await this.fetchInto("ai", async (ex) => {
      const result = await radioSources.aiPick(text, {
        ...ex,
        nowPlaying: q.current ? q.current.title : "",
        tasteTitles: q.playlist.map((p) => p.title).filter(Boolean).slice(-15),
        avoidTitles: q.upNext.map((u) => u.title).filter(Boolean),
      });
      error = result.error;
      return result.tracks;
    });
    if (tracks) this.music.learnWish(tracks);
    return { added: tracks ? q.addUpNext(tracks, "ai", { playNow: true }) : 0, error };
  }

  onMedia(platform, media, dedupeKey) {
    const item = this.queue.add(platform, media, { dedupeKey });
    if (!item) return;
    console.log(`[donationMedia] ${this.channelLogin}: ${platform} queued ${item.videoId} (${this.queue.queue.length} waiting)`);
    if (!item.title) fetchTitle(item.videoId).then((title) => title && this.queue.setTitle(item.id, title));
  }
}

// A row of the action log as the panels get it.
function logView(row) {
  return { id: String(row._id), at: new Date(row.at).getTime(), by: row.by, via: row.via, action: row.action, video: row.video || null, detail: row.detail || null };
}

// YouTube oEmbed: the clip's name and its channel's name, or null.
async function fetchVideoInfo(videoId) {
  try {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(OEMBED_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data) return null;
    return {
      title: data.title ? String(data.title).slice(0, 200) : null,
      author: data.author_name ? String(data.author_name).slice(0, 100) : null,
    };
  } catch (_) {
    return null;
  }
}

// The clip's name for the panel when the platform did not send one. The player reports it as well
// once the clip plays; this is what the queue shows before that.
async function fetchTitle(videoId) {
  const info = await fetchVideoInfo(videoId);
  return info ? info.title : null;
}

// The YouTube channel of a clip, for the bot's now-playing row. Asked for on every publish (that is
// every second of progress), so it answers from memory and starts at most one lookup per video;
// `onLearnt` runs once the name arrives so the row picks it up without waiting for the refresh. A
// failed lookup is remembered too and retried only after AUTHOR_RETRY_MS, or a dead oEmbed would be
// asked once a second for the whole clip.
const AUTHOR_CACHE_MAX = 500;
const AUTHOR_RETRY_MS = 5 * 60 * 1000;
const authorCache = new Map(); // videoId -> { author: string | null, at, pending }

function channelNameFor(videoId, onLearnt) {
  const hit = authorCache.get(videoId);
  if (hit && (hit.pending || hit.author || Date.now() - hit.at < AUTHOR_RETRY_MS)) return hit.author;
  if (authorCache.size >= AUTHOR_CACHE_MAX) authorCache.delete(authorCache.keys().next().value);
  authorCache.set(videoId, { author: null, at: Date.now(), pending: true });
  fetchVideoInfo(videoId).then((info) => {
    const author = info && info.author ? info.author : null;
    authorCache.set(videoId, { author, at: Date.now(), pending: false });
    if (author) onLearnt();
  });
  return null;
}

function getSession(channelId, channelLogin) {
  const id = String(channelId);
  let session = sessions.get(id);
  if (!session) {
    session = new Session(id, channelLogin);
    sessions.set(id, session);
  }
  return session;
}

// --- chat commands -------------------------------------------------------------------------------

// One `!sr <link>` from chat. Returns { status, result? }.
async function runSongRequest(cmd) {
  const config = await donationMediaRepo.findByChannelId(cmd.channelId);
  if (!config) return { status: "invalid" };
  const settings = await channelConfigRepo.getConfig(config.channelLogin);
  const sr = settings.commands && settings.commands.sr;
  if (!sr || !sr.enabled) return { status: "disabled" };

  const userId = cmd.by && cmd.by.userId ? String(cmd.by.userId) : null;
  if (!userId) return { status: "forbidden" };
  const login = cmd.by.login ? String(cmd.by.login).slice(0, 25) : userId;
  // The bot filtered by badge; the site decides with its own rules. A moderator counts only with
  // the donation media section - the same as for the panel.
  const level = await computePermission(userId, config.channelLogin);
  const isMod = level <= 2 && (await canEditSectionAt(level, config.channelId, userId, "donationMedia"));
  if (sr.access !== "all" && !isMod) return { status: "forbidden" };

  const videoId = extractVideoId(typeof cmd.videoId === "string" ? cmd.videoId.slice(0, 300) : "");
  if (!videoId) return { status: "invalid" };

  const session = getSession(config.channelId, config.channelLogin);
  await session.ready;
  const q = session.queue;
  if (!isMod && chatCommand.waitingRequestsOf(q, login) >= chatCommand.SR_PER_USER) return { status: "limit" };
  // oEmbed refuses a video whose owner forbade embedding - the OBS player could not show it.
  const info = await radioSources.embedInfo(videoId);
  if (!info) return { status: "noEmbed" };
  const item = q.add("manual", { videoId, title: info.title || "", donor: "", amount: null, message: "", start: 0, end: 0 }, { addedBy: login, viaChat: true });
  if (!item) return { status: "full" };
  // The log is of what moderators do; a viewer's request is already under their name in the queue.
  if (isMod) session.logAction({ action: "songRequest", video: { videoId, title: info.title || "" } }, { by: login, byId: userId, via: "chat" });
  const position = q.current && q.current.id === item.id ? 0 : q.queue.findIndex((i) => i.id === item.id) + 1;
  return { status: "done", result: { title: (info.title || "").slice(0, 200), position } };
}

// One `!clip ...` or `!sr ...` from chat, already claimed. Returns { status, result? }.
async function runChatCommand(cmd) {
  if (!cmd.createdAt || Date.now() - new Date(cmd.createdAt).getTime() > donationMediaChatCommandsRepo.MAX_AGE_MS) return { status: "expired" };
  if (chatCommand.isSongRequest(cmd.action)) return runSongRequest(cmd);
  return { status: await runClipCommand(cmd) };
}

async function runClipCommand(cmd) {
  if (!chatCommand.isAction(cmd.action)) return "invalid";
  // Only a channel whose session exists has anything playing: the bot found a playing row, which
  // only a session writes, so a missing one means this process restarted since.
  const session = sessions.get(String(cmd.channelId));
  if (!session) return "changed";
  await session.ready;

  // The bot checked the badge; the site's own rules decide, the same as for the queue panel - a
  // moderator the owner denied the donation media section is refused here too.
  const userId = cmd.by && cmd.by.userId ? String(cmd.by.userId) : null;
  if (!userId) return "forbidden";
  const level = await computePermission(userId, session.channelLogin);
  if (level > 2 || !(await canEditSectionAt(level, session.channelId, userId, "donationMedia"))) return "forbidden";

  const by = cmd.by.login ? String(cmd.by.login).slice(0, 25) : userId;
  const command = actionLog.commandOfChat(cmd.action);
  const before = actionLog.capture(session.queue, command, session.placeholderUrl);
  const { status } = chatCommand.apply(session.queue, { action: cmd.action, itemId: cmd.itemId, by });
  if (status === "done") session.logAction(actionLog.entryOf(command, before, session.queue, { placeholder: session.placeholderUrl }), { by, byId: userId, via: "chat" });
  return status;
}

let chatCommandTimer = null;
let chatCommandBusy = false;

async function pollChatCommands() {
  if (chatCommandBusy) return;
  chatCommandBusy = true;
  try {
    for (let i = 0; i < CHAT_COMMAND_BATCH; i++) {
      const cmd = await donationMediaChatCommandsRepo.claim();
      if (!cmd) break;
      let outcome;
      try {
        outcome = await runChatCommand(cmd);
      } catch (err) {
        console.error(`[donationMedia] chat command ${cmd.action} failed:`, err.message);
        outcome = { status: "invalid" };
      }
      await donationMediaChatCommandsRepo.finish(cmd._id, outcome.status, outcome.result || null);
    }
  } catch (err) {
    console.error("[donationMedia] chat command poll failed:", err.message);
  } finally {
    chatCommandBusy = false;
  }
}

function startChatCommands() {
  if (chatCommandTimer) return;
  chatCommandTimer = setInterval(pollChatCommands, CHAT_COMMAND_POLL_MS);
  chatCommandTimer.unref();
}

// Boot: start listening for every channel that has a platform connected.
async function start() {
  startChatCommands();
  await loadMusicFeatures().catch((err) => console.error("[donationMedia] could not load the music features:", err.message));
  await reloadEggs();
  try {
    const configs = await donationMediaRepo.listConfigured();
    for (const config of configs) {
      const session = getSession(config.channelId, config.channelLogin);
      await session.ready;
      session.applyConfig(config);
    }
    if (configs.length) console.log(`[donationMedia] listening for ${configs.length} channel(s)`);
  } catch (err) {
    console.error("[donationMedia] start failed:", err);
  }
}

// After the site changed the panel's buttons, history length or placeholder pictures: open panels
// redraw at once.
async function reloadPanelSettings(channelId, channelLogin) {
  const session = getSession(channelId, channelLogin);
  await session.ready;
  await session.loadPanelSettings();
  session.queue.broadcastState();
}

// An action done on the site rather than in the panel (a placeholder picture added or deleted).
async function logSiteAction(channelId, channelLogin, user, entry) {
  const session = getSession(channelId, channelLogin);
  await session.ready;
  session.logAction(entry, { by: user.login || String(user.userId), byId: String(user.userId), via: "site" });
}

// After the admin edited the Easter eggs: every open panel picks them up.
async function reloadEggs() {
  try {
    const list = await donationMediaRepo.listEggs();
    eggs = new Map(list.map((e) => [e.videoId, e.icons]));
  } catch (err) {
    console.error("[donationMedia] could not load the Easter eggs:", err.message);
    return;
  }
  for (const session of sessions.values()) session.queue.broadcastState();
}

// After the setup page saved something for this channel.
async function reload(channelId, channelLogin) {
  const config = await donationMediaRepo.findByChannelId(channelId);
  const session = getSession(channelId, channelLogin);
  await session.ready;
  session.applyConfig(config);
}

// { DonationAlerts: { connected, error }, ... } for the setup page; {} when nothing listens.
function statusOf(channelId) {
  const session = sessions.get(String(channelId));
  return session ? JSON.parse(JSON.stringify(session.status)) : {};
}

// Read at boot and after every save on the admin's page (routes/adminMusicGraph.js).
async function loadMusicFeatures() {
  musicFeatures.set(await musicFeaturesRepo.load());
}

// The channel's radio and its queue, for the admin's view of the music graph; null when no session of
// the channel is running.
function musicOf(channelId) {
  const session = sessions.get(String(channelId));
  return session ? { music: session.music, queue: session.queue } : null;
}

// --- the socket ------------------------------------------------------------------------------------

// Called by realtime/socketServer.js before the handshake. Returns the principal the connection
// will carry, or null to refuse it.
//   ?key=<playerKey|panelKey>   an OBS source or dock
//   ?channel=<login>            a logged-in moderator, owner or admin on the site
async function authorizeUpgrade(req, sessionUser) {
  let query;
  try {
    query = new URL(req.url, "http://placeholder").searchParams;
  } catch (_) {
    return null;
  }

  const key = query.get("key");
  if (key) {
    const found = await donationMediaRepo.findByKey(key);
    if (!found) return null;
    return {
      role: found.role,
      key,
      channelId: String(found.channelId),
      channelLogin: found.channelLogin,
      canControl: found.role === "panel",
      by: "OBS",
    };
  }

  const login = (query.get("channel") || "").toLowerCase();
  if (!sessionUser || !sessionUser.userId || !/^[a-z0-9_]{1,25}$/.test(login)) return null;
  const channel = await channelsRepo.findByLogin(login);
  if (!channel) return null;
  const level = await computePermission(sessionUser.userId, login);
  if (level > 2) return null;
  const principal = {
    role: "panel",
    key: null,
    channelId: String(channel.channelId),
    channelLogin: channel.channelLogin,
    userId: String(sessionUser.userId),
    by: sessionUser.login || String(sessionUser.userId),
    canControl: await canEditSectionAt(level, channel.channelId, sessionUser.userId, "donationMedia"),
    checkedAt: Date.now(),
  };
  return principal;
}

// A moderator demoted, or denied the section, while their panel is open: control is re-derived at
// most once a minute, on the next command they send.
async function refreshControl(principal) {
  if (!principal.userId || Date.now() - principal.checkedAt < PERMISSION_RECHECK_MS) return principal.canControl;
  const level = await computePermission(principal.userId, principal.channelLogin);
  principal.canControl = level <= 2 && (await canEditSectionAt(level, principal.channelId, principal.userId, "donationMedia"));
  principal.checkedAt = Date.now();
  return principal.canControl;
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

const asId = (value) => (Number.isInteger(value) && value > 0 ? value : null);

// A page of the action log; reading it needs no control.
async function sendLog(session, ws, msg) {
  const before = typeof msg.before === "string" ? msg.before : null;
  const by = typeof msg.by === "string" && msg.by ? msg.by.slice(0, 30) : null;
  // Rows still being written come first, or a page opened right after an action would lack it.
  await session.actionChain;
  const [{ rows, more }, people] = await Promise.all([
    donationMediaActionsRepo.list(session.channelId, { before, by }),
    before ? null : donationMediaActionsRepo.people(session.channelId),
  ]);
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: "log", before, by, entries: rows.map(logView), more, people }));
}

async function handlePanelCommand(session, ws, principal, msg) {
  if (!(await refreshControl(principal))) {
    ws.send(JSON.stringify({ type: "access", canControl: false }));
    return;
  }
  session.touchedAt = Date.now();
  let replied = null;
  const reply = (payload) => {
    replied = payload;
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "reply", reqId: msg.reqId, ...payload }));
  };
  const before = actionLog.capture(session.queue, msg, session.placeholderUrl);
  const log = () =>
    session.logAction(actionLog.entryOf(msg, before, session.queue, { reply: replied, placeholder: session.placeholderUrl }), {
      by: principal.by,
      byId: principal.userId || null,
      via: principal.key ? "dock" : "site",
    });
  const running = runPanelCommand(session, principal, msg, reply);
  // At once, so that what another person does meanwhile is not taken for this command's work.
  if (!actionLog.isSlow(msg.type)) log();
  await running;
  if (actionLog.isSlow(msg.type)) log();
}

async function runPanelCommand(session, principal, msg, reply) {
  const q = session.queue;
  switch (msg.type) {
    case "pause":
      return q.pause();
    case "resume":
      return q.resume();
    case "skip":
      return q.skip(principal.by);
    case "seek":
      return q.seek(Number(msg.time));
    case "replay":
      return asId(msg.id) && q.replay(msg.id, { next: msg.next === true, resume: msg.resume === true });
    case "remove":
      return asId(msg.id) && q.remove(msg.id, principal.by);
    case "moveTop":
      return asId(msg.id) && q.moveTop(msg.id);
    case "move":
      if (!asId(msg.id)) return;
      if (msg.beforeId !== null && !asId(msg.beforeId)) return;
      return q.move(msg.id, { beforeId: msg.beforeId, index: Number.isInteger(msg.index) ? msg.index : null });
    case "clearHistory":
      return q.clearHistory();
    case "cover":
      // The picture first: the cover must not show the previous one for a moment.
      if (msg.mode === "image" && typeof msg.placeholder === "string") session.selectPlaceholder(msg.placeholder);
      return q.setCover(typeof msg.mode === "string" ? msg.mode : null);
    case "blurStrength":
      return q.setBlurStrength(Number(msg.value));
    case "volume":
      return q.setVolume(Number(msg.value));
    case "autoPlaylist":
      return q.setAutoPlaylist(msg.on === true);
    case "playlistRemove":
      return asId(msg.id) && q.removeFromPlaylist(msg.id);
    case "playlistAdd": {
      const videoId = extractVideoId(typeof msg.url === "string" ? msg.url.slice(0, 300) : "");
      if (!videoId) return reply({ ok: false, reason: "bad" });
      if (q.playlist.some((p) => p.videoId === videoId)) return reply({ ok: false, reason: "duplicate" });
      const entry = q.addToPlaylist(videoId);
      reply(entry ? { ok: true } : { ok: false, reason: "full" });
      if (entry) {
        session.trackInfo(videoId).then((track) => {
          if (track.title) q.setPlaylistTitle(entry.id, track.title);
          q.setPlaylistInfo(videoId, { author: track.author });
          session.music.noted(track, "liked");
        }).catch(() => {});
      }
      return;
    }
    // A toggle: liked = in the playlist (the liked tracks), a second press takes it out.
    case "like": {
      const videoId = extractVideoId(typeof msg.url === "string" ? msg.url.slice(0, 300) : "");
      if (!videoId) return reply({ ok: false, reason: "bad" });
      if (q.unlike(videoId)) return reply({ ok: true, liked: false });
      const entry = q.like(videoId);
      reply(entry ? { ok: true, liked: true } : { ok: false, reason: "full" });
      if (entry) {
        session.trackInfo(videoId).then((track) => {
          if (track.title) q.setPlaylistTitle(entry.id, track.title);
          q.setPlaylistInfo(videoId, { author: track.author });
          session.music.noted(track, "liked");
        }).catch(() => {});
      }
      return;
    }
    // A toggle as well. The name is read before the track leaves the playlist and the feed.
    case "dislike": {
      const videoId = extractVideoId(typeof msg.url === "string" ? msg.url.slice(0, 300) : "");
      if (!videoId) return reply({ ok: false, reason: "bad" });
      if (q.undislike(videoId)) return reply({ ok: true, disliked: false });
      const track = await session.trackInfo(videoId).catch(() => ({ videoId, title: "", author: "" }));
      if (!q.dislike(videoId, track.title, principal.by)) return reply({ ok: false, reason: "duplicate" });
      session.music.noted(track, "disliked");
      return reply({ ok: true, disliked: true, title: track.title });
    }
    case "radioStart": {
      const videoId = extractVideoId(typeof msg.url === "string" ? msg.url.slice(0, 300) : "");
      if (!videoId) return reply({ ok: false, reason: "bad" });
      const added = await session.startRadio(videoId);
      return reply(added > 0 ? { ok: true, added } : { ok: false, reason: "nothing" });
    }
    case "radioStop":
      return q.stopRadio();
    case "infinite":
      return q.setInfinite(msg.on === true);
    case "hideMusic":
      return q.setHideMusic(msg.on === true);
    case "musicMode":
      if (q.setMusicMode({ novelty: msg.novelty, mood: msg.mood })) await session.rechoose();
      return;
    case "moreFromArtist": {
      const videoId = extractVideoId(typeof msg.url === "string" ? msg.url.slice(0, 300) : "");
      if (!videoId) return reply({ ok: false, reason: "bad" });
      if (q.radioBusy.artist) return reply({ ok: false, reason: "busy" });
      const added = await session.moreFromArtist(videoId);
      return reply(added > 0 ? { ok: true, added } : { ok: false, reason: "nothing" });
    }
    case "aiWish": {
      const text = typeof msg.text === "string" ? msg.text.trim().slice(0, radioSources.WISH_MAX) : "";
      if (!text) return reply({ ok: false, reason: "empty" });
      const { added, error } = await session.aiWish(text);
      return reply(added > 0 ? { ok: true, added } : { ok: false, reason: error || "nothing" });
    }
    case "upNextRemove":
      if (asId(msg.id)) {
        const entry = q.removeUpNext(msg.id);
        if (entry) session.dropped(entry);
      }
      return;
    case "upNextMove":
      if (!asId(msg.id)) return;
      if (msg.beforeId !== null && !asId(msg.beforeId)) return;
      return q.moveUpNext(msg.id, { beforeId: msg.beforeId, index: Number.isInteger(msg.index) ? msg.index : null });
    case "upNextPlay":
      if (asId(msg.id)) {
        const entry = q.playUpNextNow(msg.id);
        if (entry) session.music.noted(entry, "liked");
      }
      return;
    case "upNextClear":
      return q.clearUpNext();
    case "add": {
      const videoId = extractVideoId(typeof msg.url === "string" ? msg.url.slice(0, 300) : "");
      reply({ ok: Boolean(videoId) });
      if (!videoId) return;
      const item = q.add("manual", { videoId, title: "", donor: "", amount: null, message: "", start: 0, end: 0 }, { addedBy: principal.by, gently: true });
      if (item) fetchTitle(videoId).then((title) => title && q.setTitle(item.id, title));
      return;
    }
    default:
      return;
  }
}

async function handleConnection(ws, principal) {
  const session = getSession(principal.channelId, principal.channelLogin);
  ws.principal = principal;
  // Messages that arrive while the stored queue is still loading wait for it.
  const pending = [];
  let ready = false;

  const onMessage = async (data) => {
    if (rateLimited(ws)) return;
    const msg = parseMessage(data);
    if (!msg) return;
    try {
      if (principal.role === "player") {
        if (msg.type === "ended") {
          session.queue.videoEnded({ id: msg.id, error: msg.error === true, code: Number.isInteger(msg.code) && msg.code >= 0 && msg.code < 1000 ? msg.code : undefined });
        }
        else if (msg.type === "progress") {
          session.queue.reportProgress({
            id: msg.id,
            time: msg.time,
            duration: msg.duration,
            title: typeof msg.title === "string" ? msg.title.slice(0, 200) : "",
          });
        }
        return;
      }
      if (msg.type === "log") await sendLog(session, ws, msg);
      else await handlePanelCommand(session, ws, principal, msg);
    } catch (err) {
      console.error(`[donationMedia] ${session.channelLogin}: command failed:`, err);
    }
  };

  ws.on("message", (data) => (ready ? onMessage(data) : pending.push(data)));
  ws.on("error", () => {});

  await session.ready;
  if (ws.readyState !== 1) return;

  // The key could have been replaced between the upgrade and now.
  if (principal.key && session.keys.playerKey && principal.key !== session.keys.playerKey && principal.key !== session.keys.panelKey) {
    ws.close(4001, "key replaced");
    return;
  }

  if (principal.role === "player") {
    session.players.add(ws);
    ws.on("close", () => {
      session.players.delete(ws);
      session.queue.playerLeft();
    });
    const sendToJoined = (message) => ws.readyState === 1 && ws.send(JSON.stringify(message));
    // The page came with the picture picked when it was loaded; one picked while its socket was
    // down never reached it.
    if (session.placeholders) sendToJoined({ type: "placeholder", url: session.placeholderUrl });
    session.queue.playerJoined(sendToJoined);
  } else {
    const entry = { ws, principal };
    session.panels.add(entry);
    ws.on("close", () => session.panels.delete(entry));
    ws.send(JSON.stringify({ type: "access", canControl: principal.canControl }));
    ws.send(JSON.stringify({ type: "state", state: session.queue.snapshot() }));
  }

  ready = true;
  for (const data of pending.splice(0)) onMessage(data);
}

module.exports = {
  start,
  reload,
  reloadPanelSettings,
  reloadEggs,
  logSiteAction,
  statusOf,
  musicOf,
  musicTags,
  musicFeatures,
  loadMusicFeatures,
  // realtime/socketServer.js's handler contract
  authorizeUpgrade,
  handleConnection,
  // for tests
  _sessions: sessions,
  _runChatCommand: runChatCommand,
};
