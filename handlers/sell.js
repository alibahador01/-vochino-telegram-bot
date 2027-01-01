// handlers/sell.js
const texts = require('../texts');
const { sessions, fillTemplate, backToMenuButton } = require('../utils');
const { pool, getUser, getSellProducts, getSellProductByKey, getAllAdmins } = require('../db');
const { ADMIN_IDS } = require('../constants');
const { tryAutoFulfillSell, getEffectiveUnitPrice } = require('../exchangeEngine');
const { validateVoucherCodeFormat } = require('../uwallet');
const { escapeMarkdown } = require('../util/http');
const { checkDailyLimit } = require('./limits');
const i18n = require('../i18n');
const { requireCompletedRegistration } = require('./registration');
const R = require('./receipts');

module.exports = function registerSellHandlers(bot) {

  async function adminIdsList() {
    const ids = ADMIN_IDS.map(x => Number(x));
    try {
      const admins = await getAllAdmins();
      admins.forEach(a => { if (!ids.includes(Number(a.telegram_id))) ids.push(Number(a.telegram_id)); });
    } catch (e) {}
    return ids;
  }

  async function showSellList(ctx) {
    const products = await getSellProducts(true);
    if (products.length === 0) {
      return ctx.reply('❌ در حال حاضر هیچ محصول فروشی فعال نیست.', {
        reply_markup: { inline_keyboard: [[backToMenuButton()]] }
      });
    }
    const buttons = products.map(p => [{ text: p.name, callback_data: 'sell_pick_' + p.key }]);
    buttons.push([backToMenuButton()]);
    return ctx.reply(R.HEADER + '♨️ محصولی که می‌خواهید بفروشید را انتخاب کنید:', {
      reply_markup: { inline_keyboard: buttons }
    });
  }

  bot.action('menu_sell', async (ctx) => {
    ctx.answerCbQuery();
    const gate = await requireCompletedRegistration(ctx);
    if (!gate.ok) return;
    try { await ctx.deleteMessage(); } catch (e) {}
    return showSellList(ctx);
  });

  bot.action(/^sell_pick_(.+)$/, async (ctx) => {
    const key = ctx.match[1];
    ctx.answerCbQuery();
    const gate = await requireCompletedRegistration(ctx);
    if (!gate.ok) return;
    const product = await getSellProductByKey(key);
    if (!product || !product.active) return ctx.reply('❌ این محصول فروش در دسترس نیست.');
    const user = gate.user;

    const { price: effectiveUnitPrice } = await getEffectiveUnitPrice(product, 'sell');

    const limitCheck = await checkDailyLimit(ctx.from.id, effectiveUnitPrice);
    if (!limitCheck.ok) {
      const limitLang = i18n.normalizeLang(user && user.language) || 'en';
      // ⚠️ پیام باید بر اساس سطح واقعی کاربر باشد: برای کاربر «طلایی» که به سقف روزانه‌اش
      // رسیده، دیگه سطح بالاتری برای پیشنهاد نیست (قبلاً این پیام همیشه «نقره‌ای» می‌گفت
      // و دکمه‌ی «احراز طلایی» رو حتی به کاربر طلایی هم نشون می‌داد).
      const limitMsg = i18n.t(limitLang, 'access.limit_exceeded', {
        limit: i18n.formatNumber(limitCheck.limit, limitLang),
        used: i18n.formatNumber(limitCheck.used, limitLang),
        remaining: i18n.formatNumber(limitCheck.remaining, limitLang)
      });
      if (limitCheck.tier === 'gold') {
        return ctx.reply(limitMsg);
      }
      // ⚠️ همان رفع باگ دکمه‌ی بدون عملکرد که در buy.js انجام شد: مسیر واقعی wallet_gold_verify است،
      // نه callback_data قدیمیِ حذف‌شده‌ی «profile_verification».
      return ctx.reply(limitMsg + '\n\n' + i18n.t(limitLang, 'access.limit_gold_hint'), {
        reply_markup: { inline_keyboard: [[{ text: i18n.t(limitLang, 'access.limit_gold_button'), callback_data: 'wallet_gold_verify' }]] }
      });
    }

    const minAmount = Number(product.min_amount || 0);
    // حداقل فروش در دیتابیس ذخیره می‌شد ولی هیچ‌جا چک نمی‌شد؛ اینجا واقعاً اعمال می‌شود.
    // چون فروش بر اساس «قیمت واحد ثابت» است نه مبلغ ورودی کاربر، این چک روی خودِ قیمت واحد محصول انجام می‌شود.
    if (minAmount > 0 && effectiveUnitPrice < minAmount) {
      return ctx.reply(`❌ فروش این محصول فعلاً غیرفعال است (قیمت واحد کمتر از حداقل تعیین‌شده در پنل است).`);
    }

    sessions[ctx.from.id] = {
      flow: 'sell',
      step: 'waiting_code',
      data: {
        productType: key,
        productName: product.name,
        unitPrice: effectiveUnitPrice,
        sampleCode: product.sample_code || null
      }
    };

    // کد نمونه برای مشتری فقط به‌صورت متن ثابت (غیرقابل کپی) نمایش داده می‌شود
    let msg =
      `✨ 🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹\n` +
      `💎 فروش ${product.name}\n\n` +
      `💵 قیمت واحد: ${effectiveUnitPrice.toLocaleString('en-US')} تومان\n\n`;
    if (product.sample_code) {
      msg += `🔐 نمونه کد: ${product.sample_code}\n\n`;
    }
    msg += `📥 لطفاً کد ووچر خود را وارد کنید:`;
    // بدون parse_mode تا کد نمونه قابل کپی نباشد؛ لیست محصولات هم حذف نمی‌شود
    return ctx.reply(msg);
  });

  bot.on('text', async (ctx, next) => {
    const session = sessions[ctx.from.id];
    if (!session || session.flow !== 'sell' || session.step !== 'waiting_code') return next();

    const voucherCode = ctx.message.text.trim();
    if (voucherCode.length < 5) {
      return ctx.reply('❌ کد ووچر نامعتبر است. لطفاً یک کد صحیح وارد کنید.');
    }

    // ⚠️ رفع درخواست: اعتبارسنجی فرمت کد ووچر قبل از فرستادن به uWallet — فقط بر اساس
    // sample_code همین محصول (که ادمین خودش از پنل تنظیم کرده)، نه یک فرض ثابتِ سراسری. این‌جوری
    // هم یک فراخوانی بی‌فایده‌ی API صرفه‌جویی می‌شه، هم کاربر فوری متوجه اشتباه تایپی می‌شه،
    // به‌جای این‌که اول «در صف بررسی» بشه و چند لحظه بعد رد.
    const formatCheck = validateVoucherCodeFormat(voucherCode, session.data.sampleCode);
    if (!formatCheck.valid) {
      return ctx.reply(`❌ فرمت کد ووچر صحیح نیست.\n📝 ${formatCheck.reason}\n\nلطفاً دوباره کد را وارد کنید:`);
    }

    const trackingCode = 'VOC-' + Math.floor(1000000 + Math.random() * 9000000);
    // 🚨 عمداً این مقدار (برای همه‌ی محصولات، ازجمله هات‌ووچر که می‌تواند یک رقمِ بسیار کوچک
    // و اعشاری مثل hot_sell=0.0975 باشد) هیچ‌وقت گرد/صفر/قطع نمی‌شود. تنها دلیلی که این خط
    // قبلاً با خطای Postgres 22P02 کرش می‌کرد (یا اگر دستی گرد می‌شد، سود سمت فروش را بی‌صدا
    // صفر می‌کرد و در موارد بدتر، باعث شکست و ROLLBACK خاموشِ خودِ finalizeSellOrderUwallet در
    // exchangeEngine.js/db.js می‌شد — دقیقاً همان باگِ «کد ووچر مصرف شد ولی پول واریز نشد») این
    // بود که ستون sell_orders.amount از نوع INTEGER بود. رفع ریشه‌ای همان‌جا (ستون را NUMERIC
    // کردن، در migrations/init.sql و مایگریشن خودترمیمِ db.js) انجام شده — پس هرگز اینجا با
    // Math.round/Math.floor یا جایگزینیِ ۰ این مشکل را «دور نزن»؛ آن فقط باگ را جابه‌جا می‌کند.
    const estimatedAmount = Number(session.data.unitPrice || 0);
    const productKey = session.data.productType;

    try {
      const ins = await pool.query(
        'INSERT INTO sell_orders (telegram_id, product_type, voucher_code, amount, status, created_at, tracking_code) VALUES ($1, $2, $3, $4, $5, NOW(), $6) RETURNING id',
        [String(ctx.from.id), productKey, voucherCode, estimatedAmount, 'pending_review', trackingCode]
      );
      const orderId = ins.rows[0].id;

      delete sessions[ctx.from.id];

      // ⚠️ productName اسم محصوله که از دیتابیس میاد (آزاد) — بدون escape، همون باگ
      // «can't parse entities» رو برای خود کاربر (نه فقط پنل ادمین) هم ممکن بود بسازه
      ctx.reply(
        `✅ کد ووچر شما ثبت شد و در صف بررسی قرار گرفت.\n\n` +
        `🛍 محصول: ${escapeMarkdown(session.data.productName)}\n` +
        `📍 کد پیگیری: \`${trackingCode}\`\n\n` +
        `⏳ پس از بررسی توسط پشتیبانی، نتیجه و فاکتور برای شما ارسال می‌شود.`,
        { parse_mode: 'Markdown' }
      );

      // تلاش برای تأیید و تسویه خودکار از طریق صرافی متصل — فقط اگر حالت API «خودکار» باشد؛
      // در غیر این صورت (پیش‌فرض فعلی) درخواست دقیقاً مثل قبل برای بررسی دستی ادمین می‌ماند.
      let autoResult = { executed: false };
      try {
        const product = await getSellProductByKey(productKey);
        autoResult = await tryAutoFulfillSell(
          { sellOrderId: orderId, telegramId: ctx.from.id, productKey, amount: estimatedAmount, product, trackingCode, voucherCode },
          bot
        );
      } catch (e) { console.error('خطا در اجرای خودکار سفارش فروش:', e.message); }

      if (autoResult.executed) return; // کاربر و لاگ قبلاً داخل exchangeEngine مطلع شدند

      // ⚠️ همون رفتار سمت خرید: اگه uWallet واقعاً وصل بود ولی موجودی کیف‌پول ما نزدش کافی
      // نبود (کد ۱۰۰۲۲)، این یعنی باید دستی تحویل داده بشه چون مشکل از ماست، نه این‌که اصلاً
      // API وصل نیست — این نکته باید به ادمین واضح گفته بشه.
      const lowBalanceNote = autoResult.uwalletLowBalance
        ? `🟢 این سفارش از uWallet اومده — موجودی کیف پول کافی نیست\nلطفاً این سفارش رو دستی تحویل بده\n\n`
        : '';

      // برای ادمین: یک پیام واحد با کد ووچر مشتری و دکمه‌های تأیید/رد
      const ids = await adminIdsList();
      for (const id of ids) {
        try {
          await ctx.telegram.sendMessage(id,
            lowBalanceNote +
            `♨️ سفارش فروش جدید\n` +
            `👤 کاربر: ${ctx.from.id}\n` +
            `🛍 محصول: ${session.data.productName}\n` +
            `🎟 کد ووچر مشتری (قابل کپی):\n\`${voucherCode}\`\n` +
            `📍 کد پیگیری: ${trackingCode}`,
            {
              parse_mode: 'Markdown',
              reply_markup: { inline_keyboard: [[{ text: '💰 بررسی و تأیید', callback_data: `admin_sell_approve_${orderId}` }, { text: '❌ رد', callback_data: `admin_sell_reject_${orderId}` }]] }
            }
          );
        } catch (e) { console.error('خطا در اطلاع فروش به ادمین:', e.message); }
      }
    } catch (err) {
      console.error('خطا در ثبت سفارش فروش:', err);
      ctx.reply('❌ خطایی رخ داد. لطفاً دوباره تلاش کنید.');
      delete sessions[ctx.from.id];
    }
  });
};
