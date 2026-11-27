// api/balance.js — GET /api/balance?device_id=...
// Header: Authorization: Bearer <token>
// Returns { balance_tenths }. 401 without a valid token for that device.
// Unknown devices (never registered) have no token, so they 401 as well.

const { redis } = require('../lib/redis');
const { verifyAuth } = require('../lib/auth');
const { json, isValidId } = require('../lib/util');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
  const deviceId = req.query && req.query.device_id;
  if (!isValidId(deviceId)) return json(res, 400, { error: 'invalid_device_id' });
  const auth = await verifyAuth(req, deviceId);
  if (!auth.ok) return json(res, auth.status, { error: auth.error });

  const bal = await redis.get('cp:bal:' + deviceId);
  return json(res, 200, { balance_tenths: bal === null ? 0 : parseInt(bal, 10) || 0 });
};
