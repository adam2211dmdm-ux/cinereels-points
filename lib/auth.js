// lib/auth.js — Bearer token verification.
// Tokens are issued by POST /api/register. Only the SHA-256 hash is stored
// in Redis (cp:tok:{device_id}); the raw token is returned to the app once
// and never stored anywhere server-side.

const crypto = require('node:crypto');
const { redis } = require('./redis');

function sha256Hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function parseBearer(req) {
  const h = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (!h || typeof h !== 'string') return null;
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

// Verifies that the Bearer token matches the stored hash for deviceId.
// Returns { ok: true } or { ok: false, status: 401, error: 'unauthorized' }.
async function verifyAuth(req, deviceId) {
  const token = parseBearer(req);
  if (!token || !deviceId) return { ok: false, status: 401, error: 'unauthorized' };
  const stored = await redis.get('cp:tok:' + deviceId);
  if (!stored) return { ok: false, status: 401, error: 'unauthorized' };
  const a = Buffer.from(sha256Hex(token), 'utf8');
  const b = Buffer.from(stored, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  return { ok: true };
}

module.exports = { sha256Hex, parseBearer, verifyAuth };
