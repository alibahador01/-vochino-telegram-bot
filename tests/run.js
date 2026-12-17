// tests/run.js
// اجراکننده‌ی حداقلی تست، بدون هیچ وابستگی جدید (پروژه از قبل هیچ فریم‌ورک تستی نصب نداشت و طبق
// قاعده‌ی پروژه از نصب وابستگی غیرضروری خودداری شده). اجرا: node tests/run.js
//
// ⚠️ به‌روزرسانی: از تست async هم پشتیبانی می‌شود (fn ممکن است Promise برگرداند — مثل تست‌های
// farazSms.js که global.fetch/global.setTimeout را موقتاً mock می‌کنند). نکته‌ی مهم: تست‌ها حتماً
// باید یکی‌یکی و کاملاً پشت‌سرهم اجرا شوند (نه هم‌زمان)، چون چند تستِ async که هم‌زمان در حال اجرا
// باشند و هر دو global.fetch/global.setTimeout/process.env را موقتاً عوض کنند، می‌توانند مقدار
// mock همدیگر را خراب کنند. به همین دلیل اینجا ابتدا تابع run(t) هر فایل فقط صف تست‌ها را پر
// می‌کند (هیچ fn ای هنوز اجرا نمی‌شود)، و بعد خودِ این فایل یکی‌یکی با await صبر می‌کند تا هر تست
// (sync یا async) کاملاً تمام شود، سپس تست بعدی را شروع می‌کند.
const fs = require('fs');
const path = require('path');

const testFiles = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).sort();

let pass = 0;
let fail = 0;
const failures = [];

async function main() {
  for (const file of testFiles) {
    console.log('\n📄 ' + file);

    const queue = [];
    const t = (name, fn) => { queue.push({ name, fn }); };
    const run = require(path.join(__dirname, file));
    run(t); // فقط صف را پر می‌کند

    for (const { name, fn } of queue) {
      try {
        await fn(); // await روی مقدار غیر-Promise هم بی‌خطر است (چه sync چه async)
        pass += 1;
        console.log('  ✅ ' + name);
      } catch (e) {
        fail += 1;
        failures.push({ name, error: e });
        console.log('  ❌ ' + name);
        console.log('     ' + e.message);
      }
    }
  }

  console.log('\n' + '─'.repeat(40));
  console.log(`نتیجه: ${pass} موفق، ${fail} ناموفق (از مجموع ${pass + fail})`);
  if (fail > 0) {
    console.log('\nموارد ناموفق:');
    for (const f of failures) console.log(' - ' + f.name + ': ' + f.error.message);
    process.exitCode = 1;
  }
}

main();
