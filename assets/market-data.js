(function (global) {
  "use strict";

  const TIMEOUT = 12000;
  const MARKETS = {
    CN: { name: "A 股", currency: "CNY", unit: "元", prefix: "¥", timezone: "北京时间" },
    HK: { name: "港股", currency: "HKD", unit: "港元", prefix: "HK$", timezone: "香港时间" },
    US: { name: "美股", currency: "USD", unit: "美元", prefix: "US$", timezone: "美东时间" }
  };
  const KNOWN_STOCKS = [
    { symbol: "hk01810", name: "小米集团", lotSize: 200 },
    { symbol: "hk02015", name: "理想汽车", lotSize: 100 }
  ];

  function number(value) {
    if (value == null) return null;
    const text = String(value).replace(/,/g, "").trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }

  function normalizeSymbol(value) {
    if (typeof value !== "string") return "";
    const match = value.trim().match(/^(sh|sz|bj|hk|us)(.+)$/i);
    if (!match) return "";
    const prefix = match[1].toLowerCase();
    let code = match[2];
    if (prefix === "us") {
      code = code.toUpperCase();
      return /^[A-Z0-9][A-Z0-9._-]{0,24}$/.test(code) ? prefix + code : "";
    }
    return (prefix === "hk" ? /^\d{5}$/ : /^\d{6}$/).test(code) ? prefix + code : "";
  }

  function instrument(saved) {
    const symbol = normalizeSymbol(saved?.symbol);
    if (!symbol) return null;
    const market = symbol.startsWith("hk") ? "HK" : symbol.startsWith("us") ? "US" : "CN";
    const ticker = symbol.slice(2);
    const code = market === "HK" ? `${ticker}.HK` : market === "US" ? ticker : `${ticker}.${symbol.slice(0, 2).toUpperCase()}`;
    const preset = KNOWN_STOCKS.find((item) => item.symbol === symbol);
    const lot = number(saved.lotSize);
    return {
      symbol, market, code,
      name: String(saved.name || preset?.name || ticker).slice(0, 120),
      currency: MARKETS[market].currency,
      lotSize: market === "CN" ? 100 : market === "US" ? 1 : lot > 0 && Number.isInteger(lot) ? lot : preset?.lotSize || null
    };
  }

  function normalizeQuoteTime(value) {
    if (typeof value !== "string") return null;
    const match = value.match(/^(\d{4})[\/-]?(\d{2})[\/-]?(\d{2})[ T]?(\d{2}):?(\d{2}):?(\d{2})$/);
    if (!match) return null;
    const [, year, month, day, hour, minute, second] = match;
    const date = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second));
    if (date.getUTCFullYear() !== +year || date.getUTCMonth() !== +month - 1 || date.getUTCDate() !== +day || +hour > 23 || +minute > 59 || +second > 59) return null;
    return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
  }

  function parseQuotes(text, requested) {
    const symbols = new Set(requested.map(normalizeSymbol));
    const quotes = new Map();
    // The quote response is data, not executable JavaScript.
    for (const match of text.matchAll(/v_([a-zA-Z0-9_.-]+)="([^"]*)"\s*;/g)) {
      let symbol = normalizeSymbol(match[1]);
      if (!symbols.has(symbol) && symbol.startsWith("us")) symbol = normalizeSymbol(symbol.replace(/\.(oq|n|am|ps|pk|otc|o|p)$/i, ""));
      if (!symbol || !symbols.has(symbol)) continue;
      const fields = match[2].split("~");
      const prefix = symbol.slice(0, 2);
      const code = prefix === "us" ? fields[2]?.replace(/\.(oq|n|am|ps|pk|otc|o|p)$/i, "") : fields[2];
      if (normalizeSymbol(prefix + code) !== symbol) continue;
      const price = number(fields[3]);
      const time = normalizeQuoteTime(fields[30]);
      if (!(price > 0) || !time) continue;
      const currency = fields.find((value) => ["CNY", "HKD", "USD"].includes(value));
      quotes.set(symbol, {
        price, time,
        previousClose: number(fields[4]),
        change: number(fields[31]),
        changePct: number(fields[32]),
        currency: currency || instrument({ symbol }).currency
      });
    }
    return quotes;
  }

  async function requestText(url, encoding = "utf-8", signal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, TIMEOUT);
    try {
      const response = await fetch(url, {
        signal: controller.signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer"
      });
      if (!response.ok) throw new Error("行情请求失败");
      return new TextDecoder(encoding).decode(await response.arrayBuffer());
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async function fetchQuotes(symbols, signal) {
    const valid = [...new Set(symbols.map(normalizeSymbol).filter(Boolean))];
    if (!valid.length) return new Map();
    const results = await Promise.all(valid.reduce((groups, symbol, index) => {
      if (index % 60 === 0) groups.push([]);
      groups[groups.length - 1].push(symbol);
      return groups;
    }, []).map(async (group) => {
      const url = `https://qt.gtimg.cn/q=${group.map(encodeURIComponent).join(",")}&_=${Date.now()}`;
      return parseQuotes(await requestText(url, "gb18030", signal), group);
    }));
    return new Map(results.flatMap((result) => [...result]));
  }

  function parseIntraday(payload, stock) {
    if (payload?.code !== 0) throw new Error("暂无分时数据");
    const entry = payload.data?.[stock.symbol];
    const raw = entry?.data;
    if (!Array.isArray(raw?.data)) throw new Error("暂无分时数据");
    const dateText = String(raw.date || stock.quote?.time?.slice(0, 10) || "").replace(/-/g, "");
    if (!/^\d{8}$/.test(dateText) || !normalizeQuoteTime(dateText + "000000")) throw new Error("分时日期不可用");
    const points = new Map();
    for (const row of raw.data) {
      if (typeof row !== "string") continue;
      const [clock, priceText] = row.trim().split(/\s+/);
      if (!/^\d{4}$/.test(clock)) continue;
      const hour = +clock.slice(0, 2), minute = +clock.slice(2);
      const price = number(priceText);
      if (hour > 23 || minute > 59 || !(price > 0)) continue;
      points.set(clock, { time: `${clock.slice(0, 2)}:${clock.slice(2)}`, minute: hour * 60 + minute, price });
    }
    const sorted = [...points.values()].sort((a, b) => a.minute - b.minute);
    if (!sorted.length) throw new Error("暂无分时数据");
    return { date: `${dateText.slice(0, 4)}-${dateText.slice(4, 6)}-${dateText.slice(6)}`, points: sorted };
  }

  // 分时接口有两个可用域名。web.ifzq.gtimg.cn 偶尔会被腾讯 WAF 直接返回 501 HTML
  // （没有 CORS 头，浏览器只会报 TypeError），所以按顺序尝试，任一成功即可。
  const INTRADAY_HOSTS = ["https://ifzq.gtimg.cn", "https://web.ifzq.gtimg.cn"];
  async function fetchIntraday(stock, signal) {
    const route = stock.market === "US" ? "UsMinute" : "minute";
    let lastError = null;
    for (const host of INTRADAY_HOSTS) {
      if (signal?.aborted) break;
      try {
        const url = `${host}/appstock/app/${route}/query?code=${encodeURIComponent(stock.symbol)}&_=${Date.now()}`;
        return parseIntraday(JSON.parse(await requestText(url, "utf-8", signal)), stock);
      } catch (error) { lastError = error; }
    }
    throw lastError || new Error("暂无分时数据");
  }

  function parseSuggestions(raw, market) {
    if (typeof raw !== "string") return [];
    const results = new Map();
    for (const row of raw.split("^")) {
      const [prefix, code, name, , type] = row.split("~");
      if (!type?.startsWith("GP") || type === "GP-B") continue;
      const ticker = prefix === "us" ? code?.replace(/\.(oq|n|am|ps|pk|otc|o|p)$/i, "") : code;
      const item = instrument({ symbol: (prefix || "") + (ticker || ""), name });
      if (!item || item.market !== market) continue;
      // RMB counters require currency conversion for tax estimates; show HKD counters here.
      if (market === "HK" && item.symbol.startsWith("hk8")) continue;
      results.set(item.symbol, item);
    }
    return [...results.values()];
  }

  function searchTransport(query, market, signal) {
    // The search endpoint is JSONP-only. Isolate it in an opaque, sandboxed frame;
    // it cannot read this page or localStorage. Accept messages only from that frame.
    return new Promise((resolve, reject) => {
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.setAttribute("sandbox", "allow-scripts");
      frame.setAttribute("aria-hidden", "true");
      frame.referrerPolicy = "no-referrer";
      const id = `stock-search-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        global.removeEventListener("message", receive);
        signal?.removeEventListener("abort", abort);
        frame.remove();
      };
      const finish = (error, value) => { cleanup(); error ? reject(error) : resolve(value); };
      const abort = () => finish(new DOMException("搜索已取消", "AbortError"));
      const receive = (event) => {
        if (event.source !== frame.contentWindow || event.data?.id !== id) return;
        if (typeof event.data.value !== "string") finish(new Error("搜索失败，请重试"));
        else finish(null, event.data.value.slice(0, 100000));
      };
      if (signal?.aborted) { abort(); return; }
      global.addEventListener("message", receive);
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => finish(new Error("搜索超时，请重试")), TIMEOUT);
      const type = market === "CN" ? "gp" : market.toLowerCase();
      const url = `https://smartbox.gtimg.cn/s3/?q=${encodeURIComponent(query)}&t=${type}&v=2&_=${Date.now()}`;
      const send = `parent.postMessage({id:${JSON.stringify(id)},value:typeof v_hint==='string'?v_hint:null},'*')`;
      frame.srcdoc = `<script>function done(){${send}}<\/script><script referrerpolicy="no-referrer" src="${url.replace(/&/g, "&amp;")}" onload="done()" onerror="done()"><\/script>`;
      document.body.append(frame);
    });
  }

  async function searchStocks(query, market, signal) {
    const keyword = String(query).trim().slice(0, 80);
    if (!keyword || !MARKETS[market]) return [];
    return parseSuggestions(await searchTransport(keyword, market, signal), market);
  }

  global.StockMarket = { MARKETS, KNOWN_STOCKS, number, normalizeSymbol, instrument, normalizeQuoteTime, parseQuotes, fetchQuotes, parseIntraday, fetchIntraday, parseSuggestions, searchStocks };
})(globalThis);
