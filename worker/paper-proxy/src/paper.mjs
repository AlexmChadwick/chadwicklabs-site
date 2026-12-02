// Shared, dependency-free logic for the paper trading dashboard.
// Used by the Cloudflare Worker (scheduled refresh) and by
// scripts/paper-snapshot.mjs, so the KV snapshot and the committed file
// are trimmed identically.
//
// Key safety: this module only ever issues GET requests to three exact paths on
// one hardcoded host. Order, position and every other endpoint are unreachable.
// fetch uses redirect: "manual" so APCA headers are never sent to another origin.

export const UPSTREAM = "https://paper-api.alpaca.markets";
export const START_DATE = "2026-10-13";
export const START_EQUITY = 100000;
// Node snapshot script may page through a long history. The Worker cron uses a
// tighter cap (see MAX_FETCHES_PER_RUN) and continues across runs.
export const MAX_FILL_PAGES = 200;
// Free plan: 50 subrequests per invocation. Reserve 4 for KV (get snapshot,
// get fill store, put fill store, put snapshot). The rest are account, history
// and fill pages. Stop before the platform limit so a partial backfill can
// still be written.
export const MAX_SUBREQUESTS = 40;
export const KV_SUBREQUESTS = 4;
export const MAX_FETCHES_PER_RUN = MAX_SUBREQUESTS - KV_SUBREQUESTS;
export const SNAP_KV_KEY = "paper.json";
export const FILLS_KV_KEY = "paper-fills";

const ALLOWED_PATHS = new Set([
  "/v2/account",
  "/v2/account/portfolio/history",
  "/v2/account/activities/FILL",
]);

const ALLOWED_CODES = new Set([
  "path_not_allowed",
  "host_not_allowed",
  "upstream_bad_json",
  "upstream_redirect",
  "upstream_bad_fills",
  "invalid_equity",
  "invalid_history",
  "invalid_fills",
  "publish_rejected",
  "missing_credentials",
  "write_failed",
  "subrequest_budget",
  "kv_read_failed",
]);

const OPTION_SYM = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;
const UNIX_MIN = 1e9;
const UNIX_MAX = 2e10;

export function publicErrorCode(e) {
  const msg = e && typeof e.message === "string" ? e.message : "";
  if (/^upstream_status_\d{3}$/.test(msg)) return msg;
  return ALLOWED_CODES.has(msg) ? msg : "error";
}

async function upstreamGet(creds, fetchImpl, path, params) {
  if (!ALLOWED_PATHS.has(path)) throw new Error("path_not_allowed");
  const url = new URL(UPSTREAM + path);
  if (url.origin !== UPSTREAM) throw new Error("host_not_allowed");
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, String(v));
  const res = await fetchImpl(url.toString(), {
    method: "GET",
    redirect: "manual",
    headers: {
      "APCA-API-KEY-ID": creds.key,
      "APCA-API-SECRET-KEY": creds.secret,
      Accept: "application/json",
    },
  });
  // Never include the response body in errors: it can carry account details.
  // Never follow redirects: APCA headers must not travel to another origin.
  if (res.status >= 300 && res.status < 400) throw new Error("upstream_redirect");
  if (!res.ok) throw new Error("upstream_status_" + res.status);
  try {
    return await res.json();
  } catch {
    throw new Error("upstream_bad_json");
  }
}

function trimFill(r) {
  if (!r || r.id == null || r.transaction_time == null || r.symbol == null) return null;
  return {
    id: String(r.id),
    order_id: r.order_id != null ? String(r.order_id) : undefined,
    transaction_time: String(r.transaction_time),
    symbol: String(r.symbol),
    side: r.side,
    qty: r.qty,
    price: r.price,
  };
}

export async function collect(creds, fetchImpl = fetch, now = new Date(), opts = {}) {
  const result = await collectAll(creds, fetchImpl, now, opts);
  return result.snapshot;
}

// Worker cron uses this so it can persist the fill store and a cursor between
// runs. Visitor requests never call it. maxFetches defaults to unlimited for
// the Node snapshot script; the Worker passes MAX_FETCHES_PER_RUN.
export async function collectAll(creds, fetchImpl = fetch, now = new Date(), opts = {}) {
  if (!creds || !creds.key || !creds.secret) throw new Error("missing_credentials");
  const maxFetches = opts.maxFetches == null ? Infinity : opts.maxFetches;
  let fetches = 0;
  const get = async (path, params) => {
    if (fetches >= maxFetches) throw new Error("subrequest_budget");
    fetches += 1;
    return upstreamGet(creds, fetchImpl, path, params);
  };

  const end = new Date(now.getTime() + 2 * 86400000).toISOString().slice(0, 10);
  const [account, history] = await Promise.all([
    get("/v2/account"),
    get("/v2/account/portfolio/history", { start: START_DATE, end, timeframe: "1D" }),
  ]);

  const previous = Array.isArray(opts.previousFills) ? opts.previousFills : [];
  const fills = previous.map(trimFill).filter(Boolean);
  const seen = new Set(fills.map((f) => f.id));
  let truncated = false;
  let reachedEnd = false;
  let token = opts.cursor || undefined;

  const maxPages = opts.maxPages ?? MAX_FILL_PAGES;
  for (let page = 0; page < maxPages; page++) {
    if (fetches >= maxFetches) {
      truncated = true;
      break;
    }
    const params = {
      page_size: 100,
      direction: "asc",
      after: START_DATE + "T00:00:00Z",
    };
    if (token) params.page_token = token;
    const rows = await get("/v2/account/activities/FILL", params);
    if (!Array.isArray(rows)) throw new Error("upstream_bad_fills");
    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }
    for (const r of rows) {
      const t = trimFill(r);
      if (t && !seen.has(t.id)) {
        seen.add(t.id);
        fills.push(t);
      }
    }
    token = rows[rows.length - 1] && rows[rows.length - 1].id != null
      ? String(rows[rows.length - 1].id)
      : token;
    if (rows.length < 100) {
      reachedEnd = true;
      break;
    }
  }
  if (!reachedEnd) truncated = true;

  const snapshot = buildSnapshot({ account, history, fills, truncated }, now);
  if (!isPublishable(snapshot, opts.previousSnapshot)) throw new Error("publish_rejected");
  return {
    snapshot,
    fillStore: { fills, cursor: token || null, complete: !truncated },
    fetches,
  };
}

const round = (n, d) => {
  const f = 10 ** d;
  return Math.round(n * f) / f;
};

// buy opens a long or covers a short. sell closes a long. sell_short opens a
// short. Anything else is unknown and must not be treated as a buy.
export function classifySide(side) {
  if (side === "buy") return { raw: "buy", display: "buy" };
  if (side === "sell") return { raw: "sell", display: "sell" };
  if (side === "sell_short") return { raw: "sell_short", display: "sell" };
  return { raw: side == null ? "" : String(side), display: null };
}

export function etParts(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  return {
    date: get("year") + "-" + get("month") + "-" + get("day"),
    weekday: get("weekday"),
    mins: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

export function isUsMarketHours(now = new Date()) {
  const p = etParts(now);
  return p.weekday !== "Sat" && p.weekday !== "Sun" && p.mins >= 9 * 60 + 30 && p.mins < 16 * 60 + 15;
}

// Cron runs every 10 minutes. Write a new snapshot while the US market is open,
// and at most once an hour outside those hours. Always write if none exists.
export function shouldRefresh(now, existing) {
  if (!existing || !existing.asOf) return true;
  if (isUsMarketHours(now)) return true;
  const age = now.getTime() - Date.parse(existing.asOf);
  return !Number.isFinite(age) || age >= 3600 * 1000;
}

// Full-precision ISO time: Date.parse alone stops at milliseconds, so
// 09.800100Z and 09.800900Z would tie. Extra digits below 1ms break the tie,
// then the original index is used for a genuine tie.
export function parseTime(iso) {
  if (iso == null) return { ms: NaN, extra: 0 };
  const s = String(iso);
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (!m) return { ms: Date.parse(s), extra: 0 };
  const frac = (m[2] || "").padEnd(9, "0").slice(0, 9);
  const ms = Date.parse(m[1] + "." + frac.slice(0, 3) + m[3]);
  return { ms, extra: Number(frac.slice(3)) };
}

export function compareTime(aIso, bIso, aIdx = 0, bIdx = 0) {
  const a = parseTime(aIso);
  const b = parseTime(bIso);
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.extra !== b.extra) return a.extra - b.extra;
  return aIdx - bIdx;
}

function requirePositiveMoney(value, code) {
  if (value === null || value === undefined || value === "") throw new Error(code);
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(code);
  return n;
}

function isUnixSeconds(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > UNIX_MIN && n < UNIX_MAX;
}

// Keep only the fields the page draws. No account id or number, no buying power,
// no margin fields, no order ids.
export function buildSnapshot({ account, history, fills, truncated = false }, now = new Date()) {
  if (!account || !history) throw new Error("invalid_equity");
  const equity = requirePositiveMoney(account.equity, "invalid_equity");
  const base = requirePositiveMoney(history.base_value, "invalid_equity");

  const curve = [];
  const ts = history.timestamp;
  const eq = history.equity;
  if (!Array.isArray(ts) || !Array.isArray(eq)) throw new Error("invalid_history");
  if (ts.length !== eq.length) throw new Error("invalid_history");
  for (let i = 0; i < ts.length; i++) {
    if (!isUnixSeconds(ts[i])) throw new Error("invalid_history");
    const t = Number(ts[i]);
    if (i > 0 && t <= Number(ts[i - 1])) throw new Error("invalid_history");
    const v = Number(eq[i]);
    if (!Number.isFinite(v) || v <= 0) throw new Error("invalid_history");
    curve.push([t, round(v, 2)]);
  }
  curve.push([Math.floor(now.getTime() / 1000), round(equity, 2)]);
  if (curve.length < 2) throw new Error("invalid_history");

  // Max drawdown on the curve, including the as-of point: largest peak to
  // trough fall, as a percent of the peak.
  let peak = -Infinity;
  let maxDd = 0;
  for (const [, v] of curve) {
    if (v > peak) peak = v;
    const dd = (peak - v) / peak;
    if (dd > maxDd) maxDd = dd;
  }

  if (fills == null) fills = [];
  if (!Array.isArray(fills)) throw new Error("invalid_fills");
  const sorted = fills
    .map((f, i) => {
      const side = classifySide(f.side);
      return {
        order: f.order_id || f.id,
        time: f.transaction_time,
        idx: i,
        symbol: String(f.symbol),
        raw: side.raw,
        display: side.display,
        qty: Number(f.qty),
        price: Number(f.price),
      };
    })
    .filter((f) => f.qty > 0 && Number.isFinite(f.price))
    .sort((a, b) => compareTime(a.time, b.time, a.idx, b.idx));

  // One trade per order: partial fills of the same order are merged at their
  // volume weighted average price.
  const orders = new Map();
  for (const f of sorted) {
    const key = f.order;
    let o = orders.get(key);
    if (!o) {
      o = { time: f.time, idx: f.idx, symbol: f.symbol, display: f.display, qty: 0, cost: 0, fills: 0 };
      orders.set(key, o);
    }
    o.qty += f.qty;
    o.cost += f.qty * f.price;
    o.fills += 1;
    if (compareTime(o.time, f.time, o.idx, f.idx) < 0) {
      o.time = f.time;
      o.idx = f.idx;
    }
    if (f.display !== o.display) o.display = null;
  }
  const trades = [...orders.values()]
    .map((o) => ({
      t: o.time,
      s: o.symbol,
      d: o.display || "unknown",
      q: round(o.qty, 6),
      p: round(o.cost / o.qty, 4),
      n: o.fills,
      _idx: o.idx,
    }))
    .sort((a, b) => compareTime(b.t, a.t, b._idx, a._idx))
    .map(({ _idx, ...rest }) => rest);

  const win = winRate(sorted, { asOf: now, truncated });
  const totalReturnPct = round(((equity - base) / base) * 100, 2);
  if (!Number.isFinite(totalReturnPct) || totalReturnPct <= -100) throw new Error("invalid_equity");

  return {
    version: 1,
    asOf: now.toISOString(),
    startDate: START_DATE,
    startEquity: base,
    equity: round(equity, 2),
    curve,
    stats: {
      totalReturnPct,
      maxDrawdownPct: round(maxDd * 100, 2),
      winRatePct: win.rate,
      winRateSkip: win.skip || undefined,
      closedTrades: win.closed,
      wins: win.wins,
      losses: win.losses,
      evens: win.evens,
      tradeCount: trades.length,
      fillCount: sorted.length,
      incomplete: truncated || undefined,
    },
    trades,
  };
}

export function isPublishable(snap, previous) {
  if (!snap || snap.version !== 1) return false;
  if (!Number.isFinite(snap.equity) || snap.equity <= 0) return false;
  if (!Number.isFinite(snap.startEquity) || snap.startEquity <= 0) return false;
  if (!Number.isFinite(Date.parse(snap.asOf))) return false;
  if (!snap.stats || !Number.isFinite(snap.stats.totalReturnPct) || snap.stats.totalReturnPct <= -100) return false;
  if (!Array.isArray(snap.trades)) return false;
  if (!Array.isArray(snap.curve) || snap.curve.length < 2) return false;
  for (const p of snap.curve) {
    if (!Array.isArray(p) || !isUnixSeconds(p[0]) || !Number.isFinite(p[1]) || p[1] <= 0) return false;
  }
  if (previous && Array.isArray(previous.curve) && snap.curve.length < previous.curve.length) return false;
  return true;
}

function emptyWin(skip) {
  return { rate: null, closed: 0, wins: 0, losses: 0, evens: 0, skip };
}

// Integer millionths of a dollar, so 0.10 + 0.30 - 0.20 - 0.20 is exactly zero.
function notionalMicros(price, qty) {
  return Math.round(Number(price) * Number(qty) * 1e6);
}

// FIFO lot matching per symbol, long and short.
// A "closed trade" is one closing order: the P&L of every lot it matched is
// summed in integer millionths of a dollar. It is a win if that sum is above
// zero, a loss if below, and a break-even if it is exactly zero. Break-evens
// are counted separately and are left out of the win rate
// (wins / (wins + losses)).
// buy covers short lots first, then any leftover opens a long.
// sell closes long lots. A leftover (a short opened as "sell") nulls the rate.
// sell_short closes long lots first, then any leftover opens a short.
// The rate uses FILL activities only. Splits, option exercise and assignment
// are not modeled; a sale with no matching buy (which those can cause) omits
// the rate. Orders that only open or add to a position are not counted. Open
// lots at the end are not counted. An unknown side, a truncated fill history,
// or an option lot still open after expiry also nulls the rate.
export function winRate(sortedFills, { asOf = new Date(), truncated = false } = {}) {
  if (truncated) return emptyWin("incomplete_fills");
  const lots = new Map();
  const closedByOrder = new Map();

  function book(symbol) {
    let b = lots.get(symbol);
    if (!b) {
      b = { long: [], short: [] };
      lots.set(symbol, b);
    }
    return b;
  }

  function closeLots(queue, qty, pnlOf) {
    let left = qty;
    let pnl = 0;
    while (left > 1e-9 && queue.length) {
      const lot = queue[0];
      const m = Math.min(left, lot.qty);
      pnl += pnlOf(m, lot.price);
      lot.qty -= m;
      left -= m;
      if (lot.qty <= 1e-9) queue.shift();
    }
    return { left, pnl };
  }

  for (const f of sortedFills) {
    if (f.raw !== "buy" && f.raw !== "sell" && f.raw !== "sell_short") return emptyWin("unknown_side");
    const b = book(f.symbol);

    if (f.raw === "buy") {
      const cov = closeLots(b.short, f.qty, (m, px) => notionalMicros(px, m) - notionalMicros(f.price, m));
      if (cov.pnl !== 0 || f.qty - cov.left > 1e-9) {
        closedByOrder.set(f.order, (closedByOrder.get(f.order) || 0) + cov.pnl);
      }
      if (cov.left > 1e-9) b.long.push({ qty: cov.left, price: f.price });
      continue;
    }

    if (f.raw === "sell") {
      const cl = closeLots(b.long, f.qty, (m, px) => notionalMicros(f.price, m) - notionalMicros(px, m));
      if (cl.left > 1e-9) return emptyWin("unmatched");
      closedByOrder.set(f.order, (closedByOrder.get(f.order) || 0) + cl.pnl);
      continue;
    }

    const cl = closeLots(b.long, f.qty, (m, px) => notionalMicros(f.price, m) - notionalMicros(px, m));
    if (f.qty - cl.left > 1e-9) {
      closedByOrder.set(f.order, (closedByOrder.get(f.order) || 0) + cl.pnl);
    }
    if (cl.left > 1e-9) b.short.push({ qty: cl.left, price: f.price });
  }

  for (const [symbol, b] of lots) {
    if ((b.long.length || b.short.length) && optionExpired(symbol, asOf)) {
      return emptyWin("expired_option");
    }
  }

  let wins = 0;
  let losses = 0;
  let evens = 0;
  for (const pnl of closedByOrder.values()) {
    if (pnl > 0) wins++;
    else if (pnl < 0) losses++;
    else evens++;
  }
  const decided = wins + losses;
  const closed = decided + evens;
  return {
    rate: decided ? round((wins / decided) * 100, 1) : null,
    closed,
    wins,
    losses,
    evens,
    skip: decided ? undefined : (closed ? "break_even_only" : undefined),
  };
}

export function optionExpired(symbol, asOf) {
  const m = OPTION_SYM.exec(symbol);
  if (!m) return false;
  const exp = "20" + m[2] + "-" + m[3] + "-" + m[4];
  const p = etParts(asOf);
  if (p.date > exp) return true;
  if (p.date === exp && p.mins >= 16 * 60) return true;
  return false;
}
