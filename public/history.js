// Price history of the market table and what it says about trading an item. Shared by the
// serverless function (which keeps the history in the database) and the page (fallback without it).
//
// log = {
//   readings: ["2026-12-28T15:49Z", ...],              every time the table was read with new content
//   items: { "<name>": [[reading, buy, sell], ...] },  a row only when the price changed
// }
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PriceHistory = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const DAY = 86400000;
  const STATS_DAYS = 30;   // window for how often an item trades
  const TYPICAL_DAYS = 14; // window for the usual price and the trend

  const empty = () => ({ readings: [], items: {} });
  const last = (a) => a[a.length - 1];

  /** Adds one reading, prices = [[name, buy, sell], ...]. Returns whether the log changed. */
  function addReading(log, time, prices) {
    const prev = last(log.readings);
    if (prev && Date.parse(time) <= Date.parse(prev)) return false;
    log.readings.push(time);
    for (const [name, buy, sell] of prices) {
      const rows = (log.items[name] = log.items[name] || []);
      const p = last(rows);
      if (!p || p[1] !== buy || p[2] !== sell) rows.push([time, buy, sell]);
    }
    return true;
  }

  /** Whether `prices` are the ones the log already ends with. */
  function sameAsLast(log, prices) {
    return prices.every(([name, buy, sell]) => {
      const p = last(log.items[name] || []);
      return p && p[1] === buy && p[2] === sell;
    });
  }

  const pricesOf = (market) => market.items.map((i) => [i.n, i.b ?? null, i.x ?? null]);

  /** History the table itself carries (a price every second day), used to start the log. */
  function fromMarket(market) {
    const log = empty();
    const times = [...new Set(market.items.flatMap((i) => (i.h || []).map((h) => h[0])))].sort();
    for (const t of times) {
      addReading(log, t, market.items.flatMap((i) => {
        const h = (i.h || []).find((x) => x[0] === t);
        return h ? [[i.n, h[1] ?? null, h[2] ?? null]] : [];
      }));
    }
    return log;
  }

  /**
   * The log with older readings put in where they are missing: past = { "<day>": { "<name>": [buy, sell] } }.
   * Days the log already has stay as they are. Returns the same log when there was nothing to add.
   */
  function withPast(log, past) {
    const have = new Set(log.readings.map((t) => t.slice(0, 10)));
    const add = Object.keys(past).filter((day) => !have.has(day));
    if (!add.length) return log;
    const known = {}; // reading -> [[name, buy, sell], ...]
    for (const name of Object.keys(log.items)) {
      for (const p of seriesOf(log, name)) (known[p.t] = known[p.t] || []).push([name, p.buy, p.sell]);
    }
    for (const day of add) known[day] = Object.entries(past[day]).map(([name, [buy, sell]]) => [name, buy, sell]);
    const out = empty();
    for (const t of [...log.readings, ...add].sort((a, b) => Date.parse(a) - Date.parse(b))) addReading(out, t, known[t] || []);
    return out;
  }

  /** Median of [value, weight] pairs. */
  function weightedMedian(pairs) {
    const list = pairs.filter(([v]) => v != null).sort((a, b) => a[0] - b[0]);
    let half = list.reduce((s, p) => s + p[1], 0) / 2;
    for (const [v, w] of list) if ((half -= w) <= 0) return v;
    return null;
  }

  /**
   * What the log says about one item; the table has no volumes, so trades are read from price moves:
   *   readings  readings in the last 30 days the item was in
   *   sold      readings where the lowest offer went up: the cheaper ones are gone, most likely bought
   *   wanted    readings where the highest buy order went up: buyers outbid each other
   *   typSell   usual lowest offer of the last 14 days
   *   trend     that offer in the newer half of those readings against the older half, in %
   */
  function statsOf(log, name) {
    const rows = log.items[name];
    if (!rows || !rows.length) return null;
    const ms = (t) => Date.parse(t), end = ms(last(log.readings));
    const readings = log.readings.filter((t) => ms(t) >= ms(rows[0][0]) && ms(t) >= end - STATS_DAYS * DAY);
    let sold = 0, wanted = 0;
    let b = null, s = null; // last known prices: some old readings have only the offers
    for (const [t, buy, sell] of rows) {
      if (ms(t) >= end - STATS_DAYS * DAY) {
        if (s != null && sell > s) sold++;
        if (b != null && buy > b) wanted++;
      }
      b = buy ?? b; s = sell ?? s;
    }
    // offer at every recent reading, weighted by how long it stood; capped, as longer gaps are simply not known
    const recent = readings.filter((t) => ms(t) >= end - TYPICAL_DAYS * DAY).map((t, i, all) => {
      const row = last(rows.filter((r) => ms(r[0]) <= ms(t)));
      const stood = i + 1 < all.length ? ms(all[i + 1]) - ms(t) : DAY;
      return [row[2], Math.min(stood, 2 * DAY)];
    });
    const half = Math.floor(recent.length / 2);
    const before = recent.length >= 4 ? weightedMedian(recent.slice(0, half)) : null;
    const after = weightedMedian(recent.slice(half));
    return {
      readings: readings.length, sold, wanted, typSell: weightedMedian(recent),
      trend: before && after ? Math.round((after / before - 1) * 1000) / 10 : null,
    };
  }

  /** Prices of one item at every reading since it was first seen: [{ t, ms, buy, sell }, ...], oldest first. */
  function seriesOf(log, name) {
    const rows = log.items[name] || [], out = [];
    let i = -1;
    for (const t of log.readings) {
      const ms = Date.parse(t);
      while (i + 1 < rows.length && Date.parse(rows[i + 1][0]) <= ms) i++;
      if (i >= 0) out.push({ t, ms, buy: rows[i][1], sell: rows[i][2] });
    }
    return out;
  }

  return { empty, addReading, sameAsLast, pricesOf, fromMarket, withPast, statsOf, seriesOf };
});
