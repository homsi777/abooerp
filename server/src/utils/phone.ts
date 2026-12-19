/**
 * أرقام الهواتف في دفتر الشحن: تُخزَّن دائماً بصيغة دولية كاملة (+963…) ويُخفى
 * الكود الدولي عن المستخدم في الواجهة. نفس المنطق موجود في الواجهة
 * (src/lib/shipping/phoneNormalize.ts) — حافظ على تطابق النسختين.
 */
const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EXT_ARABIC_INDIC = '۰۱۲۳۴۵۶۷۸۹';

function toWesternDigits(input: string): string {
  return input
    .replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(EXT_ARABIC_INDIC.indexOf(d)));
}

/** يعيد '' للفارغ، و'+963XXXXXXXXX' للأرقام السورية (بدون الصفر الأول)، و'+CC…' لأي رقم دولي صريح آخر. */
export function normalizePhoneE164(raw: string | null | undefined): string {
  const s = toWesternDigits(String(raw ?? '')).trim();
  if (!s) return '';
  const digits = s.replace(/\D/g, '');
  if (!digits) return '';
  const explicitIntl = s.startsWith('+') || digits.startsWith('00');
  let intl = '';
  if (explicitIntl) {
    intl = digits.startsWith('00') ? digits.slice(2) : digits;
  } else if (digits.startsWith('963') && digits.length >= 11) {
    intl = digits;
  } else {
    intl = `963${digits.replace(/^0+/, '')}`;
  }
  if (intl.startsWith('963')) {
    const national = intl.slice(3).replace(/^0+/, '');
    return national ? `+963${national}` : '';
  }
  return intl ? `+${intl}` : '';
}

/** الشكل الظاهر للمستخدم: السوري بدون +963 وبصفر محلي (09…)، وغيره كما هو. */
export function phoneToLocalDisplay(stored: string | null | undefined): string {
  const v = String(stored ?? '').trim();
  if (!v) return '';
  if (v.startsWith('+963')) return `0${v.slice(4)}`;
  return v;
}
