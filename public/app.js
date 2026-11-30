/* L2 C1 Craft Calculator — static, no build step. */
(() => {
  "use strict";

  const COLS = ["buy", "sell"]; // buy = skup (MAX Buy), sell = kupno (MIN Sell)
  const COL_LABEL = { buy: "Skup", sell: "Kupno" };
  const LS_PRICES = "l2c1craft.prices.v1";
  const LS_MODES = "l2c1craft.modes.v1";
  const LS_OPTS = "l2c1craft.opts.v1";

  const state = {
    items: {},          // id -> {id,name,icon,price,grade,kind}
    recipes: [],
    byProduct: new Map(), // productId -> [recipe]
    usedIn: new Map(),    // itemId -> Set(productId)
    market: {},         // id -> {buy,sell,last,change,base,alias}
    overrides: load(LS_PRICES, {}), // id -> {buy?, sell?, shop?: bool}
    modes: load(LS_MODES, {}),      // id -> "buy" | "craft"
    opts: Object.assign({ count: 1, strategy: "auto", recipeCost: false, useShop: true }, load(LS_OPTS, {})),
    selected: null,     // recipe id
    collapsed: new Set(),
    meta: {},
  };

  // ---------- utils ----------
  function load(key, def) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v ?? def; } catch { return def; }
  }
  function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* ignore */ } }
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  function fmt(n, digits = 0) {
    if (n == null || !isFinite(n)) return "—";
    const r = digits ? Math.round(n * 10 ** digits) / 10 ** digits : Math.round(n);
    return r.toLocaleString("pl-PL", { maximumFractionDigits: digits });
  }
  function fmtQty(q) {
    return Number.isInteger(q) ? fmt(q) : fmt(q, 2);
  }
  const iconHtml = (it, cls = "") =>
    it && it.icon ? `<img class="icon ${cls}" src="icons/${esc(it.icon)}.png" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`
      : `<span class="icon ${cls}"></span>`;
  const gradeHtml = (g) => (g && g !== "none" ? `<span class="grade ${esc(g)}">${esc(g.toUpperCase())}</span>` : "");
  const isRecipeItem = (id) => {
    const it = state.items[id];
    return it && (it.kind === "recipe" || /^Recipe:/i.test(it.name));
  };

  // ---------- prices ----------
  function shopPrice(id) {
    const p = state.items[id]?.price;
    return p ? p : null;
  }
  function inShop(id) {
    return !!state.overrides[id]?.shop;
  }
  function marketPrice(id, col) {
    const o = state.overrides[id];
    if (o && Object.prototype.hasOwnProperty.call(o, col)) return o[col];
    const m = state.market[id];
    return m && m[col] != null ? m[col] : null;
  }
  /** Price used for calculation in a column: {value, source: market|fallback|shop|null} */
  function priceFor(id, col) {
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

  // ---------- crafting math ----------
  function bestRecipe(id) {
    const list = state.byProduct.get(id);
    if (!list || !list.length) return null;
    return list.reduce((a, b) => (b.rate > a.rate ? b : a));
  }
  function includeIngredient(id) {
    return state.opts.recipeCost || !isRecipeItem(id);
  }

  /** Unit cost of obtaining one `id` in column `col`; memoised per render. */
  function evalItem(id, col, memo, stack = new Set()) {
    const key = col + ":" + id;
    if (memo.has(key)) return memo.get(key);
    const p = priceFor(id, col);
    const rec = stack.has(id) ? null : bestRecipe(id);
    let craftUnit = null, craftMissing = 0;
    if (rec) {
      stack.add(id);
      let sum = 0;
      for (const ing of rec.ingredients) {
        if (!includeIngredient(ing.id)) continue;
        const r = evalItem(ing.id, col, memo, stack);
        sum += r.unit * ing.qty;
        craftMissing += r.missing;
      }
      stack.delete(id);
      craftUnit = sum / rec.productQty / (rec.rate / 100);
    }
    const mode = state.modes[id] || state.opts.strategy;
    let decision;
    if (p.value == null && !rec) decision = "missing";
    else if (!rec) decision = "buy";
    else if (p.value == null) decision = "craft";
    else if (mode === "buy") decision = "buy";
    else if (mode === "craft") decision = "craft";
    else decision = craftUnit < p.value && craftMissing === 0 ? "craft" : "buy";

    const res = decision === "craft"
      ? { unit: craftUnit, decision, missing: craftMissing, recipe: rec, price: p }
      : { unit: p.value ?? 0, decision, missing: decision === "missing" ? 1 : 0, recipe: rec, price: p };
    memo.set(key, res);
    return res;
  }

  function computeRecipe(recipe, count) {
    const memo = new Map();
    const totals = {};
    for (const col of COLS) {
      let sum = 0, missing = 0;
      for (const ing of recipe.ingredients) {
        if (!includeIngredient(ing.id)) continue;
        const r = evalItem(ing.id, col, memo);
        sum += r.unit * ing.qty;
        missing += r.missing;
      }
      totals[col] = { batch: sum, total: sum * count, missing };
    }
    return { memo, totals };
  }

  // ---------- search ----------
  function searchRecipes(q) {
    const grade = $("#grade-filter").value;
    const onlyPriced = $("#only-priced").checked;
    const words = norm(q).split(" ").filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const r of state.recipes) {
      if (seen.has(r.productId)) continue;
      const it = state.items[r.productId];
      const g = it?.grade || r.grade || "none";
      if (grade && g !== grade) continue;
      if (onlyPriced && !state.market[r.productId]) continue;
      const hay = norm((it?.name || "") + " " + r.name + " " + (state.market[r.productId]?.alias || ""));
      if (words.length && !words.every((w) => hay.includes(w))) continue;
      seen.add(r.productId);
      const name = it?.name || r.name;
      const n = norm(name);
      const score = !words.length ? 0 : n === words.join(" ") ? 0 : n.startsWith(words[0]) ? 1 : 2;
      out.push({ r, it, score, name });
    }
    out.sort((a, b) => a.score - b.score || a.r.level - b.r.level || a.name.localeCompare(b.name));
    return out.slice(0, 60);
  }

  let activeIdx = -1;
  function renderResults() {
    const q = $("#search").value;
    const ul = $("#results");
    if (!q.trim() && document.activeElement !== $("#search")) { ul.innerHTML = ""; return; }
    const res = searchRecipes(q);
    activeIdx = res.length ? 0 : -1;
    ul.innerHTML = res.map((x, i) => {
      const variants = state.byProduct.get(x.r.productId) || [];
      const rates = [...new Set(variants.map((v) => v.rate + "%"))].join(" / ");
      const m = state.market[x.r.productId];
      return `<li role="option" data-id="${x.r.id}" class="${i === 0 ? "active" : ""}">
        ${iconHtml(x.it)}
        <span class="name">${esc(x.name)} ${gradeHtml(x.it?.grade)}</span>
        <span class="meta">${m ? `rynek ${fmt(m.sell)} · ` : ""}lvl ${x.r.level} · ${rates}</span>
      </li>`;
    }).join("") || (q.trim() ? `<li class="muted">Brak wyników</li>` : "");
  }
  function pick(recipeId) {
    state.selected = Number(recipeId);
    state.collapsed.clear();
    $("#results").innerHTML = "";
    $("#search").blur();
    const r = state.recipes.find((x) => x.id === state.selected);
    if (r) $("#search").value = state.items[r.productId]?.name || r.name;
    history.replaceState(null, "", "#r=" + state.selected);
    renderDetail();
  }
  function pickProduct(productId) {
    const list = state.byProduct.get(String(productId));
    if (list?.length) pick(list.reduce((a, b) => (b.rate > a.rate ? b : a)).id);
  }

  // ---------- detail ----------
  function renderDetail() {
    const box = $("#detail");
    const recipe = state.recipes.find((x) => x.id === state.selected);
    if (!recipe) { box.classList.add("hidden"); $("#empty").classList.remove("hidden"); return; }
    $("#empty").classList.add("hidden");
    box.classList.remove("hidden");

    const prod = state.items[recipe.productId] || { name: recipe.name };
    const variants = (state.byProduct.get(recipe.productId) || []).slice().sort((a, b) => a.rate - b.rate);
    const count = Math.max(1, Number(state.opts.count) || 1);
    const { memo, totals } = computeRecipe(recipe, count);
    const outQty = recipe.productQty * count;
    const expectedOut = outQty * recipe.rate / 100;
    const pm = state.market[recipe.productId];
    const prodBuy = marketPrice(recipe.productId, "buy");
    const prodSell = marketPrice(recipe.productId, "sell");
    const shop = shopPrice(recipe.productId);
    const usedIn = [...(state.usedIn.get(recipe.productId) || [])].map((id) => state.items[id]).filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));

    const costCard = (col) => {
      const t = totals[col];
      const perUnit = expectedOut ? t.total / expectedOut : null;
      const profit = prodSell != null && perUnit != null ? prodSell - perUnit : null;
      return `<div class="card ${col}">
        <h3>${col === "buy" ? "Matsy ze skupu (MAX Buy)" : "Matsy z rynku (MIN Sell)"}</h3>
        <div class="big">${fmt(t.total)} <span class="muted small">adena</span></div>
        <div class="row">za ${count} craft${count > 1 ? "ów" : ""} → ${fmtQty(outQty)} szt. <b></b></div>
        <div class="row">koszt / szt. (szansa ${recipe.rate}%) <b>${fmt(perUnit)}</b></div>
        ${profit != null ? `<div class="row">zysk / szt. vs MIN Sell <b class="${profit >= 0 ? "pos" : "neg"}">${fmt(profit)}</b></div>` : ""}
        ${prodBuy != null && perUnit != null ? `<div class="row">zysk / szt. vs MAX Buy <b class="${prodBuy - perUnit >= 0 ? "pos" : "neg"}">${fmt(prodBuy - perUnit)}</b></div>` : ""}
        ${t.missing ? `<div class="row missing">brak ceny dla ${t.missing} składnik${t.missing === 1 ? "a" : "ów"}</div>` : ""}
      </div>`;
    };

    const missingIds = new Set();
    walkTree(recipe, memo, (id, _q, depth, res) => { if (res.decision === "missing") missingIds.add(id); });

    box.innerHTML = `
      <div class="detail-head">
        ${iconHtml(prod, "lg")}
        <div>
          <h2>${esc(prod.name)} ${gradeHtml(prod.grade)}</h2>
          <div class="info">${prod.cat ? `${esc(CAT_LABEL[prod.cat] || "")}${prod.sub && SUB_LABEL[prod.sub] !== CAT_LABEL[prod.cat] ? " · " + esc(typeLabel(prod)) : ""}${prod.stats ? " · " + statsHtml(prod) : ""}<br>` : ""}${esc(recipe.name)} · Create Item lvl ${recipe.level} · ${recipe.mp} MP · wynik ${recipe.productQty} szt.</div>
        </div>
      </div>

      <div class="controls">
        <div class="variants">${variants.map((v) => `<button class="variant ${v.id === recipe.id ? "active" : ""}" data-recipe="${v.id}">${v.rate}%</button>`).join("")}</div>
        <label>Ilość craftów <input type="number" id="count" min="1" value="${count}"></label>
        <label>Półprodukty
          <select id="strategy">
            <option value="auto" ${state.opts.strategy === "auto" ? "selected" : ""}>auto (taniej: kup lub craft)</option>
            <option value="craft" ${state.opts.strategy === "craft" ? "selected" : ""}>craftuj wszystko z bazowych</option>
            <option value="buy" ${state.opts.strategy === "buy" ? "selected" : ""}>kupuj gotowe</option>
          </select>
        </label>
        <label class="check"><input type="checkbox" id="opt-shop" ${state.opts.useShop ? "checked" : ""}> kupuj w sklepie NPC gdy taniej</label>
        <label class="check"><input type="checkbox" id="opt-recipe" ${state.opts.recipeCost ? "checked" : ""}> wlicz koszt receptury</label>
      </div>

      <div class="cards">
        ${costCard("buy")}
        ${costCard("sell")}
        <div class="card prod">
          <h3>Produkt</h3>
          <div class="row">MIN Sell (rynek) <b>${fmt(prodSell)}</b></div>
          <div class="row">MAX Buy (skup) <b>${fmt(prodBuy)}</b></div>
          ${pm?.last != null ? `<div class="row">Last price <b>${fmt(pm.last)}</b></div>` : ""}
          <div class="row"><span class="c-shop">Sklep NPC (cena standardowa)</span> <b>${fmt(shop)}</b></div>
          <div class="row">Sprzedaż do NPC (½) <b>${shop ? fmt(shop / 2) : "—"}</b></div>
          ${prodSell == null && prodBuy == null ? `<div class="row muted">brak ceny rynkowej — dodaj w zakładce Ceny</div>` : ""}
        </div>
      </div>

      ${missingIds.size ? `<div class="warn">Brak ceny: ${[...missingIds].map((id) => esc(state.items[id]?.name || id)).join(", ")}. Uzupełnij w tabeli „Ceny składników” niżej — liczone jako 0.</div>` : ""}

      <div class="section-title">
        <h3>Drzewo materiałów</h3>
        <span class="muted small">Kliknij ▸ aby zwinąć/rozwinąć. Przycisk przy półprodukcie zmienia: auto → kup → craft.</span>
      </div>
      <div class="table-scroll">
        <table class="grid tree">
          <thead>
            <tr>
              <th>Składnik</th><th class="num">Ilość</th>
              <th class="num grp-shop">Sklep NPC</th>
              <th class="num grp-buy">Skup / szt.</th><th class="num grp-buy">Skup suma</th>
              <th class="num grp-sell">Kupno / szt.</th><th class="num grp-sell">Kupno suma</th>
            </tr>
          </thead>
          <tbody>${treeRows(recipe, count, memo)}</tbody>
          <tfoot><tr>
            <td colspan="3">Razem (${count}× craft)</td>
            <td></td><td class="num c-buy">${fmt(totals.buy.total)}</td>
            <td></td><td class="num c-sell">${fmt(totals.sell.total)}</td>
          </tr></tfoot>
        </table>
      </div>

      <div class="section-title"><h3>Lista zakupów</h3><span class="muted small">Co faktycznie kupujesz w każdym wariancie</span></div>
      <div class="table-scroll">${shoppingTable(recipe, count, memo)}</div>

      <div class="section-title"><h3>Ceny składników</h3><span class="muted small">Edytuj ceny — zapis w przeglądarce, przeliczenie na żywo</span></div>
      <div class="table-scroll">${ingredientPriceTable(recipe, memo)}</div>

      ${usedIn.length ? `<div class="section-title"><h3>Używany do craftu</h3></div>
        <div class="used-in">${usedIn.map((it) => `<button data-product="${it.id}">${iconHtml(it)}${esc(it.name)}</button>`).join("")}</div>` : ""}
    `;
  }

  /** Visit every visible node in the tree: cb(id, qty, depth, res, path). */
  function walkTree(recipe, memo, cb) {
    const visit = (ings, mult, depth, path) => {
      for (const ing of ings) {
        if (!includeIngredient(ing.id)) continue;
        const qty = ing.qty * mult;
        const p = path + "/" + ing.id;
        const rb = memo.get("buy:" + ing.id), rs = memo.get("sell:" + ing.id);
        cb(ing.id, qty, depth, rs || rb, p, rb, rs);
        const rec = (rb && rb.recipe) || (rs && rs.recipe);
        const crafted = (rb && rb.decision === "craft") || (rs && rs.decision === "craft");
        if (rec && crafted && depth < 12) visit(rec.ingredients, qty / rec.productQty / (rec.rate / 100), depth + 1, p);
      }
    };
    visit(recipe.ingredients, 1, 0, "");
  }

  function treeRows(recipe, count, memo) {
    const rows = [];
    // parent decisions per column to dim cells of branches that column doesn't use
    const used = new Map(); // path -> {buy:bool, sell:bool}
    walkTree(recipe, memo, (id, qty, depth, _res, path, rb, rs) => {
      const parentPath = path.slice(0, path.lastIndexOf("/"));
      for (let pp = parentPath; pp; pp = pp.slice(0, pp.lastIndexOf("/"))) {
        if (state.collapsed.has(pp)) return;
      }
      const parentUse = used.get(parentPath) || { buy: true, sell: true };
      const use = {
        buy: parentUse.buy && rb?.decision === "craft",
        sell: parentUse.sell && rs?.decision === "craft",
      };
      used.set(path, use);
      const it = state.items[id] || { name: id };
      const hasRecipe = !!(rb?.recipe || rs?.recipe);
      const open = (use.buy || use.sell) && !state.collapsed.has(path);
      const q = qty * count;
      const shop = shopPrice(id);
      const cell = (col, r, active) => {
        if (!active || !r) return `<td class="num dim">·</td><td class="num dim">·</td>`;
        let tag = "";
        if (r.decision === "craft") tag = `<span class="tag craft">craft</span>`;
        else if (r.price.source === "shop") tag = `<span class="tag shop">sklep</span>`;
        const cls = r.decision === "missing" ? "missing" : r.price.source === "fallback" && r.decision === "buy" ? "fallback" : "";
        const unit = r.decision === "missing" ? "brak" : fmt(r.unit, r.unit < 10 ? 2 : 0);
        const title = r.price.source === "fallback" && r.decision === "buy" ? ` title="brak ceny ${COL_LABEL[col]}, użyto ceny z drugiej kolumny"` : "";
        return `<td class="num ${cls}"${title}>${unit}${tag}</td><td class="num ${cls}">${r.decision === "missing" ? "—" : fmt(r.unit * q)}</td>`;
      };
      const mode = state.modes[id];
      const modeBtn = hasRecipe
        ? `<button class="mode-btn ${mode || ""}" data-mode="${id}" title="auto: taniej z dwóch; kup: zawsze kupuj; craft: zawsze craftuj">${mode === "buy" ? "kup" : mode === "craft" ? "craft" : "auto"}</button>`
        : "";
      const parentActive = { buy: parentUse.buy, sell: parentUse.sell };
      rows.push(`<tr>
        <td><div class="tree-name" style="padding-left:${depth * 20}px">
          <span class="toggle ${hasRecipe && (rb?.decision === "craft" || rs?.decision === "craft") ? "" : "leaf"}" data-path="${path}">${hasRecipe && (rb?.decision === "craft" || rs?.decision === "craft") ? (open ? "▾" : "▸") : ""}</span>
          ${iconHtml(it)}<span>${esc(it.name)}</span>${modeBtn}
        </div></td>
        <td class="num">${fmtQty(q)}</td>
        <td class="num ${inShop(id) ? "c-shop" : "muted"}">${fmt(shop)}</td>
        ${cell("buy", rb, parentActive.buy)}
        ${cell("sell", rs, parentActive.sell)}
      </tr>`);
    });
    return rows.join("");
  }

  function shoppingTable(recipe, count, memo) {
    const list = new Map(); // id -> {buy:qty, sell:qty}
    const visit = (ings, mult, col) => {
      for (const ing of ings) {
        if (!includeIngredient(ing.id)) continue;
        const r = memo.get(col + ":" + ing.id);
        const q = ing.qty * mult;
        if (r.decision === "craft") visit(r.recipe.ingredients, q / r.recipe.productQty / (r.recipe.rate / 100), col);
        else {
          const e = list.get(ing.id) || { buy: 0, sell: 0 };
          e[col] += q;
          list.set(ing.id, e);
        }
      }
    };
    for (const col of COLS) visit(recipe.ingredients, count, col);
    const rows = [...list.entries()].sort((a, b) => (state.items[a[0]]?.name || "").localeCompare(state.items[b[0]]?.name || ""));
    let tb = 0, ts = 0;
    const body = rows.map(([id, e]) => {
      const it = state.items[id] || { name: id };
      const rb = memo.get("buy:" + id), rs = memo.get("sell:" + id);
      const cb = e.buy ? rb.unit * e.buy : 0, cs = e.sell ? rs.unit * e.sell : 0;
      tb += cb; ts += cs;
      const src = (r) => (r.price.source === "shop" ? ` <span class="tag shop">sklep</span>` : "");
      return `<tr>
        <td><div class="tree-name">${iconHtml(it)}<span>${esc(it.name)}</span></div></td>
        <td class="num">${e.buy ? fmtQty(Math.ceil(e.buy * 100) / 100) : "—"}</td>
        <td class="num">${e.buy ? (rb.decision === "missing" ? '<span class="missing">brak ceny</span>' : fmt(cb) + src(rb)) : "—"}</td>
        <td class="num">${e.sell ? fmtQty(Math.ceil(e.sell * 100) / 100) : "—"}</td>
        <td class="num">${e.sell ? (rs.decision === "missing" ? '<span class="missing">brak ceny</span>' : fmt(cs) + src(rs)) : "—"}</td>
      </tr>`;
    }).join("");
    return `<table class="grid">
      <thead><tr><th>Materiał</th><th class="num grp-buy">Ilość (skup)</th><th class="num grp-buy">Koszt skup</th>
      <th class="num grp-sell">Ilość (kupno)</th><th class="num grp-sell">Koszt kupno</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><td>Razem</td><td></td><td class="num c-buy">${fmt(tb)}</td><td></td><td class="num c-sell">${fmt(ts)}</td></tr></tfoot>
    </table>`;
  }

  function priceRow(id, extra = "") {
    const it = state.items[id] || { name: id };
    const m = state.market[id];
    const o = state.overrides[id] || {};
    const val = (col) => {
      const v = marketPrice(id, col);
      return v == null ? "" : v;
    };
    const over = (col) => (Object.prototype.hasOwnProperty.call(o, col) ? "overridden" : "");
    const shop = shopPrice(id);
    return `<tr data-row="${id}">
      <td><div class="tree-name">${iconHtml(it)}<span>${esc(it.name)}${m?.alias ? ` <span class="muted small">(${esc(m.alias)})</span>` : ""}</span></div></td>
      <td class="num"><input class="price-input ${over("buy")}" type="number" min="0" data-price="${id}" data-col="buy" value="${val("buy")}" placeholder="—"></td>
      <td class="num"><input class="price-input ${over("sell")}" type="number" min="0" data-price="${id}" data-col="sell" value="${val("sell")}" placeholder="—"></td>
      ${extra}
      <td class="num">${shop ? `<label class="check" title="Zaznacz, jeśli item jest dostępny w sklepie NPC — wtedy kalkulator może go kupić po cenie standardowej"><span class="c-shop">${fmt(shop)}</span> <input type="checkbox" data-shop="${id}" ${inShop(id) ? "checked" : ""}> w sklepie</label>` : '<span class="muted">—</span>'}</td>
      <td class="num">${o && Object.keys(o).some((k) => k !== "shop") ? `<button class="link-btn" data-reset="${id}">reset</button>` : ""}</td>
    </tr>`;
  }

  function ingredientPriceTable(recipe, memo) {
    const ids = new Set([recipe.productId]);
    walkTree(recipe, memo, (id) => ids.add(id));
    const sorted = [...ids].sort((a, b) => (a === recipe.productId ? -1 : b === recipe.productId ? 1 : (state.items[a]?.name || "").localeCompare(state.items[b]?.name || "")));
    return `<table class="grid">
      <thead><tr><th>Item</th><th class="num grp-buy">MAX Buy (skup)</th><th class="num grp-sell">MIN Sell (kupno)</th><th class="num grp-shop">Sklep NPC</th><th></th></tr></thead>
      <tbody>${sorted.map((id) => priceRow(id)).join("")}</tbody>
    </table>`;
  }

  // ---------- catalog ----------
  const CAT_LABEL = {
    weapon: "Broń", armor: "Zbroja", jewelry: "Biżuteria", arrow: "Strzały",
    shots: "Shoty", material: "Materiały", other: "Inne",
  };
  const SUB_LABEL = {
    "sword-1h": "Miecz 1H", "sword-2h": "Miecz 2H", "blunt-1h": "Obuch 1H", "blunt-2h": "Obuch 2H",
    dagger: "Sztylet", bow: "Łuk", pole: "Broń drzewcowa", dualfist: "Pięści", etc: "Magiczna (księga, czaszka…)",
    "chest-heavy": "Góra — heavy", "legs-heavy": "Dół — heavy", "onepiece-heavy": "Full — heavy",
    "chest-light": "Góra — light", "legs-light": "Dół — light", "onepiece-light": "Full — light",
    "chest-magic": "Góra — robe", "legs-magic": "Dół — robe", "onepiece-magic": "Full — robe",
    helmet: "Hełm", gloves: "Rękawice", boots: "Buty", shield: "Tarcza",
    necklace: "Naszyjnik", earring: "Kolczyk", ring: "Pierścień",
    arrow: "Strzały", soulshot: "Soulshot", spiritshot: "Spiritshot", material: "Materiał",
    etcitem: "Inne", questitem: "Quest item",
  };
  const GRADES = ["none", "d", "c", "b", "a", "s"];
  const GRADE_LABEL = { none: "NG", d: "D", c: "C", b: "B", a: "A", s: "S" };
  const typeLabel = (it) => (it?.sub ? SUB_LABEL[it.sub] || it.sub : CAT_LABEL[it?.cat] || "");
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

  const ARMOR_TYPES = { heavy: "Heavy", light: "Light", magic: "Robe" };
  const armorTypeOf = (sub) => (sub && /-(heavy|light|magic)$/.exec(sub)?.[1]) || "";
  const catalog = Object.assign({ cat: "", grade: "", armor: "", sub: "", sort: "grade", q: "" }, load("l2c1craft.catalog.v1", {}));

  /** Cost of one finished product from a recipe (with success rate), in column col. */
  function craftCost(recipe, col, memo) {
    let sum = 0, missing = 0;
    for (const ing of recipe.ingredients) {
      if (!includeIngredient(ing.id)) continue;
      const r = evalItem(ing.id, col, memo);
      sum += r.unit * ing.qty;
      missing += r.missing;
    }
    return { unit: sum / recipe.productQty / (recipe.rate / 100), missing };
  }

  function catalogRows() {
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
      const best = list.reduce((a, b) => (b.rate > a.rate ? b : a));
      rows.push({
        it, pid, cost, recipe: cost.sell.recipe || best,
        grade: it.grade || "none", cat: it.cat || "other", sub: it.sub || "",
        level: Math.min(...list.map((r) => r.level)),
        rates: [...new Set(list.map((r) => r.rate))].sort((a, b) => a - b),
        market: marketPrice(pid, "sell"),
        shop: shopPrice(pid),
      });
    }
    return rows;
  }

  function renderCatalog() {
    const all = catalogRows();
    const q = norm(catalog.q || "");
    const byCat = all.filter((r) => !catalog.cat || r.cat === catalog.cat);
    const byGradeAll = byCat.filter((r) => !catalog.grade || r.grade === catalog.grade);
    // heavy / light / robe — only for armor (chest, legs, full body)
    const armorVisible = !catalog.cat || catalog.cat === "armor";
    if (!armorVisible) catalog.armor = "";
    const byGrade = byGradeAll.filter((r) => !catalog.armor || armorTypeOf(r.sub) === catalog.armor);
    $("#armor-chips").innerHTML = armorVisible
      ? ["", ...Object.keys(ARMOR_TYPES)].map((a) => {
        const n = a ? byGradeAll.filter((r) => armorTypeOf(r.sub) === a).length : byGradeAll.length;
        return `<button class="chip-btn ${catalog.armor === a ? "active" : ""}" data-armor="${a}" title="${a ? "zbroje typu " + ARMOR_TYPES[a] + " (góra, dół, full)" : ""}">${a ? ARMOR_TYPES[a] : "Każdy typ zbroi"}<span class="cnt">${n}</span></button>`;
      }).join("")
      : "";
    // sub-type options depend on chosen category, grade and armor type
    const subs = [...new Set(byGrade.map((r) => r.sub).filter(Boolean))]
      .sort((a, b) => (SUB_LABEL[a] || a).localeCompare(SUB_LABEL[b] || b));
    if (catalog.sub && !subs.includes(catalog.sub)) catalog.sub = "";
    $("#sub-filter").innerHTML = `<option value="">wszystkie</option>` +
      subs.map((s) => `<option value="${esc(s)}" ${s === catalog.sub ? "selected" : ""}>${esc(SUB_LABEL[s] || s)} (${byGrade.filter((r) => r.sub === s).length})</option>`).join("");

    const cats = ["", ...Object.keys(CAT_LABEL)].filter((c) => !c || all.some((r) => r.cat === c));
    $("#cat-chips").innerHTML = cats.map((c) =>
      `<button class="chip-btn ${catalog.cat === c ? "active" : ""}" data-cat="${c}">${c ? CAT_LABEL[c] : "Wszystko"}<span class="cnt">${c ? all.filter((r) => r.cat === c).length : all.length}</span></button>`).join("");
    $("#grade-chips").innerHTML = ["", ...GRADES].filter((g) => !g || byCat.some((r) => r.grade === g)).map((g) =>
      `<button class="chip-btn ${catalog.grade === g ? "active" : ""}" data-grade="${g}">${g ? GRADE_LABEL[g] : "Każdy grade"}<span class="cnt">${g ? byCat.filter((r) => r.grade === g).length : byCat.length}</span></button>`).join("");

    const rows = byGrade
      .filter((r) => !catalog.sub || r.sub === catalog.sub)
      .filter((r) => !q || norm(r.it.name).includes(q));
    const gi = (g) => GRADES.indexOf(g);
    const profit = (r) => (r.market != null ? r.market - r.cost.sell.unit : -Infinity);
    const sorters = {
      name: (a, b) => a.it.name.localeCompare(b.it.name),
      grade: (a, b) => gi(a.grade) - gi(b.grade) || a.level - b.level || (SUB_LABEL[a.sub] || "").localeCompare(SUB_LABEL[b.sub] || "") || a.it.name.localeCompare(b.it.name),
      buy: (a, b) => a.cost.buy.unit - b.cost.buy.unit,
      sell: (a, b) => a.cost.sell.unit - b.cost.sell.unit,
      shop: (a, b) => (b.shop || 0) - (a.shop || 0),
      profit: (a, b) => profit(b) - profit(a),
    };
    rows.sort(sorters[catalog.sort] || sorters.grade);
    $("#catalog-meta").textContent = `${rows.length} z ${all.length} itemów · koszt liczony dla najtańszego wariantu receptury, z uwzględnieniem szansy`;

    const costCell = (c, cls) => `<td class="num ${cls}">${fmt(c.unit)}${c.missing ? '<span class="missing" title="brak ceny części składników">*</span>' : ""}</td>`;
    $("#catalog-table tbody").innerHTML = rows.map((r) => `<tr data-open="${r.recipe.id}">
        <td><div class="tree-name">${iconHtml(r.it)}<span>${esc(r.it.name)}</span> ${gradeHtml(r.grade)}</div></td>
        <td class="type-label">${esc(typeLabel(r.it))}</td>
        <td class="stats">${statsHtml(r.it)}</td>
        <td class="num">${r.level}</td>
        <td class="num muted">${r.rates.map((x) => x + "%").join(" / ")}</td>
        ${costCell(r.cost.buy, "c-buy")}
        ${costCell(r.cost.sell, "c-sell")}
        <td class="num c-shop">${fmt(r.shop)}</td>
        <td class="num">${r.market != null ? fmt(r.market) : '<span class="muted">—</span>'}</td>
      </tr>`).join("") || `<tr><td colspan="9" class="muted">Brak itemów dla wybranych filtrów.</td></tr>`;
    save("l2c1craft.catalog.v1", catalog);
  }

  function showView(view) {
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    for (const v of ["calc", "catalog", "prices"]) $("#view-" + v).classList.toggle("hidden", v !== view);
    if (view === "prices") renderPrices();
    else if (view === "catalog") renderCatalog();
    else renderDetail();
  }

  // ---------- prices view ----------
  function renderPrices() {
    const q = norm($("#price-search").value || "");
    const ids = new Set([...Object.keys(state.market), ...Object.keys(state.overrides)]);
    if (q) for (const id of Object.keys(state.items)) ids.add(id);
    const rows = [...ids]
      .filter((id) => state.items[id])
      .filter((id) => !q || norm(state.items[id].name + " " + (state.market[id]?.alias || "")).includes(q))
      .sort((a, b) => {
        const ma = state.market[a] ? 0 : 1, mb = state.market[b] ? 0 : 1;
        return ma - mb || state.items[a].name.localeCompare(state.items[b].name);
      })
      .slice(0, 300);
    $("#prices-table tbody").innerHTML = rows.map((id) => {
      const m = state.market[id];
      const ch = m?.change;
      const extra = `<td class="num ${ch > 0 ? "pos" : ch < 0 ? "neg" : "muted"}">${ch != null ? fmt(ch, 2) + "%" : "—"}</td>
        <td class="num">${fmt(m?.last)}</td>`;
      return priceRow(id, extra);
    }).join("");
  }

  // ---------- events ----------
  function setPrice(id, col, raw) {
    const o = Object.assign({}, state.overrides[id]);
    const m = state.market[id];
    const v = raw === "" ? null : Math.max(0, Number(raw));
    const base = m && m[col] != null ? m[col] : null;
    if (v === base) delete o[col];
    else o[col] = v;
    if (Object.keys(o).length) state.overrides[id] = o; else delete state.overrides[id];
    save(LS_PRICES, state.overrides);
  }
  function setShop(id, on) {
    const o = Object.assign({}, state.overrides[id]);
    if (on) o.shop = true; else delete o.shop;
    if (Object.keys(o).length) state.overrides[id] = o; else delete state.overrides[id];
    save(LS_PRICES, state.overrides);
  }
  function rerender() {
    renderDetail();
    if (!$("#view-prices").classList.contains("hidden")) renderPrices();
    if (!$("#view-catalog").classList.contains("hidden")) renderCatalog();
  }
  function bind() {
    const search = $("#search");
    search.addEventListener("input", renderResults);
    search.addEventListener("focus", renderResults);
    search.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== search) $("#results").innerHTML = ""; }, 150));
    search.addEventListener("keydown", (e) => {
      const lis = [...$("#results").querySelectorAll("li[data-id]")];
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!lis.length) return;
        activeIdx = (activeIdx + (e.key === "ArrowDown" ? 1 : -1) + lis.length) % lis.length;
        lis.forEach((li, i) => li.classList.toggle("active", i === activeIdx));
        lis[activeIdx].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && lis[activeIdx]) {
        pick(lis[activeIdx].dataset.id);
      } else if (e.key === "Escape") {
        $("#results").innerHTML = "";
      }
    });
    $("#results").addEventListener("mousedown", (e) => {
      const li = e.target.closest("li[data-id]");
      if (li) { e.preventDefault(); pick(li.dataset.id); }
    });
    $("#grade-filter").addEventListener("change", () => { search.focus(); renderResults(); });
    $("#only-priced").addEventListener("change", () => { search.focus(); renderResults(); });

    document.addEventListener("click", (e) => {
      const t = e.target;
      if (t.closest(".tab")) { showView(t.closest(".tab").dataset.view); return; }
      const chip = t.closest(".chip-btn");
      if (chip && chip.dataset.cat != null) { catalog.cat = chip.dataset.cat; catalog.sub = ""; renderCatalog(); return; }
      if (chip && chip.dataset.grade != null) { catalog.grade = chip.dataset.grade; renderCatalog(); return; }
      if (chip && chip.dataset.armor != null) { catalog.armor = chip.dataset.armor; renderCatalog(); return; }
      const openRow = t.closest("tr[data-open]");
      if (openRow) { showView("calc"); pick(openRow.dataset.open); window.scrollTo({ top: 0 }); return; }
      if (t.dataset.recipe) { pick(t.dataset.recipe); return; }
      const prodBtn = t.closest("[data-product]");
      if (prodBtn) { pickProduct(prodBtn.dataset.product); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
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
        renderDetail();
        return;
      }
      if (t.dataset.reset) {
        const o = state.overrides[t.dataset.reset];
        if (o?.shop) state.overrides[t.dataset.reset] = { shop: true }; else delete state.overrides[t.dataset.reset];
        save(LS_PRICES, state.overrides);
        rerender();
        return;
      }
      if (t.id === "reset-prices") {
        if (confirm("Usunąć wszystkie własne ceny i wrócić do tabeli?")) {
          state.overrides = {};
          save(LS_PRICES, state.overrides);
          rerender();
        }
      }
    });

    document.addEventListener("change", (e) => {
      const t = e.target;
      if (t.dataset.price) {
        setPrice(t.dataset.price, t.dataset.col, t.value);
        rerender();
      } else if (t.dataset.shop) {
        setShop(t.dataset.shop, t.checked);
        rerender();
      } else if (t.id === "count") {
        state.opts.count = Math.max(1, Math.floor(Number(t.value) || 1));
        save(LS_OPTS, state.opts); renderDetail();
      } else if (t.id === "strategy") {
        state.opts.strategy = t.value; save(LS_OPTS, state.opts); renderDetail();
      } else if (t.id === "opt-recipe") {
        state.opts.recipeCost = t.checked; save(LS_OPTS, state.opts); renderDetail();
      } else if (t.id === "opt-shop") {
        state.opts.useShop = t.checked; save(LS_OPTS, state.opts); renderDetail();
      }
    });
    $("#price-search").addEventListener("input", renderPrices);
    $("#catalog-search").value = catalog.q || "";
    $("#catalog-search").addEventListener("input", (e) => { catalog.q = e.target.value; renderCatalog(); });
    $("#sub-filter").addEventListener("change", (e) => { catalog.sub = e.target.value; renderCatalog(); });
    $("#catalog-sort").value = catalog.sort;
    $("#catalog-sort").addEventListener("change", (e) => { catalog.sort = e.target.value; renderCatalog(); });
  }

  // ---------- init ----------
  async function init() {
    const [data, prices] = await Promise.all([
      fetch("data/recipes.json").then((r) => r.json()),
      fetch("data/prices.json").then((r) => r.json()),
    ]);
    state.items = data.items;
    state.recipes = data.recipes;
    for (const r of state.recipes) {
      if (!state.byProduct.has(r.productId)) state.byProduct.set(r.productId, []);
      state.byProduct.get(r.productId).push(r);
      for (const ing of r.ingredients) {
        if (!state.usedIn.has(ing.id)) state.usedIn.set(ing.id, new Set());
        state.usedIn.get(ing.id).add(r.productId);
      }
    }
    const byName = new Map(Object.values(state.items).map((it) => [norm(it.name), it.id]));
    const unmatched = [];
    for (const p of prices.prices) {
      const id = byName.get(norm(p.name));
      if (!id) {
        // market item not used in any recipe (e.g. enchant scrolls) — keep it for the prices view
        const pid = "m:" + norm(p.name).replace(/ /g, "-");
        state.items[pid] = { id: pid, name: p.name };
        state.market[pid] = { buy: p.buy, sell: p.sell, last: p.last, change: p.change, base: p.base, alias: p.alias };
        unmatched.push(p.name);
        continue;
      }
      state.market[id] = { buy: p.buy, sell: p.sell, last: p.last, change: p.change, base: p.base, alias: p.alias };
    }
    if (unmatched.length) console.info("Market items not used in recipes:", unmatched);
    state.meta = { prices, data };
    $("#meta").textContent = `Server: ${prices.server} · ceny z ${prices.updated} · ${state.byProduct.size} itemów do craftu`;
    $("#prices-meta").textContent = `Tabela „Server: ${prices.server}”, aktualizacja ${prices.updated}. Sklep NPC = standardowa cena itemu (default price) z lineage2wiki.org.`;

    bind();
    const fromHash = () => {
      const m = location.hash.match(/r=(\d+)/);
      if (m && Number(m[1]) !== state.selected && state.recipes.some((r) => r.id === Number(m[1]))) pick(m[1]);
    };
    window.addEventListener("hashchange", fromHash);
    fromHash();
  }

  init().catch((e) => {
    console.error(e);
    $("#meta").textContent = "Błąd ładowania danych: " + e.message;
  });
})();
