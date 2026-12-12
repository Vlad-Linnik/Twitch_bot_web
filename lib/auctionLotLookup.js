// The card beside an auction lot: a lot's name is looked up as a game (IGDB, or Steam without
// Twitch app credentials) and as a film or series (TMDB, or IMDb's suggestion search without a TMDB
// token) at the same time, and the lot shows what it most likely is - cover, year, a score, how long
// it runs or takes to beat, a link.
//
// A guess, not a decision: only a title equal to the lot's name (or one containing every word of
// it, when nothing is equal) is taken, and the auction page lets the streamer pick another result
// or drop the card. When both kinds match equally, the game wins - a streamer's auction is more
// often about what to play.
//
// Nothing is downloaded: the cover is a link to the source's own CDN, and only hosts on
// lib/mediaImageHosts.js's list (the same list the CSP's img-src carries) are kept.
//
// How long a game takes to beat comes from IGDB's own time-to-beat table (lib/igdb.js), not from
// HowLongToBeat: HLTB has no public API - its search answers only a token its own page fetches -
// and the packages that read it do so by going through that door.
const { createSourceRegistry, createCache } = require("./mediaSources");
const { createSteamSource, storeUrl, libraryArtUrl, headerArtUrl } = require("./mediaSources/steam");
const { createTmdbSource } = require("./mediaSources/tmdb");
const { createImdbSuggestSource } = require("./mediaSources/imdbSuggest");
const { getJson, str, yearOf } = require("./mediaSources/http");
const { isAllowedMediaImageUrl } = require("./mediaImageHosts");
const { normalizeName } = require("./auctionState");
const { coverUrl } = require("./igdb");

const DETAILS_TTL_MS = 24 * 60 * 60 * 1000;
const OVERVIEW_MAX = 400;

const words = (s) => normalizeName(s).split(" ").filter(Boolean);

// 2 = the same title, 1 = every word of the query is in it, 0 = not this.
function matchScore(query, ...titles) {
  const q = normalizeName(query);
  if (!q) return 0;
  const qw = words(query);
  let best = 0;
  for (const t of titles) {
    if (!t) continue;
    const n = normalizeName(t);
    if (n === q) return 2;
    const tw = new Set(words(t));
    if (qw.length && qw.every((w) => tw.has(w))) best = 1;
  }
  return best;
}

// The best-matching result; among equal matches the first, or - when results carry `weight` (IGDB's
// rating count) - the most rated, so "Hollow Knight" is the game and not a same-named port.
function bestOf(query, results) {
  let best = null;
  for (const r of results || []) {
    const score = matchScore(query, r.title, r.originalTitle, ...(r.altTitles || []));
    if (!score) continue;
    if (!best || score > best.score || (score === best.score && (r.weight || 0) > (best.r.weight || 0))) best = { score, r };
  }
  return best;
}

function trimText(text, max) {
  const s = str(text);
  if (!s) return null;
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}

function createLotLookup({ tmdbToken = null, igdb = null, fetchImpl, log = console } = {}) {
  const cache = createCache();
  const steam = createSteamSource({ fetchImpl });
  const searchCache = createCache();
  const films = tmdbToken ? createTmdbSource({ token: tmdbToken, fetchImpl }) : createImdbSuggestSource({ fetchImpl });
  const registry = createSourceRegistry({ tabs: { games: steam, films }, sources: { steam, [films.key]: films }, cache, log });
  const detailsCache = createCache();

  async function cached(key, load) {
    const hit = detailsCache.get(key);
    if (hit !== undefined) return hit;
    const value = await load().catch((err) => {
      log.warn(`[auctionLotLookup] ${key}: ${err.code || err.message}`);
      return null;
    });
    detailsCache.set(key, value, DETAILS_TTL_MS);
    return value;
  }

  // Steam's own answer, not the media source's normalized one: the Metacritic score and the short
  // description are only in the raw appdetails.
  function gameCard(appId) {
    return cached(`steam:${appId}`, async () => {
      const body = await getJson(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=US&l=russian`, { fetchImpl });
      const entry = body[String(appId)];
      if (!entry || !entry.success || !entry.data) return null;
      const d = entry.data;
      const score = Number(d.metacritic && d.metacritic.score);
      const m = typeof d.release_date?.date === "string" ? d.release_date.date.match(/(19|20)\d{2}/) : null;
      return {
        kind: "game",
        ref: `steam:${appId}`,
        title: str(d.name),
        year: m ? Number(m[0]) : null,
        posterUrl: libraryArtUrl(appId),
        posterFallbackUrl: headerArtUrl(appId),
        url: storeUrl(appId),
        rating: Number.isFinite(score) && score > 0 ? { value: score, scale: 100, source: "metacritic" } : null,
        runtimeMin: null,
        genres: (d.genres || []).map((g) => str(g.description)).filter(Boolean).slice(0, 4),
        overview: trimText(d.short_description, OVERVIEW_MAX),
      };
    });
  }

  function igdbCardOf(g, ttb) {
    const year = Number.isFinite(g.first_release_date) ? new Date(g.first_release_date * 1000).getUTCFullYear() : null;
    const score = Number(g.total_rating);
    const minutes = (sec) => (Number.isFinite(sec) && sec > 0 ? Math.round(sec / 60) : null);
    const play = ttb ? { hastily: minutes(ttb.hastily), normally: minutes(ttb.normally), completely: minutes(ttb.completely) } : null;
    return {
      kind: "game",
      ref: `igdb:${g.id}`,
      title: str(g.name),
      year,
      posterUrl: coverUrl(g.cover && g.cover.image_id),
      url: typeof g.url === "string" && g.url.startsWith("https://www.igdb.com/") ? g.url : null,
      rating: Number.isFinite(score) && score > 0 && Number(g.total_rating_count) >= 3 ? { value: Math.round(score), scale: 100, source: "igdb", count: g.total_rating_count } : null,
      runtimeMin: null,
      playMin: play && (play.normally || play.hastily || play.completely) ? play : null,
      genres: (g.genres || []).map((x) => str(x.name)).filter(Boolean).slice(0, 4),
      overview: trimText(g.summary, OVERVIEW_MAX),
    };
  }

  function igdbCard(id, row = null) {
    return cached(`igdb:${id}`, async () => {
      const g = row || (await igdb.byId(id));
      if (!g) return null;
      const ttb = await igdb.timeToBeat(g.id).catch(() => null);
      return igdbCardOf(g, ttb);
    });
  }

  // IGDB's results in the registry's shape, plus the alternative names (Russian ones among them)
  // and the rating count that breaks ties. Without IGDB (or while it fails) Steam's search stands in.
  async function searchGames(name) {
    if (!igdb) return (await registry.search("games", name)).results || [];
    const key = `igdb:${normalizeName(name)}`;
    const hit = searchCache.get(key);
    if (hit !== undefined) return hit;
    let rows;
    try {
      rows = await igdb.search(name);
    } catch (err) {
      log.warn(`[auctionLotLookup] IGDB search: ${err.code || err.message}`);
      return (await registry.search("games", name)).results || [];
    }
    const results = rows.map((g) => ({
      ref: `igdb:${g.id}`,
      source: "igdb",
      title: g.name,
      altTitles: (g.alternative_names || []).map((a) => a.name).filter(Boolean),
      year: Number.isFinite(g.first_release_date) ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
      previewUrl: coverUrl(g.cover && g.cover.image_id, "t_thumb"),
      weight: g.total_rating_count || 0,
      row: g,
    }));
    searchCache.set(key, results, 60 * 60 * 1000);
    return results;
  }

  function tmdbCard(kind, id) {
    return cached(`tmdb:${kind}:${id}`, async () => {
      const d = await getJson(`https://api.themoviedb.org/3/${kind}/${id}?language=ru-RU&append_to_response=external_ids`, {
        fetchImpl,
        headers: { Authorization: `Bearer ${tmdbToken}` },
      });
      const isTv = kind === "tv";
      const imdbId = str(d.external_ids?.imdb_id) || str(d.imdb_id);
      const poster = typeof d.poster_path === "string" && /^\/[\w.-]+\.(jpe?g|png|webp)$/i.test(d.poster_path) ? `https://image.tmdb.org/t/p/w342${d.poster_path}` : null;
      const vote = Number(d.vote_average);
      const runtime = isTv ? Number((d.episode_run_time || [])[0]) : Number(d.runtime);
      return {
        kind: isTv ? "series" : "film",
        ref: `tmdb:${kind}:${id}`,
        title: str(isTv ? d.name : d.title),
        year: yearOf(isTv ? d.first_air_date : d.release_date),
        posterUrl: poster,
        url: imdbId && /^tt\d{7,10}$/.test(imdbId) ? `https://www.imdb.com/title/${imdbId}/` : `https://www.themoviedb.org/${kind}/${id}`,
        rating: Number.isFinite(vote) && vote > 0 && Number(d.vote_count) >= 20 ? { value: Math.round(vote * 10) / 10, scale: 10, source: "tmdb" } : null,
        runtimeMin: Number.isFinite(runtime) && runtime > 0 ? runtime : null,
        episodes: isTv && Number.isInteger(d.number_of_episodes) ? d.number_of_episodes : null,
        genres: (d.genres || []).map((g) => str(g.name)).filter(Boolean).slice(0, 4),
        overview: trimText(d.overview, OVERVIEW_MAX),
      };
    });
  }

  function imdbCard(result) {
    const id = result.ref.slice("imdb:".length);
    return Promise.resolve({
      kind: result.mediaType === "series" ? "series" : "film",
      ref: result.ref,
      title: result.title,
      year: result.year,
      posterUrl: null,
      url: `https://www.imdb.com/title/${id}/`,
      rating: null,
      runtimeMin: null,
      genres: [],
      overview: null,
    });
  }

  function cardFor(result) {
    if (!result) return Promise.resolve(null);
    if (result.source === "igdb") return igdbCard(result.ref.slice("igdb:".length), result.row);
    if (result.source === "steam") return gameCard(result.ref.slice("steam:".length));
    if (result.source === "tmdb") {
      const [, kind, id] = result.ref.split(":");
      return tmdbCard(kind, id);
    }
    if (result.source === "imdb") return imdbCard(result);
    return Promise.resolve(null);
  }

  function safe(card) {
    if (!card || !card.title) return null;
    return {
      ...card,
      posterUrl: isAllowedMediaImageUrl(card.posterUrl) ? card.posterUrl : null,
      posterFallbackUrl: isAllowedMediaImageUrl(card.posterFallbackUrl) ? card.posterFallbackUrl : null,
    };
  }

  return {
    // The likeliest card for a lot's name, or null. `kinds` is the auction's lookup modes: a kind
    // switched off is not searched at all.
    async guess(name, kinds = { games: true, films: true }) {
      const [g, f] = await Promise.all([kinds.games ? searchGames(name) : [], kinds.films ? registry.search("films", name) : { results: [] }]);
      const game = bestOf(name, g);
      const film = bestOf(name, f.results);
      let pick = null;
      if (game && (!film || game.score >= film.score)) pick = game.r;
      else if (film) pick = film.r;
      return safe(await cardFor(pick));
    },
    // Everything both searches found, for the "pick another" list: [{ ref, kind, title, year, previewUrl }].
    // An empty mode set searches both: the streamer opened the list by hand and wants a choice.
    async candidates(name, kinds = { games: true, films: true }) {
      const both = !kinds.games && !kinds.films;
      const [g, f] = await Promise.all([
        both || kinds.games ? searchGames(name) : [],
        both || kinds.films ? registry.search("films", name) : { results: [] },
      ]);
      return [
        ...(g || []).slice(0, 6).map((r) => ({ ref: r.ref, kind: "game", title: r.title, year: r.year, previewUrl: r.previewUrl })),
        ...(f.results || []).slice(0, 6).map((r) => ({ ref: r.ref, kind: r.mediaType === "series" ? "series" : "film", title: r.title, year: r.year, previewUrl: r.previewUrl })),
      ];
    },
    // The card for one ref the streamer picked from the candidates.
    async byRef(ref) {
      const s = String(ref || "");
      let m;
      if (igdb && (m = s.match(/^igdb:(\d{1,9})$/))) return safe(await igdbCard(m[1]));
      if ((m = s.match(/^steam:(\d{1,9})$/))) return safe(await gameCard(m[1]));
      if (tmdbToken && (m = s.match(/^tmdb:(movie|tv):(\d{1,10})$/))) return safe(await tmdbCard(m[1], m[2]));
      if ((m = s.match(/^imdb:(tt\d{7,10})$/))) {
        const found = await registry.search("films", m[1]);
        const hit = (found.results || []).find((r) => r.ref === s);
        return hit ? safe(await imdbCard(hit)) : null;
      }
      return null;
    },
  };
}

module.exports = { createLotLookup, matchScore };
