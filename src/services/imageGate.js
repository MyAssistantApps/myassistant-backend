/**
 * PICTURES ARE FOR PAYING ACCOUNTS — CHECKED WHERE A PICTURE IS MADE
 * (owner, 2026-12-08; review, 2026-12-08).
 *
 * The rule was enforced in one voice tool (generate_image). The studio, the
 * posters and photo edits made pictures for Free accounts all the same,
 * because each is its own way in. Now every door to an image model passes
 * through here first: services/imagegen.js generateImage, services/
 * imageEdit.js editImage and services/photoEdit.js editPhoto. A new feature
 * that makes a picture through any of them is covered without knowing this
 * rule exists.
 *
 * WHO IS ASKED. The signed-in person whose request this is
 * (ops/spend.js currentUser). The wallet answers (billing/service.js
 * allowed "image"), so only its "enforce" mode ever refuses, and a paid
 * plan, a running trial or bought credits all count.
 *
 * WHO IS NOT. The server's own pictures: the day's quote cards and the
 * photos on offer cards are made once for everyone, by nobody's request
 * (they run inside ops/spend.js background, or outside any request).
 */
class PlanRequired extends Error {
  constructor(message, code = "plan") {
    super(message || "Pictures are part of the paid plans.");
    this.name = "PlanRequired";
    this.code = code;
    // 402 for the app (ApiService shows the words); `http` for routes that
    // answer with an error's own status (routes/studio.js fail()).
    this.status = 402;
    this.http = 402;
  }
}

/** Throws PlanRequired when this request's person may not make a picture now. */
async function check() {
  const spend = require("../ops/spend");
  if (spend.isBackground()) return;
  const uid = spend.currentUser();
  if (!uid) return;
  let may;
  try {
    may = await require("../billing/service").allowed(uid, "image");
  } catch (_) {
    return; // the wallet cannot be read: the picture is made (availability first)
  }
  if (may && may.ok === false) throw new PlanRequired(may.message, may.code);
}

module.exports = { check, PlanRequired };
