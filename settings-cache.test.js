// tests/settings-cache.test.js — فاز ۵: کشِ سبکِ getSetting/setSetting
const assert = require('assert');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x:x@localhost:5432/x';

function makeFakeDb(seedSettings) {
  const settings = { ...seedSettings };
  let queryCount = 0;
  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('SELECT value FROM settings WHERE key = $1')) {
        queryCount += 1;
        const v = settings[params[0]];
        return { rows: v !== undefined ? [{ value: v }] : [] };
      }
      if (s.startsWith('INSERT INTO settings')) {
        settings[params[0]] = params[1];
        return {};
      }
      throw new Error('UNMOCKED SQL IN TEST: ' + s);
    },
    release() {},
  };
  return {
    getQueryCount: () => queryCount,
    pgStub: { Pool: function Pool() { return { connect: async () => client, query: client.query, on() {} }; } },
  };
}

function loadDbWithFakePg(fakePg) {
  const Module = require('module');
  const path = require('path');
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'pg') return fakePg;
    try { return origLoad.apply(this, arguments); }
    catch (e) {
      if (e.code === 'MODULE_NOT_FOUND' && !request.startsWith('.')) {
        const stub = function () { return stub; };
        return new Proxy(stub, { get: () => stub, apply: () => stub, construct: () => ({}) });
      }
      throw e;
    }
  };
  const dbPath = path.join(__dirname, '..', 'db.js');
  delete require.cache[require.resolve(dbPath)];
  const db = require(dbPath);
  delete require.cache[require.resolve(dbPath)];
  Module._load = origLoad;
  return db;
}

module.exports = (t) => {
  t('خواندنِ تکراریِ یک تنظیم در بازه‌ی کش فقط یک‌بار واقعاً به دیتابیس می‌رود', async () => {
    const fake = makeFakeDb({ withdraw_fee_value: '10000' });
    const db = loadDbWithFakePg(fake.pgStub);
    const v1 = await db.getSetting('withdraw_fee_value', '0');
    const v2 = await db.getSetting('withdraw_fee_value', '0');
    const v3 = await db.getSetting('withdraw_fee_value', '0');
    assert.strictEqual(v1, '10000');
    assert.strictEqual(v2, '10000');
    assert.strictEqual(v3, '10000');
    assert.strictEqual(fake.getQueryCount(), 1, 'سه خواندنِ پشت‌سرهم باید فقط یک کوئریِ واقعی بزند');
  });

  t('setSetting بلافاصله کش را باطل می‌کند — تغییرِ ادمین بدون تأخیر اعمال می‌شود', async () => {
    const fake = makeFakeDb({ silver_daily_limit: '2000000' });
    const db = loadDbWithFakePg(fake.pgStub);
    const before = await db.getSetting('silver_daily_limit', '0');
    assert.strictEqual(before, '2000000');
    await db.setSetting('silver_daily_limit', '3000000');
    const after = await db.getSetting('silver_daily_limit', '0');
    assert.strictEqual(after, '3000000', 'باید فوراً مقدارِ جدید را ببیند، نه مقدارِ کش‌شده‌ی قدیمی را تا پایانِ TTL');
  });

  t('مقدارِ پیش‌فرض برای کلیدی که اصلاً ثبت نشده، درست برمی‌گردد و کش هم خراب نمی‌شود', async () => {
    const fake = makeFakeDb({});
    const db = loadDbWithFakePg(fake.pgStub);
    const v = await db.getSetting('not_set_key', 'DEFAULT');
    assert.strictEqual(v, 'DEFAULT');
    const v2 = await db.getSetting('not_set_key', 'DEFAULT');
    assert.strictEqual(v2, 'DEFAULT');
    assert.strictEqual(fake.getQueryCount(), 1);
  });
};
