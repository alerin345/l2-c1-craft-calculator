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
    market: {},           // id -> {buy,sell,last,change,base,alias}
    overrides: load(LS_PRICES, {}), // id -> {buy?, sell?, shop?: bool}
    modes: load(LS_MODES, {}),      // id -> "buy" | "craft"
    opts: Object.assign({ count: 1, strategy: "auto", recipeCost: false, useShop: true }, load(LS_OPTS, {})),
    view: "catalog",
    shopTowns: {},        // id -> [town] where an NPC shop sells it (duals.json)
    selected: null,       // recipe id
    collapsed: new Set(),
    knownSets: [],        // data/sets.json: armor sets with a bonus {pieces, optional, bonus, shield}
  };
  const catalog = Object.assign(
    { cat: "", grade: "", armor: "", sub: "", src: "", sort: "grade", sortDual: "cry", q: "", onlyMarket: false, onlyComplete: false, missingOpen: true },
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
  const CAT_ICON = { weapon: "⚔", dual: "⚔", armor: "🛡", jewelry: "💍", arrow: "➶", shots: "✦", material: "⛏", other: "…" };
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
   * Unit cost of obtaining one `id` in column `col`; memoised per render.
   * `missing` / `est` count the ingredients without any price / with an estimated one.
   */
  function evalItem(id, col, memo, stack = new Set()) {
    const key = col + ":" + id;
    if (memo.has(key)) return memo.get(key);
    const p = priceFor(id, col);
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
      ? { unit: craftUnit, decision, missing: craftMissing, est: craftEst, recipe: rec, price: p, craftUnit }
      : { unit: p.value ?? 0, decision, missing: decision === "missing" ? 1 : 0, est: 0, recipe: rec, price: p, craftUnit };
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
      if (Number(m[1]) !== state.selected) { state.selected = Number(m[1]); state.collapsed.clear(); }
      show("item");
    } else if (h === "#ceny") show("prices");
    else if (h === "#krysztaly") show("crystals");
    else if (h === "#sety") show("sets");
    else if (/^#set=/.test(h)) { setPageId = decodeURIComponent(h.slice(5)); show("set"); }
    else if (/^#k=[dcbas]$/.test(h)) { crystalPage.grade = h.slice(3); show("crystal"); }
    else {
      if (h === "#duale") Object.assign(catalog, { cat: "dual", sub: "", armor: "" });
      show("catalog");
    }
    if (toTop) window.scrollTo({ top: 0 });
    toTop = false;
  }
  function updateTabs() {
    const tab = state.view === "crystal" ? "crystals" : state.view === "set" ? "sets" : state.view;
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.nav === tab));
  }
  function show(view) {
    state.view = view;
    for (const v of ["catalog", "item", "crystals", "crystal", "sets", "set", "prices"]) $("#view-" + v).classList.toggle("hidden", v !== view);
    if (view === "catalog") renderCatalog();
    else if (view === "item") { renderDetail(); window.scrollTo({ top: 0 }); }
    else if (view === "crystals") renderCrystals();
    else if (view === "crystal") { renderCrystalPage(); window.scrollTo({ top: 0 }); }
    else if (view === "sets") renderSets();
    else if (view === "set") { renderSetPage(); window.scrollTo({ top: 0 }); }
    else renderPrices();
    updateTabs();
  }
  const VIEW_HASH = { catalog: "", crystals: "#krysztaly", sets: "#sety", prices: "#ceny" };
  const nav = (view) => go(VIEW_HASH[view] ?? "");
  const openRecipe = (id) => go("#r=" + id);
  function openProduct(pid) {
    const r = bestRecipe(String(pid));
    if (r) openRecipe(r.id);
  }
  function rerender() {
    if (state.view === "catalog") renderCatalog();
    else if (state.view === "item") renderDetail();
    else if (state.view === "crystals") renderCrystals();
    else if (state.view === "crystal") renderCrystalPage();
    else if (state.view === "sets") renderSets();
    else if (state.view === "set") renderSetPage();
    else renderPrices();
  }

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
  function invalidate() { catalogCache = null; ratioCache = null; cryCache = null; cryUnitCache.clear(); }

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

  function renderCatalog() {
    const all = catalogRows();
    const q = norm(catalog.q || "");
    const base = all
      .filter((r) => !catalog.onlyMarket || r.market != null)
      .filter((r) => !catalog.onlyComplete || r.cost.sell.missing === 0)
      .filter((r) => !q || norm(r.it.name + " " + typeLabel(r.it)).includes(q));

    // category list
    const cats = Object.keys(CAT_LABEL).filter((c) => all.some((r) => r.cat === c));
    $("#cat-list").innerHTML = [["", "Wszystko", "★"], ...cats.map((c) => [c, CAT_LABEL[c], CAT_ICON[c]])]
      .map(([c, label, ico]) => {
        const n = c ? base.filter((r) => r.cat === c).length : base.length;
        return `<button class="cat-btn ${catalog.cat === c ? "active" : ""}" data-cat="${c}"><span class="cat-ico">${ico}</span>${label}<span class="cnt">${n}</span></button>`;
      }).join("");

    const byCat = base.filter((r) => !catalog.cat || r.cat === catalog.cat);
    $("#grade-chips").innerHTML = chip("grade", "", "Każdy", null, !catalog.grade) +
      GRADES.filter((g) => all.some((r) => r.grade === g && (!catalog.cat || r.cat === catalog.cat)))
        .map((g) => chip("grade", g, GRADE_LABEL[g], byCat.filter((r) => r.grade === g).length, catalog.grade === g, `data-g="${g}"`)).join("");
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

    $("#catalog-table").classList.toggle("show-cry", catalog.cat === "dual");
    const incomplete = rows.filter((r) => r.cost.sell.missing).length;
    const estimated = rows.filter((r) => !r.cost.sell.missing && r.cost.sell.est).length;
    const forced = state.opts.strategy !== "auto";
    $("#catalog-meta").textContent = `${rows.length} itemów${incomplete ? ` · ${incomplete} z niepełnym kosztem` : ""}${estimated ? ` · ${estimated} z ceną szacowaną (≈)` : ""}` +
      (forced ? ` · półprodukty: ${state.opts.strategy === "craft" ? "craftuj wszystko" : "kupuj gotowe"}` : "");
    $("#strategy-side").value = state.opts.strategy;
    $("#strategy-block").classList.toggle("warn", forced);
    $("#strategy-block .strategy-warn").classList.toggle("hidden", !forced);
    renderMissingPanel(rows);

    const star = '<span class="missing" title="brak ceny części składników">*</span>';
    const costCell = (r, col, best, sep = "") =>
      `<td class="num ${sep}" data-label="Craft ${col === "buy" ? "skup" : "kupno"}">${r.cost[col].est ? estMark : ""}${priceTag(col, r.cost[col].unit, best === col, r.cost[col].missing ? star : "")}</td>`;
    const shopCell = (r, best) => r.shopAvail
      ? `<td class="num sep" data-label="NPC">${priceTag("shop", r.shop, best === "shop")}${r.town ? `<div class="town">${esc(r.town)}</div>` : ""}</td>`
      : `<td class="num sep" data-label="NPC" title="${r.shop ? `Nie ma w sklepie NPC (cena bazowa ${fmt(r.shop)})` : "Nie ma w sklepie NPC"}"><span class="p na">nie ma</span></td>`;
    $("#catalog-table tbody").innerHTML = rows.map((r) => {
      const profitCls = r.profit == null ? "muted" : r.profit >= 0 ? "pos" : "neg";
      // cheapest way to get one: craft via skup / craft via kupno (complete costs only) / NPC shop
      const best = cheapest([
        ["buy", r.cost.buy.missing ? null : r.cost.buy.unit],
        ["sell", r.cost.sell.missing ? null : r.cost.sell.unit],
        ["shop", r.shopAvail ? r.shop : null],
      ]);
      return `<tr data-open="${r.recipe.id}" tabindex="0">
        <td class="rt-main"><div class="item-cell">${iconHtml(r.it)}
          <div><div class="item-name">${esc(r.it.name)} ${gradeHtml(r.grade)}</div>
          <div class="item-sub">${esc(typeLabel(r.it))}${r.it.stats ? " · " + statsHtml(r.it) : ""}${r.rates.some((x) => x < 100) ? ` · szansa ${r.rates.join("/")}%` : ""}</div></div>
        </div></td>
        <td class="num hide-sm muted">${r.recipe.kind === "dual" ? "BS" : r.level}</td>
        ${costCell(r, "buy", best, "sep")}
        ${costCell(r, "sell", best)}
        ${shopCell(r, best)}
        <td class="num" data-label="Rynek">${r.market != null ? fmt(r.market) : '<span class="muted">—</span>'}</td>
        <td class="num sep ${profitCls}" data-label="Zysk">${r.profit != null ? (r.cost.sell.est ? "≈ " : "") + fmtSigned(r.profit) + (r.cost.sell.missing ? "*" : "") : "—"}</td>
        ${cryCells(r)}
      </tr>`;
    }).join("") || `<tr><td colspan="9" class="empty-row">Brak itemów dla wybranych filtrów. <button class="link-btn" id="clear-filters-inline">Wyczyść filtry</button></td></tr>`;

    const active = [catalog.cat, catalog.grade, catalog.armor, catalog.src, catalog.sub, catalog.onlyMarket, catalog.onlyComplete].filter(Boolean).length;
    const summary = [catalog.cat && CAT_LABEL[catalog.cat], catalog.grade && GRADE_LABEL[catalog.grade],
      catalog.armor && ARMOR_TYPES[catalog.armor], catalog.src && SRC_LABEL[catalog.src], catalog.sub && subLabel(catalog.sub)].filter(Boolean).join(" · ");
    $("#filters-toggle").innerHTML = `Filtry${active ? `<span class="cnt">${esc(summary || active)}</span>` : ""} ${$("#filters").classList.contains("open") ? "▴" : "▾"}`;
    $("#only-market").checked = catalog.onlyMarket;
    $("#only-complete").checked = catalog.onlyComplete;
    $("#catalog-sort").value = sortKey;
    if (document.activeElement !== $("#catalog-search")) $("#catalog-search").value = catalog.q || "";
    // keep the URL and header tab in step with the dual filter (sidebar can switch it too)
    const want = catalog.cat === "dual" ? "#duale" : "";
    if (location.hash !== want && (location.hash === "" || location.hash === "#duale")) {
      history.replaceState(null, "", want || location.pathname + location.search);
    }
    updateTabs();
    save(LS_CATALOG, catalog);
  }

  function cryCells(r) {
    if (!r.cry) return `<td class="num col-cry muted" data-label="Cry">—</td><td class="num col-cry muted" data-label="Cena / cry">—</td>`;
    const u = r.cryUnit, m = r.cryMarket, star = r.cost.sell.missing ? "*" : "";
    const cls = m == null ? "" : u.sell <= m ? "pos" : "neg";
    const title = `skup: ${fmt(u.buy, 1)} / cry · kupno: ${fmt(u.sell, 1)} / cry` +
      (m != null ? ` · ${itemName(r.cry.id)} na rynku: ${fmt(m)}` : ` · brak ceny ${itemName(r.cry.id)}`);
    return `<td class="num col-cry" data-label="Cry">${fmt(r.cry.qty)}${gradeHtml(r.grade)}</td>
      <td class="num col-cry ${cls}" data-label="Cena / cry" title="${esc(title)}">${r.cost.sell.est ? estMark : ""}${fmt(u.sell, 1)}${star}</td>`;
  }

  function renderMissingPanel(rows) {
    const counts = new Map();
    for (const r of rows) for (const id of r.missingIds) counts.set(id, (counts.get(id) || 0) + 1);
    const limit = matchMedia("(max-width: 640px)").matches ? 4 : 12;
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
    const box = $("#missing-panel");
    if (!top.length) { box.innerHTML = ""; return; }
    const affected = rows.filter((r) => r.missingIds.size).length;
    box.innerHTML = `<details class="missing-box" ${catalog.missingOpen ? "open" : ""}>
      <summary><b>Uzupełnij brakujące ceny</b> — ${affected} z ${rows.length} itemów ma niepełny koszt.
        <span class="muted">Najczęściej brakuje:</span></summary>
      <div class="missing-grid">
        ${top.map(([id, n]) => `<label class="missing-item">
          ${iconHtml(state.items[id])}
          <span class="mi-name">${esc(itemName(id))}<span class="muted small">potrzebny w ${n} ${n === 1 ? "itemie" : "itemach"}</span></span>
          <input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${id}" aria-label="Cena ${esc(itemName(id))}">
        </label>`).join("")}
      </div>
      <p class="muted small">Wpisana cena trafia do obu kolumn (skup i kupno). Szczegóły i edycja: zakładka <a href="#ceny">Ceny</a>.</p>
    </details>`;
  }

  // ---------- detail ----------
  function renderDetail() {
    const box = $("#detail");
    const recipe = state.recipeById.get(state.selected);
    if (!recipe) { box.innerHTML = ""; return; }

    const prod = state.items[recipe.productId] || { name: recipe.name };
    const variants = (state.byProduct.get(recipe.productId) || []).slice().sort((a, b) => a.rate - b.rate);
    const count = Math.max(1, Number(state.opts.count) || 1);
    const memo = new Map();
    const cost = { buy: craftCost(recipe, "buy", memo), sell: craftCost(recipe, "sell", memo) };
    const outQty = recipe.productQty * count;
    const crafts = count;
    const pm = state.market[recipe.productId];
    const prodBuy = marketPrice(recipe.productId, "buy");
    const prodSell = marketPrice(recipe.productId, "sell");
    const shop = shopPrice(recipe.productId);
    const usedIn = [...(state.usedIn.get(recipe.productId) || [])].map((id) => state.items[id]).filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
    const missing = new Set([...collectMissing(recipe, "buy", memo), ...collectMissing(recipe, "sell", memo)]);

    const estimated = new Set([...collectEstimated(recipe, "buy", memo), ...collectEstimated(recipe, "sell", memo)]);

    // cheapest way to get one: craft (mats via skup / kupno) or the NPC shop
    const unit = cost.sell.unit, unitB = cost.buy.unit;
    const shopAvail = inShop(recipe.productId);
    const town = chosenTown(recipe.productId);
    const ways = [["buy", cost.buy.missing ? null : unitB], ["sell", cost.sell.missing ? null : unit], ["shop", shopAvail ? shop : null]];
    const best = cheapest(ways);
    const WAY_LABEL = { buy: "craft z matsów ze skupu", sell: "craft z matsów z kupna", shop: "kupno u NPC" };

    // verdict
    let verdict;
    const approx = estimated.size ? " (szacunkowo)" : "";
    if (missing.size) {
      verdict = `<div class="verdict warn-v">
        <div class="v-title">Koszt niepełny — brakuje ${missing.size} ${missing.size === 1 ? "ceny" : "cen"}</div>
        <div class="v-sub">Wpisz ceny poniżej (liczone są jako 0, więc koszt jest zaniżony).</div>
        <div class="missing-grid">${[...missing].map((id) => `<label class="missing-item">${iconHtml(state.items[id])}
          <span class="mi-name">${esc(itemName(id))}</span>
          <input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${id}"></label>`).join("")}</div>
      </div>`;
    } else if (best === "shop") {
      verdict = `<div class="verdict shop-v">
        <div class="v-title">Taniej kupić u NPC${approx}</div>
        <div class="v-sub">Sklep NPC${town ? ` (${esc(townLabel(town))})` : ""} <b>${fmt(shop)}</b> — craft kosztuje
          ${fmt(unitB)} (skup) / ${fmt(unit)} (kupno).${prodSell != null ? ` Rynek ${fmt(prodSell)} → <b>${fmtSigned(prodSell - shop)}</b> / szt. przy odsprzedaży.` : ""}</div>
      </div>`;
    } else if (prodSell != null) {
      const diff = prodSell - unit, pct = unit > 0 ? diff / unit * 100 : 0;
      const diffB = prodSell - unitB;
      const [cls, title] = diff >= 0 ? ["good-v", "Craft się opłaca"]
        : diffB >= 0 ? ["warn-v", "Opłaca się tylko przy matsach ze skupu"]
          : ["bad-v", "Taniej kupić gotowy"];
      verdict = `<div class="verdict ${cls}">
        <div class="v-title">${title}${approx}</div>
        <div class="v-sub">${best ? `Najtaniej: ${WAY_LABEL[best]}, <b>${fmt(ways.find((w) => w[0] === best)[1])}</b> / szt. ` : ""}Rynek ${fmt(prodSell)} vs koszt craftu ${fmt(unit)} (kupno matsów) →
          <b>${fmtSigned(diff)}</b> / szt. (${fmtSigned(pct).replace(/\s/g, "")}%).
          Przy matsach ze skupu: <b>${fmtSigned(diffB)}</b> / szt.</div>
      </div>`;
    } else {
      verdict = `<div class="verdict neutral-v">
        <div class="v-title">Brak ceny rynkowej produktu</div>
        <div class="v-sub">Wpisz, za ile sprzedaje się ${esc(prod.name)}, żeby policzyć zysk:
          <input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${recipe.productId}"></div>
      </div>`;
    }

    const estBox = estimated.size ? estimateCard(recipe, estimated, cost, prodSell, shopAvail ? shop : null, memo) : "";

    // one tile per way to get the item, the cheapest one marked
    const badge = (k) => (best === k ? `<span class="badge ${k}">najtaniej</span>` : "");
    const profitLine = (v) => (prodSell != null
      ? `<div class="s">zysk vs rynek <b class="${prodSell - v >= 0 ? "pos" : "neg"}">${fmtSigned(prodSell - v)}</b> / szt.</div>` : "");
    const craftTile = (col) => {
      const c = cost[col];
      return `<div class="tile ${col} ${best === col ? "best" : ""}">${badge(col)}
        <div class="t c-${col}">${ico(col)}Craft · ${col === "buy" ? "skup" : "kupno"}</div>
        <div class="v">${c.est ? estMark : ""}${fmt(c.unit)}${c.missing ? '<span class="missing">*</span>' : ""} <small>/ szt.</small></div>
        ${profitLine(c.unit)}
        <div class="s">matsy ${col === "buy" ? "przez skup (MAX Buy)" : "od ręki (MIN Sell)"} · ${crafts}× craft → ${fmtQty(outQty)} szt. = <b>${fmt(c.batch * crafts)}</b></div>
      </div>`;
    };
    const sellToNpc = basePrice(recipe.productId) ? fmt(basePrice(recipe.productId) / 2) : "—";
    const shopTile = `<div class="tile shop ${best === "shop" ? "best" : ""}">${badge("shop")}
      <div class="t c-shop">${ico("shop")}Kup u NPC</div>
      ${shopAvail
        ? `<div class="v">${fmt(shop)}</div>
           <div class="s">${town ? `${esc(townLabel(town))} · ` : ""}${town?.lux ? `1 cry = ${esc(luxCryText(town.lux))}` : town ? rateText(town) : ""}</div>${profitLine(shop)}`
        : `<div class="v na">nie ma w sklepie</div>`}
      <div class="s">sprzedaż do NPC <b>${sellToNpc}</b></div>
    </div>`;
    const prodTile = `<div class="tile prod">
      <div class="t" style="color:var(--gold)">Rynek gotowego</div>
      <div class="v">${fmt(prodSell)}</div>
      <div class="s">wystawiony najtaniej (MIN Sell)</div>
      <div class="s">skup (MAX Buy) <b>${fmt(prodBuy)}</b>${pm?.last != null ? ` · ostatnio <b>${fmt(pm.last)}</b>` : ""}</div>
    </div>`;

    // the ways on one scale, gold line = market price
    const bars = ways.filter(([k, v]) => v != null || (k !== "shop" && cost[k].missing));
    const top = Math.max(prodSell || 0, ...bars.map(([k, v]) => v ?? cost[k].unit)) || 1;
    const scale = bars.length >= 2 ? `<div class="scale">
      <div class="muted small">Porównanie na jednej skali${prodSell != null ? ` · złota kreska = rynek ${fmt(prodSell)}` : ""}</div>
      ${bars.map(([k, v]) => {
        const val = v ?? cost[k].unit;
        return `<div class="bar-row ${best === k ? "best" : ""}">
          <span class="c-${k}">${ico(k)} ${k === "shop" ? "NPC" : `Craft · ${k === "buy" ? "skup" : "kupno"}`}</span>
          <div class="track"><div class="fill ${k}" style="width:${(val / top * 100).toFixed(1)}%"></div>
            ${prodSell != null ? `<div class="mline" style="left:${(prodSell / top * 100).toFixed(1)}%"></div>` : ""}</div>
          <span class="num">${k !== "shop" && cost[k].est ? estMark : ""}${best === k ? `<b>${fmt(val)}</b>` : fmt(val)}${v == null ? '<span class="missing">*</span>' : ""}</span>
        </div>`;
      }).join("")}
    </div>` : "";
    const cryCard = crystalCard(prod, cost);

    box.innerHTML = `
      <button class="btn ghost share-btn" data-copy-link title="Link z tą stroną i Twoimi cenami (?ceny=…)">🔗 Kopiuj link z cenami</button>
      <div class="detail-head">
        ${iconHtml(prod, "lg")}
        <div class="dh-main">
          <h1 class="h1">${esc(prod.name)} ${gradeHtml(prod.grade)}</h1>
          <div class="info">${prod.cat ? `<span class="pill">${esc(CAT_LABEL[prod.cat] || "")}</span>${prod.sub && !["material", "arrow", "etcitem"].includes(prod.sub) ? `<span class="pill">${esc(typeLabel(prod))}</span>` : ""}` : ""}
            ${prod.stats ? `<span class="stats">${statsHtml(prod)}</span>` : ""}</div>
          <div class="info muted">${recipe.kind === "dual"
            ? `Blacksmith (multisell z lineage2wiki C1): 2 miecze + adena · miecze ze sklepu NPC z narzutem miasta (np. Giran 10%; miasto zmienisz w „Ceny składników”)`
            : `${esc(recipe.name)} · Create Item lvl ${recipe.level} · ${recipe.mp} MP${recipe.productQty > 1 ? ` · ${recipe.productQty} szt. z craftu` : ""}`}</div>
        </div>
      </div>

      <div class="toolbar">
        ${variants.length > 1 ? `<div class="seg" role="group" aria-label="Wariant receptury">${variants.map((v) =>
          `<button class="seg-btn ${v.id === recipe.id ? "active" : ""}" data-recipe="${v.id}">${v.rate}%</button>`).join("")}</div>` : `<span class="pill">szansa ${recipe.rate}%</span>`}
        <label class="stepper">Ilość craftów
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
        <label class="check"><input type="checkbox" id="opt-shop" ${state.opts.useShop ? "checked" : ""}> sklep NPC gdy taniej</label>
        <label class="check"><input type="checkbox" id="opt-recipe" ${state.opts.recipeCost ? "checked" : ""}> wlicz recepturę</label>
      </div>

      ${verdict}
      ${estBox}

      <div class="tiles">
        ${craftTile("buy")}
        ${craftTile("sell")}
        ${shopTile}
        ${prodTile}
      </div>
      ${scale}
      ${cryCard ? `<div class="cards cards-single">${cryCard}</div>` : ""}

      <div class="section-title">
        <h2>Drzewo materiałów</h2>
        <span class="muted small">cena za 1 szt. w każdym źródle · podświetlona = użyta w wyliczeniu · kolor sumy = skąd kupujesz · ▸ zwiń/rozwiń · przycisk przy półprodukcie: auto → kup → craft</span>
      </div>
      <div class="table-scroll">
        <table class="grid tree rtable" style="--cols:3">
          <thead>
            <tr>
              <th>Składnik</th><th class="num">Ilość</th>
              <th class="num grp-shop sep">${ico("shop")} NPC</th>
              <th class="num grp-buy">${ico("buy")} Skup</th>
              <th class="num grp-sell">${ico("sell")} Kupno</th>
              <th class="num sep" title="Suma przy matsach przez skup">Σ wariant skup</th>
              <th class="num" title="Suma przy matsach od ręki">Σ wariant kupno</th>
            </tr>
          </thead>
          <tbody>${treeRows(recipe, count, memo)}</tbody>
          <tfoot><tr>
            <td colspan="5" class="rt-main">Razem (${count}× craft)</td>
            <td class="num sep c-buy" data-label="Σ skup">${cost.buy.est ? estMark : ""}${fmt(cost.buy.batch * count)}</td>
            <td class="num c-sell" data-label="Σ kupno">${cost.sell.est ? estMark : ""}${fmt(cost.sell.batch * count)}</td>
          </tr></tfoot>
        </table>
      </div>
      ${questNote(recipe)}

      <details class="section" open>
        <summary><h2>Lista zakupów</h2><span class="muted small">co faktycznie kupujesz w każdym wariancie</span></summary>
        <div class="table-scroll">${shoppingTable(recipe, count, memo)}</div>
      </details>

      <details class="section">
        <summary><h2>Ceny składników</h2><span class="muted small">edytuj ceny użyte w tym craftcie</span></summary>
        <div class="table-scroll">${ingredientPriceTable(recipe, memo)}</div>
      </details>

      ${usedIn.length ? `<div class="section-title"><h2>Używany do craftu</h2></div>
        <div class="used-in">${usedIn.map((it) => `<button data-product="${it.id}">${iconHtml(it)}${esc(it.name)} ${gradeHtml(it.grade)}</button>`).join("")}</div>` : ""}
    `;
  }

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
      <div class="v-title">≈ Ceny szacowane (${ids.size})</div>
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
    return `<div class="card">
      <h3>Po crystallize</h3>
      <div class="row">${iconHtml(state.items[cry.id])} ${esc(itemName(cry.id))} <b>${fmt(cry.qty)} szt.</b></div>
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
        const title = fb ? ` title="brak ceny ${COL_LABEL[col]} — użyto ceny z drugiej kolumny · kliknij, aby zmienić"` : "";
        return `<td class="num" ${L}${title}><span class="p best ${col} ${fb ? "fallback" : ""} editable" ${editAttrs(id, col)}>${fmt(r.unit, digits(r.unit))}</span></td>`;
      };
      const sumCell = (col, sep = "") => {
        const r = act[col], L = `data-label="Σ ${col === "buy" ? "skup" : "kupno"}"`;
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
          <span class="toggle ${expandable ? "" : "leaf"}" data-path="${path}">${expandable ? (open ? "▾" : "▸") : ""}</span>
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

  function shoppingTable(recipe, count, memo) {
    return shoppingTableMulti([{ recipe, mult: count }], memo);
  }
  /**
   * Materials actually bought for crafting `entries` [{recipe, mult (crafts), cols?}] in the columns
   * `cols` (skup / kupno variants); an entry with its own `cols` counts only in those.
   */
  function shoppingTableMulti(entries, memo, cols = COLS) {
    const list = new Map(); // id -> {buy:qty, sell:qty}
    const visit = (ings, mult, col) => {
      for (const ing of ings) {
        if (!includeIngredient(ing.id)) continue;
        const r = memo.get(col + ":" + ing.id) || evalItem(ing.id, col, memo);
        const q = ing.qty * mult;
        if (r.decision === "craft") visit(r.recipe.ingredients, q / r.recipe.productQty / (r.recipe.rate / 100), col);
        else {
          const e = list.get(ing.id) || { buy: 0, sell: 0 };
          e[col] += q;
          list.set(ing.id, e);
        }
      }
    };
    for (const en of entries) for (const col of cols) if (!en.cols || en.cols.includes(col)) visit(en.recipe.ingredients, en.mult, col);
    const rows = [...list.entries()].sort((a, b) => itemName(a[0]).localeCompare(itemName(b[0])));
    const tot = { buy: 0, sell: 0 }, totEst = { buy: false, sell: false };
    const LABEL = { buy: "Wariant skup", sell: "Wariant kupno" };
    const qty = (v) => fmtQty(Math.ceil(v * 100) / 100);
    const body = rows.map(([id, e]) => {
      const cells = cols.map((col) => {
        const r = memo.get(col + ":" + id), c = e[col] ? r.unit * e[col] : 0;
        tot[col] += c;
        if (e[col] && r.est) totEst[col] = true;
        if (!e[col]) return `<td class="num sep" data-label="${LABEL[col]}"><span class="muted">—</span></td>`;
        const sum = r.decision === "missing" ? '<span class="missing">brak ceny</span>'
          : r.price.source === "shop" ? `<span class="c-shop">${ico("shop")} ${fmt(c)}</span>` : `<span class="c-${col}">${r.est ? estMark : ""}${fmt(c)}</span>`;
        return `<td class="num sep" data-label="${LABEL[col]}">${sum}<div class="qty">${qty(e[col])} szt.</div></td>`;
      }).join("");
      // the unit price, editable right here (a missing one gets an input)
      const priceCols = cols.filter((col) => e[col]);
      const missing = priceCols.some((col) => memo.get(col + ":" + id).decision === "missing");
      const est = priceCols.map((col) => memo.get(col + ":" + id).price.est).filter(Boolean).pop();
      const unit = missing || est
        ? `<input class="price-input inline ${est ? "est-in" : ""}" type="number" min="0" inputmode="numeric" placeholder="${est ? `≈ ${fmt(est.value)}` : "cena za szt."}" ${est ? `title="${esc(estTitle(est))}"` : ""} data-both="${esc(id)}" aria-label="Cena ${esc(itemName(id))}">`
        : [...new Set(priceCols.map((col) => {
          const r = memo.get(col + ":" + id);
          if (r.price.source === "shop") return `<span class="c-shop">NPC ${fmt(r.unit, r.unit < 10 ? 2 : 0)}</span>`;
          return `<span class="c-${col}">${col === "buy" ? "skup" : "kupno"} <span class="editable" ${editAttrs(id, col)}>${fmt(r.unit, r.unit < 10 ? 2 : 0)}</span></span>`;
        }))].join(" · ");
      return `<tr>
        <td class="rt-main"><div class="tree-name">${iconHtml(state.items[id])}<div><div>${esc(itemName(id))}</div>
          <div class="unit-price">${unit}${missing ? "" : ' <span class="muted">/ szt.</span>'}</div></div></div></td>
        ${cells}
      </tr>`;
    }).join("");
    return `<table class="grid shop-list rtable" style="--cols:${cols.length}">
      <thead>
        <tr><th>Materiał</th>${cols.map((col) => `<th class="num sep c-${col}">${ico(col)} ${LABEL[col]}</th>`).join("")}</tr>
      </thead>
      <tbody>${body || `<tr><td colspan="${1 + cols.length}" class="muted">nic do craftu</td></tr>`}</tbody>
      <tfoot><tr><td class="rt-main">Razem</td>${cols.map((col) => `<td class="num sep c-${col}" data-label="${LABEL[col]}">${totEst[col] ? estMark : ""}${fmt(tot[col])}</td>`).join("")}</tr></tfoot>
    </table>`;
  }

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
    return `<tr>
      <td><div class="tree-name">${iconHtml(it)}<span class="${craftable ? "linkish" : ""}" ${craftable ? `data-product="${id}"` : ""}>${esc(it.name)}${m?.alias ? ` <span class="muted small">(${esc(m.alias)})</span>` : ""}</span></div></td>
      <td class="num"><input class="price-input ${over("buy")}" type="number" min="0" inputmode="numeric" data-price="${id}" data-col="buy" value="${val("buy")}" ${ph("buy")}></td>
      <td class="num"><input class="price-input ${over("sell")}" type="number" min="0" inputmode="numeric" data-price="${id}" data-col="sell" value="${val("sell")}" ${ph("sell")}></td>
      ${extra}
      <td class="num">${shop ? `<label class="check shop-check" title="${shopTowns(id) ? `Sklep NPC: ${esc(townsTitle(id))}` : "Zaznacz, jeśli item można kupić u NPC"}"><span class="c-shop">${fmt(shop)}</span> <input type="checkbox" data-shop="${id}" ${inShop(id) ? "checked" : ""}> w sklepie</label>${townSelect(id)}` : '<span class="muted">—</span>'}</td>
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
    return `<table class="grid">
      <thead><tr><th>Item</th><th class="num grp-buy">${ico("buy")} Skup (MAX Buy)</th><th class="num grp-sell">${ico("sell")} Kupno (MIN Sell)</th><th class="num grp-shop">${ico("shop")} Sklep NPC</th><th></th></tr></thead>
      <tbody>${sorted.map((id) => priceRow(id)).join("")}</tbody>
    </table>`;
  }

  // ---------- prices view ----------
  function renderPrices() {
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
      return priceRow(id, `<td class="num hide-sm ${ch > 0 ? "pos" : ch < 0 ? "neg" : "muted"}">${ch != null ? fmt(ch, 2) + "%" : "—"}</td>
        <td class="num hide-sm">${fmt(m?.last)}</td>`);
    }).join("") || `<tr><td colspan="7" class="empty-row">Brak itemów.</td></tr>`;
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

  function renderCrystals() {
    const all = crystalRows();
    const q = norm(cryView.q || "");
    const complete = all.filter((r) => !r.missing);

    // best price per crystal grade
    const grades = GRADES.filter((g) => CRYSTAL_ID[g] && all.some((r) => r.it.grade === g));
    // one card per crystal grade that has at least one item with a full cost
    $("#cry-best").innerHTML = grades.map((g) => {
      const best = complete.find((r) => r.it.grade === g);
      if (!best) return "";
      const cid = CRYSTAL_ID[g];
      const m = priceFor(cid, "sell").value;
      const marketHtml = m != null ? `rynek <b>${fmt(m)}</b>`
        : `rynek <input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${cid}" aria-label="Cena ${esc(itemName(cid))}">`;
      const diff = m != null ? best.perCry - m : null;
      return `<div class="card cry-card ${diff == null ? "" : diff <= 0 ? "good" : "bad"}" data-cry-open="${best.it.id}">
        <h3>${iconHtml(state.items[cid])} ${esc(itemName(cid))}</h3>
        <div class="big">${fmt(best.perCry, 1)} <span class="unit">/ cry</span></div>
        <div class="row">${iconHtml(best.it)} <span>${esc(best.it.name)} → ${fmt(best.cry.qty)} cry</span></div>
        <div class="row muted small">${srcHtml(best)} · koszt ${fmt(best.unit)}</div>
        <div class="row">${marketHtml}${diff != null ? ` · <b class="${diff <= 0 ? "pos" : "neg"}">${diff <= 0 ? "taniej" : "drożej"} o ${fmt(Math.abs(diff), 1)}</b>` : ""}</div>
        <div class="row"><button class="link-btn" data-go="#k=${g}">Planer zakupów →</button></div>
      </div>`;
    }).join("");

    const base = all.filter((r) => cryView.incomplete || !r.missing)
      .filter((r) => !q || norm(r.it.name + " " + typeLabel(r.it)).includes(q));
    $("#cry-grade-chips").innerHTML = chip("cgrade", "", "Każdy kryształ", null, !cryView.grade) +
      grades.map((g) => chip("cgrade", g, `Kryształ ${GRADE_LABEL[g]}`, base.filter((r) => r.it.grade === g).length, cryView.grade === g)).join("");
    const byGrade = base.filter((r) => !cryView.grade || r.it.grade === cryView.grade);
    $("#cry-src-chips").innerHTML = chip("csrc", "", "Każde źródło", null, !cryView.src) +
      Object.keys(CRY_SRC_LABEL).map((s) => chip("csrc", s, CRY_SRC_LABEL[s], byGrade.filter((r) => r.src === s).length, cryView.src === s)).join("");
    const rows = byGrade.filter((r) => !cryView.src || r.src === cryView.src);

    const hidden = all.length - complete.length;
    $("#cry-meta").textContent = `${rows.length} itemów · posortowane od najtańszej ceny za kryształ` +
      (!cryView.incomplete && hidden ? ` · ${hidden} ukrytych z niepełnym lub szacowanym kosztem` : "") +
      (state.opts.strategy !== "auto" ? ` · półprodukty: ${state.opts.strategy === "craft" ? "craftuj wszystko" : "kupuj gotowe"}` : "");

    $("#cry-table tbody").innerHTML = rows.slice(0, 400).map((r) => {
      const diff = r.market != null ? r.perCry - r.market : null;
      const star = r.missing > r.est ? '<span class="missing">*</span>' : "", mark = r.est ? estMark : "";
      return `<tr ${state.byProduct.has(r.it.id) ? `data-cry-open="${r.it.id}" tabindex="0"` : ""}>
        <td class="rt-main"><div class="item-cell">${iconHtml(r.it)}<div><div class="item-name">${esc(r.it.name)} ${gradeHtml(r.it.grade)}</div>
          <div class="item-sub">${esc(typeLabel(r.it))}</div></div></div></td>
        <td data-label="Skąd">${srcHtml(r)}</td>
        <td class="num" data-label="Kryształy">${fmt(r.cry.qty)}${gradeHtml(r.it.grade)}</td>
        <td class="num" data-label="Koszt itemu">${mark}${fmt(r.unit)}${star}</td>
        <td class="num" data-label="Cena / cry">${mark}<b>${fmt(r.perCry, 1)}</b>${star}</td>
        <td data-label="vs rynek" class="num ${diff == null ? "muted" : diff <= 0 ? "pos" : "neg"}">${diff == null ? "—" : (diff > 0 ? "+" : "") + fmt(diff, 1)}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="6" class="empty-row">Brak itemów dla wybranych filtrów.</td></tr>`;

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
  const setView = Object.assign({ grade: "", type: "", q: "", sort: "grade", off: {}, open: {} }, load(LS_SETS, {}));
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

  const SET_WAY_LABEL = { buy: "Craft · matsy ze skupu", sell: "Craft · matsy z kupna", npc: "NPC, reszta craft (kupno)" };
  const SET_WAY_KIND = { buy: "buy", sell: "sell", npc: "shop" };
  const plural = (n, one, few, many) => (n === 1 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many);
  // *  = some piece's craft lacks ingredient prices (understated); +n = n pieces with no price this way
  const setMarks = (x) => (x.inc ? '<span class="missing" title="koszt craftu części bez pełnych cen składników">*</span>' : "") +
    (x.miss ? ` <span class="missing" title="${x.miss} ${plural(x.miss, "część", "części", "części")} bez ceny tą drogą — nie wliczone">+${x.miss} bez ceny</span>` : "");
  const setHref = (set) => "#set=" + encodeURIComponent(set.id);

  /** The list of sets to pick from (#sety). */
  function renderSets() {
    const every = setRows();
    const hidden = every.filter((r) => !setAvailable(r.set));
    const all = setView.unavailable ? every : every.filter((r) => setAvailable(r.set));
    $("#set-unavailable").checked = !!setView.unavailable;
    $("#set-unavailable-n").textContent = hidden.length ? `(${hidden.length})` : "";
    const q = norm(setView.q || "");
    const byQ = all.filter((r) => !q || norm(r.set.name + " " + r.pieces.map((p) => p.it.name).join(" ")).includes(q));
    const grades = GRADES.filter((g) => all.some((r) => r.set.grade === g));
    $("#set-grade-chips").innerHTML = chip("sgrade", "", "Każdy", null, !setView.grade) +
      grades.map((g) => chip("sgrade", g, GRADE_LABEL[g], byQ.filter((r) => r.set.grade === g).length, setView.grade === g, `data-g="${g}"`)).join("");
    const byGrade = byQ.filter((r) => !setView.grade || r.set.grade === setView.grade);
    $("#set-type-chips").innerHTML = chip("stype", "", "Każdy typ", null, !setView.type) +
      Object.keys(SET_TYPE).map((t) => chip("stype", t, SET_TYPE[t], byGrade.filter((r) => r.set.type === t).length, setView.type === t)).join("");
    const rows = byGrade.filter((r) => !setView.type || r.set.type === setView.type);
    const gi = (g) => GRADES.indexOf(g);
    const bestKey = (r) => (r.best ? r.total[r.best].sum : Infinity);
    rows.sort(setView.sort === "mix" ? (a, b) => bestKey(a) - bestKey(b) || a.set.name.localeCompare(b.set.name)
      : setView.sort === "name" ? (a, b) => a.set.name.localeCompare(b.set.name)
      : (a, b) => gi(a.set.grade) - gi(b.set.grade) || a.set.name.localeCompare(b.set.name));
    $("#set-sort").value = setView.sort;
    if (document.activeElement !== $("#set-search")) $("#set-search").value = setView.q || "";
    $("#sets-meta").textContent = `${rows.length} ${plural(rows.length, "set", "sety", "setów")} · kliknij set, żeby zobaczyć szczegóły`;

    $("#sets-table tbody").innerHTML = rows.map((r) => {
      const cell = (k) => {
        const t = r.total[k];
        return `<td class="num" data-label="${{ buy: "Skup", sell: "Kupno", npc: "NPC + craft" }[k]}">${t.miss === r.on ? '<span class="p na">—</span>'
          : (t.est ? estMark : "") + priceTag(SET_WAY_KIND[k], t.sum, r.best === k) + setMarks(t)}</td>`;
      };
      return `<tr data-go="${setHref(r.set)}" tabindex="0">
        <td class="rt-main"><div class="item-cell">${iconHtml(r.pieces.find((p) => p.on)?.it || r.pieces[0].it)}
          <div><div class="item-name">${esc(r.set.name)} ${gradeHtml(r.set.grade)}</div>
          <div class="item-sub">${setAvailable(r.set) ? "" : '<span class="tag-not-npc">brak źródła w C1</span> · '}${SET_TYPE[r.set.type] || ""} · ${r.on} ${plural(r.on, "część", "części", "części")}${r.notNpc.length && r.notNpc.length < r.on ? ` · ${r.notNpc.length} nie od NPC` : r.notNpc.length ? "" : " · wszystko od NPC"}</div></div>
        </div></td>
        ${cell("buy")}${cell("sell")}${cell("npc")}
      </tr>`;
    }).join("") || `<tr><td colspan="4" class="empty-row">Brak setów dla wybranych filtrów.</td></tr>`;
    save(LS_SETS, setView);
    updateTabs();
  }

  /** lineage2wiki C1 page of an item, e.g. https://lineage2wiki.org/c1/item/439/karmian-tunic/ */
  const wikiUrl = (it) => `https://lineage2wiki.org/c1/item/${it.id}/${it.name.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/\s+/g, "-")}/`;
  function setBonusHtml(set, r) {
    const info = set.info;
    if (info) {
      return `<div class="card set-bonus">
        <h3>Bonus setu${info.name ? ` · ${esc(info.name)}` : ""}</h3>
        <div class="bonus">${(info.bonus || []).map((b) => `<div>${esc(b)}</div>`).join("")}</div>
        ${info.shield ? `<div class="muted small">z tarczą: ${esc(info.shield)}</div>` : ""}
        <div class="muted small">wymagane: ${(info.pieces || []).map((id) => esc(itemName(id))).join(", ")}</div>
      </div>`;
    }
    return `<div class="card set-bonus">
      <h3>Bonus setu</h3>
      <div class="muted small">lineage2wiki nie podaje bonusu dla tego setu w C1 — części dobrane po nazwie:
        ${r.pieces.filter((p) => !p.alt).map((p) => `<a href="${esc(wikiUrl(p.it))}" target="_blank" rel="noopener">${esc(p.it.name)}</a>`).join(" · ")}</div>
    </div>`;
  }

  /** One set's page (#set=<id>): the three ways as tiles, pieces with toggles, shopping lists. */
  function renderSetPage() {
    const box = $("#set-detail");
    const set = armorSets().find((x) => x.id === setPageId);
    if (!set) { box.innerHTML = `<p class="muted">Nie ma takiego setu. <a href="#sety">Lista setów</a></p>`; return; }
    const memo = new Map();
    const [r] = setRows(memo, [set]);
    const t = r.total, best = r.best;
    const on = r.pieces.filter((p) => p.on);

    const tile = (k) => {
      const kind = SET_WAY_KIND[k], x = t[k];
      let sub = "";
      if (k === "npc") {
        const fromNpc = on.filter((p) => p.cost.npc.src === "shop").length;
        sub = `<div class="s">od NPC <b>${fromNpc}</b> z ${on.length}${r.notNpc.length ? ` · reszta craft z matsów z kupna` : ""}</div>`;
      } else {
        sub = `<div class="s">matsy ${k === "buy" ? "przez skup (MAX Buy)" : "od ręki (MIN Sell)"} · craft każdej części</div>`;
      }
      return `<div class="tile ${kind} ${best === k ? "best" : ""}">${best === k ? `<span class="badge ${kind}">najtaniej</span>` : ""}
        <div class="t c-${kind}">${ico(kind)}${SET_WAY_LABEL[k]}</div>
        <div class="v">${x.miss === on.length ? "—" : (x.est ? estMark : "") + fmt(x.sum)}${x.inc ? '<span class="missing">*</span>' : ""}</div>
        ${sub}${x.miss ? `<div class="s missing">${x.miss} ${plural(x.miss, "część", "części", "części")} bez ceny — nie wliczone</div>` : ""}
      </div>`;
    };
    const bars = SET_WAYS.filter((k) => t[k].miss < on.length);
    const top = Math.max(1, ...bars.map((k) => t[k].sum));
    const scale = bars.length >= 2 ? `<div class="scale">
      <div class="muted small">Porównanie na jednej skali</div>
      ${bars.map((k) => `<div class="bar-row ${best === k ? "best" : ""}">
        <span class="c-${SET_WAY_KIND[k]}">${ico(SET_WAY_KIND[k])} ${k === "npc" ? "NPC + craft" : `Craft · ${k === "buy" ? "skup" : "kupno"}`}</span>
        <div class="track"><div class="fill ${SET_WAY_KIND[k]}" style="width:${(t[k].sum / top * 100).toFixed(1)}%"></div></div>
        <span class="num">${t[k].est ? estMark : ""}${best === k ? `<b>${fmt(t[k].sum)}</b>` : fmt(t[k].sum)}${t[k].inc || t[k].miss ? '<span class="missing">*</span>' : ""}</span>
      </div>`).join("")}</div>` : "";

    const WHY = { shield: "tarcza — osobny bonus, nie jest częścią setu", dup: "drugi item na to samo miejsce", extra: "nie jest potrzebne do bonusu" };
    const pieceRows = r.pieces.map((p) => {
      const c = p.cost, rec = bestRecipe(p.it.id);
      const name = rec ? `<a href="#r=${rec.id}">${esc(p.it.name)}</a>` : esc(p.it.name);
      const val = (k) => (c[k] == null ? '<span class="p na">—</span>'
        : (c.est[k] ? estMark : "") + priceTag(k, c[k], p.on && ((k === "shop" && c.npc.src === "shop") || (k === "sell" && c.npc.src === "craft")), c.inc[k] ? '<span class="missing">*</span>' : "", 0, false));
      const npcWay = c.npc.src === "shop" ? `<span class="c-shop">NPC${c.town ? ` · ${esc(c.town.town)}` : ""}</span>`
        : c.npc.src === "craft" ? '<span class="tag-not-npc">nie od NPC · craft (kupno)</span>' : '<span class="tag-not-npc">nie od NPC · brak ceny</span>';
      return `<tr class="${p.on ? "" : "off"}">
        <td class="rt-main"><div class="item-cell"><input type="checkbox" data-set-piece="${esc(set.id)}|${esc(p.it.id)}" ${p.on ? "checked" : ""} aria-label="Licz ${esc(p.it.name)}">${iconHtml(p.it)}<div><div class="item-name">${name}</div>
          <div class="item-sub">${SLOT_NAME[p.slot]}${p.alt && p.why ? ` · ${WHY[p.why]}` : ""}${rec ? "" : " · bez receptury"}</div>
          <div class="item-sub">${npcWay}</div></div></div></td>
        <td class="num" data-label="Craft skup">${val("buy")}</td><td class="num" data-label="Craft kupno">${val("sell")}</td><td class="num" data-label="NPC">${val("shop")}</td>
      </tr>`;
    }).join("");

    const crafted = (col, onlyNotNpc) => on.filter((p) => p.cost.recipe[col] && (!onlyNotNpc || p.cost.npc.src === "craft"))
      .map((p) => ({ recipe: p.cost.recipe[col], mult: 1 / p.cost.recipe[col].productQty / (p.cost.recipe[col].rate / 100), cols: [col] }));
    const npcBought = on.filter((p) => p.cost.npc.src === "shop");

    box.innerHTML = `
      <button class="btn ghost share-btn" data-copy-link title="Link z tym setem i Twoimi cenami (?ceny=…)">🔗 Kopiuj link z cenami</button>
      <div class="detail-head">
        <div class="set-icons">${on.map((p) => iconHtml(p.it, "lg")).join("")}</div>
      </div>
      <div class="dh-main set-title">
        <h1 class="h1">Set ${esc(set.name)} ${gradeHtml(set.grade)}</h1>
        <div class="info muted">${SET_TYPE[set.type] || ""} · liczone ${on.length} z ${r.pieces.length} ${plural(r.pieces.length, "części", "części", "części")} · zaznacz części, które dają bonus setu</div>
      </div>
      ${setAvailable(set) ? "" : `<div class="verdict warn-v"><div class="v-title">Tego setu nie da się zdobyć w kalkulatorze</div>
        <div class="v-sub">Części są na liście itemów C1 z lineage2wiki, ale żadnej części korpusu nie da się scraftować, kupić u NPC (także w Luxury Shop) ani nie ma jej na rynku. Możesz wpisać cenę ręcznie.</div></div>`}
      ${setBonusHtml(set, r)}
      <div class="tiles">${tile("buy")}${tile("sell")}${tile("npc")}</div>
      ${scale}
      ${r.notNpc.length ? `<p class="set-note">Nie od NPC: ${r.notNpc.map((p) => `<b>${esc(p.it.name)}</b>${p.cost.npc.src ? "" : " (brak ceny)"}`).join(", ")}</p>`
        : `<p class="set-note ok">Wszystkie części od NPC.</p>`}

      <div class="section-title"><h2>Części setu</h2>
        <span class="muted small">cena 1 szt. · podświetlona = użyta w wariancie NPC · <span class="missing">*</span> craft bez pełnych cen składników · ≈ z cenami szacowanymi</span></div>
      <div class="table-scroll">
        <table class="grid set-page-table rtable" style="--cols:3">
          <thead><tr><th>Część</th>
            <th class="num grp-buy">${ico("buy")} Craft skup</th><th class="num grp-sell">${ico("sell")} Craft kupno</th><th class="num grp-shop">${ico("shop")} NPC</th></tr></thead>
          <tbody>${pieceRows}</tbody>
          <tfoot><tr><td class="rt-main">Razem (${on.length})</td>
            <td class="num c-buy" data-label="Craft skup">${t.buy.est ? estMark : ""}${fmt(t.buy.sum)}${setMarks(t.buy)}</td><td class="num c-sell" data-label="Craft kupno">${t.sell.est ? estMark : ""}${fmt(t.sell.sum)}${setMarks(t.sell)}</td>
            <td class="num c-shop" data-label="NPC + craft" title="NPC + craft reszty (podświetlone ceny)">${t.npc.est ? estMark : ""}${fmt(t.npc.sum)}${setMarks(t.npc)}</td></tr></tfoot>
        </table>
      </div>

      <details class="section" open>
        <summary><h2>Lista zakupów — craft całego setu</h2><span class="muted small">matsy na wszystkie zaznaczone części (z szansą craftu)</span></summary>
        <div class="table-scroll">${shoppingTableMulti([...crafted("buy"), ...crafted("sell")], memo)}</div>
      </details>

      <details class="section" open>
        <summary><h2>Lista zakupów — NPC + craft reszty</h2><span class="muted small">części od NPC, reszta z matsów z kupna</span></summary>
        ${npcBought.length ? `<div class="table-scroll"><table class="grid rtable" style="--cols:1"><thead><tr><th>Od NPC</th><th class="num">Cena</th></tr></thead><tbody>
          ${npcBought.map((p) => `<tr><td class="rt-main"><div class="tree-name">${iconHtml(p.it)}<div><div>${esc(p.it.name)}</div>
            <div class="unit-price muted">${p.cost.town ? esc(townLabel(p.cost.town)) : ""}</div></div></div></td>
            <td class="num c-shop" data-label="Cena NPC">${fmt(p.cost.shop)}</td></tr>`).join("")}
          </tbody></table></div>` : ""}
        ${crafted("sell", true).length ? `<div class="table-scroll">${shoppingTableMulti(crafted("sell", true), memo, ["sell"])}</div>` : ""}
      </details>`;
    updateTabs();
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

  function renderCrystalPage() {
    const g = crystalPage.grade, cid = CRYSTAL_ID[g], it = state.items[cid];
    const rows = crystalRows().filter((r) => r.it.grade === g && !r.missing);
    const best = rows[0];
    const sell = priceFor(cid, "sell").value, buy = marketPrice(cid, "buy");
    const marketHtml = sell != null ? `<b>${fmt(sell)}</b>`
      : `<input class="price-input" type="number" min="0" inputmode="numeric" placeholder="cena" data-both="${cid}" aria-label="Cena ${esc(it.name)}">`;
    const diff = best && sell != null ? best.perCry - sell : null;
    $("#crystal-detail").innerHTML = `
      <div class="detail-head">
        ${iconHtml(it, "lg")}
        <div class="dh-main">
          <h1 class="h1">${esc(it.name)} ${gradeHtml(g)}</h1>
          <div class="info muted">Kryształ z crystallize itemów grade ${GRADE_LABEL[g]}${state.market[cid]?.alias ? ` · na rynku „${esc(state.market[cid].alias)}”` : ""}</div>
        </div>
      </div>
      <div class="cards cry-top">
        <div class="card prod">
          <h3>Najtaniej po krystalizacji</h3>
          ${best ? `<div class="big">${fmt(best.perCry, 1)} <span class="unit">/ cry</span></div>
            <div class="row linkish" data-cry-open="${best.it.id}">${iconHtml(best.it)} <span>${esc(best.it.name)} → ${fmt(best.cry.qty)} cry</span></div>
            <div class="row muted small">${srcHtml(best)} · koszt ${fmt(best.unit)}</div>`
            : `<div class="muted">Brak itemów z pełnym kosztem.</div>`}
        </div>
        <div class="card sell">
          <h3>Kryształ na rynku</h3>
          <div class="row">kupno (MIN Sell) ${marketHtml}</div>
          <div class="row">skup (MAX Buy) <b>${fmt(buy)}</b></div>
          ${diff != null ? `<div class="row">crystallize jest <b class="${diff <= 0 ? "pos" : "neg"}">${diff <= 0 ? "taniej" : "drożej"} o ${fmt(Math.abs(diff), 1)}</b> / cry</div>` : ""}
        </div>
      </div>

      <div class="section-title"><h2 class="h2">Planer zakupów</h2>
        <span class="muted small">najmniejszy łączny koszt, nadmiar kryształów tylko gdy wychodzi taniej</span></div>
      <div class="card plan">
        <div class="plan-form">
          <label class="plan-target">Potrzebuję <input id="plan-target" type="number" min="1" max="${PLAN_MAX}" step="1" inputmode="numeric" value="${crystalPage.target}"> kryształów</label>
          <div class="chips">${Object.entries(PLAN_SRC).map(([s, label]) =>
            `<label class="check"><input type="checkbox" data-plan-src="${s}" ${crystalPage.off[s] ? "" : "checked"}> ${label}</label>`).join("")}</div>
        </div>
        <div id="plan-out"></div>
      </div>

      <div class="section-title"><h2 class="h2">Najtańsze po krystalizacji</h2>
        <button class="btn ghost" data-cry-all="${g}">Wszystkie w Krystalizacji →</button></div>
      <div class="table-scroll">
        <table class="grid">
          <thead><tr><th>Item</th><th>Skąd</th><th class="num">Kryształy</th><th class="num">Koszt itemu</th><th class="num">Cena / cry</th></tr></thead>
          <tbody>${rows.slice(0, 25).map((r) => `<tr ${state.byProduct.has(r.it.id) ? `data-cry-open="${r.it.id}" class="linkish"` : ""}>
            <td><div class="item-cell">${iconHtml(r.it)}<div><div class="item-name">${esc(r.it.name)}</div><div class="item-sub">${esc(typeLabel(r.it))}</div></div></div></td>
            <td>${srcHtml(r)}</td><td class="num">${fmt(r.cry.qty)}</td><td class="num">${fmt(r.unit)}</td><td class="num"><b>${fmt(r.perCry, 1)}</b></td>
          </tr>`).join("") || `<tr><td colspan="5" class="empty-row">Brak itemów z pełnym kosztem.</td></tr>`}</tbody>
        </table>
      </div>`;
    renderPlan();
  }

  function renderPlan() {
    const out = $("#plan-out");
    if (!out) return;
    const g = crystalPage.grade, cid = CRYSTAL_ID[g];
    const n = crystalPage.target;
    const opts = planOptions(g);
    const excluded = crystalPage.excluded.filter((id) => state.items[id]);
    const exHtml = excluded.length ? `<p class="muted small plan-ex">Wykluczone: ${excluded.map((id) =>
      `<button class="pill-btn" data-plan-inc="${id}" title="Przywróć do planu">${esc(itemName(id))} ✕</button>`).join(" ")}</p>` : "";
    if (!opts.length) { out.innerHTML = `<p class="muted">Brak kryształów z zaznaczonych źródeł — zaznacz więcej źródeł powyżej.</p>${exHtml}`; return; }
    const res = solvePlan(opts, n);
    const surplus = res.got - n;
    const sell = priceFor(cid, "sell").value;
    const marketAll = sell != null ? sell * n : null;
    out.innerHTML = `
      <div class="table-scroll">
        <table class="grid plan-table">
          <thead><tr><th>Kup</th><th>Skąd</th><th class="num">Ile szt.</th><th class="num">Kryształy</th><th class="num">Koszt</th><th class="num">Cena / cry</th><th></th></tr></thead>
          <tbody>${res.lines.map(({ o, k }) => {
            const item = o.crystal ? state.items[cid] : o.row.it;
            return `<tr>
              <td><div class="item-cell">${iconHtml(item)}<div><div class="item-name ${!o.crystal && state.byProduct.has(item.id) ? "linkish" : ""}" ${!o.crystal ? `data-cry-open="${item.id}"` : ""}>${esc(item.name)}</div>
                <div class="item-sub">${fmt(o.qty)} cry / szt. · ${fmt(o.cost)} / szt.</div></div></div></td>
              <td>${o.crystal ? `<span class="tag">rynek</span> kryształ` : srcHtml(o.row)}</td>
              <td class="num"><b>${fmt(k)}</b></td>
              <td class="num">${fmt(k * o.qty)}</td>
              <td class="num">${fmt(k * o.cost)}</td>
              <td class="num">${fmt(o.cost / o.qty, 1)}</td>
              <td><button class="link-btn small" data-plan-ex="${o.key}" title="Nie kupuj tego — policz plan bez niego">wyklucz</button></td>
            </tr>`;
          }).join("")}</tbody>
          <tfoot><tr>
            <td colspan="3">Razem</td>
            <td class="num">${fmt(res.got)}${surplus > 0 ? ` <span class="muted small">(+${fmt(surplus)} nadmiaru)</span>` : ""}</td>
            <td class="num">${fmt(res.cost)}</td>
            <td class="num">${fmt(res.cost / res.got, 1)}</td><td></td>
          </tr></tfoot>
        </table>
      </div>
      <div class="plan-sum">
        <span>Za ${fmt(n)} potrzebnych kryształów: <b>${fmt(res.cost)}</b> adeny (${fmt(res.cost / n, 1)} / cry)</span>
        ${marketAll != null ? `<span>Kupno ${fmt(n)} kryształów na rynku: <b>${fmt(marketAll)}</b> ·
          <b class="${marketAll >= res.cost ? "pos" : "neg"}">${marketAll >= res.cost ? "oszczędzasz" : "drożej o"} ${fmt(Math.abs(marketAll - res.cost))}</b></span>` : ""}
      </div>
      ${exHtml}`;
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
      if (e.key === "Enter" && document.activeElement.matches?.("tr[data-open]")) openRecipe(document.activeElement.dataset.open);
      if (e.key === "Enter" && document.activeElement.matches?.("tr[data-go]")) go(document.activeElement.dataset.go);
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
      const navEl = t.closest("[data-nav]");
      if (navEl) { e.preventDefault(); nav(navEl.dataset.nav); return; }
      const c = t.closest("[data-cat]");
      if (c) { catalog.cat = c.dataset.cat; catalog.sub = ""; catalog.armor = ""; renderCatalog(); return; }
      const g = t.closest("[data-grade]");
      if (g) { catalog.grade = g.dataset.grade; renderCatalog(); return; }
      const a = t.closest("[data-armor]");
      if (a) { catalog.armor = a.dataset.armor; catalog.sub = ""; renderCatalog(); return; }
      const cg = t.closest("[data-cgrade]");
      if (cg) { cryView.grade = cg.dataset.cgrade; renderCrystals(); return; }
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
      const ca = t.closest("[data-cry-all]");
      if (ca) { cryView.grade = ca.dataset.cryAll; cryView.src = ""; nav("crystals"); return; }
      if (t.closest("input, label, select")) return;
      const co = t.closest("[data-cry-open]");
      if (co && state.byProduct.has(co.dataset.cryOpen)) { openProduct(co.dataset.cryOpen); return; }
      const row = t.closest("tr[data-open]");
      if (row) { openRecipe(row.dataset.open); return; }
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
        renderDetail();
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

    // missing-panel open/close is remembered
    document.addEventListener("toggle", (e) => {
      if (e.target.classList?.contains("missing-box")) { catalog.missingOpen = e.target.open; save(LS_CATALOG, catalog); }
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
   * ({updated, items: [{name, alias, buy, sell, last, change}]}) or, without the API, the raw
   * l2legacy-tools market.json (short keys, `src` header).
   */
  function convertMarket(m) {
    const raw = !!m.src;
    const updated = raw ? m.src.updated : m.updated;
    const d = String(updated || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    return {
      server: "Legacy",
      updated: d ? `${d[3]}.${d[2]}.${d[1]}` : updated,
      source: "l2legacy-tools",
      prices: raw
        ? m.items.map((i) => ({
          name: i.n, alias: i.a, buy: i.b, sell: i.x, last: i.l,
          change: i.c != null ? Math.round(i.c * 10000) / 100 : null, // fraction -> %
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
        state.items[id] = { id, name: p.name };
      }
      state.market[id] = { buy: p.buy, sell: p.sell, last: p.last, change: p.change, alias: p.alias };
    }
    const live = prices.source === "l2legacy-tools";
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
