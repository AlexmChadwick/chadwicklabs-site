import { strict as assert } from "node:assert";
import {
  classifySide,
  buildSnapshot,
  winRate,
  shouldRefresh,
  optionExpired,
} from "./paper.mjs";

function fill(o) {
  return {
    id: o.id || o.order + o.t,
    order_id: o.order,
    transaction_time: o.t,
    side: o.side,
    symbol: o.s,
    qty: o.q,
    price: o.p,
  };
}
function account(equity) { return { equity }; }
function history(base = 100000, points = [[1791849600, 100000]]) {
  return { base_value: base, timestamp: points.map((p) => p[0]), equity: points.map((p) => p[1]) };
}

// Side mapping
assert.deepEqual(classifySide("buy"), { raw: "buy", display: "buy" });
assert.deepEqual(classifySide("sell"), { raw: "sell", display: "sell" });
assert.deepEqual(classifySide("sell_short"), { raw: "sell_short", display: "sell" });
assert.equal(classifySide("buy_to_cover").display, null);
assert.equal(classifySide("other").display, null);
assert.equal(classifySide(undefined).display, null);

// Long round trip: buy 10 @ 10, sell 10 @ 12 -> one win
{
  const fills = [
    { order: "a", t: "2026-10-13T14:00:00.8Z", raw: "buy", display: "buy", ts: Date.parse("2026-10-13T14:00:00.8Z"), idx: 0, symbol: "AAA", qty: 10, price: 10 },
    { order: "b", t: "2026-10-13T15:00:00.832Z", raw: "sell", display: "sell", ts: Date.parse("2026-10-13T15:00:00.832Z"), idx: 1, symbol: "AAA", qty: 10, price: 12 },
  ];
  const w = winRate(fills);
  assert.equal(w.wins, 1);
  assert.equal(w.losses, 0);
  assert.equal(w.evens, 0);
  assert.equal(w.rate, 100);
}

// Short open and cover: sell_short 10 @ 10, buy 10 @ 8 -> win; must not become two buys
{
  const snap = buildSnapshot({
    account: account(101000),
    history: history(),
    fills: [
      fill({ order: "s", t: "2026-10-13T14:00:00Z", side: "sell_short", s: "BBB", q: 10, p: 10 }),
      fill({ order: "c", t: "2026-10-13T15:00:00Z", side: "buy", s: "BBB", q: 10, p: 8 }),
    ],
  }, new Date("2026-10-14T20:00:00Z"));
  assert.equal(snap.trades.length, 2);
  assert.equal(snap.trades[1].d, "sell"); // older sell_short, listed after newest in display sort... newest first
  const short = snap.trades.find((t) => t.t.startsWith("2026-10-13T14"));
  const cover = snap.trades.find((t) => t.t.startsWith("2026-10-13T15"));
  assert.equal(short.d, "sell");
  assert.equal(cover.d, "buy");
  assert.equal(snap.stats.wins, 1);
  assert.equal(snap.stats.losses, 0);
  assert.equal(snap.stats.winRatePct, 100);
}

// Unknown side nulls the win rate and is not stored as buy
{
  const snap = buildSnapshot({
    account: account(100000),
    history: history(),
    fills: [
      fill({ order: "a", t: "2026-10-13T14:00:00Z", side: "buy", s: "CCC", q: 10, p: 10 }),
      fill({ order: "b", t: "2026-10-13T15:00:00Z", side: "weird", s: "CCC", q: 10, p: 12 }),
    ],
  });
  assert.equal(snap.stats.winRatePct, null);
  assert.equal(snap.stats.winRateSkip, "unknown_side");
  assert.equal(snap.trades.find((t) => t.d === "unknown").d, "unknown");
}

// Break-even counted separately, not as a loss
{
  const fills = [
    { order: "a", t: "2026-10-13T14:00:00Z", raw: "buy", display: "buy", ts: 1, idx: 0, symbol: "DDD", qty: 10, price: 10 },
    { order: "b", t: "2026-10-13T15:00:00Z", raw: "sell", display: "sell", ts: 2, idx: 1, symbol: "DDD", qty: 10, price: 10 },
    { order: "c", t: "2026-10-13T16:00:00Z", raw: "buy", display: "buy", ts: 3, idx: 2, symbol: "EEE", qty: 10, price: 10 },
    { order: "d", t: "2026-10-13T17:00:00Z", raw: "sell", display: "sell", ts: 4, idx: 3, symbol: "EEE", qty: 10, price: 12 },
  ];
  const w = winRate(fills);
  assert.equal(w.wins, 1);
  assert.equal(w.losses, 0);
  assert.equal(w.evens, 1);
  assert.equal(w.closed, 2);
  assert.equal(w.rate, 100);
}

// Truncation nulls the win rate
{
  const w = winRate([], { truncated: true });
  assert.equal(w.rate, null);
  assert.equal(w.skip, "incomplete_fills");
}

// Expired open option lot nulls the win rate
{
  const fills = [
    { order: "a", t: "2026-11-01T14:00:00Z", raw: "buy", display: "buy", ts: 1, idx: 0, symbol: "TSM261113C00420000", qty: 1, price: 5 },
  ];
  const w = winRate(fills, { asOf: new Date("2026-11-14T18:00:00Z") });
  assert.equal(w.rate, null);
  assert.equal(w.skip, "expired_option");
}

// Expiry on the listed date after 16:00 ET
assert.equal(optionExpired("TSM261113C00420000", new Date("2026-11-13T21:00:00Z")), true); // 4:00 PM ET
assert.equal(optionExpired("TSM261113C00420000", new Date("2026-11-13T15:00:00Z")), false); // 10:00 AM ET
assert.equal(optionExpired("AAPL", new Date("2026-11-14T18:00:00Z")), false);

// Unmatched sell (would go short without sell_short) nulls the rate
{
  const fills = [
    { order: "a", t: "2026-10-13T14:00:00Z", raw: "sell", display: "sell", ts: 1, idx: 0, symbol: "FFF", qty: 10, price: 10 },
  ];
  const w = winRate(fills);
  assert.equal(w.rate, null);
  assert.equal(w.skip, "unmatched");
}

// ISO string sort would put "...09.8Z" after "...09.832Z"; parsed time must not
{
  const snap = buildSnapshot({
    account: account(100000),
    history: history(),
    fills: [
      fill({ order: "sell", t: "2026-10-13T14:00:09.832105Z", side: "sell", s: "GGG", q: 10, p: 12 }),
      fill({ order: "buy", t: "2026-10-13T14:00:09.8Z", side: "buy", s: "GGG", q: 10, p: 10 }),
    ],
  });
  // 09.8s is earlier than 09.832s. String sort puts "...09.832105Z" first
  // because "3" sorts before "Z", so it would sell before buying and null the rate.
  assert.equal(snap.stats.winRatePct, 100);
  assert.equal(snap.stats.wins, 1);
}

// Missing equity must throw, not become 0
assert.throws(() => buildSnapshot({ account: {}, history: history() }), /invalid_equity/);
assert.throws(() => buildSnapshot({ account: account("nope"), history: history() }), /invalid_equity/);
assert.throws(() => buildSnapshot({ account: account(100), history: { timestamp: [], equity: [] } }), /invalid_equity/);
assert.throws(() => buildSnapshot({ account: account(100), history: { base_value: 0, timestamp: [], equity: [] } }), /invalid_equity/);

// shouldRefresh
{
  const nowOpen = new Date("2026-12-01T15:00:00-05:00"); // 3 PM ET Tuesday
  const nowClosed = new Date("2026-12-01T18:00:00-05:00");
  assert.equal(shouldRefresh(nowOpen, null), true);
  assert.equal(shouldRefresh(nowOpen, { asOf: "2026-12-01T19:55:00Z" }), true);
  assert.equal(shouldRefresh(nowClosed, { asOf: "2026-12-01T22:30:00Z" }), false); // 30 min old, market closed
  assert.equal(shouldRefresh(nowClosed, { asOf: "2026-12-01T16:00:00Z" }), true); // 2h old
}

console.log("paper.mjs tests ok");

import {
  collect,
  collectAll,
  isPublishable,
  parseTime,
  compareTime,
  publicErrorCode,
  MAX_FETCHES_PER_RUN,
} from "./paper.mjs";

// Redirects must not be followed; APCA headers stay on the first response.
{
  let followed = false;
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, "manual");
    assert.equal(init.method, "GET");
    if (String(url).includes("evil")) followed = true;
    return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
  };
  await assert.rejects(() => collect({ key: "k", secret: "s" }, fetchImpl), /upstream_redirect/);
  assert.equal(followed, false);
}

// publicErrorCode allowlists codes and hides arbitrary messages
assert.equal(publicErrorCode(new Error("upstream_redirect")), "upstream_redirect");
assert.equal(publicErrorCode(new Error("upstream_status_502")), "upstream_status_502");
assert.equal(publicErrorCode(new Error("KV put marker SECRET leaked")), "error");
assert.equal(publicErrorCode(new Error("transport failed: <html>boom")), "error");
assert.equal(publicErrorCode("nope"), "error");

// Null or zero equity must not publish $0 / -100%
assert.throws(() => buildSnapshot({ account: { equity: null }, history: history() }), /invalid_equity/);
assert.throws(() => buildSnapshot({ account: { equity: 0 }, history: history() }), /invalid_equity/);
assert.throws(() => buildSnapshot({ account: account(100000), history: { base_value: 100000, timestamp: ["acct-id-should-not-pass"], equity: [100000] } }), /invalid_history/);
assert.throws(() => buildSnapshot({ account: account(100000), history: { base_value: 100000, timestamp: [], equity: [] } }), /invalid_history/);
assert.throws(() => buildSnapshot({ account: account(100000), history: { base_value: 100000 }, fills: [] }), /invalid_history/);
assert.throws(() => buildSnapshot({ account: account(100000), history: history(), fills: { not: "array" } }), /invalid_fills/);

{
  const good = buildSnapshot({ account: account(114000), history: history() }, new Date("2026-12-01T20:00:00Z"));
  assert.equal(isPublishable(good, null), true);
  const shortHist = {
    ...good,
    curve: good.curve.slice(-1),
  };
  assert.equal(isPublishable(shortHist, good), false);
  const fewer = { ...good, curve: good.curve.slice(0, good.curve.length - 1) };
  // if previous had more points, reject
  const longerPrev = { ...good, curve: good.curve.concat([[1796200000, 110000]]) };
  assert.equal(isPublishable(good, longerPrev), false);
  const zeroed = { ...good, equity: 0, stats: { ...good.stats, totalReturnPct: -100 } };
  assert.equal(isPublishable(zeroed, null), false);
}

// Non-array fills from upstream abort; previous KV would be kept by the caller
{
  const fetchImpl = async (url) => {
    if (String(url).includes("/v2/account/activities/FILL")) {
      return new Response(JSON.stringify({ error: "nope" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (String(url).includes("/portfolio/history")) {
      return new Response(JSON.stringify(history()), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify(account(114000)), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  await assert.rejects(() => collect({ key: "k", secret: "s" }, fetchImpl), /upstream_bad_fills/);
}

// Incremental fill fetch stays inside the subrequest budget and marks incomplete
{
  const pages = [];
  for (let i = 0; i < 20; i++) {
    const rows = [];
    for (let j = 0; j < 100; j++) {
      const n = i * 100 + j;
      rows.push(fill({
        order: "o" + n,
        id: "id" + n,
        t: "2026-10-14T14:00:00." + String(n).padStart(3, "0") + "Z",
        side: n % 2 ? "sell" : "buy",
        s: "AAA",
        q: 1,
        p: 10 + (n % 2),
      }));
    }
    pages.push(rows);
  }
  let fillCalls = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("/v2/account/activities/FILL")) {
      fillCalls += 1;
      const idx = fillCalls - 1;
      const body = idx < pages.length ? pages[idx] : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/portfolio/history")) {
      return new Response(JSON.stringify(history(100000, [[1791849600, 100000], [1791936000, 101000]])), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify(account(101000)), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  // 5 fetches allowed: 2 for account+history, 3 fill pages, then stop
  const first = await collectAll({ key: "k", secret: "s" }, fetchImpl, new Date("2026-10-15T20:00:00Z"), { maxFetches: 5 });
  assert.equal(first.snapshot.stats.incomplete, true);
  assert.equal(first.snapshot.stats.winRatePct, null);
  assert.equal(first.snapshot.stats.winRateSkip, "incomplete_fills");
  assert.equal(first.fillStore.complete, false);
  assert.equal(first.fillStore.fills.length, 300);
  assert.ok(first.fetches <= 5);
  const firstCalls = fillCalls;

  // Second run continues from the cursor; another 3 pages
  const second = await collectAll({ key: "k", secret: "s" }, fetchImpl, new Date("2026-10-15T20:00:00Z"), {
    maxFetches: 5,
    previousFills: first.fillStore.fills,
    cursor: first.fillStore.cursor,
    previousSnapshot: first.snapshot,
  });
  assert.equal(second.fillStore.fills.length, 600);
  assert.equal(fillCalls - firstCalls, 3);
  assert.equal(second.snapshot.stats.incomplete, true);
}

// Fixed-point P&L: buy 1@0.10, buy 1@0.30, sell 2@0.20 is a break-even, not a win
{
  const fills = [
    { order: "a", t: "2026-10-13T14:00:00Z", raw: "buy", display: "buy", idx: 0, symbol: "HHH", qty: 1, price: 0.10, time: "2026-10-13T14:00:00Z" },
    { order: "b", t: "2026-10-13T14:01:00Z", raw: "buy", display: "buy", idx: 1, symbol: "HHH", qty: 1, price: 0.30, time: "2026-10-13T14:01:00Z" },
    { order: "c", t: "2026-10-13T14:02:00Z", raw: "sell", display: "sell", idx: 2, symbol: "HHH", qty: 2, price: 0.20, time: "2026-10-13T14:02:00Z" },
  ];
  const w = winRate(fills);
  assert.equal(w.wins, 0);
  assert.equal(w.losses, 0);
  assert.equal(w.evens, 1);
  assert.equal(w.rate, null);
  assert.equal(w.skip, "break_even_only");
}

// Sub-millisecond order: .800100Z is before .800900Z even if the array is reversed
{
  const snap = buildSnapshot({
    account: account(100000),
    history: history(),
    fills: [
      fill({ order: "sell", t: "2026-10-13T14:00:09.800900Z", side: "sell", s: "III", q: 10, p: 12 }),
      fill({ order: "buy", t: "2026-10-13T14:00:09.800100Z", side: "buy", s: "III", q: 10, p: 10 }),
    ],
  });
  assert.equal(snap.stats.winRatePct, 100);
  assert.equal(snap.stats.wins, 1);
  // Table (newest first) must also use that comparator, not ISO string order
  assert.equal(snap.trades[0].d, "sell");
  assert.equal(snap.trades[1].d, "buy");
  assert.ok(compareTime("2026-10-13T14:00:09.800100Z", "2026-10-13T14:00:09.800900Z") < 0);
  assert.equal(parseTime("2026-10-13T14:00:09.800100Z").ms, parseTime("2026-10-13T14:00:09.800900Z").ms);
}

assert.ok(MAX_FETCHES_PER_RUN <= 46);
assert.ok(MAX_FETCHES_PER_RUN >= 10);


// Unsorted timestamps and mismatched history lengths must not publish
{
  const now = new Date("2026-12-01T20:00:00Z");
  assert.throws(() => buildSnapshot({
    account: account(114000),
    history: history(100000, [[1792022400, 99648], [1791849600, 100000], [1791936000, 97687], [1792108800, 101049]]),
  }, now), /invalid_history/);
  assert.throws(() => buildSnapshot({
    account: account(114000),
    history: { base_value: 100000, timestamp: [1791849600, 1791936000, 1792022400], equity: [100000, 97687] },
  }, now), /invalid_history/);
}

console.log("paper.mjs extra tests ok");
