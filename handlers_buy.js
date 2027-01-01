// handlers/buy.js
const texts = require('../texts');
const { sessions, showMainMenu, fillTemplate, generateTrackingCode, backToMenuButton } = require('../utils');
const { pool, getUser, getSetting, getProducts, getProductByKey, getAllAdmins, getUsdRate, AVAILABLE_BALANCE_EXPR, getUserFinancialSummary, getActiveUserDebts } = require('../db');
const { ADMIN_IDS, ADMIN_LEVELS } = require('../constants');
const { calculateBuyFinal, tryAutoFulfillBuy, getEffectiveUnitPrice } = require('../exchangeEngine');
const { isOnlineBuyProduct } = require('../priceService');
const { unitsFromAmount } = require('../exchangeEngine');
const { checkDailyLimit } = require('./limits');
const i18n = require('../i18n');
const { requireCompletedRegistration } = require('./registration');
const R = require('./receipts');

module.exports = function registerBuyHandlers(bot) {

  async function adminIdsList() {
    const ids = ADMIN_IDS.map(x => Number(x));
    try {
      const admins = await getAllAdmins();
      admins.forEach(a => { if (!ids.includes(Number(a.telegram_id))) ids.push(Number(a.telegram_id)); });
    } catch (e) {}
    return ids;
  }

  async function showBuyList(ctx) {
    const products = await getProducts(true);
    if (products.length === 0) {
      return ctx.reply('❌ در حال حاضر هیچ محصول فعالی وجود ندارد.', {
        reply_markup: { inline_keyboard: [[backToMenuButton()]] }
      });
    }
    const buttons = products.map(p => [{ text: p.name, callback_data: 'buy_pick_' + p.key }]);
    buttons.push([backToMenuButton()]);
    return ctx.reply(R.HEADER + '🛍 محصول مورد نظر خود را انتخاب کنید:', {
      reply_markup: { inline_keyboard: buttons }
    });
  }

  // دکمه‌ی «مشاهده علت محدودیت موجودی» (فاز ۲، بخش ۷): دلیلی که خودِ ادمین هنگام ثبت خسارت
  // نوشته را نشان می‌دهد — داده‌ی خودِ کاربر است، نیازی به ماسک‌کردن ندارد.
  bot.action('user_view_debt_reason', async (ctx) => {
    const debts = await getActiveUserDebts(ctx.from.id);
    ctx.answerCbQuery();
    if (debts.length === 0) return ctx.reply('در حال حاضر محدودیتی برای حساب شما ثبت نشده.');
    const text = debts.map((d) => `• ${d.reason}`).join('\n');
    return ctx.reply(`📝 **دلیل محدودیت موجودی:**\n\n${text}`, { parse_mode: 'Markdown' });
  });

  bot.action('menu_buy', async (ctx) => {
    ctx.answerCbQuery();
    // کنترل دسترسی سمت سرور: حتی اگر این callback از یک دکمه/پیام قدیمی صدا زده شود، کاربری که
    // ثبت‌نامش کامل نیست به منوی خرید راه پیدا نمی‌کند — به مرحله‌ی ناتمام خودش هدایت می‌شود.
    const gate = await requireCompletedRegistration(ctx);
    if (!gate.ok) return;
    try { await ctx.deleteMessage(); } catch (e) {}
    return showBuyList(ctx);
  });

  bot.action('buy_back', async (ctx) => {
    ctx.answerCbQuery();
    delete sessions[ctx.from.id];
    try { await ctx.deleteMessage(); } catch (e) {}
    return showMainMenu(ctx);
  });

  bot.action(/^buy_pick_(.+)$/, async (ctx) => {
    const key = ctx.match[1];
    ctx.answerCbQuery();
    // همان کنترل دسترسی سمت سرور، این‌بار روی خودِ callback انتخاب محصول (نه فقط روی لیست خرید) —
    // چون طبق سند، احراز هویت دیگر نباید از وسط خرید/فروش آغاز شود؛ کاربر ناقص به مرحله‌ی ثبت‌نامش برمی‌گردد.
    const gate = await requireCompletedRegistration(ctx);
    if (!gate.ok) return;
    const product = await getProductByKey(key);
    if (!product || !product.active) return ctx.reply('❌ این محصول در دسترس نیست.');
    const user = gate.user;

    // حداقل خرید ممکن است در پنل به دلار ثبت شده باشد (price_type='usd')؛ چون کاربر همیشه
    // مبلغ را به تومان وارد می‌کند، اینجا یک‌بار به تومان تبدیل می‌شود تا مقایسه‌ی بعدی درست باشد
    // (قبلاً این تبدیل انجام نمی‌شد و برای محصولات دلاری عملاً هیچ حداقلی اعمال نمی‌شد).
    // ⚠️ منطق جدید حداقل خرید:
    // • یو/پریمیوم/پی‌اس ووچر (قیمت آنلاین): حداقل خرید = ۱ واحد با قیمت آنلاین همین لحظه.
    //   نمایش به کاربر «۱ واحد» است و تنظیم دستی ندارد.
    // • هات ووچر و بقیه: حداقل دستی از پنل ادمین، به تومان (بدون هیچ وابستگی به نرخ دلار).
    // • محصولات قدیمی دلاری غیرآنلاین (price_type='usd') مثل قبل به دلار تبدیل می‌شوند.
    const isOnline = isOnlineBuyProduct(key);
    let onlineUnitPrice = 0;
    let minAmountToman;
    let minLabel;

    if (isOnline) {
      const { price } = await getEffectiveUnitPrice(product, 'buy');
      onlineUnitPrice = Number(price) || 0;
      minAmountToman = onlineUnitPrice; // ۱ واحد = قیمت واحد آنلاین
      minLabel = '۱ واحد';
    } else if (product.price_type === 'usd') {
      const usdRate = await getUsdRate();
      minAmountToman = Number(product.min_amount || 0) * usdRate;
      minLabel = `${Number(product.min_amount || 0).toLocaleString('en-US')} دلار`;
    } else {
      minAmountToman = Number(product.min_amount || 0);
      minLabel = `${minAmountToman.toLocaleString('en-US')} تومان`;
    }

    sessions[ctx.from.id] = {
      flow: 'buy',
      step: 'waiting_amount',
      data: {
        productType: key,
        productName: product.name,
        minAmount: minAmountToman,
        maxAmount: Number(product.max_amount || 0),
        isOnline,
        unitPrice: onlineUnitPrice
      }
    };

    // خط «قیمت واحد» فقط برای محصولاتی نمایش داده می‌شود که hide_price نخورده‌اند (مثلاً هات ووچر ندارد)
    let priceLine = '';
    if (!Number(product.hide_price)) {
      const { price } = await getEffectiveUnitPrice(product);
      priceLine = price > 0
        ? `💵 قیمت واحد: ${price.toLocaleString('en-US')} تومان\n\n`
        : `💵 قیمت واحد: هنوز از پنل تنظیم نشده\n\n`;
    }

    // لیست محصولات حذف نمی‌شود؛ فقط سوال مبلغ پرسیده می‌شود (بدون دکمه بازگشت)
    return ctx.reply(
      `✨ 🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹\n` +
      `💠 خرید ${product.name}\n\n` +
      priceLine +
      `❗️ حداقل خرید: ${minLabel}\n\n` +
      `📥 لطفاً مبلغ خرید را به تومان وارد کنید:`
    );
  });

  bot.on('text', async (ctx, next) => {
    const session = sessions[ctx.from.id];
    if (!session || session.flow !== 'buy' || session.step !== 'waiting_amount') return next();

    const amount = parseInt(ctx.message.text.replace(/[^0-9]/g, ''), 10);
    const minAmount = session.data.minAmount;
    const maxAmount = session.data.maxAmount;

    if (!amount || amount < minAmount) {
      return ctx.reply(`❌ حداقل مبلغ خرید ${minAmount.toLocaleString('en-US')} تومان است. دوباره وارد کنید:`);
    }
    if (maxAmount > 0 && amount > maxAmount) {
      return ctx.reply(`❌ حداکثر مبلغ خرید ${maxAmount.toLocaleString('en-US')} تومان است. دوباره وارد کنید:`);
    }
    const limitCheck = await checkDailyLimit(ctx.from.id, amount);
    if (!limitCheck.ok) {
      delete sessions[ctx.from.id];
      const limitUser = await getUser(ctx.from.id);
      const limitLang = i18n.normalizeLang(limitUser && limitUser.language) || 'en';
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
      // ⚠️ رفع باگ دکمه‌ی بدون عملکرد: callback_data قبلی («profile_verification») به هیچ هندلری وصل
      // نبود (خودِ profile.js این فلوی قدیمی را عمداً حذف کرده بود)؛ مسیر واقعی و کاری همان
      // wallet_gold_verify در handlers/wallet.js است.
      return ctx.reply(limitMsg + '\n\n' + i18n.t(limitLang, 'access.limit_gold_hint'), {
        reply_markup: { inline_keyboard: [[{ text: i18n.t(limitLang, 'access.limit_gold_button'), callback_data: 'wallet_gold_verify' }]] }
      });
    }
    const product = await getProductByKey(session.data.productType);
    let commission = 0, finalAmount = amount;
    if (product) {
      const calc = calculateBuyFinal(amount, product);
      commission = calc.commission;
      finalAmount = calc.finalAmount;
    }

    session.data.amount = amount;
    session.data.commission = commission;
    session.data.finalAmount = finalAmount;
    session.step = 'waiting_confirm';

    return ctx.reply(
      R.HEADER +
      `📋 پیش‌فاکتور خرید\n` +
      `🛍 محصول: ${session.data.productName}\n` +
      `💰 مبلغ: ${amount.toLocaleString('en-US')} تومان\n` +
      (session.data.isOnline && session.data.unitPrice > 0
        ? `📦 مقدار: ${unitsFromAmount(amount, session.data.unitPrice).toFixed(2)} واحد\n`
        : '') +
      `💳 کارمزد: ${commission.toLocaleString('en-US')} تومان\n` +
      `💵 قابل پرداخت: ${finalAmount.toLocaleString('en-US')} تومان\n\n` +
      `آیا تأیید می‌کنید؟`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ تأیید خرید', callback_data: 'buy_confirm' }, { text: '🔴 بازگشت', callback_data: 'buy_back' }]
          ]
        }
      }
    );
  });

  bot.action('buy_confirm', async (ctx) => {
    ctx.answerCbQuery();
    const session = sessions[ctx.from.id];

    if (!session || session.flow !== 'buy' || session.step !== 'waiting_confirm') {
      try { await ctx.deleteMessage(); } catch (e) {}
      return ctx.reply('⚠️ این پیش‌فاکتور منقضی شده است.');
    }

    const user = await getUser(ctx.from.id);
    const amount = session.data.amount;
    const commission = session.data.commission || 0;
    const finalAmount = session.data.finalAmount;
    const productKey = session.data.productType;

    const productRes = await pool.query('SELECT * FROM products WHERE key = $1', [productKey]);
    if (productRes.rows.length === 0) {
      delete sessions[ctx.from.id];
      return ctx.reply('❌ محصول نامعتبر است.');
    }
    const product = productRes.rows[0];

    try { await ctx.deleteMessage(); } catch (e) {}

    if (!user) {
      delete sessions[ctx.from.id];
      return ctx.reply('⚠️ اطلاعات کاربری شما یافت نشد. /start را بزنید.');
    }

    // ⚠️ رفع باگ ریس‌کاندیشن مالی (کسر موجودی): قبلاً موجودی با یک SELECT جدا (بالاتر، هنگام
    // ساخت user) چک می‌شد و بعد با یک UPDATE کاملاً جدا کم می‌شد. اگه کاربر (یا دو درخواست
    // هم‌زمان، مثلاً دابل‌تپ روی «تأیید خرید» با یک تأخیر شبکه) دو بار پشت‌سرهم این دکمه رو
    // بفرسته، هر دو درخواست می‌تونستن همون موجودیِ قبل‌از‌کسر رو ببینن، هر دو تأیید بشن، و
    // موجودی کاربر منفی بشه + برای پول یک خرید، دو سفارش واقعی ساخته بشه. الان با یک UPDATE
    // اتمیک (شرط AND (balance - locked_withdraw_amount) >= $1 داخل خودِ کوئری) این مشکل کاملاً حل می‌شه: یا دقیقاً یکی از
    // دو درخواست هم‌زمان موفق می‌شه، یا هیچ‌کدوم — هیچ‌وقت هر دو با هم.
    // ⚠️ هماهنگی با رزروِ برداشت + قفل کامل موجودی + بدهی/خسارت (فاز ۲): AVAILABLE_BALANCE_EXPR
    // (db.js) همان فرمول واحدی‌ست که هر سه قفل را با هم در نظر می‌گیرد — رزروِ برداشتِ در
    // انتظار، قفل کامل دستیِ ادمین، و خسارتِ فعال — تا هیچ مسیری نتواند از پولِ قفل‌شده
    // دوباره استفاده کند.
    const deduct = await pool.query(
      `UPDATE users SET balance = balance - $1 WHERE telegram_id = $2 AND (${AVAILABLE_BALANCE_EXPR}) >= $1 RETURNING balance, locked_withdraw_amount`,
      [finalAmount, String(ctx.from.id)]
    );

    if (deduct.rows.length === 0) {
      delete sessions[ctx.from.id];
      const fin = await getUserFinancialSummary(ctx.from.id);
      if (!fin) {
        return ctx.reply('❌ خطا در دریافت اطلاعات کیف پول.', { reply_markup: { inline_keyboard: [[backToMenuButton()]] } });
      }

      if (fin.balanceLocked) {
        return ctx.reply(
          '🔒 موجودی شما توسط مدیریت قفل شده و امکان خرید در حال حاضر وجود ندارد.\nبرای پیگیری با پشتیبانی تماس بگیرید:\n@Desk_hub01',
          { reply_markup: { inline_keyboard: [[backToMenuButton()]] } }
        );
      }

      if (fin.debtLocked > 0) {
        const reasonBtn = [{ text: '📝 مشاهده علت محدودیت موجودی', callback_data: 'user_view_debt_reason' }];
        if (fin.remainingDebt > 0) {
          // مثال دوم سند: موجودی کمتر از خسارت
          return ctx.reply(
            `❌ موجودی قابل‌استفاده شما کافی نیست.\nمبلغ درگیر در تسویه: ${fin.balance.toLocaleString('en-US')} تومان\nمانده بدهی: ${fin.remainingDebt.toLocaleString('en-US')} تومان\n\nدر حال حاضر امکان انجام این خرید وجود ندارد.`,
            { reply_markup: { inline_keyboard: [reasonBtn, [backToMenuButton()]] } }
          );
        }
        // مثال اول سند: موجودی کافی ولی بخشی قفل خسارت است
        return ctx.reply(
          `❌ موجودی قابل‌استفاده شما برای این خرید کافی نیست.\nموجودی کل: ${fin.balance.toLocaleString('en-US')} تومان\nموجودی قفل‌شده: ${fin.debtLocked.toLocaleString('en-US')} تومان\nمبلغ مجاز برای خرید: ${fin.available.toLocaleString('en-US')} تومان`,
          { reply_markup: { inline_keyboard: [reasonBtn, [{ text: '🧳 شارژ کیف پول', callback_data: 'wallet_deposit' }], [backToMenuButton()]] } }
        );
      }

      return ctx.reply(
        `❌ موجودی کیف پول شما کافی نیست.\nمبلغ لازم: ${finalAmount.toLocaleString('en-US')} تومان\nموجودی قابل‌خرج: ${fin.available.toLocaleString('en-US')} تومان`,
        { reply_markup: { inline_keyboard: [[{ text: '🧳 شارژ کیف پول', callback_data: 'wallet_deposit' }], [backToMenuButton()]] } }
      );
    }

    const trackingCode = 'VOC-' + Math.floor(1000000 + Math.random() * 9000000);
    // هیچ کد/هش جعلی ساخته نمی‌شود؛ تحویل توسط ادمین یا API واقعی انجام می‌شود
    const orderStatus = 'pending_delivery';

    let orderId;
    try {
      const orderIns = await pool.query(
        'INSERT INTO orders (telegram_id, product_type, amount, commission, status, created_at, tracking_code) VALUES ($1, $2, $3, $4, $5, NOW(), $6) RETURNING id',
        [String(ctx.from.id), productKey, finalAmount, commission, orderStatus, trackingCode]
      );
      orderId = orderIns.rows[0].id;
    } catch (e) {
      // ⚠️ موجودی قبلاً کسر شده (خط بالا) — اگه ساخت خود سفارش به هر دلیلی (قطعی لحظه‌ای DB و...)
      // شکست بخوره، نباید پول کاربر بدون اینکه سفارشی ثبت بشه از دست بره. این‌جا همون مبلغ
      // برمی‌گرده تا کاربر دقیقاً هرچی کم شده رو پس بگیره، هیچ پولی گم نمی‌شه.
      await pool.query('UPDATE users SET balance = balance + $1 WHERE telegram_id = $2', [finalAmount, String(ctx.from.id)]);
      delete sessions[ctx.from.id];
      console.error('خطا در ثبت سفارش خرید (موجودی بازگردانده شد):', e.message);
      return ctx.reply('❌ خطایی در ثبت سفارش رخ داد و مبلغ به کیف پول شما بازگشت. لطفاً دوباره تلاش کنید.');
    }

    delete sessions[ctx.from.id];

    ctx.reply(
      R.HEADER +
      `فاکتور خرید 📋\n` +
      `🛍️ نوع تراکنش: ${product.name}\n` +
      `💰 مبلغ سفارش: ${amount.toLocaleString('en-US')} تومان\n` +
      `💳 کارمزد: ${commission.toLocaleString('en-US')} تومان\n` +
      `💵 مبلغ نهایی: ${finalAmount.toLocaleString('en-US')} تومان\n` +
      `🟠 وضعیت: در انتظار | در حال پردازش و صدور\n` +
      `🔖 کد پیگیری سفارش: ${trackingCode}\n` +
      R.SEP_LINE + '\n' +
      `🕐 تاریخ و ساعت: ${R.formatDateTime(new Date())}\n` +
      `⏳ پس از بررسی و صدور، اطلاعات ووچر برای شما ارسال می‌شود.`
    );

    // تلاش برای اجرای خودکار از طریق صرافی متصل — فقط اگر ادمین حالت API را «خودکار» کرده باشد؛
    // در غیر این صورت (پیش‌فرض فعلی) هیچ کاری نمی‌کند و سفارش دقیقاً مثل قبل دستی می‌ماند.
    let autoResult = { executed: false };
    try {
      // ⚠️ فیکس باگ: «product» کامل (شامل coin_code) هم پاس داده می‌شود، نه فقط productKey —
      // بدون این، exchangeEngine برای صرافی‌هایی مثل uWallet نمی‌دانست کدام coin را بفرستد.
      autoResult = await tryAutoFulfillBuy({ orderId, telegramId: ctx.from.id, productKey, amount, trackingCode, product }, bot);
    } catch (e) { console.error('خطا در اجرای خودکار سفارش خرید:', e.message); }

    if (autoResult.executed) return; // کاربر و لاگ قبلاً داخل exchangeEngine مطلع شدند

    // اطلاع فوری به ادمین‌ها با اطلاعات کامل مشتری، همراه دکمه تحویل مستقیم
    // ⚠️ اگه uWallet واقعاً وصل بود ولی موجودی کیف‌پول ما نزدش کافی نبود (کد 10022)، این
    // یعنی سفارش واقعاً از uWallet اومده و باید دستی تحویل داده بشه — نه اینکه اصلاً وصل نیست.
    const lowBalanceNote = autoResult.uwalletLowBalance
      ? `🟢 این سفارش از uWallet اومده — موجودی کیف پول کافی نیست\nلطفاً این سفارش رو دستی تحویل بده\n\n`
      : '';
    const custUser = await getUser(ctx.from.id);
    const ids = await adminIdsList();
    for (const id of ids) {
      try {
        await ctx.telegram.sendMessage(id,
          lowBalanceNote +
          `🛒 سفارش خرید جدید\n` +
          `👤 آیدی مشتری: ${ctx.from.id}\n` +
          `👤 نام: ${custUser ? (custUser.full_name || 'ثبت نشده') : 'ثبت نشده'}\n` +
          `📱 تلفن: ${custUser ? (custUser.phone || 'ثبت نشده') : 'ثبت نشده'}\n` +
          `💳 کارت: ${custUser ? (custUser.card_number || 'ثبت نشده') : 'ثبت نشده'}\n` +
          `🛍 محصول: ${product.name}\n` +
          `💵 مبلغ نهایی: ${finalAmount.toLocaleString('en-US')} تومان\n` +
          `📍 کد پیگیری: ${trackingCode}`,
          { reply_markup: { inline_keyboard: [[{ text: '🎟 تحویل ووچر', callback_data: `admin_deliver_${orderId}` }, { text: '❌ رد سفارش', callback_data: `admin_buy_cancel_${orderId}` }]] } }
        );
      } catch (e) { console.error('خطا در اطلاع خرید به ادمین:', e.message); }
    }
  });
};
