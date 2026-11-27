// lib/redis.js — Upstash Redis via its REST API (serverless-safe: plain fetch,
// no persistent connections), with an in-memory fallback for local dev/test.
//
// Env vars (read once at module load):
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
// If either is missing the in-memory fallback is used and a warning is logged.
// WARNING: the fallback does NOT persist — on Vercel each serverless instance
// has its own empty store, so it is dev/test only. Set the Upstash vars in
// production (Vercel Marketplace -> Upstash adds them automatically).

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const useUpstash = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

if (!useUpstash) {
  console.warn(
    '[points-server] UPSTASH_REDIS_REST_URL/TOKEN not set — using in-memory store ' +
      '(dev/test only, does NOT persist on Vercel).'
  );
}

// ---------------- in-memory store (dev/test only) ----------------
// key -> { value: string, expiresAt: number|null (epoch ms) }
const mem = new Map();

function memGetEntry(key) {
  const e = mem.get(key);
  if (!e) return null;
  if (e.expiresAt !== null && Date.now() > e.expiresAt) {
    mem.delete(key);
    return null;
  }
  return e;
}

function memSet(key, value, opts) {
  opts = opts || {};
  const existing = memGetEntry(key);
  if (opts.nx && existing) return null;
  let expiresAt = null;
  if (opts.ex) expiresAt = Date.now() + opts.ex * 1000;
  else if (opts.keepttl && existing) expiresAt = existing.expiresAt;
  mem.set(key, { value: String(value), expiresAt });
  return 'OK';
}

function memIncrBy(key, n) {
  const e = memGetEntry(key);
  const cur = e ? parseInt(e.value, 10) || 0 : 0;
  const next = cur + n;
  // Redis INCRBY preserves the key's TTL.
  mem.set(key, { value: String(next), expiresAt: e ? e.expiresAt : null });
  return next;
}

// ---------------- Upstash REST ----------------
async function upstashCmd(args) {
  const res = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + UPSTASH_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  const data = await res.json();
  if (data && data.error) throw new Error('upstash: ' + data.error);
  return data ? data.result : null;
}

class Store {
  constructor() {
    this.isUpstash = useUpstash;
  }

  async get(key) {
    if (this.isUpstash) {
      const r = await upstashCmd(['GET', key]);
      return r === null || r === undefined ? null : String(r);
    }
    const e = memGetEntry(key);
    return e ? e.value : null;
  }

  // opts: { ex?: seconds, nx?: bool, keepttl?: bool }
  // Returns 'OK' or null (null = NX condition failed).
  async set(key, value, opts) {
    opts = opts || {};
    if (this.isUpstash) {
      const args = ['SET', key, String(value)];
      if (opts.ex) args.push('EX', String(opts.ex));
      if (opts.nx) args.push('NX');
      if (opts.keepttl) args.push('KEEPTTL');
      const r = await upstashCmd(args);
      return r === null || r === undefined ? null : String(r);
    }
    return memSet(key, value, opts);
  }

  async incrBy(key, n) {
    if (this.isUpstash) {
      const r = await upstashCmd(['INCRBY', key, String(n)]);
      return typeof r === 'number' ? r : parseInt(r, 10);
    }
    return memIncrBy(key, n);
  }

  async incr(key) {
    return this.incrBy(key, 1);
  }

  async del(key) {
    if (this.isUpstash) {
      const r = await upstashCmd(['DEL', key]);
      return typeof r === 'number' ? r : parseInt(r, 10) || 0;
    }
    return mem.delete(key) ? 1 : 0;
  }

  async expire(key, sec) {
    if (this.isUpstash) {
      const r = await upstashCmd(['EXPIRE', key, String(sec)]);
      return r === 1 || r === '1' ? 1 : 0;
    }
    const e = memGetEntry(key);
    if (!e) return 0;
    e.expiresAt = Date.now() + sec * 1000;
    return 1;
  }
}

// Singleton: every handler shares one store (and, in fallback mode, one Map).
const redis = new Store();

module.exports = { redis, Store };
