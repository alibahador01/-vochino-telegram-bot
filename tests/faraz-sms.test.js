// tests/faraz-sms.test.js
// تست farazSms.js (کلاینت ارسال پیامک پترن کد تأیید) — بدون شبکه‌ی واقعی: global.fetch موقتاً با
// یک mock جایگزین می‌شود و بعد از هر تست به حالت اصلی برمی‌گردد. چون sendOtpPatternSms یک تابع
// async است، تست‌های این فایل Promise برمی‌گردانند (نگاه کن به تغییر tests/run.js برای پشتیبانی از
// تست‌های async).
//
// ⚠️ متغیرهای محیطی FARAZSMS_* هیچ‌وقت در کد Hardcode نشده‌اند (طبق سند فنی)؛ این تست‌ها خودشان
// این متغیرها را قبل از هر سناریو موقتاً تنظیم/پاک می‌کنند و در finally به مقدار اصلی برمی‌گردانند
// تا هیچ تست دیگری در همین پردازش تحت تأثیر قرار نگیرد.
const assert = require('assert');
const { sendOtpPatternSms, maskPhoneForLog } = require('../farazSms');

const ORIGINAL_ENV = {
  FARAZSMS_API_KEY: process.env.FARAZSMS_API_KEY,
  FARAZSMS_PATTERN_CODE: process.env.FARAZSMS_PATTERN_CODE,
  FARAZSMS_BASE_URL: process.env.FARAZSMS_BASE_URL
};
const ORIGINAL_FETCH = global.fetch;
const ORIGINAL_SET_TIMEOUT = global.setTimeout;

function restoreEnv() {
  for (const key of Object.keys(ORIGINAL_ENV)) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
}

function setEnv({ apiKey, patternCode, baseUrl } = {}) {
  if (apiKey === undefined) delete process.env.FARAZSMS_API_KEY;
  else process.env.FARAZSMS_API_KEY = apiKey;
  if (patternCode === undefined) delete process.env.FARAZSMS_PATTERN_CODE;
  else process.env.FARAZSMS_PATTERN_CODE = patternCode;
  if (baseUrl === undefined) delete process.env.FARAZSMS_BASE_URL;
  else process.env.FARAZSMS_BASE_URL = baseUrl;
}

// setTimeout واقعی را موقتاً بی‌اثر می‌کند (callback را فوری صدا می‌زند) تا تست‌های retry/backoff
// چند صد میلی‌ثانیه واقعی صبر نکنند؛ منطق صحیح retry (تعداد تلاش‌ها/شرط‌ها) دست‌نخورده باقی می‌ماند.
function withFastTimers(fn) {
  global.setTimeout = (cb) => { cb(); return 0; };
  return Promise.resolve()
    .then(fn)
    .finally(() => { global.setTimeout = ORIGINAL_SET_TIMEOUT; });
}

function fakeFetchResponse({ status = 200, body = {} } = {}) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text
  };
}

module.exports = function run(t) {
  t('maskPhoneForLog فقط ۴ رقم اول و ۴ رقم آخر را نشان می‌دهد (مثل 0912***6789)', () => {
    assert.strictEqual(maskPhoneForLog('09123456789'), '0912***6789');
  });

  t('maskPhoneForLog برای ورودی خیلی کوتاه/خراب کرش نمی‌کند', () => {
    assert.strictEqual(maskPhoneForLog(''), '•••');
    assert.strictEqual(maskPhoneForLog(null), '•••');
    assert.strictEqual(maskPhoneForLog('123'), '•••');
  });

  t('نبودن FARAZSMS_API_KEY → خطای پیکربندی واضح، بدون هیچ تلاش شبکه‌ای', async () => {
    setEnv({ patternCode: 'PATTERN123' }); // apiKey عمداً ست نمی‌شود
    let fetchCalled = false;
    global.fetch = async () => { fetchCalled = true; return fakeFetchResponse(); };
    try {
      await assert.rejects(
        () => sendOtpPatternSms('09123456789', '123456'),
        (err) => err.message.includes('FARAZSMS_API_KEY')
      );
      assert.strictEqual(fetchCalled, false, 'بدون کلید API نباید هیچ درخواست شبکه‌ای فرستاده شود');
    } finally {
      restoreEnv();
      global.fetch = ORIGINAL_FETCH;
    }
  });

  t('نبودن FARAZSMS_PATTERN_CODE → خطای پیکربندی واضح، بدون هیچ تلاش شبکه‌ای', async () => {
    setEnv({ apiKey: 'KEY123' }); // patternCode عمداً ست نمی‌شود
    let fetchCalled = false;
    global.fetch = async () => { fetchCalled = true; return fakeFetchResponse(); };
    try {
      await assert.rejects(
        () => sendOtpPatternSms('09123456789', '123456'),
        (err) => err.message.includes('FARAZSMS_PATTERN_CODE')
      );
      assert.strictEqual(fetchCalled, false);
    } finally {
      restoreEnv();
      global.fetch = ORIGINAL_FETCH;
    }
  });

  t('درخواست موفق: آدرس، هدرها و بدنه‌ی درخواست دقیقاً طبق سند فنی ساخته می‌شوند', async () => {
    setEnv({ apiKey: 'MY_KEY', patternCode: 'MY_PATTERN', baseUrl: 'https://api.iranpayamak.com' });
    let captured = null;
    global.fetch = async (url, options) => {
      captured = { url, options };
      return fakeFetchResponse({ status: 200, body: { ok: true } });
    };
    try {
      const result = await sendOtpPatternSms('09123456789', '042317');
      assert.strictEqual(result.success, true);
      assert.strictEqual(captured.url, 'https://api.iranpayamak.com/ws/v1/sms/pattern');
      assert.strictEqual(captured.options.method, 'POST');
      assert.strictEqual(captured.options.headers['Api-Key'], 'MY_KEY');
      assert.strictEqual(captured.options.headers['Content-Type'], 'application/json');
      const body = JSON.parse(captured.options.body);
      assert.deepStrictEqual(body, {
        code: 'MY_PATTERN',
        recipient: '09123456789',
        attributes: { code: '042317' },
        line_number: '90008361',
        number_format: 'english'
      });
    } finally {
      restoreEnv();
      global.fetch = ORIGINAL_FETCH;
    }
  });

  t('خطای 4xx (مثلاً کلید نامعتبر) هیچ‌وقت retry نمی‌خورد — فقط یک درخواست فرستاده می‌شود', async () => {
    setEnv({ apiKey: 'BAD_KEY', patternCode: 'P' });
    let calls = 0;
    global.fetch = async () => { calls += 1; return fakeFetchResponse({ status: 401, body: { message: 'Invalid Api-Key' } }); };
    try {
      const result = await sendOtpPatternSms('09123456789', '123456');
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.httpStatus, 401);
      assert.strictEqual(calls, 1, 'خطای 4xx نباید retry بخورد');
    } finally {
      restoreEnv();
      global.fetch = ORIGINAL_FETCH;
    }
  });

  t('خطای 5xx موقت: بعد از یک شکست، تلاش دوم موفق می‌شود (retry با موفقیت)', () => withFastTimers(async () => {
    setEnv({ apiKey: 'K', patternCode: 'P' });
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      if (calls === 1) return fakeFetchResponse({ status: 500, body: { message: 'Internal Error' } });
      return fakeFetchResponse({ status: 200, body: { ok: true } });
    };
    try {
      const result = await sendOtpPatternSms('09123456789', '123456');
      assert.strictEqual(result.success, true);
      assert.strictEqual(calls, 2);
    } finally {
      restoreEnv();
      global.fetch = ORIGINAL_FETCH;
    }
  }));

  t('خطای 5xx مداوم: دقیقاً ۲ تلاش مجدد (در مجموع ۳ درخواست) و در نهایت شکست گزارش می‌شود', () => withFastTimers(async () => {
    setEnv({ apiKey: 'K', patternCode: 'P' });
    let calls = 0;
    global.fetch = async () => { calls += 1; return fakeFetchResponse({ status: 503, body: { message: 'Service Unavailable' } }); };
    try {
      const result = await sendOtpPatternSms('09123456789', '123456');
      assert.strictEqual(result.success, false);
      assert.strictEqual(calls, 3); // تلاش اول + ۲ retry
    } finally {
      restoreEnv();
      global.fetch = ORIGINAL_FETCH;
    }
  }));

  t('خطای شبکه (fetch throw/timeout) هم مثل 5xx کاندیدای retry است', () => withFastTimers(async () => {
    setEnv({ apiKey: 'K', patternCode: 'P' });
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      if (calls <= 2) { const e = new Error('network down'); throw e; }
      return fakeFetchResponse({ status: 200, body: { ok: true } });
    };
    try {
      const result = await sendOtpPatternSms('09123456789', '123456');
      assert.strictEqual(result.success, true);
      assert.strictEqual(calls, 3);
    } finally {
      restoreEnv();
      global.fetch = ORIGINAL_FETCH;
    }
  }));
};
