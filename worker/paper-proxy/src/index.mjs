// Read-only Worker for the chadwicklabs.com paper trading page.
//
// The browser never chooses a path or sends credentials. It can only GET
// /paper.json. That path is served from the edge Cache API (fixed key, query
// string ignored) and, on a miss, from KV. A Cron Trigger fetches three fixed
// read-only Alpaca PAPER endpoints (see paper.mjs), trims the result, and
// writes it to KV. Visitor traffic never reaches Alpaca.
// Keys exist only as Worker secrets ALPACA_API_KEY and ALPACA_SECRET_KEY.
// Nothing here logs keys or upstream responses.
import {
  collectAll,
  shouldRefresh,
  isUsMarketHours,
  isPublishable,
  publicErrorCode,
  MAX_FETCHES_PER_RUN,
  SNAP_KV_KEY,
  FILLS_KV_KEY,
} from "./paper.mjs";

const ORIGINS = new Set(["https://chadwicklabs.com", "https://www.chadwicklabs.com"]);
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const UNAVAILABLE = '{"error":"snapshot_unavailable"}';

function corsHeaders(origin) {
  const h = { Vary: "Origin" };
  if (origin && (ORIGINS.has(origin) || LOCAL.test(origin))) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "GET, OPTIONS";
    h["Access-Control-Max-Age"] = "86400";
  }
  return h;
}

// Browser / edge cache: 10 minutes while the US market is open, 1 hour otherwise.
export function ttlSeconds(now = new Date()) {
  return isUsMarketHours(now) ? 600 : 3600;
}

function json(body, status, extra) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff", ...extra },
  });
}

function cacheKeyFor(url) {
  return new Request(new URL("/paper.json", url.origin).toString(), { method: "GET" });
}

export async function handleGet(request, env, ctx, cachesImpl) {
  const origin = request.headers.get("Origin");
  const cors = corsHeaders(origin);
  const url = new URL(request.url);
  const isPaper = url.pathname === "/paper.json";

  if (!isPaper) {
    return json('{"error":"not_found"}', 404, cors);
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== "GET") {
    return json('{"error":"method_not_allowed"}', 405, { ...cors, Allow: "GET, OPTIONS" });
  }

  // Per-IP, per-colo cap (60 requests / 60 seconds). Combined with the fixed
  // cache key below, this keeps burst KV reads down on the free plan.
  if (env.PAPER_RATE && typeof env.PAPER_RATE.limit === "function") {
    try {
      const key = request.headers.get("CF-Connecting-IP") || "unknown";
      const { success } = await env.PAPER_RATE.limit({ key });
      if (!success) {
        return json('{"error":"rate_limited"}', 429, { ...cors, "Cache-Control": "no-store", "Retry-After": "60" });
      }
    } catch {
      // If the binding is missing in a test harness, fall through to cache/KV.
    }
  }

  const cache = cachesImpl || (typeof caches !== "undefined" ? caches.default : null);
  const cacheKey = cacheKeyFor(url);
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const res = new Response(hit.body, hit);
        for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
        res.headers.set("X-Cache", "HIT");
        return res;
      }
    } catch {
      // Cache API can be unavailable on some local or workers.dev paths.
    }
  }

  let body;
  try {
    body = await env.PAPER_KV.get(SNAP_KV_KEY);
  } catch {
    return json(UNAVAILABLE, 503, { ...cors, "Cache-Control": "no-store" });
  }
  if (!body) {
    return json(UNAVAILABLE, 503, { ...cors, "Cache-Control": "no-store" });
  }

  const ttl = ttlSeconds();
  const stored = json(body, 200, { "Cache-Control": `public, max-age=${ttl}` });
  if (cache && ctx && typeof ctx.waitUntil === "function") {
    try {
      ctx.waitUntil(cache.put(cacheKey, stored.clone()));
    } catch {
      /* ignore */
    }
  }
  return json(body, 200, { ...cors, "Cache-Control": `public, max-age=${ttl}`, "X-Cache": "MISS" });
}

export async function handleScheduled(env, now = new Date(), fetchImpl = fetch) {
  let existing = null;
  let fillStore = null;
  try {
    existing = await env.PAPER_KV.get(SNAP_KV_KEY, { type: "json" });
  } catch {
    existing = null;
  }
  try {
    fillStore = await env.PAPER_KV.get(FILLS_KV_KEY, { type: "json" });
  } catch {
    console.log("paper snapshot skipped:", "kv_read_failed");
    return { wrote: false, reason: "kv_read_failed" };
  }
  if (!shouldRefresh(now, existing)) return { wrote: false, reason: "fresh" };

  try {
    const result = await collectAll(
      { key: env.ALPACA_API_KEY, secret: env.ALPACA_SECRET_KEY },
      fetchImpl,
      now,
      {
        maxFetches: MAX_FETCHES_PER_RUN,
        previousFills: fillStore && Array.isArray(fillStore.fills) ? fillStore.fills : [],
        cursor: fillStore && fillStore.cursor ? fillStore.cursor : undefined,
        previousSnapshot: existing,
      }
    );
    if (!isPublishable(result.snapshot, existing)) throw new Error("publish_rejected");
    await env.PAPER_KV.put(FILLS_KV_KEY, JSON.stringify(result.fillStore));
    await env.PAPER_KV.put(SNAP_KV_KEY, JSON.stringify(result.snapshot));
    return { wrote: true, incomplete: !!result.snapshot.stats.incomplete };
  } catch (e) {
    console.log("paper snapshot skipped:", publicErrorCode(e));
    return { wrote: false, reason: publicErrorCode(e) };
  }
}

export default {
  async fetch(request, env, ctx) {
    return handleGet(request, env, ctx);
  },
  async scheduled(_event, env) {
    return handleScheduled(env, new Date(), fetch);
  },
};
