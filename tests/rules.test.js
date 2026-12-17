// tests/rules.test.js
// ⚠️ انتخاب زبان از پروژه حذف شده؛ i18n/rules.js دیگر RULES_EN/RULES_TR را export نمی‌کند و
// resolveRules فقط 'fa' را می‌شناسد. این تست همان رفتارهای قبلی (override پنل، نسخه‌دهی بر اساس
// محتوا، صفحه‌بندی بدون افتادگی متن) را فقط برای فارسی و برای حالت «زبان نامعتبر» بازنویسی می‌کند.
const assert = require('assert');
const { resolveRules, paginate, RULES_DEFAULTS, RULES_TEXT_KEYS } = require('../i18n/rules');

module.exports = function run(t) {
  t('فقط fa در RULES_DEFAULTS/RULES_TEXT_KEYS وجود دارد', () => {
    assert.deepStrictEqual(Object.keys(RULES_DEFAULTS), ['fa']);
    assert.deepStrictEqual(Object.keys(RULES_TEXT_KEYS), ['fa']);
  });

  t('قوانین فارسی بدون override پنل، از متن پیش‌فرض خودش خوانده می‌شود', () => {
    const fa = resolveRules('fa', undefined);
    assert.strictEqual(fa.ok, true);
    assert.ok(fa.text.length > 100);
  });

  t('زبان نامعتبر/حذف‌شده (مثلاً en یا tr از قبل حذف چندزبانگی) خطای واضح می‌دهد، نه کرش', () => {
    assert.strictEqual(resolveRules('en', undefined).ok, false);
    assert.strictEqual(resolveRules('en', undefined).reason, 'bad_lang');
    assert.strictEqual(resolveRules('tr', undefined).ok, false);
    assert.strictEqual(resolveRules('xx', undefined).ok, false);
  });

  t('نبود متن قوانین فارسی، خطای پیکربندی واقعی است (نه پیام خالی)', () => {
    const brokenDefaults = { fa: '' };
    const res = resolveRules('fa', undefined, brokenDefaults);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.reason, 'missing');
  });

  t('override پنل مدیریت برای فارسی، متن را عوض می‌کند', () => {
    const fakeGetText = (key, def) => (key === 'rulesText' ? 'متن ویژه‌ی تست' : def);
    const res = resolveRules('fa', fakeGetText);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.text, 'متن ویژه‌ی تست');
  });

  t('تغییر متن فارسیِ مرجع، نسخه (version) قوانین را عوض می‌کند', () => {
    const v1 = resolveRules('fa', undefined).version;
    const fakeGetText = (key, def) => (key === 'rulesText' ? def + ' ویرایش جدید' : def);
    const v2 = resolveRules('fa', fakeGetText).version;
    assert.notStrictEqual(v1, v2);
  });

  t('صفحه‌بندی متن طولانی چیزی از متن اصلی حذف نمی‌کند', () => {
    const long = Array.from({ length: 40 }, (_, i) => `بند شماره ${i} با کمی متن اضافه برای طولانی‌تر شدن.`).join('\n\n');
    const pages = paginate(long, 400);
    assert.ok(pages.length > 1);
    assert.strictEqual(pages.join('\n\n'), long);
    for (const p of pages) assert.ok(p.length <= 400 + 1); // کمی تلورانس برای بندهای مرزی
  });

  t('متن کوتاه‌تر از حد مجاز، فقط یک صفحه می‌شود', () => {
    const pages = paginate('یک متن کوتاه.', 400);
    assert.strictEqual(pages.length, 1);
  });
};
