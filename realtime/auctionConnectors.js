// The auction's listeners: one connection per channel and platform to the streamer's ALERT widget
// (donation media listens to the media widget, with its own keys), through the shared widget
// sockets (realtime/donationSockets.js). Every donation comes out, with its text, in
// lib/auctionDonations.js's shape:
//   onDonation(donation)            a donation arrived
//   onStatus({ connected, error })  connection state, for the auction page
const { openDonationAlerts, openDonatello, openDonatePay } = require("./donationSockets");
const { parseDonationAlertsDonation, parseDonatelloDonation, parseDonatePayDonation } = require("../lib/auctionDonations");

const LABEL = "auction";

function connectDonationAlerts({ token }, { onDonation, onStatus }) {
  return openDonationAlerts({ token }, {
    label: LABEL,
    onStatus,
    events: {
      donation: (raw) => {
        const parsed = parseDonationAlertsDonation(raw);
        if (parsed) onDonation(parsed);
      },
    },
  });
}

function connectDonatello({ userId }, { onDonation, onStatus }) {
  return openDonatello({ userId }, {
    label: LABEL,
    onStatus,
    onEvent: (message) => {
      const parsed = parseDonatelloDonation(message, { userId });
      if (parsed) onDonation(parsed);
    },
  });
}

function connectDonatePay(config, { onDonation, onStatus }) {
  return openDonatePay({ ...config, page: "alertBox" }, {
    label: LABEL,
    onStatus,
    onEvent: (message) => {
      const parsed = parseDonatePayDonation(message);
      if (parsed) onDonation(parsed);
    },
  });
}

const CONNECTORS = {
  DonationAlerts: { configKey: "donationAlerts", connect: connectDonationAlerts },
  Donatello: { configKey: "donatello", connect: connectDonatello },
  DonatePay: { configKey: "donatePay", connect: connectDonatePay },
};

module.exports = { CONNECTORS };
