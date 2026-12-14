/**
 * GET /wallet-return?order=<id> — where Razorpay's payment page sends the
 * buyer once they have paid (2026-12-14). Public: it shows nothing about
 * the order (anyone could guess an id) and changes nothing; the credits are
 * added by the signed webhook, and the app asks /wallet/orders/:id itself.
 * Its one button opens the app again (Chrome on Android understands the
 * intent: link; an app too old to know myassistant:// falls back to this
 * page instead of the Play Store; elsewhere the words say what to do).
 */
const PACKAGE = "com.myassistant.myassistant";

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Payment Received · MyAssistant</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b0b1a;color:#ecebff}
main{max-width:420px;padding:32px 24px;text-align:center}
h1{font-size:24px;margin:0 0 12px}p{color:#b9b6d9;line-height:1.5;margin:0 0 24px}
a.btn{display:inline-block;padding:14px 28px;border-radius:999px;background:#7c5cff;color:#fff;
text-decoration:none;font-weight:700}
small{display:block;margin-top:20px;color:#8a87ad}
</style></head>
<body><main>
<h1>Thank You</h1>
<p>Your payment is being confirmed. Your credits appear in your wallet within a minute; you will also receive a notification.</p>
<a class="btn" href="intent://wallet#Intent;scheme=myassistant;package=${PACKAGE};S.browser_fallback_url=${encodeURIComponent("https://api.myassistantapp.tech/wallet-return?open=1")};end">Return to MyAssistant</a>
<small>If the button does not open the app, close this page and open MyAssistant.</small>
</main></body></html>`;

module.exports = function walletReturn(_req, res) {
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(PAGE);
};
module.exports.PAGE = PAGE;
