// Restrictions a site admin puts on a player of online chess: no game chat, and/or no online play.
// Pure (tests/gameBans.test.js); db/gameBansRepo.js stores them, realtime/quickMatchManager.js
// enforces them through its `restrictions` option.
//
// A restriction is one row per kind: { kind: "chat" | "online", until: Date | null (= for good),
// liftedAt: Date | null }. It is in force while it was not lifted and its end has not come.
// "online" bars finding an opponent and invite links, both ways; a game already on is played to
// the end - stopping it would hand the opponent a result neither player earned. "chat" bars the
// text chat only; the four reactions are a closed set of pictures and stay.
"use strict";

const KINDS = ["chat", "online"];
const DAY_MS = 24 * 60 * 60 * 1000;
// The choices the admin forms offer; "forever" is null.
const DURATIONS = { "1h": 60 * 60 * 1000, "1d": DAY_MS, "3d": 3 * DAY_MS, "7d": 7 * DAY_MS, "30d": 30 * DAY_MS, forever: null };
const REASON_MAX = 300;

function isActive(ban, now = Date.now()) {
  if (!ban || ban.liftedAt) return false;
  return ban.until == null || new Date(ban.until).getTime() > now;
}

function cleanReason(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, REASON_MAX);
}

// body: { kinds: string | string[], duration, reason } from an admin form.
// -> { ok: true, kinds, until: Date | null, reason } | { ok: false, error }
function parseBanForm(body, now = Date.now()) {
  const raw = body && body.kinds;
  const list = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map(String);
  const kinds = KINDS.filter((k) => list.includes(k));
  if (!kinds.length) return { ok: false, error: "no-kind" };
  const duration = body && typeof body.duration === "string" ? body.duration : "";
  if (!Object.prototype.hasOwnProperty.call(DURATIONS, duration)) return { ok: false, error: "bad-duration" };
  const ms = DURATIONS[duration];
  return { ok: true, kinds, until: ms == null ? null : new Date(now + ms), reason: cleanReason(body.reason) };
}

module.exports = { KINDS, DURATIONS, REASON_MAX, isActive, cleanReason, parseBanForm };
