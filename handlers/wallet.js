// handlers/wallet.js
const texts = require('../texts');
const { sessions, showMainMenu, fillTemplate, generateTrackingCode, backToMenuButton } = require('../utils');
const { pool, getUser, updateUser, getUserCards, getTransactionLogs, logTransaction, getAdmin, getAllAdmins, getSetting, setSetting, createWithdrawRequest, getUserFinancialSummary } = require('../db');
const { calculateCommission } = require('../exchangeEngine');
const { MIN_WITHDRAW, ADMIN_IDS } = require('../constants');
const R = require('./receipts');
const abanGateway = require('../abanGateway');

module.exports = function registerWalletHandlers(bot) {

  // migration خودکار: ستون دلیل رد برای درخواست‌های کیف پول
  pool.query('ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS reject_reason TEXT').catch(() => {});

  // ==================== متن شماره کارت ادمین (فقط بلو بانک) ====================
  // 🔐 بانک شهر کاملاً حذف شد — فقط بلو بانک می‌مونه.
  // شماره کارت + شبا با تگ <code> برای قابلیت کپی.
  function buildAdminCardMessage() {
    return `🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹ | پرداخت اًمن آسان 

🃎  مبلغ وایز 15میلیون روش کارت به کارت استفاده کنید ➬
🀙  وایز بالای 15 میلیون  روش شبا استفاده کنید ➬
〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰
⚡⫹    <code>6219 8618 1906 8106</code>    ⫺⚡
                    ⚡️علی بهادر⚡️
⚡⫹ <code>IR840560611828006151570001</code> ⫺⚡
〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰
➬  پس از پرداخت رسید وایزی را ارسال کنید همان لحظه
➬  اتوماتیک به کیف پولتون اضافه می‌شود`;
  }

  async function adminIdsList() {
    const ids = ADMIN_IDS.map(x => Number(x));
    try {
      const admins = await getAllAdmins();
      admins.forEach(a => { if (!ids.includes(Number(a.telegram_id))) ids.push(Number(a.telegram_id)); });
    } catch (e) {}
    return ids;
  }

  async function isAdminUser(id) {
    if (ADMIN_IDS.includes(Number(id))) return true;
    try { const a = await getAdmin(id); return !!a; } catch (e) { return false; }
  }

  bot.action('menu_wallet', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    return showWalletPage(ctx);
  });

  async function showWalletPage(ctx) {
    const user = await getUser(ctx.from.id);
    if (!user) {
      return ctx.reply('⚠️ اطلاعات کاربری شما یافت نشد. /start را بزنید.');
    }

    const balance = Number(user.balance);
    const fin = await getUserFinancialSummary(ctx.from.id);
    const name = user.full_name || 'ثبت نشده';
    const phone = user.phone || 'ثبت نشده';
    const card = user.card_number || 'ثبت نشده';
    const level = user.verification_status === 'gold' ? '🥇 طلایی' : (user.verification_status === 'silver' ? '🥈 نقره‌ای' : '⚪ مهمان');
    const inviteRes = await pool.query('SELECT COUNT(*)::int AS count FROM users WHERE referrer_id = $1', [String(ctx.from.id)]);
    const inviteCount = inviteRes.rows[0].count;
    let balanceLine;
    if (fin && fin.balanceLocked) {
      balanceLine = `💰 موجودی کل: ${balance.toLocaleString('en-US')} تومان\n🔒 موجودی شما کاملاً قفل است (خرید/برداشت غیرفعال)\n`;
    } else if (fin && (fin.lockedWithdraw > 0 || fin.debtLocked > 0)) {
      const extra = [];
      if (fin.lockedWithdraw > 0) extra.push(`🧾 رزرو شده (برداشت در انتظار تأیید): ${fin.lockedWithdraw.toLocaleString('en-US')} تومان`);
      if (fin.debtLocked > 0) extra.push(`⚠️ قفل‌شده (محدودیت ثبت‌شده): ${fin.debtLocked.toLocaleString('en-US')} تومان`);
      balanceLine = `💰 موجودی کل: ${balance.toLocaleString('en-US')} تومان\n${extra.join('\n')}\n💵 موجودی قابل‌خرج: ${fin.available.toLocaleString('en-US')} تومان\n`;
    } else {
      balanceLine = `💰 موجودی: ${balance.toLocaleString('en-US')} تومان\n`;
    }

    const profileText =
      R.HEADER +
      `🧢 پروفایل: \`${user.telegram_id}\`\n` +
      `👤 نام و نام خانوادگی: ${name}\n` +
      `📱 شماره تلفن: ${phone}\n` +
      `💳 شماره کارت: ${card}\n` +
      balanceLine +
      `🎗 سطح احراز: ${level}\n` +
      `👥 افراد دعوت‌شده: ${inviteCount} نفر`;

    const keyboard = [
      [{ text: '⧉ افزایش موجودی', callback_data: 'wallet_deposit' }],
      [{ text: '⧉ برداشت موجودی', callback_data: 'wallet_withdraw' }],
      [{ text: '⎙ افزایش سقف خرید', callback_data: 'wallet_gold_verify' }],
      [{ text: '⎗ افزودن کارت جدید', callback_data: 'wallet_add_card' }],
      [{ text: '↺ گزارش تراکنش‌ها', callback_data: 'wallet_history' }],
      [{ text: '߷ کسب درآمد', callback_data: 'wallet_referral' }],
      [{ text: '➬ بازگشت به منو', callback_data: 'back_main_menu' }]
    ];

    ctx.reply(profileText, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: keyboard }
    });
  }

  // ==================== توابع کمکی گزارش تراکنش‌ها ====================
  function statusInfo(status) {
    if (['completed', 'approved', 'delivered', 'paid'].includes(status)) return { emoji: '🟢', label: 'موفق' };
    if (['rejected', 'cancelled', 'failed'].includes(status)) return { emoji: '🔴', label: 'رد شده' };
    return { emoji: '🟠', label: 'در انتظار' };
  }

  async function fetchUserTransactions(userId) {
    const list = [];
    try {
      const ordersRes = await pool.query(
        `SELECT o.id, 'buy' AS kind, o.product_type, p.name AS product_name, o.amount, o.commission, o.status, o.tracking_code, o.created_at
         FROM orders o LEFT JOIN products p ON o.product_type = p.key
         WHERE o.telegram_id = $1`, [userId]);
      ordersRes.rows.forEach(r => list.push({ kind: 'buy', id: r.id, productName: r.product_name || r.product_type, amount: Number(r.amount || 0), commission: Number(r.commission || 0), status: r.status, tracking_code: r.tracking_code, created_at: r.created_at }));
    } catch (e) { console.log('خطا در خواندن orders:', e.message); }

    try {
      const sellRes = await pool.query(
        `SELECT s.id, 'sell' AS kind, s.product_type, sp.name AS product_name, s.amount, s.commission, s.status, s.tracking_code, s.created_at
         FROM sell_orders s LEFT JOIN sell_products sp ON s.product_type = sp.key
         WHERE s.telegram_id = $1`, [userId]);
      sellRes.rows.forEach(r => list.push({ kind: 'sell', id: r.id, productName: r.product_name || r.product_type, amount: Number(r.amount || 0), commission: Number(r.commission || 0), status: r.status, tracking_code: r.tracking_code, created_at: r.created_at }));
    } catch (e) { console.log('خطا در خواندن sell_orders:', e.message); }

    try {
      const walletRes = await pool.query(
        `SELECT id, type, amount, status, tracking_code, created_at, card_number
         FROM wallet_requests WHERE telegram_id = $1`, [userId]);
      walletRes.rows.forEach(r => list.push({ kind: r.type, id: r.id, productName: null, amount: Number(r.amount || 0), commission: 0, status: r.status, tracking_code: r.tracking_code, created_at: r.created_at, card_number: r.card_number }));
    } catch (e) { console.log('خطا در خواندن wallet_requests:', e.message); }

    list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    return list;
  }

  function buttonLabel(t) {
    const st = statusInfo(t.status);
    const amount = t.amount.toLocaleString('en-US');
    let firstLine;
    if (st.label === 'رد شده') firstLine = '🔴 رد شده';
    else if (t.kind === 'buy') firstLine = `🟢 خرید ${t.productName || ''}`.trim();
    else if (t.kind === 'sell') firstLine = `🔵 فروش ${t.productName || ''}`.trim();
    else if (t.kind === 'withdraw') firstLine = '🟣 برداشت';
    else if (t.kind === 'deposit') firstLine = '🟡 شارژ';
    else firstLine = `⚪️ ${t.kind}`;
    return `${firstLine} | ${amount} تومان`;
  }

  bot.action('wallet_history', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    return showTransactionHistory(ctx);
  });

  async function showTransactionHistory(ctx) {
    const userId = String(ctx.from.id);
    const list = await fetchUserTransactions(userId);
    if (list.length === 0) return ctx.reply('📋 شما هنوز تراکنشی ندارید.');

    const recent = list.slice(0, 10);
    const buttons = recent.map(t => [{ text: buttonLabel(t), callback_data: `tx_detail:${t.kind}:${t.id}` }]);
    buttons.push([{ text: '🟡 بازگشت', callback_data: 'menu_wallet' }]);

    ctx.reply('🧾 **گزارش تراکنش‌های شما**\n\nبرای مشاهده جزئیات، روی هر تراکنش بزنید:', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buttons }
    });
  }

  // ==================== جزئیات تراکنش ====================
  bot.action(/^tx_detail:(\w+):(\d+)$/, async (ctx) => {
    ctx.answerCbQuery();
    const kind = ctx.match[1];
    const id = parseInt(ctx.match[2], 10);
    const userId = String(ctx.from.id);

    if (kind === 'buy') {
      const res = await pool.query(
        `SELECT o.*, p.name AS product_name FROM orders o LEFT JOIN products p ON o.product_type = p.key
         WHERE o.id = $1 AND o.telegram_id = $2`, [id, userId]);
      if (res.rows.length === 0) return ctx.reply('⚠️ تراکنش یافت نشد یا متعلق به شما نیست.');
      const t = res.rows[0];
      const user = await getUser(userId);
      const paid = Number(t.amount || 0);
      const commission = Number(t.commission || 0);
      const st = statusInfo(t.status);
      const state = st.label === 'موفق' ? 'success' : (st.label === 'رد شده' ? 'failed' : 'pending');
      return ctx.reply(R.buildBuyReceipt({
        productName: t.product_name || t.product_type,
        base: paid - commission, commission, paid,
        status: state, tracking: null,
        card: user ? user.card_number : null,
        voucherCode: t.delivered_code || t.voucher_code,
        voucherHash: t.provider_tx_id,
        createdAt: t.created_at,
        reason: t.reject_reason
      }));
    }

    if (kind === 'sell') {
      const res = await pool.query(
        `SELECT s.*, sp.name AS product_name FROM sell_orders s LEFT JOIN sell_products sp ON s.product_type = sp.key
         WHERE s.id = $1 AND s.telegram_id = $2`, [id, userId]);
      if (res.rows.length === 0) return ctx.reply('⚠️ تراکنش یافت نشد یا متعلق به شما نیست.');
      const t = res.rows[0];
      const user = await getUser(userId);
      const amount = Number(t.amount || 0);
      const commission = Number(t.commission || 0);
      const st = statusInfo(t.status);
      const state = st.label === 'موفق' ? 'success' : (st.label === 'رد شده' ? 'failed' : 'pending');
      return ctx.reply(R.buildSellReceipt({
        productName: t.product_name || t.product_type,
        amount, commission, received: amount - commission,
        status: state, tracking: null,
        card: user ? user.card_number : null,
        newBalance: user ? user.balance : 0,
        createdAt: t.created_at,
        reason: t.reject_reason
      }));
    }

    if (kind === 'withdraw' || kind === 'deposit') {
      const res = await pool.query(`SELECT * FROM wallet_requests WHERE id = $1 AND telegram_id = $2`, [id, userId]);
      if (res.rows.length === 0) return ctx.reply('⚠️ تراکنش یافت نشد یا متعلق به شما نیست.');
      const t = res.rows[0];
      const amount = Number(t.amount || 0);
      const st = statusInfo(t.status);
      const user = await getUser(userId);
      const state = st.label === 'موفق' ? 'success' : (st.label === 'رد شده' ? 'failed' : 'pending');

      if (t.type === 'withdraw') {
        return ctx.reply(R.buildWithdrawReceipt({
          amount, commission: 0, net: amount,
          status: state, tracking: null,
          card: t.card_number, newBalance: user ? user.balance : 0,
          createdAt: t.created_at, reason: t.reject_reason
        }));
      }
      return ctx.reply(R.buildDepositReceipt({
        amount, status: state, tracking: null,
        newBalance: user ? user.balance : 0,
        createdAt: t.created_at, reason: t.reject_reason
      }));
    }

    return ctx.reply('⚠️ نوع تراکنش ناشناخته است.');
  });

  // ==================== افزایش موجودی ====================
  bot.action('wallet_deposit', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    return ctx.reply(R.HEADER + 'روش افزایش موجودی را انتخاب کنید:', {
      reply_markup: {
        inline_keyboard: [
          [{ text: '💳 کارت به کارت', callback_data: 'deposit_card' }],
          [{ text: '🪙 ترون (تتر)', callback_data: 'deposit_crypto' }],
          [{ text: '🟡 بازگشت', callback_data: 'menu_wallet' }]
        ]
      }
    });
  });

  // 💡 فلو جدید: اول مبلغ می‌پرسیم، بعد صفحه انتخاب کارتِ خود کاربر.
  bot.action('deposit_card', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}

    const user = await getUser(ctx.from.id);
    sessions[ctx.from.id] = {
      flow: 'deposit_card',
      step: 'waiting_amount',
      lang: (user && user.language) || 'fa',
      data: {}
    };
    return ctx.reply('لطفاً مبلغ واریزی خود را به تومان وارد کنید:');
  });

  // ==================== برداشت ====================
  async function withdrawAmountPrompt() {
    const minWithdraw = Number(await getSetting('min_withdraw', MIN_WITHDRAW.toString()));
    const feeType = await getSetting('withdraw_fee_type', 'none');
    const feeValue = await getSetting('withdraw_fee_value', '0');
    let feeLine = '';
    if (feeType === 'percentage' && Number(feeValue) > 0) feeLine = `\n💳 کارمزد برداشت: ${feeValue}٪`;
    else if (feeType === 'fixed' && Number(feeValue) > 0) feeLine = `\n💳 کارمزد برداشت: ${Number(feeValue).toLocaleString('en-US')} تومان`;
    return `مبلغ برداشت خود را به تومان وارد کنید (حداقل ${minWithdraw.toLocaleString('en-US')} تومان):${feeLine}`;
  }

  bot.action('wallet_withdraw', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    const user = await getUser(ctx.from.id);
    if (!user || !user.card_number) {
      return ctx.reply('❌ ابتدا باید شماره کارت خود را ثبت کنید. از منوی کیف پول گزینه «افزودن کارت جدید» را انتخاب کنید.');
    }
    const cards = await getUserCards(ctx.from.id);
    if (cards.length === 1) {
      sessions[ctx.from.id] = { flow: 'withdraw', step: 'waiting_amount', lang: (user && user.language) || 'fa', data: { card: cards[0].card_number } };
      return ctx.reply(await withdrawAmountPrompt());
    }
    sessions[ctx.from.id] = { flow: 'withdraw', step: 'waiting_card', lang: (user && user.language) || 'fa', data: {} };
    const buttons = cards.map((c, i) => [{ text: `💳 •••• ${c.card_number.slice(-4)}`, callback_data: `wcard:${i}` }]);
    return ctx.reply('کارت مقصد واریز را انتخاب کنید:', { reply_markup: { inline_keyboard: buttons } });
  });

  bot.action(/^wcard:(\d+)$/, async (ctx) => {
    ctx.answerCbQuery();
    const session = sessions[ctx.from.id];
    if (!session || session.flow !== 'withdraw' || session.step !== 'waiting_card') return;
    const cards = await getUserCards(ctx.from.id);
    const idx = parseInt(ctx.match[1], 10);
    const card = cards[idx];
    if (!card) return ctx.reply('❌ کارت یافت نشد. دوباره تلاش کنید.');
    try { await ctx.deleteMessage(); } catch (e) {}
    session.data.card = card.card_number;
    session.step = 'waiting_amount';
    return ctx.reply(await withdrawAmountPrompt());
  });

  // ==================== احراز طلایی / کارت جدید / رفرال ====================
  bot.action('wallet_gold_verify', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    const user = await getUser(ctx.from.id);
    if (user && user.verification_status === 'gold') {
      return ctx.reply('✅ شما قبلاً احراز هویت طلایی شده‌اید.');
    }
    const pendingReq = await pool.query(`SELECT id FROM wallet_requests WHERE telegram_id = $1 AND type = 'gold_verify' AND status = 'pending'`, [String(ctx.from.id)]);
    if (pendingReq.rows.length > 0) {
      return ctx.reply('🟡 درخواست احراز هویت شما در حال بررسی است. لطفاً صبر کنید.');
    }
    const msg =
      R.HEADER +
      `💎 احراز هویت طلایی | 🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹\n` +
      `🔐 یک قدم تا سقف خرید بالاتر\n` +
      `کافیست یک تصویر واضح و شفاف از\n` +
      `🪪 کارت ملی در کنار 💳 کارت بانکی\n` +
      `ارسال نمایید.\n` +
      `✅ پس از بررسی توسط پشتیبانی و تأیید مدارک، درخواست افزایش سقف خرید شما انجام خواهد شد.\n\n` +
      `💛 🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹ | تجربه‌ای متفاوت`;
    sessions[ctx.from.id] = { flow: 'gold_verify', step: 'waiting_photo', lang: 'fa' };
    return ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  bot.action('wallet_add_card', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    const user = await getUser(ctx.from.id);
    sessions[ctx.from.id] = { flow: 'add_card', step: 'waiting_number', lang: (user && user.language) || 'fa' };
    return ctx.reply('شماره کارت جدید را وارد کنید (۱۶ رقم):');
  });

  bot.action('wallet_referral', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    const user = await getUser(ctx.from.id);
    if (!user) return;
    const refLink = `https://t.me/${ctx.botInfo.username}?start=${user.telegram_id}`;
    const shareText = 'دوست دارم ووچینو⁰۱ رو بهت معرفی کنم؛ صرافی سریع و مطمئن برای خرید و فروش ووچر 🤝\nاز همین لینک وارد شو و شروع کن:';
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent(shareText)}`;

    const percentActive = await getSetting('bonus_referral_percent_active', 'false');
    const percentValue = await getSetting('bonus_referral_percent', '0');

    if (percentActive === 'true' && Number(percentValue) > 0) {
      const msg =
        R.HEADER +
        `\n♾️ طرح سود مادام‌العمر | 🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹\n\n` +
        `📈 سهم شما از هر خرید دوستانی که دعوت می‌کنید: ${percentValue}٪\n\n` +
        `🔗 لینک اختصاصی‌ات رو با دوستانت به اشتراک بذار؛\n` +
        `از همون اولین خریدشون، سهمت مستقیم و بدون محدودیت به کیف پولت اضافه می‌شه ✨`;
      return ctx.reply(msg, {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔗 ساخت و اشتراک‌گذاری لینک دعوت', url: shareUrl }],
            [{ text: '🔴 بازگشت', callback_data: 'menu_wallet' }]
          ]
        }
      });
    }

    const giftActive = await getSetting('bonus_referral_active', 'false');
    const giftAmount = await getSetting('bonus_referral_gift', '0');
    const giftThreshold = parseInt(await getSetting('bonus_referral_threshold', '1'), 10) || 1;
    const gift = giftActive === 'true' ? Number(giftAmount).toLocaleString('en-US') : '××××';
    const perLabel = giftThreshold > 1 ? `به‌ازای هر ${giftThreshold} دعوت موفق` : 'به‌ازای هر دعوت موفق';
    const msg =
      R.HEADER +
      `\n👥 کسب درآمد از دعوت دوستان | 🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹\n\n` +
      `🎁 ${perLabel}: ${gift} تومان\n\n` +
      `🔗 همین حالا لینک اختصاصی‌ات رو بساز،\n` +
      `با دوستانت به اشتراک بذار و پاداشت رو مستقیم توی کیف پولت ببین ✨`;
    return ctx.reply(msg, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔗 ساخت و اشتراک‌گذاری لینک دعوت', url: shareUrl }],
          [{ text: '🔴 بازگشت', callback_data: 'menu_wallet' }]
        ]
      }
    });
  });

  // ==================== تأیید/رد واریز (فقط ادمین — هیچ شارژ خودکاری وجود ندارد) ====================
  bot.action(/^dep_ok:(\d+)$/, async (ctx) => {
    if (!(await isAdminUser(ctx.from.id))) return ctx.answerCbQuery('⛔ دسترسی ندارید', { show_alert: true });
    ctx.answerCbQuery();
    const id = parseInt(ctx.match[1], 10);
    const upd = await pool.query(
      `UPDATE wallet_requests SET status = 'approved' WHERE id = $1 AND status = 'pending' RETURNING *`,
      [id]
    );
    if (upd.rows.length === 0) return ctx.reply('⚠️ این درخواست یافت نشد یا قبلاً بررسی شده است.');
    const req = upd.rows[0];

    await pool.query('UPDATE users SET balance = balance + $1 WHERE telegram_id = $2', [Number(req.amount), req.telegram_id]);
    try { await logTransaction(req.telegram_id, 'deposit', Number(req.amount), 'شارژ کیف پول'); } catch (e) {}

    const userAfter = await getUser(req.telegram_id);
    try {
      await ctx.telegram.sendMessage(req.telegram_id, R.buildDepositReceipt({
        amount: Number(req.amount), status: 'success', tracking: req.tracking_code,
        newBalance: userAfter ? userAfter.balance : 0, createdAt: new Date()
      }));
    } catch (e) {}
    try { await ctx.deleteMessage(); } catch (e) {}
    return ctx.reply(`✅ واریز ${Number(req.amount).toLocaleString('en-US')} تومانی تأیید و رسید برای کاربر ارسال شد.`);
  });

  bot.action(/^dep_no:(\d+)$/, async (ctx) => {
    if (!(await isAdminUser(ctx.from.id))) return ctx.answerCbQuery('⛔ دسترسی ندارید', { show_alert: true });
    ctx.answerCbQuery();
    const id = parseInt(ctx.match[1], 10);
    try { await ctx.deleteMessage(); } catch (e) {}
    sessions[ctx.from.id] = { flow: 'dep_reject', step: 'waiting_reason', data: { id } };
    return ctx.reply('❌ دلیل رد این واریز را بنویسید (همین متن برای کاربر ارسال می‌شود):');
  });

  // ==================== تأیید/رد احراز هویت طلایی ====================
  bot.action(/^gold_ok:(\d+)$/, async (ctx) => {
    if (!(await isAdminUser(ctx.from.id))) return ctx.answerCbQuery('⛔ دسترسی ندارید', { show_alert: true });
    ctx.answerCbQuery();
    const id = parseInt(ctx.match[1], 10);
    const upd = await pool.query(
      `UPDATE wallet_requests SET status = 'approved' WHERE id = $1 AND status = 'pending' RETURNING *`,
      [id]
    );
    if (upd.rows.length === 0) return ctx.reply('⚠️ این درخواست یافت نشد یا قبلاً بررسی شده است.');
    const req = upd.rows[0];

    await pool.query(`UPDATE users SET verification_status = 'gold' WHERE telegram_id = $1`, [req.telegram_id]);

    const limit = await getSetting('gold_daily_limit', '10000000');
    try {
      await ctx.telegram.sendMessage(req.telegram_id,
        R.HEADER +
        `\n🏅 احراز هویت طلایی تأیید شد\n\n` +
        `✅ حساب شما با موفقیت ارتقا یافت.\n\n` +
        `💰 سقف خرید روزانه:\n${Number(limit).toLocaleString('en-US')} تومان\n\n` +
        `🔐 سقف جدید از همین حالا برای حساب شما فعال است.\n\n` +
        `🤝 اعتماد شما، اعتبار ماست.`
      );
    } catch (e) {}
    try { await ctx.deleteMessage(); } catch (e) {}
    return ctx.reply('✅ احراز هویت طلایی تأیید شد و پیام برای کاربر ارسال شد.');
  });

  bot.action(/^gold_no:(\d+)$/, async (ctx) => {
    if (!(await isAdminUser(ctx.from.id))) return ctx.answerCbQuery('⛔ دسترسی ندارید', { show_alert: true });
    ctx.answerCbQuery();
    const id = parseInt(ctx.match[1], 10);
    try { await ctx.deleteMessage(); } catch (e) {}
    sessions[ctx.from.id] = { flow: 'gold_reject', step: 'waiting_reason', data: { id } };
    return ctx.reply('❌ دلیل رد احراز هویت را بنویسید (همین متن برای کاربر ارسال می‌شود):');
  });

  // ==================== ورودی‌های متنی ====================
  bot.on('text', async (ctx, next) => {
    const session = sessions[ctx.from.id];
    if (!session) return next();

    if (session.flow === 'dep_reject' && session.step === 'waiting_reason') {
      const reason = ctx.message.text.trim();
      const id = session.data.id;
      delete sessions[ctx.from.id];
      const upd = await pool.query(
        "UPDATE wallet_requests SET status = 'rejected', reject_reason = $2 WHERE id = $1 AND status = 'pending' RETURNING *",
        [id, reason]
      );
      if (upd.rows.length === 0) return ctx.reply('⚠️ این درخواست یافت نشد یا قبلاً بررسی شده است.');
      const req = upd.rows[0];
      try {
        await ctx.telegram.sendMessage(req.telegram_id, R.buildDepositReceipt({
          amount: Number(req.amount), status: 'failed', tracking: req.tracking_code, createdAt: new Date(), reason
        }));
      } catch (e) {}
      return ctx.reply('❌ درخواست رد شد و رسید ناموفق برای کاربر ارسال شد.');
    }

    if (session.flow === 'gold_reject' && session.step === 'waiting_reason') {
      const reason = ctx.message.text.trim();
      const id = session.data.id;
      delete sessions[ctx.from.id];
      const upd = await pool.query(
        "UPDATE wallet_requests SET status = 'rejected', reject_reason = $2 WHERE id = $1 AND status = 'pending' RETURNING *",
        [id, reason]
      );
      if (upd.rows.length === 0) return ctx.reply('⚠️ این درخواست یافت نشد یا قبلاً بررسی شده است.');
      const req = upd.rows[0];
      try {
        await ctx.telegram.sendMessage(req.telegram_id,
          R.HEADER + `\n❌ احراز هویت طلایی رد شد\n\n📝 دلیل: ${reason}\n\nمی‌توانید مجدداً با مدارک صحیح اقدام کنید.`
        );
      } catch (e) {}
      return ctx.reply('❌ احراز هویت رد شد و پیام برای کاربر ارسال شد.');
    }

    // 💡 فلو جدید: بعد از مبلغ، فقط صفحه انتخاب کارتِ خود کاربر نمایش داده می‌شود
    // (پیام مبلغ کاربر دست‌نخورده باقی می‌ماند — قانونی)
    if (session.flow === 'deposit_card' && session.step === 'waiting_amount') {
      const amount = parseInt(ctx.message.text.replace(/[^0-9]/g, ''));
      if (!amount || amount <= 0) {
        return ctx.reply('❌ مبلغ نامعتبر. یک عدد وارد کنید:');
      }

      session.amount = amount;
      session.step = 'waiting_source_card';

      const myCards = await getUserCards(ctx.from.id);

      const buttons = myCards.map((c, i) => [{ text: `💳 •••• ${c.card_number.slice(-4)}`, callback_data: `dcard:${i}` }]);
      buttons.push([{ text: '🟢 افزودن کارت جدید', callback_data: 'deposit_add_new_card', style: 'success' }]);

      if (myCards.length === 0) {
        return ctx.reply(
          '💳 هنوز کارتی ثبت نکرده‌اید.\n\n' +
          'برای ادامه، لطفاً کارت بانکی خود را اضافه کنید:',
          { reply_markup: { inline_keyboard: buttons } }
        );
      }

      return ctx.reply(
        '💳 لطفاً کارتی که واریز را از آن انجام می‌دهید انتخاب کنید:',
        { reply_markup: { inline_keyboard: buttons } }
      );
    }

    // 💡 افزودن کارت جدید از داخل فلو افزایش موجودی
    if (session.flow === 'deposit_card' && session.step === 'waiting_new_card_number') {
      const card = ctx.message.text.replace(/\s/g, '');
      if (!/^\d{16}$/.test(card)) {
        return ctx.reply('❌ شماره کارت نامعتبر. ۱۶ رقم وارد کنید:');
      }
      const myCards = await getUserCards(ctx.from.id);
      if (myCards.some(c => c.card_number === card)) {
        return ctx.reply('❌ این شماره کارت قبلاً ثبت شده است. یک کارت دیگر وارد کنید:');
      }
      const user = await getUser(ctx.from.id);
      if (user && user.card_number) {
        await pool.query('INSERT INTO cards (telegram_id, card_number) VALUES ($1, $2)', [String(ctx.from.id), card]);
      } else {
        await pool.query('UPDATE users SET card_number = $1 WHERE telegram_id = $2', [card, String(ctx.from.id)]);
      }
      ctx.reply('✅ کارت جدید با موفقیت ثبت شد.');

      const updatedCards = await getUserCards(ctx.from.id);
      session.step = 'waiting_source_card';
      const buttons = updatedCards.map((c, i) => [{ text: `💳 •••• ${c.card_number.slice(-4)}`, callback_data: `dcard:${i}` }]);
      buttons.push([{ text: '🟢 افزودن کارت جدید', callback_data: 'deposit_add_new_card', style: 'success' }]);
      return ctx.reply(
        '💳 لطفاً کارتی که واریز را از آن انجام می‌دهید انتخاب کنید:',
        { reply_markup: { inline_keyboard: buttons } }
      );
    }

    if (session.flow === 'gateway_deposit' && session.step === 'waiting_amount') {
      const amount = parseInt(ctx.message.text.replace(/[^0-9]/g, ''), 10);
      if (!amount || amount <= 0) {
        return ctx.reply('❌ مبلغ نامعتبر. یک عدد وارد کنید:');
      }
      delete sessions[ctx.from.id];

      const trackCode = 'VOC-' + Math.floor(1000000 + Math.random() * 9000000);
      const ins = await pool.query(
        `INSERT INTO wallet_requests (telegram_id, type, amount, status, created_at, tracking_code, gateway)
         VALUES ($1, 'deposit', $2, 'pending', NOW(), $3, 'aban') RETURNING id`,
        [String(ctx.from.id), amount, trackCode]
      );
      const reqId = ins.rows[0].id;

      const appUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || 'https://vochino-telegram-bot.onrender.com';
      const invoice = await abanGateway.createInvoice({
        amountToman: amount,
        orderId: trackCode,
        callbackUrl: `${appUrl}/webhook/aban`,
        description: `شارژ کیف پول Vochino — ${ctx.from.id}`,
        metadata: { telegram_id: String(ctx.from.id), wallet_request_id: reqId }
      });

      if (!invoice.success) {
        await pool.query(`UPDATE wallet_requests SET status = 'failed' WHERE id = $1`, [reqId]);
        console.log('❌ خطا در ساخت فاکتور آبان گیت‌وی:', invoice.error);
        return ctx.reply('⚠️ در حال حاضر امکان اتصال به درگاه پرداخت نیست. لطفاً از «💳 کارت به کارت» استفاده کنید یا کمی بعد دوباره تلاش کنید.');
      }

      await pool.query(
        `UPDATE wallet_requests SET gateway_invoice_id = $2, payable_toman = $3 WHERE id = $1`,
        [reqId, invoice.invoiceId, invoice.payableToman]
      );

      return ctx.reply(
        R.HEADER +
        `🌐 فاکتور شما ساخته شد\n\n` +
        `💰 مبلغ دقیق پرداخت: ${invoice.payableToman.toLocaleString('en-US')} تومان\n` +
        `⚠️ دقیقاً همین مبلغ را واریز کنید؛ چند تومان با مبلغ درخواستی شما فرق دارد و همین اختلاف فاکتورتان را شناسایی می‌کند.\n` +
        `🔖 کد پیگیری: ${trackCode}\n\n` +
        `روی دکمه‌ی زیر بزنید، پرداخت را انجام دهید و برگردید — موجودی‌تان خودکار شارژ می‌شود.`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [
              [{ text: `💳 پرداخت ${invoice.payableToman.toLocaleString('en-US')} تومان`, url: invoice.paymentUrl }],
              [{ text: '🟡 بازگشت', callback_data: 'menu_wallet' }]
            ]
          }
        }
      );
    }

    if (session.flow === 'withdraw' && session.step === 'waiting_amount') {
      const amount = parseInt(ctx.message.text.replace(/[^0-9]/g, ''), 10);
      const min = Number(await getSetting('min_withdraw', MIN_WITHDRAW.toString()));
      if (!amount || amount < min) {
        return ctx.reply(`حداقل مبلغ برداشت ${min.toLocaleString('en-US')} تومان است. لطفاً دوباره وارد کنید:`);
      }
      const user = await getUser(ctx.from.id);
      const fin = await getUserFinancialSummary(ctx.from.id);
      if (fin && fin.balanceLocked) {
        return ctx.reply('🔒 موجودی شما توسط مدیریت قفل شده و امکان برداشت در حال حاضر وجود ندارد.\nبرای پیگیری با پشتیبانی تماس بگیرید:\n@Desk_hub01');
      }
      if (fin && amount > fin.available) {
        const extraLines = [];
        if (fin.lockedWithdraw > 0) extraLines.push(`رزرو شده (برداشت‌های در انتظار): ${fin.lockedWithdraw.toLocaleString('en-US')} تومان`);
        if (fin.debtLocked > 0) extraLines.push(`قفل‌شده (محدودیت ثبت‌شده): ${fin.debtLocked.toLocaleString('en-US')} تومان`);
        const extra = extraLines.length ? `\nموجودی کل: ${fin.balance.toLocaleString('en-US')} تومان\n${extraLines.join('\n')}` : '';
        return ctx.reply(`❌ موجودی قابل‌برداشتت کافی نیست.\nمبلغ درخواستی: ${amount.toLocaleString('en-US')} تومان\nموجودی قابل‌برداشت: ${fin.available.toLocaleString('en-US')} تومان${extra}\n\nاول کیف پولت رو شارژ کن، بعد دوباره امتحان کن.`);
      }
      const destCard = (session.data && session.data.card) || user.card_number;

      const feeType = await getSetting('withdraw_fee_type', 'none');
      const feeValue = await getSetting('withdraw_fee_value', '0');
      const commission = calculateCommission(feeType, feeValue, amount);
      const payoutAmount = Math.max(0, amount - commission);

      const trackCode = 'VOC-' + Math.floor(1000000 + Math.random() * 9000000);
      const reserved = await createWithdrawRequest(ctx.from.id, {
        amount, cardNumber: destCard, trackingCode: trackCode, commission, payoutAmount
      });
      if (!reserved.ok) {
        const freshFin = await getUserFinancialSummary(ctx.from.id);
        const freshAvailable = freshFin ? freshFin.available : 0;
        return ctx.reply(`❌ موجودی قابل‌برداشتت کافی نیست.\nمبلغ درخواستی: ${amount.toLocaleString('en-US')} تومان\nموجودی قابل‌برداشت: ${freshAvailable.toLocaleString('en-US')} تومان`);
      }

      delete sessions[ctx.from.id];
      const feeLine = commission > 0
        ? `💳 کارمزد برداشت: ${commission.toLocaleString('en-US')} تومان\n💵 مبلغ قابل واریز به کارت: ${payoutAmount.toLocaleString('en-US')} تومان\n\n`
        : '';
      ctx.reply(`درخواست برداشت شما ثبت شد ✅\n${feeLine}پس از بررسی توسط پشتیبانی، مبلغ به کارت شما واریز خواهد شد.\n\n📍 کد پیگیری: \`${trackCode}\``, { parse_mode: 'Markdown' });

      const ids = await adminIdsList();
      const adminFeeLine = commission > 0 ? `\n💳 کارمزد: ${commission.toLocaleString()} تومان\n💵 واریزی به کارت: ${payoutAmount.toLocaleString()} تومان` : '';
      return ids.forEach(id => ctx.telegram.sendMessage(id, `📤 درخواست برداشت\n👤 ${user.full_name} (${ctx.from.id})\n📱 ${user.phone || '---'}\n💳 ${destCard}\n💰 مبلغ درخواستی: ${amount.toLocaleString()} تومان${adminFeeLine}\n📍 کد: ${trackCode}`).catch(console.error));
    }

    if (session.flow === 'add_card' && session.step === 'waiting_number') {
      let card = ctx.message.text.replace(/\s/g, '');
      if (!/^\d{16}$/.test(card)) {
        return ctx.reply('❌ شماره کارت نامعتبر. ۱۶ رقم وارد کنید:');
      }
      const myCards = await getUserCards(ctx.from.id);
      if (myCards.some(c => c.card_number === card)) {
        return ctx.reply('❌ این شماره کارت قبلاً برای شما ثبت شده است. یک کارت دیگر وارد کنید:');
      }
      const user = await getUser(ctx.from.id);
      if (user && user.card_number) {
        await pool.query('INSERT INTO cards (telegram_id, card_number) VALUES ($1, $2)', [String(ctx.from.id), card]);
      } else {
        await pool.query('UPDATE users SET card_number = $1 WHERE telegram_id = $2', [card, String(ctx.from.id)]);
      }
      delete sessions[ctx.from.id];
      ctx.reply('کارت جدید با موفقیت ثبت شد ✅');
      return;
    }

    return next();
  });

  // ==================== انتخاب کارت مبدأ (بعد از انتخاب → نمایش کارت ادمین) ====================
  bot.action(/^dcard:(\d+)$/, async (ctx) => {
    ctx.answerCbQuery();
    const session = sessions[ctx.from.id];
    if (!session || session.flow !== 'deposit_card' || session.step !== 'waiting_source_card') return;

    if (!session.amount || session.amount <= 0) {
      delete sessions[ctx.from.id];
      return ctx.reply('❌ خطا در جلسه. لطفاً از ابتدا اقدام کنید.');
    }

    const myCards = await getUserCards(ctx.from.id);
    const idx = parseInt(ctx.match[1], 10);
    const card = myCards[idx];
    if (!card) return ctx.reply('❌ کارت یافت نشد. دوباره تلاش کنید.');

    // حذف پیام انتخاب کارت (تا در صفحه نمونه)
    try { await ctx.deleteMessage(); } catch (e) {}

    session.data = session.data || {};
    session.data.sourceCard = card.card_number;
    session.step = 'waiting_photo';

    // ✅ نمایش شماره کارت ادمین (فقط بلو بانک) + ذخیره‌ی message_id برای حذف بعدی
    const adminCardMsg = await ctx.reply(buildAdminCardMessage(), { parse_mode: 'HTML' });
    session.data.adminCardMsgId = adminCardMsg.message_id;

    return ctx.reply('📎 حالا رسید (فیش) پرداخت خود را همینجا ارسال کنید 📎');
  });

  // ==================== افزودن کارت جدید از داخل فلو افزایش موجودی ====================
  bot.action('deposit_add_new_card', async (ctx) => {
    const session = sessions[ctx.from.id];
    if (!session || session.flow !== 'deposit_card' || session.step !== 'waiting_source_card') {
      return ctx.answerCbQuery('⚠️ جلسه منقضی شده. لطفاً دوباره شروع کنید.', { show_alert: true });
    }
    await ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    session.step = 'waiting_new_card_number';
    return ctx.reply('شماره کارت جدید را وارد کنید (۱۶ رقم):');
  });

  bot.action('deposit_crypto', async (ctx) => {
    ctx.answerCbQuery();
    return ctx.reply('🪙 بخش ارز دیجیتال به‌زودی فعال می‌شود.', {
      reply_markup: { inline_keyboard: [[{ text: '🟡 بازگشت', callback_data: 'wallet_deposit' }]] }
    });
  });

  bot.action('deposit_gateway', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    const user = await getUser(ctx.from.id);
    sessions[ctx.from.id] = { flow: 'gateway_deposit', step: 'waiting_amount', lang: (user && user.language) || 'fa', data: {} };
    return ctx.reply(
      R.HEADER +
      '🌐 پرداخت از طریق درگاه\n\n' +
      '✅ پرداخت شما کارت‌به‌کارت و کاملاً خودکار تأیید می‌شود — نیازی به ارسال رسید نیست.\n\n' +
      '📥 لطفاً مبلغ واریزی خود را به تومان وارد کنید:'
    );
  });

  bot.action('wallet_cancel', async (ctx) => {
    ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    delete sessions[ctx.from.id];
    return showWalletPage(ctx);
  });

  // ==================== دریافت عکس رسید / مدارک ====================
  bot.on('photo', async (ctx, next) => {
    const session = sessions[ctx.from.id];
    if (!session) return next();

    if ((session.flow === 'deposit_card' || session.flow === 'gold_verify') && session.step === 'waiting_photo') {
      const fileId = ctx.message.photo.slice(-1)[0].file_id;

      if (session.flow === 'deposit_card') {
        const amount = session.amount;
        const sourceCard = (session.data && session.data.sourceCard) || null;
        const adminCardMsgId = session.data && session.data.adminCardMsgId;

        // 🔐 اعتبارسنجی امنیتی: کاربر باید کارت مبدأ انتخاب کرده باشد
        if (!sourceCard) {
          delete sessions[ctx.from.id];
          return ctx.reply('❌ خطا: کارت مبدأ مشخص نیست. لطفاً از ابتدا اقدام کنید.');
        }

        const user = await getUser(ctx.from.id);
        const trackCode = 'VOC-' + Math.floor(1000000 + Math.random() * 9000000);
        const ins = await pool.query(
          `INSERT INTO wallet_requests (telegram_id, type, amount, card_number, receipt_file_id, status, created_at, tracking_code)
           VALUES ($1, 'deposit', $2, $3, $4, 'pending', NOW(), $5) RETURNING id`,
          [String(ctx.from.id), amount, sourceCard, fileId, trackCode]
        );
        const reqId = ins.rows[0].id;

        delete sessions[ctx.from.id];

        // ارسال به ادمین‌ها
        const ids = await adminIdsList();
        const caption =
          `📥 رسید واریز جدید\n` +
          `👤 کاربر: ${ctx.from.id}\n` +
          `👤 نام: ${user ? (user.full_name || '---') : '---'}\n` +
          `📱 تلفن: ${user ? (user.phone || '---') : '---'}\n` +
          `💳 کارت: ${sourceCard}\n` +
          `🔖 کد سفارش: ${trackCode}\n` +
          `💰 مبلغ: ${amount.toLocaleString('en-US')} تومان\n` +
          `🧾 نوع تراکنش: واریز کارت‌به‌کارت\n` +
          `🕐 ${R.formatDateTime(new Date())}`;

        let delivered = false;
        for (const id of ids) {
          try {
            await ctx.telegram.sendPhoto(id, fileId, {
              caption,
              reply_markup: {
                inline_keyboard: [
                  [{ text: '✅ تأیید واریز', callback_data: `dep_ok:${reqId}` }],
                  [{ text: '❌ رد واریز', callback_data: `dep_no:${reqId}` }]
                ]
              }
            });
            delivered = true;
          } catch (e) { console.error('خطا در ارسال رسید به ادمین:', e.message); }
        }

        if (delivered) {
          // ✅ حذف رسید از چت کاربر (جلوگیری از وسوسه ارسال مجدد)
          try { await ctx.deleteMessage(); } catch (e) {}
          // ✅ حذف پیام شماره کارت ادمین (چون زود آپدیت می‌شود، کاربر اسکرین‌شات می‌گیرد)
          if (adminCardMsgId) {
            try { await ctx.telegram.deleteMessage(ctx.from.id, adminCardMsgId); } catch (e) {}
          }
          await ctx.reply(
            R.HEADER +
            `📋 تأیید دریافت رسید\n\n` +
            `💰 مبلغ شارژ: ${amount.toLocaleString('en-US')} تومان\n` +
            `💳 کارت مبدأ: ${sourceCard}\n` +
            `🔖 کد پیگیری: ${trackCode}\n\n` +
            `✅ رسید تحویل ادمین داده شد.\n` +
            `⏳ پس از بررسی و تأیید، کیف پول شما شارژ می‌شود.`,
            { parse_mode: 'Markdown' }
          );
        } else {
          // ⚠️ رسید حذف نمی‌شود تا کاربر بتواند دستی برای پشتیبانی بفرستد
          await ctx.reply(
            `⚠️ رسید شما در سیستم ثبت شد اما ارسال به پشتیبانی با خطا مواجه شد.\n` +
            `🔖 کد پیگیری: ${trackCode}\n` +
            `لطفاً با پشتیبانی تماس بگیرید: @Desk_hub01`
          );
        }
        return;
      }

      if (session.flow === 'gold_verify') {
        const user = await getUser(ctx.from.id);
        const ids = await adminIdsList();
        const ins = await pool.query(
          `INSERT INTO wallet_requests (telegram_id, type, amount, receipt_file_id, status, created_at, tracking_code)
           VALUES ($1, 'gold_verify', 0, $2, 'pending', NOW(), $3) RETURNING id`,
          [String(ctx.from.id), fileId, 'GOLD-' + Math.floor(1000000 + Math.random() * 9000000)]
        );
        const reqId = ins.rows[0].id;
        for (const adminId of ids) {
          try {
            await ctx.telegram.sendPhoto(adminId, fileId, {
              caption: `📸 مدارک احراز طلایی\n👤 ${user.full_name || '---'}\n🆔 \`${user.telegram_id}\`\n📱 ${user.phone || '---'}\n💳 ${user.card_number || '---'}`,
              parse_mode: 'Markdown',
              reply_markup: {
                inline_keyboard: [
                  [{ text: '✅ تأیید احراز', callback_data: `gold_ok:${reqId}` }],
                  [{ text: '❌ رد احراز', callback_data: `gold_no:${reqId}` }]
                ]
              }
            });
          } catch (e) { console.error(e); }
        }
        delete sessions[ctx.from.id];
        ctx.reply('✅ مدارک شما ارسال شد. پس از بررسی نتیجه اطلاع داده خواهد شد.');
        return;
      }

      return next();
    }
    return next();
  });
};
