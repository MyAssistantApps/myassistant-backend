# Affiliate programmes: Amazon Associates India and Cuelinks

Researched 2026-12-03 from Amazon's Operating Agreement, Participation
Requirements, Linking Requirements and Fee Schedule (November 2026) and
Cuelinks' publisher documentation. Rules change: re-check the source pages
before relying on a number.

## Decision
- **Amazon = commission only**, through the Play Store app once Amazon approves it. No cashback on Amazon, ever.
- **Cashback runs on Cuelinks stores only**, store by store and only once the store's cashback permission is
  confirmed in writing.

## Amazon Associates India

### How it works
- Every link carries our Associate tag. A purchase within **24 hours** of the click earns commission.
- Items added to the cart within those 24 hours count if ordered within **89 days**.
- The whole basket counts, not only the linked item.
- Cancelled, returned or refunded orders are taken back.

### Rates (Fee Schedule, November 2026; Amazon may change them)
| Category | Rate |
|---|---|
| Beauty | 6.4% |
| Apparel | 5.63% |
| Home | 3.61% |
| Kitchen | 3.2% |
| Electronics | 2.24% |
| Grocery | 1.75% |
| Mobiles | 1% (0% on iPhones and many models) |
| Most other categories | 5% |

### Rules that matter for MyAssistant
- **No cashback, rebates or incentives** of any kind (Participation Requirements item 14; Agreement section 7).
  Offering it voids the commission and can close the account.
- **No sub-tag may identify an individual user.**
- **Mobile apps:** links are allowed only from an "Approved Mobile Application" named in the application, with its
  own app tag.
- **No fees for purchases through apps installed from outside the Play Store or App Store.** The direct-download
  build earns nothing; the Play Store build can.
- **No WebViews** (section 21): Amazon pages must never open inside the app's own browser. A violation ends the
  agreement automatically.
  - Done in code: `opensOutsideTheApp` in `lib/features/pricecompare/shop_browser.dart` sends Amazon and short links
    to the external browser or the Amazon app.
- **Disclosure line**, on the website and in the app: "As an Amazon Associate, we earn from qualifying purchases."
  This is on the website footer and in the Terms.
- Amazon never goes through Cuelinks (`trackedUrl` in `src/affiliate/merchants.js`).

### Payment
- By NEFT, about 60 days after the month ends.
- Minimum Rs 1,000.
- TDS is deducted, and Amazon issues GST invoices.

### Product data API
- PA-API 5 is being replaced by the **Creators API**. It needs 10 qualifying sales in 30 days.
- Its limits: 1 request per second, 8,640 per day.
- The "3 sales in 180 days" rule could not be confirmed.

### Owner's steps
1. Put the website live (the site is in `src/site`), with the privacy policy, a contact page and the disclosure line.
2. Publish the app on the Play Store, and move direct-download users to the Play Store version.
3. Apply at affiliate-program.amazon.in in the company's name, listing the website **and** the app.
4. Add PAN, GST and bank details.
5. Ask Amazon support in writing:
   - Is the app approved?
   - Is opening links in the Amazon app or the phone's browser acceptable?
   - Is the Creators API available for India?
6. Send the team the **app tag** only (never the password). The team gives back the server setting.

## Cuelinks

### How it works
Cuelinks is an affiliate network covering many Indian stores. Links are rewritten to Cuelinks tracking links carrying
our account id (`cid`) and a per-click `subid`. Commission is split **75:25** (publisher : Cuelinks).

### Store rules (as listed; confirm each in writing)
| Store | Cashback allowed | App traffic |
|---|---|---|
| Flipkart | Yes (notes contradict; confirm) | Tracks in the Flipkart app only through deep links |
| Myntra | Yes | Allowed |
| Ajio | Yes | **App tracking forbidden** |
| Nykaa | Yes | Allowed |
| Amazon | No | Rejected (use Amazon Associates instead) |

### Payment
- Validation takes 45 to 60 days after the month ends. Payment follows 15 to 90 days later.
- So **users wait about 2 to 5 months** for cashback.
- Threshold Rs 500, paid by bank transfer, with TDS deducted.
- Status flow: pending, validated, payable, invoice raised, paid, rejected.
  - Our code treats only **payable or later** as confirmed (`src/cashback/service.js`), so nobody withdraws money
    a store can still reverse.

### Integration
- **Global Postback**: Cuelinks calls our server for each purchase.
  - Macros: `{aff_sub}`, `{transaction_id}`, `{sale_amount}`, `{user_commission}`, `{status}`, `{campaign_name}`,
    `{transaction_date}`.
  - Up to 10 retries.
  - No signing, so a secret goes in the URL path.
- Postback URL to paste into Cuelinks:
  `/cashback/cuelinks/hook/<SECRET>?subid={aff_sub}&transaction_id={transaction_id}&sale_amount={sale_amount}&commission={user_commission}&status={status}&campaign_name={campaign_name}&transaction_date={transaction_date}`
- Transactions API, for reconciliation: `/pub_api/v3/transactions` with an `Authorization: Token` header.

### Owner's steps
1. Sign up as the company. Declare the website and the Android app; describe the traffic as "voice assistant app
   with cashback to users".
2. KYC: PAN, GSTIN, company bank account.
3. Apply to campaigns: Flipkart, Myntra, Ajio, Nykaa, Nykaa Fashion, Tata 1mg, PharmEasy, BigBasket, Croma.
4. Get written answers from the account manager:
   - cashback allowed, per store;
   - app traffic allowed, per store;
   - whether "payout up to" is before or after the 75:25 split;
   - whether webhooks and the Transactions API are on our plan;
   - the link format.
5. Send the `cid`. Create an API key (read transactions) and a postback secret; the team gives back the server
   settings.
6. Paste the postback URL into Global Postback.
7. Set the cashback share (`CASHBACK_SHARE_PCT`, recommended 50).
8. Test one real purchase each on Myntra and Flipkart.

## Already done in code (2026-12-03)
- An installed store app is not opened directly when that skips the tracked link.
- Tracked links and Amazon open outside the in-app browser.
- Amazon is never sent through Cuelinks.
- Cashback is withdrawable only at "payable" or later.
- Cashback can be switched on per store, for stores confirmed in writing only.
