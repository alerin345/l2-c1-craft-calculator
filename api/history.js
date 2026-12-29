// Vercel serverless function: GET /api/history
//
// Every recorded price of every item, for the charts: { saved, readings, items }, where readings and
// items are the log described in public/history.js. It only reads the database; api/prices.js fills it.
// Without the database the short history inside the upstream table is returned (saved: false).

const History = require("../public/history.js");
const PAST = require("./_past-prices.json");
const { UPSTREAM, readHistory } = require("./_store.js");

async function load() {
  try {
    const stored = await readHistory();
    if (stored) return { saved: true, ...stored.log };
  } catch (e) {
    console.error("price history not read", e);
  }
  const r = await fetch(UPSTREAM, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`upstream HTTP ${r.status}`);
  return { saved: false, ...History.withPast(History.fromMarket(await r.json()), PAST) };
}

module.exports = async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  try {
    const data = await load();
    // the CDN answers most visits; the short copy is kept only briefly so the database is tried again soon
    res.setHeader("Cache-Control", data.saved
      ? "public, max-age=300, s-maxage=600, stale-while-revalidate=86400"
      : "public, max-age=0, s-maxage=60");
    res.statusCode = 200;
    res.end(JSON.stringify(data));
  } catch (e) {
    res.setHeader("Cache-Control", "no-store");
    res.statusCode = 502;
    res.end(JSON.stringify({ error: "price history unavailable", detail: String(e.message || e) }));
  }
};
