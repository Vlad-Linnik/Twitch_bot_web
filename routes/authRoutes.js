const express = require("express");
const oauthClient = require("../twitch/oauthClient");
const { getModerators: getModeratorsFromTwitch } = require("../twitch/channelModerators");
const channelsRepo = require("../db/channelsRepo");
const modsRepo = require("../db/modsRepo");
const ownerTokensRepo = require("../db/ownerTokensRepo");
const botRequestsRepo = require("../db/botRequestsRepo");
const { verifyToken } = require("../middleware/csrf");
const { sanitizeReturnTo } = require("../lib/returnTo");

const router = express.Router();

// Owner-triggered ModsList reconciliation: if the visitor who just logged in owns a
// registered channel, pull Twitch's canonical moderator list for it (their own token is
// the only one that can - see twitch/channelModerators.js) and replace ModsList outright.
// Only ever touches the owner's own channel - never other channels they might moderate.
// Also persists their refresh_token (db/ownerTokensRepo.js) so
// twitch/moderatorSyncScheduler.js can keep repeating this on a schedule without requiring
// them to be logged in every time - saved before the Get Moderators call so a transient
// Twitch failure here still leaves the scheduler able to pick it up later.
//
// A streamer who comes through /request-bot logs in BEFORE their channel exists - it is created
// only when an admin approves the request. Their login is the only moment we hold their token,
// so a user with a pending request gets it saved too (keyed by their own id, which becomes the
// channelId on approval), and the approval syncs the moderators right away. Users with neither
// a channel nor a pending request keep no token at all.
async function syncChannelModerators(accessToken, refreshToken, user) {
  const ownedChannel = await channelsRepo.findByOwnerId(user.userId);
  if (!ownedChannel) {
    if (await botRequestsRepo.findPendingByUser(user.userId)) {
      await ownerTokensRepo.saveRefreshToken(user.userId, user.userId, refreshToken);
    }
    return;
  }

  await ownerTokensRepo.saveRefreshToken(ownedChannel.channelId, user.userId, refreshToken);

  const moderators = await getModeratorsFromTwitch(accessToken, ownedChannel.channelId);
  await modsRepo.setModerators(ownedChannel.channelId, moderators.map((m) => m.userId));
}

router.get("/login", (req, res) => {
  const state = oauthClient.generateState();
  req.session.oauthState = state;
  // Carried through the Twitch round-trip in the session (query params don't survive it) -
  // every "Login with Twitch" link sends its own page as ?returnTo=, so /callback below can
  // land the visitor back where they started instead of always going to "/".
  req.session.returnTo = sanitizeReturnTo(req.query.returnTo);
  res.redirect(oauthClient.buildAuthorizeUrl(state));
});

router.get("/callback", async (req, res) => {
  const { code, state, error } = req.query;
  // Captured before any redirect/regenerate touches the session - req.session.regenerate()
  // below throws away the pre-login session (and everything on it, including this) to prevent
  // session fixation, so this has to be read into a local first.
  const returnTo = sanitizeReturnTo(req.session.returnTo) || "/";
  delete req.session.returnTo;

  if (error) {
    return res.redirect("/?login_error=1");
  }

  if (!state || state !== req.session.oauthState) {
    return res.status(400).render("errors/403", { requiredLevel: null, message: "Login request expired or invalid. Please try again." });
  }
  delete req.session.oauthState;

  try {
    const tokenData = await oauthClient.exchangeCodeForToken(code);
    const user = await oauthClient.getAuthenticatedUser(tokenData.access_token);

    try {
      await syncChannelModerators(tokenData.access_token, tokenData.refresh_token, user);
    } catch (err) {
      // Non-fatal: login must not fail because the moderator sync did.
      console.error("[auth] Failed to sync channel moderators:", err.response?.data || err.message);
    }

    req.session.regenerate((err) => {
      if (err) {
        console.error("[auth] session regenerate failed:", err);
        return res.redirect("/?login_error=1");
      }
      req.session.user = user;
      res.redirect(returnTo);
    });
  } catch (err) {
    console.error("[auth] OAuth callback failed:", err.response?.data || err.message);
    res.redirect("/?login_error=1");
  }
});

router.post("/logout", verifyToken, (req, res) => {
  req.session.destroy(() => {
    res.redirect("/");
  });
});

module.exports = router;