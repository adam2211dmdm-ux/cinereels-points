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

// UTC calendar day, used for the daily credit cap key.
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

module.exports = { json, readBody, isValidId, todayStr };
