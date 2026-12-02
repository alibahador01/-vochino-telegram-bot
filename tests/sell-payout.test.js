// tests/sell-payout.test.js — مبلغ پرداختی فروش همیشه باید تومان صحیح باشد (ستون users.balance INTEGER است)
const assert = require('assert');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x:x@localhost:5432/x';
// تست بدون نیاز به دیتابیس/نصب پکیج: پکیج‌های نصب‌نشده (pg و ...) با stub جایگزین می‌شوند
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  try { return origLoad.apply(this, arguments); }
  catch (e) {
    if (e.code === 'MODULE_NOT_FOUND' && !request.startsWith('.')) {
      const stub = function () { return stub; };
      return new Proxy(stub, { get: (_, k) => (k === 'Pool' ? function () { return { on() {}, query: async () => ({ rows: [] }) }; } : stub), apply: () => stub, construct: () => ({}) });
    }
    throw e;
  }
};
const { calculateSellPayout } = require('../exchangeEngine');
Module._load = origLoad;

module.exports = (t) => {
  t('payout اعشاری گرد به پایین می‌شود (۲۸۰۳۷.۳ → ۲۸۰۳۷)', () => {
    const r = calculateSellPayout(28037.3, { commission_type: 'none', commission_value: 0 });
    assert.strictEqual(r.payout, 28037);
    assert.ok(Number.isInteger(r.payout));
  });
  t('payout با کارمزد درصدی همیشه صحیح است', () => {
    const r = calculateSellPayout(91121.4525, { commission_type: 'percentage', commission_value: 2 });
    assert.ok(Number.isInteger(r.payout));
    assert.ok(r.payout <= 91121.4525 - r.commission);
  });
  t('ورودی نامعتبر → صفر (هیچ واریز حدسی)', () => {
    assert.strictEqual(calculateSellPayout(NaN, {}).payout, 0);
    assert.strictEqual(calculateSellPayout(-5, {}).payout, 0);
  });
};
