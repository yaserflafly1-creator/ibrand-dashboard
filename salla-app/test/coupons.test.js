import test from 'node:test';
import assert from 'node:assert/strict';
import { couponWork } from '../src/coupons.js';
import { makeD1, makeKV } from './helpers.js';
import { ensureSchema, getMeta, setMeta } from '../src/db.js';
import { normalizeOrder } from '../src/salla.js';
import { riyadhDay } from '../src/sync.js';

test('couponWork: usage/sales per coupon from orders filtered by code; resumes across runs; ended coupons computed once, active refreshed', async () => {
  const db = makeD1(); await ensureSchema(db);
  const env = { DB: db, TOKENS: makeKV() };
  const now = Date.parse('2026-12-10T09:00:00Z');
  const o = (id, cid, slug, total) => ({ id, reference_id: id, total: { amount: total }, date: { date: '2026-11-05 10:00:00.000000' }, status: { slug }, customer: { id: cid }, items: [] });
  const orders = { NOV: [o(1, 10, 'completed', 100), o(2, 11, 'delivered', 50), o(3, 10, 'canceled', 70), o(4, 12, 'completed', 30)], OLD: [o(5, 20, 'completed', 200)] };
  const calls = [];
  const get = async (path, p = {}) => {
    calls.push([path, p.coupon || '', p.page || 1]);
    if (path === '/coupons') return { data: [{ code: 'NOV', start_date: '2026-11-01', expiry_date: '2026-12-31', status: 'active' }, { code: 'OLD', start_date: '2025-05-01', expiry_date: '2025-05-31', status: 'active' }, { code: 'DEL', status: 'deleted' }], pagination: { totalPages: 1 } };
    if (path === '/orders') { const all = orders[p.coupon] || []; const per = 2, pages = Math.max(1, Math.ceil(all.length / per)); return { data: all.slice((p.page - 1) * per, p.page * per), pagination: { totalPages: pages } }; }
    throw new Error('unexpected ' + path);
  };
  const deps = { getMeta, setMeta, normalizeOrder, riyadhDay };
  // تشغيل أول بصفحة واحدة فقط: NOV (الأحدث) نصفه، ثم يكمل في التشغيل التالي
  await couponWork(env, 'm', get, deps, now, { maxPages: 1 });
  assert.equal((await getMeta(db, 'm', 'cpn_cursor', null)).code, 'NOV');
  await couponWork(env, 'm', get, deps, now, { maxPages: 5 });
  const st = await getMeta(db, 'm', 'cpn_stats', {});
  assert.deepEqual(st.NOV, { orders: 4, valid: 3, sales: 180, customers: 3, at: now, complete: false });   // الملغي لا يدخل في المبيعات
  assert.equal(st.OLD.complete, true); assert.equal(st.OLD.sales, 200); assert.equal(st.DEL, undefined);
  assert.ok(calls.some(([p, c]) => p === '/orders' && c === 'NOV'));
  // تشغيل بعد ساعة: لا شيء مستحق (النشط يُحدَّث كل 6 ساعات، والمنتهي اكتمل)
  const n = calls.length; await couponWork(env, 'm', get, deps, now + 3600e3, { maxPages: 5 });
  assert.equal(calls.filter(([p]) => p === '/orders').length, calls.slice(0, n).filter(([p]) => p === '/orders').length);
  // بعد 7 ساعات: يُعاد حساب النشط فقط
  await couponWork(env, 'm', get, deps, now + 7 * 3600e3, { maxPages: 5 });
  assert.ok(calls.slice(n).some(([p, c]) => p === '/orders' && c === 'NOV')); assert.ok(!calls.slice(n).some(([p, c]) => p === '/orders' && c === 'OLD'));
});
