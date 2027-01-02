// handlers/registration.js
// مسیر یکپارچه‌ی ورود کاربر: شماره همراه ← کد تأیید پیامکی (OTP) ← قوانین ← نام و نام خانوادگی ←
// کد ملی ← شماره کارت بانکی ← بررسی (۳ مرحله، حدود ۱۵ ثانیه) ← نتیجه ← ورود به منوی اصلی.
// ربات فقط فارسی است (انتخاب زبان حذف شده).
//
// ⚠️ تصمیم معماری: این فلو هیچ وضعیتی را در حافظه‌ی پردازه نگه نمی‌دارد (جز قفل کوتاهِ «در حال ارسال
// پیامک»). مرحله و داده‌های موقت روی خودِ ردیف کاربر ذخیره می‌شوند (registration_step و
// registration_data)؛ پس Restart ربات یا /start دوباره چیزی را گم یا دوبار ثبت نمی‌کند.
//
// ⚠️ قاعده‌ی مهم: هر پیامی که منتظر پاسخ کاربر است، باید registration_step متناظرش در دیتابیس ثبت
// شده باشد؛ وگرنه هندلر پاسخ را نمی‌شناسد و ربات ساکت می‌ماند.
//
// احراز هویت «نقره‌ای» یعنی تأیید شماره با پیامک + اعتبارسنجی فرمت و رقم کنترلی اطلاعات؛ سطح «طلایی»
// (در wallet.js) نیازمند مدرک و تأیید دستی ادمین است.

const i18n = require('../i18n');
const { resolveRules, paginate } = require('../i18n/rules');
const {
  validateFullName, validateNationalId, validateCardNumber, maskCardNumber, maskNationalId, normalizePhone,
  toIranLocalMobile, extractDigitsStrict
} = require('../util/validators');
const {
  OTP_LENGTH, generateOtpCode, hashOtpCode, isOtpMatch, otpExpiresAt, isOtpExpired, resendCooldownRemainingMs
} = require('../util/otp');
const { sendOtpPatternSms, diagnoseFarazConnection } = require('../farazSms');
const { showMainMenu, reactToMessage } = require('../utils');
const { ensurePersistentKeyboard, sendSticker, STICKERS, persistentKeyboard } = require('./homeMenu');
const { pool, getUser, createUser, getSetting, findPotentialDuplicateAccounts } = require('../db');
const { ADMIN_IDS } = require('../constants');
const { checkAndGrantBonuses } = require('./bonusEngine');
const { LANG, classifyUserState, pickBackStepForMissingFields } = require('./registrationState');

// متن قوانین از bot_texts.rulesText (قابل ویرایش از پنل مدیریت) خوانده می‌شود.
const { getText } = require('../textManager');

const OTP_MAX_ATTEMPTS = 5; // بعد از این تعداد کد اشتباه، کد باطل می‌شود (جلوگیری از حدس‌زدن)
const OTP_MAX_WAIT_MS = 3000; // حداکثر زمانی که هندلر منتظر سرویس پیامک می‌ماند
const ADMIN_ALERT_INTERVAL_MS = 10 * 60 * 1000;
const NON_IRAN_PHONE_TEXT =
  'ثبت‌نام فقط با شماره همراه ایران (‎+98) امکان‌پذیر است، چون کد تأیید پیامک می‌شود.';

// ==================== قوانین ====================
async function sendRulesStep(ctx, lang) {
  const resolved = resolveRules(lang, getText);
  if (!resolved.ok) {
    console.error('[registration] متن قوانین در دسترس نیست — پیکربندی را در پنل مدیریت بررسی کنید.');
    return ctx.reply(i18n.t(lang, 'rules.unavailable'));
  }
  const pages = paginate(resolved.text);
  for (let i = 0; i < pages.length - 1; i++) {
    await ctx.reply(i18n.t(lang, 'rules.page_label', { current: i + 1, total: pages.length }) + '\n\n' + pages[i]);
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
function phoneKeyboard() {
  return {
    reply_markup: {
      keyboard: [[{ text: i18n.t(LANG, 'phone.button'), request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true
    }
  };
}

async function sendPhoneStep(ctx, lang) {
  return ctx.reply(i18n.t(lang, 'phone.request'), phoneKeyboard());
}

// مرحله‌ی phone را «هم نشان می‌دهد و هم ثبت می‌کند» (رفع ریشه‌ای سکوت ربات بعد از ارسال شماره).
async function enterPhoneStep(ctx) {
  await pool.query(
    "UPDATE users SET registration_step = 'phone' WHERE telegram_id = $1",
    [String(ctx.from.id)]
  );
  return sendPhoneStep(ctx, LANG);
}

// ==================== کد تأیید پیامکی (OTP) ====================
function otpKeyboard() {
  return {
    reply_markup: {
      keyboard: [[{ text: i18n.t(LANG, 'otp.resend_button') }]],
      resize_keyboard: true
    }
  };
}

const otpInFlight = new Set(); // جلوگیری از دو پیامک هم‌زمان با دوبار زدن دکمه
let lastAdminAlertAt = 0;

async function alertAdminsSmsFailure(ctx, result) {
  if (Date.now() - lastAdminAlertAt < ADMIN_ALERT_INTERVAL_MS) return;
  lastAdminAlertAt = Date.now();
  const detail = String(result.error || 'نامشخص').slice(0, 300);
  const status = result.httpStatus ? ` (HTTP ${result.httpStatus})` : '';
  const tellAdmins = async (text) => {
    for (const adminId of ADMIN_IDS) {
      try { await ctx.telegram.sendMessage(adminId, text); } catch (e) {}
    }
  };
  await tellAdmins(`⚠️ ارسال پیامک کد تأیید ناموفق بود${status}:\n${detail}`);

  // httpStatus === null یعنی هیچ پاسخی از سرور نرسیده (شبکه/تایم‌اوت) → تشخیص را در پس‌زمینه اجرا کن
  if (result.httpStatus === null && diagnoseFarazConnection) {
    diagnoseFarazConnection()
      .then((report) => { console.log(report); return tellAdmins(report); })
      .catch((e) => console.error('[registration] تشخیص اتصال ناموفق:', e.message));
  }
}

// تلگراف تا تمام نشدنِ هندلرهای فعلی آپدیت‌های بعدی را نمی‌گیرد؛ پس سرویس پیامکِ کند نباید ربات را برای
// همه نگه دارد. بیشتر از OTP_MAX_WAIT_MS منتظر نمی‌مانیم و ارسال در پس‌زمینه تمام می‌شود.
function sendOtpWithoutStalling(ctx, phone) {
  let timer;
  const job = issueOtp(ctx, phone).catch(async (e) => {
    console.error('[registration] خطا در ارسال کد تأیید:', e.message);
    try { await ctx.reply(i18n.t(LANG, 'error.generic'), otpKeyboard()); } catch (err) {}
  });
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, OTP_MAX_WAIT_MS); });
  return Promise.race([job, limit]).finally(() => clearTimeout(timer));
}

async function issueOtp(ctx, phone) {
  const userId = String(ctx.from.id);
  if (otpInFlight.has(userId)) return;
  otpInFlight.add(userId);
  try {
    let waitingMsg = null;
    try { waitingMsg = await ctx.reply(i18n.t(LANG, 'otp.sending'), { reply_markup: { remove_keyboard: true } }); } catch (e) {}

    const code = generateOtpCode();
    // هش کد «قبل از» ارسال ذخیره می‌شود تا کاربرِ سریع با خطای «کد اشتباه» مواجه نشود.
    await pool.query(
      `UPDATE users SET registration_data = registration_data || $2::jsonb
        WHERE telegram_id = $1 AND registration_step = 'otp'`,
      [userId, JSON.stringify({
        otp_hash: hashOtpCode(code), otp_expires_at: otpExpiresAt(), otp_last_sent_at: null, otp_attempts: 0
      })]
    );

    let result;
    try {
      result = await sendOtpPatternSms(toIranLocalMobile(phone), code);
    } catch (e) {
      result = { success: false, error: e.message }; // مثلاً متغیرهای محیطی فراز تنظیم نشده‌اند
    }

    const dropWaiting = async () => {
      if (!waitingMsg) return;
      try { await ctx.telegram.deleteMessage(waitingMsg.chat.id, waitingMsg.message_id); } catch (e) {}
    };

    if (!result.success) {
      console.error('[registration] ارسال پیامک OTP ناموفق:', result.error);
      await ctx.reply(i18n.t(LANG, 'otp.send_failed'), otpKeyboard());
      await dropWaiting();
      await alertAdminsSmsFailure(ctx, result);
      return;
    }

    const sentAt = new Date().toISOString(); // کول‌داون فقط بعد از ارسال موفق شروع می‌شود
    const prompt = await ctx.reply(i18n.t(LANG, 'otp.sent'), otpKeyboard());
    await dropWaiting();
    await pool.query(
      `UPDATE users SET registration_data = registration_data || $2::jsonb
        WHERE telegram_id = $1 AND registration_step = 'otp'`,
      [userId, JSON.stringify({ otp_last_sent_at: sentAt, otp_prompt_message_id: prompt.message_id })]
    );
  } finally {
    otpInFlight.delete(userId);
  }
}

// وقتی کاربر وسط مرحله‌ی otp دوباره /start می‌زند: بدون ارسال پیامک تازه، وضعیت را یادآوری می‌کنیم.
async function sendOtpReminder(ctx, user) {
  const data = user.registration_data || {};
  if (!data.phone) return enterPhoneStep(ctx);
  let key = 'otp.waiting';
  if (!data.otp_last_sent_at) key = 'otp.send_failed';
  else if (!data.otp_hash || isOtpExpired(data.otp_expires_at)) key = 'otp.expired';
  return ctx.reply(i18n.t(LANG, key), otpKeyboard());
}

async function handleOtpText(ctx, user, raw) {
  const userId = String(ctx.from.id);
  const data = user.registration_data || {};
  if (!data.phone) return enterPhoneStep(ctx);

  if (raw.trim() === i18n.t(LANG, 'otp.resend_button')) {
    const remaining = resendCooldownRemainingMs(data.otp_last_sent_at);
    if (remaining > 0) {
      return ctx.reply(i18n.t(LANG, 'otp.resend_cooldown', { seconds: Math.ceil(remaining / 1000) }), otpKeyboard());
    }
    return sendOtpWithoutStalling(ctx, data.phone);
  }

  const code = extractDigitsStrict(raw); // ارقام فارسی/عربی هم پذیرفته می‌شوند
  if (code === null || code.length !== OTP_LENGTH) return ctx.reply(i18n.t(LANG, 'otp.format'), otpKeyboard());
  if (!data.otp_hash || isOtpExpired(data.otp_expires_at)) return ctx.reply(i18n.t(LANG, 'otp.expired'), otpKeyboard());

  if (!isOtpMatch(code, data.otp_hash)) {
    const attempts = Number(data.otp_attempts || 0) + 1;
    const exhausted = attempts >= OTP_MAX_ATTEMPTS;
    const patch = exhausted ? { otp_attempts: attempts, otp_hash: null } : { otp_attempts: attempts };
    await pool.query(
      `UPDATE users SET registration_data = registration_data || $2::jsonb
        WHERE telegram_id = $1 AND registration_step = 'otp'`,
      [userId, JSON.stringify(patch)]
    );
    return ctx.reply(i18n.t(LANG, exhausted ? 'otp.expired' : 'otp.invalid'), otpKeyboard());
  }

  const upd = await pool.query(
    `UPDATE users
        SET registration_step = 'rules',
            registration_data = (registration_data - 'otp_hash' - 'otp_expires_at' - 'otp_last_sent_at' - 'otp_attempts' - 'otp_prompt_message_id')
      WHERE telegram_id = $1 AND registration_step = 'otp'
      RETURNING *`,
    [userId]
  );
  if (upd.rows.length === 0) return renderCurrentState(ctx, await getUser(ctx.from.id));

  if (data.otp_prompt_message_id) {
    try { await ctx.telegram.deleteMessage(ctx.chat.id, data.otp_prompt_message_id); } catch (e) {}
  }
  await ctx.reply(i18n.t(LANG, 'otp.verified'), { reply_markup: { remove_keyboard: true } });
  return sendRulesStep(ctx, LANG);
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

  // تشخیص حساب‌های تکراری/مرتبط (فاز ۳، بخش ۴): فقط یک هشدار خصوصی برای ادمین؛ هیچ تصمیمی
  // (رد/مسدودسازی) خودکار گرفته نمی‌شود و اگر این بخش خطا بدهد، ثبت‌نام کاربر خراب نمی‌شود.
  try {
    const dupMatches = await findPotentialDuplicateAccounts(ctx.from.id);
    if (dupMatches.length > 0) {
      const byOther = {};
      for (const m of dupMatches) {
        const key = m.with.telegram_id;
        if (!byOther[key]) byOther[key] = { other: m.with, types: [] };
        byOther[key].types.push(m.type);
      }
      const typeLabel = { national_id: 'کد ملی', card_number: 'شماره کارت', full_name: 'نام و نام خانوادگی' };
      const lines = Object.values(byOther).map((g) => {
        const onlyWeak = g.types.every((t) => t === 'full_name');
        return `🆔 \`${g.other.telegram_id}\` — تطابق: ${g.types.map((t) => typeLabel[t]).join(' + ')}${onlyWeak ? ' (فقط نام؛ به‌تنهایی قطعی نیست)' : ''}`;
      });
      const alertText =
        `🔍 **هشدار تشخیصِ حساب مرتبط**\n\n` +
        `کاربر تازه‌تأییدشده: \`${finalUser.telegram_id}\` (${finalUser.full_name})\n` +
        `کد ملی (ماسک‌شده): ${maskNationalId(finalUser.national_id)}\n` +
        `کارت (ماسک‌شده): ${maskCardNumber(finalUser.card_number)}\n\n` +
        `حساب‌های مرتبطِ احتمالی:\n${lines.join('\n')}\n\n` +
        `⚠️ این فقط یک هشدار است، نه تخلف قطعی — هیچ اقدامی خودکار (رد/مسدودسازی) انجام نشده.`;
      for (const adminId of ADMIN_IDS) {
        try { await ctx.telegram.sendMessage(adminId, alertText, { parse_mode: 'Markdown' }); } catch (e) {}
      }
    }
  } catch (e) { console.log('خطا در تشخیص حساب‌های تکراری:', e.message); }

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
  if (step === 'name') return sendNameStep(ctx, lang);
  if (step === 'national_id') return sendNationalIdStep(ctx, lang);
  if (step === 'card') return sendCardStep(ctx, lang);
  return null;
}

// نمایش «همین الان کجای مسیر هستی» — از /start، دکمه‌ی Home و دروازه‌ی خرید/فروش صدا زده می‌شود.
async function renderCurrentState(ctx, user) {
  const state = classifyUserState(user);

  if (state.kind === 'rules') return sendRulesStep(ctx, state.lang);
  if (state.kind === 'processing') return runProcessingAndFinalize(ctx, user, { animate: false });
  if (state.kind === 'completed') {
    await showMainMenu(ctx);
    return ensurePersistentKeyboard(ctx);
  }
  if (state.kind === 'step') {
    if (state.step === 'phone') return enterPhoneStep(ctx);
    if (state.step === 'otp') return sendOtpReminder(ctx, user);
    return sendStepPrompt(ctx, state.lang, state.step);
  }

  // unknown_step (داده‌ی خراب) — بازگشت به ابتدای مسیر بدون پاک کردن داده‌ی کاربر
  console.error('[registration] registration_step نامعتبر برای کاربر', ctx.from.id, ':', state.step);
  return enterPhoneStep(ctx);
}

async function getOrCreateUser(userId, referrerId = null) {
  const existing = await getUser(userId);
  if (existing) return existing;
  await createUser(userId, null, null, null, LANG, referrerId);
  return getUser(userId);
}

// دروازه‌ی دسترسی: هر هندلری که «ثبت‌نام کامل» لازم دارد این را صدا می‌زند.
// {ok:false} یعنی پیام هدایت قبلاً ارسال شده.
async function requireCompletedRegistration(ctx) {
  const user = await getOrCreateUser(ctx.from.id);
  if (user && user.registration_step === 'completed') return { ok: true, user };

  try { await ctx.reply(i18n.t(LANG, 'access.registration_required')); } catch (e) {}
  await renderCurrentState(ctx, user);
  return { ok: false, user };
}

module.exports = function registerRegistrationHandlers(bot) {

  bot.start(async (ctx) => {
    const userId = ctx.from.id;
    let referrerId = ctx.startPayload || null;

    // جلوگیری از «خوددعوتی»
    if (referrerId && String(referrerId) === String(userId)) referrerId = null;

    const user = await getOrCreateUser(userId, referrerId);

    if (user.registration_step === 'completed') {
      if (ctx.message && ctx.message.message_id) {
        reactToMessage(ctx, ctx.chat.id, ctx.message.message_id, true);
      }
      // کیبورد پایین به همان استیکر START چسبانده می‌شود، بدون پیام اضافه.
      await sendSticker(ctx, STICKERS.START, { reply_markup: persistentKeyboard() });
      return showMainMenu(ctx);
    }

    return renderCurrentState(ctx, user);
  });

  // دکمه‌های قدیمیِ انتخاب زبان که هنوز در چت بعضی کاربران مانده‌اند
  bot.action(/^(lang_(fa|en|tr)|onboard_lang_menu)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {}); // دکمه‌ی خیلی قدیمی نباید کار را متوقف کند
    try { await ctx.deleteMessage(); } catch (e) {}
    return renderCurrentState(ctx, await getOrCreateUser(ctx.from.id));
  });

  bot.action('rules_accept', async (ctx) => {
    const userId = ctx.from.id;
    await ctx.answerCbQuery().catch(() => {}); // دکمه‌ی خیلی قدیمی نباید کار را متوقف کند
    try { await ctx.deleteMessage(); } catch (e) {}

    const user = await getOrCreateUser(userId);
    // دکمه‌ی قدیمی نباید مرحله‌ی کاربر (مثلاً ثبت‌نام‌کامل) را عوض کند
    if (user.registration_step !== 'rules') return renderCurrentState(ctx, user);
    if (!(user.registration_data && user.registration_data.phone)) return enterPhoneStep(ctx);

    const resolved = resolveRules(LANG, getText);
    if (!resolved.ok) return sendRulesStep(ctx, LANG);

    await pool.query(
      `UPDATE users SET rules_accepted_at = NOW(), rules_version = $2, registration_step = 'name'
        WHERE telegram_id = $1 AND registration_step = 'rules'`,
      [String(userId), resolved.version]
    );
    return sendNameStep(ctx, LANG);
  });

  bot.action('rules_decline', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {}); // دکمه‌ی خیلی قدیمی نباید کار را متوقف کند
    try { await ctx.deleteMessage(); } catch (e) {}
    const user = await getOrCreateUser(ctx.from.id);
    if (user.registration_step !== 'rules') return renderCurrentState(ctx, user);
    return ctx.reply(i18n.t(LANG, 'rules.declined'), {
      reply_markup: { inline_keyboard: [[{ text: i18n.t(LANG, 'rules.show_again'), callback_data: 'rules_show_again' }]] }
    });
  });

  bot.action('rules_show_again', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {}); // دکمه‌ی خیلی قدیمی نباید کار را متوقف کند
    try { await ctx.deleteMessage(); } catch (e) {}
    return renderCurrentState(ctx, await getOrCreateUser(ctx.from.id));
  });

  // ==================== شماره همراه (فقط از طریق دکمه‌ی رسمی تلگرام) ====================
  bot.on('contact', async (ctx, next) => {
    if (ctx.chat.type && ctx.chat.type !== 'private') return next(); // ثبت‌نام فقط در گفت‌وگوی خصوصی
    const user = await getOrCreateUser(ctx.from.id);
    // registration_step خالی هم «منتظر شماره» است (کاربرانی که قبلاً پشت سکوت ربات مانده‌اند)
    if (user.registration_step && user.registration_step !== 'phone') return next();

    if (ctx.message.contact.user_id !== ctx.from.id) {
      return ctx.reply(i18n.t(LANG, 'phone.invalid_owner'), phoneKeyboard());
    }
    const phoneCheck = normalizePhone(ctx.message.contact.phone_number);
    if (!phoneCheck.ok) return ctx.reply(i18n.t(LANG, 'phone.invalid_owner'), phoneKeyboard());
    if (!toIranLocalMobile(phoneCheck.value)) return ctx.reply(NON_IRAN_PHONE_TEXT, phoneKeyboard());

    // اگر ثبت اولیه از Mini App شروع شده باشد، شماره‌ی تایپ‌شده آنجا فقط pending است.
    let miniAppPhoneMismatch = false;
    if (user.webapp_pending_phone) {
      const pending = toIranLocalMobile(user.webapp_pending_phone);
      miniAppPhoneMismatch = pending !== toIranLocalMobile(phoneCheck.value);
    }

    const upd = await pool.query(
      `UPDATE users
          SET registration_data = registration_data || $2::jsonb,
              registration_step = 'otp',
              language = 'fa',
              webapp_pending_phone = NULL
        WHERE telegram_id = $1 AND (registration_step = 'phone' OR registration_step IS NULL)
        RETURNING *`,
      [String(ctx.from.id), JSON.stringify({ phone: phoneCheck.value })]
    );
    if (upd.rows.length === 0) return; // Contact تکراری؛ پیامک دوم نمی‌فرستیم

    if (miniAppPhoneMismatch) {
      await ctx.reply('ℹ️ شماره‌ای که در مینی‌آپ وارد کرده بودید با شماره Contact متفاوت بود. برای حفظ امنیت، شماره رسمی تأییدشده تلگرام به‌عنوان شماره حساب ثبت شد.');
    }
    return sendOtpWithoutStalling(ctx, phoneCheck.value);
  });

  // ==================== ورودی‌های متنی مسیر ثبت‌نام ====================
  bot.on('text', async (ctx, next) => {
    const user = await getUser(ctx.from.id);
    if (!user) return next();

    const raw = ctx.message.text || '';
    if (raw.startsWith('/')) return next(); // دستورها جای دیگری پردازش می‌شوند

    const lang = LANG;
    const step = user.registration_step;

    if (!step) return enterPhoneStep(ctx);
    if (step === 'phone') return ctx.reply(i18n.t(lang, 'phone.use_button'), phoneKeyboard());
    if (step === 'otp') return handleOtpText(ctx, user, raw);
    if (step === 'rules') return sendRulesStep(ctx, lang);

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
