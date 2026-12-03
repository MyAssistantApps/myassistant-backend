/**
 * PUBLIC WEBSITE (owner, 2026-12-03) — the product's home page, served from
 * src/site/public at the root of whatever host points at this server:
 *   GET /          Home
 *   GET /about     About Us
 *   GET /contact   Contact (support, partnerships, grievances)
 * plus /site.css, /site.js and /img/*. The legal pages stay at /legal/*.
 *
 * Static files only, no templating. Only GET/HEAD for files that exist, so
 * every API route mounted before or after it is untouched.
 */
const path = require("path");
const express = require("express");

const DIR = path.join(__dirname, "public");
const PAGES = ["/", "/about", "/contact"];

const router = express.Router();
router.use(express.static(DIR, {
  extensions: ["html"],
  index: "index.html",
  redirect: false,
  maxAge: "1h",
  setHeaders(res, file) {
    if (file.endsWith(".html")) res.setHeader("Cache-Control", "public, max-age=300");
  },
}));

module.exports = { router, PAGES, DIR };
