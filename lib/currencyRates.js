// Exchange rates for the auction: a donation in hryvnias and one in roubles must land on the same
// scale before they are compared on a wheel.
//
// Source: ExchangeRate-API's open endpoint (https://open.er-api.com/v6/latest/USD) - no key, one
// request a day is its stated pace, and it quotes RUB, UAH, KZT and BYN, which the European Central
// Bank's reference rates stopped (RUB) or never (UAH) carrying. One table against USD covers every
// pair: rate(a -> b) = rates[b] / rates[a]. The terms ask for a link back to the provider where the
// rates are used; the auction's settings page carries it.
//
// The table is asked for at most every REFRESH_MS, and the last good one is kept by the caller's
// `store` (db/auctionRepo.js) so a restart while the provider is away still converts. A pair the
// table does not know converts to null - the donation then waits for the streamer to type its sum,
// it is never counted 1:1.
const URL = "https://open.er-api.com/v6/latest/USD";
const REFRESH_MS = 12 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 10 * 1000;

function createCurrencyRates({ fetchImpl = fetch, store = null, now = () => Date.now(), log = console } = {}) {
  let table = null; // { rates: { CODE: perUsd }, fetchedAt, updatedAt }
  let loading = null;
  let failedAt = 0;
  let loadedStored = false;

  async function fetchTable() {
    const res = await fetchImpl(URL, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (!body || body.result !== "success" || !body.rates || typeof body.rates !== "object") throw new Error("unexpected answer");
    const rates = {};
    for (const [code, value] of Object.entries(body.rates)) {
      if (/^[A-Z]{3}$/.test(code) && Number.isFinite(value) && value > 0) rates[code] = value;
    }
    if (!rates.USD) rates.USD = 1;
    return { rates, fetchedAt: now(), updatedAt: Number(body.time_last_update_unix) * 1000 || now() };
  }

  async function refresh() {
    if (!loadedStored && store) {
      loadedStored = true;
      try {
        const stored = await store.load();
        if (stored && stored.rates && (!table || stored.fetchedAt > table.fetchedAt)) table = stored;
      } catch (err) {
        log.error("[currencyRates] could not read the stored table:", err.message);
      }
    }
    const fresh = table && now() - table.fetchedAt < REFRESH_MS;
    if (fresh || now() - failedAt < RETRY_MS) return table;
    if (!loading) {
      loading = fetchTable()
        .then((t) => {
          table = t;
          if (store) store.save(t).catch((err) => log.error("[currencyRates] could not store the table:", err.message));
          return t;
        })
        .catch((err) => {
          failedAt = now();
          log.warn(`[currencyRates] ${URL} failed: ${err.message}`);
          return table;
        })
        .finally(() => {
          loading = null;
        });
    }
    return loading;
  }

  // value in `from` -> value in `to`, rounded to kopecks; null when either currency is unknown.
  async function convert(value, from, to) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    if (!from || !to || from === to) return Math.round(n * 100) / 100;
    const t = await refresh();
    const a = t && t.rates[from];
    const b = t && t.rates[to];
    if (!a || !b) return null;
    return Math.round(((n * b) / a) * 100) / 100;
  }

  function info() {
    return table ? { updatedAt: table.updatedAt, fetchedAt: table.fetchedAt } : null;
  }

  return { convert, refresh, info };
}

module.exports = { createCurrencyRates, REFRESH_MS };
