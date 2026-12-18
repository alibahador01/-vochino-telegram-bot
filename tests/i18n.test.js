// tests/i18n.test.js
// ⚠️ انتخاب زبان از پروژه حذف شده؛ ربات اکنون فقط فارسی است. این تست دیگر پوشش en/tr را چک نمی‌کند
// (آن فایل‌ها اصلاً حذف شده‌اند: i18n/locales/en.js و i18n/locales/tr.js) و به‌جایش مطمئن می‌شود که:
//  ۱) زیرساخت ترجمه فقط fa را می‌شناسد،
//  ۲) زبان نامعتبر/قدیمی (مثلاً داده‌ی en/tr از قبل حذف چندزبانگی) باعث کرش یا متن خالی نمی‌شود و
//     همیشه با امان به فارسی برمی‌گردد،
//  ۳) جایگزینی متغیر {var} و قالب‌بندی عدد فارسی درست کار می‌کند،
//  ۴) کلیدهای مربوط به انتخاب زبان (که حذف شدند) دیگر در دیکشنری فارسی وجود ندارند.
const assert = require('assert');
const i18n = require('../i18n');
const fa = require('../i18n/locales/fa');

module.exports = function run(t) {
  t('تنها زبان پشتیبانی‌شده fa است', () => {
    assert.deepStrictEqual(i18n.SUPPORTED_LANGS, ['fa']);
    assert.deepStrictEqual(Object.keys(i18n.LOCALES), ['fa']);
  });

  t('isSupportedLang/normalizeLang فقط fa را معتبر می‌دانند', () => {
    assert.strictEqual(i18n.isSupportedLang('fa'), true);
    assert.strictEqual(i18n.isSupportedLang('en'), false);
    assert.strictEqual(i18n.isSupportedLang('tr'), false);
    assert.strictEqual(i18n.normalizeLang('fa'), 'fa');
    assert.strictEqual(i18n.normalizeLang('en'), null);
    assert.strictEqual(i18n.normalizeLang(null), null);
    assert.strictEqual(i18n.normalizeLang(undefined), null);
  });

  t('جایگزینی متغیر {var} در متن کار می‌کند', () => {
    const out = i18n.t('fa', 'result.silver', {
      full_name: 'علی', phone: '+98912', masked_card: '**** 1234', limit: '۲,۰۰۰,۰۰۰'
    });
    assert.ok(out.includes('علی'));
    assert.ok(out.includes('+98912'));
    assert.ok(!out.includes('{full_name}'));
  });

  t('کلید ناموجود، به‌جای کرش یا متن خالی، خودِ کلید را بین ⟦⟧ نشان می‌دهد', () => {
    const out = i18n.t('fa', 'this.key.does.not.exist');
    assert.strictEqual(out, '⟦this.key.does.not.exist⟧');
  });

  t('زبان نامعتبر/قدیمی (مثلاً en یا tr از قبل حذف چندزبانگی) کرش نمی‌کند و به فارسی برمی‌گردد', () => {
    const outEn = i18n.t('en', 'menu.buy');
    const outTr = i18n.t('tr', 'menu.buy');
    const outXx = i18n.t('xx', 'menu.buy');
    assert.strictEqual(outEn, fa['menu.buy']);
    assert.strictEqual(outTr, fa['menu.buy']);
    assert.strictEqual(outXx, fa['menu.buy']);
  });

  t('قالب‌بندی عدد فارسی با ارقام فارسی و جداکننده‌ی هزارگان درست است', () => {
    assert.strictEqual(i18n.formatNumber(2000000, 'fa'), '۲,۰۰۰,۰۰۰');
  });

  t('کلیدهای مربوط به انتخاب زبان (حذف‌شده) دیگر در دیکشنری فارسی نیستند', () => {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(fa, 'lang.choose'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(fa, 'flow.language_changed'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(fa, 'rules.change_language'), false);
  });

  t('کلیدهای جدید OTP در دیکشنری فارسی موجودند', () => {
    for (const key of [
      'otp.sending', 'otp.sent', 'otp.waiting', 'otp.resend_button', 'otp.verified',
      'otp.resend_cooldown', 'otp.invalid', 'otp.expired', 'otp.format', 'otp.send_failed'
    ]) {
      assert.strictEqual(typeof fa[key], 'string', `کلید ${key} باید رشته باشد`);
      assert.ok(fa[key].length > 0, `کلید ${key} نباید خالی باشد`);
    }
  });

  t('otp.resend_cooldown شامل متغیر {seconds} است', () => {
    assert.ok(fa['otp.resend_cooldown'].includes('{seconds}'));
    const out = i18n.t('fa', 'otp.resend_cooldown', { seconds: 42 });
    assert.ok(out.includes('42'));
    assert.ok(!out.includes('{seconds}'));
  });
};
