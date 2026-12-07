// exchangeEngine.js
// موتور اتصال به صرافی‌ها (API) + محاسبه و کسر خودکار کارمزد.
// طراحی: هر محصول (خرید/فروش، کاملاً مستقل) می‌تواند به هر تعداد صرافی وصل شود
// (جدول product_api_links) و به ترتیب "اولویت" فراخوانی می‌شود (فیل‌اوور خودکار).
// چون هیچ صرافی واقعی وصل نیست، این موتور به‌صورت پیش‌فرض در "حالت دستی" است
// و هیچ درخواست واقعی به بیرون نمی‌فرستد؛ فقط وقتی ادمین از پنل حالت را
// روی "خودکار" بگذارد و صرافی را با اطلاعات واقعی ثبت/فعال کند، اجرا می‌شود.

const {
  pool, getSetting, getApiChainForProduct,
  setOrderFulfillment, setSellOrderFulfillment,
  setSellOrderPendingUwallet, finalizeSellOrderUwallet,
  revertSellOrderToManualReview,
  logTransaction
} = require('./db');
const uwallet = require('./uwallet');
const { isInvalidVoucherCodeError } = require('./uwallet');
const priceService = require('./priceService');
const { isOnlineBuyProduct } = require('./priceService');
const { checkAndGrantBonuses, checkAndGrantReferralCommission } = require('./handlers/bonusEngine');
const { ADMIN_IDS } = require('./constants');

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ==================== برچسبِ تمیزِ نوع ووچر (برای پیام‌های تحویل) ====================
// product.name تو پنل معمولاً با ایموجی و شامل خودِ کلمه‌ی «ووچر» ذخیره می‌شه (مثلاً
// «🔥 هات ووچر» یا «🎫 یو ووچر» — دیتابیس، db.js). برای قالب پیام‌هایی که خودشون جداگانه
// کلمه‌ی «ووچر» رو کنار [نوع] می‌چسبونن (مثلاً «کد پیگیری صدور هات ووچر»)، اگه مستقیم کل
// product.name رو بذاریم، نتیجه «هات ووچر ووچر» (تکراری) می‌شه. این تابع فقط ایموجی/نویسه‌های
// غیرفارسیِ ابتدای نام و کلمه‌ی «ووچر» از انتهای نام رو حذف می‌کنه تا برچسب خام (مثل «هات»
// یا «یو») بمونه. اگه نام محصول روزی چیز دیگه‌ای شد، همچنان بدون کرش یه برچسب معقول برمی‌گردونه.
function voucherTypeLabel(product) {
  const raw = (product && product.name) || '';
  const noPrefix = raw.replace(/^[^\u0600-\u06FF]+/, '').trim();
  const noSuffix = noPrefix.replace(/\s*ووچر\s*$/, '').trim();
  return noSuffix || noPrefix || 'ووچر';
}

// Premium Voucher طبق سیاست محصول باید در تمام کانال‌ها دستی تحویل شود؛
// یوووچر و هات‌ووچر همچنان از زنجیره‌ی API و تنظیم اجرای خودکار پنل استفاده می‌کنند.
const MANUAL_ONLY_PRODUCT_KEYS = new Set(['premium_voucher', 'premiumvoucher']);
function isManualOnlyProduct(productKey) {
  return MANUAL_ONLY_PRODUCT_KEYS.has(String(productKey || '').trim().toLowerCase());
}

// ⚠️ کوین‌هایی که روی uWallet به ریال کار می‌کنن (نه به «واحد آنلاین» مثل USD) — دقیقاً همون
// لیستی که سمت خرید هم استفاده می‌شد (۱ تومان = ۱۰ ریال). هم برای ساخت ووچر (خرید) و هم برای
// تبدیل receive واقعیِ ووچرِ بازخریدی (فروش) به تومان، باید از همین یک منبع حقیقت استفاده بشه.
const RIAL_PEGGED_COINS = ['HotVoucher'];

// ==================== محاسبه‌ی ارزش واقعیِ تومانیِ یک ووچر بازخریدی (رفع باگ حیاتی) ====================
// ⚠️ باگ واقعی کشف‌شده: کاربر هات‌ووچری به ارزش ۲۵,۰۰۰ تومان خرید (هات‌ووچر زیر ۱ واحد هم قابل
// خریده)، همون کد رو فوری فروخت، و چون فروش همیشه بدون توجه به ارزش واقعیِ خودِ کد، آن را «۱
// واحد کامل» با قیمتِ فروشِ لحظه‌ای فرض می‌کرد، ۲۷۱,۴۶۷ تومان (قیمت کامل هر واحد) به‌جای ۲۵,۰۰۰
// تومان به کیف‌پولش واریز شد. یعنی هر کاربری می‌توانست با خرید مکرر حداقلیِ هات‌ووچر و فروش فوری
// همون کد، موجودی ربات را عملاً نامحدود خالی کند — این یک سوءاستفاده‌ی مالی واقعی و خودکار بود،
// نه فقط یک خطای تایپی ادمین.
// رفع اصلی: مبنای مبلغ قابل‌پرداخت، دیگه هرگز «قیمت واحد کامل» نیست؛ همیشه از فیلد receive
// واقعیِ uWallet (ارزش واقعیِ همون کد، به واحد بومیِ کوین) محاسبه می‌شود.
// ورودی‌ها: coin = coin_code محصول روی uWallet، receiveAmount = فیلد receive واقعی (ریال برای
// کوین‌های RIAL_PEGGED_COINS، یا «واحد آنلاین» مثل USD برای بقیه مثل UUSD)، referenceUnitPriceToman
// = قیمت واحد (تومان به ازای هر واحد) که لحظه‌ی ثبت سفارش فروش ذخیره شده بود — فقط برای کوین‌های
// غیرریالی لازم است، برای تبدیل «واحد آنلاین» به تومان.
// خروجی: مبلغ پایه‌ی واقعی به تومان، یا null اگر نشد به‌صورت قابل‌اتکا محاسبه شود — در این حالت
// caller مطلقاً نباید حدسی/خودکار واریز کند (باید برود سمت بررسی دستیِ فوری، نه این‌که سکوت کند).
function computeRealSellBaseAmountToman(coin, receiveAmount, referenceUnitPriceToman) {
  const receive = Number(receiveAmount);
  if (!receive || receive <= 0 || isNaN(receive)) return null;
  if (RIAL_PEGGED_COINS.includes(coin)) {
    // ⚠️ فاز سودِ هات‌ووچر (سمت فروش): receive همیشه «تعداد واحد خام» کد بازخریدی‌ست (۱ واحد
    // خام = ۱ ریال = ۰.۱ تومان، طبق پگ ثابت بالای فایل). قبلاً همیشه receive/10 برمی‌گشت —
    // یعنی دقیقاً همان پگ خام بدون هیچ سود. الان referenceUnitPriceToman همان قیمت زنده‌ی
    // hot_sell است (caller آن را از priceService، به همان واحدِ «تومان به ازای ۱ واحد خام»،
    // از قبل می‌خواند و پاس می‌دهد — دقیقاً مثل hot_buy سمت خرید). چون hot_sell همیشه کمی
    // کمتر از ۰.۱ ست می‌شود (مثلاً ۰.۰۹۷۵)، receive * hot_sell همیشه کمی کمتر از receive/10
    // تومان به کاربر می‌دهد — همان فاصله‌ی خرید/فروشِ صرافی، این‌بار سمت فروش.
    // فال‌بک امن: اگر قیمت زنده (هنوز) در دسترس نبود، دقیقاً مثل قبل peg خام بدون سود استفاده
    // می‌شود (هرگز حدسِ پرریسک‌تر از قبل، فقط محافظه‌کارانه‌تر).
    const sellRate = Number(referenceUnitPriceToman);
    if (!sellRate || sellRate <= 0 || isNaN(sellRate)) return receive / 10;
    return receive * sellRate;
  }
  const unitPrice = Number(referenceUnitPriceToman);
  if (!unitPrice || unitPrice <= 0 || isNaN(unitPrice)) return null;
  return receive * unitPrice;
}

// ==================== محاسبه کارمزد (منبع واحد، هم برای دستی هم API) ====================
function calculateCommission(commissionType, commissionValue, baseAmount) {
  const value = parseFloat(commissionValue) || 0;
  if (commissionType === 'percentage') {
    return Math.round(baseAmount * (value / 100));
  }
  if (commissionType === 'fixed') {
    return Math.round(value);
  }
  return 0;
}

// خرید: مبلغ نهایی‌ای که از کاربر کسر می‌شود = مبلغ + کارمزد (کارمزد سود ماست)
// تعداد واحد کوین از روی مبلغ تومانی و قیمت واحد آنلاین — گرد به پایین تا ۲ رقم اعشار.
// مثال: ۳۰۰,۰۰۰ تومان با قیمت واحد ۲۷۴,۵۱۹ → 1.09 واحد
function unitsFromAmount(amountToman, unitPrice) {
  const a = Number(amountToman), p = Number(unitPrice);
  if (!a || !p || p <= 0) return 0;
  return Math.floor((a / p) * 100) / 100;
}

function calculateBuyFinal(baseAmount, product) {
  const commission = calculateCommission(product.commission_type, product.commission_value, baseAmount);
  return { commission, finalAmount: baseAmount + commission };
}

// فروش: مبلغی که به کاربر پرداخت می‌شود = مبلغ پایه - کارمزد (کارمزد سود ماست)
// 🚨 رفع ریشه‌ای باگ «فروش در صف uWallet می‌ماند و کیف پول شارژ نمی‌شود» (خطای 22P02):
// ستون users.balance (و transaction_logs.amount) در دیتابیس INTEGER است، ولی مبلغ فروش
// هات‌ووچر = receive × نرخ، تقریباً همیشه اعشاری است (مثل 28037.3). UPDATE users SET balance =
// balance + $1 با عدد اعشاری شکست می‌خورد، کل تراکنش ROLLBACK می‌شود و سفارش برای همیشه
// pending_uwallet می‌ماند. تومان کمتر از یک واحد معنی ندارد، پس مبلغ پرداختی همیشه «گرد به
// پایین» به تومان صحیح می‌شود (حداکثر کمتر از ۱ تومان به نفع سیستم؛ هیچ‌وقت به ضرر سیستم نیست).
function calculateSellPayout(baseAmount, product) {
  const base = Number(baseAmount);
  const safeBase = Number.isFinite(base) && base > 0 ? base : 0;
  const commission = calculateCommission(product.commission_type, product.commission_value, safeBase);
  const payout = Math.max(0, Math.floor(safeBase - commission));
  return { commission, payout };
}

async function isAutoExecutionEnabled() {
  return (await getSetting('api_execution_mode', 'manual')) === 'auto';
}

// ==================== قیمت واحد محصول (دستی ← خودکار وقتی API وصل شد) ====================
// منطق: تا وقتی هیچ صرافی به این محصول وصل نیست یا حالت اجرا «دستی»ست،
// قیمتی که ادمین در پنل ثبت کرده (products.unit_price) همان چیزی‌ست که نمایش داده می‌شود.
// به محض این‌که ادمین صرافی را برای همین محصول (product_api_links) وصل/فعال کند
// و حالت اجرا را روی «خودکار» بگذارد، این تابع خودش سراغ صرافی می‌رود، آخرین
// قیمت را می‌گیرد و جایگزین قیمت دستی می‌کند — بدون این‌که لازم باشد کسی دست به کد بزند.
// اگر صرافی جواب ندهد/خطا بدهد، به‌صورت خودکار به قیمت دستی برمی‌گردد (fallback امن).
const PRICE_CACHE_TTL_MS = 60 * 1000; // برای جلوگیری از بمباران درخواست به صرافی سر هر پیام کاربر
const priceCache = new Map(); // key: `${productType}:${productKey}` -> { price, source, ts }

async function fetchProviderPrice(apiSource, productType, productKey) {
  // uWallet هیچ اندپوینت قیمت لحظه‌ای ندارد (طبق تصمیم قطعی پروژه) — همیشه برمی‌گردیم به قیمت دستی پنل.
  if (apiSource && apiSource.type === 'uwallet') {
    return { success: false, error: 'uWallet قیمت لحظه‌ای ندارد؛ قیمت از پنل (دستی) خوانده می‌شود.' };
  }
  if (!apiSource || !apiSource.base_url) {
    return { success: false, error: 'صرافی بدون base_url است.' };
  }
  const endpointMap = {
    voucher: '/api/v1/voucher',
    crypto: '/api/v1/crypto',
    star: '/api/v1/stars',
    gift: '/api/v1/gift',
    filter: '/api/v1/vpn',
    multi: '/api/v1/order'
  };
  const path = endpointMap[apiSource.type] || '/api/v1/order';
  const url = apiSource.base_url.replace(/\/+$/, '') + path;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': apiSource.api_key || '',
        'X-API-SECRET': apiSource.secret_key || ''
      },
      body: JSON.stringify({ action: 'price', product: productKey, type: productType }),
      signal: AbortSignal.timeout(10000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.success === false) {
      return { success: false, error: (data && data.message) || `پاسخ نامعتبر از صرافی ${apiSource.name} (HTTP ${res.status})` };
    }
    const price = Number(data.price ?? data.unit_price ?? data.rate);
    if (!price || price <= 0) {
      return { success: false, error: `صرافی ${apiSource.name} قیمت معتبری برنگرداند.` };
    }
    return { success: true, price };
  } catch (err) {
    return { success: false, error: 'خطا در دریافت قیمت از صرافی ' + apiSource.name + ': ' + err.message };
  }
}

// خروجی: { price, source: 'api'|'manual'|'none', apiSourceName? }
// product باید شامل key و unit_price (قیمت دستی فعلی از پنل) باشد.
// type: 'buy' یا 'sell' — کاملاً مستقل از هم، چون ممکنه یه محصول فقط سمت خرید یا فقط سمت فروش به API وصل باشه
async function getEffectiveUnitPrice(product, type = 'buy') {
  const manualPrice = Number(product.unit_price || 0);

  // ⚠️ رفع مشکل «قیمت آنلاین نمایش داده نمی‌شه»: price-service یک منبع قیمت کاملاً مستقله —
  // نه به حالت اجرای خودکار سفارش‌ها (api_execution_mode) ربطی داره، نه به زنجیره‌ی api_sources.
  // قبلاً این تابع فقط دنبال قیمت از زنجیره‌ی صرافی‌های وصل‌شده می‌گشت؛ چون uWallet اصلاً اندپوینت
  // قیمت نداره (fetchProviderPrice برای type==='uwallet' همیشه fail برمی‌گردونه)، همیشه قیمت
  // دستی نشون داده می‌شد. الان قبل از هر چیز price-service امتحان می‌شه (برای U/Premium/PS
  // ووچر که روی اون سرویس تعریف شدن)؛ برای هات ووچر (که اصلاً روی price-service نیست) این
  // مرحله هیچ‌کاری نمی‌کنه و مستقیم می‌ره سراغ چیزی که از قبل بود (زنجیره‌ی API یا قیمت دستی).
  try {
    const live = await priceService.getLivePrice(type, product.key);
    if (live.success) {
      return { price: live.price, source: 'price-service' };
    }
  } catch (e) {
    console.log(`❌ خطا در دریافت قیمت زنده از price-service برای ${type}:${product.key}:`, e.message);
  }

  if (!(await isAutoExecutionEnabled())) {
    return { price: manualPrice, source: 'manual' };
  }

  const chain = await getApiChainForProduct(type, product.key);
  if (chain.length === 0) {
    return { price: manualPrice, source: 'manual' };
  }

  const cacheKey = `${type}:${product.key}`;
  const cached = priceCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < PRICE_CACHE_TTL_MS) {
    return { price: cached.price, source: cached.source, apiSourceName: cached.apiSourceName };
  }

  const tableName = type === 'sell' ? 'sell_products' : 'products';
  for (const apiSource of chain) {
    const result = await fetchProviderPrice(apiSource, type, product.key);
    if (result.success) {
      priceCache.set(cacheKey, { price: result.price, source: 'api', apiSourceName: apiSource.name, ts: Date.now() });
      // برای دیده‌شدن در پنل ادمین که آخرین قیمت از کجا آمده (صرفاً اطلاع‌رسانی، تصمیم منطقی نیست)
      try { await pool.query(`UPDATE ${tableName} SET price_source = $1 WHERE key = $2`, ['api', product.key]); } catch (e) {}
      return { price: result.price, source: 'api', apiSourceName: apiSource.name };
    }
    console.log(`❌ دریافت قیمت از صرافی ${apiSource.name} برای ${type}:${product.key} شکست خورد: ${result.error}`);
  }

  // همه‌ی صرافی‌ها شکست خوردند → برگشت امن به قیمت دستی، بدون توقف کار ربات
  try { await pool.query(`UPDATE ${tableName} SET price_source = $1 WHERE key = $2`, ['manual', product.key]); } catch (e) {}
  return { price: manualPrice, source: 'manual' };
}

// ==================== فراخوانی عمومی صرافی ====================
// این تابع فقط زمانی واقعاً به بیرون درخواست می‌زند که apiSource.base_url ست شده باشد
// و حالت اجرا "خودکار" باشد. ساختار درخواست/پاسخ بر اساس apiSource.type انتخاب می‌شود.
// خروجی همیشه یکسان است: { success, providerTxId, apiCost, raw, error }
async function callProviderApi(apiSource, action, payload) {
  // ==================== شاخه‌ی اختصاصی uWallet (قرارداد واقعی، نه قرارداد عمومی زیر) ====================
  if (apiSource && apiSource.type === 'uwallet') {
    const coin = payload.coinCode;
    if (!coin) {
      return { success: false, error: 'برای این محصول coin_code (کد کوین uWallet) در پنل تنظیم نشده است.' };
    }

    if (action === 'buy') {
      // ⚠️ رفع باگ ۱۰۰۲۹ (Minimum amount is not valid): طبق تست واقعی خودِ کاربر با curl،
      // uWallet مقدار «amount» کوین HotVoucher رو به ریال می‌خواد، نه تومان (۱ تومان = ۱۰ ریال؛
      // این با فرمت کد ووچرهای IRR-prefixed هم هم‌خونیه). {"amount":"20000"} رد شد (10029)،
      // {"amount":"200000"} رد نشد (رسید به 10022 که یعنی فقط موجودی کمه، نه مقدار نامعتبر).
      // این تبدیل فقط برای HotVoucher لازمه — UUSD (یو ووچر) از قبل درست کار می‌کنه و دست‌نخورده می‌مونه.
      // ⚠️ RIAL_PEGGED_COINS الان بالای فایل (منبع حقیقت مشترک با سمت فروش) تعریف شده — اینجا دیگر تعریف محلی ندارد.
      let apiAmount;
      if (RIAL_PEGGED_COINS.includes(coin)) {
        // ⚠️ فاز سودِ هات‌ووچر (سمت خرید) — جایگزینِ فرمول قدیمیِ «amount*10» (که دقیقاً پگ خام
        // بدون هیچ سودی بود). منطق: مثل یو ووچر، ابتدا تعداد «واحد» را از روی قیمت زنده‌ی
        // hot_buy حساب می‌کنیم (unitsFromAmount، دقیقاً همان تابعی که برای UUSD استفاده می‌شود)،
        // سپس چون در پگ ثابت پروژه «۱ واحد خام هات‌ووچر = ۱ ریال» است، همان عدد مستقیماً به
        // uWallet فرستاده می‌شود — بدون ضرب دوباره در ۱۰.
        // 🚨 نکته‌ی حیاتی (رفع یک اشتباه واقعی که حین پیاده‌سازی پیدا شد، نه فرضی): اگر اینجا
        // «units * 10» بشود (یعنی دوباره در ۱۰ ضرب شود)، چون hot_buy خودش از قبل در مقیاس
        // «تومان به ازای ۱ واحد خام» ست می‌شود (مثلاً ۰.۱۰۷، یعنی کمی بالاتر از نرخ واقعیِ ۰.۱)،
        // نتیجه ۱۰ برابر بیشتر از ارزش واقعی پول کاربر ووچر صادر می‌کند (ضررِ فاجعه‌بار، دقیقاً
        // از جنس باگ ۲۷۱,۴۶۷ تومانی قبلی، نه سود). محاسبه‌ی عددی (برای ۲۵,۰۰۰ تومان با
        // hot_buy=0.107): بدون ضرب در ۱۰ → ارزش واقعی کد ≈ ۲۳,۳۶۴ تومان (~۶.۵٪ سود، درست)؛
        // با ضرب در ۱۰ → ارزش واقعی کد ≈ ۲۳۳,۶۴۴ تومان (~۹.۳۴ برابر بیشتر از پول کاربر، فاجعه).
        // پس عمداً اینجا هیچ «*10» نیست.
        const hotBuyPrice = Number(payload.unitPrice) || 0;
        if (!hotBuyPrice || hotBuyPrice <= 0) {
          return { success: false, error: 'قیمت زنده‌ی خرید (hot_buy) برای HotVoucher در دسترس نیست؛ محاسبه‌ی سود ممکن نیست.' };
        }
        const rawUnits = unitsFromAmount(payload.amount, hotBuyPrice);
        if (!rawUnits || rawUnits < 1) {
          return { success: false, error: `مقدار محاسبه‌شده برای uWallet معتبر نیست (قیمت واحد hot_buy: ${hotBuyPrice})` };
        }
        // رو به پایین گرد می‌کنیم: هم چون واحد خام کسری معنی ندارد (۱ واحد = ۱ ریال، کوچک‌ترین
        // واحد تقسیم‌ناپذیر)، هم طبق همان قاعده‌ی همیشگی پروژه که هرگز بیشتر از پول کاربر صادر نشود.
        apiAmount = Math.floor(rawUnits);
      } else if (payload.isOnlinePriced) {
        // ⚠️ یو ووچر/پریمیوم/پی‌اس قیمت آنلاین دارن: کاربر مبلغ «تومان» وارد می‌کند، ولی uWallet
        // مقدار «واحد کوین» (مثلاً USD برای UUSD) می‌خواهد. پس مقدار = مبلغ ÷ قیمت واحد آنلاین،
        // با گرد کردن رو به پایین به ۲ رقم اعشار (تا هیچ‌وقت بیشتر از پولی که کاربر داده ساخته نشه).
        const units = unitsFromAmount(payload.amount, payload.unitPrice);
        if (!units || units < 0.01) {
          return { success: false, error: `مقدار محاسبه‌شده برای uWallet معتبر نیست (قیمت واحد آنلاین: ${payload.unitPrice || 0})` };
        }
        apiAmount = units.toFixed(2);
      } else {
        apiAmount = payload.amount;
      }

      // خرید کاربر از ما = ما از uWallet یک ووچر با موجودی‌مان می‌سازیم و کدش را تحویل می‌دهیم
      const r = await uwallet.createVoucher(apiSource, { coin, amount: apiAmount });
      // ⚠️ errorCode رو هم برمی‌گردونیم (نه فقط پیام) تا caller (tryAutoFulfillBuy) بتونه دقیقاً
      // تشخیص بده خطا از نوع «موجودی کافی نیست» (کد ۱۰۰۲۲ طبق مستندات uWallet) بوده یا نه
      // ⚠️ رفع باگ «راست خام گم می‌شد»: قبلاً r.raw اینجا دور ریخته می‌شد و caller فقط پیام کلی
      // «ناقص بود» رو می‌دید، نه بدنه‌ی واقعی پاسخ uWallet — دقیقاً همون چیزی که تشخیص این باگ رو
      // سخت کرده بود. الان raw هم برمی‌گرده تا اگه یه روز دیگه چیزی غیرمنتظره برگشت، فوری تو لاگ دیده بشه.
      if (!r.success) {
        console.log(`❌ [uWallet/createVoucher] شکست — کوین: ${coin} — بدنه خام:`, JSON.stringify(r.raw));
        return { success: false, error: r.error, errorCode: r.errorCode, raw: r.raw };
      }
      return {
        success: true,
        providerTxId: r.transactionId,
        apiCost: payload.amount,
        deliveredCode: r.code,
        deliveredHash: null,
        raw: r.raw
      };
    }

    if (action === 'sell') {
      // فروش کاربر به ما = ما کد ووچر مشتری را روی uWallet فعال (use) می‌کنیم
      const voucherCode = (payload.meta && payload.meta.voucherCode) || '';
      const r = await uwallet.useVoucher(apiSource, { coin, code: voucherCode });
      // ⚠️ همون رفع باگ «راست خام گم می‌شد» بالا (شاخه‌ی خرید): اگه ووچر مشتری واقعاً روی uWallet
      // فعال/فروخته شده باشه ولی ما نتونیم parse کنیم، این لاگ تنها راه دیدن بدنه‌ی واقعیه.
      if (!r.success) {
        console.log(`❌ [uWallet/useVoucher] شکست — کوین: ${coin} — بدنه خام:`, JSON.stringify(r.raw));
        return { success: false, error: r.error, errorCode: r.errorCode, raw: r.raw };
      }

      // ⚠️ جداسازی دقیق کارمزد uWallet از کارمزد پنل: پاسخ همزمان POST /voucher/use فقط
      // receive برمی‌گردونه، نه fee یا amount (طبق مستندات رسمی uWallet). برای این‌که
      // api_cost واقعاً «کارمزدی که uWallet گرفته» باشه (نه صرفاً مبلغ خالص)، یک GET
      // /v1/transaction اضافه می‌زنیم تا fee دقیق رو بگیریم. این مبلغ فقط برای رهگیری/حسابداری
      // داخلی ماست؛ هیچ‌وقت روی مبلغ تومانی که به کاربر پرداخت می‌شه (calculateSellPayout، که
      // کاملاً بر مبنای قیمت دستی پنله) اثر نمی‌ذاره — دقیقاً طبق چیزی که خواسته شده بود.
      let providerFee;
      let realReceive = r.receive;
      if (r.transactionId) {
        try {
          const txInfo = await uwallet.getTransactionStatus(apiSource, r.transactionId);
          if (txInfo.success && txInfo.fee !== undefined) providerFee = txInfo.fee;
          // ⚠️ اگه sync response هنوز receive نداشت (مثلاً هنوز status='pending' بوده) ولی همین
          // GET اضافه الان داره، از همین استفاده کن — چون caller (tryAutoFulfillSell) برای
          // محاسبه‌ی مبلغ واقعی قابل‌پرداخت به کاربر به آن نیاز دارد.
          if (txInfo.success && txInfo.receive !== undefined && realReceive === undefined) {
            realReceive = txInfo.receive;
          }
        } catch (e) { /* اگه این تماس اضافه شکست بخوره، بی‌خطر به receive موجود برمی‌گردیم، چیزی متوقف نمی‌شه */ }
      }

      return {
        success: true,
        status: r.status, // 'confirm' | 'pending' | 'reject'
        providerTxId: r.transactionId,
        // ⚠️ receive = ارزش واقعیِ خودِ ووچر (مبنای مبلغ قابل‌پرداخت به کاربر — هرگز نباید با
        // فرض «۱ واحد کامل» جایگزین شود؛ همان باگِ کشف‌شده که بالای فایل توضیح داده شد).
        receive: realReceive !== undefined ? Number(realReceive) : undefined,
        // providerFee فقط برای حسابداری داخلی (کارمزدی که uWallet از ما گرفته) است — ربطی به
        // مبلغ پرداختی به کاربر ندارد، هرگز این دو را با هم قاطی نکن.
        providerFee,
        // apiCost همچنان برای نمایش/لاگ ادمین نگه داشته شده (سازگاری با کد قبلی)
        apiCost: providerFee !== undefined ? providerFee : (realReceive !== undefined ? realReceive : 0),
        raw: r.raw
      };
    }

    return { success: false, error: 'عملیات نامعتبر برای uWallet: ' + action };
  }

  if (!apiSource || !apiSource.base_url) {
    return { success: false, error: 'صرافی بدون base_url — قابل فراخوانی نیست.' };
  }

  const endpointMap = {
    voucher: '/api/v1/voucher',
    crypto: '/api/v1/crypto',
    star: '/api/v1/stars',
    gift: '/api/v1/gift',
    filter: '/api/v1/vpn',
    multi: '/api/v1/order'
  };
  const path = endpointMap[apiSource.type] || '/api/v1/order';
  const url = apiSource.base_url.replace(/\/+$/, '') + path;

  const body = {
    action,           // 'buy' | 'sell'
    product: payload.productKey,
    amount: payload.amount,
    reference: payload.trackingCode,
    meta: payload.meta || {}
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': apiSource.api_key || '',
        'X-API-SECRET': apiSource.secret_key || ''
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });

    const data = await res.json().catch(() => null);

    if (!res.ok || !data) {
      return { success: false, error: `پاسخ نامعتبر از صرافی ${apiSource.name} (HTTP ${res.status})` };
    }
    if (data.success === false) {
      return { success: false, error: data.message || `خطای اعلام‌شده توسط صرافی ${apiSource.name}` };
    }

    return {
      success: true,
      providerTxId: data.tx_id || data.transaction_id || null,
      apiCost: data.cost !== undefined ? Number(data.cost) : payload.amount,
      deliveredCode: data.code || data.voucher_code || null,
      deliveredHash: data.hash || data.voucher_hash || null,
      raw: data
    };
  } catch (err) {
    return { success: false, error: 'خطا در ارتباط با صرافی ' + apiSource.name + ': ' + err.message };
  }
}

// ==================== اجرای خودکار سفارش خرید ====================
// فراخوانی می‌شود بعد از ثبت سفارش در orders. اگر حالت دستی باشد یا اتصالی
// وجود نداشته باشد، کاری انجام نمی‌دهد و سفارش دقیقاً مثل قبل در انتظار تحویل دستی می‌ماند.
// ⚠️ نکته‌ی حیاتی (باگی که قبلاً وجود داشت و رفع شد): پارامتر amount باید «مبلغ پایه»
// باشد — یعنی همان چیزی که کاربر وارد کرده، بدون کارمزد. اگر اینجا finalAmount
// (مبلغ پایه + کارمزد) پاس داده شود، کارمزد/سود ما هم به صرافی داده می‌شود و
// عملاً سودی از این تراکنش نمی‌ماند. کارمزد فقط باید داخل خودمان (تفاوت بین چیزی
// که از کاربر گرفتیم و چیزی که به صرافی دادیم) باقی بماند، هرگز به payload صرافی اضافه نشود.
// ⚠️ رفع باگ حیاتی: این تابع الان «product» کامل را هم می‌گیرد (نه فقط productKey)،
// چون برای صرافی‌هایی مثل uWallet لازم است coin_code محصول (مثلاً UUSD/HotVoucher) را بدانیم —
// چیزی که فقط از روی productKey قابل استخراج نیست و باید از ردیف محصول خوانده شود.
async function tryAutoFulfillBuy({ orderId, telegramId, productKey, amount, trackingCode, product }, bot) {
  if (isManualOnlyProduct(productKey)) {
    console.log(`ℹ️ [خرید خودکار] محصول «${productKey}» طبق سیاست ووچینو فقط دستی تحویل می‌شود — سفارش ${trackingCode} دستی می‌ماند.`);
    return { executed: false, reason: 'manual_only_product' };
  }
  // 🔎 لاگ‌های واضح طبق درخواست: از همین خط مشخصه آیا اصلاً صرافی فراخوانی می‌شه یا نه، و چرا نه
  if (!(await isAutoExecutionEnabled())) {
    console.log(`ℹ️ [خرید خودکار] حالت اجرا روی «دستی»ست (تنظیمات پنل) — هیچ صرافی‌ای فراخوانی نمی‌شود. سفارش ${trackingCode} دستی می‌ماند.`);
    return { executed: false, reason: 'manual_mode' };
  }

  const chain = await getApiChainForProduct('buy', productKey);
  if (chain.length === 0) {
    console.log(`ℹ️ [خرید خودکار] هیچ صرافی‌ای به محصول «${productKey}» وصل نیست (product_api_links خالیه) — سفارش ${trackingCode} دستی می‌ماند.`);
    return { executed: false, reason: 'no_api_link' };
  }

  console.log(`🔄 [خرید خودکار] ${chain.length} صرافی برای «${productKey}» پیدا شد: ${chain.map(a => `${a.name}(${a.type})`).join(', ')} — سفارش ${trackingCode}`);

  // محصولات با قیمت آنلاین (یو/پریمیوم/پی‌اس ووچر): مقدار واحد کوین باید با قیمت واحد آنلاین
  // محاسبه شود، نه مبلغ تومانی خام. قیمت واحد همین لحظه خوانده می‌شود (price-service، با فال‌بک دستی).
  // ⚠️ هات ووچر عمداً در isOnlineBuyProduct نیست (priceService.js توضیح داده چرا — حداقل خرید
  // زیر ۱ واحد هم مجاز است)، ولی از فاز سودِ هات‌ووچر به بعد، او هم به یک قیمت زنده (hot_buy)
  // برای محاسبه‌ی سود نیاز دارد — پس همان fetch بالا، جدا و اضافه، برای کوین‌های RIAL_PEGGED_COINS
  // هم انجام می‌شود (منطق خودِ تبدیل amount→apiAmount داخل callProviderApi/RIAL_PEGGED_COINS است؛
  // اینجا فقط قیمتش را می‌خوانیم و در payload.unitPrice پاس می‌دهیم).
  const isOnlinePriced = isOnlineBuyProduct(productKey);
  const isRialPegged = !!(product && RIAL_PEGGED_COINS.includes(product.coin_code));
  let onlineUnitPrice = 0;
  if ((isOnlinePriced || isRialPegged) && product) {
    const { price } = await getEffectiveUnitPrice(product, 'buy');
    onlineUnitPrice = Number(price) || 0;
    if (onlineUnitPrice <= 0) {
      console.log(`⚠️ [خرید خودکار] قیمت واحد آنلاین/hot_buy برای «${productKey}» معتبر نیست — سفارش ${trackingCode} دستی می‌ماند.`);
      return { executed: false, reason: 'no_unit_price' };
    }
  }

  let uwalletLowBalance = false;
  let lastError = null;

  for (const apiSource of chain) {
    console.log(`🔄 [خرید خودکار] در حال فراخوانی ${apiSource.name} (نوع: ${apiSource.type}, coin_code: ${product && product.coin_code || '—'}) برای سفارش ${trackingCode}...`);
    const result = await callProviderApi(apiSource, 'buy', {
      productKey,
      amount,
      trackingCode,
      coinCode: product && product.coin_code,
      isOnlinePriced,
      unitPrice: onlineUnitPrice
    });
    if (result.success) {
      console.log(`✅ [خرید خودکار] ${apiSource.name} موفق شد — سفارش ${trackingCode}`);
      const updated = await setOrderFulfillment(orderId, {
        status: 'completed',
        apiSourceId: apiSource.id,
        apiCost: result.apiCost,
        providerTxId: result.providerTxId,
        deliveredCode: result.deliveredCode,
        deliveredHash: result.deliveredHash,
        fulfillmentMode: 'auto'
      });
      // updated === null یعنی این سفارش قبلاً completed شده بود (مثلاً فراخوانی تکراری) — دیگر پیام/لاگ تکراری نده
      if (!updated) return { executed: true, apiSource, result, duplicate: true };

      try {
        await logTransaction(telegramId, 'buy', 0, `خرید خودکار API (${trackingCode}) — صرافی: ${apiSource.name}`);
      } catch (e) {}
      if (bot) {
        // ==================== تحویل دو مرحله‌ای: اول کد پیگیریِ واقعیِ تامین‌کننده، بعد خودِ کد ====================
        // ⚠️ درخواست دقیق: مرحله‌ی اول بلافاصله «کد پیگیری صدور» (همون transactionId واقعیِ
        // uWallet — مستند رسمی صفحه‌ی ۲: «The ID of TRANSACTIONS») رو نشون بده تا کاربر در
        // صورت مشکل بتونه با خودِ تامین‌کننده پیگیری کنه؛ مرحله‌ی دوم (خودِ کد ووچر) با یه
        // تأخیرِ تصادفیِ ۱۰ تا ۲۰ ثانیه بعدش ارسال می‌شه (صرفاً برای حسِ طبیعی/قابل‌اعتمادِ
        // «در حال آماده‌سازی»، نه یک محدودیتِ واقعیِ فنی — خودِ ساخت ووچر همین الان و فوری
        // تموم شده و تو دیتابیس هم completed ثبت شده).
        const typeLabel = voucherTypeLabel(product);
        const amountFormatted = `${Number(amount).toLocaleString('en-US')} تومان`;
        const hashLine = result.deliveredHash
          ? `\n🔐 هش ووچر:\n<code>${escapeHtml(result.deliveredHash)}</code>`
          : '';
        const finalMessage =
          `🎫 سفارش شما با موفقیت تکمیل شد.\n\n` +
          `💵 مبلغ ووچر: ${amountFormatted}\n\n` +
          `➬ کد ${typeLabel} ووچر:\n<code>${escapeHtml(result.deliveredCode || '')}</code>` +
          hashLine +
          `\n\nبرای کپی کردن کد، روی آن ضربه بزنید.\n\n` +
          `از اعتماد شما به Vochino_Hub⁰¹ سپاسگزاریم..! 💙`;

        if (result.providerTxId) {
          try {
            await bot.telegram.sendMessage(
              telegramId,
              `⎗ کد پیگیری صدور ${typeLabel} ووچر\n\n` +
              `<code>${escapeHtml(String(result.providerTxId))}</code>\n\n` +
              `در صورت نیاز به بررسی وضعیت صدور، می‌توانید از این کد در پشتیبانی سایت مربوطه استفاده کنید\n\n` +
              `⏧ کد ووچر در حال آماده‌سازی است و معمولاً تا حدود ۲۰ ثانیه دیگر تحویل داده می‌شود.`,
              { parse_mode: 'HTML' }
            );
          } catch (e) {}

          // ⚠️ این setTimeout عمداً await نمی‌شه: اگه await بشه، کل تابع tryAutoFulfillBuy (و هندلر
          // خریدی که صداش می‌زنه) تا ۲۰ ثانیه برای همین یک سفارش بلاک می‌مونه و رسیدگی به سفارش‌ها/
          // پیام‌های بقیه‌ی کاربرها هم عقب می‌افته. ثبت سفارش، بونوس و سود رفرال (پایین‌تر) همین الان
          // و بدون تأخیر انجام می‌شن — فقط «نمایشِ» کد ووچر به همین کاربر عمداً دیر می‌شه.
          const delayMs = 10000 + Math.floor(Math.random() * 10001); // تصادفی بین ۱۰۰۰۰ تا ۲۰۰۰۰ میلی‌ثانیه
          setTimeout(() => {
            bot.telegram.sendMessage(telegramId, finalMessage, { parse_mode: 'HTML' }).catch(() => {});
          }, delayMs);
        } else {
          // صرافی‌ای که providerTxId برنمی‌گردونه (فعلاً فقط uWallet وصله و همیشه برمی‌گردونه) —
          // چیزی برای «کد پیگیری» جدا نیست، پس بدون تأخیرِ مصنوعی مستقیم همون پیام نهایی می‌ره.
          try {
            await bot.telegram.sendMessage(telegramId, finalMessage, { parse_mode: 'HTML' });
          } catch (e) {}
        }

        // ⚠️ همون رفع باگ «بونوس اولین خرید هیچ‌وقت صدا زده نمی‌شد» — برای مسیر خودکار (API) هم لازمه،
        // نه فقط تحویل دستی. checkAndGrantBonuses فقط از ctx.telegram.sendMessage استفاده می‌کنه،
        // پس همین { telegram: bot.telegram } جای ctx کاملاً کافیه.
        try { await checkAndGrantBonuses({ telegram: bot.telegram }, telegramId, 'purchase'); } catch (e) {}
        // ⚠️ رفع باگ: «طرح سود مادام‌العمر» (checkAndGrantReferralCommission) هیچ‌جای پروژه صدا زده
        // نمی‌شد — یعنی با وجود این‌که تو منوی کیف‌پول به کاربر «♾️ طرح سود مادام‌العمر / هر خریدِ
        // دعوت‌شده برای شما سهم ایجاد می‌کند» نشون داده می‌شد، عملاً هیچ سودی هیچ‌وقت واریز نمی‌شد.
        // amount همون مبلغ پایه‌ی خرید قبل از کارمزد خودمونه (از caller در buy.js همینه).
        try { await checkAndGrantReferralCommission({ telegram: bot.telegram }, telegramId, amount); } catch (e) {}
      }
      return { executed: true, apiSource, result };
    }

    lastError = result.error;
    console.log(`❌ [خرید خودکار] ${apiSource.name} شکست خورد برای سفارش ${trackingCode}: ${result.error}${result.errorCode ? ' (کد ' + result.errorCode + ')' : ''}`);

    // کد ۱۰۰۲۲ طبق مستندات رسمی uWallet یعنی دقیقاً «Low balance» — موجودی کیف‌پول ما نزد uWallet کافی نیست
    if (apiSource.type === 'uwallet' && result.errorCode === 10022) {
      uwalletLowBalance = true;
    }
  }

  console.log(`⚠️ [خرید خودکار] همه‌ی صرافی‌های متصل شکست خوردند — سفارش ${trackingCode} دستی می‌ماند. آخرین خطا: ${lastError}`);
  return { executed: false, reason: 'all_providers_failed', uwalletLowBalance, lastError };
}

// ==================== اجرای خودکار سفارش فروش ====================
async function tryAutoFulfillSell({ sellOrderId, telegramId, productKey, amount, product, trackingCode, voucherCode }, bot) {
  if (isManualOnlyProduct(productKey)) {
    console.log(`ℹ️ [فروش خودکار] محصول «${productKey}» طبق سیاست ووچینو فقط دستی بررسی می‌شود — سفارش ${trackingCode} دستی می‌ماند.`);
    return { executed: false, reason: 'manual_only_product' };
  }
  if (!(await isAutoExecutionEnabled())) {
    console.log(`ℹ️ [فروش خودکار] حالت اجرا روی «دستی»ست (تنظیمات پنل) — سفارش فروش ${trackingCode} دستی می‌ماند.`);
    return { executed: false, reason: 'manual_mode' };
  }

  const chain = await getApiChainForProduct('sell', productKey);
  if (chain.length === 0) {
    console.log(`ℹ️ [فروش خودکار] هیچ صرافی‌ای به محصول «${productKey}» وصل نیست — سفارش فروش ${trackingCode} دستی می‌ماند.`);
    return { executed: false, reason: 'no_api_link' };
  }

  console.log(`🔄 [فروش خودکار] ${chain.length} صرافی برای «${productKey}» پیدا شد: ${chain.map(a => `${a.name}(${a.type})`).join(', ')} — سفارش فروش ${trackingCode}`);

  // ⚠️ رفع باگ حیاتی: اینجا دیگه commission/payout را «از قبل» و فقط بر اساس amount (که فقط
  // قیمتِ-واحدِ-۱-واحد-کامل لحظه‌ی ثبت سفارش است، نه ارزش واقعی خودِ کد ووچر) محاسبه نمی‌کنیم.
  // برای شاخه‌ی uWallet، مبلغ واقعی بعد از این‌که uWallet خودش ارزش واقعی کد را (فیلد receive)
  // برگرداند محاسبه می‌شود (پایین‌تر). fallbackPayout/fallbackCommission فقط برای شاخه‌ی عمومیِ
  // صرافی‌های غیر uWallet نگه داشته شده (که فعلاً هیچ صرافی واقعی‌ای از این نوع وصل نیست).
  const { commission: fallbackCommission, payout: fallbackPayout } = calculateSellPayout(amount, product);

  let uwalletLowBalance = false;
  let lastError = null;

  for (const apiSource of chain) {
    console.log(`🔄 [فروش خودکار] در حال فراخوانی ${apiSource.name} (نوع: ${apiSource.type}, coin_code: ${product && product.coin_code || '—'}) برای سفارش فروش ${trackingCode}...`);
    const result = await callProviderApi(apiSource, 'sell', {
      productKey,
      amount,
      trackingCode,
      coinCode: product && product.coin_code,
      meta: { voucherCode }
    });

    if (!result.success) {
      console.log(`❌ [فروش خودکار] ${apiSource.name} شکست خورد برای فروش ${trackingCode}: ${result.error}${result.errorCode ? ' (کد ' + result.errorCode + ')' : ''}`);
      lastError = result.error;

      // ⚠️ رفع درخواست: کد ووچر نامعتبر/قبلاً استفاده‌شده (۱۰۰۰۹/۱۰۰۲۸/۱۰۰۴۹) مشکل از خودِ
      // کاربره، نه چیزی که با بررسی دستی ادمین حل بشه. این‌جا فوری و قطعی رد می‌کنیم، یک پیام
      // واضح به خودِ کاربر می‌دیم، و دیگه نه ادمین رو با یه سفارش «نیاز به بررسی» مزاحم می‌کنیم
      // نه صرافی بعدی تو زنجیره رو امتحان می‌کنیم (چون کد قطعاً غلطه، صرافی دیگه فرقی نمی‌کنه).
      if (apiSource.type === 'uwallet' && isInvalidVoucherCodeError(result.errorCode)) {
        const fin = await finalizeSellOrderUwallet(sellOrderId, { outcome: 'rejected', payout: 0, commission: 0, apiCost: 0 });
        if (!fin.applied) return { executed: true, apiSource, result, duplicate: true };
        if (bot) {
          try {
            await bot.telegram.sendMessage(telegramId,
              `❌ کد ووچر نامعتبر است یا قبلاً استفاده شده است.\n` +
              `📝 دلیل دقیق: ${uwallet.ERROR_CODES_FA[result.errorCode] || 'کد نامعتبر'}\n` +
              `🆔 ${trackingCode}\n\n` +
              `لطفاً از صحت کد ووچر مطمئن شوید و در صورت نیاز با پشتیبانی تماس بگیرید.`
            );
          } catch (e) {}
        }
        return { executed: true, apiSource, result, invalidCode: true, outcome: 'rejected' };
      }

      // کد ۱۰۰۲۲ («Low balance») طبق مستندات رسمی uWallet — یعنی موجودی کیف‌پول ما نزد uWallet
      // کافی نیست؛ مشکل از ماست نه از کاربر، پس باید مثل خرید به ادمین اطلاع واضح داده بشه.
      if (apiSource.type === 'uwallet' && Number(result.errorCode) === 10022) {
        uwalletLowBalance = true;
      }
      continue;
    }
    console.log(`✅ [فروش خودکار] ${apiSource.name} پاسخ داد — وضعیت: ${result.status || 'نامشخص'} — سفارش فروش ${trackingCode}`);

    // ==================== شاخه‌ی uWallet: ممکن است confirm / pending / reject باشد ====================
    if (apiSource.type === 'uwallet') {
      if (result.status === 'pending') {
        // هنوز نهایی نشده — نه رد قطعی و نه تأیید فوری. فقط شناسه‌ی تراکنش را ذخیره می‌کنیم
        // تا exchangePolling.js (هر ۳۰ ثانیه) و وبهوک /webhook/uwallet بعداً آن را نهایی کنند.
        // ⚠️ موجودی کاربر اینجا اصلاً شارژ نمی‌شود — فقط وقتی نتیجه‌ی قطعی برسد.
        await setSellOrderPendingUwallet(sellOrderId, { providerTxId: result.providerTxId, apiSourceId: apiSource.id });
        // ⚠️ require داخل تابع (نه بالای فایل) عمداً است: exchangePolling.js خودش این فایل را
        // require می‌کند (برای calculateSellPayout)، پس require در بالای فایل یک چرخه‌ی وابستگی
        // می‌ساخت. بیدارکردن پولر یعنی به‌جای صبر تا ۱۰ دقیقه‌ی بعدیِ حالت بی‌کار، چند ثانیه‌ی
        // دیگر دوباره چک کند — تجربه‌ی کاربر واقعی اصلاً کند نمی‌شود.
        try { require('./exchangePolling').wake(); } catch (e) {}
        if (bot) {
          try {
            await bot.telegram.sendMessage(telegramId,
              `⏳ فروش شما در صف بررسی uWallet قرار گرفت و به‌زودی نهایی می‌شود.\n🆔 ${trackingCode}`
            );
          } catch (e) {}
        }
        return { executed: true, apiSource, result, pending: true };
      }

      // confirm یا reject — نهایی‌سازی اتمیک (جلوگیری از شارژ دوباره اگر وبهوک هم‌زمان برسد)
      const outcome = result.status === 'confirm' ? 'approved' : 'rejected';

      let payout = 0, commission = 0;
      if (outcome === 'approved') {
        // ⚠️ هسته‌ی رفع باگ: مبلغ پایه از ارزش واقعیِ خودِ کد (result.receive) محاسبه می‌شود،
        // نه از «۱ واحد کامل». اگه uWallet مبلغ واقعی رو برنگردونه (receive نامعتبر/خالی)، به‌جای
        // حدس‌زدن (که دقیقاً همون سوءاستفاده‌ی مالی کشف‌شده رو دوباره می‌سازه)، سفارش فوری برای
        // بررسی دستیِ فوری علامت می‌زنیم — چون کد ووچر روی uWallet از قبل واقعاً مصرف شده و
        // برگشت‌ناپذیره، نباید بدون واریزِ درست رها بشه.
        const coin = product && product.coin_code;
        const realBaseAmount = computeRealSellBaseAmountToman(coin, result.receive, amount);
        if (realBaseAmount === null) {
          console.log(`🚨 [فروش خودکار] uWallet تأیید کرد ولی ارزش واقعی ووچر نامشخص ماند (کوین: ${coin}, receive خام: ${result.receive}) — سفارش ${trackingCode} برای بررسی فوری دستی علامت می‌شود (بدون واریز حدسی).`);
          const reverted = await revertSellOrderToManualReview(sellOrderId);
          if (reverted && bot) {
            try {
              await bot.telegram.sendMessage(telegramId, `⏳ فروش شما توسط uWallet تأیید شد و برای نهایی‌سازی مبلغ در حال بررسی توسط پشتیبانی است.\n🆔 ${trackingCode}`);
            } catch (e) {}
            for (const adminId of ADMIN_IDS) {
              try {
                await bot.telegram.sendMessage(adminId,
                  `🚨 توجه فوری — سفارش فروش ${trackingCode}:\n` +
                  `کد ووچر روی uWallet با موفقیت مصرف/تأیید شد، ولی مبلغ واقعی آن (receive) دریافت نشد.\n` +
                  `❗️ به‌هیچ‌وجه «رد» نزنید — کد قبلاً واقعاً مصرف شده است.\n` +
                  `✅ مبلغ واقعی را از پنل uWallet چک کنید و از لیست «فروش‌های در انتظار» با دکمه‌ی تایید وارد و واریز کنید.`
                );
              } catch (e) {}
            }
          }
          return { executed: false, reason: 'no_real_receive_amount', needsManualAmount: true, trackingCode };
        }
        ({ commission, payout } = calculateSellPayout(realBaseAmount, product));
      }

      const fin = await finalizeSellOrderUwallet(sellOrderId, {
        outcome,
        payout,
        commission,
        apiCost: result.apiCost
      });
      if (!fin.applied) return { executed: true, apiSource, result, duplicate: true };

      try {
        await logTransaction(
          telegramId,
          outcome === 'approved' ? 'sell' : 'refund',
          outcome === 'approved' ? payout : 0,
          `فروش ${outcome === 'approved' ? 'تأیید' : 'رد'} شده توسط uWallet (${trackingCode})`
        );
      } catch (e) {}

      if (bot) {
        try {
          const msg = outcome === 'approved'
            ? `✅ فروش شما به‌صورت خودکار تأیید شد.\n💰 ${payout.toLocaleString('en-US')} تومان به کیف پول اضافه شد.\n🆔 ${trackingCode}`
            : `❌ فروش شما رد شد (کد نامعتبر یا قبلاً استفاده‌شده).\n🆔 ${trackingCode}`;
          await bot.telegram.sendMessage(telegramId, msg);
        } catch (e) {}
      }
      return { executed: true, apiSource, result, payout: outcome === 'approved' ? payout : 0, commission, outcome };
    }

    // ==================== شاخه‌ی عمومی (صرافی‌های غیر uWallet) ====================
    // ⚠️ همون گارد idempotency که شاخه‌ی uWallet بالاتر داره (fin.applied): اگه این سفارش از قبل
    // پردازش شده بود (نتیجه‌ی null)، دیگه کیف‌پول کاربر دوباره شارژ نمی‌شه.
    // ⚠️ این شاخه فعلاً برای هیچ صرافی واقعی‌ای استفاده نمی‌شه (فقط uWallet وصله)، برای همین
    // همچنان از fallbackPayout/fallbackCommission (فرض «۱ واحد کامل») استفاده می‌کنه. اگر یک
    // روز صرافی غیر uWallet واقعی وصل شد که معادل receive واقعی برمی‌گردونه، باید دقیقاً همون
    // رفع باگِ بالا (محاسبه‌ی مبلغ واقعی به‌جای amount خام) اینجا هم پیاده بشه.
    const fulfilled = await setSellOrderFulfillment(sellOrderId, {
      status: 'approved',
      amount: fallbackPayout,
      commission: fallbackCommission,
      apiSourceId: apiSource.id,
      apiCost: result.apiCost,
      fulfillmentMode: 'auto'
    });
    if (!fulfilled) return { executed: true, apiSource, result, duplicate: true };
    await pool.query('UPDATE users SET balance = balance + $1 WHERE telegram_id = $2', [fallbackPayout, String(telegramId)]);
    try {
      await logTransaction(telegramId, 'sell', fallbackPayout, `فروش خودکار API (${trackingCode}) — صرافی: ${apiSource.name} — کارمزد: ${fallbackCommission}`);
    } catch (e) {}
    if (bot) {
      try {
        await bot.telegram.sendMessage(telegramId,
          `✅ فروش شما به‌صورت خودکار تأیید شد.\n💰 ${fallbackPayout.toLocaleString('en-US')} تومان به کیف پول اضافه شد.\n🆔 ${trackingCode}`
        );
      } catch (e) {}
    }
    return { executed: true, apiSource, result, payout: fallbackPayout, commission: fallbackCommission };
  }

  console.log(`⚠️ [فروش خودکار] همه‌ی صرافی‌های متصل شکست خوردند — سفارش فروش ${trackingCode} دستی می‌ماند. آخرین خطا: ${lastError}`);
  return { executed: false, reason: 'all_providers_failed', uwalletLowBalance, lastError };
}

module.exports = {
  calculateCommission,
  calculateBuyFinal,
  calculateSellPayout,
  unitsFromAmount,
  isAutoExecutionEnabled,
  callProviderApi,
  fetchProviderPrice,
  getEffectiveUnitPrice,
  tryAutoFulfillBuy,
  tryAutoFulfillSell,
  // ⚠️ export شده تا exchangePolling.js و وبهوک uWallet (index.js) هم دقیقاً از همین یک منبع
  // حقیقت برای تبدیل receive واقعی به تومان استفاده کنند — نه نسخه‌ی تکراری/ناهم‌خوان.
  computeRealSellBaseAmountToman
};
