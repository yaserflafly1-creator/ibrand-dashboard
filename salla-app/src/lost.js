// المبيعات الضائعة بسبب النفاد: لكل صنف نافد الآن نقدّر معدل بيعه اليومي من آخر 30 يوماً كان يبيع فيها،
// ونعدّ «نافد منذ» من آخر يوم بيع (الصنف الرائج يتوقف بيعه فور نفاده). تقدير وليس رقماً محاسبياً.
import { normText } from './suggest.js';
const DAY = 864e5;
const between = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);

export function lostSales(rows, inv, today, { minRate = 0.2, maxOutDays = 90, soonDays = 7 } = {}) {
  // مبيعات كل صنف يومياً
  const prod = new Map();
  for (const d of rows) for (const [name, v] of Object.entries(d.prod || {})) {
    const k = normText(name), e = prod.get(k) || { name, days: new Map() };
    const x = e.days.get(d.day) || [0, 0]; x[0] += Number(v[0]) || 0; x[1] += Number(v[1]) || 0; e.days.set(d.day, x);
    prod.set(k, e);
  }
  // المخزون الحالي بالاسم (مجموع الخيارات)
  const stock = new Map();
  for (const it of inv || []) {
    const k = normText(it.name), e = stock.get(k) || { qty: 0, unlimited: false, sku: '', img: '' };
    e.qty += Number(it.qty) || 0; e.unlimited = e.unlimited || !!it.unlimited; e.sku = e.sku || String(it.sku || ''); e.img = e.img || String(it.img || '');
    stock.set(k, e);
  }
  const out = [], soon = [];
  for (const [k, p] of prod) {
    const st = stock.get(k); if (!st || st.unlimited) continue;   // لا نعرف مخزونه، أو غير محدود
    const sold = [...p.days].filter(([, x]) => x[0] > 0).map(([day]) => day).sort();
    if (!sold.length) continue;
    const last = sold[sold.length - 1], from = addDays(last, -29), first = sold[0] > from ? sold[0] : from;
    let q = 0, t = 0, n = 0; for (const [day, x] of p.days) if (day >= from && day <= last) { q += x[0]; t += x[1]; if (x[0] > 0) n++; }
    if (n < 3) continue;   // بيع متقطع (يوم أو يومان): لا يكفي لتقدير معدل
    const span = Math.max(7, between(first, last) + 1), rate = q / span, price = q ? t / q : 0;
    if (rate < minRate) continue;
    if (st.qty <= 0) {
      const daysOut = Math.max(0, between(last, today)), counted = Math.min(daysOut, maxOutDays);
      out.push({ name: p.name, sku: st.sku, img: st.img, rate: Math.round(rate * 10) / 10, price: Math.round(price * 100) / 100, lostPerDay: Math.round(rate * price), daysOut, lastSale: last, lostSoFar: Math.round(rate * price * counted) });
    } else if (st.qty / rate < soonDays) {
      soon.push({ name: p.name, sku: st.sku, qty: st.qty, rate: Math.round(rate * 10) / 10, cover: Math.round((st.qty / rate) * 10) / 10, lostPerDay: Math.round(rate * price) });
    }
  }
  out.sort((a, b) => b.lostPerDay - a.lostPerDay); soon.sort((a, b) => a.cover - b.cover);
  return {
    outCount: out.length, lostPerDay: out.reduce((a, x) => a + x.lostPerDay, 0), lostSoFar: out.reduce((a, x) => a + x.lostSoFar, 0),
    soonCount: soon.length, items: out.slice(0, 200), soon: soon.slice(0, 100)
  };
}
