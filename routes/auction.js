// The donation auction (realtime/auctionManager.js does the live part):
//
//   /:channel/auction            the auction itself - lots, donations, timer, wheel, luck
//   /:channel/auction/settings   the platforms' alert-widget links, currency, luck, timer, wheel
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

router.get("/:channel/auction", requireLevel(1), async (req, res, next) => {
  try {
    const channel = await loadChannel(req, res);
    if (!channel) return;
    const config = await auctionRepo.findByChannelId(channel.channelId, channel);
    res.render("auction", {
      channel,
      settings: config.settings,
      platforms: platformView(config),
      animations: Luck.ANIMATION_KEYS,
    });
  } catch (err) {
    next(err);
  }
});

// The emotes the wheel's centre may show (the picker beside the wheel).
router.get("/:channel/auction/emotes.json", requireLevel(1), async (req, res, next) => {
  try {
    const channel = await channelsRepo.findByLogin(req.params.channel);
    if (!channel) return res.status(404).json({ ok: false });
    res.json({ ok: true, emotes: await channelEmoteList(channel.channelId) });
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
      settings: config.settings,
      platforms: platformView(config),
      status: auctionManager.statusOf(channel.channelId),
      receiving: config.receiving,
      currencies: CURRENCIES,
      animations: Luck.ANIMATION_KEYS,
      ratesInfo: auctionManager.ratesInfo(),
      saved: typeof req.query.saved === "string" ? req.query.saved.slice(0, 20) : null,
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
    const action = String(req.body.action || "");
    const platform = String(req.body.platform || "");
    const fail = (error, anchor) => res.redirect(`${back}?error=${ERROR_KEYS.has(error) ? error : "empty"}&platform=${anchor}#${anchor}`);
    // Nothing secret goes into the change log - only which platform and what happened.
    const log = (logAction, target, before = null, after = null) =>
      settingsChangeLogRepo.logChange({ channelLogin: channel.channelLogin, user: req.user, category: "auction", action: logAction, target, before, after });

    let anchor = "platforms";
    if (action === "saveSettings") {
      const current = await auctionRepo.findByChannelId(channel.channelId, channel);
      const next = fromForm(req.body, current.settings);
      await auctionRepo.saveSettings(channel, next);
      await log("update", "settings", current.settings, next);
      anchor = "settings";
    } else if (action === "saveDonationAlerts") {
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
    return res.redirect(`${back}?saved=${anchor === "settings" ? "settings" : action === "clear" ? "cleared" : "connected"}#${anchor}`);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
