// utils.js
const { mainMenuButtons, ADMIN_BUTTON, ADMIN_IDS, AI_THEMES, AI_DEFAULT_THEME } = require('./constants');
const { getSetting, getUser, updateUser } = require('./db');
const { getText } = require('./textManager');
const i18n = require('./i18n');

const sessions = {};

function backToMenuButton(callbackData = 'back_main_menu') {
  return { text: getText('navBackToMenu', '🔙 بازگشت به منو'), callback_data: callbackData };
}

async function reactToMessage(ctx, chatId, messageId, isBig) {
  try {
    const reactionEmoji = await getSetting('start_reaction', '🎉');
    if (!reactionEmoji || !reactionEmoji.trim()) return;
    await ctx.telegram.callApi('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: reactionEmoji.trim() }],
      is_big: !!isBig
    });
  } catch (e) {
    console.log('[setMessageReaction] رد شد یا پشتیبانی نمی‌شود:', e.message);
  }
}

function generateTrackingCode() {
  const randomPart = Math.floor(100000 + Math.random() * 900000);
  return 'VOC-' + randomPart;
}

function generateVoucherTrackingCode() {
  const randomPart = Math.floor(1000 + Math.random() * 9000);
  return '#VCH_' + randomPart;
}

function fillTemplate(template, values) {
  let result = template;
  Object.keys(values).forEach(function (key) {
    result = result.split('{' + key + '}').join(values[key]);
  });
  return result;
}

async function sendTracked(ctx, session, text, extra) {
  if (session && session.lastBotMsgId) {
    try { await ctx.telegram.deleteMessage(ctx.chat.id, session.lastBotMsgId); } catch (e) {}
  }
  const sent = await ctx.reply(text, extra);
  if (session) session.lastBotMsgId = sent.message_id;
  return sent;
}

const MENU_BUTTON_I18N_KEY = {
  buy: 'menu.buy',
  sell: 'menu.sell',
  wallet: 'menu.wallet',
  miniapp: 'menu.miniapp',
  support: 'menu.support'
};

async function showMainMenu(ctx) {
  const isAdmin = ADMIN_IDS.includes(Number(ctx.from.id));
  const user = await getUser(ctx.from.id).catch(() => null);
  const lang = i18n.normalizeLang(user && user.language) || 'en';

  const buttons = mainMenuButtons.map(b => ({ key: b.key, text: i18n.t(lang, MENU_BUTTON_I18N_KEY[b.key]), url: b.url }));

  if (isAdmin) {
    buttons.push({ key: ADMIN_BUTTON.key, text: i18n.t(lang, 'menu.admin_panel') });
  }

  const themeKey = await getSetting('ai_theme', AI_DEFAULT_THEME);
  const theme = AI_THEMES.find(t => t.key === themeKey) || AI_THEMES[0];
  const styleField = theme && theme.style ? { style: theme.style } : {};

  const buildBtn = (b) => (b.url
    ? { text: b.text, url: b.url, ...styleField }
    : { text: b.text, callback_data: 'menu_' + b.key, ...styleField });

  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    if (i + 1 < buttons.length) {
      rows.push([buildBtn(buttons[i]), buildBtn(buttons[i + 1])]);
    } else {
      rows.push([buildBtn(buttons[i])]);
    }
  }

  const headerText =
    '╭〰✨⫹𓆩🏦𓆪⫺✨〰╮\n' +
    '⚡️                              ⚡️\n' +
    '╰〰➫ 𝑽𝒐𝒄𝒉𝒊𝒏𝒐 ➫〰╯\n' +
    '🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹\n' +
    i18n.t(lang, 'menu.header');
  return ctx.reply(headerText, { reply_markup: { inline_keyboard: rows } });
}

// ==================== رفع باگِ گزارشِ نادرست ارسال همگانی/تکی (فاز ۳، بخش ۵) ====================
// ⚠️ مشکل قبلی: حلقه‌ی ارسال خودش درست بود (هر گیرنده دقیقاً یک پیام)، اما هیچ مدیریتی برای
// محدودیت نرخِ واقعیِ تلگرام (خطای ۴۲۹) نداشت — فقط یک تأخیر ثابتِ ۱۰۰ms، صرف‌نظر از اینکه
// تلگرام چقدر واقعاً اجازه می‌دهد. همین باعث می‌شد در هر اجرا، به‌صورت نامنظم، چند نفر با خطای
// موقتِ ۴۲۹ (نه بلاک‌کردن واقعی) شکست بخورند — و چون تلگرام رویدادیِ شانسی است، تعدادشان هر بار
// فرق می‌کرد. رفع ریشه‌ای: وقتی تلگرام ۴۲۹ برمی‌گرداند، دقیقاً retry_after اعلام‌شده صبر می‌کنیم و
// دوباره همان یک گیرنده را امتحان می‌کنیم (نه شکست‌خورده حساب می‌شود، نه دوبار ارسال می‌شود، چون
// تلاشِ قبلی اصلاً به تلگرام نرسیده بود). «بلاک کردن» هم از بقیه‌ی خطاها جدا تشخیص داده و در
// users.bot_blocked ذخیره می‌شود — پایدار، نه فقط در گزارشِ همین یک اجرا.
const BROADCAST_DELAY_MS = 50;
const BROADCAST_MAX_RATE_LIMIT_RETRIES = 3;

function isBlockedByUserError(error) {
  const desc = String((error && error.description) || (error && error.message) || '');
  return /block|kicked|chat not found/i.test(desc);
}

function getRetryAfterSeconds(error) {
  // ⚠️ باگ: retry_after می‌تواند 0 باشد (یعنی «همین الان دوباره امتحان کن»)، و 0 در جاوااسکریپت
  // falsy است — چک قبلیِ `if (params.retry_after)` چنین مقداری را نادیده می‌گرفت و به‌اشتباه
  // به‌جای retry، همان یک تلاش را شکست‌خورده‌ی نهایی حساب می‌کرد. اینجا باید فقط null/undefined
  // بودن را چک کرد، نه falsy بودن.
  const params = (error && error.response && error.response.parameters) || (error && error.parameters) || null;
  if (params && params.retry_after != null) return Number(params.retry_after);
  return null;
}

async function markBotBlockedStatus(userId, blocked) {
  try { await updateUser(userId, { bot_blocked: blocked }); } catch (e) { /* فقط best-effort؛ نباید ارسال را متوقف کند */ }
}

async function sendMessageToUser(bot, userId, text, extra = {}) {
  try {
    const sent = await bot.telegram.sendMessage(userId, text, extra);
    markBotBlockedStatus(userId, false);
    return { success: true, messageId: sent.message_id };
  } catch (error) {
    console.log('❌ ارسال پیام به ' + userId + ' ناموفق: ' + error.message);
    if (isBlockedByUserError(error)) markBotBlockedStatus(userId, true);
    return { success: false, error: error.message, blocked: isBlockedByUserError(error) };
  }
}

async function sendMessageToUserWithPhoto(bot, userId, photo, caption, extra = {}) {
  try {
    const sent = await bot.telegram.sendPhoto(userId, photo, { caption, ...extra });
    markBotBlockedStatus(userId, false);
    return { success: true, messageId: sent.message_id };
  } catch (error) {
    console.log('❌ ارسال عکس به ' + userId + ' ناموفق: ' + error.message);
    if (isBlockedByUserError(error)) markBotBlockedStatus(userId, true);
    return { success: false, error: error.message, blocked: isBlockedByUserError(error) };
  }
}

// جدید (طبق درخواست): امکانِ ارسالِ آهنگ/فایلِ صوتی در ارسال همگانی و تکی.
async function sendMessageToUserWithAudio(bot, userId, audio, caption, extra = {}) {
  try {
    const sent = await bot.telegram.sendAudio(userId, audio, { caption, ...extra });
    markBotBlockedStatus(userId, false);
    return { success: true, messageId: sent.message_id };
  } catch (error) {
    console.log('❌ ارسال آهنگ به ' + userId + ' ناموفق: ' + error.message);
    if (isBlockedByUserError(error)) markBotBlockedStatus(userId, true);
    return { success: false, error: error.message, blocked: isBlockedByUserError(error) };
  }
}

async function sendOneWithRateLimitRetry(sendFn) {
  let attempt = 0;
  for (;;) {
    const result = await sendFn();
    if (result.success) return result;
    // خطای واقعیِ بلاک‌شدن (یا هر خطای دیگر) هیچ‌وقت retry_after ندارد — فقط ۴۲۹ دارد
    const retryAfter = result.retryAfter;
    if (retryAfter == null || attempt >= BROADCAST_MAX_RATE_LIMIT_RETRIES) return result;
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, (retryAfter + 0.5) * 1000));
  }
}

// ارسال همگانی/تکیِ یکپارچه: kind یکی از 'text' | 'photo' | 'audio' است. نتیجه برای هر گیرنده
// دقیقاً یکی از سه حالت است: موفق، بلاک‌کرده، سایرِ خطاها — دقیقاً همان سه دسته‌ای که سند
// خواسته (✅ موفق / ❌ بلاک‌کننده / ⚠️ سایر خطاها)، و هرگز به کاربران درز نمی‌کند.
async function sendBroadcast(bot, userIds, payload, isFake = false) {
  const { kind = 'text', text, photo, audio, caption, extra = {} } = payload;
  const targetUsers = isFake ? userIds.slice(0, 1) : userIds;
  const results = [];
  for (const userId of targetUsers) {
    const attemptSend = async () => {
      try {
        let sent;
        if (kind === 'photo') sent = await bot.telegram.sendPhoto(userId, photo, { caption, ...extra });
        else if (kind === 'audio') sent = await bot.telegram.sendAudio(userId, audio, { caption, ...extra });
        else sent = await bot.telegram.sendMessage(userId, text, extra);
        markBotBlockedStatus(userId, false);
        return { success: true };
      } catch (error) {
        const blocked = isBlockedByUserError(error);
        const retryAfter = getRetryAfterSeconds(error);
        if (blocked) markBotBlockedStatus(userId, true);
        return { success: false, blocked, retryAfter, error: error.message };
      }
    };
    const result = await sendOneWithRateLimitRetry(attemptSend);
    results.push({ userId, success: result.success, blocked: !!result.blocked, error: result.error });
    await new Promise((resolve) => setTimeout(resolve, BROADCAST_DELAY_MS));
  }
  return results;
}

// نگه‌داشته شده فقط برای سازگاری با کدِ قدیمی‌ای که هنوز به شکلِ (bot, userIds, photo, caption)
// صدا می‌زند؛ پیاده‌سازیِ واقعی همان sendBroadcast یکپارچه‌ی بالاست.
async function sendBroadcastWithPhoto(bot, userIds, photo, caption, extra = {}, isFake = false) {
  return sendBroadcast(bot, userIds, { kind: 'photo', photo, caption, extra }, isFake);
}

module.exports = {
  sessions,
  backToMenuButton,
  generateTrackingCode,
  generateVoucherTrackingCode,
  fillTemplate,
  sendTracked,
  showMainMenu,
  reactToMessage,
  sendMessageToUser,
  sendMessageToUserWithPhoto,
  sendMessageToUserWithAudio,
  sendBroadcast,
  sendBroadcastWithPhoto
};
