(function (global) {
  "use strict";
  const Market = global.StockMarket;
  const Charts = global.StockCharts;
  const STORAGE_KEY = "t-op-calc-v1";
  const SCHEMA_VERSION = 6;
  const $ = (id) => document.getElementById(id);
  const cardsEl = $("cards"), includeFeesEl = $("include-fees"), commissionEl = $("commission-rate");
  const refreshBtn = $("refresh-quotes"), summaryEl = $("quote-summary"), totalEl = $("grand-total");
  const cardsViewBtn = $("view-cards"), listViewBtn = $("view-list");
  const settingsDialog = $("settings-dialog"), autoRefreshEl = $("auto-refresh"), refreshSecondsEl = $("refresh-seconds");
  const minCommissionEl = $("min-commission"), platformFeeEl = $("platform-fee"), settingsErrorEl = $("settings-error");
  const dialog = $("stock-dialog"), queryEl = $("stock-query"), resultsEl = $("search-results");
  const confirmBtn = $("confirm-add-stock");
  const quoteStatuses = new Map(), chartStatuses = new Map(), seriesBySymbol = new Map();
  const pendingQuotes = new Set(), pendingCharts = new Set();
  let listScroll = { left: 0, top: 0 };
  let autoRefreshTimer = null, autoRefreshVersion = 0;
  let pageActive = true;
  let storageUnavailable = false, searchTimer, searchController, searchVersion = 0;
  const search = { market: "CN", results: [], selected: -1, message: "输入关键词，搜索 A 股股票" };
  const state = loadState();

  function uid() { return global.crypto?.randomUUID?.() || Math.random().toString(36).slice(2, 12); }
  function escape(value) { return String(value ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;"); }
  function round2(n) { return Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100; }
  function money(n) { return (n < 0 ? "-" : n > 0 ? "+" : "") + Math.abs(n).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function tone(n) { return n == null || n === 0 ? "is-flat" : n > 0 ? "is-up" : "is-down"; }
  function percentage(n) { return n == null ? "—" : `${n > 0 ? "+" : ""}${round2(n).toFixed(2)}%`; }
  function number(value) { return Market.number(value); }
  // 手动最新价：行情接口有延迟时可临时覆盖，直到用户清空为止。
  function manualPrice(stock) {
    const value = number(stock.manualPrice);
    return value > 0 ? value : null;
  }
  function latestPrice(stock) { return manualPrice(stock) ?? number(stock.quote?.price) ?? null; }
  // 卡片/列表上展示的行情：有手动价就用它，并按上一个收盘价推算当日涨跌。
  function quoteView(stock) {
    const manual = manualPrice(stock), quote = stock.quote;
    if (!manual) {
      return { price: number(quote?.price) ?? null, change: quote?.change ?? null, changePct: quote?.changePct ?? null, manual: false, time: quote?.time || "" };
    }
    const previous = number(quote?.previousClose);
    return {
      price: manual,
      change: previous > 0 ? round2(manual - previous) : null,
      changePct: previous > 0 ? round2((manual - previous) / previous * 100) : null,
      manual: true,
      time: quote?.time || ""
    };
  }
  function relativeChangePct(stock) {
    const base = number(stock.base), latest = latestPrice(stock);
    const change = base > 0 && latest > 0 ? (latest - base) / base * 100 : null;
    return change != null && Number.isFinite(change) ? round2(change) : null;
  }
  function currency(stock) {
    const key = stock.quote?.currency || stock.currency || "CNY";
    return Object.values(Market.MARKETS).find((item) => item.currency === key) || Market.MARKETS.CN;
  }
  // 正T：先买后卖，基准价即买入价，买入一侧锁定为 0。
  // 反T：先卖后买，基准价即卖出价，卖出一侧锁定为 0。
  function disabledSide(stock) { return stock.mode === "fan" ? "sell" : "buy"; }
  function sideIsLocked(stock, field) {
    const side = disabledSide(stock);
    return field === side || field === `${side}Pct`;
  }

  function createStock(info) {
    const meta = info ? Market.instrument(info) : null;
    return {
      id: uid(), name: "", symbol: "", market: "CN", currency: "CNY", code: "", lotSize: 100,
      ...meta, base: "", sellPct: "", buyPct: "", sell: "", buy: "", qty: "",
      sellRatio: null, buyRatio: null, quote: null, needsInitialBase: false,
      mode: "zheng", done: false
    };
  }
  function defaultState() {
    return { schemaVersion: SCHEMA_VERSION, viewMode: "cards", filter: "all", stockFilter: "", includeFees: true, commissionWan: "2.5", minCommission: "5", platformFee: "0", autoRefresh: false, refreshSeconds: "30", stocks: [] };
  }
  function nonnegativeSetting(value, fallback) {
    const n = number(value);
    return n != null && n >= 0 ? String(n) : fallback;
  }
  function validRefreshSeconds(value) {
    const n = number(value);
    return Number.isInteger(n) && n >= 1 && n <= 86400;
  }
  function normalizeStock(saved, legacy, beforeV6) {
    let meta = Market.instrument(saved);
    if (!meta && legacy) {
      const preset = Market.KNOWN_STOCKS.find((item) => String(saved.name).replace(/[-\s]/g, "").replace(/w$/i, "") === item.name);
      if (preset) meta = Market.instrument(preset);
    }
    const stock = createStock(meta);
    if (typeof saved.id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(saved.id)) stock.id = saved.id;
    const manual = number(saved.manualPrice);
    if (manual > 0) stock.manualPrice = manual;
    for (const field of ["name", "base", "sellPct", "buyPct", "sell", "buy", "qty"]) {
      if (["string", "number"].includes(typeof saved[field])) stock[field] = String(saved[field]);
    }
    if (meta && !stock.name) stock.name = meta.name;
    // Only an explicitly added stock can await its first base price. Restored
    // records, including existing blank base fields, never follow quote refreshes.
    stock.needsInitialBase = saved.needsInitialBase === true && stock.base === "";
    const base = number(stock.base), sell = number(stock.sell), buy = number(stock.buy);
    stock.sellRatio = number(saved.sellRatio) ?? (base > 0 && sell > 0 ? sell / base - 1 : number(stock.sellPct) == null ? null : number(stock.sellPct) / 100);
    stock.buyRatio = number(saved.buyRatio) ?? (base > 0 && buy > 0 ? buy / base - 1 : number(stock.buyPct) == null ? null : number(stock.buyPct) / 100);
    // v5 及更早把买入一侧存成正数“幅度”，这里换算成带符号的涨跌，价格不变。
    if (beforeV6) {
      const pct = number(stock.buyPct);
      if (pct != null) {
        stock.buyPct = round2(-pct).toFixed(2);
        stock.buyRatio = number(stock.buyPct) / 100;
      } else if (base > 0 && buy > 0) {
        stock.buyRatio = buy / base - 1;
        stock.buyPct = round2(stock.buyRatio * 100).toFixed(2);
      }
    }
    stock.mode = saved.mode === "fan" ? "fan" : "zheng";
    stock.done = saved.done === true;
    if (meta && saved.quote) {
      const price = number(saved.quote.price), time = Market.normalizeQuoteTime(saved.quote.time);
      if (price > 0 && time) stock.quote = {
        price, time, previousClose: number(saved.quote.previousClose), change: number(saved.quote.change),
        changePct: number(saved.quote.changePct), currency: ["CNY", "HKD", "USD"].includes(saved.quote.currency) ? saved.quote.currency : meta.currency
      };
    }
    return stock;
  }
  function loadState() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (!parsed || !Array.isArray(parsed.stocks)) return defaultState();
      const legacy = !(parsed.schemaVersion >= 2);
      let stocks = parsed.stocks.filter((item) => item && typeof item === "object" && !Array.isArray(item)).map((item) => normalizeStock(item, legacy, !(parsed.schemaVersion >= 6)));
      if (legacy) {
        stocks = stocks.filter((stock) => stock.symbol || ["name", "base", "qty", "sell", "buy", "sellPct", "buyPct"].some((field) => stock[field].trim()));
      }
      // The leg opposite the base price is derived, so it is held at 0 and never editable.
      // Done after legacy filtering so the shared 0 does not make an empty record look used.
      for (const stock of stocks) {
        const lockedSide = disabledSide(stock);
        stock[lockedSide] = "0"; stock[`${lockedSide}Pct`] = "0"; stock[`${lockedSide}Ratio`] = null;
      }
      if (parsed.stocks.length && !stocks.length) return defaultState();
      const ids = new Set();
      for (const stock of stocks) { if (ids.has(stock.id)) stock.id = uid(); ids.add(stock.id); }
      const commissionWan = nonnegativeSetting(parsed.commissionWan, "2.5");
      return {
        schemaVersion: SCHEMA_VERSION, viewMode: parsed.viewMode === "list" ? "list" : "cards", filter: ["done", "active"].includes(parsed.filter) ? parsed.filter : "all",
        stockFilter: typeof parsed.stockFilter === "string" ? parsed.stockFilter : "", includeFees: parsed.includeFees !== false,
        commissionWan,
        // Older versions treated a zero rate as a complete commission waiver.
        minCommission: nonnegativeSetting(parsed.minCommission, number(commissionWan) === 0 ? "0" : "5"),
        platformFee: nonnegativeSetting(parsed.platformFee, "0"),
        autoRefresh: parsed.autoRefresh === true,
        refreshSeconds: validRefreshSeconds(parsed.refreshSeconds) ? String(number(parsed.refreshSeconds)) : "30",
        stocks
      };
    } catch { return defaultState(); }
  }
  function saveState() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); storageUnavailable = false; }
    catch { storageUnavailable = true; }
  }

  function applyChange(stock, field, raw) {
    // A completed T is read-only: nothing may rewrite its recorded figures.
    if (stock.done === true) return;
    // A locked leg is derived from base, so edits to it are ignored rather than stored.
    if (sideIsLocked(stock, field)) return;
    stock[field] = raw;
    if (field === "base") stock.needsInitialBase = false;
    const base = number(stock.base), value = number(raw);
    if (field === "sellPct" || field === "buyPct") {
      const side = field === "sellPct" ? "sell" : "buy", ratio = value == null ? null : value / 100;
      stock[`${side}Ratio`] = ratio;
      const target = base > 0 && ratio != null ? round2(base * (1 + ratio)) : null;
      stock[side] = target != null && target > 0 ? target.toFixed(2) : "";
    }
    if (field === "sell" || field === "buy") {
      const ratio = base > 0 && value > 0 ? value / base - 1 : null;
      stock[`${field}Ratio`] = ratio;
      stock[`${field}Pct`] = ratio == null ? "" : round2(ratio * 100).toFixed(2);
    }
    if (field === "base" && base > 0) {
      for (const side of ["sell", "buy"]) {
        if (sideIsLocked(stock, side)) { stock[`${side}Ratio`] = null; stock[side] = "0"; stock[`${side}Pct`] = "0"; continue; }
        let ratio = stock[`${side}Ratio`];
        if (ratio == null && number(stock[`${side}Pct`]) != null) ratio = number(stock[`${side}Pct`]) / 100;
        if (ratio != null) {
          stock[`${side}Ratio`] = ratio;
          const target = round2(base * (1 + ratio));
          stock[side] = target > 0 ? target.toFixed(2) : "";
        } else if (number(stock[side]) > 0) {
          applyChange(stock, side, stock[side]);
        }
      }
    }
  }

  function commission(amount, rate, minimum) { return Math.max(amount * rate, minimum); }
  function hongKongFees(amount, rate, minimum) {
    // HKEX fees checked 2026-11-03; configured broker platform fees are added separately.
    // https://www.hkex.com.hk/Services/Rules-and-Forms-and-Fees/Fees/Securities-(Hong-Kong)/Trading/Transaction?sc_lang=en
    // https://www.hkex.com.hk/Services/Rules-and-Forms-and-Fees/Fees/Securities-(Hong-Kong)/Clearing-and-Settlement/Operational?sc_lang=en
    return round2(commission(amount, rate, minimum)) + Math.ceil(round2(amount) / 1000) +
      round2(amount * 0.0000565) + round2(amount * 0.000027) + round2(amount * 0.0000015) + round2(amount * 0.000042);
  }
  function computeStock(stock) {
    const base = number(stock.base);
    const reversed = stock.mode === "fan";
    // 正T 的基准价就是买入价，反T 的基准价就是卖出价；对应一侧不再读输入框。
    const sell = reversed ? base : number(stock.sell);
    const buy = reversed ? number(stock.buy) : base;
    const qty = number(stock.qty);
    const badQty = !(qty > 0) || !Number.isSafeInteger(qty);
    const lot = stock.lotSize;
    const hints = [];
    if (qty != null && badQty) hints.push("股数应为正整数");
    else if (qty > 0 && lot && qty % lot !== 0) hints.push(`提示：该股通常每手 ${lot} 股`);
    if (base > 0 && sell > 0 && buy > 0) {
      if (!reversed && sell < base) hints.push("正T：卖出价低于基准价");
      if (reversed && buy > base) hints.push("反T：买入价高于基准价");
    }
    const hint = hints.join(" ");
    if (!(base > 0 && sell > 0 && buy > 0)) return { valid: false, hint };
    const spread = sell - buy;
    const result = { valid: !badQty, spread, spreadPct: spread / base * 100, gross: badQty ? null : round2(spread * qty), fees: null, net: null, hint };
    if (badQty) return result;
    let fees = 0;
    if (state.includeFees) {
      const wan = number(state.commissionWan);
      const minimum = number(state.minCommission), platform = number(state.platformFee);
      if (wan == null || wan < 0 || minimum == null || minimum < 0 || platform == null || platform < 0) return { ...result, valid: false };
      const rate = wan / 10000, sellAmt = sell * qty, buyAmt = buy * qty;
      if (stock.market === "HK") {
        if (currency(stock).currency !== "HKD") return { ...result, valid: false, hint: "非港元交易的港股税费需另行配置" };
        fees = hongKongFees(sellAmt, rate, minimum) + hongKongFees(buyAmt, rate, minimum);
      } else if (stock.market === "US") fees = commission(sellAmt, rate, minimum) + commission(buyAmt, rate, minimum);
      else fees = commission(sellAmt, rate, minimum) + commission(buyAmt, rate, minimum) + sellAmt * 0.0005 + (sellAmt + buyAmt) * 0.00001;
      fees += platform * 2;
    }
    result.fees = round2(fees); result.net = round2(result.gross - result.fees);
    return result;
  }

  async function refreshQuotes({ symbols } = {}) {
    const wanted = new Set(symbols || state.stocks.map((stock) => stock.symbol).filter(Boolean));
    const requested = [...wanted].filter((symbol) => !pendingQuotes.has(symbol));
    if (!requested.length) return;
    for (const symbol of requested) { pendingQuotes.add(symbol); quoteStatuses.set(symbol, "loading"); }
    render();
    try {
      const quotes = await Market.fetchQuotes(requested);
      for (const symbol of requested) {
        const quote = quotes.get(symbol);
        quoteStatuses.set(symbol, quote ? "ready" : "error");
        if (!quote) continue;
        for (const stock of state.stocks.filter((item) => item.symbol === symbol)) {
          stock.quote = { ...quote };
          if (stock.needsInitialBase && stock.base === "") applyChange(stock, "base", Charts.price(quote.price));
        }
      }
      saveState();
    } catch { for (const symbol of requested) quoteStatuses.set(symbol, "error"); }
    finally { for (const symbol of requested) pendingQuotes.delete(symbol); render(); }
  }
  async function refreshCharts(symbols) {
    const wanted = new Set(symbols || state.stocks.map((stock) => stock.symbol).filter(Boolean));
    await Promise.all([...wanted].map(async (symbol) => {
      if (pendingCharts.has(symbol)) return;
      const stock = state.stocks.find((item) => item.symbol === symbol);
      if (!stock) return;
      pendingCharts.add(symbol); chartStatuses.set(symbol, "loading"); render();
      try { seriesBySymbol.set(symbol, await Market.fetchIntraday(stock)); chartStatuses.set(symbol, "ready"); }
      catch { chartStatuses.set(symbol, "error"); }
      finally { pendingCharts.delete(symbol); render(); }
    }));
  }
  async function refreshAll() { await Promise.allSettled([refreshQuotes(), refreshCharts()]); }

  function stopAutoRefresh() {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = null;
    autoRefreshVersion++;
  }
  function scheduleAutoRefresh() {
    stopAutoRefresh();
    if (!pageActive || !state.autoRefresh || document.visibilityState === "hidden" || !state.stocks.some((stock) => stock.symbol)) return;
    const version = autoRefreshVersion;
    autoRefreshTimer = setTimeout(async () => {
      autoRefreshTimer = null;
      try {
        if (!pageActive || version !== autoRefreshVersion || document.visibilityState === "hidden" || !state.autoRefresh) return;
        if (!pendingQuotes.size && !pendingCharts.size) await refreshAll();
      } finally {
        if (version === autoRefreshVersion) scheduleAutoRefresh();
      }
    }, Number(state.refreshSeconds) * 1000);
  }

  function syncSettingsForm() {
    includeFeesEl.checked = state.includeFees;
    commissionEl.value = state.commissionWan;
    minCommissionEl.value = state.minCommission;
    platformFeeEl.value = state.platformFee;
    autoRefreshEl.checked = state.autoRefresh;
    refreshSecondsEl.value = state.refreshSeconds;
    refreshSecondsEl.disabled = !state.autoRefresh;
    for (const input of [commissionEl, minCommissionEl, platformFeeEl, refreshSecondsEl]) input.setAttribute("aria-invalid", "false");
  }
  function openSettings() {
    syncSettingsForm();
    settingsErrorEl.hidden = true;
    settingsDialog.showModal();
  }
  function updateSettings(changes) {
    const draft = { ...state, ...changes }, amounts = {};
    for (const [key, id, label] of [["commissionWan", "commission-rate", "佣金费率"], ["minCommission", "min-commission", "最低佣金"], ["platformFee", "platform-fee", "平台费"]]) {
      const n = number(draft[key]);
      if (n == null || n < 0) return { ok: false, field: id, error: `${label}须为不小于 0 的有效数字。` };
      amounts[key] = String(n);
    }
    const validInterval = validRefreshSeconds(draft.refreshSeconds);
    if (draft.autoRefresh === true && !validInterval) return { ok: false, field: "refresh-seconds", error: "自动刷新间隔须为 1～86400 秒的整数。" };
    Object.assign(state, amounts, {
      includeFees: draft.includeFees !== false,
      autoRefresh: draft.autoRefresh === true,
      refreshSeconds: validInterval ? String(number(draft.refreshSeconds)) : state.refreshSeconds
    });
    saveState(); render(); scheduleAutoRefresh();
    return { ok: true };
  }

  function captureFocus() {
    const input = document.activeElement;
    if (!input || !cardsEl.contains(input) || !input.dataset.field) return null;
    return { id: input.closest("[data-id]").dataset.id, field: input.dataset.field, start: input.selectionStart, end: input.selectionEnd };
  }
  function field(key, label, value, suffix, color = "", disabled = false) {
    const valueTone = key.endsWith("Pct") ? ` class="${tone(number(value))}"` : "";
    return `<label class="field${disabled ? " is-disabled" : ""}"><span class="field-tag ${color}">${label}</span><span class="control"><input data-field="${key}"${valueTone} inputmode="decimal" value="${escape(value)}" placeholder="—"${disabled ? " disabled" : ""} /><span class="suffix">${suffix}</span></span></label>`;
  }
  function modeSwitch(stock, compact = false) {
    const done = stock.done === true, zheng = stock.mode !== "fan";
    const lock = done ? " disabled" : "";
    return `<div class="seg${compact ? " seg-sm" : ""}" role="group" aria-label="T 类型">
      <button class="btn" type="button" data-action="mode" data-mode="zheng" aria-pressed="${zheng}"${lock}>正T</button>
      <button class="btn" type="button" data-action="mode" data-mode="fan" aria-pressed="${!zheng}"${lock}>反T</button>
    </div>`;
  }
  function doneSwitch(stock) {
    return `<label class="toggle toggle-inline"><input type="checkbox" data-toggle="done"${stock.done ? " checked" : ""} /><span class="switch" aria-hidden="true"></span><span>已完成</span></label>`;
  }
  function stockHeader(stock) {
    const view = quoteView(stock), market = Market.MARKETS[stock.market] || Market.MARKETS.CN;
    const status = quoteStatuses.get(stock.symbol);
    const baseChangePct = relativeChangePct(stock);
    const baseChangeText = percentage(baseChangePct);
    let change = "";
    if (view.change != null) change += money(view.change);
    if (view.changePct != null) change += `${change ? " · " : ""}${view.changePct > 0 ? "+" : ""}${view.changePct.toFixed(2)}%`;
    const timeText = view.manual
      ? "手动价 · 已覆盖行情报价"
      : view.time ? `${escape(view.time)} · ${market.timezone}${status === "error" ? " · 上次报价" : ""}` : status === "error" ? "报价暂不可用" : stock.symbol ? "获取报价中…" : "";
    return `<div class="stock-meta"><span class="stock-code">${escape(stock.code || "手动测算")}</span><span>${market.name} · ${currency(stock).currency}</span>
      <span class="quote-time">${timeText}</span></div>
      <div class="quote-row"><strong class="quote-price ${tone(view.change)}">${view.price ? `${currency(stock).prefix} ${Charts.price(view.price)}` : "—"}</strong>
        ${change ? `<span class="quote-change ${tone(view.change)}"><span class="quote-label">当日</span> ${escape(change)}</span>` : ""}
        <span class="quote-baseline" title="最新价格相对本卡片基准价的涨跌幅"><span class="quote-label">较基准价</span><strong class="${tone(baseChangePct)}">${baseChangeText}</strong></span>
        ${view.manual ? '<span class="manual-chip" title="手动设置的最新价，点击工具栏「应用」可更新或清空">手动价</span>' : ""}
      </div>`;
  }
  function renderCard(stock) {
    const c = computeStock(stock), unit = currency(stock).unit, done = stock.done === true;
    const stat = (label, value, format = money, color = true) => `<div class="stat"><span>${label}</span><strong class="${color ? tone(value) : "is-flat"}">${value == null ? "—" : format(value)}</strong></div>`;
    const locked = (key) => done || sideIsLocked(stock, key);
    return `<article class="card${done ? " is-done" : ""}" data-id="${escape(stock.id)}">
        <div class="card-top"><input class="name" data-field="name" value="${escape(stock.name)}" placeholder="股票名称" aria-label="股票名称"${done ? " disabled" : ""} />
          ${modeSwitch(stock)}${doneSwitch(stock)}
          <button class="btn btn-ghost copy-stock" type="button" data-action="copy" aria-label="复制${escape(stock.name || "当前股票")}">复制</button>
          <button class="btn btn-ghost btn-icon" type="button" data-action="remove" aria-label="删除${escape(stock.name || "当前股票")}">×</button></div>
        ${stockHeader(stock)}
        ${stock.symbol ? Charts.render(stock, seriesBySymbol.get(stock.symbol), chartStatuses.get(stock.symbol)) : ""}
        <div class="fields">${field("base", "基准价", stock.base, unit, "", locked("base"))}${field("qty", "股数", stock.qty, "股", "", locked("qty"))}${field("sell", "卖出价", stock.sell, unit, "tag-up", locked("sell"))}${field("buy", "买入价", stock.buy, unit, "tag-down", locked("buy"))}${field("sellPct", "卖出涨跌", stock.sellPct, "%", "tag-up", locked("sellPct"))}${field("buyPct", "买入涨跌", stock.buyPct, "%", "tag-down", locked("buyPct"))}</div>
        <div class="lot-hint">${escape(c.hint)}</div>
        <div class="stats">${stat("价差", c.spread, Charts.price)}${stat("价差 %", c.spreadPct, (n) => round2(n).toFixed(2) + "%")}${stat("毛利", c.gross)}${stat("估算费用", c.fees == null ? null : -c.fees, money, false)}${stat("净利估算", c.net)}</div>
      </article>`;
  }

  function rowInput(stock, key, label) {
    const disabled = stock.done === true || sideIsLocked(stock, key);
    const valueTone = key.endsWith("Pct") ? ` ${tone(number(stock[key]))}` : "";
    return `<input class="table-input${valueTone}" data-field="${key}" type="text" inputmode="${key === "qty" ? "numeric" : "decimal"}" aria-label="${escape(stock.name || "股票")} ${label}" value="${escape(stock[key])}" placeholder="—"${disabled ? " disabled" : ""} />`;
  }

  function renderList(list = state.stocks) {
    const columns = [
      ["股票 / 币种", "identity"], ["最新价", "price"], ["当日涨跌", "change"], ["较基准价", "change"], ["分时走势", "chart"],
      ["基准价", "input"], ["股数", "input"], ["卖出价", "input", "sell"], ["买入价", "input", "buy"], ["卖出涨跌 %", "input"], ["买入涨跌 %", "input"],
      ["价差", "number"], ["价差 %", "number"], ["毛利", "money"], ["估算费用", "money"], ["净利估算", "money"], ["操作", "actions"]
    ];
    const rows = list.map((stock) => {
      const c = computeStock(stock), quote = stock.quote, market = Market.MARKETS[stock.market] || Market.MARKETS.CN;
      const view = quoteView(stock), basePct = relativeChangePct(stock), quoteTime = quote?.time || "";
      const stale = quoteStatuses.get(stock.symbol) === "error";
      const done = stock.done === true;
      const resultCell = (key, value, format = money, color = true) => `<td data-result="${key}" class="table-number ${color ? tone(value) : "is-flat"}">${value == null ? "—" : format(value)}</td>`;
      return `<tr class="stock-record${done ? " is-done" : ""}" data-id="${escape(stock.id)}">
        <th scope="row" class="table-identity"><div class="identity-row"><input class="name table-name" data-field="name" value="${escape(stock.name)}" placeholder="股票名称" aria-label="股票名称"${done ? " disabled" : ""} /><div class="table-flags-inline">${modeSwitch(stock, true)}${doneSwitch(stock)}</div></div>
          <span class="table-stock-meta"><span class="stock-code">${escape(stock.code || "手动测算")}</span> · ${currency(stock).currency}</span>${c.hint ? `<span class="table-row-hint">${escape(c.hint)}</span>` : ""}</th>
        <td class="table-quote"><strong class="${tone(view.change)}">${view.price ? `${currency(stock).prefix} ${Charts.price(view.price)}` : "—"}${view.manual ? '<span class="manual-chip manual-chip-sm">手动</span>' : ""}</strong><small title="${escape(quoteTime)} · ${market.timezone}">${view.manual ? "手动价 · 覆盖行情" : quote ? `${stale ? "上次 " : ""}${escape(quoteTime.slice(11))}` : stale ? "报价暂不可用" : stock.symbol ? "获取中…" : ""}</small></td>
        <td class="table-number ${tone(view.changePct)}">${percentage(view.changePct)}${view.change != null ? `<small>${money(view.change)}</small>` : ""}</td>
        <td data-result="baseChangePct" class="table-number ${tone(basePct)}">${percentage(basePct)}</td>
        <td class="table-chart">${stock.symbol ? Charts.render(stock, seriesBySymbol.get(stock.symbol), chartStatuses.get(stock.symbol)) : "—"}</td>
        <td>${rowInput(stock, "base", `基准价（${currency(stock).unit}）`)}</td>
        <td>${rowInput(stock, "qty", "股数")}</td>
        <td>${rowInput(stock, "sell", `卖出价（${currency(stock).unit}）`)}</td>
        <td>${rowInput(stock, "buy", `买入价（${currency(stock).unit}）`)}</td>
        <td>${rowInput(stock, "sellPct", "卖出涨跌 %")}</td>
        <td>${rowInput(stock, "buyPct", "买入涨跌 %")}</td>
        ${resultCell("spread", c.spread, Charts.price)}${resultCell("spreadPct", c.spreadPct, (n) => round2(n).toFixed(2) + "%")}${resultCell("gross", c.gross)}${resultCell("fees", c.fees == null ? null : -c.fees, money, false)}${resultCell("net", c.net)}
        <td class="table-actions"><button class="btn btn-ghost" type="button" data-action="copy" aria-label="复制${escape(stock.name || "当前股票")}">复制</button><button class="btn btn-ghost" type="button" data-action="remove" aria-label="删除${escape(stock.name || "当前股票")}">删除</button></td>
      </tr>`;
    }).join("");
    return `<div class="stock-table-wrap" role="region" aria-label="股票测算列表，可横向滚动" tabindex="0"><table class="stock-table"><caption class="sr-only">股票行情与 T 操作测算。每行一只股票，价格按该行币种计。</caption>
      <colgroup>${columns.map(([, type]) => `<col class="column-${type}" />`).join("")}</colgroup>
      <thead><tr>${columns.map(([label, , side]) => `<th scope="col"${side ? ` data-price-side="${side}"` : ""}>${label}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function setViewMode(mode) {
    if (!["cards", "list"].includes(mode) || state.viewMode === mode) return;
    state.viewMode = mode; saveState(); render();
  }
  function setFilter(filter) {
    if (!["all", "active", "done"].includes(filter) || state.filter === filter) return;
    state.filter = filter; saveState(); render();
  }
  // 同一只股票的多张卡片（例如复制出来的）合并成下拉里的一个选项。
  function stockKey(stock) { return stock.symbol || `manual:${(stock.name || "").trim()}`; }
  function stockLabel(stock) { return (stock.name || "").trim() || stock.code || "手动测算"; }
  function stockFilterOptions() {
    const options = new Map();
    for (const stock of state.stocks) {
      const key = stockKey(stock);
      if (!options.has(key)) options.set(key, stockLabel(stock));
    }
    return [...options].map(([key, label]) => ({ key, label }));
  }
  let pickerSignature = "";
  function syncStockPicker() {
    const picker = $("stock-picker"), options = stockFilterOptions().map((item) => ({ ...item, label: `${item.label}` }));
    // 被选中的股票删除或改名后，下拉没有对应项，回到“所有股票”。
    if (state.stockFilter && !options.some((item) => item.key === state.stockFilter)) state.stockFilter = "";
    const signature = options.map((item) => `${item.key}\u0001${item.label}`).join("\u0002");
    if (signature !== pickerSignature) {
      pickerSignature = signature;
      picker.innerHTML = '<option value="">所有股票</option>' + options.map((item) => `<option value="${escape(item.key)}">${escape(item.label)}</option>`).join("");
    }
    picker.value = state.stockFilter;
  }
  function setStockFilter(key) {
    if (typeof key !== "string" || state.stockFilter === key) return;
    state.stockFilter = key; saveState(); render();
  }
  function visibleStocks() {
    const matched = state.filter === "done" ? state.stocks.filter((stock) => stock.done === true)
      : state.filter === "active" ? state.stocks.filter((stock) => stock.done !== true)
        : state.stocks;
    return state.stockFilter ? matched.filter((stock) => stockKey(stock) === state.stockFilter) : matched;
  }

  // 把工具栏里输入的价格当作“最新价”，作用于当前可见的记录；留空并点击则清除手动价。
  function applyManualPrice(raw) {
    const text = String(raw ?? "").trim();
    const targets = visibleStocks();
    if (!text) {
      for (const stock of targets) stock.manualPrice = null;
      saveState(); render();
      return { ok: true, cleared: true, count: targets.length };
    }
    const price = number(text);
    if (price == null || price <= 0) return { ok: false, error: "请输入大于 0 的最新价格。" };
    if (!targets.length) return { ok: false, error: "当前没有可更新的记录。" };
    for (const stock of targets) { stock.manualPrice = price; stock.needsInitialBase = false; }
    saveState(); render();
    return { ok: true, cleared: false, count: targets.length, price };
  }

  function render() {
    const focus = captureFocus();
    const previousScroller = cardsEl.querySelector(".stock-table-wrap");
    if (previousScroller) listScroll = { left: previousScroller.scrollLeft, top: previousScroller.scrollTop };
    if (!settingsDialog.open) syncSettingsForm();
    cardsViewBtn.setAttribute("aria-pressed", String(state.viewMode === "cards"));
    listViewBtn.setAttribute("aria-pressed", String(state.viewMode === "list"));
    syncStockPicker();
    $("filter-all").setAttribute("aria-pressed", String(state.filter === "all"));
    $("filter-active").setAttribute("aria-pressed", String(state.filter === "active"));
    $("filter-done").setAttribute("aria-pressed", String(state.filter === "done"));
    const doneCount = state.stocks.filter((stock) => stock.done === true).length;
    const visible = visibleStocks();
    if (state.stockFilter) {
      const label = stockFilterOptions().find((item) => item.key === state.stockFilter)?.label || "所选股票";
      const scope = state.filter === "done" ? "已完成" : state.filter === "active" ? "进行中" : "";
      $("stock-count").textContent = `${label} · ${visible.length} 条${scope ? ` · ${scope}` : ""}`;
    } else {
      $("stock-count").textContent = state.filter === "done"
        ? `${visible.length} 只已完成`
        : state.filter === "active"
          ? `${visible.length} 只进行中`
          : `${state.stocks.length} 只股票${doneCount ? ` · ${doneCount} 已完成` : ""}`;
    }
    $("auto-refresh-status").hidden = !state.autoRefresh;
    $("auto-refresh-status").textContent = state.autoRefresh ? `自动刷新 · ${state.refreshSeconds} 秒` : "";
    cardsEl.className = state.viewMode === "list" ? "list-view" : "grid";
    cardsEl.innerHTML = !state.stocks.length
      ? '<div class="empty-state"><h2>添加你的第一只股票</h2><p>搜索 A 股、港股或美股，查看行情并开始测算。</p><button class="btn btn-primary" type="button" data-action="add">添加股票</button></div>'
      : !visible.length
        ? state.stockFilter
          ? '<div class="empty-state"><h2>这只股票没有符合条件的记录</h2><p>换一个状态或清除股票筛选，即可看到其它记录。</p><button class="btn btn-primary" type="button" data-action="show-all">查看全部</button></div>'
          : state.filter === "active"
            ? '<div class="empty-state"><h2>没有进行中的 T 操作</h2><p>所有记录都已标记完成，切到「已完成」可以查看它们的汇总。</p><button class="btn btn-primary" type="button" data-action="show-all">查看全部</button></div>'
            : '<div class="empty-state"><h2>还没有已完成的 T 操作</h2><p>完成一笔后勾选卡片上的「已完成」，这里会汇总它们。</p><button class="btn btn-primary" type="button" data-action="show-all">查看全部</button></div>'
        : state.viewMode === "list" ? renderList(visible) : visible.map(renderCard).join("");
    const scroller = cardsEl.querySelector(".stock-table-wrap");
    if (scroller) { scroller.scrollLeft = listScroll.left; scroller.scrollTop = listScroll.top; }
    if (focus) {
      const input = cardsEl.querySelector(`[data-id="${focus.id}"] [data-field="${focus.field}"]`);
      if (input) { input.focus({ preventScroll: true }); try { input.setSelectionRange(focus.start, focus.end); } catch {} }
    }
    const symbols = [...new Set(state.stocks.map((stock) => stock.symbol).filter(Boolean))];
    const failed = symbols.filter((symbol) => quoteStatuses.get(symbol) === "error").length;
    const busy = pendingQuotes.size + pendingCharts.size > 0;
    refreshBtn.disabled = !symbols.length || busy;
    refreshBtn.textContent = busy ? "更新中…" : "刷新行情";
    let message = failed ? `${failed} 只股票的报价暂不可用，可点击刷新行情重试。` : "";
    if (storageUnavailable) message += " 本地保存不可用，关闭页面后数据可能丢失。";
    summaryEl.hidden = !message;
    if (summaryEl.textContent !== message) summaryEl.textContent = message;
    // 汇总跟随当前筛选：切到「已完成」就只合计已完成的记录。
    const totals = new Map();
    for (const stock of visible) {
      const c = computeStock(stock);
      if (c.valid && c.net != null) totals.set(currency(stock).prefix, (totals.get(currency(stock).prefix) || 0) + c.net);
    }
    totalEl.textContent = [...totals].map(([prefix, amount]) => `${prefix} ${money(round2(amount))}`).join(" · ") || "—";
    totalEl.className = totals.size === 1 ? tone([...totals.values()][0]) : "is-flat";
  }

  function setMode(id, mode) {
    const stock = state.stocks.find((item) => item.id === id);
    if (!stock || !["zheng", "fan"].includes(mode) || stock.done === true || stock.mode === mode) return;
    stock.mode = mode;
    const locked = disabledSide(stock), active = locked === "sell" ? "buy" : "sell";
    stock[locked] = "0"; stock[`${locked}Pct`] = "0"; stock[`${locked}Ratio`] = null;
    // 换到反T 后原本锁定的买入价 0 会变成可编辑，清空让用户重新填目标价。
    if (number(stock[active]) === 0 || stock[active] === "") { stock[active] = ""; stock[`${active}Pct`] = ""; stock[`${active}Ratio`] = null; }
    saveState(); render();
  }
  function setDone(id, done) {
    const stock = state.stocks.find((item) => item.id === id);
    if (!stock) return;
    stock.done = done === true;
    saveState(); render();
  }
  function copyStock(id) {
    const index = state.stocks.findIndex((stock) => stock.id === id);
    if (index < 0) return null;
    const copy = { ...state.stocks[index], id: uid(), needsInitialBase: false, quote: state.stocks[index].quote ? { ...state.stocks[index].quote } : null };
    // 复制出来的是新的一笔测算，不继承“已完成”状态。
    copy.done = false;
    if (state.filter === "done") state.filter = "all";
    state.stockFilter = "";
    state.stocks.splice(index + 1, 0, copy); saveState(); render(); return copy;
  }
  function addStock(info) {
    const meta = Market.instrument(info);
    if (!meta) return null;
    const stock = createStock(meta);
    // 新增/复制出来的记录默认未完成，停留在“已完成”筛选里会看不到，自动切回全部。
    if (state.filter === "done") state.filter = "all";
    state.stockFilter = "";
    const lockedSide = disabledSide(stock);
    stock[lockedSide] = "0";
    stock.needsInitialBase = true;
    const existing = state.stocks.find((item) => item.symbol === stock.symbol && item.quote);
    if (existing) stock.quote = { ...existing.quote };
    state.stocks.push(stock); saveState(); render();
    refreshQuotes({ symbols: [stock.symbol] });
    if (!seriesBySymbol.has(stock.symbol)) refreshCharts([stock.symbol]);
    scheduleAutoRefresh();
    return stock;
  }

  function renderSearch() {
    $("search-status").textContent = search.message;
    resultsEl.innerHTML = search.results.map((item, index) => `<button id="stock-result-${index}" class="search-result" type="button" role="option" aria-selected="${index === search.selected}" data-result="${index}"><span><strong>${escape(item.name)}</strong><small>${Market.MARKETS[item.market].name} · ${escape(item.code)} · ${item.currency}</small></span><span class="selection-mark" aria-hidden="true">${index === search.selected ? "✓" : ""}</span></button>`).join("");
    const selected = search.results[search.selected];
    confirmBtn.disabled = !selected;
    $("selected-stock").textContent = selected ? `${selected.name} · ${selected.code}` : "尚未选择股票";
  }
  function cancelSearch() { clearTimeout(searchTimer); searchVersion++; searchController?.abort(); searchController = null; }
  function openStockDialog() {
    search.results = []; search.selected = -1; queryEl.value = "";
    search.message = `输入关键词，搜索${Market.MARKETS[search.market].name}股票`;
    renderSearch(); dialog.showModal(); queryEl.focus();
  }
  async function runSearch() {
    cancelSearch();
    const query = queryEl.value.trim(), version = searchVersion;
    search.results = []; search.selected = -1;
    if (!query) { search.message = `输入关键词，搜索${Market.MARKETS[search.market].name}股票`; renderSearch(); return; }
    search.message = "正在搜索…"; renderSearch();
    searchController = new AbortController();
    try {
      const results = await Market.searchStocks(query, search.market, searchController.signal);
      if (version !== searchVersion || !dialog.open) return;
      search.results = results;
      search.message = results.length ? `找到 ${results.length} 只股票，请选择后确定添加` : "未找到匹配股票，试试名称、代码或拼音。";
    } catch (error) {
      if (version !== searchVersion || error.name === "AbortError" || !dialog.open) return;
      search.message = "搜索失败，请检查网络后重试。";
    }
    if (version === searchVersion && dialog.open) renderSearch();
  }

  cardsEl.addEventListener("input", (event) => {
    const input = event.target.closest("[data-field]");
    if (!input) return;
    const stock = state.stocks.find((item) => item.id === input.closest("[data-id]").dataset.id);
    if (!stock) return;
    applyChange(stock, input.dataset.field, input.value); saveState();
    if (!event.isComposing) render();
  });
  cardsEl.addEventListener("change", (event) => {
    const toggle = event.target.closest("[data-toggle]");
    if (!toggle) return;
    const row = toggle.closest("[data-id]");
    if (!row) return;
    if (toggle.dataset.toggle === "done") setDone(row.dataset.id, toggle.checked);
  });
  cardsEl.addEventListener("click", (event) => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    if (button.dataset.action === "add") { openStockDialog(); return; }
    if (button.dataset.action === "show-all") { state.stockFilter = ""; setFilter("all"); saveState(); render(); return; }
    const id = button.closest("[data-id]").dataset.id;
    if (button.dataset.action === "mode") { setMode(id, button.dataset.mode); return; }
    if (button.dataset.action === "copy") { copyStock(id); return; }
    if (button.dataset.action === "refresh-chart") {
      const stock = state.stocks.find((item) => item.id === id); if (stock) refreshCharts([stock.symbol]); return;
    }
    if (button.dataset.action === "remove") { state.stocks = state.stocks.filter((stock) => stock.id !== id); saveState(); render(); scheduleAutoRefresh(); }
  });
  cardsEl.addEventListener("pointermove", (event) => {
    const plot = event.target.closest("[data-chart-symbol]");
    if (!plot) return;
    const rect = plot.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const heightFraction = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    const point = Charts.inspect(seriesBySymbol.get(plot.dataset.chartSymbol), fraction);
    if (!point) return;
    const crosshair = plot.querySelector(".chart-crosshair"), tooltip = plot.querySelector(".chart-tooltip");
    const horizontal = plot.querySelector(".chart-crosshair-horizontal"), priceLabel = plot.querySelector(".chart-price-label");
    crosshair.hidden = horizontal.hidden = priceLabel.hidden = tooltip.hidden = false;
    crosshair.style.left = `${fraction * 100}%`;
    horizontal.style.top = `${heightFraction * 100}%`;
    const low = Number(plot.dataset.priceLow), high = Number(plot.dataset.priceHigh);
    priceLabel.textContent = Charts.price(high - heightFraction * (high - low));
    const halfLabelHeight = priceLabel.offsetHeight / 2;
    priceLabel.style.top = `${Math.max(halfLabelHeight, Math.min(rect.height - halfLabelHeight, heightFraction * rect.height))}px`;
    tooltip.textContent = `${point.time}  ${Charts.price(point.price)}`;
    tooltip.style.left = `${Math.max(0, Math.min(rect.width - tooltip.offsetWidth, fraction * rect.width + 8))}px`;
  });
  cardsEl.addEventListener("pointerout", (event) => {
    const plot = event.target.closest("[data-chart-symbol]");
    if (!plot || plot.contains(event.relatedTarget)) return;
    for (const selector of [".chart-crosshair", ".chart-crosshair-horizontal", ".chart-price-label", ".chart-tooltip"]) plot.querySelector(selector).hidden = true;
  });
  refreshBtn.addEventListener("click", async () => { await refreshAll(); scheduleAutoRefresh(); });
  $("open-settings").addEventListener("click", openSettings);
  for (const id of ["close-settings", "cancel-settings"]) $(id).addEventListener("click", () => settingsDialog.close());
  settingsDialog.addEventListener("close", syncSettingsForm);
  autoRefreshEl.addEventListener("change", () => { refreshSecondsEl.disabled = !autoRefreshEl.checked; });
  $("settings-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const result = updateSettings({
      includeFees: includeFeesEl.checked, commissionWan: commissionEl.value,
      minCommission: minCommissionEl.value, platformFee: platformFeeEl.value,
      autoRefresh: autoRefreshEl.checked, refreshSeconds: refreshSecondsEl.value
    });
    if (result.ok) settingsDialog.close();
    else {
      settingsErrorEl.textContent = result.error; settingsErrorEl.hidden = false;
      $(result.field).setAttribute("aria-invalid", "true"); $(result.field).focus();
    }
  });
  $("stock-picker").addEventListener("change", (event) => setStockFilter(event.target.value));
  function submitManualPrice() {
    const input = $("manual-price"), status = $("manual-price-status");
    const result = applyManualPrice(input.value);
    if (!result.ok) {
      input.setAttribute("aria-invalid", "true");
      status.textContent = result.error; status.className = "manual-status is-error";
      input.focus();
      return;
    }
    input.setAttribute("aria-invalid", "false");
    status.className = "manual-status";
    status.textContent = result.cleared
      ? "已清除手动价，恢复行情报价。"
      : `已把手动最新价设为 ${Charts.price(result.price)}，更新 ${result.count} 条记录。`;
  }
  $("apply-manual-price").addEventListener("click", submitManualPrice);
  $("manual-price").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); submitManualPrice(); } });
  $("filter-all").addEventListener("click", () => setFilter("all"));
  $("filter-active").addEventListener("click", () => setFilter("active"));
  $("filter-done").addEventListener("click", () => setFilter("done"));
  cardsViewBtn.addEventListener("click", () => setViewMode("cards"));
  listViewBtn.addEventListener("click", () => setViewMode("list"));
  $("add-stock").addEventListener("click", openStockDialog);
  for (const id of ["close-stock-dialog", "cancel-stock-dialog"]) $(id).addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", cancelSearch);
  for (const modal of [dialog, settingsDialog]) modal.addEventListener("click", (event) => {
    if (event.target !== modal) return;
    const rect = modal.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) modal.close();
  });
  $("stock-search-form").addEventListener("change", (event) => {
    if (event.target.name !== "market") return;
    search.market = event.target.value; runSearch();
  });
  queryEl.addEventListener("input", (event) => {
    cancelSearch(); search.results = []; search.selected = -1;
    search.message = queryEl.value.trim() ? "正在搜索…" : `输入关键词，搜索${Market.MARKETS[search.market].name}股票`;
    renderSearch();
    if (!event.isComposing) searchTimer = setTimeout(runSearch, 300);
  });
  queryEl.addEventListener("compositionend", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 300); });
  queryEl.addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key) || !search.results.length) return;
    event.preventDefault();
    search.selected = (search.selected + (event.key === "ArrowDown" ? 1 : -1) + search.results.length) % search.results.length;
    renderSearch();
  });
  $("search-stock").addEventListener("click", runSearch);
  resultsEl.addEventListener("click", (event) => {
    const option = event.target.closest("[data-result]");
    if (!option) return; search.selected = +option.dataset.result; renderSearch();
  });
  $("stock-search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const selected = search.results[search.selected];
    if (!selected) { runSearch(); return; }
    if (addStock(selected)) dialog.close();
  });

  global.addEventListener("pagehide", () => { pageActive = false; saveState(); stopAutoRefresh(); });
  global.addEventListener("pageshow", () => { pageActive = true; scheduleAutoRefresh(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { saveState(); stopAutoRefresh(); }
    else scheduleAutoRefresh();
  });

  global.StockApp = { state, createStock, addStock, copyStock, applyChange, computeStock, updateSettings, setViewMode, setFilter, setStockFilter, setMode, setDone, applyManualPrice, quoteView, latestPrice, refreshQuotes, refreshCharts, refreshAll, render, quoteStatuses, chartStatuses, seriesBySymbol, search, isRefreshing: () => pendingQuotes.size + pendingCharts.size > 0 };
  saveState(); render(); refreshAll().finally(scheduleAutoRefresh);
})(globalThis);
