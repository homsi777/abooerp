/**
 * سعر الصرف المعروض في دفتر الشحن: كم ليرة سورية تساوي 1 دولار.
 * للعرض فقط — القيم المخزنة والمحسوبة تبقى بالدولار دائماً.
 */
const STORAGE_KEY = 'abooerp.ledger.sypPerUsd';

export function loadSypRate(): number {
  try {
    const n = Number(globalThis.localStorage?.getItem(STORAGE_KEY));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export function saveSypRate(rate: number): void {
  try {
    if (rate > 0) globalThis.localStorage?.setItem(STORAGE_KEY, String(rate));
    else globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    /* التخزين غير متاح — يبقى السعر لهذه الجلسة فقط */
  }
}

/** "16$ / 2,368 SY" — أو النص كما هو إن لم يوجد سعر أو كان المبلغ غير موجب. */
export function formatUsdWithSyp(rawUsd: string, rate: number): string {
  const n = Number(String(rawUsd).replace(/,/g, '').trim());
  if (!rate || !Number.isFinite(n) || n <= 0) return rawUsd;
  const usd = n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const syp = Math.round(n * rate).toLocaleString('en-US');
  return `${usd}$ / ${syp} SY`;
}
