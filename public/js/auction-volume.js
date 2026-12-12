// The auction's own sound volume: one value (0-1) in localStorage for everything on the auction
// pages that makes a sound - the luck animations (auction-luck-sound.js) and the wheel
// (auction-wheel.js). It is kept apart from the on-site games' shared volume (games/gameVolume.js)
// because the auction is a streamer's tool played on stream: a game muted on the site must not
// silence the auction, and the stream's level is set on its own.
//
// Every <input type="range" data-auction-volume> on the page drives it (0-100), and a
// [data-auction-volume-value] next to one shows the percentage. Loaded non-deferred, before the
// scripts that read it.
//
// window.auctionVolume: { get(), set(v), onChange(cb) -> unsubscribe }
(function () {
  "use strict";
  const KEY = "auctionVolume";
  const DEFAULT = 0.8;
  const clamp = (v) => Math.min(1, Math.max(0, v));

  function load() {
    let raw = null;
    try {
      raw = localStorage.getItem(KEY);
    } catch (_) {
      // Storage blocked: the default, for this tab only.
    }
    const v = raw == null ? DEFAULT : parseFloat(raw);
    return Number.isFinite(v) ? clamp(v) : DEFAULT;
  }

  let volume = load();
  const listeners = new Set();
  function emit() {
    listeners.forEach((cb) => cb(volume));
  }
  function set(v) {
    volume = clamp(v);
    try {
      localStorage.setItem(KEY, String(volume));
    } catch (_) {}
    emit();
  }
  // The auction is often open in two tabs (the panel and the stream's view): keep them together.
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY || e.newValue == null) return;
    const v = parseFloat(e.newValue);
    if (!Number.isFinite(v)) return;
    volume = clamp(v);
    emit();
  });

  window.auctionVolume = {
    get: () => volume,
    set,
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };

  function wire() {
    const sliders = document.querySelectorAll("[data-auction-volume]");
    const show = () => {
      const pct = String(Math.round(volume * 100));
      sliders.forEach((el) => {
        if (el.value !== pct) el.value = pct;
      });
      document.querySelectorAll("[data-auction-volume-value]").forEach((el) => (el.textContent = `${pct}%`));
    };
    sliders.forEach((el) => el.addEventListener("input", () => set(Number(el.value) / 100)));
    listeners.add(show);
    show();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
