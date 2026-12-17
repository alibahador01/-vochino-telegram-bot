// util/otp.js
// توابع خالص تولید/هش‌کردن/بررسیِ کد تأیید پیامکی (OTP) — بدون دیتابیس و بدون تلگرام، دقیقاً هم‌خانواده‌ی
// util/validators.js و handlers/registrationState.js (کاملاً قابل تست، بدون وابستگی به I/O).
//
// ⚠️ امنیت: خودِ کد ۶ رقمی هیچ‌کجا (نه در دیتابیس، نه در لاگ) به‌صورت متن ساده ذخیره یا چاپ نمی‌شود؛
// فقط هش یک‌طرفه‌ی آن (sha256) نگه داشته می‌شود. مقایسه‌ی کد وارد‌شده با هش ذخیره‌شده با
// crypto.timingSafeEqual انجام می‌شود تا در برابر حمله‌ی زمان‌سنجی (timing attack) مقاوم باشد.
const crypto = require('crypto');

const OTP_LENGTH = 6;
// اعتبار کد و فاصله‌ی مجاز بین دو ارسال، هر دو ۳ دقیقه (۱۸۰ ثانیه) — دقیقاً طبق سند فنی
// (بخش «جریان کاری ارسال کد تایید»، مورد ۶) و داخل بازه‌ی ۲ تا ۵ دقیقه‌ای مجاز برای انقضای کد.
const OTP_TTL_MS = 3 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 3 * 60 * 1000;

// کد ۶ رقمی تصادفیِ امن (crypto.randomInt، نه Math.random) — همیشه دقیقاً ۶ رقم، با صفر ابتدایی در صورت نیاز.
function generateOtpCode() {
  const n = crypto.randomInt(0, 1000000); // بازه‌ی ۰ تا ۹۹۹۹۹۹
  return String(n).padStart(OTP_LENGTH, '0');
}

function hashOtpCode(code) {
  return crypto.createHash('sha256').update(String(code), 'utf8').digest('hex');
}

// مقایسه‌ی کد واردشده با هش ذخیره‌شده (زمان‌ثابت، نه ===)
function isOtpMatch(code, storedHash) {
  if (!code || !storedHash) return false;
  const a = Buffer.from(hashOtpCode(code), 'utf8');
  const b = Buffer.from(String(storedHash), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function otpExpiresAt(fromMs = Date.now()) {
  return new Date(fromMs + OTP_TTL_MS).toISOString();
}

function isOtpExpired(expiresAtIso, nowMs = Date.now()) {
  if (!expiresAtIso) return true;
  const t = new Date(expiresAtIso).getTime();
  if (!Number.isFinite(t)) return true; // مقدار خراب/ناشناخته → ایمن‌ترین فرض: منقضی‌شده
  return nowMs >= t;
}

// چند میلی‌ثانیه تا پایان محدودیت ۳ دقیقه‌ایِ ارسال مجدد باقی مانده (۰ یعنی مجاز است).
function resendCooldownRemainingMs(lastSentAtIso, nowMs = Date.now()) {
  if (!lastSentAtIso) return 0;
  const last = new Date(lastSentAtIso).getTime();
  if (!Number.isFinite(last)) return 0;
  const elapsed = nowMs - last;
  return Math.max(0, OTP_RESEND_COOLDOWN_MS - elapsed);
}

module.exports = {
  OTP_LENGTH,
  OTP_TTL_MS,
  OTP_RESEND_COOLDOWN_MS,
  generateOtpCode,
  hashOtpCode,
  isOtpMatch,
  otpExpiresAt,
  isOtpExpired,
  resendCooldownRemainingMs
};
