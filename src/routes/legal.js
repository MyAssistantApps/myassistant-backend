/**
 * PUBLIC LEGAL PAGES — no auth, served at:
 *   GET /legal/privacy   Privacy Policy  (the URL Play Store asks for)
 *   GET /legal/terms     Terms & Conditions
 *   GET /legal/delete-account   How to delete an account and its data,
 *                        with or without the app (the "account deletion
 *                        URL" Google Play's Data safety form asks for)
 *   GET /legal/affiliate-disclosure   How we earn from store links
 *   GET /legal/refunds   Refund and cancellation policy (plans, packs)
 *   GET /legal/pricing   What plans and packs cost (from the live tables)
 *
 * The same pages answer at /privacy, /terms and /affiliate-disclosure
 * (server.js), the addresses an affiliate network's reviewer types
 * (2026-12-08: /privacy answered 401, because that path is also the
 * signed-in app's data export and deletion API).
 *
 * Content is tailored to what the app ACTUALLY collects (voice, contacts,
 * location, documents, screen-time, finance ledger) and the rights the
 * backend really honours (in-app full export + permanent deletion —
 * routes/privacy.js). Written for the DPDP Act 2023 / IT Rules context;
 * a startup-grade baseline the founder should still have counsel review.
 */
const router = require("express").Router();

const EFFECTIVE = "9 December 2026";
const CONTACT = "myassistant658@gmail.com";
const ENTITY = "MyAssistant";
// The company that provides MyAssistant (the data fiduciary under the DPDP Act).
const COMPANY = "Allaccess";

function shell(title, body) {
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title} — ${ENTITY}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  :root { --ink:#101321; --lo:#5a6072; --line:#e7e9f0; --accent:#4f46e5; --bg:#fafbfe; }
  * { box-sizing:border-box; margin:0; }
  body { font-family:'Inter',system-ui,sans-serif; background:var(--bg); color:var(--ink); line-height:1.65; }
  .wrap { max-width:760px; margin:0 auto; padding:48px 24px 96px; }
  header.doc { border-bottom:1px solid var(--line); padding-bottom:24px; margin-bottom:36px; }
  .brand { font-weight:800; font-size:14px; letter-spacing:0.08em; text-transform:uppercase; color:var(--accent); }
  h1 { font-size:32px; font-weight:800; letter-spacing:-0.02em; margin:10px 0 6px; }
  .meta { color:var(--lo); font-size:13.5px; }
  h2 { font-size:19px; font-weight:700; margin:36px 0 10px; letter-spacing:-0.01em; }
  h3 { font-size:15.5px; font-weight:600; margin:20px 0 6px; }
  p, li { font-size:15px; color:#2a2f3f; }
  ul { padding-left:22px; margin:8px 0 14px; }
  li { margin-bottom:6px; }
  table { width:100%; border-collapse:collapse; margin:12px 0 18px; font-size:14px; }
  th, td { text-align:left; padding:9px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--lo); font-weight:600; font-size:12.5px; text-transform:uppercase; letter-spacing:0.04em; }
  .note { background:#eef0fb; border-left:3px solid var(--accent); border-radius:0 8px 8px 0; padding:12px 16px; font-size:14px; margin:16px 0; }
  a { color:var(--accent); }
  footer { margin-top:56px; border-top:1px solid var(--line); padding-top:20px; color:var(--lo); font-size:13px; }
  nav.tabs { display:flex; gap:18px; margin-top:14px; font-size:13.5px; }
</style></head>
<body><div class="wrap">
<header class="doc">
  <div class="brand">${ENTITY}</div>
  <h1>${title}</h1>
  <div class="meta">Effective: ${EFFECTIVE} · Contact: <a href="mailto:${CONTACT}">${CONTACT}</a></div>
  <nav class="tabs"><a href="/legal/privacy">Privacy Policy</a><a href="/legal/terms">Terms &amp; Conditions</a><a href="/legal/affiliate-disclosure">Affiliate Disclosure</a><a href="/legal/delete-account">Delete Your Account</a></nav>
</header>
${body}
<footer>© ${new Date().getFullYear()} ${COMPANY}. ${ENTITY} is a product of ${COMPANY}. Questions or requests: <a href="mailto:${CONTACT}">${CONTACT}</a>.</footer>
</div></body></html>`;
}

const PRIVACY = `
<p>${ENTITY} is a personal AI voice assistant provided by ${COMPANY} ("we", "us"), the data fiduciary for the personal data described here. This policy explains exactly what data the app collects, why, where it goes, and the controls you have. We built the product so that <strong>everything we hold about you is visible to you and deletable by you, in the app, without asking us</strong>.</p>

<h2>1. What we collect, and why</h2>
<table>
<tr><th>Data</th><th>Why we collect it</th></tr>
<tr><td>Account details — name, email, sign-in provider, verified phone number</td><td>To create your account, secure it, and let other MyAssistant users' assistants deliver messages to you by your number.</td></tr>
<tr><td>Voice and conversations</td><td>To understand and answer you. Your words are kept so the assistant can follow the conversation (about a week, unless you turn on "Help improve the assistant"). Only if you turn that on, we also keep recordings of your voice chats for up to 14 days and the text of your conversations, so our team can find and fix mistakes.</td></tr>
<tr><td>Your contacts (names and phone numbers)</td><td>Only if you agree on the in-app notice shown before Android asks for the Contacts permission: the names and phone numbers in your address book are uploaded to our servers and refreshed about twice a day, so your assistant can call and message people by name and deliver messages from other MyAssistant users. If you decline, contact search runs on your phone only and nothing is uploaded. You can withdraw at any time by revoking the permission; deleting your account deletes the uploaded contacts.</td></tr>
<tr><td>Phone calls the assistant makes for you</td><td>When you ask the assistant to phone a person or business for you, the number, the name and your instructions go to our telephony provider. The call is recorded and transcribed so the assistant can tell you how it went; we keep the transcript and a link to the recording with the task.</td></tr>
<tr><td>Your own call recordings (optional)</td><td>Only if you turn on call notes: recordings your phone's dialer saves are uploaded, transcribed and summarised for you. They can include the other person's voice, so use this only where you are allowed to record. The audio is deleted after transcription; the notes stay until you delete them.</td></tr>
<tr><td>Email and calendar (optional)</td><td>Only if you connect your Google account or an email account: to read the emails and calendar events you ask about, and to draft or send emails you ask for. Access is stored on our servers, email passwords are stored encrypted, and access is revoked when you disconnect the account or delete your MyAssistant account.</td></tr>
<tr><td>Location (approximate, optional)</td><td>Weather, nearby places, cab pickups. Collected only after you grant the Android permission; deny it and these features simply ask you for a city.</td></tr>
<tr><td>Documents and photos you save</td><td>Only files you explicitly ask the assistant to save ("scan this", "remember this receipt") are stored, so you can recall and share them later.</td></tr>
<tr><td>App-usage / screen-time statistics (optional)</td><td>Only if you enable Android's Usage Access for MyAssistant, so you can ask about and reduce your screen time.</td></tr>
<tr><td>Finance items you enter</td><td>EMIs, incomes and expenses you type or dictate, so the assistant can help you plan. We never connect to your bank and never see account credentials.</td></tr>
<tr><td>Reminders, promises, personal facts, agent messages</td><td>The assistant's memory of what you asked it to remember and deliver.</td></tr>
<tr><td>Device push token</td><td>To deliver notifications (e.g. a message from a family member's assistant).</td></tr>
<tr><td>Offer interests</td><td>While Personalised Offers is on (it is off until you turn it on): things you are shopping for, learned from what you ask the assistant and add to your shopping list (for example "running shoes" or "a trip to Goa"), so we can pick Partner Offers for you. See section 2c.</td></tr>
</table>

<h2>2. What we do NOT do</h2>
<ul>
<li>We do not sell or rent your personal data to anyone.</li>
<li>We do not share your personal data with advertisers, affiliate networks or data brokers. Partner Offers (section 2c) are chosen on our own servers; stores only learn that a visit came from MyAssistant.</li>
<li>We never use health, medicines, religion, caste, politics, sexuality, detailed finances or anything about children to choose offers, and we never personalise offers for medicines or insurance.</li>
<li>We do not read your messages, files or location in the background. Data flows only when a feature you invoked needs it, apart from the contact upload you agreed to (section 1).</li>
<li>We do not use your conversations, recordings, documents or connected apps to train AI models. Our team reviews conversations and recordings only if you turn on "Help improve the assistant".</li>
</ul>

<h2>2a. Help improve the assistant (optional)</h2>
<p>{{HELP_DEFAULT}} When it is on, our team may listen to recordings of your voice chats (kept up to 14 days) and read your conversations, only to find and fix mistakes. When it is off, voice recordings are not kept, your conversations are kept only as long as the assistant needs them (about a week) and nobody on our team reads them, and we still count things like how many requests were answered and how fast, without your words. Turn it off at any time in the app under You → Privacy &amp; security. Your recordings are then deleted straight away. The assistant works the same either way.</p>

<h2>2b. Public pages for professionals</h2>
<p>Doctors, advocates and businesses can choose to publish a public page (name, practice or business name, address and map location, phone, photo, description and posts). Nothing is public until they publish it, and they can take it down at any time. Published pages can be found by other users nearby and by search engines. If you send a booking request from such a page, your name, phone number and message go only to that professional.</p>

<h2>2c. Partner Offers and Personalised Offers</h2>
<p>The app shows offers from partner stores, such as shopping, travel and gift stores. They are called <strong>Partner Offers</strong>, and the page where you choose a store says that we may earn a commission when you buy, at no extra cost to you (see the <a href="/legal/affiliate-disclosure">Affiliate Disclosure</a>). Paid placements in "Professionals near you" are marked <strong>Sponsored</strong>.</p>
<p><strong>Personalised Offers is off until you turn it on</strong>, with one tap on your home screen or the switch under Offers &amp; Savings. While it is off, nothing you say or save is used to choose offers; suggestions follow only the gender on your profile. While it is on:</p>
<ul>
<li>We learn what you are shopping for from what you ask the assistant (for example "I want to buy running shoes") and from non-grocery items you add to your shopping list, and we use those interests, and the birthdays and anniversaries you asked the assistant to remember, to show offers on your home screen and under Offers &amp; Savings.</li>
<li>The matching happens on our servers. When an offer opens through an affiliate network, the network receives the store's address and an anonymous click reference, so that a purchase can be reported to us, and nothing else: not your name, phone number, email, interests or what you were looking for. Links to medicine, health and insurance partners are never opened on a search through a network. The store you open sees what you do on its own site, as on any visit.</li>
<li>Your daily briefing may include one Partner Offer a day, always introduced as a partner offer.</li>
<li>Every interest we use is listed under Offers &amp; Savings, where you can delete any of them. An interest you delete is not learned again.</li>
<li>Turning it off deletes your offer interests straight away. Each change you make, and the notice you saw, is recorded.</li>
</ul>

<h2>3. Processors we rely on</h2>
<p>MyAssistant uses a small number of service providers to function. They receive only what the feature requires, and only to provide the service to you:</p>
<table>
<tr><th>Provider</th><th>Used for</th></tr>
<tr><td>OpenAI (AI models)</td><td>Understanding and answering your requests by text and voice, transcription, and editing photos you ask to edit. Handled under OpenAI's API data-use terms, which do not use API data to train their models.</td></tr>
<tr><td>Google (Firebase Authentication, Cloud Messaging, Crashlytics, Analytics, Performance)</td><td>Sign-in, push notifications, crash reports and usage statistics linked to your account id, so we can fix problems. No advertising identifier is used.</td></tr>
<tr><td>Google APIs (Gmail, Calendar), only if you connect them</td><td>Reading, drafting and sending email and managing calendar events you ask for. Our use of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements.</td></tr>
<tr><td>Bolna AI (telephony)</td><td>Placing phone calls you ask for and verification calls. Bolna records and transcribes those calls and keeps the recording under its own retention terms.</td></tr>
<tr><td>Image services (fal.ai, Cloudflare Workers AI)</td><td>Creating images, and editing photos you choose to edit. Photos you edit can show people, including you.</td></tr>
<tr><td>Maps, weather and search (OpenStreetMap Nominatim, Google Maps geocoding, Open-Meteo, Brave Search, SerpAPI)</td><td>Your approximate location or the place you name, and your search query, to find places, weather, news and answers. Your name and account are not sent.</td></tr>
<tr><td>Market and news data (Yahoo Finance, Google News)</td><td>Market prices and headlines. Only the query is sent.</td></tr>
<tr><td>Razorpay (payments)</td><td>Processing payments you make, if paid features are offered outside Google Play.</td></tr>
<tr><td>Shopping partners and affiliate networks (such as Amazon Associates, Cuelinks, Admitad, vCommission, Involve Asia, INRDeals, Impact and Awin, and the stores they serve)</td><td>When you open a store link or a Partner Offer from the app, the store and the network see that the visit came from MyAssistant, with an anonymous click reference, and may pay us a commission on purchases. They do not receive your name, contact details or interests. If cashback is offered, a purchase reference and the UPI ID you give for payouts are used to pay you.</td></tr>
</table>

<h2>4. Storage and security</h2>
<p>Your data is stored on our servers in an access-controlled database, with transport encryption (HTTPS/TLS) for everything in transit, per-user isolation for all records, and authentication on every API. Backups run nightly and are covered by the same deletion guarantees.</p>

<h2>5. Retention</h2>
<p>We keep your data for as long as your account exists, because the product's purpose is to remember for you. Assistant memory is capped and self-prunes. With "Help improve the assistant" off, conversations are kept for about a week; with it on, up to the last 400 turns, and voice recordings for 14 days. Delete an item (a document, a memory, a finance entry) and it is removed immediately; delete your account and everything goes with it. Database backups are kept for about two weeks and then overwritten. Call recordings held by our telephony provider follow its own retention terms.</p>

<h2>6. Your rights and controls</h2>
<ul>
<li><strong>Export</strong> — the app's privacy screen gives you a one-tap download of everything we hold about you, as a single file.</li>
<li><strong>Delete</strong> — the app's privacy screen permanently erases your account: database records, saved documents and files, in one irreversible action.</li>
<li><strong>Correct / forget</strong> — tell your assistant "forget that" or edit items directly; memories, reminders, documents and finance items are all user-editable.</li>
<li><strong>Permissions</strong> — microphone, contacts, location and usage access are all individually revocable in Android settings; the app degrades gracefully without them.</li>
</ul>
<p>You can also exercise any of these rights, nominate another person to exercise them for you, or withdraw any consent, by writing to our Grievance Officer at <a href="mailto:${CONTACT}">${CONTACT}</a> (Grievance Officer, ${COMPANY}). We acknowledge grievances within 48 hours and resolve them within 30 days. If you are not satisfied with our response, you may complain to the Data Protection Board of India under the Digital Personal Data Protection Act, 2023.</p>

<h2>7. Children</h2>
<p>MyAssistant is meant for people aged 18 and over. We do not knowingly process the personal data of anyone under 18. If you believe a person under 18 is using the app, contact us and we will delete the account.</p>

<h2>8. Changes</h2>
<p>If this policy changes materially, we will notify you in the app before the change takes effect. The "Effective" date above always reflects the current version.</p>
`;

const TERMS = `
<p>These Terms govern your use of the ${ENTITY} application and services, provided by ${COMPANY}. By creating an account or using the app you agree to them.</p>

<h2>1. The service</h2>
<p>MyAssistant is a personal AI assistant: it answers by voice, places calls and delivers messages on your instruction, saves documents and reminders, tracks screen time you opt into, generates images and written drafts, shows market information, and helps you plan your finances. Features may change, improve or be withdrawn as the product evolves.</p>

<h2>2. Your account</h2>
<ul>
<li>You must be at least 18 years old.</li>
<li>You are responsible for your device and for keeping your sign-in secure.</li>
<li>One verified phone number belongs to one account; verifying a number you do not own is prohibited.</li>
</ul>

<h2>3. AI output — important</h2>
<div class="note">The assistant's answers are generated by artificial intelligence and <strong>can be wrong, incomplete or outdated</strong>. They are provided for information and convenience only.</div>
<ul>
<li><strong>Not professional advice.</strong> Nothing the assistant says is medical, legal, tax or investment advice. Market data and buy/avoid ideas in the Stocks Hub are informational; finance planning is arithmetic on numbers you entered. Consult a qualified professional before acting on anything significant.</li>
<li><strong>Verify before you rely.</strong> For anything important — a dosage, a legal deadline, a payment — check the primary source.</li>
</ul>

<h2>4. Calls, messages and emergencies</h2>
<ul>
<li>Actions the assistant performs on your behalf (calls, messages, agent-to-agent delivery) are made on your instruction and are your responsibility.</li>
<li><strong>Emergency calling is best-effort.</strong> The assistant can dial emergency numbers when asked, but a voice assistant is not a guaranteed emergency channel — network, permissions or device state can prevent a call. In a real emergency, dial 112 directly yourself whenever possible.</li>
<li>Assistant-relayed calls use third-party telephony and may be unavailable at times.</li>
</ul>

<h2>5. Acceptable use</h2>
<p>You agree not to use MyAssistant to harass or defraud anyone, to send unlawful communications, to infringe others' rights (including generating unlawful images), to probe or disrupt the service, or to access another person's data. We may suspend accounts that do.</p>

<h2>6. Your content</h2>
<p>Documents, notes, finance entries and other content you save remain yours. You grant us only the licence needed to store and process them to provide the service to you. Images and drafts the assistant generates for you are yours to use; you are responsible for how you use them.</p>

<h2>7. Fees and shopping links</h2>
<p>Core features are free. Paid plans and credits, where offered, show their price and terms in the app before you are charged; purchases made in the Google Play version are processed by Google Play. Refunds and cancellations follow our <a href="/legal/refunds">Refund and Cancellation Policy</a>. Store links and offers marked Partner Offer may earn us a commission from the store at no extra cost to you; listings marked Sponsored are paid placements. Offers, prices and cashback are set by the stores and may change; the store is responsible for what it sells.{{AMAZON}}</p>

<h2>8. Liability</h2>
<p>The service is provided "as is". To the maximum extent permitted by law, ${ENTITY} is not liable for indirect or consequential losses, or for outcomes of acting on AI-generated output contrary to Section 3. Our total liability for any claim is limited to the amount you paid us in the 12 months before the claim (or ₹1,000 if you paid nothing). Nothing in these terms limits liability that cannot be limited under law.</p>

<h2>9. Termination</h2>
<p>You can delete your account at any time from the privacy screen — that ends these terms and erases your data. We may suspend or terminate accounts for breach of Section 5, with notice where practicable.</p>

<h2>10. Governing law</h2>
<p>These terms are governed by the laws of India; courts at Bengaluru, Karnataka have exclusive jurisdiction.</p>

<h2>11. Contact</h2>
<p>Questions and grievances: <a href="mailto:${CONTACT}">${CONTACT}</a>. Grievances are acknowledged within 48 hours and resolved within 30 days, per applicable Indian IT rules.</p>
`;

const CSP = "default-src 'self'; style-src 'unsafe-inline' https:; font-src https: data:;";

function privacyPage(_req, res) {
  res.setHeader("Content-Security-Policy", CSP);
  // The first line of §2a follows the server's default for people who
  // have not chosen yet (users/helpImprove.js).
  const on = require("../users/helpImprove").policy() === "on";
  res.send(shell("Privacy Policy", PRIVACY.replace("{{HELP_DEFAULT}}", on
    ? "This setting is on unless you turn it off."
    : "This setting is off unless you turn it on.")));
}

function termsPage(_req, res) {
  res.setHeader("Content-Security-Policy", CSP);
  // Said only while Amazon links carry our Associates tag (AMAZON_MODE).
  const amazon = require("../affiliate/merchants").amazonMode() === "commission";
  res.send(shell("Terms & Conditions",
    TERMS.replace("{{AMAZON}}", amazon ? " As an Amazon Associate, we earn from qualifying purchases." : "")));
}

// HOW WE EARN FROM STORE LINKS (2026-12-08): the page affiliate networks
// ask for when they review an application. It says only what the server
// does: affiliate/merchants.js (who we earn on), cashback/service.js (who
// gets the commission) and offers/ (what is used to choose an offer). The
// Amazon sentence appears only while Amazon links carry our tag.
function disclosure() {
  const amazon = require("../affiliate/merchants").amazonMode() === "commission";
  const cashback = require("../cashback/service").cfg;
  const share = cashback.sharePct();
  return `
<p>${ENTITY} helps you find and open shops, travel sites and other services. Some of those links are affiliate links. This page explains what that means.</p>

<h2>1. We may earn a commission</h2>
<p>When you open a partner store from ${ENTITY} and buy something there, the store or its affiliate network may pay us a commission. It does not change the price you pay. The page where you choose a store says this before you leave the app, and offers shown under Offers &amp; Savings are called Partner Offers.</p>
${amazon ? "<p>As an Amazon Associate, we earn from qualifying purchases.</p>" : ""}

<h2>2. Networks we work with</h2>
<p>Links may be tracked through affiliate networks such as Cuelinks, Admitad, vCommission, Involve Asia, INRDeals, Impact and Awin, or through a store's own partner programme. A store appears in the app whether or not it pays us; where we earn nothing, its link is an ordinary link.</p>

<h2>3. What the store and the network learn</h2>
<ul>
<li>That the visit came from ${ENTITY}, and an anonymous click reference, so that a purchase can be reported back to us.</li>
<li>They do not receive your name, phone number, email address or the interests we hold about you.</li>
<li>Links to medicines, health and insurance partners are never opened on a search through an affiliate network.</li>
<li>Once you are on a store's site or app, what you search for and buy there is between you and the store, under its own privacy policy.</li>
</ul>

<h2>4. Cashback</h2>
<p>${cashback.on()
    ? `Where cashback is shown for a store, ${share === 100 ? "the whole" : `${share}% of the`} commission we receive on your purchase is credited to you once the store confirms it. The store decides whether a purchase qualifies, and returned or cancelled orders do not.`
    : "Cashback is not offered at present. If it is introduced, the app will show the rate for each store before you buy."} Amazon purchases never earn cashback.</p>

<h2>5. How offers are chosen</h2>
<p>Suggestions on your home screen start from the gender on your profile. Personalised Offers, which uses what you are shopping for and the dates you asked the assistant to remember, works only while its switch under Offers &amp; Savings is on, and you can turn it off at any time; the details are in the <a href="/legal/privacy">Privacy Policy</a>, section 2c. We never choose offers from health, religion, money or family details. A store paying us does not change the assistant's answers to your questions.</p>

<h2>6. Sponsored listings</h2>
<p>Paid placements in "Professionals near you" are marked <strong>Sponsored</strong>.</p>

<h2>7. Prices and responsibility</h2>
<p>Prices, offers and stock are set by each store and can change. The store is responsible for what it sells, for delivery and for returns.</p>
`;
}

function disclosurePage(_req, res) {
  res.setHeader("Content-Security-Policy", CSP);
  res.send(shell("Affiliate Disclosure", disclosure()));
}

router.get("/privacy", privacyPage);
router.get("/terms", termsPage);
router.get("/affiliate-disclosure", disclosurePage);

// What a person sees who wants their account gone and may no longer have
// the app (2026-11-25). Google Play requires this page to be public; it
// states only what routes/privacy.js deleteUserEverywhere() really does.
const DELETE_ACCOUNT = `
<p>You can delete your ${ENTITY} account and the data held with it at any time. Deletion is permanent and cannot be undone.</p>

<h2>1. In the app</h2>
<ul>
<li>Open ${ENTITY} and go to <strong>You</strong>, then <strong>Account</strong>.</li>
<li>To keep a copy first, tap <strong>Export My Data</strong>.</li>
<li>Tap <strong>Delete Account</strong>, then confirm with <strong>Delete Permanently</strong>.</li>
</ul>
<p>The account is erased immediately and you are signed out.</p>

<h2>2. Without the app</h2>
<p>If you have uninstalled the app or cannot sign in, write to <a href="mailto:${CONTACT}?subject=Delete%20my%20account">${CONTACT}</a> from the email address of your account, or state the verified phone number of the account, with the subject "Delete my account". We confirm that the request is yours, erase the account within 30 days and tell you when it is done.</p>

<h2>3. What is deleted</h2>
<ul>
<li>Your account details: name, email address, verified phone number and sign-in records.</li>
<li>Your conversations, the assistant's memory of you, reminders and messages.</li>
<li>Documents, photos and files you saved, and the voice recordings we hold.</li>
<li>Contacts you synchronised, finance entries, and professional records such as clients, appointments and invoices.</li>
<li>Connections to other services (for example Google or linked accounts) and their access tokens.</li>
<li>Any public page you published.</li>
</ul>

<h2>4. What may be kept</h2>
<ul>
<li>Backups of the database are kept for a limited time and then overwritten. A deleted account can remain inside a backup until that backup is overwritten; backups are used only to restore the service after a failure.</li>
<li>Payment and order records are financial records and are kept for accounting, for as long as the law requires.</li>
<li>Call recordings kept by our telephony provider for calls the assistant placed, under its own retention terms.</li>
<li>Your direct messages are deleted from both sides of the conversation. In group chats, your messages are replaced with an empty placeholder so the conversation still makes sense to the others.</li>
</ul>

<h2>5. Deleting some data without deleting the account</h2>
<p>In the app you can delete single items (a document, a memory, a reminder, a finance entry) at any time, and turning off "Help improve the assistant" deletes your voice recordings straight away. For anything else, write to <a href="mailto:${CONTACT}">${CONTACT}</a>.</p>
`;

router.get("/delete-account", (_req, res) => {
  res.setHeader("Content-Security-Policy", CSP);
  res.send(shell("Delete Your Account", DELETE_ACCOUNT));
});

// What a payment gateway's reviewer and a buyer need to see (2026-12-14):
// how refunds and cancellations work, and what each plan and pack costs.
const REFUNDS = `
<p>This policy covers plans and credit packs bought in the ${ENTITY} app. Prices are in Indian rupees and include applicable taxes.</p>

<h2>1. What you buy</h2>
<ul>
<li><strong>Monthly plans</strong> give a number of credits for 30 days. A plan does not renew by itself: nothing is charged again unless you buy it again.</li>
<li><strong>Credit packs</strong> add credits that do not expire.</li>
<li>Credits are used by the assistant's features at the rates shown in the app under <strong>What Things Cost</strong>. Credits have no cash value and cannot be transferred.</li>
</ul>

<h2>2. Cancellation</h2>
<p>Because plans do not renew by themselves, there is nothing to cancel: a plan simply ends after 30 days. You may stop using the app or delete your account at any time.</p>

<h2>3. Refunds</h2>
<ul>
<li>If you were charged but did not receive your credits, or were charged twice, write to us and we refund the charge in full.</li>
<li>If you ask within 7 days of buying and have used less than 10% of the credits bought, we refund the purchase in full.</li>
<li>Otherwise purchases are not refundable, except where the law requires it.</li>
<li>When a purchase is refunded, the credits it added are removed from your wallet. Credits already used are not charged again.</li>
<li>Approved refunds are returned to the original payment method within 5 to 7 working days. The time your bank takes to show it may vary.</li>
<li>Purchases made through Google Play are refunded under Google Play's refund policy; you can also request them from Google Play directly.</li>
</ul>

<h2>4. How to ask</h2>
<p>Write to <a href="mailto:${CONTACT}?subject=Refund%20request">${CONTACT}</a> from the email address of your account, with the date and amount of the payment. We reply within 2 working days.</p>
`;

const PRICING_HEAD = `<p>${ENTITY} is free to use: every account receives free credits every day. Plans and packs add more. Prices are in Indian rupees and include applicable taxes. See also the <a href="/legal/refunds">Refund and Cancellation Policy</a>.</p>`;

function rupees(paise) {
  const r = Number(paise) / 100;
  return "₹" + (Number.isInteger(r) ? r.toLocaleString("en-IN") : r.toLocaleString("en-IN", { minimumFractionDigits: 2 }));
}
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function pricingPage(_req, res) {
  const billing = require("../billing/service");
  let plans = [], packs = [];
  try {
    [plans, packs] = await Promise.all([billing.table("plans"), billing.table("packs")]);
  } catch (_) {
    plans = billing.DEFAULTS.plans; packs = billing.DEFAULTS.packs;
  }
  const free = plans.find((p) => p.pricePaise === 0);
  const rows = plans.filter((p) => p.pricePaise > 0).map((p) =>
    `<tr><td>${esc(p.name)}</td><td>${rupees(p.pricePaise)} for 30 days</td><td>${Number(p.credits).toLocaleString("en-IN")} credits${p.liveVoice ? ", live voice" : ""}</td></tr>`).join("");
  const packRows = packs.map((p) =>
    `<tr><td>${Number(p.credits).toLocaleString("en-IN")} credits</td><td>${rupees(p.pricePaise)}</td><td>Do not expire</td></tr>`).join("");
  const body = `${PRICING_HEAD}
${free ? `<h2>Free</h2><p>${Number(free.freeDaily).toLocaleString("en-IN")} credits every day, at no cost.</p>` : ""}
<h2>Monthly plans</h2>
<table><tr><th>Plan</th><th>Price</th><th>Includes</th></tr>${rows}</table>
<p>A plan lasts 30 days and does not renew by itself.</p>
<h2>Credit packs</h2>
<table><tr><th>Pack</th><th>Price</th><th></th></tr>${packRows}</table>
<h2>How to pay</h2>
<p>In the app, open <strong>You</strong>, then <strong>Wallet</strong>. Payments are processed securely by Razorpay (UPI, cards, net banking and wallets) or, in the Google Play version, by Google Play.</p>`;
  res.setHeader("Content-Security-Policy", CSP);
  res.send(shell("Pricing", body).replace("</style>", "table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:8px;text-align:left}</style>"));
}

router.get("/refunds", (_req, res) => {
  res.setHeader("Content-Security-Policy", CSP);
  res.send(shell("Refund and Cancellation Policy", REFUNDS));
});
router.get("/pricing", pricingPage);

router.get("/", (_req, res) => res.redirect("/legal/privacy"));

module.exports = router;
module.exports.pages = { privacy: privacyPage, terms: termsPage, disclosure: disclosurePage, pricing: pricingPage,
  refunds: (_req, res) => { res.setHeader("Content-Security-Policy", CSP); res.send(shell("Refund and Cancellation Policy", REFUNDS)); } };

