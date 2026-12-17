// i18n/rules.js
// منبع محتوای «قوانین و شرایط استفاده».
//  • فارسی = تنها متن مرجع: bot_texts.rulesText (قابل ویرایش از پنل مدیریت) و در نبود آن defaultRules.js.
//  • ⚠️ زبان‌های انگلیسی/ترکی و متن‌های مربوط به آن‌ها از پروژه حذف شده‌اند (ربات اکنون فقط فارسی است).

const crypto = require('crypto');
const { RULES_TEXT: RULES_FA } = require('../defaultRules');

const RULES_DEFAULTS = { fa: RULES_FA };

// کلید رکورد در جدول bot_texts (قابل ویرایش از «مدیریت متن‌های ربات»)
const RULES_TEXT_KEYS = { fa: 'rulesText' };

// حد امن طول هر پیام (سقف تلگرام ۴۰۹۶ است)
const MAX_PAGE_LENGTH = 3500;

function sha12(text) {
  return crypto.createHash('sha256').update(String(text).replace(/\s+/g, ' ').trim(), 'utf8').digest('hex').slice(0, 12);
}

// نسخه‌ی قوانین = اثر انگشت متن فارسی مرجع؛ با تغییر متن مرجع، نسخه هم عوض می‌شود.
function getRulesVersion(getText, defaults = RULES_DEFAULTS) {
  const fa = readText('fa', getText, defaults);
  return fa ? 'v-' + sha12(fa) : null;
}

function readText(lang, getText, defaults) {
  let value = null;
  try {
    value = typeof getText === 'function' ? getText(RULES_TEXT_KEYS[lang], defaults[lang]) : defaults[lang];
  } catch (e) {
    value = defaults[lang];
  }
  if (typeof value !== 'string' || !value.trim()) value = defaults[lang];
  if (typeof value !== 'string' || !value.trim()) return null;
  return value;
}

// خروجی: { ok:true, text, version } یا { ok:false, reason:'missing' } (خطای پیکربندی واقعی)
function resolveRules(lang, getText, defaults = RULES_DEFAULTS) {
  if (!RULES_TEXT_KEYS[lang]) return { ok: false, reason: 'bad_lang' };
  const text = readText(lang, getText, defaults);
  if (!text) return { ok: false, reason: 'missing' };
  const version = getRulesVersion(getText, defaults);
  if (!version) return { ok: false, reason: 'missing' };
  return { ok: true, text, version };
}

// تقسیم متن طولانی به صفحه‌های مرتب، بدون بریدن وسط بند/خط (و هرگز حذف بخشی از متن)
function paginate(text, maxLen = MAX_PAGE_LENGTH) {
  const clean = String(text).replace(/\r\n/g, '\n').trim();
  if (clean.length <= maxLen) return [clean];

  const pieces = [];
  for (const para of clean.split(/\n{2,}/)) {
    if (para.length <= maxLen) {
      pieces.push(para);
      continue;
    }
    // بند خیلی طولانی: خط‌به‌خط، و در صورت نیاز تکه‌تکه با طول ثابت
    let buf = '';
    for (const line of para.split('\n')) {
      if (line.length > maxLen) {
        if (buf) { pieces.push(buf); buf = ''; }
        for (let i = 0; i < line.length; i += maxLen) pieces.push(line.slice(i, i + maxLen));
        continue;
      }
      if ((buf ? buf.length + 1 : 0) + line.length > maxLen) {
        pieces.push(buf);
        buf = line;
      } else {
        buf = buf ? buf + '\n' + line : line;
      }
    }
    if (buf) pieces.push(buf);
  }

  const pages = [];
  let current = '';
  for (const piece of pieces) {
    if (!current) { current = piece; continue; }
    if (current.length + 2 + piece.length <= maxLen) current += '\n\n' + piece;
    else { pages.push(current); current = piece; }
  }
  if (current) pages.push(current);
  return pages;
}

module.exports = {
  RULES_DEFAULTS,
  RULES_TEXT_KEYS,
  MAX_PAGE_LENGTH,
  resolveRules,
  getRulesVersion,
  paginate
};
