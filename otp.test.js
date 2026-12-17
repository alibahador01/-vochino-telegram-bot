// tests/otp.test.js
// تست util/otp.js (توابع خالص تولید/هش/بررسیِ کد تأیید پیامکی) — بدون دیتابیس و بدون تلگرام.
const assert = require('assert');
const {
  OTP_LENGTH,
  OTP_TTL_MS,
  OTP_RESEND_COOLDOWN_MS,
  generateOtpCode,
  hashOtpCode,
  isOtpMatch,
  otpExpiresAt,
  isOtpExpired,
  resendCooldownRemainingMs
} = require('../util/otp');

module.exports = function run(t) {
  t('طول کد همیشه دقیقاً ۶ رقم است (حتی وقتی عدد تصادفی کوچک باشد)', () => {
    for (let i = 0; i < 200; i++) {
      const code = generateOtpCode();
      assert.strictEqual(code.length, OTP_LENGTH);
      assert.ok(/^\d{6}$/.test(code), `کد "${code}" باید دقیقاً ۶ رقم باشد`);
    }
  });

  t('کد تولیدشده هیچ‌وقت به‌صورت متن ساده ذخیره نمی‌شود — فقط هش آن قابل مقایسه است', () => {
    const code = '042317';
    const hash = hashOtpCode(code);
    assert.notStrictEqual(hash, code);
    assert.strictEqual(hash.length, 64); // طول hex خروجی sha256
  });

  t('مقایسه‌ی کد درست با هش ذخیره‌شده موفق است', () => {
    const code = '531246';
    const hash = hashOtpCode(code);
    assert.strictEqual(isOtpMatch(code, hash), true);
  });

  t('مقایسه‌ی کد نادرست با هش ذخیره‌شده ناموفق است', () => {
    const hash = hashOtpCode('531246');
    assert.strictEqual(isOtpMatch('531247', hash), false);
    assert.strictEqual(isOtpMatch('000000', hash), false);
  });

  t('کد/هش خالی یا نامعتبر هیچ‌وقت match حساب نمی‌شود (نه کرش)', () => {
    assert.strictEqual(isOtpMatch('', 'somehash'), false);
    assert.strictEqual(isOtpMatch('123456', ''), false);
    assert.strictEqual(isOtpMatch(null, null), false);
    assert.strictEqual(isOtpMatch(undefined, undefined), false);
  });

  t('اعتبار کد (TTL) و فاصله‌ی ارسال مجدد هر دو ۳ دقیقه (۱۸۰۰۰۰ میلی‌ثانیه) است', () => {
    assert.strictEqual(OTP_TTL_MS, 3 * 60 * 1000);
    assert.strictEqual(OTP_RESEND_COOLDOWN_MS, 3 * 60 * 1000);
  });

  t('otpExpiresAt دقیقاً TTL میلی‌ثانیه بعد از لحظه‌ی ارسال است', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const exp = otpExpiresAt(now);
    assert.strictEqual(Date.parse(exp) - now, OTP_TTL_MS);
  });

  t('isOtpExpired درست قبل از انقضا false و درست بعد از انقضا true است', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const exp = otpExpiresAt(now);
    assert.strictEqual(isOtpExpired(exp, now + OTP_TTL_MS - 1), false);
    assert.strictEqual(isOtpExpired(exp, now + OTP_TTL_MS), true);
  });

  t('مقدار expiresAt خالی/خراب همیشه «منقضی‌شده» حساب می‌شود (ایمن‌ترین فرض، نه کرش)', () => {
    assert.strictEqual(isOtpExpired(null), true);
    assert.strictEqual(isOtpExpired(undefined), true);
    assert.strictEqual(isOtpExpired('not-a-date'), true);
  });

  t('resendCooldownRemainingMs بلافاصله بعد از ارسال، ۱۸۰ ثانیه کامل باقی‌مانده نشان می‌دهد', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const remaining = resendCooldownRemainingMs(new Date(now).toISOString(), now);
    assert.strictEqual(remaining, OTP_RESEND_COOLDOWN_MS);
  });

  t('resendCooldownRemainingMs بعد از گذشت کامل بازه، صفر است (ارسال مجدد مجاز)', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const lastSentAt = new Date(now - 4 * 60 * 1000).toISOString(); // ۴ دقیقه پیش
    assert.strictEqual(resendCooldownRemainingMs(lastSentAt, now), 0);
  });

  t('بدون ارسال قبلی (lastSentAtIso خالی)، محدودیتی وجود ندارد', () => {
    assert.strictEqual(resendCooldownRemainingMs(null), 0);
    assert.strictEqual(resendCooldownRemainingMs(undefined), 0);
  });
};
