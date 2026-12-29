// The price history in the database: a JSON file in a private Vercel Blob store, format in
// public/history.js. Shared by the functions in this folder (the underscore keeps Vercel from
// turning this file into an endpoint).

const UPSTREAM = "https://l2legacy-tools.pages.dev/market.json";
const HISTORY_FILE = "price-history.json";

/** The stored history as { log, etag }, null when nothing is stored yet. Throws when the database is not available. */
async function readHistory() {
  if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.BLOB_STORE_ID) throw new Error("no database connected");
  const { get } = require("@vercel/blob");
  const stored = await get(HISTORY_FILE, { access: "private", useCache: false });
  return stored ? { log: JSON.parse(await new Response(stored.stream).text()), etag: stored.blob.etag } : null;
}

/** Saves the history; `etag` is the version it was read as (undefined for a new file). Throws when someone wrote in between. */
async function writeHistory(log, etag) {
  const { put } = require("@vercel/blob");
  await put(HISTORY_FILE, JSON.stringify(log), {
    access: "private", contentType: "application/json", cacheControlMaxAge: 60,
    ...(etag ? { allowOverwrite: true, ifMatch: etag } : {}),
  });
}

module.exports = { UPSTREAM, readHistory, writeHistory };
