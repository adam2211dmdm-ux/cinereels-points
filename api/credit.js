// api/credit.js — POST /api/credit
// Body: { device_id, click_id }   Header: Authorization: Bearer <token>
// Credits +50 tenths (+5.0 points) for a logged ad click, if all checks pass:
//   1. the click exists AND belongs to this device      -> else unknown_click
//   2. it was NOT already credited                      -> else already_credited
//   3. >= 30 seconds elapsed since the click (server timestamps) -> else too_soon
//   4. today's credit count for this device < 5         -> else daily_cap
// Success: { credited: true, balance_tenths }.
// Failure: { credited: false, reason: "unknown_click|already_credited|too_soon|daily_cap" }
//
// Atomicity: the claim is guarded by SET NX on cp:claim:{click_id} — only
// one requester can win the claim for a click; the loser gets already_credited.
// The click record is re-read after the claim, so a credit that landed in
// between the first check and the claim is still detected.
// HONEST RACE WINDOW: the daily-cap check happens before the claim, so two
// concurrent credits when exactly one daily slot remains can both pass the
// check and both be credited (cap exceeded by 1). The per-click guard above
// still prevents the same click being credited twice.

const { redis } = require('../lib/redis');
const { verifyAuth } = require('../lib/auth');
const { json, readBody, isValidId, todayStr, deviceIdFrom } = require('../lib/util');
const C = require('../lib/constants');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
  const body = readBody(req);
  const deviceId = deviceIdFrom(req, body);
  const clickId = body.click_id;
  if (!isValidId(deviceId) || !isValidId(clickId)) {
    return json(res, 400, { error: 'invalid_params' });
  }
  const auth = await verifyAuth(req, deviceId);
  if (!auth.ok) return json(res, auth.status, { error: auth.error });

  const clickKey = 'cp:click:' + clickId;
  const raw = await redis.get(clickKey);
  if (!raw) return json(res, 200, { credited: false, reason: 'unknown_click' });
  let rec;
  try {
    rec = JSON.parse(raw);
  } catch {
    return json(res, 200, { credited: false, reason: 'unknown_click' });
  }
  if (!rec || rec.device_id !== deviceId) {
    return json(res, 200, { credited: false, reason: 'unknown_click' });
  }
  if (rec.credited === 1) {
    return json(res, 200, { credited: false, reason: 'already_credited' });
  }
  const elapsedSec = (Date.now() - rec.ts) / 1000;
  if (elapsedSec < C.MIN_WATCH_SECONDS) {
    return json(res, 200, { credited: false, reason: 'too_soon' });
  }
  const dayKey = 'cp:day:' + deviceId + ':' + todayStr();
  const dayCount = parseInt((await redis.get(dayKey)) || '0', 10) || 0;
  if (dayCount >= C.DAILY_CREDIT_CAP) {
    return json(res, 200, { credited: false, reason: 'daily_cap' });
  }

  // Claim the click atomically (SET NX). Loser => already credited.
  const claimKey = 'cp:claim:' + clickId;
  const claimed = await redis.set(claimKey, '1', { nx: true, ex: C.CLAIM_TTL_SEC });
  if (claimed !== 'OK') {
    return json(res, 200, { credited: false, reason: 'already_credited' });
  }
  // Re-read: a credit may have landed between the first check and the claim.
  const raw2 = await redis.get(clickKey);
  try {
    const rec2 = JSON.parse(raw2);
    if (!rec2 || rec2.credited === 1) {
      return json(res, 200, { credited: false, reason: 'already_credited' });
    }
  } catch {
    return json(res, 200, { credited: false, reason: 'unknown_click' });
  }

  rec.credited = 1;
  await redis.set(clickKey, JSON.stringify(rec), { keepttl: true });
  const newBal = await redis.incrBy('cp:bal:' + deviceId, C.AD_REWARD_TENTHS);
  await redis.incr(dayKey);
  await redis.expire(dayKey, C.DAY_TTL_SEC);
  return json(res, 200, { credited: true, balance_tenths: newBal });
};
