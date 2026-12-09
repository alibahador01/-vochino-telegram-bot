// abanWatchdog.js
// شبکه‌ی ایمنیِ واریزهای درگاه آبان گیت‌وی، برای دقیقاً همان دو حالتی که ممکن است وبهوک
// (/webhook/aban در index.js) هرگز نرسد:
//   ۱) پیامک بانک اصلاً به آبان نرسیده/تشخیص داده نشده → خودِ آبان هم هنوز پرداخت را نمی‌بیند.
//   ۲) پیامک رسیده و آبان تأیید کرده، ولی وبهوکِ ما به هر دلیلی (ری‌استارت سرور، قطعی شبکه،
//      خطای موقت) هرگز نرسید یا پردازش نشد.
//
// این فایل، فقط برای فاکتورهای «منقضی‌شده و هنوز شارژنشده» (گارد WHERE در getStuckAbanDeposits)،
// یک‌بار دیگر مستقیماً از خودِ آبان استعلام می‌گیرد:
//   - اگر آبان الان تأیید می‌کند (حالت ۲) → خودش، بی‌صدا و خودکار، دقیقاً مثل وبهوک نهایی می‌کند.
//   - اگر آبان هم هنوز تأیید نمی‌کند (حالت ۱) → این را «گیر کرده» می‌داند، یک‌بار (نه هر دور) به
//     همه‌ی ادمین‌ها با مشخصات کامل هشدار می‌دهد و دکمه‌ی «تأیید دستی» می‌گذارد تا اگر ادمین خودش
//     از صورت‌حساب بانکی دید که پول واقعاً رسیده، بتواند با یک کلیک شارژ کند.
//
// نکته‌ی حیاتیِ امنیتی: چه مسیر خودکارِ همین فایل، چه دکمه‌ی دستیِ ادمین (در handlers/wallet.js)،
// چه خودِ وبهوک — هر سه، بدون استثنا، فقط از طریق finalizeGatewayDeposit (قفل ردیف، idempotent)
// شارژ می‌کنند. یعنی هرکدام این‌ها زودتر برسد همان یک‌بار شارژ می‌کند و بقیه چیزی جز
// {applied:false} نمی‌بینند — شارژ دوباره از نظر ساختاری غیرممکن است، نه فقط «بعید».
//
// همان الگوی بک‌آف تطبیقیِ exchangePolling.js (رفع باگِ مصرف بی‌جای Neon): وقتی صفِ فاکتورهای
// منقضی‌شده‌ی بررسی‌نشده خالی است، فاصله‌ی چک بعدی بلند می‌شود تا کامپیوت واقعاً بی‌کار بماند.

const { getStuckAbanDeposits, markAbanDepositAlerted, finalizeGatewayDeposit } = require('./db');
const abanGateway = require('./abanGateway');
const { ADMIN_IDS } = require('./constants');
const { describeError } = require('./util/http');

const ACTIVE_INTERVAL_MS = 3 * 60 * 1000;   // وقتی فاکتور منقضی‌شده‌ی بررسی‌نشده داریم
const IDLE_INTERVAL_MS = 20 * 60 * 1000;    // وقتی صف خالی است
let pollTimer = null;
let isPolling = false;

// همان گارد success/verified/alreadyVerified که در وبهوک index.js هست، فقط دقیق‌تر: اینجا بر
// خلاف وبهوک (که فقط وقتی آبان خودش خبر می‌دهد صدا زده می‌شود)، این فراخوانی «پیش‌دستانه» است،
// پس باید verified واقعاً true باشد، نه فقط success — وگرنه یک پاسخ موفقِ «هنوز پرداخت نشده»
// اشتباهی به‌عنوان تأیید خوانده می‌شود.
function isConfirmedByAban(verify) {
  return !!(verify && ((verify.success && verify.verified) || verify.alreadyVerified));
}

async function notifyAdmins(bot, text, extra) {
  for (const adminId of ADMIN_IDS) {
    try { await bot.telegram.sendMessage(adminId, text, extra); } catch (e) {}
  }
}

async function pollOnce(bot) {
  if (isPolling) return 0;
  isPolling = true;
  let stuckCount = 0;
  try {
    const stuck = await getStuckAbanDeposits();
    stuckCount = stuck.length;
    for (const row of stuck) {
      try {
        let verify = { success: false };
        if (row.gateway_invoice_id) {
          verify = await abanGateway.verifyInvoice(row.gateway_invoice_id);
        }

        if (isConfirmedByAban(verify)) {
          // حالت ۲: آبان خودش الان تأیید می‌کند — دقیقاً همان کاری که وبهوک می‌کرد، بدون نیاز به ادمین
          const fin = await finalizeGatewayDeposit(row.id);
          if (fin.applied) {
            console.log(`✅ [واچ‌داگ آبان] فاکتور ${row.gateway_invoice_id} را که وبهوکش گم شده بود، خودکار ترمیم و شارژ کرد (${row.tracking_code}).`);
            try {
              await bot.telegram.sendMessage(
                row.telegram_id,
                `✅ پرداخت شما تأیید شد.\n💰 ${Number(row.amount).toLocaleString('en-US')} تومان به کیف پول اضافه شد.\n🔖 ${row.tracking_code}`
              );
            } catch (e) {}
          }
          continue;
        }

        // حالت ۱: خودِ آبان هم هنوز پرداخت را نمی‌بیند — این واقعاً «گیر کرده» است، نیاز به چشم ادمین
        await markAbanDepositAlerted(row.id);
        const minsAgo = Math.round((Date.now() - new Date(row.created_at).getTime()) / 60000);
        await notifyAdmins(
          bot,
          `🚨 واریز آبان گیت‌وی تأیید نشده (بررسی دستی لازم است)\n\n` +
          `👤 کاربر: ${row.telegram_id}\n` +
          `💰 مبلغ درخواستی: ${Number(row.amount).toLocaleString('en-US')} تومان\n` +
          `🔖 کد پیگیری: ${row.tracking_code || '—'}\n` +
          `🧾 شناسه فاکتور آبان: ${row.gateway_invoice_id || '—'}\n` +
          `⏱ حدود ${minsAgo} دقیقه از ثبت درخواست گذشته و فاکتور منقضی شده.\n\n` +
          `❗️ آبان گیت‌وی همچنان این پرداخت را «تأییدنشده» گزارش می‌دهد — یعنی یا پیامک بانک نرسیده، یا کاربر واقعاً پرداخت نکرده.\n` +
          `✅ فقط اگر خودتان از صورت‌حساب بانکی مطمئن شدید که این مبلغ واقعاً واریز شده، دکمه‌ی زیر را بزنید؛ در غیر این صورت کاری نکنید.`,
          { reply_markup: { inline_keyboard: [[{ text: '✅ تأیید دستی و شارژ کیف‌پول', callback_data: `admin_force_aban_${row.id}` }]] } }
        );
      } catch (e) {
        console.log('❌ [واچ‌داگ آبان] خطا در بررسی یک فاکتور:', describeError(e));
      }
    }
  } catch (e) {
    console.log('❌ [واچ‌داگ آبان] خطای کلی در گرفتن لیست فاکتورهای گیرکرده:', describeError(e));
  } finally {
    isPolling = false;
  }
  return stuckCount;
}

function scheduleNext(bot, delayMs) {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    let stuckCount = 0;
    try {
      stuckCount = await pollOnce(bot);
    } catch (e) {
      console.log('❌ خطای کلی واچ‌داگ آبان:', describeError(e));
    }
    scheduleNext(bot, stuckCount > 0 ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS);
  }, delayMs);
}

function start(bot) {
  if (pollTimer) return; // قبلاً استارت شده
  scheduleNext(bot, ACTIVE_INTERVAL_MS);
  console.log('🛡️ شبکه‌ی ایمنیِ واریزهای آبان گیت‌وی فعال شد (فعال: هر 3 دقیقه، بی‌کار: هر 20 دقیقه).');
}

function stop() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

module.exports = { start, stop, pollOnce };
