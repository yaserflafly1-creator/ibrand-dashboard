import test from 'node:test';
import assert from 'node:assert/strict';
import { lostSales } from '../src/lost.js';

const day = (d, prod) => ({ day: d, prod });
const add = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

test('lostSales: out-of-stock best sellers with daily loss from their selling rate; days out from last sale; soon-to-run-out list', () => {
  const today = '2026-12-17', rows = [];
  // A: باع 4 يومياً بـ 25 ر.س حتى قبل 10 أيام ثم نفد
  for (let i = 40; i >= 10; i--) rows.push(day(add(today, -i), { 'منتج أ': [4, 100, ''] }));
  // B: يبيع 2 يومياً حتى أمس، ومخزونه 6 => ينفد خلال 3 أيام
  for (let i = 30; i >= 1; i--) rows.push(day(add(today, -i), { 'منتج ب': [2, 40, ''] }));
  // C: نادر البيع (أقل من الحد) ونافد: لا يظهر
  rows.push(day(add(today, -50), { 'منتج ج': [1, 10, ''] }));
  // D: نافد لكنه غير موجود في المخزون الحالي (لا نعرف حالته): لا يظهر
  for (let i = 20; i >= 5; i--) rows.push(day(add(today, -i), { 'منتج د': [5, 50, ''] }));
  const inv = [{ name: 'منتج أ', qty: 0, sku: '111' }, { name: 'منتج أ', qty: 0, sku: '111' }, { name: 'منتج ب', qty: 6, sku: '222' }, { name: 'منتج ج', qty: 0 }, { name: 'غير محدود', qty: 0, unlimited: true }];
  const r = lostSales(rows, inv, today);
  assert.equal(r.outCount, 1);
  const a = r.items[0];
  assert.equal(a.name, 'منتج أ'); assert.equal(a.sku, '111'); assert.equal(a.rate, 4); assert.equal(a.price, 25);
  assert.equal(a.lostPerDay, 100); assert.equal(a.daysOut, 10); assert.equal(a.lostSoFar, 1000);
  assert.equal(r.lostPerDay, 100);
  assert.equal(r.soonCount, 1); assert.equal(r.soon[0].name, 'منتج ب'); assert.equal(r.soon[0].cover, 3);
});
