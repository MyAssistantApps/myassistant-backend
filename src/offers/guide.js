/**
 * "WHAT YOU CAN DO HERE" — every way the app saves or earns a user money,
 * in one list (owner, 2026-12-06: "as a normal user they might be able to
 * know that this many features are available; as a dev even I'm not aware").
 *
 * Server-driven so a feature can be added or reworded without an app build.
 * action.kind:
 *   screen  open a screen in the app (target: cashback | price_compare |
 *           professionals_near | wallet | stores | interests)
 *   ask     hand `target` to the assistant as if the user said it
 * The app ignores an item whose screen it does not know.
 */

function guide({ cashbackOn = false, walletOn = false } = {}) {
  return [
    {
      id: "cashback", icon: "savings",
      title: "Cashback When You Shop",
      body: cashbackOn
        ? "Shop at partner stores such as Flipkart, Myntra and Nykaa from the app, and part of what the store pays us comes back to you."
        : "Shop at partner stores from the app. Cashback is being set up and will appear here when it starts.",
      trySaying: "Show me stores with cashback",
      action: { kind: "screen", target: cashbackOn ? "cashback" : "stores" },
    },
    {
      id: "price_compare", icon: "compare",
      title: "Compare Prices Before You Buy",
      body: "Say what you want to buy and see the price at several stores side by side.",
      trySaying: "Compare prices for a 1.5 ton air conditioner",
      action: { kind: "screen", target: "price_compare" },
    },
    {
      id: "gifts", icon: "gift",
      title: "Never Miss a Birthday Gift",
      body: "Tell the assistant birthdays and anniversaries. A few days before, it reminds you and can open a gift or flower store.",
      trySaying: "Remember that Amma's birthday is on 12 March",
      action: { kind: "ask", target: "Remember a birthday for me" },
    },
    {
      id: "trips", icon: "travel",
      title: "Plan Trips and Find Stays",
      body: "Ask for hotels, flights or things to do, and open the booking site with your dates already filled in.",
      trySaying: "Find hotels in Goa for next weekend",
      action: { kind: "ask", target: "Help me plan a trip" },
    },
    {
      id: "bills", icon: "bill",
      title: "Bills, Recharges and Renewals",
      body: "Ask the assistant to remind you before an EMI, a bill, a recharge or an insurance renewal is due, so you never pay late fees.",
      trySaying: "Remind me to renew my bike insurance on 5 January",
      action: { kind: "ask", target: "Remind me before a bill is due" },
    },
    {
      id: "daily_deal", icon: "offer",
      title: "One Offer a Day, Only If You Want It",
      body: "Turn on Personalised Offers and your daily briefing can include one Partner Offer picked for your interests. Never more than one a day.",
      trySaying: "Give me my daily briefing",
      action: { kind: "screen", target: "interests" },
    },
    {
      id: "local", icon: "local",
      title: "Doctors, Advocates and Shops Near You",
      body: "Find professionals and businesses nearby, see their timings, and send a booking request from the app. Paid placements are marked Sponsored.",
      trySaying: "Find a dentist near me",
      action: { kind: "screen", target: "professionals_near" },
    },
    {
      id: "invite", icon: "invite",
      title: walletOn ? "Invite Friends, Earn Credits" : "Invite Friends",
      body: walletOn
        ? "Share your invite code. When a friend joins, both of you get free credits in Wallet."
        : "Share the app with friends and family.",
      trySaying: "",
      action: { kind: "screen", target: "wallet" },
    },
  ];
}

module.exports = { guide };
