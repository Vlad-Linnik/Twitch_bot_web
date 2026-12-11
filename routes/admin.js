// Tier-0 admin panel: the bot-join request queue (counterpart of routes/requestBot.js),
// channel enable/disable, service-health tiles, the site-wide settings change log, and the
// admin action audit log. requireLevel(0) works unchanged on these non-channel routes:
// computePermission checks the ADMIN_USER_IDS allowlist before it ever looks at a channel.
const express = require("express");
const multer = require("multer");
const { requireLevel } = require("../middleware/permissions");
const { verifyToken } = require("../middleware/csrf");
const { settingsWriteLimiter } = require("../middleware/rateLimiters");
const channelsRepo = require("../db/channelsRepo");
const botRequestsRepo = require("../db/botRequestsRepo");
const adminActionLogsRepo = require("../db/adminActionLogsRepo");
const settingsChangeLogRepo = require("../db/settingsChangeLogRepo");
const ownerTokensRepo = require("../db/ownerTokensRepo");
const moderatorSync = require("../twitch/moderatorSyncScheduler");
const adminHealthRepo = require("../db/adminHealthRepo");
const botHeartbeatRepo = require("../db/botHeartbeatRepo");
const siteVisitsRepo = require("../db/siteVisitsRepo");
const diskUsageRepo = require("../db/diskUsageRepo");
const { computeDiskUsageTrends } = require("../lib/diskUsageAnalysis");
const memoryUsageRepo = require("../db/memoryUsageRepo");
const { computeMemoryTrends, downsampleSeries } = require("../lib/memoryUsageAnalysis");
const requestTimingRepo = require("../db/requestTimingRepo");
const requestTiming = require("../lib/requestTiming");
const env = require("../config/env");
const gameScoresRepo = require("../db/gameScoresRepo");
const gameSessionStatsRepo = require("../db/gameSessionStatsRepo");
const gameCatalogRepo = require("../db/gameCatalogRepo");
const gameRunFlagsRepo = require("../db/gameRunFlagsRepo");
const gameRunRecheck = require("../lib/gameReplay/recheck");
const { SOLO_GAMES } = require("../lib/gameReplay");
const gamesCatalog = require("../data/gamesCatalog");
const {
  parseTimeControl,
  timeControlParts,
  MIN_MINUTES,
  MAX_MINUTES,
  MIN_INCREMENT_S,
  MAX_INCREMENT_S,
} = require("../lib/chessTimeControl");
const timeControlLimits = { MIN_MINUTES, MAX_MINUTES, MIN_INCREMENT_S, MAX_INCREMENT_S };
const { SUPPORTED_LOCALES } = require("../config/i18n");
const profileCacheRepo = require("../db/profileCacheRepo");
const annualRecapJob = require("../jobs/annualRecap");
const annualRecapRepo = require("../db/annualRecapRepo");
const { recapBuildYear } = require("../lib/annualRecap");
const { parsePermissionTarget } = require("../lib/moderatorSections");
const { describeChange } = require("../lib/settingsChangeDescribe");
const newsRepo = require("../db/newsRepo");
const newsReactionsRepo = require("../db/newsReactionsRepo");
const { saveNewsImage, deleteNewsImage } = require("../lib/newsImage");
const newsValidation = require("../lib/newsValidation");
const { sanitizeReturnTo } = require("../lib/returnTo");
const pageThemesRepo = require("../db/pageThemesRepo");
const userStatsRepo = require("../db/userStatsRepo");
const pageThemeValidation = require("../lib/pageThemeValidation");
const { saveThemeImage, saveRemoteImage, themeImageBytes, deleteThemeImage } = require("../lib/pageThemeAssets");
const steamShowcase = require("../lib/steamShowcase");
const mediaItemsRepo = require("../db/mediaItemsRepo");
const imdbRatingsSync = require("../jobs/imdbRatingsSync");
const steamGameInfoSync = require("../jobs/steamGameInfoSync");
const mediaEasterEggsRepo = require("../db/mediaEasterEggsRepo");
const mediaEggImage = require("../lib/mediaEggImage");
const { BUILTIN_ICONS: EGG_BUILTIN_ICONS } = require("../lib/mediaEasterEggs");

const REJECT_REASON_MAX_LENGTH = 300;
// The bot writes a fresh heartbeat doc every 30s (TwitchBot's index.js) - anything older than a
// few missed writes means either the process is stuck badly enough to skip its own heartbeat
// write, or it's down entirely, so treat it the same as "offline" either way.
const BOT_HEARTBEAT_STALE_MS = 90 * 1000;

const router = express.Router();
const requireAdmin = requireLevel(0);

router.get("/admin", requireAdmin, async (req, res, next) => {
  try {
    const [pendingRequests, resolvedRequests, channels, tokenChannelIds, counts, botHeartbeat] = await Promise.all([
      botRequestsRepo.listPending(),
      botRequestsRepo.listResolved(),
      channelsRepo.listAll(),
      ownerTokensRepo.listChannelIds(),
      adminHealthRepo.getCollectionCounts(),
      botHeartbeatRepo.getBotHeartbeat(),
    ]);

    // Avatars for the pending queue - resolved-request rows just show the stored login.
    const profiles = await profileCacheRepo.getOrFetchProfiles(pendingRequests.map((r) => r.userId));

    const tokenIds = new Set(tokenChannelIds);
    const enabledChannels = channels.filter((c) => c.enabled);
    // An enabled channel with no stored owner refresh token gets no scheduled moderator
    // sync (twitch/moderatorSyncScheduler.js) until its owner logs in to the site once.
    const channelsWithoutToken = enabledChannels.filter((c) => !tokenIds.has(c.channelId));

    const botHeartbeatAgeMs = botHeartbeat ? Date.now() - new Date(botHeartbeat.updatedAt).getTime() : null;
    const botOnline = Boolean(botHeartbeat) && botHeartbeat.status === "ok" && botHeartbeatAgeMs < BOT_HEARTBEAT_STALE_MS;

    res.render("admin", {
      tab: "overview",
      pendingRequests,
      resolvedRequests,
      profiles,
      channels,
      health: {
        ...counts,
        channelsEnabled: enabledChannels.length,
        channelsDisabled: channels.length - enabledChannels.length,
        channelsWithoutToken: channelsWithoutToken.map((c) => c.channelLogin),
        bot: botHeartbeat ? { ...botHeartbeat, online: botOnline, ageMs: botHeartbeatAgeMs } : null,
      },
      flash: req.query.flash || null,
      ...(await recapStatus(channels)),
    });
  } catch (err) {
    next(err);
  }
});

// When each channel's recap of the button's year was last built, and which are building right now.
// Fail soft: a missing caption must not take the admin page down.
async function recapStatus(channels) {
  const year = recapBuildYear();
  try {
    const built = await annualRecapRepo.builtAtForYear(year);
    const recapBuilding = {};
    for (const ch of channels) {
      if (annualRecapJob.isBuilding(ch.channelLogin, year)) recapBuilding[ch.channelLogin] = true;
    }
    return { recapBuilt: Object.fromEntries(built), recapBuilding };
  } catch (err) {
    console.error("[admin] recap status failed:", err.message);
    return { recapBuilt: {}, recapBuilding: {} };
  }
}

router.post("/admin/requests/:id/approve", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    // resolve() only matches status:"pending" - claiming the request first means two admins
    // clicking simultaneously can't both act on it (the loser gets null and just redirects).
    const request = await botRequestsRepo.resolve(req.params.id, { status: "approved", resolvedBy: req.user });
    if (!request) return res.redirect("/admin");

    // The login may have changed since the request was submitted - Twitch identity is the
    // numeric id. Prefer the current login from the profile cache, fall back to the stored one.
    let channelLogin = request.login;
    try {
      const profile = await profileCacheRepo.getOrFetchProfile(request.userId);
      if (profile?.login) channelLogin = profile.login;
    } catch (err) {
      console.error("[admin] login refresh failed, using the login stored on the request:", err.message);
    }

    // Same effect as scripts/seedChannel.js: ownerId doubles as the broadcaster's channelId,
    // and first registration stamps consentedAt ($setOnInsert) - the approved request itself
    // is the owner-consent record behind it.
    await channelsRepo.upsertChannel({ channelLogin, channelId: request.userId, ownerId: request.userId });
    await adminActionLogsRepo.logAction({ admin: req.user, action: "request.approve", target: channelLogin });

    // The streamer logged in before this channel existed, so their login could not fill
    // ModsList; the token it left (routes/authRoutes.js) does it now. Non-fatal: without a
    // token, or on a Twitch failure, the owner's next login or the scheduled sweep catches up.
    try {
      await moderatorSync.syncChannel(request.userId);
    } catch (err) {
      console.error("[admin] moderator sync after approval failed:", err.message);
    }

    res.redirect("/admin?flash=approved");
  } catch (err) {
    next(err);
  }
});

router.post("/admin/requests/:id/reject", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const rejectReason =
      typeof req.body.reason === "string" ? req.body.reason.trim().slice(0, REJECT_REASON_MAX_LENGTH) : "";
    const request = await botRequestsRepo.resolve(req.params.id, {
      status: "rejected",
      resolvedBy: req.user,
      rejectReason,
    });
    if (!request) return res.redirect("/admin");

    // The token kept for this request has no use any more. Only when no channel of theirs
    // exists: a disabled channel's owner may re-request, and their token is still that channel's.
    if (!(await channelsRepo.findByChannelId(request.userId))) {
      await ownerTokensRepo.remove(request.userId);
    }

    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "request.reject",
      target: request.login,
      details: rejectReason || null,
    });

    res.redirect("/admin?flash=rejected");
  } catch (err) {
    next(err);
  }
});

router.post("/admin/channels/:login/toggle", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const enable = req.body.enabled === "1";
    const changed = await channelsRepo.setEnabled(req.params.login, enable);
    if (changed) {
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: enable ? "channel.enable" : "channel.disable",
        target: req.params.login.toLowerCase(),
      });
    }
    res.redirect(`/admin?flash=${enable ? "enabled" : "disabled"}`);
  } catch (err) {
    next(err);
  }
});

router.post("/admin/channels/:login/toggle-homepage", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const show = req.body.showOnHomepage === "1";
    const changed = await channelsRepo.setShowOnHomepage(req.params.login, show);
    if (changed) {
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: show ? "channel.homepageShow" : "channel.homepageHide",
        target: req.params.login.toLowerCase(),
      });
    }
    res.redirect(`/admin?flash=${show ? "homepageShown" : "homepageHidden"}`);
  } catch (err) {
    next(err);
  }
});

router.post("/admin/channels/:login/toggle-movies", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const enable = req.body.moviesEnabled === "1";
    const changed = await channelsRepo.setSectionEnabled(req.params.login, "moviesEnabled", enable);
    if (changed) {
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: enable ? "channel.moviesEnable" : "channel.moviesDisable",
        target: req.params.login.toLowerCase(),
      });
    }
    res.redirect(`/admin?flash=${enable ? "moviesEnabled" : "moviesDisabled"}`);
  } catch (err) {
    next(err);
  }
});

router.post("/admin/channels/:login/toggle-recap", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const enable = req.body.recapEnabled === "1";
    const changed = await channelsRepo.setSectionEnabled(req.params.login, "recapEnabled", enable);
    if (changed) {
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: enable ? "channel.recapEnable" : "channel.recapDisable",
        target: req.params.login.toLowerCase(),
      });
    }
    res.redirect(`/admin?flash=${enable ? "recapEnabled" : "recapDisabled"}`);
  } catch (err) {
    next(err);
  }
});

// Builds (or rebuilds) a channel's recap of recapBuildYear() in the background - a full pass
// over the year's messages takes tens of seconds, too long to hold the request open. The page
// says when it was last built, so the admin can see the result land.
router.post("/admin/channels/:login/recap-rebuild", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const login = req.params.login.toLowerCase();
    const channel = await channelsRepo.findByLogin(login);
    if (!channel) return res.redirect("/admin?flash=recapUnknown");
    const year = recapBuildYear();
    const { started, promise } = annualRecapJob.startBuild(login, year);
    promise.catch((err) => console.error(`[annualRecap] ${login} ${year} failed:`, err.message));
    if (started) {
      await adminActionLogsRepo.logAction({ admin: req.user, action: "channel.recapRebuild", target: login });
    }
    res.redirect(`/admin?flash=${started ? "recapRebuildStarted" : "recapRebuildRunning"}`);
  } catch (err) {
    next(err);
  }
});

router.post("/admin/channels/:login/toggle-games", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const enable = req.body.gamesEnabled === "1";
    const changed = await channelsRepo.setSectionEnabled(req.params.login, "gamesEnabled", enable);
    if (changed) {
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: enable ? "channel.gamesEnable" : "channel.gamesDisable",
        target: req.params.login.toLowerCase(),
      });
    }
    res.redirect(`/admin?flash=${enable ? "gamesEnabled" : "gamesDisabled"}`);
  } catch (err) {
    next(err);
  }
});

router.post("/admin/channels/:login/toggle-news", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const enable = req.body.newsEnabled === "1";
    const changed = await channelsRepo.setNewsEnabled(req.params.login, enable);
    if (changed) {
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: enable ? "channel.newsEnable" : "channel.newsDisable",
        target: req.params.login.toLowerCase(),
      });
    }
    res.redirect(`/admin?flash=${enable ? "newsEnabled" : "newsDisabled"}`);
  } catch (err) {
    next(err);
  }
});

router.get("/admin/settings-log", requireAdmin, async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const log = await settingsChangeLogRepo.listRecentAll({ page });
    const entries = await describeAdminEntries(log.entries, res.locals.t);
    res.render("adminSettingsLog", { tab: "settings-log", ...log, entries, flash: req.query.flash || null });
  } catch (err) {
    next(err);
  }
});

// Site-wide equivalent of routes/settings.js's describeEntries - resolves
// "moderator-permission:<id>" targets and attaches a human summary to every entry.
async function describeAdminEntries(entries, t) {
  const moderatorIds = [
    ...new Set(
      entries
        .filter((e) => e.category === "settings")
        .map((e) => parsePermissionTarget(e.target)?.userId)
        .filter(Boolean)
    ),
  ];
  const moderatorNames = moderatorIds.length
    ? await profileCacheRepo
        .getOrFetchProfiles(moderatorIds)
        .then((profiles) => new Map([...profiles].map(([id, p]) => [id, p.displayName || id])))
        .catch(() => new Map())
    : new Map();

  return entries.map((e) => ({ ...e, description: describeChange(t, e, { moderatorNames }) }));
}

// Tier-0 only: wipes the entire cross-channel SettingsChangeLog (every channel's history, not
// just one). A confirmation checkbox on the admin page guards the click; this route itself just
// trusts the POST and records what happened in AdminActionLogs (the log of admin actions is a
// separate collection, so deleting SettingsChangeLog doesn't erase the fact that it was deleted).
router.post("/admin/settings-log/delete-all", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const deletedCount = await settingsChangeLogRepo.deleteAll();
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "settings-log.delete-all",
      target: "SettingsChangeLog",
      details: `${deletedCount} entries`,
    });
    res.redirect("/admin/settings-log?flash=deleted");
  } catch (err) {
    next(err);
  }
});

// Tier-0 only: removes a checkbox-selected batch of SettingsChangeLog entries in one request,
// as opposed to delete-all's full wipe or delete/:id's single row. Logs one AdminActionLogs
// row per deleted entry, same granularity as the single-delete route, so the audit trail
// doesn't lose per-entry detail just because the click was a batch.
router.post("/admin/settings-log/delete-many", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const ids = [].concat(req.body.ids || []);
    const entries = await settingsChangeLogRepo.deleteMany(ids);
    await Promise.all(
      entries.map((entry) =>
        adminActionLogsRepo.logAction({
          admin: req.user,
          action: "settings-log.delete-one",
          target: `${entry.channelLogin}:${entry.category}:${entry.target}`,
        })
      )
    );
    const page = Math.max(1, parseInt(req.body.page, 10) || 1);
    res.redirect(`/admin/settings-log?page=${page}&flash=deleted`);
  } catch (err) {
    next(err);
  }
});

// Tier-0 only: removes a single SettingsChangeLog entry (as opposed to delete-all's full wipe).
// Redirects back to the same page the row was deleted from so the list doesn't jump to page 1.
router.post("/admin/settings-log/:id/delete", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const entry = await settingsChangeLogRepo.deleteOne(req.params.id);
    if (entry) {
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "settings-log.delete-one",
        target: `${entry.channelLogin}:${entry.category}:${entry.target}`,
      });
    }
    const page = Math.max(1, parseInt(req.body.page, 10) || 1);
    res.redirect(`/admin/settings-log?page=${page}&flash=deleted`);
  } catch (err) {
    next(err);
  }
});

const VISITS_CHART_DAYS = 30;

// A game's display name here is the one its own /games/* card already uses, looked up in the
// catalog rather than copied - a second list of names drifts, and the missing entries showed as
// raw keys ("match-3") next to translated ones. Only keys with no card of their own need a label
// here: a multiplayer ranking is a mode within a game's page, not a separate card. Durak's says
// which of its two modes it is, because vs-computer keeps its own key alongside.
const EXTRA_GAME_LABEL_KEYS = {
  "durak-multiplayer": "admin.gameDurakOnline",
};

const CATALOG_NAME_KEYS = new Map(gamesCatalog.map((g) => [g.id, g.nameKey]));

function gameLabel(t, key) {
  const nameKey = CATALOG_NAME_KEYS.get(key) || EXTRA_GAME_LABEL_KEYS[key];
  return nameKey ? t(nameKey) : key;
}

// Named "/admin/visits", not "/admin/statistics" - routes/statistics.js already owns a
// "/:channel/statistics" route mounted earlier in routes/index.js, which would otherwise swallow
// this as channel="admin" (see that file's own wildcard-ordering warnings).
router.get("/admin/visits", requireAdmin, async (req, res, next) => {
  try {
    const [dailyVisits, gameCounts, playCounts] = await Promise.all([
      siteVisitsRepo.getDailyVisits(VISITS_CHART_DAYS),
      gameScoresRepo.getGameCounts(),
      gameSessionStatsRepo.getPlayCounts(),
    ]);
    const totalVisits = dailyVisits.reduce((sum, d) => sum + d.count, 0);
    const todayVisits = dailyVisits[dailyVisits.length - 1]?.count || 0;

    // Two independent counters, merged by game key: gameCounts is
    // distinct-player counts (GameScores has one doc per (game, userId)),
    // playCounts is total completed sessions/matches (GameSessionStats, one
    // $inc per finished run - see that repo's comment for why it can't just
    // be a field on GameScores). Union the keys rather than mapping one list,
    // since either collection can be momentarily ahead of the other.
    const playersByGame = new Map(gameCounts.map((g) => [g._id, g.count]));
    const sessionsByGame = new Map(playCounts.map((g) => [g.game, g.playCount]));
    const gameKeys = new Set([...playersByGame.keys(), ...sessionsByGame.keys()]);
    const maxSessions = Math.max(...sessionsByGame.values(), 1);

    const games = [...gameKeys]
      .map((key) => ({
        key,
        label: gameLabel(res.locals.t, key),
        players: playersByGame.get(key) || 0,
        sessions: sessionsByGame.get(key) || 0,
        pct: Math.round(((sessionsByGame.get(key) || 0) / maxSessions) * 100),
      }))
      .sort((a, b) => b.sessions - a.sessions);

    res.render("adminVisits", { tab: "statistics", dailyVisits, totalVisits, todayVisits, games });
  } catch (err) {
    next(err);
  }
});

// Matches TwitchBot's db/diskUsageRepo.js TTL retention (90 days) - shows every sample the bot
// hasn't expired yet, rather than an arbitrary shorter window.
const DISK_USAGE_LOOKBACK_DAYS = 90;

router.get("/admin/disk-usage", requireAdmin, async (req, res, next) => {
  try {
    const samples = await diskUsageRepo.getSamples(DISK_USAGE_LOOKBACK_DAYS);
    const trends = computeDiskUsageTrends(samples);
    res.render("adminDiskUsage", { tab: "disk-usage", trends, sampleCount: samples.length });
  } catch (err) {
    next(err);
  }
});

// Memory gets a switchable window where disk doesn't, because the two are read for different
// reasons: the disk tab is only ever asked "how long until it fills", while memory is also asked
// "what happened last night" right after an unexplained restart - and a 90-day chart flattens a
// one-hour dip into nothing. Defaults to 14 days; the whole 90-day retention is one click away.
const MEMORY_WINDOWS = [1, 7, 14, 30, 90];
const MEMORY_DEFAULT_DAYS = 14;
// Buckets are hourly, so 90 days is 2,160 of them - collapsed (never sampled, see
// lib/memoryUsageAnalysis.js's downsampleSeries) to keep the server-rendered SVG path sane.
const MEMORY_CHART_POINTS = 400;

router.get("/admin/memory", requireAdmin, async (req, res, next) => {
  try {
    const requestedDays = Number(req.query.days);
    const days = MEMORY_WINDOWS.includes(requestedDays) ? requestedDays : MEMORY_DEFAULT_DAYS;
    const samples = await memoryUsageRepo.getSamples(days);
    const trends = computeMemoryTrends(samples);
    res.render("adminMemory", {
      tab: "memory",
      trends,
      chartSeries: trends ? downsampleSeries(trends.series, MEMORY_CHART_POINTS) : [],
      days,
      windows: MEMORY_WINDOWS,
      sampleCount: samples.length,
    });
  } catch (err) {
    next(err);
  }
});

// --- Slow requests ----------------------------------------------------------
// What middleware/requestTiming.js collected: per-route percentiles over EVERY request (from
// hourly histograms, see lib/requestTiming.js) and the individual requests over the threshold.
// Clicking a route narrows the second list to it. The window cannot reach past the hourly rows'
// retention, and the slow-row list is additionally bounded by its own shorter one.
const SLOW_REQUEST_WINDOWS = [1, 7, 30];
const SLOW_REQUEST_DEFAULT_DAYS = 1;
const SLOW_REQUEST_ROUTE_LIMIT = 60;
const SLOW_REQUEST_LIST_LIMIT = 100;

router.get("/admin/slow-requests", requireAdmin, async (req, res, next) => {
  try {
    const requestedDays = Number(req.query.days);
    const days = SLOW_REQUEST_WINDOWS.includes(requestedDays) ? requestedDays : SLOW_REQUEST_DEFAULT_DAYS;
    const sortBy = requestTiming.SORT_KEYS.includes(req.query.sort) ? req.query.sort : "p95";
    // Only ever compared for equality against stored labels, never echoed into a query operator.
    const routeFilter = typeof req.query.route === "string" && req.query.route.length <= 300 ? req.query.route : null;

    const [hourlyRows, slowRows, slowTotal] = await Promise.all([
      requestTimingRepo.getHourlyRows(days),
      requestTimingRepo.getRecentSlow({ days, route: routeFilter, limit: SLOW_REQUEST_LIST_LIMIT }),
      requestTimingRepo.countSlow(days),
    ]);
    const routes = requestTiming.summarizeRoutes(hourlyRows, { sortBy, limit: SLOW_REQUEST_ROUTE_LIMIT });
    const totalRequests = hourlyRows.reduce((sum, r) => sum + (r.count || 0), 0);

    res.render("adminSlowRequests", {
      tab: "slow-requests",
      days,
      windows: SLOW_REQUEST_WINDOWS,
      sortBy,
      sortKeys: requestTiming.SORT_KEYS,
      routeFilter,
      routes,
      totalRequests,
      slowRows,
      slowTotal,
      thresholdMs: env.slowRequestMs,
      slowRetentionDays: requestTimingRepo.SLOW_RETENTION_DAYS,
    });
  } catch (err) {
    next(err);
  }
});

// --- Flagged solo-game runs -------------------------------------------------
// The review queue for the anti-cheat (lib/gameReplay/). Nothing in that system
// ever blocks a player on suspicion: hard refusals are reserved for the
// provably impossible, and everything merely odd - a score the server's replay
// disagrees with, machine-regular input timing, a stale client - lands here for
// a human instead. That is deliberate, because the timing heuristics have a
// real false-positive rate (see lib/gameReplay/inputHeuristics.js).
const GAME_RUN_FLAGS_PER_PAGE = 25;

router.get("/admin/game-runs", requireAdmin, async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const status = ["open", "dismissed", "actioned"].includes(req.query.status)
      ? req.query.status
      : "open";
    const game = SOLO_GAMES.includes(req.query.game) ? req.query.game : null;
    const severity = ["low", "medium", "high"].includes(req.query.severity) ? req.query.severity : null;

    const { docs, total } = await gameRunFlagsRepo.listFlags({
      status,
      game,
      severity,
      skip: (page - 1) * GAME_RUN_FLAGS_PER_PAGE,
      limit: GAME_RUN_FLAGS_PER_PAGE,
    });

    // Same batch identity lookup the leaderboards use - one $in read plus one
    // Helix round-trip for whatever's missing.
    const profiles = await profileCacheRepo.getOrFetchProfiles(docs.map((d) => d.userId));
    const flags = docs.map((doc) => {
      const profile = profiles.get(String(doc.userId));
      return {
        ...doc,
        displayName: (profile && profile.displayName) || doc.userId,
        color: (profile && profile.chatColor) || null,
      };
    });

    res.render("adminGameRuns", {
      tab: "game-runs",
      flags,
      page,
      totalPages: Math.max(1, Math.ceil(total / GAME_RUN_FLAGS_PER_PAGE)),
      total,
      filters: { status, game, severity },
      games: SOLO_GAMES,
    });
  } catch (err) {
    next(err);
  }
});

// Both actions answer JSON to a fetch (so the admin keeps their scroll
// position) and fall back to a redirect for a plain form POST without JS -
// same split routes/settings.js uses for autosave.
function respondToFlagAction(req, res, payload) {
  if ((req.get("accept") || "").includes("application/json")) return res.json({ ok: true, ...payload });
  return res.redirect("/admin/game-runs");
}

// Approve: the flag was a false positive, so the score it has been holding
// back is published to the leaderboard now. This is the ONLY path by which a
// flagged run reaches GameScores - routes/games.js deliberately declines to
// write one at submission time (see applyVerdict there).
router.post(
  "/admin/game-runs/:id/dismiss",
  settingsWriteLimiter,
  requireAdmin,
  verifyToken,
  async (req, res, next) => {
    try {
      const flag = await gameRunFlagsRepo.findById(req.params.id);
      if (!flag) return res.status(404).json({ ok: false, error: "notFound" });
      const ok = await gameRunFlagsRepo.reviewFlag(req.params.id, {
        status: "dismissed",
        by: req.user.userId,
        note: typeof req.body.note === "string" ? req.body.note.slice(0, 500) : null,
        publishedScore: flag.heldScore ?? null,
      });
      // Already resolved by a concurrent click - do NOT publish a second time.
      if (!ok) return res.status(409).json({ ok: false, error: "reviewed" });
      // Improve-only, so approving a run the player has since beaten is a
      // no-op rather than a demotion. Flags predating the hold-until-approved
      // policy carry no heldScore and have nothing to publish.
      if (flag.heldScore != null) {
        await gameScoresRepo.submitScore(
          flag.game,
          flag.userId,
          flag.heldScore,
          flag.heldDeathClimb ?? undefined
        );
      }
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "gameRun.approve",
        target: `${flag.game}:${flag.userId}`,
        details: { runId: flag.runId, publishedScore: flag.heldScore ?? null },
      });
      respondToFlagAction(req, res, { status: "dismissed", publishedScore: flag.heldScore ?? null });
    } catch (err) {
      next(err);
    }
  }
);

// Re-runs today's rules over the whole open queue and clears the rows they no
// longer make a finding about, publishing the score each of those was holding.
//
// This is the counterpart to fixing a rule: a corrected constant only helps
// submissions that have not happened yet, while every flag the broken version
// already wrote sits in the queue waiting for a click that says nothing except
// "the code was wrong". Deciding that once, in code, and applying it to the
// backlog is the same judgement made once instead of N times - which is also
// why it resolves nothing it cannot re-derive (see lib/gameReplay/recheck.js).
//
// Not a GET: it publishes scores.
const RECHECK_PAGE = 100;
const RECHECK_MAX = 1000;

router.post("/admin/game-runs/recheck", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    let checked = 0;
    let approved = 0;
    let published = 0;
    // Paging by a fixed skip would step over rows as it resolves them (a
    // resolved flag leaves the `open` filter), so always take the head of the
    // remaining queue and stop when a whole page yields nothing to resolve.
    let skip = 0;
    while (checked < RECHECK_MAX) {
      const { docs } = await gameRunFlagsRepo.listFlags({ status: "open", skip, limit: RECHECK_PAGE });
      if (docs.length === 0) break;
      let resolvedThisPage = 0;
      for (const flag of docs) {
        checked++;
        const verdict = gameRunRecheck.recheckFlag(flag);
        if (!verdict.recheckable || !verdict.cleared) continue;
        const ok = await gameRunFlagsRepo.reviewFlag(flag._id, {
          status: "dismissed",
          by: req.user.userId,
          note: `recheck: ${flag.reasons.map((r) => r.code).join(", ")}`,
          publishedScore: flag.heldScore ?? null,
        });
        // Someone resolved it by hand while this loop was running.
        if (!ok) continue;
        resolvedThisPage++;
        approved++;
        if (flag.heldScore != null) {
          await gameScoresRepo.submitScore(
            flag.game,
            flag.userId,
            flag.heldScore,
            flag.heldDeathClimb ?? undefined
          );
          published++;
        }
      }
      // Whatever this page left behind stays open, so step past it.
      skip += docs.length - resolvedThisPage;
      if (docs.length < RECHECK_PAGE) break;
    }

    // One log line for the batch, not one per row: the decision an admin made
    // here was to press the button once.
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "gameRun.recheck",
      target: "open",
      details: { checked, approved, published },
    });
    if ((req.get("accept") || "").includes("application/json")) {
      return res.json({ ok: true, checked, approved, published });
    }
    return res.redirect("/admin/game-runs");
  } catch (err) {
    next(err);
  }
});

router.post(
  "/admin/game-runs/:id/reset-score",
  settingsWriteLimiter,
  requireAdmin,
  verifyToken,
  async (req, res, next) => {
    try {
      const flag = await gameRunFlagsRepo.findById(req.params.id);
      if (!flag) return res.status(404).json({ ok: false, error: "notFound" });
      // Rejecting is what happens to the held score by default - it is simply
      // never published. Deleting the player's stored best on top of that is
      // for the case where an EARLIER run of theirs already got through.
      const ok = await gameRunFlagsRepo.reviewFlag(req.params.id, {
        status: "actioned",
        by: req.user.userId,
        note: typeof req.body.note === "string" ? req.body.note.slice(0, 500) : null,
      });
      if (!ok) return res.status(409).json({ ok: false, error: "reviewed" });
      // gameScoresRepo.deleteUserScore refuses any key outside SOLO_GAMES, so
      // this can never reach a multiplayer Elo row.
      const deleted = await gameScoresRepo.deleteUserScore(flag.game, flag.userId);
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "gameRun.resetScore",
        target: `${flag.game}:${flag.userId}`,
        details: { runId: flag.runId, deleted },
      });
      respondToFlagAction(req, res, { status: "actioned", deleted });
    } catch (err) {
      next(err);
    }
  }
);

router.get("/admin/actions", requireAdmin, async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const log = await adminActionLogsRepo.listRecent({ page });
    res.render("adminActions", { tab: "actions", ...log });
  } catch (err) {
    next(err);
  }
});

// Tier-0 only, same as the rest of /admin - see ../CLAUDE.md's answer on why
// both the "hide from the public /games hub" (admin) and "group into
// categories" (moderator) controls live in this one tier-0 tab rather than
// being split across separate permission tiers: the on-site games are
// site-wide, not per-channel, so there's no natural per-channel moderator
// scope for either control - unlike settings.js's per-channel pages.
const CATEGORY_NAME_MAX_LENGTH = 60;

// Every category needs a name in every locale the site supports
// (config/i18n.js's SUPPORTED_LOCALES) so it reads correctly regardless of
// the visitor's language - see gameCatalogRepo.js's `names` map.
function parseCategoryNames(body) {
  const names = {};
  for (const locale of SUPPORTED_LOCALES) {
    const raw = body[`name_${locale}`];
    names[locale] = typeof raw === "string" ? raw.trim().slice(0, CATEGORY_NAME_MAX_LENGTH) : "";
  }
  return names;
}

function categoryNamesValid(names) {
  return SUPPORTED_LOCALES.every((locale) => names[locale]);
}

router.get("/admin/games", requireAdmin, async (req, res, next) => {
  try {
    const [settingsMap, categories] = await Promise.all([
      gameCatalogRepo.getSettingsMap(),
      gameCatalogRepo.listCategories(),
    ]);
    const games = gamesCatalog.map((g) => {
      const settings = settingsMap.get(g.id);
      return {
        id: g.id,
        nameKey: g.nameKey,
        hidden: Boolean(settings?.hidden),
        categoryId: settings?.categoryId ? String(settings.categoryId) : "",
      };
    });
    const timeControl = timeControlParts(await gameCatalogRepo.getTimeControl("chess"));
    res.render("adminGames", { tab: "games", games, categories, timeControl, timeControlLimits, flash: req.query.flash || null });
  } catch (err) {
    next(err);
  }
});

router.post("/admin/games/:id/toggle-visibility", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const game = gamesCatalog.find((g) => g.id === req.params.id);
    if (!game) return res.redirect("/admin/games");
    const hidden = req.body.hidden === "1";
    await gameCatalogRepo.setHidden(game.id, hidden);
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: hidden ? "game.hide" : "game.show",
      target: game.id,
    });
    res.redirect(`/admin/games?flash=${hidden ? "gameHidden" : "gameShown"}`);
  } catch (err) {
    next(err);
  }
});

// Online chess's time control. Saved for games created from now on: every game keeps the control
// it started with (lib/chessMatch.js), so a game in progress is never touched.
router.post("/admin/games/chess/time-control", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const tc = parseTimeControl({ minutes: req.body.minutes, increment: req.body.increment });
    if (!tc) return res.redirect("/admin/games?flash=timeControlInvalid");
    const saved = await gameCatalogRepo.setTimeControl("chess", tc);
    const parts = timeControlParts(saved);
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "game.setTimeControl",
      target: "chess",
      details: `${parts.minutes}+${parts.increment}`,
    });
    res.redirect("/admin/games?flash=timeControlSaved");
  } catch (err) {
    next(err);
  }
});

router.post("/admin/games/:id/category", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const game = gamesCatalog.find((g) => g.id === req.params.id);
    if (!game) return res.redirect("/admin/games");
    const categoryId = typeof req.body.categoryId === "string" ? req.body.categoryId.trim() : "";
    await gameCatalogRepo.setCategory(game.id, categoryId || null);
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "game.setCategory",
      target: game.id,
      details: categoryId || null,
    });
    res.redirect("/admin/games?flash=gameCategorized");
  } catch (err) {
    next(err);
  }
});

router.post("/admin/games/categories", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const names = parseCategoryNames(req.body);
    if (!categoryNamesValid(names)) return res.redirect("/admin/games?flash=categoryNameRequired");
    const category = await gameCatalogRepo.createCategory(names);
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "gameCategory.create",
      target: String(category._id),
      details: names.en,
    });
    res.redirect("/admin/games?flash=categoryCreated");
  } catch (err) {
    next(err);
  }
});

router.post("/admin/games/categories/:id/rename", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const names = parseCategoryNames(req.body);
    if (!categoryNamesValid(names)) return res.redirect("/admin/games?flash=categoryNameRequired");
    await gameCatalogRepo.renameCategory(req.params.id, names);
    await adminActionLogsRepo.logAction({ admin: req.user, action: "gameCategory.rename", target: req.params.id, details: names.en });
    res.redirect("/admin/games?flash=categoryRenamed");
  } catch (err) {
    next(err);
  }
});

router.post("/admin/games/categories/:id/delete", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    await gameCatalogRepo.deleteCategory(req.params.id);
    await adminActionLogsRepo.logAction({ admin: req.user, action: "gameCategory.delete", target: req.params.id });
    res.redirect("/admin/games?flash=categoryDeleted");
  } catch (err) {
    next(err);
  }
});

// --- News (site-admin-authored, per-channel feed at /:channel/news) -----------------------
// Tier-0 only, same as the rest of /admin - the site admin is the sole author (see plan doc:
// this mirrors /admin/games rather than settings.js's per-channel-owner pattern, since news
// authorship was deliberately kept out of channel owners' hands).
const NEWS_POSTS_PER_PAGE = 20;
const NEWS_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const newsImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: NEWS_IMAGE_MAX_BYTES },
  fileFilter: (req, file, cb) => cb(null, file.mimetype.startsWith("image/")),
});

// Wraps multer so a bad upload (oversized file, wrong field) becomes a form re-render with a
// friendly error instead of falling through to the generic 500 page - matches how every other
// mutation on this page reports failure via a rendered flash/error, never a raw error page.
function uploadNewsImage(req, res, next) {
  newsImageUpload.single("image")(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      req.newsImageUploadError = true;
      return next();
    }
    if (err) return next(err);
    next();
  });
}

// --- Card Easter eggs (/admin/media/eggs) ------------------------------------------------
// A movie or game card whose title holds the given words shows another icon in place of the
// rating stars, on every channel (lib/mediaEasterEggs.js). The icon is the built-in drawing or a
// picture uploaded here.
const eggUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: mediaEggImage.MAX_UPLOAD_BYTES, files: 1, fields: 8, parts: 9, fieldSize: 2048 },
});
const EGG_UPLOAD_ERRORS = { not_allowed_type: "eggImageType", unreadable: "eggImageType", too_large: "eggImageTooLarge" };

function readEggUpload(req, res, next) {
  eggUpload.single("image")(req, res, (err) => {
    if (err) req.eggUploadError = err.code === "LIMIT_FILE_SIZE" ? "too_large" : "not_allowed_type";
    next();
  });
}

router.get("/admin/media/eggs", requireAdmin, async (req, res, next) => {
  try {
    res.render("adminMediaEggs", {
      tab: "media-eggs",
      eggs: await mediaEasterEggsRepo.listEggs(),
      builtinIcons: EGG_BUILTIN_ICONS,
      saved: typeof req.query.saved === "string" ? req.query.saved : null,
      error: typeof req.query.error === "string" ? req.query.error : null,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/admin/media/eggs", settingsWriteLimiter, requireAdmin, readEggUpload, verifyToken, async (req, res, next) => {
  try {
    const back = "/admin/media/eggs";
    const fail = (code) => res.redirect(`${back}?error=${code}`);
    if (req.body.action === "delete") {
      const removed = await mediaEasterEggsRepo.deleteEgg(String(req.body.id || ""));
      if (removed) {
        await mediaEggImage.deleteEggImage(removed.icon);
        await adminActionLogsRepo.logAction({ admin: req.user, action: "mediaEgg.delete", target: removed.match || String(req.body.id) });
      }
      return res.redirect(`${back}?saved=deleted`);
    }

    if (req.eggUploadError) return fail(EGG_UPLOAD_ERRORS[req.eggUploadError] || "eggImageType");
    const match = typeof req.body.match === "string" ? req.body.match : "";
    const note = typeof req.body.note === "string" ? req.body.note : "";
    let icon = EGG_BUILTIN_ICONS.includes(req.body.builtin) ? req.body.builtin : null;
    let uploaded = null;
    if (req.file && req.file.buffer && req.file.buffer.length) {
      try {
        uploaded = await mediaEggImage.saveEggImage(req.file.buffer);
      } catch (err) {
        if (err instanceof mediaEggImage.PlaceholderError) return fail(EGG_UPLOAD_ERRORS[err.code] || "eggImageType");
        throw err;
      }
      icon = uploaded;
    }
    if (!icon) return fail("eggNoIcon");
    const saved = await mediaEasterEggsRepo.addEgg({ match, icon, note }, req.user && req.user.login);
    if (!saved) {
      if (uploaded) await mediaEggImage.deleteEggImage(uploaded);
      return fail("eggMatch");
    }
    await adminActionLogsRepo.logAction({ admin: req.user, action: "mediaEgg.save", target: saved.match });
    return res.redirect(`${back}?saved=added`);
  } catch (err) {
    next(err);
  }
});

// --- Movie sources (/admin/media) -------------------------------------------------------
// Which outside sources the card search uses, and the nightly IMDb rating pass: when it last ran,
// what it found, and a button to run it now (e.g. right after adding cards with IMDb ids). Whether
// the TMDB token is set is shown; the token itself never is.
router.get("/admin/media", requireAdmin, async (req, res, next) => {
  try {
    const [status, steamStatus, stats] = await Promise.all([
      imdbRatingsSync.getStatus(),
      steamGameInfoSync.getStatus(),
      mediaItemsRepo.sourceStats(),
    ]);
    res.render("adminMedia", {
      tab: "media",
      tmdbConfigured: Boolean(env.tmdbReadToken),
      twitchConfigured: Boolean(env.twitchClientId),
      imdbStatus: status,
      imdbRunning: imdbRatingsSync.isRunning(),
      steamStatus,
      steamRunning: steamGameInfoSync.isRunning(),
      stats,
      flash: typeof req.query.flash === "string" ? req.query.flash : null,
    });
  } catch (err) {
    next(err);
  }
});

// Waits for the run (a few seconds: one ~9 MB download read as a stream) so the page that comes
// back already shows its result.
router.post("/admin/media/imdb-sync", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const result = await imdbRatingsSync.runOnce();
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "media.imdbSync",
      target: "imdb",
      details: result.ok ? `${result.found}/${result.wanted}` : result.error,
    });
    res.redirect(`/admin/media?flash=${result.ok ? "imdbSynced" : "imdbFailed"}`);
  } catch (err) {
    next(err);
  }
});

// Not awaited, unlike the IMDb pass: Steam is asked about genres and tags once per game with a pause
// between requests, so a run over a few hundred cards outlasts any sensible request. The page says the run has started;
// its result shows on the next visit.
router.post("/admin/media/steam-sync", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    if (!steamGameInfoSync.isRunning()) {
      steamGameInfoSync
        .runOnce()
        .then((result) =>
          adminActionLogsRepo.logAction({
            admin: req.user,
            action: "media.steamSync",
            target: "steam",
            details: result.ok ? `${result.filled}/${result.wanted}` : result.error,
          })
        )
        .catch((err) => console.error("[admin] steam sync:", err.message));
    }
    res.redirect("/admin/media?flash=steamStarted");
  } catch (err) {
    next(err);
  }
});

router.get("/admin/news", requireAdmin, async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const channelFilter = typeof req.query.channel === "string" ? req.query.channel.trim().toLowerCase() : "";
    const [log, channels] = await Promise.all([
      newsRepo.listAll({ page, limit: NEWS_POSTS_PER_PAGE, channelLogin: channelFilter || null }),
      channelsRepo.listAll(),
    ]);
    res.render("adminNews", {
      tab: "news",
      posts: log.posts,
      totalPages: log.totalPages,
      page: log.page,
      channels,
      channelFilter,
      flash: req.query.flash || null,
    });
  } catch (err) {
    next(err);
  }
});

router.get("/admin/news/new", requireAdmin, async (req, res, next) => {
  try {
    const channels = (await channelsRepo.listAll()).filter((c) => c.newsEnabled);
    res.render("adminNewsForm", { tab: "news", post: null, channels, error: null, isEdit: false, postId: null });
  } catch (err) {
    next(err);
  }
});

router.post(
  "/admin/news",
  settingsWriteLimiter,
  requireAdmin,
  uploadNewsImage,
  verifyToken,
  async (req, res, next) => {
    try {
      const channels = (await channelsRepo.listAll()).filter((c) => c.newsEnabled);
      const channel = channels.find((c) => c.channelLogin === (req.body.channelLogin || "").toLowerCase());
      const title = newsValidation.sanitizeTitle(req.body.title);
      const bodyFormat = req.body.bodyFormat;
      const bodyRaw = newsValidation.sanitizeBodyRaw(req.body.bodyRaw);
      // Set when the form was opened from a channel's feed (routes/news.js's
      // GET /:channel/news/new): the author goes back to that feed rather than to /admin/news.
      const returnTo = sanitizeReturnTo(req.body.returnTo);

      if (!channel || !title || !newsValidation.isValidBodyFormat(bodyFormat) || !bodyRaw || !req.file || req.newsImageUploadError) {
        return res.status(400).render("adminNewsForm", {
          tab: "news",
          post: { channelLogin: req.body.channelLogin, title, bodyFormat, bodyRaw },
          channels,
          error: res.locals.t("admin.news.formError"),
          isEdit: false,
          postId: null,
          returnTo,
        });
      }

      const imageResult = await saveNewsImage(req.file.buffer);
      const bodyHtml = newsValidation.renderBody(bodyFormat, bodyRaw);

      const post = await newsRepo.create({
        channelLogin: channel.channelLogin,
        title,
        bodyFormat,
        bodyRaw,
        bodyHtml,
        imageUrl: imageResult.url,
        imageWidth: imageResult.width,
        imageHeight: imageResult.height,
        authorUserId: req.user.userId,
        authorDisplayName: req.user.displayName || req.user.login,
      });

      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "news.create",
        target: `${channel.channelLogin}:${post._id}`,
        details: title,
      });

      res.redirect(returnTo || "/admin/news?flash=created");
    } catch (err) {
      next(err);
    }
  }
);

router.get("/admin/news/:id/edit", requireAdmin, async (req, res, next) => {
  try {
    const post = await newsRepo.getById(req.params.id);
    if (!post) return res.redirect("/admin/news");
    res.render("adminNewsForm", {
      tab: "news",
      post,
      channels: [{ channelLogin: post.channelLogin }],
      error: null,
      isEdit: true,
      postId: String(post._id),
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  "/admin/news/:id",
  settingsWriteLimiter,
  requireAdmin,
  uploadNewsImage,
  verifyToken,
  async (req, res, next) => {
    try {
      const existing = await newsRepo.getById(req.params.id);
      if (!existing) return res.redirect("/admin/news");

      const title = newsValidation.sanitizeTitle(req.body.title);
      const bodyFormat = req.body.bodyFormat;
      const bodyRaw = newsValidation.sanitizeBodyRaw(req.body.bodyRaw);

      if (!title || !newsValidation.isValidBodyFormat(bodyFormat) || !bodyRaw || req.newsImageUploadError) {
        return res.status(400).render("adminNewsForm", {
          tab: "news",
          post: { ...existing, title, bodyFormat, bodyRaw },
          channels: [{ channelLogin: existing.channelLogin }],
          error: res.locals.t("admin.news.formError"),
          isEdit: true,
          postId: String(existing._id),
        });
      }

      const bodyHtml = newsValidation.renderBody(bodyFormat, bodyRaw);
      let imagePatch = {};
      if (req.file) {
        const imageResult = await saveNewsImage(req.file.buffer);
        imagePatch = { imageUrl: imageResult.url, imageWidth: imageResult.width, imageHeight: imageResult.height };
      }

      await newsRepo.update(req.params.id, { title, bodyFormat, bodyRaw, bodyHtml, ...imagePatch });
      // Only unlink the OLD file after the new doc write succeeds - if the write had failed,
      // the stale file staying on disk is harmless; deleting it first and then failing the
      // write would leave the still-published post pointing at a missing image.
      if (imagePatch.imageUrl) await deleteNewsImage(existing.imageUrl);

      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "news.update",
        target: `${existing.channelLogin}:${existing._id}`,
        details: title,
      });

      res.redirect("/admin/news?flash=updated");
    } catch (err) {
      next(err);
    }
  }
);

router.post("/admin/news/:id/delete", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const deleted = await newsRepo.deletePost(req.params.id);
    if (deleted) {
      // Hearts, comments and the votes on those comments - before this, a deleted post's comments
      // and votes stayed behind with nothing left to render them.
      await newsReactionsRepo.deleteAllForPost(String(deleted._id));
      await deleteNewsImage(deleted.imageUrl);
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "news.delete",
        target: `${deleted.channelLogin}:${deleted._id}`,
        details: deleted.title,
      });
    }
    res.redirect("/admin/news?flash=deleted");
  } catch (err) {
    next(err);
  }
});

// --- Per-user page themes (the skin on /<channel>/user/<name>) ----------------------------
// Tier-0 only. A theme is keyed by userId and applies on that user's page in every channel,
// which is why this lives under /admin rather than under /:channel - a channel-scoped URL
// would promise a channel-scoped effect it doesn't have.
//
// The editor is admin-only by design for now. Everything downstream (the storage quota in
// lib/pageThemeValidation.js, the per-user asset paths) is already written for a world where
// channel owners can edit their own, so opening it later is a permission change, not a rewrite.
const THEME_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const themeImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: THEME_IMAGE_MAX_BYTES },
  fileFilter: (req, file, cb) => cb(null, file.mimetype.startsWith("image/")),
});

// Same wrapper contract as uploadNewsImage above: a rejected upload becomes a flag on the
// request and a re-rendered form, never a raw 500.
function uploadThemeImages(req, res, next) {
  themeImageUpload.fields([
    { name: "backdropFile", maxCount: 1 },
    { name: "medallionFile", maxCount: 1 },
  ])(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      req.themeImageUploadError = true;
      return next();
    }
    if (err) return next(err);
    next();
  });
}

async function renderThemeForm(req, res, { userId, theme, error, status = 200 }) {
  const [profiles, channels] = await Promise.all([
    profileCacheRepo.getOrFetchProfiles([userId]),
    channelsRepo.listAll(),
  ]);
  return res.status(status).render("adminPageThemeForm", {
    tab: "page-themes",
    userId,
    theme,
    profile: profiles.get(String(userId)) || null,
    // A theme has no channel of its own, so the "open the page" link just needs SOME channel
    // whose page would render it - the first one the site knows about will do.
    previewChannel: channels[0]?.channelLogin || null,
    constants: pageThemeValidation,
    error,
  });
}

// Pulls the Steam profile's item showcase and re-hosts its artwork. Returns the stored shape, or
// throws - the caller turns a failure into a form error and KEEPS the previous case, because a
// private profile or a Steam outage should not silently empty a display the page already had.
//
// Artwork is deduplicated by source URL before download: a showcase can legitimately be nine
// copies of one item, which is one file on disk and one request, not nine of each.
async function syncSteamShowcase(profileUrl, previousItems) {
  const { items } = await steamShowcase.fetchShowcase(profileUrl);

  // A profile that is private, renamed away, or simply has no Item Showcase still answers with
  // HTTP 200 and a normal-looking page - Steam does not 404 for any of them. So "parsed nothing"
  // is the failure signal, and it has to be raised BEFORE anything is downloaded or unlinked, or
  // a temporarily private profile silently empties a case that was working a minute ago.
  if (items.length === 0) throw new Error("no showcase items on that profile");

  const stored = new Map();
  const out = [];
  for (const item of items) {
    if (!steamShowcase.isAllowedImageUrl(item.imageUrl)) continue;
    if (!stored.has(item.imageUrl)) {
      const saved = await saveRemoteImage(item.imageUrl, "showcase");
      stored.set(item.imageUrl, saved.url);
    }
    out.push({ image: stored.get(item.imageUrl), name: item.name, borderColor: item.borderColor });
  }

  // Only unlink the old artwork once the new set is safely on disk - the same ordering the news
  // and backdrop replace paths use.
  for (const old of previousItems || []) {
    if (![...stored.values()].includes(old.image)) await deleteThemeImage(old.image);
  }

  return { items: out, syncedAt: new Date() };
}

router.get("/admin/page-themes", requireAdmin, async (req, res, next) => {
  try {
    const themes = await pageThemesRepo.listThemes();
    // Names are resolved here rather than stored on the theme doc, so a user who renames is
    // never listed under a stale nickname.
    const profiles = await profileCacheRepo.getOrFetchProfiles(themes.map((theme) => theme.userId));
    res.render("adminPageThemes", {
      tab: "page-themes",
      rows: themes.map((theme) => ({ theme, profile: profiles.get(String(theme.userId)) || null })),
      flash: req.query.flash || null,
      error: req.query.error || null,
    });
  } catch (err) {
    next(err);
  }
});

// Declared before the /:userId form below, or "lookup" would be read as a user id.
router.get("/admin/page-themes/lookup", requireAdmin, async (req, res, next) => {
  try {
    const login = (req.query.login || "").toString().trim().toLowerCase().replace(/^@/, "");
    if (!login) return res.redirect("/admin/page-themes");
    // UserIdentities (the shared db) is the resolver, so a theme can only ever be attached to
    // someone the bot has actually seen in chat - the same identity source the profile page
    // itself resolves through.
    const identity = await userStatsRepo.findUserByName(login);
    if (!identity) return res.redirect("/admin/page-themes?error=unknownUser");
    res.redirect(`/admin/page-themes/${identity.userId}`);
  } catch (err) {
    next(err);
  }
});

router.get("/admin/page-themes/:userId", requireAdmin, async (req, res, next) => {
  try {
    const doc = await pageThemesRepo.getTheme(req.params.userId);
    await renderThemeForm(req, res, {
      userId: String(req.params.userId),
      theme: pageThemeValidation.resolveTheme(doc),
      error: null,
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  "/admin/page-themes/:userId",
  settingsWriteLimiter,
  requireAdmin,
  uploadThemeImages,
  verifyToken,
  async (req, res, next) => {
    try {
      const userId = String(req.params.userId);
      const existing = await pageThemesRepo.getTheme(userId);
      const theme = pageThemeValidation.parseSubmittedTheme(req.body, existing);

      if (req.themeImageUploadError) {
        return renderThemeForm(req, res, { userId, theme, error: res.locals.t("admin.pageThemes.uploadError"), status: 400 });
      }

      // Explicit removals run before uploads so "remove" plus "replace" in one submission ends
      // up as a replace, not as a removal of the file that was just written.
      const supersededUrls = [];
      if (req.body["backdrop.removeUpload"] === "1" && theme.backdrop.uploadUrl) {
        supersededUrls.push(theme.backdrop.uploadUrl);
        theme.backdrop.uploadUrl = null;
      }
      if (req.body["medallion.remove"] === "1" && theme.medallionUrl) {
        supersededUrls.push(theme.medallionUrl);
        theme.medallionUrl = null;
      }

      const uploads = [
        { kind: "backdrop", file: req.files?.backdropFile?.[0], currentUrl: theme.backdrop.uploadUrl },
        { kind: "medallion", file: req.files?.medallionFile?.[0], currentUrl: theme.medallionUrl },
      ].filter((upload) => upload.file);

      // The quota is measured against what is actually on disk, not against the theme doc's
      // stored counter: the two can disagree if a file was removed by hand, and the disk is
      // the thing that fills up.
      let storedBytes = 0;
      for (const url of [theme.backdrop.uploadUrl, theme.medallionUrl]) {
        storedBytes += await themeImageBytes(url);
      }

      for (const upload of uploads) {
        const replacedBytes = await themeImageBytes(upload.currentUrl);
        let saved;
        try {
          saved = await saveThemeImage(upload.file.buffer, upload.kind);
        } catch {
          // sharp throws on anything that isn't decodable image data - that IS the validation.
          return renderThemeForm(req, res, { userId, theme, error: res.locals.t("admin.pageThemes.imageError"), status: 400 });
        }

        if (
          !pageThemeValidation.withinStorageQuota({
            storageBytes: storedBytes,
            incomingBytes: saved.bytes,
            replacedBytes,
            isAdmin: req.permissionLevel === 0,
          })
        ) {
          await deleteThemeImage(saved.url);
          return renderThemeForm(req, res, { userId, theme, error: res.locals.t("admin.pageThemes.quotaError"), status: 400 });
        }

        storedBytes += saved.bytes - replacedBytes;
        if (upload.currentUrl) supersededUrls.push(upload.currentUrl);
        if (upload.kind === "backdrop") {
          theme.backdrop.uploadUrl = saved.url;
        } else {
          theme.medallionUrl = saved.url;
        }
      }

      // The Steam case re-syncs when the profile URL changes or when "refresh" is ticked; an
      // unchanged URL costs no request. A failure keeps whatever was on display and reports
      // itself, rather than replacing a working case with an empty one.
      const previousSteam = pageThemeValidation.resolveTheme(existing).steam;
      const urlChanged = theme.steam.profileUrl !== previousSteam.profileUrl;
      if (!theme.steam.profileUrl) {
        for (const item of previousSteam.items) await deleteThemeImage(item.image);
        theme.steam = { profileUrl: null, syncedAt: null, items: [] };
      } else if (urlChanged || req.body["steam.resync"] === "1") {
        try {
          const synced = await syncSteamShowcase(theme.steam.profileUrl, previousSteam.items);
          theme.steam = { profileUrl: theme.steam.profileUrl, ...synced };
        } catch (err) {
          console.error("[pageThemes] steam showcase sync failed:", err.message);
          // The whole Steam block reverts, URL included - not just the items. The URL is also
          // what the live page's "Steam profile" link points at, so keeping the rejected one
          // would publish a broken link next to a case it doesn't describe. Everything else on
          // the form still saves; only the case is left exactly as it was.
          theme.steam = previousSteam;
          await pageThemesRepo.saveTheme(userId, theme, req.user.userId);
          return renderThemeForm(req, res, {
            userId,
            theme,
            error: res.locals.t("admin.pageThemes.steamError"),
            status: 400,
          });
        }
      }

      theme.storageBytes = storedBytes;
      await pageThemesRepo.saveTheme(userId, theme, req.user.userId);

      // Old files are unlinked only after the document write succeeds: a stale file on disk is
      // harmless, while a deleted file whose URL is still stored renders as a broken image.
      for (const url of supersededUrls) await deleteThemeImage(url);

      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "pageTheme.save",
        target: userId,
        details: theme.enabled ? theme.theme : "disabled",
      });

      res.redirect("/admin/page-themes?flash=saved");
    } catch (err) {
      next(err);
    }
  }
);

router.post("/admin/page-themes/:userId/delete", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const existing = await pageThemesRepo.getTheme(req.params.userId);
    if (existing) {
      await pageThemesRepo.deleteTheme(req.params.userId);
      await deleteThemeImage(existing.backdrop?.uploadUrl);
      await deleteThemeImage(existing.medallionUrl);
      // Showcase artwork is re-hosted by us too, so it leaks the same way if it isn't unlinked.
      for (const item of existing.steam?.items || []) await deleteThemeImage(item.image);
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "pageTheme.delete",
        target: String(req.params.userId),
      });
    }
    res.redirect("/admin/page-themes?flash=deleted");
  } catch (err) {
    next(err);
  }
});

module.exports = router;
