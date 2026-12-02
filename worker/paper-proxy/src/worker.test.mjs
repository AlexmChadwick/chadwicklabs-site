import { strict as assert } from "node:assert";
import { handleGet, handleScheduled } from "./index.mjs";
import { SNAP_KV_KEY, FILLS_KV_KEY, buildSnapshot, publicErrorCode } from "./paper.mjs";

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

function memoryKv(init = {}) {
  const map = new Map(Object.entries(init));
  return {
    map,
    async get(key, opts) {
      const v = map.get(key);
      if (v == null) return null;
      if (opts && opts.type === "json") return JSON.parse(v);
      return v;
    },
    async put(key, value) {
      map.set(key, value);
    },
  };
}

function memoryCache() {
  const map = new Map();
  return {
    async match(req) {
      return map.get(new URL(req.url).pathname) || undefined;
    },
    async put(req, res) {
      map.set(new URL(req.url).pathname, res);
    },
  };
}

const history = {
  base_value: 100000,
  timestamp: [1791849600, 1791936000],
  equity: [100000, 101000],
};
const account = { equity: 114000 };

function alpacaFetch(overrides = {}) {
  return async (url, init) => {
    if (overrides.inspect) overrides.inspect(url, init);
    if (overrides.redirect) {
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });
    }
    if (overrides.badHistory) {
      if (String(url).includes("/portfolio/history")) return jsonRes({ oops: true });
    }
    if (overrides.nullEquity) {
      if (String(url).includes("/v2/account") && !String(url).includes("activities") && !String(url).includes("portfolio")) {
        return jsonRes({ equity: null });
      }
    }
    if (String(url).includes("/v2/account/activities/FILL")) {
      if (overrides.badFills) return jsonRes({ error: "nope" });
      return jsonRes([]);
    }
    if (String(url).includes("/portfolio/history")) return jsonRes(history);
    return jsonRes(account);
  };
}

const ctx = { waitUntil() {} };

{
  const kv = memoryKv();
  const env = { PAPER_KV: kv, ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s", PAPER_RATE: { async limit() { return { success: true }; } } };
  const res = await handleScheduled(env, new Date("2026-12-01T15:00:00-05:00"), alpacaFetch({ redirect: true }));
  assert.equal(res.wrote, false);
  assert.equal(res.reason, "upstream_redirect");
  assert.equal(kv.map.has(SNAP_KV_KEY), false);
}

{
  const previous = JSON.stringify({
    version: 1,
    asOf: "2026-11-20T20:00:00Z",
    startDate: "2026-10-13",
    startEquity: 100000,
    equity: 114000,
    curve: [[1791849600, 100000], [1791936000, 101000], [1792000000, 114000]],
    stats: { totalReturnPct: 14, maxDrawdownPct: 1, winRatePct: 50, closedTrades: 2, wins: 1, losses: 1, evens: 0, tradeCount: 0, fillCount: 0 },
    trades: [],
  });
  const kv = memoryKv({ [SNAP_KV_KEY]: previous });
  const env = { PAPER_KV: kv, ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s" };
  const before = kv.map.get(SNAP_KV_KEY);
  const res = await handleScheduled(env, new Date("2026-12-01T15:00:00-05:00"), alpacaFetch({ nullEquity: true }));
  assert.equal(res.wrote, false);
  assert.equal(res.reason, "invalid_equity");
  assert.equal(kv.map.get(SNAP_KV_KEY), before);
}

{
  const previous = JSON.stringify({
    version: 1,
    asOf: "2026-11-20T20:00:00Z",
    startDate: "2026-10-13",
    startEquity: 100000,
    equity: 114000,
    curve: [[1791849600, 100000], [1791936000, 101000], [1792000000, 114000]],
    stats: { totalReturnPct: 14, maxDrawdownPct: 1, winRatePct: 50, closedTrades: 0, wins: 0, losses: 0, evens: 0, tradeCount: 0, fillCount: 0 },
    trades: [],
  });
  const kv = memoryKv({ [SNAP_KV_KEY]: previous });
  const env = { PAPER_KV: kv, ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s" };
  const before = kv.map.get(SNAP_KV_KEY);
  const res = await handleScheduled(env, new Date("2026-12-01T15:00:00-05:00"), alpacaFetch({ badFills: true }));
  assert.equal(res.wrote, false);
  assert.equal(res.reason, "upstream_bad_fills");
  assert.equal(kv.map.get(SNAP_KV_KEY), before);
}

{
  const kv = memoryKv();
  const env = {
    PAPER_KV: kv,
    ALPACA_API_KEY: "k",
    ALPACA_SECRET_KEY: "s",
    PAPER_RATE: { async limit() { return { success: true }; } },
  };
  const res = await handleScheduled(env, new Date("2026-12-01T15:00:00-05:00"), alpacaFetch());
  assert.equal(res.wrote, true);
  assert.ok(kv.map.get(SNAP_KV_KEY));
  assert.ok(kv.map.get(FILLS_KV_KEY));

  const cache = memoryCache();
  const miss = await handleGet(new Request("https://example.com/paper.json?x=1"), env, ctx, cache);
  assert.equal(miss.status, 200);
  assert.equal(miss.headers.get("X-Cache"), "MISS");
  const hit = await handleGet(new Request("https://example.com/paper.json?y=2"), env, ctx, cache);
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("X-Cache"), "HIT");
}

{
  const env = {
    PAPER_KV: { async get() { throw new Error("kv exploded with internals"); } },
    PAPER_RATE: { async limit() { return { success: true }; } },
  };
  const res = await handleGet(new Request("https://example.com/paper.json"), env, ctx, memoryCache());
  assert.equal(res.status, 503);
  assert.equal(await res.text(), '{"error":"snapshot_unavailable"}');
  assert.equal(res.headers.get("Cache-Control"), "no-store");
}

{
  const env = {
    PAPER_KV: memoryKv(),
    PAPER_RATE: { async limit() { return { success: false }; } },
  };
  const res = await handleGet(new Request("https://example.com/paper.json"), env, ctx, memoryCache());
  assert.equal(res.status, 429);
}


{
  const hist = (ts, eq) => ({ base_value: 100000, timestamp: ts, equity: eq });
  const account = { equity: 114000 };
  const now = new Date("2026-12-01T20:00:00Z");
  assert.throws(
    () => buildSnapshot({ account, history: hist([1792022400, 1791849600, 1791936000, 1792108800], [100000, 97687, 99648, 101049]) }, now),
    /invalid_history/
  );
  assert.throws(
    () => buildSnapshot({ account, history: hist([1791849600, 1791936000, 1792022400], [100000, 97687]) }, now),
    /invalid_history/
  );
  assert.throws(
    () => buildSnapshot({ account, history: hist([1791849600, 1791936000], [100000, 97687, 99648]) }, now),
    /invalid_history/
  );
  // Equal consecutive stamps are not strictly increasing.
  assert.throws(
    () => buildSnapshot({ account, history: hist([1791849600, 1791849600], [100000, 101000]) }, now),
    /invalid_history/
  );
}

{
  const previous = JSON.stringify({
    version: 1,
    asOf: "2026-11-20T20:00:00Z",
    startDate: "2026-10-13",
    startEquity: 100000,
    equity: 114000,
    curve: [[1791849600, 100000], [1791936000, 101000], [1792000000, 114000]],
    stats: { totalReturnPct: 14, maxDrawdownPct: 1, winRatePct: 50, closedTrades: 0, wins: 0, losses: 0, evens: 0, tradeCount: 0, fillCount: 0 },
    trades: [],
  });
  const kv = memoryKv({ [SNAP_KV_KEY]: previous, [FILLS_KV_KEY]: JSON.stringify({ fills: [], cursor: null, complete: true }) });
  const env = { PAPER_KV: kv, ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s" };
  const before = kv.map.get(SNAP_KV_KEY);
  const beforeFills = kv.map.get(FILLS_KV_KEY);
  const fetchImpl = alpacaFetch({ badHistory: true });
  // Override history with unsorted timestamps so collectAll reaches buildSnapshot.
  const unsorted = async (url, init) => {
    if (String(url).includes("/portfolio/history")) {
      return jsonRes({
        base_value: 100000,
        timestamp: [1792022400, 1791849600, 1791936000, 1792108800],
        equity: [99648, 100000, 97687, 101049],
      });
    }
    return fetchImpl(url, init);
  };
  const res = await handleScheduled(env, new Date("2026-12-01T15:00:00-05:00"), unsorted);
  assert.equal(res.wrote, false);
  assert.equal(res.reason, "invalid_history");
  assert.equal(kv.map.get(SNAP_KV_KEY), before);
  assert.equal(kv.map.get(FILLS_KV_KEY), beforeFills);
}

{
  const previous = JSON.stringify({
    version: 1,
    asOf: "2026-11-20T20:00:00Z",
    startDate: "2026-10-13",
    startEquity: 100000,
    equity: 114000,
    curve: [[1791849600, 100000], [1791936000, 101000], [1792000000, 114000]],
    stats: { totalReturnPct: 14, maxDrawdownPct: 1, winRatePct: 50, closedTrades: 0, wins: 0, losses: 0, evens: 0, tradeCount: 0, fillCount: 0 },
    trades: [],
  });
  const fills = JSON.stringify({ fills: Array.from({ length: 4000 }, (_, i) => ({
    id: "id" + i,
    order_id: "o" + i,
    transaction_time: "2026-10-14T14:00:00Z",
    symbol: "AAA",
    side: "buy",
    qty: 1,
    price: 10,
  })), cursor: "id3999", complete: true });
  const kv = {
    map: new Map([[SNAP_KV_KEY, previous], [FILLS_KV_KEY, fills]]),
    async get(key, opts) {
      if (key === FILLS_KV_KEY) throw new Error("kv internals must not leak");
      const v = this.map.get(key);
      if (v == null) return null;
      if (opts && opts.type === "json") return JSON.parse(v);
      return v;
    },
    async put(key, value) { this.map.set(key, value); },
  };
  const env = { PAPER_KV: kv, ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s" };
  const res = await handleScheduled(env, new Date("2026-12-01T15:00:00-05:00"), alpacaFetch());
  assert.equal(res.wrote, false);
  assert.equal(res.reason, "kv_read_failed");
  assert.equal(publicErrorCode(new Error("kv_read_failed")), "kv_read_failed");
  assert.equal(kv.map.get(SNAP_KV_KEY), previous);
  assert.equal(kv.map.get(FILLS_KV_KEY), fills);
}

console.log("worker tests ok");
