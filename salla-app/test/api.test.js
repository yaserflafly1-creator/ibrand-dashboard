import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { __clearMemo, syncAll } from '../src/worker.js';
import { makeD1, makeKV } from './helpers.js';
import { ensureSchema, upsertDays, upsertInventory, setMeta, upsertOrderRows, setAttr } from '../src/db.js';
import { emptyDay, addOrder, roundDay } from '../src/agg.js';
import { normalizeOrder } from '../src/salla.js';
import { clearPriceCache, riyadhDay } from '../src/sync.js';

const tokens = JSON.stringify({ access_token: 'AT', refresh_token: 'RT', expires_at: Date.now() + 3600e3 });
const mkEnv = () => ({ SALLA_APP_ID: '9451629279', SALLA_INTROSPECT_URL: 'https://i.test/introspect', SALLA_API_BASE: 'https://api.test', DB: makeD1(), TOKENS: makeKV({ 'merchant:346539387': tokens }), SYNC_BUDGET: '40' });
const ok = (data, pagination) => new Response(JSON.stringify({ status: 200, success: true, data, pagination }), { headers: { 'content-type': 'application/json' } });
const good = { merchant_id: 346539387, user_id: 1, exp: '2999-01-01T00:00:00Z' };
const auth = { headers: { authorization: 'Bearer tok' } };
const get = (env, path) => worker.fetch(new Request('https://x.test' + path, auth), env);

function mockFetch(introspect, routes = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push([u, init]);
    if (u.startsWith('https://i.test/introspect')) return introspect ? ok(undefined) && new Response(JSON.stringify({ status: 200, success: true, data: introspect }), { headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 401 });
    for (const [prefix, fn] of Object.entries(routes)) if (u.startsWith('https://api.test' + prefix)) return fn(u, init);
    throw new Error('unexpected fetch ' + u);
  };
  return calls;
}
beforeEach(() => { __clearMemo(); clearPriceCache(); });

const seedDay = async (env, day, orders) => {
  await ensureSchema(env.DB);
  const d = emptyDay(day);
  for (const o of orders) addOrder(d, normalizeOrder({ id: 1, reference_id: 1, total: { amount: o.t }, date: { date: `${day} ${o.h || 10}:00:00.000000` }, status: { slug: o.s || 'completed' },
    items: o.items || [{ name: 'Dress', quantity: 1 }], payment_method: 'mada', customer: { id: 1, city: 'جدة' }, source: 'store' }));
  await upsertDays(env.DB, '346539387', [roundDay(d)]);
};

test('summary: current vs previous period from daily aggregates; auth enforced', async () => {
  const env = mkEnv(); mockFetch(good);
  await seedDay(env, '2026-10-10', [{ t: 100 }, { t: 50, s: 'canceled' }]);
  await seedDay(env, '2026-10-11', [{ t: 200 }]);
  await seedDay(env, '2026-10-12', [{ t: 300 }, { t: 100 }]);
  await setMeta(env.DB, '346539387', 'state', { currency: 'SAR', backfillDone: true, invDoneOnce: true });
  const j = await (await get(env, '/api/summary?from=2026-10-11&to=2026-10-12')).json();
  assert.deepEqual([j.cur.revenue, j.cur.orders, j.cur.valid, j.cur.aov], [600, 3, 3, 200]);
  assert.deepEqual([j.prev.revenue, j.prev.orders, j.prev.lost], [100, 2, 1]);   // 9–10 أكتوبر
  assert.deepEqual(j.series.map((x) => x.slice(0, 3)), [['2026-10-11', 1, 200], ['2026-10-12', 2, 400]]);
  assert.deepEqual(j.series[0].slice(3), [0, 0, 0, 0]);
  assert.deepEqual([j.cur.lostDetail.canceled.count, j.cur.lostDetail.refunded.count], [0, 0]);
  assert.equal(j.cur.products[0].name, 'Dress');
  assert.equal(j.sync.oldest, '2026-10-10'); assert.equal(j.sync.backfillDone, true);
  assert.equal((await worker.fetch(new Request('https://x.test/api/summary?from=x&to=y', auth), env)).status, 400);
  assert.equal((await worker.fetch(new Request('https://x.test/api/summary?from=2020-01-01&to=2026-10-12', auth), env)).status, 400);
  mockFetch({ ...good, merchant_id: 999 });
  __clearMemo();
  assert.equal((await get(env, '/api/summary?from=2026-10-11&to=2026-10-12')).status, 403);
  mockFetch(null); __clearMemo();
  assert.equal((await get(env, '/api/summary?from=2026-10-11&to=2026-10-12')).status, 401);
});

test('introspection: rejects other-app and expired tokens; result is cached briefly', async () => {
  const env = mkEnv();
  for (const data of [{ ...good, app_id: 1 }, { ...good, exp: '2000-01-01T00:00:00Z' }]) {
    mockFetch(data); __clearMemo();
    assert.equal((await get(env, '/api/recent')).status, 401);
  }
  const c2 = mockFetch(good, { '/orders': () => ok([], { totalPages: 1 }), '/coupons': () => ok([], { totalPages: 1 }) }); __clearMemo();
  await get(env, '/api/recent'); await get(env, '/api/coupons');
  assert.equal(c2.filter(([u]) => u.startsWith('https://i.test')).length, 1);   // نفس التوكن: تحقق واحد
});

test('recent: 30 newest orders, priced from inventory table, drafts and unpaid skipped', async () => {
  const env = mkEnv(); await ensureSchema(env.DB);
  await upsertInventory(env.DB, '346539387', 1, [{ id: 1, skuId: 0, name: 'Dress', price: 45, img: 'i.png', qty: 3, sold: 1, unlimited: false }]);
  const calls = mockFetch(good, { '/orders': () => ok([
    { id: 1, reference_id: 11, total: { amount: 90 }, date: { date: '2026-10-12 10:00:00.000000' }, status: { slug: 'completed' }, items: [{ name: 'Dress', quantity: 2 }], customer: { full_name: 'سارة' } },
    { id: 2, reference_id: 12, total: { amount: 50 }, date: { date: '2026-10-12 09:00:00.000000' }, status: { slug: 'payment_pending' }, items: [] }], { totalPages: 1 }) });
  const j = await (await get(env, '/api/recent')).json();
  assert.equal(j.orders.length, 1);
  assert.deepEqual([j.orders[0].lines[0].price, j.orders[0].lines[0].img], [45, 'i.png']);
  const q = new URL(calls.find(([u]) => u.includes('/orders'))[0]).searchParams;
  assert.deepEqual([q.get('per_page'), q.get('sort_by')], ['30', 'created_at-desc']);
});

test('inventory: served from D1; coupons/customers/shipments from Salla', async () => {
  const env = mkEnv(); await ensureSchema(env.DB);
  await upsertInventory(env.DB, '346539387', 1, [{ id: 7, skuId: 1, name: 'A', price: 10, qty: 0, sold: 3, unlimited: false }]);
  await setMeta(env.DB, '346539387', 'state', { invDoneOnce: true, invUpdatedAt: 123 });
  const calls = mockFetch(good, {
    '/coupons': () => ok([{ id: 1, code: 'A', type: 'fixed', status: 'active', amount: { amount: 10 } }, { id: 2, code: 'B', status: 'deleted', amount: { amount: 5 } }], { totalPages: 1 }),
    '/shipments': () => ok([{ id: 's1', courier_name: 'SMSA', status: 'delivered' }, { id: 's2', courier_name: 'SMSA', status: 'lost' }], { totalPages: 1 })
  });
  const inv = await (await get(env, '/api/inventory')).json();
  assert.deepEqual([inv.items.length, inv.complete, inv.updatedAt], [1, true, 123]);
  assert.deepEqual((await (await get(env, '/api/coupons')).json()).coupons.map((c) => c.code), ['A']);
  assert.deepEqual(await (await get(env, '/api/customers?from=2026-10-01&to=2026-10-31')).json(), { total: 0, active: 0, fresh: 0, returning: 0, backfillDone: false, error: '' });   // العملاء من جدول cust_day، لا من سلة
  assert.equal((await get(env, '/api/customers?from=1&to=2')).status, 400);
  const sh = await (await get(env, '/api/shipments')).json();
  assert.deepEqual(sh.shipments.map((s) => [s.courier, s.group]), [['SMSA', 'delivered'], ['SMSA', 'failed']]);
  const q = new URL(calls.find(([u]) => u.includes('/shipments'))[0]).searchParams;
  assert.equal(q.get('to'), null); assert.equal(q.get('to_date'), riyadhDay(Date.now()));
});

test('cron: syncAll runs every installed merchant', async () => {
  const env = mkEnv();
  mockFetch(good, {
    '/products/quantities': () => ok([{ id: 1, name: 'Dress', quantity: 1, sold_quantity: 0, price: '10', unlimited_quantity: false }], { totalPages: 1 }),
    '/orders': () => ok([], { totalPages: 1 })
  });
  const out = await syncAll(env, Date.parse('2026-10-12T09:00:00Z'));
  assert.equal(out.length, 1);
  assert.ok(out[0][1].log.includes('inventory'), JSON.stringify(out));
});

test('missing Salla scope returns 403 (not 502)', async () => {
  const env = mkEnv();
  mockFetch(good, { '/shipments': () => new Response('{}', { status: 403 }) });
  assert.equal((await get(env, '/api/shipments')).status, 403);
  mockFetch(good, { '/shipments': () => new Response('{}', { status: 500 }) }); __clearMemo();
  assert.equal((await get(env, '/api/shipments')).status, 502);
});

test('summary includes campaign stats from stored order attribution', async () => {
  const env = mkEnv(); mockFetch(good); await ensureSchema(env.DB);
  const M = '346539387';
  await upsertOrderRows(env.DB, M, [
    { id: 1, day: '2026-10-12', status: 'completed', total: 100 }, { id: 2, day: '2026-10-12', status: 'completed', total: 50 },
    { id: 3, day: '2026-10-12', status: 'canceled', total: 70 }, { id: 4, day: '2026-10-12', status: 'shipping', total: 30 }]);
  await setAttr(env.DB, M, [{ id: 1, src: 'instagram', med: 'paid', camp: 'C1' }, { id: 2, src: '', med: '', camp: '' }, { id: 3, src: 'instagram', med: '', camp: 'C1' }]);
  const j = await (await get(env, '/api/summary?from=2026-10-12&to=2026-10-12')).json();
  const c = j.campaigns;
  assert.deepEqual(c.sources.map((x) => [x.k, x.orders, x.total]), [['instagram', 1, 100], ['', 1, 50]]);   // الملغي مستبعد
  assert.deepEqual(c.campaigns.map((x) => [x.src, x.camp, x.total]), [['instagram', 'C1', 100]]);
  assert.deepEqual([c.attributed, c.total], [2, 3]);                                                            // طلب الشحن بلا إسناد بعد
  assert.ok(c.since);
});

test('share links: create/list/revoke with embedded token; read-only summary via Share; expiry; no minting', async () => {
  const env = mkEnv(); mockFetch(good);
  await seedDay(env, '2026-10-10', [{ t: 100 }]);
  const call = (path, init = {}, hdr = auth.headers) => worker.fetch(new Request('https://x.test' + path, { ...init, headers: { ...hdr, ...(init.headers || {}) } }), env);
  const c = await (await call('/api/share', { method: 'POST', body: JSON.stringify({ label: 'شريك', days: 7 }) })).json();
  assert.match(c.id, /^[0-9a-f]{32}$/); assert.ok(c.url.endsWith('/?share=' + c.id));
  const sh = { authorization: 'Share ' + c.id };
  const s = await call('/api/summary?from=2026-10-10&to=2026-10-10', {}, sh);
  assert.equal(s.status, 200); assert.equal((await s.json()).cur.revenue, 100);
  assert.equal((await call('/api/inventory', {}, sh)).status, 200);
  assert.equal((await call('/api/recent', {}, sh)).status, 401);                    // الطلبات بأسماء العملاء: توكن سلة فقط
  assert.equal((await call('/api/share', { method: 'POST', body: '{}' }, sh)).status, 401); // الرابط لا يُنشئ روابط
  assert.equal((await (await call('/api/share')).json()).shares.length, 1);
  assert.equal((await call('/api/summary?from=2026-10-10&to=2026-10-10', {}, { authorization: 'Share ' + '0'.repeat(32) })).status, 401);
  await call('/api/share?id=' + c.id, { method: 'DELETE' });
  assert.equal((await call('/api/summary?from=2026-10-10&to=2026-10-10', {}, sh)).status, 401);
  const c2 = await (await call('/api/share', { method: 'POST', body: '{}' })).json();
  env.TOKENS.m.set('share:' + c2.id, JSON.stringify({ merchant: '346539387', exp: Date.now() - 1 }));
  assert.equal((await call('/api/summary?from=2026-10-10&to=2026-10-10', {}, { authorization: 'Share ' + c2.id })).status, 401);
});

test('export.csv: share-gated aggregate CSV reports for Google Sheets', async () => {
  const env = mkEnv(); mockFetch(good);
  await seedDay(env, '2026-10-10', [{ t: 100 }]);
  const call = (path, init = {}, hdr = auth.headers) => worker.fetch(new Request('https://x.test' + path, { ...init, headers: hdr }), env);
  const c = await (await call('/api/share', { method: 'POST', body: JSON.stringify({ days: 365 }) })).json();
  const url = (r) => `/api/export.csv?share=${c.id}&report=${r}&from=2026-10-10&to=2026-10-10`;
  const d = await call(url('daily'), {}, {});
  assert.equal(d.status, 200); assert.match(d.headers.get('content-type'), /text\/csv/);
  const buf = new Uint8Array(await d.arrayBuffer()), t = new TextDecoder().decode(buf);
  assert.ok(t.includes('2026-10-10,1,100')); assert.deepEqual([...buf.slice(0, 3)], [0xef, 0xbb, 0xbf]);   // BOM لعرض العربية صحيحاً
  for (const r of ['summary', 'products', 'categories', 'cancelled']) assert.equal((await call(url(r), {}, {})).status, 200);
  const st = await call(url('stocktake'), {}, {}); assert.equal(st.status, 200); assert.ok((await st.text()).includes('أولوية الجرد'));
  assert.equal((await call('/api/export.csv?report=daily', {}, {})).status, 401);
  assert.equal((await call(`/api/export.csv?share=${'0'.repeat(32)}&report=daily`, {}, {})).status, 401);
  assert.equal((await call(url('nope'), {}, {})).status, 400);
});

test('export.csv orders: per-order date + total only, valid orders by default', async () => {
  const env = mkEnv();
  const ord = (id, d, total, slug) => ({ id, reference_id: id, total: { amount: total }, date: { date: d + ':00.000000' }, status: { slug }, draft: false, customer: { id: 1, full_name: 'سري' }, items: [] });
  mockFetch(good, { '/orders': () => ok([ord(1, '2026-10-10 09:05', 100.5, 'completed'), ord(2, '2026-10-10 08:00', 40, 'canceled'), ord(3, '2026-10-09 23:59', 7, 'completed')], { totalPages: 1 }) });
  const call = (path, init = {}, hdr = auth.headers) => worker.fetch(new Request('https://x.test' + path, { ...init, headers: hdr }), env);
  const c = await (await call('/api/share', { method: 'POST', body: '{}' })).json();
  const r = await call(`/api/export.csv?share=${c.id}&report=orders&from=2026-10-10&to=2026-10-10`, {}, {});
  assert.equal(r.status, 200);
  const t = await r.text();
  assert.ok(t.includes('2026-10-10 09:05,100.5')); assert.ok(!t.includes('40')); assert.ok(!t.includes('سري')); assert.ok(!t.includes('2026-10-09'));
  assert.equal((await call(`/api/export.csv?share=${c.id}&report=orders&period=year`, {}, {})).status, 400);
});

test('periodRange: monthN = N months ago', async () => {
  const { periodRange } = await import('../src/export.js');
  assert.deepEqual(periodRange('month1', '2026-10-21'), { from: '2026-09-01', to: '2026-09-30' });
  assert.deepEqual(periodRange('month2', '2026-10-21'), { from: '2026-08-01', to: '2026-08-31' });
  assert.deepEqual(periodRange('month3', '2026-02-10'), { from: '2025-11-01', to: '2025-11-30' });
  assert.deepEqual(periodRange('lastmonth', '2026-01-05'), { from: '2025-12-01', to: '2025-12-31' });
});

test('export.csv orders: refuses (400) instead of silently truncating huge ranges', async () => {
  const env = mkEnv();
  mockFetch(good, { '/orders': () => ok([], { totalPages: 301 }) });
  const call = (path, hdr = auth.headers) => worker.fetch(new Request('https://x.test' + path, { headers: hdr }), env);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', headers: auth.headers }), env)).json();
  const r = await call(`/api/export.csv?share=${c.id}&report=orders&from=2026-10-01&to=2026-10-20`, {});
  assert.equal(r.status, 400); assert.match(await r.text(), /too many orders/);
});

test('export.csv unavailable: items of orders canceled with an "out of stock" history note', async () => {
  const env = mkEnv();
  const ord = (id, d, status, items) => ({ id, reference_id: 900 + id, total: { amount: 50 }, date: { date: d + ':00.000000' }, status: { slug: status }, draft: false, items });
  const hist = { 1: 'عدم توفر المنتج', 2: 'من قبل العميل', 3: '' };
  mockFetch(good, {
    '/orders/': (u) => { const id = Number(/orders\/(\d+)\/histories/.exec(u)[1]); return ok([{ status: 'ملغي', customized: { slug: 'canceled' }, note: hist[id] }, { status: 'ملغي', customized: { slug: 'canceled' }, note: 'تم إرجاع المنتجات إلى المخزون' }], { totalPages: 1 }); },
    '/orders': () => ok([ord(1, '2026-10-10 09:05', 'canceled', [{ name: 'حليب', quantity: 2 }, { name: 'حفاض', quantity: 1 }]), ord(2, '2026-10-10 10:00', 'canceled', [{ name: 'X', quantity: 1 }]), ord(3, '2026-10-11 10:00', 'completed', [{ name: 'Y', quantity: 1 }])], { totalPages: 1 })
  });
  const call = (path, init = {}, hdr = auth.headers) => worker.fetch(new Request('https://x.test' + path, { ...init, headers: hdr }), env);
  const c = await (await call('/api/share', { method: 'POST', body: '{}' })).json();
  const r = await call(`/api/export.csv?share=${c.id}&report=unavailable&from=2026-10-10&to=2026-10-11`, {}, {});
  assert.equal(r.status, 200);
  const t = await r.text();
  assert.ok(t.includes('2026-10-10,901,حليب,2,50')); assert.ok(t.includes('حفاض'));
  assert.ok(!t.includes('X') && !t.includes('Y'));
  const lim = await (await call(`/api/export.csv?share=${c.id}&report=unavailable&from=2026-10-10&to=2026-10-11&limit=1`, {}, {})).text();
  assert.equal(lim.trim().split('\n').length, 2);
  assert.equal((await call(`/api/export.csv?share=${c.id}&report=unavailable&period=year`, {}, {})).status, 400);
});

test('months: average over complete months only; endpoint requires auth and returns months', async () => {
  const { monthsReport } = await import('../src/worker.js');
  const row = (m, days, revenue, orders) => ({ m, days, revenue, orders, units: orders * 2, canceled: 5, canceledValue: 50 });
  const j = monthsReport([row('2026-07', 1, 999, 1), row('2026-08', 31, 3100, 31), row('2026-09', 30, 6000, 30), row('2026-10', 2, 50, 1)], '2026-10-02');
  const by = Object.fromEntries(j.months.map((x) => [x.m, x]));
  assert.equal(by['2026-07'].complete, false); assert.equal(by['2026-10'].complete, false); assert.equal(by['2026-09'].complete, true);
  assert.equal(j.avg.months, 2); assert.equal(j.avg.revenue, 4550); assert.equal(j.avg.orders, 31); assert.equal(j.avg.best.m, '2026-09');
  assert.equal(j.avg.perDay, Math.round(9100 / 61 * 100) / 100); assert.equal(by['2026-08'].aov, 100);
  const env = mkEnv(); mockFetch(good);
  await seedDay(env, riyadhDay(Date.now()), [{ t: 100 }]);
  const r = await get(env, '/api/months?n=3'); assert.equal(r.status, 200);
  assert.ok(Array.isArray((await r.json()).months));
  assert.equal((await worker.fetch(new Request('https://x.test/api/months'), env)).status, 401);
});

test('search-gaps: key stays server-side; friendly errors; Salla token or share (first 50 rows); cached', async () => {
  const sample = { generated_at: 1793500000000, totals: { searches: 1840, zero_searches: 212, missing_phrases: 31, recovered_phrases: 18 },
    missing: [{ q: 'dermedic', total: 7, zero: 7, results: 0, first: 1, last: 2, evil: 'x' }], codes: [], recovered: [{ q: 'a', total: 3, zero: 1, results: 4, first: 1, last: 2 }], top: [], approximate: [{ q: 'ميكسا', total: 5, zero: 0, results: 2, first: 1, last: 2, corrected_to: 'ميسا', evil: { x: 1 } }] };
  let seen = null, status = 200;
  const mk = (extra = {}) => ({ ...mkEnv(), REPORT_KEY: 'sekret-123', SEARCH: { fetch: async (u, init) => { seen = { u, key: init.headers['x-report-key'] }; return new Response(JSON.stringify(sample), { status }); } }, ...extra });
  mockFetch(good);
  let env = mk();
  const r = await get(env, '/api/search-gaps'); assert.equal(r.status, 200);
  const body = await r.text(); assert.ok(!body.includes('sekret-123')); const j = JSON.parse(body);
  assert.equal(seen.key, 'sekret-123'); assert.equal(j.totals.zero_searches, 212); assert.equal(j.missing[0].q, 'dermedic'); assert.equal(j.missing[0].evil, undefined);
  assert.equal(j.approximate[0].q, 'ميكسا'); assert.equal(j.approximate[0].note, 'ميسا'); assert.ok(!JSON.stringify(j.approximate).includes('evil'));   // الحقول الإضافية النصية فقط تُعرض كملاحظة
  seen = null; await get(env, '/api/search-gaps'); assert.equal(seen, null);                 // من الذاكرة المؤقتة
  __clearMemo(); status = 401; assert.equal((await (await get(env, '/api/search-gaps')).json()).error, 'bad_key');
  __clearMemo(); status = 503; assert.equal((await (await get(env, '/api/search-gaps')).json()).error, 'disabled');
  __clearMemo(); status = 500; assert.equal((await (await get(env, '/api/search-gaps')).json()).error, 'unreachable');
  __clearMemo(); status = 200; assert.equal((await (await get(env, '/api/search-gaps')).json()).error, undefined);   // الخطأ لم يُخزَّن
  __clearMemo(); env = mk({ REPORT_KEY: undefined }); assert.equal((await (await get(env, '/api/search-gaps')).json()).error, 'not_configured');
  env = mk(); assert.equal((await worker.fetch(new Request('https://x.test/api/search-gaps'), env)).status, 401);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  sample.missing = Array.from({ length: 80 }, (_, i) => ({ q: 'q' + i, total: 1, zero: 1, results: 0, first: 1, last: 2 })); __clearMemo();
  const sh = await worker.fetch(new Request('https://x.test/api/search-gaps', { headers: { authorization: 'Share ' + c.id } }), env);
  assert.equal(sh.status, 200); const sj = await sh.json(); assert.equal(sj.missing.length, 50); assert.ok(!JSON.stringify(sj).includes('sekret-123'));
  assert.equal((await (await get(env, '/api/search-gaps')).json()).missing.length, 80);   // توكن سلة: القائمة كاملة (حتى 500)
  assert.equal((await worker.fetch(new Request('https://x.test/api/search-gaps', { headers: { authorization: 'Share ' + '0'.repeat(32) } }), env)).status, 401);
});

test('care-orders: tagged orders only (tag filter param), valid vs canceled, share of all orders; refuses when tag filter is ignored', async () => {
  const env = mkEnv();
  const ord = (id, d, status, total, pm = 'cod') => ({ id, reference_id: 900 + id, total: { amount: total }, date: { date: d + ':00.000000' }, status: { slug: status, name: status }, draft: false, payment_method: pm, items: [] });
  const seen = [];
  const ignoreFilter = { on: false };
  mockFetch(good, { '/orders/tags': () => ok([{ id: 52805995, name: 'Customer Care Team' }, { id: 777, name: 'customer Care Team' }, { id: 5, name: 'Other' }]), '/orders': (u) => {
    const q = new URL(u).searchParams; seen.push(q.get('tags[0]'));
    if (q.get('source[0]') === 'dashboard' && !ignoreFilter.on) return ok([ord(1, '2026-10-10 09:00', 'completed', 100), ord(7, '2026-10-10 15:00', 'completed', 30)], { total: 2, totalPages: 1 });   // أُنشئت من لوحة التحكم (7 بلا وسم)
    if (q.get('tags[0]') === '777') return ok([ord(1, '2026-10-10 09:00', 'completed', 100), ord(6, '2026-10-11 12:00', 'completed', 50)], { total: 2, totalPages: 1 });   // الوسم الثاني: الطلب 1 مكرر
    if (q.get('tags[0]') && !ignoreFilter.on) return ok([ord(1, '2026-10-10 09:00', 'completed', 100), ord(2, '2026-10-10 10:00', 'canceled', 40), ord(3, '2026-10-11 10:00', 'under_review', 60, 'mada'), ord(4, '2026-10-11 11:00', 'payment_pending', 5), ord(5, '2026-10-12 11:00', 'completed', 999)], { total: 5, totalPages: 1 });
    return ok([ord(9, '2026-10-10 09:00', 'completed', 1)], { total: 100, totalPages: 4 });
  } });
  await seedDay(env, '2026-10-10', [{ t: 100 }, { t: 100 }, { t: 30 }]); await seedDay(env, '2026-10-11', [{ t: 100 }, { t: 100 }]);
  const j = await (await get(env, '/api/care-orders?from=2026-10-10&to=2026-10-11')).json();
  assert.ok(seen.includes('52805995') && seen.includes('777') && !seen.includes('5'));                                   // وسم خدمة العملاء مرسل لسلة
  assert.equal(j.valid, 4); assert.equal(j.revenue, 240); assert.equal(j.canceled, 1); assert.equal(j.unpaid, 1); assert.equal(j.aov, 60); assert.equal(j.taggedOrders, 5); assert.equal(j.untaggedOrders, 1); assert.deepEqual(j.tags.sort(), ['52805995', '777']);
  assert.deepEqual(j.series, [['2026-10-10', 2, 130], ['2026-10-11', 2, 110]]);   // 2026-10-12 خارج الفترة
  assert.equal(j.orders, 6); assert.deepEqual(j.statusNames.map((x) => x[1]), [3, 1, 1, 1]); assert.equal(j.rows, undefined);
  const jl = await (await get(env, '/api/care-orders?from=2026-10-10&to=2026-10-11&list=1')).json();
  assert.equal(jl.rows.length, 6); assert.equal(jl.rows.filter((r) => r[5] === 'لا').length, 1); assert.deepEqual(jl.rows[0].slice(1, 4), [901, 'completed', 100]);
  assert.equal(j.all.orders, 5); assert.equal(j.shareOrders, 80);
  assert.equal(j.pay.find((x) => x.k === 'mada').orders, 1);
  assert.equal((await worker.fetch(new Request('https://x.test/api/care-orders?from=2026-10-10&to=2026-10-11'), env)).status, 401);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  assert.equal((await worker.fetch(new Request('https://x.test/api/care-orders?from=2026-10-10&to=2026-10-11', { headers: { authorization: 'Share ' + c.id } }), env)).status, 200);
  __clearMemo(); ignoreFilter.on = true;
  assert.equal((await (await get(env, '/api/care-orders?from=2026-10-10&to=2026-10-11')).json()).error, 'tag_filter_ignored');
});

test('chat-stats: numbers only from /report/chat via binding; key server-side; errors friendly; share allowed', async () => {
  const sample = { generated_at: 1793500000000, totals: { msgs: 120, carts: 9, handoffs: 4, ratings: { up: 5, down: 1 }, tokens: 52000, note: 'نص عميل سري' },
    rates_percent: { cart_rate: 7.5, handoff_rate: 3.3 }, daily: [{ day: '2026-11-01', msgs: 10, carts: 1, text: 'سري' }, { day: 'bad', msgs: 1 }, { date: '2026-11-02', msgs: 5 }], messages: [{ text: 'محادثة سرية' }] };
  let seen = null, status = 200;
  const env = { ...mkEnv(), REPORT_KEY: 'sekret-123', SEARCH: { fetch: async (u, init) => { seen = { u, key: init.headers['x-report-key'] }; return new Response(JSON.stringify(sample), { status }); } } };
  mockFetch(good);
  const r = await get(env, '/api/chat-stats'); assert.equal(r.status, 200);
  const body = await r.text(); assert.ok(!body.includes('sekret-123') && !body.includes('سري') && !body.includes('محادثة'));
  const j = JSON.parse(body);
  assert.match(seen.u, /\/report\/chat$/); assert.equal(seen.key, 'sekret-123');
  assert.equal(j.totals.msgs, 120); assert.equal(j.totals.ratings_up, 5); assert.equal(j.totals.note, undefined); assert.equal(j.rates.cart_rate, 7.5);
  assert.deepEqual(j.daily.map((x) => x.day), ['2026-11-01', '2026-11-02']); assert.equal(j.daily[0].text, undefined);
  __clearMemo(); status = 401; assert.equal((await (await get(env, '/api/chat-stats')).json()).error, 'bad_key');
  __clearMemo(); status = 503; assert.equal((await (await get(env, '/api/chat-stats')).json()).error, 'disabled');
  __clearMemo(); status = 404; assert.equal((await (await get(env, '/api/chat-stats')).json()).error, 'not_ready');
  __clearMemo(); status = 500; assert.equal((await (await get(env, '/api/chat-stats')).json()).error, 'unreachable');
  __clearMemo(); status = 200; assert.equal((await (await get({ ...env, REPORT_KEY: undefined }, '/api/chat-stats')).json()).error, 'not_configured');
  assert.equal((await worker.fetch(new Request('https://x.test/api/chat-stats'), env)).status, 401);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  assert.equal((await worker.fetch(new Request('https://x.test/api/chat-stats', { headers: { authorization: 'Share ' + c.id } }), env)).status, 200);
});

test('competitors API: add/check, our price (+VAT) vs competitor, ignore/delete, auth, cron checks only what is due', async () => {
  const { compCron } = await import('../src/worker.js');
  const env = mkEnv();
  const page = (price) => `<script type="application/ld+json">{"@type":"Product","name":"P","offers":{"price":${price},"availability":"https://schema.org/InStock"}}</script>`;
  const comp = { 'https://a-pharm.com/p1': 50, 'https://b-pharm.com/p1': 200 };
  const realFetch = mockFetch(good), prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => { const u = String(url); if (comp[u]) return new Response(page(comp[u])); return prev(url, init); };
  await ensureSchema(env.DB);
  await env.DB.prepare('INSERT INTO catalog (merchant, name, price, img, cat, taxable) VALUES (?, ?, ?, ?, ?, ?)').bind('346539387', 'Milk', 100, '', '', 1).run();
  const post = (path, body, hdr = auth.headers) => worker.fetch(new Request('https://x.test/api/competitors' + path, { method: 'POST', body: JSON.stringify(body), headers: hdr }), env);
  const bad = await (await post('', { lines: [{ product: 'Milk', competitor: 'X', url: 'http://insecure.com/p' }, { product: '', competitor: 'X', url: 'https://a-pharm.com/p1' }] })).json();
  assert.equal(bad.added, 0); assert.equal(bad.rejected.length, 2);
  const r = await (await post('', { lines: [{ product: 'Milk', competitor: 'A-Pharm', url: 'https://a-pharm.com/p1' }] })).json();   // واحد: يُفحص فوراً
  assert.equal(r.added, 1); assert.equal(r.results[0].price, 50);
  const pre = await (await post('', { lines: [{ product: 'Milk', competitor: 'Suggested', url: 'https://a-pharm.com/sug', price: 77.5, avail: 1, title: 'ت' }], check: false })).json();   // اقتراح معتمد بسعر جاهز
  assert.equal(pre.added, 1); let l0 = await (await get(env, '/api/competitors')).json(); const sg = l0.items.find((x) => x.competitor === 'Suggested'); assert.equal(sg.price, 77.5); assert.ok(sg.checked > 0); assert.equal(sg.err, '');
  await worker.fetch(new Request('https://x.test/api/competitors?id=' + sg.id, { method: 'DELETE', ...auth }), env);
  const list = await (await get(env, '/api/competitors')).json();
  assert.equal(list.items.length, 1); assert.equal(list.items[0].price, 50); assert.equal(list.items[0].ourPrice, 115);   // 100 + 15% ضريبة
  assert.equal(list.items[0].diffPct, 130); assert.equal(list.items[0].avail, 1);
  // عدة روابط: لا فحص فوري، والجدول المجدول يفحصها
  const many = await (await post('', { lines: Array.from({ length: 6 }, (_, i) => ({ product: 'Milk', competitor: 'B' + i, url: 'https://b-pharm.com/p1' })) })).json();
  assert.equal(many.added, 6); assert.deepEqual(many.results, []);
  const n = await compCron(env, Date.now()); assert.equal(n, 6);   // الأول فُحص اليوم فلا يدخل
  const after = (await (await get(env, '/api/competitors')).json()).items.filter((x) => x.competitor.startsWith('B'));
  assert.ok(after.every((x) => x.price === 200 && !x.err));
  assert.equal(await compCron(env, Date.now()), 0);                 // لا شيء مستحق بعد الفحص
  const id = after[0].id;
  await post('/ignore', { id, ignored: true }); assert.equal((await (await get(env, '/api/competitors')).json()).items.find((x) => x.id === id).ignored, 1);
  const chk = await (await post('/check', { id: list.items[0].id })).json(); assert.equal(chk.price, 50);
  assert.equal((await worker.fetch(new Request('https://x.test/api/competitors?id=' + id, { method: 'DELETE', ...auth }), env)).status, 200);
  assert.equal((await (await get(env, '/api/competitors')).json()).items.some((x) => x.id === id), false);
  assert.equal((await worker.fetch(new Request('https://x.test/api/competitors'), env)).status, 401);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  const sh = { authorization: 'Share ' + c.id };
  const shGet = await worker.fetch(new Request('https://x.test/api/competitors', { headers: sh }), env);   // الإدارة (رابط المشاركة) تقرأ فقط
  assert.equal(shGet.status, 200); assert.ok((await shGet.json()).items.length >= 1);
  for (const [m, path, body] of [['POST', '', { lines: [{ product: 'Milk', competitor: 'Z', url: 'https://z.com/p' }] }], ['POST', '/check', { id: 1 }], ['POST', '/suggest', { product: 'Milk' }], ['POST', '/verify', { id: 1, on: true }], ['POST', '/ignore', { id: 1, ignored: true }], ['DELETE', '?id=1', null]]) {
    assert.equal((await worker.fetch(new Request('https://x.test/api/competitors' + path, { method: m, body: body ? JSON.stringify(body) : undefined, headers: sh }), env)).status, 401, m + path);   // التعديل بتوكن سلة فقط
  }
  assert.equal((await worker.fetch(new Request('https://x.test/api/competitors', { headers: { authorization: 'Share ' + '0'.repeat(32) } }), env)).status, 401);
  globalThis.fetch = prev;
});

test('competitors: suggest uses our barcode (sku) + English slug; weekly job adds sure matches (barcode = verified) for top sellers, 2 products per tick, once a week', async () => {
  const { compCron } = await import('../src/worker.js');
  const env = mkEnv();
  const code = '6281008298482';
  const page = `<script type="application/ld+json">{"@type":"Product","name":"بيبي جوي مقاس (5) صندوق جامبو 80 حفاضة","sku":"${code}","offers":{"price":95.72,"availability":"https://schema.org/InStock"}}</script>`;
  const prev = globalThis.fetch; let salla = 0;
  mockFetch(good, { '/products': (u) => { salla++; return ok([{ name: 'بيبي جوي مقاس (5) صندوق جامبو 80 حفاضة', sku: code, mpn: '1012406569', metadata: { url: 'baby-joy-size-5-box-jumbo-80-diaper' } }]); } });
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://sidalih.com/search')) return new Response(decodeURIComponent(u).includes(code) ? '<a href="/products/baby-joy-5"></a>' : '');
    if (u === 'https://sidalih.com/products/baby-joy-5') return new Response(`<html>${page}</html>`);
    if (u.startsWith('https://api.test') || u.startsWith('https://i.test')) return base(url, init);
    if (u.startsWith('https://')) return new Response('', { status: 404 });   // بقية مواقع المنافسين
    return base(url, init);
  };
  await seedDay(env, riyadhDay(Date.now() - 864e5), [{ t: 100, items: [{ name: 'بيبي جوي مقاس (5) صندوق جامبو 80 حفاضة', quantity: 3 }] }, { t: 50, items: [{ name: 'منتج آخر', quantity: 1 }] }, { t: 50, items: [{ name: 'ثالث', quantity: 1 }] }]);
  const post = (path, body) => worker.fetch(new Request('https://x.test/api/competitors' + path, { method: 'POST', body: JSON.stringify(body), headers: auth.headers }), env);
  const sg = await (await post('/suggest', { product: 'بيبي جوي مقاس (5) صندوق جامبو 80 حفاضة' })).json();
  assert.equal(sg.barcode, code); assert.equal(sg.suggestions[0].competitor, 'صيدلية كوم'); assert.equal(sg.suggestions[0].matchby, 'barcode'); assert.equal(sg.suggestions[0].score, 1);
  await compCron(env, Date.now());                                    // أول تشغيل: يبدأ المهمة الأسبوعية ويعالج دفعة (كل المنتجات الثلاثة)
  let items = (await (await get(env, '/api/competitors')).json()).items;
  const it = items.find((x) => x.competitor === 'صيدلية كوم'); assert.ok(it); assert.equal(it.matchby, 'barcode'); assert.equal(it.verified, 1); assert.equal(it.price, 95.72); assert.equal(it.code, code);
  const { getMeta } = await import('../src/db.js');
  const job = await getMeta(env.DB, '346539387', 'comp_job', null); assert.equal(job.idx, 3); assert.equal(job.queue.length, 3); assert.equal(job.done, true); assert.equal(job.mode, 'weekly'); assert.equal(job.added, 1);
  const before = salla; await compCron(env, Date.now()); assert.equal(salla, before);       // لا بحث جديد قبل مرور أسبوع
  // مهمة يدوية من المتصفح: تُبدأ، وتُدفع بدفعات، وتستمر على الخادم
  const st0 = await (await post('/job', { n: 2 })).json(); assert.equal(st0.running, true); assert.equal(st0.total, 2); assert.equal(st0.idx, 0);
  assert.equal((await (await post('/job', { n: 50 })).json()).total, 2);                      // مهمة جارية: لا تُستبدل
  const st1 = await (await post('/job/step', {})).json(); assert.equal(st1.running, false); assert.equal(st1.idx, 2);
  const gj = await (await get(env, '/api/competitors/job')).json(); assert.equal(gj.running, false); assert.equal(gj.total, 2);
  assert.equal((await worker.fetch(new Request('https://x.test/api/competitors/job', { headers: { authorization: 'Share ' + '0'.repeat(32) } }), env)).status, 401);
  await post('/verify', { id: it.id, on: false }); items = (await (await get(env, '/api/competitors')).json()).items; assert.equal(items.find((x) => x.id === it.id).verified, 0);
  globalThis.fetch = prev;
});

test('competitors /clean: unverified name matches whose title fits another of our products better are ignored; barcode/verified ones stay', async () => {
  const env = mkEnv(); mockFetch(good); await ensureSchema(env.DB);
  const cat = async (name) => env.DB.prepare('INSERT INTO catalog (merchant, name, price, img, cat, taxable) VALUES (?, ?, ?, ?, ?, ?)').bind('346539387', name, 100, '', '', 1).run();
  await cat('نان حليب أطفال رقم (1) 800 جم'); await cat('نان ديو حليب أطفال رقم (1) 800 جم');
  const ins = (p, mb, ver) => env.DB.prepare("INSERT INTO comp_item (merchant, product, competitor, url, price, title, matchby, score, verified) VALUES ('346539387', ?, ?, 'https://n/p', 10, 'نان ديو 1 800 جم', ?, 0.79, ?)").bind(p, 'N' + mb + ver, mb, ver).run();
  await ins('نان حليب أطفال رقم (1) 800 جم', 'name', 0);      // خاطئ
  await ins('نان حليب أطفال رقم (1) 800 جم', 'name', 1);      // خاطئ لكنه متحقق منه يدوياً: لا يُمس
  await ins('نان حليب أطفال رقم (1) 800 جم', 'barcode', 0);   // باركود: لا يُمس
  await ins('نان ديو حليب أطفال رقم (1) 800 جم', 'name', 0);  // صحيح
  const r = await (await worker.fetch(new Request('https://x.test/api/competitors/clean', { method: 'POST', body: '{}', ...auth }), env)).json();
  assert.equal(r.ignored, 1);
  const items = (await (await get(env, '/api/competitors')).json()).items;
  assert.equal(items.filter((x) => x.ignored).length, 1); assert.ok(items.find((x) => x.ignored).product.startsWith('نان حليب') && items.find((x) => x.ignored).verified === 0 && items.find((x) => x.ignored).matchby === 'name');
});

test('competitors /from-url: a lone competitor URL is read, matched to our catalog by title and added (unverified name match)', async () => {
  const env = mkEnv(); const prev = mockFetch(good); const fn = globalThis.fetch;
  const html = `<script type="application/ld+json">{"@type":"Product","name":"لاروش بوزيه افاكلار جل تنظيف 200 مل","offers":{"price":89,"availability":"https://schema.org/InStock"}}</script>`;
  globalThis.fetch = async (u, i) => String(u).startsWith('https://www.nahdionline.com/') ? new Response(html) : fn(u, i);
  await ensureSchema(env.DB);
  const cat = async (n, p) => env.DB.prepare('INSERT INTO catalog (merchant, name, price, img, cat, taxable) VALUES (?, ?, ?, ?, ?, ?)').bind('346539387', n, p, '', '', 1).run();
  await cat('لاروش بوزيه افاكلار جل تنظيف 200 مل', 100); await cat('نيوتروجينا كريم مرطب 50 مل', 40);
  const post = (body) => worker.fetch(new Request('https://x.test/api/competitors/from-url', { method: 'POST', body: JSON.stringify(body), ...auth }), env);
  const r = await (await post({ url: 'https://www.nahdionline.com/ar-sa/p/pdp/1' })).json();
  assert.equal(r.ok, true); assert.equal(r.competitor, 'النهدي'); assert.ok(r.product.startsWith('لاروش')); assert.ok(r.score >= 0.85);
  assert.equal((await (await post({ url: 'https://unknown-shop.com/p/1' })).json()).error, 'unsupported');
  const items = (await (await get(env, '/api/competitors')).json()).items;
  assert.equal(items.length, 1); assert.equal(items[0].price, 89);
});

test('competitors /add-one: a lone barcode or a lone name finds our product and adds the competitor match (barcode = verified)', async () => {
  const env = mkEnv(); const code = '6281008298482', name = 'بيبي جوي مقاس (5) صندوق جامبو 80 حفاضة';
  const page = `<script type="application/ld+json">{"@type":"Product","name":"${name}","sku":"${code}","offers":{"price":95.72,"availability":"https://schema.org/InStock"}}</script>`;
  mockFetch(good, { '/products': () => ok([{ name, sku: code, mpn: null, metadata: { url: 'baby-joy-size-5-box-jumbo-80-diaper' } }]) });
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://sidalih.com/search')) return new Response('<a href="/products/baby-joy-5"></a>');
    if (u === 'https://sidalih.com/products/baby-joy-5') return new Response(`<html>${page}</html>`);
    if (u.startsWith('https://api.test') || u.startsWith('https://i.test')) return base(url, init);
    return new Response('', { status: 404 });
  };
  await ensureSchema(env.DB);
  const post = (body) => worker.fetch(new Request('https://x.test/api/competitors/add-one', { method: 'POST', body: JSON.stringify(body), headers: auth.headers }), env);
  const a = await (await post({ code, competitor: 'صيدلية كوم' })).json();
  assert.equal(a.ok, true); assert.equal(a.product, name); assert.equal(a.added, 1);
  const items = (await (await get(env, '/api/competitors')).json()).items;
  assert.equal(items.length, 1); assert.equal(items[0].matchby, 'barcode'); assert.equal(items[0].verified, 1);
  assert.equal((await (await post({ code: '1234567890123', competitor: 'صيدلية كوم' })).json()).ok, false);   // باركود غير موجود عندنا
  assert.equal((await (await post({ product: name, competitor: 'صيدلية كوم' })).json()).added, 0);          // اسم: مسجّل سابقاً فلا يتكرر
});

test('chat-management: whitelisted cards/lists only (no conversation text), days clamped, key server-side, share allowed', async () => {
  const sample = { generated_at: 1793500000000,
    headline: [{ label: 'المحادثات', value: 320, hint: 'آخر 30 يوماً', unit: '', secret: 'x' }, { label: 'وصل لمنتج', value: 61.5, hint: 'نسبة', unit: '%' }],
    outcomes: { labels: { found: 'وجد ما يريد', none: 'لم يجد' }, found: 200, none: 50, transcript: 'نص سري' },
    top_recommended: [{ product_name: 'بيبي جوي', count: 40, last_message: 'نص محادثة سري' }], top_added_to_cart: [{ name: 'نان', total: 7 }],
    needs_met: { items: [{ label: 'حليب', count: 90 }] }, needs_not_served: { items: [{ label: 'منتج غير موجود', count: 12 }] },
    daily: [{ day: '2026-11-01', conversations: 10, messages: 40, recommended: 15, added_to_cart: 3, text: 'سري' }, { day: 'bad', conversations: 1 }],
    tracking: { note: 'ملاحظة التتبع', raw: 'سري' }, conversations: [{ text: 'محادثة سرية' }] };
  let seen = null, status = 200;
  const env = { ...mkEnv(), REPORT_KEY: 'sekret-123', SEARCH: { fetch: async (u, init) => { seen = { u, key: init.headers['x-report-key'] }; return new Response(JSON.stringify(sample), { status }); } } };
  mockFetch(good);
  const r = await get(env, '/api/chat-management?days=30'); assert.equal(r.status, 200);
  const body = await r.text(), j = JSON.parse(body);
  assert.equal(seen.u, 'https://search.internal/report/management?days=30'); assert.equal(seen.key, 'sekret-123');
  assert.ok(!body.includes('sekret-123') && !body.includes('سري') && !body.includes('محادثة'));
  assert.equal(j.headline.length, 2); assert.equal(j.headline[0].label, 'المحادثات'); assert.equal(j.headline[1].unit, '%');
  assert.deepEqual(j.outcomes.map((x) => [x.name, x.count]), [['وجد ما يريد', 200], ['لم يجد', 50]]);
  assert.equal(j.top_recommended[0].name, 'بيبي جوي'); assert.equal(j.top_recommended[0].count, 40); assert.equal(j.top_added_to_cart[0].count, 7);
  assert.equal(j.needs_met[0].name, 'حليب'); assert.equal(j.needs_not_served[0].count, 12);
  assert.equal(j.daily.length, 1); assert.equal(j.daily[0].added_to_cart, 3); assert.equal(j.tracking_note, 'ملاحظة التتبع');
  __clearMemo(); await get(env, '/api/chat-management?days=9999'); assert.equal(seen.u, 'https://search.internal/report/management?days=90');   // سقف 90 يوماً
  __clearMemo(); status = 401; assert.equal((await (await get(env, '/api/chat-management')).json()).error, 'bad_key');
  __clearMemo(); status = 404; assert.equal((await (await get(env, '/api/chat-management')).json()).error, 'not_ready');
  __clearMemo(); status = 200; assert.equal((await (await get({ ...env, REPORT_KEY: undefined }, '/api/chat-management')).json()).error, 'not_configured');
  assert.equal((await worker.fetch(new Request('https://x.test/api/chat-management'), env)).status, 401);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json(); __clearMemo();
  assert.equal((await worker.fetch(new Request('https://x.test/api/chat-management', { headers: { authorization: 'Share ' + c.id } }), env)).status, 200);
});

test('yoy: each month vs the same month a year earlier; future months null; complete months count; share allowed', async () => {
  const env = mkEnv(); mockFetch(good);
  const y = Number(riyadhDay(Date.now()).slice(0, 4));
  await seedDay(env, `${y - 1}-03-10`, [{ t: 100 }, { t: 50 }]); await seedDay(env, `${y - 1}-04-10`, [{ t: 70 }]);
  await seedDay(env, `${y}-03-10`, [{ t: 300 }]);
  const j = await (await get(env, '/api/yoy?year=' + y)).json();
  assert.equal(j.year, y); assert.equal(j.prev, y - 1); assert.equal(j.months.length, 12);
  assert.equal(j.months[2].prev.revenue, 150); assert.equal(j.months[2].prev.orders, 2); assert.equal(j.months[2].cur.revenue, 300);
  assert.equal(j.months[3].prev.revenue, 70); assert.equal(j.months[0].prev, null);
  const curMonth = Number(riyadhDay(Date.now()).slice(5, 7)); assert.equal(j.completeMonths, curMonth - 1);
  if (curMonth < 12) assert.equal(j.months[11].cur, null);
  assert.equal((await (await get(env, '/api/yoy?year=' + (y - 1))).json()).completeMonths, 12);
  assert.equal((await worker.fetch(new Request('https://x.test/api/yoy'), env)).status, 401);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  assert.equal((await worker.fetch(new Request('https://x.test/api/yoy', { headers: { authorization: 'Share ' + c.id } }), env)).status, 200);
});

test('SECURITY: share links are strictly read-only; token-only endpoints refuse them; expired/forged ids refused; no 2xx on any write', async () => {
  const env = { ...mkEnv(), ASSETS: { fetch: async () => new Response('asset', { status: 404 }) }, REPORT_KEY: 'k', SEARCH: { fetch: async () => new Response('{}', { status: 404 }) } };
  mockFetch(good);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  const sh = { authorization: 'Share ' + c.id };
  const call = (method, path, headers = sh, body) => worker.fetch(new Request('https://x.test' + path, { method, headers, body }), env);
  // 1) أي كتابة بأي طريقة وأي مسار برابط المشاركة: لا 2xx أبداً
  const paths = ['/api/summary', '/api/share', '/api/share?id=' + c.id, '/api/inventory', '/api/months', '/api/yoy', '/api/basket', '/api/care-orders', '/api/coupons', '/api/shipments', '/api/customers', '/api/recent', '/api/search-gaps', '/api/chat-stats', '/api/chat-management', '/api/export.csv?share=' + c.id,
    '/api/comp-file', '/api/competitors', '/api/competitors/job', '/api/competitors/job/step', '/api/competitors/clean', '/api/competitors/recheck', '/api/competitors/verify', '/api/competitors/ignore', '/api/competitors/check', '/api/competitors/suggest', '/api/competitors/add-one', '/api/competitors/from-url', '/api/competitors?id=1', '/webhook'];
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) for (const p of paths) {
    const r = await call(m, p, sh, m === 'DELETE' ? undefined : '{}');
    assert.ok(r.status >= 400, `${m} ${p} with a share link returned ${r.status}`);
  }
  // الرابط نفسه ما زال حياً بعد محاولات الحذف
  assert.ok(env.TOKENS.m.has('share:' + c.id));
  // 2) نقاط لتوكن سلة فقط (أسماء عملاء/كوبونات/طلبات/وظائف): ترفض رابط المشاركة
  for (const p of ['/api/recent', '/api/shipments', '/api/competitors/job']) assert.equal((await call('GET', p)).status, 401, p);
  // 3) قائمة طلبات خدمة العملاء (بأرقام الطلبات) لا تُعاد للمشاركة حتى مع list=1
  const care = await (await call('GET', '/api/care-orders?from=2026-11-01&to=2026-11-02&list=1')).text();
  assert.ok(!/"orders"\s*:\s*\[/.test(care) || !care.includes('"list"'));
  // 4) رابط منتهٍ أو مزوَّر أو بصيغة خاطئة أو عبر الاستعلام في غير التصدير: مرفوض
  env.TOKENS.m.set('share:' + 'a'.repeat(32), JSON.stringify({ merchant: '346539387', label: '', exp: Date.now() - 1000 }));
  assert.equal((await call('GET', '/api/summary?from=2026-11-01&to=2026-11-02', { authorization: 'Share ' + 'a'.repeat(32) })).status, 401);
  assert.equal((await call('GET', '/api/summary?from=2026-11-01&to=2026-11-02', { authorization: 'Share ' + 'b'.repeat(32) })).status, 401);
  assert.equal((await call('GET', '/api/summary?from=2026-11-01&to=2026-11-02', { authorization: 'Share ../../merchant:346539387' })).status, 401);
  assert.equal((await call('GET', `/api/summary?from=2026-11-01&to=2026-11-02&share=${c.id}`, {})).status, 401);
  assert.equal((await call('GET', `/api/export.csv?share=${'a'.repeat(32)}&report=daily`, {})).status, 401);
  // 5) بدون هوية: كل نقطة /api ترفض (ما عدا التصدير الذي له قواعده)
  for (const p of ['/api/summary?from=2026-11-01&to=2026-11-02', '/api/months', '/api/yoy', '/api/inventory', '/api/competitors', '/api/share', '/api/chat-management', '/api/recent']) assert.equal((await call('GET', p, {})).status, 401, p);
});

test('SECURITY: report endpoints can be pinned to the owning merchant (REPORT_MERCHANT); internal error text is not leaked', async () => {
  const sample = { generated_at: 1, headline: [], outcomes: {}, daily: [] };
  const env = { ...mkEnv(), REPORT_KEY: 'k', REPORT_MERCHANT: '111', SEARCH: { fetch: async () => new Response(JSON.stringify(sample)) } };
  mockFetch(good);
  for (const p of ['/api/chat-management', '/api/chat-stats', '/api/search-gaps']) assert.equal((await get(env, p)).status, 403, p);   // التاجر 346539387 ليس المالك
  const ok2 = { ...env, REPORT_MERCHANT: '346539387' };
  assert.equal((await get(ok2, '/api/chat-management')).status, 200);
  // خطأ داخلي غير متوقع: رسالة عامة
  const bad = { ...mkEnv(), DB: { prepare: () => { throw new Error('SQLITE internal /secret/path detail'); }, batch: async () => { throw new Error('x'); } } };
  const r = await get(bad, '/api/months'); const j = await r.json();
  assert.ok(r.status >= 500); assert.ok(!JSON.stringify(j).includes('secret/path'));
});

test('competitors /recheck: every non-ignored link becomes due again and our catalog prices are re-fetched next sync', async () => {
  const env = mkEnv(); mockFetch(good); await ensureSchema(env.DB);
  const ins = (p, ign) => env.DB.prepare("INSERT INTO comp_item (merchant, product, competitor, url, price, checked, ignored) VALUES ('346539387', ?, 'N', 'https://n/' || ?, 10, ?, ?)").bind(p, p, Date.now(), ign).run();
  await ins('a', 0); await ins('b', 0); await ins('c', 1);
  const r = await (await worker.fetch(new Request('https://x.test/api/competitors/recheck', { method: 'POST', body: '{}', ...auth }), env)).json();
  assert.equal(r.queued, 2); assert.ok(r.minutes >= 5);
  const rows = (await env.DB.prepare("SELECT product, checked FROM comp_item ORDER BY product").all()).results;
  assert.deepEqual(rows.map((x) => [x.product, x.checked === 0]), [['a', true], ['b', true], ['c', false]]);
  assert.equal((await env.DB.prepare("SELECT v FROM meta WHERE merchant = '346539387' AND k = 'cat_force'").first())?.v ?? null, '1');
});

test('coupons: management (share link) can read coupons and their sales, read-only', async () => {
  const env = { ...mkEnv(), ASSETS: { fetch: async () => new Response('', { status: 404 }) } };
  mockFetch(good, { '/coupons': () => ok([{ id: 1, code: 'NOV25', type: 'percentage', amount: { amount: 10 }, status: 'active', start_date: '2026-11-01', expiry_date: '2026-11-30', statistics: { num_of_usage: 40, num_of_customers: 35, coupon_sales: { amount: 8200 } } }], { totalPages: 1 }) });
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  const r = await worker.fetch(new Request('https://x.test/api/coupons', { headers: { authorization: 'Share ' + c.id } }), env);
  assert.equal(r.status, 200); const j = await r.json();
  assert.equal(j.coupons[0].code, 'NOV25'); assert.equal(j.coupons[0].sales, 8200); assert.equal(j.coupons[0].uses, 40); assert.equal(j.coupons[0].start, '2026-11-01');
  assert.equal((await worker.fetch(new Request('https://x.test/api/coupons', { method: 'POST', body: '{}', headers: { authorization: 'Share ' + c.id } }), env)).status >= 400, true);
});

test('cancel-reasons: grouped reasons for a period; raw notes (masked) for the Salla token only, never for share links', async () => {
  const env = mkEnv(); mockFetch(good); await ensureSchema(env.DB);
  const ins = (id, day, reason, note) => env.DB.prepare('INSERT INTO cancel_order (merchant, id, day, reason, note) VALUES (?, ?, ?, ?, ?)').bind('346539387', String(id), day, reason, note).run();
  await ins(1, '2026-11-02', 'عدم توفر المنتج', 'عدم توفر'); await ins(2, '2026-11-03', 'عدم توفر المنتج', 'نفد'); await ins(3, '2026-11-03', 'أخرى', 'ملاحظة خاصة ••••');
  await ins(4, '2026-11-04', null, null); await ins(5, '2026-10-01', 'بطلب العميل', '');
  const j = await (await get(env, '/api/cancel-reasons?from=2026-11-01&to=2026-11-30')).json();
  assert.equal(j.total, 4); assert.equal(j.analyzed, 3); assert.equal(j.pending, 1);
  assert.deepEqual(j.reasons.map((r) => [r.reason, r.n]), [['عدم توفر المنتج', 2], ['أخرى', 1]]);
  assert.equal(j.reasons[0].pct, 66.7); assert.equal(j.notes[0].note, 'ملاحظة خاصة ••••');
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  const sj = await (await worker.fetch(new Request('https://x.test/api/cancel-reasons?from=2026-11-01&to=2026-11-30', { headers: { authorization: 'Share ' + c.id } }), env)).json();
  assert.equal(sj.reasons.length, 2); assert.deepEqual(sj.notes, []);
  assert.equal((await worker.fetch(new Request('https://x.test/api/cancel-reasons?from=2026-11-01&to=2026-11-30'), env)).status, 401);
});

test('lost-sales: out-of-stock best sellers from daily rows + current inventory; readable by share links; auth enforced', async () => {
  const env = mkEnv(); mockFetch(good); await ensureSchema(env.DB);
  const today = riyadhDay(Date.now());
  for (let i = 20; i >= 5; i--) await seedDay(env, new Date(Date.parse(today + 'T00:00:00Z') - i * 864e5).toISOString().slice(0, 10), [{ t: 50, items: [{ name: 'حفاضات', quantity: 2 }] }]);
  await env.DB.prepare('INSERT INTO inventory (merchant, id, gen, data) VALUES (?, ?, ?, ?)').bind('346539387', '1:0', 1, JSON.stringify({ name: 'حفاضات', qty: 0, sku: '628' })).run();
  const j = await (await get(env, '/api/lost-sales')).json();
  assert.equal(j.outCount, 1); assert.equal(j.items[0].name, 'حفاضات'); assert.equal(j.items[0].sku, '628'); assert.equal(j.items[0].daysOut, 5); assert.ok(j.items[0].lostPerDay > 0);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  assert.equal((await worker.fetch(new Request('https://x.test/api/lost-sales', { headers: { authorization: 'Share ' + c.id } }), env)).status, 200);
  assert.equal((await worker.fetch(new Request('https://x.test/api/lost-sales'), env)).status, 401);
});

test('comp-file: chunked import of a competitors comparison file (token only), per-competitor summary, filters, our sales join; share reads it', async () => {
  const env = mkEnv(); mockFetch(good, { '/products': () => ok([], { totalPages: 1 }) }); await ensureSchema(env.DB);
  const today = riyadhDay(Date.now());
  await seedDay(env, today, [{ t: 100, items: [{ name: 'سيتافيل كريم مرطب 250 جم', quantity: 3 }] }]);
  await env.DB.prepare('INSERT INTO catalog (merchant, name, price, img, cat, taxable) VALUES (?, ?, ?, ?, ?, ?)').bind('346539387', 'نيفيا افتر شيف بلسم 100 مل', 20, '', '', 1).run();   // سعرنا الحالي في سلة 20 + الضريبة = 23
  const post = (body, hdr = auth.headers) => worker.fetch(new Request('https://x.test/api/comp-file', { method: 'POST', body: JSON.stringify(body), headers: hdr }), env);
  const comps = ['Nahdi', 'Whites', 'Care Outlet'];
  // [barcode, code, nameAr, nameEn, brand, cat, our, Nahdi, Whites, Care Outlet]
  const r1 = await (await post({ reset: true, date: '2026-12-16', file: 'iBrand_vs_Competitors.xlsx', competitors: comps, rows: [
    ['3499320005678', '1327392641', 'سيتافيل كريم مرطب 250 جم', 'Cetaphil Moisturizing Cream 250 g', 'Cetaphil', 'PREMIUM BEAUTY', '104.95', '93.5', '100.43', '39.1'],
    ['4005808825233', '2044216255', 'نيفيا افتر شيف بلسم 100 مل', 'Nivea After Shave', 'Nivea', 'EVERY DAY', 22.95, 31.34, 36.65, ''],
    ['12', '1', 'باركود قصير يُرفض', '', '', '', 10, 10, 10, 10]] })).json();
  assert.equal(r1.added, 2);
  const r2 = await (await post({ rows: [['6285128015714', '42391345', 'جمجوم اوميجا 3', 'Jp Omega-3', 'Jp', 'NUTRA', 184, 80, null, null]] })).json();
  assert.equal(r2.count, 3);
  const j = await (await get(env, '/api/comp-file')).json();
  assert.equal(j.meta.count, 3); assert.deepEqual(j.competitors, comps);
  const nahdi = j.summary.find((x) => x.competitor === 'Nahdi');
  assert.equal(nahdi.shared, 3); assert.equal(nahdi.cheaper, 1); assert.equal(nahdi.pricier, 2);
  assert.equal(j.rows[0].name, 'سيتافيل كريم مرطب 250 جم'); assert.equal(j.rows[0].sold30, 3); assert.equal(j.rows[0].cheapest, 'Care Outlet');   // الأكثر مبيعاً أولاً
  assert.equal(j.overall.wePricier, 2); assert.equal(j.overall.pricierSelling, 1); assert.equal(j.overall.live, 1);
  const niv = (await (await get(env, '/api/comp-file?q=nivea')).json()).rows[0];
  assert.equal(niv.our, 23); assert.equal(niv.fileOur, 22.95); assert.equal(niv.live, true);
  const exp = await (await get(env, '/api/comp-file?comp=Nahdi&mode=chp')).json();
  assert.deepEqual(exp.rows.map((x) => x.barcode), ['4005808825233']);
  assert.equal((await (await get(env, '/api/comp-file?q=omega')).json()).total, 1);
  const c = await (await worker.fetch(new Request('https://x.test/api/share', { method: 'POST', body: '{}', ...auth }), env)).json();
  assert.equal((await worker.fetch(new Request('https://x.test/api/comp-file', { headers: { authorization: 'Share ' + c.id } }), env)).status, 200);
  assert.equal((await post({ reset: true, competitors: comps, rows: [] }, { authorization: 'Share ' + c.id })).status, 401);   // المشاركة لا ترفع
  // مفتاح الاستيراد المؤقت: بدونه أو بمفتاح خاطئ أو قصير أو لتاجر غير مثبت = 401
  const raw = (body, key) => worker.fetch(new Request('https://x.test/api/comp-file', { method: 'POST', body: JSON.stringify(body), headers: key ? { 'x-import-key': key } : {} }), env);
  const body = { merchant: '346539387', reset: true, competitors: comps, rows: [] };
  assert.equal((await raw(body, 'k'.repeat(40))).status, 401);
  env.COMP_IMPORT_KEY = 'k'.repeat(40);
  assert.equal((await raw(body, 'x'.repeat(40))).status, 401);
  assert.equal((await raw({ ...body, merchant: '999' }, 'k'.repeat(40))).status, 401);
  assert.equal((await raw(body)).status, 401);
  env.COMP_IMPORT_KEY = 'short'; assert.equal((await raw(body, 'short')).status, 401);
  env.COMP_IMPORT_KEY = 'k'.repeat(40);
  assert.equal((await raw({ ...body, rows: [['3499320005678', '1', 'سيتافيل', '', '', '', 50, 60, 1, 1]] }, 'k'.repeat(40))).status, 200);
  delete env.COMP_IMPORT_KEY;
  // استيراد جديد يستبدل القديم
  await post({ reset: true, date: 'new', competitors: ['Nahdi'], rows: [['3499320005678', '1', 'سيتافيل', '', '', '', 50, 60]] });
  assert.equal((await (await get(env, '/api/comp-file')).json()).meta.count, 1);
});
