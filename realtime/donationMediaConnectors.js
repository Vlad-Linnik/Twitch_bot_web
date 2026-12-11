// Donation media's listeners: one live connection per channel and platform, through the shared
// widget sockets (realtime/donationSockets.js), keeping only the YouTube clips.
//
// Each factory takes the channel's decrypted config and two callbacks:
//   onMedia({ media, dedupeKey })   a YouTube clip arrived (lib/donationMedia.js's shape)
//   onStatus({ connected, error })  connection state, for the setup page and the panels
// and returns { stop() }. What a message MEANS is decided in lib/donationMedia.js, not here.
const { openDonationAlerts, openDonatello, openDonatePay } = require("./donationSockets");
const {
  parseDonationAlertsMedia,
  parseDonatelloEvent,
  parseDonatePayNotification,
} = require("../lib/donationMedia");

const LABEL = "donationMedia";

function connectDonationAlerts({ token, currency }, { onMedia, onStatus }) {
  return openDonationAlerts({ token }, {
    label: LABEL,
    onStatus,
    events: {
      media: (raw) => {
        const parsed = parseDonationAlertsMedia(raw, { currency: currency || undefined });
        if (parsed) onMedia(parsed);
      },
    },
  });
}

function connectDonatello({ userId, widgetId }, { onMedia, onStatus }) {
  return openDonatello({ userId }, {
    label: LABEL,
    onStatus,
    onEvent: (message) => {
      const parsed = parseDonatelloEvent(message, { userId, widgetId });
      if (parsed) onMedia(parsed);
    },
  });
}

function connectDonatePay(config, { onMedia, onStatus }, options) {
  return openDonatePay({ ...config, page: "media" }, {
    label: LABEL,
    onStatus,
    onEvent: (message) => {
      const parsed = parseDonatePayNotification(message);
      if (parsed) onMedia(parsed);
    },
  }, options);
}

// Display names double as the platform keys of the queue items and the status map.
const CONNECTORS = {
  DonationAlerts: { configKey: "donationAlerts", connect: connectDonationAlerts },
  Donatello: { configKey: "donatello", connect: connectDonatello },
  DonatePay: { configKey: "donatePay", connect: connectDonatePay },
};

module.exports = { CONNECTORS };
