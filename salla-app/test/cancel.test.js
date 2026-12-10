import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCancel, cancelNote, maskNote, cancelWork } from '../src/cancel.js';
import { makeD1 } from './helpers.js';
import { ensureSchema, getMeta, setMeta, upsertCanceled, pendingCancel, saveCancelReasons, cancelReasonStats } from '../src/db.js';
import { normalizeOrder } from '../src/salla.js';
import { riyadhDay, addDays } from '../src/sync.js';

test('classifyCancel: groups free-text cancel notes into fixed reasons', () => {
  assert.equal(classifyCancel('عدم توفر المنتج'), 'عدم توفر المنتج');
  assert.equal(classifyCancel('المنتج غير متوفر حالياً'), 'عدم توفر المنتج');
  assert.equal(classifyCancel('العميل ألغى الطلب'), 'بطلب العميل');
  assert.equal(classifyCancel('اتصلنا ما رد'), 'عدم رد العميل');
  assert.equal(classifyCancel('طلب مكرر'), 'طلب مكرر');
  assert.equal(classifyCancel('مشكلة في العنوان'), 'العنوان أو الشحن');
  assert.equal(classifyCancel(''), 'بدون سبب مكتوب');
  assert.equal(classifyCancel('شيء آخر تماماً'), 'أخرى');
  assert.equal(maskNote('جواله 0555 123 456 ما يرد'), 'جواله •••• ما يرد');
});

test('cancelNote: the note written with the change to «ملغي» (latest one), ignoring other status notes', () => {
  const h = [{ status: 'قيد التنفيذ', note: 'تم التجهيز' }, { status: 'ملغي', customized: { slug: 'canceled' }, note: '' }, { status: 'ملغي', note: 'عدم توفر المنتج' }];
  assert.equal(cancelNote(h), 'عدم توفر المنتج');
  assert.equal(cancelNote([{ status: 'تم التنفيذ', note: 'x' }]), '');
});

test('cancelWork: scans older days for canceled orders (newest first), reads their histories and stores grouped reasons; stats per period', async () => {
  const db = makeD1(); await ensureSchema(db);
  const env = { DB: db, BACKFILL_FROM: '' , BACKFILL_DAYS: '3' };
  const now = Date.parse('2026-12-10T09:00:00Z'), today = riyadhDay(now);
  const order = (id, day, slug) => ({ id, reference_id: id, total: { amount: 50 }, date: { date: `${day} 10:00:00.000000` }, status: { slug }, items: [] });
  const byDay = { [addDays(today, -1)]: [order(11, addDays(today, -1), 'canceled'), order(12, addDays(today, -1), 'completed')], [addDays(today, -2)]: [order(21, addDays(today, -2), 'canceled'), order(22, addDays(today, -2), 'canceled')] };
  const notes = { 11: 'عدم توفر المنتج', 21: 'العميل الغى', 22: '' };
  const calls = [];
  const get = async (path, p = {}) => {
    calls.push(path);
    if (path === '/orders') { const d = Object.keys(byDay).find((k) => k >= p.from_date && k <= p.to_date && p.from_date <= k); const rows = Object.entries(byDay).filter(([k]) => k >= p.from_date && k <= p.to_date).flatMap(([, v]) => v); return { data: rows, pagination: { totalPages: 1 } }; }
    const m = /^\/orders\/(\d+)\/histories$/.exec(path); if (m) return { data: [{ status: 'ملغي', note: notes[m[1]] }] };
    throw new Error('unexpected ' + path);
  };
  const deps = { getMeta, setMeta, upsertCanceled, pendingCancel, saveCancelReasons, normalizeOrder, riyadhDay, addDays };
  const r = await cancelWork(env, 'm', get, deps, now, { maxPages: 10 });
  assert.ok(r.scanned >= 3); assert.equal(r.reasons, 3);
  const st = await cancelReasonStats(db, 'm', addDays(today, -3), today);
  const map = Object.fromEntries(st.rows.map((x) => [x.reason, x.n]));
  assert.deepEqual(map, { 'عدم توفر المنتج': 1, 'بطلب العميل': 1, 'بدون سبب مكتوب': 1 });
  assert.equal((await getMeta(db, 'm', 'cancel_scan', {})).done, true);
  // تشغيل ثانٍ: لا شيء جديد يُقرأ (لا نعيد السجلات)
  const before = calls.filter((c) => c.includes('histories')).length;
  await cancelWork(env, 'm', get, deps, now, { maxPages: 10 });
  assert.equal(calls.filter((c) => c.includes('histories')).length, before);
});
