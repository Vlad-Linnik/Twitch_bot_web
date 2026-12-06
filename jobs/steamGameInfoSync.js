// Once a day: genres and community tags for the game cards that have a Steam app id and no `info`
// block yet (lib/steamGameInfo.js) - what the games grid filters and searches by. Same shape as
// jobs/imdbRatingsSync.js - the last run's outcome is stored in MediaSourceStatus (shown on
// /admin/media, and read at boot so a restart does not mean a fresh pass), one run at a time, an
// admin's "run now" joins a run in flight.
//
// Game cards have no outside rating. This pass used to fetch Steam's review score as well, and the
// store refuses that endpoint to the server's network often enough that the score was mostly
// missing or stale; it was dropped. startSteamGameInfoSync wipes scores left on cards from then, so
// no card shows a number nobody refreshes.
//
// A card saved with a Steam app that has no genres/tags yet asks for an early run (requestSoon),
// the way a film with a new IMDb id does: coalesced, a minute after the last such save and never
// closer than SOON_MIN_GAP_MS to the previous run.
const { connectWeb } = require("../db/connection");
const mediaItemsRepo = require("../db/mediaItemsRepo");
const { fetchGameInfo } = require("../lib/steamGameInfo");

const RUN_EVERY_MS = 24 * 60 * 60 * 1000;
// Later than the IMDb pass's boot delay, so the two never start together after a deploy.
const BOOT_DELAY_MS = 10 * 60 * 1000;
const STATUS_ID = "steamGameInfo";
const OLD_STATUS_ID = "steamReviews";
const SOON_DELAY_MS = 60 * 1000;
const SOON_MIN_GAP_MS = 10 * 60 * 1000;
// Each app once, two requests apiece, paced. A ceiling per pass keeps the first run after a deploy
// (every card at once) from taking an hour; the rest follow on the next passes.
const INFO_PER_PASS = 150;
const INFO_PACE_MS = 1500;

// Genres and tags for the cards still missing them. Stops at the first app both sources refused.
async function fillGameInfo(pause = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const ids = await mediaItemsRepo.steamAppIdsNeedingInfo(INFO_PER_PASS);
  let filled = 0;
  let blocked = false;
  for (const [i, appId] of ids.entries()) {
    if (i > 0) await pause(INFO_PACE_MS);
    const { info, refused } = await fetchGameInfo(appId);
    if (info) {
      await mediaItemsRepo.setGameInfo(appId, info);
      filled++;
    } else if (refused.store && refused.steamspy) {
      blocked = true;
      break;
    }
  }
  return { wanted: ids.length, filled, blocked };
}

let inFlight = null;
let timer = null;
let nextRunAt = null;
let lastRunAt = null;

async function statusCollection() {
  const db = await connectWeb();
  return db.collection("MediaSourceStatus");
}

async function getStatus() {
  return (await statusCollection()).findOne({ _id: STATUS_ID });
}

async function runOnce() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const startedAt = new Date();
    lastRunAt = startedAt.getTime();
    const col = await statusCollection();
    try {
      const { wanted, filled, blocked } = await fillGameInfo();
      const status = {
        lastRunAt: startedAt,
        ok: !blocked,
        wanted,
        filled,
        durationMs: Date.now() - startedAt.getTime(),
        error: blocked ? "blocked" : null,
      };
      await col.updateOne({ _id: STATUS_ID }, { $set: status }, { upsert: true });
      return status;
    } catch (err) {
      console.error("[steamGameInfoSync] run failed:", err.message);
      const status = { lastRunAt: startedAt, ok: false, durationMs: Date.now() - startedAt.getTime(), error: err.message };
      await col.updateOne({ _id: STATUS_ID }, { $set: status }, { upsert: true }).catch(() => {});
      return status;
    }
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

function schedule(delay) {
  clearTimeout(timer);
  nextRunAt = Date.now() + delay;
  timer = setTimeout(async () => {
    await runOnce();
    schedule(RUN_EVERY_MS);
  }, delay);
  timer.unref();
}

function requestSoon() {
  if (nextRunAt === null) return; // the job was never started (tests, scripts)
  const earliest = Math.max(Date.now() + SOON_DELAY_MS, (lastRunAt || 0) + SOON_MIN_GAP_MS);
  if (earliest < nextRunAt) schedule(earliest - Date.now());
}

// The Steam review scores of the pass that came before this one: off the cards, and its status row
// off /admin/media. Both are no-ops once done, so running them on every boot costs one indexed
// count and one delete.
async function dropSteamReviewScores() {
  const cleared = await mediaItemsRepo.clearExternalRatings("steam");
  if (cleared) console.log(`[steamGameInfoSync] removed the Steam review score from ${cleared} card(s)`);
  await (await statusCollection()).deleteOne({ _id: OLD_STATUS_ID });
}

async function startSteamGameInfoSync() {
  dropSteamReviewScores().catch((err) => console.error("[steamGameInfoSync] could not drop old Steam scores:", err.message));
  try {
    const status = await getStatus();
    if (status?.lastRunAt) lastRunAt = new Date(status.lastRunAt).getTime();
    const age = status?.lastRunAt ? Date.now() - new Date(status.lastRunAt).getTime() : Infinity;
    schedule(Math.max(BOOT_DELAY_MS, RUN_EVERY_MS - age));
  } catch (err) {
    console.error("[steamGameInfoSync] could not read status, scheduling a run:", err.message);
    schedule(BOOT_DELAY_MS);
  }
}

module.exports = { startSteamGameInfoSync, runOnce, getStatus, requestSoon, fillGameInfo, isRunning: () => Boolean(inFlight) };
