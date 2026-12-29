// Vercel serverless function: GET /api/prices
//
// Caching proxy for the l2legacy-tools market table. The upstream file is only downloaded again
// when it changed:
//   1. Vercel's CDN caches the response for CDN_MAX_AGE seconds (s-maxage), so most visits never
//      reach this function at all.
//   2. When the function runs, it asks upstream with If-None-Match (the ETag of the last download).
//      Unchanged data answers 304 Not Modified with no body and the copy kept in memory is reused.
//   3. Browsers revalidate with our own ETag and get a 304 when their copy is still current.
// If upstream is down, the last good copy is served (stale) instead of an error.
//
// Every new version of the table is also added to the price history in the database (a JSON file in
// a private Vercel Blob store, format in public/history.js). An hourly schedule in vercel.json calls
// this endpoint, so changes are recorded without visitors too. If the database is not available, the
// short history inside the upstream file is used instead and saving is tried again next time.

const { createHash } = require("crypto");
const History = require("../public/history.js");

const UPSTREAM ="https://l2legacy-tools.pages.dev/market.json";
const CDN_MAX_AGE = 600; // seconds the CDN serves the table without asking this function
const STALE_WHILE_REVALIDATE = 86400;
const HISTORY_FILE = "price-history.json";

let cache = null; // { upstreamEtag, etag, body, saved } — survives between calls on a warm instance

/**
 * Maps the upstream table to our own shape with readable keys and only what the calculator uses
 * (no source/author info, icons, slugs, base price, ROI or price history):
 *   { updated: "YYYY-MM-DD", history: { since, readings, saved }, items: [{ name, alias?, buy, sell, last, change, stats }] }
 * buy = MAX Buy, sell = MIN Sell, last = last deal, change = price change in %,
 * history = what the stats are based on; saved = whether it is in the database,
 * stats = how the item trades, from the price history (statsOf in public/history.js).
 */
function toApi(market, log, saved) {
  return {
    updated: market.src.updated,
    history: { since: log.readings[0] || null, readings: log.readings.length, saved },
    items: market.items.map((i) => {
      const item = {
        name: i.n,
        buy: i.b ?? null,
        sell: i.x ?? null,
        last: i.l ?? null,
        change: i.c != null ? Math.round(i.c * 10000) / 100 : null, // fraction -> %
        stats: History.statsOf(log, i.n),
      };
      if (i.a) item.alias = i.a;
      return item;
    }),
  };
}

/** Adds the table to the stored history (once per version) and returns the whole history. Throws when it cannot be saved. */
async function record(market) {
  if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.BLOB_STORE_ID) throw new Error("no database connected");
  const { get, put } = require("@vercel/blob");
  const prices = History.pricesOf(market);
  for (let attempt = 1; ; attempt++) {
    const stored = await get(HISTORY_FILE, { access: "private", useCache: false });
    const log = stored ? JSON.parse(await new Response(stored.stream).text()) : History.fromMarket(market);
    const prev = log.readings[log.readings.length - 1] || "";
    const posted = market.src.posted || market.src.updated;
    const same = History.sameAsLast(log, prices);
    // a new post with unchanged prices counts as a reading too, but not twice on one day
    let added = false;
    if (!same || posted.slice(0, 10) > prev.slice(0, 10)) {
      added = History.addReading(log, posted, prices)
        || (!same && History.addReading(log, new Date().toISOString(), prices)); // edited without a new date
    }
    if (stored && !added) return log;
    try {
      await put(HISTORY_FILE, JSON.stringify(log), {
        access: "private", contentType: "application/json", cacheControlMaxAge: 60,
        ...(stored ? { allowOverwrite: true, ifMatch: stored.blob.etag } : {}),
      });
      return log;
    } catch (e) {
      if (attempt >= 3) throw e; // another instance wrote first: read its version and try again
    }
  }
}

async function refresh() {
  const headers = cache?.saved && cache.upstreamEtag ? { "If-None-Match": cache.upstreamEtag } : {};
  const r = await fetch(UPSTREAM, { headers, signal: AbortSignal.timeout(8000) });
  if (r.status === 304 && cache) return cache;
  if (!r.ok) throw new Error(`upstream HTTP ${r.status}`);
  const market = await r.json();
  if (!market?.src || !Array.isArray(market.items)) throw new Error("unexpected upstream format");
  let log, saved = true;
  try {
    log = await record(market);
  } catch (e) {
    console.error("price history not saved", e);
    log = History.fromMarket(market);
    saved = false;
  }
  const body = JSON.stringify(toApi(market, log, saved));
  // ETag from the content itself, so any price change (even without a new "posted" date) is seen
  const etag = `"${createHash("sha1").update(body).digest("hex").slice(0, 20)}"`;
  cache = { upstreamEtag: r.headers.get("etag"), etag, body, saved };
  return cache;
}

module.exports = async function handler(req, res) {
  let data, stale = false;
  try {
    data = await refresh();
  } catch (e) {
    if (!cache) {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.end(JSON.stringify({ error: "market prices unavailable", detail: String(e.message || e) }));
    }
    data = cache;
    stale = true;
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("ETag", data.etag);
  res.setHeader(
    "Cache-Control",
    // a stale copy is cached only briefly so the next request retries upstream soon
    `public, max-age=0, must-revalidate, s-maxage=${stale ? 60 : CDN_MAX_AGE}, stale-while-revalidate=${STALE_WHILE_REVALIDATE}`,
  );
  if (stale) res.setHeader("X-Market-Stale", "1");
  if (req.headers["if-none-match"] === data.etag) {
    res.statusCode = 304;
    return res.end();
  }
  res.statusCode = 200;
  res.end(data.body);
};
