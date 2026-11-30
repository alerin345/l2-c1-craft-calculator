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
          <div class="info">${esc(recipe.name)} · Create Item lvl ${recipe.level} · ${recipe.mp} MP · wynik ${recipe.productQty} szt.</div>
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
      if (t.closest(".tab")) {
        const view = t.closest(".tab").dataset.view;
        document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
        $("#view-calc").classList.toggle("hidden", view !== "calc");
        $("#view-prices").classList.toggle("hidden", view !== "prices");
        if (view === "prices") renderPrices(); else renderDetail();
        return;
      }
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
