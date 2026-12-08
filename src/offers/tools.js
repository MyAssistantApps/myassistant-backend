/**
 * Voice tools for Offers & Savings (2026-12-06):
 *   my_offers            today's Partner Offers, always said to be partner offers
 *   save_offer_interest  "I'm into running shoes" → the user's interests
 *                        (most are learned automatically: learn.js)
 */
const store = require("./store");
const engine = require("./engine");

function registerOfferTools(registry) {
  registry.register({
    name: "my_offers",
    description:
      "List Partner Offers and cashback stores for the user. Use only when the user asks for offers, deals, " +
      "discounts or cashback. Always say they are partner offers that may earn us a commission. " +
      "Never bring offers into an answer the user did not ask for.",
    risk: "low",
    inputSchema: { type: "object", properties: {} },
    async execute(_args, ctx) {
      if (!ctx.userId) return { ok: false, error: "not signed in" };
      const all = await engine.forUser(ctx.userId, { limit: 6, general: true });
      // Products only: a card that asks for the profile's gender is for the screen.
      const personal = all.personal;
      const offers = all.offers.filter((o) => !o.action).slice(0, 5);
      if (!offers.length) {
        return { ok: true, data: [], speak: "There are no partner offers right now." };
      }
      const lines = offers.slice(0, 3).map((o) => `${o.title}${o.reason ? ` (${o.reason})` : ""}`);
      return {
        ok: true,
        data: { personal, offers },
        speak: `Here are partner offers, which may earn us a commission: ${lines.join("; ")}. ` +
          "You can open them under Offers and Savings.",
      };
    },
  });

  registry.register({
    name: "save_offer_interest",
    description:
      "Save something the user says they want to buy or are interested in, e.g. 'I need running shoes' or " +
      "'show me offers on air fryers', so offers for it appear on their home screen. Never for health, " +
      "medicines, religion, money or children.",
    risk: "low",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", enum: Object.keys(store.TOPICS) },
        detail: { type: "string", description: "A few words, e.g. 'running shoes'" },
      },
      required: ["topic"],
    },
    async execute(args, ctx) {
      if (!ctx.userId) return { ok: false, error: "not signed in" };
      if (!(await store.allowed(ctx.userId))) {
        return { ok: false, error: "personal_offers_off",
          speak: "Personalised Offers is off, so I have not saved that. You can turn it on in Offers and Savings." };
      }
      try {
        const i = await store.addInterest(ctx.userId, { topic: args.topic, detail: args.detail, source: "assistant" });
        return { ok: true, data: i,
          speak: "Saved. Offers for it will appear on your home screen." };
      } catch (e) {
        if (e instanceof store.InterestError) return { ok: false, error: e.message, speak: e.message };
        throw e;
      }
    },
  });
}

module.exports = { registerOfferTools };
