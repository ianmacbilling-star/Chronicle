'use strict';
// v3.4.69 -- TWO BRANDS: the brand list, and how each page's brand is chosen (TD-1105; Ian, 2026-11-06).
//
// One code base, one database, one domain for now. Brand 2 is named Story (Ian, 2026-11-06); its key stays brand2. A brand is presentation only: its theme sheet today,
// later its name, words, emails and genre line-up. Each brand has a fixed internal KEY that customers never
// see; accounts remember the key (users.home_brand), so renaming a brand never touches stored data.
//
// HOW A PAGE'S BRAND IS CHOSEN, first match wins:
//   1. the staging switch: ?brand=<key> on any page, remembered by that browser (cmp_brand_switch);
//      ?brand=clear forgets it -- and, since v3.7.47, the landing page too (step 5). Never on production.
//   2. the BRAND Railway variable (staging only): the whole staging site shows that brand.
//   3. a brand's own web address (BRANDS[k].hosts), once a brand has one.
//   4. the signed-in person's brand (users.home_brand, cached in the session).
//   5. the landing page the visitor last came through (cmp_entry; /story is brand 2's).
//   6. Campaignia.
// v3.4.85 -- WHICH BRANDS ARE ON is a Dashboard setting (app_settings.brands_enabled, a list of keys), next to The
// Guild switch (Ian, 2026-11-07). A brand that is not ON is never chosen, whatever the rest says. Not set: production
// has Campaignia only and staging has every brand, exactly as before. With two or more on, people pick on My Account;
// with one on, everyone sees that one (accounts keep their own pick underneath, so it comes back when the brand does).
// The staging switch and the BRAND variable (staging only) still show any known brand, for testing.
// (Before v3.4.85 the rule was the `live` flag below; `live` now only records that a brand has its own address.)
//
// THE PAGE DOES THE DRAWING. The server only names the brand, in the cmp_brand cookie (readable by the page,
// never set for Campaignia). Each page's head reads it and, for any brand but Campaignia, lays that brand's
// theme sheet over Campaignia's before the first paint. Static files stay the same for everyone, so the
// Cloudflare cache never mixes brands up.

const BRANDS = {
  campaignia: { key: 'campaignia', name: 'Campaignia', live: true, hosts: ['campaignia.com', 'www.campaignia.com'], landing: ['/', '/game-masters'], sheet: '/css/themes/campaignia.css' },
  brand2:     { key: 'brand2',     name: 'Rememoir',   live: true,  hosts: ['rememoir.com', 'www.rememoir.com'],     landing: ['/story', '/memories', '/rememoir'], sheet: '/css/themes/brand2.css', home: 'memories' },   // v3.8.71: home = the page / serves on this brand
  // v3.8.71 -- TRIAL LOOKS FOR CAMPAIGNIA (Ian, 2026-12-04: Wade's two brand options, picked like a brand). lookOnly: everything is Campaignia
  // (words, logos, home page, emails, Library shelf) except the colours and fonts in the brand's sheet. Pages lay the sheet over
  // campaignia.css but do not set data-brand (keys starting campaignia + a digit), so every Campaignia-only rule still applies.
  campaignia2: { key: 'campaignia2', name: 'Campaignia Option 2', live: false, lookOnly: true, hosts: [], landing: [], sheet: '/css/themes/campaignia2.css' },
  campaignia3: { key: 'campaignia3', name: 'Campaignia Option 3', live: false, lookOnly: true, hosts: [], landing: [], sheet: '/css/themes/campaignia3.css' }   // v3.6.64: /memories, the new Story page (TD-1158)
};
const DEFAULT_BRAND = 'campaignia';
const PROD_HOSTS = ['campaignia.com', 'www.campaignia.com', 'rememoir.com', 'www.rememoir.com', 'so-it-begins.com', 'www.so-it-begins.com'];   // v3.8.79: the So It Begins company page (no brand of its own)   // v3.8.65: Rememoir's own address (Ian, 2026-12-04)   // the same list as server.js PROD_HOSTS

const COOKIE_BRAND = 'cmp_brand';          // what this page should show (read by the page)
const COOKIE_SWITCH = 'cmp_brand_switch';  // the staging switch
const COOKIE_ENTRY = 'cmp_entry';          // the landing page the visitor came through
const DAY = 24 * 60 * 60 * 1000;

function isKnown(k) { return typeof k === 'string' && Object.prototype.hasOwnProperty.call(BRANDS, k); }
function isProdHost(host) { return PROD_HOSTS.indexOf(String(host || '').toLowerCase()) !== -1; }

// v3.4.85 -- the switch. Read from the database every minute (and at once after the Dashboard saves it), so the
// sync rules below never wait on a query; until the first read lands, "not set" applies.
const SETTING_KEY = 'brands_enabled';
let _enabled = null;   // keys that are on, in BRANDS order; null = not set
let _loadedAt = 0;
function parseEnabled(v) {
  if (v == null) return null;
  var want = String(v).split(',').map(function (x) { return x.trim().toLowerCase(); });
  var keys = Object.keys(BRANDS).filter(function (k) { return want.indexOf(k) !== -1; });
  return keys.length ? keys : null;
}
function enabledList(prod) { return _enabled ? _enabled.slice() : (prod ? [DEFAULT_BRAND] : Object.keys(BRANDS)); }
function defaultFor(prod) { var l = enabledList(prod); return l.indexOf(DEFAULT_BRAND) !== -1 ? DEFAULT_BRAND : l[0]; }
function allowed(k, prod) { return isKnown(k) && enabledList(prod).indexOf(k) !== -1; }
function onlyCampaignia(prod) { var l = enabledList(prod); return l.length === 1 && l[0] === DEFAULT_BRAND; }
async function loadEnabled(getDb) {
  try {
    var db = await getDb();
    var r = await db.prepare('SELECT value FROM app_settings WHERE setting_key = ?').get(SETTING_KEY);
    _enabled = parseEnabled(r && r.value); _loadedAt = Date.now();
  } catch (e) { _loadedAt = Date.now(); console.error('[brand] could not read ' + SETTING_KEY + ': ' + (e && e.message || e)); }   // retried by the minute timer
}
let _refresh = null;
function startRefresh(getDb) {
  if (_refresh) return;
  // No read here: this runs while server.js is still loading, before its own first getDb(). The first request reads it.
  _refresh = setInterval(function () { loadEnabled(getDb); }, 60000);
  if (_refresh.unref) _refresh.unref();
}
// Save from the Dashboard: known keys only, at least one. Returns the saved list, or throws a message for the page.
async function saveEnabled(getDb, list) {
  var keys = parseEnabled((Array.isArray(list) ? list : []).join(','));
  if (!keys) throw new Error('Keep at least one brand on.');
  var db = await getDb(), v = keys.join(',');
  var ex = await db.prepare('SELECT id FROM app_settings WHERE setting_key = ?').get(SETTING_KEY);
  if (ex) await db.prepare('UPDATE app_settings SET value = ? WHERE setting_key = ?').run(v, SETTING_KEY);
  else await db.prepare('INSERT INTO app_settings (setting_key, value) VALUES (?, ?)').run(SETTING_KEY, v);
  _enabled = keys; _loadedAt = Date.now();
  return keys;
}
// What the Dashboard shows: every brand, ticked or not, for the site the admin is on.
function adminView(req) {
  var prod = isProdHost(req && req.hostname); var on = enabledList(prod);
  return { site: prod ? 'production' : 'staging', set: !!_enabled,
    brands: Object.keys(BRANDS).map(function (k) { return { key: k, name: BRANDS[k].name, on: on.indexOf(k) !== -1 }; }) };
}

function readCookie(req, name) {
  var raw = (req && req.headers && req.headers.cookie) || '';
  var parts = raw.split(';');
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim(); var eq = p.indexOf('=');
    if (eq > 0 && p.slice(0, eq) === name) { try { return decodeURIComponent(p.slice(eq + 1)); } catch (e) { return null; } }
  }
  return null;
}

function landingBrand(path) {
  var p = String(path || '').toLowerCase().replace(/\/+$/, '') || '/';
  var keys = Object.keys(BRANDS);
  for (var i = 0; i < keys.length; i++) if (BRANDS[keys[i]].landing.indexOf(p) !== -1) return keys[i];
  return null;
}

function hostBrand(host) {
  var h = String(host || '').toLowerCase(); var keys = Object.keys(BRANDS);
  for (var i = 0; i < keys.length; i++) if (BRANDS[keys[i]].hosts.indexOf(h) !== -1) return keys[i];
  return null;
}

// The rule above, as a pure function: { brand, why }.
function pick(o) {
  var prod = !!o.prod;
  if (!prod && isKnown(o.sw)) return { brand: o.sw, why: 'switch' };   // v3.4.85: any known brand, for testing
  var env = o.env ? String(o.env).trim().toLowerCase() : '';
  if (!prod && isKnown(env)) return { brand: env, why: 'variable' };
  var hb = hostBrand(o.host);
  // v3.4.85: only another brand's OWN address forces it. Campaignia's address is everyone's address today, so on
  // campaignia.com the account's pick decides (before v3.4.85 Story could not be picked on production, so this never mattered).
  if (hb && hb !== DEFAULT_BRAND && allowed(hb, prod)) return { brand: hb, why: 'address' };
  if (allowed(o.userBrand, prod)) return { brand: o.userBrand, why: 'account' };
  if (allowed(o.entry, prod)) return { brand: o.entry, why: 'landing' };
  return { brand: defaultFor(prod), why: 'default' };   // v3.4.85: the only brand on, when Campaignia is off
}

// The brand a new account is given at sign-up: the same rule without step 4 (nobody is signed in yet).
function forSignup(req) {
  try {
    var host = req.hostname; var prod = isProdHost(host);
    return pick({ prod: prod, host: host, sw: readCookie(req, COOKIE_SWITCH), env: process.env.BRAND, userBrand: null, entry: readCookie(req, COOKIE_ENTRY) }).brand;
  } catch (e) { return DEFAULT_BRAND; }
}

// v3.4.75 -- the Brand Theme choice on the Account page (Ian, 2026-11-06: everyone may switch; customers switch themselves).
// The brands a person may pick here: every live brand, plus the not-yet-live ones off production. With only one
// to pick from (production today), the Account page hides the choice. `override` names a staging switch or the
// BRAND variable when one of them outranks the account, so the page can say why a change does not show.
function choicesFor(req, userBrand) {
  var host = req.hostname; var prod = isProdHost(host);
  var list = Object.keys(BRANDS).filter(function (k) { return allowed(k, prod); }).map(function (k) { return { key: k, name: BRANDS[k].name }; });
  var current = allowed(userBrand, prod) ? userBrand : defaultFor(prod);
  var r = pick({ prod: prod, host: host, sw: readCookie(req, COOKIE_SWITCH), env: process.env.BRAND, userBrand: current, entry: readCookie(req, COOKIE_ENTRY) });
  var override = ((r.why === 'switch' || r.why === 'variable' || r.why === 'address') && r.brand !== current) ? r.why : null;
  return { show: list.length > 1, current: current, brands: list, override: override, showing: r.brand };
}
function canChoose(req, key) { return allowed(key, isProdHost(req.hostname)); }

// v3.4.79 -- TD-1105. BRAND WORDS ON THE SERVER: emails and the help assistant (Ian, 2026-11-06: "Just swap...
// Campaign for Story and Session for Chapter in the emails and in the brain"). The product is still called
// Campaignia on every brand, and the logo stays. The same lists as public/js/brand-words.js (the page's swap).
const WORDS = {
  brand2: [['campaign', 'campaigns', 'story', 'stories'], ['session', 'sessions', 'chapter', 'chapters']]
};
function wordsOn(key) { return (isKnown(key) && Object.prototype.hasOwnProperty.call(WORDS, key) && WORDS[key].length) ? WORDS[key] : null; }
// People's own words (a campaign's name, a book title, a gift message) are wrapped by keep() where an email puts
// them in; the swap skips what is between the markers, and sendEmail strips every marker on every brand.
const KEEP_OPEN = '\u0001', KEEP_CLOSE = '\u0002';
function keep(v) { return (v == null || v === '') ? v : KEEP_OPEN + String(v) + KEEP_CLOSE; }
function stripKeep(s) { return (s == null) ? s : String(s).replace(/[\u0001\u0002]/g, ''); }
function swapPlain(key, s) {
  var list = wordsOn(key); if (!list || !s) return s;
  var map = {}, keys = [];
  list.forEach(function (w) { map[w[0]] = w[2]; map[w[1]] = w[3]; keys.push(w[1], w[0]); });
  // Whole words only, and never inside a web address or a file path (/sessions/12, campaign-url, .session).
  var rx = new RegExp('(?<![\\w/.?&=#-])(' + keys.join('|') + ')(?![\\w/=-])', 'gi');
  // A web address written out as text (https://... or www....) is left exactly as it is.
  return String(s).split(/((?:https?:\/\/|www\.)\S+)/i).map(function (part, i) {
    if (i % 2 === 1) return part;
    return part.replace(rx, function (hit) {
      var to = map[hit.toLowerCase()];
      if (hit === hit.toUpperCase()) return to.toUpperCase();
      if (hit.charAt(0) === hit.charAt(0).toUpperCase()) return to.charAt(0).toUpperCase() + to.slice(1);
      return to;
    });
  }).join('').replace(new RegExp('\\b(' + list.map(function (w) { return w[3] + '|' + w[2]; }).join('|') + ')(?:\\s*/\\s*|\\s+)\\1\\b', 'gi'), '$1');   // v3.4.80 -- "chapter/chapter" -> "chapter"
}
// A subject line or other plain text: swap everything outside the kept parts.
function swapText(key, s) {
  if (s == null || !wordsOn(key)) return s;
  return String(s).split(/(\u0001[\s\S]*?\u0002)/).map(function (part) { return part.charAt(0) === KEEP_OPEN ? part : swapPlain(key, part); }).join('');
}
// An email's HTML: only the words between tags; never a tag (links, class names), a <style> block, or a kept part.
function swapHtml(key, html) {
  if (html == null || !wordsOn(key)) return html;
  return String(html).split(/(<style[\s\S]*?<\/style>|<head[\s\S]*?<\/head>|<[^>]*>|\u0001[\s\S]*?\u0002)/i).map(function (part) {
    if (!part || part.charAt(0) === '<' || part.charAt(0) === KEEP_OPEN) return part;
    return swapPlain(key, part);
  }).join('');
}
// Which brand's words an email to this address gets: the account's home brand, if that brand has words and is
// allowed where this server runs. Production with only Campaignia live: no database read at all.
function appHost() { try { return new URL(process.env.APP_URL || 'https://campaignia.com').hostname; } catch (e) { return 'campaignia.com'; } }
async function emailBrand(getDb, to) {
  if (typeof to !== 'string' || !to.trim() || to.indexOf(',') !== -1) return null;
  var prod = isProdHost(appHost());
  if (!_loadedAt) await loadEnabled(getDb);   // v3.4.85: a scheduled email may go before any page has loaded the switch
  if (prod && onlyCampaignia(prod)) return null;
  var db = await getDb();
  var u = await db.prepare('SELECT home_brand FROM users WHERE LOWER(email) = LOWER(?)').get(to.trim());
  var k = (u && allowed(u.home_brand, prod)) ? u.home_brand : defaultFor(prod);   // v3.4.85: a brand switched off falls back to the default
  return (k !== DEFAULT_BRAND && !BRANDS[k].lookOnly) ? k : null;   // v3.4.82: words (if the brand has them) and look; v3.8.71: a look-only brand gets Campaignia's emails
}
// v3.4.82 -- TD-1105. THE LOOK OF AN EMAIL for an account on another brand (Ian, 2026-11-06: option B). Emails are
// built with Campaignia's colors (routes/email.js reads them through services/themeColors.js); for another brand
// each of those colors is swapped for the same name's value in that brand's theme sheet, and the banner picture
// (the Campaignia logo drawn on dark) becomes the word Campaignia as text in the brand's heading color. The product
// is still Campaignia; a brand's own banner picture can replace the text once its logo exists.
const EMAIL_NAMES = ['accent-rgb', 'accent-pale-rgb', 'accent-pale', 'accent', 'page-bg', 'on-panel', 'panel', 'button-cta', 'gold-dim-label', 'success', 'page-title'];
function readSheet(file) {
  const css = require('fs').readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const raw = {}; let m; const re = /--([\w-]+)\s*:\s*([^;]+);/g;
  while ((m = re.exec(css))) if (!(m[1] in raw)) raw[m[1]] = m[2].trim();
  const out = {};
  Object.keys(raw).forEach(function (k) {
    let v = raw[k], n = 0, p;
    while ((p = /^var\(--([\w-]+)\)$/.exec(v)) && n++ < 8) v = raw[p[1]];
    if (v !== undefined) out[k] = v;
  });
  return out;
}
const _looks = {};
function emailLookFor(key) {
  if (!isKnown(key) || key === DEFAULT_BRAND) return null;
  if (_looks[key] !== undefined) return _looks[key];
  var look = null;
  try {
    var path = require('path'), dir = path.join(__dirname, '..', 'public');
    var from = readSheet(path.join(dir, BRANDS[DEFAULT_BRAND].sheet)), to = readSheet(path.join(dir, BRANDS[key].sheet));
    var pairs = [];
    // On a light email the see-through gold carries small text as well as lines, so it takes the brand's darker
    // small-text color (--accent-text-rgb, as in the app since v3.4.74).
    var TARGET = { 'accent-rgb': 'accent-text-rgb' };
    EMAIL_NAMES.forEach(function (n) { var tn = TARGET[n] || n; if (n !== 'page-title' && from[n] && to[tn] && from[n] !== to[tn]) pairs.push([from[n], to[tn]]); });
    // Every Campaignia value must be its own (no two names share one), or a swap could pick the wrong partner.
    var seen = {}; pairs.forEach(function (p) { var k = p[0].toLowerCase(); if (seen[k] && seen[k] !== p[1]) throw new Error('two email colors share ' + p[0]); seen[k] = p[1]; });
    look = { pairs: pairs, title: to['page-title'] || to['on-panel'] || '#222222', font: to['font-heading'] || "Georgia,'Times New Roman',serif",
      tint: to['accent-rgb'] || '0,0,0', light: (to['glass-rgb'] === '255,255,255') };
  } catch (e) { console.error('[brand look] ' + (e && e.message || e)); look = null; }
  _looks[key] = look;
  return look;
}
function emailLook(key, html) {
  var look = (html == null) ? null : emailLookFor(key);
  if (!look) return html;
  var map = {}, alts = [];
  look.pairs.forEach(function (p) { map[p[0].toLowerCase()] = p[1]; alts.push(p[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')); });
  var s = String(html);
  // A light brand: the black frame and the dark see-through boxes become a soft tint of the brand's accent.
  if (look.light) {
    s = s.replace(/2px solid #000000/gi, '2px solid rgba(' + look.tint + ',0.45)')
         .replace(/rgba\(0,0,0,(0?\.\d+)\)/g, function (m, a) { return 'rgba(' + look.tint + ',' + (Math.round(parseFloat(a) * 40) / 100) + ')'; });
  }
  // One pass, so a swapped value is never swapped again; a hex value only where it ends (#c9a84c, not #c9a84c99).
  if (alts.length) s = s.replace(new RegExp('(' + alts.join('|') + ')(?![0-9a-fA-F])', 'gi'), function (hit) { return map[hit.toLowerCase()] || hit; });
  // v3.4.83 -- with the logo beside it (Ian: "You can still put the logo on these emails"): the small chest picture the
  // emails already send (Campaignia_Favicon.png, 64px, 5 KB), from the same address as the banner it replaces.
  return s.replace(/<img\b[^>]*?src="([^"]*?)Campaignia_Email_Banner(?:_v2)?\.png"[^>]*>/gi, function (m, base) {   // v3.7.47: the _v2 banner (v3.7.43) too
    return '<div style="text-align:center;padding:22px 12px 12px;line-height:1.2;">' +
      '<img src="' + base + 'Campaignia_Favicon.png" width="52" height="52" alt="" style="display:inline-block;vertical-align:middle;border:0;margin-right:10px;" />' +
      '<span style="display:inline-block;vertical-align:middle;font-family:' + look.font.replace(/"/g, "'") + ';font-size:30px;line-height:1.2;font-weight:600;letter-spacing:1px;color:' + look.title + ';">Campaignia</span></div>';
  });
}

// The help assistant: the brand the person is looking at right now (the page's cmp_brand cookie, checked
// against this host), so its answers match the screen. Returns the instruction line, or '' for Campaignia.
function helpWordsLine(req) {
  var host = req && req.hostname; var prod = isProdHost(host);
  if (prod && onlyCampaignia(prod)) return '';
  var k = readCookie(req, COOKIE_BRAND);
  var list = (allowed(k, prod) && wordsOn(k)) ? WORDS[k] : null;
  if (!list) return '';
  var pairs = list.map(function (w) { return 'a ' + w[0] + ' is called a ' + w[2] + ' (' + w[1] + ' are ' + w[3] + ')'; }).join(', and ');
  return 'BRAND WORDS: this person uses Campaignia with some words changed on every screen: ' + pairs + '. ' +
    'Use those words in every reply, for things and for screen and button names alike (so "+ New story", "My Stories", "+ New chapter"), ' +
    'even where the Brain says the other word. Buttons that already say Story, such as Generate Story, keep their names. ' +
    'The product is still called Campaignia; never call it anything else.';
}

function isPagePath(path) {
  var p = String(path || '');
  if (/^\/(api|css|js|images|fonts|uploads)\//i.test(p)) return false;
  if (/^\/(health|version)\/?$/i.test(p)) return false;
  var last = p.slice(p.lastIndexOf('/') + 1);
  return last.indexOf('.') === -1 || /\.html$/i.test(last);
}

function setCookie(res, req, name, value, maxAge) {
  res.cookie(name, value, { path: '/', sameSite: 'lax', secure: !!req.secure, httpOnly: false, maxAge: maxAge });
}
function clearCookie(res, req, name) { res.clearCookie(name, { path: '/', sameSite: 'lax', secure: !!req.secure }); }

// Express middleware for page requests. Mounted after the session, before the static files and page routes.
function middleware(getDb) {
  startRefresh(getDb);   // v3.4.85: keep the Dashboard's brand switch fresh in this process
  return async function brandForPage(req, res, next) {
    try {
      if (!_loadedAt) await loadEnabled(getDb);   // v3.4.85: once, on the first request after start
      if (req.method !== 'GET' || !isPagePath(req.path)) return next();
      var host = req.hostname; var prod = isProdHost(host);
      // Production with only Campaignia on: there is nothing to decide. No database read, no cookie.
      if (prod && onlyCampaignia(prod)) {
        if (readCookie(req, COOKIE_BRAND)) clearCookie(res, req, COOKIE_BRAND);
        return next();
      }
      var sw = readCookie(req, COOKIE_SWITCH);
      var cleared = false;
      if (!prod && typeof req.query.brand === 'string') {
        var q = req.query.brand.trim().toLowerCase();
        if (q === 'clear' || q === 'off' || q === '') { clearCookie(res, req, COOKIE_SWITCH); clearCookie(res, req, COOKIE_ENTRY); sw = null; cleared = true; }   // v3.7.47: the landing page too
        else if (isKnown(q)) { setCookie(res, req, COOKIE_SWITCH, q, 30 * DAY); sw = q; }
      }
      var entry = cleared ? null : readCookie(req, COOKIE_ENTRY);
      var lb = landingBrand(req.path);
      if (lb && allowed(lb, prod)) { if (entry !== lb) setCookie(res, req, COOKIE_ENTRY, lb, 180 * DAY); entry = lb; }
      var userBrand = null;
      if (req.session && req.session.userId) {
        if (req.session.brandUid !== req.session.userId) {
          var db = await getDb();
          var u = await db.prepare('SELECT home_brand FROM users WHERE id = ?').get(req.session.userId);
          req.session.brand = (u && isKnown(u.home_brand)) ? u.home_brand : DEFAULT_BRAND;
          req.session.brandUid = req.session.userId;
        }
        userBrand = req.session.brand;
      }
      var r = pick({ prod: prod, host: host, sw: sw, env: process.env.BRAND, userBrand: userBrand, entry: entry });
      req.brand = r.brand;
      var cur = readCookie(req, COOKIE_BRAND);
      if (r.brand === DEFAULT_BRAND) { if (cur) clearCookie(res, req, COOKIE_BRAND); }
      else if (cur !== r.brand) setCookie(res, req, COOKIE_BRAND, r.brand, 30 * DAY);
    } catch (e) {
      console.error('[brand] ' + (e && e.message || e));
    }
    next();
  };
}

// v3.8.65 -- WHERE STRIPE SENDS A BUYER BACK (Ian, 2026-12-04: rememoir.com is the Rememoir site). Sign-ins do not cross
// domains, so a buyer on another brand's own address must come back to that address, or they land signed out. On any other
// address (campaignia.com, staging, Railway) it is exactly what it was: the PUBLIC_BASE_URL setting.
function returnBase(req, fallback) {
  var h = String((req && req.hostname) || '').toLowerCase(); var b = hostBrand(h);
  return (b && b !== DEFAULT_BRAND) ? 'https://' + h : fallback;
}
module.exports = { returnBase: returnBase, BRANDS: BRANDS, DEFAULT_BRAND: DEFAULT_BRAND, isKnown: isKnown, isProdHost: isProdHost, pick: pick, forSignup: forSignup, isPagePath: isPagePath, landingBrand: landingBrand, middleware: middleware, choicesFor: choicesFor, canChoose: canChoose,
  WORDS: WORDS, wordsOn: wordsOn, keep: keep, stripKeep: stripKeep, swapText: swapText, swapHtml: swapHtml, emailBrand: emailBrand, helpWordsLine: helpWordsLine, emailLook: emailLook,
  SETTING_KEY: SETTING_KEY, enabledList: enabledList, defaultFor: defaultFor, loadEnabled: loadEnabled, saveEnabled: saveEnabled, adminView: adminView };   // v3.4.85

// v3.8.83 -- BRANDED EMAILS AND CHECKOUT (Ian, 2026-12-06: "brand it by the buyer's account"). The brand an ACCOUNT
// belongs to (users.home_brand), by user id: 'campaignia', 'brand2', ... A brand switched off, or a look-only trial
// brand, counts as Campaignia. Never throws: a failed lookup answers Campaignia.
async function accountBrand(getDb, userId) {
  try {
    if (userId == null) return DEFAULT_BRAND;
    var prod = isProdHost(appHost());
    if (!_loadedAt) await loadEnabled(getDb);
    var db = await getDb();
    var u = await db.prepare('SELECT home_brand FROM users WHERE id = ?').get(userId);
    var k = (u && allowed(u.home_brand, prod)) ? u.home_brand : defaultFor(prod);
    return (BRANDS[k] && !BRANDS[k].lookOnly) ? k : DEFAULT_BRAND;
  } catch (e) { console.error('[brand] accountBrand: ' + (e && e.message || e)); return DEFAULT_BRAND; }
}
// Who an email to an account on another brand comes from, where its links go, and its name. Campaignia has none:
// its emails are exactly as before. site is used only on production (staging links stay on staging).
const EMAIL_IDENTITY = {
  brand2: { name: 'Rememoir', from: 'noreply@rememoir.com', replyTo: 'support@rememoir.com', site: 'https://rememoir.com', mailDomain: 'rememoir.com', logo: 'brand/rememoir-checkout-logo.png', logoWidth: 260, tagline: 'Your stories, kept forever.', button: { bg: '#111111', fg: '#ffffff' }, heading: '#111111' }   // v3.8.86 tagline (Ian)
};
// The brand's name, its own address and its own links in a Campaignia-built email. 'Campaignia' as a word becomes the
// brand's name; never inside a picture's file name (Campaignia_Favicon.png) or an address (campaignia.com), which are
// lower case or followed by _ . or a letter. The banner emailLook drew (chest icon + the word) becomes the brand's
// lettering with no Campaignia icon.
function brandEmailText(key, s) {
  var id = EMAIL_IDENTITY[key]; if (!id || s == null) return s;
  return String(s).replace(/(?<![\w\/.@-])Campaignia(?![\w@-]|\.\w)/g, id.name);
}
function brandEmailHtml(key, html) {
  var id = EMAIL_IDENTITY[key]; if (!id || html == null) return html;
  var s = String(html);
  // v3.8.85 (Ian, 2026-12-06: the lettered banner "doesn't look quite right"): email programs cannot load the logo font, so the
  // banner is the logo PICTURE (the one Stripe checkout shows), from the same picture folder as the icon it replaces.
  if (id.logo) s = s.replace(/<img src="([^"]*)Campaignia_Favicon\.png" width="52" height="52" alt="" style="[^"]*" \/><span style="[^"]*">Campaignia<\/span><\/div>/g, function (m, base) {
    return '<img src="' + base + id.logo + '" width="' + id.logoWidth + '" alt="' + id.name + '" style="display:inline-block;border:0;max-width:100%;height:auto;" /></div>';
  });
  // v3.8.86 (Ian, 2026-12-06): the footer slogan is Campaignia's; the brand's own line replaces it.
  if (id.tagline) s = s.replace(/You make it legendary\. Campaignia makes it forever\./g, id.tagline);
  // v3.8.95 (testers, 2026-12-06): some emails (the gift ones, receipts, order mail) carry their own footer and never had the
  // slogan line, so the brand's line is added at the foot of any that lacks it. And their headings drawn in the theme's accent
  // (2.6:1 on Rememoir's cream) take the brand's heading colour.
  if (id.tagline && s.indexOf(id.tagline) < 0 && /<\/body>/.test(s)) s = s.replace(/(\s*<\/div>\s*<\/body>)/, '\n    <div style="padding:14px 32px 20px;font-size:12px;color:#6b6d63;text-align:center;">' + id.mailDomain + ' &nbsp;&middot;&nbsp; ' + id.tagline + '</div>$1');
  if (id.heading) s = s.replace(/(\.title\s*\{[^}]*?color:\s*)[^;}]+;/g, '$1' + id.heading + ';');
  if (id.heading) s = s.replace(/(<div style="font-size:(?:18|20|22)px;color:)[^;"]+;/g, '$1' + id.heading + ';');   // v3.8.96: the headings drawn inline (invite, joined, welcome)
  if (id.heading) s = s.replace(/(<span style="color:)[^;"]+(;word-break:break-all;)/g, '$1' + id.heading + '$2');   // and the pasteable link under a button
  // v3.8.89 (Ian, 2026-12-06: "the round black buttons"): the brand's buttons, as on its pages. An email button is the only
  // thing styled 'background; color; text-decoration:none; ... border-radius:0' (in a <style> rule or inline).
  if (id.button) s = s.replace(/background:(\s*)#[0-9a-fA-F]{3,8};(\s*)color:(\s*)#[0-9a-fA-F]{3,8};(\s*)text-decoration:(\s*)none;([^"}]*?)border-radius:(\s*)0;/g, function (m, a, b, c, d, e, mid, f) {
    return 'background:' + a + id.button.bg + ';' + b + 'color:' + c + id.button.fg + ';' + d + 'text-decoration:' + e + 'none;' + mid + 'border-radius:' + f + '999px;';
  });
  s = s.replace(/\b(support|info)@campaignia\.com\b/gi, function (m, who) { return who.toLowerCase() + '@' + id.mailDomain; });
  if (isProdHost(appHost())) s = s.replace(/https:\/\/(?:www\.)?campaignia\.com(?=[\/"'\s<?#.,;:)]|$)/gi, id.site);
  // v3.8.92 (Ian, 2026-12-06: "maybe we pass the brand around with all the URLs"). Staging has one address for every brand, so a
  // link back to it carries the staging switch (?brand=<key>) and opens in this email's brand. Production is untouched: the
  // brand's own address (rememoir.com) already decides. The switch is remembered by that browser until ?brand=clear.
  else { var h92 = appHost().toLowerCase().replace(/^www\./, ''); s = s.replace(/href="(https?:\/\/([^\/"?#]+)[^"]*)"/gi, function (m, u, host) {
    if (host.toLowerCase().replace(/^www\./, '') !== h92) return m;
    var i = u.indexOf('#'), b = i < 0 ? u : u.slice(0, i), hash = i < 0 ? '' : u.slice(i);
    if (/[?&](amp;)?brand=/.test(b)) return m;
    return 'href="' + b + (b.indexOf('?') < 0 ? '?' : '&amp;') + 'brand=' + key + hash + '"';
  }); }
  s = s.replace(/(?<![\w\/.@-])(?:www\.)?campaignia\.com(?![\w\/-])/gi, id.mailDomain);   // the address written as words (a footer)
  return brandEmailText(key, s);
}
// v3.8.90 -- THE BRAND OF THE SITE A REQUEST CAME FROM (Ian, 2026-12-06: a gift "wherever the gift is bought from should get
// that brand"). The address decides (rememoir.com = Rememoir); elsewhere (staging, Railway) the page's own brand cookie, which
// the page middleware sets. A brand switched off, or a look-only trial brand, counts as Campaignia. Works on API calls too.
function siteBrand(req) {
  try {
    var host = req && req.hostname; var prod = isProdHost(host);
    if (prod && onlyCampaignia(prod)) return DEFAULT_BRAND;
    var k = hostBrand(host) || readCookie(req, COOKIE_BRAND);
    return (k && allowed(k, prod) && !BRANDS[k].lookOnly) ? k : DEFAULT_BRAND;
  } catch (e) { return DEFAULT_BRAND; }
}
module.exports.siteBrand = siteBrand;
module.exports.accountBrand = accountBrand;
module.exports.EMAIL_IDENTITY = EMAIL_IDENTITY;
module.exports.brandEmailText = brandEmailText;
module.exports.brandEmailHtml = brandEmailHtml;
