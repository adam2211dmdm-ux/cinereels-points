# CineReels Points Server

Server-side points backend for the CineReels app, built for **Vercel serverless
functions + Upstash Redis**. The app's points system (ad watch = **+5 points**,
episode = **3.5 points**) lives here so users **cannot mint points by editing a
file on their phone** — only this server credits and debits.

- Plain Node.js serverless functions, **zero dependencies** (global `fetch` +
  `node:crypto` only; Upstash is plain REST, no SDK needed).
- Points are stored in **tenths** (int) to avoid float rounding:
  `5.0 points = 50`, `3.5 points = 35`.

## Honest limits — read this first

1. **The server does NOT verify that the ad was actually watched.** The
   Monetag SmartLink is a plain URL (no SDK). Monetag's server postback that
   confirms an ad event exists only for the SDK formats — a plain SmartLink
   link sends **no** server confirmation. So credit is based on a **logged
   click + a 30-second rule + a daily cap of 5**, not on a verified ad view.
   A user can open the link, wait 30 seconds in the browser, come back, and
   get the points without watching anything. The server still fixes the main
   hack: **no local minting** — points only ever come from this server.
2. **A reinstall resets points.** Identity is `device_id` (app-generated UUID,
   stable per install). A new install = a new `device_id` = balance 0, and the
   old balance is unreachable. There is no account/password recovery for
   points (same model as the app's local accounts).
3. **Race windows (documented, small):**
   - Credit: the daily-cap check happens before the SET NX claim, so two
     concurrent credits when exactly one daily slot remains can both pass and
     both be credited (cap exceeded by 1). The same *click* can never be
     credited twice (SET NX claim + re-read).
   - Spend: a per-device lock (SET NX, 10 s TTL) serialises spends. The lock
     is released with a plain `DEL`; with a 10 s TTL and millisecond-long
     critical sections the stale-lock risk is negligible.
4. **In-memory fallback does NOT persist on Vercel.** Without the Upstash env
   vars the server uses a per-instance `Map` (dev/test only). On Vercel each
   serverless instance has its own empty store — balances would vanish.
   Always set `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` in
   production.

## API contract

Base URL after deploy: `https://<project>.vercel.app` (e.g.
`https://cinereels-points.vercel.app`).

| Endpoint | Method | Auth | Request | Response |
|---|---|---|---|---|
| `/api/register` | POST | — | `{ "device_id": "<uuid>" }` | `200 { "token": "<32 hex>" }` — raw token returned **once**; only its SHA-256 is stored. `409 { "error": "already_registered" }` if the device_id already has a token (the app keeps its token). |
| `/api/balance?device_id=...` | GET | Bearer | — | `200 { "balance_tenths": 0 }`. `401` without a valid token for that device. |
| `/api/go?device_id=...&click_id=...` | GET | — | — | `302` redirect to `SMARTLINK_URL`. Logs the click (server timestamp). Max 1 click/device/60 s → `429 { "error": "too_fast" }`. `500 { "error": "smartlink_not_configured" }` if `SMARTLINK_URL` is unset. |
| `/api/credit` | POST | Bearer | `{ "device_id": "...", "click_id": "..." }` | `200 { "credited": true, "balance_tenths": 50 }` or `200 { "credited": false, "reason": "unknown_click" \| "already_credited" \| "too_soon" \| "daily_cap" }`. Checks in order: click exists + belongs to this device; not already credited; ≥ 30 s since the click; today's credits < 5. |
| `/api/spend` | POST | Bearer | `{ "device_id": "...", "amount_tenths": 35, "tx_id": "..." }` | `200 { "ok": true, "balance_tenths": 15 }` or `200 { "ok": false, "reason": "insufficient", "balance_tenths": 15 }`. Idempotent by `tx_id` (result cached 7 days; a repeat returns the stored result without deducting again). `amount_tenths` must be a positive integer. |

All responses are JSON. Error shape: `{ "error": "..." }` with HTTP
`400 / 401 / 404 / 405 / 409 / 429 / 500`.

Constants: `AD_REWARD_TENTHS = 50` (+5.0), `EPISODE_COST_TENTHS = 35` (3.5),
`DAILY_CREDIT_CAP = 5`, `MIN_WATCH_SECONDS = 30` (see `lib/constants.js`).

IDs: `device_id`, `click_id`, `tx_id` are 1–128 chars, `[A-Za-z0-9_-]`.
The app generates `click_id = device_id + "-" + timestamp + "-" + random hex`
and `tx_id = device_id + "-" + uuid` (prefix with the device_id so tx_ids are
globally unique).

### App flow (what the Android client does)

1. First launch: `POST /api/register { device_id }` → store the token on the
   device (SharedPreferences, private).
2. Locked episode (26+), user taps "watch ad": the app calls
   `GET /api/go?device_id=...&click_id=...` and opens the returned redirect
   in the external browser (the SmartLink page).
3. User returns (≥ 30 s later): the app calls `POST /api/credit { click_id }`.
   `credited: true` → balance +5. `too_soon` → tell the user to watch longer.
   `daily_cap` → no more ad points today (max 5/day).
4. User opens an episode: the app calls
   `POST /api/spend { amount_tenths: 35, tx_id }` first; only if `ok: true`
   does it play. `tx_id` is generated per spend attempt and reused on retry.
5. Balance display: `GET /api/balance` (My Account screen + points dialog).

## Redis key layout (Upstash)

| Key | Value | TTL |
|---|---|---|
| `cp:bal:{device_id}` | int, balance in tenths | — (permanent) |
| `cp:tok:{device_id}` | SHA-256 hex of the Bearer token | — (permanent) |
| `cp:click:{click_id}` | JSON `{ device_id, ts, credited: 0/1 }` | 86400 (24 h) |
| `cp:claim:{click_id}` | `"1"` (SET NX claim guard) | 300 (5 min) |
| `cp:day:{device_id}:{YYYY-MM-DD}` | int, credits today (UTC day) | 172800 (48 h) |
| `cp:tx:{tx_id}` | JSON spend result | 604800 (7 days) |
| `cp:lastclick:{device_id}` | ms timestamp of last `/api/go` | 120 (2 min) |
| `cp:lock:spend:{device_id}` | random hex (spend lock) | 10 s |

## Files

```
points-server/
  package.json          # no dependencies;  "npm test" runs the local tests
  vercel.json           # minimal: {"functions": {"api/*.js": {"maxDuration": 10}}}
                        # NOTE: no legacy "builds" key — Vercel ignores the
                        # dashboard build command when "builds" is present.
  api/
    register.js         # POST /api/register
    balance.js          # GET  /api/balance
    go.js               # GET  /api/go      (logs click, 302 to SMARTLINK_URL)
    credit.js           # POST /api/credit
    spend.js            # POST /api/spend
  lib/
    redis.js            # Upstash REST client + in-memory fallback
    auth.js             # Bearer token verify (SHA-256 + timingSafeEqual)
    util.js             # json() / readBody() / id validation / todayStr()
    constants.js        # AD_REWARD / EPISODE_COST / caps / TTLs
  test/
    local-test.cjs      # 27 local tests against the in-memory fallback
  README.md             # this file
```

## Deploy (Adam's dashboard steps — nothing is deployed from here)

1. **Put this folder in a GitHub repo** (repo root = this folder, so Vercel
   sees `api/` at the top). E.g. create `CineReelsApp/cinereels-points-server`
   and push these files.
2. **Vercel → Add New → Project → Import** the repo. Framework preset:
   "Other". No build command needed (functions-only project).
3. **Create the Redis database:** Vercel Dashboard → Marketplace → Upstash →
   create a database (free tier is enough for this) → link it to the project.
   That adds `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` to the
   project's env vars automatically. (If it doesn't, copy them from the
   Upstash dashboard into Vercel → Settings → Environment Variables.)
4. **Add the SmartLink URL:** Vercel → Settings → Environment Variables →
   add `SMARTLINK_URL` = the Monetag SmartLink link
   (the app's link; the server refuses to start `/api/go` without it, and
   the URL is never hardcoded in the code).
5. **Deploy.** Note the production URL, e.g.
   `https://cinereels-points-server.vercel.app` — that is the base URL the
   app calls (`/api/register`, `/api/balance`, ...).
6. **Smoke-test** with the curl commands below (replace `BASE` and the
   device/token values).

## Test with curl (after deploy)

```bash
BASE=https://<project>.vercel.app
DEVICE=$(python3 -c "import uuid; print(uuid.uuid4())")

# 1. register
TOKEN=$(curl -s -X POST $BASE/api/register \
  -H 'Content-Type: application/json' \
  -d "{\"device_id\":\"$DEVICE\"}" | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
echo "token: $TOKEN"

# 2. balance (expect 0)
curl -s "$BASE/api/balance?device_id=$DEVICE" -H "Authorization: Bearer $TOKEN"

# 3. log a click (expect 302 to the SmartLink; use -i to see the Location header)
CLICK="$DEVICE-$(date +%s)-a1b2c3"
curl -si "$BASE/api/go?device_id=$DEVICE&click_id=$CLICK" | head -5

# 4. credit too soon (expect credited:false, reason too_soon)
curl -s -X POST $BASE/api/credit -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"device_id\":\"$DEVICE\",\"click_id\":\"$CLICK\"}"

# 5. wait 31s, then credit (expect credited:true, balance_tenths 50)
sleep 31
curl -s -X POST $BASE/api/credit -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"device_id\":\"$DEVICE\",\"click_id\":\"$CLICK\"}"

# 6. credit again (expect already_credited)
curl -s -X POST $BASE/api/credit -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"device_id\":\"$DEVICE\",\"click_id\":\"$CLICK\"}"

# 7. spend one episode (expect ok:true, balance_tenths 15)
curl -s -X POST $BASE/api/spend -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"device_id\":\"$DEVICE\",\"amount_tenths\":35,\"tx_id\":\"$DEVICE-tx1\"}"

# 8. spend again, same tx_id (expect the SAME stored result, balance still 15)
curl -s -X POST $BASE/api/spend -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"device_id\":\"$DEVICE\",\"amount_tenths\":35,\"tx_id\":\"$DEVICE-tx1\"}"

# 9. wrong token (expect 401)
curl -s "$BASE/api/balance?device_id=$DEVICE" -H "Authorization: Bearer 00000000000000000000000000000000"
```

## Local test (no deploy, no Upstash)

```bash
npm test        # runs test/local-test.cjs — 27 checks, in-memory fallback
```

Result on 2026-11-27: **27 passed, 0 failed** (register/duplicate-409,
balance 0 + 401s, /go 302 + 429 rate limit, credit too_soon / after-30s /
already_credited / unknown_click / daily cap (5 ok, 6th rejected), spend ok /
insufficient / tx replay with no double deduction, invalid amounts, /go
without SMARTLINK_URL → 500).

## Not verified here

- **No live Vercel deploy** — deployment is Adam's dashboard steps (above).
- **No real Upstash instance** — the REST client (`lib/redis.js`, Upstash
  path) is written against the documented Upstash REST API (POST a JSON
  command array, `Authorization: Bearer <token>`, `{ "result": ... }`) but
  was only exercised against the in-memory fallback. Verify with the curl
  smoke test above right after the first deploy; if Upstash rejects a
  command, the handlers surface it as a 500.
- **No load test** — the daily-cap and spend-lock race windows above are
  accepted as documented; they only matter under truly concurrent requests
  from the same device, which the app does not generate.
