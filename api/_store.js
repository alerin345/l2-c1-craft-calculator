// The price history in the database: a JSON file in a private Vercel Blob store, format in
// public/history.js. Shared by the functions in this folder (the underscore keeps Vercel from
// turning this file into an endpoint).

const UPSTREAM = "https://l2legacy-tools.pages.dev/market.json";
const HISTORY_FILE = "price-history.json";

/** The stored history as { log, etag }, null when nothing is stored yet. Throws when the database is not available. */
async function readHistory() {
  if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.BLOB_STORE_ID) throw new Error("no database connected");
  const { head, get, BlobNotFoundError } = require("@vercel/blob");
  // The version for a conditional write must come from head(): the ETag of get() describes the
  // download and does not match. It is read first, so a write in between is noticed when saving.
  let etag;
  try {
    ({ etag } = await head(HISTORY_FILE));
  } catch (e) {
    if (e instanceof BlobNotFoundError) return null;
    throw e;
  }
  const stored = await get(HISTORY_FILE, { access: "private", useCache: false });
  if (!stored) throw new Error("the stored history could not be read");
  return { log: JSON.parse(await new Response(stored.stream).text()), etag };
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
