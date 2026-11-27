// test/local-test.cjs — local end-to-end test for the points server.
// Uses the in-memory Redis fallback (do NOT set UPSTASH_* env vars).
// Run:  node test/local-test.cjs        (or: npm test)
// Covers: register + duplicate 409, balance 0 + 401s, /go 302 + rate limit,
// credit too_soon / after 30s / already_credited / unknown_click / daily cap,
// spend ok / insufficient / tx_id replay (no double deduction), invalid amounts,
// /go without SMARTLINK_URL -> 500.
//
// The click timestamps are faked directly in the store (test-only) to simulate
// the 30-second wait — the test never actually sleeps 30s.

process.env.SMARTLINK_URL = 'https://uplcm.com/4/12363574';

const register = require('../api/register');
const balance = require('../api/balance');
const credit = require('../api/credit');
const spend = require('../api/spend');
const go = require('../api/go');
const { redis } = require('../lib/redis');

let passed = 0;
let failed = 0;

function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log('PASS ' + name);
  } else {
    failed++;
    console.log('FAIL ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : ''));
  }
}

function mockReq(opts) {
  return {
    method: opts.method || 'GET',
    headers: opts.headers || {},
    query: opts.query || {},
    body: opts.body,
  };
}

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(data) {
      this.body = data === undefined ? '' : data;
      return this;
    },
  };
  return res;
}

async function call(handler, opts) {
  const req = mockReq(opts);
  const res = mockRes();
  await handler(req, res);
  let parsed = null;
  try {
    parsed = res.body ? JSON.parse(res.body) : null;
  } catch {
    parsed = null;
  }
  return { status: res.statusCode, headers: res.headers, body: parsed, raw: res.body };
}

(async () => {
  const device = 'dev-test-001';

  // 1. register -> 200 + 32-hex token
  let r = await call(register, { method: 'POST', body: { device_id: device } });
  check('register returns 200 + 32-hex token', r.status === 200 && typeof r.body.token === 'string' && /^[0-9a-f]{32}$/.test(r.body.token), r);
  const token = r.body.token;
  const auth = { authorization: 'Bearer ' + token };

  // 2. duplicate register -> 409
  r = await call(register, { method: 'POST', body: { device_id: device } });
  check('duplicate register -> 409 already_registered', r.status === 409 && r.body.error === 'already_registered', r);

  // 3. balance without token / wrong token -> 401
  r = await call(balance, { method: 'GET', query: { device_id: device } });
  check('balance without token -> 401', r.status === 401, r);
  r = await call(balance, { method: 'GET', headers: { authorization: 'Bearer deadbeefdeadbeefdeadbeefdeadbeef' }, query: { device_id: device } });
  check('balance with wrong token -> 401', r.status === 401, r);

  // 4. balance 0
  r = await call(balance, { method: 'GET', headers: auth, query: { device_id: device } });
  check('balance with token -> 0', r.status === 200 && r.body.balance_tenths === 0, r);

  // 5. /go logs + redirects to SMARTLINK_URL
  const click1 = device + '-1-abc123';
  r = await call(go, { method: 'GET', query: { device_id: device, click_id: click1 } });
  check('/go -> 302 to SMARTLINK_URL', r.status === 302 && r.headers.location === 'https://uplcm.com/4/12363574', r);

  // 6. /go rate limit: second click within 60s -> 429
  r = await call(go, { method: 'GET', query: { device_id: device, click_id: device + '-2-abc123' } });
  check('/go second click within 60s -> 429 too_fast', r.status === 429 && r.body.error === 'too_fast', r);

  // 7. credit too soon (<30s)
  r = await call(credit, { method: 'POST', headers: auth, body: { device_id: device, click_id: click1 } });
  check('credit <30s -> too_soon', r.status === 200 && r.body.credited === false && r.body.reason === 'too_soon', r);

  // 8. fake the click timestamp to 31s ago, credit -> true, balance 50
  const raw = await redis.get('cp:click:' + click1);
  const rec = JSON.parse(raw);
  rec.ts = Date.now() - 31000;
  await redis.set('cp:click:' + click1, JSON.stringify(rec), { keepttl: true });
  r = await call(credit, { method: 'POST', headers: auth, body: { device_id: device, click_id: click1 } });
  check('credit after 30s -> true, balance 50', r.status === 200 && r.body.credited === true && r.body.balance_tenths === 50, r);

  // 9. credit same click again -> already_credited
  r = await call(credit, { method: 'POST', headers: auth, body: { device_id: device, click_id: click1 } });
  check('credit same click again -> already_credited', r.body.credited === false && r.body.reason === 'already_credited', r);

  // 10. spend 35 (tx-001) -> ok, balance 15
  r = await call(spend, { method: 'POST', headers: auth, body: { device_id: device, amount_tenths: 35, tx_id: 'tx-001' } });
  check('spend 35 (tx-001) -> ok, balance 15', r.status === 200 && r.body.ok === true && r.body.balance_tenths === 15, r);

  // 11. spend 35 (tx-002) -> insufficient, balance 15
  r = await call(spend, { method: 'POST', headers: auth, body: { device_id: device, amount_tenths: 35, tx_id: 'tx-002' } });
  check('spend 35 (tx-002) -> insufficient, balance 15', r.body.ok === false && r.body.reason === 'insufficient' && r.body.balance_tenths === 15, r);

  // 12. replay tx-001 -> stored ok result, no second deduction
  r = await call(spend, { method: 'POST', headers: auth, body: { device_id: device, amount_tenths: 35, tx_id: 'tx-001' } });
  check('replay tx-001 -> stored ok result, no double deduction', r.body.ok === true && r.body.balance_tenths === 15, r);
  r = await call(balance, { method: 'GET', headers: auth, query: { device_id: device } });
  check('balance still 15 after replay', r.body.balance_tenths === 15, r);

  // 13. invalid amounts -> 400
  r = await call(spend, { method: 'POST', headers: auth, body: { device_id: device, amount_tenths: 0, tx_id: 'tx-003' } });
  check('spend amount 0 -> 400', r.status === 400, r);
  r = await call(spend, { method: 'POST', headers: auth, body: { device_id: device, amount_tenths: 3.5, tx_id: 'tx-004' } });
  check('spend amount 3.5 (non-integer) -> 400', r.status === 400, r);
  r = await call(spend, { method: 'POST', headers: auth, body: { device_id: device, amount_tenths: -35, tx_id: 'tx-005' } });
  check('spend amount -35 -> 400', r.status === 400, r);

  // 14. credit unknown click -> unknown_click
  r = await call(credit, { method: 'POST', headers: auth, body: { device_id: device, click_id: 'no-such-click' } });
  check('credit unknown click -> unknown_click', r.body.credited === false && r.body.reason === 'unknown_click', r);

  // 15. credit with wrong token -> 401
  r = await call(credit, { method: 'POST', headers: { authorization: 'Bearer 00000000000000000000000000000000' }, body: { device_id: device, click_id: click1 } });
  check('credit with wrong token -> 401', r.status === 401, r);

  // 16. daily cap: 1 credit already today; add 4 more (direct click records,
  //     ts 31s ago), then the 6th -> daily_cap. Balance: 15 + 4*50 = 215.
  for (let i = 2; i <= 5; i++) {
    const cid = device + '-cap-' + i;
    await redis.set('cp:click:' + cid, JSON.stringify({ device_id: device, ts: Date.now() - 31000, credited: 0 }), { ex: 86400 });
    r = await call(credit, { method: 'POST', headers: auth, body: { device_id: device, click_id: cid } });
    check('daily-cap credit ' + i + ' of 5 -> true', r.body.credited === true, r);
  }
  const cid6 = device + '-cap-6';
  await redis.set('cp:click:' + cid6, JSON.stringify({ device_id: device, ts: Date.now() - 31000, credited: 0 }), { ex: 86400 });
  r = await call(credit, { method: 'POST', headers: auth, body: { device_id: device, click_id: cid6 } });
  check('6th credit today -> daily_cap', r.body.credited === false && r.body.reason === 'daily_cap', r);
  r = await call(balance, { method: 'GET', headers: auth, query: { device_id: device } });
  check('balance after 4 more credits -> 215', r.body.balance_tenths === 215, r);

  // 17. /go without SMARTLINK_URL -> 500
  const saved = process.env.SMARTLINK_URL;
  delete process.env.SMARTLINK_URL;
  r = await call(go, { method: 'GET', query: { device_id: 'dev-test-002', click_id: 'x-1' } });
  check('/go without SMARTLINK_URL -> 500 smartlink_not_configured', r.status === 500 && r.body.error === 'smartlink_not_configured', r);
  process.env.SMARTLINK_URL = saved;

  // 18. register with bad device_id -> 400
  r = await call(register, { method: 'POST', body: { device_id: '' } });
  check('register with empty device_id -> 400', r.status === 400, r);

  // 19. THE APP'S EXACT CALL PATTERN (v1.52 shipped bug, 2026-11-27):
  //     the Android app sends device_id ONLY as the X-Device-Id header
  //     on balance/credit/spend (no query param, no body field). The
  //     server used to 400 all three, so the dialog stayed on
  //     "loading balance" and watched ads credited nothing, silently.
  //     These tests must keep passing — they are the regression net.
  const appDevice = 'dev-test-app-001';
  r = await call(register, { method: 'POST', body: { device_id: appDevice } });
  check('app-pattern: register -> 200', r.status === 200 && typeof r.body.token === 'string', r);
  const appToken = r.body.token;
  const appAuth = { authorization: 'Bearer ' + appToken, 'x-device-id': appDevice };
  r = await call(balance, { method: 'GET', headers: appAuth });
  check('app-pattern: balance header-only -> 200, 0', r.status === 200 && r.body.balance_tenths === 0, r);
  const appClick = appDevice + '-click-1';
  r = await call(go, { method: 'GET', query: { device_id: appDevice, click_id: appClick } });
  check('app-pattern: /go -> 302', r.status === 302, r);
  r = await call(credit, { method: 'POST', headers: appAuth, body: { click_id: appClick } });
  check('app-pattern: credit header-only, <30s -> too_soon', r.status === 200 && r.body.credited === false && r.body.reason === 'too_soon', r);
  await redis.set('cp:click:' + appClick, JSON.stringify({ device_id: appDevice, ts: Date.now() - 31000, credited: 0 }), { ex: 86400 });
  r = await call(credit, { method: 'POST', headers: appAuth, body: { click_id: appClick } });
  check('app-pattern: credit header-only, >30s -> true, 50', r.status === 200 && r.body.credited === true && r.body.balance_tenths === 50, r);
  r = await call(spend, { method: 'POST', headers: appAuth, body: { amount_tenths: 35, tx_id: appDevice + '-tx-1' } });
  check('app-pattern: spend header-only -> ok, 15', r.status === 200 && r.body.ok === true && r.body.balance_tenths === 15, r);

  // 20. IDEMPOTENT /go (v1.59): the app pre-pings /go before opening
  //     the popup, then the popup's WebView loads the SAME URL —
  //     same click_id, same device. A replay must 302 again without
  //     touching the rate limit or re-logging (ts unchanged, single
  //     record), even inside the 60s window; a different device
  //     reusing the click_id is a 400.
  const goDevice = 'dev-test-go-001';
  const goClick = goDevice + '-click-1';
  r = await call(go, { method: 'GET', query: { device_id: goDevice, click_id: goClick } });
  check('idempotent /go: first call -> 302', r.status === 302, r);
  const goRec1 = JSON.parse(await redis.get('cp:click:' + goClick));
  check('idempotent /go: record logged, device + ts + credited 0',
    goRec1 && goRec1.device_id === goDevice && typeof goRec1.ts === 'number' && goRec1.credited === 0, goRec1);
  r = await call(go, { method: 'GET', query: { device_id: goDevice, click_id: goClick } });
  check('idempotent /go: replay same click_id -> 302 (no 429 inside 60s)', r.status === 302, r);
  const goRec2 = JSON.parse(await redis.get('cp:click:' + goClick));
  check('idempotent /go: replay leaves ts unchanged (no re-log)',
    goRec2 && goRec2.ts === goRec1.ts && goRec2.credited === 0, { before: goRec1.ts, after: goRec2.ts });
  r = await call(go, { method: 'GET', query: { device_id: goDevice, click_id: goClick } });
  check('idempotent /go: second replay -> still 302', r.status === 302, r);
  r = await call(go, { method: 'GET', query: { device_id: goDevice, click_id: goDevice + '-click-2' } });
  check('idempotent /go: NEW click within 60s of first -> still 429 (rate limit untouched by replay)', r.status === 429 && r.body.error === 'too_fast', r);
  r = await call(go, { method: 'GET', query: { device_id: 'dev-test-go-002', click_id: goClick } });
  check('idempotent /go: different device + same click_id -> 400 invalid_params', r.status === 400 && r.body.error === 'invalid_params', r);

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
