const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const scripts = ['market-data.js', 'charts.js', 'app.js'].map((file) => fs.readFileSync(path.join(__dirname, '..', 'assets', file), 'utf8'));
const storageKey = 't-op-calc-v1';

function quoteRow(symbol, price) {
  const fields = Array(31).fill('');
  fields[2] = symbol.slice(2);
  fields[3] = String(price);
  fields[4] = String(Number(price) > 0 ? Number(price) - 0.1 : 10);
  fields[30] = '2026/11/02 16:08:17';
  return `v_${symbol}="${fields.join('~')}";`;
}

const fixture = quoteRow('hk01810', 28.1) + '\n' + quoteRow('hk02015', 43.04) + '\n' + quoteRow('sh600519', 1439.1) + '\n' + quoteRow('usAAPL', 338.72);

function response(text = fixture) {
  return { ok: true, arrayBuffer: async () => new TextEncoder().encode(text).buffer };
}

function savedPortfolio() {
  return { schemaVersion: 3, stocks: [
    { id: 'xiaomi', name: '小米集团', symbol: 'hk01810', base: '27.50' },
    { id: 'li-auto', name: '理想汽车', symbol: 'hk02015', base: '42.00' }
  ] };
}

function boot({ saved, fetchImpl = async () => response(), intradayImpl, storageFails = false, timers } = {}) {
  const stored = new Map(saved === undefined ? [] : [[storageKey, JSON.stringify(saved)]]);
  const elements = new Map();
  const lifecycle = new Map();
  const document = {
    activeElement: null,
    visibilityState: 'visible',
    handlers: {},
    addEventListener(type, callback) { this.handlers[type] = callback; },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        textContent: '',
        handlers: {},
        attributes: {},
        addEventListener(type, callback) { this.handlers[type] = callback; },
        contains() { return false; },
        setAttribute(name, value) { this.attributes[name] = value; },
        showModal() { this.open = true; },
        close() { this.open = false; this.handlers.close?.(); },
        focus() { document.activeElement = this; },
        querySelector() { return null; }
      });
      return elements.get(id);
    }
  };
  const context = vm.createContext({
    document, TextDecoder, AbortController,
    setTimeout: timers?.setTimeout || setTimeout, clearTimeout: timers?.clearTimeout || clearTimeout,
    addEventListener: (type, callback) => lifecycle.set(type, callback),
    fetch: async (url, options) => {
      if (url.includes('qt.gtimg.cn/q=')) return fetchImpl(url, options);
      if (intradayImpl) return intradayImpl(url, options);
      const symbol = new URL(url).searchParams.get('code');
      return response(JSON.stringify({code:0,data:{[symbol]:{data:{date:'20261102',data:['0930 10.00 100','0931 10.10 200']}}}}));
    },
    localStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem(key, value) {
        if (storageFails) throw new Error('QuotaExceededError');
        stored.set(key, value);
      }
    }
  });
  for (const source of scripts) vm.runInContext(source, context);
  return { app: context.StockApp, market: context.StockMarket, charts: context.StockCharts, document, elements, stored, lifecycle };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const clone = (value) => JSON.parse(JSON.stringify(value));

function editField(session, stock, field, value) {
  const input = { dataset: { field }, value, closest: () => ({ dataset: { id: stock.id } }) };
  session.elements.get('cards').handlers.input({ target: { closest: () => input } });
}

function fakeClock() {
  let now = 0, nextId = 0;
  const tasks = new Map(), errors = [];
  return {
    setTimeout(callback, delay = 0) { const id = ++nextId; tasks.set(id, { at: now + Number(delay), callback }); return id; },
    clearTimeout(id) { tasks.delete(id); },
    async tick(milliseconds) {
      const target = now + milliseconds;
      for (;;) {
        const next = [...tasks].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > target) break;
        now = next[1].at; tasks.delete(next[0]);
        Promise.resolve(next[1].callback()).catch((error) => errors.push(error));
        await settle();
      }
      now = target;
      if (errors.length) throw errors.shift();
    },
    pending() { return tasks.size; }
  };
}

test('a fresh page starts empty and never adds or requests default stocks', async () => {
  let requests = 0;
  const { app, stored } = boot({ fetchImpl: async (url, options) => {
    requests++;
    return response();
  } });
  await settle();
  assert.equal(app.state.stocks.length, 0);
  assert.equal(requests, 0);
  assert.equal(JSON.parse(stored.get(storageKey)).schemaVersion, 6);
});

test('legacy data is preserved without inserting any default stocks', async () => {
  const first = boot({ saved: {
    includeFees: false, commissionWan: '1.8',
    stocks: [{ id: 'old', name: '原有股票', base: '10', qty: '1000' }, { name: '' }]
  } });
  await settle();
  assert.equal(first.app.state.stocks.length, 1);
  assert.equal(first.app.state.stocks[0].name, '原有股票');
  assert.equal(first.app.state.stocks[0].qty, '1000');
  assert.equal(first.app.state.commissionWan, '1.8');
  assert.equal(first.app.state.includeFees, false);

  const saved = JSON.parse(first.stored.get(storageKey));
  saved.stocks = saved.stocks.filter((stock) => stock.symbol !== 'hk01810');
  const second = boot({ saved });
  await settle();
  assert.equal(second.app.state.stocks.length, 1);
  assert.equal(second.app.state.stocks.some((stock) => stock.symbol === 'hk01810'), false);
});

test('a named legacy Xiaomi card is linked without creating a duplicate', async () => {
  const { app } = boot({ saved: { stocks: [{ id: 'xiaomi', name: '小米集团-W', qty: '200' }] } });
  await settle();
  assert.equal(app.state.stocks.length, 1);
  assert.equal(app.state.stocks[0].id, 'xiaomi');
  assert.equal(app.state.stocks[0].qty, '200');
  assert.equal(app.state.stocks[0].symbol, 'hk01810');
  assert.equal(app.state.stocks[0].base, '');
});

test('network errors preserve the saved base price and a retry can recover', async () => {
  let offline = true;
  const { app, elements } = boot({
    saved: { schemaVersion: 2, stocks: [{ id: 'hk', symbol: 'hk01810', base: '27.50' }] },
    fetchImpl: async () => {
      if (offline) throw new Error('offline');
      return response();
    }
  });
  await settle();
  assert.equal(app.state.stocks[0].base, '27.50');
  assert.equal(app.quoteStatuses.get('hk01810'), 'error');
  assert.match(elements.get('quote-summary').textContent, /报价暂不可用/);
  offline = false;
  await app.refreshQuotes();
  assert.equal(app.state.stocks[0].base, '27.50');
  assert.equal(app.state.stocks[0].quote.price, 28.1);
  assert.equal(app.quoteStatuses.get('hk01810'), 'ready');
});

test('a partial response updates quotes without changing either saved base price', async () => {
  const { app } = boot({ saved: savedPortfolio(), fetchImpl: async () => response(quoteRow('hk01810', 28.1)) });
  await settle();
  assert.equal(app.state.stocks[0].base, '27.50');
  assert.equal(app.state.stocks[0].quote.price, 28.1);
  assert.equal(app.state.stocks[1].base, '42.00');
  assert.equal(app.quoteStatuses.get('hk02015'), 'error');
});

test('manual editing during a pending request wins and removed cards stay removed', async () => {
  let resolveFetch;
  const { app, elements } = boot({ saved: savedPortfolio(), fetchImpl: () => new Promise((resolve) => { resolveFetch = resolve; }) });
  assert.equal(app.isRefreshing(), true);
  const stock = app.state.stocks[0];
  const input = {
    dataset: { field: 'base' }, value: '25.50',
    closest: () => ({ dataset: { id: stock.id } })
  };
  elements.get('cards').handlers.input({ target: { closest: () => input } });
  app.state.stocks = [stock];
  resolveFetch(response());
  await settle();
  assert.equal(app.state.stocks.length, 1);
  assert.equal(stock.base, '25.50');
  assert.equal(stock.quote.price, 28.1);
  assert.equal(app.isRefreshing(), false);
});

test('the parser rejects mismatched codes and unusable prices without executing data', async () => {
  const { app, market } = boot();
  await settle();
  const bad = quoteRow('hk01810', -1) + quoteRow('hk02015', 'Infinity') +
    quoteRow('hk01810', 28).replace('~01810~', '~02015~');
  assert.equal(market.parseQuotes(bad, ['hk01810', 'hk02015']).size, 0);
  assert.equal(market.parseQuotes('globalThis.injected = true;', ['hk01810']).size, 0);
});

test('HK and A-share fee estimates differ, and totals keep currencies separate', async () => {
  const { app, elements } = boot({ saved: savedPortfolio() });
  await settle();
  // 正T：基准价 10 同时是买入价，买入价输入框锁在 0，只填卖出价。
  const hk = { ...app.state.stocks[0], base: '10', sell: '10.2', qty: '1000' };
  const ashare = { ...hk, id: 'a-share', symbol: '', market: 'CN', currency: 'CNY', quote: null };
  assert.equal(app.computeStock(hk).fees, 33.59);
  assert.equal(app.computeStock(ashare).fees, 15.3);
  assert.equal(app.computeStock({ ...hk, qty: '100.5' }).valid, false);
  app.state.stocks = [hk, ashare];
  app.render();
  assert.equal(elements.get('grand-total').textContent, 'HK$ +166.41 · ¥ +184.70');
});

test('damaged stock records and unavailable local storage do not prevent startup', async () => {
  const { app, elements } = boot({ saved: { schemaVersion: 2, stocks: [null] }, storageFails: true });
  await settle();
  assert.equal(app.state.stocks.length, 0);
  assert.match(elements.get('quote-summary').textContent, /本地保存不可用/);
});

test('copying preserves parameters and creates an independent card without another quote request', async () => {
  let requests = 0;
  const { app, stored } = boot({ saved: savedPortfolio(), fetchImpl: async () => { requests++; return response(); } });
  await settle();
  const original = app.state.stocks[0];
  app.applyChange(original, 'qty', '1000');
  app.applyChange(original, 'sellPct', '2');
  app.applyChange(original, 'buyPct', '-1');
  const copy = app.copyStock(original.id);
  assert.notEqual(copy.id, original.id);
  for (const field of ['name', 'symbol', 'qty', 'base', 'sell', 'buy', 'sellRatio', 'buyRatio']) assert.equal(copy[field], original[field]);
  app.applyChange(copy, 'qty', '200');
  app.applyChange(copy, 'sellPct', '3');
  copy.quote.price = 99;
  assert.equal(original.qty, '1000');
  assert.equal(original.sellPct, '2');
  assert.equal(original.quote.price, 28.1);
  assert.equal(requests, 1);
  assert.equal(JSON.parse(stored.get(storageKey)).stocks.length, 3);
});

test('search results are filtered by market and US class tickers remain intact', async () => {
  const { market } = boot();
  await settle();
  const raw = 'sh~600519~贵州茅台~gzmt~GP-A^hk~00700~腾讯控股~txkg~GP^us~aapl.oq~Apple~apple~GP^us~brk.a.n~Berkshire A~brka~GP^us~brk.b.n~Berkshire B~brkb~GP^sh~900901~B股~bg~GP-B^hk~12345~权证~qz~QZ';
  assert.deepEqual(clone(market.parseSuggestions(raw, 'CN').map((item) => item.symbol)), ['sh600519']);
  assert.deepEqual(clone(market.parseSuggestions(raw, 'HK').map((item) => item.symbol)), ['hk00700']);
  const us = market.parseSuggestions(raw, 'US');
  assert.deepEqual(clone(us.map((item) => item.symbol)), ['usAAPL', 'usBRK.A', 'usBRK.B']);
  assert.equal(market.instrument(us[1]).symbol, 'usBRK.A');
  assert.equal(market.normalizeSymbol('usBRK.A'), 'usBRK.A');
});

test('adding A shares and US shares loads matching quotes and charts and separates three currencies', async () => {
  const { app, elements } = boot({ saved: savedPortfolio() });
  await settle();
  const cn = app.addStock({ name: '贵州茅台', symbol: 'sh600519' });
  const us = app.addStock({ name: 'Apple', symbol: 'usAAPL' });
  await settle();
  assert.equal(cn.market, 'CN');
  assert.equal(cn.base, '1439.10');
  assert.equal(us.market, 'US');
  assert.equal(us.base, '338.72');
  assert.equal(app.seriesBySymbol.has(cn.symbol), true);
  assert.equal(app.seriesBySymbol.has(us.symbol), true);
  app.state.stocks = [app.state.stocks[0], cn, us];
  for (const stock of app.state.stocks) Object.assign(stock, { base: '10', sell: '10.2', buy: '9.8', qty: '1000' });
  app.render();
  assert.equal(elements.get('grand-total').textContent, 'HK$ +166.41 · ¥ +184.70 · US$ +190.00');
});

test('intraday parsing keeps the trading date, sorts points and rejects unusable rows', async () => {
  const { market } = boot();
  await settle();
  const stock = market.instrument({ symbol: 'usAAPL' });
  const payload = { code: 0, data: { usAAPL: { data: { date: '20261102', data: ['0931 11.5 200', '0930 10 100', '0930 10.5 120', '2500 12 300', '0932 NaN 400'] } } } };
  const series = market.parseIntraday(payload, stock);
  assert.equal(series.date, '2026-11-02');
  assert.deepEqual(clone(series.points.map(({ time, price }) => ({ time, price }))), [{ time: '09:30', price: 10.5 }, { time: '09:31', price: 11.5 }]);
  assert.throws(() => market.parseIntraday({ code: 0, data: {} }, stock), /暂无分时数据/);
  payload.data.usAAPL.data.date = '20260230';
  assert.throws(() => market.parseIntraday(payload, stock), /分时日期不可用/);
});

test('an older search response cannot replace the results for a newer keyword', async () => {
  const { app, market, elements } = boot();
  await settle();
  let resolveOld;
  market.searchStocks = (keyword) => keyword === 'old' ? new Promise((resolve) => { resolveOld = resolve; }) : Promise.resolve([market.instrument({ symbol: 'sz000001', name: '平安银行' })]);
  elements.get('stock-dialog').open = true;
  elements.get('stock-query').value = 'old';
  const oldRequest = elements.get('search-stock').handlers.click();
  elements.get('stock-query').value = 'new';
  await elements.get('search-stock').handlers.click();
  resolveOld([market.instrument({ symbol: 'sh600519', name: '贵州茅台' })]);
  await oldRequest;
  assert.equal(app.search.results[0].symbol, 'sz000001');
});

test('full-precision ratios avoid changing a two-decimal manual target when the same base is re-entered', async () => {
  const { app } = boot();
  await settle();
  const stock = app.createStock({ symbol: 'sh600519' });
  app.applyChange(stock, 'base', '200');
  app.applyChange(stock, 'sell', '200.01');
  app.applyChange(stock, 'base', '200');
  assert.equal(stock.sell, '200.01');
});

test('removing all cards stays empty on reload and success renders no baseline notification', async () => {
  const { app, elements } = boot({ saved: { schemaVersion: 3, stocks: [] } });
  await settle();
  assert.equal(app.state.stocks.length, 0);
  assert.match(elements.get('cards').innerHTML, /添加你的第一只股票/);
  const normal = boot();
  await settle();
  assert.equal(normal.elements.get('quote-summary').hidden, true);
  assert.equal(normal.elements.get('cards').innerHTML.includes('最新可用报价已作为基准价'), false);
});

test('a chart outage keeps the last series and quote, and retry restores the chart', async () => {
  const { app, market, elements } = boot({ saved: savedPortfolio() });
  await settle();
  const stock = app.state.stocks[0];
  const cached = app.seriesBySymbol.get(stock.symbol);
  market.fetchIntraday = async () => { throw new Error('offline'); };
  await app.refreshCharts([stock.symbol]);
  assert.equal(app.chartStatuses.get(stock.symbol), 'error');
  assert.equal(app.seriesBySymbol.get(stock.symbol), cached);
  assert.equal(stock.quote.price, 28.1);
  assert.match(elements.get('cards').innerHTML, /上次数据/);
  market.fetchIntraday = async () => cached;
  await app.refreshCharts([stock.symbol]);
  assert.equal(app.chartStatuses.get(stock.symbol), 'ready');
});

test('adding a stock initializes its base once and persists automatically calculated target prices', async () => {
  let resolveFetch;
  const session = boot({ fetchImpl: () => new Promise((resolve) => { resolveFetch = resolve; }) });
  const stock = session.app.addStock({ name: '小米集团', symbol: 'hk01810' });
  assert.equal(stock.base, '');
  editField(session, stock, 'qty', '1000');
  editField(session, stock, 'sellPct', '2');
  editField(session, stock, 'buyPct', '-1');
  resolveFetch(response());
  await settle();
  assert.equal(stock.base, '28.10');
  assert.equal(stock.sell, '28.66');
  // 正T 的买入价由基准价决定，输入框锁在 0，买入跌幅输入不生效。
  assert.equal(stock.buy, '0');
  assert.equal(stock.needsInitialBase, false);
  const saved = JSON.parse(session.stored.get(storageKey));
  assert.equal(saved.stocks[0].base, '28.10');
  assert.equal(saved.stocks[0].sell, '28.66');
  assert.equal(saved.stocks[0].buy, '0');
  const result = clone(session.app.computeStock(stock));
  const reopened = boot({ saved, fetchImpl: async () => response(quoteRow('hk01810', 99)) });
  await settle();
  assert.equal(reopened.app.state.stocks[0].quote.price, 99);
  assert.equal(reopened.app.state.stocks[0].base, '28.10');
  assert.deepEqual(clone(reopened.app.computeStock(reopened.app.state.stocks[0])), result);
});

test('manual quote refresh changes the displayed quote without changing any calculation parameters', async () => {
  let price = 28.1;
  const session = boot({ fetchImpl: async () => response(quoteRow('hk01810', price)) });
  const stock = session.app.addStock({ symbol: 'hk01810', name: '小米集团' });
  await settle();
  editField(session, stock, 'qty', '1000');
  editField(session, stock, 'sellPct', '2');
  editField(session, stock, 'buyPct', '-1');
  const fields = ['base', 'qty', 'sellPct', 'buyPct', 'sell', 'buy', 'sellRatio', 'buyRatio'];
  const before = fields.map((field) => stock[field]);
  const result = clone(session.app.computeStock(stock));
  price = 35;
  await session.elements.get('refresh-quotes').handlers.click();
  assert.equal(stock.quote.price, 35);
  assert.deepEqual(fields.map((field) => stock[field]), before);
  assert.deepEqual(clone(session.app.computeStock(stock)), result);
});

test('adding the same symbol uses a fresh price for only the new card', async () => {
  let price = 28.1;
  const session = boot({ saved: savedPortfolio(), fetchImpl: async () => response(quoteRow('hk01810', price)) });
  await settle();
  const existing = session.app.state.stocks[0];
  price = 31;
  const added = session.app.addStock({ symbol: 'hk01810', name: '小米第二方案' });
  assert.equal(added.base, '');
  await settle();
  assert.equal(existing.base, '27.50');
  assert.equal(added.base, '31.00');
  price = 40;
  await session.app.refreshQuotes();
  assert.equal(existing.base, '27.50');
  assert.equal(added.base, '31.00');
});

test('typing or clearing a new base while its first quote is pending prevents later replacement', async () => {
  for (const value of ['25.50', '']) {
    let resolveFetch;
    const session = boot({ fetchImpl: () => new Promise((resolve) => { resolveFetch = resolve; }) });
    const stock = session.app.addStock({ symbol: 'hk01810', name: '小米集团' });
    editField(session, stock, 'base', value);
    resolveFetch(response());
    await settle();
    assert.equal(stock.base, value);
    assert.equal(stock.needsInitialBase, false);
    const reopened = boot({ saved: JSON.parse(session.stored.get(storageKey)) });
    await settle();
    assert.equal(reopened.app.state.stocks[0].base, value);
  }
});

test('a new stock can finish its first initialization after a network failure and will not initialize again', async () => {
  let offline = true, price = 28.1;
  const session = boot({ fetchImpl: async () => {
    if (offline) throw new Error('offline');
    return response(quoteRow('hk01810', price));
  } });
  const stock = session.app.addStock({ symbol: 'hk01810', name: '小米集团' });
  await settle();
  assert.equal(stock.base, '');
  assert.equal(stock.needsInitialBase, true);
  offline = false;
  await session.app.refreshQuotes();
  assert.equal(stock.base, '28.10');
  price = 38;
  await session.app.refreshQuotes();
  assert.equal(stock.base, '28.10');
});

test('manual fields, linked values, fee settings and profit are restored exactly after reopening offline', async () => {
  const session = boot({ saved: savedPortfolio() });
  await settle();
  const stock = session.app.state.stocks[0];
  for (const [field, value] of Object.entries({ name: '小米方案 A', base: '20.20', qty: '1000', sellPct: '2', buyPct: '-1', sell: '20.61' })) editField(session, stock, field, value);
  session.app.updateSettings({ commissionWan: '3.7', includeFees: false });
  const saved = JSON.parse(session.stored.get(storageKey));
  const fields = ['id', 'name', 'symbol', 'base', 'qty', 'sellPct', 'buyPct', 'sell', 'buy', 'sellRatio', 'buyRatio'];
  const before = fields.map((field) => stock[field]);
  const result = clone(session.app.computeStock(stock));
  const reopened = boot({ saved, fetchImpl: async () => { throw new Error('offline'); } });
  await settle();
  const restored = reopened.app.state.stocks[0];
  assert.deepEqual(fields.map((field) => restored[field]), before);
  assert.equal(reopened.app.state.commissionWan, '3.7');
  assert.equal(reopened.app.state.includeFees, false);
  assert.deepEqual(clone(reopened.app.computeStock(restored)), result);
  assert.equal(reopened.elements.get('grand-total').textContent, session.elements.get('grand-total').textContent);
});

test('page-hide and background transitions flush the latest calculation values to local storage', async () => {
  const session = boot({ saved: savedPortfolio() });
  await settle();
  const stock = session.app.state.stocks[0];
  session.app.applyChange(stock, 'qty', '800');
  session.app.applyChange(stock, 'sellPct', '2');
  session.lifecycle.get('pagehide')();
  let saved = JSON.parse(session.stored.get(storageKey));
  assert.equal(saved.stocks[0].qty, '800');
  assert.equal(saved.stocks[0].sell, '28.05');
  session.app.applyChange(stock, 'buyPct', '-1');
  session.document.visibilityState = 'hidden';
  session.document.handlers.visibilitychange();
  saved = JSON.parse(session.stored.get(storageKey));
  // 正T 下买入跌幅被锁定，写入的仍是 0；切到反T 后同一个 1% 才会算出 27.23。
  assert.equal(saved.stocks[0].buy, '0');
  session.app.setMode(stock.id, 'fan');
  session.app.applyChange(stock, 'buyPct', '-1');
  session.lifecycle.get('pagehide')();
  saved = JSON.parse(session.stored.get(storageKey));
  assert.equal(saved.stocks[0].buy, '27.23');
  assert.equal(saved.stocks[0].sell, '0');
});

test('each card compares its quote with its own base, updates on edits and quotes, and handles invalid bases', async () => {
  let price = 28.1;
  const session = boot({ saved: { schemaVersion: 4, stocks: ['20', '30', '28.10', '0', ''].map((base, index) => ({ id: `plan-${index}`, symbol: 'hk01810', base })) }, fetchImpl: async () => response(quoteRow('hk01810', price)) });
  await settle();
  const comparisons = () => [...session.elements.get('cards').innerHTML.matchAll(/class="quote-baseline"[^>]*>[\s\S]*?<strong class="([^"]+)">([^<]+)<\/strong>/g)].map((match) => ({ tone: match[1], value: match[2] }));
  assert.deepEqual(comparisons(), [
    { tone: 'is-up', value: '+40.50%' },
    { tone: 'is-down', value: '-6.33%' },
    { tone: 'is-flat', value: '0.00%' },
    { tone: 'is-flat', value: '—' },
    { tone: 'is-flat', value: '—' }
  ]);
  editField(session, session.app.state.stocks[0], 'base', '40');
  assert.deepEqual(comparisons()[0], { tone: 'is-down', value: '-29.75%' });
  price = 35;
  await session.app.refreshQuotes();
  assert.deepEqual(comparisons().slice(0, 3), [
    { tone: 'is-down', value: '-12.50%' },
    { tone: 'is-up', value: '+16.67%' },
    { tone: 'is-up', value: '+24.56%' }
  ]);
  assert.equal(session.app.state.stocks[0].base, '40');
});

test('switching between cards and a one-row-per-stock list preserves all stock data and totals', async () => {
  const session = boot({ saved: savedPortfolio() });
  await settle();
  editField(session, session.app.state.stocks[0], 'qty', '1000');
  editField(session, session.app.state.stocks[0], 'sellPct', '2');
  editField(session, session.app.state.stocks[0], 'buyPct', '-1');
  const before = clone(session.app.state.stocks);
  const total = session.elements.get('grand-total').textContent;
  session.elements.get('view-list').handlers.click();
  assert.equal(session.app.state.viewMode, 'list');
  const listHTML = session.elements.get('cards').innerHTML;
  assert.match(listHTML, /<table class="stock-table">/);
  assert.equal([...listHTML.matchAll(/<tr class="stock-record"/g)].length, 2);
  assert.equal([...listHTML.matchAll(/data-field="base"/g)].length, 2);
  assert.deepEqual(clone(session.app.state.stocks), before);
  assert.equal(session.elements.get('grand-total').textContent, total);
  session.elements.get('view-cards').handlers.click();
  assert.equal([...session.elements.get('cards').innerHTML.matchAll(/<article class="card"/g)].length, 2);
  assert.deepEqual(clone(session.app.state.stocks), before);
  assert.equal(session.elements.get('grand-total').textContent, total);
});

test('list inputs calculate sell targets, reverse percentages and net profit in 正T', async () => {
  const session = boot({ saved: { schemaVersion: 4, viewMode: 'list', stocks: [{ id: 'apple-plan', symbol: 'usAAPL', name: 'Apple', base: '10', qty: '1000' }] } });
  await settle();
  const stock = session.app.state.stocks[0];
  editField(session, stock, 'sellPct', '2');
  editField(session, stock, 'buyPct', '-2');
  assert.equal(stock.sell, '10.20');
  assert.equal(stock.buy, '0');
  assert.match(session.elements.get('cards').innerHTML, /data-result="net"[^>]*>\+190\.00<\/td>/);
  assert.equal(session.elements.get('grand-total').textContent, 'US$ +190.00');
  editField(session, stock, 'sell', '10.50');
  assert.equal(stock.sellPct, '5.00');
  assert.match(session.elements.get('cards').innerHTML, /data-result="net"[^>]*>\+490\.00<\/td>/);
  session.app.setViewMode('cards');
  assert.equal(stock.sell, '10.50');
  assert.match(session.elements.get('cards').innerHTML, /value="5.00"/);
  assert.equal(session.elements.get('grand-total').textContent, 'US$ +490.00');
});

test('list row actions copy independently and delete through the shared event handlers', async () => {
  const session = boot({ saved: { ...savedPortfolio(), viewMode: 'list' } });
  await settle();
  const original = session.app.state.stocks[0];
  editField(session, original, 'qty', '1000');
  const clickAction = (id, action) => session.elements.get('cards').handlers.click({ target: { closest: () => ({ dataset: { action }, closest: () => ({ dataset: { id } }) }) } });
  clickAction(original.id, 'copy');
  assert.equal(session.app.state.stocks.length, 3);
  const copy = session.app.state.stocks[1];
  assert.notEqual(copy.id, original.id);
  assert.equal(copy.qty, '1000');
  editField(session, copy, 'qty', '200');
  assert.equal(original.qty, '1000');
  clickAction(copy.id, 'remove');
  assert.equal(session.app.state.stocks.length, 2);
  assert.equal(session.app.state.viewMode, 'list');
  assert.equal(JSON.parse(session.stored.get(storageKey)).stocks.length, 2);
});

test('the list view preference and edited calculation values survive reopening offline', async () => {
  const session = boot({ saved: savedPortfolio() });
  await settle();
  session.app.setViewMode('list');
  const stock = session.app.state.stocks[0];
  for (const [field, value] of Object.entries({ base: '20', qty: '400', sellPct: '2', buyPct: '-1' })) editField(session, stock, field, value);
  const saved = JSON.parse(session.stored.get(storageKey));
  assert.equal(saved.viewMode, 'list');
  const result = clone(session.app.computeStock(stock));
  const reopened = boot({ saved, fetchImpl: async () => { throw new Error('offline'); } });
  await settle();
  assert.equal(reopened.app.state.viewMode, 'list');
  assert.match(reopened.elements.get('cards').innerHTML, /<table class="stock-table">/);
  assert.equal(reopened.app.state.stocks[0].base, '20');
  assert.equal(reopened.app.state.stocks[0].qty, '400');
  assert.deepEqual(clone(reopened.app.computeStock(reopened.app.state.stocks[0])), result);
  assert.equal(reopened.elements.get('grand-total').textContent, session.elements.get('grand-total').textContent);
});

test('adding a stock in list view initializes only its first base and renders its editable row', async () => {
  const session = boot();
  session.app.setViewMode('list');
  const stock = session.app.addStock({ symbol: 'hk01810', name: '小米集团' });
  await settle();
  assert.equal(stock.base, '28.10');
  assert.equal(session.app.state.viewMode, 'list');
  assert.equal([...session.elements.get('cards').innerHTML.matchAll(/<tr class="stock-record"/g)].length, 1);
  editField(session, stock, 'base', '20');
  assert.match(session.elements.get('cards').innerHTML, /data-result="baseChangePct"[^>]*>\+40\.50%<\/td>/);
  await session.app.refreshQuotes();
  assert.equal(stock.base, '20');
  assert.match(session.elements.get('cards').innerHTML, /data-result="baseChangePct"[^>]*>\+40\.50%<\/td>/);
});

test('commission minimums and per-side platform fees are configurable and persist', async () => {
  const session = boot({ saved: { schemaVersion: 4, stocks: [{ id: 'us-fees', symbol: 'usAAPL', base: '10', sell: '10.2', buy: '9.8', qty: '1000' }] } });
  await settle();
  const stock = session.app.state.stocks[0];
  assert.equal(session.app.updateSettings({ commissionWan: '10', minCommission: '0', platformFee: '2' }).ok, true);
  assert.equal(session.app.computeStock(stock).fees, 24.2);
  assert.equal(session.app.computeStock(stock).net, 175.8);
  session.app.updateSettings({ commissionWan: '0', minCommission: '7', platformFee: '1.5' });
  assert.equal(session.app.computeStock(stock).fees, 17);
  const saved = JSON.parse(session.stored.get(storageKey));
  const reopened = boot({ saved });
  await settle();
  assert.equal(reopened.app.state.minCommission, '7');
  assert.equal(reopened.app.state.platformFee, '1.5');
  assert.equal(reopened.app.computeStock(reopened.app.state.stocks[0]).fees, 17);
  session.app.updateSettings({ includeFees: false });
  assert.equal(session.app.computeStock(stock).fees, 0);
});

test('legacy zero-rate commission settings retain their commission waiver', async () => {
  const { app } = boot({ saved: { schemaVersion: 4, commissionWan: '0', stocks: [{ id: 'free', symbol: 'usAAPL', base: '10', sell: '10.2', buy: '9.8', qty: '1000' }] } });
  await settle();
  assert.equal(app.state.minCommission, '0');
  assert.equal(app.computeStock(app.state.stocks[0]).fees, 0);
});

test('settings drafts survive background quote renders and cancel leaves saved settings unchanged', async () => {
  const session = boot({ saved: savedPortfolio() });
  await settle();
  session.elements.get('open-settings').handlers.click();
  session.elements.get('commission-rate').value = '9.5';
  session.elements.get('min-commission').value = '12';
  session.elements.get('auto-refresh').checked = true;
  await session.app.refreshQuotes();
  assert.equal(session.elements.get('commission-rate').value, '9.5');
  assert.equal(session.elements.get('min-commission').value, '12');
  assert.equal(session.app.state.commissionWan, '2.5');
  assert.equal(session.app.state.autoRefresh, false);
  session.elements.get('cancel-settings').handlers.click();
  assert.equal(session.elements.get('settings-dialog').open, false);
  assert.equal(session.elements.get('commission-rate').value, '2.5');
  assert.equal(JSON.parse(session.stored.get(storageKey)).commissionWan, '2.5');
});

test('invalid settings do not partially apply and saving valid settings closes the dialog', async () => {
  const clock = fakeClock();
  const session = boot({ saved: savedPortfolio(), timers: clock });
  await settle();
  session.elements.get('open-settings').handlers.click();
  for (const [id, value] of Object.entries({ 'commission-rate': '3.2', 'min-commission': '8', 'platform-fee': '1', 'refresh-seconds': '0' })) session.elements.get(id).value = value;
  session.elements.get('auto-refresh').checked = true;
  const submit = () => session.elements.get('settings-form').handlers.submit({ preventDefault() {} });
  submit();
  assert.equal(session.elements.get('settings-dialog').open, true);
  assert.equal(session.elements.get('settings-error').hidden, false);
  assert.equal(session.app.state.commissionWan, '2.5');
  assert.equal(session.app.state.autoRefresh, false);
  session.elements.get('refresh-seconds').value = '2';
  submit();
  assert.equal(session.elements.get('settings-dialog').open, false);
  assert.equal(session.app.state.commissionWan, '3.2');
  assert.equal(session.app.state.minCommission, '8');
  assert.equal(session.app.state.platformFee, '1');
  const saved = JSON.parse(session.stored.get(storageKey));
  assert.equal(saved.autoRefresh, true);
  assert.equal(saved.refreshSeconds, '2');
  assert.equal(session.app.updateSettings({ commissionWan: '-1' }).ok, false);
  assert.equal(session.app.updateSettings({ autoRefresh: true, refreshSeconds: '1.5' }).ok, false);
  assert.equal(session.app.updateSettings({ autoRefresh: true, refreshSeconds: '86401' }).ok, false);
  assert.equal(session.app.state.commissionWan, '3.2');
});

test('automatic refresh repeats at the chosen interval and never changes the saved base or targets', async () => {
  const clock = fakeClock();
  let requests = 0, price = 28.1;
  const session = boot({ saved: savedPortfolio(), timers: clock, fetchImpl: async () => { requests++; return response(quoteRow('hk01810', price)); } });
  await settle();
  const stock = session.app.state.stocks[0];
  editField(session, stock, 'qty', '1000'); editField(session, stock, 'sellPct', '2'); editField(session, stock, 'buyPct', '-1');
  const before = [stock.base, stock.sell, stock.buy];
  session.app.updateSettings({ autoRefresh: true, refreshSeconds: '2' });
  await clock.tick(1999);
  assert.equal(requests, 1);
  price = 35;
  await clock.tick(1);
  assert.equal(requests, 2);
  assert.equal(stock.quote.price, 35);
  assert.deepEqual([stock.base, stock.sell, stock.buy], before);
  await clock.tick(4000);
  assert.equal(requests, 4);
  session.app.updateSettings({ autoRefresh: false });
  await clock.tick(10000);
  assert.equal(requests, 4);
  assert.equal(clock.pending(), 0);
});

test('changing the interval replaces the prior timer, and background and page-hide events pause refresh', async () => {
  const clock = fakeClock();
  let requests = 0;
  const session = boot({ saved: { ...savedPortfolio(), autoRefresh: true, refreshSeconds: '2' }, timers: clock, fetchImpl: async () => { requests++; return response(); } });
  await settle();
  session.app.updateSettings({ refreshSeconds: '5' });
  await clock.tick(2000);
  assert.equal(requests, 1);
  await clock.tick(3000);
  assert.equal(requests, 2);
  session.document.visibilityState = 'hidden'; session.document.handlers.visibilitychange();
  await clock.tick(10000);
  assert.equal(requests, 2);
  session.document.visibilityState = 'visible'; session.document.handlers.visibilitychange();
  await clock.tick(5000);
  assert.equal(requests, 3);
  session.lifecycle.get('pagehide')();
  await clock.tick(10000);
  assert.equal(requests, 3);
  session.lifecycle.get('pageshow')();
  await clock.tick(5000);
  assert.equal(requests, 4);
});

test('an in-flight automatic request cannot overlap or restart the timer after automatic refresh is disabled', async () => {
  const clock = fakeClock();
  let requests = 0, hold = false, resolveFetch;
  const session = boot({ saved: savedPortfolio(), timers: clock, fetchImpl: () => {
    requests++;
    return hold ? new Promise((resolve) => { resolveFetch = resolve; }) : Promise.resolve(response());
  } });
  await settle();
  session.app.updateSettings({ autoRefresh: true, refreshSeconds: '2' });
  hold = true;
  await clock.tick(2000);
  assert.equal(requests, 2);
  await clock.tick(2000);
  assert.equal(requests, 2);
  session.app.updateSettings({ autoRefresh: false });
  resolveFetch(response()); await settle();
  await clock.tick(10000);
  assert.equal(requests, 2);
  assert.equal(clock.pending(), 0);
});

test('automatic refresh stays idle for an empty list, starts when a stock is added and stops after deletion', async () => {
  const clock = fakeClock();
  let requests = 0;
  const session = boot({ timers: clock, fetchImpl: async () => { requests++; return response(); } });
  await settle();
  session.app.updateSettings({ autoRefresh: true, refreshSeconds: '1' });
  await clock.tick(5000);
  assert.equal(requests, 0);
  const stock = session.app.addStock({ symbol: 'hk01810', name: '小米集团' });
  await settle();
  assert.equal(requests, 1);
  await clock.tick(1000);
  assert.equal(requests, 2);
  session.elements.get('cards').handlers.click({ target: { closest: () => ({ dataset: { action: 'remove' }, closest: () => ({ dataset: { id: stock.id } }) }) } });
  await clock.tick(5000);
  assert.equal(requests, 2);
  assert.equal(clock.pending(), 0);
});

test('an initial quote finishing after page-hide does not restart refresh until page-show', async () => {
  const clock = fakeClock();
  let requests = 0, resolveInitial;
  const session = boot({ saved: { ...savedPortfolio(), autoRefresh: true, refreshSeconds: '2' }, timers: clock, fetchImpl: () => {
    requests++;
    return requests === 1 ? new Promise((resolve) => { resolveInitial = resolve; }) : Promise.resolve(response());
  } });
  session.lifecycle.get('pagehide')();
  resolveInitial(response()); await settle();
  await clock.tick(10000);
  assert.equal(requests, 1);
  assert.equal(clock.pending(), 0);
  session.lifecycle.get('pageshow')();
  await clock.tick(2000);
  assert.equal(requests, 2);
});

function clickMode(session, stock, mode) {
  session.elements.get('cards').handlers.click({ target: { closest: () => ({ dataset: { action: 'mode', mode }, closest: () => ({ dataset: { id: stock.id } }) }) } });
}

function toggleDone(session, stock, checked) {
  const row = { dataset: { id: stock.id } };
  const toggle = { dataset: { toggle: 'done' }, checked, closest: (selector) => selector === '[data-id]' ? row : null };
  session.elements.get('cards').handlers.change({ target: { closest: (selector) => selector === '[data-toggle]' ? toggle : null } });
}

test('正T 用基准价当买入价，反T 用基准价当卖出价，另一侧输入被忽略', async () => {
  const session = boot({ saved: { schemaVersion: 5, stocks: [{ id: 't-plan', symbol: 'usAAPL', name: 'Apple', base: '10', sell: '10.20', qty: '1000' }] } });
  await settle();
  const stock = session.app.state.stocks[0];
  assert.equal(stock.mode, 'zheng');
  assert.equal(stock.buy, '0');
  assert.ok(Math.abs(session.app.computeStock(stock).spread - 0.2) < 1e-9);
  assert.equal(session.app.computeStock(stock).net, 190);
  // 正T 下改买入价/买入跌幅都不生效，基准价不被改写
  session.app.applyChange(stock, 'buy', '9.5');
  session.app.applyChange(stock, 'buyPct', '3');
  assert.equal(stock.buy, '0');
  assert.equal(stock.base, '10');
  assert.equal(session.app.computeStock(stock).net, 190);

  clickMode(session, stock, 'fan');
  assert.equal(stock.mode, 'fan');
  assert.equal(stock.sell, '0');
  assert.equal(stock.sellPct, '0');
  assert.equal(session.app.computeStock(stock).valid, false);
  session.app.applyChange(stock, 'buyPct', '-2');
  assert.equal(stock.buy, '9.80');
  assert.ok(Math.abs(session.app.computeStock(stock).spread - 0.2) < 1e-9);
  assert.equal(session.app.computeStock(stock).net, 190);
  // 反T 下卖出侧锁定，改卖出价无效
  session.app.applyChange(stock, 'sell', '11');
  assert.equal(stock.sell, '0');
});

test('switching the T type clears the leg that just became derived', async () => {
  const session = boot({ saved: savedPortfolio() });
  await settle();
  const stock = session.app.state.stocks[0];
  session.app.applyChange(stock, 'qty', '200');
  session.app.applyChange(stock, 'sellPct', '2');
  assert.equal(stock.sell, '28.05');
  clickMode(session, stock, 'fan');
  assert.equal(stock.sell, '0');
  assert.equal(stock.sellPct, '0');
  session.app.applyChange(stock, 'buy', '27.00');
  assert.equal(stock.buyPct, '-1.82');
  clickMode(session, stock, 'zheng');
  assert.equal(stock.buy, '0');
  assert.equal(stock.buyPct, '0');
  assert.equal(stock.sell, '');
});

test('marking a T as done freezes the card and the switch can release it again', async () => {
  const session = boot({ saved: { schemaVersion: 5, stocks: [{ id: 'mk', symbol: 'hk01810', name: '小米集团', base: '27.50', sell: '28.00', qty: '200' }] } });
  await settle();
  const stock = session.app.state.stocks[0];
  toggleDone(session, stock, true);
  assert.equal(stock.done, true);
  assert.equal(JSON.parse(session.stored.get(storageKey)).stocks[0].done, true);
  const html = session.elements.get('cards').innerHTML;
  assert.match(html, /<article class="card is-done"/);
  for (const field of ['name', 'base', 'qty', 'sellPct', 'sell', 'buy']) {
    assert.match(html, new RegExp(`data-field="${field}"[^>]*disabled`));
  }
  assert.match(html, /data-action="mode" data-mode="zheng"[^>]*disabled/);
  assert.match(html, /data-toggle="done"/);
  // 只读期间写入被拒绝
  session.app.applyChange(stock, 'qty', '999');
  session.app.applyChange(stock, 'sell', '29');
  assert.equal(stock.qty, '200');
  assert.equal(stock.sell, '28.00');
  clickMode(session, stock, 'fan');
  assert.equal(stock.mode, 'zheng');
  assert.match(session.elements.get('stock-count').textContent, /1 只股票 · 1 已完成/);

  toggleDone(session, stock, false);
  assert.equal(stock.done, false);
  assert.doesNotMatch(session.elements.get('cards').innerHTML, /data-field="qty"[^>]*disabled/);
  session.app.applyChange(stock, 'qty', '400');
  assert.equal(stock.qty, '400');
});

test('T type and done state survive reopening and stay read-only in the list view', async () => {
  const first = boot({ saved: { schemaVersion: 5, stocks: [{ id: 'keep', symbol: 'usAAPL', name: 'Apple', base: '10', qty: '1000' }] } });
  await settle();
  const stock = first.app.state.stocks[0];
  clickMode(first, stock, 'fan');
  first.app.applyChange(stock, 'buy', '9.80');
  toggleDone(first, stock, true);
  const saved = JSON.parse(first.stored.get(storageKey));
  assert.equal(saved.stocks[0].mode, 'fan');
  assert.equal(saved.stocks[0].done, true);
  assert.equal(saved.stocks[0].sell, '0');

  const second = boot({ saved });
  await settle();
  const restored = second.app.state.stocks[0];
  assert.equal(restored.mode, 'fan');
  assert.equal(restored.done, true);
  assert.equal(restored.buy, '9.80');
  assert.equal(restored.sell, '0');
  second.app.setViewMode('list');
  const html = second.elements.get('cards').innerHTML;
  assert.match(html, /<tr class="stock-record is-done"/);
  assert.match(html, /data-field="base"[^>]*disabled/);
  assert.match(html, /data-field="sell"[^>]*disabled/);
  assert.match(html, /data-field="buy"[^>]*disabled/);
  // 取消已完成开关后重新可编辑
  toggleDone(second, restored, false);
  assert.doesNotMatch(second.elements.get('cards').innerHTML, /data-field="base"[^>]*disabled/);
});

test('a completed T still counts in the total, and its copy starts unfinished', async () => {
  const session = boot({ saved: savedPortfolio() });
  await settle();
  const stock = session.app.state.stocks[0];
  session.app.applyChange(stock, 'qty', '1000');
  session.app.applyChange(stock, 'sellPct', '2');
  session.app.render();
  const before = session.elements.get('grand-total').textContent;
  session.app.setDone(stock.id, true);
  assert.equal(session.elements.get('grand-total').textContent, before);
  const copy = session.app.copyStock(stock.id);
  assert.equal(copy.done, false);
  assert.equal(copy.mode, 'zheng');
  assert.equal(copy.sell, stock.sell);
});

test('the 全部/已完成 filter lists only finished records, follows the total and persists', async () => {
  const session = boot({ saved: { schemaVersion: 5, stocks: [
    { id: 'open', symbol: 'usAAPL', name: 'Apple', base: '10', sell: '10.20', qty: '1000' },
    { id: 'closed', symbol: 'sh600519', name: '贵州茅台', base: '10', sell: '10.40', qty: '1000', done: true }
  ] } });
  await settle();
  assert.equal(session.app.state.filter, 'all');
  assert.equal([...session.elements.get('cards').innerHTML.matchAll(/<article class="card/g)].length, 2);
  assert.equal(session.elements.get('grand-total').textContent, 'US$ +190.00 · ¥ +384.60');

  session.elements.get('filter-done').handlers.click();
  assert.equal(session.app.state.filter, 'done');
  assert.equal([...session.elements.get('cards').innerHTML.matchAll(/<article class="card/g)].length, 1);
  assert.match(session.elements.get('cards').innerHTML, /data-id="closed"/);
  assert.equal(session.elements.get('stock-count').textContent, '1 只已完成');
  assert.equal(session.elements.get('grand-total').textContent, '¥ +384.60');
  assert.equal(JSON.parse(session.stored.get(storageKey)).filter, 'done');

  const reopened = boot({ saved: JSON.parse(session.stored.get(storageKey)) });
  await settle();
  assert.equal(reopened.app.state.filter, 'done');
  assert.equal([...reopened.elements.get('cards').innerHTML.matchAll(/<article class="card/g)].length, 1);

  session.elements.get('filter-all').handlers.click();
  assert.equal(session.app.state.filter, 'all');
  assert.equal(session.elements.get('grand-total').textContent, 'US$ +190.00 · ¥ +384.60');
});

test('the 已完成 filter explains an empty result and adding a stock returns to 全部', async () => {
  const session = boot({ saved: { schemaVersion: 5, stocks: [{ id: 'only', symbol: 'usAAPL', name: 'Apple', base: '10', sell: '10.20', qty: '1000' }] } });
  await settle();
  session.elements.get('filter-done').handlers.click();
  assert.match(session.elements.get('cards').innerHTML, /还没有已完成的 T 操作/);
  assert.equal(session.elements.get('grand-total').textContent, '—');
  // 空状态里的“查看全部”按钮切回全部
  session.elements.get('cards').handlers.click({ target: { closest: () => ({ dataset: { action: 'show-all' } }) } });
  assert.equal(session.app.state.filter, 'all');
  assert.match(session.elements.get('cards').innerHTML, /<article class="card/g);

  session.app.setFilter('done');
  const added = session.app.addStock({ name: 'Apple', symbol: 'usAAPL' });
  assert.equal(session.app.state.filter, 'all');
  assert.match(session.elements.get('cards').innerHTML, new RegExp(`data-id="${added.id}"`));
  const copy = session.app.copyStock(added.id);
  assert.equal(copy.done, false);
});

test('the 进行中 filter shows only unfinished records and stays put when adding', async () => {
  const session = boot({ saved: { schemaVersion: 5, stocks: [
    { id: 'open-a', symbol: 'usAAPL', name: 'Apple', base: '10', sell: '10.20', qty: '1000' },
    { id: 'open-b', symbol: 'usAAPL', name: 'Apple B', base: '10', sell: '10.10', qty: '1000' },
    { id: 'closed', symbol: 'sh600519', name: '贵州茅台', base: '10', sell: '10.40', qty: '1000', done: true }
  ] } });
  await settle();
  session.elements.get('filter-active').handlers.click();
  assert.equal(session.app.state.filter, 'active');
  assert.equal([...session.elements.get('cards').innerHTML.matchAll(/<article class="card/g)].length, 2);
  assert.doesNotMatch(session.elements.get('cards').innerHTML, /data-id="closed"/);
  assert.equal(session.elements.get('stock-count').textContent, '2 只进行中');
  assert.equal(session.elements.get('grand-total').textContent, 'US$ +280.00');
  assert.equal(JSON.parse(session.stored.get(storageKey)).filter, 'active');

  // 两个都完成后进行中为空，给出说明而不是空白
  session.app.setDone('open-a', true);
  session.app.setDone('open-b', true);
  assert.match(session.elements.get('cards').innerHTML, /没有进行中的 T 操作/);
  assert.equal(session.elements.get('grand-total').textContent, '—');

  // 停留在进行中时新增股票会直接出现在当前筛选里
  const added = session.app.addStock({ name: 'Apple C', symbol: 'usAAPL' });
  assert.equal(session.app.state.filter, 'active');
  assert.match(session.elements.get('cards').innerHTML, new RegExp(`data-id="${added.id}"`));
  assert.equal(session.elements.get('stock-count').textContent, '1 只进行中');
});

test('the stock picker narrows the view to one stock and combines with the status filter', async () => {
  const session = boot({ saved: { schemaVersion: 5, stocks: [
    { id: 'mi', symbol: 'hk01810', name: '小米集团', base: '10', sell: '10.20', qty: '1000' },
    { id: 'mi-copy', symbol: 'hk01810', name: '小米集团', base: '10', sell: '10.10', qty: '1000' },
    { id: 'maotai', symbol: 'sh600519', name: '贵州茅台', base: '10', sell: '10.40', qty: '1000', done: true }
  ] } });
  await settle();
  const picker = session.elements.get('stock-picker');
  assert.match(picker.innerHTML, /所有股票/);
  assert.match(picker.innerHTML, /小米集团/);
  assert.match(picker.innerHTML, /贵州茅台/);
  // 同一只股票的两张卡片只占一个选项
  assert.equal([...picker.innerHTML.matchAll(/value="hk01810"/g)].length, 1);

  session.elements.get('stock-picker').handlers.change({ target: { value: 'hk01810' } });
  assert.equal(session.app.state.stockFilter, 'hk01810');
  assert.equal(picker.value, 'hk01810');
  assert.equal([...session.elements.get('cards').innerHTML.matchAll(/<article class="card/g)].length, 2);
  assert.doesNotMatch(session.elements.get('cards').innerHTML, /data-id="maotai"/);
  assert.equal(session.elements.get('stock-count').textContent, '小米集团 · 2 条');

  // 与状态筛选叠加：小米两张都没完成，选“已完成”后为空
  session.app.setFilter('done');
  assert.match(session.elements.get('cards').innerHTML, /这只股票没有符合条件的记录/);
  assert.equal(session.elements.get('stock-count').textContent, '小米集团 · 0 条 · 已完成');
  // 空态“查看全部”同时清掉两个筛选
  session.elements.get('cards').handlers.click({ target: { closest: () => ({ dataset: { action: 'show-all' } }) } });
  assert.equal(session.app.state.stockFilter, '');
  assert.equal(session.app.state.filter, 'all');

  // 再次选中后删除最后一张，卡片消失后下拉自动回到所有股票
  session.app.setStockFilter('hk01810');
  session.elements.get('cards').handlers.click({ target: { closest: () => ({ dataset: { action: 'remove' }, closest: () => ({ dataset: { id: 'mi' } }) }) } });
  session.elements.get('cards').handlers.click({ target: { closest: () => ({ dataset: { action: 'remove' }, closest: () => ({ dataset: { id: 'mi-copy' } }) }) } });
  assert.equal(session.app.state.stockFilter, '');
  assert.match(picker.innerHTML, /所有股票/);
});

test('the stock picker survives reopening and resets when adding a stock', async () => {
  const first = boot({ saved: savedPortfolio() });
  await settle();
  first.app.setStockFilter('hk01810');
  assert.equal(JSON.parse(first.stored.get(storageKey)).stockFilter, 'hk01810');
  const second = boot({ saved: JSON.parse(first.stored.get(storageKey)) });
  await settle();
  assert.equal(second.app.state.stockFilter, 'hk01810');
  assert.equal([...second.elements.get('cards').innerHTML.matchAll(/<article class="card/g)].length, 1);
  const added = second.app.addStock({ name: '贵州茅台', symbol: 'sh600519' });
  assert.equal(second.app.state.stockFilter, '');
  assert.match(second.elements.get('cards').innerHTML, new RegExp(`data-id="${added.id}"`));
});

test('旧版正数买入幅度升级后变成带符号的涨跌，买入价不变', async () => {
  const session = boot({ saved: { schemaVersion: 5, stocks: [
    { id: 'old-fan', symbol: 'usAAPL', name: 'Apple', base: '10', buy: '9.80', buyPct: '2', sell: '0', sellPct: '0', mode: 'fan', qty: '1000' }
  ] } });
  await settle();
  const stock = session.app.state.stocks[0];
  assert.equal(stock.buyPct, '-2.00');
  assert.equal(stock.buy, '9.80');
  assert.ok(Math.abs(stock.buyRatio + 0.02) < 1e-9);
  assert.equal(session.app.computeStock(stock).net, 190);
});

test('百分比数值按符号着色：正数红、负数绿、零或空为中性', async () => {
  const session = boot({ saved: { schemaVersion: 6, stocks: [
    { id: 'zheng', symbol: 'usAAPL', name: 'Apple', base: '10', sell: '10.20', qty: '1000' },
    { id: 'fan', symbol: 'usAAPL', name: 'Apple F', base: '10', buy: '9.80', buyPct: '-2.00', mode: 'fan', qty: '1000' }
  ] } });
  await settle();
  const zheng = session.app.state.stocks[0];
  session.app.applyChange(zheng, 'sellPct', '2');
  session.app.render();
  const cards = session.elements.get('cards').innerHTML;
  assert.match(cards, /data-field="sellPct" class="is-up"[^>]*value="2"/);
  assert.match(cards, /data-field="buyPct" class="is-flat"[^>]*value="0"/);
  assert.match(cards, /data-field="buyPct" class="is-down"[^>]*value="-2.00"/);
  assert.match(cards, /data-field="sellPct" class="is-flat"[^>]*value="0"/);

  session.app.setViewMode('list');
  const list = session.elements.get('cards').innerHTML;
  assert.match(list, /class="table-input is-up" data-field="sellPct"/);
  assert.match(list, /class="table-input is-down" data-field="buyPct"/);
  assert.match(list, /class="table-input is-flat" data-field="sellPct"/);

  // 反T 下负涨幅反算价格：基准价 10、-2% 得到 9.80；再按价格反算回 -5.00
  const fan = session.app.state.stocks[1];
  session.app.applyChange(fan, 'buyPct', '-2');
  assert.equal(fan.buy, '9.80');
  session.app.applyChange(fan, 'buy', '9.50');
  assert.equal(fan.buyPct, '-5.00');
});

test('手动最新价覆盖行情显示，只更新当前可见记录，留空可清除', async () => {
  const { app } = boot({ saved: savedPortfolio() });
  await settle(); await settle();
  const [xiaomi, li] = app.state.stocks;
  // 默认“全部 + 所有股票”，两条记录一起更新。
  const applied = app.applyManualPrice('28.60');
  assert.equal(applied.ok, true);
  assert.equal(applied.count, 2);
  const view = app.quoteView(xiaomi);
  assert.equal(view.price, 28.6);
  assert.equal(view.manual, true);
  // 当日涨跌改用手动价对上一个收盘价推算：28.60 vs 28.00。
  assert.equal(view.changePct, 2.14);
  assert.equal(app.latestPrice(li), 28.6);
  // 只在可见范围内生效：筛到另一只股票后单独设置。
  app.setStockFilter('hk02015');
  assert.equal(app.applyManualPrice('43.50').count, 1);
  assert.equal(app.quoteView(li).price, 43.5);
  assert.equal(app.quoteView(xiaomi).price, 28.6);
  // 留空提交即清除当前可见记录的手动价，恢复行情报价。
  const cleared = app.applyManualPrice('  ');
  assert.equal(cleared.cleared, true);
  assert.equal(app.quoteView(li).manual, false);
  assert.equal(app.quoteView(li).price, 43.04);
  assert.equal(app.quoteView(xiaomi).manual, true);
  // 非法输入不写入。
  for (const bad of ['', '0', '-1', 'abc']) {
    if (bad) assert.equal(app.applyManualPrice(bad).ok, false);
  }
});

test('手动最新价随记录保存并能在重开后恢复', async () => {
  const { app, stored } = boot({ saved: savedPortfolio() });
  await settle(); await settle();
  assert.equal(app.applyManualPrice('41.20').ok, true);
  const saved = JSON.parse(stored.get(storageKey));
  assert.equal(saved.stocks[0].manualPrice, 41.2);
  const reopened = boot({ saved });
  await settle(); await settle();
  const stock = reopened.app.state.stocks[0];
  assert.equal(reopened.app.quoteView(stock).manual, true);
  assert.equal(reopened.app.quoteView(stock).price, 41.2);
});

test('分时接口首个域名不可用时自动换用备用域名', async () => {
  let calls = 0, failAt = -1;
  const hosts = [];
  const { market } = boot({
    saved: savedPortfolio(),
    intradayImpl: async (url) => {
      const host = new URL(url).host;
      hosts.push(host);
      calls++;
      // 模拟第一个域名返回 WAF 的 501 HTML：浏览器侧表现为 fetch 直接失败。
      if (calls === failAt) throw new TypeError('Failed to fetch');
      const symbol = new URL(url).searchParams.get('code');
      return response(JSON.stringify({ code: 0, data: { [symbol]: { data: { date: '20261102', data: ['0930 10.00 100', '0931 10.10 200'] } } } }));
    }
  });
  await settle(); await settle();
  hosts.length = 0;
  failAt = calls + 1;
  const series = await market.fetchIntraday({ symbol: 'hk01810', market: 'HK' });
  assert.equal(series.points.length, 2);
  assert.deepEqual(hosts, ['ifzq.gtimg.cn', 'web.ifzq.gtimg.cn']);
});
