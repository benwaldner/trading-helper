const assert = require("node:assert/strict");
const test = require("node:test");
const esbuild = require("esbuild");
const path = require("node:path");

// Bundle the production classes together, without loading the Apps Script entrypoint.
const bundle = esbuild.buildSync({
  stdin: {
    contents: `
      export * from "./src/gas/Binance";
      export * from "./src/gas/TradeManager";
      export * from "./src/gas/dao/Trades";
      export * from "./src/gas/Common";
      export * from "./src/gas/Store";
      export * from "./src/gas/Statistics";
      export * from "./src/lib";
    `,
    resolveDir: path.resolve(__dirname, ".."),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const mod = { exports: {} };
new Function("module", "require", bundle.outputFiles[0].text)(mod, require);
const {
  Binance,
  TradeManager,
  TradesDao,
  CachedStore,
  ScriptStore,
  Statistics,
  Log,
  TradeMemo,
  TradeResult,
  TradeState,
  ExchangeSymbol,
  StoreNoOp,
  StoreDeleteProp,
} = mod.exports;

const symbol = new ExchangeSymbol("BTC", "USDT");
const fill = {
  qty: "2",
  price: "10",
  commission: "0.01",
  commissionAsset: "BNB",
};
const order = {
  symbol: "BTCUSDT",
  type: "MARKET",
  side: "BUY",
  clientOrderId: "test-id",
  status: "FILLED",
  origQty: "2",
  executedQty: "2",
  cummulativeQuoteQty: "20",
  fills: [fill],
};

function fixture(response) {
  const data = {};
  const store = {
    get: (k) => structuredClone(data[k]),
    update(k, fn) {
      const next = fn(this.get(k));
      if (next === StoreDeleteProp) delete data[k];
      else if (next !== StoreNoOp) data[k] = structuredClone(next);
    },
  };
  const props = new Map();
  const propertyStore = {
    getProperty: (k) => props.get(k) ?? null,
    setProperty: (k, v) => props.set(k, v),
    deleteProperty: (k) => props.delete(k),
  };
  global.PropertiesService = { getScriptProperties: () => propertyStore };
  let locked = false;
  global.LockService = {
    getScriptLock: () => ({
      hasLock: () => locked,
      waitLock() {
        locked = true;
      },
      releaseLock() {
        locked = false;
      },
    }),
  };
  global.TradingHelperLibrary = {
    getBinanceURL: () => "https://offline.invalid/",
    getBinanceSymbolInfo: () => ({
      filters: [{ filterType: "LOT_SIZE", stepSize: "0.001" }],
    }),
  };
  global.Utilities = {
    getUuid: () => "test-id",
    sleep() {},
    computeHmacSha256Signature: () => [0],
  };
  const requests = [];
  global.UrlFetchApp = {
    fetch(url, opts) {
      assert.equal(opts.method, "post");
      assert.ok(locked);
      assert.ok(props.has("PendingMarketOrder"));
      requests.push(url);
      if (response instanceof Error) throw response;
      return {
        getResponseCode: () => 200,
        getContentText: () =>
          typeof response === "string"
            ? response
            : JSON.stringify(
                typeof response === "function"
                  ? response(requests.length)
                  : response,
              ),
      };
    },
  };
  const alerts = [];
  Log.alert = (msg) => alerts.push(msg);
  Log.error = (e) => {
    throw e;
  };
  const cfg = {
    StableCoin: "USDT",
    StableBalance: 100,
    FeesBudget: 0,
    BudgetSplitMin: 2,
  };
  const config = {
    getAPIKeys: () => ({ key: "dummy", secret: "dummy" }),
    isDryRun: () => false,
    update(fn) {
      fn(cfg);
      return cfg;
    },
    updateWithRetry(fn) {
      return this.update(fn);
    },
  };
  const exchange = new Binance(config);
  const fetch = exchange.fetch.bind(exchange);
  exchange.fetch = (resource, opts) =>
    opts.method === "post"
      ? fetch(resource, opts)
      : { balances: [{ asset: "USDT", free: "100" }] };
  const dao = new TradesDao(store);
  const manager = new TradeManager(
    {
      get: () => ({
        BTC: { currentPrice: 10, precision: 3 },
        ETH: { currentPrice: 10, precision: 3 },
      }),
    },
    dao,
    {},
    config,
    exchange,
    { addProfit() {} },
    {},
    {},
  );
  return {
    cfg,
    config,
    exchange,
    manager,
    dao,
    store,
    requests,
    props,
    alerts,
    propertyStore,
    locked: () => locked,
  };
}

for (const [label, change] of Object.entries({
  empty: { fills: [] },
  nonArray: { fills: {}, cummulativeQuoteQty: "invalid" },
  nullFill: { fills: [null] },
  noStatus: { status: undefined },
  partial: { status: "PARTIALLY_FILLED" },
  zero: { executedQty: "0" },
  short: { executedQty: "1" },
  wrongSide: { side: "SELL" },
  wrongSymbol: { symbol: "ETHUSDT" },
  wrongId: { clientOrderId: "different" },
  overBudget: { cummulativeQuoteQty: "21" },
  whitespace: { executedQty: " 2" },
  negative: { cummulativeQuoteQty: "-1" },
  blank: { cummulativeQuoteQty: "" },
  boolean: { executedQty: true },
  array: { origQty: ["2"] },
  nonfinite: { executedQty: "Infinity" },
  nan: { origQty: "NaN" },
  missing: { executedQty: undefined },
  fillQty: { fills: [{ ...fill, qty: "1" }] },
  fillPrice: { fills: [{ ...fill, price: "11" }] },
  feeType: { fills: [{ ...fill, commission: false }] },
  feeNegative: { fills: [{ ...fill, commission: "-1" }] },
  feeAsset: { fills: [{ ...fill, commissionAsset: "UNKNOWN" }] },
  baseConsumed: {
    fills: [{ ...fill, commissionAsset: "BTC", commission: "2" }],
  },
  aggregateOverflow: {
    fills: Array(2).fill({
      ...fill,
      qty: "1",
      commission: "1" + "0".repeat(308),
    }),
  },
})) {
  test("invalid receipt: " + label, () => {
    const f = fixture({ ...order, ...change });
    f.manager.buy("BTC", 20);
    assert.equal(f.dao.get("BTC"), undefined);
    assert.equal(f.cfg.StableBalance, 100);
    assert.equal(f.exchange.getBalance("USDT"), 100);
    assert.equal(f.requests.length, 1);
    assert.equal(f.locked(), false);
    assert.ok(f.props.has("PendingMarketOrder"));
    // A later invocation cannot implicitly place a second order.
    assert.throws(
      () => new Binance(f.config).marketTrade(symbol, "BUY", 20),
      /PendingMarketOrder/,
    );
    assert.equal(f.requests.length, 1);
  });
}

for (const response of ["unparseable", new Error("transport timeout"), null]) {
  test("uncertain POST is never retried: " + response, () => {
    const f = fixture(response);
    assert.equal(f.exchange.marketBuy(symbol, 20).fromExchange, false);
    assert.equal(f.requests.length, 1);
    assert.ok(f.props.has("PendingMarketOrder"));
  });
}

test("marker must be stored before a POST", () => {
  const f = fixture(order);
  f.propertyStore.setProperty = () => {};
  assert.equal(f.exchange.marketBuy(symbol, 20).fromExchange, false);
  assert.equal(f.requests.length, 0);
});

test("buy accounts for base, quote and BNB fees once", () => {
  const f = fixture({
    ...order,
    fills: ["BTC", "USDT", "BNB"].map((asset, i) => ({
      ...fill,
      commissionAsset: asset,
      qty: i === 0 ? "1" : "0.5",
    })),
  });
  f.manager.buy("BTC", 20);
  const tm = f.dao.get("BTC");
  assert.ok(tm.stateIs(TradeState.BOUGHT));
  assert.equal(tm.tradeResult.quantity, 1.99);
  assert.equal(tm.tradeResult.paid, 20.01);
  assert.equal(tm.tradeResult.commission, 0.01);
  assert.equal(f.cfg.StableBalance, 79.99);
  assert.equal(f.exchange.getBalance("USDT"), 79.99);
  assert.equal(f.props.size, 0);
  assert.match(f.requests[0], /newOrderRespType=FULL&newClientOrderId=test-id/);
});

test("rejected partial sell leaves original position and balance intact", () => {
  const f = fixture({ ...order, side: "SELL", status: "PARTIALLY_FILLED" });
  const entry = TradeMemo.newManual(symbol, 4, 36);
  f.dao.update("BTC", null, () => entry);
  f.manager.sell("BTC", 0.5);
  const tm = f.dao.get("BTC");
  assert.ok(tm.stateIs(TradeState.BOUGHT));
  assert.equal(tm.tradeResult.quantity, 4);
  assert.equal(tm.tradeResult.paid, 36);
  assert.equal(f.cfg.StableBalance, 100);
  assert.ok(f.alerts.some((x) => x.includes("partial")));
  assert.equal(f.requests.length, 1);
});

test("quote fee reduces sell proceeds; chunk leaves the unsold position", () => {
  const f = fixture({
    ...order,
    side: "SELL",
    fills: [{ ...fill, commissionAsset: "USDT" }],
  });
  const entry = TradeMemo.newManual(symbol, 4, 36);
  f.dao.update("BTC", null, () => entry);
  f.manager.sell("BTC", 0.5);
  const tm = f.dao.get("BTC");
  assert.equal(tm.tradeResult.quantity, 2);
  assert.equal(tm.tradeResult.paid, 18);
  assert.ok(tm.stateIs(TradeState.BOUGHT));
  assert.equal(f.cfg.StableBalance, 119.99);
  assert.equal(f.props.size, 0);
});

test("failure logs the reason, not the result object", () => {
  const f = fixture(order);
  f.dao.update("BTC", null, () => TradeMemo.newManual(symbol, 2, 18));
  f.exchange.marketSell = () => new TradeResult(symbol, "market closed");
  f.manager.sell("BTC");
  assert.ok(f.alerts.some((s) => s.endsWith("BTCUSDT: market closed")));
  assert.equal(f.dao.get("BTC").tradeResult.quantity, 2);
});

test("SOLD and chunk metadata survive without mutating the source", () => {
  const entry = Object.assign(new TradeResult(symbol, "receipt"), {
    fromExchange: true,
    dryRun: true,
    quantity: 4,
    paid: 36,
    commission: 0.1,
    gained: 40,
    soldPrice: 10,
  });
  const original = JSON.stringify(entry);
  const chunk = entry.getChunk(0.5);
  assert.equal(chunk.commission, 0.05);
  const tm = new TradeMemo(entry);
  tm.setState(TradeState.SOLD);
  assert.equal(tm.tradeResult.soldQty, 4);
  assert.equal(tm.tradeResult.quantity, 0);
  assert.equal(tm.tradeResult.commission, 0.1);
  for (const result of [chunk, tm.tradeResult]) {
    assert.equal(result.msg, "receipt");
    assert.equal(result.fromExchange, true);
    assert.equal(result.dryRun, true);
  }
  assert.equal(JSON.stringify(entry), original);
});

test("full sell request preserves lot-size dust and its cost basis", () => {
  const f = fixture({ ...order, side: "SELL" });
  f.dao.update("BTC", null, () => TradeMemo.newManual(symbol, 2.0005, 20.005));
  f.manager.sell("BTC");
  const tm = f.dao.get("BTC");
  assert.ok(tm.stateIs(TradeState.BOUGHT));
  assert.ok(Math.abs(tm.tradeResult.quantity - 0.0005) < 1e-12);
  assert.ok(Math.abs(tm.tradeResult.paid - 0.005) < 1e-12);
  assert.equal(f.cfg.StableBalance, 120);
});

test("rejected buy keeps a previously sold memo", () => {
  const f = fixture({ ...order, executedQty: "0" });
  const old = TradeMemo.newManual(symbol, 2, 18);
  old.tradeResult.soldPrice = 10;
  old.setState(TradeState.SOLD);
  f.dao.update("BTC", null, () => old);
  f.manager.buy("BTC", 20);
  assert.ok(f.dao.get("BTC").stateIs(TradeState.SOLD));
  assert.equal(f.dao.get("BTC").tradeResult.soldQty, 2);
  assert.equal(f.cfg.StableBalance, 100);
});

test("an existing store lock belongs to the caller", () => {
  const f = fixture(order);
  const lock = LockService.getScriptLock();
  lock.waitLock();
  assert.ok(f.exchange.marketBuy(symbol, 20).fromExchange);
  assert.ok(lock.hasLock());
  lock.releaseLock();
});

test("receipt for less than the submitted sell quantity cannot clear a position", () => {
  const f = fixture({ ...order, side: "SELL" });
  f.dao.update("BTC", null, () => TradeMemo.newManual(symbol, 4, 36));
  f.manager.sell("BTC");
  assert.equal(f.dao.get("BTC").tradeResult.quantity, 4);
  assert.equal(f.cfg.StableBalance, 100);
  assert.equal(f.requests.length, 1);
  assert.ok(f.props.has("PendingMarketOrder"));
});

test("a commission in the purchased BNB asset is not counted twice", () => {
  const f = fixture({ ...order, symbol: "BNBUSDT" });
  const r = f.exchange.marketBuy(new ExchangeSymbol("BNB", "USDT"), 20);
  assert.equal(r.quantity, 1.99);
  assert.equal(r.commission, 0);
  assert.equal(r.paid, 20);
});

test("a NaN chunk size cannot trigger an order", () => {
  const f = fixture(order);
  f.dao.update("BTC", null, () => TradeMemo.newManual(symbol, 2, 18));
  f.manager.sell("BTC", NaN);
  assert.equal(f.requests.length, 0);
  assert.equal(f.dao.get("BTC").tradeResult.quantity, 2);
});

test("failed position persistence after FILLED blocks repeat orders", () => {
  const f = fixture({ ...order, side: "SELL" });
  f.dao.update("BTC", null, () => TradeMemo.newManual(symbol, 2, 18));
  f.store.update = (key, fn) => {
    fn(f.store.get(key));
    throw new Error("storage full");
  };
  assert.throws(() => f.manager.sell("BTC"), /PendingMarketOrder/);
  assert.equal(f.dao.get("BTC").tradeResult.quantity, 2);
  assert.equal(f.cfg.StableBalance, 100);
  assert.ok(f.props.has("PendingMarketOrder"));
  f.manager.sell("BTC");
  assert.equal(f.requests.length, 1);
});

test("balance persistence failure leaves the order pending", () => {
  const f = fixture(order);
  f.config.updateWithRetry = () => {
    throw new Error("config unavailable");
  };
  assert.throws(() => f.manager.buy("BTC", 20), /config unavailable/);
  assert.ok(f.props.has("PendingMarketOrder"));
  assert.equal(f.exchange.marketBuy(symbol, 20).fromExchange, false);
  assert.equal(f.requests.length, 1);
});

test("only an exact processed order can acknowledge its marker", () => {
  const f = fixture(order);
  const result = f.exchange.marketBuy(symbol, 20);
  assert.ok(result.fromExchange);
  assert.throws(
    () => f.exchange.confirmMarketOrder(new TradeResult(symbol)),
    /does not match/,
  );
  f.props.set("PendingMarketOrder", "other");
  assert.throws(() => f.exchange.confirmMarketOrder(result), /does not match/);
  assert.equal(f.props.get("PendingMarketOrder"), "other");
});

test("nested Statistics writes do not release the enclosing Trades lock", () => {
  const f = fixture(order);
  const store = new ScriptStore();
  const stats = new Statistics(store);
  store.update("Trades", () => {
    assert.ok(f.locked());
    stats.addProfit(3);
    assert.ok(f.locked());
    return { BTC: { quantity: 2 } };
  });
  assert.equal(f.locked(), false);
  assert.equal(stats.totalProfit, 3);
  assert.equal(store.get("Trades").BTC.quantity, 2);
});

test("cache windows cannot suppress durable position and balance writes", () => {
  fixture(order);
  const backing = new ScriptStore();
  const cache = new Map();
  const store = new CachedStore(backing, {
    get: (k) => cache.get(k),
    put: (k, v) => cache.set(k, v),
    remove: (k) => cache.delete(k),
  });
  for (const key of ["Trades", "Config"]) {
    cache.set(key + "_synced", "true");
    for (const n of [1, 2]) {
      store.update(key, () => ({ n }));
      assert.equal(backing.get(key).n, n);
    }
  }
});

test("quote fees cannot exceed the trade value", () => {
  const f = fixture({
    ...order,
    fills: [{ ...fill, commissionAsset: "USDT", commission: "200" }],
  });
  f.manager.buy("BTC", 20);
  assert.equal(f.dao.get("BTC"), undefined);
  assert.equal(f.cfg.StableBalance, 100);
  assert.ok(f.props.has("PendingMarketOrder"));
});

test("fees cannot overdraw an otherwise fully funded purchase", () => {
  const f = fixture({
    ...order,
    fills: [{ ...fill, commissionAsset: "USDT" }],
  });
  f.exchange.fetch = ((fetch) => (resource, opts) =>
    opts.method === "post"
      ? fetch(resource, opts)
      : { balances: [{ asset: "USDT", free: "20" }] })(f.exchange.fetch);
  f.manager.buy("BTC", 20);
  assert.equal(f.dao.get("BTC"), undefined);
  assert.equal(f.exchange.getBalance("USDT"), 20);
  assert.ok(f.props.has("PendingMarketOrder"));
});

function swapFixture(second) {
  const f = fixture((n) => (n === 1 ? { ...order, side: "SELL" } : second));
  f.dao.update("BTC", null, () => TradeMemo.newManual(symbol, 2, 18));
  return f;
}

test("swap preserves sale proceeds if the second leg is uncertain", () => {
  const f = swapFixture({
    ...order,
    symbol: "ETHUSDT",
    status: "PARTIALLY_FILLED",
  });
  assert.throws(() => f.manager.swap("BTC", "ETH"), /Failed to swap/);
  assert.equal(f.cfg.StableBalance, 120);
  assert.equal(f.dao.get("BTC"), undefined);
  assert.equal(f.dao.get("ETH"), undefined);
  assert.equal(f.requests.length, 2);
  assert.ok(f.props.has("PendingMarketOrder"));
});

test("swap persists unspent quote currency without a fee order between legs", () => {
  const f = swapFixture({
    ...order,
    symbol: "ETHUSDT",
    cummulativeQuoteQty: "19.99",
    fills: [{ ...fill, price: "9.995" }],
  });
  f.cfg.AutoReplenishFees = true;
  const balances = [];
  f.config.updateWithRetry = (fn) => {
    f.config.update(fn);
    balances.push(f.cfg.StableBalance);
    return f.cfg;
  };
  f.manager.swap("BTC", "ETH");
  assert.deepEqual(balances, [120, 100.01]);
  assert.equal(f.dao.get("ETH").tradeResult.quantity, 2);
  assert.equal(f.requests.length, 2);
  assert.equal(f.props.size, 0);
});

test("a failed sale balance write stops the swap before its second leg", () => {
  const f = swapFixture({ ...order, symbol: "ETHUSDT" });
  f.config.updateWithRetry = () => {
    throw new Error("storage full");
  };
  assert.throws(() => f.manager.swap("BTC", "ETH"), /storage full/);
  assert.equal(f.requests.length, 1);
  assert.ok(f.props.has("PendingMarketOrder"));
  assert.equal(f.dao.get("ETH"), undefined);
});
