// The auction's half of reading the donation platforms: every donation, with its text, whatever it
// carries - unlike lib/donationMedia.js, which keeps only YouTube clips. Pure functions, tested
// against recorded payloads (tests/auctionDonations.test.js); realtime/auctionConnectors.js does the
// listening, through the alert widgets' sockets (realtime/donationSockets.js).
//
// One shape out, or null for anything that is not a donation:
//   { dedupeKey, platform, donor, message, amount: { value, currency } | null, test }
// `test` marks the platform's own "send a test alert" button: it is shown like any other donation
// (that is how a streamer checks the connection) but not deduplicated for good - every press of the
// button replays the same stored donation, id included. Its `testKey` is a guard against the same
// event arriving twice (the same donation can be announced to several widget kinds at once):
// lib/auctionState.js drops a repeat of a testKey within a second and a half, which no person
// pressing the button twice comes close to.
const { cleanText, makeAmount, parseMaybeJson, LIMITS, DONATEPAY_ORIGINS } = require("./donationMedia");

const MESSAGE_MAX = 500;

function donation({ dedupeKey, platform, donor, message, amount, test }) {
  return {
    dedupeKey: test ? null : dedupeKey,
    testKey: test ? dedupeKey || null : null,
    platform,
    donor: cleanText(donor, LIMITS.donor, { singleLine: true }),
    message: cleanText(message, MESSAGE_MAX),
    amount: amount || null,
    test: Boolean(test),
  };
}

// --- DonationAlerts ------------------------------------------------------------------------------
// socket.io 2.x event "donation", payload a JSON string:
//   { id, alert_type: "1", username, message, amount, currency, amount_main, billing_system, ... }
// alert_type 1 is a donation; the same event also carries follows, subscriptions and the like.
// amount_main is the sum in the streamer's main DA currency - already converted by DA itself, which
// is why the auction prefers it when that currency is the auction's (realtime/auctionManager.js).
function parseDonationAlertsDonation(raw) {
  const data = parseMaybeJson(raw);
  if (!data || typeof data !== "object") return null;
  if (data.alert_type !== undefined && String(data.alert_type) !== "1") return null;
  const amount = makeAmount(data.amount, data.currency);
  if (!amount) return null;
  const id = parseInt(data.id, 10);
  const test = data._is_test_alert === true || data.billing_system === "fake" || !(id > 0);
  const main = Number(data.amount_main);
  return {
    ...donation({ dedupeKey: `da:${id}`, platform: "DonationAlerts", donor: data.username, message: data.message, amount, test }),
    amountMain: Number.isFinite(main) && main > 0 ? main : null,
  };
}

// --- Donatello -----------------------------------------------------------------------------------
// socket.io 4.x; every event of a streamer is named after their userId, and the socket sends every
// client every streamer's events - so the id is checked here again. A donation arrives with
//   { userId, lastDonate: { id, clientName, message, amount, currency, source, ... }, ... }
// and the same donation may be announced more than once (one event per widget kind that reacts to
// it: alert, goal, top) - the dedupe key catches the repeats.
function parseDonatelloDonation(message, { userId }) {
  if (!message || message.userId !== userId) return null;
  if (message.isDecrement) return null;
  const donate = message.lastDonate;
  if (!donate || typeof donate !== "object") return null;
  const amount = makeAmount(donate.amount, donate.currency);
  if (!amount) return null;
  const test = donate.source === "manual";
  return donation({
    dedupeKey: donate.id ? `dn:${donate.id}` : null,
    platform: "Donatello",
    donor: donate.clientName,
    message: donate.message,
    amount,
    test,
  });
}

// --- DonatePay -----------------------------------------------------------------------------------
// Centrifugo publication in notifications#<userId>:
//   { data: { notification: { id?, type: "donation", vars: "<JSON {name, comment, sum, currency?}>" } } }
// Other types (follows, subscriptions) share the channel.
function parseDonatePayDonation(message) {
  const notification = message && message.data && message.data.notification;
  if (!notification || (notification.type && notification.type !== "donation")) return null;
  const vars = parseMaybeJson(notification.vars) || {};
  const amount = makeAmount(vars.sum, vars.currency || "RUB");
  if (!amount) return null;
  return donation({
    dedupeKey: notification.id ? `dp:${notification.id}` : null,
    platform: "DonatePay",
    donor: vars.name,
    message: vars.comment,
    amount,
    test: notification.id === undefined || notification.id === null,
  });
}

// --- Links from the setup page -------------------------------------------------------------------

// The alert box link: https://widget.donatepay.eu/alert-box/widget/<64 hex>. The host is checked
// against the same allowlist as the media widget's, because the server fetches that page.

function parseDonatePayAlertBox(input) {
  const text = String(input ?? "").trim();
  if (!text) return { ok: false, error: "empty" };
  let url = null;
  try {
    url = new URL(text);
  } catch (_) {}
  let origin = DONATEPAY_ORIGINS[0];
  let token = text;
  if (url) {
    if (!DONATEPAY_ORIGINS.includes(url.origin)) return { ok: false, error: "dpHost" };
    origin = url.origin;
    const match = url.pathname.match(/\/alert-box\/widget\/([0-9a-f]{64})\/?$/i);
    token = match ? match[1] : "";
  }
  if (!/^[0-9a-f]{64}$/i.test(token)) return { ok: false, error: "dpToken" };
  return { ok: true, token: token.toLowerCase(), origin };
}

// Any Donatello widget page declares the streamer's id: `const userId = '<24 hex>'`. The auction
// takes any widget (an alert widget is what a streamer has open anyway); only the id matters.
function parseDonatelloUserId(html) {
  const m = String(html ?? "").match(/const\s+userId\s*=\s*['"]([0-9a-f]{24})['"]/i);
  return m ? { ok: true, userId: m[1].toLowerCase() } : { ok: false, error: "donatelloLink" };
}

module.exports = {
  parseDonationAlertsDonation,
  parseDonatelloDonation,
  parseDonatePayDonation,
  parseDonatePayAlertBox,
  parseDonatelloUserId,
};
