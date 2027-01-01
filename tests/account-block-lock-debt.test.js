// tests/account-block-lock-debt.test.js — فاز ۲: مسدودسازی حساب، قفل کامل موجودی، بدهی/خسارت
const assert = require('assert');
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x:x@localhost:5432/x';

// محاسبه‌ی «موجودیِ واقعاً قابل‌خرج» — دقیقاً همان فرمولِ AVAILABLE_BALANCE_EXPR در db.js:
// GREATEST(0, (balance-lockedWithdraw) - LEAST(GREATEST(balance-lockedWithdraw,0), activeDebt)), یا
// صفر اگر balance_locked باشد.
function computeAvailable(user, activeDebtSum) {
  if (user.balance_locked) return 0;
  const diff = Number(user.balance) - Number(user.locked_withdraw_amount);
  const lockable = Math.min(Math.max(diff, 0), activeDebtSum);
  return Math.max(0, diff - lockable);
}

function makeFakeDb(seedUsers) {
  let users = JSON.parse(JSON.stringify(seedUsers));
  let requests = [];
  let debts = [];
  const logs = [];
  let nextReqId = 1;
  let nextDebtId = 1;
  let snapshot = null;

  function findUser(tid) { return users.find((u) => u.telegram_id === String(tid)); }
  function activeDebtSum(tid) {
    return debts.filter((d) => d.telegram_id === String(tid) && d.status === 'active').reduce((s, d) => s + Number(d.amount), 0);
  }
  function norm(sql) { return sql.replace(/\s+/g, ' ').trim(); }

  const client = {
    async query(sql, params = []) {
      const s = norm(sql);
      if (s === 'BEGIN') { snapshot = { users: JSON.parse(JSON.stringify(users)), requests: JSON.parse(JSON.stringify(requests)), debts: JSON.parse(JSON.stringify(debts)) }; return {}; }
      if (s === 'COMMIT') { snapshot = null; return {}; }
      if (s === 'ROLLBACK') { users = snapshot.users; requests = snapshot.requests; debts = snapshot.debts; snapshot = null; return {}; }

      // --- خلاصه‌ی مالی (getUserFinancialSummary) ---
      if (s.startsWith('SELECT balance, locked_withdraw_amount, balance_locked')) {
        const u = findUser(params[0]);
        if (!u) return { rows: [] };
        return { rows: [{ balance: u.balance, locked_withdraw_amount: u.locked_withdraw_amount, balance_locked: u.balance_locked, debt_active: activeDebtSum(params[0]), available: computeAvailable(u, activeDebtSum(params[0])) }] };
      }

      // --- رزروِ برداشت (createWithdrawRequest) ---
      if (s.startsWith('UPDATE users SET locked_withdraw_amount = locked_withdraw_amount + $1')) {
        const [amount, tid] = params;
        const u = findUser(tid);
        if (u && computeAvailable(u, activeDebtSum(tid)) >= Number(amount)) {
          u.locked_withdraw_amount = Number(u.locked_withdraw_amount) + Number(amount);
          return { rows: [{ balance: u.balance, locked_withdraw_amount: u.locked_withdraw_amount }] };
        }
        return { rows: [] };
      }
      if (s.startsWith('INSERT INTO wallet_requests')) {
        const [tid, amount, card, track, commission, payout] = params;
        const row = { id: nextReqId++, telegram_id: String(tid), type: 'withdraw', amount: Number(amount), card_number: card, status: 'pending', tracking_code: track, commission, payout_amount: payout };
        requests.push(row);
        return { rows: [row] };
      }
      if (s.startsWith('SELECT * FROM wallet_requests WHERE id = $1 FOR UPDATE')) {
        const row = requests.find((r) => r.id === Number(params[0]));
        return { rows: row ? [row] : [] };
      }
      if (s.startsWith("UPDATE wallet_requests SET status='approved' WHERE id=$1 AND status='pending'")) {
        const row = requests.find((r) => r.id === Number(params[0]) && r.status === 'pending');
        if (!row) return { rows: [] };
        row.status = 'approved';
        return { rows: [row] };
      }
      // تأیید نهاییِ برداشت — باید balance_locked را هم رعایت کند
      if (s.includes('balance = balance - $1, locked_withdraw_amount = GREATEST(locked_withdraw_amount - $1, 0)')) {
        const [amount, tid] = params;
        const u = findUser(tid);
        if (u && Number(u.locked_withdraw_amount) >= Number(amount) && !u.balance_locked) {
          u.balance = Number(u.balance) - Number(amount);
          u.locked_withdraw_amount = Number(u.locked_withdraw_amount) - Number(amount);
          return { rows: [{ balance: u.balance }] };
        }
        return { rows: [] };
      }

      // --- خسارت/بدهی ---
      if (s.startsWith('INSERT INTO user_debts')) {
        const [tid, amount, reason, adminId] = params;
        const row = { id: nextDebtId++, telegram_id: String(tid), amount: Number(amount), reason, admin_id: String(adminId), status: 'active', created_at: new Date() };
        debts.push(row);
        return { rows: [row] };
      }
      if (s.startsWith("UPDATE user_debts SET status='released'")) {
        const [debtId, releasedBy] = params;
        const row = debts.find((d) => d.id === Number(debtId) && d.status === 'active');
        if (!row) return { rows: [] };
        row.status = 'released'; row.released_by = String(releasedBy); row.released_at = new Date();
        return { rows: [row] };
      }
      if (s.startsWith('SELECT * FROM user_debts WHERE telegram_id = $1 AND status = \'active\'')) {
        return { rows: debts.filter((d) => d.telegram_id === String(params[0]) && d.status === 'active') };
      }

      // --- مسدودسازی حساب / قفل موجودی ---
      if (s.startsWith('UPDATE users SET is_blocked=$1 WHERE telegram_id=$2')) {
        const [blocked, tid] = params;
        const u = findUser(tid);
        if (!u) return { rows: [] };
        u.is_blocked = blocked;
        return { rows: [u] };
      }
      if (s.startsWith('UPDATE users SET balance_locked=$1 WHERE telegram_id=$2')) {
        const [locked, tid] = params;
        const u = findUser(tid);
        if (!u) return { rows: [] };
        u.balance_locked = locked;
        return { rows: [u] };
      }

      // --- لاگ ادمین (محتوا تست نمی‌شود، فقط نباید throw کند) ---
      if (s.startsWith('INSERT INTO admin_action_logs')) { logs.push(params); return { rows: [] }; }

      throw new Error('UNMOCKED SQL IN TEST: ' + s);
    },
    release() {},
  };

  return {
    getUser: (tid) => findUser(tid),
    getLogs: () => logs,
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
  t('مثال سند — خسارت ۷۰۰ هزار با موجودی ۱ میلیون: ۷۰۰ قفل، ۳۰۰ قابل‌خرج', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 1000000, locked_withdraw_amount: 0, balance_locked: false, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    await db.addUserDebt('1', 700000, 'خسارت ناشی از کلاهبرداری در سفارش ۱۲۳', '8231962200');
    const fin = await db.getUserFinancialSummary('1');
    assert.strictEqual(fin.debtActive, 700000);
    assert.strictEqual(fin.debtLocked, 700000);
    assert.strictEqual(fin.remainingDebt, 0);
    assert.strictEqual(fin.available, 300000);
  });

  t('مثال سند — خسارت ۷۰۰ هزار با موجودی ۲۰۰ هزار: صفر قابل‌خرج، ۵۰۰ هزار مانده بدهی', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 200000, locked_withdraw_amount: 0, balance_locked: false, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    await db.addUserDebt('1', 700000, 'خسارت', '8231962200');
    const fin = await db.getUserFinancialSummary('1');
    assert.strictEqual(fin.available, 0);
    assert.strictEqual(fin.remainingDebt, 500000);
  });

  t('چند پرونده‌ی خسارت جداگانه، جمعِ بازشان درست محاسبه می‌شود', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 1000000, locked_withdraw_amount: 0, balance_locked: false, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    await db.addUserDebt('1', 300000, 'پرونده ۱', '8231962200');
    await db.addUserDebt('1', 250000, 'پرونده ۲', '8231962200');
    const fin = await db.getUserFinancialSummary('1');
    assert.strictEqual(fin.debtActive, 550000);
    assert.strictEqual(fin.available, 450000);
  });

  t('آزادسازیِ خسارت، آن را از جمعِ فعال خارج می‌کند (بدون حذف سابقه) و دوباره‌کاری idempotent است', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 1000000, locked_withdraw_amount: 0, balance_locked: false, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    const debt = await db.addUserDebt('1', 700000, 'خسارت', '8231962200');
    let fin = await db.getUserFinancialSummary('1');
    assert.strictEqual(fin.available, 300000);

    const rel1 = await db.releaseUserDebt(debt.id, '8231962200');
    assert.strictEqual(rel1.ok, true);
    fin = await db.getUserFinancialSummary('1');
    assert.strictEqual(fin.available, 1000000, 'پس از آزادسازی، کل موجودی دوباره قابل‌خرج است');

    const rel2 = await db.releaseUserDebt(debt.id, '8231962200');
    assert.strictEqual(rel2.ok, false, 'آزادسازیِ دوباره‌ی همان پرونده باید بی‌اثر باشد');
  });

  t('قفل کامل موجودی، موجودیِ قابل‌خرج را صفر می‌کند — صرف‌نظر از خسارت یا رزرو برداشت', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 1000000, locked_withdraw_amount: 0, balance_locked: false, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    let fin = await db.getUserFinancialSummary('1');
    assert.strictEqual(fin.available, 1000000);
    await db.setBalanceLocked('1', true, '8231962200', 'بررسی تخلف');
    fin = await db.getUserFinancialSummary('1');
    assert.strictEqual(fin.available, 0);
    await db.setBalanceLocked('1', false, '8231962200', null);
    fin = await db.getUserFinancialSummary('1');
    assert.strictEqual(fin.available, 1000000, 'پس از آزادسازیِ قفل، موجودی دوباره کامل قابل‌خرج است');
  });

  t('با قفل کامل موجودی، ثبت درخواست برداشتِ جدید رد می‌شود', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 1000000, locked_withdraw_amount: 0, balance_locked: true, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    const r = await db.createWithdrawRequest('1', { amount: 100000, cardNumber: '...', trackingCode: 'VOC-1' });
    assert.strictEqual(r.ok, false);
  });

  t('با خسارتِ فعال، سقفِ رزروِ برداشت هم به همان اندازه محدود می‌شود', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 1000000, locked_withdraw_amount: 0, balance_locked: false, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    await db.addUserDebt('1', 700000, 'خسارت', '8231962200');
    const over = await db.createWithdrawRequest('1', { amount: 400000, cardNumber: '...', trackingCode: 'VOC-1' });
    assert.strictEqual(over.ok, false, 'برداشتِ بیش از موجودیِ قابل‌استفاده (۳۰۰ هزار) نباید رزرو شود');
    const ok = await db.createWithdrawRequest('1', { amount: 300000, cardNumber: '...', trackingCode: 'VOC-2' });
    assert.strictEqual(ok.ok, true);
  });

  t('اگر بین ثبت و تأیید، موجودی کاملاً قفل شود، تأیید نهاییِ برداشت انجام نمی‌شود', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 1000000, locked_withdraw_amount: 0, balance_locked: false, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    const created = await db.createWithdrawRequest('1', { amount: 300000, cardNumber: '...', trackingCode: 'VOC-1' });
    assert.strictEqual(created.ok, true);
    await db.setBalanceLocked('1', true, '8231962200', 'بررسیِ فوری');
    const appr = await db.approveWalletRequest(created.request.id);
    assert.strictEqual(appr.ok, false);
    assert.strictEqual(appr.inconsistent, true);
  });

  t('مسدودسازی/رفعِ حساب: toggle صحیح و idempotent', async () => {
    const fake = makeFakeDb([{ telegram_id: '1', balance: 500000, locked_withdraw_amount: 0, balance_locked: false, is_blocked: false }]);
    const db = loadDbWithFakePg(fake.pgStub);
    const b1 = await db.setUserBlocked('1', true, '8231962200', 'شکایتِ کاربر دیگر');
    assert.strictEqual(b1.ok, true);
    assert.strictEqual(fake.getUser('1').is_blocked, true);
    const b2 = await db.setUserBlocked('1', false, '8231962200', null);
    assert.strictEqual(b2.ok, true);
    assert.strictEqual(fake.getUser('1').is_blocked, false);
    // موجودی/سوابق مالی هرگز نباید با مسدودسازی تغییر کند
    assert.strictEqual(fake.getUser('1').balance, 500000);
  });

  t('میان‌افزارِ سراسریِ مسدودسازی: کاربرِ مسدود هیچ هندلری اجرا نمی‌کند، ادمین هرگز مسدود نمی‌شود', async () => {
    // شبیه‌سازیِ سبکِ منطقِ میان‌افزارِ index.js بدون نیاز به Telegraf واقعی
    const ADMIN_IDS = [8231962200];
    async function blockMiddleware(user, fromId, next) {
      if (ADMIN_IDS.map(Number).includes(Number(fromId))) return next();
      if (user && user.is_blocked) return 'BLOCKED_MESSAGE_SHOWN';
      return next();
    }
    let nextCalled = false;
    const next = () => { nextCalled = true; return 'NEXT_HANDLER_RAN'; };

    nextCalled = false;
    const r1 = await blockMiddleware({ is_blocked: true }, '999', next);
    assert.strictEqual(r1, 'BLOCKED_MESSAGE_SHOWN');
    assert.strictEqual(nextCalled, false, 'برای کاربر مسدود، هیچ هندلر دیگری نباید اجرا شود');

    nextCalled = false;
    const r2 = await blockMiddleware({ is_blocked: true }, '8231962200', next);
    assert.strictEqual(r2, 'NEXT_HANDLER_RAN');
    assert.strictEqual(nextCalled, true, 'ادمین حتی اگر is_blocked=true داشته باشد، هرگز مسدود نمی‌شود');

    nextCalled = false;
    const r3 = await blockMiddleware({ is_blocked: false }, '999', next);
    assert.strictEqual(r3, 'NEXT_HANDLER_RAN');
    assert.strictEqual(nextCalled, true, 'کاربر غیرمسدود باید عادی ادامه پیدا کند');
  });
};
