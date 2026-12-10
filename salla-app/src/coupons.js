// إحصاءات الكوبونات: قائمة الكوبونات في سلة لا تحمل الاستخدام والمبيعات، فنحسبها من الطلبات المصفّاة بكود الكوبون
// (GET /orders?coupon=CODE) على دفعات في الخلفية. الكوبون المنتهي يُحسب مرة واحدة، والنشط يُعاد حسابه كل 6 ساعات.
const VALID = (s) => s === 'completed' || s === 'shipping';
const REFRESH_ACTIVE_MS = 6 * 3600e3;

export async function couponWork(env, merchant, get, deps, now = Date.now(), opt = {}) {
  const { getMeta, setMeta, normalizeOrder, riyadhDay } = deps;
  const maxPages = opt.maxPages ?? 25, today = riyadhDay(now);
  const day = (s) => String(s || '').slice(0, 10);
  // القائمة: نخزّنها ساعة في KV كي لا نجلب صفحاتها كل خمس دقائق
  let list = null;
  const raw = env.TOKENS && await env.TOKENS.get('cpnlist:' + merchant);
  if (raw) { try { list = JSON.parse(raw); } catch (e) { list = null; } }
  if (!list) {
    list = [];
    for (let page = 1; page <= 30; page++) {
      const j = await get('/coupons', { page });
      for (const c of j.data || []) if (c.status !== 'deleted' && c.code) list.push([String(c.code), day(c.start_date), day(c.expiry_date), c.status || '']);
      if (page >= (j.pagination?.totalPages ?? 1)) break;
    }
    if (env.TOKENS) await env.TOKENS.put('cpnlist:' + merchant, JSON.stringify(list), { expirationTtl: 3600 });
  }
  const stats = await getMeta(env.DB, merchant, 'cpn_stats', {});
  let cur = await getMeta(env.DB, merchant, 'cpn_cursor', null);
  const ended = ([, , exp, st]) => (exp && exp < today) || st === 'inactive';
  const due = (c) => {
    const s = stats[c[0]];
    if (!s) return true;                       // لم يُحسب بعد
    if (s.complete) return false;              // منتهٍ وحُسب نهائياً
    if (ended(c)) return true;                 // انتهى منذ آخر حساب: حساب أخير
    return now - (s.at || 0) >= REFRESH_ACTIVE_MS;   // نشط: كل 6 ساعات
  };
  // الأحدث أولاً (بتاريخ البداية)
  const queue = list.slice().sort((a, b) => (b[1] || '').localeCompare(a[1] || '')).filter((c) => due(c) && (!cur || c[0] !== cur.code));
  let pages = 0;
  while (pages < maxPages) {
    if (!cur) { const c = queue.shift(); if (!c) break; cur = { code: c[0], from: c[1] || '2025-01-01', to: c[2] && c[2] < today ? c[2] : today, final: ended(c), page: 1, orders: 0, valid: 0, sales: 0, cust: [] }; }
    const j = await get('/orders', { coupon: cur.code, from_date: cur.from, to_date: cur.to, per_page: 30, page: cur.page }); pages++;
    const seen = new Set(cur.cust);
    for (const r of j.data || []) {
      const o = normalizeOrder(r); if (o.draft || o.status === 'unpaid') continue;
      cur.orders++; if (VALID(o.status)) { cur.valid++; cur.sales += o.total; if (o.customerId != null) seen.add(String(o.customerId)); }
    }
    cur.cust = [...seen];
    if (cur.page >= (j.pagination?.totalPages ?? 1)) {
      stats[cur.code] = { orders: cur.orders, valid: cur.valid, sales: Math.round(cur.sales * 100) / 100, customers: cur.cust.length, at: now, complete: cur.final };
      cur = null;
    } else cur.page++;
  }
  await setMeta(env.DB, merchant, 'cpn_stats', stats);
  await setMeta(env.DB, merchant, 'cpn_cursor', cur);
  return { pages, left: queue.length + (cur ? 1 : 0) };
}
