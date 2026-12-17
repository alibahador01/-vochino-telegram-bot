// handlers/registrationState.js
// منطق خالص «الان دقیقاً کجای مسیر ثبت‌نام هستیم». عمداً هیچ وابستگی‌ای به db.js/utils.js/telegraf ندارد
// تا بدون نیاز به دیتابیس یا توکن تلگرام قابل تست باشد — نگاه کن به tests/registration-state.test.js.
// registration.js همین فایل را برای تصمیم‌گیری صدا می‌زند؛ اینجا فقط «چه چیزی باید نشان داده شود»
// تعیین می‌شود، نه خودِ ارسال پیام.
//
// ⚠️ انتخاب زبان از پروژه حذف شده؛ ربات همیشه فارسی است، برای همه‌ی کاربران (چه تازه‌وارد و چه
// کاربرانی که قبلاً — در نسخه‌ی قدیمی‌تر — زبان دیگری انتخاب کرده بودند). به همین دلیل این تابع دیگر
// اصلاً به ستون user.language نگاه نمی‌کند و هیچ‌وقت حالت «زبان انتخاب نشده/نامعتبر» برنمی‌گرداند.
const LANG = 'fa';

// مرحله‌ی «otp» (تأیید شماره همراه با کد پیامکی) بین «phone» و «name» قرار می‌گیرد.
const KNOWN_STEPS = ['phone', 'otp', 'name', 'national_id', 'card'];

// ورودی: ردیف کاربر از دیتابیس (یا هر آبجکتی با همان شکل). خروجی: توصیف خالص وضعیت.
function classifyUserState(user) {
  if (!user) return { kind: 'rules', lang: LANG };

  const step = user.registration_step;
  if (!step || step === 'rules') return { kind: 'rules', lang: LANG };
  if (step === 'processing') return { kind: 'processing', lang: LANG };
  if (step === 'completed') return { kind: 'completed', lang: LANG };
  if (KNOWN_STEPS.includes(step)) return { kind: 'step', lang: LANG, step };

  return { kind: 'unknown_step', lang: LANG, step };
}

// نگاشت فیلدهای مفقود (هنگام نهایی‌سازی) به اولین مرحله‌ای که باید دوباره از کاربر پرسیده شود.
// ترتیب اولویت دقیقاً همان ترتیب واقعی مسیر است (شماره ← نام ← کد ملی ← کارت). توجه: «otp» در این
// لیست نیست چون خودش هیچ فیلد نهاییِ ذخیره‌شده‌ای در ردیف کاربر ندارد (فقط یک گیت تأیید روی phone است).
function pickBackStepForMissingFields(missing) {
  if (missing.includes('phone')) return 'phone';
  if (missing.includes('full_name')) return 'name';
  if (missing.includes('national_id')) return 'national_id';
  return 'card';
}

module.exports = { LANG, KNOWN_STEPS, classifyUserState, pickBackStepForMissingFields };
