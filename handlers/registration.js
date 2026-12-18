// handlers/registration.js
// مسیر یکپارچه‌ی ورود کاربر: شماره همراه ← تأیید کد پیامکی (OTP) ← نمایش قوانین ← پذیرش قوانین ←
// نام و نام خانوادگی ← کد ملی ← شماره کارت بانکی ← بررسی (۳ مرحله، حدود ۱۵ ثانیه) ← نتیجه ← منوی اصلی.
//
// ⚠️ ترتیب اصلاح‌شده (قبلاً قوانین اولین چیزی بود که کاربر می‌دید): اول شماره‌ی همراه گرفته و با کد
// پیامکی تأیید می‌شود، بعد قوانین نشان داده می‌شود. دلیل: کاربر تازه‌وارد نباید با یک متن طولانیِ
// قوانین روبه‌رو شود؛ پیام خوش‌آمد + درخواست شماره باید اولین چیزی باشد که می‌بیند.
//
// ⚠️ ربات فقط فارسی است (انتخاب زبان از پروژه حذف شده — کاربر هیچ‌وقت گزینه‌ی انتخاب زبان نمی‌بیند؛
// حتی کاربرانی که در نسخه‌ی قدیمی‌تر پروژه زبان دیگری انتخاب کرده بودند، از همین مرحله به بعد فارسی
// می‌بینند). ثابت LANG در پایین همین بخش، تنها منبع این تصمیم است.
//
// ⚠️ تصمیم معماری کلیدی (رفع ریشه‌ای باگ‌های سند): این فلو هیچ وضعیتی را در حافظه‌ی پردازه (آبجکت
// `sessions` در utils.js) نگه نمی‌دارد. تمام مرحله‌ها و داده‌های موقت روی خودِ ردیف کاربر در دیتابیس
// ذخیره می‌شوند (ستون‌های registration_step و registration_data، به‌علاوه‌ی rules_accepted_at/
// rules_version). این یعنی: اگر ربات وسط ثبت‌نام کاربر Restart شود، یا کاربر /start را وسط فرایند دوباره
// بزند، یا دکمه را دوبار بزند، چیزی گم یا دوبار ثبت نمی‌شود.
//
// ⚠️ مرحله‌ی «otp»: بین «phone» و «rules» قرار دارد. کد تأیید ۶ رقمی هیچ‌وقت به‌صورت متن ساده در
// دیتابیس یا لاگ ذخیره نمی‌شود — فقط هش یک‌طرفه‌ی آن (util/otp.js) داخل همان registration_data موقت
// نگه داشته می‌شود و با تکمیل این مرحله (موفق یا با حرکت به مرحله‌ی بعد) پاک می‌شود. ارسال واقعی
// پیامک از طریق farazSms.js (سرویس پترن فراز اس‌ام‌اس) انجام می‌شود.
//
// احراز هویت «نقره‌ای» این پروژه، طبق تعریف خودِ پروژه (دقیقاً همان منطق قبلی wallet.js/verification.js که
// حفظ شده)، یعنی «اعتبارسنجی فرمت + رقم کنترلی» اطلاعات کاربر، نه تطبیق مستندات با یک سرویس استعلام خارجی —
// فقط سطح «طلایی» (در wallet.js، بدون تغییر) نیازمند مدرک و تأیید دستی ادمین است. به همین دلیل نمایش
// «تأیید شد» بلافاصله پس از ورود موفق اطلاعات، دقیقاً مطابق سیاست موجود پروژه است و ادعای جدیدی اضافه نمی‌کند.

const i18n = require('../i18n');
const { resolveRules, paginate } = require('../i18n/rules');
const {
  validateFullName, validateNationalId, validateCardNumber, maskCardNumber,
  normalizePhone, toIranLocalMobile, extractDigitsStrict
} = require('../util/validators');
const {
  generateOtpCode, hashOtpCode, isOtpMatch, otpExpiresAt, isOtpExpired, resendCooldownRemainingMs
} = require('../util/otp');
const { sendOtpPatternSms } = require('../farazSms');
const { showMainMenu, reactToMessage } = require('../utils');
const { ensurePersistentKeyboard, sendSticker, STICKERS, persistentKeyboard } = require('./homeMenu');
const { pool, getUser, createUser, getSetting } = require('../db');
const { checkAndGrantBonuses } = require('./bonusEngine');
const { classifyUserState, pickBackStepForMissingFields } = require('./registrationState');

// تنها زبان ربات. هر جای این فایل که قبلاً «زبانِ کاربر» را از دیتابیس می‌خواند، اکنون همین ثابت را
// مستقیماً به‌کار می‌برد.
const LANG = 'fa';

// آدرس bot_texts.rulesText واقعاً به تنظیمات پنل مدیریت وصل است (نه کپی مجزا) —
// textManager از قبل این مقدار را کش کرده؛ اینجا فقط از همان کش می‌خوانیم.
const { getText } = require('../textManager');

// ==================== قوانین ====================
async function sendRulesStep(ctx, lang) {
  const resolved = resolveRules(lang, getText);
  if (!resolved.ok) {
    // خطای پیکربندی واقعی: متن قوانین در bot_texts/defaultRules موجود نیست.
    console.error('[registration] متن قوانین در دسترس نیست — پیکربندی را در پنل مدیریت بررسی کنید.');
    return ctx.reply(i18n.t(lang, 'rules.unavailable'));
  }
  const pages = paginate(resolved.text);
  for (let i = 0; i < pages.length - 1; i++) {
    const prefix = pages.length > 1 ? i18n.t(lang, 'rules.page_label', { current: i + 1, total: pages.length }) + '\n\n' : '';
    await ctx.reply(prefix + pages[i]);
  }
  const lastPrefix = pages.length > 1 ? i18n.t(lang, 'rules.page_label', { current: pages.length, total: pages.length }) + '\n\n' : '';
  await ctx.reply(i18n.t(lang, 'rules.intro') + '\n\n' + lastPrefix + pages[pages.length - 1], {
    reply_markup: {
      inline_keyboard: [
        [{ text: i18n.t(lang, 'rules.accept'), callback_data: 'rules_accept' }],
        [{ text: i18n.t(lang, 'rules.decline'), callback_data: 'rules_decline' }]
      ]
    }
  });
}

// ==================== شماره همراه ====================
async function sendPhoneStep(ctx, lang) {
  return ctx.reply(i18n.t(lang, 'phone.request'), {
    reply_markup: {
      keyboard: [[{ text: i18n.t(lang, 'phone.button'), request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true
    }
  });
}

// ==================== تأیید شماره همراه با کد پیامکی (OTP) ====================
// ⚠️ به‌جای دکمه‌ی شیشه‌ای (inline) جدا، «ارسال مجدد» روی همان کیبورد پایین صفحه نشسته — دقیقاً جای
// دکمه‌ی «ارسال شماره همراه» قبلی. تلگرام اجازه نمی‌دهد کیبورد سفارشی (غیر inline) را با ویرایش پیام
// عوض کرد؛ فقط با فرستادن یک پیام تازه می‌شود. به همین دلیل این کیبورد فقط یک‌بار — همان اول مرحله‌ی
// otp (در triggerOtpSend/sendOtpWaitingPrompt) — فرستاده می‌شود و خودش تا پایان مرحله روی صفحه می‌ماند؛
// نیازی به فرستادن دوباره‌اش در هر پاسخ نیست.
function otpResendReplyKeyboardExtra(lang) {
  return {
    reply_markup: {
      keyboard: [[{ text: i18n.t(lang, 'otp.resend_button') }]],
      resize_keyboard: true,
      one_time_keyboard: false
    }
  };
}

// منطق مشترک «ارسال مجدد کد»: هم از دکمه‌ی کیبوردِ پایین صفحه صدا زده می‌شود، هم (برای سازگاری با
// پیام‌های قدیمی‌ترِ از قبل از این اصلاح) از دکمه‌ی شیشه‌ای‌ای که ممکن است هنوز روی صفحه‌ی بعضی
// کاربران باقی مانده باشد.
async function handleOtpResendRequest(ctx, lang, user) {
  const data = user.registration_data || {};
  const remainingMs = resendCooldownRemainingMs(data.otp_last_sent_at);
  if (remainingMs > 0) {
    return ctx.reply(i18n.t(lang, 'otp.resend_cooldown', { seconds: Math.ceil(remainingMs / 1000) }));
  }
  return triggerOtpSend(ctx, lang, ctx.from.id, data.phone);
}

// پیام میانیِ «در حال ارسال...» را در صورت امکان به نتیجه‌ی نهایی ویرایش می‌کند؛ وگرنه پیام تازه می‌فرستد.
async function editOrReply(ctx, sendingMsg, text, extra) {
  if (sendingMsg && sendingMsg.message_id) {
    try {
      return await ctx.telegram.editMessageText(sendingMsg.chat.id, sendingMsg.message_id, null, text, extra);
    } catch (e) { /* محدودیت تلگرام — ادامه با پیام تازه */ }
  }
  return ctx.reply(text, extra);
}

// ارسال واقعی یک کد تازه (هم برای اولین بار بعد از دریافت شماره، هم برای «ارسال مجدد» تاییدشده).
// فقط وقتی صدا زده شود که قرار است واقعاً یک پیامک جدید ارسال شود — نه صرفاً برای نمایش دوباره‌ی مرحله.
async function triggerOtpSend(ctx, lang, telegramId, phone) {
  // کیبورد «ارسال مجدد» همین‌جا، روی همین اولین پیام مرحله‌ی otp سوار می‌شود (نگاه کن به توضیح
  // بالای otpResendReplyKeyboardExtra) و تا پایان مرحله روی صفحه می‌ماند؛ پیام‌های بعدی (ویرایش یا
  // جدید) دیگر لازم نیست آن را دوباره بفرستند.
  const sendingMsg = await ctx.reply(i18n.t(lang, 'otp.sending'), otpResendReplyKeyboardExtra(lang)).catch(() => null);

  const localPhone = toIranLocalMobile(phone);
  if (!localPhone) {
    console.error('[registration] شماره‌ی کاربر', telegramId, 'به فرمت محلی ایران قابل‌تبدیل نیست؛ ارسال OTP لغو شد.');
    return editOrReply(ctx, sendingMsg, i18n.t(lang, 'otp.send_failed'));
  }

  const code = generateOtpCode();
  let sendResult;
  try {
    sendResult = await sendOtpPatternSms(localPhone, code);
  } catch (e) {
    // خطای پیکربندی (ENV نبود): طبق سند باید بلافاصله و واضح متوقف شود — بدون retry و بدون حدس.
    console.error('[registration] خطای پیکربندی سرویس پیامک هنگام ارسال OTP به کاربر', telegramId, ':', e.message);
    sendResult = { success: false };
  }

  if (!sendResult.success) {
    console.error('[registration] ارسال کد تأیید برای کاربر', telegramId, 'ناموفق بود:', sendResult.error || '(خطای پیکربندی)');
    return editOrReply(ctx, sendingMsg, i18n.t(lang, 'otp.send_failed'));
  }

  const now = Date.now();
  await pool.query(
    `UPDATE users SET registration_data = registration_data || $2::jsonb
      WHERE telegram_id = $1 AND registration_step = 'otp'`,
    [String(telegramId), JSON.stringify({
      otp_hash: hashOtpCode(code),
      otp_expires_at: otpExpiresAt(now),
      otp_last_sent_at: new Date(now).toISOString()
    })]
  );

  const finalMsg = await editOrReply(ctx, sendingMsg, i18n.t(lang, 'otp.sent'));

  // شناسه‌ی همین پیام («کد ارسال شد» + دکمه‌ی ارسال مجدد) را نگه می‌داریم تا با ورود درست کد، این
  // پیام که دیگر هیچ کاربردی ندارد از صفحه پاک شود (رفع درخواست: «چیزهای بی‌دردبخور روی صفحه نماند»).
  if (finalMsg && finalMsg.message_id) {
    await pool.query(
      `UPDATE users SET registration_data = registration_data || $2::jsonb
        WHERE telegram_id = $1 AND registration_step = 'otp'`,
      [String(telegramId), JSON.stringify({ otp_prompt_message_id: finalMsg.message_id })]
    ).catch((e) => console.error('[registration] ذخیره‌ی شناسه‌ی پیام OTP برای کاربر', telegramId, 'ناموفق بود:', e.message));
  }

  return finalMsg;
}

// نمایش دوباره‌ی مرحله‌ی OTP بدون ارسال پیامک جدید (مثلاً بعد از ری‌استارت ربات یا /start دوباره وسط فرایند).
async function sendOtpWaitingPrompt(ctx, lang) {
  const msg = await ctx.reply(i18n.t(lang, 'otp.waiting'), otpResendReplyKeyboardExtra(lang));
  if (msg && msg.message_id) {
    await pool.query(
      `UPDATE users SET registration_data = registration_data || $2::jsonb
        WHERE telegram_id = $1 AND registration_step = 'otp'`,
      [String(ctx.from.id), JSON.stringify({ otp_prompt_message_id: msg.message_id })]
    ).catch((e) => console.error('[registration] ذخیره‌ی شناسه‌ی پیام OTP (waiting) برای کاربر', ctx.from.id, 'ناموفق بود:', e.message));
  }
  return msg;
}

async function sendNameStep(ctx, lang) {
  return ctx.reply(i18n.t(lang, 'name.request'), { reply_markup: { remove_keyboard: true } });
}

async function sendNationalIdStep(ctx, lang) {
  return ctx.reply(i18n.t(lang, 'nid.request'));
}

async function sendCardStep(ctx, lang) {
  return ctx.reply(i18n.t(lang, 'card.request'));
}

// ==================== بررسی (۳ مرحله، یک پیام ویرایش‌شونده) ====================
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runProcessingAndFinalize(ctx, user, { animate }) {
  const lang = LANG;
  let chatId, msgId;
  try {
    const sent = await ctx.reply(i18n.t(lang, 'review.step1'));
    chatId = sent.chat.id;
    msgId = sent.message_id;
  } catch (e) {
    console.error('[registration] ارسال پیام بررسی ناموفق بود:', e.message);
  }

  const editTo = async (text) => {
    if (!msgId) return;
    try { await ctx.telegram.editMessageText(chatId, msgId, null, text); }
    catch (e) { /* محدودیت تلگرام (مثلاً متن یکسان یا پیام خیلی قدیمی) — مسیر ثبت‌نام را خراب نمی‌کند */ }
  };

  if (animate) {
    await wait(5000);
    await editTo(i18n.t(lang, 'review.step2'));
    await wait(5000);
    await editTo(i18n.t(lang, 'review.step3'));
    await wait(5000);
  }

  await finalizeRegistration(ctx, user, lang, editTo);
}

async function finalizeRegistration(ctx, user, lang, editTo) {
  const data = user.registration_data || {};
  const missing = ['phone', 'full_name', 'national_id', 'card'].filter((f) => !data[f]);
  if (missing.length > 0) {
    // نباید اتفاق بیفتد (هر مرحله فقط با داده‌ی معتبر پیش می‌رود) — اگر افتاد، به‌جای تأیید جعلی،
    // کاربر را به اولین مرحله‌ی ناقص برمی‌گردانیم و داده‌ی موجود را پاک نمی‌کنیم.
    console.error('[registration] اطلاعات ناقص هنگام نهایی‌سازی برای کاربر', ctx.from.id, '— فیلدهای مفقود:', missing);
    const backStep = pickBackStepForMissingFields(missing);
    await pool.query('UPDATE users SET registration_step = $2 WHERE telegram_id = $1', [String(ctx.from.id), backStep]);
    if (editTo) await editTo(i18n.t(lang, 'result.data_problem'));
    else await ctx.reply(i18n.t(lang, 'result.data_problem'));
    return sendStepPrompt(ctx, lang, backStep);
  }

  const finalUpd = await pool.query(
    `UPDATE users
        SET phone = $2, full_name = $3, national_id = $4, card_number = $5,
            verification_status = 'silver', registration_step = 'completed',
            registration_completed_at = NOW(), registration_data = '{}'::jsonb
      WHERE telegram_id = $1 AND registration_step = 'processing'
      RETURNING *`,
    [String(ctx.from.id), data.phone, data.full_name, data.national_id, data.card]
  );

  let finalUser;
  if (finalUpd.rows.length === 0) {
    // یا قبلاً (مثلاً به‌خاطر ری‌استارت هم‌زمان ربات) نهایی شده، یا وضعیت به‌طرز غیرمنتظره‌ای تغییر کرده.
    const fresh = await getUser(ctx.from.id);
    if (fresh && fresh.registration_step === 'completed') {
      await showMainMenu(ctx);
      await ensurePersistentKeyboard(ctx);
      return;
    }
    console.error('[registration] نهایی‌سازی دوباره برای کاربر', ctx.from.id, 'با وضعیت غیرمنتظره:', fresh && fresh.registration_step);
    if (editTo) await editTo(i18n.t(lang, 'result.error'));
    return;
  }
  finalUser = finalUpd.rows[0];

  try { await checkAndGrantBonuses(ctx, ctx.from.id, 'registration'); } catch (e) {}

  // بونوس دعوت: فقط وقتی دعوت‌شونده واقعاً سطح نقره‌ای را همین الان کامل کرده (منطق قبلی پروژه، بدون تغییر)
  try {
    const refClaim = await pool.query(
      'UPDATE users SET referral_counted = true WHERE telegram_id = $1 AND referrer_id IS NOT NULL AND referral_counted = false RETURNING referrer_id',
      [String(ctx.from.id)]
    );
    if (refClaim.rows.length > 0) {
      await checkAndGrantBonuses(ctx, refClaim.rows[0].referrer_id, 'referral');
    }
  } catch (e) { console.log('خطا در احتساب دعوت بعد از احراز نقره‌ای:', e.message); }

  const limit = await getSetting('silver_daily_limit', '2000000');
  const resultText = i18n.t(lang, 'result.silver', {
    full_name: finalUser.full_name,
    phone: finalUser.phone,
    masked_card: maskCardNumber(finalUser.card_number),
    limit: i18n.formatNumber(limit, lang)
  });

  if (editTo) await editTo(resultText);
  else await ctx.reply(resultText);

  await showMainMenu(ctx);
  await ensurePersistentKeyboard(ctx);
}

// ==================== ارسال پیام متناسب با هر مرحله ====================
async function sendStepPrompt(ctx, lang, step) {
  if (step === 'phone') return sendPhoneStep(ctx, lang);
  if (step === 'otp') return sendOtpWaitingPrompt(ctx, lang);
  if (step === 'name') return sendNameStep(ctx, lang);
  if (step === 'national_id') return sendNationalIdStep(ctx, lang);
  if (step === 'card') return sendCardStep(ctx, lang);
  return null;
}

// نمایش «همین الان دقیقاً کجای مسیر هستی» — هم از /start، هم از دکمه‌ی Home، هم از دروازه‌ی دسترسی
// خرید/فروش صدا زده می‌شود؛ هیچ داده‌ای پاک نمی‌کند.
async function renderCurrentState(ctx, user) {
  const state = classifyUserState(user);

  if (state.kind === 'rules') return sendRulesStep(ctx, state.lang);
  if (state.kind === 'processing') return runProcessingAndFinalize(ctx, user, { animate: false });
  if (state.kind === 'completed') {
    await showMainMenu(ctx);
    return ensurePersistentKeyboard(ctx);
  }
  if (state.kind === 'step') return sendStepPrompt(ctx, state.lang, state.step);

  // unknown_step (داده‌ی خراب) — امن‌ترین کار: بازگشت به ابتدای مسیر بدون پاک کردن دیتای واقعی کاربر
  console.error('[registration] registration_step نامعتبر برای کاربر', ctx.from.id, ':', state.step);
  return sendRulesStep(ctx, state.lang);
}

// دروازه‌ی دسترسی عمومی: هر هندلر دیگری (خرید/فروش/...) که نیاز به «ثبت‌نام کامل» دارد این را صدا می‌زند.
// خروجی {ok:true,user} یعنی کاربر کاملاً ثبت‌نام کرده؛ {ok:false} یعنی پیام هدایت already ارسال شده.
async function requireCompletedRegistration(ctx) {
  const user = await getUser(ctx.from.id);
  if (user && user.registration_step === 'completed') return { ok: true, user };

  try { await ctx.reply(i18n.t(LANG, 'access.registration_required')); } catch (e) {}
  await renderCurrentState(ctx, user);
  return { ok: false, user };
}

module.exports = function registerRegistrationHandlers(bot) {

  bot.start(async (ctx) => {
    const userId = ctx.from.id;
    let user = await getUser(userId);
    let referrerId = ctx.startPayload || null;

    // رفع باگ امنیتی/سوءاستفاده: جلوگیری از «خوددعوتی» (منطق قبلی پروژه، بدون تغییر)
    if (referrerId && String(referrerId) === String(userId)) {
      referrerId = null;
    }

    if (!user) {
      await createUser(userId, null, null, null, LANG, referrerId);
      user = await getUser(userId);
    }

    if (user.registration_step === 'completed') {
      if (ctx.message && ctx.message.message_id) {
        reactToMessage(ctx, ctx.chat.id, ctx.message.message_id, true);
      }
      // ⚠️ رفع درخواست: قبلاً هر بار /start یک پیام تنهای «🔘» هم اضافه می‌آمد (ensurePersistentKeyboard)،
      // فقط برای چسباندن کیبورد پایین (Home/Live Price). حالا همان کیبورد به همین استیکر START
      // (که در هر صورت همیشه فرستاده می‌شود) چسبانده می‌شود — بدون هیچ پیام اضافه‌ای.
      await sendSticker(ctx, STICKERS.START, { reply_markup: persistentKeyboard() });
      return showMainMenu(ctx);
    }

    return renderCurrentState(ctx, user);
  });

  bot.action('rules_accept', async (ctx) => {
    const userId = ctx.from.id;
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}

    const resolved = resolveRules(LANG, getText);
    if (!resolved.ok) return sendRulesStep(ctx, LANG); // دوباره خطای پیکربندی را نشان بده

    await pool.query(
      `UPDATE users SET rules_accepted_at = NOW(), rules_version = $2, registration_step = 'name'
        WHERE telegram_id = $1`,
      [String(userId), resolved.version]
    );
    return sendNameStep(ctx, LANG);
  });

  bot.action('rules_decline', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    return ctx.reply(i18n.t(LANG, 'rules.declined'), {
      reply_markup: { inline_keyboard: [[{ text: i18n.t(LANG, 'rules.show_again'), callback_data: 'rules_show_again' }]] }
    });
  });

  bot.action('rules_show_again', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    return sendRulesStep(ctx, LANG);
  });

  // ==================== شماره همراه (فقط از طریق دکمه‌ی رسمی تلگرام) ====================
  bot.on('contact', async (ctx, next) => {
    const user = await getUser(ctx.from.id);
    // 'phone' مرحله‌ی پیش‌فرض/ضمنی هم هست (کاربر تازه یا ردیف قدیمی بدون registration_step)؛
    // طبق همان منطقی که classifyUserState تشخیص می‌دهد، نه فقط رشته‌ی دقیق 'phone'.
    const state = user ? classifyUserState(user) : null;
    if (!user || !(state.kind === 'step' && state.step === 'phone')) return next();
    const lang = LANG;

    if (ctx.message.contact.user_id !== ctx.from.id) {
      return ctx.reply(i18n.t(lang, 'phone.invalid_owner'));
    }
    const phoneCheck = normalizePhone(ctx.message.contact.phone_number);
    if (!phoneCheck.ok) {
      return ctx.reply(i18n.t(lang, 'phone.invalid_owner'));
    }

    // اگر ثبت اولیه از Mini App شروع شده باشد، شماره‌ی واردشده فقط pending است.
    // مالکیت آن باید با Contact رسمی تلگرام و شناسه‌ی صاحب Contact تطبیق داده شود.
    let miniAppPhoneMismatch = false;
    if (user.webapp_pending_phone) {
      const pendingPhone = normalizePhone(user.webapp_pending_phone);
      // تلگرام بسته به کلاینت، Contact را گاهی با 09 و گاهی با 989 برمی‌گرداند.
      // هر دو نمایش را به قالب +989 تبدیل می‌کنیم تا یک شماره‌ی یکسان، اشتباهاً متفاوت نشود.
      const canonicalIranPhone = (value) => value.replace(/^\+09(?=\d{9}$)/, '+989');
      miniAppPhoneMismatch = !pendingPhone.ok
        || canonicalIranPhone(pendingPhone.value) !== canonicalIranPhone(phoneCheck.value);
    }

    // Contact مالکیت‌دار تلگرام مرجع نهایی شماره است؛ شماره‌ی تایپ‌شده در Mini App
    // صرفاً پیش‌ورودی است و در صورت اختلاف، Contact معتبر جایگزین آن می‌شود.
    const upd = await pool.query(
      `UPDATE users
          SET registration_data = registration_data || $2::jsonb,
              registration_step = 'otp',
              webapp_pending_phone = NULL
        WHERE telegram_id = $1 AND (registration_step = 'phone' OR registration_step IS NULL)
        RETURNING *`,
      [String(ctx.from.id), JSON.stringify({ phone: phoneCheck.value })]
    );
    if (upd.rows.length === 0) {
      // رقابت هم‌زمان (مثلاً دوبار پشت‌سرهم دکمه‌ی Contact زده شده) — وضعیت واقعی فعلی را نشان بده، چیزی حدس نزن.
      const fresh = await getUser(ctx.from.id);
      return renderCurrentState(ctx, fresh);
    }
    if (miniAppPhoneMismatch) {
      await ctx.reply('ℹ️ شماره‌ای که در مینی‌آپ وارد کرده بودید با شماره Contact متفاوت بود. برای حفظ امنیت، شماره رسمی تأییدشده تلگرام به‌عنوان شماره حساب ثبت شد.');
    }
    return triggerOtpSend(ctx, lang, ctx.from.id, phoneCheck.value);
  });

  // ==================== ارسال مجدد کد OTP ====================
  // ⚠️ این دکمه‌ی شیشه‌ای دیگر هیچ‌جا ساخته نمی‌شود (جایش را کیبورد پایین صفحه گرفته — نگاه کن به
  // otpResendReplyKeyboardExtra)؛ این هندلر فقط برای سازگاری با پیام‌های قدیمی‌تری نگه داشته شده که
  // ممکن است هنوز روی صفحه‌ی بعضی کاربران (از قبل از این اصلاح) باقی مانده باشد.
  bot.action('otp_resend', async (ctx) => {
    const lang = LANG;
    ctx.answerCbQuery();

    const user = await getUser(ctx.from.id);
    if (!user || user.registration_step !== 'otp') {
      // دکمه‌ی قدیمی/نامرتبط با وضعیت فعلی کاربر — چیزی تغییر نده، فقط وضعیت واقعی را نشان بده.
      return renderCurrentState(ctx, user);
    }

    return handleOtpResendRequest(ctx, lang, user);
  });

  // ==================== ورودی‌های متنی مسیر ثبت‌نام ====================
  bot.on('text', async (ctx, next) => {
    const user = await getUser(ctx.from.id);
    if (!user) return next();

    const raw = ctx.message.text || '';
    if (raw.startsWith('/')) return next(); // دستورها (مثل /start) جای دیگری پردازش می‌شوند

    const lang = LANG;
    const step = user.registration_step;

    if (!step || step === 'phone') { return ctx.reply(i18n.t(lang, 'phone.use_button')); }

    if (step === 'rules') { return sendRulesStep(ctx, lang); }

    if (step === 'otp') {
      // دکمه‌ی «ارسال مجدد» همان کیبورد پایین صفحه است؛ متن دقیقش به‌جای کد ۶ رقمی می‌رسد.
      if (raw.trim() === i18n.t(lang, 'otp.resend_button')) {
        return handleOtpResendRequest(ctx, lang, user);
      }
      const digits = extractDigitsStrict(raw);
      if (!digits || digits.length !== 6) {
        return ctx.reply(i18n.t(lang, 'otp.format'));
      }
      const data = user.registration_data || {};
      if (isOtpExpired(data.otp_expires_at)) {
        return ctx.reply(i18n.t(lang, 'otp.expired'));
      }
      if (!isOtpMatch(digits, data.otp_hash)) {
        return ctx.reply(i18n.t(lang, 'otp.invalid'));
      }
      const upd = await pool.query(
        `UPDATE users
            SET registration_data = (registration_data - 'otp_hash' - 'otp_expires_at' - 'otp_last_sent_at' - 'otp_prompt_message_id'),
                registration_step = 'rules'
          WHERE telegram_id = $1 AND registration_step = 'otp'
          RETURNING *`,
        [String(ctx.from.id)]
      );
      if (upd.rows.length === 0) {
        const fresh = await getUser(ctx.from.id);
        return renderCurrentState(ctx, fresh);
      }
      // پیام «کد ارسال شد / در انتظار کد» دیگر کاربردی ندارد — از صفحه پاک می‌شود.
      if (data.otp_prompt_message_id) {
        try { await ctx.telegram.deleteMessage(ctx.chat.id, data.otp_prompt_message_id); } catch (e) {}
      }
      // کیبورد «ارسال مجدد» پایین صفحه هم دیگر کاربردی ندارد. تلگرام اجازه نمی‌دهد کیبورد سفارشی را
      // با ویرایش پیام بردارد — فقط با یک پیام تازه؛ همان پیام را به‌جای یک «حذفِ بی‌فایده‌ی دیگر»،
      // به تأییدِ موفقیت‌آمیز بودن شماره تبدیل می‌کنیم (هم بازخورد مثبت می‌دهد، هم کیبورد را جمع می‌کند).
      await ctx.reply(i18n.t(lang, 'otp.verified'), { reply_markup: { remove_keyboard: true } });
      return sendRulesStep(ctx, lang);
    }

    if (step === 'name') {
      const res = validateFullName(raw);
      if (!res.ok) return ctx.reply(i18n.t(lang, 'name.invalid'));
      await pool.query(
        `UPDATE users SET registration_data = registration_data || $2::jsonb, registration_step = 'national_id'
          WHERE telegram_id = $1 AND registration_step = 'name'`,
        [String(ctx.from.id), JSON.stringify({ full_name: res.value })]
      );
      return sendNationalIdStep(ctx, lang);
    }

    if (step === 'national_id') {
      const res = validateNationalId(raw);
      if (!res.ok) return ctx.reply(i18n.t(lang, res.code === 'length' ? 'nid.error_length' : 'nid.error_check'));
      await pool.query(
        `UPDATE users SET registration_data = registration_data || $2::jsonb, registration_step = 'card'
          WHERE telegram_id = $1 AND registration_step = 'national_id'`,
        [String(ctx.from.id), JSON.stringify({ national_id: res.value })]
      );
      return sendCardStep(ctx, lang);
    }

    if (step === 'card') {
      const res = validateCardNumber(raw);
      if (!res.ok) return ctx.reply(i18n.t(lang, res.code === 'length' ? 'card.error_length' : 'card.error_check'));
      const upd = await pool.query(
        `UPDATE users SET registration_data = registration_data || $2::jsonb, registration_step = 'processing'
          WHERE telegram_id = $1 AND registration_step = 'card' RETURNING *`,
        [String(ctx.from.id), JSON.stringify({ card: res.value })]
      );
      if (upd.rows.length === 0) {
        const fresh = await getUser(ctx.from.id);
        return renderCurrentState(ctx, fresh);
      }
      return runProcessingAndFinalize(ctx, upd.rows[0], { animate: true });
    }

    if (step === 'processing') {
      return ctx.reply(i18n.t(lang, 'review.running'));
    }

    return next(); // registration_step === 'completed' → بقیه‌ی پیام‌های متنی مال فلوهای دیگرند
  });

};

module.exports.requireCompletedRegistration = requireCompletedRegistration;
module.exports.renderCurrentState = renderCurrentState;
