// lib/constants.js — shared contract values for the CineReels points server.
// All point amounts are stored in TENTHS (int) to avoid float rounding:
//   5.0 points  = 50 tenths,  3.5 points = 35 tenths.
module.exports = {
  AD_REWARD_TENTHS: 50, // +5.0 points per ad credit
  EPISODE_COST_TENTHS: 35, // 3.5 points per episode (the app sends this as amount_tenths)
  DAILY_CREDIT_CAP: 5, // max ad credits per device per day (UTC)
  MIN_WATCH_SECONDS: 30, // min seconds between /api/go click and /api/credit
  CLICK_TTL_SEC: 86400, // click records live 24h
  DAY_TTL_SEC: 172800, // daily counters live 48h (covers timezone edge)
  TX_TTL_SEC: 604800, // spend idempotency records live 7 days
  CLICK_RATE_LIMIT_SEC: 60, // min seconds between /api/go clicks per device
  CLAIM_TTL_SEC: 300, // click-claim guard lives 5 min
  SPEND_LOCK_TTL_SEC: 10, // per-device spend lock lives 10s
  MAX_BALANCE_TENTHS: 100000, // sanity cap: 10,000 points (never reached in practice)
};
