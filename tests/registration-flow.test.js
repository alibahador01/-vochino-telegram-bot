// tests/registration-flow.test.js
// تست end-to-end روی خودِ handlers/registration.js (نه فقط منطق خالص registrationState.js):
// همان هندلرهای واقعی bot.start/contact/text/action را با یک «دیتابیس» و «تلگرام» ساختگیِ حداقلی
// اجرا می‌کند تا ترتیب تازه‌ی مسیر (شماره ← otp ← قوانین ← نام ← کدملی ← کارت) و پاک‌شدن پیام OTP
// بعد از ورود درستِ کد، واقعاً در همان کدی که روی کاربر واقعی اجرا می‌شود تست شود — نه فقط در یک
// تابع خالص جداگانه. پیام‌رسانی واقعی (SMS/تلگرام) و ماژول‌های جانبی (db/homeMenu/utils/bonusEngine)
// با پیاده‌سازی حداقلی جایگزین می‌شوند؛ هیچ شبکه/دیتابیس واقعی لازم نیست.
const assert = require('assert');
const path = require('path');

function clone(x) { return x === undefined ? x : JSON.parse(JSON.stringify(x)); }

// ==================== «دیتابیس» ساختگی (فقط جدول users، در حافظه) ====================
const usersByTgId = new Map();

function makeRow({ telegramId, registrationStep = 'phone', referrerId = null }) {
  return {
    telegram_id: String(telegramId),
    phone: null, full_name: null, national_id: null, card_number: null,
    language: 'fa', referrer_id: referrerId, registered_at: new Date().toISOString(),
    registration_step: registrationStep, registration_data: {},
    rules_accepted_at: null, rules_version: null,
    balance: 0, bonus_balance: 0, verification_status: 'none', is_blocked: false,
    referral_counted: false, webapp_pending_phone: null
  };
}

async function fakeCreateUser(telegramId, phone, fullName, cardNumber, language = 'fa', referrerId = null) {
  const id = String(telegramId);
  if (usersByTgId.has(id)) return clone(usersByTgId.get(id));
  const row = makeRow({ telegramId, registrationStep: 'phone', referrerId });
  row.phone = phone; row.full_name = fullName; row.card_number = cardNumber; row.language = language;
  usersByTgId.set(id, row);
  return clone(row);
}

async function fakeGetUser(telegramId) {
  const row = usersByTgId.get(String(telegramId));
  return row ? clone(row) : null;
}

async function fakeGetSetting(key, def) { return def; }

// RHSهای ساده‌ی SET (فیلدهایی غیر از registration_data) — طبق متن واقعی کوئری‌ها در registration.js.
function applySimpleFieldAssignments(setPart, row, params) {
  const re = /([a-z_]+)\s*=\s*(NOW\(\)|NULL|true|false|'[^']*'|\$\d+)/gi;
  let m;
  while ((m = re.exec(setPart))) {
    const field = m[1];
    if (field === 'registration_data') continue; // جدا هندل می‌شود
    let raw = m[2];
    let value;
    if (raw === 'NOW()') value = new Date().toISOString();
    else if (raw === 'NULL') value = null;
    else if (raw === 'true') value = true;
    else if (raw === 'false') value = false;
    else if (raw[0] === "'") value = raw.slice(1, -1);
    else value = params[Number(raw.slice(1)) - 1];
    row[field] = value;
  }
}

async function fakePoolQuery(sql, params = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  const whereIdx = text.search(/\bWHERE\b/i);
  const setPart = whereIdx >= 0 ? text.slice(0, whereIdx) : text;
  const wherePart = whereIdx >= 0 ? text.slice(whereIdx) : '';
  const telegramId = String(params[0]);
  const row = usersByTgId.get(telegramId);
  if (!row) return { rows: [] };

  // --- گاردهای WHERE (مجموعه‌ی متناهی و شناخته‌شده‌ی همین پروژه) ---
  let guardOk = true;
  if (/\(\s*registration_step\s*=\s*'phone'\s*OR\s*registration_step\s*IS\s*NULL\s*\)/i.test(wherePart)) {
    guardOk = row.registration_step === 'phone' || row.registration_step == null;
  } else {
    const stepGuard = wherePart.match(/\bregistration_step\s*=\s*'([a-z_]+)'/i);
    if (stepGuard) guardOk = row.registration_step === stepGuard[1];
  }
  if (guardOk && /referrer_id\s+IS\s+NOT\s+NULL/i.test(wherePart)) {
    guardOk = row.referrer_id != null && row.referral_counted !== true;
  }
  if (!guardOk) return { rows: [] };

  // --- اعمال SET ---
  const mergeMatch = setPart.match(/registration_data\s*=\s*registration_data\s*\|\|\s*\$(\d+)/i);
  if (mergeMatch) {
    const patch = JSON.parse(params[Number(mergeMatch[1]) - 1]);
    row.registration_data = Object.assign({}, row.registration_data || {}, patch);
  }
  const delMatch = setPart.match(/registration_data\s*=\s*\(registration_data((?:\s*-\s*'[a-z_]+')+)\)/i);
  if (delMatch) {
    const keys = [...delMatch[1].matchAll(/'([a-z_]+)'/gi)].map((m) => m[1]);
    row.registration_data = { ...(row.registration_data || {}) };
    for (const k of keys) delete row.registration_data[k];
  }
  if (/registration_data\s*=\s*'\{\}'::jsonb/i.test(setPart)) row.registration_data = {};
  applySimpleFieldAssignments(setPart, row, params);

  // --- RETURNING ---
  if (/RETURNING\s+referrer_id/i.test(text)) return { rows: [{ referrer_id: row.referrer_id }] };
  if (/RETURNING\s+\*/i.test(text)) return { rows: [clone(row)] };
  return { rows: [] };
}

// ==================== سایر ماژول‌ها (موک حداقلی) ====================
let lastOtpPlainCode = null;
const farazSmsMock = { sendOtpPatternSms: async (_localPhone, code) => { lastOtpPlainCode = code; return { success: true }; } };
const dbMock = { pool: { query: fakePoolQuery }, getUser: fakeGetUser, createUser: fakeCreateUser, getSetting: fakeGetSetting };
const utilsMock = { showMainMenu: async () => {}, reactToMessage: async () => {} };
const homeMenuMock = {
  ensurePersistentKeyboard: async () => {}, sendSticker: async () => {},
  STICKERS: { START: 'start', HOME: 'home' }, persistentKeyboard: () => ({})
};
const bonusEngineMock = { checkAndGrantBonuses: async () => {} };
const textManagerMock = { getText: () => null }; // null → resolveRules از متن پیش‌فرض (defaultRules.js) استفاده می‌کند

// ⚠️ این موک‌ها فقط تا لحظه‌ی require شدن handlers/registration.js لازم‌اند (چون در همان لحظه در
// متغیرهای محلی آن فایل destructure می‌شوند و دیگر به require.cache وابسته نیستند). بلافاصله بعد
// از آن پاک می‌شوند تا فایل‌های تست دیگر (مثل sell-payout.test.js که خودش db.js واقعی را — پشت یک
// stub عمومی برای 'pg' — لازم دارد) با نسخه‌ی ساختگی‌ی اینجا تداخل پیدا نکنند.
const injectedPaths = [];
function injectMock(absPath, exportsObj) {
  const resolved = require.resolve(absPath);
  injectedPaths.push(resolved);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj, children: [], paths: [] };
}

const ROOT = path.join(__dirname, '..');
injectMock(path.join(ROOT, 'db.js'), dbMock);
injectMock(path.join(ROOT, 'farazSms.js'), farazSmsMock);
injectMock(path.join(ROOT, 'utils.js'), utilsMock);
injectMock(path.join(ROOT, 'handlers', 'homeMenu.js'), homeMenuMock);
injectMock(path.join(ROOT, 'handlers', 'bonusEngine.js'), bonusEngineMock);
injectMock(path.join(ROOT, 'textManager.js'), textManagerMock);

const registerRegistrationHandlers = require('../handlers/registration');
const i18n = require('../i18n');

for (const p of injectedPaths) delete require.cache[p];

// ==================== «تلگرام» ساختگی ====================
let nextMsgId = 1;
const sentMessages = []; // {message_id, chat:{id}, text, extra}
const deletedIds = new Set();

function makeCtx({ fromId, text, contact, isCallback = false, callbackMessageId }) {
  const chatId = fromId;
  const ctx = {
    from: { id: fromId },
    chat: { id: chatId },
    message: contact ? { message_id: nextMsgId++, contact }
      : (text !== undefined ? { message_id: nextMsgId++, text } : undefined),
    callbackQuery: isCallback ? { message: { message_id: callbackMessageId, chat: { id: chatId } } } : undefined,
    reply: async (t, extra) => {
      const m = { message_id: nextMsgId++, chat: { id: chatId }, text: t, extra };
      sentMessages.push(m);
      return m;
    },
    answerCbQuery: async () => {},
    deleteMessage: async () => { if (callbackMessageId) deletedIds.add(callbackMessageId); },
    telegram: {
      editMessageText: async (cId, mId, _inline, t, extra) => {
        const m = { message_id: mId, chat: { id: cId }, text: t, extra };
        sentMessages.push(m);
        return m;
      },
      deleteMessage: async (_cId, mId) => { deletedIds.add(mId); return true; }
    }
  };
  return ctx;
}

const refuseNext = async () => { throw new Error('next() صدا زده شد — هندلر این آپدیت را پردازش نکرد'); };

function lastSentContaining(fragment) {
  return [...sentMessages].reverse().find((m) => typeof m.text === 'string' && m.text.includes(fragment));
}

// برخلاف lastSentContaining (که فقط متنِ پیام را می‌گردد)، این کمکی برای پیام‌هایی است که متنِ
// مشخصه‌شان داخل دکمه‌ی inline است نه بدنه‌ی پیام (مثل پیام قوانین: دکمه‌ی callback_data='rules_accept').
function lastSentWithCallback(callbackData) {
  return [...sentMessages].reverse().find((m) => {
    const kb = m.extra && m.extra.reply_markup && m.extra.reply_markup.inline_keyboard;
    return Array.isArray(kb) && kb.some((row) => row.some((btn) => btn.callback_data === callbackData));
  });
}

// همین‌طور برای کیبورد سفارشی (غیر inline) پایین صفحه — دکمه‌ای با متن مشخص.
function anySentWithReplyKeyboardButton(label) {
  return sentMessages.some((m) => {
    const kb = m.extra && m.extra.reply_markup && m.extra.reply_markup.keyboard;
    return Array.isArray(kb) && kb.some((row) => row.some((btn) => btn.text === label));
  });
}

function anySentWithInlineCallback(callbackData) {
  return sentMessages.some((m) => {
    const kb = m.extra && m.extra.reply_markup && m.extra.reply_markup.inline_keyboard;
    return Array.isArray(kb) && kb.some((row) => row.some((btn) => btn.callback_data === callbackData));
  });
}

module.exports = function run(t) {
  const handlers = { actions: {}, on: {} };
  const fakeBot = {
    start: (fn) => { handlers.start = fn; },
    action: (name, fn) => { handlers.actions[name] = fn; },
    on: (event, fn) => { handlers.on[event] = fn; }
  };
  registerRegistrationHandlers(fakeBot);

  const TG_ID = 555000111;

  t('کاربر تازه: /start اول شماره همراه را می‌خواهد، نه قوانین', async () => {
    await handlers.start(makeCtx({ fromId: TG_ID }));
    const user = await fakeGetUser(TG_ID);
    assert.strictEqual(user.registration_step, 'phone');
    const welcome = lastSentContaining(i18n.t('fa', 'phone.request'));
    assert.ok(welcome, 'پیام خوش‌آمد/درخواست شماره ارسال نشد');
  });

  t('ارسال Contact در مرحله‌ی phone → مرحله otp، کیبورد پایین صفحه «ارسال مجدد» می‌شود (نه دکمه‌ی شیشه‌ای)', async () => {
    const ctx = makeCtx({ fromId: TG_ID, contact: { user_id: TG_ID, phone_number: '+989121234567' } });
    await handlers.on.contact(ctx, refuseNext);
    const user = await fakeGetUser(TG_ID);
    assert.strictEqual(user.registration_step, 'otp');
    assert.ok(user.registration_data.phone, 'شماره در registration_data ذخیره نشد');
    assert.ok(lastOtpPlainCode && /^\d{6}$/.test(lastOtpPlainCode), 'کد OTP تولید/ارسال نشد');
    assert.ok(user.registration_data.otp_prompt_message_id, 'شناسه‌ی پیام OTP ذخیره نشد');
    assert.ok(
      anySentWithReplyKeyboardButton(i18n.t('fa', 'otp.resend_button')),
      'کیبورد پایین صفحه با دکمه‌ی «ارسال مجدد» جایگزین نشد'
    );
  });

  t('ورود درست کد OTP → مرحله rules + پیام قبلیِ OTP حذف و کیبورد پایین صفحه جمع می‌شود', async () => {
    const before = await fakeGetUser(TG_ID);
    const otpMsgId = before.registration_data.otp_prompt_message_id;
    await handlers.on.text(makeCtx({ fromId: TG_ID, text: lastOtpPlainCode }), refuseNext);
    const user = await fakeGetUser(TG_ID);
    assert.strictEqual(user.registration_step, 'rules');
    assert.ok(!('otp_hash' in user.registration_data), 'otp_hash پاک‌سازی نشد');
    assert.ok(deletedIds.has(otpMsgId), 'پیام «کد ارسال شد» حذف نشد');
    const confirmMsg = lastSentContaining(i18n.t('fa', 'otp.verified'));
    assert.ok(confirmMsg, 'پیام تأیید شماره (otp.verified) فرستاده نشد');
    assert.strictEqual(confirmMsg.extra && confirmMsg.extra.reply_markup && confirmMsg.extra.reply_markup.remove_keyboard, true, 'کیبورد پایین صفحه جمع نشد');
    assert.ok(lastSentWithCallback('rules_accept'), 'قوانین بعد از otp موفق نشان داده نشد');
  });

  t('دکمه‌ی کیبوردِ «ارسال مجدد» داخل کول‌داون ۳ دقیقه، کد تازه نمی‌فرستد (نه هزینه‌ی اضافی پیامک)', async () => {
    const TG3 = 555000115;
    await handlers.start(makeCtx({ fromId: TG3 }));
    await handlers.on.contact(makeCtx({ fromId: TG3, contact: { user_id: TG3, phone_number: '+989121234570' } }), refuseNext);
    const before = await fakeGetUser(TG3);
    const firstPromptId = before.registration_data.otp_prompt_message_id;

    await handlers.on.text(makeCtx({ fromId: TG3, text: i18n.t('fa', 'otp.resend_button') }), refuseNext);

    const after = await fakeGetUser(TG3);
    assert.strictEqual(after.registration_step, 'otp');
    assert.strictEqual(after.registration_data.otp_prompt_message_id, firstPromptId, 'در کول‌داون نباید کد تازه‌ای ارسال شود');
    assert.ok(lastSentContaining(i18n.t('fa', 'otp.resend_cooldown').split('{seconds}')[0]), 'پیام کول‌داون نشان داده نشد');
  });

  t('بعد از گذشتِ کول‌داون، دکمه‌ی «ارسال مجدد» واقعاً کد تازه می‌فرستد و کد قبلی دیگر معتبر نیست', async () => {
    const TG4 = 555000116;
    await handlers.start(makeCtx({ fromId: TG4 }));
    await handlers.on.contact(makeCtx({ fromId: TG4, contact: { user_id: TG4, phone_number: '+989121234571' } }), refuseNext);
    const before = await fakeGetUser(TG4);
    const firstPromptId = before.registration_data.otp_prompt_message_id;
    const firstCode = lastOtpPlainCode;

    // شبیه‌سازی گذشتِ بیش از ۳ دقیقه (فقط در دیتابیسِ ساختگی‌ی همین تست، نه در کد واقعی).
    usersByTgId.get(String(TG4)).registration_data.otp_last_sent_at = new Date(Date.now() - 4 * 60 * 1000).toISOString();

    await handlers.on.text(makeCtx({ fromId: TG4, text: i18n.t('fa', 'otp.resend_button') }), refuseNext);

    const after = await fakeGetUser(TG4);
    assert.strictEqual(after.registration_step, 'otp', 'زدن دکمه‌ی ارسال مجدد نباید مرحله را عوض کند');
    assert.notStrictEqual(after.registration_data.otp_prompt_message_id, firstPromptId, 'با ارسال مجدد، پیامِ کد تازه ثبت نشد');
    assert.ok(lastOtpPlainCode && /^\d{6}$/.test(lastOtpPlainCode), 'کد تازه تولید نشد');

    // کد قبلی دیگر معتبر نیست؛ باید رد شود.
    await handlers.on.text(makeCtx({ fromId: TG4, text: firstCode }), refuseNext);
    assert.strictEqual((await fakeGetUser(TG4)).registration_step, 'otp', 'کد قدیمیِ باطل‌شده نباید پذیرفته شود');

    // اما کد تازه باید درست کار کند و تا مرحله‌ی rules جلو ببرد.
    await handlers.on.text(makeCtx({ fromId: TG4, text: lastOtpPlainCode }), refuseNext);
    assert.strictEqual((await fakeGetUser(TG4)).registration_step, 'rules', 'کد تازه باید پذیرفته شود');
  });

  t('هیچ‌جای مسیر otp از دکمه‌ی شیشه‌ایِ قدیمی (callback_data=otp_resend) استفاده نمی‌شود', () => {
    assert.strictEqual(anySentWithInlineCallback('otp_resend'), false);
  });

  t('کد اشتباه OTP رد می‌شود و مرحله تغییر نمی‌کند (برای این تست موقتاً به otp برمی‌گردیم)', async () => {
    // سناریوی مستقل: کاربر تازه‌ی دیگر، تا مرحله‌ی otp پیش می‌رود، بعد کد اشتباه می‌زند.
    const TG2 = 555000112;
    await handlers.start(makeCtx({ fromId: TG2 }));
    await handlers.on.contact(makeCtx({ fromId: TG2, contact: { user_id: TG2, phone_number: '+989121234568' } }), refuseNext);
    await handlers.on.text(makeCtx({ fromId: TG2, text: '000000' }), refuseNext); // تقریباً هیچ‌وقت برابر کد واقعی نیست
    const user = await fakeGetUser(TG2);
    assert.strictEqual(user.registration_step, 'otp', 'با کد غلط نباید مرحله عوض شود');
  });

  t('پذیرش قوانین → مرحله name (نه بازگشت به phone)', async () => {
    const rulesMsg = lastSentWithCallback('rules_accept');
    assert.ok(rulesMsg, 'پیام قوانین (با دکمه‌ی پذیرش) پیدا نشد');
    const ctx = makeCtx({ fromId: TG_ID, isCallback: true, callbackMessageId: rulesMsg.message_id });
    await handlers.actions['rules_accept'](ctx);
    const user = await fakeGetUser(TG_ID);
    assert.strictEqual(user.registration_step, 'name');
    assert.ok(user.rules_accepted_at, 'rules_accepted_at ثبت نشد');
    assert.ok(deletedIds.has(rulesMsg.message_id), 'پیام قوانین بعد از پذیرش حذف نشد');
  });

  t('نام معتبر → مرحله national_id', async () => {
    await handlers.on.text(makeCtx({ fromId: TG_ID, text: 'Ali Rezaei' }), refuseNext);
    const user = await fakeGetUser(TG_ID);
    assert.strictEqual(user.registration_step, 'national_id');
    assert.strictEqual(user.registration_data.full_name, 'Ali Rezaei');
  });

  t('کد ملی معتبر → مرحله card', async () => {
    await handlers.on.text(makeCtx({ fromId: TG_ID, text: '0084575948' }), refuseNext);
    const user = await fakeGetUser(TG_ID);
    assert.strictEqual(user.registration_step, 'card');
    assert.strictEqual(user.registration_data.national_id, '0084575948');
  });

  t('کاربر قدیمیِ بدون registration_step (قبل از این اصلاح) هم می‌تواند Contact بفرستد (نه فراموش‌شده)', async () => {
    const LEGACY_ID = 555000113;
    usersByTgId.set(String(LEGACY_ID), makeRow({ telegramId: LEGACY_ID, registrationStep: null }));
    const ctx = makeCtx({ fromId: LEGACY_ID, contact: { user_id: LEGACY_ID, phone_number: '+989121234569' } });
    await handlers.on.contact(ctx, refuseNext);
    const user = await fakeGetUser(LEGACY_ID);
    assert.strictEqual(user.registration_step, 'otp', 'کاربر قدیمیِ registration_step=NULL باید بتواند شماره بدهد');
  });

  t('دروازه‌ی requireCompletedRegistration برای کاربر کاملاً ناشناس هم شماره می‌خواهد، نه قوانین', async () => {
    const { requireCompletedRegistration } = require('../handlers/registration');
    const UNKNOWN_ID = 555000114;
    const res = await requireCompletedRegistration(makeCtx({ fromId: UNKNOWN_ID }));
    assert.strictEqual(res.ok, false);
    assert.ok(lastSentContaining(i18n.t('fa', 'phone.request')), 'دروازه‌ی دسترسی باید شماره بخواهد، نه قوانین');
  });
};
