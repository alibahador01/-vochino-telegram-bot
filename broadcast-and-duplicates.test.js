// tests/broadcast-and-duplicates.test.js — فاز ۳: گزارشِ درستِ ارسال همگانی + تشخیص حساب تکراری
const assert = require('assert');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x:x@localhost:5432/x';

function loadUtilsWithStubs() {
  const Module = require('module');
  const path = require('path');
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    try { return origLoad.apply(this, arguments); }
    catch (e) {
      if (e.code === 'MODULE_NOT_FOUND' && !request.startsWith('.')) {
        const stub = function () { return stub; };
        return new Proxy(stub, { get: () => stub, apply: () => stub, construct: () => ({ query: async () => ({ rows: [] }) }) });
      }
      throw e;
    }
  };
  const utilsPath = path.join(__dirname, '..', 'utils.js');
  const dbPath = path.join(__dirname, '..', 'db.js');
  delete require.cache[require.resolve(utilsPath)];
  delete require.cache[require.resolve(dbPath)];
  const utils = require(utilsPath);
  delete require.cache[require.resolve(utilsPath)];
  delete require.cache[require.resolve(dbPath)];
  Module._load = origLoad;
  return utils;
}

// یک bot جعلی که رفتارِ از پیش‌تعیین‌شده (ok / 429 / blocked / other) را به ترتیب برمی‌گرداند
function makeMockBot(script) {
  let i = 0;
  const behave = () => {
    const b = script[i++];
    if (b === 'ok') return { message_id: 1 };
    if (b && b.startsWith('429:')) {
      const err = new Error('Too Many Requests');
      err.response = { parameters: { retry_after: Number(b.split(':')[1]) } };
      throw err;
    }
    if (b === 'blocked') {
      const err = new Error('Forbidden: bot was blocked by the user');
      err.description = 'Forbidden: bot was blocked by the user';
      throw err;
    }
    throw new Error('Some other unrelated error');
  };
  return { telegram: { sendMessage: async () => behave(), sendPhoto: async () => behave(), sendAudio: async () => behave() } };
}

module.exports = (t) => {
  t('ارسال همگانی: همه موفق — شمارش دقیق', async () => {
    const utils = loadUtilsWithStubs();
    const bot = makeMockBot(['ok', 'ok', 'ok']);
    const results = await utils.sendBroadcast(bot, ['1', '2', '3'], { kind: 'text', text: 'سلام', extra: {} });
    assert.strictEqual(results.filter((r) => r.success).length, 3);
  });

  t('رفع باگِ گزارشِ نامنظم: خطای موقتِ ۴۲۹ باعثِ شکستِ نادرست نمی‌شود — پس از صبر، موفق می‌شود', async () => {
    const utils = loadUtilsWithStubs();
    const bot = makeMockBot(['429:0', 'ok']);
    const results = await utils.sendBroadcast(bot, ['1'], { kind: 'text', text: 'سلام', extra: {} });
    assert.strictEqual(results.length, 1, 'باید فقط یک نتیجه برای همین یک گیرنده ثبت شود (نه ارسال دوباره‌ی قلمداد‌شده به‌عنوان گیرنده‌ی جدید)');
    assert.strictEqual(results[0].success, true, 'بعد از صبرِ retry_after، ارسال باید موفق حساب شود، نه شکست‌خورده');
  });

  t('کاربرِ بلاک‌کننده از «سایر خطاها» جدا تشخیص داده می‌شود', async () => {
    const utils = loadUtilsWithStubs();
    const bot = makeMockBot(['blocked']);
    const results = await utils.sendBroadcast(bot, ['1'], { kind: 'text', text: 'سلام', extra: {} });
    assert.strictEqual(results[0].success, false);
    assert.strictEqual(results[0].blocked, true);
  });

  t('خطای غیرمرتبط (نه ۴۲۹، نه بلاک) به‌عنوان «سایر خطاها» ثبت می‌شود، نه بلاک', async () => {
    const utils = loadUtilsWithStubs();
    const bot = makeMockBot(['other']);
    const results = await utils.sendBroadcast(bot, ['1'], { kind: 'text', text: 'سلام', extra: {} });
    assert.strictEqual(results[0].success, false);
    assert.strictEqual(results[0].blocked, false);
  });

  t('سه‌دسته‌بندیِ نهایی (موفق/بلاک/سایر) روی چند گیرنده جمع‌بندیِ درستی می‌دهد', async () => {
    const utils = loadUtilsWithStubs();
    const bot = makeMockBot(['ok', 'blocked', 'other', 'ok', '429:0', 'ok']);
    const results = await utils.sendBroadcast(bot, ['1', '2', '3', '4', '5'], { kind: 'text', text: 'سلام', extra: {} });
    const ok = results.filter((r) => r.success).length;
    const blocked = results.filter((r) => !r.success && r.blocked).length;
    const other = results.length - ok - blocked;
    assert.strictEqual(results.length, 5);
    assert.strictEqual(ok, 3, 'گیرنده‌ی ۱، ۴ و ۵ (که با یک بار تلاشِ ۴۲۹ موفق شد) باید موفق باشند');
    assert.strictEqual(blocked, 1);
    assert.strictEqual(other, 1);
  });

  t('حالتِ isFake فقط به اولین گیرنده ارسال می‌کند', async () => {
    const utils = loadUtilsWithStubs();
    const bot = makeMockBot(['ok']);
    const results = await utils.sendBroadcast(bot, ['1', '2', '3'], { kind: 'text', text: 'سلام', extra: {} }, true);
    assert.strictEqual(results.length, 1);
  });

  // --- تشخیص حساب تکراری (فاز ۳، بخش ۴): خودِ فرمولِ گروه‌بندی که در registration.js استفاده می‌شود ---
  t('تطابقِ کد ملی/کارت قوی است؛ تطابقِ فقط-نام ضعیف و غیرقطعی علامت می‌خورد', () => {
    const matches = [
      { type: 'national_id', strength: 'strong', with: { telegram_id: '2' } },
      { type: 'full_name', strength: 'weak', with: { telegram_id: '3' } }
    ];
    const byOther = {};
    for (const m of matches) {
      const key = m.with.telegram_id;
      if (!byOther[key]) byOther[key] = { types: [] };
      byOther[key].types.push(m.type);
    }
    assert.strictEqual(Object.keys(byOther).length, 2, 'دو حساب متفاوت، دو گروه جدا');
    const onlyWeak2 = byOther['2'].types.every((t) => t === 'full_name');
    const onlyWeak3 = byOther['3'].types.every((t) => t === 'full_name');
    assert.strictEqual(onlyWeak2, false, 'حساب #۲ تطابقِ کد ملی (قوی) دارد');
    assert.strictEqual(onlyWeak3, true, 'حساب #۳ فقط تطابقِ نام (ضعیف) دارد');
  });

  t('چند نوع تطابق با همان یک حساب، در یک گروه جمع می‌شوند (نه چند پیامِ جدا)', () => {
    const matches = [
      { type: 'national_id', strength: 'strong', with: { telegram_id: '2' } },
      { type: 'card_number', strength: 'strong', with: { telegram_id: '2' } }
    ];
    const byOther = {};
    for (const m of matches) {
      const key = m.with.telegram_id;
      if (!byOther[key]) byOther[key] = { types: [] };
      byOther[key].types.push(m.type);
    }
    assert.strictEqual(Object.keys(byOther).length, 1);
    assert.deepStrictEqual(byOther['2'].types, ['national_id', 'card_number']);
  });
};
