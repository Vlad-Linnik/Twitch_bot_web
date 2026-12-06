// ChessLeaderboard - the online chess rating table as the bot sees it, for the chat variables
// #chesstop / #chessname / #chessrating (TwitchBot commands/CustomCommands.js resolveBuiltin,
// read through TwitchBot commands/chessTop.js). It lives in the SHARED db because the bot reads
// it; the ratings themselves stay in the web db (GameScores), which the bot never opens.
//
// One document, written by this module and only by it:
//   { _id: "chess",
//     rows: [{ rank, displayName, rating }],   the top ten, rank from 1, as /games/chess shows it
//     updatedAt: Date }
//
// Written at boot, after every rated chess game (realtime/quickMatchManager.js's onRated) and
// every few minutes (a renamed player, a rating changed by hand), so the bot is never more than
// one of those behind the page. A missing document reads as an empty table on the bot's side.
const { connect } = require("./connection");
const { buildLeaderboard } = require("./gameLeaderboard");

const COLLECTION = "ChessLeaderboard";
const DOC_ID = "chess";
const REFRESH_MS = 5 * 60 * 1000;

let inflight = null;
let again = false;

// Rebuilds and writes the table. Calls that arrive while one is running are folded into one more
// run after it, so a burst of finished games costs two reads, not one per game.
function publishChessTop() {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      const { rows } = await buildLeaderboard("chess", null);
      const db = await connect();
      await db.collection(COLLECTION).updateOne(
        { _id: DOC_ID },
        {
          $set: {
            rows: rows.map((r) => ({ rank: r.rank, displayName: r.displayName, rating: r.score })),
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      );
    } catch (err) {
      console.error("[chessTop] Failed to publish the chess top:", err.message);
    } finally {
      inflight = null;
      if (again) {
        again = false;
        publishChessTop();
      }
    }
  })();
  return inflight;
}

let timer = null;
function startChessTopPublisher() {
  if (timer) return;
  publishChessTop();
  timer = setInterval(publishChessTop, REFRESH_MS);
  timer.unref();
}

module.exports = { publishChessTop, startChessTopPublisher, COLLECTION, DOC_ID };
