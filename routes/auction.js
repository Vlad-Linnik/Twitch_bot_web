// The donation auction (realtime/auctionManager.js does the live part):
//
//   /:channel/auction                      the auction itself - lots, donations, timer, wheel, luck
//   /:channel/auction/settings             currency, rules, luck, timer, wheel
//   /:channel/settings/auction-donations     the platforms' alert-widget links, in the channel's
//                                          settings panel (lib/settingsNav.js)
//
// Levels 0-1 only: where the viewers' money goes is the streamer's decision, and the platform keys
// read every donation of the channel, donor names included.
const express = require("express");
const channelsRepo = require("../db/channelsRepo");
const auctionRepo = require("../db/auctionRepo");
const settingsChangeLogRepo = require("../db/settingsChangeLogRepo");
const auctionManager = require("../realtime/auctionManager");
const { requireLevel } = require("../middleware/permissions");
const { settingsWriteLimiter } = require("../middleware/rateLimiters");
const { verifyToken } = require("../middleware/csrf");
const { parseDonationAlertsToken, parseDonatelloWidgetLink, maskSecret } = require("../lib/donationMedia");
const { parseDonatePayAlertBox, parseDonatelloUserId } = require("../lib/auctionDonations");
const { resolveDonatelloUserId } = require("../lib/donatelloWidgetPage");
const { fromForm, CURRENCIES } = require("../lib/auctionSettings");
const Luck = require("../lib/auctionLuck");
const { channelEmoteList } = require("../lib/channelEmoteList");
const wordStatsRepo = require("../db/wordStatsRepo");
const profileCacheRepo = require("../db/profileCacheRepo");
const { buildChannelNav } = require("../lib/channelNav");
const { settingsNav } = require("../middleware/settingsNav");

const router = express.Router();

const PLATFORMS = ["donationAlerts", "donatello", "donatePay"];
const ERROR_KEYS = new Set(["empty", "daToken", "donatelloLink", "donatelloUnreachable", "dpHost", "dpToken"]);

async function loadChannel(req, res) {
  const channel = await channelsRepo.findByLogin(req.params.channel);
  if (!channel) {
    res.status(404).render("errors/404");
    return null;
  }
  return channel;
}

// What the page may show of the stored keys: that one is there, and its last characters.
function platformView(config) {
  return {
    donationAlerts: config.donationAlerts ? { masked: maskSecret(config.donationAlerts.token) } : null,
    donatello: config.donatello ? { masked: maskSecret(config.donatello.userId) } : null,
    donatePay: config.donatePay ? { masked: maskSecret(config.donatePay.token) } : null,
  };
}

// The wheel's centre emote until the streamer picks one: one of the channel's most used emotes
// (the all-time row of the emote index - the cheapest read there is), among those the page can
// draw. A different one of the top few each page load. null when the channel has no emote stats.
const DEFAULT_EMOTE_POOL = 5;
async function defaultEmoteFor(channel) {
  const [{ emotes: top }, list] = await Promise.all([
    wordStatsRepo.getChannelEmoteCloud(channel.channelLogin, "all", 20),
    channelEmoteList(channel.channelId),
  ]);
  const byName = new Map(list.map((e) => [e.name, e.url]));
  const pool = top.filter((row) => byName.has(row.word)).slice(0, DEFAULT_EMOTE_POOL);
  if (!pool.length) return null;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  return { name: pick.word, url: byName.get(pick.word) };
}

router.get("/:channel/auction", requireLevel(1), async (req, res, next) => {
  try {
    const channel = await loadChannel(req, res);
    if (!channel) return;
    const [config, defaultEmote, broadcaster] = await Promise.all([
      auctionRepo.findByChannelId(channel.channelId, channel),
      defaultEmoteFor(channel).catch((err) => {
        console.error(`[auction] ${channel.channelLogin}: default emote failed:`, err.message);
        return null;
      }),
      profileCacheRepo.getOrFetchProfile(channel.channelId).catch(() => null),
    ]);
    res.render("auction", {
      defaultEmote,
      broadcaster,
      channelNav: buildChannelNav(channel, { permission: req.permissionLevel, active: "auction" }),
      channel,
      settings: config.settings,
      platforms: platformView(config),
      animations: Luck.ANIMATION_KEYS,
      luckSummary: luckSummary(config.settings.luck),
    });
  } catch (err) {
    next(err);
  }
});

// The luck badge beside the auction's tabs: RTL and each multiplier's chance, from the same
// lib/auctionLuck.js the server rolls with. Outcomes with no weight are left out - they never come up.
function luckSummary(luck) {
  if (!luck || !luck.enabled) return null;
  const shares = Luck.chances(luck.odds);
  return {
    rtl: Luck.rtl(luck.odds),
    odds: luck.odds.map((o, i) => ({ m: o.m, pct: shares[i] * 100 })).filter((o) => o.pct > 0),
    keywords: luck.keywords.filter((k) => !k.startsWith("+")),
    minAmount: luck.minAmount,
  };
}

// The emotes the wheel's centre may show (the picker beside the wheel), and one popular one - the
// page asks for it again when the first render had none (the emote sets were still loading after a
// restart).
router.get("/:channel/auction/emotes.json", requireLevel(1), async (req, res, next) => {
  try {
    const channel = await channelsRepo.findByLogin(req.params.channel);
    if (!channel) return res.status(404).json({ ok: false });
    const [emotes, popular] = await Promise.all([channelEmoteList(channel.channelId), defaultEmoteFor(channel).catch(() => null)]);
    res.json({ ok: true, emotes, popular });
  } catch (err) {
    next(err);
  }
});

router.get("/:channel/auction/settings", requireLevel(1), async (req, res, next) => {
  try {
    const channel = await loadChannel(req, res);
    if (!channel) return;
    const config = await auctionRepo.findByChannelId(channel.channelId, channel);
    res.render("auctionSettings", {
      channel,
      settingsTab: "main",
      settings: config.settings,
      currencies: CURRENCIES,
      animations: Luck.ANIMATION_KEYS,
      ratesInfo: auctionManager.ratesInfo(),
      saved: req.query.saved === "settings" ? "settings" : null,
    });
  } catch (err) {
    next(err);
  }
});

// The address the platforms page had before it moved into the settings panel.
router.get("/:channel/auction/settings/platforms", (req, res) => res.redirect(301, `/${encodeURIComponent(req.params.channel)}/settings/auction-donations`));

router.get("/:channel/settings/auction-donations", requireLevel(1), settingsNav("auctionPlatforms"), async (req, res, next) => {
  try {
    const channel = await loadChannel(req, res);
    if (!channel) return;
    const config = await auctionRepo.findByChannelId(channel.channelId, channel);
    res.render("auctionPlatforms", {
      channel,
      platforms: platformView(config),
      status: auctionManager.statusOf(channel.channelId),
      receiving: config.receiving,
      saved: ["connected", "cleared"].includes(req.query.saved) ? req.query.saved : null,
      error: ERROR_KEYS.has(req.query.error) ? req.query.error : null,
      errorPlatform: PLATFORMS.includes(req.query.platform) ? req.query.platform : null,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/:channel/auction/settings", settingsWriteLimiter, requireLevel(1), verifyToken, async (req, res, next) => {
  try {
    const channel = await loadChannel(req, res);
    if (!channel) return;
    const back = `/${channel.channelLogin}/auction/settings`;
    if (String(req.body.action || "") !== "saveSettings") return res.redirect(back);
    const current = await auctionRepo.findByChannelId(channel.channelId, channel);
    const next = fromForm(req.body, current.settings);
    await auctionRepo.saveSettings(channel, next);
    await settingsChangeLogRepo.logChange({ channelLogin: channel.channelLogin, user: req.user, category: "auction", action: "update", target: "settings", before: current.settings, after: next });
    await auctionManager.reload(channel);
    return res.redirect(`${back}?saved=settings`);
  } catch (err) {
    next(err);
  }
});

router.post("/:channel/settings/auction-donations", settingsWriteLimiter, requireLevel(1), verifyToken, async (req, res, next) => {
  try {
    const channel = await loadChannel(req, res);
    if (!channel) return;
    const back = `/${channel.channelLogin}/settings/auction-donations`;
    const action = String(req.body.action || "");
    const platform = String(req.body.platform || "");
    const fail = (error, anchor) => res.redirect(`${back}?error=${ERROR_KEYS.has(error) ? error : "empty"}&platform=${anchor}#${anchor}`);
    // Nothing secret goes into the change log - only which platform and what happened.
    const log = (logAction, target) =>
      settingsChangeLogRepo.logChange({ channelLogin: channel.channelLogin, user: req.user, category: "auction", action: logAction, target, before: null, after: null });

    if (action === "saveDonationAlerts") {
      const parsed = parseDonationAlertsToken(req.body.widget);
      if (!parsed.ok) return fail(parsed.error, "donationAlerts");
      await auctionRepo.setDonationAlerts(channel, { token: parsed.token });
      await log("connect", "donationAlerts");
    } else if (action === "saveDonatello") {
      const link = parseDonatelloWidgetLink(req.body.widget);
      if (!link.ok) return fail(link.error, "donatello");
      const page = await resolveDonatelloUserId(link, { parse: parseDonatelloUserId });
      if (!page.ok) return fail(page.error, "donatello");
      await auctionRepo.setDonatello(channel, { userId: page.userId });
      await log("connect", "donatello");
    } else if (action === "saveDonatePay") {
      const parsed = parseDonatePayAlertBox(req.body.widget);
      if (!parsed.ok) return fail(parsed.error, "donatePay");
      await auctionRepo.setDonatePay(channel, { token: parsed.token, origin: parsed.origin });
      await log("connect", "donatePay");
    } else if (action === "clear" && PLATFORMS.includes(platform)) {
      await auctionRepo.clearPlatform(channel, platform);
      await log("disconnect", platform);
    } else {
      return res.redirect(back);
    }

    await auctionManager.reload(channel);
    return res.redirect(`${back}?saved=${action === "clear" ? "cleared" : "connected"}`);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
