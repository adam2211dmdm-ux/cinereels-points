// api/spend.js — POST /api/spend
// Body: { device_id, amount_tenths, tx_id }   Header: Authorization: Bearer <token>
// Deducts amount_tenths from the device balance if sufficient.
// Idempotent by tx_id: the result is stored under cp:tx:{tx_id} (TTL 7 days);
// a repeated tx_id returns the stored result WITHOUT deducting again.
// (Note: an "insufficient" result is also cached — retry with a NEW tx_id
// after topping up. tx_id should be globally unique: prefix it with device_id.)
// Success: { ok: true, balance_tenths }.  Failure: { ok: false, reason:
// "insufficient", balance_tenths }. amount_tenths must be a positive integer.
// Concurrency: a short per-device lock (SET NX, 10s TTL) serialises spends
// so two concurrent spends cannot both pass the balance check and overdraw.
// The lock is released with a plain DEL; with a 10s TTL and millisecond-long
// critical sections the stale-lock risk is negligible (see README).

const crypto = require('node:crypto');
const { redis } = require('../lib/redis');
const { verifyAuth } = require('../lib/auth');
const { json, readBody, isValidId, deviceIdFrom } = require('../lib/util');
const C = require('../lib/constants');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
  const body = readBody(req);
  const deviceId = deviceIdFrom(req, body);
  const txId = body.tx_id;
  const amount = body.amount_tenths;
  if (!isValidId(deviceId) || !isValidId(txId)) {
    return json(res, 400, { error: 'invalid_params' });
  }
  if (!Number.isInteger(amount) || amount <= 0 || amount > C.MAX_BALANCE_TENTHS) {
    return json(res, 400, { error: 'invalid_amount' });
  }
  const auth = await verifyAuth(req, deviceId);
  if (!auth.ok) return json(res, auth.status, { error: auth.error });

  const lockKey = 'cp:lock:spend:' + deviceId;
  const lockVal = crypto.randomBytes(8).toString('hex');
  let locked = false;
  for (let i = 0; i < 3; i++) {
    if ((await redis.set(lockKey, lockVal, { nx: true, ex: C.SPEND_LOCK_TTL_SEC })) === 'OK') {
      locked = true;
      break;
    }
    await sleep(25);
  }
  if (!locked) return json(res, 429, { error: 'busy' });

  try {
    const txKey = 'cp:tx:' + txId;
    const cached = await redis.get(txKey);
    if (cached) {
      try {
        return json(res, 200, JSON.parse(cached));
      } catch {
        // Corrupt cache entry: fall through and recompute.
      }
    }
    const balRaw = await redis.get('cp:bal:' + deviceId);
    const balance = balRaw === null ? 0 : parseInt(balRaw, 10) || 0;
    let result;
    if (balance >= amount) {
      const newBal = await redis.incrBy('cp:bal:' + deviceId, -amount);
      result = { ok: true, balance_tenths: newBal };
    } else {
      result = { ok: false, reason: 'insufficient', balance_tenths: balance };
    }
    await redis.set(txKey, JSON.stringify(result), { ex: C.TX_TTL_SEC });
    return json(res, 200, result);
  } finally {
    await redis.del(lockKey);
  }
};
