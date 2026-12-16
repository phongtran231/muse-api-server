'use strict';

/**
 * Language-independent reading of a model reply that came back WITHOUT media.
 *
 * Meta answers in the language of the prompt (Korean, Arabic, Russian, Bengali, Spanish, ...),
 * so English phrases miss most limit / region notices. This lexicon covers the few ideas those
 * notices are built from, in the languages seen in the gateway logs, and only counts a sentence
 * when two ideas meet in it ("limit" + "7 days", "country/region" + "not available"), so a reply
 * that merely echoes the prompt ("a train in the countryside") is not misread.
 *
 * classifyReply(text) -> 'weekly_cap' | 'daily_cap' | 'cap' | 'region' | 'refusal' | null
 *   weekly_cap / daily_cap / cap: the account hit a video limit (switch account, rest it);
 *   region: video is not available for the account's country/region (switch account);
 *   refusal: the model declined the prompt or asked the customer something (fail fast);
 *   null: nothing recognised (the caller may retry once on another account).
 */

const words = (list) => new RegExp(list.join('|'), 'i');

// "limit / quota / allowance"
const LIMIT = words([
  '\\blimits?\\b', '\\bquotas?\\b', '\\ballowance\\b', '\\bcap\\b',
  '限制', '限额', '额度', '上限', '配额', '限額', '額度',            // zh
  '한도', '제한',                                                   // ko
  '制限', '上限',                                                   // ja
  '(^|\\s)(ال|لل)حد(?=\\s|$|[،.:؛])', 'حد (توليد|الفيديو|الفيديوهات|الـ|ال٢٤|الـ24)', '(^|\\s)(ال)?حصة(?=\\s|$|[،.:؛])',      // ar: whole word (not أحد / الحديقة); bare حد is 'anyone' in Egyptian
  'лимит', 'ліміт', 'ограничени', 'обмеженн',                       // ru, uk
  'सीमा', 'लिमिट',                                                  // hi
  'সীমা', 'লিমিট',                                                  // bn
  'سقف',                                                             // fa
  '\\bbatas\\b', '\\bkuota\\b', '\\blimit\\b',                      // id, ms
  'giới hạn', 'hạn mức',                                            // vi
  'ขีดจำกัด', 'โควตา',                                              // th
  'محدودیت',                                                        // fa
  '\\bsınır', '\\blimit',                                           // tr
  '\\blimite\\b', '\\blímite\\b', '\\bcota\\b',                     // pt, es, it, fr
  '\\bLimit\\b', '\\bKontingent',                                   // de
  'ლიმიტ',                                                          // ka
]);

// "reached / used up / exhausted"
const REACHED = words([
  '\\breached\\b', '\\bhit\\b', '\\bused up\\b', '\\bexhausted\\b', '\\bmaxed out\\b',
  '达到', '已达', '用完', '用尽', '用光', '達到',
  '도달', '소진', '초과', '다 사용',
  '達し', '到達', '使い切',
  'وصلت', 'وصل', 'بلغت', 'استنفد', 'خلص', 'اتبلغ', 'اتبلّغ',
  'достигнут', 'исчерпан', 'досягнут', 'вичерпан',
  'पहुँच', 'पहुंच', 'पूरी हो', 'खत्म',
  'পৌঁছে', 'শেষ হয়ে',
  'tercapai', 'habis', 'sudah penuh',
  'đã đạt', 'đã hết', 'vượt',
  'ถึงขีด', 'หมดแล้ว', 'ครบ',
  'رسیده', 'تمام شده',
  'ulaşıldı', 'doldu', 'tükendi',
  'atingido', 'atingiu', 'esgotad', 'alcanzad', 'agotad', 'atteint', 'épuisé', 'raggiunt', 'esaurit', 'erreicht', 'aufgebraucht',
  'ამოიწურა', 'მიღწეულ',
]);

// "7 days / weekly"
const WEEK = words([
  '\\b(7|seven)[- ]days?\\b', '\\bweekly\\b', '\\bper[- ]week\\b', '\\bthis week\\b',
  '7\\s*天', '七天', '每周', '本周', '一周', '每週', '本週', '7\\s*日間', '週間',
  '7\\s*일', '주간', '이번 주', '일주일',
  '7\\s*أيام', 'أسبوع', 'اسبوع', 'أسبوعي',
  '7\\s*дн', 'недел', 'тижн',
  '7\\s*दिन', 'साप्ताहिक', 'हफ़्त', 'हफ्त',
  '[7৭]\\s*দিন', 'সাপ্তাহিক',
  '7\\s*hari', '\\bminggu', 'seminggu',
  '7\\s*ngày', '\\btuần\\b',
  '7\\s*วัน', 'สัปดาห์',
  '[7۷]\\s*روز', 'هفته',
  '7\\s*gün', 'haftalık', '\\bhafta',
  '7\\s*dias', '7\\s*días', '\\bsemana', '7\\s*jours', '\\bsemaine', 'hebdomadaire', '7\\s*giorni', 'settiman', '7\\s*Tage', '\\bWoche', 'wöchentlich',
  '7\\s*დღ', 'კვირ',
]);

// "24 hours / today / daily"
const DAY = words([
  '\\b24[- ]?hours?\\b', '\\bdaily\\b', '\\btoday', '\\bper[- ]day\\b',
  '24\\s*小时', '24\\s*小時', '今天', '今日', '每日', '每天',
  '24\\s*시간', '오늘', '하루', '24\\s*時間', '本日',
  '24\\s*ساعة', 'اليوم', 'النهارده', 'يومي',
  '24\\s*час', 'сегодня', 'сьогодні', 'суточн', 'добов',
  '24\\s*घंटे', 'आज', 'दैनिक',
  '[2২][4৪]\\s*ঘণ্টা', 'আজ', 'দৈনিক',
  '24\\s*jam', 'hari ini', 'harian',
  '24\\s*giờ', 'hôm nay', 'hằng ngày', 'hàng ngày',
  '24\\s*ชั่วโมง', 'วันนี้', 'รายวัน',
  '24\\s*ساعت', 'امروز', 'روزانه',
  '24\\s*saat', 'bugün', 'günlük',
  '24\\s*horas', '\\bhoje\\b', '\\bhoy\\b', 'diári', '24\\s*heures', "aujourd['’]hui", 'quotidien', '24\\s*ore', '\\boggi\\b', 'giornalier', '24\\s*Stunden', '\\bheute\\b', 'täglich',
  '24\\s*საათ', 'დღეს',
]);

// "country / region"
const REGION = words([
  '\\bcountry\\b', '\\bcountries\\b', '\\bregion', '\\bregional\\b',
  '国家', '地区', '地區', '區域', '국가', '지역', '国や地域', '地域',
  'البلد', 'بلد', 'دولة', 'المنطقة', 'منطقة', 'منطقه',
  'стран', 'регион', 'країн', 'регіон',
  'देश', 'क्षेत्र', 'দেশ', 'অঞ্চল',
  '\\bnegara\\b', '\\bwilayah\\b', '\\bkawasan\\b', '\\bdaerah\\b',
  'quốc gia', 'khu vực',
  'ประเทศ', 'ภูมิภาค',
  'کشور', 'منطقه',
  '\\bülke', '\\bbölge',
  '\\bpaís', '\\bregião', '\\bregión', '\\bpays\\b', '\\brégion', '\\bpaese', '\\bregione', '\\bRegion\\b', '\\bLand(es)?\\b',
  'ქვეყან', 'რეგიონ',
]);

// "not available / unavailable / not supported"
const UNAVAILABLE = words([
  '\\bunavailable\\b', '\\bnot available\\b', "\\bisn['’]?t available\\b", '\\bnot supported\\b', '\\bnot offered\\b', '\\brestrict',
  '不可用', '无法使用', '無法使用', '不支持', '不支援', '未开放', '未開放', '不提供',
  '사용할 수 없', '지원되지 않', '이용할 수 없', '제공되지 않',
  '利用できません', 'ご利用いただけません', 'サポートされていません', '提供されていません',
  'غير متاح', 'غير متوفر', 'ما متاحش', 'مش متاح', 'مو متاح', 'غير مدعوم',
  'недоступн', 'не доступн', 'не поддерживается', 'не підтримується',
  'उपलब्ध नहीं', 'समर्थित नहीं',
  'উপলব্ধ নয়', 'উপলব্ধ নেই', 'পাওয়া যায় না', 'সমর্থিত নয়',
  'tidak tersedia', 'tak tersedia', 'tidak didukung', 'tidak disokong',
  'không khả dụng', 'không có sẵn', 'không được hỗ trợ', 'không hỗ trợ',
  'ไม่พร้อมใช้งาน', 'ไม่สามารถใช้งาน', 'ไม่รองรับ',
  'در دسترس نیست', 'پشتیبانی نمی',
  'kullanılamıyor', 'mevcut değil', 'desteklenmiyor',
  'não está disponível', 'indisponível', 'no está disponible', 'no disponible', "n['’]est pas disponible", 'indisponible', 'non è disponibile', 'non disponibile', 'nicht verfügbar', 'nicht unterstützt',
  'მიუწვდომელ', 'ხელმისაწვდომი არ',
]);

// "could not / cannot make it" (a refusal), used only when no limit / region notice is present.
const CANNOT = words([
  "\\b(couldn['’]?t|could not|can['’]?t|cannot|unable to|not able to|wasn['’]?t able)\\b",
  '无法', '不能', '没办法', '沒辦法', '無法', '不可以',
  '할 수 없', '못 ', '못했', '수 없어',
  'できません', 'できませんでした', 'できない',
  'لا أستطيع', 'لا يمكن', 'لم أتمكن', 'ما قدرت', 'مقدرتش', 'ماقدرتش', 'ما اقدر', 'تعذر',
  'не могу', 'не смог', 'не удалось', 'не можу', 'не вдалося', 'не змог',
  'नहीं कर सक', 'नहीं बना', 'नहीं बन',
  'পারছি না', 'পারিনি', 'পারব না', 'সম্ভব নয়',
  'tidak dapat', 'tidak bisa', 'tak dapat', 'tak boleh', 'gagal',
  'không thể', 'không tạo được',
  'ไม่สามารถ', 'ทำไม่ได้',
  'نمی‌توانم', 'نمی توانم', 'نتوانستم', 'امکان‌پذیر نیست',
  'yapamıyorum', 'yapamadım', 'oluşturulamadı', 'oluşturamadım',
  'não consegui', 'não posso', 'não foi possível', 'no pude', 'no puedo', 'no se pudo', 'no fue posible',
  "je n['’]ai pas pu", 'je ne peux pas', 'impossible de', 'non sono riuscit', 'non posso', 'non è stato possibile',
  'konnte nicht', 'kann nicht', 'nicht möglich',
  'ვერ ',
]);

// "not a daily limit", "bukan batas harian", "दैनिक सीमा नहीं": the sentence denies a limit.
const NOT_LIMIT = words([
  "\\bnot (a|the|any|your)\\b[^.!?\\n]{0,25}\\b(limit|quota|cap)",
  "\\b(limit|quota|cap)\\b[^.!?\\n]{0,10}\\b(is|was)n['’]?t\\b",
  '\\bbukan\\b', '\\bno (es )?(el|un) l[íi]mite', "n['’]est pas (une|la) limite", 'non è (un|il) limite', '\\bkein(e)? (Limit|Kontingent)',
  'सीमा नहीं', 'সীমা নয়', 'không phải', 'ليس حد', 'مش حد', 'не лимит', 'не ліміт', '不是.{0,6}(限制|限额)', '아니', 'değil',
]);

// A question to the customer ends with a question mark in any script.
const QUESTION_END = /[?？؟]\s*(\[\[hatch_widget:[^\]]+\]\]\s*)*$/;

/** Splits a reply into sentences (Latin, CJK, Arabic, Devanagari/Bengali stops, newlines). */
function sentences(text) {
  return String(text || '')
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, ' ')
    .split(/(?<=[.!?。！？؟।])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function classifyReply(text) {
  const parts = sentences(text);
  let limit = null;
  let region = false;
  for (const s of parts) {
    if (REGION.test(s) && UNAVAILABLE.test(s)) region = true;
    if (LIMIT.test(s) && !NOT_LIMIT.test(s) && (REACHED.test(s) || WEEK.test(s) || DAY.test(s))) {
      // "the 7-day limit reached today": the week names the limit, "today" only when it happened.
      const weekly = WEEK.test(s);
      const daily = DAY.test(s) && !weekly;
      const kind = weekly ? 'weekly_cap' : daily ? 'daily_cap' : 'cap';
      // A weekly notice outranks a daily one mentioned in passing.
      if (!limit || kind === 'weekly_cap' || (limit === 'cap' && kind === 'daily_cap')) limit = kind;
    }
  }
  // A region notice often adds "this is not a daily limit": it decides.
  if (region) return 'region';
  if (limit) return limit;
  const whole = String(text || '').trim();
  if (QUESTION_END.test(whole) || parts.some((s) => CANNOT.test(s))) return 'refusal';
  return null;
}

module.exports = { classifyReply };
