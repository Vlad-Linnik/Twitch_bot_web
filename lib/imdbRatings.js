// IMDb's own ratings for the cards that have an IMDb id, from the official dataset
// (datasets.imdbws.com/title.ratings.tsv.gz: tconst, averageRating, numVotes - about 1.5 million
// lines, refreshed daily, ~9 MB compressed). No key and no request limit, and the number is exactly
// the viewers' rating IMDb shows. Licence: personal and non-commercial use, with the line
// "Information courtesy of IMDb" under the section (views/partials/mediaAttribution.ejs); if the
// site ever starts charging, this has to move to a licensed source.
//
// The file is never held whole: it is gunzipped as a stream and read line by line, and only lines
// whose tconst is in `wanted` (the ids that are actually on cards) are kept - a few hundred out of
// 1.5 million.
const zlib = require("zlib");
const readline = require("readline");
const { Readable, Transform, pipeline } = require("stream");

const DATASET_URL = "https://datasets.imdbws.com/title.ratings.tsv.gz";
// Generous against the ~9 MB file today; a response past this is not the file we expect.
const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 5 * 60 * 1000;

// One data line -> {tconst, value, votes}, or null for the header or anything malformed.
function parseRatingLine(line) {
  const parts = line.split("\t");
  if (parts.length !== 3) return null;
  const [tconst, rating, votes] = parts;
  if (!/^tt\d{7,10}$/.test(tconst)) return null;
  const value = Number(rating);
  const count = Number(votes);
  if (!Number.isFinite(value) || value < 1 || value > 10 || !Number.isInteger(count) || count < 0) return null;
  return { tconst, value, votes: count };
}

// Counts compressed bytes as they pass and aborts past the ceiling.
function byteCeiling(max) {
  let total = 0;
  return new Transform({
    transform(chunk, enc, cb) {
      total += chunk.length;
      if (total > max) return cb(new Error("dataset larger than expected"));
      cb(null, chunk);
    },
  });
}

/**
 * Streams the dataset and returns Map<tconst, {value, votes}> for the ids in `wanted`.
 * @param {Set<string>} wanted
 * @param {{fetchImpl?: Function, url?: string}} [opts]
 */
async function fetchImdbRatings(wanted, { fetchImpl = fetch, url = DATASET_URL } = {}) {
  const found = new Map();
  if (!wanted || wanted.size === 0) return { found, lines: 0 };
  const response = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok || !response.body) throw new Error(`dataset responded ${response.status}`);

  // pipeline, not .pipe(): .pipe() does not pass an error on, so a timeout, a dropped connection or
  // the byte ceiling raised an 'error' on a stream nobody listened to - and an unhandled 'error'
  // event takes the whole web process down. pipeline hands any link's error to its callback and
  // destroys the rest, which also ends the line reader below.
  const input = zlib.createGunzip();
  let stopped = false; // we ended it ourselves: the premature close that follows is not a failure
  const finished = new Promise((resolve) => {
    pipeline(Readable.fromWeb(response.body), byteCeiling(MAX_COMPRESSED_BYTES), input, (err) => resolve(err || null));
  });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let lines = 0;
  let readError = null;
  try {
    for await (const line of rl) {
      lines++;
      // Cheap prefix test first: the tab split only runs for the ids we keep.
      const tab = line.indexOf("\t");
      if (tab < 0 || !wanted.has(line.slice(0, tab))) continue;
      const parsed = parseRatingLine(line);
      if (parsed) found.set(parsed.tconst, { value: parsed.value, votes: parsed.votes });
      if (found.size === wanted.size) {
        stopped = true;
        break;
      }
    }
  } catch (err) {
    readError = err;
  }
  rl.close();
  // Ended early, by us or by an error: tear the chain down so the pipeline settles.
  if (stopped || readError) input.destroy();
  const pipelineError = await finished;
  if (readError) throw readError;
  // The reader can see a clean end of a stream that in fact failed: the pipeline's verdict decides.
  if (!stopped && pipelineError) throw pipelineError;
  return { found, lines };
}

module.exports = { fetchImdbRatings, parseRatingLine, DATASET_URL };
