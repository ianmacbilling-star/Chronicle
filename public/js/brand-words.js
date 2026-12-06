'use strict';
// v3.4.77 -- TD-1105. BRAND WORDS, the quick way (Ian, 2026-11-06: "Go with A for now").
//
// Story calls a campaign a STORY and a session a CHAPTER. Rather than change the 300-500 places the app
// writes those words, this script swaps them on screen, for brands that have a word list below. Campaignia
// has none, so on Campaignia the script reads one cookie and stops: nothing is walked, nothing observed.
//
// WHAT IT SWAPS: whole words only (Campaignia is never touched), in the page's own text, its tooltips,
// placeholders and button labels, keeping the case: Campaign -> Story, campaigns -> stories, SESSION -> CHAPTER.
// New text is caught as it appears (pop-ups, messages, redrawn screens) by one MutationObserver.
//
// WHAT IT NEVER TOUCHES: what people wrote. Text boxes and form fields, and the places that show a person's
// own words -- story and chapter names, descriptions, character names, panel titles, narrative and captions --
// are listed in KEEP below. A new place that shows people's words gets its class added there, or
// data-no-words on the element. Native browser pop-ups (confirm, alert) are not swapped.
//
// THE LONG-TERM PLAN (option B): each place asks the brand for its word. The lists below carry over as they are.
(function () {
  var WORDS = {
    brand2: [['campaign', 'campaigns', 'story', 'stories'], ['session', 'sessions', 'chapter', 'chapters'], ['party member', 'party members', 'contributor', 'contributors']]   // v3.8.97 (Ian, 2026-12-06): members on Rememoir are contributors
  };
  // v3.8.54 (Ian, 2026-12-02: "Rememoir isn't final but it's definitely not going to be story") -- the brand's product name.
  // Campaignia becomes this name on screen, in titles and tooltips; web and email addresses (campaignia.com) are left alone,
  // and so is anything in KEEP. The Campaignia logo pictures become the name in letters (doLogo below).
  var NAMES = { brand2: 'Rememoir' };
  // v3.8.66 -- the brand's stand-in logo in letters (Ian, 2026-12-04: Rememoir in caps, RE in terracotta, until Wade's logo).
  var MARKS = { brand2: { html: '<span class="re">Re</span>memoir', solo: '<span class="re">R</span>', css: "@font-face{font-family:'RememoirLogo';src:url('/fonts/brand2/rememoir-logo.woff2') format('woff2');font-weight:600;font-style:normal;font-display:swap;}html[data-brand] .rm-mark{font-family:'RememoirLogo','Cormorant Garamond',Georgia,serif;font-weight:600;text-transform:uppercase;letter-spacing:0.28em;margin-right:-0.28em;position:relative;display:inline-block;line-height:1.15;padding-bottom:0.24em;white-space:nowrap;}html[data-brand] .rm-mark::after{content:'';position:absolute;left:calc(50% - 0.14em);bottom:0;width:1.3em;height:1px;background:#b0603c;transform:translateX(-50%);}html[data-brand] .rm-mark .re{color:#b0603c;}html[data-brand] .rm-mark.solo{margin-right:0;letter-spacing:0;padding-bottom:0;}html[data-brand] .rm-mark.solo::after{display:none;}html[data-brand] .rm-mark *{font-family:inherit;}html[data-brand] .rm-mark{color:#111111;text-shadow:none;}" } };

  var brand = null;
  try { var m = document.cookie.match(/(?:^|;\s*)cmp_brand=([^;]+)/); brand = m ? decodeURIComponent(m[1]) : null; } catch (e) { brand = null; }
  var list = brand && Object.prototype.hasOwnProperty.call(WORDS, brand) ? WORDS[brand] : null;
  var NAME = brand && Object.prototype.hasOwnProperty.call(NAMES, brand) ? NAMES[brand] : null;
  if ((!list || !list.length) && !NAME) return;
  list = list || [];

  var MAP = {}; var keys = [];
  list.forEach(function (w) { MAP[w[0]] = w[2]; MAP[w[1]] = w[3]; keys.push(w[1], w[0]); });
  var RX = keys.length ? new RegExp('\\b(' + keys.join('|') + ')\\b', 'gi') : /(?!)/g;
  var TEST = keys.length ? new RegExp('\\b(' + keys.join('|') + ')\\b', 'i') : /(?!)/;
  // The name: Campaignia or CAMPAIGNIA as a word, not inside an address (campaignia.com, support@campaignia.com, /campaignia/).
  var NRX = /(^|[^@.\/\w-])(Campaignia|CAMPAIGNIA)(?![\w@-]|\.\w)/g, NTEST = /(^|[^@.\/\w-])(Campaignia|CAMPAIGNIA)(?![\w@-]|\.\w)/;
  function has(s) { return TEST.test(s) || (!!NAME && NTEST.test(s)); }
  // v3.4.80 -- a swap can double a word where the text already named both ("session/chapter" -> "chapter/chapter",
  // "campaign story" -> "story story"); DUP folds such a pair of the brand's own words back into one.
  var TO = []; list.forEach(function (w) { TO.push(w[3], w[2]); });
  var DUP = new RegExp('\\b(' + TO.join('|') + ')(?:\\s*/\\s*|\\s+)\\1\\b', 'gi');
  function swap(s) {
    return s.replace(RX, function (hit) {
      var to = MAP[hit.toLowerCase()];
      if (hit === hit.toUpperCase()) return to.toUpperCase();
      if (hit.charAt(0) === hit.charAt(0).toUpperCase()) return to.charAt(0).toUpperCase() + to.slice(1);
      return to;
    }).replace(DUP, '$1').replace(NRX, function (m, pre, hit) {
      return NAME ? pre + (hit === 'CAMPAIGNIA' ? NAME.toUpperCase() : NAME) : m;
    });
  }

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, INPUT: 1, CODE: 1, PRE: 1, NOSCRIPT: 1, SELECT: 1, OPTION: 1 };
  var KEEP = [
    '[data-no-words]', '[contenteditable]', '[contenteditable="true"]',
    '.campaign-card-name', '.campaign-card-desc', '.session-card-title',
    '#sidebar-campaign-name', '#sessions-camp-name', '#sessions-camp-desc', '#novel-cover-title', '#novel-cover-sub',
    '.char-name', '.char-desc', '.moment-title', '.review-panel-title', '.review-nar-text', '.archive-title',
    '.member-row-name', '.review-chip', '.style-card-name', '.style-card-desc',
    '.wc-ba-text', '.wc-opt-text',   // v3.4.80: '.gs-text' (the Getting started guide's own words) no longer kept
    '.novel-caption', '.novel-panel-inner', '.novel-chapter-header',
    '.breadcrumb-link', '.breadcrumb-current'
  ].join(',');
  // The breadcrumb mixes our words ("My Campaigns") with people's names, one per piece: swap a piece only
  // when the whole piece is one of our own labels.
  var CRUMB = /^\s*(my\s+)?(campaigns?|sessions?)\s*$/i;

  function kept(el) {
    for (var e = el; e && e.nodeType === 1; e = e.parentElement) {
      if (SKIP_TAGS[e.tagName]) return true;
    }
    return !!(el && el.closest && el.closest(KEEP));
  }
  function doText(t) {
    var v = t.nodeValue; if (!v || !has(v)) return;
    var p = t.parentElement; if (!p) return;
    if (kept(p)) {
      if (p.matches && p.matches('.breadcrumb-link,.breadcrumb-current') && CRUMB.test(v) && !p.closest('[data-no-words]')) t.nodeValue = swap(v);
      return;
    }
    t.nodeValue = swap(v);
  }
  var ATTRS = ['title', 'placeholder', 'aria-label', 'data-tip'];
  function doAttrs(el) {
    if (kept(el) && !(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return;
    if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.parentElement && el.parentElement.closest(KEEP)) return;
    for (var i = 0; i < ATTRS.length; i++) {
      var a = el.getAttribute(ATTRS[i]); if (a && has(a)) el.setAttribute(ATTRS[i], swap(a));
    }
    if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit') && el.value && has(el.value)) el.value = swap(el.value);
  }
  // v3.8.54 -- a Campaignia logo picture that is showing becomes the brand's name in letters (the mark alone, its first letter).
  var LOGO = /\/images\/Campaignia_(Logo|Wordmark_White|Wordmark|Mark_White)\.png/;
  function markCss() {
    var mk = brand && Object.prototype.hasOwnProperty.call(MARKS, brand) ? MARKS[brand] : null; if (!mk) return false;
    if (!document.getElementById('rm-mark-css')) { var st = document.createElement('style'); st.id = 'rm-mark-css'; st.textContent = mk.css; (document.head || document.documentElement).appendChild(st); }
    return true;
  }
  function doLogo(img) {
    if (!NAME || img.getAttribute('data-rm') || !LOGO.test(img.getAttribute('src') || '')) return;
    img.setAttribute('data-rm', '1');
    var cs = getComputedStyle(img); if (cs.display === 'none' || cs.visibility === 'hidden') return;
    var lbl = img.parentNode && img.parentNode.querySelector('[class*="logo-text"],[class*="logo-name"],[class*="logo-label"]');
    if (lbl) { img.style.display = 'none'; if (markCss()) { lbl.innerHTML = '<span class="rm-mark" data-no-words>' + MARKS[brand].html + '</span>'; if (getComputedStyle(lbl).display === 'block') lbl.style.textAlign = 'center'; } return; }   // v3.8.67: a label on its own line (sign-in) is centred   // the name is already written beside it: write it as the logo
    var h = parseFloat(cs.height) || img.height || 32, mark = /Mark_White/.test(img.getAttribute('src')), blk = cs.display === 'block';
    var s = document.createElement('span'); s.className = 'rm-wordmark'; s.setAttribute('data-no-words', '');
    if (markCss()) { s.className += ' rm-mark' + (mark ? ' solo' : ''); s.innerHTML = mark ? MARKS[brand].solo : MARKS[brand].html; } else s.textContent = mark ? NAME.charAt(0) : NAME;
    s.style.cssText = 'display:' + (blk ? 'block' : 'inline-block') + ';' + (MARKS[brand] ? '' : 'font-family:var(--font-display,Manrope,"Helvetica Neue",Arial,sans-serif);') +
      (MARKS[brand] ? '' : 'font-weight:600;letter-spacing:-0.01em;line-height:1.1;') + 'white-space:nowrap;color:inherit;text-align:center;vertical-align:middle;' +
      'font-size:' + Math.max(16, Math.min(30, Math.round(h * (mark ? 0.8 : (MARKS[brand] ? 0.5 : 0.6))))) + 'px;margin:' + (blk ? cs.marginTop + ' auto ' + cs.marginBottom : cs.margin) + ';';
    img.style.display = 'none'; img.parentNode.insertBefore(s, img.nextSibling);
  }
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { doText(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) { if (SKIP_TAGS[root.tagName] && root.tagName !== 'INPUT' && root.tagName !== 'TEXTAREA') return; doAttrs(root); if (root.tagName === 'IMG') doLogo(root); }
    var w = document.createTreeWalker(root, 5, null); var n;   // 5 = elements and text
    while ((n = w.nextNode())) {
      if (n.nodeType === 3) doText(n);
      else if (n.nodeType === 1) {
        if (n.tagName === 'IMG') doLogo(n);
        if (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA') doAttrs(n);
        else if (!SKIP_TAGS[n.tagName]) doAttrs(n);
      }
    }
  }

  function start() {
    walk(document.body);
    var title = document.title; if (title && has(title)) document.title = swap(title);
    new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        var r = recs[i];
        if (r.type === 'characterData') doText(r.target);
        else if (r.type === 'attributes') { if (r.target.nodeType === 1) doAttrs(r.target); }
        else for (var j = 0; j < r.addedNodes.length; j++) walk(r.addedNodes[j]);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }
  window.cmpBrandWord = swap;   // for code that builds a native confirm()/alert() later (option B)
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
