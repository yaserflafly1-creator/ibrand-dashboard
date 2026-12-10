// أسباب إلغاء الطلبات: تكتبها الفروع كملاحظة عند تغيير الحالة إلى «ملغي» في سجل الطلب. نصنّفها في مجموعات ثابتة.
const AR = (t) => String(t || '').toLowerCase().replace(/[ً-ْـ]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/\s+/g, ' ').trim();
export const CANCEL_REASONS = [
  ['عدم توفر المنتج', /عدم توفر|عدم التوفر|غير متوفر|مو متوفر|ما متوفر|نفد|نفاد|نقص|نافذ|منتهي من المخزون|out of stock/],
  ['طلب مكرر', /مكرر|تكرار|طلب اخر|نفس الطلب/],
  ['عدم رد العميل', /لا يرد|ما رد|مارد|ما يرد|ماياخذ|عدم الرد|عدم رد|ما يرد|لم يرد|مغلق|تعذر التواصل|صعوبه التواصل|لم نتمكن من التواصل|خارج التغطيه/],
  ['بطلب العميل', /بطلب العميل|طلب العميل|رغبه العميل|العميل لا يرغب|العميل الغي|الغاء العميل|العميل الغاء|العميل يريد|تراجع|غير رايه|اعتذر|لا يرغب|من العميل/],
  ['مشكلة في الدفع', /الدفع|دفع|بطاقه|البطاقه|تابي|تمارا|مدي|رفض|فشل|عربون|تحويل/],
  ['العنوان أو الشحن', /عنوان|العنوان|الشحن|التوصيل|المندوب|المدينه|خارج النطاق|موقع|لوكيشن/],
  ['تأخر الطلب', /تاخر|تاخير|متاخر|وقت/],
  ['خطأ في السعر أو المنتج', /سعر|السعر|خطا|غلط|منتج خاطئ/],
  ['طلب تجريبي', /تجريبي|تجربه|وهمي|اختبار|test/]
].map(([k, re]) => [k, re]);
export function classifyCancel(note) {
  const t = AR(note);
  if (!t) return 'بدون سبب مكتوب';
  for (const [k, re] of CANCEL_REASONS) if (re.test(t)) return k;
  return 'أخرى';
}
// ملاحظة الإلغاء من سجل الطلب (آخر تغيير إلى «ملغي» يحمل ملاحظة؛ وإن لم يوجد فآخر ملاحظة قبل الإلغاء)
export function cancelNote(histories) {
  const list = Array.isArray(histories) ? histories : [];
  const isCancel = (e) => e?.customized?.slug === 'canceled' || e?.status === 'ملغي' || /canceled|cancelled/i.test(String(e?.status || ''));
  const withNote = list.filter((e) => isCancel(e) && String(e.note || '').trim());
  if (withNote.length) return String(withNote[withNote.length - 1].note).trim();
  return '';
}
// ملاحظة حرّة قد تحوي رقم جوال أو اسماً: نُخفي الأرقام الطويلة ونقصّ النص
export const maskNote = (s) => String(s || '').replace(/\+?\d[\d\s-]{5,}\d/g, '••••').replace(/\s+/g, ' ').trim().slice(0, 120);

/* خلفية (من جدول الخمس دقائق): (1) نمسح الأيام القديمة لنجمع أرقام الطلبات الملغية، من الأحدث للأقدم حتى بداية الأرشيف؛
   (2) نقرأ سجل كل طلب ملغي لم يُصنَّف بعد ونستخرج سبب الإلغاء. المزامنة نفسها تسجّل الملغية الجديدة أولاً بأول. */
export async function cancelWork(env, merchant, get, deps, now = Date.now(), opt = {}) {
  const { getMeta, setMeta, upsertCanceled, pendingCancel, saveCancelReasons, normalizeOrder, riyadhDay, addDays } = deps;
  const maxPages = opt.maxPages ?? 24, maxReasons = opt.maxReasons ?? 40;
  const today = riyadhDay(now), floor = /^\d{4}-\d{2}-\d{2}$/.test(String(env.BACKFILL_FROM || '')) ? String(env.BACKFILL_FROM) : addDays(today, -(Number(env.BACKFILL_DAYS) || 400));
  const st = await getMeta(env.DB, merchant, 'cancel_scan', {}), exact = (await getMeta(env.DB, merchant, 'state', {})).dateMode === 'exact';
  let ptr = st.ptr || addDays(today, -1), page = st.page || 1, pages = 0;
  while (ptr >= floor && pages < maxPages) {   // يوم واحد في كل مرة: صفحات الطلبات ثم ننزل يوماً
    const from = exact ? ptr : addDays(ptr, -1), to = exact ? ptr : addDays(ptr, 1);
    const j = await get('/orders', { from_date: from, to_date: to, per_page: 30, page }); pages++;
    const rows = (j.data || []).map(normalizeOrder).filter((o) => !o.draft && o.day === ptr && o.status === 'canceled' && o.sallaId != null).map((o) => ({ id: o.sallaId, day: o.day }));
    if (rows.length) await upsertCanceled(env.DB, merchant, rows);
    if (page >= (j.pagination?.totalPages ?? 1)) { ptr = addDays(ptr, -1); page = 1; } else page++;
  }
  await setMeta(env.DB, merchant, 'cancel_scan', { ptr, page, done: ptr < floor, at: now });
  const ids = await pendingCancel(env.DB, merchant, maxReasons), out = [];
  for (let i = 0; i < ids.length; i += 8) {
    const res = await Promise.all(ids.slice(i, i + 8).map((id) => get(`/orders/${id}/histories`, {}).then((h) => ({ id, note: cancelNote(h.data) })).catch((e) => ({ id, err: String(e.message || e) }))));
    for (const r of res) {
      if (r.err && !/salla 404\b/.test(r.err)) continue;   // خطأ مؤقت: نعيده لاحقاً؛ الطلب المحذوف يُسجَّل بلا سبب
      out.push({ id: r.id, reason: r.err ? 'بدون سبب مكتوب' : classifyCancel(r.note), note: r.err ? '' : maskNote(r.note) });
    }
    if (res.some((r) => r.err && /salla 429\b/.test(r.err))) break;
  }
  if (out.length) await saveCancelReasons(env.DB, merchant, out);
  return { scanned: pages, reasons: out.length, ptr };
}
