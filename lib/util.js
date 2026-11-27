// lib/util.js — small shared helpers for the handlers.

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(obj));
}

// Vercel parses JSON POST bodies into req.body; be defensive about strings
// or missing bodies (local tests, curl without a content-type, ...).
function readBody(req) {
  const b = req.body;
  if (b === undefined || b === null) return {};
  if (typeof b === 'string') {
    try {
      return JSON.parse(b);
    } catch {
      return {};
    }
  }
  if (typeof b === 'object') return b;
  return {};
}

// device_id / click_id / tx_id: 1-128 chars, letters/digits/_/-, starts alnum.
// The app generates: device_id = UUID, click_id = device + "-" + ts + "-" + hex,
// tx_id = device + "-" + uuid. Reject anything else.
function isValidId(s) {
  return (
    typeof s === 'string' &&
    s.length >= 1 &&
    s.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(s)
  );
}

// Where the device_id may arrive, in priority order:
//   1. JSON body (credit/spend) or query string (balance/go)
//   2. X-Device-Id header — the Android app sends the device_id on
//      EVERY points call as a header, and its balance/credit/spend
//      calls carry it ONLY there (no query/body field). The header
//      fallback is what makes the shipped v1.52 app work; without it
//      balance/credit/spend all 400 and the app silently gets nothing.
function deviceIdFrom(req, body) {
  if (body && typeof body.device_id === 'string' && body.device_id) {
    return body.device_id;
  }
  if (req.query && typeof req.query.device_id === 'string' && req.query.device_id) {
    return req.query.device_id;
  }
  const h = req.headers || {};
  const v = h['x-device-id'] || h['X-Device-Id'];
  return typeof v === 'string' ? v : '';
}

// UTC calendar day, used for the daily credit cap key.
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

module.exports = { json, readBody, isValidId, todayStr, deviceIdFrom };
