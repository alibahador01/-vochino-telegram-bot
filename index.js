// index.js — خط ۱
const { Telegraf, session } = require('telegraf');
const express = require('express');
const https = require('https');
const path = require('path');

const {
  pool, initDb, sendRatesToChannel,
  getSellOrderByProviderTxId, getOrderByProviderTxId, getSellProductByKey,
  finalizeSellOrderUwallet, revertSellOrderToManualReview, logTransaction,
  getWalletRequestByInvoiceId, finalizeGatewayDeposit, getUser
} = require('./db');
const { ADMIN_IDS } = require('./constants');
const { loadTextsCache } = require('./textManager');
const AntiSleepBot = require('./AntiSleepBot');
const { calculateSellPayout, computeRealSellBaseAmountToman } = require('./exchangeEngine');
const exchangePolling = require('./exchangePolling');
const abanGateway = require('./abanGateway');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// ==================== مسیرهای سلامت ====================
app.get('/', (req, res) => res.send('Bot is alive and connected to Supabase!'));
app.get('/health', (req, res) => res.send('OK'));
app.get('/ping', (req, res) => res.send('PONG'));
app.get('/keep-alive', (req, res) => res.send('ALIVE'));
app.get('/api/status', (req, res) => res.json({ status: 'ok' }));

// ==================== مسیر سابسکرایب VPN ====================
app.get('/sub/:userId', async (req, res) => {
  const userId = req.params.userId;
  try {
    const userRes = await pool.query('SELECT * FROM users WHERE telegram_id = $1', [userId]);
    if (!userRes.rows[0]) return res.status(404).send('کاربر یافت نشد.');

    const subRes = await pool.query(
      "SELECT * FROM vpn_subscriptions WHERE user_id = $1 AND status = 'active' AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1",
      [userId]
    );
    if (subRes.rows.length === 0) return res.status(403).send('اشتراک فعالی یافت نشد.');

    const serversRes = await pool.query(
      `SELECT * FROM vpn_servers 
       WHERE is_active = true AND health_status = 'healthy' 
         AND (cool_down_until IS NULL OR cool_down_until < NOW())
       ORDER BY priority ASC`
    );

    if (serversRes.rows.length === 0) return res.status(503).send('سروری در دسترس نیست.');

    const configLines = [];
    for (const server of serversRes.rows) {
      if (server.config_text && server.config_text.trim().length > 0) {
        configLines.push(server.config_text.trim());
      }
    }

    if (configLines.length === 0) {
      return res.status(500).send('کانفیگ سرورها تنظیم نشده است.');
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(configLines.join('\n'));
  } catch (err) {
    console.error('خطا در تولید سابسکرایب:', err);
    res.status(500).send('خطای سرور');
  }
});

// ==================== API واقعی برای داشبورد سایت ====================
// مسیر قدیمی داشبورد با userId قابل حدس، احراز هویت نداشت؛ عمداً غیرفعال است.
app.get('/api/dashboard/:userId', (_req, res) => {
  return res.status(410).json({
    error: { code: 'ENDPOINT_RETIRED', message: 'Use authenticated Mini App API.' }
  });
});

// ==================== وبهوک uWallet ====================
// طبق مستندات uWallet: هر تراکنشی که به وضعیت نهایی (confirm/reject) برسد اینجا پوش می‌شود.
// همیشه باید 200 برگردانیم، وگرنه uWallet تا ۳ بار دیگر (۱ دقیقه بعد، ۱ ساعت بعد) دوباره تلاش می‌کند
// که همان تلاش‌های تکراری دقیقاً همان چیزی است که finalizeSellOrderUwallet (اتمیک) در برابرش ایمن است.
app.post('/webhook/uwallet', express.json(), async (req, res) => {
  res.status(200).send('OK'); // طبق مستندات: پاسخ همیشه باید فوری 200 باشد
  try {
    const tx = req.body;
    if (!tx || !tx.id || !tx.status) return;
    if (tx.status !== 'confirm' && tx.status !== 'reject') return; // فقط وضعیت نهایی پردازش می‌شود

    const sellOrder = await getSellOrderByProviderTxId(tx.id);
    if (sellOrder) {
      // ممکن است این سفارش قبلاً توسط exchangePolling.js نهایی شده باشد — finalizeSellOrderUwallet
      // به‌صورت اتمیک این را چک می‌کند و در آن صورت applied=false برمی‌گرداند (بدون شارژ دوباره).
      const product = await getSellProductByKey(sellOrder.product_type);
      const outcome = tx.status === 'confirm' ? 'approved' : 'rejected';

      // ⚠️ رفع باگ حیاتی (همون سوءاستفاده‌ی مالی کشف‌شده — ۲۵,۰۰۰ تومان خرید، ۲۷۱,۴۶۷ تومان موقع
      // فروش واریز شد): مبلغ دیگه هرگز از روی sellOrder.amount («۱ واحد کامل» لحظه‌ی ثبت سفارش)
      // حدس زده نمی‌شه؛ مبنا فیلد tx.receive واقعی‌ایه که خود وبهوک uWallet می‌فرسته.
      let commission = 0, payout = 0;
      if (outcome === 'approved') {
        const coin = product && product.coin_code;
        const referenceUnitPrice = Number(sellOrder.amount || 0);
        const realBaseAmount = computeRealSellBaseAmountToman(coin, tx.receive, referenceUnitPrice);
        if (realBaseAmount === null) {
          console.log(`🚨 [وبهوک uWallet] سفارش ${sellOrder.tracking_code} تأیید شد ولی ارزش واقعی ووچر (receive) نامشخص ماند — برای بررسی فوری دستی علامت می‌زنیم (بدون واریز حدسی).`);
          const reverted = await revertSellOrderToManualReview(sellOrder.id);
          if (reverted) {
            try {
              await bot.telegram.sendMessage(sellOrder.telegram_id, `⏳ فروش شما توسط uWallet تأیید شد و برای نهایی‌سازی مبلغ در حال بررسی توسط پشتیبانی است.\n🆔 ${sellOrder.tracking_code}`);
            } catch (e) {}
            for (const adminId of ADMIN_IDS) {
              try {
                await bot.telegram.sendMessage(adminId,
                  `🚨 توجه فوری — سفارش فروش ${sellOrder.tracking_code} (وبهوک):\n` +
                  `کد ووچر روی uWallet با موفقیت مصرف/تأیید شد، ولی مبلغ واقعی آن (receive) دریافت نشد.\n` +
                  `❗️ به‌هیچ‌وجه «رد» نزنید — کد قبلاً واقعاً مصرف شده است.\n` +
                  `✅ مبلغ واقعی را از پنل uWallet چک کنید و از لیست «فروش‌های در انتظار» با دکمه‌ی تایید وارد و واریز کنید.`
                );
              } catch (e) {}
            }
          }
          return;
        }
        ({ commission, payout } = calculateSellPayout(realBaseAmount, product || {}));
      }

      // کارمزد دقیق uWallet (fee) فقط برای حسابداری داخلی (apiCost) — ربطی به مبلغ پرداختی ندارد
      const providerCost = tx.fee !== undefined ? Number(tx.fee) : (tx.receive !== undefined ? Number(tx.receive) : 0);
      const fin = await finalizeSellOrderUwallet(sellOrder.id, {
        outcome,
        payout,
        commission,
        apiCost: providerCost
      });

      if (fin.applied) {
        try {
          await logTransaction(
            sellOrder.telegram_id,
            outcome === 'approved' ? 'sell' : 'refund',
            outcome === 'approved' ? payout : 0,
            `فروش نهایی‌شده با وبهوک uWallet (${sellOrder.tracking_code})`
          );
        } catch (e) {}
        try {
          const msg = outcome === 'approved'
            ? `✅ فروش شما تأیید شد.\n💰 ${payout.toLocaleString('en-US')} تومان به کیف پول اضافه شد.\n🆔 ${sellOrder.tracking_code}`
            : `❌ فروش شما رد شد (کد نامعتبر یا قبلاً استفاده‌شده).\n🆔 ${sellOrder.tracking_code}`;
          await bot.telegram.sendMessage(sellOrder.telegram_id, msg);
        } catch (e) {}
      }
      return;
    }

    // اگر مربوط به سفارش فروشی نبود، شاید یک سفارش خرید (create voucher) باشد — خرید همگام است
    // و معمولاً قبلاً completed شده؛ این فقط برای لاگ/رهگیری دیرهنگام است، نیازی به اقدام نیست.
    const buyOrder = await getOrderByProviderTxId(tx.id);
    if (buyOrder) {
      console.log(`ℹ️ وبهوک uWallet برای سفارش خرید ${buyOrder.tracking_code} دریافت شد (status=${tx.status}).`);
    }
  } catch (err) {
    console.log('❌ خطا در پردازش وبهوک uWallet:', err.message);
  }
});

// ==================== وبهوک آبان گیت‌وی (شارژ خودکار کیف پول از درگاه پرداخت) ====================
// درباره‌ی امضا: صفحه‌ی «مستندات API» که برای این قابلیت فرستاده شد فقط API فاکتورها را مستند
// می‌کند — هیچ بخش/هدر امضای وب‌هوکی در آن نیست. به‌جای حدس‌زدن یک الگوریتم امضا (که اگر غلط
// باشد از نبودنش هم خطرناک‌تره)، دقیقاً همان الگویی پیاده شده که بسته‌ی رسمی PHP آبان توصیه
// می‌کند: به بدنه‌ی وب‌هوک اعتماد نکن، فقط محرک بگیرش و بلافاصله با توکن Bearer واقعی‌مان از
// endpoint یک‌بارمصرف verify تأیید بگیر. امنیتش از توکن واقعی ماست، و idempotency یک‌بارمصرف
// verify (۴۰۹ already_verified) هم رایگان میاد — روی همین finalizeGatewayDeposit یک گارد محلی
// دوم هم دارد (db.js)، دقیقاً مثل finalizeSellOrderUwallet برای وبهوک uWallet بالا.
app.post('/webhook/aban', express.json(), async (req, res) => {
  res.status(200).send('OK'); // طبق همان منطق وبهوک uWallet بالا: همیشه فوری 200، وگرنه آبان دوباره تلاش می‌کند
  try {
    const body = req.body || {};
    const invoiceId = body.invoice_id || (body.data && body.data.invoice_id) || (body.invoice && body.invoice.invoice_id);
    if (!invoiceId) { console.log('⚠️ وبهوک آبان بدون invoice_id:', JSON.stringify(body)); return; }

    const reqRow = await getWalletRequestByInvoiceId(invoiceId);
    if (!reqRow) { console.log('⚠️ وبهوک آبان برای فاکتور ناشناخته:', invoiceId); return; }
    if (reqRow.gateway_credited) return; // قبلاً شارژ شده — کاری نیست (وبهوک تکراری)

    const verify = await abanGateway.verifyInvoice(invoiceId);
    // هم verified:true (اولین تأیید موفق) و هم alreadyVerified (مثلاً وبهوک قبلی رسیده ولی بین
    // verify موفق و شارژ کیف‌پول کرش کرده بودیم) باید منجر به شارژ شوند — چون reqRow.gateway_credited
    // بالا false بود، یعنی هنوز خودمان شارژش نکرده‌ایم، صرف‌نظر از اینکه آبان قبلاً verify کرده یا نه.
    if (!verify.success && !verify.alreadyVerified) {
      console.log(`ℹ️ وبهوک آبان برای فاکتور ${invoiceId}: ${verify.error || 'هنوز تأیید نشده'}`);
      return;
    }

    const fin = await finalizeGatewayDeposit(reqRow.id);
    if (fin.applied) {
      try {
        await bot.telegram.sendMessage(
          reqRow.telegram_id,
          `✅ پرداخت شما تأیید شد.\n💰 ${Number(reqRow.amount).toLocaleString('en-US')} تومان به کیف پول اضافه شد.\n🔖 ${reqRow.tracking_code}`
        );
      } catch (e) {}
    }
  } catch (err) {
    console.log('❌ خطا در پردازش وبهوک آبان گیت‌وی:', err.message);
  }
});

app.listen(PORT, () => {
  console.log(`Web server running on port ${PORT}`);
});

// ==================== ضدخواب ====================
if (process.env.NODE_ENV !== 'development') {
  const antiSleep = new AntiSleepBot(
    process.env.RENDER_EXTERNAL_URL ||
    process.env.APP_URL ||
    'https://vochino-telegram-bot.onrender.com'
  );
  antiSleep.startAll();
} else {
  setInterval(() => {
    https.get('https://vochino-telegram-bot.onrender.com', (res) => {
      console.log('[Dev Ping] Status:', res.statusCode);
    }).on('error', () => {});
  }, 14 * 60 * 1000);
}

// ==================== ربات تلگرام ====================
const bot = new Telegraf(process.env.BOT_TOKEN);
bot.use(session());

// ==================== میان‌افزار سراسریِ مسدودسازی کامل حساب (فاز ۲، بخش ۶-الف) ====================
// ⚠️ باید همین‌جا، بلافاصله بعد از session() و قبل از ثبتِ هر هندلری بیاید — طبق سند، کاربر
// مسدودشده نباید از هیچ مسیری (Start/دستور/دکمه/Callback) بتواند این محدودیت را دور بزند؛ چون
// return بدون صدازدنِ next() یعنی هیچ هندلر دیگری اصلاً اجرا نمی‌شود. ادمین‌ها هرگز مسدود
// نمی‌شوند. موجودی/سوابق مالی کاربر اینجا دست نمی‌خورد — فقط دسترسی قطع می‌شود.
// یادداشت برای فاز بهینه‌سازی (فاز ۵): این یک کوئریِ getUser اضافه روی هر تک‌تکِ پیام/دکمه‌ی هر
// کاربر اضافه می‌کند؛ کاندیدِ خوبی برای کش کوتاه‌مدت (Redis/درون‌حافظه) است، نه الان.
const BLOCKED_USER_MESSAGE =
  'دسترسی حساب کاربری شما در حال حاضر مسدود شده است. اگر تصور می‌کنید این محدودیت اشتباهی اعمال شده، برای بررسی موضوع با پشتیبانی تماس بگیرید:\n@Desk_hub01';
bot.use(async (ctx, next) => {
  const fromId = ctx.from && ctx.from.id;
  if (!fromId || ADMIN_IDS.map(Number).includes(Number(fromId))) return next();
  try {
    const u = await getUser(fromId);
    if (u && u.is_blocked) {
      if (ctx.callbackQuery) { try { await ctx.answerCbQuery('⛔️ حساب مسدود است', { show_alert: true }); } catch (e) {} }
      try { await ctx.reply(BLOCKED_USER_MESSAGE); } catch (e) {}
      return;
    }
  } catch (e) {
    console.log('خطا در چک مسدودسازی حساب:', e.message);
  }
  return next();
});

// ==================== هندلرهای صرافی (دست‌نخورده) ====================
// ⚠️ registration.js اکنون کل مسیر ورود (زبان ← قوانین ← شماره ← نام ← کد ملی ← کارت ← بررسی ← نتیجه)
// را یکپارچه پیاده می‌کند؛ فایل جداگانه‌ی handlers/verification.js (فلوی قدیمیِ session-محور که وسط
// خرید/فروش فعال می‌شد) حذف شده — سقف روزانه‌ی آن اکنون در handlers/limits.js است (بدون تغییر منطق).
require('./handlers/registration')(bot);
// ⚠️ باید زودتر از هندلرهای سشن‌محور (خرید/فروش/...) ثبت شود تا دکمه‌ی ☰ Home همیشه،
// حتی وسط یک فلوی نیمه‌کاره، کار کند
require('./handlers/homeMenu')(bot);
require('./handlers/wallet')(bot);
require('./handlers/buy')(bot);
require('./handlers/sell')(bot);
// ⚠️ بخش «بازی‌ها/بازی بونوس» (handlers/game.js) به طور کامل از ربات حذف شد —
// دکمه‌ی آن در منوی اصلی اکنون مستقیم به مینی‌آپ می‌رود (constants.js → key: 'miniapp').
// ⚠️ orderAdmin باید قبل از admin ثبت شود
require('./handlers/orderAdmin')(bot);
require('./handlers/admin')(bot);
// ⚠️ handlers/adminBonus.js با handlers/adminGifts.js جایگزین شد: پنل «مدیریت هدایا»ی واحد
// (هدیه‌ی ثبت‌نام/خرید اول/دعوت نقدی/سود مادام‌العمر دعوت + هدیه‌ی دستی به کاربران دلخواه +
// هدیه‌ی همگانی) — همان رفع باگِ قبلی (این فایل باید require شود) همچنان برقرار است.
require('./handlers/adminGifts')(bot);
require('./handlers/misc')(bot);
require('./handlers/aiSupport')(bot);
require('./handlers/profile')(bot);
const registerVpnHandlers = require('./handlers/vpn');
registerVpnHandlers(bot);
require('./handlers/currencyFeed')(bot);

// ==================== مدیریت خطا ====================
process.on('unhandledRejection', (err) => {
  console.log('UNHANDLED REJECTION:', err.message);
});

process.on('uncaughtException', (err) => {
  console.log('UNCAUGHT EXCEPTION:', err.message);
  console.log(err.stack);
});

bot.catch((err, ctx) => {
  // ⚠️ قبلاً فقط err.message لاگ می‌شد — برای باگ «message is too long» این کافی نیست، چون
  // نمی‌فهمیم کدوم ctx.reply/sendMessage تو کدوم فایل این متن طولانی رو ساخته. الان stack
  // trace کامل هم چاپ می‌شه تا خط دقیق مشخص بشه.
  console.log('BOT ERROR:', err.message);
  console.log(err.stack);
  try {
    ctx.reply('⚠️ خطای موقت. لطفاً دوباره تلاش کنید.');
  } catch (e) {}
  try {
    ADMIN_IDS.forEach(id =>
      ctx.telegram.sendMessage(
        id,
        `🧨 خطا:\n${err.message}\n👤 ${ctx.from?.id || '-'}`
      )
    );
  } catch (e) {}
});

// ==================== راه‌اندازی ====================
async function init() {
  await initDb();

  // ⚠️ مینی‌آپ کاملاً از ربات جدا شد — دیگر هیچ API ای زیر مسیر /api سرو نمی‌شود.
  app.get('*', (_req, res) => res.send('Vochino Bot Active'));

  // ⚠️ رفع باگ ریس بین initDb() و سلامت‌سنجی VPN: این دیگه زمان require (بالای فایل) اجرا
  // نمی‌شه، بلکه فقط بعد از تمام‌شدن initDb() — همون چیزی که باعث خطای تکراری «افزودن ستون
  // vpn_servers» می‌شد.
  registerVpnHandlers.startVpnHealthCheck(bot);

  const cacheLoaded = await loadTextsCache();
  if (!cacheLoaded) {
    console.log('⚠️ کش متن‌ها بارگذاری نشد.');
  }

  try {
    await sendRatesToChannel(bot);
  } catch (e) {
    console.log('خطا در ارسال نرخ:', e.message);
  }

  // پولینگ ۳۰ ثانیه‌ای uWallet برای سفارش‌های فروشِ pending (باگ #۱ از سند — exchangePolling.js)
  exchangePolling.start(bot);

  bot.launch();
  console.log('✅ ربات روشن شد');
}

init().catch(e => {
  console.log('INIT ERROR:', e.message);
  console.log(e.stack);
});
