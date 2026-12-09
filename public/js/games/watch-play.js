// /games/watch - "Play chess" in the hub's side panel: search for an opponent while watching.
//
// The search runs on a socket of the hub page's own (views/gameWatch.ejs's #watch-play), never on
// the embedded frame's: that one is opened with watchOnly and is replaced every time the hub
// switches match, so a search there would end with each switch. A socket is opened only on the
// first click - a plain connection of a player with a game in progress is joined to their seat
// (realtime/quickMatchManager.js's handleConnection), and merely opening the hub must not do that.
//
// The server's ready check is the shared popup (views/partials/quickMatchReadyCheck.ejs). Once both
// accept, "matched" arrives and the page goes to the game page; its socket takes the seat over,
// as a reload does. A "matched" also comes straight away when the click finds a game of theirs
// already in progress - the same answer is right then too.
(function () {
  "use strict";

  const root = document.getElementById("watch-play");
  if (!root || !window.createQuickMatchClient) return;

  const idleEl = document.getElementById("watch-play-idle");
  const queuedEl = document.getElementById("watch-play-queued");
  const playBtn = document.getElementById("watch-play-btn");
  const cancelBtn = document.getElementById("watch-play-cancel");
  const msgEl = document.getElementById("watch-play-msg");
  const ds = root.dataset;

  let client = null;
  let open = false;
  let wantQueue = false;
  let leaving = false;

  function view(name) {
    idleEl.hidden = name !== "idle";
    queuedEl.hidden = name !== "queued";
    playBtn.disabled = false;
  }

  function showMsg(text) {
    msgEl.textContent = text || "";
    msgEl.hidden = !text;
  }

  function fill(tpl, vars) {
    return String(tpl || "").replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] != null ? vars[k] : ""));
  }

  function bannedText(until) {
    const when = until
      ? fill(ds.bannedUntilTpl, { date: new Date(until).toLocaleString(document.documentElement.lang || undefined) })
      : ds.bannedForever;
    return fill(ds.bannedTpl, { until: when });
  }

  function ensureClient() {
    if (client) return;
    client = window.createQuickMatchClient(ds.wsPath);
    window.wireQuickMatchQueueDisplay(client, {
      countEl: document.getElementById("watch-play-count"),
      timeEl: document.getElementById("watch-play-time"),
    });
    window.wireQuickMatchReadyCheck(client);

    client.on("_open", () => {
      open = true;
      // A dropped connection loses the place in the queue on the server: ask again on reconnect.
      if (wantQueue) client.send("queue");
    });
    client.on("_close", () => {
      open = false;
    });
    client.on("queued", () => {
      showMsg("");
      view("queued");
    });
    // Declined or timed out: back to the button. (An accepting player whose opponent fell
    // through is re-queued by the server and hears "queued" instead.)
    client.on("matchCancelled", () => {
      wantQueue = false;
      view("idle");
    });
    client.on("matched", () => {
      wantQueue = false;
      leaving = true;
      client.disconnect();
      location.href = ds.gameHref;
    });
    client.on("error", (msg) => {
      if (leaving) return;
      const e = msg && msg.error;
      if (e === "online-banned") showMsg(bannedText(msg.until));
      else if (e === "already-queued") showMsg(ds.errAlreadyQueued);
      else if (e === "rate-limited") showMsg(ds.errRateLimited);
      else if (e === "already-in-room") {
        // A game of theirs began elsewhere between the click and the answer: it is on the game page.
        location.href = ds.gameHref;
        return;
      } else showMsg(ds.errGeneric);
      wantQueue = false;
      view("idle");
    });
    client.connect();
  }

  playBtn.addEventListener("click", () => {
    showMsg("");
    wantQueue = true;
    playBtn.disabled = true;
    if (client && open) client.send("queue");
    else ensureClient();
  });

  cancelBtn.addEventListener("click", () => {
    wantQueue = false;
    if (client) client.send("cancelQueue");
    view("idle");
  });
})();
