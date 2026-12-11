// The OBS browser source (views/donationMediaPlayer.ejs): plays whatever the channel's queue sends,
// on a transparent page, and reports back when a clip ends and how far it has got. The queue and
// every decision live on the server (lib/donationMediaQueue.js); this page only obeys:
//   { type: "play", item, cover }  cover = the cover the clip starts under, as in "cover" below
//   { type: "pause" }  { type: "resume" }  { type: "seek", time }  { type: "stop" }
//   { type: "cover", mode, blur }  mode null | "hide" | "blur" | "image" - the picture over the clip,
//                                  sound unchanged; blur = strength in percent (10-100)
//   { type: "placeholder", url }   the placeholder picture picked in the panel (null = built-in)
//   { type: "volume", value }      0-100; sent on connect and on every change, kept for every clip
// and sends { type: "ended", id, error } and, once a second, { type: "progress", id, time, duration, title }.
//
// Loaded BEFORE the YouTube IFrame API script, so onYouTubeIframeAPIReady exists when it calls it.
(function () {
  "use strict";

  const key = document.body.dataset.key || "";
  const container = document.getElementById("player-container");

  let player = null;
  let playerReady = false;
  let current = null; // the queue item now playing
  let pending = null; // arrived before the YouTube API was ready
  let wantPaused = false;
  // The cover for the clip being played. Reset when a "play" ARRIVES, not when it is carried out:
  // a play deferred until the YouTube API is ready runs after the "cover" that followed it.
  let coverMode = null;
  // A covered clip gives way to an uncovered one: the old picture stays in YouTube's frame until
  // the new clip has loaded, so the cover is held until the new one actually plays.
  let coverHeld = false;
  let volume = null; // null until the server says; YouTube's own default until then
  // Whether the clip in `current` has been seen playing in this player, and how many times it has
  // been loaded again after an end that came before it ever played. A clip cut short by the donor
  // (endSeconds) gets ENDED twice from YouTube, and the second one arrives after the server has
  // already sent the next clip: taken at its word, that finished the next clip as "played" within
  // a tenth of a second, with nothing in the log, while a repeat of it played fine.
  let startedThis = false;
  let reloads = 0;
  let loadOptions = null;
  const MAX_RELOADS = 2;
  let ws = null;
  let reconnectAttempt = 0;

  function send(message) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }

  function show(visible) {
    container.style.display = visible ? "block" : "none";
  }

  // 100% is 80px, which leaves nothing of a 1080p frame but colour; 10% still softens faces.
  function setBlur(percent) {
    const value = Math.min(100, Math.max(10, Number(percent) || 60));
    const px = Math.round(value * 0.8);
    container.style.setProperty("--blur", `${px}px`);
    container.style.setProperty("--blur-scale", String(1 + px / 45));
  }

  // Only a path of the site's own upload folder is put into the page.
  function setPlaceholder(url) {
    const cover = document.getElementById("player-cover");
    const old = cover.querySelector("img");
    const ok = typeof url === "string" && /^\/uploads\/donation-media\/[0-9a-f-]{36}\.webp$/.test(url);
    // Sent on every connect: the same picture is left alone, or its animation would start over.
    if (old && ok && old.getAttribute("src") === url) return;
    if (old) old.remove();
    cover.classList.toggle("has-image", ok);
    if (!ok) return;
    const img = document.createElement("img");
    img.alt = "";
    img.src = url;
    cover.appendChild(img);
  }

  function setCover(mode) {
    coverHeld = false;
    container.classList.remove("cover-hide", "cover-blur", "cover-image");
    if (mode === "hide" || mode === "blur" || mode === "image") container.classList.add(`cover-${mode}`);
  }

  // The cover of the clip now starting.
  function startCover() {
    const covered = /(^| )cover-/.test(container.className);
    if (!coverMode && covered && container.style.display === "block") coverHeld = true;
    else setCover(coverMode);
  }

  function releaseCover() {
    if (!coverHeld || !current) return;
    const data = player.getVideoData ? player.getVideoData() : null;
    if (data && data.video_id === current.videoId) setCover(coverMode);
  }

  function applyVolume() {
    if (playerReady && volume !== null) player.setVolume(volume);
  }

  window.onYouTubeIframeAPIReady = function () {
    player = new YT.Player("ytplayer", {
      width: "100%",
      height: "100%",
      playerVars: { autoplay: 1, controls: 0, disablekb: 1, rel: 0, playsinline: 1 },
      events: {
        onReady: () => {
          playerReady = true;
          applyVolume();
          if (pending) {
            const item = pending;
            pending = null;
            play(item);
          }
        },
        onStateChange: (event) => {
          if (event.data === YT.PlayerState.ENDED) ended();
          else if (event.data === YT.PlayerState.PLAYING) {
            notePlaying();
            releaseCover();
            // A pause that arrived while the clip was still loading.
            if (wantPaused) {
              player.pauseVideo();
              releaseMute();
            }
          }
        },
        // Removed, private, not embeddable, blocked in this country: report it with YouTube's code
        // (the server works out which) and let the queue move on.
        onError: (event) => finish(true, event && Number.isInteger(event.data) ? event.data : undefined),
      },
    });
  };

  // A clip that arrives already paused (the server restarted, or this source reloaded, while a
  // moderator had it on pause) is loaded muted: YouTube has to start playing it before it can be
  // paused on a frame, and that moment must not reach the stream as a burst of sound.
  let mutedForPause = false;
  function releaseMute() {
    if (!mutedForPause) return;
    mutedForPause = false;
    player.unMute();
  }

  // PLAYING counts for the clip in `current` only when the player says it is that video;
  // getVideoData() is empty for a moment around a load, and an empty answer is taken as this clip.
  function notePlaying() {
    if (!current) return;
    const data = player.getVideoData ? player.getVideoData() : null;
    if (!data || !data.video_id || data.video_id === current.videoId) startedThis = true;
  }

  function ended() {
    if (!current) return;
    // The previous clip's late second ENDED: the player still reports that video.
    const data = player.getVideoData ? player.getVideoData() : null;
    if (data && data.video_id && data.video_id !== current.videoId) return;
    if (startedThis) {
      finish(false);
      return;
    }
    // Never seen playing: load it again, the way a repeat from the panel would. A clip that keeps
    // ending without playing is reported as a failure, so it shows in the history as one.
    if (reloads < MAX_RELOADS && loadOptions) {
      reloads++;
      player.loadVideoById(loadOptions);
      return;
    }
    finish(true);
  }

  function play(item) {
    current = item;
    startedThis = false;
    reloads = 0;
    loadOptions = null;
    wantPaused = Boolean(item && item.paused);
    releaseMute();
    startCover();
    if (!item || !item.videoId) {
      finish(true);
      return;
    }
    const options = { videoId: item.videoId, startSeconds: item.start || 0 };
    if (item.end > 0) options.endSeconds = item.end;
    show(true);
    if (wantPaused) {
      mutedForPause = true;
      player.mute();
    }
    applyVolume();
    loadOptions = options;
    player.loadVideoById(options);
  }

  function finish(error, code) {
    if (!current) return;
    const id = current.id;
    current = null;
    show(false);
    const msg = { type: "ended", id, error: Boolean(error) };
    if (code !== undefined) msg.code = code;
    send(msg);
  }

  function stop() {
    current = null;
    pending = null;
    wantPaused = false;
    show(false);
    if (playerReady) {
      releaseMute();
      player.stopVideo();
    }
  }

  function onMessage(msg) {
    switch (msg.type) {
      case "play":
        coverMode = msg.cover || null;
        if (!playerReady) pending = msg.item;
        else play(msg.item);
        break;
      case "pause":
        wantPaused = true;
        if (playerReady && current) player.pauseVideo();
        break;
      case "resume":
        wantPaused = false;
        if (playerReady) releaseMute();
        if (playerReady && current) player.playVideo();
        break;
      case "seek":
        if (playerReady && current) player.seekTo(Number(msg.time) || 0, true);
        break;
      case "stop":
        stop();
        break;
      case "volume":
        volume = Math.min(100, Math.max(0, Math.round(Number(msg.value)) || 0));
        applyVolume();
        break;
      case "placeholder":
        setPlaceholder(msg.url);
        break;
      case "cover":
        if (msg.blur !== undefined) setBlur(msg.blur);
        coverMode = msg.mode || null;
        setCover(coverMode);
        break;
      default:
        break;
    }
  }

  function connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws/donation-media?key=${encodeURIComponent(key)}`);
    ws.addEventListener("open", () => {
      reconnectAttempt = 0;
    });
    ws.addEventListener("message", (event) => {
      try {
        onMessage(JSON.parse(event.data));
      } catch (_) {
        /* not ours */
      }
    });
    // The server puts an unfinished clip back at the head of the queue when the last player goes,
    // and sends it again on reconnect - so this page just stops and waits.
    ws.addEventListener("close", (event) => {
      stop();
      if (event.code === 4001) return; // the owner made new links; this one is dead
      reconnectAttempt++;
      setTimeout(connect, Math.min(1000 * Math.pow(2, reconnectAttempt), 15000));
    });
  }

  setInterval(() => {
    if (!playerReady || !current) return;
    const data = player.getVideoData ? player.getVideoData() : null;
    // While the next clip loads, the player still reports the previous one.
    if (!data || data.video_id !== current.videoId) return;
    // getVideoData() is empty for a moment around a load, so the PLAYING event alone can miss.
    if (player.getPlayerState() === YT.PlayerState.PLAYING) {
      notePlaying();
      releaseCover();
    }
    send({
      type: "progress",
      id: current.id,
      time: player.getCurrentTime() || 0,
      duration: current.end > 0 ? current.end : player.getDuration() || 0,
      title: data.title || "",
    });
  }, 1000);

  connect();
})();
