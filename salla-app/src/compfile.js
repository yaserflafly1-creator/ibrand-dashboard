// ملف مقارنة المنافسين (مثل iBrand_vs_Competitors.xlsx): يُقرأ في المتصفح ويُرفع صفوفاً، ونحسب منه الملخص والجدول.
import { normText } from './suggest.js';
const num = (v) => { const n = Number(String(v ?? '').replace(/[^\d.\-]/g, '')); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null; };
const str = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// صفوف من المتصفح: [barcode, code, nameAr, nameEn, brand, cat, ourPrice, p1..pn]
export function cleanRows(rows, nComp) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows.slice(0, 2000) : []) {
    if (!Array.isArray(r)) continue;
    const barcode = String(r[0] ?? '').replace(/\D/g, '').slice(0, 20);
    const name = str(r[2], 200) || str(r[3], 200);
    if (barcode.length < 6 || !name) continue;
    const prices = Array.from({ length: nComp }, (_, i) => num(r[7 + i]));
    out.push({ barcode, code: str(r[1], 30), name, nameEn: str(r[3], 200), brand: str(r[4], 80), cat: str(r[5], 80), our: num(r[6]), prices });
  }
  return out;
}

const median = (a) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r1 = (n) => Math.round(n * 10) / 10;

export function compFileView(rows, comps, sales, { q = '', comp = '', mode = '', sort = 'sales', page = 1, size = 100 } = {}) {
  const ci = comps.indexOf(comp);
  // ملخص كل منافس: الأصناف المشتركة، ونحن أرخص/أغلى (أكثر من 2%)، ووسيط الفرق
  const summary = comps.map((c, i) => {
    let shared = 0, cheaper = 0, pricier = 0; const diffs = [];
    for (const r of rows) { const p = r.prices[i]; if (!p || !r.our) continue; shared++; const d = (r.our / p - 1) * 100; diffs.push(d); if (d < -2) cheaper++; else if (d > 2) pricier++; }
    return { competitor: c, shared, cheaper, pricier, same: shared - cheaper - pricier, medianDiff: r1(median(diffs)) };
  });
  const enriched = rows.map((r) => {
    let minP = null, minC = '', n = 0;
    r.prices.forEach((p, i) => { if (p) { n++; if (minP === null || p < minP) { minP = p; minC = comps[i]; } } });
    const ref = ci >= 0 ? r.prices[ci] : minP;
    return { ...r, minPrice: minP, cheapest: minC, nComp: n, ref, diffPct: r.our && ref ? r1((r.our / ref - 1) * 100) : null, sold30: sales.get(normText(r.name)) || 0 };
  });
  const overall = { products: rows.length, withComp: enriched.filter((r) => r.nComp).length, weCheapest: enriched.filter((r) => r.nComp && r.our && r.our <= r.minPrice * 1.02).length, wePricier: enriched.filter((r) => r.nComp && r.our && r.our > r.minPrice * 1.02).length,
    pricierSelling: enriched.filter((r) => r.nComp && r.our && r.our > r.minPrice * 1.02 && r.sold30 > 0).length, live: rows.filter((r) => r.live).length };
  const qq = normText(q);
  let list = enriched.filter((r) => (ci < 0 || r.prices[ci]) && r.nComp && (!qq || normText(`${r.name} ${r.nameEn} ${r.brand} ${r.barcode}`).includes(qq))
    && (!mode || (mode === 'exp' ? r.diffPct > 2 : mode === 'chp' ? r.diffPct < -2 : true)));
  const by = { sales: (a, b) => b.sold30 - a.sold30 || (b.diffPct ?? -1e9) - (a.diffPct ?? -1e9), diff: (a, b) => (b.diffPct ?? -1e9) - (a.diffPct ?? -1e9), cheap: (a, b) => (a.diffPct ?? 1e9) - (b.diffPct ?? 1e9), name: (a, b) => a.name.localeCompare(b.name, 'ar') };
  list.sort(by[sort] || by.sales);
  const total = list.length, pg = Math.max(1, Math.floor(page) || 1), sz = Math.min(500, Math.max(10, Math.floor(size) || 100));
  return { summary, overall, total, page: pg, size: sz, rows: list.slice((pg - 1) * sz, pg * sz).map((r) => ({ barcode: r.barcode, code: r.code, name: r.name, brand: r.brand, our: r.our, live: !!r.live, fileOur: r.fileOur ?? null, prices: r.prices, minPrice: r.minPrice, cheapest: r.cheapest, diffPct: r.diffPct, sold30: r.sold30 })) };
}
