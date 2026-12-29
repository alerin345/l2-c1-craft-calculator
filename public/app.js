/* L2 C1 Craft Calculator — static, no build step. */
(() => {
  "use strict";

  const COLS = ["buy", "sell"]; // buy = skup (MAX Buy), sell = kupno (MIN Sell)
  const COL_LABEL = { buy: "Skup", sell: "Kupno" };
  const LS_PRICES = "l2c1craft.prices.v1";
  const LS_MODES = "l2c1craft.modes.v1";
  const LS_OPTS = "l2c1craft.opts.v1";
  const LS_CATALOG = "l2c1craft.catalog.v2";
  const LS_CRY = "l2c1craft.crystals.v1";
  const LS_PLAN = "l2c1craft.cryplan.v1";
  const LS_SETS = "l2c1craft.sets.v1";
  const LS_MARKET ="l2c1craft.market.v1"; // last market table, offline fallback: {prices}
  const MARKET_API = "/api/prices"; // caching proxy (api/prices.js on Vercel)
  const MARKET_URL = "https://l2legacy-tools.pages.dev/market.json"; // direct, when the API is missing

  const state = {
    items: {},            // id -> {id,name,icon,price,grade,kind,cat,sub,stats}
    recipes: [],
    recipeById: new Map(),
    byProduct: new Map(), // productId -> [recipe]
    usedIn: new Map(),    // itemId -> Set(productId)
    market: {},           // id -> {name,buy,sell,last,change,alias,stats: see history.js}
    marketIds: new Map(), // name in the market table -> id
    overrides: load(LS_PRICES, {}), // id -> {buy?, sell?, shop?: bool}
    modes: load(LS_MODES, {}),      // id -> "buy" | "craft"
    opts: Object.assign({ count: 1, strategy: "auto", recipeCost: false, useShop: true }, load(LS_OPTS, {})),
    view: "start",
    way: null,            // way picked on the item / set page (null = cheapest)
    folds: new Set(),     // open collapsible panels
    shopTowns: {},        // id -> [town] where an NPC shop sells it (duals.json)
    selected: null,       // recipe id
    collapsed: new Set(),
    knownSets: [],        // data/sets.json: armor sets with a bonus {pieces, optional, bonus, shield}
  };
  const catalog = Object.assign(
    { cat: "", grade: "", armor: "", sub: "", src: "", sort: "grade", sortDual: "cry", q: "", onlyMarket: false, onlyComplete: false },
    load(LS_CATALOG, {}),
  );

  // ---------- utils ----------
  function load(key, def) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v ?? def; } catch { return def; }
  }
  function save(key, v) {
    try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* ignore */ }
    if (key === LS_PRICES) syncPricesUrl();
  }

  // ---------- prices in the URL (?ceny=...) ----------
  // Your own prices also go into the address, so a link shows someone else the same calculation:
  // ?ceny=2944:1500,2938:1200/1350 — "id:price" (both columns) or "id:skup/kupno" (one side may be
  // empty). Links without it work as before; opening one with it adds those prices to yours.
  const URL_PRICES = "ceny";
  function encodePrices(overrides) {
    const parts = [];
    for (const [id, o] of Object.entries(overrides)) {
      if (!/^\d+$/.test(id)) continue;
      const b = typeof o.buy === "number" ? o.buy : null, sl = typeof o.sell === "number" ? o.sell : null;
      if (b == null && sl == null) continue;
      parts.push(b === sl ? `${id}:${b}` : `${id}:${b ?? ""}/${sl ?? ""}`);
    }
    return parts.join(",");
  }
  function decodePrices(str) {
    const out = {};
    for (const part of (str || "").split(",")) {
      const m = /^(\d+):(\d*)(?:\/(\d*))?$/.exec(part.trim());
      if (!m) continue;
      const [, id, a, b] = m;
      const o = {};
      if (b === undefined) { if (a !== "") o.buy = o.sell = Number(a); }
      else { if (a !== "") o.buy = Number(a); if (b !== "") o.sell = Number(b); }
      if (Object.keys(o).length) out[id] = o;
    }
    return out;
  }
  function syncPricesUrl() {
    const params = new URLSearchParams(location.search);
    const enc = encodePrices(state.overrides);
    if (enc) params.set(URL_PRICES, enc); else params.delete(URL_PRICES);
    const qs = params.toString().replace(/%3A/gi, ":").replace(/%2C/gi, ",").replace(/%2F/gi, "/");
    const url = location.pathname + (qs ? "?" + qs : "") + location.hash;
    if (url !== location.pathname + location.search + location.hash) history.replaceState(null, "", url);
  }
  /** Prices from a shared link join the browser's own (the link wins); returns how many were taken. */
  function applyUrlPrices() {
    const got = decodePrices(new URLSearchParams(location.search).get(URL_PRICES));
    let n = 0;
    for (const [id, o] of Object.entries(got)) {
      const cur = state.overrides[id] || {};
      if (cur.buy === o.buy && cur.sell === o.sell) continue;
      state.overrides[id] = Object.assign({}, cur, o);
      n++;
    }
    return n;
  }
  async function copyLink() {
    syncPricesUrl();
    try { await navigator.clipboard.writeText(location.href); toast("Skopiowano link z Twoimi cenami"); }
    catch { prompt("Skopiuj link:", location.href); }
  }
  async function copyList() {
    try { await navigator.clipboard.writeText(shoppingText); toast("Skopiowano listę zakupów"); }
    catch { prompt("Skopiuj listę:", shoppingText); }
  }
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  function fmt(n, digits = 0) {
    if (n == null || !isFinite(n)) return "—";
    const r = digits ? Math.round(n * 10 ** digits) / 10 ** digits : Math.round(n);
    return r.toLocaleString("pl-PL", { maximumFractionDigits: digits });
  }
  const fmtQty = (q) => (Number.isInteger(q) ? fmt(q) : fmt(q, 2));
  const fmtSigned = (n) => (n == null || !isFinite(n) ? "—" : (n > 0 ? "+" : "") + fmt(n));
  /** Price-source icon: shop (NPC), buy (skup), sell (kupno), ok (check mark). */
  const ico = (k) => `<svg class="i" aria-hidden="true"><use href="#i-${k}"/></svg>`;
  const SRC_NAME = { shop: "NPC", buy: "Skup", sell: "Kupno" };
  /** Key of the cheapest entry in [[key, value], ...] ignoring nulls; null when none. */
  function cheapest(pairs) {
    let best = null;
    for (const [k, v] of pairs) if (v != null && isFinite(v) && (best == null || v < best[1])) best = [k, v];
    return best && best[0];
  }
  /** A price value; `best` highlights it in the colour of its source (shop/buy/sell). */
  const priceTag = (kind, v, best, extra = "", digits = 0, check = true) =>
    `<span class="p ${best ? "best " + kind : ""}">${best && check ? ico("ok") : ""}${fmt(v, digits)}${extra}</span>`;
  const iconHtml = (it, cls = "") =>
    it && it.icon ? `<img class="icon ${cls}" src="icons/${esc(it.icon)}.png" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`
      : `<span class="icon ${cls}"></span>`;
  const gradeHtml = (g) => (g && g !== "none" ? `<span class="grade ${esc(g)}">${esc(g.toUpperCase())}</span>` : "");
  const isRecipeItem = (id) => {
    const it = state.items[id];
    return it && (it.kind === "recipe" || /^Recipe:/i.test(it.name));
  };
  const itemName = (id) => state.items[id]?.name || id;
  let toastTimer;
  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 1800);
  }

  // ---------- labels ----------
  const CAT_LABEL = {
    weapon: "Broń", dual: "Duale", armor: "Zbroja", jewelry: "Biżuteria", arrow: "Strzały",
    shots: "Shoty", material: "Materiały", other: "Inne",
  };
  const SUB_LABEL = {
    "sword-1h": "Miecz 1H", "sword-2h": "Miecz 2H", "blunt-1h": "Obuch 1H", "blunt-2h": "Obuch 2H",
    dagger: "Sztylet", bow: "Łuk", pole: "Drzewcowa", dualfist: "Pięści", etc: "Magiczna", dual: "Dual",
    "chest-heavy": "Góra heavy", "legs-heavy": "Dół heavy", "onepiece-heavy": "Full heavy",
    "chest-light": "Góra light", "legs-light": "Dół light", "onepiece-light": "Full light",
    "chest-magic": "Góra robe", "legs-magic": "Dół robe", "onepiece-magic": "Full robe",
    helmet: "Hełm", gloves: "Rękawice", boots: "Buty", shield: "Tarcza",
    necklace: "Naszyjnik", earring: "Kolczyk", ring: "Pierścień",
    arrow: "Strzały", soulshot: "Soulshot", spiritshot: "Spiritshot", material: "Materiał",
    etcitem: "Inne", questitem: "Quest item",
  };
  // when an armor type is chosen, show the slot only ("Góra" instead of "Góra heavy")
  const SLOT_LABEL = { chest: "Góra", legs: "Dół", onepiece: "Full" };
  const SUB_ORDER = Object.keys(SUB_LABEL);
  const GRADES = ["none", "d", "c", "b", "a", "s"];
  const GRADE_LABEL = { none: "NG", d: "D", c: "C", b: "B", a: "A", s: "S" };
  const ARMOR_TYPES = { heavy: "Heavy", light: "Light", magic: "Robe" };
  const armorTypeOf = (sub) => (sub && /-(heavy|light|magic)$/.exec(sub)?.[1]) || "";
  const typeLabel = (it) => (it?.sub ? SUB_LABEL[it.sub] || it.sub : CAT_LABEL[it?.cat] || CAT_LABEL[it?.group] || "");
  function subLabel(sub) {
    if (catalog.armor && armorTypeOf(sub)) return SLOT_LABEL[sub.split("-")[0]] || SUB_LABEL[sub];
    return SUB_LABEL[sub] || sub;
  }
  function statsHtml(it) {
    const s = it?.stats;
    if (!s) return "";
    const parts = [];
    if (s.patk) parts.push(`P.Atk <b>${s.patk}</b>`);
    if (s.matk && it.cat === "weapon") parts.push(`M.Atk <b>${s.matk}</b>`);
    if (s.pdef) parts.push(`P.Def <b>${s.pdef}</b>`);
    if (s.mdef) parts.push(`M.Def <b>${s.mdef}</b>`);
    return parts.join(" · ");
  }

  // ---------- prices ----------
  const ADENA_ID = "57"; // Blacksmith fee in dual exchanges, always worth 1
  /** Item's default (base) price; selling to NPC gives half of it. */
  const basePrice = (id) => state.items[id]?.price || null;
  /** Town shops selling the item: [{town, rate}] sorted cheapest first; such items default to "in shop". */
  const shopTowns = (id) => state.shopTowns[id] || null;
  /**
   * Price in a town shop: base price plus the shop's markup in that town (`t.rate` in %, lineage2wiki
   * city_rate: Giran 10, Oren 15, Dion 20…); castle tax is 0% and not included. A Luxury Shop entry (`t.lux`) is paid in
   * crystals instead, valued at the standard NPC crystal price (see crystalStd).
   */
  const townPrice = (id, t) => (t?.lux ? luxuryPrice(t.lux) : Math.round(basePrice(id) * (1 + (t?.rate || 0) / 100)));
  /** "narzut 10%" for a town shop */
  const rateText = (t) => `narzut ${t.rate || 0}%`;
  /** Town used for the item's shop price: the user's pick, otherwise the cheapest one. */
  function chosenTown(id) {
    let towns = shopTowns(id);
    if (!towns) return null;
    const pick = state.overrides[id]?.town;
    const p = (t) => townPrice(id, t) ?? Infinity;
    return towns.find((t) => t.town === pick) || towns.reduce((a, b) => (p(b) < p(a) ? b : a));
  }
  function shopPrice(id) {
    const t = chosenTown(id);
    if (t) return townPrice(id, t);
    return shopTowns(id) ? null : basePrice(id);
  }
  const townLabel = (t) => (t.lux ? `${t.town}: ${luxText(t.lux)}` : t.town);
  const townsTitle = (id) => shopTowns(id).map((t) => `${townLabel(t)}: ${fmt(townPrice(id, t))}${t.lux ? "" : ` (${rateText(t)})`}`).join("\n");

  // ---------- Luxury Shop (items traded for crystals) ----------
  const cryUnitCache = new Map();
  /** "95× C + 475× D" */
  const luxText = (cost) => cost.map((c) => (c.id === ADENA_ID ? `${fmt(c.qty)} adena`
    : `${fmt(c.qty)}× ${(Object.keys(CRYSTAL_ID).find((g) => CRYSTAL_ID[g] === c.id) || "?").toUpperCase()}`)).join(" + ");
  /** Cheapest price of an item in a regular town NPC shop (not the Luxury Shop), else null. */
  function npcOnlyPrice(id) {
    const towns = (shopTowns(id) || []).filter((t) => !t.lux);
    return towns.length && basePrice(id) ? Math.min(...towns.map((t) => townPrice(id, t))) : null;
  }
  /**
   * Standard price of one crystal `cid`: the cheapest way to get it by crystallizing something bought
   * only from town NPCs — an NPC shop item, or a Blacksmith dual made of NPC swords + adena (for C
   * that is Crimson Sword*Crimson Sword: (2 × 1 063 700 + 34 800) / 784 ≈ 2758 per crystal).
   * The market price is not used: the crystal is often missing from the market table or listed at
   * odd prices. Neither are crafts or user overrides, so the value is stable.
   * Returns {unit, it} (the source item) or null.
   */
  function crystalStd(cid) {
    if (cryUnitCache.has(cid)) return cryUnitCache.get(cid);
    let best = null;
    for (const it of Object.values(state.items)) {
      const cry = crystalsOf(it);
      if (!cry || cry.id !== cid) continue;
      let cost = npcOnlyPrice(it.id);
      for (const r of state.byProduct.get(it.id) || []) {
        if (r.kind !== "dual") continue;
        let sum = 0;
        for (const ing of r.ingredients) {
          const u = ing.id === ADENA_ID ? 1 : npcOnlyPrice(ing.id);
          if (u == null) { sum = null; break; }
          sum += u * ing.qty;
        }
        if (sum != null && (cost == null || sum < cost)) cost = sum;
      }
      if (cost == null) continue;
      const unit = cost / cry.qty;
      if (!best || unit < best.unit) best = { unit, it };
    }
    cryUnitCache.set(cid, best);
    return best;
  }
  const crystalUnit = (cid) => crystalStd(cid)?.unit ?? null;
  /** "C 2757,9 (Crimson Sword*Crimson Sword) · D 605 (Leather Boots)" for a Luxury Shop price. */
  const luxCryText = (cost) => cost.filter((c) => c.id !== ADENA_ID).map((c) => {
    const s = crystalStd(c.id), g = (Object.keys(CRYSTAL_ID).find((k) => CRYSTAL_ID[k] === c.id) || "?").toUpperCase();
    return s ? `${g} ${fmt(s.unit, 1)} (${s.it.name})` : `${g} —`;
  }).join(" · ");
  /** Adena worth of a Luxury Shop price [{id, qty}], or null when a crystal has no price. */
  function luxuryPrice(cost) {
    let sum = 0;
    for (const c of cost) {
      const u = c.id === ADENA_ID ? 1 : crystalUnit(c.id);
      if (u == null) return null;
      sum += u * c.qty;
    }
    return Math.round(sum);
  }
  const inShop = (id) => {
    const o = state.overrides[id];
    return o && "shop" in o ? !!o.shop : !!shopTowns(id);
  };
  function marketPrice(id, col) {
    const o = state.overrides[id];
    if (o && Object.prototype.hasOwnProperty.call(o, col)) return o[col];
    const m = state.market[id];
    return m && m[col] != null ? m[col] : null;
  }
  /** Price used for calculation in a column: {value, source: market|fallback|shop|null} */
  function priceFor(id, col) {
    if (id === ADENA_ID) return { value: 1, source: "market" };
    const other = col === "buy" ? "sell" : "buy";
    let value = marketPrice(id, col), source = value != null ? "market" : null;
    if (value == null) {
      const o = marketPrice(id, other);
      if (o != null) { value = o; source = "fallback"; }
    }
    if (state.opts.useShop && inShop(id)) {
      const s = shopPrice(id);
      if (s != null && (value == null || s < value)) { value = s; source = "shop"; }
    }
    return { value, source };
  }
  function setPrice(id, col, raw) {
    const o = Object.assign({}, state.overrides[id]);
    const m = state.market[id];
    const v = raw === "" || raw == null ? null : Math.max(0, Math.round(Number(raw)));
    const base = m && m[col] != null ? m[col] : null;
    if (v === base) delete o[col]; else o[col] = v;
    if (Object.keys(o).length) state.overrides[id] = o; else delete state.overrides[id];
    save(LS_PRICES, state.overrides);
  }
  function setBoth(id, raw) {
    setPrice(id, "buy", raw);
    setPrice(id, "sell", raw);
  }
  /**
   * Attributes making a shown market price editable on click (see the "data-edit" click handler).
   * A price saved for both columns at once (or shown from the other column) is changed in both.
   */
  function editAttrs(id, col) {
    const o = state.overrides[id];
    const own = o && Object.prototype.hasOwnProperty.call(o, col);
    const both = marketPrice(id, col) == null || (own && o.buy === o.sell && "buy" in o && "sell" in o);
    return `data-edit="${esc(id)}" data-col="${col}" data-both-edit="${both ? 1 : 0}" title="${own ? "Twoja cena · " : ""}kliknij, aby zmienić cenę"` +
      (own ? ' data-own="1"' : "");
  }
  function setTown(id, town) {
    const o = Object.assign({}, state.overrides[id]);
    if (town) o.town = town; else delete o.town;
    if (Object.keys(o).length) state.overrides[id] = o; else delete state.overrides[id];
    save(LS_PRICES, state.overrides);
  }
  function setShop(id, on) {
    const o = Object.assign({}, state.overrides[id]);
    if (on === !!shopTowns(id)) delete o.shop; else o.shop = on;
    if (Object.keys(o).length) state.overrides[id] = o; else delete state.overrides[id];
    save(LS_PRICES, state.overrides);
  }

  // ---------- crystallize ----------
  const CRYSTAL_ID = { d: "1458", c: "1459", b: "1460", a: "1461", s: "1462" };
  /** What crystallizing one `it` yields: {id, qty} or null. */
  function crystalsOf(it) {
    const id = it && it.crystals && CRYSTAL_ID[it.grade];
    return id ? { id, qty: it.crystals } : null;
  }

  // ---------- estimated prices ----------
  /** How market prices relate to base prices, per column: {mid, lo, hi} (median and quartiles). */
  let ratioCache = null;
  function marketRatios() {
    if (ratioCache) return ratioCache;
    ratioCache = {};
    for (const col of COLS) {
      const r = Object.values(state.items)
        .filter((it) => (it.kind === "material" || it.kind === "part") && it.price && marketPrice(it.id, col) > 0)
        .map((it) => marketPrice(it.id, col) / it.price).sort((a, b) => a - b);
      const q = (p) => {
        const k = (r.length - 1) * p, f = Math.floor(k);
        return r[f] + (r[Math.min(f + 1, r.length - 1)] - r[f]) * (k - f);
      };
      ratioCache[col] = r.length >= 5 ? { mid: q(0.5), lo: q(0.25), hi: q(0.75) } : { mid: 1, lo: 0.5, hi: 2 };
    }
    return ratioCache;
  }
  /**
   * Rough worth of an item nobody lists: {value, lo, hi, how} or null.
   * - parts and raw materials: base price x the median market/base ratio of the materials that are
   *   traded, never below what an NPC pays for the item (half of the base price);
   * - crystals: the standard NPC price (crystalStd), which itself never uses estimates.
   */
  function estimate(id, col) {
    if (Object.values(CRYSTAL_ID).includes(id)) {
      const c = crystalStd(id);
      return c && { value: c.unit, lo: c.unit, hi: c.unit, how: `${c.it.name} od NPC → crystallize` };
    }
    const it = state.items[id];
    if (!it?.price || (it.kind !== "part" && it.kind !== "material") || shopTowns(id)) return null;
    const r = marketRatios()[col], at = (k) => Math.max(1, Math.round(it.price * Math.max(0.5, k)));
    return { value: at(r.mid), lo: at(r.lo), hi: at(r.hi),
      how: `cena bazowa ${fmt(it.price)} × ${fmt(Math.max(0.5, r.mid), 2)} (mediana rynek/baza dla materiałów)` };
  }
  const estTitle = (e) => `Cena szacowana: ${e.how}${e.hi > e.lo ? `, realnie ok. ${fmt(e.lo)}–${fmt(e.hi)}` : ""}. Wpisz prawdziwą cenę, jeśli ją znasz.`;
  const estMark = '<span class="est" title="koszt zawiera ceny szacowane">≈</span>';

  // ---------- crafting math ----------
  function bestRecipe(id) {
    const list = state.byProduct.get(id);
    if (!list || !list.length) return null;
    return list.reduce((a, b) => (b.rate > a.rate ? b : a));
  }
  /** Quest item that can be neither crafted nor bought in a town NPC shop: it only comes from a quest. */
  const isQuestOnly = (id) => state.items[id]?.kind === "questitem" && !bestRecipe(id) && !shopTowns(id);
  const includeIngredient = (id) => !isQuestOnly(id) && (state.opts.recipeCost || !isRecipeItem(id));

  /**
   * A buy order (MAX Buy) below this share of the item's own craft cost is not a price anyone sells at,
   * e.g. Varnish of Purity: orders at 4 100 (what an NPC pays), while its materials cost about 22 000.
   */
  const LOW_BUY = 0.75;
  /** Price to use instead of such a buy order: the market offer or the NPC shop, whichever is cheaper. */
  function withoutLowBuy(id) {
    const sell = marketPrice(id, "sell");
    const shop = state.opts.useShop && inShop(id) ? shopPrice(id) : null;
    if (shop != null && (sell == null || shop < sell)) return { value: shop, source: "shop" };
    return { value: sell, source: sell != null ? "fallback" : null };
  }

  /**
   * Unit cost of obtaining one `id` in column `col`; memoised per render.
   * `low` is a rejected buy order (see LOW_BUY); your own price is never rejected.
   * `missing` / `est` count the ingredients without any price / with an estimated one.
   */
  function evalItem(id, col, memo, stack = new Set()) {
    const key = col + ":" + id;
    if (memo.has(key)) return memo.get(key);
    let p = priceFor(id, col), low = null;
    const rec = stack.has(id) ? null : bestRecipe(id);
    let craftUnit = null, craftMissing = 0, craftEst = 0;
    if (rec) {
      stack.add(id);
      let sum = 0;
      for (const ing of rec.ingredients) {
        if (!includeIngredient(ing.id)) continue;
        const r = evalItem(ing.id, col, memo, stack);
        sum += r.unit * ing.qty;
        craftMissing += r.missing;
        craftEst += r.est;
      }
      stack.delete(id);
      craftUnit = sum / rec.productQty / (rec.rate / 100);
    }
    if (col === "buy" && p.source === "market" && craftUnit != null && !craftMissing && !craftEst
      && p.value < craftUnit * LOW_BUY && !("buy" in (state.overrides[id] || {}))) {
      low = p.value;
      p = withoutLowBuy(id);
    }
    // items sold in a town NPC shop always take the cheaper of shop/craft unless forced per item
    const mode = state.modes[id] || (shopTowns(id) && inShop(id) ? "auto" : state.opts.strategy);
    let decision;
    if (p.value == null && !rec) decision = "missing";
    else if (!rec) decision = "buy";
    else if (p.value == null) decision = "craft";
    else if (mode === "buy") decision = "buy";
    else if (mode === "craft") decision = "craft";
    // a known price is never swapped for a craft cost built on missing or estimated prices
    else decision = craftUnit < p.value && !craftMissing && !craftEst ? "craft" : "buy";
    if (decision === "missing") {
      const e = estimate(id, col);
      if (e) {
        const res = { unit: e.value, decision: "buy", missing: 0, est: 1, recipe: null, price: { value: e.value, source: "est", est: e }, craftUnit };
        memo.set(key, res);
        return res;
      }
    }

    const res = decision === "craft"
      ? { unit: craftUnit, decision, missing: craftMissing, est: craftEst, recipe: rec, price: p, craftUnit, low }
      : { unit: p.value ?? 0, decision, missing: decision === "missing" ? 1 : 0, est: 0, recipe: rec, price: p, craftUnit, low };
    memo.set(key, res);
    return res;
  }

  /** Cost of one finished product (incl. success rate) from a recipe. */
  function craftCost(recipe, col, memo) {
    let sum = 0, missing = 0, est = 0;
    for (const ing of recipe.ingredients) {
      if (!includeIngredient(ing.id)) continue;
      const r = evalItem(ing.id, col, memo);
      sum += r.unit * ing.qty;
      missing += r.missing;
      est += r.est;
    }
    return { batch: sum, unit: sum / recipe.productQty / (recipe.rate / 100), missing, est };
  }

  /** Collect ids with no price (or, with `est`, an estimated one) that the cost of `recipe` depends on. */
  function collectMissing(recipe, col, memo, out = new Set(), seen = new Set(), est = false) {
    for (const ing of recipe.ingredients) {
      if (!includeIngredient(ing.id)) continue;
      const r = memo.get(col + ":" + ing.id) || evalItem(ing.id, col, memo);
      if (est ? r.price.source === "est" : r.decision === "missing") out.add(ing.id);
      else if (r.decision === "craft" && !seen.has(ing.id)) {
        seen.add(ing.id);
        collectMissing(r.recipe, col, memo, out, seen, est);
      }
    }
    return out;
  }

  const collectEstimated = (recipe, col, memo, out) => collectMissing(recipe, col, memo, out, new Set(), true);

  // ---------- routing ----------
  let toTop = false; // set when a click or the search opens a page; Back and Forward keep their place
  /** Open a page at its top. Also when it is already open: the hash then stays and fires no event. */
  function go(hash) {
    toTop = true;
    if (location.hash === hash) route();
    else location.hash = hash;
  }
  function route() {
    const h = location.hash;
    const m = h.match(/r=(\d+)/);
    if (m && state.recipeById.has(Number(m[1]))) {
      if (Number(m[1]) !== state.selected) { state.selected = Number(m[1]); state.collapsed.clear(); state.way = null; }
      show("item");
    } else if (h === "#ceny") show("prices");
    else if (h === "#handel") show("trade");
    else if (/^#historia(=|$)/.test(h)) {
      try { hist.item = decodeURIComponent(h.slice(10)) || null; } catch { hist.item = null; }
      show("history");
    }
    else if (h === "#krysztaly") show("crystals");
    else if (h === "#sety") show("sets");
    else if (/^#set=/.test(h)) {
      const id = decodeURIComponent(h.slice(5));
      if (id !== setPageId) { setPageId = id; state.way = null; }
      show("set");
    } else if (/^#k=[dcbas]$/.test(h)) { crystalPage.grade = h.slice(3); save(LS_PLAN, crystalPage); show("crystals"); }
    else if (h === "#itemy" || h === "#duale") {
      if (h === "#duale" && catalog.cat !== "dual") Object.assign(catalog, { cat: "dual", sub: "", armor: "" });
      show("catalog");
    } else show("start");
    if (toTop) window.scrollTo({ top: 0 });
    toTop = false;
  }
  const VIEWS = ["start", "catalog", "item", "crystals", "sets", "set", "trade", "history", "prices"];
  const VIEW_TITLE = { start: "", catalog: "Itemy", crystals: "Kryształy", sets: "Sety", trade: "Handel", history: "Historia cen", prices: "Ceny" };
  function updateTabs() {
    const tab = { item: "catalog", set: "sets" }[state.view] || state.view;
    document.querySelectorAll(".tab").forEach((b) => (b.dataset.tab === tab ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
    const t = state.view === "item" ? state.recipeById.get(state.selected)?.name && itemName(state.recipeById.get(state.selected).productId)
      : state.view === "set" ? armorSets().find((x) => x.id === setPageId)?.name
      : state.view === "history" && state.marketIds.has(hist.item) ? itemName(state.marketIds.get(hist.item)) + ", historia ceny" : VIEW_TITLE[state.view];
    document.title = (t ? t + " · " : "") + "L2 C1 Craft Calculator";
  }
  const RENDER = {
    start: () => renderStart(), catalog: () => renderCatalog(), item: () => renderDetail(), crystals: () => renderCrystals(),
    sets: () => renderSets(), set: () => renderSetPage(), trade: () => renderTrade(), history: () => renderHistory(), prices: () => renderPrices(),
  };
  function show(view) {
    state.view = view;
    for (const v of VIEWS) $("#view-" + v).classList.toggle("hidden", v !== view);
    // one search box: large on the start page, in the header everywhere else
    const slot = $(view === "start" ? "#search-hero" : "#search-top");
    if ($("#search-wrap").parentElement !== slot) slot.appendChild($("#search-wrap"));
    RENDER[view]();
    if (view === "item" || view === "set") window.scrollTo({ top: 0 });
    updateTabs();
  }
  const openRecipe = (id) => go("#r=" + id);
  function openProduct(pid) {
    const r = bestRecipe(String(pid));
    if (r) openRecipe(r.id);
  }
  const rerender = () => RENDER[state.view]();

  // ---------- global search ----------
  function searchRecipes(q) {
    const words = norm(q).split(" ").filter(Boolean);
    if (!words.length) return [];
    const out = [];
    // crystals (no recipe) open their own page with the cheapest crystallize sources and the planner
    for (const [g, cid] of Object.entries(CRYSTAL_ID)) {
      const it = state.items[cid];
      if (!it) continue;
      const hay = norm(`${it.name} ${state.market[cid]?.alias || ""} ${g}x krysztal krysztaly crystal crystals crystallize krystalizacja`);
      if (!words.every((w) => hay.includes(w))) continue;
      out.push({ pid: cid, it, crystal: g, score: -1, name: it.name });
    }
    // whole armor sets ("karmian", "set doom") open the set on the Sety page
    for (const set of armorSets()) {
      if (!setView.unavailable && !setAvailable(set)) continue;
      const hay = norm(`${set.name} ${SET_TYPE[set.type] || ""} set sety zestaw komplet ${set.pieces.map((p) => p.it.name).join(" ")}`);
      if (!words.every((w) => hay.includes(w))) continue;
      const n = norm(set.name);
      out.push({ set, it: set.pieces[0].it, score: n.startsWith(words.filter((w) => !/^(set|sety|zestaw|komplet)$/.test(w))[0] || "") ? 0.5 : 2.5,
        name: set.name });
    }
    for (const [pid, list] of state.byProduct) {
      const it = state.items[pid];
      const name = it?.name || list[0].name;
      const hay = norm(name + " " + (state.market[pid]?.alias || "") + " " + typeLabel(it));
      if (!words.every((w) => hay.includes(w))) continue;
      const n = norm(name);
      const score = n === words.join(" ") ? 0 : n.startsWith(words[0]) ? 1 : 2;
      out.push({ pid, it, list, score, name });
    }
    out.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
    return out.slice(0, 12);
  }
  let activeIdx = -1;
  function renderResults() {
    const q = $("#search").value;
    const ul = $("#results");
    const res = searchRecipes(q);
    activeIdx = res.length ? 0 : -1;
    ul.innerHTML = res.map((x, i) => {
      if (x.set) {
        const n = x.set.pieces.filter((p) => !p.alt).length;
        return `<li role="option" data-go="#set=${encodeURIComponent(x.set.id)}" class="${i === 0 ? "active" : ""}">
          ${iconHtml(x.it)}
          <span class="name">Set ${esc(x.name)} ${gradeHtml(x.set.grade)}<span class="type-label">cały set · ${n} części · porównanie kosztu</span></span>
          <span class="meta"></span>
        </li>`;
      }
      if (x.crystal) {
        const best = bestCrystalRow(x.crystal);
        return `<li role="option" data-go="#k=${x.crystal}" class="${i === 0 ? "active" : ""}">
          ${iconHtml(x.it)}
          <span class="name">${esc(x.name)} ${gradeHtml(x.crystal)}<span class="type-label">kryształ · planer zakupów</span></span>
          <span class="meta">${best ? `od <b>${fmt(best.perCry, 1)}</b> / cry` : ""}</span>
        </li>`;
      }
      const m = marketPrice(x.pid, "sell");
      const best = x.list.reduce((a, b) => (b.rate > a.rate ? b : a));
      return `<li role="option" data-id="${best.id}" class="${i === 0 ? "active" : ""}">
        ${iconHtml(x.it)}
        <span class="name">${esc(x.name)} ${gradeHtml(x.it?.grade)}<span class="type-label">${esc(typeLabel(x.it))}</span></span>
        <span class="meta">${m != null ? `rynek ${fmt(m)}` : ""}</span>
      </li>`;
    }).join("") || (q.trim() ? `<li class="muted empty-li">Brak wyników dla „${esc(q)}”</li>` : "");
  }
  function closeResults() { $("#results").innerHTML = ""; }

  // ---------- catalog ----------
  let catalogCache = null; // rows are recomputed only when prices/options change
  function invalidate() { catalogCache = null; ratioCache = null; cryCache = null; cryUnitCache.clear(); priceMemo.clear(); }

  function catalogRows() {
    if (catalogCache) return catalogCache;
    const memo = new Map();
    const rows = [];
    for (const [pid, list] of state.byProduct) {
      const it = state.items[pid];
      if (!it) continue;
      const cost = {};
      for (const col of COLS) {
        let best = null;
        for (const r of list) {
          const c = craftCost(r, col, memo);
          if (!best || c.unit < best.unit) best = { ...c, recipe: r };
        }
        cost[col] = best;
      }
      const market = marketPrice(pid, "sell");
      const profit = market != null ? market - cost.sell.unit : null;
      const cry = crystalsOf(it);
      rows.push({
        swordSrc: cost.sell.recipe.kind === "dual" ? swordSources(cost.sell.recipe) : null,
        cry,
        cryUnit: cry ? { buy: cost.buy.unit / cry.qty, sell: cost.sell.unit / cry.qty } : null,
        cryMarket: cry ? priceFor(cry.id, "sell").value : null,
        it, pid, cost, recipe: cost.sell.recipe,
        grade: it.grade || "none", cat: it.cat || "other", sub: it.sub || "",
        level: Math.min(...list.map((r) => r.level)),
        rates: [...new Set(list.map((r) => r.rate))].sort((a, b) => a - b),
        market, profit,
        roi: profit != null && cost.sell.unit > 0 ? profit / cost.sell.unit : null,
        shop: shopPrice(pid),
        shopAvail: inShop(pid),
        town: chosenTown(pid)?.town || null,
        missingIds: collectMissing(cost.sell.recipe, "sell", memo),
      });
    }
    catalogCache = rows;
    return rows;
  }

  /**
   * Where the swords of a dual can come from: "shop" (both sold in a town NPC shop),
   * "craft" (neither sold — craft from mats), "mixed" (one of each).
   * Based on shop availability from lineage2wiki, not on the current pricing mode.
   */
  function swordSources(recipe) {
    const kinds = new Set(recipe.ingredients.filter((i) => i.id !== ADENA_ID)
      .map((i) => (shopTowns(i.id) ? "shop" : "craft")));
    return kinds.size === 1 ? [...kinds][0] : "mixed";
  }
  const SRC_LABEL = { shop: "Ze sklepu NPC", craft: "Z matsów (craft)", mixed: "Sklep + craft" };

  function chip(attr, value, label, count, active, extra = "") {
    return `<button class="chip-btn ${active ? "active" : ""}" data-${attr}="${esc(value)}" ${extra}>${label}${count != null ? `<span class="cnt">${count}</span>` : ""}</button>`;
  }

  const plural = (n, one, few, many) => (n === 1 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many);
  const items_ = (n) => `${fmt(n)} ${plural(n, "item", "itemy", "itemów")}`;
  const missStar = '<span class="missing" title="brak ceny części składników, koszt zaniżony">*</span>';

  /** Ingredients without any price over catalog `rows`, most needed first: [[id, number of items]]. */
  function missingPrices(rows) {
    const counts = new Map();
    for (const r of rows) for (const id of r.missingIds) counts.set(id, (counts.get(id) || 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }
  /** Cheapest complete way to get a catalog row's item: "buy" | "sell" | "shop" | null. */
  const bestWay = (r) => cheapest([
    ["buy", r.cost.buy.missing ? null : r.cost.buy.unit],
    ["sell", r.cost.sell.missing ? null : r.cost.sell.unit],
    ["shop", r.shopAvail ? r.shop : null],
  ]);
  const wayValue = (r, k) => (k === "shop" ? fmt(r.shop) : (r.cost[k].est ? "≈ " : "") + fmt(r.cost[k].unit));

  // ---------- start ----------
  const KIND_FACE = { weapon: "Sword of Revolution", armor: "Composite Armor", jewelry: "Aquastone Ring", material: "Crafted Leather" };
  function renderStart() {
    const rows = catalogRows();
    const face = (cat) => (rows.find((r) => r.cat === cat && r.it.name === KIND_FACE[cat]) || rows.find((r) => r.cat === cat && r.it.icon))?.it;
    const named = (n) => rows.find((r) => r.it.name === n);
    const ex = (label, value) => (value ? `<span class="ex"><span>${label}</span><span>${value}</span></span>` : "");

    const item = named("Karmian Tunic"), iw = item && bestWay(item);
    const set = armorSets().find((s) => /^Karmian/.test(s.name));
    const sr = set && setRows(new Map(), [set])[0];
    const g = "c", n = 1000, cryMarket = priceFor(CRYSTAL_ID[g], "sell").value;
    const opts = planOptions(g);
    const cry = Math.min(cryMarket != null ? cryMarket * n : Infinity, opts.length ? solvePlan(opts, n).cost : Infinity);
    const task = (href, it, title, text, example) => `<a class="task" href="${href}">${iconHtml(it)}<b>${title}</b>
      <span class="muted">${text}</span>${example}</a>`;

    const missing = missingPrices(rows), hit = rows.filter((r) => r.missingIds.size).length;
    $("#start-body").innerHTML = `
      <div class="tasks">
        ${task("#itemy", item?.it || face("armor"), "Zrób item", "Craft albo gotowy u NPC, co wychodzi taniej", item && iw ? ex(esc(item.it.name), wayValue(item, iw)) : "")}
        ${task("#sety", (set?.pieces[1] || set?.pieces[0])?.it || face("armor"), "Skompletuj set", "Koszt całego setu i jedna lista zakupów",
          sr?.best ? ex(`Set ${esc(set.name)}`, (sr.total[sr.best].est ? "≈ " : "") + fmt(sr.total[sr.best].sum)) : "")}
        ${task("#krysztaly", state.items[CRYSTAL_ID[g]], "Zdobądź kryształy", "Podaj liczbę, dostaniesz plan zakupów", isFinite(cry) ? ex(`${fmt(n)} × C`, fmt(cry)) : "")}
      </div>
      <h2 class="start-h">Przeglądaj według rodzaju</h2>
      <div class="kinds">${Object.keys(CAT_LABEL).filter((c) => rows.some((r) => r.cat === c)).map((c) =>
        `<a class="kind" href="#itemy" data-kind="${c}">${iconHtml(face(c))}<span><b>${CAT_LABEL[c]}</b><span class="muted small">${rows.filter((r) => r.cat === c).length}</span></span></a>`).join("")}</div>
      ${missing.length ? `<div class="notice"><span><b>Brakuje ${missing.length} ${plural(missing.length, "ceny", "cen", "cen")}.</b> Przez to ${items_(hit)} ${plural(hit, "ma", "mają", "ma")} niepełny koszt.</span>
        <a href="#ceny">Uzupełnij</a></div>` : ""}`;
  }

  /** Section an item card belongs to when the list is not sorted by a price. */
  const ARMOR_GROUP = { chest: "Góra i zbroje pełne", onepiece: "Góra i zbroje pełne", legs: "Dół", helmet: "Hełmy", gloves: "Rękawice i buty", boots: "Rękawice i buty", shield: "Tarcze" };
  function cardGroup(r) {
    if (!catalog.cat) return CAT_LABEL[r.cat] || CAT_LABEL.other;
    if (r.cat === "armor") return ARMOR_GROUP[r.sub.split("-")[0]] || "Pozostałe";
    return SUB_LABEL[r.sub] || CAT_LABEL[r.cat];
  }
  const WAY_HOW = { buy: "craft, matsy przez skup", sell: "craft, matsy od ręki", shop: "gotowy u NPC" };
  function itemCard(r, sortKey) {
    const best = bestWay(r), main = best || "buy";
    const alt = (k) => (k === "shop"
      ? (r.shopAvail && r.shop != null ? `<span class="c-shop">NPC ${fmt(r.shop)}</span>` : '<span class="muted">brak u NPC</span>')
      : `<span class="c-${k}">${k === "buy" ? "skup" : "kupno"} ${wayValue(r, k)}${r.cost[k].missing ? missStar : ""}</span>`);
    const sub = [typeLabel(r.it), r.it.stats && statsHtml(r.it), r.recipe.kind !== "dual" && `lvl ${r.level}`,
      r.rates.some((x) => x < 100) && `szansa ${r.rates.join("/")}%`].filter(Boolean).join(" · ");
    const profit = r.market != null ? `<div class="alt"><span>rynek ${fmt(r.market)}</span>
      <span class="${r.profit >= 0 ? "pos" : "neg"}">zysk ${r.cost.sell.est ? "≈ " : ""}${fmtSigned(r.profit)}${r.cost.sell.missing ? "*" : ""}</span></div>` : "";
    const cry = r.cry && (r.cat === "dual" || sortKey === "cry") ? `<div class="alt"><span>${fmt(r.cry.qty)} kryształów ${GRADE_LABEL[r.grade]}</span>
      <span class="${r.cryMarket == null ? "" : r.cryUnit.sell <= r.cryMarket ? "pos" : "neg"}">${r.cost.sell.est ? "≈ " : ""}${fmt(r.cryUnit.sell, 1)}${r.cost.sell.missing ? "*" : ""} za szt.</span></div>` : "";
    return `<a class="icard" href="#r=${r.recipe.id}">
      <span class="item-cell">${iconHtml(r.it)}<span><span class="item-name">${esc(r.it.name)} ${gradeHtml(r.grade)}</span><br><span class="item-sub">${sub}</span></span></span>
      <span class="price c-${main}">${wayValue(r, main)}${best ? "" : missStar}</span>
      <span class="how">${r.recipe.kind === "dual" && main !== "shop" ? "miecze i opłata u Blacksmitha" : WAY_HOW[main]}${main === "shop" && r.town ? `, ${esc(r.town)}` : ""}${best ? "" : " (niepełny koszt)"}</span>
      <span class="alt">${["buy", "sell", "shop"].filter((k) => k !== main).map(alt).join("")}</span>${profit}${cry}
    </a>`.replace(/<(\/?)div/g, "<$1span");
  }

  function renderCatalog() {
    const all = catalogRows();
    const q = norm(catalog.q || "");
    const base = all
      .filter((r) => !catalog.onlyMarket || r.market != null)
      .filter((r) => !catalog.onlyComplete || r.cost.sell.missing === 0)
      .filter((r) => !q || norm(r.it.name + " " + typeLabel(r.it)).includes(q));

    const cats = Object.keys(CAT_LABEL).filter((c) => all.some((r) => r.cat === c));
    $("#cat-list").innerHTML = chip("cat", "", "Wszystko", base.length, !catalog.cat) +
      cats.map((c) => chip("cat", c, CAT_LABEL[c], base.filter((r) => r.cat === c).length, catalog.cat === c)).join("");

    const byCat = base.filter((r) => !catalog.cat || r.cat === catalog.cat);
    $("#grade-chips").innerHTML = chip("grade", "", "Każdy", null, !catalog.grade) +
      GRADES.filter((g) => all.some((r) => r.grade === g && (!catalog.cat || r.cat === catalog.cat)))
        .map((g) => chip("grade", g, GRADE_LABEL[g], byCat.filter((r) => r.grade === g).length, catalog.grade === g)).join("");
    const byGrade = byCat.filter((r) => !catalog.grade || r.grade === catalog.grade);

    const armorVisible = catalog.cat === "armor";
    if (!armorVisible) catalog.armor = "";
    $("#armor-block").classList.toggle("hidden", !armorVisible);
    if (armorVisible) {
      $("#armor-chips").innerHTML = chip("armor", "", "Każdy", null, !catalog.armor) +
        Object.keys(ARMOR_TYPES).map((a) => chip("armor", a, ARMOR_TYPES[a],
          byGrade.filter((r) => armorTypeOf(r.sub) === a).length, catalog.armor === a)).join("");
    }
    const byArmor0 = byGrade.filter((r) => !catalog.armor || armorTypeOf(r.sub) === catalog.armor);

    const srcVisible = catalog.cat === "dual";
    if (!srcVisible) catalog.src = "";
    $("#src-block").classList.toggle("hidden", !srcVisible);
    if (srcVisible) {
      $("#src-chips").innerHTML = chip("src", "", "Każde", null, !catalog.src) +
        Object.keys(SRC_LABEL).map((s) => chip("src", s, SRC_LABEL[s],
          byArmor0.filter((r) => r.swordSrc === s).length, catalog.src === s)).join("");
    }
    const byArmor = byArmor0.filter((r) => !catalog.src || r.swordSrc === catalog.src);

    const subs = [...new Set(byArmor.map((r) => r.sub).filter(Boolean))]
      .sort((a, b) => SUB_ORDER.indexOf(a) - SUB_ORDER.indexOf(b));
    if (catalog.sub && !subs.includes(catalog.sub)) catalog.sub = "";
    const subVisible = !!catalog.cat && subs.length > 1;
    $("#sub-block").classList.toggle("hidden", !subVisible);
    if (subVisible) {
      $("#sub-chips").innerHTML = chip("sub", "", "Wszystkie", null, !catalog.sub) +
        subs.map((s) => chip("sub", s, esc(subLabel(s)), byArmor.filter((r) => r.sub === s).length, catalog.sub === s)).join("");
    }
    const rows = byArmor.filter((r) => !catalog.sub || r.sub === catalog.sub);

    const gi = (g) => GRADES.indexOf(g);
    const nullLast = (v, asc = true) => (v == null ? Infinity : asc ? v : -v);
    const sorters = {
      name: (a, b) => a.it.name.localeCompare(b.it.name),
      grade: (a, b) => gi(a.grade) - gi(b.grade) || a.level - b.level || SUB_ORDER.indexOf(a.sub) - SUB_ORDER.indexOf(b.sub) || a.it.name.localeCompare(b.it.name),
      buy: (a, b) => a.cost.buy.unit - b.cost.buy.unit,
      sell: (a, b) => a.cost.sell.unit - b.cost.sell.unit,
      shop: (a, b) => nullLast(a.shopAvail ? a.shop : null) - nullLast(b.shopAvail ? b.shop : null),
      // incomplete costs are understated, so they go after the complete ones
      cry: (a, b) => (a.cost.sell.missing ? 1 : 0) - (b.cost.sell.missing ? 1 : 0) || nullLast(a.cryUnit?.sell) - nullLast(b.cryUnit?.sell),
      profit: (a, b) => nullLast(a.profit, false) - nullLast(b.profit, false),
      roi: (a, b) => nullLast(a.roi, false) - nullLast(b.roi, false),
    };
    // the Duale view keeps its own sort (default: price per crystal)
    const sortKey = catalog.cat === "dual" ? catalog.sortDual : catalog.sort;
    rows.sort(sorters[sortKey] || sorters.grade);

    const estimated = rows.filter((r) => !r.cost.sell.missing && r.cost.sell.est).length;
    const forced = state.opts.strategy !== "auto";
    $("#catalog-title").innerHTML = catalog.cat || catalog.grade
      ? `${catalog.cat ? CAT_LABEL[catalog.cat] : "Itemy"}${catalog.grade ? " " + GRADE_LABEL[catalog.grade] : ""}` : "Wszystkie itemy";
    $("#catalog-meta").textContent = items_(rows.length) + (estimated ? `, w tym ${estimated} z ceną szacowaną (≈)` : "") +
      (forced ? ` · półprodukty: ${state.opts.strategy === "craft" ? "craftuj wszystko" : "kupuj gotowe"}` : "");
    $("#strategy-side").value = state.opts.strategy;

    const hit = rows.filter((r) => r.missingIds.size).length;
    $("#missing-panel").innerHTML = hit ? `<div class="notice"><span><b>${items_(hit)} z niepełnym kosztem.</b> Brakuje ceny części składników.</span><a href="#ceny">Uzupełnij ceny</a></div>` : "";

    const cards = (list) => `<div class="cards-grid">${list.map((r) => itemCard(r, sortKey)).join("")}</div>`;
    let html;
    if (!rows.length) html = `<p class="panel muted">Brak itemów dla wybranych filtrów. <button class="link-btn" id="clear-filters-inline">Wyczyść filtry</button></p>`;
    else if (sortKey !== "grade") html = `<div class="cgroup">${cards(rows)}</div>`;
    else {
      const groups = new Map();
      const order = (r) => (catalog.cat ? SUB_ORDER.indexOf(r.sub) : cats.indexOf(r.cat));
      for (const r of rows.slice().sort((a, b) => groupRank(a, order) - groupRank(b, order))) {
        const k = cardGroup(r);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      }
      html = [...groups].map(([t, list]) => `<section class="cgroup">${groups.size > 1 ? `<h2>${esc(t)}</h2>` : ""}${cards(list)}</section>`).join("");
    }
    $("#catalog-list").innerHTML = html;

    const active = [catalog.cat, catalog.grade, catalog.armor, catalog.src, catalog.sub, catalog.onlyMarket, catalog.onlyComplete, catalog.q].filter(Boolean).length;
    const summary = [catalog.cat && CAT_LABEL[catalog.cat], catalog.grade && GRADE_LABEL[catalog.grade],
      catalog.armor && ARMOR_TYPES[catalog.armor], catalog.src && SRC_LABEL[catalog.src], catalog.sub && subLabel(catalog.sub)].filter(Boolean).join(", ");
    $("#filters-toggle").textContent = `Filtry${active ? `: ${summary || active}` : ""}`;
    $("#only-market").checked = catalog.onlyMarket;
    $("#only-complete").checked = catalog.onlyComplete;
    $("#catalog-sort").value = sortKey;
    if (document.activeElement !== $("#catalog-search")) $("#catalog-search").value = catalog.q || "";
    // keep the URL in step with the dual filter
    const want = catalog.cat === "dual" ? "#duale" : "#itemy";
    if (location.hash !== want && (location.hash === "#itemy" || location.hash === "#duale")) history.replaceState(null, "", want);
    save(LS_CATALOG, catalog);
  }
  /** Order of card sections: armor by body slot, everything else by category or type. */
  function groupRank(r, order) {
    if (catalog.cat !== "armor") return order(r);
    return Object.values(ARMOR_GROUP).indexOf(cardGroup(r));
  }

  // ---------- steps shared by the item and set pages ----------
  /** Numbered step panels; empty ones are skipped and do not take a number. */
  function steps(list) {
    let n = 0;
    return list.filter((s) => s && s[1]).map(([title, body]) =>
      `<section class="panel"><div class="step-h"><span class="step-n">${++n}</span><h2>${title}</h2></div>${body}</section>`).join("");
  }
  /** Ways to get something, as a pick-one list with bars: [{k, kind, t, d, v, est, mark, off}]. */
  function waysHtml(ways, cur, best) {
    const top = Math.max(1, ...ways.map((w) => (w.off ? 0 : w.v || 0)));
    return `<div class="ways" role="group" aria-label="Droga">${ways.map((w) => `<button type="button" class="way ${w.kind} ${cur === w.k ? "on" : ""}" data-way="${w.k}" aria-pressed="${cur === w.k}" ${w.off ? "disabled" : ""}>
      <span class="rd"></span>
      <span class="wt"><b>${w.t}</b>${best === w.k ? '<span class="badge">najtaniej</span>' : ""}<small>${w.d}</small></span>
      <span class="bar">${w.off ? "" : `<i style="width:${((w.v || 0) / top * 100).toFixed(1)}%"></i>`}</span>
      <span class="wv">${w.off ? "—" : (w.est ? estMark : "") + fmt(w.v) + (w.mark || "")}</span>
    </button>`).join("")}</div>`;
  }

  const roundUp = (v) => fmtQty(Math.ceil(v * 100 - 1e-6) / 100);
  /** Materials actually bought for crafting `entries` [{recipe, mult (crafts)}] in one column: id -> qty. */
  function boughtItems(entries, col, memo) {
    const list = new Map();
    const visit = (ings, mult) => {
      for (const ing of ings) {
        if (!includeIngredient(ing.id)) continue;
        const r = evalItem(ing.id, col, memo), q = ing.qty * mult;
        if (r.decision === "craft") visit(r.recipe.ingredients, q / r.recipe.productQty / (r.recipe.rate / 100));
        else list.set(ing.id, (list.get(ing.id) || 0) + q);
      }
    };
    for (const en of entries) visit(en.recipe.ingredients, en.mult);
    return list;
  }
  /** Intermediates to craft for `entries`, each one after the things it is made of: id -> qty. */
  function craftedItems(entries, col, memo) {
    const list = new Map();
    const visit = (ings, mult) => {
      for (const ing of ings) {
        if (!includeIngredient(ing.id)) continue;
        const r = evalItem(ing.id, col, memo), q = ing.qty * mult;
        if (r.decision !== "craft") continue;
        visit(r.recipe.ingredients, q / r.recipe.productQty / (r.recipe.rate / 100));
        list.set(ing.id, (list.get(ing.id) || 0) + q);
      }
    };
    for (const en of entries) visit(en.recipe.ingredients, en.mult);
    return list;
  }

  const BUY_TITLE = { buy: "Wystaw zlecenia skupu", sell: "Kup z rynku od ręki" };
  /** Group for buying a finished item in its NPC shop; a Luxury Shop price is listed as crystals to collect. */
  function npcGroups(list) { // [{id, qty}]
    const groups = new Map(), lux = new Map();
    for (const { id, qty } of list) {
      const t = chosenTown(id);
      if (t?.lux) {
        for (const c of t.lux) lux.set(c.id, (lux.get(c.id) || 0) + c.qty * qty);
        continue;
      }
      const key = t?.town || "";
      if (!groups.has(key)) groups.set(key, { title: `Kup u NPC${key ? `: ${key}` : ""}`, kind: "shop", rows: [] });
      groups.get(key).rows.push({ id, qty, unit: shopPrice(id), src: "shop" });
    }
    const out = [...groups.values()];
    if (lux.size) {
      out.unshift({ title: "Zdobądź na wymianę w Luxury Shop", kind: "shop",
        rows: [...lux].map(([id, qty]) => ({ id, qty, unit: id === ADENA_ID ? 1 : crystalUnit(id), src: "lux" })) });
    }
    return out;
  }
  /** Shopping groups for the materials in `bought` (id -> qty), by where they are bought. */
  function matGroups(bought, col, memo) {
    const market = { title: BUY_TITLE[col], kind: col, rows: [] };
    const none = { title: "Bez ceny, wpisz ją", kind: "none", rows: [] };
    const fee = { title: "Opłata w adenie", kind: "none", rows: [] };
    const npc = [];
    for (const [id, qty] of bought) {
      const r = evalItem(id, col, memo);
      if (id === ADENA_ID) fee.rows.push({ id, qty, unit: 1, src: "adena" });
      else if (r.decision === "missing") none.rows.push({ id, qty, unit: null, src: "missing" });
      else if (r.price.source === "shop") npc.push({ id, qty });
      else market.rows.push({ id, qty, unit: r.unit, src: r.price.source, est: r.price.est, col, low: r.low });
    }
    return [none, market, ...npcGroups(npc), fee].filter((g) => g.rows.length);
  }

  const sumOf = (g) => g.rows.reduce((s, r) => s + (r.unit || 0) * r.qty, 0);
  const unitFmt = (v) => fmt(v, v < 10 ? 2 : 0);
  let shoppingText = ""; // plain text of the list on screen, for the copy button
  /** The shopping list of the chosen way, grouped by where to buy; prices stay editable. */
  function buyHtml(groups, title) {
    const total = groups.reduce((s, g) => s + sumOf(g), 0);
    const est = groups.some((g) => g.rows.some((r) => r.est)), miss = groups.some((g) => g.rows.some((r) => r.unit == null));
    shoppingText = `${title}\n` + groups.map((g) => `\n${g.title}\n` + g.rows.map((r) =>
      `${roundUp(r.qty)} × ${itemName(r.id)}${r.unit == null ? " (brak ceny)" : ` po ${r.est ? "≈ " : ""}${unitFmt(r.unit)} = ${fmt(r.unit * r.qty)}`}`).join("\n")).join("\n") + `\n\nRazem: ${est ? "≈ " : ""}${fmt(total)}`;
    const row = (r) => {
      const grade = Object.keys(CRYSTAL_ID).find((k) => CRYSTAL_ID[k] === r.id);
      const craftable = state.byProduct.has(r.id);
      const name = r.src === "lux" && grade ? `<a href="#k=${grade}">${esc(itemName(r.id))}</a>`
        : craftable ? `<a href="#r=${bestRecipe(r.id).id}">${esc(itemName(r.id))}</a>` : esc(itemName(r.id));
      const price = r.src === "missing" ? "" : r.src === "adena" ? "" : r.est ? ` po <span title="${esc(estTitle(r.est))}">≈ ${unitFmt(r.unit)}</span>`
        : r.src === "shop" || r.src === "lux" ? ` po ${unitFmt(r.unit)}`
          : ` po <span class="editable" ${editAttrs(r.id, r.col)}>${unitFmt(r.unit)}</span>${r.low != null ? ` (cena z rynku, skup po ${fmt(r.low)} to za mało)` : r.src === "fallback" ? ` (z ceny ${r.col === "buy" ? "kupna" : "skupu"})` : ""}`;
      return `<div class="mat">${iconHtml(state.items[r.id])}<div>${name}<div class="q">${roundUp(r.qty)} szt.${price}</div>${r.src === "shop" ? townPick(r.id) : ""}</div>
        ${r.src === "missing" ? `<input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${esc(r.id)}" aria-label="Cena ${esc(itemName(r.id))}">`
          : `<span class="sum">${r.est ? estMark : ""}${fmt(r.unit * r.qty)}</span>`}</div>`;
    };
    return `<div class="buy-groups">${groups.map((g) => `<div>
        <h3 class="${g.kind === "none" ? "" : "c-" + g.kind}"><span>${esc(g.title)}</span>${g.rows.every((r) => r.unit == null) ? "" : `<span>${g.rows.some((r) => r.est) ? "≈ " : ""}${fmt(sumOf(g))}</span>`}</h3>
        <div class="mats">${g.rows.slice().sort((a, b) => (b.unit || 0) * b.qty - (a.unit || 0) * a.qty).map(row).join("")}</div></div>`).join("") || '<p class="muted">Nic nie trzeba kupować.</p>'}</div>
      <div class="step-foot"><span class="tot">Razem <b>${est ? "≈ " : ""}${fmt(total)}</b>${miss ? missStar : ""}</span>
        <button class="btn primary" data-copy-list>Kopiuj listę zakupów</button></div>`;
  }
  const townPick = (id) => ((shopTowns(id) || []).length > 1 ? townSelect(id) : "");

  /** Rows "Cord, 96 szt.: 120 Thread, 9,6 Steel" for the intermediates. */
  function semiHtml(crafted, col, memo) {
    return [...crafted].map(([id, qty]) => {
      const rec = bestRecipe(id), k = qty / rec.productQty / (rec.rate / 100);
      const mode = state.modes[id], low = col === "buy" ? evalItem(id, col, memo).low : null;
      return `<div class="mat">${iconHtml(state.items[id])}<div><a href="#r=${rec.id}">${esc(itemName(id))}</a>
        <div class="q">${rec.ingredients.filter((i) => includeIngredient(i.id)).map((i) => `${roundUp(i.qty * k)} ${esc(itemName(i.id))}`).join(", ")}${rec.rate < 100 ? ` · szansa ${rec.rate}%` : ""}${low != null ? ` · skup po ${fmt(low)} to za mało, liczymy craft` : ""}</div></div>
        <button class="mode-btn ${mode || ""}" data-mode="${id}" title="auto: co taniej; craft: zawsze craftuj; kup: zawsze kupuj gotowy">${mode === "craft" ? "zawsze craft" : "auto"}</button>
        <span class="sum">${roundUp(qty)} szt.</span></div>`;
    }).join("");
  }
  /** A collapsible panel whose open state survives re-rendering. */
  const fold = (key, title, note, body) => `<details class="panel" data-fold="${key}" ${state.folds.has(key) ? "open" : ""}>
    <summary><h2>${title}</h2><span class="muted">${note}</span></summary>${body}</details>`;

  // ---------- detail ----------
  function renderDetail() {
    const box = $("#detail");
    const recipe = state.recipeById.get(state.selected);
    if (!recipe) { box.innerHTML = ""; return; }

    const pid = recipe.productId, prod = state.items[pid] || { name: recipe.name };
    const variants = (state.byProduct.get(pid) || []).slice().sort((a, b) => a.rate - b.rate);
    const count = Math.max(1, Number(state.opts.count) || 1);
    const memo = new Map();
    const cost = { buy: craftCost(recipe, "buy", memo), sell: craftCost(recipe, "sell", memo) };
    const outQty = recipe.productQty * count;
    const pm = state.market[pid];
    const prodBuy = marketPrice(pid, "buy"), prodSell = marketPrice(pid, "sell");
    const shopAvail = inShop(pid) && shopPrice(pid) != null, shop = shopAvail ? shopPrice(pid) : null;
    const town = chosenTown(pid);
    const dual = recipe.kind === "dual";
    const usedIn = [...(state.usedIn.get(pid) || [])].map((id) => state.items[id]).filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
    const missing = new Set([...collectMissing(recipe, "buy", memo), ...collectMissing(recipe, "sell", memo)]);
    const estimated = new Set([...collectEstimated(recipe, "buy", memo), ...collectEstimated(recipe, "sell", memo)]);

    const best = cheapest([["buy", cost.buy.missing ? null : cost.buy.unit], ["sell", cost.sell.missing ? null : cost.sell.unit], ["shop", shop]]);
    const way = state.way && (state.way !== "shop" || shopAvail) ? state.way : best || "buy";
    const value = way === "shop" ? shop : cost[way].unit, isEst = way !== "shop" && !!cost[way].est, isMiss = way !== "shop" && !!cost[way].missing;
    const verb = dual ? "Złóż dual" : "Craft";
    const ways = [
      { k: "buy", kind: "buy", t: `${verb}, matsy przez skup`, d: "wystawiasz zlecenia i czekasz (MAX Buy)", v: cost.buy.unit, est: cost.buy.est, mark: cost.buy.missing ? missStar : "" },
      { k: "sell", kind: "sell", t: `${verb}, matsy od ręki`, d: "kupujesz od razu z rynku (MIN Sell)", v: cost.sell.unit, est: cost.sell.est, mark: cost.sell.missing ? missStar : "" },
      { k: "shop", kind: "shop", t: "Gotowy u NPC", v: shop, off: !shopAvail,
        d: !shopAvail ? "nie ma w sklepie" : town ? esc(townLabel(town)) + (town.lux ? "" : `, ${rateText(town)}`) : "sklep w mieście" },
    ];

    const toolbar = `<div class="toolbar">
      ${variants.length > 1 ? `<span class="seg" role="group" aria-label="Wariant receptury">${variants.map((v) =>
        `<button class="chip-btn ${v.id === recipe.id ? "active" : ""}" data-recipe="${v.id}">szansa ${v.rate}%</button>`).join("")}</span>` : ""}
      <label class="stepper">Ile craftów
        <button class="step" data-step="-1" aria-label="mniej">−</button>
        <input type="number" id="count" min="1" value="${count}">
        <button class="step" data-step="1" aria-label="więcej">+</button>
      </label>
      <label>Półprodukty
        <select id="strategy">
          <option value="auto" ${state.opts.strategy === "auto" ? "selected" : ""}>auto (taniej)</option>
          <option value="craft" ${state.opts.strategy === "craft" ? "selected" : ""}>craftuj wszystko</option>
          <option value="buy" ${state.opts.strategy === "buy" ? "selected" : ""}>kupuj gotowe</option>
        </select>
      </label>
      <label class="check"><input type="checkbox" id="opt-shop" ${state.opts.useShop ? "checked" : ""}> matsy od NPC, gdy taniej</label>
      <label class="check"><input type="checkbox" id="opt-recipe" ${state.opts.recipeCost ? "checked" : ""}> wlicz recepturę</label>
    </div>`;
    const warn = missing.size ? `<p class="note-warn"><b>Brakuje ${missing.size} ${plural(missing.size, "ceny", "cen", "cen")}.</b> Liczymy je jako 0, więc koszt craftu jest zaniżony. Wpisz je niżej.</p>` : "";

    let groups, make = null, semis = "";
    if (way === "shop") {
      groups = npcGroups([{ id: pid, qty: outQty }]);
      if (town?.lux) make = [`Wymień na ${esc(prod.name)}`, `<p>Oddaj ${esc(luxText(town.lux))}${outQty > 1 ? ` za sztukę` : ""}. Miejsce: ${esc(town.town)}.</p>
        <p class="muted small">Cena kryształów: ${esc(luxCryText(town.lux))}</p>`];
    } else {
      const entry = [{ recipe, mult: count }];
      groups = matGroups(boughtItems(entry, way, memo), way, memo);
      semis = semiHtml(craftedItems(entry, way, memo), way, memo);
      const ings = recipe.ingredients.filter((i) => includeIngredient(i.id)).map((i) => `${fmtQty(i.qty * count)} ${esc(itemName(i.id))}`).join(", ");
      make = [dual ? "Połącz miecze u Blacksmitha" : `Zrób ${esc(prod.name)}`, `<p>${ings}.</p>
        <p class="muted">${dual ? "Dwa miecze i opłata w adenie dają gotowy dual." : `Szansa ${recipe.rate}%, Create Item poziom ${recipe.level}, ${recipe.mp} MP.`}${recipe.productQty > 1 || count > 1 ? ` ${count} × craft daje ${fmtQty(outQty)} szt.` : ""}${recipe.rate < 100
          ? ` Cena za sztukę uwzględnia nieudane próby, lista zakupów jest na ${count} ${plural(count, "próbę", "próby", "prób")}.` : ""}</p>${questNote(recipe)}`];
    }
    const estBox = way !== "shop" && estimated.size ? estimateCard(recipe, estimated, cost, prodSell, shop, memo) : "";

    // what to do with the product: sell it or crystallize it
    const profit = prodSell != null ? prodSell - value : null;
    const mprice = (col, v) => (v != null ? `<b><span class="editable" ${editAttrs(pid, col)}>${fmt(v)}</span></b>` : "<b>—</b>");
    const sell = `<div><h3>Sprzedaż</h3>
      ${prodSell != null ? `<div class="row">Rynek (MIN Sell) ${mprice("sell", prodSell)}</div>
        <div class="row">Zysk przy wybranej drodze <b class="${profit >= 0 ? "pos" : "neg"}">${isEst ? "≈ " : ""}${fmtSigned(profit)}${value > 0 ? ` (${profit > 0 ? "+" : ""}${fmt(profit / value * 100)}%)` : ""}${isMiss ? "*" : ""}</b></div>`
        : `<label class="row">Za ile sprzedajesz? Policzymy zysk <input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${pid}" aria-label="Cena ${esc(prod.name)}"></label>`}
      <div class="row">Skup (MAX Buy) ${mprice("buy", prodBuy)}</div>
      ${pm?.last != null ? `<div class="row">Ostatnia cena <b>${fmt(pm.last)}</b></div>` : ""}
      ${basePrice(pid) ? `<div class="row">NPC odkupi za <b>${fmt(basePrice(pid) / 2)}</b></div>` : ""}</div>`;

    const cat = prod.cat && CAT_LABEL[prod.cat] ? prod.cat : "", grade = prod.grade || "none";
    const set = armorSets().find((s) => s.pieces.some((p) => p.it.id === pid && !p.alt) && setAvailable(s));
    const info = [esc(typeLabel(prod)), statsHtml(prod), prodInfo(recipe, dual)].filter(Boolean).join(" · ");
    box.innerHTML = `
      <div class="crumbs"><span><a href="#">Start</a> / <a href="#itemy" data-kind="${cat}" data-kgrade="${cat && GRADES.includes(grade) ? grade : ""}">${cat ? CAT_LABEL[cat] : "Itemy"}${cat ? ` ${GRADE_LABEL[grade] || ""}` : ""}</a> / ${esc(prod.name)}</span>
        <button class="link-btn" data-copy-link title="Link z tą stroną i Twoimi cenami (?ceny=…)">Kopiuj link z cenami</button></div>
      <div class="detail-head">
        ${iconHtml(prod, "lg")}
        <div class="dh-main"><h1 class="h1">${esc(prod.name)} ${gradeHtml(prod.grade)}</h1>
          <div class="info">${info}${set ? ` · część setu <a href="${setHref(set)}">${esc(set.name)}</a>` : ""}</div></div>
        <div class="dh-total"><span>${best === way ? "Najtaniej" : "Wybrana droga"}, za sztukę</span><div class="c-${way}">${isEst ? "≈ " : ""}${fmt(value)}${isMiss ? missStar : ""}</div></div>
      </div>
      ${steps([
        ["Wybierz drogę", waysHtml(ways, way, best) + warn + toolbar],
        [way === "shop" ? (town?.lux ? "Zdobądź kryształy" : "Kup gotowy") : dual ? "Kup, czego potrzebujesz" : "Kup materiały", buyHtml(groups, `Lista zakupów: ${prod.name}${outQty > 1 ? ` (${fmtQty(outQty)} szt.)` : ""}`) + estBox],
        ["Zrób półprodukty", semis],
        make,
      ])}
      <section class="panel"><h2>Co dalej z tym itemem</h2><div class="after">${sell}${crystalCard(prod, cost)}</div></section>
      ${fold("tree", "Drzewo materiałów", "ceny z każdego źródła, wybór kup albo craft przy półproduktach", `<div class="table-scroll">
        <table class="grid tree rtable" style="--cols:3">
          <thead><tr>
            <th>Składnik</th><th class="num">Ilość</th><th class="num grp-shop">NPC</th><th class="num grp-buy">Skup</th><th class="num grp-sell">Kupno</th>
            <th class="num" title="Suma przy matsach przez skup">Suma skup</th><th class="num" title="Suma przy matsach od ręki">Suma kupno</th>
          </tr></thead>
          <tbody>${treeRows(recipe, count, memo)}</tbody>
          <tfoot><tr>
            <td colspan="5" class="rt-main">Razem, ${count} × craft</td>
            <td class="num c-buy" data-label="Suma skup">${cost.buy.est ? estMark : ""}${fmt(cost.buy.batch * count)}</td>
            <td class="num c-sell" data-label="Suma kupno">${cost.sell.est ? estMark : ""}${fmt(cost.sell.batch * count)}</td>
          </tr></tfoot>
        </table></div>`)}
      ${fold("prices", "Ceny składników", "popraw ceny użyte w tym crafcie", `<div class="table-scroll">${ingredientPriceTable(recipe, memo)}</div>`)}
      ${usedIn.length ? fold("used", "Używany do craftu", items_(usedIn.length), `<div class="used-in">${usedIn.map((it) => `<button data-product="${it.id}">${iconHtml(it)}${esc(it.name)} ${gradeHtml(it.grade)}</button>`).join("")}</div>`) : ""}
    `;
  }
  const prodInfo = (recipe, dual) => (dual ? "składany u Blacksmitha" : recipe.productQty > 1 ? `${recipe.productQty} szt. z craftu` : "");

  /**
   * Box with the estimated ingredient prices: value, likely range and, for a lone estimated part, the
   * most it can cost before buying the product (market or NPC, whichever is cheaper) beats crafting it.
   */
  function estimateCard(recipe, ids, cost, market, shop, memo) {
    const ready = Math.min(market ?? Infinity, shop ?? Infinity);
    const parts = [...ids].filter((id) => state.items[id]?.kind === "part"); // crystals are valued from real prices
    const row = (id) => {
      const e = (col) => memo.get(col + ":" + id)?.price.est;
      const b = e("buy"), s = e("sell"), any = s || b;
      const ing = recipe.ingredients.find((i) => i.id === id);
      let limit = "";
      if (parts.length === 1 && parts[0] === id && ing && s && !cost.sell.missing && isFinite(ready)) {
        const max = s.value + (ready - cost.sell.unit) * recipe.productQty * (recipe.rate / 100) / ing.qty;
        limit = max > 0 ? `craft opłaca się, gdy kosztuje do <b>${fmt(max)}</b> / szt. (reszta matsów z kupna, gotowy: ${fmt(ready)})`
          : `craft nie opłaca się nawet z darmowym partsem (reszta matsów z kupna, gotowy: ${fmt(ready)})`;
      }
      return `<label class="missing-item">${iconHtml(state.items[id])}
        <span class="mi-name" title="${esc(estTitle(any))}">${esc(itemName(id))}
          <span class="muted small">${[b && `skup ≈ ${fmt(b.value)}`, s && `kupno ≈ ${fmt(s.value)}`].filter(Boolean).join(" · ")}${any.hi > any.lo
            ? ` · realnie ${fmt(Math.min(b?.lo ?? Infinity, s?.lo ?? Infinity))}–${fmt(Math.max(b?.hi ?? 0, s?.hi ?? 0))}` : ` · ${esc(any.how)}`}</span>
          ${limit ? `<span class="small">${limit}</span>` : ""}</span>
        <input class="price-input" type="number" min="0" inputmode="numeric" placeholder="≈ ${fmt(any.value)}" data-both="${id}" aria-label="Cena ${esc(itemName(id))}"></label>`;
    };
    return `<div class="verdict est-v">
      <div class="v-title">≈ Ceny szacowane: ${ids.size}</div>
      <div class="v-sub">Tych składników nie ma na rynku — koszt liczy się z przybliżonej ceny. Wpisz prawdziwą, jeśli ją znasz.</div>
      <div class="missing-grid">${[...ids].map(row).join("")}</div>
    </div>`;
  }

  /** Note listing the recipe's quest-only ingredients, which are left out of the cost. */
  function questNote(recipe) {
    const q = recipe.ingredients.filter((ing) => isQuestOnly(ing.id));
    if (!q.length) return "";
    return `<p class="muted small">Pominięte w koszcie (item z questa — nie da się go zcraftować ani kupić u NPC):
      ${q.map((ing) => `${iconHtml(state.items[ing.id])}${esc(itemName(ing.id))} ×${ing.qty}`).join(", ")}</p>`;
  }

  /** Card: what crystallizing the product gives and the resulting price per crystal. */
  function crystalCard(prod, cost) {
    const cry = crystalsOf(prod);
    if (!cry) return "";
    const m = priceFor(cry.id, "sell").value;
    // standard price: NPC items/duals crystallized (C: Crimson Sword*Crimson Sword); used when the market has none
    const std = crystalStd(cry.id);
    const ref = m ?? std?.unit ?? null;
    const star = cost.sell.missing || cost.buy.missing ? '<span class="missing">*</span>' : "";
    const mark = cost.sell.est ? estMark : "";
    const per = (col) => cost[col].unit / cry.qty;
    const cmp = (v) => (ref == null ? "" : v <= ref ? "pos" : "neg");
    return `<div>
      <h3>Krystalizacja</h3>
      <div class="row"><a href="#k=${prod.grade}">${esc(itemName(cry.id))}</a> <b>${fmt(cry.qty)} szt.</b></div>
      <div class="row">Cena za 1 cry (skup) <b class="${cmp(per("buy"))}">${mark}${fmt(per("buy"), 1)}${star}</b></div>
      <div class="row">Cena za 1 cry (kupno) <b class="${cmp(per("sell"))}">${mark}${fmt(per("sell"), 1)}${star}</b></div>
      ${std ? `<div class="row" title="${esc(`${std.it.name} kupiony u NPC i skrystalizowany`)}">Cena standard (NPC → crystallize) <b>${fmt(std.unit, 1)}</b></div>
      <div class="row muted small">${esc(std.it.name)}</div>` : ""}
      <div class="row">Cry na rynku (MIN Sell) ${m != null ? `<b>${fmt(m)}</b>`
        : `<input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${cry.id}" aria-label="Cena ${esc(itemName(cry.id))}">`}</div>
      ${ref != null ? `<div class="row">Wartość cry vs koszt (kupno${m == null ? ", cena standard" : ""}) <b class="${cmp(per("sell"))}">${fmtSigned(ref * cry.qty - cost.sell.unit)}</b></div>` : ""}
    </div>`;
  }

  /** Visit every node in the tree: cb(id, qty, depth, path, rb, rs). */
  function walkTree(recipe, memo, cb) {
    const visit = (ings, mult, depth, path) => {
      for (const ing of ings) {
        if (!includeIngredient(ing.id)) continue;
        const qty = ing.qty * mult;
        const p = path + "/" + ing.id;
        const rb = memo.get("buy:" + ing.id), rs = memo.get("sell:" + ing.id);
        cb(ing.id, qty, depth, p, rb, rs);
        const rec = (rb && rb.recipe) || (rs && rs.recipe);
        const crafted = (rb && rb.decision === "craft") || (rs && rs.decision === "craft");
        if (rec && crafted && depth < 12) visit(rec.ingredients, qty / rec.productQty / (rec.rate / 100), depth + 1, p);
      }
    };
    visit(recipe.ingredients, 1, 0, "");
  }

  function treeRows(recipe, count, memo) {
    const rows = [];
    const used = new Map(); // path -> {buy, sell}: is this node crafted in that column
    walkTree(recipe, memo, (id, qty, depth, path, rb, rs) => {
      const parentPath = path.slice(0, path.lastIndexOf("/"));
      for (let pp = parentPath; pp; pp = pp.slice(0, pp.lastIndexOf("/"))) if (state.collapsed.has(pp)) return;
      const parentUse = used.get(parentPath) || { buy: true, sell: true };
      used.set(path, { buy: parentUse.buy && rb?.decision === "craft", sell: parentUse.sell && rs?.decision === "craft" });
      const it = state.items[id] || { name: id };
      const hasRecipe = !!(rb?.recipe || rs?.recipe);
      const expandable = hasRecipe && (rb?.decision === "craft" || rs?.decision === "craft");
      const open = !state.collapsed.has(path);
      const q = qty * count;
      const act = { buy: parentUse.buy && rb, sell: parentUse.sell && rs };
      const digits = (v) => (v != null && v < 10 ? 2 : 0);
      const fromShop = (r) => r && r.decision === "buy" && r.price.source === "shop";
      // NPC column: shop price, highlighted when a variant buys it there
      const shopCell = () => {
        if (!inShop(id) && !shopTowns(id)) return `<td class="num sep" data-label="NPC"><span class="p na">nie ma</span></td>`;
        const t = chosenTown(id), v = shopPrice(id);
        const used = fromShop(act.buy) || fromShop(act.sell);
        const off = !inShop(id) || !state.opts.useShop;
        return `<td class="num sep" data-label="NPC"${shopTowns(id) ? ` title="Sklep NPC: ${esc(townsTitle(id))}"` : ""}>
          ${off ? `<span class="p off" title="wyłączone — nie brane do wyliczenia">${fmt(v)}</span>` : priceTag("shop", v, used, "", digits(v), false)}
          ${t ? `<div class="town">${esc(t.town)}</div>` : ""}</td>`;
      };
      // Skup / Kupno column: market price (or craft cost), highlighted when that variant uses it
      const marketCell = (col) => {
        const r = act[col];
        const L = `data-label="${col === "buy" ? "Skup" : "Kupno"}"`;
        if (!r) return `<td class="num" ${L}><span class="p na">·</span></td>`;
        if (r.decision === "missing") return `<td class="num" ${L}><input class="price-input inline" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${id}"></td>`;
        if (r.decision === "craft") return `<td class="num" ${L} title="koszt craftu 1 szt.">${priceTag(col, r.unit, true, '<span class="tag craft">craft</span>', digits(r.unit), false)}</td>`;
        if (r.price.source === "shop") {
          const m = marketPrice(id, col);
          return `<td class="num" ${L}>${m != null ? `<span class="editable" ${editAttrs(id, col)}>${priceTag(col, m, false, "", digits(m))}</span>` : '<span class="p na">—</span>'}</td>`;
        }
        if (r.price.source === "est") {
          return `<td class="num" ${L} title="${esc(estTitle(r.price.est))}"><input class="price-input inline est-in" type="number" min="0" inputmode="numeric" placeholder="≈ ${fmt(r.unit)}" data-both="${id}" aria-label="Cena ${esc(it.name)}"></td>`;
        }
        const fb = r.price.source === "fallback";
        const title = r.low != null ? ` title="skup po ${fmt(r.low)} to za mało (dużo poniżej kosztu craftu), użyto ceny z rynku"` : fb ? ` title="brak ceny ${COL_LABEL[col]} — użyto ceny z drugiej kolumny · kliknij, aby zmienić"` : "";
        return `<td class="num" ${L}${title}><span class="p best ${col} ${fb ? "fallback" : ""} editable" ${editAttrs(id, col)}>${fmt(r.unit, digits(r.unit))}</span></td>`;
      };
      const sumCell = (col, sep = "") => {
        const r = act[col], L = `data-label="Suma ${col === "buy" ? "skup" : "kupno"}"`;
        if (!r) return `<td class="num dim ${sep}" ${L}>·</td>`;
        if (r.decision === "missing") return `<td class="num muted ${sep}" ${L}>—</td>`;
        return `<td class="num ${sep} ${fromShop(r) ? "c-shop" : "c-" + col}" ${L}>${r.est ? estMark : ""}${fmt(r.unit * q)}</td>`;
      };
      const missingAll = (!act.buy || act.buy.decision === "missing") && (!act.sell || act.sell.decision === "missing")
        && (act.buy || act.sell);
      const priceCells = missingAll
        ? `<td class="num rt-span2" colspan="2" data-label="Cena"><input class="price-input inline" type="number" min="0" inputmode="numeric" placeholder="wpisz cenę" data-both="${id}"></td>`
        : marketCell("buy") + marketCell("sell");
      const mode = state.modes[id];
      const modeBtn = hasRecipe
        ? `<button class="mode-btn ${mode || ""}" data-mode="${id}" title="auto: taniej; kup: zawsze kupuj; craft: zawsze craftuj">${mode === "buy" ? "kup" : mode === "craft" ? "craft" : "auto"}</button>`
        : "";
      rows.push(`<tr class="${depth ? "child" : ""}">
        <td class="rt-main"><div class="tree-name" style="padding-left:${depth * 18}px">
          ${expandable ? `<button class="toggle" data-path="${path}" aria-expanded="${open}" aria-label="Składniki: ${esc(it.name)}">${open ? "▾" : "▸"}</button>` : '<span class="toggle leaf"></span>'}
          ${iconHtml(it)}<span class="${hasRecipe ? "linkish" : ""}" ${hasRecipe ? `data-product="${id}" title="Otwórz recepturę"` : ""}>${esc(it.name)}</span>${modeBtn}
        </div></td>
        <td class="num" data-label="Ilość">${fmtQty(Math.round(q * 100) / 100)}</td>
        ${shopCell()}
        ${priceCells}
        ${sumCell("buy", "sep")}
        ${sumCell("sell")}
      </tr>`);
    });
    return rows.join("");
  }

  const priceMemo = new Map(); // costs behind the notes in the price tables, dropped by invalidate()
  function priceRow(id, extra = "") {
    const it = state.items[id] || { name: id };
    const m = state.market[id];
    const o = state.overrides[id] || {};
    const val = (col) => { const v = marketPrice(id, col); return v == null ? "" : v; };
    // no price at all and not craftable: show what the calculator assumes
    const ph = (col) => {
      const e = marketPrice(id, "buy") == null && marketPrice(id, "sell") == null && !state.byProduct.has(id) ? estimate(id, col) : null;
      return e ? `placeholder="≈ ${fmt(e.value)}" title="${esc(estTitle(e))}"` : 'placeholder="—"';
    };
    const over = (col) => (Object.prototype.hasOwnProperty.call(o, col) ? "overridden" : "");
    const shop = shopPrice(id);
    const craftable = state.byProduct.has(id);
    const eff = craftable ? evalItem(id, "buy", priceMemo) : null;
    return `<tr>
      <td class="rt-main"><div class="tree-name">${iconHtml(it)}<span class="${craftable ? "linkish" : ""}" ${craftable ? `data-product="${id}"` : ""}>${esc(it.name)}${m?.alias ? ` <span class="muted small">(${esc(m.alias)})</span>` : ""}</span></div></td>
      <td class="num" data-label="Skup"><input class="price-input ${over("buy")}" type="number" min="0" inputmode="numeric" data-price="${id}" data-col="buy" aria-label="Skup ${esc(it.name)}" value="${val("buy")}" ${ph("buy")}>${eff?.low != null ? `<div class="town" title="Skup dużo poniżej kosztu craftu. Wpisz własną cenę, żeby jej użyć.">za niska, liczymy ${fmt(eff.unit)}</div>` : ""}</td>
      <td class="num" data-label="Kupno"><input class="price-input ${over("sell")}" type="number" min="0" inputmode="numeric" data-price="${id}" data-col="sell" aria-label="Kupno ${esc(it.name)}" value="${val("sell")}" ${ph("sell")}></td>
      ${extra}
      <td class="num rt-wide" data-label="NPC">${shop ? `<label class="check shop-check" title="${shopTowns(id) ? `Sklep NPC: ${esc(townsTitle(id))}` : "Zaznacz, jeśli item można kupić u NPC"}"><span class="c-shop">${fmt(shop)}</span> <input type="checkbox" data-shop="${id}" ${inShop(id) ? "checked" : ""}> w sklepie</label>${townSelect(id)}` : '<span class="muted">—</span>'}</td>
      <td class="num">${Object.keys(o).some((k) => k !== "shop" && k !== "town") ? `<button class="link-btn" data-reset="${id}">reset</button>` : ""}</td>
    </tr>`;
  }

  /** Town picker for items sold in several town shops (the markup differs per town). */
  function townSelect(id) {
    const towns = shopTowns(id);
    if (!towns || towns.length < 2) return towns ? `<div class="muted small">${esc(towns[0].town)}</div>` : "";
    const pick = state.overrides[id]?.town || "";
    const cheapest = towns.reduce((a, b) => (townPrice(id, b) < townPrice(id, a) ? b : a));
    return `<select class="town-select" data-town="${id}" aria-label="Miasto sklepu dla ${esc(itemName(id))}">
      <option value="" ${pick ? "" : "selected"}>domyślnie: ${esc(cheapest.town)}${cheapest.lux ? "" : ` +${cheapest.rate || 0}%`}</option>
      ${towns.map((t) => `<option value="${esc(t.town)}" ${pick === t.town ? "selected" : ""}>${esc(t.town)}${t.lux ? "" : ` +${t.rate || 0}%`}</option>`).join("")}
    </select>`;
  }

  function ingredientPriceTable(recipe, memo) {
    const ids = new Set([recipe.productId]);
    walkTree(recipe, memo, (id) => { if (id !== ADENA_ID) ids.add(id); });
    const sorted = [...ids].sort((a, b) => (a === recipe.productId ? -1 : b === recipe.productId ? 1 : itemName(a).localeCompare(itemName(b))));
    return `<table class="grid rtable" style="--cols:2">
      <thead><tr><th>Item</th><th class="num grp-buy">Skup</th><th class="num grp-sell">Kupno</th><th class="num grp-shop">NPC</th><th></th></tr></thead>
      <tbody>${sorted.map((id) => priceRow(id)).join("")}</tbody>
    </table>`;
  }

  // ---------- prices view ----------
  /** Listings that look like typos: asked 3x more than both the buy orders and the last sale. */
  function suspicious() {
    const ok = new Set(state.opts.okPrices || []);
    return Object.entries(state.market).filter(([id, m]) => m.sell && m.buy && m.last && m.sell > 3 * m.buy && m.sell > 3 * m.last
      && !("sell" in (state.overrides[id] || {})) && !ok.has(`${id}:${m.sell}`))
      .sort((a, b) => b[1].sell / b[1].last - a[1].sell / a[1].last);
  }
  function renderPricesSide() {
    const rows = catalogRows(), miss = missingPrices(rows), sus = suspicious();
    $("#prices-side").innerHTML = `<section class="panel"><h2>${miss.length ? `Brakuje ${miss.length} ${plural(miss.length, "ceny", "cen", "cen")}` : "Nie brakuje cen"}</h2>
      ${miss.length ? `<div>${miss.slice(0, 12).map(([id, n]) => `<label class="missing-item"><span class="mi-name">${esc(itemName(id))}<span class="muted small">blokuje ${items_(n)}</span></span>
        <input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${id}" aria-label="Cena ${esc(itemName(id))}"></label>`).join("")}</div>
        <p class="muted small" style="margin-top:10px">Cena trafia do skupu i kupna.</p>` : `<p class="muted">Każdy item ma pełny koszt.</p>`}</section>
      ${sus.length ? `<section class="panel bad"><h2>${sus.length === 1 ? "Ta cena wygląda na błąd" : "Te ceny wyglądają na błąd"}</h2>${sus.slice(0, 5).map(([id, m]) => `<div class="sus">
        <div class="item-cell">${iconHtml(state.items[id])}<div><div class="item-name">${esc(itemName(id))}: kupno ${fmt(m.sell)}</div><div class="item-sub">skup ${fmt(m.buy)}, ostatnia cena ${fmt(m.last)}</div></div></div>
        <div class="chips"><button class="btn primary" data-fix="${id}" data-v="${m.last}">Użyj ${fmt(m.last)}</button><button class="btn" data-fix="${id}">Zostaw ${fmt(m.sell)}</button></div></div>`).join("")}</section>` : ""}`;
  }
  function renderPrices() {
    renderPricesSide();
    const q = norm($("#price-search").value || "");
    const ids = new Set([...Object.keys(state.market), ...Object.keys(state.overrides)]);
    if (q) for (const id of Object.keys(state.items)) ids.add(id);
    const rows = [...ids]
      .filter((id) => state.items[id])
      .filter((id) => !q || norm(state.items[id].name + " " + (state.market[id]?.alias || "")).includes(q))
      .sort((a, b) => (state.market[a] ? 0 : 1) - (state.market[b] ? 0 : 1) || state.items[a].name.localeCompare(state.items[b].name))
      .slice(0, 300);
    $("#prices-table tbody").innerHTML = rows.map((id) => {
      const m = state.market[id];
      const ch = m?.change;
      return priceRow(id, `<td class="num ${ch > 0 ? "pos" : ch < 0 ? "neg" : "muted"}" data-label="Zmiana">${ch != null ? fmt(ch, 2) + "%" : "—"}</td>
        <td class="num" data-label="Ostatnia">${fmt(m?.last)}</td>`);
    }).join("") || `<tr><td colspan="7" class="empty-row rt-main">Brak itemów.</td></tr>`;
  }

  // ---------- trading (#handel) ----------
  const TRADE_MIN = 0.03; // a smaller margin is not worth the effort
  const TRADE_SPIKE = 2;  // asked this many times more than before: may be a single odd listing
  const TRADE_FALL = -5;  // % in two weeks: the price may fall further before you resell
  const DEMAND = { high: "wysoki", mid: "średni", few: "mało danych", low: "niski" };
  const tradeOpt = (key, def) => { const v = Number(state.opts[key] ?? def); return v >= 0 ? v / 100 : def / 100; };

  /**
   * Estimated demand 0..1 from the price history (statsOf in history.js): how often the cheapest offers
   * went up (someone probably bought the cheaper ones) and buy orders were outbid, and how many items need the material.
   */
  function demandOf(id) {
    const used = state.usedIn.get(id)?.size || 0;
    const s = state.market[id]?.stats || { readings: 0, sold: 0, wanted: 0, typSell: null, trend: null };
    const steps = Math.max(1, s.readings - 1);
    // without real buy orders only the offers tell anything
    const pace = Math.min(1, (s.wanted ? (s.sold + s.wanted) / 2 : s.sold) / steps / 0.5);
    const score = used ? 0.5 * Math.min(1, Math.log2(1 + used) / 7) + 0.5 * pace : 0.75 * pace;
    const few = s.readings < 6;
    return Object.assign({}, s, { used, score: few ? score / 2 : score, level: few ? "few" : score >= 0.7 ? "high" : score >= 0.4 ? "mid" : "low" });
  }
  /** Material cost of crafting one `id` with skup prices; null when it cannot be crafted or a price is missing or estimated. */
  function matsCost(id, memo) {
    const rec = bestRecipe(id), c = rec && craftCost(rec, "buy", memo);
    return c && c.unit && !c.missing && !c.est ? c.unit : null;
  }

  /** Every priced item sorted into: flip (resell), bid (place your own buy order), craft (craft and sell), avoid. */
  function tradeRows() {
    const memo = new Map(), out = { flip: [], bid: [], craft: [], avoid: [] };
    const fb = tradeOpt("feeBuy", 5), fs = tradeOpt("feeSell", 5), want = tradeOpt("tradeWant", 15);
    for (const id of new Set([...Object.keys(state.market), ...Object.keys(state.overrides)])) {
      const it = state.items[id], buy = marketPrice(id, "buy"), sell = marketPrice(id, "sell");
      if (!it || !sell) continue;
      const m = state.market[id] || {}, own = state.overrides[id] || {};
      const demand = demandOf(id), craft = matsCost(id, memo);
      // count on the usual offer when the current one is above it, unless buyers already pay that much;
      // your own price is taken as it is
      const sellAt = !("sell" in own) && demand.typSell > (buy || 0) ? Math.min(sell, demand.typSell) : sell;
      const income = sellAt * (1 - fs);
      const row = (cost, more) => {
        const net = income - cost, roi = net / cost;
        return Object.assign({ id, it, buy, sell, sellAt, net, roi, demand, craft, max: income / (1 + fb),
          pick: Math.min(roi, 0.3) * demand.score * (demand.trend < TRADE_FALL ? 0.6 : 1) }, more);
      };
      const avoid = (why) => out.avoid.push(row((buy || sell) * (1 + fb), { why }));
      if (!("sell" in own) && sell > TRADE_SPIKE * (demand.typSell || m.last || sell)) {
        avoid(`Sprzedaż skoczyła z ${fmt(demand.typSell || m.last)} na ${fmt(sell)}. To może być pojedyncza oferta.`);
        continue;
      }
      if (craft != null) {
        const c = row(craft * (1 + fb), { cost: craft * (1 + fb) });
        if (c.roi >= TRADE_MIN) out.craft.push(c);
      }
      if (!buy) continue;
      if (demand.readings > 5 && !demand.sold && !demand.wanted && !("sell" in own) && !("buy" in own)) {
        avoid("Przez 30 dni cena nie wzrosła ani razu, więc raczej nikt tym nie handluje.");
        continue;
      }
      // half of the NPC price is what the table holds until someone places a real order
      const unreal = !("buy" in own) && (evalItem(id, "buy", memo).low != null || (it.price && Math.abs(buy - it.price / 2) <= it.price * 0.02));
      if (unreal && buy < row(0).max) {
        if (demand.readings > 5 && demand.sold < 2 && !("sell" in own)) {
          avoid(`Oferta po ${fmt(sell)} wygląda kusząco, ale przez 30 dni cena wzrosła najwyżej raz. Nie widać, żeby ktoś kupował.`);
          continue;
        }
        const bid = income / (1 + want) / (1 + fb);
        out.bid.push(row(bid * (1 + fb), { bid }));
        continue;
      }
      const r = row(buy * (1 + fb));
      if (r.roi >= TRADE_MIN) out.flip.push(r);
      else avoid(r.net < 0 ? `Po opłatach tracisz ${fmt(-r.roi * 100, 1)}%.` : `Po opłatach zostaje tylko ${fmt(r.roi * 100, 1)}%.`);
    }
    const key = { roi: "roi", net: "net" }[state.opts.tradeSort] || "pick";
    for (const k of ["flip", "bid", "craft"]) out[k].sort((a, b) => b[key] - a[key] || b.demand.used - a.demand.used);
    out.avoid.sort((a, b) => b.demand.used - a.demand.used);
    return out;
  }

  function renderTrade() {
    for (const [sel, key, def] of [["#fee-buy", "feeBuy", 5], ["#fee-sell", "feeSell", 5], ["#trade-want", "tradeWant", 15]]) $(sel).value = state.opts[key] ?? def;
    $("#trade-sort").value = state.opts.tradeSort || "pick";
    const t = tradeRows();
    const name = (r) => `<td class="rt-main"><div class="item-cell">${iconHtml(r.it)}<div><span class="item-name${state.byProduct.has(r.id) ? ` linkish" data-product="${r.id}` : ""}">${esc(r.it.name)}</span>${state.market[r.id]?.name ? `<div class="town"><a href="${histHref(state.market[r.id].name)}">wykres ceny</a></div>` : ""}</div></div></td>`;
    const price = (r, col, label) => `<td class="num" data-label="${label}"><span class="editable" ${editAttrs(r.id, col)}>${fmt(marketPrice(r.id, col))}</span>${col === "sell" && r.sellAt < r.sell ? `<div class="town" title="Zwykła cena z ostatnich 14 dni. Z niej liczymy zysk.">zwykle ${fmt(r.sellAt)}</div>` : ""}</td>`;
    const num = (label, v, cls = "") => `<td class="num ${cls}" data-label="${label}">${v}</td>`;
    const gain = (r) => num("Zysk za szt.", `<b>${fmtSigned(r.net)}</b>`, r.net > 0 ? "pos" : "neg") + num("Marża", `${fmt(r.roi * 100, 1)}%`);
    const demand = (r) => {
      const d = r.demand;
      const how = [d.used ? `w ${fmt(d.used)} ${plural(d.used, "itemie", "itemach", "itemach")}` : "",
        d.readings > 1 ? `sprzedaż w górę ${d.sold}×${d.wanted ? `, skup w górę ${d.wanted}×` : ""}` : ""].filter(Boolean).join(", ");
      const tip = d.readings > 1 ? ` title="Z ${d.readings} odczytów tabeli w ostatnich 30 dniach. Sprzedaż w górę: tańsze oferty zniknęły, pewnie ktoś je kupił. Skup w górę: kupujący się przebijają."` : "";
      const trend = d.trend && Math.abs(d.trend) >= 3 ? ` <span class="${d.trend > 0 ? "pos" : "neg"} small">cena ${d.trend > 0 ? "rośnie" : "spada"} ${fmt(Math.abs(d.trend), 1)}%</span>` : "";
      return `<td data-label="Popyt" class="rt-wide"${tip}><span class="demand ${d.level}">${DEMAND[d.level]}</span>${trend}<div class="town">${how}</div></td>`;
    };
    const table = (heads, rows) => `<div class="table-scroll"><table class="grid rtable trade" style="--cols:3">
      <thead><tr><th>Item</th>${heads.map(([h, tip]) => `<th class="num"${tip ? ` title="${tip}"` : ""}>${h}</th>`).join("")}<th>Popyt</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
    const part = (title, text, rows, html) => `<section><h2>${title}</h2><p class="muted trade-lead">${text}</p>${rows.length ? html() : '<p class="panel muted">Teraz nic się tu nie opłaca.</p>'}</section>`;

    $("#trade-body").innerHTML =
      part("Skupuj i odsprzedawaj", "Wystaw skup trochę powyżej najwyższego, a potem sprzedaj trochę poniżej najtańszej oferty. Zacznij od małej partii.", t.flip, () => table(
        [["Skup"], ["Sprzedaż"], ["Zysk za szt."], ["Marża"], ["Skup najwyżej za", "Przy tej cenie skupu wychodzisz na zero"]],
        t.flip.map((r) => `<tr>${name(r)}${price(r, "buy", "Skup")}${price(r, "sell", "Sprzedaż")}${gain(r)}${num("Skup najwyżej za", fmt(Math.floor(r.max)))}${demand(r)}</tr>`)))
      + part("Wystaw własny skup", `Skup w tabeli jest tu nierealnie niski. Proponujemy cenę, przy której zarabiasz ${fmt(tradeOpt("tradeWant", 15) * 100, 1)}%. Jeśli jest poniżej kosztu craftu, chętnych do sprzedaży może być mało.`, t.bid, () => table(
        [["Twój skup"], ["Sprzedaż"], ["Zysk za szt."], ["Marża"], ["Koszt craftu", "Materiały kupione przez skup"]],
        t.bid.map((r) => `<tr>${name(r)}${num("Twój skup", `<b class="c-buy">${fmt(r.bid)}</b><div class="town">w tabeli ${fmt(r.buy)}</div>`)}${price(r, "sell", "Sprzedaż")}${gain(r)}${num("Koszt craftu", fmt(r.craft))}${demand(r)}</tr>`)))
      + part("Scraftuj na sprzedaż", "Materiały przez skup, gotowy item na rynek. Koszt zawiera opłatę od kupna.", t.craft, () => table(
        [["Koszt"], ["Sprzedaż"], ["Zysk za szt."], ["Marża"]],
        t.craft.map((r) => `<tr>${name(r)}${num("Koszt", fmt(r.cost))}${price(r, "sell", "Sprzedaż")}${gain(r)}${demand(r)}</tr>`)))
      + (t.avoid.length ? `<details class="panel" data-fold="avoid" ${state.folds.has("avoid") ? "open" : ""}><summary><h2>Omijaj</h2><span class="muted small">${items_(t.avoid.length)}, które kuszą albo są popularne, ale nie zarabiają</span></summary>
        <div>${t.avoid.map((r) => `<div class="avoid">${iconHtml(r.it)}<div><b>${esc(r.it.name)}</b><div class="muted small">${r.why}</div></div></div>`).join("")}</div></details>` : "");
  }

  // ---------- price history (#historia, #historia=<name>) ----------
  const HIST_API = "/api/history"; // everything recorded in the database (api/history.js)
  const HIST_GAP = 4 * 86400000;   // no reading for longer: the line is dashed, the price in between is not known
  const HIST_RANGES = [[14, "2 tygodnie"], [30, "Miesiąc"], [90, "3 miesiące"], [0, "Wszystko"]];
  const HIST_COLS = [["sell", "Sprzedaż"], ["buy", "Skup"]];
  const hist = { log: null, saved: false, loading: null, error: false, item: null, q: "" };

  function loadHistory() {
    const read = async () => {
      try {
        const r = await fetch(HIST_API, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`${HIST_API} HTTP ${r.status}`);
        const d = await r.json();
        return { log: { readings: d.readings, items: d.items }, saved: d.saved };
      } catch (e) {
        console.warn("price history unavailable, using the short one from the table", e);
        const r = await fetch(MARKET_URL, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`${MARKET_URL} HTTP ${r.status}`);
        return { log: PriceHistory.fromMarket(await r.json()), saved: false };
      }
    };
    hist.error = false;
    hist.loading = read().then((d) => Object.assign(hist, d), (e) => { console.error(e); hist.error = true; })
      .then(() => { hist.loading = null; if (state.view === "history") { renderHistory(); updateTabs(); } });
  }

  const histHref = (name) => "#historia=" + encodeURIComponent(name);
  const histDay = (t, more) => new Date(t).toLocaleDateString("pl-PL",
    Object.assign({ day: "numeric", month: "short" }, String(t).length === 10 ? { timeZone: "UTC" } : {}, more));
  /** Change in % over the points, by the offers (by the buy orders when there are none). */
  function histChange(pts) {
    const col = pts.some((p) => p.sell != null) ? "sell" : "buy";
    const known = pts.filter((p) => p[col] != null);
    return known.length > 1 && known[0][col] ? (known[known.length - 1][col] / known[0][col] - 1) * 100 : null;
  }
  const histRange = () => Number(state.opts.histRange ?? 30);
  /** Points of one item in the chosen period. */
  function histPoints(name) {
    const all = PriceHistory.seriesOf(hist.log, name), days = histRange();
    const end = Date.parse(hist.log.readings[hist.log.readings.length - 1]);
    return days ? all.filter((p) => p.ms >= end - days * 86400000) : all;
  }
  const changeHtml = (ch) => (ch == null ? '<span class="muted">—</span>'
    : `<span class="${ch >= 0.05 ? "pos" : ch <= -0.05 ? "neg" : "muted"}">${ch >= 0.05 ? "+" : ""}${fmt(ch, 1)}%</span>`);

  /** Scales for a w × h plot. A nearly flat price stays nearly flat instead of filling the whole height. */
  function histScale(pts, w, h) {
    const vals = pts.flatMap((p) => [p.buy, p.sell]).filter((v) => v != null);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    const pad = Math.max((hi - lo) * 0.08, hi * 0.1 - (hi - lo), 1) / 2;
    lo = Math.max(0, lo - pad); hi += pad;
    const t0 = pts[0].ms, span = pts[pts.length - 1].ms - t0;
    return { lo, hi, t0, span, x: (ms) => (span ? ((ms - t0) / span) * w : w / 2), y: (v) => h - ((v - lo) / (hi - lo)) * h };
  }
  /** SVG paths of both prices: solid between readings, dashed where the table was not read for days. */
  function histLines(pts, s) {
    return HIST_COLS.slice().reverse().map(([col]) => {
      let solid = "", gap = "", prev = null, drawn = false;
      for (const p of pts) {
        if (p[col] == null) { prev = null; continue; }
        const at = `${s.x(p.ms).toFixed(1)} ${s.y(p[col]).toFixed(1)}`;
        if (prev && p.ms - prev.ms > HIST_GAP) { gap += `M${prev.at}L${at}`; drawn = false; }
        solid += prev && drawn ? `L${at}` : prev && p.ms - prev.ms <= HIST_GAP ? `M${prev.at}L${at}` : "";
        drawn = !!prev && p.ms - prev.ms <= HIST_GAP;
        prev = { ms: p.ms, at };
      }
      return (gap ? `<path class="hl ${col} gap" d="${gap}"/>` : "") + (solid ? `<path class="hl ${col}" d="${solid}"/>` : "");
    }).join("");
  }
  const histKey = (col) => `<i class="hkey ${col}"></i>`;

  function renderHistory() {
    const names = hist.log ? Object.keys(hist.log.items).filter((n) => state.marketIds.has(n)) : [];
    const one = names.includes(hist.item) ? hist.item : null;
    $("#hist-search").classList.toggle("hidden", !!one);
    $("#hist-sort").classList.toggle("hidden", !!one);
    $("#hist-sort").value = state.opts.histSort || "name";
    const readings = hist.log?.readings || [];
    const days = readings.length ? (Date.parse(readings[readings.length - 1]) - Date.parse(readings[0])) / 86400000 : 0;
    $("#hist-range").innerHTML = HIST_RANGES.filter(([d]) => !d || d < days || d === histRange()).map(([d, label]) =>
      `<button class="chip-btn ${d === histRange() ? "active" : ""}" data-hist-range="${d}" aria-pressed="${d === histRange()}">${label}</button>`).join("");
    $("#hist-note").textContent = readings.length
      ? `${hist.saved ? "Dane z naszej bazy" : "Baza jest teraz niedostępna, więc to krótka historia z samej tabeli"}: ${readings.length} ${plural(readings.length, "odczyt", "odczyty", "odczytów")} tabeli od ${histDay(readings[0], { year: "numeric" })}, ostatni ${histDay(readings[readings.length - 1], { year: "numeric" })}. `
        + "Sprzedaż to najtańsza oferta, skup to najwyższa oferta kupna. Linia przerywana: w tym czasie nie ma odczytów. Twoje własne ceny nie zmieniają wykresów."
      : "";
    if (!one) {
      $("#hist-head").innerHTML = `<div class="page-head"><div><h1 class="h1">Historia cen</h1><p class="muted">Jak zmieniały się ceny na rynku. Kliknij item, żeby zobaczyć duży wykres.</p></div>
        <div class="hlegend">${HIST_COLS.map(([c, l]) => `<span>${histKey(c)}${l}</span>`).join("")}</div></div>`;
    }
    if (!hist.log) {
      if (!hist.loading && !hist.error) loadHistory();
      $("#hist-body").innerHTML = hist.error
        ? '<div class="panel">Nie udało się wczytać historii cen. <button class="btn" data-hist-retry>Spróbuj ponownie</button></div>'
        : '<p class="panel muted">Wczytuję historię cen…</p>';
      return;
    }
    if (one) renderHistoryItem(one, names); else renderHistoryList(names);
  }

  function renderHistoryList(names) {
    const q = norm(hist.q), sort = state.opts.histSort || "name";
    const rows = names.map((name) => {
      const id = state.marketIds.get(name), pts = histPoints(name);
      return { name, id, it: state.items[id], pts, ch: histChange(pts), demand: demandOf(id) };
    }).filter((r) => r.pts.length && (!q || norm(`${r.it.name} ${r.name} ${state.market[r.id]?.alias || ""}`).includes(q)));
    const by = { up: (r) => -(r.ch ?? -1e9), down: (r) => r.ch ?? 1e9, demand: (r) => -r.demand.score }[sort];
    rows.sort((a, b) => (by ? by(a) - by(b) : 0) || a.it.name.localeCompare(b.it.name));
    $("#hist-body").innerHTML = rows.length ? `<div class="cards-grid hist-grid">${rows.map((r) => {
      const now = r.pts[r.pts.length - 1];
      return `<a class="icard hcard" href="${histHref(r.name)}">
        <span class="item-cell">${iconHtml(r.it)}<b>${esc(r.it.name)}</b></span>
        ${r.pts.length > 1 ? `<svg viewBox="0 0 240 64" preserveAspectRatio="none" aria-hidden="true">${histLines(r.pts, histScale(r.pts, 240, 64))}</svg>` : '<span class="hempty muted small">Jeden odczyt w tym okresie</span>'}
        <span class="hvals"><span><small>${histKey("sell")}Sprzedaż</small><b>${fmt(now.sell)}</b></span><span><small>${histKey("buy")}Skup</small><b>${fmt(now.buy)}</b></span>
          <span><small>Zmiana</small>${changeHtml(r.ch)}</span></span></a>`;
    }).join("")}</div>` : '<p class="panel muted">Brak itemów o takiej nazwie.</p>';
  }

  function renderHistoryItem(name, names) {
    const id = state.marketIds.get(name), it = state.items[id], pts = histPoints(name), all = PriceHistory.seriesOf(hist.log, name);
    const now = all[all.length - 1], d = demandOf(id);
    const list = names.map((n) => [n, state.items[state.marketIds.get(n)].name]).sort((a, b) => a[1].localeCompare(b[1]));
    $("#hist-head").innerHTML = `<div class="crumbs"><span><a href="#historia">Historia cen</a> / ${esc(it.name)}</span></div>
      <div class="page-head hist-title"><div class="item-cell">${iconHtml(it, "lg")}<div><h1 class="h1">${esc(it.name)}</h1>
        ${state.byProduct.has(id) ? `<span class="linkish" data-product="${id}">Zobacz koszt craftu</span>` : ""}</div></div>
        <label class="inline-field">Pokaż inny item <select id="hist-pick">${list.map(([n, label]) => `<option value="${esc(n)}" ${n === name ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label></div>`;
    const sells = pts.map((p) => p.sell).filter((v) => v != null);
    const tile = (label, value, more = "") => `<div class="panel htile"><span class="muted small">${label}</span><b>${value}</b><span class="muted small">${more}</span></div>`;
    const changes = all.map((p, i) => [p, all[i - 1]]).filter(([p, b]) => p.ms >= (pts[0]?.ms ?? Infinity) && (!b || b.sell !== p.sell || b.buy !== p.buy)).reverse();
    const cell = (label, v, before) => `<td class="num" data-label="${label}">${fmt(v)}${before != null && v != null && before !== v && before ? `<div class="small">${changeHtml((v / before - 1) * 100)}</div>` : ""}</td>`;
    $("#hist-body").innerHTML = `
      <div class="htiles">
        ${tile(histKey("sell") + "Sprzedaż teraz", fmt(now.sell), `w tym okresie ${changeHtml(histChange(pts))}`)}
        ${tile(histKey("buy") + "Skup teraz", fmt(now.buy), now.buy && now.sell ? `${fmt((now.sell / now.buy - 1) * 100, 1)}% do sprzedaży` : "")}
        ${tile("Sprzedaż w tym okresie", sells.length ? `${fmt(Math.min(...sells))} – ${fmt(Math.max(...sells))}` : "—", d.typSell ? `zwykle ${fmt(d.typSell)} (14 dni)` : "")}
        ${tile("Popyt (szacunek)", `<span class="demand ${d.level}">${DEMAND[d.level]}</span>`, `sprzedaż w górę ${d.sold}×, skup ${d.wanted}× w 30 dni`)}
      </div>
      <section class="panel hchart-panel">
        <div class="hlegend">${HIST_COLS.map(([c, l]) => `<span>${histKey(c)}${l}</span>`).join("")}</div>
        <div class="hchart" id="hist-chart"></div>
      </section>
      <section><h2 class="hist-h2">Kiedy zmieniła się cena</h2>
        ${changes.length ? `<div class="table-scroll"><table class="grid rtable" style="--cols:3"><thead><tr><th>Data</th><th class="num">Sprzedaż</th><th class="num">Skup</th></tr></thead>
        <tbody>${changes.map(([p, b]) => `<tr><td data-label="Data">${histDay(p.t, { year: "numeric" })}${b ? "" : '<div class="muted small">pierwszy odczyt</div>'}</td>${cell("Sprzedaż", p.sell, b?.sell)}${cell("Skup", p.buy, b?.buy)}</tr>`).join("")}</tbody></table></div>`
          : '<p class="panel muted">W tym okresie cena się nie zmieniła.</p>'}</section>`;
    drawHistory($("#hist-chart"), pts, it.name);
  }

  /** Round values for the price axis. */
  function niceTicks(lo, hi, n) {
    const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw));
    const step = Math.max(1, [1, 2, 5, 10].find((k) => k * p >= raw) * p), out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
    return out;
  }

  /** The large chart, drawn in real pixels, with a readout that follows the pointer, a finger or the arrow keys. */
  function drawHistory(box, pts, title) {
    if (pts.length < 2) { box.innerHTML = '<p class="muted">W tym okresie jest za mało odczytów na wykres. Wybierz dłuższy okres.</p>'; return; }
    const W = Math.max(260, box.clientWidth), H = W < 560 ? 250 : 340, left = 58, right = W < 560 ? 24 : 78, top = 12, bottom = 30;
    const w = W - left - right, h = H - top - bottom, s = histScale(pts, w, h), last = pts[pts.length - 1];
    const DAY = 86400000, step = Math.max(1, Math.ceil(s.span / DAY / Math.max(2, Math.floor(w / 90)))) * DAY;
    let grid = niceTicks(s.lo, s.hi, 5).map((v) => `<line class="hgrid" x1="0" x2="${w}" y1="${s.y(v).toFixed(1)}" y2="${s.y(v).toFixed(1)}"/><text class="hax" x="-10" y="${(s.y(v) + 4).toFixed(1)}" text-anchor="end">${fmt(v)}</text>`).join("");
    for (let t = Math.floor(last.ms / DAY) * DAY; t >= s.t0; t -= step) {
      grid += `<text class="hax" x="${s.x(t).toFixed(1)}" y="${h + 22}" text-anchor="middle">${histDay(new Date(t).toISOString().slice(0, 10))}</text>`;
    }
    const apart = right > 60 && last.sell != null && last.buy != null && Math.abs(s.y(last.sell) - s.y(last.buy)) >= 16;
    const ends = HIST_COLS.filter(([c]) => last[c] != null).map(([c, l]) => `<circle class="hdot ${c}" cx="${w}" cy="${s.y(last[c]).toFixed(1)}" r="4.5"/>`
      + (apart ? `<text class="hend" x="${w + 11}" y="${(s.y(last[c]) + 4).toFixed(1)}">${l}</text>` : "")).join("");
    box.innerHTML = `<svg width="${W}" height="${H}" tabindex="0" role="img" aria-label="Wykres ceny: ${esc(title)}. Strzałki w lewo i w prawo przechodzą po odczytach.">
      <g transform="translate(${left} ${top})">${grid}${histLines(pts, s)}${ends}<g class="hcross" style="display:none"><line y1="0" y2="${h}"/>${HIST_COLS.map(([c]) => `<circle class="hdot ${c}" r="5"/>`).join("")}</g></g></svg>
      <div class="htip" role="status" hidden></div>`;
    const svg = $("svg", box), cross = $(".hcross", box), tip = $(".htip", box);
    let at = -1;
    const point = (i) => {
      at = Math.min(pts.length - 1, Math.max(0, i));
      const p = pts[at], x = s.x(p.ms);
      cross.style.display = "";
      $("line", cross).setAttribute("x1", x); $("line", cross).setAttribute("x2", x);
      for (const [c] of HIST_COLS) {
        const dot = $(".hdot." + c, cross);
        dot.style.display = p[c] == null ? "none" : "";
        if (p[c] != null) { dot.setAttribute("cx", x); dot.setAttribute("cy", s.y(p[c])); }
      }
      tip.innerHTML = `<div class="muted small">${histDay(p.t, { year: "numeric" })}</div>${HIST_COLS.map(([c, l]) => `<div>${histKey(c)}<b>${fmt(p[c])}</b> <span class="muted">${l}</span></div>`).join("")}`;
      tip.hidden = false;
      const tw = tip.offsetWidth, px = left + x;
      tip.style.left = Math.max(0, px + 14 + tw > W ? px - 14 - tw : px + 14) + "px";
    };
    const hide = () => { at = -1; cross.style.display = "none"; tip.hidden = true; };
    const follow = (e) => {
      const x = e.clientX - svg.getBoundingClientRect().left - left;
      let best = 0;
      pts.forEach((p, i) => { if (Math.abs(s.x(p.ms) - x) < Math.abs(s.x(pts[best].ms) - x)) best = i; });
      point(best);
    };
    svg.addEventListener("pointermove", follow);
    svg.addEventListener("pointerdown", follow);
    svg.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") hide(); }); // after a tap the readout stays
    svg.addEventListener("focus", () => { if (at < 0 && svg.matches(":focus-visible")) point(pts.length - 1); });
    svg.addEventListener("blur", hide);
    svg.addEventListener("keydown", (e) => {
      const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: pts.length - 1 }[e.key];
      if (to == null) return;
      e.preventDefault();
      point(to);
    });
  }

  // ---------- crystallization view ----------
  const cryView = Object.assign({ grade: "", src: "", q: "", incomplete: false }, load(LS_CRY, {}));
  const CRY_SRC_LABEL = { shop: "Sklep NPC", dual: "Dual (Blacksmith)", craft: "Craft", market: "Rynek" };
  let cryCache = null;

  /** Every crystallizable item with its cheapest source and price per crystal. */
  function crystalRows() {
    if (cryCache) return cryCache;
    const memo = new Map();
    const rows = [];
    for (const it of Object.values(state.items)) {
      const cry = crystalsOf(it);
      if (!cry) continue;
      const r = evalItem(it.id, "sell", memo);
      if (r.decision === "missing") continue; // no shop, no recipe, no market price: not obtainable here
      const src = r.decision === "craft" ? (r.recipe.kind === "dual" ? "dual" : "craft")
        : r.price.source === "shop" ? "shop" : "market";
      const market = priceFor(cry.id, "sell").value;
      const perCry = r.unit / cry.qty;
      rows.push({ it, cry, src, unit: r.unit, perCry, market, est: r.est,
        missing: r.missing + r.est, // estimates are too rough to recommend a purchase, so they count as incomplete
        town: src === "shop" ? townLabel(chosenTown(it.id) || { town: "" }) : null, recipe: r.recipe });
    }
    rows.sort((a, b) => (a.missing ? 1 : 0) - (b.missing ? 1 : 0) || a.perCry - b.perCry);
    cryCache = rows;
    return rows;
  }

  /** Crystal page: grade and amount, market vs plan, then every item of that grade by price per crystal. */
  function renderCrystals() {
    const all = crystalRows();
    const grades = GRADES.filter((g) => CRYSTAL_ID[g] && all.some((r) => r.it.grade === g));
    if (!grades.includes(crystalPage.grade) && grades.length) crystalPage.grade = grades[0];
    const g = crystalPage.grade, cid = CRYSTAL_ID[g], G = GRADE_LABEL[g];
    const market = priceFor(cid, "sell").value;

    $("#cry-steps").innerHTML = steps([
      ["Ile i jakie?", `<div class="cry-pick">
        ${grades.map((x) => { const b = bestCrystalRow(x); return `<a class="gbtn ${x === g ? "on" : ""}" href="#k=${x}" ${x === g ? 'aria-current="true"' : ""}>${iconHtml(state.items[CRYSTAL_ID[x]])}<span><b>Kryształ ${GRADE_LABEL[x]}</b><span class="muted small">${b ? `z itemów od ${fmt(b.perCry, 1)}` : "brak pełnych kosztów"}</span></span></a>`; }).join("")}
        <label class="plan-target"><input id="plan-target" type="number" min="1" max="${PLAN_MAX}" step="1" inputmode="numeric" value="${crystalPage.target}" aria-label="Liczba kryształów"> sztuk</label>
      </div>`],
      ["Co się opłaca", `<div id="plan-out"></div>
        <div class="plan-src"><span>Do krystalizacji bierz:</span>${Object.entries(PLAN_SRC).map(([s, label]) =>
          `<label class="check"><input type="checkbox" data-plan-src="${s}" ${crystalPage.off[s] ? "" : "checked"}> ${label}</label>`).join("")}</div>`],
    ]);
    renderPlan();

    $("#cry-title").textContent = `Najtańsze itemy na kryształ ${G}`;
    const q = norm(cryView.q || "");
    const ofGrade = all.filter((r) => r.it.grade === g);
    const base = ofGrade.filter((r) => cryView.incomplete || !r.missing)
      .filter((r) => !q || norm(r.it.name + " " + typeLabel(r.it)).includes(q));
    $("#cry-src-chips").innerHTML = chip("csrc", "", "Każde źródło", null, !cryView.src) +
      Object.keys(CRY_SRC_LABEL).map((s) => chip("csrc", s, CRY_SRC_LABEL[s], base.filter((r) => r.src === s).length, cryView.src === s)).join("");
    const rows = base.filter((r) => !cryView.src || r.src === cryView.src);
    const hidden = ofGrade.filter((r) => r.missing).length;
    $("#cry-meta").textContent = `${items_(rows.length)}, od najtańszego kryształu.` +
      (!cryView.incomplete && hidden ? ` Ukryte z niepełnym lub szacowanym kosztem: ${hidden}.` : "") +
      (state.opts.strategy !== "auto" ? ` Półprodukty: ${state.opts.strategy === "craft" ? "craftuj wszystko" : "kupuj gotowe"}.` : "");

    $("#cry-table tbody").innerHTML = rows.map((r) => {
      const diff = market != null ? r.perCry - market : null;
      const star = r.missing > r.est ? missStar : "", mark = r.est ? estMark : "";
      const rec = bestRecipe(r.it.id);
      return `<tr ${rec ? `data-cry-open="${r.it.id}"` : ""}>
        <td class="rt-main"><div class="item-cell">${iconHtml(r.it)}<div><div class="item-name">${rec ? `<a href="#r=${rec.id}">${esc(r.it.name)}</a>` : esc(r.it.name)}</div>
          <div class="item-sub">${esc(typeLabel(r.it))}</div></div></div></td>
        <td data-label="Skąd">${srcHtml(r)}</td>
        <td class="num" data-label="Kryształy">${fmt(r.cry.qty)}</td>
        <td class="num" data-label="Koszt">${mark}${fmt(r.unit)}${star}</td>
        <td class="num" data-label="Za kryształ">${mark}<b>${fmt(r.perCry, 1)}</b>${star}</td>
        <td data-label="Wobec rynku" class="num ${diff == null ? "muted" : diff <= 0 ? "pos" : "neg"}">${diff == null ? "—" : (diff > 0 ? "+" : "") + fmt(diff, 1)}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="6" class="empty-row rt-main">Brak itemów dla wybranych filtrów.</td></tr>`;

    $("#cry-incomplete").checked = cryView.incomplete;
    if (document.activeElement !== $("#cry-search")) $("#cry-search").value = cryView.q || "";
    save(LS_CRY, cryView);
  }

  function srcHtml(r) {
    if (r.src === "shop") return `<span class="tag shop">NPC</span> ${esc(r.town || "")}`;
    if (r.src === "dual") return `<span class="tag craft">dual</span> Blacksmith`;
    if (r.src === "craft") return `<span class="tag craft">craft</span> ${r.recipe?.rate < 100 ? `${r.recipe.rate}%` : ""}`;
    return `<span class="tag">rynek</span>`;
  }

  // ---------- armor sets ----------
  // The data has no set list, so sets are built from item names: pieces of one set share the words
  // left after dropping the slot words ("Karmian Tunic/Stockings/Gloves/Boots" -> "karmian",
  // "Tunic of Doom", "Boots of Doom" -> "doom"), within one grade. Every body type (heavy, light,
  // robe) gets its own set with the shared helmet, gloves and boots (+ shield for heavy). Pieces can be
  // switched off per set when the guess is wrong; the choice is saved in the browser.
  const setView = Object.assign({ grade: "", type: "", q: "", sort: "mix", off: {}, open: {} }, load(LS_SETS, {}));
  const SLOT_ORDER = ["chest", "onepiece", "legs", "helmet", "gloves", "boots", "shield"];
  const SLOT_NAME = { chest: "Góra", onepiece: "Full", legs: "Dół", helmet: "Hełm", gloves: "Rękawice", boots: "Buty", shield: "Tarcza" };
  const SET_TYPE = { heavy: "Heavy", light: "Light", magic: "Robe" };
  const SLOT_WORDS = new Set(("boots shoes gloves gauntlet gauntlets bracer hand helmet helm hood circlet cap headgear armet " +
    "shield aspis hoplon tunic robe rag stockings leggings gaiters breastplate mail shirt armor plate leather of the chain").split(" "));
  const SET_ALIAS = { "dark crystalline": "dark crystal" };
  let setCache = null;
  let setPageId = null; // set shown on its own page (#set=<id>)

  /** Slot and body type of an armor piece: {slot, type} or null (cloaks, tattoos, non-armor). */
  function armorSlot(it) {
    if (it.sub) {
      const [slot] = it.sub.split("-");
      return SLOT_ORDER.includes(slot) ? { slot, type: armorTypeOf(it.sub) } : null;
    }
    if (it.group !== "armor") return null;
    const n = it.name.toLowerCase(), leather = /leather/.test(n);
    if (/cloak|tattoo/.test(n)) return null;
    if (/\b(boots|shoes)\b/.test(n)) return { slot: "boots", type: "" };
    if (/\b(gloves|gauntlets?|bracer|hand)\b/.test(n)) return { slot: "gloves", type: "" };
    if (/\b(helmet|helm|hood|circlet|cap|headgear|armet)\b/.test(n)) return { slot: "helmet", type: "" };
    if (/\b(shield|aspis|hoplon|eldarake)\b/.test(n)) return { slot: "shield", type: "" };
    if (/\bstockings\b/.test(n)) return { slot: "legs", type: "magic" };
    if (/\b(leggings|gaiters)\b/.test(n)) return { slot: "legs", type: leather || /leggings/.test(n) ? "light" : "heavy" };
    if (/\btunic\b/.test(n)) return { slot: "chest", type: "magic" };
    if (/\b(robe|rag)\b/.test(n)) return { slot: "onepiece", type: "magic" };
    if (/\barmor\b/.test(n)) return { slot: "onepiece", type: leather ? "light" : "heavy" };
    if (/\b(breastplate|mail|shirt|plate|leather)\b/.test(n)) return { slot: "chest", type: leather ? "light" : "heavy" };
    return null;
  }
  /** Name key shared by the pieces of one set: the words that are not slot words. */
  function setKey(name) {
    const words = norm(name.replace(/'s\b/gi, "")).split(" ");
    let key = words.filter((w) => !SLOT_WORDS.has(w)).join(" ");
    if (!key) key = words.filter((w) => !SLOT_WORDS.has(w) || /^(chain|leather|plate|the)$/.test(w))
      .filter((w) => w !== "of" && !/^(boots|shoes|gloves|helmet|hood|shield|tunic|robe|stockings|gaiters|shirt|mail|armor)$/.test(w))[0] || "";
    return SET_ALIAS[key] || key;
  }
  const titleCase = (s) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());

  const WEARABLE = ["chest", "onepiece"];
  /**
   * Puts a set from data/sets.json on the guessed one with the same top: the pieces giving the bonus are
   * on (added when their names differ, e.g. Elven Mithril Gloves in the Mithril robe set), the rest off.
   */
  function applyKnownSet(sets, info) {
    const set = sets.find((x) => x.pieces.some((p) => WEARABLE.includes(p.slot) && info.pieces.includes(p.it.id)));
    if (!set) return;
    set.info = info;
    for (const id of [...info.pieces, ...(info.optional || [])]) {
      const it = state.items[id], sl = it && armorSlot(it);
      if (sl && !set.pieces.some((p) => p.it.id === id)) set.pieces.push({ it, slot: sl.slot });
    }
    for (const p of set.pieces) {
      p.alt = !info.pieces.includes(p.it.id);
      p.why = !p.alt ? "" : p.slot === "shield" ? "shield" : "extra";
    }
    set.pieces.sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot) || a.alt - b.alt);
  }

  /** All sets: [{id, name, grade, type, pieces: [{it, slot, alt}], info?}], guessed from item names. */
  function armorSets() {
    if (setCache) return setCache;
    const groups = new Map();
    for (const it of Object.values(state.items)) {
      const sl = armorSlot(it);
      if (!sl) continue;
      const key = setKey(it.name);
      if (!key) continue;
      const g = it.grade || "none", gk = g + ":" + key;
      if (!groups.has(gk)) groups.set(gk, { key, grade: g, items: [] });
      groups.get(gk).items.push({ it, ...sl });
    }
    const sets = [];
    for (const grp of groups.values()) {
      const bodies = grp.items.filter((x) => ["chest", "legs", "onepiece"].includes(x.slot));
      if (!bodies.length) continue;
      const types = [...new Set(bodies.map((x) => x.type || "heavy"))];
      // display name: the words every piece of the group starts with ("Full Plate", "Demon's"), else the key
      const names = grp.items.map((x) => x.it.name.split(" "));
      const prefix = [];
      for (let i = 0; names.every((w) => i < w.length - 1 && w[i] === names[0][i]); i++) prefix.push(names[0][i]);
      while (/^(of|the)$/i.test(prefix[prefix.length - 1] || "")) prefix.pop();
      const base = prefix.length && setKey(prefix.join(" ")) === grp.key ? prefix.join(" ") : titleCase(grp.key);
      for (const type of types) {
        const parts = grp.items.filter((x) => (["chest", "legs", "onepiece"].includes(x.slot) ? (x.type || "heavy") === type
          : x.slot !== "shield" || type === "heavy"));
        if (parts.length < 3) continue;
        parts.sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot) || Number(a.it.id) - Number(b.it.id));
        // a second item for the same slot (or a full armor next to top+bottom) starts switched off
        const seen = new Set();
        const pieces = parts.map((x) => {
          const slotKey = x.slot === "onepiece" ? "chest" : x.slot;
          const dup = seen.has(slotKey) || (x.slot === "legs" && seen.has("full"));
          seen.add(slotKey);
          if (x.slot === "onepiece") seen.add("full");
          return { it: x.it, slot: x.slot, alt: dup || x.slot === "shield", why: dup ? "dup" : x.slot === "shield" ? "shield" : "" };
        });
        const id = `${grp.grade}:${grp.key}:${type}`;
        const many = types.length > 1;
        sets.push({ id, name: base + (many ? ` (${SET_TYPE[type]})` : ""), grade: grp.grade, type, pieces });
      }
    }
    for (const info of state.knownSets) applyKnownSet(sets, info);
    setCache = sets;
    return sets;
  }
  /**
   * A set the calculator can price: some body piece (top or full armor) can be crafted, bought from an
   * NPC (incl. Luxury) or has a market price. lineage2wiki's C1 list also has items with none of that
   * (e.g. every A and S grade armor but Blood Helm): they are in the game files but have no source
   * here, so such sets are hidden unless asked for.
   */
  function setAvailable(set) {
    const has = (id) => state.byProduct.has(id) || !!shopTowns(id) || marketPrice(id, "sell") != null || marketPrice(id, "buy") != null;
    return set.pieces.some((p) => ["chest", "onepiece", "legs"].includes(p.slot) && !p.alt && has(p.it.id));
  }
  const pieceOn = (set, p) => {
    const o = setView.off[set.id]?.[p.it.id];
    if (o != null) return !o;
    return !p.alt;
  };

  /**
   * One set piece priced three ways: craft with mats via skup (buy) or kupno (sell), and "npc": the
   * NPC shop (incl. Luxury) when it sells the piece, otherwise crafted with mats via kupno. A craft with
   * missing ingredient prices is kept but flagged (`inc`), because it is understated; `est` flags a
   * craft that uses estimated prices.
   */
  function pieceCost(id, memo) {
    const list = state.byProduct.get(id) || [];
    const craft = {}, inc = {}, est = {}, recipe = {};
    for (const col of COLS) {
      let best = null;
      for (const r of list) {
        const c = { ...craftCost(r, col, memo), recipe: r };
        if (!best || (best.missing && !c.missing) || (!!best.missing === !!c.missing && c.unit < best.unit)) best = c;
      }
      craft[col] = best ? best.unit : null;
      inc[col] = !!best?.missing;
      est[col] = !!best?.est;
      recipe[col] = best?.recipe || null;
    }
    const shop = inShop(id) ? shopPrice(id) : null;
    const npc = shop != null ? { v: shop, src: "shop", inc: false }
      : craft.sell != null ? { v: craft.sell, src: "craft", inc: inc.sell, est: est.sell } : { v: null, src: null, inc: false };
    return { buy: craft.buy, sell: craft.sell, shop, inc, est, npc, recipe, town: shop != null ? chosenTown(id) : null };
  }

  const SET_WAYS = ["buy", "sell", "npc"];
  function setRows(memo = new Map(), sets = armorSets()) {
    return sets.map((set) => {
      const pieces = set.pieces.map((p) => ({ ...p, on: pieceOn(set, p), cost: pieceCost(p.it.id, memo) }));
      const on = pieces.filter((p) => p.on);
      const total = {};
      for (const k of SET_WAYS) {
        let sum = 0, miss = 0, inc = 0, est = 0;
        for (const p of on) {
          const v = k === "npc" ? p.cost.npc.v : p.cost[k];
          if (v == null) { miss++; continue; }
          sum += v;
          if (k === "npc" ? p.cost.npc.inc : p.cost.inc[k]) inc++;
          if (k === "npc" ? p.cost.npc.est : p.cost.est[k]) est++;
        }
        total[k] = { sum, miss, inc, est };
      }
      // pieces the NPC way does not get from an NPC (crafted with mats via kupno, or no price at all)
      const notNpc = on.filter((p) => p.cost.npc.src !== "shop");
      const best = cheapest(SET_WAYS.map((k) => [k, total[k].miss || total[k].inc ? null : total[k].sum]));
      return { set, pieces, on: on.length, total, notNpc, best };
    });
  }

  const SET_WAY_KIND = { buy: "buy", sell: "sell", npc: "shop" };
  // *  = some piece's craft lacks ingredient prices (understated); +n = n pieces with no price this way
  const setMarks = (x) => (x.inc ? '<span class="missing" title="koszt craftu części bez pełnych cen składników">*</span>' : "") +
    (x.miss ? ` <span class="missing" title="${x.miss} ${plural(x.miss, "część", "części", "części")} bez ceny tą drogą — nie wliczone">+${x.miss} bez ceny</span>` : "");
  const setHref = (set) => "#set=" + encodeURIComponent(set.id);

  /** The list of sets to pick from (#sety): three ways as dots on one scale per group. */
  function renderSets() {
    const every = setRows();
    const hidden = every.filter((r) => !setAvailable(r.set));
    const all = setView.unavailable ? every : every.filter((r) => setAvailable(r.set));
    $("#set-unavailable").checked = !!setView.unavailable;
    $("#set-unavailable-n").textContent = hidden.length ? `(${hidden.length})` : "";
    const q = norm(setView.q || "");
    const byQ = all.filter((r) => !q || norm(r.set.name + " " + r.pieces.map((p) => p.it.name).join(" ")).includes(q));
    const grades = GRADES.filter((g) => all.some((r) => r.set.grade === g));
    $("#set-grade-chips").innerHTML = chip("sgrade", "", "Każdy grade", null, !setView.grade) +
      grades.map((g) => chip("sgrade", g, GRADE_LABEL[g], byQ.filter((r) => r.set.grade === g).length, setView.grade === g)).join("");
    const byGrade = byQ.filter((r) => !setView.grade || r.set.grade === setView.grade);
    $("#set-type-chips").innerHTML = chip("stype", "", "Każdy typ", null, !setView.type) +
      Object.keys(SET_TYPE).map((t) => chip("stype", t, SET_TYPE[t], byGrade.filter((r) => r.set.type === t).length, setView.type === t)).join("");
    const rows = byGrade.filter((r) => !setView.type || r.set.type === setView.type);
    const gi = (g) => GRADES.indexOf(g);
    const bestKey = (r) => (r.best ? r.total[r.best].sum : Infinity);
    rows.sort(setView.sort === "name" ? (a, b) => a.set.name.localeCompare(b.set.name)
      : setView.sort === "grade" ? (a, b) => gi(a.set.grade) - gi(b.set.grade) || a.set.name.localeCompare(b.set.name)
        : (a, b) => bestKey(a) - bestKey(b) || a.set.name.localeCompare(b.set.name));
    $("#set-sort").value = setView.sort;
    if (document.activeElement !== $("#set-search")) $("#set-search").value = setView.q || "";
    $("#sets-meta").textContent = `${rows.length} ${plural(rows.length, "set", "sety", "setów")}. Wybierz jeden, żeby zobaczyć listę zakupów.`;

    // one grade: split by armor type on a shared scale; all grades: split by grade, each on its own scale
    const usable = (r, k) => r.total[k].miss < r.on;
    const maxOf = (list) => Math.max(1, ...list.flatMap((r) => SET_WAYS.filter((k) => usable(r, k)).map((k) => r.total[k].sum)));
    const groups = setView.grade ? Object.keys(SET_TYPE).map((t) => [SET_TYPE[t], rows.filter((r) => r.set.type === t)])
      : grades.map((g) => [`Grade ${GRADE_LABEL[g]}`, rows.filter((r) => r.set.grade === g)]);
    const shared = setView.grade ? maxOf(rows) : 0;
    const line = (r, top) => {
      const x = (k) => (r.total[k].sum / top * 100).toFixed(1);
      const ks = SET_WAYS.filter((k) => usable(r, k)), xs = ks.map((k) => Number(x(k)));
      const lo = Math.min(...xs), hi = Math.max(...xs);
      const val = (k) => `${r.total[k].est ? "≈ " : ""}${fmt(r.total[k].sum)}${setMarks(r.total[k])}`;
      return `<a class="set-row" href="${setHref(r.set)}">
        <span class="item-cell">${iconHtml(r.pieces.find((p) => p.on)?.it || r.pieces[0].it)}<span><span class="item-name">${esc(r.set.name)}</span><br>
          <span class="item-sub">${setView.grade ? "" : `${SET_TYPE[r.set.type] || ""}, `}${r.on} ${plural(r.on, "część", "części", "części")}${setAvailable(r.set) ? "" : ", brak źródła w C1"}</span></span></span>
        <span class="set-plot">${ks.length ? `<span class="dots" style="display:block"><i class="ln" style="left:${lo}%;width:${(hi - lo).toFixed(1)}%"></i>${ks.slice().reverse().map((k) => `<i class="dot ${SET_WAY_KIND[k]}" style="left:${x(k)}%"></i>`).join("")}</span>` : ""}
          <span class="set-vals">${ks.map((k) => `<span class="c-${SET_WAY_KIND[k]}">${{ buy: "skup", sell: "kupno", npc: "NPC" }[k]} ${val(k)}</span>`).join("")}</span></span>
        <span class="set-best ${r.best ? "c-" + SET_WAY_KIND[r.best] : "muted"}">${r.best ? (r.total[r.best].est ? "≈ " : "") + fmt(r.total[r.best].sum) : "—"}</span>
      </a>`;
    };
    $("#sets-list").innerHTML = groups.filter(([, l]) => l.length).map(([t, l]) => {
      const top = shared || maxOf(l);
      return `<section class="panel sgroup"><h2>${t}</h2>${l.map((r) => line(r, top)).join("")}</section>`;
    }).join("") || `<p class="panel muted">Brak setów dla wybranych filtrów.</p>`;
    save(LS_SETS, setView);
  }

  /** lineage2wiki C1 page of an item, e.g. https://lineage2wiki.org/c1/item/439/karmian-tunic/ */
  const wikiUrl = (it) => `https://lineage2wiki.org/c1/item/${it.id}/${it.name.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/\s+/g, "-")}/`;
  function setBonusHtml(set, r) {
    const info = set.info;
    if (info) {
      return `<section class="panel"><h2>Bonus setu${info.name ? `: ${esc(info.name)}` : ""}</h2>
        <div class="bonus">${(info.bonus || []).map((b) => `<div>${esc(b)}</div>`).join("")}</div>
        ${info.shield ? `<p class="muted">Z tarczą: ${esc(info.shield)}</p>` : ""}
        <p class="muted">Wymagane: ${(info.pieces || []).map((id) => esc(itemName(id))).join(", ")}</p></section>`;
    }
    return `<section class="panel"><h2>Bonus setu</h2>
      <p class="muted">lineage2wiki nie podaje bonusu dla tego setu w C1. Części dobrane po nazwie:
        ${r.pieces.filter((p) => !p.alt).map((p) => `<a href="${esc(wikiUrl(p.it))}" target="_blank" rel="noopener">${esc(p.it.name)}</a>`).join(", ")}</p></section>`;
  }

  /** One set's page (#set=<id>): pick pieces, pick a way, buy. */
  function renderSetPage() {
    const box = $("#set-detail");
    const set = armorSets().find((x) => x.id === setPageId);
    if (!set) { box.innerHTML = `<p class="muted">Nie ma takiego setu. <a href="#sety">Lista setów</a></p>`; return; }
    const memo = new Map();
    const [r] = setRows(memo, [set]);
    const t = r.total, best = r.best, on = r.pieces.filter((p) => p.on);
    const way = state.way && SET_WAYS.includes(state.way) ? state.way : best || "buy";
    const cur = t[way], kind = SET_WAY_KIND[way], col = way === "buy" ? "buy" : "sell";
    const fromNpc = on.filter((p) => p.cost.npc.src === "shop");
    const none = !on.length;

    const WHY = { shield: "osobny bonus, nie część setu", dup: "drugi item na to samo miejsce", extra: "niepotrzebne do bonusu" };
    const pieceVal = (p) => (way === "npc" ? p.cost.npc : { v: p.cost[way], src: "craft", inc: p.cost.inc[way], est: p.cost.est[way] });
    const pieces = `<div class="pieces">${r.pieces.map((p) => {
      const c = pieceVal(p), rec = bestRecipe(p.it.id);
      return `<label class="piece ${p.on ? "on" : ""}"><span class="pt">${iconHtml(p.it)}<input type="checkbox" data-set-piece="${esc(set.id)}|${esc(p.it.id)}" ${p.on ? "checked" : ""} aria-label="Licz ${esc(p.it.name)}"></span>
        <span>${rec ? `<a href="#r=${rec.id}">${esc(p.it.name)}</a>` : `<b>${esc(p.it.name)}</b>`}<br><span class="muted small">${SLOT_NAME[p.slot]}${p.alt && p.why ? `, ${WHY[p.why]}` : ""}</span></span>
        <span class="pp ${c.v == null ? "muted" : c.src === "shop" ? "c-shop" : "c-" + col}">${c.v == null ? "brak ceny" : `${c.est ? "≈ " : ""}${fmt(c.v)}${c.inc ? missStar : ""}`}</span></label>`;
    }).join("")}</div>`;

    const w = (k, title, d) => ({ k, kind: SET_WAY_KIND[k], t: title, d, v: t[k].sum, est: t[k].est, mark: setMarks(t[k]), off: none || t[k].miss === on.length });
    const ways = [
      w("buy", "Craft, matsy przez skup", "wystawiasz zlecenia i czekasz (MAX Buy)"),
      w("sell", "Craft, matsy od ręki", "kupujesz od razu z rynku (MIN Sell)"),
      w("npc", "NPC, reszta craft", fromNpc.length ? `${fromNpc.length} z ${on.length} ${plural(on.length, "części", "części", "części")} od NPC, reszta z matsów od ręki` : "żadnej z tych części nie ma u NPC"),
    ];

    const crafts = on.filter((p) => p.cost.recipe[col] && !(way === "npc" && p.cost.npc.src === "shop"))
      .map((p) => ({ recipe: p.cost.recipe[col], mult: 1 / p.cost.recipe[col].productQty / (p.cost.recipe[col].rate / 100) }));
    const groups = [...(way === "npc" ? npcGroups(fromNpc.map((p) => ({ id: p.it.id, qty: 1 }))) : []), ...matGroups(boughtItems(crafts, col, memo), col, memo)];
    const noWay = on.filter((p) => pieceVal(p).v == null);
    const semis = semiHtml(craftedItems(crafts, col, memo), col, memo);

    const td = (p, k) => { const c = p.cost; return c[k] == null ? '<span class="p na">—</span>'
      : (c.est[k] ? estMark : "") + priceTag(k, c[k], false, c.inc[k] ? missStar : "", 0, false); };
    box.innerHTML = `
      <div class="crumbs"><span><a href="#">Start</a> / <a href="#sety" data-setgrade="${set.grade}">Sety ${GRADE_LABEL[set.grade] || ""}</a> / ${esc(set.name)}</span>
        <button class="link-btn" data-copy-link title="Link z tym setem i Twoimi cenami (?ceny=…)">Kopiuj link z cenami</button></div>
      <div class="detail-head">
        <div class="dh-main"><h1 class="h1">Set ${esc(set.name)} ${gradeHtml(set.grade)}</h1>
          <div class="info">${SET_TYPE[set.type] || ""}, liczone ${on.length} z ${r.pieces.length} części</div></div>
        <div class="dh-total"><span>${best === way ? "Najtaniej" : "Wybrana droga"}</span><div class="c-${kind}">${none || cur.miss === on.length ? "—" : `${cur.est ? "≈ " : ""}${fmt(cur.sum)}${cur.inc || cur.miss ? missStar : ""}`}</div></div>
      </div>
      ${setAvailable(set) ? "" : `<div class="notice" style="margin:0"><span><b>Tego setu nie da się zdobyć w kalkulatorze.</b> Żadnej części korpusu nie da się scraftować, kupić u NPC ani nie ma jej na rynku. Możesz wpisać cenę ręcznie.</span></div>`}
      ${steps([
        ["Których części potrzebujesz?", pieces],
        ["Wybierz drogę", waysHtml(ways, way, best)],
        ["Kup, czego potrzebujesz", (noWay.length ? `<p class="note-warn" style="margin:0 0 14px"><b>Bez ceny tą drogą:</b> ${noWay.map((p) => esc(p.it.name)).join(", ")}. Nie wliczamy ich do sumy.</p>` : "") + buyHtml(groups, `Lista zakupów: set ${set.name}`)],
        ["Zrób półprodukty", semis],
        crafts.length ? ["Zrób części", `<p>Otwórz część, żeby zobaczyć jej przepis: ${on.filter((p) => crafts.some((c) => c.recipe.productId === p.it.id)).map((p) => `<a href="#r=${bestRecipe(p.it.id).id}">${esc(p.it.name)}</a>`).join(", ")}.</p>`] : null,
      ])}
      ${setBonusHtml(set, r)}
      ${fold("setparts", "Porównanie części", "koszt każdej części każdą drogą", `<div class="table-scroll">
        <table class="grid set-page-table rtable" style="--cols:3">
          <thead><tr><th>Część</th><th class="num grp-buy">Craft skup</th><th class="num grp-sell">Craft kupno</th><th class="num grp-shop">NPC</th></tr></thead>
          <tbody>${r.pieces.map((p) => `<tr class="${p.on ? "" : "off"}">
            <td class="rt-main"><div class="item-cell">${iconHtml(p.it)}<div><div class="item-name">${esc(p.it.name)}</div><div class="item-sub">${SLOT_NAME[p.slot]}${p.cost.town ? ` · NPC: ${esc(townLabel(p.cost.town))}` : ""}</div></div></div></td>
            <td class="num" data-label="Craft skup">${td(p, "buy")}</td><td class="num" data-label="Craft kupno">${td(p, "sell")}</td><td class="num" data-label="NPC">${td(p, "shop")}</td></tr>`).join("")}</tbody>
          <tfoot><tr><td class="rt-main">Razem (${on.length})</td>
            ${[["buy", "Craft skup"], ["sell", "Craft kupno"], ["npc", "NPC + craft"]].map(([k, l]) => `<td class="num c-${SET_WAY_KIND[k]}" data-label="${l}">${t[k].est ? estMark : ""}${fmt(t[k].sum)}${setMarks(t[k])}</td>`).join("")}</tr></tfoot>
        </table></div>`)}`;
  }

  // ---------- crystal page + purchase planner ----------
  // by default the plan only uses NPC shops and Blacksmith duals; `v` marks a source choice saved with that default
  const crystalPage = Object.assign({ grade: "d", target: 1000, excluded: [] }, load(LS_PLAN, {}));
  if (crystalPage.v !== 2) Object.assign(crystalPage, { v: 2, off: { craft: true, market: true, crystal: true } });
  const PLAN_SRC = { shop: "Sklep NPC", dual: "Dual", craft: "Craft", market: "Item z rynku", crystal: "Kryształ z rynku" };
  const PLAN_MAX = 200000;

  /** Cheapest complete way to one crystal of grade `g` after crystallizing. */
  const bestCrystalRow = (g) => crystalRows().find((r) => !r.missing && r.it.grade === g) || null;

  /**
   * The row with its cheapest source among those switched on in the planner, or null. A row only has the
   * cheapest source overall, so with e.g. crafts off an item can still be bought from an NPC for more.
   */
  function planRow(r) {
    if (!r.missing && !crystalPage.off[r.src]) return r;
    const id = r.it.id, alts = [];
    if (!crystalPage.off.shop && state.opts.useShop && inShop(id) && shopPrice(id) != null) {
      alts.push({ src: "shop", unit: shopPrice(id), town: townLabel(chosenTown(id) || { town: "" }) });
    }
    const market = marketPrice(id, "sell") ?? marketPrice(id, "buy");
    if (!crystalPage.off.market && market != null) alts.push({ src: "market", unit: market, town: null });
    const rec = bestRecipe(id), recSrc = rec?.kind === "dual" ? "dual" : "craft";
    if (rec && !crystalPage.off[recSrc]) {
      const c = craftCost(rec, "sell", new Map());
      if (!c.missing && !c.est) alts.push({ src: recSrc, unit: c.unit, town: null, recipe: rec });
    }
    if (!alts.length) return null;
    const best = alts.reduce((a, b) => (b.unit < a.unit ? b : a));
    return { ...r, ...best, missing: 0, est: 0, perCry: best.unit / r.cry.qty };
  }

  /** Everything that can be bought to get crystals of grade `g`: {key, row?, qty (crystals per unit), cost}. */
  function planOptions(g) {
    const cid = CRYSTAL_ID[g];
    const ex = new Set(crystalPage.excluded);
    const opts = crystalRows()
      .filter((r) => r.it.grade === g && !ex.has(r.it.id))
      .map(planRow).filter(Boolean)
      .map((r) => ({ key: r.it.id, row: r, qty: r.cry.qty, cost: r.unit }));
    const m = priceFor(cid, "sell").value;
    if (m != null && !crystalPage.off.crystal && !ex.has(cid)) opts.push({ key: cid, crystal: true, qty: 1, cost: m });
    // drop dominated options: another one gives at least as many crystals for no more adena
    opts.sort((a, b) => b.qty - a.qty || a.cost - b.cost);
    let min = Infinity;
    return opts.filter((o) => (o.cost < min - 1e-9 ? ((min = o.cost), true) : false));
  }

  /**
   * Cheapest set of purchases giving at least `n` crystals (unbounded covering knapsack, exact DP).
   * Paying for crystals beyond `n` counts as cost, so overshoot is only accepted when it is cheaper;
   * between plans of equal cost the one with fewer surplus crystals wins.
   */
  function solvePlan(opts, n) {
    const f = new Float64Array(n + 1), got = new Float64Array(n + 1), pick = new Int32Array(n + 1);
    for (let c = 1; c <= n; c++) {
      let best = Infinity, bestGot = Infinity, bi = -1;
      for (let i = 0; i < opts.length; i++) {
        const o = opts[i], prev = c > o.qty ? c - o.qty : 0;
        const cost = o.cost + f[prev], g = o.qty + got[prev];
        if (cost < best - 1e-6 || (cost <= best + 1e-6 && g < bestGot)) { best = cost; bestGot = g; bi = i; }
      }
      f[c] = best; got[c] = bestGot; pick[c] = bi;
    }
    const counts = new Map();
    for (let c = n; c > 0; c = Math.max(0, c - opts[pick[c]].qty)) counts.set(pick[c], (counts.get(pick[c]) || 0) + 1);
    const lines = [...counts].map(([i, k]) => ({ o: opts[i], k })).sort((a, b) => a.o.cost / a.o.qty - b.o.cost / b.o.qty);
    return { cost: f[n], got: got[n], lines };
  }

  /** Two offers side by side: all crystals from the market, or the cheapest items to crystallize. */
  function renderPlan() {
    const out = $("#plan-out");
    if (!out) return;
    const g = crystalPage.grade, cid = CRYSTAL_ID[g], n = crystalPage.target;
    const opts = planOptions(g);
    const res = opts.length ? solvePlan(opts, n) : null;
    const sell = priceFor(cid, "sell").value, buy = marketPrice(cid, "buy");
    const all = sell != null ? sell * n : null;
    const win = cheapest([["market", all], ["plan", res?.cost ?? null]]);
    const save_ = all != null && res ? Math.abs(all - res.cost) : 0;
    const head = (k, title) => `<div class="ot">${win === k ? "Najtaniej: " : ""}${win === k ? title.toLowerCase() : title}</div>`;
    const gain = (k) => (win === k && save_ >= 1 ? ` Oszczędzasz ${fmt(save_)}.` : "");
    const excluded = crystalPage.excluded.filter((id) => state.items[id]);
    out.innerHTML = `<div class="offers">
      <div class="offer sell ${win === "market" ? "best" : ""}">${head("market", "Kup na rynku")}
        ${all != null ? `<div class="ov">${fmt(all)}</div><p>${fmt(n)} szt. po <span class="editable" ${editAttrs(cid, "sell")}>${fmt(sell)}</span>.${gain("market")}</p>${buy != null ? `<p class="muted">Przez skup po ${fmt(buy)}: ${fmt(buy * n)}, ale trzeba czekać.</p>` : ""}`
          : `<p class="muted" style="margin:6px 0 10px">Nikt nie wystawia tego kryształu. Znasz cenę?</p><input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${cid}" aria-label="Cena ${esc(itemName(cid))}">`}
      </div>
      <div class="offer ${win === "plan" ? "best" : ""}">${head("plan", "Kup itemy i skrystalizuj")}
        ${res ? `<div class="ov">${fmt(res.cost)}</div>
          <p>${fmt(res.got)} szt. po ${fmt(res.cost / res.got, 1)}${res.got > n ? `, nadmiar ${fmt(res.got - n)}` : ""}.${gain("plan")}</p>
          ${res.lines.map(({ o, k }) => {
            const item = o.crystal ? state.items[cid] : o.row.it, rec = !o.crystal && bestRecipe(item.id);
            return `<div class="mat">${iconHtml(item)}<div>${fmt(k)} × ${rec ? `<a href="#r=${rec.id}">${esc(item.name)}</a>` : esc(item.name)}
              <div class="q">${o.crystal ? "kryształ z rynku" : srcHtml(o.row)} · ${fmt(k * o.qty)} kryształów · <button class="link-btn" data-plan-ex="${o.key}" title="Policz plan bez tego itemu">pomiń</button></div></div>
              <span class="sum">${fmt(k * o.cost)}</span></div>`;
          }).join("")}` : `<p class="muted" style="margin-top:6px">Brak itemów z zaznaczonych źródeł. Zaznacz więcej źródeł poniżej.</p>`}
        ${excluded.length ? `<div class="plan-ex muted">Pominięte: ${excluded.map((id) => `<button class="mode-btn" data-plan-inc="${id}" title="Przywróć do planu">${esc(itemName(id))} ✕</button>`).join("")}</div>` : ""}
      </div></div>`;
  }

  // ---------- events ----------
  function bind() {
    const search = $("#search");
    search.addEventListener("input", renderResults);
    search.addEventListener("focus", () => { search.select(); renderResults(); });
    search.addEventListener("blur", () => setTimeout(closeResults, 150));
    const openResult = (li) => {
      if (li.dataset.go) go(li.dataset.go); else openRecipe(li.dataset.id);
      search.value = "";
      closeResults();
      search.blur();
    };
    search.addEventListener("keydown", (e) => {
      const lis = [...$("#results").querySelectorAll("li[data-id], li[data-go]")];
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!lis.length) return;
        activeIdx = (activeIdx + (e.key === "ArrowDown" ? 1 : -1) + lis.length) % lis.length;
        lis.forEach((li, i) => li.classList.toggle("active", i === activeIdx));
        lis[activeIdx].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && lis[activeIdx]) {
        openResult(lis[activeIdx]);
      } else if (e.key === "Escape") {
        search.blur();
      }
    });
    $("#results").addEventListener("mousedown", (e) => {
      const li = e.target.closest("li[data-id], li[data-go]");
      if (li) { e.preventDefault(); openResult(li); }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "/" && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); search.focus(); }
    });

    document.addEventListener("click", (e) => {
      const t = e.target;
      if (t.closest("#filters-toggle")) {
        const open = $("#filters").classList.toggle("open");
        $("#filters-toggle").setAttribute("aria-expanded", String(open));
        renderCatalog();
        return;
      }
      if (t.closest("[data-copy-link]")) { e.preventDefault(); copyLink(); return; }
      const ed = t.closest("[data-edit]");
      if (ed) {
        // swap the shown price for an input with the current value; change saves it, blur/Escape cancels
        e.preventDefault();
        const id = ed.dataset.edit, col = ed.dataset.col, both = ed.dataset.bothEdit === "1";
        const cur = marketPrice(id, col) ?? marketPrice(id, col === "buy" ? "sell" : "buy");
        const inp = document.createElement("input");
        Object.assign(inp, { type: "number", min: 0, value: cur ?? "", className: "price-input inline editing" });
        inp.inputMode = "numeric";
        if (both) inp.dataset.both = id; else { inp.dataset.price = id; inp.dataset.col = col; }
        inp.dataset.editing = "1";
        inp.setAttribute("aria-label", `Cena ${itemName(id)}`);
        ed.replaceWith(inp);
        inp.focus();
        inp.select();
        return;
      }
      // a start tile or breadcrumb opens the item list already filtered
      const kd = t.closest("[data-kind]");
      if (kd) Object.assign(catalog, { cat: kd.dataset.kind, grade: kd.dataset.kgrade || "", sub: "", armor: "", src: "", q: "" });
      const sgr = t.closest("[data-setgrade]");
      if (sgr) setView.grade = sgr.dataset.setgrade;
      const a0 = t.closest('a[href^="#"]');
      if (a0) {
        if (e.ctrlKey || e.metaKey || e.shiftKey) return; // new tab or window: leave it to the browser
        e.preventDefault();
        go(a0.getAttribute("href") === "#" ? "" : a0.getAttribute("href"));
        return;
      }
      const wy = t.closest("[data-way]");
      if (wy) { state.way = wy.dataset.way; rerender(); $(`[data-way="${state.way}"]`)?.focus({ preventScroll: true }); return; }
      if (t.closest("[data-copy-list]")) { copyList(); return; }
      const fx = t.closest("[data-fix]");
      if (fx) {
        const id = fx.dataset.fix;
        if (fx.dataset.v) { setPrice(id, "sell", fx.dataset.v); invalidate(); toast(`Zapisano cenę: ${itemName(id)}`); }
        else { state.opts.okPrices = [...(state.opts.okPrices || []), `${id}:${state.market[id].sell}`]; save(LS_OPTS, state.opts); }
        renderPrices();
        return;
      }
      const c = t.closest("[data-cat]");
      if (c) { catalog.cat = c.dataset.cat; catalog.sub = ""; catalog.armor = ""; renderCatalog(); return; }
      const g = t.closest("[data-grade]");
      if (g) { catalog.grade = g.dataset.grade; renderCatalog(); return; }
      const a = t.closest("[data-armor]");
      if (a) { catalog.armor = a.dataset.armor; catalog.sub = ""; renderCatalog(); return; }
      const sg = t.closest("[data-sgrade]");
      if (sg) { setView.grade = sg.dataset.sgrade; renderSets(); return; }
      const st = t.closest("[data-stype]");
      if (st) { setView.type = st.dataset.stype; renderSets(); return; }
      const cs = t.closest("[data-csrc]");
      if (cs) { cryView.src = cs.dataset.csrc; renderCrystals(); return; }
      const src = t.closest("[data-src]");
      if (src) { catalog.src = src.dataset.src; renderCatalog(); return; }
      const s = t.closest("[data-sub]");
      if (s) { catalog.sub = s.dataset.sub; renderCatalog(); return; }
      if (t.id === "clear-filters" || t.id === "clear-filters-inline") {
        Object.assign(catalog, { cat: "", grade: "", armor: "", sub: "", src: "", q: "", onlyMarket: false, onlyComplete: false });
        if (state.opts.strategy !== "auto") { state.opts.strategy = "auto"; save(LS_OPTS, state.opts); invalidate(); }
        renderCatalog();
        return;
      }
      if (t.dataset.step) {
        e.preventDefault();
        state.opts.count = Math.max(1, (Number(state.opts.count) || 1) + Number(t.dataset.step));
        save(LS_OPTS, state.opts);
        renderDetail();
        return;
      }
      const link = t.closest("[data-go]");
      if (link) { go(link.dataset.go); return; }
      const pe = t.closest("[data-plan-ex]");
      if (pe) {
        if (!crystalPage.excluded.includes(pe.dataset.planEx)) crystalPage.excluded.push(pe.dataset.planEx);
        save(LS_PLAN, crystalPage); renderPlan(); return;
      }
      const pi = t.closest("[data-plan-inc]");
      if (pi) {
        crystalPage.excluded = crystalPage.excluded.filter((id) => id !== pi.dataset.planInc);
        save(LS_PLAN, crystalPage); renderPlan(); return;
      }
      if (t.closest("input, label, select")) return;
      const co = t.closest("[data-cry-open]");
      if (co && state.byProduct.has(co.dataset.cryOpen)) { openProduct(co.dataset.cryOpen); return; }
      const rb = t.closest("[data-recipe]");
      if (rb) { openRecipe(rb.dataset.recipe); return; }
      const prodBtn = t.closest("[data-product]");
      if (prodBtn) { openProduct(prodBtn.dataset.product); return; }
      if (t.dataset.path != null && !t.classList.contains("leaf")) {
        const p = t.dataset.path;
        state.collapsed.has(p) ? state.collapsed.delete(p) : state.collapsed.add(p);
        renderDetail();
        return;
      }
      if (t.dataset.mode) {
        const id = t.dataset.mode;
        const next = { undefined: "buy", buy: "craft", craft: undefined }[state.modes[id]];
        if (next) state.modes[id] = next; else delete state.modes[id];
        save(LS_MODES, state.modes);
        invalidate();
        rerender();
        return;
      }
      if (t.dataset.reset) {
        const o = state.overrides[t.dataset.reset];
        const keep = {};
        for (const k of ["shop", "town"]) if (o && k in o) keep[k] = o[k];
        if (Object.keys(keep).length) state.overrides[t.dataset.reset] = keep; else delete state.overrides[t.dataset.reset];
        save(LS_PRICES, state.overrides);
        invalidate();
        rerender();
        return;
      }
      if (t.id === "reset-prices") {
        if (confirm("Usunąć wszystkie własne ceny i wrócić do tabeli?")) {
          state.overrides = {};
          save(LS_PRICES, state.overrides);
          invalidate();
          rerender();
          toast("Przywrócono ceny z tabeli");
        }
      }
    });

    // open panels stay open when the page is rendered again
    document.addEventListener("toggle", (e) => {
      const key = e.target.dataset?.fold;
      if (key) state.folds[e.target.open ? "add" : "delete"](key);
    }, true);

    // Enter in a price field commits it; Escape leaves an edited price as it was
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.matches?.(".price-input")) e.target.blur();
      if (e.key === "Escape" && e.target.dataset?.editing) { e.target.dataset.cancel = "1"; rerender(); }
    });
    // an edit left without a change goes back to the plain price
    document.addEventListener("focusout", (e) => {
      if (e.target.dataset?.editing && e.target.isConnected) setTimeout(() => { if (e.target.isConnected) rerender(); }, 0);
    });

    document.addEventListener("change", (e) => {
      const t = e.target;
      if (t.dataset.both) {
        if (t.value === "") return;
        setBoth(t.dataset.both, t.value);
        invalidate();
        rerender();
        toast(`Zapisano cenę: ${itemName(t.dataset.both)}`);
      } else if (t.dataset.price) {
        setPrice(t.dataset.price, t.dataset.col, t.value);
        invalidate();
        rerender();
        toast(`Zapisano cenę: ${itemName(t.dataset.price)}`);
      } else if (t.dataset.town) {
        setTown(t.dataset.town, t.value);
        invalidate();
        rerender();
        toast(`${itemName(t.dataset.town)}: ${t.value || "najtańsze miasto"}`);
      } else if (t.dataset.shop) {
        setShop(t.dataset.shop, t.checked);
        invalidate();
        rerender();
      } else if (t.id === "count") {
        state.opts.count = Math.max(1, Math.floor(Number(t.value) || 1));
        save(LS_OPTS, state.opts); renderDetail();
      } else if (t.id === "strategy" || t.id === "strategy-side") {
        state.opts.strategy = t.value; save(LS_OPTS, state.opts); invalidate(); rerender();
      } else if (t.id === "fee-buy" || t.id === "fee-sell" || t.id === "trade-want") {
        const key = { "fee-buy": "feeBuy", "fee-sell": "feeSell", "trade-want": "tradeWant" }[t.id];
        if (t.value === "") delete state.opts[key]; // empty = back to the default
        else state.opts[key] = Math.min(Number(t.max), Math.max(Number(t.min), Number(t.value)));
        save(LS_OPTS, state.opts); renderTrade();
      } else if (t.id === "trade-sort") {
        state.opts.tradeSort = t.value; save(LS_OPTS, state.opts); renderTrade();
      } else if (t.id === "hist-sort") {
        state.opts.histSort = t.value; save(LS_OPTS, state.opts); renderHistory();
      } else if (t.id === "hist-pick") {
        location.hash = histHref(t.value);
      } else if (t.id === "opt-recipe") {
        state.opts.recipeCost = t.checked; save(LS_OPTS, state.opts); invalidate(); renderDetail();
      } else if (t.id === "opt-shop") {
        state.opts.useShop = t.checked; save(LS_OPTS, state.opts); invalidate(); renderDetail();
      } else if (t.dataset.planSrc) {
        crystalPage.off[t.dataset.planSrc] = !t.checked;
        save(LS_PLAN, crystalPage); renderPlan();
      } else if (t.dataset.setPiece) {
        const [sid, pid] = t.dataset.setPiece.split("|");
        const set = armorSets().find((x) => x.id === sid), p = set?.pieces.find((x) => x.it.id === pid);
        if (p) {
          const o = Object.assign({}, setView.off[sid]);
          const def = !p.alt;
          if (t.checked === def) delete o[pid]; else o[pid] = !t.checked;
          if (Object.keys(o).length) setView.off[sid] = o; else delete setView.off[sid];
          save(LS_SETS, setView);
          rerender();
        }
      } else if (t.id === "set-unavailable") {
        setView.unavailable = t.checked; renderSets();
      } else if (t.id === "set-sort") {
        setView.sort = t.value; renderSets();
      } else if (t.id === "cry-incomplete") {
        cryView.incomplete = t.checked; renderCrystals();
      } else if (t.id === "only-market") {
        catalog.onlyMarket = t.checked; renderCatalog();
      } else if (t.id === "only-complete") {
        catalog.onlyComplete = t.checked; renderCatalog();
      } else if (t.id === "catalog-sort") {
        if (catalog.cat === "dual") catalog.sortDual = t.value; else catalog.sort = t.value;
        renderCatalog();
      }
    });
    let qTimer;
    $("#catalog-search").addEventListener("input", (e) => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => { catalog.q = e.target.value; renderCatalog(); }, 120);
    });
    $("#price-search").addEventListener("input", renderPrices);
    $("#hist-search").addEventListener("input", (e) => { hist.q = e.target.value; renderHistory(); });
    $("#view-history").addEventListener("click", (e) => {
      const range = e.target.closest("[data-hist-range]");
      if (range) {
        state.opts.histRange = Number(range.dataset.histRange); save(LS_OPTS, state.opts); renderHistory();
        $(`[data-hist-range="${range.dataset.histRange}"]`).focus();
      } else if (e.target.closest("[data-hist-retry]")) { hist.error = false; renderHistory(); }
    });
    let hTimer, hWidth = innerWidth;
    window.addEventListener("resize", () => { // the large chart is drawn in pixels
      clearTimeout(hTimer);
      hTimer = setTimeout(() => {
        if (innerWidth !== hWidth && state.view === "history" && hist.item) renderHistory();
        hWidth = innerWidth;
      }, 150);
    });
    $("#set-search").addEventListener("input", (e) => { setView.q = e.target.value; renderSets(); });
    let cqTimer;
    $("#cry-search").addEventListener("input", (e) => {
      clearTimeout(cqTimer);
      cqTimer = setTimeout(() => { cryView.q = e.target.value; renderCrystals(); }, 120);
    });
    let pTimer;
    document.addEventListener("input", (e) => {
      if (e.target.id !== "plan-target") return;
      clearTimeout(pTimer);
      pTimer = setTimeout(() => {
        const v = Math.floor(Number(e.target.value));
        if (!(v >= 1)) return;
        crystalPage.target = Math.min(v, PLAN_MAX);
        save(LS_PLAN, crystalPage); renderPlan();
      }, 200);
    });
    window.addEventListener("hashchange", route);
  }

  // ---------- market prices ----------
  /**
   * Market table -> the prices.json shape the app uses. Accepts our /api/prices output
   * ({updated, items: [{name, alias, buy, sell, last, change, stats}]}) or, without the API, the raw
   * l2legacy-tools market.json (short keys, `src` header).
   */
  function convertMarket(m) {
    const raw = !!m.src;
    const log = raw ? PriceHistory.fromMarket(m) : null; // without the API: the short history in the table
    const updated = raw ? m.src.updated : m.updated;
    const d = String(updated || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    return {
      server: "Legacy",
      updated: d ? `${d[3]}.${d[2]}.${d[1]}` : updated,
      source: "l2legacy-tools",
      history: raw ? { since: log.readings[0], readings: log.readings.length } : m.history,
      prices: raw
        ? m.items.map((i) => ({
          name: i.n, alias: i.a, buy: i.b, sell: i.x, last: i.l,
          change: i.c != null ? Math.round(i.c * 10000) / 100 : null, // fraction -> %
          stats: PriceHistory.statsOf(log, i.n),
        }))
        : m.items,
    };
  }

  /**
   * Market prices from l2legacy-tools, through our own /api/prices (Vercel function that caches the
   * table and only downloads it again when upstream changed). The browser revalidates with ETag, so
   * an unchanged table comes back as 304 without a body. Without the API (local static server) the
   * upstream file is read directly. Last resort: the copy in localStorage, then data/prices.json.
   */
  async function loadMarket() {
    const cached = load(LS_MARKET, null);
    for (const url of [MARKET_API, MARKET_URL]) {
      try {
        // cache: "no-cache" = always revalidate the browser's copy with If-None-Match
        const r = await fetch(url, { cache: "no-cache", signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
        const m = await r.json();
        const prices = convertMarket(m);
        save(LS_MARKET, { prices });
        return prices;
      } catch (e) {
        console.warn("market prices unavailable from " + url, e);
      }
    }
    if (cached?.prices) return cached.prices;
    return fetch("data/prices.json").then((r) => r.json());
  }

  /**
   * Crystals on the market go by short names: "Dx", "Cx", "Bx", "Ax", "Sx" (alias or name), slug
   * "crystal_d", or "Crystal: D Grade" — all mean the item "Crystal: D-Grade" etc.
   */
  function crystalMarketId(p) {
    const m = [p.alias, p.name].map((s) => /^\s*([dcbas])\s*x\s*$/i.exec(s || "")).find(Boolean)
      || /^\s*crystal\W*([dcbas])\W*grade\s*$/i.exec(p.name || "");
    return m ? CRYSTAL_ID[m[1].toLowerCase()] : null;
  }

  /** Icon of an enchant scroll. The game's file names are swapped: weapon scrolls use the "armor" picture and vice versa. */
  function scrollIcon(name) {
    const m = /enchant (weapon|armor)/i.exec(name);
    return m ? `etc_scroll_of_enchant_${m[1].toLowerCase() === "weapon" ? "armor" : "weapon"}_i00` : undefined;
  }

  // ---------- init ----------
  async function init() {
    const [data, prices, duals, crystals, shops, luxury, sets] = await Promise.all([
      fetch("data/recipes.json").then((r) => r.json()),
      loadMarket(),
      fetch("data/duals.json").then((r) => r.json()).catch(() => null),
      fetch("data/crystals.json").then((r) => r.json()).catch(() => null),
      fetch("data/shops.json").then((r) => r.json()).catch(() => null), // materials sold by NPCs (gemstones…)
      fetch("data/luxury.json").then((r) => r.json()).catch(() => null), // Luxury Shop: items for crystals
      fetch("data/sets.json").then((r) => r.json()).catch(() => null), // armor set bonuses
    ]);
    state.knownSets = sets?.sets || [];
    if (shops) Object.assign(state.shopTowns, shops.shops);
    state.items = data.items;
    state.recipes = data.recipes;
    // extra sources only fill in fields the item does not have yet (e.g. crystals, group)
    const mergeItems = (src) => {
      for (const [id, it] of Object.entries(src)) state.items[id] = Object.assign({}, it, state.items[id]);
    };
    if (duals) {
      mergeItems(duals.items);
      Object.assign(state.shopTowns, duals.shops);
      state.recipes = state.recipes.concat(duals.recipes);
    }
    if (crystals) {
      mergeItems(crystals.items);
      Object.assign(state.shopTowns, crystals.shops);
    }
    if (luxury) {
      // Luxury Shop offers join the item's NPC shops, priced in crystals (see townPrice)
      for (const [id, offers] of Object.entries(luxury.items)) {
        if (!state.items[id]) continue;
        const lux = offers.map((o) => {
          const npc = luxury.npcs[o.npc] || {};
          return { town: `${npc.town || ""} Luxury${npc.name ? ` (${npc.name})` : ""}`.trim(), rate: 0, lux: o.cost };
        });
        state.shopTowns[id] = (state.shopTowns[id] || []).concat(lux);
      }
    }
    for (const r of state.recipes) {
      state.recipeById.set(r.id, r);
      if (!state.byProduct.has(r.productId)) state.byProduct.set(r.productId, []);
      state.byProduct.get(r.productId).push(r);
      for (const ing of r.ingredients) {
        if (!state.usedIn.has(ing.id)) state.usedIn.set(ing.id, new Set());
        state.usedIn.get(ing.id).add(r.productId);
      }
    }
    const byName = new Map(Object.values(state.items).map((it) => [norm(it.name), it.id]));
    for (const p of prices.prices) {
      let id = crystalMarketId(p) || byName.get(norm(p.name));
      if (!id) {
        // market item not used in any recipe (e.g. enchant scrolls) — keep it for the prices view
        id = "m:" + norm(p.name).replace(/ /g, "-");
        state.items[id] = { id, name: p.name, icon: scrollIcon(p.name) };
      }
      state.marketIds.set(p.name, id);
      state.market[id] = { name: p.name, buy: p.buy, sell: p.sell, last: p.last, change: p.change, alias: p.alias, stats: p.stats };
    }
    const live = prices.source === "l2legacy-tools", since = prices.history;
    if (since?.readings) $("#trade-history").textContent = `Historia cen od ${new Date(since.since).toLocaleDateString("pl-PL")}, ${since.readings} ${plural(since.readings, "odczyt", "odczyty", "odczytów")} tabeli.`;
    $("#meta").textContent = `Server ${prices.server} · ceny z ${prices.updated}${live ? "" : " (offline)"}`;
    $("#prices-meta").innerHTML = (live
      ? `Ceny z <a href="https://l2legacy-tools.pages.dev/#market" target="_blank" rel="noopener">l2legacy-tools.pages.dev</a>, aktualizacja ${esc(prices.updated)} (serwer sprawdza co 10 min, pobiera tylko po zmianie).`
      : `Tabela „Server: ${esc(prices.server)}”, aktualizacja ${esc(prices.updated)} (kopia lokalna — l2legacy-tools niedostępne).`)
      + ` Sklep NPC = standardowa cena itemu z lineage2wiki.org. Luxury Shop (Giran) = cena w kryształach`
      + ` × standardowa cena kryształu z NPC (C: Crimson Sword*Crimson Sword → crystallize).`
      + ` Twoje ceny zapisują się też w adresie strony (?ceny=…), więc link pokazuje innym Twoje wyliczenia.`;

    const fromUrl = applyUrlPrices();
    save(LS_PRICES, state.overrides); // also writes your own prices into the address
    bind();
    route();
    if (fromUrl) toast(`Wczytano ${fromUrl} ${fromUrl === 1 ? "cenę" : fromUrl < 5 ? "ceny" : "cen"} z linku`);
  }

  init().catch((e) => {
    console.error(e);
    $("#meta").textContent = "Błąd ładowania danych: " + e.message;
  });
})();
