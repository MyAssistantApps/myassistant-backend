/**
 * THE LIVE SESSION'S TOOLS (POST /ai/context, mode "live"; 2026-09-30).
 *
 * The Live API takes its tools once, when the session opens, and keeps
 * them for the whole conversation — there is no per-turn relevance pick
 * as the cascade has (tools/relevance.selectForPhone). So a Live session
 * gets one fixed set: the phone's core set (relevance.CORE and
 * PHONE_ALWAYS) plus the few spoken requests that come out of nowhere
 * (alarms, timers, phone settings, music), in the order below, at most
 * LIVE_MAX. The order is the priority: past the cap the tail goes first.
 * Gating is unchanged — availability, build and permissions decide
 * (registry.declarations) before the cap is applied.
 */
// 36 (was 32, 2026-09-30): room for meeting prep and pictures.
// Measured with a 30k-char prompt and 32 tools: setup 1.8 s, first audio
// 1.5 s after a tool call — the size of this list barely moves either.
// 40 (2026-09-30): room for remember_address and show_address.
const LIVE_MAX = 40;

// Most needed first. Anything new in CORE that is not listed here still
// joins, after these, while there is room.
const LIVE_ORDER = [
  "stay_silent", "end_conversation",
  // "Call your manager" (agents/escalation.js); context.js takes it out
  // again for a build that cannot say it in the Manager's voice.
  "hand_to_manager",
  "read_webpage", "do_in_app",
  "web_search", "get_weather", "find_places_nearby", "get_current_location",
  "create_reminder", "list_reminders", "schedule_task", "set_alarm", "set_timer",
  "place_phone_call", "phone_calls", "send_agent_message", "send_whatsapp_message",
  // "Connect me to Alan's assistant" (2026-11-21): opens the call screen.
  "connect_to_assistant",
  "list_calendar_events", "create_calendar_event",
  // The wow tools (2026-09-30). "What's my day" stays daily_brief below:
  // Live speaks the brief itself in its own voice, faster than the
  // play_daily_brief player.
  "prepare_meeting", "generate_image",
  // "Show me a picture of X" pops it up in the app (2026-10-01); it used
  // to open Instagram.
  "show_pictures", "show_search_results",
  // "Open the news / my calendar": this app's own screens (2026-09-30,
  // it was past the cap, so Live opened other apps or said "not connected").
  "open_app_screen", "open_named_app", "phone_control", "play_music",
  "remember_fact", "recall_memory",
  // "Remember Ravi's house address" / "what's Ravi's address" (2026-09-30).
  "remember_address", "show_address",
  "lookup_person",
  "check_recent_actions", "daily_brief", "shopping_list_add", "shopping_list_show",
  // send_developer_feedback before the cap: OWNER_RULE asks for it on
  // every unhappy turn, and past 40 names the tail is cut (2026-10-01).
  "send_developer_feedback",
  "draft_text", "edit_draft", "edit_my_photo", "create_document", "present_text",
  // Past the cap on purpose (2026-10-01, the tool-call eval): the three
  // below pushed create_document / present_text / edit_my_photo out, and
  // "make me a PPT" went to send_developer_feedback. Nobody searches
  // documents, edits their profile or uninstalls by voice often enough.
  // recall_conversation: the transcript is already in Live's own context.
  "search_documents", "update_my_profile", "recall_conversation", "uninstall_app",
];

/**
 * The names to offer, in priority order. `must` (a pending question's
 * tool, the shortcut tools) go right after the two conversation tools.
 */
function liveNames(allTools, { must = [] } = {}) {
  const { CORE, PHONE_ALWAYS } = require("../tools/relevance");
  const live = new Set((allTools || []).map((t) => t.name));
  const ordered = [...new Set([
    ...LIVE_ORDER.slice(0, 2), ...must, ...LIVE_ORDER, ...PHONE_ALWAYS, ...CORE,
  ])];
  return ordered.filter((n) => live.has(n));
}

/** Gated declarations back in priority order, capped at `max` (LIVE_MAX). */
function capDeclarations(decls, names, max = LIVE_MAX) {
  const rank = new Map(names.map((n, i) => [n, i]));
  return (decls || [])
    .filter((d) => rank.has(d.name))
    .sort((a, b) => rank.get(a.name) - rank.get(b.name))
    .slice(0, max);
}

/**
 * ROLE TOOLS (2026-11-23). The phone's professional pages — the Doctor's,
 * Advocate's and Business assistants' Quick Actions mics, the Jyotish
 * guru — name the tools their work needs (roleTools in POST /ai/context).
 * A Live session takes its tools once, when it opens, so those go in as
 * must-haves; otherwise "Ramesh paid 500" or "how is my career this month"
 * reached a session without the tool. Only registered names, at most
 * ROLE_MAX, never repeated — and gating is unchanged (registry.declarations).
 */
const ROLE_MAX = 16;
function roleTools(asked, known) {
  if (!Array.isArray(asked)) return [];
  const out = [];
  for (const n of asked) {
    const name = String(n == null ? "" : n).trim();
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(name) || !known.has(name) || out.includes(name)) continue;
    out.push(name);
    if (out.length >= ROLE_MAX) break;
  }
  return out;
}

module.exports = { liveNames, capDeclarations, roleTools, LIVE_MAX, LIVE_ORDER, ROLE_MAX };
