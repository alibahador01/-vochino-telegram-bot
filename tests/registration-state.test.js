// tests/registration-state.test.js
// این فایل دقیقاً «منطق تصمیم‌گیری» پشت سناریوهای ثبت‌نام را تست می‌کند — بدون دیتابیس/تلگرام،
// چون classifyUserState هیچ I/O ندارد (نگاه کن به handlers/registrationState.js).
//
// ⚠️ انتخاب زبان از پروژه حذف شده: دیگر هیچ حالت no_language/bad_language وجود ندارد و ربات برای
// همه‌ی کاربران (تازه‌وارد یا قدیمی با هر مقدار زبان ذخیره‌شده‌ای) همیشه فارسی است. همچنین مرحله‌ی
// جدید «otp» (تأیید کد پیامکی) بین «phone» و «name» اضافه شده است.
const assert = require('assert');
const { classifyUserState, pickBackStepForMissingFields, LANG, KNOWN_STEPS } = require('../handlers/registrationState');

module.exports = function run(t) {
  t('LANG همیشه fa است و otp جزو مراحل شناخته‌شده است', () => {
    assert.strictEqual(LANG, 'fa');
    assert.deepStrictEqual(KNOWN_STEPS, ['phone', 'otp', 'name', 'national_id', 'card']);
  });

  t('کاربر تازه (هنوز در دیتابیس نیست) → مستقیم مرحله‌ی شماره همراه (نه قوانین)، به فارسی', () => {
    const s = classifyUserState(null);
    assert.strictEqual(s.kind, 'step');
    assert.strictEqual(s.step, 'phone');
    assert.strictEqual(s.lang, 'fa');
  });

  t('registration_step خالی (NULL) → مستقیم مرحله‌ی شماره همراه (نه قوانین)', () => {
    const s = classifyUserState({ registration_step: null });
    assert.strictEqual(s.kind, 'step');
    assert.strictEqual(s.step, 'phone');
  });

  t('registration_step صریحاً «rules» (بعد از تأیید OTP) → نمایش قوانین', () => {
    assert.strictEqual(classifyUserState({ registration_step: 'rules' }).kind, 'rules');
  });

  t('هر مرحله‌ی شناخته‌شده (شماره/otp/نام/کدملی/کارت) درست تشخیص داده می‌شود', () => {
    for (const step of ['phone', 'otp', 'name', 'national_id', 'card']) {
      const s = classifyUserState({ registration_step: step });
      assert.strictEqual(s.kind, 'step');
      assert.strictEqual(s.step, step);
      assert.strictEqual(s.lang, 'fa');
    }
  });

  t('کاربر وسط «بررسی» (processing) → ادامه‌ی بررسی، نه نمایش دوباره‌ی مراحل قبلی', () => {
    assert.strictEqual(classifyUserState({ registration_step: 'processing' }).kind, 'processing');
  });

  t('کاربر تکمیل‌شده → مستقیم منوی اصلی', () => {
    assert.strictEqual(classifyUserState({ registration_step: 'completed' }).kind, 'completed');
  });

  t('ری‌استارت وسط ثبت‌نام: فقط از روی ستون‌های دیتابیس (بدون session حافظه‌ای) مرحله‌ی درست تشخیص داده می‌شود', () => {
    // شبیه‌سازی: کاربر در مرحله‌ی کد ملی بود، ربات ری‌استارت شد، آبجکت session حافظه‌ای از بین رفت —
    // ولی چون classifyUserState فقط از ردیف دیتابیس می‌خواند، دقیقاً همان مرحله برمی‌گردد.
    const userRowAfterRestart = { registration_step: 'national_id', registration_data: { phone: '09121234567', full_name: 'Ali Rezaei' } };
    const s = classifyUserState(userRowAfterRestart);
    assert.strictEqual(s.kind, 'step');
    assert.strictEqual(s.step, 'national_id');
  });

  t('مقدار قدیمی/نامعتبر زبان در دیتابیس (از قبل حذف چندزبانگی) هیچ تأثیری ندارد — همیشه فارسی', () => {
    for (const legacyLang of ['en', 'tr', 'de', null, undefined]) {
      const s = classifyUserState({ language: legacyLang, registration_step: 'completed' });
      assert.strictEqual(s.kind, 'completed');
      assert.strictEqual(s.lang, 'fa');
    }
  });

  t('registration_step خراب/ناشناخته → بازگشت امن (unknown_step)، نه کرش', () => {
    const s = classifyUserState({ registration_step: 'totally_unexpected' });
    assert.strictEqual(s.kind, 'unknown_step');
    assert.strictEqual(s.step, 'totally_unexpected');
  });

  t('نهایی‌سازی با داده‌ی ناقص، به اولین فیلد مفقود (به ترتیب واقعی مسیر) برمی‌گردد', () => {
    assert.strictEqual(pickBackStepForMissingFields(['phone', 'card']), 'phone');
    assert.strictEqual(pickBackStepForMissingFields(['full_name']), 'name');
    assert.strictEqual(pickBackStepForMissingFields(['national_id']), 'national_id');
    assert.strictEqual(pickBackStepForMissingFields(['card']), 'card');
  });
};
