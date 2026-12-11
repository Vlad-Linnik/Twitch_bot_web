// The donation platforms' widget sockets, with no idea what a message means: one live connection
// per call, speaking each platform's own widget protocol - the same way the platform's own widget in
// OBS does, which is why no OAuth app and no API key of ours is involved. The platform sends; we
// never call anything that acts.
//
// Two features listen through these: donation media (realtime/donationMediaConnectors.js, the
// media widgets) and the auction (realtime/auctionConnectors.js, the alert widgets). Each opener
// hands raw events to the caller and reports state through onStatus({ connected, error }); it
// returns { stop() }. What a message MEANS is decided by the caller's parser, in lib/.
//
// `forceNew` on both socket.io clients is load-bearing: socket.io caches one connection per URL
// and hands it to every later caller, so without it the second listener to connect would silently
// share - and authenticate over - the first one's socket.
const ioClient = require("socket.io-client");
const ioClientV2 = require("socket.io-client-v2"); // socket.io 2.x protocol, DonationAlerts
const CentrifugeV2 = require("centrifuge-v2"); // old Centrifugo protocol, DonatePay
const WebSocket = require("ws");

const DONATION_ALERTS_URL = "wss://socket1.donationalerts.com:443";
const DONATELLO_URL = "wss://donatello.to/";
const DONATEPAY_RETRY_MS = 30 * 1000;
// The client's own backoff tops out at 20s, so two minutes without a connect is several failed
// retries, or a client that has stopped retrying - see openDonatePay.
const DONATEPAY_STALL_MS = 2 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15 * 1000;

function safe(fn, label) {
  return (...args) => {
    try {
      fn(...args);
    } catch (err) {
      console.error(`[${label}] handler failed:`, err);
    }
  };
}

// --- DonationAlerts ------------------------------------------------------------------------------
// Authorised the way the alert widget is: "add-user" with the widget token, on every (re)connect.
// A wrong token is not refused - the socket simply never receives anything - so "connected" here
// means the socket is up, not that the token is right. `events` maps a socket event name
// ("media", "donation") to its handler.
function openDonationAlerts({ token }, { events, onStatus, label = "DonationAlerts" }) {
  const socket = ioClientV2(DONATION_ALERTS_URL, {
    forceNew: true,
    reconnection: true,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 40000,
    timeout: 30000,
  });
  const auth = () => socket.emit("add-user", { token });

  socket.on("connect", () => {
    auth();
    onStatus({ connected: true, error: null });
  });
  socket.on("disconnect", () => onStatus({ connected: false, error: null }));
  socket.on("connect_error", (err) => onStatus({ connected: false, error: String((err && err.message) || err) }));
  for (const [name, handler] of Object.entries(events)) socket.on(name, safe(handler, label));

  return {
    stop() {
      socket.removeAllListeners();
      socket.close();
    },
  };
}

// --- Donatello -----------------------------------------------------------------------------------
// The socket sends every client the events of every streamer on the platform; only the event named
// after our user id is listened to, and the caller's parser checks the id again.
function openDonatello({ userId }, { onEvent, onStatus, label = "Donatello" }) {
  const socket = ioClient(DONATELLO_URL, {
    forceNew: true,
    path: "/socket.io",
    transports: ["websocket"],
    query: { userId },
  });

  socket.on("connect", () => onStatus({ connected: true, error: null }));
  socket.on("disconnect", () => onStatus({ connected: false, error: null }));
  socket.on("connect_error", (err) => onStatus({ connected: false, error: String((err && err.message) || err) }));
  socket.on(userId, safe(onEvent, label));

  return {
    stop() {
      socket.removeAllListeners();
      socket.disconnect();
    },
  };
}

// --- DonatePay -----------------------------------------------------------------------------------
// The Centrifugo token is obtained the way the widget obtains it: open the widget page (a CSRF token
// and session cookies), then POST /socket/token. It is short-lived, so the same dance runs again on
// every refresh. `origin` comes from lib/donationMedia.js's allowlist, never from a form field
// directly. Two kinds of widget page say the same three things in different words:
//   media      /widgets/media/<token>        userId: '<n>',  socketHost: '<wss url>'
//   alert box  /alert-box/widget/<token>     setConfig('userID', '<n>'), setConfig('host', '<wss url>')
const DONATEPAY_PAGES = {
  media: (token) => `/widgets/media/${token}`,
  alertBox: (token) => `/alert-box/widget/${token}`,
};

async function fetchWithTimeout(url, options) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

function setCookieHeader(response) {
  const list = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  return list.map((c) => c.split(";")[0]).join("; ");
}

// { csrf, userId, socketHost } from either kind of widget page; missing fields are undefined.
function readDonatePayPage(html) {
  const pick = (...patterns) => {
    for (const re of patterns) {
      const m = html.match(re);
      if (m) return m[1];
    }
    return undefined;
  };
  return {
    csrf: pick(/<meta\s+name="csrf-token"\s+content="([^"]+)"/),
    userId: pick(/userId:\s*'(\d+)'/, /setConfig\(\s*'userID'\s*,\s*'(\d+)'\s*\)/),
    socketHost: pick(/socketHost:\s*'([^']+)'/, /SocketClass\.setConfig\(\s*'host'\s*,\s*'([^']+)'\s*\)/),
  };
}

async function donatePaySession({ token, origin, page = "media" }) {
  const widgetUrl = `${origin}${(DONATEPAY_PAGES[page] || DONATEPAY_PAGES.media)(token)}`;
  const response = await fetchWithTimeout(widgetUrl);
  if (!response.ok) throw new Error(`widget page answered ${response.status}`);
  const { csrf, userId, socketHost } = readDonatePayPage(await response.text());
  if (!csrf || !userId || !socketHost) throw new Error("widget page not recognised");
  if (!/^wss?:\/\//.test(socketHost)) throw new Error("unexpected socket host");

  const res = await fetchWithTimeout(`${origin}/socket/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRF-TOKEN": csrf,
      Cookie: setCookieHeader(response),
      Referer: widgetUrl,
    },
    body: JSON.stringify({ _token: csrf, token }),
  });
  if (!res.ok) throw new Error(`/socket/token answered ${res.status}`);
  const body = await res.json();
  if (!body || !body.token) throw new Error("/socket/token returned no token");
  return { token: body.token, userId, socketHost };
}

// The client reconnects by itself, but it can also stop for good without saying so: once it is
// reconnecting, its `disconnect` event is muted until a connect succeeds, so a server close that
// forbids reconnecting (Centrifugo's 35xx codes, `reconnect: false`) arriving on a RETRY ends the
// loop silently - the setup page keeps showing the first drop's reason and no donation arrives.
// So every transport close is watched through `onTransportClose`, and the client is thrown away and
// built again from the widget page (fresh token) when the server says not to come back, or when no
// connect has succeeded `stallMs` after a drop, whatever the reason.
function openDonatePay(config, { onEvent, onStatus, label = "DonatePay" }, options = {}) {
  const retryMs = options.retryMs || DONATEPAY_RETRY_MS;
  const stallMs = options.stallMs || DONATEPAY_STALL_MS;
  let stopped = false;
  let retryTimer = null;
  let stallTimer = null;
  let centrifuge = null;

  function clearStall() {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;
  }

  function armStall() {
    if (stallTimer || stopped) return;
    stallTimer = setTimeout(() => {
      stallTimer = null;
      restart(`not reconnected within ${Math.round(stallMs / 1000)}s`);
    }, stallMs);
    stallTimer.unref();
  }

  function dropClient() {
    if (!centrifuge) return;
    const old = centrifuge;
    centrifuge = null;
    old.removeAllListeners();
    old.disconnect();
  }

  function scheduleStart() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(start, retryMs);
    retryTimer.unref();
  }

  function restart(why) {
    if (stopped) return;
    clearStall();
    dropClient();
    console.warn(`[${label}] DonatePay listener rebuilt: ${why}`);
    onStatus({ connected: false, error: why });
    scheduleStart();
  }

  async function start() {
    retryTimer = null;
    if (stopped) return;
    let session;
    try {
      session = await donatePaySession(config);
    } catch (err) {
      if (stopped) return;
      onStatus({ connected: false, error: err.message });
      scheduleStart();
      return;
    }
    if (stopped) return;

    // Callbacks of a client already thrown away must not touch the current one's state.
    const client = new CentrifugeV2(session.socketHost, {
      websocket: WebSocket,
      onRefresh: (ctx, cb) => {
        donatePaySession(config)
          .then((s) => cb({ status: 200, data: { token: s.token } }))
          .catch((err) => {
            if (centrifuge === client) onStatus({ connected: false, error: err.message });
            cb({ status: 500 });
          });
      },
      onTransportClose: ({ event, reason, reconnect }) => {
        if (stopped || centrifuge !== client) return;
        const code = event && event.code;
        const text = `${reason || "connection closed"}${code ? ` (${code})` : ""}`;
        if (reconnect === false) {
          restart(`server refused reconnect: ${text}`);
          return;
        }
        armStall();
        // The close that ends a live connection is reported by the `disconnect` event with its
        // own reason ("no ping" and the like); only the closes of failed retries, which that
        // event never reports, are written here. `_reconnecting` is set by the client after the
        // first close of a drop and cleared on the next successful connect (centrifuge 2.8.x, the
        // last line of the v2 protocol - no new releases will move it).
        if (client._reconnecting === true) onStatus({ connected: false, error: `retry failed: ${text}` });
      },
    });
    centrifuge = client;
    client.setToken(session.token);
    client.on("connect", () => {
      clearStall();
      onStatus({ connected: true, error: null });
    });
    client.on("disconnect", (ctx) => {
      if (stopped || centrifuge !== client) return;
      onStatus({ connected: false, error: ctx && ctx.reason ? String(ctx.reason) : null });
      armStall();
    });
    client.subscribe(`notifications#${session.userId}`, safe(onEvent, label));
    armStall(); // the first connect is held to the same limit
    client.connect();
  }

  start();

  return {
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      clearStall();
      dropClient();
    },
  };
}

module.exports = { openDonationAlerts, openDonatello, openDonatePay, readDonatePayPage };
