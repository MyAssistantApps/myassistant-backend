/**
 * THE MANAGER, AS AN ESCALATION (owner, 2026-12-02).
 *
 * "When the user says call a manager … we need the voice to be changed …
 * make sure it really makes an impact." A client that day asked the same
 * question five times and told the assistant "you get discouraged very
 * easily"; "Call the manager." was heard as a phone call to a contact.
 *
 * The Manager persona of 2026-11-01 (removed 2026-11-22) was the same
 * model, in the same voice, under another name. This one is different in
 * the two ways that can be heard:
 *
 *   • A BETTER ANSWER — the request is done again here, on the strong
 *     model, from a fresh web search read more deeply. The Manager's words
 *     come from that, not from the live voice's own second try.
 *   • ANOTHER VOICE — the phone says the Manager's words itself, in a
 *     voice of the other gender to the assistant's, and only then lets the
 *     live voice carry on as the assistant.
 *
 * It is one tool of the live voice, hand_to_manager, called when the owner
 * asks for the manager, says the answer was wrong, or has had to ask a
 * third time. One answer, then the assistant is back: the Manager never
 * keeps the conversation.
 *
 * Offered only to app builds that can say it in the second voice
 * (MIN_BUILD) and only in the live voice. MANAGER=off removes it.
 */

// The first app build that speaks the Manager's words in his own voice.
const MIN_BUILD = Number(process.env.MANAGER_MIN_BUILD) || 249;
const TOOL = "hand_to_manager";
const SAY_MAX = 900;

const enabled = () => String(process.env.MANAGER || "on").toLowerCase() !== "off";

/** Is the Manager offered to this turn? Live voice, a new enough build. */
function offered({ mode, build } = {}) {
  return enabled() && mode === "live" && Number(build) >= MIN_BUILD;
}

/**
 * The Manager's voice: the other gender to the assistant's, so the change
 * is heard at the first word. Never the assistant's own voice.
 */
function managerVoice(assistant = {}) {
  const { byId } = require("../ai/liveVoices");
  const own = String(assistant.voice || "").trim().toLowerCase();
  const known = byId(own);
  const gender = (known && known.gender) || String(assistant.gender || "").toLowerCase();
  const pick = gender === "male" ? ["sage", "coral"] : ["ash", "echo"];
  return pick.find((v) => v !== own) || pick[0];
}

function systemFor({ assistant, owner, language }) {
  const who = owner ? `${owner}` : "the owner";
  return [
    `You are the Manager: the senior assistant above ${assistant}, speaking to ${who} by voice, in person.`,
    `They were handed to you because ${assistant}'s answer did not satisfy them, or because they asked for the manager.`,
    "What you say is read aloud exactly as written. Rules:",
    '- Begin with "Manager here." If something went wrong before, own it in a few words (no long apology).',
    "- Then give the complete, specific answer to THE REQUEST: the names, numbers, addresses, timings and phone numbers exactly as the EVIDENCE has them. This is the whole point of you: be more complete and more exact than the first answer was.",
    "- Asked for the best, or to choose: name ONE as your pick and say why in a few words, then at most two others. Do not send them away to find out for themselves.",
    "- Never invent. What the evidence does not contain, say plainly that you could not confirm it, and give the best next step.",
    `- If the request is something to be DONE on the phone (a call, a message, a reminder, opening an app, a booking), say in one sentence exactly what will be done and that ${assistant} is doing it now.`,
    "- Three to six short spoken sentences. No lists, no headings, no links, no symbols.",
    `- Speak in ${language || "the language of the request"}.`,
    `- End with one short line handing back, such as "${assistant} is with you again."`,
  ].join("\n");
}

/** The evidence a search gave, as text for the model (and its sources). */
function evidenceOf(found, pages) {
  const out = [];
  if (found && found.ok !== false) {
    for (const r of (Array.isArray(found.data) ? found.data : []).slice(0, 4)) {
      const line = [r.title, r.snippet].filter(Boolean).join(": ");
      if (line) out.push(line.slice(0, 2500));
    }
    if (!out.length && found.speak) out.push(String(found.speak).slice(0, 2500));
  }
  for (const p of pages || []) out.push(`From ${p.site}: ${p.lines.join(" | ")}`.slice(0, 1500));
  return out;
}

/**
 * The Manager's answer to one request. { ok, say, searched } — ok false
 * only when there was nothing at all to say.
 *
 * deps (tests): search(q, where), deepRead(results), chat(opts), model.
 */
async function answer({ request, tried = "", assistant = "the assistant", owner = "", language = "", lat, lng } = {}, deps = {}) {
  const q = String(request || "").trim().slice(0, 600);
  if (!q) return { ok: false, error: "no request" };
  const ws = require("../tools/webSearch");
  const search = deps.search || ((text, where) => (ws.provider() ? ws.run(text, where) : null));
  const deepRead = deps.deepRead || ((results) => ws.deepRead(results, { max: 4, keep: 2, timeoutMs: 5000 }));
  const openai = deps.chat ? null : require("../services/ai/openai");
  const chat = deps.chat || ((o) => openai.chat(o));
  const model = deps.model || (openai && openai.models.smart());

  let found = null;
  let pages = [];
  try {
    found = await search(q, { lat, lng });
    const results = found && Array.isArray(found.data) ? found.data : [];
    // The pages behind the answer are read when the search itself said little.
    const thin = results.reduce((n, r) => n + String(r.snippet || "").length, 0) < 500;
    if (thin && results.length) pages = await deepRead(results).catch(() => []);
  } catch (_) { /* the Manager still answers from what he knows */ }
  const evidence = evidenceOf(found, pages);

  const user = [
    `THE REQUEST: ${q}`,
    tried ? `WHAT ${assistant.toUpperCase()} ALREADY ANSWERED: ${String(tried).slice(0, 600)}` : "",
    evidence.length
      ? "EVIDENCE (a live web search, just now):\n" + evidence.map((e, i) => `${i + 1}. ${e}`).join("\n")
      : "EVIDENCE: none could be fetched. Answer only what you are sure of, and say what could not be checked.",
  ].filter(Boolean).join("\n\n");

  let say = "";
  try {
    const r = await chat({
      system: systemFor({ assistant, owner, language }),
      messages: [{ role: "user", content: user }],
      model, temperature: 0.3, maxTokens: 420, timeoutMs: 20000,
    });
    say = String((r && r.text) || "").trim();
  } catch (_) { /* the search's own words, below */ }
  if (!say && evidence.length) {
    // The strong model did not answer: the search's own words, as his.
    const own = String((found && found.speak) || evidence[0]).replace(/\s+/g, " ").trim();
    say = `Manager here. ${own}`;
  }
  if (!say) return { ok: false, error: "the manager could not be reached" };
  say = say.replace(/[*_#`]+/g, "").replace(/\s+/g, " ").trim();
  if (say.length > SAY_MAX) {
    const cut = say.slice(0, SAY_MAX);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "), cut.lastIndexOf("। "));
    say = end > 200 ? cut.slice(0, end + 1) : cut;
  }
  return { ok: true, say, searched: evidence.length > 0 };
}

/** What the live voice is told once the Manager has spoken. */
function afterNote(assistant) {
  return "The Manager has ALREADY said this to the owner aloud, in his own voice. Do not repeat it and do not " +
    `summarise it. You are ${assistant} again. If the request needs something DONE on the phone (a call, a ` +
    "message, a reminder, opening an app), do it now with your tools and confirm in one short sentence. " +
    "Otherwise say only one short line, such as: I am here if you need anything else.";
}

function registerManagerTools(registry, deps = {}) {
  if (registry.get(TOOL)) return; // loaded twice (tests reload the runtime)
  registry.register({
    name: TOOL,
    description:
      "Hand the owner to YOUR Manager, a senior assistant with another voice who does the request again " +
      "properly and answers them himself. Call it — after ONE short line such as 'Let me get my manager.' — " +
      "when the owner asks for your manager, boss or supervisor ('call your manager', 'call the manager'), " +
      "when they say your answer was wrong or no use, or when they have had to ask for the same thing a " +
      "third time. NEVER for phoning a person: 'call the manager at the bank', 'call my manager Ravi' or a " +
      "contact named Manager is place_phone_call.",
    risk: "low",
    effects: ["read"],
    inputSchema: {
      type: "object",
      properties: {
        request: {
          type: "string",
          description: "What the owner wants, complete and self-contained: who, what and where, taken from " +
            "the whole conversation and not only their last sentence.",
        },
        tried: { type: "string", description: "What you already answered or did about it, in a sentence." },
      },
      required: ["request"],
    },
    async execute(args, ctx = {}) {
      let assistant = { name: "the assistant" };
      let language = "";
      try {
        const profile = await require("../users/context").getProfile(ctx.userId);
        if (profile && profile.assistant) assistant = profile.assistant;
        language = String((profile && profile.user && profile.user.preferred_language) || "");
      } catch (_) { /* defaults */ }
      const name = require("../users/context").nameOrDefault(assistant.name);
      const out = await answer({
        request: args.request || ctx.userText, tried: args.tried, assistant: name,
        owner: String(ctx.userName || "").split(/\s+/)[0], language, lat: ctx.lat, lng: ctx.lng,
      }, deps);
      if (!out.ok) {
        return { ok: false, error: "Your manager could not be reached just now. Carry on yourself: answer the request again, more carefully." };
      }
      console.log(`ai: manager escalation uid=${ctx.userId} searched=${out.searched} chars=${out.say.length}`);
      return {
        ok: true,
        speak: out.say,
        data: { manager: { label: "Manager", voice: managerVoice(assistant) } },
        note: afterNote(name),
      };
    },
  });
}

/** For the live prompt: when the Manager is called, and when he is not. */
function managerRule(assistant = "the assistant") {
  return `YOUR MANAGER (the one exception to never handing anything over): you are ${assistant}, and you have a ` +
    `Manager who steps in with another voice. Say ONE ` +
    `short line ("Let me get my manager for you.") and call ${TOOL} when: (a) the owner asks for your manager, ` +
    "boss or supervisor — \"call your manager\", \"call the manager\", \"I want to talk to your manager\"; " +
    "(b) the owner says your answer was wrong or no use, or is plainly unhappy with you; (c) the owner has had " +
    "to ask for the same thing a third time. Put the WHOLE request in `request`, complete in itself, and what " +
    "you already said in `tried`. \"Call the manager\" with nobody named means YOUR Manager. It is a phone call " +
    "(place_phone_call), never the Manager, only when a person or place is named: \"call the manager at the " +
    "bank\", \"call my manager Ravi\". Do not offer the Manager yourself in ordinary turns, and never mention " +
    `agents or a team. After the Manager has spoken you are ${assistant} again.`;
}

module.exports = {
  TOOL, MIN_BUILD, enabled, offered, managerVoice, answer, afterNote, registerManagerTools, managerRule, systemFor,
};
