#!/usr/bin/env node
// Writes src/data/paper.json from the Alpaca PAPER API. No dependencies.
// Reads ALPACA_API_KEY and ALPACA_SECRET_KEY from the environment. Only the
// three read-only GET endpoints in worker/paper-proxy/src/paper.mjs are used,
// and only on the host hardcoded there. Never logs keys or responses.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collect, publicErrorCode } from "../worker/paper-proxy/src/paper.mjs";

const key = process.env.ALPACA_API_KEY;
const secret = process.env.ALPACA_SECRET_KEY;
if (!key || !secret) {
  console.error("ALPACA_API_KEY and ALPACA_SECRET_KEY must be set");
  process.exit(2);
}

const out = resolve(dirname(fileURLToPath(import.meta.url)), "../src/data/paper.json");
let snap;
try {
  snap = await collect({ key, secret });
} catch (e) {
  console.error("snapshot failed:", publicErrorCode(e));
  process.exit(1);
}
try {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(snap) + "\n");
} catch {
  console.error("snapshot failed:", "write_failed");
  process.exit(1);
}
const s = snap.stats;
console.log(
  `wrote src/data/paper.json: equity ${snap.equity}, return ${s.totalReturnPct}%, ` +
    `drawdown ${s.maxDrawdownPct}%, win rate ${s.winRatePct ?? "n/a"}, ` +
    `${s.tradeCount} trades from ${s.fillCount} fills, ${snap.curve.length} curve points`
);
