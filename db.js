// db.js
const { Pool } = require('pg');
const { DEFAULT_USD_RATE } = require('./constants');
const { isOnlineBuyProduct } = require('./priceService');
const { RULES_TEXT } = require('./defaultRules');

// نمونه‌ی واقعی کد Hot Voucher: IRR + ۶۴ کاراکتر hex (نه HOT-XXXX-XXXX)
const HOT_VOUCHER_SAMPLE = 'IRR338C0720C6A4447B7644F7B6F219A22DCAAFE1476A2BE1ADD4F16F565E149222';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// ==================== فرمولِ واحدِ «موجودیِ واقعاً قابل‌خرج/برداشت» ====================
// سه قفل مستقل روی یک موجودی جمع می‌شوند و هرجا پول این کاربر مصرف می‌شود (خرید در buy.js، ثبت
// درخواست برداشت در createWithdrawRequest) باید دقیقاً همین عبارت در شرط UPDATE اتمیک بیاید —
// تا هیچ مسیری نتواند یک مبلغ مشترک را دوبار مصرف کند:
//   ۱) locked_withdraw_amount — رزروِ برداشتِ در انتظار تأیید ادمین
//   ۲) user_debts فعال — خسارت/بدهیِ ثبت‌شده توسط ادمین (حداکثر به اندازه‌ی موجودیِ باقی‌مانده)
//   ۳) balance_locked — قفل کامل دستیِ ادمین؛ اگر true باشد، صفر است صرف‌نظر از بقیه‌ی محاسبه
// همین عبارت در getUserFinancialSummary هم برای نمایش استفاده می‌شود تا آنچه enforce می‌شود و
// آنچه به کاربر/ادمین نمایش داده می‌شود همیشه دقیقاً یکی باشند (هیچ‌وقت از هم عقب نیفتند).
const AVAILABLE_BALANCE_EXPR = `
  CASE WHEN users.balance_locked THEN 0 ELSE
    GREATEST(0, users.balance - users.locked_withdraw_amount - LEAST(
      GREATEST(users.balance - users.locked_withdraw_amount, 0),
      COALESCE((SELECT SUM(amount) FROM user_debts WHERE user_debts.telegram_id = users.telegram_id AND user_debts.status = 'active'), 0)
    ))
  END`;

// ==================== کاربران ====================
async function getUser(telegramId) {
  const res = await pool.query('SELECT * FROM users WHERE telegram_id = $1', [String(telegramId)]);
  return res.rows[0] || null;
}

async function getUserById(telegramId) {
  const res = await pool.query('SELECT * FROM users WHERE telegram_id = $1', [String(telegramId)]);
  return res.rows[0] || null;
}

async function createUser(telegramId, phone, fullName, cardNumber, language = 'fa', referrerId = null) {
  const res = await pool.query(
    'INSERT INTO users (telegram_id, phone, full_name, card_number, language, referrer_id, registered_at) VALUES ($1, $2, $3, $4, $5, $6, NOW()) ON CONFLICT (telegram_id) DO NOTHING RETURNING *',
    [String(telegramId), phone, fullName, cardNumber, language, referrerId]
  );
  if (res.rows[0]) return res.rows[0];
  return getUserById(telegramId);
}

async function updateUser(telegramId, data) {
  const fields = Object.keys(data).map((key, i) => `${key} = $${i + 2}`);
  const values = Object.values(data);
  const res = await pool.query(
    `UPDATE users SET ${fields.join(', ')} WHERE telegram_id = $1 RETURNING *`,
    [String(telegramId), ...values]
  );
  return res.rows[0] || null;
}

async function getAllUsers(includeUnregistered = true) {
  let query = 'SELECT telegram_id, full_name, phone, balance, bonus_balance, registered_at, verification_status FROM users';
  if (!includeUnregistered) query += " WHERE full_name IS NOT NULL AND phone IS NOT NULL AND card_number IS NOT NULL";
  const res = await pool.query(query);
  return res.rows;
}

// لیستِ واقعی و زنده‌ی کاربرانی که ربات را بلاک کرده‌اند (فاز ۳، بخش ۵) — برای دکمه‌ی «مشاهده
// کاربران مسدودکننده» در پنل ادمین؛ مستقل از نتیجه‌ی یک اجرای مشخصِ ارسال همگانی.
async function getBlockedBotUsers() {
  const res = await pool.query('SELECT telegram_id, full_name FROM users WHERE bot_blocked = TRUE ORDER BY telegram_id');
  return res.rows;
}

async function getReferrals(telegramId) {
  const res = await pool.query('SELECT COUNT(*)::int AS count FROM users WHERE referrer_id = $1', [String(telegramId)]);
  return Number(res.rows[0].count);
}

async function getUserStats() {
  const total = await pool.query('SELECT COUNT(*)::int AS count FROM users');
  const registered = await pool.query("SELECT COUNT(*)::int AS count FROM users WHERE full_name IS NOT NULL AND phone IS NOT NULL AND card_number IS NOT NULL");
  const balance = await pool.query('SELECT COALESCE(SUM(balance), 0) AS total FROM users');
  return {
    totalUsers: Number(total.rows[0].count),
    registeredUsers: Number(registered.rows[0].count),
    totalBalance: Number(balance.rows[0].total)
  };
}

// ==================== کارت‌ها ====================
async function getUserCards(telegramId) {
  const user = await getUser(telegramId);
  const list = [];
  if (user && user.card_number) list.push({ card_number: user.card_number });
  const extraRes = await pool.query('SELECT * FROM cards WHERE telegram_id = $1', [String(telegramId)]);
  extraRes.rows.forEach(c => list.push({ card_number: c.card_number }));
  return list;
}

// ==================== کانال‌ها ====================
async function getRequiredChannels() {
  const res = await pool.query('SELECT * FROM required_channels WHERE active = 1');
  return res.rows;
}

async function addChannel(chatId, inviteLink, title) {
  const res = await pool.query(
    'INSERT INTO required_channels (chat_id, invite_link, title, active, force_join_enabled) VALUES ($1, $2, $3, 1, 1) RETURNING *',
    [chatId, inviteLink, title]
  );
  return res.rows[0];
}

async function updateChannel(chatId, data) {
  const fields = Object.keys(data).map((key, i) => `${key} = $${i + 2}`);
  const values = Object.values(data);
  const res = await pool.query(
    `UPDATE required_channels SET ${fields.join(', ')} WHERE chat_id = $1 RETURNING *`,
    [chatId, ...values]
  );
  return res.rows[0] || null;
}

async function deleteChannel(chatId) {
  await pool.query('DELETE FROM required_channels WHERE chat_id = $1', [chatId]);
}

async function checkMembership(ctx) {
  const forceJoinEnabled = await getSetting('force_join_enabled', 'true');
  if (forceJoinEnabled !== 'true') return true;
  const channels = await getRequiredChannels();
  if (channels.length === 0) return true;

  for (const channel of channels) {
    try {
      const member = await ctx.telegram.getChatMember(channel.chat_id, ctx.from.id);
      if (member.status === 'left' || member.status === 'kicked') {
        return false;
      }
    } catch (e) {
      console.log('⚠️ خطا در بررسی عضویت، به‌عنوان عضو تأیید شد: ' + e.message);
      return true;
    }
  }
  return true;
}

// ==================== تنظیمات (با کشِ سبک — فاز ۵، بهینه‌سازی مصرف) ====================
// ⚠️ اندازه‌گیری واقعی قبل از این تغییر: getSetting در بیش از ۱۱۰ نقطه‌ی مختلفِ کد (خرید، فروش،
// برداشت، ثبت‌نام، سقف‌های روزانه و ...) صدا زده می‌شود — و قبلاً برای هر صدا، بدون استثنا، یک
// رفت‌وبرگشتِ کامل به دیتابیس می‌زد، حتی برای جدول settings که عملاً فقط وقتی ادمین از پنل چیزی
// را عوض کند تغییر می‌کند. این دقیقاً همون الگوی کشِ ۵ دقیقه‌ایِ ai_providers (در
// providers/index.js) است که از قبل در همین پروژه جواب داده: یک کش سبکِ درون‌حافظه‌ای، با
// invalidate فوری روی نوشتن، نه یک سرویس جدید. تنظیماتِ مالی/موجودی/احراز هویت هرگز از این
// جدول خوانده نمی‌شوند (آن‌ها همیشه مستقیم و زنده از users/wallet_requests/user_debts خوانده
// می‌شوند — ببینید AVAILABLE_BALANCE_EXPR)، پس این کش هیچ‌وقت مرجعِ صحتِ موجودی نیست و فقط روی
// مقادیرِ تنظیماتیِ کم‌تغییر (کارمزد، سقف، فعال/غیرفعال بودن قابلیت‌ها) اثر دارد.
const SETTINGS_CACHE_TTL_MS = 60 * 1000;
const settingsCache = new Map(); // key -> { raw, loadedAt } — raw می‌تواند null باشد (یعنی ثبت نشده)

async function getSetting(key, defaultValue = null) {
  const cached = settingsCache.get(key);
  if (cached && Date.now() - cached.loadedAt < SETTINGS_CACHE_TTL_MS) {
    return cached.raw !== null ? cached.raw : defaultValue;
  }
  const res = await pool.query('SELECT value FROM settings WHERE key = $1', [key]);
  const raw = res.rows[0] ? res.rows[0].value : null;
  settingsCache.set(key, { raw, loadedAt: Date.now() });
  return raw !== null ? raw : defaultValue;
}

async function setSetting(key, value) {
  await pool.query(
    'INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [key, value]
  );
  // فوراً باطل می‌شود — تغییرِ ادمین باید بدون حتی یک ثانیه تأخیر اعمال شود، نه منتظرِ TTL بماند
  settingsCache.delete(key);
}

async function getUsdRate() {
  return Number(await getSetting('usd_rate', DEFAULT_USD_RATE));
}

// ==================== محصولات خرید ====================
async function getProducts(activeOnly = true) {
  let query = 'SELECT * FROM products WHERE hidden = 0';
  if (activeOnly) query += ' AND active = 1';
  query += ' ORDER BY id ASC';
  const res = await pool.query(query);
  return res.rows;
}

async function getProductByKey(key) {
  const res = await pool.query('SELECT * FROM products WHERE key = $1', [key]);
  return res.rows[0] || null;
}

async function addProduct(data) {
  const { key, name, min_amount, max_amount, price_type, commission_type, commission_value, manual_delivery, api_source_id } = data;
  const res = await pool.query(
    'INSERT INTO products (key, name, min_amount, max_amount, price_type, commission_type, commission_value, manual_delivery, api_source_id, active, hidden, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 0, NOW()) RETURNING *',
    [key, name, min_amount, max_amount || 0, price_type, commission_type || 'none', commission_value || 0, manual_delivery !== undefined ? manual_delivery : 1, api_source_id || null]
  );
  return res.rows[0];
}

async function updateProduct(key, data) {
  const fields = Object.keys(data).map((f, i) => `${f} = $${i + 2}`);
  const values = Object.values(data);
  const res = await pool.query(
    `UPDATE products SET ${fields.join(', ')} WHERE key = $1 RETURNING *`,
    [key, ...values]
  );
  return res.rows[0] || null;
}

async function deleteProduct(key) {
  await pool.query('UPDATE products SET active = 0 WHERE key = $1', [key]);
}

// حذف کامل و واقعی محصول خرید (نه فقط غیرفعال‌سازی) — orders.product_type هیچ FK واقعی‌ای به
// products.key نداره (فقط TEXT سادست)، پس این حذف چیزی رو تو دیتابیس قفل نمی‌کنه؛ فقط برای
// اینکه ادمین قبل از حذف بدونه سابقه‌ی سفارش هست یا نه، یه شمارشگر جدا داریم (countOrdersForProduct).
async function hardDeleteProduct(key) {
  const res = await pool.query('DELETE FROM products WHERE key = $1 RETURNING *', [key]);
  return res.rows[0] || null;
}

async function countOrdersForProduct(key) {
  const res = await pool.query('SELECT COUNT(*)::int AS c FROM orders WHERE product_type = $1', [key]);
  return res.rows[0].c;
}

// ==================== محصولات فروش ====================
async function getSellProducts(activeOnly = true) {
  let query = 'SELECT * FROM sell_products';
  if (activeOnly) query += ' WHERE active = 1';
  query += ' ORDER BY id ASC';
  const res = await pool.query(query);
  return res.rows;
}

async function getSellProductByKey(key) {
  const res = await pool.query('SELECT * FROM sell_products WHERE key = $1', [key]);
  return res.rows[0] || null;
}

async function addSellProduct(data) {
  const { key, name, unit_price, sample_code, commission_type, commission_value, api_source_id } = data;
  const res = await pool.query(
    'INSERT INTO sell_products (key, name, unit_price, sample_code, commission_type, commission_value, api_source_id, active, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, NOW()) RETURNING *',
    [key, name, unit_price, sample_code, commission_type || 'none', commission_value || 0, api_source_id || null]
  );
  return res.rows[0];
}

async function updateSellProduct(key, data) {
  const fields = Object.keys(data).map((f, i) => `${f} = $${i + 2}`);
  const values = Object.values(data);
  const res = await pool.query(
    `UPDATE sell_products SET ${fields.join(', ')} WHERE key = $1 RETURNING *`,
    [key, ...values]
  );
  return res.rows[0] || null;
}

async function deleteSellProduct(key) {
  await pool.query('UPDATE sell_products SET active = 0 WHERE key = $1', [key]);
}

async function hardDeleteSellProduct(key) {
  const res = await pool.query('DELETE FROM sell_products WHERE key = $1 RETURNING *', [key]);
  return res.rows[0] || null;
}

async function countSellOrdersForProduct(key) {
  const res = await pool.query('SELECT COUNT(*)::int AS c FROM sell_orders WHERE product_type = $1', [key]);
  return res.rows[0].c;
}

// ==================== کوپن‌ها ====================
async function getCoupon(code) {
  const res = await pool.query('SELECT * FROM coupons WHERE code = $1 AND active = 1 AND (expires_at IS NULL OR expires_at > NOW())', [code]);
  return res.rows[0] || null;
}

async function useCoupon(code) {
  const coupon = await getCoupon(code);
  if (!coupon) return null;
  if (coupon.used_count >= coupon.usage_limit) return null;
  await pool.query('UPDATE coupons SET used_count = used_count + 1 WHERE id = $1', [coupon.id]);
  return coupon;
}

async function addCoupon(data) {
  const { code, type, amount, usage_limit, expires_at } = data;
  const res = await pool.query(
    'INSERT INTO coupons (code, type, amount, usage_limit, expires_at, active, created_at) VALUES ($1, $2, $3, $4, $5, 1, NOW()) RETURNING *',
    [code, type, amount, usage_limit || 1, expires_at || null]
  );
  return res.rows[0];
}

async function deleteCoupon(code) {
  await pool.query('UPDATE coupons SET active = 0 WHERE code = $1', [code]);
}

// ==================== تیکت‌ها ====================
async function getTickets(telegramId = null) {
  let query = 'SELECT * FROM tickets';
  const params = [];
  if (telegramId) { query += ' WHERE telegram_id = $1'; params.push(String(telegramId)); }
  query += ' ORDER BY created_at DESC';
  const res = await pool.query(query, params);
  return res.rows;
}

async function addTicket(telegramId, subject, message) {
  const res = await pool.query(
    'INSERT INTO tickets (telegram_id, subject, message, status, created_at, updated_at) VALUES ($1, $2, $3, $4, NOW(), NOW()) RETURNING *',
    [String(telegramId), subject, message, 'open']
  );
  return res.rows[0];
}

async function updateTicket(id, data) {
  const fields = Object.keys(data).map((f, i) => `${f} = $${i + 2}`);
  const values = Object.values(data);
  const res = await pool.query(
    `UPDATE tickets SET ${fields.join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [id, ...values]
  );
  return res.rows[0] || null;
}

// ==================== لاگ تراکنش‌ها ====================
async function logTransaction(telegramId, type, amount, description = '') {
  const user = await getUser(telegramId);
  const balanceBefore = user ? Number(user.balance) : 0;
  await pool.query(
    'INSERT INTO transaction_logs (telegram_id, type, amount, balance_before, balance_after, description, created_at) VALUES ($1, $2, $3, $4, $5, $6, NOW())',
    [String(telegramId), type, amount, balanceBefore, balanceBefore + amount, description]
  );
}

async function getTransactionLogs(telegramId, limit = 10) {
  const res = await pool.query(
    'SELECT * FROM transaction_logs WHERE telegram_id = $1 ORDER BY created_at DESC LIMIT $2',
    [String(telegramId), limit]
  );
  return res.rows;
}

// ==================== API / صرافی‌ها ====================
async function getApiSources() {
  const res = await pool.query('SELECT * FROM api_sources WHERE is_active = 1 ORDER BY priority ASC');
  return res.rows;
}

async function getAllApiSources(includeInactive = false) {
  let query = 'SELECT * FROM api_sources';
  if (!includeInactive) query += ' WHERE is_active = 1';
  query += ' ORDER BY priority ASC';
  const res = await pool.query(query);
  return res.rows;
}

async function getApiSourceById(id) {
  const res = await pool.query('SELECT * FROM api_sources WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function addApiSource(data) {
  const { name, type, base_url, api_key, secret_key, supports_products, is_multi, priority, ip_slot } = data;
  // ⚠️ رفع باگ «invalid input syntax for type integer: "false"»:
  // ستون is_multi در دیتابیس INTEGER است، ولی قبلاً اینجا `is_multi || false` یک boolean واقعی
  // (false) می‌ساخت که pg آن را به‌صورت متن "false" می‌فرستاد و Postgres نمی‌توانست آن را به
  // integer تبدیل کند. چون ویزارد افزودن صرافی در admin.js اصلاً فیلدی برای is_multi نمی‌پرسد،
  // این مقدار همیشه undefined بود و همین باگ همیشه رخ می‌داد. حالا همیشه عدد صحیح ۰/۱ فرستاده می‌شود.
  const res = await pool.query(
    'INSERT INTO api_sources (name, type, base_url, api_key, secret_key, supports_products, is_multi, priority, ip_slot, is_active, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, NOW()) RETURNING *',
    [name, type, base_url, api_key, secret_key, supports_products || null, is_multi ? 1 : 0, parseInt(priority, 10) || 1, ip_slot || 'default']
  );
  return res.rows[0];
}

async function updateApiSource(id, data) {
  // گارد دفاعی: اگر در آینده جایی مقدار boolean واقعی (true/false) برای یک ستون INTEGER مثل
  // is_active/is_multi پاس داده شود، همینجا به ۰/۱ تبدیلش می‌کنیم تا دوباره همان باگ رخ ندهد.
  const normalized = {};
  for (const [key, value] of Object.entries(data)) {
    normalized[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
  }
  const fields = Object.keys(normalized).map((f, i) => `${f} = $${i + 2}`);
  const values = Object.values(normalized);
  const res = await pool.query(
    `UPDATE api_sources SET ${fields.join(', ')} WHERE id = $1 RETURNING *`,
    [id, ...values]
  );
  return res.rows[0] || null;
}

async function deleteApiSource(id) {
  await pool.query('UPDATE api_sources SET is_active = 0 WHERE id = $1', [id]);
}

// حذف واقعی و کامل صرافی (نه فقط غیرفعال‌سازی) — برای وقتی ادمین می‌خواد یه صرافی با
// تنظیمات اشتباه رو کاملاً پاک کنه و از صفر دوباره ثبت کنه.
// ⚠️ product_api_links یه FK واقعی به api_sources داره (REFERENCES api_sources(id) بدون
// ON DELETE CASCADE) — اگه اول این ردیف‌ها رو پاک نکنیم، DELETE روی api_sources با خطای
// «foreign key constraint» شکست می‌خوره. orders/sell_orders/products/sell_products هم ستون
// api_source_id دارن ولی FK واقعی نیستن (فقط INTEGER ساده)، پس مانع حذف نمی‌شن؛ برای تمیزی،
// رفرنس‌های products/sell_products رو هم NULL می‌کنیم (سوابق orders/sell_orders دست‌نخورده
// می‌مونه چون جزو تاریخچه‌ی مالیه و نباید تغییر کنه).
async function hardDeleteApiSource(id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM product_api_links WHERE api_source_id = $1', [id]);
    await client.query('UPDATE products SET api_source_id = NULL WHERE api_source_id = $1', [id]);
    await client.query('UPDATE sell_products SET api_source_id = NULL WHERE api_source_id = $1', [id]);
    const res = await client.query('DELETE FROM api_sources WHERE id = $1 RETURNING *', [id]);
    await client.query('COMMIT');
    return res.rows[0] || null;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ==================== product_api_links ====================
async function getProductApiLinks(productType, productKey) {
  const res = await pool.query(
    'SELECT pal.*, apis.name AS api_name, apis.type AS api_type FROM product_api_links pal JOIN api_sources apis ON pal.api_source_id = apis.id WHERE pal.product_type = $1 AND pal.product_key = $2 AND pal.active = 1 ORDER BY pal.priority ASC',
    [productType, productKey]
  );
  return res.rows;
}

async function getAllProductApiLinks(productType = null) {
  let query = 'SELECT pal.*, apis.name AS api_name, apis.type AS api_type FROM product_api_links pal JOIN api_sources apis ON pal.api_source_id = apis.id WHERE pal.active = 1';
  const params = [];
  if (productType) { query += ' AND pal.product_type = $1'; params.push(productType); }
  query += ' ORDER BY pal.product_type, pal.product_key, pal.priority ASC';
  const res = await pool.query(query, params);
  return res.rows;
}

async function addProductApiLink(productType, productKey, apiSourceId, priority = 1) {
  const existing = await pool.query(
    'SELECT id FROM product_api_links WHERE product_type = $1 AND product_key = $2 AND api_source_id = $3',
    [productType, productKey, apiSourceId]
  );
  if (existing.rows.length > 0) {
    // ⚠️ باگ پیدا‌شده (ناخواسته، جدا از سند): اینجا placeholderها $4 و $5 بودند ولی فقط ۲ مقدار
    // پاس داده می‌شد؛ یعنی هر بار یک محصول از قبل‌لینک‌شده دوباره لینک می‌شد، کوئری با خطای
    // «bind message supplies 2 parameters but prepared statement requires 5» شکست می‌خورد.
    await pool.query('UPDATE product_api_links SET active = 1, priority = $1 WHERE id = $2', [priority, existing.rows[0].id]);
    return (await pool.query('SELECT * FROM product_api_links WHERE id = $1', [existing.rows[0].id])).rows[0];
  }
  const res = await pool.query(
    'INSERT INTO product_api_links (product_type, product_key, api_source_id, priority, active) VALUES ($1, $2, $3, $4, 1) RETURNING *',
    [productType, productKey, apiSourceId, priority]
  );
  return res.rows[0];
}

async function updateProductApiLink(id, data) {
  const fields = Object.keys(data).map((f, i) => `${f} = $${i + 2}`);
  const values = Object.values(data);
  const res = await pool.query(
    `UPDATE product_api_links SET ${fields.join(', ')} WHERE id = $1 RETURNING *`,
    [id, ...values]
  );
  return res.rows[0] || null;
}

async function removeProductApiLink(id) {
  await pool.query('UPDATE product_api_links SET active = 0 WHERE id = $1', [id]);
}

async function getActiveApiForProduct(productType, productKey) {
  const res = await pool.query(
    `SELECT pal.*, apis.* FROM product_api_links pal JOIN api_sources apis ON pal.api_source_id = apis.id 
     WHERE pal.product_type = $1 AND pal.product_key = $2 AND pal.active = 1 AND apis.is_active = 1 
     ORDER BY pal.priority ASC LIMIT 1`,
    [productType, productKey]
  );
  return res.rows[0] || null;
}

// زنجیره کامل صرافی‌های متصل به یک محصول (برای فیل‌اوور خودکار)، به ترتیب اولویت
async function getApiChainForProduct(productType, productKey) {
  const res = await pool.query(
    `SELECT pal.id AS link_id, pal.priority AS link_priority, apis.* 
     FROM product_api_links pal JOIN api_sources apis ON pal.api_source_id = apis.id 
     WHERE pal.product_type = $1 AND pal.product_key = $2 AND pal.active = 1 AND apis.is_active = 1 
     ORDER BY pal.priority ASC`,
    [productType, productKey]
  );
  return res.rows;
}

async function setOrderFulfillment(orderId, { status, apiSourceId, apiCost, providerTxId, deliveredCode, deliveredHash, fulfillmentMode }) {
  const fields = ['status = $2'];
  const values = [orderId, status];
  let i = 3;
  if (apiSourceId !== undefined) { fields.push(`api_source_id = $${i++}`); values.push(apiSourceId); }
  if (apiCost !== undefined) { fields.push(`api_cost = $${i++}`); values.push(apiCost); }
  if (providerTxId !== undefined) { fields.push(`provider_tx_id = $${i++}`); values.push(providerTxId); }
  if (deliveredCode !== undefined) { fields.push(`delivered_code = $${i++}`); values.push(deliveredCode); }
  if (deliveredHash !== undefined) { fields.push(`delivered_hash = $${i++}`); values.push(deliveredHash); }
  if (fulfillmentMode !== undefined) { fields.push(`fulfillment_mode = $${i++}`); values.push(fulfillmentMode); }
  // گارد idempotency: اگر سفارش قبلاً completed شده، دوباره آپدیت نمی‌شود (جلوگیری از پیام تکراری
  // به کاربر وقتی وبهوک uWallet بیش از یک‌بار برای همین تراکنش فراخوانی شود — طبق مستندات uWallet
  // تا ۳ بار تلاش برای ارسال callback انجام می‌شود). خروجی null یعنی «قبلاً پردازش شده، کاری نکن».
  const res = await pool.query(
    `UPDATE orders SET ${fields.join(', ')} WHERE id = $1 AND status != 'completed' RETURNING *`,
    values
  );
  return res.rows[0] || null;
}

async function getOrderByProviderTxId(providerTxId) {
  const res = await pool.query('SELECT * FROM orders WHERE provider_tx_id = $1', [providerTxId]);
  return res.rows[0] || null;
}

async function setSellOrderFulfillment(sellOrderId, { status, amount, commission, apiSourceId, apiCost, fulfillmentMode }) {
  const fields = ['status = $2'];
  const values = [sellOrderId, status];
  let i = 3;
  if (amount !== undefined) { fields.push(`amount = $${i++}`); values.push(amount); }
  if (commission !== undefined) { fields.push(`commission = $${i++}`); values.push(commission); }
  if (apiSourceId !== undefined) { fields.push(`api_source_id = $${i++}`); values.push(apiSourceId); }
  if (apiCost !== undefined) { fields.push(`api_cost = $${i++}`); values.push(apiCost); }
  if (fulfillmentMode !== undefined) { fields.push(`fulfillment_mode = $${i++}`); values.push(fulfillmentMode); }
  // ⚠️ همون گارد idempotency که setOrderFulfillment و setSellOrderPendingUwallet دارن — برای
  // یکدستی و اطمینان (caller این تابع الان فقط از pending_review صدا می‌زنه، ولی اگه یه صرافی
  // غیر-uWallet در آینده وصل بشه و caller تغییر کنه، این شرط جلوی شارژ دوباره‌ی کیف‌پول کاربر
  // رو برای یک سفارش فروش از قبل تسویه‌شده می‌گیره).
  const res = await pool.query(
    `UPDATE sell_orders SET ${fields.join(', ')} WHERE id = $1 AND status = 'pending_review' RETURNING *`,
    values
  );
  return res.rows[0] || null;
}

// ==================== uWallet: چرخه‌ی تراکنش‌های «در انتظار» (فقط سمت فروش/voucher-use پندینگ دارد) ====================

// وقتی uWallet برای فعال‌سازی یک ووچر فروش، status='pending' برگرداند، سفارش را روی
// «در انتظار uWallet» قفل می‌کنیم و شناسه‌ی تراکنش را ذخیره می‌کنیم تا هم پولینگ ۳۰ ثانیه‌ای
// و هم وبهوک بتوانند بعداً همین سفارش را با provider_tx_id پیدا کنند.
async function setSellOrderPendingUwallet(sellOrderId, { providerTxId, apiSourceId }) {
  const res = await pool.query(
    `UPDATE sell_orders SET status = 'pending_uwallet', provider_tx_id = $2, api_source_id = $3, fulfillment_mode = 'auto'
     WHERE id = $1 AND status = 'pending_review' RETURNING *`,
    [sellOrderId, providerTxId, apiSourceId]
  );
  return res.rows[0] || null;
}

// ⚠️ رفع باگ حیاتی (سوءاستفاده‌ی مالی واقعی کشف‌شده): وقتی uWallet یک سفارش فروش «در انتظار»
// (pending_uwallet) را confirm می‌کند ولی مبلغ واقعی ووچر (فیلد receive) به‌صورت قابل‌اتکا به ما
// نمی‌رسد، دیگر هیچ‌کدام از سه مسیر نهایی‌سازی (تماس همزمان exchangeEngine، پولینگ ۳۰ ثانیه‌ای،
// وبهوک uWallet) مجاز نیستند حدسی (مثلاً فرض «۱ واحد کامل») خودکار واریز کنند — همان حدسی که
// باعث شد خرید ۲۵,۰۰۰ تومانی هات‌ووچر، موقع فروش دوباره، ۲۷۱,۴۶۷ تومان (قیمت کامل هر واحد)
// به‌جای ۲۵,۰۰۰ تومان به کیف‌پول کاربر واریز کند.
// ⚠️ عمداً وضعیت جدید 'needs_manual_amount' (نه 'pending_review' قدیمی): چون این سفارش با یک
// سفارش فروش تازه که هنوز هیچ تلاشی نشده فرق اساسی دارد — کد ووچرش از قبل روی uWallet واقعاً
// مصرف/تأیید شده و برگشت‌ناپذیره، پس «رد» کردنش یعنی به کاربر دروغ گفتن. با یک status جدا،
// هم لیست «فروش‌های در انتظار» در orderAdmin.js می‌تونه دکمه‌ی رد رو برای این‌ها اصلاً نشون نده،
// هم اگه با اشتباه خودِ «رد» زده بشه (UPDATE ... WHERE status='pending_review')، چیزی عوض نمی‌شه
// چون status واقعی‌اش دیگه pending_review نیست — یک لایه‌ی حفاظتی اضافه، نه فقط UI.
async function revertSellOrderToManualReview(sellOrderId) {
  const res = await pool.query(
    "UPDATE sell_orders SET status = 'needs_manual_amount' WHERE id = $1 AND status = 'pending_uwallet' RETURNING *",
    [sellOrderId]
  );
  return res.rows[0] || null;
}

// 🛡️ محافظ در برابر پولینگِ بی‌نهایت (پایین‌تر در exchangePolling.js استفاده می‌شود): هر بار که
// finalizeOne برای یک سفارش pending_uwallet مشخص با استثنا شکست بخورد (نه یک وضعیتِ ساده‌ی
// «هنوز pending»، بلکه یک خطای واقعی مثل 22P02)، این شمارنده یکی بالا می‌رود. وقتی شماره از سقف
// (POLL_FAIL_LIMIT در exchangePolling.js) رد شود، آن سفارش را بررسیِ دستی می‌گذاریم و ادمین را
// با متنِ دقیقِ خطا باخبر می‌کنیم — به‌جای اینکه برای ساعت‌ها/روزها هر ۳۰ ثانیه دوباره امتحان شود
// (هم اتلافِ کوئریِ دیتابیس، هم تماسِ بی‌فایده با API خودِ uWallet).
async function bumpSellOrderPollFailure(sellOrderId) {
  const res = await pool.query(
    'UPDATE sell_orders SET poll_fail_count = COALESCE(poll_fail_count, 0) + 1 WHERE id = $1 RETURNING poll_fail_count',
    [sellOrderId]
  );
  return res.rows[0] ? Number(res.rows[0].poll_fail_count) : 0;
}

// همه‌ی سفارش‌های فروشی که منتظر نتیجه‌ی uWallet هستند — برای جاب پولینگ ۳۰ ثانیه‌ای
// مایگریشن امنِ خودترمیم‌شونده: اگر ستون provider_tx_id به هر دلیلی (مثلاً نصب خیلی قدیمی که
// initDb کامل اجرا نشده) هنوز وجود نداشت، همینجا خودش می‌سازدش و یک‌بار دیگر تلاش می‌کند —
// به‌جای اینکه هر ۳۰ ثانیه همین خطا را بی‌نتیجه تکرار کند.
async function getPendingUwalletSellOrders() {
  try {
    const res = await pool.query(
      `SELECT * FROM sell_orders WHERE status = 'pending_uwallet' AND provider_tx_id IS NOT NULL ORDER BY created_at ASC LIMIT 100`
    );
    return res.rows;
  } catch (e) {
    if (e && e.code === '42703') { // undefined_column
      try {
        await pool.query('ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS provider_tx_id TEXT');
        const retry = await pool.query(
          `SELECT * FROM sell_orders WHERE status = 'pending_uwallet' AND provider_tx_id IS NOT NULL ORDER BY created_at ASC LIMIT 100`
        );
        return retry.rows;
      } catch (e2) {
        console.log('❌ خطا در مایگریشن خودکار ستون provider_tx_id:', e2.message || e2.code || JSON.stringify(e2));
        return [];
      }
    }
    throw e; // خطاهای دیگر (مثلاً قطعی موقت اتصال) باید توسط caller (exchangePolling.js) لاگ و دوباره امتحان شوند
  }
}

async function getSellOrderByProviderTxId(providerTxId) {
  const res = await pool.query('SELECT * FROM sell_orders WHERE provider_tx_id = $1', [providerTxId]);
  return res.rows[0] || null;
}

// ⚠️ رفع باگ حیاتی «شارژ دوباره‌ی کیف‌پول»: هم پولینگ و هم وبهوک ممکن است تقریباً هم‌زمان
// به نتیجه‌ی نهایی یک تراکنش pending برسند. این تابع با FOR UPDATE ردیف سفارش را قفل می‌کند،
// وضعیت را فقط یک‌بار از pending_uwallet به approved/rejected می‌برد و فقط همان یک‌بار موجودی
// کیف‌پول کاربر را شارژ می‌کند؛ تلاش دوم (از مسیر دیگر) چیزی جز {applied:false} برنمی‌گرداند
// و هیچ تغییری در موجودی کاربر اعمال نمی‌شود.
async function finalizeSellOrderUwallet(sellOrderId, { outcome, payout = 0, commission = 0, apiCost = 0 }) {
  // 🛡️ گارد دفاعی (لایه‌ی دوم): users.balance ستون INTEGER است؛ هر مبلغی که به این‌جا برسد باید
  // عدد صحیح و معتبر باشد، وگرنه واریز اتمیک با 22P02 رول‌بک می‌شود. ورودی نامعتبر هیچ‌وقت واریز
  // نمی‌شود (به‌جای حدس، خطا می‌دهد تا سفارش دست‌نخورده بماند).
  payout = Math.floor(Number(payout));
  if (outcome === 'approved' && (!Number.isFinite(payout) || payout < 0)) {
    throw new Error('finalizeSellOrderUwallet: مبلغ payout نامعتبر است: ' + payout);
  }
  if (!Number.isFinite(payout)) payout = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockRes = await client.query('SELECT * FROM sell_orders WHERE id = $1 FOR UPDATE', [sellOrderId]);
    const order = lockRes.rows[0];

    if (!order || order.status === 'approved' || order.status === 'rejected') {
      await client.query('ROLLBACK');
      return { applied: false, order: order || null };
    }

    const newStatus = outcome === 'approved' ? 'approved' : 'rejected';
    // 🚨 payout (مخصوصاً برای هات‌ووچر: receive × hot_sell) تقریباً همیشه اعشاری است. این UPDATE
    // و افزایش users.balance زیرش در یک تراکنش اتمیک‌اند؛ اگر amount/commission ستونِ INTEGER
    // باشند، این‌جا با خطای 22P02 شکست می‌خورد و کل تراکنش ROLLBACK می‌شود — یعنی نه وضعیت سفارش
    // عوض می‌شود نه موجودی شارژ، ولی کد ووچر از قبل (در فراخوانی uWallet) واقعاً مصرف شده —
    // دقیقاً باگِ «کد مصرف شد ولی پول واریز نشد». رفع ریشه‌ای: amount/commission در sell_orders
    // باید NUMERIC باشند (مایگریشن خودترمیم بالای همین فایل). هرگز payout را اینجا گرد نکن تا
    // این خطا را دور بزنی — فقط باگ را به یک شکل خاموش‌تر (سود غلط یا عدد اشتباه) منتقل می‌کند.
    const updRes = await client.query(
      `UPDATE sell_orders SET status = $2, amount = $3, commission = $4, api_cost = $5 WHERE id = $1 RETURNING *`,
      [sellOrderId, newStatus, payout, commission, apiCost]
    );

    if (outcome === 'approved') {
      await client.query('UPDATE users SET balance = balance + $1 WHERE telegram_id = $2', [payout, order.telegram_id]);
    }

    await client.query('COMMIT');
    return { applied: true, order: updRes.rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ==================== درگاه پرداخت (آبان گیت‌وی) ====================
async function getWalletRequestByInvoiceId(invoiceId) {
  const res = await pool.query('SELECT * FROM wallet_requests WHERE gateway_invoice_id = $1', [invoiceId]);
  return res.rows[0] || null;
}

// ⚠️ همان الگوی finalizeSellOrderUwallet بالا (قفل ردیف با FOR UPDATE، فقط یک‌بار خروج از حالت
// «شارژنشده»، فقط همان یک‌بار افزایش موجودی): این گارد مستقل از یک‌بارمصرف‌بودنِ verify سمت
// آبان است — حتی اگر وب‌هوک تکراری برسد، یا پردازش قبلی درست بعد از verify موفق و قبل از همین
// UPDATE کرش کرده باشد، این تابع امن می‌ماند و کاربر دقیقاً یک‌بار شارژ می‌شود.
async function finalizeGatewayDeposit(walletRequestId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockRes = await client.query('SELECT * FROM wallet_requests WHERE id = $1 FOR UPDATE', [walletRequestId]);
    const reqRow = lockRes.rows[0];

    if (!reqRow || reqRow.gateway_credited) {
      await client.query('ROLLBACK');
      return { applied: false, request: reqRow || null };
    }

    const amount = Number(reqRow.amount);
    const updRes = await client.query(
      `UPDATE wallet_requests SET status = 'completed', gateway_credited = TRUE WHERE id = $1 RETURNING *`,
      [walletRequestId]
    );
    await client.query('UPDATE users SET balance = balance + $1 WHERE telegram_id = $2', [amount, reqRow.telegram_id]);

    await client.query('COMMIT');
    return { applied: true, request: updRes.rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ==================== VPN ====================
async function getVpnSubscription(userId) {
  const res = await pool.query(
    "SELECT * FROM vpn_subscriptions WHERE user_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1",
    [String(userId)]
  );
  return res.rows[0] || null;
}

async function createVpnSubscription(userId, days = 30, dataLimit = 5 * 1024 * 1024 * 1024) {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + days);
  const trackingCode = 'VPN-' + Math.floor(100000 + Math.random() * 900000);
  const res = await pool.query(
    'INSERT INTO vpn_subscriptions (user_id, status, expires_at, data_limit, tracking_code, created_at) VALUES ($1, $2, $3, $4, $5, NOW()) RETURNING *',
    [String(userId), 'active', expiresAt.toISOString(), dataLimit, trackingCode]
  );
  return res.rows[0];
}

// ==================== bot_texts ====================
async function getAllBotTexts(category = null) {
  let query = 'SELECT * FROM bot_texts';
  const params = [];
  if (category) { query += ' WHERE category = $1'; params.push(category); }
  query += ' ORDER BY category, key ASC';
  const res = await pool.query(query, params);
  return res.rows;
}

async function getBotTextByKey(key) {
  const res = await pool.query('SELECT * FROM bot_texts WHERE key = $1', [key]);
  return res.rows[0] || null;
}

async function searchBotTexts(searchTerm) {
  const res = await pool.query(
    "SELECT * FROM bot_texts WHERE key ILIKE $1 OR value ILIKE $1 ORDER BY category, key ASC",
    [`%${searchTerm}%`]
  );
  return res.rows;
}

async function updateBotText(key, value) {
  const res = await pool.query(
    'UPDATE bot_texts SET value = $2, updated_at = NOW() WHERE key = $1 RETURNING *',
    [key, value]
  );
  return res.rows[0] || null;
}

async function getBotTextCategories() {
  const res = await pool.query('SELECT DISTINCT category FROM bot_texts ORDER BY category ASC');
  return res.rows.map(r => r.category);
}

// حذف یک متنِ یتیم/اضافی از bot_texts — فقط برای کلیدهایی که دیگه تو textDefaults.js نیستن
// (یعنی هیچ کدی توی ربات دیگه بهشون رفرنس نمی‌ده). این تابع عمداً شرطی نیست چون خودِ کالر
// (پنل ادمین) قبل از صدازدنش، کلید رو با textDefaults.js چک کرده که واقعاً یتیمه.
async function deleteBotText(key) {
  const res = await pool.query('DELETE FROM bot_texts WHERE key = $1 RETURNING *', [key]);
  return res.rows[0] || null;
}

// ==================== ادمین‌ها ====================
async function getAllAdmins() {
  const res = await pool.query('SELECT * FROM admins WHERE is_active = TRUE ORDER BY created_at DESC');
  return res.rows;
}

async function getAdmin(telegramId) {
  const res = await pool.query('SELECT * FROM admins WHERE telegram_id = $1 AND is_active = TRUE', [String(telegramId)]);
  return res.rows[0] || null;
}

async function addAdmin(telegramId, level = 1, name = '') {
  const res = await pool.query(
    'INSERT INTO admins (telegram_id, level, name, is_active, created_at) VALUES ($1, $2, $3, TRUE, NOW()) ON CONFLICT (telegram_id) DO UPDATE SET level = EXCLUDED.level, name = EXCLUDED.name, is_active = TRUE RETURNING *',
    [String(telegramId), level, name]
  );
  return res.rows[0];
}

async function removeAdmin(telegramId) {
  await pool.query('UPDATE admins SET is_active = FALSE WHERE telegram_id = $1', [String(telegramId)]);
}

async function updateAdminLevel(telegramId, level) {
  const res = await pool.query(
    'UPDATE admins SET level = $2 WHERE telegram_id = $1 RETURNING *',
    [String(telegramId), level]
  );
  return res.rows[0] || null;
}

// ==================== هوش مصنوعی (Gemini) - اصلاح شده ====================
/**
 * دریافت یک مقدار از تنظیمات AI با اولویت مشخص:
 * - برای کلیدهای 'api_key' یا 'gemini_api_key' ابتدا از دیتابیس و در صورت نبودن، از متغیر محیطی GEMINI_API_KEY استفاده می‌کند.
 * - برای سایر کلیدها فقط از دیتابیس خوانده می‌شود.
 */
async function getAiConfig(key, defaultValue = null) {
  // کلیدهای مربوط به API Key
  const apiKeyKeys = ['api_key', 'gemini_api_key'];
  if (apiKeyKeys.includes(key)) {
    // ابتدا از دیتابیس بخوان
    const dbRes = await pool.query('SELECT value FROM ai_config WHERE key = $1', [key]);
    if (dbRes.rows.length > 0 && dbRes.rows[0].value) {
      return dbRes.rows[0].value;
    }
    // اگر در دیتابیس نبود، از environment variable بخوان
    const envValue = process.env.GEMINI_API_KEY;
    if (envValue) {
      return envValue;
    }
    // در غیر این صورت مقدار پیش‌فرض برگردان
    return defaultValue;
  }

  // برای کلیدهای دیگر فقط از دیتابیس
  const res = await pool.query('SELECT value FROM ai_config WHERE key = $1', [key]);
  return res.rows[0] ? res.rows[0].value : defaultValue;
}

/**
 * ذخیره یا بروزرسانی یک مقدار در تنظیمات AI
 */
async function setAiConfig(key, value) {
  await pool.query(
    'INSERT INTO ai_config (key, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [key, value]
  );
}

/**
 * دریافت همه تنظیمات AI به صورت یک شیء
 * اگر کلید api_key در دیتابیس وجود نداشته باشد، از متغیر محیطی GEMINI_API_KEY اضافه می‌شود.
 */
async function getAllAiConfig() {
  const res = await pool.query('SELECT * FROM ai_config ORDER BY key ASC');
  const config = {};
  for (const row of res.rows) {
    config[row.key] = row.value;
  }
  // اگر کلید api_key در دیتابیس نبود، از env اضافه کن
  if (!config['api_key'] && process.env.GEMINI_API_KEY) {
    config['api_key'] = process.env.GEMINI_API_KEY;
  }
  return config;
}

// ==================== ارسال نرخ به کانال ====================
async function sendRatesToChannel(bot) {
  const channels = await getRequiredChannels();
  if (channels.length === 0) return;
  const products = await getProducts(true);
  const rate = await getUsdRate();
  const sellProducts = await getSellProducts(true);
  const usdRate = Number(rate).toLocaleString('en-US');

  let message = `📊 **نرخ‌های امروز 🜲 𝑽𝒐𝒄𝒉𝒊𝒏𝒐-𝑯𝒖𝒃⁰¹**\n\n💰 **نرخ دلار:** ${usdRate.toLocaleString('en-US')} تومان\n\n🛍 **محصولات قابل خرید:**\n`;
  for (const p of products) {
    if (Number(p.hide_price)) {
      message += isOnlineBuyProduct(p.key)
        ? `• ${p.name}: حداقل خرید ۱ واحد\n`
        : `• ${p.name}: حداقل خرید ${Number(p.min_amount).toLocaleString('en-US')} ${p.price_type === 'usd' ? 'دلار' : 'تومان'}\n`;
      continue;
    }
    const unitPrice = Number(p.unit_price || 0);
    message += unitPrice > 0
      ? `• ${p.name}: ${unitPrice.toLocaleString('en-US')} تومان\n`
      : `• ${p.name}: قیمت هنوز تنظیم نشده\n`;
  }

  message += '\n🔄 **محصولات قابل فروش:**\n';
  for (const p of sellProducts) {
    message += `• ${p.name}: ${Number(p.unit_price).toLocaleString('en-US')} تومان\n`;
  }

  message += `\n📌 @Vochino01_bot`;
  for (const ch of channels) {
    try { await bot.telegram.sendMessage(ch.chat_id, message, { parse_mode: 'Markdown' }); } catch (e) {}
  }
}

// ==================== مقداردهی اولیه ====================
async function initDb() {
  const tables = [
    `CREATE TABLE IF NOT EXISTS users (
      telegram_id TEXT PRIMARY KEY,
      phone TEXT,
      full_name TEXT,
      card_number TEXT,
      language TEXT DEFAULT 'fa',
      balance INTEGER DEFAULT 0,
      bonus_balance INTEGER DEFAULT 0,
      registered_at TIMESTAMP DEFAULT NOW(),
      referrer_id TEXT,
      verification_status TEXT DEFAULT 'none',
      card_photo_id TEXT,
      national_card_photo_id TEXT,
      is_blocked BOOLEAN DEFAULT FALSE,
      reg_bonus_received BOOLEAN DEFAULT FALSE,
      first_purchase_bonus_received BOOLEAN DEFAULT FALSE,
      ref_bonus_count INTEGER DEFAULT 0,
      bonus_gift_received BOOLEAN DEFAULT FALSE,
      onboarding_completed BOOLEAN DEFAULT FALSE,
      password_hash TEXT,
      password_set_at TIMESTAMP,
      password_failed_attempts INTEGER DEFAULT 0,
      password_locked_until TIMESTAMPTZ,
      webapp_pending_phone TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS webapp_auth_sessions (
      id BIGSERIAL PRIMARY KEY,
      telegram_id TEXT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      last_used_at TIMESTAMPTZ
    );`,
    `CREATE TABLE IF NOT EXISTS cards (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT REFERENCES users(telegram_id),
      card_number TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS wallet_requests (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT REFERENCES users(telegram_id),
      type TEXT CHECK (type IN ('deposit', 'withdraw', 'internal_transfer')),
      amount INTEGER,
      card_number TEXT,
      receipt_file_id TEXT,
      target_user_id TEXT,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW(),
      tracking_code TEXT UNIQUE
    );`,
    `CREATE TABLE IF NOT EXISTS required_channels (
      id SERIAL PRIMARY KEY,
      chat_id TEXT UNIQUE,
      invite_link TEXT,
      title TEXT,
      active INTEGER DEFAULT 1,
      force_join_enabled INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS bonuses (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT REFERENCES users(telegram_id),
      status TEXT CHECK (status IN ('available', 'in_progress', 'used_won', 'used_lost')),
      amount INTEGER,
      game_type TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT REFERENCES users(telegram_id),
      product_type TEXT,
      amount INTEGER,
      commission INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending_delivery',
      created_at TIMESTAMP DEFAULT NOW(),
      tracking_code TEXT UNIQUE,
      delivered_code TEXT,
      delivered_hash TEXT,
      provider_tx_id TEXT,
      voucher_code TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      key TEXT UNIQUE,
      name TEXT,
      min_amount NUMERIC,
      max_amount NUMERIC DEFAULT 0,
      unit_price NUMERIC DEFAULT 0,
      price_source TEXT DEFAULT 'manual',
      hide_price INTEGER DEFAULT 0,
      price_type TEXT CHECK (price_type IN ('usd', 'toman', 'crypto')),
      commission_type TEXT DEFAULT 'none',
      commission_value NUMERIC DEFAULT 0,
      manual_delivery INTEGER DEFAULT 1,
      active INTEGER DEFAULT 1,
      hidden INTEGER DEFAULT 0,
      api_source_id INTEGER,
      coin_code TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS sell_products (
      id SERIAL PRIMARY KEY,
      key TEXT UNIQUE,
      name TEXT,
      unit_price NUMERIC,
      min_amount NUMERIC DEFAULT 0,
      sample_code TEXT,
      commission_type TEXT DEFAULT 'none',
      commission_value NUMERIC DEFAULT 0,
      active INTEGER DEFAULT 1,
      api_source_id INTEGER,
      coin_code TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS sell_orders (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT REFERENCES users(telegram_id),
      product_type TEXT,
      voucher_code TEXT,
      amount INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending_review',
      created_at TIMESTAMP DEFAULT NOW(),
      tracking_code TEXT UNIQUE,
      provider_tx_id TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS api_sources (
      id SERIAL PRIMARY KEY,
      name TEXT,
      type TEXT CHECK (type IN ('voucher', 'crypto', 'star', 'gift', 'filter', 'multi', 'uwallet')),
      base_url TEXT,
      api_key TEXT,
      secret_key TEXT,
      supports_products TEXT[],
      is_active INTEGER DEFAULT 1,
      is_multi INTEGER DEFAULT 0,
      priority INTEGER DEFAULT 1,
      ip_slot TEXT DEFAULT 'default',
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS product_api_links (
      id SERIAL PRIMARY KEY,
      product_type TEXT CHECK (product_type IN ('buy', 'sell')) NOT NULL,
      product_key TEXT NOT NULL,
      api_source_id INTEGER REFERENCES api_sources(id),
      priority INTEGER DEFAULT 1,
      active INTEGER DEFAULT 1
    );`,
    `CREATE TABLE IF NOT EXISTS coupons (
      id SERIAL PRIMARY KEY,
      code TEXT UNIQUE,
      type TEXT CHECK (type IN ('discount', 'gift')),
      amount INTEGER,
      usage_limit INTEGER DEFAULT 1,
      used_count INTEGER DEFAULT 0,
      expires_at TIMESTAMP,
      active INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS tickets (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT REFERENCES users(telegram_id),
      subject TEXT,
      message TEXT,
      status TEXT DEFAULT 'open',
      admin_response TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS transaction_logs (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT REFERENCES users(telegram_id),
      type TEXT CHECK (type IN ('buy', 'sell', 'deposit', 'withdraw', 'transfer', 'bonus', 'gift', 'refund')),
      amount INTEGER,
      balance_before INTEGER,
      balance_after INTEGER,
      tracking_code TEXT,
      description TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS vpn_servers (
      id SERIAL PRIMARY KEY,
      name TEXT,
      host TEXT,
      port INTEGER,
      protocol TEXT,
      ip_slot TEXT DEFAULT 'default',
      created_at TIMESTAMP DEFAULT NOW(),
      config_text TEXT,
      priority INTEGER DEFAULT 1,
      consecutive_failures INTEGER DEFAULT 0,
      last_checked_at TIMESTAMP,
      cool_down_until TIMESTAMP,
      is_active BOOLEAN DEFAULT TRUE,
      health_status TEXT DEFAULT 'unknown'
    );`,
    `CREATE TABLE IF NOT EXISTS vpn_subscriptions (
      id SERIAL PRIMARY KEY,
      user_id TEXT REFERENCES users(telegram_id),
      status TEXT DEFAULT 'active',
      expires_at TIMESTAMP,
      data_limit BIGINT DEFAULT 5368709120,
      data_used BIGINT DEFAULT 0,
      tracking_code TEXT UNIQUE,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    // ==================== جداول جدید اضافه شده ====================
    `CREATE TABLE IF NOT EXISTS bot_texts (
      key TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      value TEXT NOT NULL,
      description TEXT DEFAULT '',
      updated_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS admins (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT UNIQUE NOT NULL,
      level INTEGER DEFAULT 1,
      name TEXT DEFAULT '',
      is_active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS ai_config (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS bonus_withdrawals (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT REFERENCES users(telegram_id),
      amount INTEGER NOT NULL,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW(),
      processed_at TIMESTAMP
    );`,
    // ⚠️ بدهی/خسارت ثبت‌شده توسط ادمین (مسدودسازی حساب، قفل کامل موجودی، کسر از موجودی کاربر):
    // یک «قفلِ پویا» روی موجودی قابل‌خرج — هرگز سوابق تراکنش/موجودی واقعی را دست‌کاری نمی‌کند.
    // هر پرونده‌ی خسارت جدا ثبت می‌شود (status='active' تا وقتی مدیر آزادش کند)؛ جمعِ خسارت‌های
    // فعال همیشه زنده از همین جدول محاسبه می‌شود (نه یک عدد ذخیره‌شده که از واقعیت عقب بیفتد).
    `CREATE TABLE IF NOT EXISTS user_debts (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT NOT NULL REFERENCES users(telegram_id),
      amount INTEGER NOT NULL,
      reason TEXT NOT NULL,
      admin_id TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      created_at TIMESTAMP DEFAULT NOW(),
      released_at TIMESTAMP,
      released_by TEXT
    );`,
    `CREATE INDEX IF NOT EXISTS user_debts_telegram_id_idx ON user_debts (telegram_id)`,
    // سابقه‌ی تمام اقدامات حساسِ ادمین (مسدودسازی/رفع، قفل/آزادسازی موجودی، ثبت/آزادسازی خسارت).
    // ⚠️ target_telegram_id عمداً بدون REFERENCES است: این لاگ باید حتی اگر کاربری بعداً از
    // users حذف شود (مثلاً یک پاک‌سازیِ دستی) دست‌نخورده بماند؛ لاگ تاریخچه است، نباید با حذفِ
    // یک کاربر، CASCADE یا خطا بخورد.
    `CREATE TABLE IF NOT EXISTS admin_action_logs (
      id SERIAL PRIMARY KEY,
      admin_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target_telegram_id TEXT NOT NULL,
      reason TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );`,
    `CREATE INDEX IF NOT EXISTS admin_action_logs_target_idx ON admin_action_logs (target_telegram_id)`
  ];

  for (const sql of tables) {
    try { await pool.query(sql); } catch (e) { console.log('خطا در ایجاد جدول:', e.message); }
  }

  // ==================== اصلاح ستون‌های missing ====================
  const alterQueries = [
    // users
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS card_number TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS language TEXT DEFAULT \'fa\'',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS balance INTEGER DEFAULT 0',
    // ⚠️ رفع باگ حیاتیِ خرج دوباره‌ی موجودیِ در انتظار برداشت: مبلغی که کاربر برداشت کرده ولی هنوز
    // توسط ادمین تأیید/رد نشده، اینجا رزرو می‌شود تا از «موجودی قابل‌خرج» خارج شود. balance واقعی
    // دست‌نخورده می‌ماند تا لحظه‌ی تأیید نهایی (چون پول هنوز واقعاً از سیستم خارج نشده). موجودی
    // قابل‌خرج همه‌جا = balance - locked_withdraw_amount. جزئیات کامل در createWithdrawRequest/
    // rejectWithdrawRequest/approveWalletRequest.
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_withdraw_amount INTEGER DEFAULT 0',
    // قفل کامل موجودی توسط ادمین (مستقل از is_blocked): وقتی true است، هیچ خرید/برداشتی مجاز
    // نیست (شارژ/واریز همچنان مجاز می‌ماند). جزئیات کامل در AVAILABLE_BALANCE_EXPR زیر.
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS balance_locked BOOLEAN DEFAULT FALSE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS registered_at TIMESTAMP DEFAULT NOW()',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS referrer_id TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_status TEXT DEFAULT \'none\'',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS card_photo_id TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS national_card_photo_id TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT FALSE',
    // ⚠️ فاز ۳ (بخش ۵): وضعیتِ واقعیِ «کاربر ربات را بلاک کرده» — هر بار ارسالی (همگانی یا تکی)
    // که با خطای «بلاک‌شدن توسط کاربر» مواجه شود این را true می‌کند؛ هر ارسالِ موفقِ بعدی
    // (یعنی کاربر دوباره Start زده) آن را false می‌کند. این یک وضعیتِ زنده و پایدار است، نه فقط
    // عددی که بعد از یک اجرای ارسال همگانی از بین برود — تا ادمین هر وقت بخواهد لیست واقعی را ببیند.
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS bot_blocked BOOLEAN DEFAULT FALSE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS reg_bonus_received BOOLEAN DEFAULT FALSE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS first_purchase_bonus_received BOOLEAN DEFAULT FALSE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_bonus_count INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_gift_received BOOLEAN DEFAULT FALSE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_completed BOOLEAN DEFAULT FALSE',
    // رمز ورود Mini App فقط به شکل hash ذخیره می‌شود؛ هیچ رمز خامی در دیتابیس نگهداری نمی‌شود.
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set_at TIMESTAMP',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS password_failed_attempts INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS password_locked_until TIMESTAMPTZ',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS webapp_pending_phone TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_wagering_remaining INTEGER DEFAULT 0',
    // کد ملی — بخش ثابت احراز هویت نقره‌ای (تلفن، نام و فامیل، کد ملی)
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS national_id TEXT',
    // بونوس دعوت باید فقط بعد از احراز نقره‌ای واقعی کاربر دعوت‌شده حساب بشه، نه فقط با /start؛
    // این پرچم همون لحظه‌ای که کاربرِ دعوت‌شده نقره‌ای می‌شه ست می‌شه و شمارش دعوت از همین پرچم میاد.
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_counted BOOLEAN DEFAULT FALSE',

    // ==================== وضعیت پایدار ثبت‌نام (مسیر ورود یکپارچه) ====================
    // registration_step: rules | phone | name | national_id | card | processing | completed
    //   (NULL = هنوز وارد مسیر جدید نشده؛ در کد، از روی language/rules_accepted_at مشتق می‌شود)
    // registration_data: اطلاعات موقت مراحل (phone/full_name/national_id/card) تا لحظه‌ی تکمیل واقعی؛
    //   فقط در همان لحظه به ستون‌های اصلی منتقل و این ستون خالی می‌شود.
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS registration_step TEXT',
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS registration_data JSONB DEFAULT '{}'::jsonb",
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS rules_accepted_at TIMESTAMP',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS rules_version TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS registration_completed_at TIMESTAMP',

    // settings
    'ALTER TABLE settings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()',

    // required_channels
    'ALTER TABLE required_channels ADD COLUMN IF NOT EXISTS force_join_enabled INTEGER DEFAULT 1',

    // products
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS max_amount NUMERIC DEFAULT 0',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS price_type TEXT DEFAULT \'toman\'',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS commission_type TEXT DEFAULT \'none\'',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS commission_value NUMERIC DEFAULT 0',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS manual_delivery INTEGER DEFAULT 1',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS active INTEGER DEFAULT 1',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden INTEGER DEFAULT 0',
    'ALTER TABLE sell_products ADD COLUMN IF NOT EXISTS min_amount NUMERIC DEFAULT 0',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS api_source_id INTEGER',
    // قیمت واحد محصولات خرید — دستی از پنل، یا خودکار وقتی صرافی API وصل و فعال باشد
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS unit_price NUMERIC DEFAULT 0',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS price_source TEXT DEFAULT \'manual\'',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS hide_price INTEGER DEFAULT 0',
    // coin_code — کد کوین روی uWallet برای این محصول (مثلاً UUSD برای یو ووچر، HotVoucher برای هات ووچر)
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS coin_code TEXT',

    // sell_products
    'ALTER TABLE sell_products ADD COLUMN IF NOT EXISTS sample_code TEXT',
    'ALTER TABLE sell_products ADD COLUMN IF NOT EXISTS commission_type TEXT DEFAULT \'none\'',
    'ALTER TABLE sell_products ADD COLUMN IF NOT EXISTS commission_value NUMERIC DEFAULT 0',
    'ALTER TABLE sell_products ADD COLUMN IF NOT EXISTS active INTEGER DEFAULT 1',
    'ALTER TABLE sell_products ADD COLUMN IF NOT EXISTS api_source_id INTEGER',
    'ALTER TABLE sell_products ADD COLUMN IF NOT EXISTS price_source TEXT DEFAULT \'manual\'',
    'ALTER TABLE sell_products ADD COLUMN IF NOT EXISTS coin_code TEXT',

    // orders
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission INTEGER DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_code TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_hash TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_tx_id TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS voucher_code TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS api_source_id INTEGER',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS api_cost NUMERIC DEFAULT 0',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS fulfillment_mode TEXT DEFAULT \'manual\'',
    // 🛡️ هاردنینگ پیشگیرانه (نه رفع یک باگ فعال — سمت خرید الان واقعاً تست و تأیید شده کار
    // می‌کند): amount/commission سمت خرید همیشه از مبلغ صحیح تومانیِ خودِ کاربر می‌آید، پس فعلاً
    // هیچ‌وقت اعشاری نمی‌شود. ولی برای یکدستیِ کامل با sell_orders (پایین) و امنیت در برابر هر
    // محصول/فرمول آینده، همین الان NUMERIC می‌کنیم — هزینه‌ای ندارد و یک کلاس کامل از این باگ را
    // برای همیشه از سمت خرید هم حذف می‌کند.
    'ALTER TABLE orders ALTER COLUMN amount TYPE NUMERIC USING amount::numeric',
    'ALTER TABLE orders ALTER COLUMN commission TYPE NUMERIC USING commission::numeric',

    // sell_orders
    // 🚨 رفع ریشه‌ای باگِ «کد ووچر مصرف شد ولی پول واریز نشد»: amount/commission باید NUMERIC
    // باشند، نه INTEGER. مکانیزم دقیق: finalizeSellOrderUwallet (پایین‌تر در همین فایل) بعد از
    // تأیید واقعی uWallet، مبلغ واقعیِ قابل‌پرداخت (payout = receive × hot_sell، تقریباً همیشه
    // اعشاری برای هات‌ووچر) را در همین ستون‌ها می‌نویسد، درون یک تراکنش اتمیک که users.balance را
    // هم همان‌جا افزایش می‌دهد. وقتی این UPDATE با خطای INTEGER (22P02) شکست می‌خورد، کل تراکنش
    // ROLLBACK می‌شود — یعنی نه وضعیت سفارش عوض می‌شود و نه موجودی کاربر شارژ می‌شود؛ ولی کد
    // ووچر از قبل، در همان فراخوانی uWallet، واقعاً مصرف شده بود. نتیجه: سفارش برای همیشه در
    // pending_review می‌ماند و کاربر پولش را نمی‌گیرد. خط ADD COLUMN زیر فقط نصب‌های کاملاً تازه
    // را پوشش می‌دهد؛ خط ALTER COLUMN TYPE بعدش برای دیتابیسِ از قبل دیپلوی‌شده (که این ستون از
    // قبل INTEGER است) لازم است و ایمن/idempotent است (اگر از قبل NUMERIC باشد، کاری نمی‌کند).
    'ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS amount NUMERIC DEFAULT 0',
    'ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS tracking_code TEXT',
    'ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS commission NUMERIC DEFAULT 0',
    'ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS api_source_id INTEGER',
    'ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS api_cost NUMERIC DEFAULT 0',
    'ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS fulfillment_mode TEXT DEFAULT \'manual\'',
    // provider_tx_id — شناسه‌ی تراکنش روی uWallet، برای polling و تطبیق وبهوک با همین سفارش فروش
    'ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS provider_tx_id TEXT',
    'ALTER TABLE sell_orders ALTER COLUMN amount TYPE NUMERIC USING amount::numeric',
    'ALTER TABLE sell_orders ALTER COLUMN commission TYPE NUMERIC USING commission::numeric',
    // 🛡️ محافظ در برابر «پولینگِ بی‌نهایت»: اگر finalizeOne برای یک سفارش مشخص مدام با خطا شکست
    // بخورد (مثلاً دقیقاً همین باگِ ستونِ INTEGER، قبل از اینکه ALTER COLUMN بالا واقعاً روی
    // دیتابیسِ زنده اجرا شده باشد)، بدون این محافظ، exchangePolling.js هر ۳۰ ثانیه، برای همیشه
    // (حتی ماه‌ها)، همون سفارش را دوباره امتحان می‌کند — هم مصرفِ بی‌دلیلِ دیتابیس/Render، هم
    // تماسِ تکراریِ بی‌فایده با API خودِ uWallet. این ستون تعداد شکست‌های پیاپی را می‌شمارد تا بعد
    // از یک سقف مشخص (پایین‌تر در exchangePolling.js)، سفارش خودکار به بررسیِ دستی برود — هم
    // ادمین فوری باخبر می‌شود (با متن دقیقِ خطا)، هم پولینگِ بی‌فایده متوقف می‌شود.
    'ALTER TABLE sell_orders ADD COLUMN IF NOT EXISTS poll_fail_count INTEGER DEFAULT 0',

    // wallet_requests
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS card_number TEXT',
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS receipt_file_id TEXT',
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS target_user_id TEXT',
    // کارمزد برداشت — از مبلغ درخواستی کسر و مابقی به کارت واریز می‌شود (موجودی کیف پول کامل کسر می‌شود)
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS commission NUMERIC DEFAULT 0',
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS payout_amount NUMERIC DEFAULT 0',
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS tracking_code TEXT',
    // reject_reason از قبل در ابتدای handlers/wallet.js اضافه می‌شود؛ همان ستون اینجا هم (idempotent)
    // درگاه پرداخت (آبان گیت‌وی) — شارژ خودکار کیف پول، بدون رسید/بررسی دستی
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS gateway TEXT',
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS gateway_invoice_id TEXT',
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS payable_toman INTEGER',
    // گارد idempotency محلی: جدا از یک‌بارمصرف‌بودنِ verify سمت آبان، این فلگ تضمین می‌کند که حتی
    // اگر وب‌هوک چندبار برسد یا بین verify موفق و شارژ کیف‌پول کرش کنیم، فقط دقیقاً یک‌بار شارژ شود
    'ALTER TABLE wallet_requests ADD COLUMN IF NOT EXISTS gateway_credited BOOLEAN DEFAULT FALSE',
    'CREATE UNIQUE INDEX IF NOT EXISTS wallet_requests_gateway_invoice_id_idx ON wallet_requests (gateway_invoice_id) WHERE gateway_invoice_id IS NOT NULL',

    // api_sources
    'ALTER TABLE api_sources ADD COLUMN IF NOT EXISTS supports_products TEXT[]',
    'ALTER TABLE api_sources ADD COLUMN IF NOT EXISTS is_active INTEGER DEFAULT 1',
    'ALTER TABLE api_sources ADD COLUMN IF NOT EXISTS is_multi INTEGER DEFAULT 0',
    'ALTER TABLE api_sources ADD COLUMN IF NOT EXISTS priority INTEGER DEFAULT 1',
    'ALTER TABLE api_sources ADD COLUMN IF NOT EXISTS ip_slot TEXT DEFAULT \'default\'',
    // نوع «uwallet» به لیست انواع مجاز صرافی اضافه می‌شود (برای نصب‌های قبلی که constraint قدیمی دارند)
    'ALTER TABLE api_sources DROP CONSTRAINT IF EXISTS api_sources_type_check',
    'ALTER TABLE api_sources ADD CONSTRAINT api_sources_type_check CHECK (type IN (\'voucher\', \'crypto\', \'star\', \'gift\', \'filter\', \'multi\', \'uwallet\'))',

    // tickets
    'ALTER TABLE tickets ADD COLUMN IF NOT EXISTS admin_response TEXT',
    'ALTER TABLE tickets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()',

    // transaction_logs
    'ALTER TABLE transaction_logs ADD COLUMN IF NOT EXISTS balance_before INTEGER',
    'ALTER TABLE transaction_logs ADD COLUMN IF NOT EXISTS balance_after INTEGER',
    'ALTER TABLE transaction_logs ADD COLUMN IF NOT EXISTS tracking_code TEXT',
    'ALTER TABLE transaction_logs ADD COLUMN IF NOT EXISTS description TEXT',

    // vpn_servers
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS port INTEGER',
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS protocol TEXT',
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE',
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS health_status TEXT DEFAULT \'unknown\'',
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS config_text TEXT',
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS priority INTEGER DEFAULT 1',
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS consecutive_failures INTEGER DEFAULT 0',
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMP',
    'ALTER TABLE vpn_servers ADD COLUMN IF NOT EXISTS cool_down_until TIMESTAMP',

    // vpn_subscriptions
    'ALTER TABLE vpn_subscriptions ADD COLUMN IF NOT EXISTS status TEXT DEFAULT \'active\'',
    'ALTER TABLE vpn_subscriptions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP',
    'ALTER TABLE vpn_subscriptions ADD COLUMN IF NOT EXISTS data_limit BIGINT DEFAULT 5368709120',
    'ALTER TABLE vpn_subscriptions ADD COLUMN IF NOT EXISTS data_used BIGINT DEFAULT 0',
    'ALTER TABLE vpn_subscriptions ADD COLUMN IF NOT EXISTS tracking_code TEXT UNIQUE',

    // bot_texts (جدید)
    'ALTER TABLE bot_texts ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT \'general\'',
    'ALTER TABLE bot_texts ADD COLUMN IF NOT EXISTS value TEXT NOT NULL DEFAULT \'\'',
    'ALTER TABLE bot_texts ADD COLUMN IF NOT EXISTS description TEXT DEFAULT \'\'',
    'ALTER TABLE bot_texts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()',

    // admins (جدید)
    'ALTER TABLE admins ADD COLUMN IF NOT EXISTS level INTEGER DEFAULT 1',
    'ALTER TABLE admins ADD COLUMN IF NOT EXISTS name TEXT DEFAULT \'\'',
    'ALTER TABLE admins ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE',

    // ai_config (جدید)
    'ALTER TABLE ai_config ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()'
  ];

  for (const sql of alterQueries) {
    try { await pool.query(sql); } catch (e) { console.log('خطا در افزودن ستون:', e.message); }
  }

  // نشست‌های Mini App در همان دیتابیس ربات نگهداری می‌شوند تا امکان ابطال سمت سرور وجود داشته باشد.
  try {
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_webapp_sessions_user_expiry ON webapp_auth_sessions (telegram_id, expires_at) WHERE revoked_at IS NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_webapp_sessions_expiry ON webapp_auth_sessions (expires_at)`);
  } catch (e) { console.log('خطا در ایجاد ایندکس نشست Mini App:', e.message); }

  // مهاجرت داده‌ی سازگار (idempotent و غیرمخرب): کاربرانی که قبلاً احراز نقره‌ای/طلایی کامل داشته‌اند،
  // مسیر ثبت‌نام جدید را «تکمیل‌شده» حساب می‌شوند تا مجبور به ثبت‌نام دوباره نشوند. هیچ داده‌ای پاک نمی‌شود.
  try {
    await pool.query(
      `UPDATE users
          SET registration_step = 'completed',
              registration_completed_at = COALESCE(registration_completed_at, NOW())
        WHERE registration_step IS NULL AND verification_status IN ('silver', 'gold')`
    );
  } catch (e) { console.log('خطا در مهاجرت وضعیت ثبت‌نام:', e.message); }

  // مهاجرت موجودیِ بونوسِ قدیمی به کیف‌پول واقعی (idempotent و غیرمخرب): سیستم بونوس/بازی حذف شده و از
  // این‌پس همه‌ی هدیه‌ها مستقیم روی balance واقعی اعمال می‌شوند؛ هر مبلغی که کاربرها قبلاً زیر عنوان
  // bonus_balance جمع کرده بودند (و دیگر هیچ جایی از کد به آن اضافه نمی‌کند) اینجا یک‌بار به balance
  // واقعی‌شان منتقل و bonus_balance صفر می‌شود تا هیچ پولی گم یا قفل نماند. چون شرط آن
  // «WHERE bonus_balance > 0» است، بعد از اولین اجرای موفق هیچ ردیفی دیگر مطابقت نمی‌دهد و اجراهای
  // بعدی (هر ری‌استارت) کاملاً بی‌اثرند. هیچ ستون یا جدولی (bonus_balance، referral_wagering_remaining،
  // bonus_withdrawals و ...) حذف نمی‌شود — فقط مقدار صفر می‌شود تا تاریخچه/امکان بررسی حفظ بماند.
  try {
    const migrated = await pool.query(
      `UPDATE users
          SET balance = balance + bonus_balance,
              bonus_balance = 0,
              referral_wagering_remaining = 0
        WHERE bonus_balance > 0`
    );
    if (migrated.rowCount > 0) {
      console.log(`✅ مهاجرت بونوسِ قدیمی: موجودیِ ${migrated.rowCount} کاربر به کیف پول واقعی منتقل شد.`);
    }
  } catch (e) { console.log('خطا در مهاجرت بونوسِ قدیمی به کیف پول:', e.message); }

  // مهاجرت/خودترمیمیِ رزرو برداشت (idempotent و غیرمخرب، در هر راه‌اندازی اجرا می‌شود): ستون
  // locked_withdraw_amount همیشه باید دقیقاً برابر مجموع درخواست‌های برداشتِ «در انتظار» (pending)
  // همان کاربر باشد — چه آن درخواست از قبلِ این رفع‌باگ ثبت شده باشد (داده‌ی قدیمی که قبلاً هیچ‌جا
  // رزرو نشده بود) چه از بعدش. چون این فقط از روی وضعیت واقعیِ خودِ wallet_requests بازمحاسبه
  // می‌شود (نه با += روی مقدار قبلی)، هربار که اجرا شود نتیجه‌ی یکسان و صحیح می‌دهد؛ هیچ مبلغی
  // دوبار رزرو/کسر نمی‌شود و balance واقعی اصلاً در این مهاجرت دست نمی‌خورد.
  try {
    await pool.query(`
      UPDATE users u SET locked_withdraw_amount = COALESCE(sub.total, 0)
      FROM (SELECT telegram_id, SUM(amount) AS total FROM wallet_requests WHERE type='withdraw' AND status='pending' GROUP BY telegram_id) sub
      WHERE u.telegram_id = sub.telegram_id AND u.locked_withdraw_amount IS DISTINCT FROM sub.total`
    );
    await pool.query(`
      UPDATE users SET locked_withdraw_amount = 0
      WHERE locked_withdraw_amount != 0
        AND telegram_id NOT IN (SELECT telegram_id FROM wallet_requests WHERE type='withdraw' AND status='pending')`
    );
  } catch (e) { console.log('خطا در همگام‌سازیِ رزرو برداشت:', e.message); }

  // --- تنظیمات پیش‌فرض ---
  // ⚠️ رفع باگ پایداری تنظیمات: قبلاً این INSERT با «ON CONFLICT DO UPDATE» در هر راه‌اندازیِ مجدد، همه‌ی
  // مقادیر تنظیم‌شده از پنل مدیریت (سقف روزانه‌ی نقره‌ای/طلایی، نرخ دلار، بونوس‌ها، عضویت اجباری، ...) را
  // به پیش‌فرض برمی‌گرداند. حالا فقط کلیدهای ناموجود درج می‌شوند و مقدار موجود دست‌نخورده می‌ماند.
  try {
    await pool.query(`
      INSERT INTO settings (key, value, updated_at) VALUES 
        ('usd_rate', '60000', NOW()),
        ('start_reaction', '🎉', NOW()),
        ('buy_margin', '10', NOW()),
        ('sell_margin', '10', NOW()),
        ('buy_mode', 'MANUAL', NOW()),
        ('sell_mode', 'MANUAL', NOW()),
        ('force_join_enabled', 'true', NOW()),
        ('min_withdraw', '100000', NOW()),
        ('withdraw_fee_type', 'none', NOW()),
        ('withdraw_fee_value', '0', NOW()),
        ('vpn_enabled', 'true', NOW()),
        ('vpn_visible', 'true', NOW()),
        ('vpn_max_free_attempts', '1', NOW()),
        ('vpn_invites_for_unlock', '2', NOW()),
        ('vpn_default_volume_gb', '5', NOW()),
        ('vpn_default_days', '30', NOW()),
        ('vpn_health_interval', '300', NOW()),
        ('vpn_failure_threshold', '3', NOW()),
        ('vpn_cooldown', '600', NOW()),
        ('bonus_first_purchase_active', 'false', NOW()),
        ('bonus_first_purchase_min_amount', '0', NOW()),
        ('bonus_first_purchase_gift', '0', NOW()),
        ('bonus_first_purchase_activated_at', NULL, NOW()),
        ('bonus_registration_active', 'false', NOW()),
        ('bonus_registration_gift', '0', NOW()),
        ('bonus_registration_activated_at', NULL, NOW()),
        ('bonus_referral_active', 'false', NOW()),
        ('bonus_referral_threshold', '1', NOW()),
        ('bonus_referral_gift', '0', NOW()),
        ('bonus_referral_percent_active', 'false', NOW()),
        ('bonus_referral_percent', '0', NOW()),
        ('referral_wagering_multiplier', '1', NOW()),
        ('gold_daily_limit', '10000000', NOW()),
        ('silver_daily_limit', '2000000', NOW()),
        ('bonus_referral_activated_at', NULL, NOW())
      ON CONFLICT (key) DO NOTHING
    `);
  } catch (e) { console.log('خطا در تنظیمات پیش‌فرض:', e.message); }

  // --- کانال پیش‌فرض ---
  // ⚠️ فقط «یک‌بار» (با پرچم در settings) درج می‌شود. قبلاً در هر راه‌اندازی، اگر مدیر این کانال را از پنل حذف
  // کرده بود دوباره ساخته می‌شد؛ در نتیجه گزینه‌ی «کانال و نرخ‌های آنلاین» هیچ‌وقت واقعاً پنهان نمی‌شد.
  // نصب‌های قبلی که از قبل هر کانالی دارند، فقط پرچم را می‌گیرند و چیزی درج نمی‌شود.
  try {
    const seeded = await getSetting('default_channel_seeded', null);
    if (!seeded) {
      const anyChannel = await pool.query('SELECT 1 FROM required_channels LIMIT 1');
      if (anyChannel.rows.length === 0) {
        await pool.query(
          `INSERT INTO required_channels (chat_id, invite_link, title, active, force_join_enabled) 
           VALUES ('-1003953090902', 'https://t.me/+DpU8DAaQei00YTFk', 'کانال اصلی', 1, 1)
           ON CONFLICT (chat_id) DO NOTHING`
        );
      }
      await setSetting('default_channel_seeded', '1');
    }
  } catch (e) { console.log('خطا در کانال پیش‌فرض:', e.message); }

  // --- محصولات پیش‌فرض ---
  const buyProducts = [
    { key: 'voucher', name: '🎫 یوووچر', min_amount: 1, price_type: 'usd', active: 1, hidden: 0 },
    { key: 'hotvoucher', name: '🎫 هات ووچر', min_amount: 50000, price_type: 'toman', active: 1, hidden: 0 },
    // ⚠️ باگ قبلی: این دو محصول با hidden:1 ساخته می‌شدند و در بخش خرید اصلاً دیده نمی‌شدند.
    // طبق تصمیم پروژه باید توی جدول باشند و در لیست خرید دیده شوند (اتصال API‌شان جداگانه و بعداً انجام می‌شود).
    { key: 'premium_voucher', name: '🎫 پریمیوم ووچر', min_amount: 100000, price_type: 'toman', active: 1, hidden: 0 },
    { key: 'ps_voucher', name: '🔵 پی‌اس ووچر', min_amount: 185081, price_type: 'toman', active: 1, hidden: 0 },
    { key: 'perfect_money', name: '💵 پرفکت مانی', min_amount: 1, price_type: 'usd', active: 0, hidden: 1 },
    { key: 'crypto_dollar', name: '💲 دلار (کریپتو)', min_amount: 10, price_type: 'usd', active: 0, hidden: 1 },
    { key: 'crypto_tron', name: '🪙 ترون (TRX)', min_amount: 100, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'crypto_ton', name: '💎 تون (TON)', min_amount: 100, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'telegram_stars', name: '⭐️ استارز تلگرام', min_amount: 50, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'telegram_gift_stars', name: '🎁 گیفت استارزی', min_amount: 100, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'telegram_gift_collection', name: '🎁 گیفت کلکسیونی', min_amount: 100, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'telegram_premium', name: '💎 پریمیوم تلگرام', min_amount: 50000, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'channel_boost', name: '🚀 بوست کانال', min_amount: 100000, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'post_reaction', name: '❤️ ری‌اکشن پست', min_amount: 500, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'post_view', name: '👁 بازدید پست', min_amount: 500, price_type: 'toman', active: 0, hidden: 1 },
    { key: 'virtual_number', name: '📱 شماره مجازی', min_amount: 50000, price_type: 'toman', active: 0, hidden: 1 }
  ];

  for (const p of buyProducts) {
    try {
      await pool.query(
        'INSERT INTO products (key, name, min_amount, price_type, active, hidden, created_at) VALUES ($1,$2,$3,$4,$5,$6,NOW()) ON CONFLICT (key) DO NOTHING',
        [p.key, p.name, p.min_amount, p.price_type, p.active, p.hidden]
      );
    } catch (e) {}
  }

  // هات ووچر طبق تصمیم کسب‌وکاری «قیمت آنلاین کامل» ندارد (حداقل خریدش مستقل/دستی از پنل می‌مونه،
  // چون زیر یک واحد هم قابل خریده) — ولی از این‌پس priceService یک فیلد قیمت زنده (hot_buy) برایش
  // دارد (اضافه‌شده در priceService.js)، پس خط «قیمت واحد» هم مثل بقیه محصولات نشان داده می‌شود.
  // (این خط روی نصب‌های قبلی هم اجرا می‌شود، نه فقط نصب تازه، چون ON CONFLICT بالا رکورد موجود را دست نمی‌زند)
  try { await pool.query("UPDATE products SET hide_price = 0 WHERE key = 'hotvoucher' AND hide_price = 1"); } catch (e) {}

  // فیکس باگ hidden روی نصب‌های قبلی (رکوردهایی که قبل از این فیکس با hidden=1 درج شده بودند)
  try {
    await pool.query(
      "UPDATE products SET hidden = 0, active = 1 WHERE key IN ('premium_voucher','ps_voucher') AND (hidden = 1 OR active = 0)"
    );
  } catch (e) {}

  // اصلاح املای «پرمیوم» → «پریمیوم» روی نصب‌های قبلی (فقط اگر هنوز همون نام قدیمی اشتباه ثبت شده باشد؛
  // اگر ادمین خودش از پنل اسم دیگه‌ای گذاشته باشه، این شرط فعال نمی‌شه و دست‌نخورده می‌مونه)
  try { await pool.query("UPDATE products SET name = '🎟 پریمیوم ووچر' WHERE key = 'premium_voucher' AND name = '🎟 پرمیوم ووچر'"); } catch (e) {}
  // درخواست مستقیم: برچسب دکمه‌های محصولات خرید با ایموجی جدید (هم در خرید، هم در فروش پایین‌تر)
  try { await pool.query("UPDATE products SET name = '🎫 یو ووچر' WHERE key = 'voucher'"); } catch (e) {}
  try { await pool.query("UPDATE products SET name = '🔥 هات ووچر' WHERE key = 'hotvoucher'"); } catch (e) {}
  try { await pool.query("UPDATE products SET name = '⚡️ پریمیوم ووچر' WHERE key = 'premium_voucher'"); } catch (e) {}
  try { await pool.query("UPDATE products SET name = '💎 پی اس ووچر' WHERE key = 'ps_voucher'"); } catch (e) {}
  try { await pool.query("UPDATE products SET name = '💎 پریمیوم تلگرام' WHERE key = 'telegram_premium' AND name = '💎 پرمیوم تلگرام'"); } catch (e) {}

  // coin_code برای اتصال uWallet — یو ووچر = UUSD (تأیید شده، کار می‌کنه)
  try { await pool.query("UPDATE products SET coin_code = 'UUSD' WHERE key = 'voucher' AND (coin_code IS NULL OR coin_code = '')"); } catch (e) {}
  // ✅ تأیید نهایی با تست واقعی curl توسط خود کاربر: اسم کوین دقیقاً «HotVoucher» (حروف مخلوط)
  // درسته — حدس قبلی این فایل («HOTVOUCHER» تمام‌بزرگ) اشتباه بود و اینجا خودش رو اصلاح می‌کنه.
  // (مشکل واقعی ۱۰۰۱۹/۱۰۰۲۹ ربطی به اسم کوین نداشت، سر مقدار amount بود — رفع شد تو exchangeEngine.js)
  try { await pool.query("UPDATE products SET coin_code = 'HotVoucher' WHERE key = 'hotvoucher' AND (coin_code IS NULL OR coin_code = '' OR coin_code = 'HOTVOUCHER')"); } catch (e) {}
  // یو/پریمیوم/پی‌اس ووچر قیمت آنلاین دارند و دیگه به نرخ دلار وابسته نیستند → price_type = تومان
  try { await pool.query("UPDATE products SET price_type = 'toman' WHERE key IN ('voucher','premium_voucher','ps_voucher') AND price_type = 'usd'"); } catch (e) {}

  const sellProducts = [
    { key: 'uvoucher', name: '🎟 یوووچر', unit_price: 173031, sample_code: 'USD-I2RV-FKQH-65BM-4CDE-JAZQ', active: 1 },
    { key: 'premiumvoucher', name: '🎟 پریمیوم ووچر', unit_price: 100000, sample_code: 'PSVouchers-1_28-PSV-7-77brrao0xo3llyu738e88qcdpdog', active: 1 },
    { key: 'psvoucher', name: '🔵 پی‌اس ووچر', unit_price: 100000, sample_code: 'PS-4KF8-92AD-7QPW-XM2L', active: 1 },
    // هات ووچر فروش هم طبق تصمیم پروژه باید فعال باشد (اتصال uWallet)
    { key: 'hotvoucher_sell', name: '🎟 هات ووچر', unit_price: 50000, sample_code: HOT_VOUCHER_SAMPLE, active: 1 },
    { key: 'perfect_money_sell', name: '💵 پرفکت مانی', unit_price: 60000, sample_code: 'PM-XXXX', active: 0 }
  ];

  for (const p of sellProducts) {
    try {
      await pool.query(
        'INSERT INTO sell_products (key, name, unit_price, sample_code, active, created_at) VALUES ($1,$2,$3,$4,$5,NOW()) ON CONFLICT (key) DO NOTHING',
        [p.key, p.name, p.unit_price, p.sample_code, p.active]
      );
    } catch (e) {}
  }

  // فیکس نصب‌های قبلی: فعال‌سازی فروش هات ووچر + coin_code برای اتصال uWallet
  try { await pool.query("UPDATE sell_products SET active = 1 WHERE key = 'hotvoucher_sell' AND active = 0"); } catch (e) {}
  try { await pool.query("UPDATE sell_products SET coin_code = 'UUSD' WHERE key = 'uvoucher' AND (coin_code IS NULL OR coin_code = '')"); } catch (e) {}
  // نمونه کد فروش هات ووچر روی نصب‌های قبلی: فقط اگر هنوز placeholder قدیمی است عوض می‌شود
  // (امن برای هر ری‌استارت، چون شرطش فقط روی مقدار قدیمی است)
  try { await pool.query("UPDATE sell_products SET sample_code = $1 WHERE key = 'hotvoucher_sell' AND sample_code = 'HOT-XXXX-XXXX'", [HOT_VOUCHER_SAMPLE]); } catch (e) {}

  // ⚠️ اصلاح نمونه‌کدهای یو ووچر و پریمیوم ووچر روی نصب‌های قبلی (مقادیر قبلی ساختگی/قدیمی بودند؛
  // مقادیر درست توسط خود کاربر با تست واقعی تأیید شد). فقط وقتی مقدار هنوز همون مقدار قدیمی اشتباهه
  // جایگزین می‌شه — اگر ادمین از پنل عوضش کرده باشه، دست‌نخورده می‌مونه.
  try { await pool.query("UPDATE sell_products SET sample_code = $1 WHERE key = 'uvoucher' AND sample_code = 'USD-7T3H-C2QG-P6YA-D4UW-XOIQ'", ['USD-I2RV-FKQH-65BM-4CDE-JAZQ']); } catch (e) {}
  try { await pool.query("UPDATE sell_products SET sample_code = $1 WHERE key = 'premiumvoucher' AND sample_code = 'PSVouchers-1_58-PSV-7-67brrac0xo2llpu738e33sftpdog'", ['PSVouchers-1_28-PSV-7-77brrao0xo3llyu738e88qcdpdog']); } catch (e) {}

  // اصلاح املای «پرمیوم» → «پریمیوم» برای محصول فروش روی نصب‌های قبلی
  try { await pool.query("UPDATE sell_products SET name = '🎟 پریمیوم ووچر' WHERE key = 'premiumvoucher' AND name = '🎟 پرمیوم ووچر'"); } catch (e) {}
  // همان درخواست، سمت فروش
  try { await pool.query("UPDATE sell_products SET name = '🎫 یو ووچر' WHERE key = 'uvoucher'"); } catch (e) {}
  try { await pool.query("UPDATE sell_products SET name = '🔥 هات ووچر' WHERE key = 'hotvoucher_sell'"); } catch (e) {}
  try { await pool.query("UPDATE sell_products SET name = '⚡️ پریمیوم ووچر' WHERE key = 'premiumvoucher'"); } catch (e) {}
  try { await pool.query("UPDATE sell_products SET name = '💎 پی اس ووچر' WHERE key = 'psvoucher'"); } catch (e) {}

  // متن قوانین جدید: فقط «یک‌بار» روی نصب‌های قبلی اعمال می‌شود (با پرچم در settings).
  // اگر هر بار اجرا می‌شد، هر ری‌استارت هر تغییری که ادمین روی متن قوانین داده بود را پاک می‌کرد.
  try {
    const applied = await getSetting('rules_text_v2_applied', null);
    if (!applied) {
      await pool.query("UPDATE bot_texts SET value = $1, updated_at = NOW() WHERE key = 'rulesText'", [RULES_TEXT]);
      await setSetting('rules_text_v2_applied', '1');
    }
  } catch (e) {}

  // ✅ همون تأیید نهایی بالا، برای سمت فروش
  try { await pool.query("UPDATE sell_products SET coin_code = 'HotVoucher' WHERE key = 'hotvoucher_sell' AND (coin_code IS NULL OR coin_code = '' OR coin_code = 'HOTVOUCHER')"); } catch (e) {}

  // --- متون پیش‌فرض bot_texts ---
  // توجه: این حلقه همیشه اجرا می‌شود (نه فقط وقتی جدول خالیه) چون هر INSERT با
  // ON CONFLICT (key) DO NOTHING محافظت شده؛ یعنی برای کلیدهای موجود کاملاً بی‌اثره،
  // ولی اگر بعداً کلید جدیدی به textDefaults.js اضافه شود (مثلاً برای یک ربات که از قبل
  // در حال اجراست و جدولش خالی نیست)، همان یک‌بار هم درج می‌شود و از قلم نمی‌افتد.
  try {
    const defaults = require('./textDefaults');
    for (const t of defaults) {
      await pool.query(
        'INSERT INTO bot_texts (key, category, value, description) VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO NOTHING',
        [t.key, t.category, t.value, t.description || '']
      );
    }
  } catch (e) { console.log('خطا در درج متون پیش‌فرض:', e.message); }

  console.log('✅ دیتابیس اولیه‌سازی شد');
}

// ==================== رزرو برداشت (رفع باگِ خرج دوباره‌ی موجودیِ در انتظار برداشت) ====================
// ⚠️ مشکل قبلی: هنگام ثبت درخواست برداشت فقط balance چک می‌شد، چیزی کم/رزرو نمی‌شد؛ موجودی کامل
// تا لحظه‌ی تأیید دستیِ ادمین (که معمولاً شبانه و دسته‌جمعی انجام می‌شود) همچنان قابل‌خرج می‌ماند.
// چون ادمین اغلب پول واقعی را قبل از زدن «تأیید» در ربات، دستی در بانک/Wise واریز می‌کند، کاربر
// می‌توانست در همین فاصله با همان موجودی خرید هم بکند. رفع ریشه‌ای: همان لحظه‌ی ثبت درخواست،
// مبلغ به‌صورت اتمیک از «موجودی قابل‌خرج» خارج و در locked_withdraw_amount رزرو می‌شود. موجودی
// قابل‌خرج همه‌جا = balance - locked_withdraw_amount (این رزرو با فاز بعدی: قفل بدهی/خسارت نیز
// جمع خواهد شد، بدون قفل دوباره‌ی یک مبلغ مشترک).

// ثبت درخواست برداشت: رزرو اتمیک (شرط AND (balance-locked)>=amount) + درج ردیف، در یک تراکنش.
// اگه موجودیِ واقعاً قابل‌خرج کافی نباشه، هیچ‌چیز رزرو/درج نمی‌شود (ok:false).
async function createWithdrawRequest(telegramId, { amount, cardNumber, trackingCode, commission = 0, payoutAmount = 0 }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // ⚠️ هماهنگی با فاز ۲ (قفل کامل موجودی/بدهی): همان AVAILABLE_BALANCE_EXPR که برای خرید
    // استفاده می‌شود اینجا هم شرط رزرو را می‌سازد — یعنی اگر موجودی به‌خاطر خسارت/قفل کامل
    // محدود شده باشد، درخواست برداشتِ جدید هم دقیقاً به همان اندازه محدود می‌شود، نه بیشتر.
    const reserve = await client.query(
      `UPDATE users SET locked_withdraw_amount = locked_withdraw_amount + $1
       WHERE telegram_id = $2 AND (${AVAILABLE_BALANCE_EXPR}) >= $1
       RETURNING balance, locked_withdraw_amount`,
      [amount, String(telegramId)]
    );
    if (reserve.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'insufficient_balance' };
    }
    const ins = await client.query(
      `INSERT INTO wallet_requests (telegram_id, type, amount, card_number, status, created_at, tracking_code, commission, payout_amount)
       VALUES ($1, 'withdraw', $2, $3, 'pending', NOW(), $4, $5, $6) RETURNING *`,
      [String(telegramId), amount, cardNumber, trackingCode, commission, payoutAmount]
    );
    await client.query('COMMIT');
    const row = reserve.rows[0];
    return {
      ok: true,
      request: ins.rows[0],
      availableAfter: Number(row.balance) - Number(row.locked_withdraw_amount)
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// رد درخواست برداشت: فقط اگه ردیف واقعاً هنوز pending باشه رد می‌شود (idempotent — کلیک دوباره
// بی‌اثر است) و مبلغ رزروشده دقیقاً به همون اندازه از locked_withdraw_amount آزاد می‌شود. برای
// درخواست‌های deposit رزروی برای آزادسازی وجود ندارد.
async function rejectWithdrawRequest(requestId, reason = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockRes = await client.query('SELECT * FROM wallet_requests WHERE id = $1 FOR UPDATE', [requestId]);
    const req = lockRes.rows[0];
    if (!req || req.status !== 'pending') {
      await client.query('ROLLBACK');
      return { ok: false, request: req || null };
    }
    const upd = await client.query(
      `UPDATE wallet_requests SET status='rejected', reject_reason=$2 WHERE id=$1 RETURNING *`,
      [requestId, reason]
    );
    if (req.type === 'withdraw') {
      await client.query(
        'UPDATE users SET locked_withdraw_amount = GREATEST(locked_withdraw_amount - $1, 0) WHERE telegram_id = $2',
        [req.amount, req.telegram_id]
      );
    }
    await client.query('COMMIT');
    return { ok: true, request: upd.rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// تأیید درخواست (واریز یا برداشت): claim اتمیک روی status='pending' (کلیک دوباره بی‌اثر است).
// برای واریز: balance اضافه می‌شود (مثل قبل). برای برداشت: رزرو قبلاً در لحظه‌ی ثبت درخواست کسر
// شده بود؛ اینجا فقط قطعی می‌شود — هم balance واقعی کم، هم locked_withdraw_amount آزاد، در یک
// شرط اتمیک (AND locked_withdraw_amount >= amount). اگه این شرط برقرار نبود (که اگه رزرو درست
// کار کرده باشه نباید پیش بیاد)، به‌جای کسرِ نادرست، تأیید انجام نمی‌شود و درخواست pending
// می‌ماند تا دستی بررسی شود — هرگز حالتِ «approved بدون کسر واقعی» ثبت نمی‌شود.
async function approveWalletRequest(requestId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      "UPDATE wallet_requests SET status='approved' WHERE id=$1 AND status='pending' RETURNING *",
      [requestId]
    );
    if (claim.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, request: null };
    }
    const req = claim.rows[0];
    if (req.type === 'deposit') {
      await client.query('UPDATE users SET balance = balance + $1 WHERE telegram_id = $2', [req.amount, req.telegram_id]);
    } else {
      // ⚠️ فاز ۲: اگه مدیر بعد از ثبتِ این درخواست، موجودیِ کاربر را کاملاً قفل کرده باشه
      // (balance_locked)، برداشت نباید نهایی بشه — قفل کامل یعنی توقف کامل، حتی برای
      // درخواست‌هایی که از قبل رزرو شده‌اند.
      const debit = await client.query(
        `UPDATE users SET balance = balance - $1, locked_withdraw_amount = GREATEST(locked_withdraw_amount - $1, 0)
         WHERE telegram_id = $2 AND locked_withdraw_amount >= $1 AND balance_locked = FALSE RETURNING balance`,
        [req.amount, req.telegram_id]
      );
      if (debit.rows.length === 0) {
        await client.query('ROLLBACK');
        console.error(`⚠️ ناسازگاریِ رزرو برداشت یا قفل کامل موجودی: wallet_request #${requestId} هنگام تأیید نهایی قابل‌کسر نبود — تأیید انجام نشد، وضعیت pending باقی ماند (نیاز به بررسی دستی: شاید موجودی کاربر قفل کامل شده).`);
        return { ok: false, request: req, inconsistent: true };
      }
    }
    await client.query('COMMIT');
    return { ok: true, request: req };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ==================== مسدودسازی حساب / قفل کامل موجودی / بدهی و خسارت ====================

// خلاصه‌ی مالیِ زنده‌ی یک کاربر — تنها مرجع برای نمایش «موجودی قابل‌خرج» در هرجای ربات
// (پروفایل، پیامِ ناکافی‌بودنِ موجودی در خرید/برداشت، پنل ادمین). عدد available همیشه با همان
// AVAILABLE_BALANCE_EXPR محاسبه می‌شود که خودِ شرط atomic در buy.js/createWithdrawRequest هم
// استفاده می‌کند — پس هیچ‌وقت چیزی که enforce می‌شود با چیزی که نمایش داده می‌شود فرق نمی‌کند.
async function getUserFinancialSummary(telegramId) {
  const res = await pool.query(
    `SELECT
       balance, locked_withdraw_amount, balance_locked,
       COALESCE((SELECT SUM(amount) FROM user_debts WHERE user_debts.telegram_id = users.telegram_id AND user_debts.status = 'active'), 0) AS debt_active,
       (${AVAILABLE_BALANCE_EXPR}) AS available
     FROM users WHERE telegram_id = $1`,
    [String(telegramId)]
  );
  const row = res.rows[0];
  if (!row) return null;
  const balance = Number(row.balance);
  const lockedWithdraw = Number(row.locked_withdraw_amount);
  const debtActive = Number(row.debt_active);
  return {
    balance,
    lockedWithdraw,
    balanceLocked: !!row.balance_locked,
    debtActive,
    debtLocked: Math.min(Math.max(balance - lockedWithdraw, 0), debtActive),
    remainingDebt: Math.max(0, debtActive - balance),
    available: Number(row.available)
  };
}

async function getActiveUserDebts(telegramId) {
  const res = await pool.query(
    `SELECT * FROM user_debts WHERE telegram_id = $1 AND status = 'active' ORDER BY created_at ASC`,
    [String(telegramId)]
  );
  return res.rows;
}

async function getAllUserDebts(telegramId) {
  const res = await pool.query(`SELECT * FROM user_debts WHERE telegram_id = $1 ORDER BY created_at DESC`, [String(telegramId)]);
  return res.rows;
}

// ثبت خسارت/بدهی جدید: درج پرونده‌ی خسارت + ثبت در سوابق مدیریتی، در یک تراکنش. کاربر هیچ
// پیامی دریافت نمی‌کند (طبق درخواست)؛ فقط وقتی به محدودیتِ ناشیِ از همین خسارت بخورد، دلیل را
// از طریق دکمه‌ی «مشاهده علت محدودیت موجودی» می‌بیند.
async function addUserDebt(telegramId, amount, reason, adminId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO user_debts (telegram_id, amount, reason, admin_id, status, created_at) VALUES ($1,$2,$3,$4,'active',NOW()) RETURNING *`,
      [String(telegramId), amount, reason, String(adminId)]
    );
    await client.query(
      `INSERT INTO admin_action_logs (admin_id, action, target_telegram_id, reason, created_at) VALUES ($1,'debt_add',$2,$3,NOW())`,
      [String(adminId), String(telegramId), reason]
    );
    await client.query('COMMIT');
    return ins.rows[0];
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// آزادسازیِ کنترل‌شده‌ی یک پرونده‌ی خسارت (بدون حذف سابقه‌اش — فقط status تغییر می‌کند).
// claim اتمیک روی status='active' یعنی کلیکِ دوباره روی «آزادسازی» بی‌اثر است.
async function releaseUserDebt(debtId, adminId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      `UPDATE user_debts SET status='released', released_at=NOW(), released_by=$2 WHERE id=$1 AND status='active' RETURNING *`,
      [debtId, String(adminId)]
    );
    if (claim.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false };
    }
    await client.query(
      `INSERT INTO admin_action_logs (admin_id, action, target_telegram_id, reason, created_at) VALUES ($1,'debt_release',$2,$3,NOW())`,
      [String(adminId), claim.rows[0].telegram_id, 'آزادسازی پرونده‌ی خسارت #' + debtId]
    );
    await client.query('COMMIT');
    return { ok: true, debt: claim.rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// مسدودسازی/رفع‌مسدودیِ کامل حساب. موجودی و سوابق مالی کاربر اصلاً دست‌خورده نمی‌شوند — این
// فقط is_blocked را عوض می‌کند؛ اجرای واقعیِ مسدودسازی (جلوگیری از هر تعامل) در میان‌افزار
// سراسریِ index.js است، نه اینجا.
async function setUserBlocked(telegramId, blocked, adminId, reason = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query('UPDATE users SET is_blocked=$1 WHERE telegram_id=$2 RETURNING *', [blocked, String(telegramId)]);
    if (upd.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false };
    }
    await client.query(
      `INSERT INTO admin_action_logs (admin_id, action, target_telegram_id, reason, created_at) VALUES ($1,$2,$3,$4,NOW())`,
      [String(adminId), blocked ? 'account_block' : 'account_unblock', String(telegramId), reason]
    );
    await client.query('COMMIT');
    return { ok: true, user: upd.rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// قفل/آزادسازیِ کامل موجودی (مستقل از مسدودسازی حساب). اجرای واقعیِ قفل در خودِ شرط اتمیکِ
// buy.js و createWithdrawRequest است (AVAILABLE_BALANCE_EXPR)، نه اینجا.
async function setBalanceLocked(telegramId, locked, adminId, reason = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query('UPDATE users SET balance_locked=$1 WHERE telegram_id=$2 RETURNING *', [locked, String(telegramId)]);
    if (upd.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false };
    }
    await client.query(
      `INSERT INTO admin_action_logs (admin_id, action, target_telegram_id, reason, created_at) VALUES ($1,$2,$3,$4,NOW())`,
      [String(adminId), locked ? 'balance_lock' : 'balance_unlock', String(telegramId), reason]
    );
    await client.query('COMMIT');
    return { ok: true, user: upd.rows[0] };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ==================== تشخیص حساب‌های تکراری/مرتبط (فاز ۳، بخش ۴) ====================
// فقط گزارش است — هیچ وضعیتی (مسدودسازی، رد احراز هویت) را خودکار تغییر نمی‌دهد؛ فقط لیستِ
// تطابق‌های احتمالی را برمی‌گرداند تا صدا‌زننده (registration.js) به ادمین هشدار بدهد.
// تطابقِ کد ملی و شماره کارت «قوی» در نظر گرفته می‌شوند؛ تطابقِ فقط-نام به‌تنهایی دلیل قطعی
// نیست (طبق سند) و به همین عنوان (weak) برمی‌گردد تا پیامِ هشدار این تفاوت را روشن کند.
async function findPotentialDuplicateAccounts(telegramId) {
  const user = await getUserById(telegramId);
  if (!user) return [];
  const matches = [];
  const addMatches = (rows, type, strength) => {
    rows.forEach((row) => matches.push({ type, strength, with: row }));
  };
  if (user.national_id) {
    const r = await pool.query(
      `SELECT telegram_id, full_name, national_id, card_number FROM users WHERE national_id = $1 AND telegram_id != $2`,
      [user.national_id, String(telegramId)]
    );
    addMatches(r.rows, 'national_id', 'strong');
  }
  if (user.card_number) {
    const r = await pool.query(
      `SELECT telegram_id, full_name, national_id, card_number FROM users WHERE card_number = $1 AND telegram_id != $2`,
      [user.card_number, String(telegramId)]
    );
    addMatches(r.rows, 'card_number', 'strong');
  }
  if (user.full_name) {
    const r = await pool.query(
      `SELECT telegram_id, full_name, national_id, card_number FROM users WHERE full_name = $1 AND telegram_id != $2`,
      [user.full_name, String(telegramId)]
    );
    addMatches(r.rows, 'full_name', 'weak');
  }
  return matches;
}

module.exports = {
  pool,
  AVAILABLE_BALANCE_EXPR,
  findPotentialDuplicateAccounts,
  getUser,
  getUserById,
  createUser,
  updateUser,
  getAllUsers,
  getBlockedBotUsers,
  getReferrals,
  getUserStats,
  getUserCards,
  getRequiredChannels,
  addChannel,
  updateChannel,
  deleteChannel,
  checkMembership,
  getSetting,
  setSetting,
  getUsdRate,
  getProducts,
  getProductByKey,
  addProduct,
  updateProduct,
  deleteProduct,
  getSellProducts,
  getSellProductByKey,
  addSellProduct,
  updateSellProduct,
  deleteSellProduct,
  getCoupon,
  useCoupon,
  addCoupon,
  deleteCoupon,
  getTickets,
  addTicket,
  updateTicket,
  initDb,
  logTransaction,
  getTransactionLogs,
  getApiSources,
  getAllApiSources,
  getApiSourceById,
  addApiSource,
  updateApiSource,
  deleteApiSource,
  getProductApiLinks,
  getAllProductApiLinks,
  addProductApiLink,
  updateProductApiLink,
  removeProductApiLink,
  getActiveApiForProduct,
  getApiChainForProduct,
  hardDeleteApiSource,
  hardDeleteProduct,
  countOrdersForProduct,
  hardDeleteSellProduct,
  countSellOrdersForProduct,
  setOrderFulfillment,
  getOrderByProviderTxId,
  setSellOrderFulfillment,
  setSellOrderPendingUwallet,
  bumpSellOrderPollFailure,
  revertSellOrderToManualReview,
  getPendingUwalletSellOrders,
  getSellOrderByProviderTxId,
  finalizeSellOrderUwallet,
  getWalletRequestByInvoiceId,
  finalizeGatewayDeposit,
  createWithdrawRequest,
  rejectWithdrawRequest,
  approveWalletRequest,
  getUserFinancialSummary,
  getActiveUserDebts,
  getAllUserDebts,
  addUserDebt,
  releaseUserDebt,
  setUserBlocked,
  setBalanceLocked,
  getVpnSubscription,
  createVpnSubscription,
  getAllBotTexts,
  getBotTextByKey,
  searchBotTexts,
  updateBotText,
  deleteBotText,
  getBotTextCategories,
  sendRatesToChannel,
  getAllAdmins,
  getAdmin,
  addAdmin,
  removeAdmin,
  updateAdminLevel,
  getAiConfig,
  setAiConfig,
  getAllAiConfig
};
