// farazSms.js
// کلاینت اختصاصی سرویس «ارسال پیامک پترن» فراز اس‌ام‌اس (iranpayamak) برای ارسال کد تأیید (OTP)
// ثبت‌نام — دقیقاً طبق سند فنی داده‌شده، بدون هیچ اندپوینت/پارامتر حدسی.
// مثل abanGateway.js و uwallet.js، این فایل فقط «حرف‌زدن با فراز اس‌ام‌اس» را بلد است؛ منطق تولید/
// اعتبارسنجی/انقضای کد OTP جای دیگری است (util/otp.js)، و منطق مرحله‌ی ثبت‌نام در handlers/registration.js.
//
// ⚠️ کلید API، کد پترن و آدرس پایه هرگز Hardcode نشده‌اند؛ همیشه در لحظه‌ی اجرا از process.env خوانده
// می‌شوند. اگر FARAZSMS_API_KEY یا FARAZSMS_PATTERN_CODE تنظیم نشده باشند، طبق سند (بخش «مدیریت خطا و
// امنیت»، مورد ۵) بلافاصله خطای واضح داده می‌شود و هیچ درخواستی به فراز اس‌ام‌اس فرستاده نمی‌شود —
// نه حدسی، نه retry روی این نوع خطا.

const dns = require('dns').promises;
const net = require('net');
const tls = require('tls');
const https = require('https');
const { fetchWithTimeout } = require('./util/http');

const DEFAULT_BASE_URL = 'https://api.iranpayamak.com';
const PATTERN_PATH = '/ws/v1/sms/pattern';
const DEFAULT_LINE_NUMBER = '90008361'; // طبق سند: مقدار پیش‌فرض رسمی، اختیاری بودن یعنی قابل override نه قابل حذف
const TIMEOUT_MS = 10000; // طبق سند: تایم‌اوت ۱۰ ثانیه‌ای برای تمام درخواست‌های HTTP
const MAX_RETRIES = 2; // طبق سند: حداکثر ۲ تلاش مجدد، فقط برای خطای شبکه/5xx — نه برای 4xx

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ماسک شماره‌ی موبایل برای لاگ (مثلاً 0912***6789) — طبق سند، شماره‌ی کامل در لاگ‌ها نوشته نمی‌شود.
function maskPhoneForLog(recipient) {
  const digits = String(recipient || '').replace(/\D/g, '');
  if (digits.length < 7) return '•••';
  return digits.slice(0, 4) + '***' + digits.slice(-4);
}

function readConfig() {
  const apiKey = (process.env.FARAZSMS_API_KEY || '').trim();
  const patternCode = (process.env.FARAZSMS_PATTERN_CODE || '').trim();
  const baseUrl = (process.env.FARAZSMS_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  if (!apiKey || !patternCode) {
    throw new Error(
      'پیکربندی فراز اس‌ام‌اس ناقص است: متغیر محیطی ' +
      (!apiKey ? 'FARAZSMS_API_KEY' : 'FARAZSMS_PATTERN_CODE') +
      ' تنظیم نشده است.'
    );
  }
  return { apiKey, patternCode, baseUrl };
}

// ==================== ارسال پیامک پترن کد تأیید ====================
// recipient: شماره موبایل به فرمت محلی ایران (09xxxxxxxxx، بدون +98) — طبق سند.
// otpCode: کد ۶ رقمی (رشته)، دقیقاً همان مقداری که جای %code% در متن پترن می‌نشیند.
// خروجی: { success, error?, httpStatus?, raw? } — هیچ‌وقت throw نمی‌کند مگر برای خطای پیکربندی بالا.
async function sendOtpPatternSms(recipient, otpCode) {
  const { apiKey, patternCode, baseUrl } = readConfig(); // عمداً بیرون try/retry: خطای پیکربندی retry نمی‌خورد
  const url = baseUrl + PATTERN_PATH;
  const body = {
    code: patternCode,
    recipient,
    attributes: { code: String(otpCode) },
    line_number: DEFAULT_LINE_NUMBER,
    number_format: 'english'
  };
  const maskedPhone = maskPhoneForLog(recipient);

  let lastError = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          'Api-Key': apiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      }, TIMEOUT_MS);

      const rawText = await res.text();
      let data = null;
      try { data = rawText ? JSON.parse(rawText) : null; } catch (e) { /* پاسخ JSON نبود */ }

      if (res.ok) {
        return { success: true, raw: data };
      }

      const errMsg = (data && (data.message || data.error)) || rawText || ('خطای HTTP ' + res.status);

      // طبق سند: خطای 4xx (کلید نامعتبر، کد پترن اشتباه و ...) هیچ‌وقت retry نمی‌خورد.
      if (res.status >= 400 && res.status < 500) {
        console.log(`❌ [فراز اس‌ام‌اس] خطای ${res.status} برای ${maskedPhone} — پاسخ: ${rawText || '(خالی)'}`);
        return { success: false, error: errMsg, httpStatus: res.status, raw: data };
      }

      // 5xx → کاندیدای retry با فاصله‌ی تصاعدی
      lastError = { error: errMsg, httpStatus: res.status, raw: data };
    } catch (err) {
      // خطای شبکه/تایم‌اوت → کاندیدای retry
      lastError = {
        error: 'خطا در ارتباط با فراز اس‌ام‌اس: ' + err.message + (err.name === 'AbortError' ? ' [timeout]' : ''),
        httpStatus: null
      };
    }

    if (attempt < MAX_RETRIES) {
      const backoffMs = 500 * Math.pow(2, attempt); // ۵۰۰ms سپس ۱۰۰۰ms
      await wait(backoffMs);
    }
  }

  console.log(`❌ [فراز اس‌ام‌اس] ارسال کد تأیید به ${maskedPhone} پس از ${MAX_RETRIES + 1} تلاش ناموفق بود — ${lastError && lastError.error}`);
  return {
    success: false,
    error: (lastError && lastError.error) || 'خطای نامشخص در ارتباط با فراز اس‌ام‌اس',
    httpStatus: lastError && lastError.httpStatus,
    raw: lastError && lastError.raw
  };
}

// ==================== تشخیص اتصال ====================
// وقتی ارسال پیامک با خطای شبکه/تایم‌اوت شکست می‌خورد، از روی «همین سرور» مرحله‌به‌مرحله بررسی می‌کند
// که اتصال کجا قطع می‌شود: DNS ← TCP ← TLS ← HTTP. هیچ پیامکی نمی‌فرستد و کلید API را ارسال نمی‌کند.
function withDeadline(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })
  ]).finally(() => clearTimeout(timer));
}

function openSocket(create, readyEvent, ms) {
  return new Promise((resolve, reject) => {
    const socket = create();
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, ms);
    socket.once(readyEvent, () => { clearTimeout(timer); socket.destroy(); resolve(); });
    socket.once('error', (e) => { clearTimeout(timer); socket.destroy(); reject(e); });
  });
}

function httpStatusOf(url, ms) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { agent: false }, (res) => { res.resume(); clearTimeout(timer); resolve(res.statusCode); });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), ms);
    req.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function diagnoseFarazConnection({ timeoutMs = 20000 } = {}) {
  const url = new URL((process.env.FARAZSMS_BASE_URL || DEFAULT_BASE_URL).trim());
  const host = url.hostname;
  const port = Number(url.port) || 443;
  const lines = [`🔎 تشخیص اتصال به ${host}:${port}`];
  let ip = null;

  const steps = [
    ['DNS', 'آدرس دامنه پیدا نشد؛ مشکل از DNS یا نشانی است.', async () => {
      ip = (await withDeadline(dns.lookup(host), timeoutMs)).address;
      return ip;
    }],
    ['TCP', 'از این سرور اصلاً اتصالی به سرور فراز برقرار نمی‌شود (مسیر شبکه یا فایروال).', () =>
      openSocket(() => net.connect({ host: ip, port }), 'connect', timeoutMs)],
    ['TLS', 'اتصال باز می‌شود ولی ارتباط امن کامل نمی‌شود (فیلتر مسیر یا گواهی).', () =>
      openSocket(() => tls.connect({ host: ip, port, servername: net.isIP(host) ? undefined : host }), 'secureConnect', timeoutMs)],
    ['HTTP', 'سرور وصل می‌شود ولی به درخواست پاسخ نمی‌دهد.', async () => 'HTTP ' + await httpStatusOf(url, timeoutMs)]
  ];

  for (const [name, meaning, run] of steps) {
    const startedAt = Date.now();
    try {
      const value = await run();
      lines.push(`✅ ${name}${value ? ' — ' + value : ''} (${Date.now() - startedAt}ms)`);
    } catch (e) {
      lines.push(`❌ ${name} — ${e.code || e.message} (${Date.now() - startedAt}ms)`);
      lines.push('نتیجه: ' + meaning);
      return lines.join('\n');
    }
  }
  lines.push('نتیجه: سرور فراز از این‌جا در دسترس است؛ اگر ارسال باز هم تایم‌اوت شد، سرویس ارسال کند است.');
  return lines.join('\n');
}

module.exports = { sendOtpPatternSms, maskPhoneForLog, diagnoseFarazConnection };
