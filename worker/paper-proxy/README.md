# paper-proxy

Cloudflare Worker behind chadwicklabs.com/paper. It serves `GET /paper.json`,
a trimmed view of one Alpaca PAPER (simulated money) account. Nothing else is
reachable: other paths return 404 (including OPTIONS), other methods on
`/paper.json` return 405.

Visitor requests never reach Alpaca. A Cron Trigger (`*/10 * * * *`) fetches
three fixed read-only GET endpoints and writes the trimmed JSON to a KV
namespace. `GET /paper.json` is served from the edge Cache API under a fixed
key (`/paper.json`, query string ignored) with per-request CORS. A cache miss
reads KV. A KV error or miss returns the fixed body `{"error":"snapshot_unavailable"}`
with status 503 and `Cache-Control: no-store`, and no other fields.

A Workers Rate Limiting binding (`PAPER_RATE`, 60 requests per 60 seconds per
IP, per colo) is applied in the Worker, before cache and KV. It is available
on the Workers free plan. It does not run before the Worker is invoked, so
it cannot protect the Free plan's 100,000 requests per day quota. The Cache
API is also only documented to work on a custom domain, not on workers.dev.

- Upstream is hardcoded to `https://paper-api.alpaca.markets`.
- Only three read-only GET endpoints are called, and only from the cron:
  `/v2/account`, `/v2/account/portfolio/history`, `/v2/account/activities/FILL`.
- `fetch` uses `redirect: "manual"`. Any 3xx is an error; APCA headers are
  never followed to another origin.
- Keys are Worker secrets `ALPACA_API_KEY` and `ALPACA_SECRET_KEY`. They never
  reach the browser or this repo.
- The public response has no account id or number, no buying power or margin
  fields, and no order ids.
- CORS allows only https://chadwicklabs.com, https://www.chadwicklabs.com and
  localhost.

## Subrequest budget and incremental fills

The Workers free plan allows 50 subrequests per invocation. The cron budgets
40: 4 KV operations (read and write the snapshot and the fill store) plus at
most 36 fetches (account, history, then fill pages). If more fill pages remain,
the snapshot is stored with `stats.incomplete` and a null win rate, the last
fill id is saved as a cursor, and the next cron run continues from there.
The Node snapshot script (`scripts/paper-snapshot.mjs`) has no such cap and
writes a complete committed fallback.

A new snapshot is rejected (and the previous KV value kept) if equity is
missing, not finite or not positive, if a fill page is not an array, if the
equity history is missing, unusable or shorter than the already stored curve,
or if the payload would publish $0 equity or a -100% return.

`src/paper.mjs` is shared with `scripts/paper-snapshot.mjs`.

## Local test

    cd worker/paper-proxy
    printf 'ALPACA_API_KEY=...\nALPACA_SECRET_KEY=...\n' > .dev.vars   # gitignored
    npm test
    npx wrangler dev --test-scheduled
    curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
    curl http://127.0.0.1:8787/paper.json

GET /paper.json before the first cron run returns 503, which is expected:
there is no snapshot in KV yet. The page falls back to the committed file.

## Deploy (needs Alex's yes)

The Worker reuses the existing Alpaca paper API keys, set as secrets
`ALPACA_API_KEY` and `ALPACA_SECRET_KEY`. Do not create a new key pair for
it; a new paper key could invalidate the trading bot's keys.

The intended production setup is a custom domain with `workers_dev = false`,
so the edge cache is available and a rate limiting rule can run in front of
the Worker. That config is commented in `wrangler.toml` and is not applied.

When Alex approves, the deploy steps are:

    npx wrangler kv namespace create PAPER_KV
    # put the returned id in wrangler.toml, replacing the placeholder
    # uncomment workers_dev = false and the [[routes]] block in wrangler.toml
    # (and comment out the development workers_dev = true line)
    # custom_domain creates a DNS record and needs the same approval as
    # other DNS changes
    npx wrangler secret put ALPACA_API_KEY
    npx wrangler secret put ALPACA_SECRET_KEY
    npx wrangler deploy

Then add a rate limiting rule on the chadwicklabs.com zone for hostname
`paper.chadwicklabs.com`, counted by IP. On Free the period is 10 s, for
example 10 requests per 10 s, action Block (default 429).

Then set `PAPER_API` in `src/paper/paper.js` to the custom-domain URL
(`https://paper.chadwicklabs.com/paper.json`). The first response is 503
until the cron has written a snapshot (up to 10 minutes); you can also
run the scheduled handler once from the dashboard after deploy.
