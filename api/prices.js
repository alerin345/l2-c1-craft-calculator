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

const { createHash } = require("crypto");

const UPSTREAM ="https://l2legacy-tools.pages.dev/market.json";
const CDN_MAX_AGE = 600; // seconds the CDN serves the table without asking this function
const STALE_WHILE_REVALIDATE = 86400;

let cache = null; // { upstreamEtag, etag, body } — survives between calls on a warm instance

/**
 * Maps the upstream table to our own shape with readable keys and only what the calculator uses
 * (no source/author info, icons, slugs, base price, ROI or price history):
 *   { updated: "YYYY-MM-DD", items: [{ name, alias?, buy, sell, last, change, moves }] }
 * buy = MAX Buy, sell = MIN Sell, last = last deal, change = price change in %,
 * moves = how lively the price is, see movesOf().
 */
/** [times the buy price changed, times the sell price changed, readings] over the price history. */
function movesOf(h) {
  if (!Array.isArray(h)) return null;
  const count = (k) => h.filter((x, i) => i && x[k] !== h[i - 1][k]).length;
  return [count(1), count(2), h.length];
}
function toApi(market) {
  return {
    updated: market.src.updated,
    items: market.items.map((i) => {
      const item = {
        name: i.n,
        buy: i.b ?? null,
        sell: i.x ?? null,
        last: i.l ?? null,
        change: i.c != null ? Math.round(i.c * 10000) / 100 : null, // fraction -> %
        moves: movesOf(i.h),
      };
      if (i.a) item.alias = i.a;
      return item;
    }),
  };
}

async function refresh() {
  const headers = cache?.upstreamEtag ? { "If-None-Match": cache.upstreamEtag } : {};
  const r = await fetch(UPSTREAM, { headers, signal: AbortSignal.timeout(8000) });
  if (r.status === 304 && cache) return cache;
  if (!r.ok) throw new Error(`upstream HTTP ${r.status}`);
  const market = await r.json();
  if (!market?.src || !Array.isArray(market.items)) throw new Error("unexpected upstream format");
  const body = JSON.stringify(toApi(market));
  // ETag from the content itself, so any price change (even without a new "posted" date) is seen
  const etag = `"${createHash("sha1").update(body).digest("hex").slice(0, 20)}"`;
  cache = { upstreamEtag: r.headers.get("etag"), etag, body };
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
