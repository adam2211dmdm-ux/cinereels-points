// api/go.js — GET /api/go?device_id=...&click_id=...
// Logs the ad click in Redis (device_id, click_id, server timestamp), then
// 302-redirects to the SmartLink URL from env SMARTLINK_URL. No auth needed
// (it is a redirect the app opens in the external browser).
// Rate limit: max 1 click per device per 60 seconds, else 429 too_fast.
// SMARTLINK_URL must be set; if unset, 500 smartlink_not_configured.
// The URL is never hardcoded here.
//
// Note: a click_id whose record is already credited is NOT overwritten —
// replaying an old click_id must not reset its credited flag.

const { redis } = require('../lib/redis');
const { json, isValidId } = require('../lib/util');
const C = require('../lib/constants');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });

  const smartlink = process.env.SMARTLINK_URL || '';
  if (!smartlink) return json(res, 500, { error: 'smartlink_not_configured' });

  const q = req.query || {};
  const deviceId = q.device_id;
  const clickId = q.click_id;
  if (!isValidId(deviceId) || !isValidId(clickId)) {
    return json(res, 400, { error: 'invalid_params' });
  }

  // v1.59: idempotent per click_id. The app PRE-PINGS /go before
  // opening the ad popup, then the popup's WebView loads the SAME
  // URL — same click_id, same device. A replay must 302 again
  // WITHOUT touching the rate limit and WITHOUT re-logging (ts
  // and credited are left exactly as they were), so the second
  // load can never 429 and the click can never be re-dated.
  // A record for a DIFFERENT device is a 400: a click_id belongs
  // to exactly one device.
  const clickKey = 'cp:click:' + clickId;
  const existingRaw = await redis.get(clickKey);
  if (existingRaw) {
    try {
      const ex = JSON.parse(existingRaw);
      if (ex && typeof ex.device_id === 'string') {
        if (ex.device_id === deviceId) {
          res.statusCode = 302;
          res.setHeader('Location', smartlink);
          return res.end();
        }
        return json(res, 400, { error: 'invalid_params' });
      }
      // No usable device_id: fall through and overwrite it.
    } catch {
      // Corrupt record: fall through and overwrite it.
    }
  }

  const now = Date.now();
  const lastKey = 'cp:lastclick:' + deviceId;
  const last = await redis.get(lastKey);
  if (last !== null && now - parseInt(last, 10) < C.CLICK_RATE_LIMIT_SEC * 1000) {
    return json(res, 429, { error: 'too_fast' });
  }

  const rec = { device_id: deviceId, ts: now, credited: 0 };
  await redis.set(clickKey, JSON.stringify(rec), { ex: C.CLICK_TTL_SEC });
  await redis.set(lastKey, String(now), { ex: 120 });

  res.statusCode = 302;
  res.setHeader('Location', smartlink);
  return res.end();
};
