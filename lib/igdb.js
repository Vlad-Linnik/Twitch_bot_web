// IGDB (Twitch's game database) for the auction's game cards: the official API, reached with the
// site's own Twitch app credentials (client id + app access token, twitch/appToken.js) - no key of
// its own. It is the source for what a game card shows because it has, in one place, what the
// others lacked: a score that is always there (total_rating - critics and players together, with a
// count), the time to beat (game_time_to_beats), the Russian names a streamer's viewers type
// (alternative_names), and a type that tells the game from its DLC and bundles (game_type).
//
// Steam's store score was tried first and dropped: appdetails answers the server's network with a
// redirect often enough that the number was mostly missing (the same reason the movie section's
// game cards carry no outside score).
//
// Queries are Apicalypse text in a POST body. Every failure reads as "nothing found" to the caller.
const API = "https://api.igdb.com/v4";
const IMAGES = "https://images.igdb.com/igdb/image/upload";
const TIMEOUT_MS = 8000;

// game_type 0 = main game; 8 remake, 9 remaster, 10 expanded game, 11 port: still the game itself.
// The rest (DLC, bundle, mod, episode, season, update, fork, pack) are not what a viewer means.
const GAME_TYPES = new Set([0, 8, 9, 10, 11]);
const FIELDS = [
  "name",
  "first_release_date",
  "total_rating",
  "total_rating_count",
  "cover.image_id",
  "url",
  "game_type",
  "alternative_names.name",
  "genres.name",
  "summary",
].join(",");

const coverUrl = (imageId, size = "t_cover_big") => (typeof imageId === "string" && /^[a-z0-9]{4,40}$/.test(imageId) ? `${IMAGES}/${size}/${imageId}.jpg` : null);

function createIgdb({ clientId, getToken, fetchImpl = fetch }) {
  async function query(endpoint, body) {
    if (!clientId) throw new Error("no Twitch client id");
    const token = await getToken();
    const res = await fetchImpl(`${API}/${endpoint}`, {
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "Client-ID": clientId, Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "text/plain" },
      body,
    });
    if (!res.ok) throw Object.assign(new Error(`IGDB ${endpoint}: HTTP ${res.status}`), { code: `http_${res.status}` });
    return res.json();
  }

  // Apicalypse strings are double-quoted; a quote or backslash in a lot's name must not end one.
  const quote = (s) => `"${String(s).replace(/[\\"]/g, " ").slice(0, 100)}"`;

  return {
    async search(name) {
      const rows = await query("games", `search ${quote(name)}; fields ${FIELDS}; limit 10;`);
      return (Array.isArray(rows) ? rows : []).filter((g) => GAME_TYPES.has(g.game_type ?? 0));
    },
    async byId(id) {
      if (!/^\d{1,9}$/.test(String(id))) return null;
      const rows = await query("games", `fields ${FIELDS}; where id = ${id};`);
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },
    // Seconds: { hastily, normally, completely } or null.
    async timeToBeat(id) {
      if (!/^\d{1,9}$/.test(String(id))) return null;
      const rows = await query("game_time_to_beats", `fields hastily,normally,completely,count; where game_id = ${id};`);
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },
  };
}

module.exports = { createIgdb, coverUrl, GAME_TYPES };
