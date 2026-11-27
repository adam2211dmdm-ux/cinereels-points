// api/register.js — POST /api/register
// Body: { device_id }
// Issues a per-device Bearer token. The raw token is returned ONCE; only its
// SHA-256 hash is stored (cp:tok:{device_id}). If the device_id is already
// registered, returns 409 { error: "already_registered" } — the app keeps the
// token it already has. A reinstall generates a new device_id and starts at 0.

const crypto = require('node:crypto');
const { redis } = require('../lib/redis');
const { sha256Hex } = require('../lib/auth');
const { json, readBody, isValidId } = require('../lib/util');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
  const body = readBody(req);
  const deviceId = body.device_id;
  if (!isValidId(deviceId)) return json(res, 400, { error: 'invalid_device_id' });

  const tokKey = 'cp:tok:' + deviceId;
  const existing = await redis.get(tokKey);
  if (existing) return json(res, 409, { error: 'already_registered' });

  const token = crypto.randomBytes(16).toString('hex'); // 32 hex chars
  // SET NX: if two registers race for the same device_id, only one wins.
  const claimed = await redis.set(tokKey, sha256Hex(token), { nx: true });
  if (claimed !== 'OK') return json(res, 409, { error: 'already_registered' });

  return json(res, 200, { token });
};
