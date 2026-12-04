// ============================================================
// TOKEN SYSTEM — core logic + endpoints (Phase 1)
// ============================================================
// Balance is derived by summing token_ledger (single source of truth).
// Two buckets: 'utlt' (monthly grant, expires) and 'cot' (carry-over,
// never expires). Spend order: utlt first, then cot.
//
// Per-model cost lives in app_settings as token_cost:<model>, default 1.
// Stripe is NOT wired here yet — creditTokens is the seam Stripe will
// call later. For now an admin endpoint credits tokens for testing.

const express = require('express');
const router = express.Router();
const { getDb } = require('../database/db');
const { friendlyError } = require('../middleware/friendlyErrors');
const { getTier, saveTierConfig, canPurchaseTokens, isComingSoon, getMomentRange, getEffectiveTier } = require('../middleware/tiers');   // v3.8.10 isComingSoon; v3.8.16 the last two
const { getPack, listPacks } = require('../services/billing/packs');
const { getPass, listPasses } = require('../services/billing/passes');   // v3.0.923 -- TD-780
const subscriptionPause = require('../services/billing/subscriptionPause');   // v3.1.45 -- TD-938
const stripeProvider = require('../services/billing/stripeProvider');
const { ensureStripeCustomer, linkPaymentCustomer } = require('../services/billing/stripeCustomer');   // v3.0.945 -- TD-791
const { logDebug } = require('./debug');
const { isTesterEmail } = require('../middleware/auth');   // v3.0.672 -- TD-475

// Pull the diagnostic fields Stripe hangs off a thrown error so the debug log
// captures WHY a billing call failed (bad price vs. bad customer, mode mismatch,
// archived/one-time price, etc.). Never surfaced to the user -- logs only. Safe on
// non-Stripe errors too. `extra` folds in call-site context (tier, priceId, ...).
function stripeErrDetail(e, extra) {
  const d = {
    message: (e && e.message) || String(e),
    type: (e && e.type) || '',
    code: (e && e.code) || '',
    param: (e && e.param) || '',
    statusCode: (e && (e.statusCode || e.status)) || '',
    requestId: (e && e.requestId) || '',
    docUrl: (e && e.doc_url) || ''
  };
  if (extra) { for (const k in extra) { d[k] = extra[k]; } }
  return d;
}

// ------------------------------------------------------------
// Cost lookup — per model, defaults to 1 if unset.
// ------------------------------------------------------------
async function getTokenCost(model) {
  try {
    const db = await getDb();
    const key = 'token_cost:' + (model || 'nano2');
    const row = await db.prepare("SELECT value FROM app_settings WHERE setting_key = ?").get(key);
    // v3.6.80 -- TD-1148 stage 2 (Ian, 2026-11-17: pictures priced by the model their art style uses). A token_cost:<model>
    // setting still pins the price; without one, the picture's model cost (Financial tab) at our cost per token, nearest
    // token, never below 1. With no known cost for the model, 1 as before.
    if (row && row.value != null && String(row.value).trim() !== '') {
      const pinned = parseInt(row.value, 10);
      if (Number.isFinite(pinned) && pinned >= 0) return pinned;
    }
    const ac = require('../services/aiCost');
    const usd = await ac.imageUsd(model || 'nano2');
    if (usd == null) return 1;
    return ac.tokensFor(usd, await ac.centsPerToken('picture'));
  } catch (e) {
    return 1;
  }
}
// v3.6.80: the pin, if any (the Financial tab shows it)
async function getTokenCostPin(model) {
  try {
    const db = await getDb();
    const row = await db.prepare("SELECT value FROM app_settings WHERE setting_key = ?").get('token_cost:' + (model || 'nano2'));
    const n = row && row.value != null && String(row.value).trim() !== '' ? parseInt(row.value, 10) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch (e) { return null; }
}

// ------------------------------------------------------------
// Balance — sum the ledger, per bucket and total.
// ------------------------------------------------------------
async function getBalance(userId) {
  const db = await getDb();
  const rows = await db.prepare(
    "SELECT bucket, COALESCE(SUM(amount),0) AS bal FROM token_ledger WHERE user_id = ? GROUP BY bucket"
  ).all(userId);
  let utlt = 0, cot = 0;
  for (const r of rows) {
    if (r.bucket === 'utlt') utlt = parseInt(r.bal, 10) || 0;
    else if (r.bucket === 'cot') cot = parseInt(r.bal, 10) || 0;
  }
  return { utlt, cot, total: utlt + cot };
}

// ------------------------------------------------------------
// UTOLT monthly grant + expiry (use-it-or-lose-it).
// currentCycleKey is the calendar month for now; TODO(stripe): swap to
// the user's billing-cycle window once subscriptions land.
// ------------------------------------------------------------
function currentCycleKey() {
  const d = new Date();
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2);
}

// Grants this cycle's utlt allotment for the user's ACCOUNT tier exactly once
// per cycle. Before granting, any leftover utlt from a prior cycle is expired
// (zeroed) -- that is the "lose it" half. Idempotent: a marker ledger row
// (event_type 'monthly_grant', source=cycle) short-circuits repeat calls to a
// single SELECT. The cot (carry-over) bucket is never touched here.
// NOTE: not transaction-locked; a rare double-call at a cycle boundary could
// double-grant once. Acceptable for the stub; tighten with a unique index later.
async function ensureMonthlyGrant(userId, cycleKey) {
  if (!userId) return { skipped: true };
  const db = await getDb();
  // cycleKey lets the caller key the grant on the SUBSCRIPTION billing period (the
  // Stripe invoice id) instead of the calendar month, so exactly one grant fires per
  // renewal. Falls back to the calendar month when no key is supplied.
  const cycle = cycleKey || currentCycleKey();
  const got = await db.prepare(
    "SELECT 1 AS x FROM token_ledger WHERE user_id = ? AND event_type = 'monthly_grant' AND source = ? LIMIT 1"
  ).get(userId, cycle);
  if (got) return { skipped: true, cycle: cycle };
  // Account tier's monthly allotments (own tier, not effective campaign tier).
  // UTOLT is use-it-or-lose-it (expires each cycle); CO carries over forever.
  let allotUtlt = 0, allotCot = 0;
  try {
    const u = await db.prepare('SELECT tier FROM users WHERE id = ?').get(userId);
    const tier = getTier((u && u.tier) || 'copper');
    allotUtlt = parseInt(tier && tier.monthly_utlt, 10);
    allotCot = parseInt(tier && tier.monthly_cot, 10);
    if (!Number.isFinite(allotUtlt) || allotUtlt < 0) allotUtlt = 0;
    if (!Number.isFinite(allotCot) || allotCot < 0) allotCot = 0;
  } catch (e) { allotUtlt = 0; allotCot = 0; }
  // Expire any leftover utlt from prior cycles (the "lose it" half).
  const bal = await getBalance(userId);
  if (bal.utlt > 0) {
    await db.prepare(
      "INSERT INTO token_ledger (user_id, amount, bucket, event_type, source) VALUES (?, ?, 'utlt', 'utlt_expire', ?)"
    ).run(userId, -bal.utlt, cycle);
  }
  // Grant this cycle's utlt (a 0-amount row still serves as the once-per-cycle marker).
  await db.prepare(
    "INSERT INTO token_ledger (user_id, amount, bucket, event_type, source) VALUES (?, ?, 'utlt', 'monthly_grant', ?)"
  ).run(userId, allotUtlt, cycle);
  // Grant this cycle's cot (carry-over; accumulates, never expires).
  if (allotCot > 0) {
    await db.prepare(
      "INSERT INTO token_ledger (user_id, amount, bucket, event_type, source) VALUES (?, ?, 'cot', 'monthly_cot_grant', ?)"
    ).run(userId, allotCot, cycle);
  }
  // v3.0.966 -- TD-841. `expired` is the leftover UTOLT this call just zeroed (0 when there
  // was none). It is REPORTED, not computed here: the figure is `bal.utlt`, read above and
  // already written to the ledger as utlt_expire. The receipt renders it so that grant minus
  // expiry -- which is what the header moves by -- can be seen rather than inferred.
  return { skipped: false, cycle: cycle, utlt: allotUtlt, cot: allotCot, expired: (bal.utlt > 0 ? bal.utlt : 0) };
}

async function canAfford(userId, cost) {
  const { total } = await getBalance(userId);
  return total >= cost;
}

// Session-reserve gate for CHARACTER generation. A tier may fence off
// `session_reserve` tokens that ONLY session rendering may spend, so a trial
// user can't burn everything on character art and never reach a session.
// blocked = a character spend of `cost` would drop the total below the reserve.
async function characterReserveStatus(userId, cost) {
  const db = await getDb();
  const u = await db.prepare('SELECT tier FROM users WHERE id = ?').get(userId);
  const tier = getTier((u && u.tier) || 'copper');
  const reserve = Number(tier.session_reserve) > 0 ? Number(tier.session_reserve) : 0;
  const { total } = await getBalance(userId);
  if (!reserve) return { blocked: false, reserve: 0, balance: total };
  return { blocked: (total - cost) < reserve, reserve: reserve, balance: total };
}

// ------------------------------------------------------------
// Credit tokens. bucket defaults to 'cot' (purchases, bonuses, carry-
// over all land in cot). Monthly grants pass bucket='utlt'.
// Writes a single positive ledger row. This is the seam Stripe calls.
// ------------------------------------------------------------
async function creditTokens(userId, amount, opts = {}) {
  if (!amount || amount <= 0) throw new Error('Credit amount must be positive');
  const db = await getDb();
  const bucket = opts.bucket || 'cot';
  const eventType = opts.event_type || 'manual_credit';
  await db.prepare(
    `INSERT INTO token_ledger
       (user_id, amount, bucket, event_type, source, triggered_by_user_id, related_campaign_id, related_purchase_id, stripe_event_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    userId, amount, bucket, eventType,
    opts.source || null,
    opts.triggered_by_user_id || null,
    opts.related_campaign_id || null,
    opts.related_purchase_id || null,
    opts.stripe_event_id || null
  );
  return getBalance(userId);
}

// ------------------------------------------------------------
// Spend tokens. Debits utlt first, then cot. Writes one negative
// ledger row per bucket touched. Throws if insufficient balance —
// callers must check canAfford first for batch all-or-nothing.
// ------------------------------------------------------------
async function spendTokens(userId, amount, opts = {}) {
  if (!amount || amount <= 0) throw new Error('Spend amount must be positive');
  // v3.6.54 -- TD-1155 backstop. The routes refuse a frozen user before any work (frozenGate); a spend that
  // still arrives for one is refused here and logged, so a frozen account is never charged. A route that
  // shows up in this log belongs in FROZEN_SPEND_ROUTES.
  if (await require('../middleware/tiers').frozenIn(userId, opts.related_campaign_id || null)) {
    console.error('[frozen] spend refused: user ' + userId + ', ' + amount + ' token(s), ' + (opts.source || '?') + ', campaign ' + (opts.related_campaign_id || '-'));
    try { await logDebug(userId, { level: 'error', source: 'api', page: 'Tokens', fn: 'spendTokens', message: 'Frozen account: spend refused (' + (opts.source || '?') + '). This route is missing from FROZEN_SPEND_ROUTES.' }); } catch (_e) {}
    const err = new Error('Frozen account');
    err.code = 'FROZEN';
    throw err;
  }
  const db = await getDb();
  const bal = await getBalance(userId);
  if (bal.total < amount) {
    const err = new Error('Insufficient tokens');
    err.code = 'INSUFFICIENT_TOKENS';
    err.balance = bal;
    throw err;
  }
  const eventType = opts.event_type || 'generation_spend';
  const fromUtlt = Math.min(bal.utlt, amount);
  const fromCot = amount - fromUtlt;

  if (fromUtlt > 0) {
    await db.prepare(
      `INSERT INTO token_ledger (user_id, amount, bucket, event_type, source, related_campaign_id)
       VALUES (?, ?, 'utlt', ?, ?, ?)`
    ).run(userId, -fromUtlt, eventType, opts.source || null, opts.related_campaign_id || null);
  }
  if (fromCot > 0) {
    await db.prepare(
      `INSERT INTO token_ledger (user_id, amount, bucket, event_type, source, related_campaign_id)
       VALUES (?, ?, 'cot', ?, ?, ?)`
    ).run(userId, -fromCot, eventType, opts.source || null, opts.related_campaign_id || null);
  }
  return getBalance(userId);
}

// ------------------------------------------------------------
// Routes
// ------------------------------------------------------------
function requireSession(req, res) {
  if (!req.session || !req.session.userId) {
    res.status(401).json({ error: 'Not authenticated' });
    return false;
  }
  return true;
}

// v3.0.672 -- TD-475. The tester twin of the local requireAdmin below. Local because this file
// already has its own boolean-returning gate rather than middleware, and one file with two
// calling conventions for the same question is how a gate gets called and its answer ignored.
async function requireAdminOrTesterLocal(req, res) {
  const db = await getDb();
  const user = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
  const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim()).filter(Boolean);
  if (user && (adminEmails.includes(user.email) || isTesterEmail(user.email))) return true;
  res.status(403).json({ error: 'Admin access required' });
  return false;
}

// v3.3.57 -- TD-1070. THE DISCOUNT CODE THIS BUYER TYPED AT SIGN-UP, IF IT FITS THIS PURCHASE: the Stripe promotion
// code id to apply at checkout (services/billing/stripeProvider.js createWithSignupDiscount), or null. It fits when
// the code is one of ours with a Stripe side, is on, has not expired, covers this product (token_pack, pass,
// sub:silver / sub:gold / sub:platinum), and this account has not already used it on a purchase (every completed
// checkout records its code -- recordAndGrantPromo). Stripe still has the last word (first purchase only, total
// uses); if it refuses, the checkout opens without the code. Any failure here means "no code", never "no checkout".
async function signupDiscountFor(userId, productKey) {
  try {
    const db = await getDb();
    const u = await db.prepare('SELECT signup_promo_code FROM users WHERE id = ?').get(userId);
    const code = (u && u.signup_promo_code) ? String(u.signup_promo_code).trim().toUpperCase() : '';
    if (!code) return null;
    const p = await db.prepare('SELECT id, active, expires_at, products, stripe_promotion_code_id FROM promo_codes WHERE code = ?').get(code);
    if (!p || !p.active || !p.stripe_promotion_code_id) return null;
    if (p.expires_at && new Date(p.expires_at) < new Date()) return null;
    let prods = p.products;
    if (typeof prods === 'string') { try { prods = JSON.parse(prods); } catch (e) { prods = null; } }
    if (!Array.isArray(prods) || prods.indexOf(productKey) < 0) return null;
    const used = await db.prepare("SELECT 1 AS x FROM promo_redemptions WHERE user_id = ? AND promo_code_id = ? AND context = 'purchase' LIMIT 1").get(userId, p.id);
    if (used) return null;
    return p.stripe_promotion_code_id;
  } catch (e) {
    console.error('sign-up discount lookup failed (checkout goes ahead without it):', e && e.message);
    return null;
  }
}

// v3.3.50 -- TD-1063. A TESTER CAN HOLD AT MOST 1000 TOKENS THAT THEY GAVE THEMSELVES (Ian: "cap it at how many tokens
// they can have at any given time... no more than 1000. That way they can always add more... but they can never end
// up with more than 1000"). Applies to the three self-only testing controls below; admins are never capped, and
// tokens anybody buys are not touched. Returns the cap for this caller, or null for an admin.
const TESTER_TOKEN_CAP = 1000;
async function testerCapFor(req) {
  const db = await getDb();
  const user = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
  const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim()).filter(Boolean);
  return (user && adminEmails.includes(user.email)) ? null : TESTER_TOKEN_CAP;
}

async function requireAdmin(req, res) {
  const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim());
  const db = await getDb();
  const user = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
  if (!user || !adminEmails.includes(user.email)) {
    res.status(403).json({ error: 'Admin access required' });
    return false;
  }
  return true;
}

// GET /api/tokens/balance — current user's balance
router.get('/balance', async function(req, res) {
  if (!requireSession(req, res)) return;
  try {
    const bal = await getBalance(req.session.userId);
    const db = await getDb();
    const u = await db.prepare('SELECT tier FROM users WHERE id = ?').get(req.session.userId);
    const tier = getTier((u && u.tier) || 'copper');
    const reserve = Number(tier.session_reserve) > 0 ? Number(tier.session_reserve) : 0;
    const spendable = reserve ? Math.max(0, bal.total - reserve) : bal.total;
    const reserveLow = reserve > 0 && spendable <= reserve;
    const canBuy = await canPurchaseTokens(req.session.userId);   // TF-03 UI hint (mirrors the /checkout gate)
    res.json(Object.assign({}, bal, { reserve: reserve, spendable: spendable, reserveLow: reserveLow, can_purchase_tokens: canBuy }));
  } catch (e) {
    res.status(500).json({ error: 'Could not load balance' });
  }
});

// v3.6.94 (Ian, 2026-11-17: prices in tooltips; "Yes build it next"): the "about N tokens" on Generate Story and
// Generate Narrative. Read only, from what is saved, with the same counts the charge uses (routes/extract.js,
// routes/narrative.js): words in, and the Already Written recommended words as the words out. Not under /api/extract
// or /api/narrative, so the AI rate limit is not spent on it.
router.get('/estimate/:campaignId/:sessionId', async function (req, res) {
  if (!requireSession(req, res)) return;
  try {
    const db = await getDb();
    const s = await db.prepare('SELECT s.transcript, s.session_notes, c.lore AS campaign_lore FROM sessions s JOIN campaigns c ON s.campaign_id = c.id JOIN campaign_members cm ON cm.campaign_id = c.id WHERE s.id = ? AND c.id = ? AND cm.user_id = ?').get(req.params.sessionId, req.params.campaignId, req.session.userId);
    if (!s) return res.status(404).json({ error: 'Not found' });
    const wc = function (t) { const v = (t == null ? '' : String(t)).trim(); return v ? v.split(/\s+/).length : 0; };
    const chars = await db.prepare('SELECT description FROM characters WHERE campaign_id = ?').all(req.params.campaignId);
    const chW = (chars || []).reduce(function (t, c) { return t + wc(c && c.description); }, 0);
    // a version that is not the canonical one owns its own instructions (as routes/narrative.js reads them)
    let notes = s.session_notes || '';
    const fid = parseInt(req.query.fork_id, 10);
    if (fid > 0) { const fk = await db.prepare('SELECT role, fork_notes FROM session_forks WHERE id = ? AND session_id = ?').get(fid, req.params.sessionId); if (fk && fk.role !== 'dm') notes = fk.fork_notes || ''; }
    const rs = await inOutRates('story'), rn = await inOutRates('narrative');
    // v3.8.16 (Ian, 25 Nov 2026: Generate Story's price looked like the whole storyboard's). About how many pictures
    // the storyboard will have: the panels already there if the story has been generated, else this tier's ceiling for
    // a story this long; plus the title picture either way. The same ceiling routes/extract.js gives the AI. Best effort.
    let panels = null;
    try {
      const pr = fid > 0
        ? await db.prepare('SELECT COUNT(*) AS n FROM moments WHERE fork_id = ?').get(fid)
        : await db.prepare("SELECT COUNT(*) AS n FROM moments m JOIN session_forks f ON f.id = m.fork_id WHERE f.session_id = ? AND f.role = 'dm'").get(req.params.sessionId);
      const have = parseInt(pr && pr.n, 10) || 0;
      const cap = have ? 0 : (parseInt(getMomentRange(await getEffectiveTier(req.session.userId, req.params.campaignId), wc(s.transcript)), 10) || 0);
      panels = have ? have + 1 : (cap > 0 ? cap + 1 : null);   // + 1: the title picture lives on the session, not in moments
    } catch (e) { panels = null; }
    res.json({ story: inOutTokens(rs, wc(s.transcript) + wc(s.session_notes) + wc(s.campaign_lore) + chW, rs.estOut) + 1,   // v3.6.97 (Ian, 2026-11-17: "just add a token to the estimate. They will be happy when it's 2")
      narrative: inOutTokens(rn, wc(s.transcript) + wc(notes) + chW, rn.estOut), picture: await getTokenCost('nano2'), panels: panels });   // v3.8.16 panels
  } catch (e) { res.status(500).json({ error: 'Could not estimate' }); }
});

// GET /api/tokens/ledger — current user's recent transactions
router.get('/ledger', async function(req, res) {
  if (!requireSession(req, res)) return;
  try {
    const db = await getDb();
    const rows = await db.prepare(
      "SELECT amount, bucket, event_type, source, created_at FROM token_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT 50"
    ).all(req.session.userId);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: 'Could not load ledger' });
  }
});

// POST /api/tokens/dev-credit — TESTING ONLY. Lets the signed-in user top up
// THEIR OWN balance (no admin needed) while we're testing before Stripe.
// Session-gated and self-only (ignores any user_id in the body). REMOVE when
// Stripe billing goes live.
router.post('/dev-credit', async function(req, res) {
  if (!requireSession(req, res)) return;
  // v3.0.672 -- TD-475. ADMIN OR TESTER. Self-only: this route credits req.session.userId and
  // takes no target from the body. /admin/credit and /admin/set-balance, which DO take a
  // user_id, are deliberately left admin-only.
  if (!(await requireAdminOrTesterLocal(req, res))) return;
  const amt = parseInt((req.body || {}).amount, 10);
  if (!Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ error: 'Provide a positive amount' });
  }
  if (amt > 100000) {
    return res.status(400).json({ error: 'Amount too large (max 100000)' });
  }
  try {
    // v3.3.50 -- TD-1063. Up to the tester cap and no further.
    const cap = await testerCapFor(req);
    let give = amt;
    if (cap !== null) {
      const before = await getBalance(req.session.userId);
      give = Math.max(0, Math.min(amt, cap - before.total));
      if (give <= 0) return res.status(400).json({ error: 'Testers can hold up to ' + cap + ' tokens, and this account already has ' + before.total + '.', cap: cap });
    }
    const bal = await creditTokens(req.session.userId, give, {
      bucket: 'cot',
      event_type: 'manual_credit',
      source: 'self_test'
    });
    res.json({ ok: true, balance: bal, added: give, capped: give < amt, cap: cap });
  } catch (e) {
    res.status(500).json({ error: friendlyError(e, 'The request could not be completed. Please try again.') });
  }
});

// POST /api/tokens/dev-grant-monthly -- TESTING. Manually grant THIS user's
// current-tier monthly allotment (UTOLT + CO). The monthly grant no longer
// fires automatically on page load; this button is the manual trigger while
// testing. Session-gated, self only. REMOVE once a production grant trigger
// (cron or login hook) is decided.
router.post('/dev-grant-monthly', async function(req, res) {
  if (!requireSession(req, res)) return;
  // v3.0.672 -- TD-475. ADMIN OR TESTER. Self-only: this route credits req.session.userId and
  // takes no target from the body. /admin/credit and /admin/set-balance, which DO take a
  // user_id, are deliberately left admin-only.
  if (!(await requireAdminOrTesterLocal(req, res))) return;
  try {
    const db = await getDb();
    const u = await db.prepare('SELECT tier FROM users WHERE id = ?').get(req.session.userId);
    const tierName = (u && u.tier) || 'copper';
    const tier = getTier(tierName);
    let gUtlt = parseInt(tier && tier.monthly_utlt, 10);
    let gCot = parseInt(tier && tier.monthly_cot, 10);
    if (!Number.isFinite(gUtlt) || gUtlt < 0) gUtlt = 0;
    if (!Number.isFinite(gCot) || gCot < 0) gCot = 0;
    // v3.3.50 -- TD-1063. A tester's fresh balance is trimmed to the cap: the monthly (use-it-or-lose-it) part first,
    // then the carry-over part with whatever room is left.
    const _cap = await testerCapFor(req);
    let _capped = false;
    if (_cap !== null && gUtlt + gCot > _cap) { _capped = true; gUtlt = Math.min(gUtlt, _cap); gCot = Math.min(gCot, _cap - gUtlt); }
    // Reset to a fresh state first so repeated clicks reproduce a brand-new
    // account at this tier rather than stacking grants.
    await db.prepare('DELETE FROM token_ledger WHERE user_id = ?').run(req.session.userId);
    await db.prepare("INSERT INTO token_ledger (user_id, amount, bucket, event_type, source) VALUES (?, 0, 'cot', 'admin_reset', ?)").run(req.session.userId, 'dev_grant_monthly_reset');
    if (gUtlt > 0) await creditTokens(req.session.userId, gUtlt, { bucket: 'utlt', event_type: 'monthly_grant', source: 'manual_test' });
    if (gCot > 0) await creditTokens(req.session.userId, gCot, { bucket: 'cot', event_type: 'monthly_cot_grant', source: 'manual_test' });
    const bal = await getBalance(req.session.userId);
    res.json({ ok: true, tier: tierName, granted: { utlt: gUtlt, cot: gCot }, balance: bal, capped: _capped, cap: _cap });
  } catch (e) {
    res.status(500).json({ error: friendlyError(e, 'The request could not be completed. Please try again.') });
  }
});

// POST /api/tokens/dev-set-balance -- TESTING. Self only. Wipes the caller's
// ledger and sets EXACT cot + utlt balances, and (optionally) the session
// reserve on the caller's CURRENT tier (tier config is global). Lets us dial
// in precise trial states. REMOVE with the other testing controls before prod.
router.post('/dev-set-balance', async function(req, res) {
  if (!requireSession(req, res)) return;
  // v3.0.672 -- TD-475. ADMIN OR TESTER. Self-only: this route credits req.session.userId and
  // takes no target from the body. /admin/credit and /admin/set-balance, which DO take a
  // user_id, are deliberately left admin-only.
  if (!(await requireAdminOrTesterLocal(req, res))) return;
  const body = req.body || {};
  const cot = parseInt(body.cot, 10);
  const utlt = parseInt(body.utlt, 10);
  if (!Number.isFinite(cot) || cot < 0 || !Number.isFinite(utlt) || utlt < 0) {
    return res.status(400).json({ error: 'Provide non-negative cot and utlt amounts' });
  }
  if (cot > 100000 || utlt > 100000) {
    return res.status(400).json({ error: 'Amount too large (max 100000)' });
  }
  // v3.3.50 -- TD-1063. A tester cannot set a balance over the cap -- and cannot change the session reserve, which is
  // the tier's setting for EVERY account on that tier, not this one's; only an admin may.
  const _cap = await testerCapFor(req);
  if (_cap !== null && cot + utlt > _cap) {
    return res.status(400).json({ error: 'Testers can hold up to ' + _cap + ' tokens. Set a total of ' + _cap + ' or less.', cap: _cap });
  }
  if (_cap !== null && body.reserve !== undefined && body.reserve !== null && body.reserve !== '') {
    return res.status(403).json({ error: 'Only an admin can change the session reserve: it applies to every account on the tier.' });
  }
  try {
    const db = await getDb();
    const uid = req.session.userId;
    await db.prepare('DELETE FROM token_ledger WHERE user_id = ?').run(uid);
    await db.prepare("INSERT INTO token_ledger (user_id, amount, bucket, event_type, source) VALUES (?, 0, 'cot', 'admin_reset', ?)").run(uid, 'dev_set_balance');
    if (utlt > 0) await creditTokens(uid, utlt, { bucket: 'utlt', event_type: 'manual_credit', source: 'dev_set_balance' });
    if (cot > 0) await creditTokens(uid, cot, { bucket: 'cot', event_type: 'manual_credit', source: 'dev_set_balance' });
    let reserveSet = null;
    if (body.reserve !== undefined && body.reserve !== null && body.reserve !== '') {
      const rv = parseInt(body.reserve, 10);
      if (Number.isFinite(rv) && rv >= 0) {
        const u = await db.prepare('SELECT tier FROM users WHERE id = ?').get(uid);
        const tierName = (u && u.tier) || 'copper';
        await saveTierConfig(tierName, { session_reserve: rv });
        reserveSet = { tier: tierName, session_reserve: rv };
      }
    }
    const bal = await getBalance(uid);
    res.json({ ok: true, balance: bal, reserve: reserveSet });
  } catch (e) {
    res.status(500).json({ error: friendlyError(e, 'The request could not be completed. Please try again.') });
  }
});

// POST /api/tokens/admin/credit — admin-only manual credit (testing)
// body: { user_id, amount, bucket?, source? }
router.post('/admin/credit', async function(req, res) {
  if (!requireSession(req, res)) return;
  if (!(await requireAdmin(req, res))) return;
  const { user_id, amount, bucket, source } = req.body || {};
  const amt = parseInt(amount, 10);
  if (!user_id || !Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ error: 'Provide user_id and a positive amount' });
  }
  if (bucket && bucket !== 'utlt' && bucket !== 'cot') {
    return res.status(400).json({ error: "bucket must be 'utlt' or 'cot'" });
  }
  try {
    const bal = await creditTokens(user_id, amt, {
      bucket: bucket || 'cot',
      event_type: 'manual_credit',
      source: source || 'admin'
    });
    res.json({ ok: true, balance: bal });
  } catch (e) {
    res.status(500).json({ error: friendlyError(e, 'The request could not be completed. Please try again.') });
  }
});

// POST /api/tokens/admin/set-balance — admin-only TESTING helper.
// Wipes the user's ledger and credits a fresh balance in COT. Use ONLY
// in staging for exercising edge cases (exactly N tokens, zero, etc.).
// Writes a marker row in the ledger so the wipe is auditable.
// body: { user_id, amount }   amount >= 0
router.post('/admin/set-balance', async function(req, res) {
  if (!requireSession(req, res)) return;
  if (!(await requireAdmin(req, res))) return;
  const { user_id, amount } = req.body || {};
  const amt = parseInt(amount, 10);
  if (!user_id || !Number.isFinite(amt) || amt < 0) {
    return res.status(400).json({ error: 'Provide user_id and a non-negative amount' });
  }
  try {
    const db = await getDb();
    // Wipe existing ledger rows for this user.
    await db.prepare('DELETE FROM token_ledger WHERE user_id = ?').run(user_id);
    // Audit marker: a zero-amount note documenting the wipe.
    await db.prepare(
      "INSERT INTO token_ledger (user_id, amount, bucket, event_type, source) VALUES (?, 0, 'cot', 'admin_reset', ?)"
    ).run(user_id, 'set_balance to ' + amt);
    // Credit the requested amount (skip if 0 — the marker is enough).
    let bal;
    if (amt > 0) {
      bal = await creditTokens(user_id, amt, {
        bucket: 'cot',
        event_type: 'manual_credit',
        source: 'admin_set_balance'
      });
    } else {
      bal = await getBalance(user_id);
    }
    res.json({ ok: true, balance: bal });
  } catch (e) {
    res.status(500).json({ error: friendlyError(e, 'The request could not be completed. Please try again.') });
  }
});

// ------------------------------------------------------------
// BILLING -- Stripe token-pack purchases (stub; live at go-live).
// ------------------------------------------------------------

// GET /api/tokens/packs -- server-authoritative catalog (for display/sync).
router.get('/packs', function(req, res) {
  res.json(listPacks());
});

// POST /api/tokens/checkout -- begin a Stripe Checkout for a token pack.
// body: { packId }. Returns { url } to redirect to. Before the LLC/keys exist,
// returns 503 { error:'billing_unconfigured' } so the UI shows "coming soon".
router.post('/checkout', async function(req, res) {
  if (!requireSession(req, res)) return;
  const pack = getPack((req.body || {}).packId);
  if (!pack) return res.status(400).json({ error: 'Unknown pack' });
  // TF-03: only subscribers (or Copper members under a paid SM) may buy token
  // packs. Authoritative gate -- the UI mirrors this but cannot be trusted.
  if (!(await canPurchaseTokens(req.session.userId))) {
    return res.status(403).json({ error: 'Buying token packs requires a paid plan - either your own, or being part of a campaign run by someone on a paid plan. Upgrade to Silver or Gold to purchase tokens.', code: 'TIER_REQUIRED' });
  }
  if (!stripeProvider.isConfigured()) {
    return res.status(503).json({ error: 'billing_unconfigured' });
  }
  try {
    const db = await getDb();
    // last_active_campaign_id drives the DM 10% bonus attribution.
    let attributed = null;
    let buyerEmail = null;
    try {
      const u = await db.prepare('SELECT last_active_campaign_id, email FROM users WHERE id = ?').get(req.session.userId);
      attributed = (u && u.last_active_campaign_id != null) ? u.last_active_campaign_id : null;
      buyerEmail = (u && u.email) || null;
    } catch (e) { attributed = null; }
    const base = require('../services/brands').returnBase(req, (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''));   // v3.8.65: back to the site the buyer is on
    // v3.0.945 -- TD-791. The user's one Stripe customer; null falls back to the pre-945 behaviour.
    const _buyerCustomerId = await ensureStripeCustomer(req.session.userId);
    const session = await stripeProvider.createCheckoutSession({
      pack: pack,
      userId: req.session.userId,
      customerId: _buyerCustomerId,
      attributedCampaignId: attributed,
      customerEmail: buyerEmail,
      signupPromotionCodeId: await signupDiscountFor(req.session.userId, 'token_pack'),   // v3.3.57 -- TD-1070
      successUrl: base + '/app.html?purchase=success',
      cancelUrl: base + '/app.html?purchase=cancel'
    });
    res.json({ url: session.url });
  } catch (e) {
    if (e.code === 'BILLING_UNCONFIGURED') return res.status(503).json({ error: 'billing_unconfigured' });
    console.error('checkout error:', e && e.message);
    await logDebug(req.session.userId, {
      level: 'error', source: 'stripe',
      page: '/api/tokens/checkout', fn: 'createCheckoutSession',
      message: 'Stripe token-pack checkout failed: ' + ((e && e.message) || 'unknown'),
      detail: stripeErrDetail(e, { packId: (pack && pack.id) || '', tokens: (pack && pack.tokens) || '' })
    });
    res.status(500).json({ error: friendlyError(e, "We couldn't start your token purchase -- this looks like a billing setup issue on our end, not a problem with your card. Please try again shortly, and if it keeps happening, contact support.") });
  }
});

// ============================================================================
// v3.0.923 -- TD-780 Push 5. BUY A PLATINUM PASS.
//
// ANYBODY SIGNED IN MAY BUY ONE. Deliberately NOT gated behind canPurchaseTokens the way a token
// pack is: a pack is fuel for an account that already has access, while a pass IS the access.
// Gating it would mean a Copper had to subscribe before they could buy the thing that exists so
// they do not have to subscribe.
//
// AN EXISTING SUBSCRIPTION IS STOPPED AT THE END OF ITS PERIOD. v3.0.935, TD-792.
//
// THIS REVERSES WHAT THIS COMMENT SAID FOR TEN VERSIONS, and the old text is worth knowing about
// because it is the argument against: cancelling from inside a purchase flow is irreversible from
// the buyer's side, whereas leaving it running cost at most one month they could cancel
// themselves. v3.0.923 took the reversible option because Ian was away.
//
// He answered on 2026-09-16: "we don't want Campaignia to keep billing someone monthly once a
// pass kicks in... to me that is cancelling the subscription but the account isn't suspended."
// So a pass and a subscription are CONSECUTIVE, never concurrent.
//
// The cancel itself lives at the END of fulfillPassCheckout, not here -- it must happen only once
// money has actually changed hands and the pass is written. See the note there.
// ============================================================================
router.post('/pass-checkout', async function(req, res) {
  if (!requireSession(req, res)) return;
  const pass = getPass((req.body || {}).passId);
  if (!pass) return res.status(400).json({ error: 'Unknown pass' });
  if (!stripeProvider.isConfigured()) {
    return res.status(503).json({ error: 'billing_unconfigured' });
  }
  // v3.1.45 -- TD-938. THEY SEE WHAT HAPPENS TO THEIR SUBSCRIPTION BEFORE THEY PAY, AND THE SERVER
  // CHECKS IT. Platinum: it stops renewing (confirmEnd). Silver/Gold: it pauses until the pass ends
  // (confirmPause). This refuses to start a checkout until the right confirmation is in the request,
  // so nobody reaches Stripe without having been told.
  let _subPlan = null;
  try {
    const _db0 = await getDb();
    const _row0 = await _db0.prepare('SELECT tier, stripe_subscription_id, subscription_status, cancel_at_period_end, current_period_end, sub_paused_until FROM users WHERE id = ?').get(req.session.userId);
    _subPlan = subscriptionPause.planForPass(_row0 || {}, '');
    // v3.8.10 -- passes are Gold now: a Gold (or Platinum) subscription stops renewing; Silver pauses.
    if ((_subPlan.sub === 'gold' || _subPlan.sub === 'platinum') && _subPlan.action === 'cancel' && (req.body || {}).confirmEnd !== true) {
      return res.status(409).json({ code: 'CONFIRM_SUBSCRIPTION_ENDS', error: 'Please confirm what happens to your ' + ((getTier(_subPlan.sub) || {}).name || 'current') + ' subscription first.' });
    }
    if (_subPlan.sub === 'silver' && (req.body || {}).confirmPause !== true) {
      return res.status(409).json({ code: 'CONFIRM_SUBSCRIPTION_PAUSE', sub: _subPlan.sub, error: 'Please confirm that your subscription will be paused while the pass runs.' });
    }
  } catch (e) {
    console.error('pass checkout: could not read the subscription:', e && e.message);
    return res.status(500).json({ error: "We couldn't check your subscription just now. Please try again." });
  }
  try {
    const db = await getDb();
    let buyerEmail = null;
    try {
      const u = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
      buyerEmail = (u && u.email) || null;
    } catch (e) { buyerEmail = null; }
    const base = require('../services/brands').returnBase(req, (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''));   // v3.8.65: back to the site the buyer is on
    // v3.0.945 -- TD-791. The user's one Stripe customer; null falls back to the pre-945 behaviour.
    const _buyerCustomerId = await ensureStripeCustomer(req.session.userId);
    const session = await stripeProvider.createPassCheckout({
      pass: pass,
      userId: req.session.userId,
      customerId: _buyerCustomerId,
      customerEmail: buyerEmail,
      // v3.1.45 -- TD-938. Recorded for the support trail: 'pause' for a Silver/Gold subscriber, else empty.
      // The webhook does not depend on it; it re-reads the account and applies the same rule.
      extraMetadata: { sub_choice: (_subPlan && _subPlan.sub === 'silver') ? 'pause' : '' },   // v3.8.10: only Silver pauses
      signupPromotionCodeId: await signupDiscountFor(req.session.userId, 'pass'),   // v3.3.57 -- TD-1070
      successUrl: base + '/app.html?pass=success',
      cancelUrl: base + '/app.html?pass=cancel'
    });
    res.json({ url: session.url });
  } catch (e) {
    if (e.code === 'BILLING_UNCONFIGURED') return res.status(503).json({ error: 'billing_unconfigured' });
    console.error('pass checkout error:', e && e.message);
    await logDebug(req.session.userId, {
      level: 'error', source: 'stripe',
      page: '/api/tokens/pass-checkout', fn: 'createPassCheckout',
      message: 'Stripe pass checkout failed: ' + ((e && e.message) || 'unknown'),
      detail: stripeErrDetail(e, { passId: (pass && pass.id) || '', tokens: (pass && pass.tokens) || '' })
    });
    res.status(500).json({ error: friendlyError(e, "We couldn't start your pass purchase -- this looks like a billing setup issue on our end, not a problem with your card. Please try again shortly, and if it keeps happening, contact support.") });
  }
});

// POST /api/tokens/subscribe -- start a hosted Checkout for a paid-tier subscription.
// body: { tier } (silver|gold|platinum). The recurring Price is resolved SERVER-side
// from STRIPE_TIER_PRICES; the client never supplies a price. Returns { url }.
router.post('/subscribe', async function(req, res) {
  if (!requireSession(req, res)) return;
  const tier = String((req.body || {}).tier || '').toLowerCase();
  if (tier !== 'silver' && tier !== 'gold' && tier !== 'platinum') {
    return res.status(400).json({ error: 'Unknown tier' });
  }
  if (isComingSoon(tier)) return res.status(400).json({ error: ((getTier(tier) || {}).name || 'That plan') + ' is coming soon.' });   // v3.8.10
  if (!stripeProvider.isConfigured()) {
    return res.status(503).json({ error: 'billing_unconfigured' });
  }
  const priceId = stripeProvider.priceForTier(tier);
  if (!priceId) return res.status(503).json({ error: 'tier_price_unconfigured' });
  let customerId = null;
  try {
    const db = await getDb();
    const u = await db.prepare('SELECT email, stripe_customer_id FROM users WHERE id = ?').get(req.session.userId);
    customerId = (u && u.stripe_customer_id) || null;
    // v3.0.945 -- TD-791. Same one customer as every other purchase. Falls back to the stored id
    // (the pre-945 behaviour) if ensureStripeCustomer cannot answer.
    customerId = (await ensureStripeCustomer(req.session.userId)) || customerId;
    const base = require('../services/brands').returnBase(req, (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''));   // v3.8.65: back to the site the buyer is on
    const session = await stripeProvider.createSubscriptionCheckout({
      priceId: priceId,
      userId: req.session.userId,
      customerId: customerId,
      customerEmail: (u && u.email) || null,
      signupPromotionCodeId: await signupDiscountFor(req.session.userId, 'sub:' + tier),   // v3.3.57 -- TD-1070
      successUrl: base + '/app.html?subscribe=success',
      cancelUrl: base + '/app.html?subscribe=cancel'
    });
    res.json({ url: session.url });
  } catch (e) {
    if (e.code === 'BILLING_UNCONFIGURED') return res.status(503).json({ error: 'billing_unconfigured' });
    console.error('subscribe error:', e && e.message);
    await logDebug(req.session.userId, {
      level: 'error', source: 'stripe',
      page: '/api/tokens/subscribe', fn: 'createSubscriptionCheckout',
      message: 'Stripe subscription checkout failed: ' + ((e && e.message) || 'unknown'),
      detail: stripeErrDetail(e, { tier: tier, priceId: priceId, hadCustomerId: !!customerId })
    });
    res.status(500).json({ error: friendlyError(e, "We couldn't start your subscription -- this looks like a billing setup issue on our end, not a problem with your card. Please try again shortly, and if it keeps happening, contact support.") });
  }
});

// POST /api/tokens/change-plan -- switch an EXISTING subscription to another paid
// tier IN PLACE (proration on the next invoice). Users without a live subscription
// use /subscribe (new checkout) instead. The customer.subscription.updated webhook
// reconciles the tier afterward.
router.post('/change-plan', async function(req, res) {
  if (!requireSession(req, res)) return;
  const tier = String((req.body || {}).tier || '').toLowerCase();
  if (tier !== 'silver' && tier !== 'gold' && tier !== 'platinum') {
    return res.status(400).json({ error: 'Unknown tier' });
  }
  if (isComingSoon(tier)) return res.status(400).json({ error: ((getTier(tier) || {}).name || 'That plan') + ' is coming soon.' });   // v3.8.10
  if (!stripeProvider.isConfigured()) {
    return res.status(503).json({ error: 'billing_unconfigured' });
  }
  const priceId = stripeProvider.priceForTier(tier);
  if (!priceId) return res.status(503).json({ error: 'tier_price_unconfigured' });
  let customerId = null;
  try {
    const db = await getDb();
    const u = await db.prepare('SELECT email, stripe_customer_id, stripe_subscription_id FROM users WHERE id = ?').get(req.session.userId);
    customerId = (u && u.stripe_customer_id) || null;

    // Is there a LIVE subscription to modify in place? Stripe is the source of
    // truth: the stored sub can be stale (e.g. canceled by a prior suspend) while
    // our DB hasn't caught up. A canceled sub can't be re-priced.
    let live = false;
    if (u && u.stripe_subscription_id) {
      try {
        const sub = await stripeProvider.getSubscription(u.stripe_subscription_id);
        live = !!(sub && ['active','trialing','past_due','unpaid'].indexOf(sub.status) !== -1);
      } catch (e) { live = false; }
    }

    if (live) {
      await stripeProvider.changeSubscriptionPrice(u.stripe_subscription_id, priceId);
      return res.json({ success: true });
    }

    // No live subscription -> start a fresh subscription checkout for this tier.
    const base = require('../services/brands').returnBase(req, (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''));   // v3.8.65: back to the site the buyer is on
    const session = await stripeProvider.createSubscriptionCheckout({
      priceId: priceId,
      userId: req.session.userId,
      customerId: (await ensureStripeCustomer(req.session.userId)) || (u && u.stripe_customer_id) || null,   // v3.0.945 -- TD-791
      customerEmail: (u && u.email) || null,
      signupPromotionCodeId: await signupDiscountFor(req.session.userId, 'sub:' + tier),   // v3.3.57 -- TD-1070
      successUrl: base + '/app.html?subscribe=success',
      cancelUrl: base + '/app.html?subscribe=cancel'
    });
    return res.json({ url: session.url });
  } catch (e) {
    if (e.code === 'BILLING_UNCONFIGURED') return res.status(503).json({ error: 'billing_unconfigured' });
    console.error('change-plan error:', e && e.message);
    await logDebug(req.session.userId, {
      level: 'error', source: 'stripe',
      page: '/api/tokens/change-plan', fn: 'changeSubscriptionPrice/createSubscriptionCheckout',
      message: 'Stripe plan change failed: ' + ((e && e.message) || 'unknown'),
      detail: stripeErrDetail(e, { tier: tier, priceId: priceId, hadCustomerId: !!customerId })
    });
    res.status(500).json({ error: friendlyError(e, "We couldn't update your subscription -- this looks like a billing setup issue on our end, not a problem with your card. Please try again shortly, and if it keeps happening, contact support.") });
  }
});

// POST /api/tokens/portal -- open the Stripe Billing Portal (hosted manage page:
// upgrade / downgrade / cancel / update card). Requires an existing Stripe customer.
// Whatever the user changes there returns to us as a customer.subscription.* webhook.
router.post('/portal', async function(req, res) {
  if (!requireSession(req, res)) return;
  if (!stripeProvider.isConfigured()) {
    return res.status(503).json({ error: 'billing_unconfigured' });
  }
  try {
    const db = await getDb();
    const u = await db.prepare('SELECT stripe_customer_id FROM users WHERE id = ?').get(req.session.userId);
    if (!u || !u.stripe_customer_id) {
      return res.status(400).json({ error: 'no_customer' });
    }
    const base = require('../services/brands').returnBase(req, (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''));   // v3.8.65: back to the site the buyer is on
    const session = await stripeProvider.createBillingPortalSession({
      customerId: u.stripe_customer_id,
      returnUrl: base + '/app.html?portal=return'
    });
    res.json({ url: session.url });
  } catch (e) {
    if (e.code === 'BILLING_UNCONFIGURED') return res.status(503).json({ error: 'billing_unconfigured' });
    res.status(500).json({ error: 'Could not open billing portal' });
  }
});

// POST /api/tokens/sync-subscription -- pull the user's live subscription straight
// from Stripe and reconcile it onto the user NOW (tier / status / current_period_end /
// cancel_at_period_end) without waiting for the async webhook. Called right after a
// Billing Portal return so the account page reflects a just-made change (e.g. a pending
// cancel) immediately. Reuses syncSubscriptionToUser, so the rules stay in one place.
// No-ops cleanly if the user has no subscription on file.
router.post('/sync-subscription', async function(req, res) {
  if (!requireSession(req, res)) return;
  if (!stripeProvider.isConfigured()) {
    return res.status(503).json({ error: 'billing_unconfigured' });
  }
  try {
    const db = await getDb();
    const u = await db.prepare('SELECT stripe_subscription_id FROM users WHERE id = ?').get(req.session.userId);
    if (!u || !u.stripe_subscription_id) {
      return res.json({ ok: true, synced: false });
    }
    const sub = await stripeProvider.getSubscription(u.stripe_subscription_id);
    const result = await syncSubscriptionToUser(sub);
    let itemPeriodEnd = null;
    try { itemPeriodEnd = sub.items.data[0].current_period_end || null; } catch (e) {}
    const debug = {
      lookedUpSubId: u.stripe_subscription_id,
      stripe_status: sub.status,
      stripe_cancel_at_period_end: sub.cancel_at_period_end,
      stripe_cancel_at: sub.cancel_at || null,
      stripe_current_period_end_top: sub.current_period_end || null,
      stripe_current_period_end_item: itemPeriodEnd,
      wrote: result
    };
    try {
      await logDebug(req.session.userId, {
        level: 'info', source: 'billing', page: 'Account / billing',
        fn: 'POST /sync-subscription',
        message: 'Reconciled subscription from Stripe (status ' + (sub.status || '?') + ', pending-cancel ' + ((result && result.cancelAtPeriodEnd) ? 'yes' : 'no') + ')',
        detail: debug
      });
    } catch (_le) {}
    res.json({ ok: true, synced: !(result && result.skipped), debug: debug });
  } catch (e) {
    res.status(500).json({ error: 'Could not sync subscription' });
  }
});

// Promo redemption on a completed purchase: read the applied code, record it (the
// attribution/metrics spine), and -- for token_grant codes -- credit CO tokens.
// Idempotent per (user, session): a prior row means this checkout was already
// processed, so Stripe retries never double-grant. Fully guarded; never blocks
// fulfillment (the caller wraps it in try/catch too).
async function recordAndGrantPromo(session, eventId) {
  if (!session || !session.id) return;
  const db = await getDb();
  const uid = parseInt(session.client_reference_id || (session.metadata && session.metadata.user_id), 10);
  if (!Number.isFinite(uid)) return;
  const code = await stripeProvider.getSessionPromoCode(session);
  if (!code) return;
  const norm = String(code).trim().toUpperCase();
  const existing = await db.prepare('SELECT id FROM promo_redemptions WHERE user_id = ? AND stripe_session_id = ?').get(uid, session.id);
  if (existing) return;
  const promo = await db.prepare('SELECT id, action_type, action_value, active, expires_at, per_user_limit FROM promo_codes WHERE code = ?').get(norm);
  let grant = 0;
  if (promo && promo.active && (!promo.expires_at || new Date(promo.expires_at) >= new Date()) && promo.action_type === 'token_grant' && promo.action_value > 0) {
    grant = promo.action_value;
    // Per-user limit: how many times THIS user may receive this code's grant across
    // all their purchases. Count prior redemptions of this code by this user; at/over
    // the limit we still log the redemption (attribution) but skip the token grant.
    const _limit = (promo.per_user_limit && promo.per_user_limit > 0) ? promo.per_user_limit : 1;
    // v3.3.58 -- TD-1071. PURCHASES ONLY. The row written when the code was typed at sign-up (context 'signup', for
    // attribution) was counted too, so a once-per-customer code entered at sign-up looked already used on the very
    // first purchase and its bonus tokens were never given (Ian's NEWGOLD10 test: 95 tokens, should have been 105).
    const _prior = await db.prepare("SELECT COUNT(*)::int AS n FROM promo_redemptions WHERE user_id = ? AND promo_code_id = ? AND context = 'purchase'").get(uid, promo.id);
    if (_prior && Number(_prior.n) >= _limit) grant = 0;
  }
  // Insert the redemption row FIRST. The unique (user_id, stripe_session_id) index
  // makes a concurrent retry throw here, so only the winning call proceeds to grant.
  try {
    await db.prepare(
      'INSERT INTO promo_redemptions (promo_code_id, code, user_id, context, applied, stripe_session_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(promo ? promo.id : null, norm, uid, 'purchase', grant ? JSON.stringify({ granted_tokens: grant }) : null, session.id);
  } catch (e) {
    return; // duplicate from a concurrent retry -- do not grant twice
  }
  if (grant > 0) {
    try {
      await creditTokens(uid, grant, { bucket: 'cot', event_type: 'promo_grant', source: 'promo:' + norm, stripe_event_id: eventId });
    } catch (e) { console.error('promo token grant failed:', e.message); }
  }
  if (promo) {
    try { await db.prepare('UPDATE promo_codes SET redeemed_count = redeemed_count + 1 WHERE id = ?').run(promo.id); } catch (e) {}
  }
}

// v3.0.963 -- TD-838. THE NUMBER A CUSTOMER CAN QUOTE BACK TO US.
//
// Ian: "You've got reference keys in there... not Purchase IDs", and "hide the whole line if
// you don't have a legit purchase ID that's short."
//
// token_purchases already has a row per pack and per pass, so its id IS the purchase number;
// it just had never been shown. The format follows print orders' existing po- convention,
// padded to five digits at Ian's request -- "just in case we top 10000 orders one year".
//
// RETURNS NULL RATHER THAN A PLACEHOLDER when there is no purchase row, because the receipt
// template omits an empty row entirely. A subscription charge has no purchase record, so it
// gets no line at all rather than a line with something unhelpful in it.
function purchaseNo(id) {
  var n = parseInt(id, 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  var s = String(n);
  while (s.length < 5) s = '0' + s;
  return 'tp-' + s;
}

// ============================================================================
// v3.0.961 -- TD-836. SEND THE RECEIPT, EXACTLY ONCE, FOR ANY PURCHASE.
//
// THE LEDGER IS THE AUTHORITY ON WHETHER WE HAVE EMAILED, and it is a different record from
// the one that says whether we have FULFILLED. lifecycle_emails already carries composite
// keys of this shape for the pass-expiry sweep ('pass_warn_30:2026-12-16'), and its UNIQUE
// (user_id, email_type) is what makes a repeat impossible.
//
// CHECK, SEND, THEN RECORD -- in that order, on purpose. Claiming the slot before sending
// would turn a transient mail outage into a receipt that is permanently, silently lost.
// Recording only after a successful send means a Stripe retry re-attempts it. The cost of
// that order is a possible duplicate if the process dies between the send and the record,
// and a duplicate receipt is a far smaller problem than a missing one.
//
// IT NEVER THROWS. The money is already taken and the tokens are already granted; a 500 here
// would have Stripe retry an event whose work is done. A failure is logged AND alerted,
// because a receipt nobody notices missing is exactly what this batch is fixing.
// ============================================================================
async function sendPurchaseReceipt(receipt) {
  if (!receipt || !receipt.userId || !receipt.reference) return;
  const db = await getDb();
  const key = 'receipt:' + receipt.reference;
  try {
    const already = await db.prepare(
      'SELECT 1 AS x FROM lifecycle_emails WHERE user_id = ? AND email_type = ?'
    ).get(receipt.userId, key);
    if (already) return;

    const u = await db.prepare('SELECT name, email FROM users WHERE id = ?').get(receipt.userId);
    if (!u || !u.email) {
      console.error('purchase receipt: no address for user ' + receipt.userId + ' (' + key + ')');
      return;
    }

    // The balance AFTER the purchase, read rather than computed, so the number on the
    // receipt is the number the account page will show.
    let balanceAfter = null;
    try { const b = await getBalance(receipt.userId); balanceAfter = (b && b.total != null) ? b.total : null; } catch (e) {}

    // v3.0.962 -- TD-837. THE SUBJECT IS NOT CHOSEN HERE ANY MORE. It is derived from
    // receipt.kind by RECEIPT_COPY in routes/email.js, which the admin preview reads too --
    // so the preview and this send cannot say different things. What is passed is the facts.
    const { sendPurchaseReceiptEmail } = require('./email');
    await sendPurchaseReceiptEmail({
      to_email: u.email, name: u.name,
      receipt: Object.assign({ balanceAfter: balanceAfter, paidAt: new Date().toISOString() }, receipt)
    });

    await db.prepare(
      'INSERT INTO lifecycle_emails (user_id, email_type) VALUES (?, ?) ON CONFLICT (user_id, email_type) DO NOTHING'
    ).run(receipt.userId, key);
  } catch (e) {
    console.error('PURCHASE RECEIPT FAILED for ' + key + ': ' + (e && e.message));
    try {
      const { sendAlertEmail } = require('./email');
      await sendAlertEmail('Campaignia: a purchase receipt could not be sent',
        'A ' + receipt.kind + ' purchase was fulfilled but its receipt did not send.\n' +
        'User: ' + receipt.userId + '\nReference: ' + receipt.reference + '\nError: ' + (e && e.message));
    } catch (alertErr) { /* the alert is best-effort; the log line above is not */ }
  }
}

// Stripe webhook handler. Mounted in server.js BEFORE the API rate limiter and
// WITHOUT session auth (Stripe authenticates via signature). Verifies against
// req.rawBody (captured by express.json's verify hook). Idempotent per checkout
// session id. Exported, not attached to the session-gated router.
async function stripeWebhook(req, res) {
  if (!stripeProvider.isConfigured()) return res.status(503).send('billing_unconfigured');
  let event;
  try {
    event = stripeProvider.constructEvent(req.rawBody, req.headers['stripe-signature']);
  } catch (e) {
    return res.status(400).send('Webhook signature verification failed');
  }
  try {
    // v3.0.961 -- TD-836. Every branch that takes money hands back what was bought, and the
    // single send at the bottom of this block is the only place a receipt goes out. Reading
    // this function top to bottom now answers "does every purchase send a receipt".
    let _receipt = null;
    if (event.type === 'checkout.session.completed') {
      const s = event.data.object;
      if (s && s.mode === 'subscription') {
        // Tier subscription started: link the user; tier/status follow via
        // customer.subscription.created. (Token packs are mode:payment, below.)
        // NO RECEIPT HERE, and this is not an oversight: this branch only links the customer
        // and subscription ids. The money is reported by invoice.paid below, which is also
        // the only event a renewal produces -- so both go through one path.
        await linkSubscriptionCheckout(s);
      } else if (s && s.metadata && s.metadata.kind === 'pass') {
        // v3.0.923 -- TD-780 Push 5. A pass is mode:payment like a token pack, so it has to be
        // told apart by its metadata BEFORE the fulfillCheckout fallback claims it -- that path
        // looks up md.pack_id, would find nothing, and would return having granted nothing at
        // all. Money taken, silence.
        _receipt = await fulfillPassCheckout(s, event.id);
      } else if (s && s.metadata && s.metadata.kind === 'gift') {
        // v3.1.46 -- TD-934 step 2. A GIFT, BEFORE THE PACK FALLBACK, for exactly the reason the pass
        // branch above gives: fulfillCheckout would look for md.pack_id, find nothing, and return having
        // recorded nothing. The gift sends its own receipt (to a buyer who may have no account) and its
        // own delivery, so _receipt stays null here.
        const _email = require('./email');
        await require('../services/gifts').fulfillGiftCheckout(await getDb(), s, {
          sendReceipt: _email.sendGiftReceiptEmail, sendGift: _email.sendGiftEmail
        });
      } else if (s && s.metadata && s.metadata.kind === 'print_order') {
        // Paid book order: submit the job to the print vendor now (payment-first).
        // NO RECEIPT HERE EITHER, deliberately: fulfillPrintOrder sends its own confirmation
        // once the printer has accepted the job, carrying the shipping address and the
        // tracking line a generic receipt cannot, and a problem email when it has not.
        await require('./print').fulfillPrintOrder(s, event.id);
      } else {
        _receipt = await fulfillCheckout(s, event.id);
      }
      // v3.0.945 -- TD-791. SAFETY NET. If a one-time checkout went out without a customer (the
      // ensureStripeCustomer fallback), store the one Stripe created -- only on a user with no real
      // customer yet, and never failing the webhook, because the purchase above is already fulfilled.
      if (s && s.mode === 'payment') {
        try { await linkPaymentCustomer(s); } catch (linkErr) { console.error('payment customer link failed (non-fatal):', linkErr && linkErr.message); }
      }
      try { await recordAndGrantPromo(s, event.id); } catch (promoErr) { console.error('promo grant failed (non-fatal):', promoErr.message); }
    } else if (event.type === 'invoice.payment_failed') {
      // v3.0.669 -- TD-473. WRITE DOWN THAT A CARD FAILED, at the moment it failed.
      // Fires on EVERY attempt, not once per subscription, which is the point: attempt 3 of 4 with
      // a next_attempt date is a different support conversation from attempt 1.
      await recordPaymentFailure(event.data.object, event.id);
    } else if (event.type === 'checkout.session.expired') {
      // v3.0.669 -- TD-473. THE ONLY RELIABLE SIGNAL THAT A BOOK CHECKOUT WAS ABANDONED.
      // ?order=cancel fires only if the reader clicks back from Stripe; closing the tab, switching
      // apps or simply walking away produces nothing at all. This one always arrives.
      await markCheckoutExpired(event.data.object);
    } else if (event.type === 'charge.refunded' || event.type === 'charge.dispute.created') {
      // v3.1.46 -- TD-934. A refund or dispute on a GIFT voids it if unused (its code stops working);
      // a redeemed one is never clawed back -- Ian is emailed. Anything that is not a gift: no-op.
      // These two events must be switched on for the webhook endpoint in the Stripe dashboard.
      const _o = event.data.object || {};
      const _pi = (_o.payment_intent && typeof _o.payment_intent === 'object') ? _o.payment_intent.id : (_o.payment_intent || null);
      let _gift = null;
      if (event.type === 'charge.dispute.created' || _o.refunded === true) {
        try { _gift = await require('../services/gifts').handleGiftPaymentReversal(await getDb(), _pi, event.type === 'charge.dispute.created' ? 'dispute' : 'refund'); }
        catch (gErr) { console.error('gift reversal failed (non-fatal):', gErr && gErr.message); }
      }
      // v3.1.60 -- EVERY DISPUTE EMAILS SUPPORT AND THE ALERT ADDRESS (Ian, 2026-10-12: "Email Support on
      // every dispute... not just redeemed gifts"). Any purchase: a gift, a pass, tokens, a book, a
      // subscription. Behind ALERTS_ENABLED like every alert (off on staging, where it writes a log line).
      // Best effort: it can never fail the webhook.
      if (event.type === 'charge.dispute.created') {
        try {
          let _det = null;
          try { _det = await stripeProvider.paymentDetails(_pi, { session: true }); } catch (_) { _det = null; }
          await require('./email').sendDisputeAlertEmail({ dispute: _o, paymentIntentId: _pi, details: _det, gift: _gift, livemode: !!event.livemode });
        } catch (dErr) { console.error('dispute alert failed (non-fatal):', dErr && dErr.message); }
      }
    } else if (event.type === 'invoice.paid') {
      // Subscription renewal (and first charge): disseminate the monthly tokens.
      // Also the prorated charge for a mid-cycle upgrade, which gets a receipt but no grant.
      _receipt = await fulfillSubscriptionInvoice(event.data.object, event.id);
    } else if (event.type === 'customer.subscription.created') {
      await syncSubscriptionToUser(event.data.object);
    } else if (event.type === 'customer.subscription.updated') {
      // Proration FIRST (reads previous_attributes; falls back to the still-current
      // users.tier as the OLD tier), THEN sync the new tier/status onto the user.
      await fulfillSubscriptionUpdate(event.data.object, event.data.previous_attributes || {}, event.id);
      await syncSubscriptionToUser(event.data.object);
    } else if (event.type === 'customer.subscription.deleted' ||
               event.type === 'customer.subscription.paused' ||
               event.type === 'customer.subscription.resumed') {
      await syncSubscriptionToUser(event.data.object);
    }
    // THE ONE SEND SITE. Non-fatal by construction -- sendPurchaseReceipt catches its own
    // errors -- but wrapped anyway, because a 500 from here would have Stripe retry an event
    // whose money has already moved.
    if (_receipt) {
      try { await sendPurchaseReceipt(_receipt); }
      catch (rErr) { console.error('receipt dispatch failed (non-fatal):', rErr && rErr.message); }
    }
    res.json({ received: true });
  } catch (e) {
    res.status(500).send('Webhook handler error');
  }
}

// Grant tokens for a completed checkout. Idempotent: one token_purchases row per
// Stripe session id. Re-derives tokens from the server pack (never trusts the
// session for amounts). Credits the buyer's cot bucket, then a 10% cot DM bonus
// to the attributed campaign's owner (if it isn't the buyer).
async function fulfillCheckout(session, eventId) {
  const db = await getDb();
  const sessionId = session.id;
  const existing = await db.prepare('SELECT id, user_id, price_paid_cents, tokens_granted FROM token_purchases WHERE stripe_session_id = ?').get(sessionId);
  // v3.0.961 -- TD-836. ALREADY FULFILLED IS NOT ALREADY EMAILED. This used to return
  // undefined, which was fine when nothing downstream cared. Now the webhook sends the
  // receipt, and the receipt has its OWN record -- so a retry must still describe the
  // purchase and let the ledger decide, or a receipt whose send failed could never be
  // re-attempted. Nothing below this line runs again; no grant is repeated.
  if (existing) {
    return { kind: 'pack', userId: existing.user_id, reference: sessionId,
             purchaseNo: purchaseNo(existing.id),
             itemName: 'Token pack', amountCents: existing.price_paid_cents,
             currency: session.currency, tokensGranted: existing.tokens_granted };
  }
  const md = session.metadata || {};
  const userId = parseInt(md.user_id, 10);
  const pack = getPack(md.pack_id);
  if (!userId || !pack) return null;
  // v3.5.88 -- what the buyer was quoted at checkout (packs are editable from the dashboard); an older
  // session without the quote falls back to the catalog, as before.
  const quotedTokens = parseInt(md.quoted_tokens, 10);
  const packTokens = (isFinite(quotedTokens) && quotedTokens > 0) ? quotedTokens : pack.tokens;
  const attributed = md.attributed_campaign_id ? parseInt(md.attributed_campaign_id, 10) : null;
  const paid = (session.amount_total != null) ? session.amount_total : pack.price_cents;
  const insRes = await db.prepare(
    `INSERT INTO token_purchases
       (user_id, pack_tier, price_paid_cents, tokens_granted, stripe_session_id, stripe_payment_id, attributed_campaign_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(userId, pack.id, paid, packTokens, sessionId, session.payment_intent || null, attributed);
  const purchaseId = (insRes && insRes.lastInsertRowid) ? insRes.lastInsertRowid : null;
  await creditTokens(userId, packTokens, {
    bucket: 'cot', event_type: 'purchase', source: 'stripe',
    related_purchase_id: purchaseId, stripe_event_id: eventId
  });
  // Account-lifecycle: a real purchase resets the lone-copper idle clock.
  try { await db.prepare('UPDATE users SET last_purchase_at = ? WHERE id = ?').run(new Date().toISOString(), userId); } catch (e) {}
  if (attributed) {
    try {
      const camp = await db.prepare('SELECT user_id FROM campaigns WHERE id = ?').get(attributed);
      const dmId = (camp && camp.user_id) ? camp.user_id : null;
      const bonus = Math.floor(packTokens * 0.10);
      if (dmId && dmId !== userId && bonus > 0) {
        await creditTokens(dmId, bonus, {
          bucket: 'cot', event_type: 'dm_bonus', source: 'stripe',
          related_purchase_id: purchaseId, related_campaign_id: attributed,
          stripe_event_id: eventId, triggered_by_user_id: userId
        });
      }
    } catch (e) { /* DM bonus is best-effort */ }
  }
  // v3.0.961 -- TD-836. The amount is the one STRIPE charged, not pack.price_cents: the
  // catalog is editable from the dashboard, and a receipt that disagrees with the card
  // statement is worse than no receipt.
  return { kind: 'pack', userId: userId, reference: sessionId,
           purchaseNo: purchaseNo(purchaseId),
           itemName: pack.name ? (pack.name + ' token pack') : 'Token pack',
           amountCents: paid, currency: session.currency,
           tokensGranted: packTokens };
}
// ------------------------------------------------------------
// ============================================================================
// v3.0.923 -- TD-780 Push 5. FULFIL A PASS PURCHASE.
//
// IDEMPOTENT THE SAME WAY A TOKEN PACK IS: one token_purchases row per Stripe session, checked
// first. Stripe retries webhooks, and a doubled pass_grant is real money. The row is written
// BEFORE the tokens are credited, so a crash between the two costs a grant rather than doubling
// one -- the direction to fail in when only one is recoverable by hand.
//
// pack_tier carries 'pass:p3' rather than 'p3'. The column is a catalog id and the table is
// purchases of tokens, which a pass is; the prefix means getPack() can never mistake one for a
// pack, and a future query can tell them apart without a migration.
//
// THE QUOTE IS READ FROM THE SESSION, NOT FROM THE CATALOG. Ian edits prices and token counts
// from the dashboard while this is live. Whoever paid agreed to the numbers that were on screen,
// and those are the numbers Stripe carried into the metadata. Re-deriving from getPass() here
// would hand a buyer a different allotment from the one they bought, some of the time, silently.
// The catalog is only consulted as a fallback for a session that predates this field.
//
// STACKING, NOT REPLACING. A second pass extends the first rather than throwing away whatever is
// left of it, and a subscriber's current period is absorbed too, so nobody ever loses time they
// have already paid for:
//     new expiry = GREATEST(now, existing pass expiry, subscription period end) + months
// pass_tier is set immediately regardless, so a Gold subscriber who buys a Platinum pass is
// Platinum from the moment they pay rather than when their Gold month happens to run out.
//
// users.tier IS NEVER TOUCHED. That is the whole data model (see ownTier in middleware/tiers.js).
// ============================================================================
function passStackFrom(nowMs, existingExpiry, subPeriodEnd) {
  function ms(v) {
    if (!v) return 0;
    const t = (v instanceof Date) ? v.getTime() : Date.parse(String(v));
    return isFinite(t) ? t : 0;
  }
  return Math.max(nowMs, ms(existingExpiry), ms(subPeriodEnd));
}
function passAddMonths(fromMs, months) {
  // Calendar months, not 30-day blocks: a 12-month pass bought on the 31st of a long month lands
  // on the same date a year later, which is what the buyer will check.
  const d = new Date(fromMs);
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  // setUTCMonth rolls a 31st into the next month where the target is shorter; pull it back to the
  // last day of the intended month so 31 Jan + 1 month is 28 Feb rather than 3 March.
  if (d.getUTCDate() < day) d.setUTCDate(0);
  return d;
}

async function fulfillPassCheckout(session, eventId) {
  const db = await getDb();
  const sessionId = session.id;
  const existing = await db.prepare('SELECT id, user_id, price_paid_cents, tokens_granted FROM token_purchases WHERE stripe_session_id = ?').get(sessionId);
  // v3.0.961 -- TD-836. Same reasoning as the pack above: a retry still describes the
  // purchase so the receipt ledger can decide, and grants nothing twice.
  if (existing) {
    const _pu = await db.prepare('SELECT pass_tier, pass_expires_at FROM users WHERE id = ?').get(existing.user_id);
    return { kind: 'pass', userId: existing.user_id, reference: sessionId,
             purchaseNo: purchaseNo(existing.id),
             itemName: 'Gold Pass', amountCents: existing.price_paid_cents,
             currency: session.currency, tokensGranted: existing.tokens_granted,
             tierLabel: _pu && _pu.pass_tier ? _pu.pass_tier : null,
             runsUntil: _pu && _pu.pass_expires_at ? _pu.pass_expires_at : null };
  }
  const md = session.metadata || {};
  const userId = parseInt(md.user_id, 10);
  const pass = getPass(md.pass_id);
  if (!userId || !pass) return null;

  const quotedTokens = parseInt(md.quoted_tokens, 10);
  const tokens = (isFinite(quotedTokens) && quotedTokens >= 0) ? quotedTokens : pass.tokens;
  const quotedMonths = parseInt(md.quoted_months, 10);
  const months = (isFinite(quotedMonths) && quotedMonths > 0) ? quotedMonths : pass.months;
  // v3.8.10 -- passes are Gold. A checkout quoted before the shuffle said platinum; it means today's Gold.
  const _qt = md.quoted_tier || pass.tier || 'gold';
  const passTier = (_qt === 'platinum') ? 'gold' : _qt;
  const paid = (session.amount_total != null) ? session.amount_total : pass.price_cents;

  const insRes = await db.prepare(
    `INSERT INTO token_purchases
       (user_id, pack_tier, price_paid_cents, tokens_granted, stripe_session_id, stripe_payment_id, attributed_campaign_id)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`
  ).run(userId, 'pass:' + pass.id, paid, tokens, sessionId, session.payment_intent || null);
  const purchaseId = (insRes && insRes.lastInsertRowid) ? insRes.lastInsertRowid : null;

  const row = await db.prepare('SELECT tier, pass_expires_at, current_period_end, stripe_subscription_id, subscription_status, cancel_at_period_end, sub_paused_until FROM users WHERE id = ?').get(userId);
  // v3.1.45 -- TD-938. The plan is read from the account AS IT IS NOW (it may have changed since the
  // checkout started). A Silver/Gold subscriber's pass starts today and their billing pauses; anyone
  // else's waits for a paid-up period that is ending, exactly as before.
  const subPlan = subscriptionPause.planForPass(row || {}, '');
  const fromMs = passStackFrom(Date.now(), row && row.pass_expires_at, subPlan.stackPeriodEnd);
  const until = passAddMonths(fromMs, months);
  await db.prepare('UPDATE users SET pass_tier = ?, pass_expires_at = ? WHERE id = ?')
    .run(passTier, until.toISOString(), userId);

  // ALL OF IT AS CARRY-OVER, IN ONE LUMP. A pass buyer's whole premise is making their book when
  // they sit down to it; a monthly drip would recreate the use-it-or-lose-it problem the pass
  // exists to avoid. It also means routes/tokens.js's monthly grant must keep reading users.tier
  // rather than ownTier -- otherwise a pass holder collects an allowance on top of this, forever.
  await creditTokens(userId, tokens, {
    bucket: 'cot', event_type: 'pass_grant', source: 'stripe',
    related_purchase_id: purchaseId, stripe_event_id: eventId
  });

  // Account-lifecycle: a real purchase resets the lone-copper idle clock, exactly as a pack does.
  try { await db.prepare('UPDATE users SET last_purchase_at = ? WHERE id = ?').run(new Date().toISOString(), userId); } catch (e) {}

  // v3.0.935 -- TD-792. A PASS AND A SUBSCRIPTION NEVER BILL AT THE SAME TIME.
  //
  // Ian: "we don't want Campaignia to keep billing someone monthly once a pass kicks in... to me
  // that is cancelling the subscription but the account isn't suspended." That is exactly what
  // cancel_at_period_end is: the next charge does not happen, the current period runs out as paid,
  // nothing is suspended and nothing is refunded.
  //
  // IT IS LAST IN THIS FUNCTION ON PURPOSE, AND THAT ORDERING IS THE WHOLE SAFETY OF IT. The pass
  // is written and the tokens are credited ABOVE. Cancel first and a failure anywhere after it
  // ends a live subscription while granting nothing -- the worst outcome this money path has. In
  // this order the worst case is a subscription that keeps billing, which is visible, reversible
  // and something a human can fix.
  //
  // AND IT CANNOT THROW PAST THIS POINT. Stripe being unreachable must not fail the webhook: the
  // purchase is already fulfilled, and a 500 here would have Stripe retry an event whose work is
  // done. Idempotency is free twice over -- fulfillPassCheckout returns early on a session it has
  // already seen, and cancel_at_period_end is a set-to-true, not a toggle.
  //
  // THE STATUS LIST IS THE THIRD IN THIS CODEBASE AND IT IS NOT MERGED WITH THE OTHER TWO HERE.
  // hasLiveSubscription() in app.js counts five (including paused); the change-plan path near
  // line 620 counts four, asks STRIPE rather than our DB, and answers a different question -- can
  // this subscription be re-priced. Folding them together would change behaviour in a billing read
  // this batch has no business touching. Recorded instead: the convergence is its own item.
  // v3.1.45 -- TD-938. WHAT THE PASS DOES TO THE SUBSCRIPTION, from subPlan above:
  //   'cancel' -- a Platinum subscriber (who confirmed it before paying), or a stray billing
  //               subscription on a non-subscriber row: stop renewing at period end, as v3.0.935 did.
  //   'pause'  -- Silver/Gold: Stripe stops billing until the pass ends, then restarts by itself.
  // STILL LAST IN THIS FUNCTION, AND STILL UNABLE TO THROW PAST THIS POINT (v3.0.935's reasoning,
  // unchanged): the pass and tokens are already written, so a Stripe failure here must leave the
  // customer with their pass and a subscription that keeps billing -- visible and fixable -- and
  // must not fail the webhook.
  const subId = row && row.stripe_subscription_id;
  try {
    if (subPlan.action === 'cancel' && subId) {
      await stripeProvider.cancelSubscriptionAtPeriodEnd(subId);
      try {
        await logDebug(userId, { level: 'info', source: 'billing', page: 'Pass purchase', fn: 'fulfillPassCheckout',
          message: 'Pass bought by a ' + subPlan.sub + ' subscriber -- subscription set to stop renewing at period end',
          detail: { subscription: subId, pass: pass.id } });
      } catch (_le) {}
    } else if (subPlan.action === 'pause' && subId) {
      await subscriptionPause.pauseForPass(db, userId, subId, until.toISOString());
      try {
        await logDebug(userId, { level: 'info', source: 'billing', page: 'Pass purchase', fn: 'fulfillPassCheckout',
          message: 'Pass bought by a ' + subPlan.sub + ' subscriber -- billing paused until the pass ends',
          detail: { subscription: subId, pass: pass.id, resumes: until.toISOString(), extended: subPlan.alreadyPaused } });
      } catch (_le) {}
    }
  } catch (e) {
    // LOUD IN THE LOG AND TO IAN, SILENT TO STRIPE. The purchase succeeded; the webhook must answer 200.
    try {
      await logDebug(userId, { level: 'error', source: 'billing', page: 'Pass purchase', fn: 'fulfillPassCheckout',
        message: 'COULD NOT ' + (subPlan.action === 'pause' ? 'PAUSE' : 'CANCEL') + ' THE SUBSCRIPTION after a pass purchase -- this user holds a pass and is still being billed',
        detail: { error: e && e.message, subscription: subId, action: subPlan.action } });
    } catch (_le2) {}
    try {
      await require('./email').sendAlertEmail('Pass bought, but the subscription could not be ' + (subPlan.action === 'pause' ? 'paused' : 'stopped'),
        'User ' + userId + ' bought ' + pass.id + '. Their ' + subPlan.sub + ' subscription ' + subId + ' could not be ' +
        (subPlan.action === 'pause' ? 'paused until ' + until.toISOString().slice(0, 10) : 'set to stop at period end') +
        ': ' + ((e && e.message) || 'unknown error') + String.fromCharCode(10) + 'Do it by hand in the Stripe dashboard.');
    } catch (_ae) {}
  }
  // v3.0.961 -- TD-836. A pass receipt carries the two things a pass holder needs to keep:
  // which tier it grants and the date it runs to. `until` is the stacked expiry computed
  // above, not months-from-today -- buying a second pass extends the first.
  return { kind: 'pass', userId: userId, reference: sessionId,
           purchaseNo: purchaseNo(purchaseId),
           itemName: pass.name || 'Gold Pass',
           amountCents: paid, currency: session.currency,
           tokensGranted: tokens, tierLabel: passTier,
           runsUntil: until.toISOString(),
           // v3.1.45 -- TD-938. One line on the receipt saying what happened to their subscription.
           subscriptionNote: subscriptionPause.describePlan(subPlan, (subPlan.sub || '').charAt(0).toUpperCase() + (subPlan.sub || '').slice(1), until.toISOString()) };
}

// ------------------------------------------------------------
// Subscription helpers + webhook-driven state sync.
// ------------------------------------------------------------
// Resolve the subscription id from an invoice across Stripe API versions. As of
// 2025-03-31.basil (and the 2026-05-27.dahlia our webhook is pinned to) the flat
// invoice.subscription field was removed in favor of
// invoice.parent.subscription_details.subscription. We check the new path first and
// fall back to the legacy field so a mixed/older payload still resolves. Returns a
// string id or null. (A field may arrive as an id string or an expanded object.)
function invoiceSubscriptionId(invoice) {
  if (!invoice) return null;
  const asId = function (v) { return (v && typeof v === 'object') ? (v.id || null) : (v || null); };
  try {
    if (invoice.parent && invoice.parent.subscription_details && invoice.parent.subscription_details.subscription) {
      return asId(invoice.parent.subscription_details.subscription);
    }
  } catch (e) {}
  if (invoice.subscription) return asId(invoice.subscription); // legacy (<= acacia)
  try {
    if (invoice.subscription_details && invoice.subscription_details.subscription) {
      return asId(invoice.subscription_details.subscription);
    }
  } catch (e) {}
  return null;
}

// First price id off a subscription object (webhook payload).
function subscriptionPriceId(subscription) {
  try { return subscription.items.data[0].price.id || null; } catch (e) { return null; }
}

// Period-end (renewal/cycle date) off a subscription payload, defensive against
// Stripe API drift: as of 2025-03-31.basil+ the billing-period fields moved OFF
// the subscription object onto each subscription ITEM. Read the item-level field
// first, fall back to the legacy top-level field. Stripe gives epoch SECONDS;
// we return an ISO timestamp string (or null).
function subscriptionPeriodEnd(subscription) {
  let epoch = null;
  try { epoch = subscription.items.data[0].current_period_end || null; } catch (e) {}
  if (!epoch && subscription && subscription.current_period_end) epoch = subscription.current_period_end;
  if (!epoch) return null;
  try { return new Date(epoch * 1000).toISOString(); } catch (e) { return null; }
}

// Is a cancel scheduled at period end? Read BOTH representations: the legacy
// boolean `cancel_at_period_end`, and the newer `cancel_at` (epoch seconds) that
// recent API versions use. Either one in the future, on a still-active sub, means
// 'cancels at the end of the cycle'. Returns a boolean.
function subscriptionPendingCancel(subscription) {
  if (!subscription) return false;
  if (subscription.cancel_at_period_end === true) return true;
  if (subscription.cancel_at && (subscription.cancel_at * 1000) > Date.now()) return true;
  return false;
}

// Subscription-mode checkout completed: establish the user<->customer<->subscription
// link right away so the Billing Portal works immediately. The customer.subscription
// .created event also lands and sets tier + status via syncSubscriptionToUser. We
// resolve the user from the session metadata / client_reference_id.
async function linkSubscriptionCheckout(session) {
  if (!session) return;
  const md = session.metadata || {};
  const userId = parseInt(md.user_id || session.client_reference_id, 10);
  if (!userId) return;
  const customerId = (session.customer && typeof session.customer === 'object') ? session.customer.id : (session.customer || null);
  const subId = (session.subscription && typeof session.subscription === 'object') ? session.subscription.id : (session.subscription || null);
  if (!customerId && !subId) return;
  const db = await getDb();
  await db.prepare(
    // v3.0.742 -- TD-539. A gcus_ is a GUEST and cannot open a billing portal, so storing one
    // gives the reader a button that 500s. Better an empty field and no button.
    "UPDATE users SET stripe_customer_id = COALESCE(?, stripe_customer_id), stripe_subscription_id = COALESCE(?, stripe_subscription_id) WHERE id = ?"
  ).run(customerId, subId, userId);
}

// Webhook-driven state sync: STRIPE IS THE SOURCE OF TRUTH for paid tier + status.
// On any customer.subscription.* event we resolve the user (by stored subscription
// id, else the subscription metadata.user_id, else the customer id) and write
// stripe_customer_id / stripe_subscription_id / subscription_status, deriving
// users.tier from the subscribed price via STRIPE_TIER_PRICES. Naturally idempotent
// (last-write-wins state). The monthly token GRANT is NOT done here -- it rides on
// invoice.paid so tokens only land on a real successful charge.
//
// Tier policy by status:
//   active / trialing                      -> paid tier from the price (access on)
//   past_due / unpaid / incomplete         -> keep current tier (grace; Stripe retries)
//   canceled / incomplete_expired / paused -> revert to copper (no paid access)
async function syncSubscriptionToUser(subscription) {
  if (!subscription || !subscription.id) return { skipped: true };
  const db = await getDb();
  const subId = subscription.id;
  const customerId = (subscription.customer && typeof subscription.customer === 'object') ? subscription.customer.id : (subscription.customer || null);
  const status = subscription.status || '';
  const metaUserId = (subscription.metadata && subscription.metadata.user_id) ? parseInt(subscription.metadata.user_id, 10) : null;
  // v3.0.673 -- TD-475. `email` added to all three lookups here: the tester test below needs it and
  // none of them selected it. node --check is perfectly happy with user.email being undefined, which
  // would have made every tester look like a non-tester and the new guard a silent no-op.
  let user = await db.prepare('SELECT id, tier, email FROM users WHERE stripe_subscription_id = ?').get(subId);
  if (!user && metaUserId) user = await db.prepare('SELECT id, tier, email FROM users WHERE id = ?').get(metaUserId);
  if (!user && customerId) user = await db.prepare('SELECT id, tier, email FROM users WHERE stripe_customer_id = ?').get(customerId);
  if (!user) return { skipped: true, reason: 'no_user' };
  const priceTier = stripeProvider.tierForPrice(subscriptionPriceId(subscription));
  let nextTier = user.tier; // default: leave unchanged
  if (status === 'active' || status === 'trialing') {
    if (priceTier) nextTier = priceTier;
  } else if (status === 'canceled' || status === 'incomplete_expired' || status === 'paused' || status === 'unpaid') {
    // v3.0.673 -- TD-475. A TESTER IS NOT DOWNGRADED BY THEIR OWN CANCELLATION.
    //
    // Setting someone up as a tester means cancelling whatever subscription they had -- and that
    // fires customer.subscription.deleted, which lands HERE and drops them to copper. v3.0.672 made
    // the /api/auth/me reconciliation tester-aware and missed this path, so onboarding a tester
    // knocked them down at the exact moment they were being set up: recoverable in one click on the
    // User Testing tab, and a surprise every single time.
    //
    // Only the TIER is left alone. The subscription's real status is still written below, so a
    // tester who later comes off the list reconciles against a status that is TRUE rather than one
    // this branch declined to record.
    if (!isTesterEmail(user.email)) nextTier = 'copper';
  } // past_due / incomplete -> keep current tier (grace period)
  //
  // v3.0.669 -- TD-473. `unpaid` MOVED FROM THE GRACE BRANCH TO THE DOWNGRADE BRANCH.
  //
  // past_due means Stripe is still trying: the retry schedule is running and the reader has a card
  // to fix. That is a grace period and Ian set it at two weeks, which is Stripe's default retry
  // window -- decided rather than implied, 2026-08-17.
  //
  // `unpaid` is the OPPOSITE state. It is where Stripe parks a subscription once every retry has
  // been exhausted, IF the dashboard is configured to mark rather than cancel. It was sitting in the
  // grace branch, so a subscription that had definitively stopped paying kept its paid tier forever.
  // Whether anyone was exposed depended entirely on one dashboard setting (TD-472), which is a
  // dependency on a toggle staying where it was left -- the same pairing fault as any two numbers
  // written down twice. Setting the dashboard to CANCEL is still right; this makes it not matter.
  let periodEnd = subscriptionPeriodEnd(subscription);
  const cancelAtEnd = subscriptionPendingCancel(subscription);
  // If the renewal date wasn't on the object but a cancel_at is, use it as the
  // 'cancels on' date so the notice still has something to show.
  if (!periodEnd && subscription.cancel_at) {
    try { periodEnd = new Date(subscription.cancel_at * 1000).toISOString(); } catch (e) {}
  }
  // v3.1.45 -- TD-938. STRIPE OWNS THE PAUSE; WE MIRROR IT. pause_collection is set when a pass
  // pauses billing (and by anyone using the Stripe dashboard), and cleared when it resumes. While it is
  // set the subscription's status stays 'active' (Stripe docs), so nothing above changes the tier.
  // Paused with no resume date (only possible from the dashboard) is stored as a far-future date so
  // "paused" still reads true.
  let pausedUntil = null;
  try {
    const pc = subscription.pause_collection;
    if (pc && typeof pc === 'object') {
      pausedUntil = pc.resumes_at ? new Date(pc.resumes_at * 1000).toISOString() : '2999-01-01T00:00:00.000Z';
    }
  } catch (e) { pausedUntil = null; }
  await db.prepare(
    "UPDATE users SET stripe_customer_id = COALESCE(?, stripe_customer_id), stripe_subscription_id = ?, subscription_status = ?, current_period_end = ?, cancel_at_period_end = ?, tier = ?, sub_paused_until = ? WHERE id = ?"
  ).run(customerId, subId, status, periodEnd, cancelAtEnd, nextTier, pausedUntil, user.id);
  return { skipped: false, userId: user.id, status: status, tier: nextTier, cancelAtPeriodEnd: cancelAtEnd, currentPeriodEnd: periodEnd, pausedUntil: pausedUntil };
}

// ------------------------------------------------------------
// v3.0.669 -- TD-473. Failed subscription payments, and abandoned book checkouts.
// ------------------------------------------------------------
// recordPaymentFailure: one row per Stripe EVENT id.
//
// IDEMPOTENT ON THE EVENT, NOT THE INVOICE. Stripe delivers at least once and retries on any
// non-2xx, so a duplicate delivery must not become a duplicate row -- but a SECOND genuine failure
// on the same invoice is a different event and must be recorded, because the attempt count is the
// whole value of the record. Keying on the invoice would collapse a four-attempt dunning sequence
// into one row and lose exactly the history this exists to keep.
//
// IT DOES NOT TOUCH THE TIER. The subscription's own status transition does that, through
// customer.subscription.updated -> syncSubscriptionToUser, which is the authority on access.
// Downgrading from here would be a second opinion about the same question, arriving in a different
// order depending on which webhook Stripe delivered first.
//
// NON-FATAL BY DESIGN: a failure to record a failure must not 500 the webhook, because Stripe would
// then retry the whole event and re-run everything else in the dispatcher alongside it.
async function recordPaymentFailure(invoice, eventId) {
  if (!invoice) return;
  try {
    const db = await getDb();
    const subId = invoiceSubscriptionId(invoice);
    const customerId = (invoice.customer && typeof invoice.customer === 'object')
      ? invoice.customer.id : (invoice.customer || null);
    let user = null;
    if (subId) user = await db.prepare('SELECT id FROM users WHERE stripe_subscription_id = ?').get(subId);
    if (!user && customerId) user = await db.prepare('SELECT id FROM users WHERE stripe_customer_id = ?').get(customerId);
    // The decline reason lives on the payment intent's last error, not on the invoice itself.
    let code = null, message = null;
    try {
      const pi = invoice.payment_intent;
      const err = (pi && typeof pi === 'object') ? pi.last_payment_error : null;
      if (err) { code = err.code || err.decline_code || null; message = err.message || null; }
    } catch (e) {}
    let nextAt = null;
    try { if (invoice.next_payment_attempt) nextAt = new Date(invoice.next_payment_attempt * 1000).toISOString(); } catch (e) {}
    await db.prepare(
      `INSERT INTO billing_failures
         (user_id, stripe_event_id, stripe_invoice_id, stripe_subscription_id, stripe_customer_id,
          amount_due, currency, attempt_count, next_attempt_at, failure_code, failure_message, billing_reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (stripe_event_id) DO NOTHING`
    ).run(
      user ? user.id : null, eventId || null, invoice.id || null, subId, customerId,
      (invoice.amount_due != null ? invoice.amount_due / 100 : null), invoice.currency || null,
      (invoice.attempt_count != null ? invoice.attempt_count : null), nextAt,
      code, message, invoice.billing_reason || null
    );
  } catch (e) {
    console.error('recordPaymentFailure failed (non-fatal):', e && e.message);
  }
}

// markCheckoutExpired: a book order whose Checkout session timed out was never paid and never will
// be. Say so on the row, so My Orders can stop calling it 'pending_payment' -- which reads like
// something still in progress that might complete on its own.
//
// GUARDED ON THE PAYMENT, NOT THE STATUS. A paid order must never be relabelled by a late or
// re-delivered expiry event, and webhook ordering is not guaranteed.
async function markCheckoutExpired(session) {
  if (!session) return;
  try {
    const md = session.metadata || {};
    // v3.1.46 -- a gift checkout walked away from: its row becomes 'abandoned'.
    if (md.kind === 'gift') { await require('../services/gifts').markGiftCheckoutAbandoned(await getDb(), session); return; }
    if (md.kind !== 'print_order') return;   // token packs and subscriptions have no order row
    const orderId = parseInt(md.order_id, 10);
    if (!Number.isFinite(orderId)) return;
    const db = await getDb();
    await db.prepare(
      "UPDATE print_orders SET status = 'abandoned', updated_at = CURRENT_TIMESTAMP " +
      "WHERE id = ? AND payment_status NOT IN ('paid','refunded')"
    ).run(orderId);
  } catch (e) {
    console.error('markCheckoutExpired failed (non-fatal):', e && e.message);
  }
}

// ------------------------------------------------------------
// Subscription renewal -> monthly token grant.
// ------------------------------------------------------------
// Stripe charges the card on the renewal date and fires invoice.paid; this hands
// the user their tier's monthly tokens for that billing period. Because the grant
// is keyed on the invoice id, it lands exactly ONCE per period even if Stripe
// re-delivers the webhook, and it only ever fires on a SUCCESSFUL charge (no money,
// no tokens). Covers both the first subscription invoice and every renewal.
//
// PREREQUISITE (subscription management, built separately): users.stripe_subscription_id
// must be set so we can resolve the buyer from the invoice, and users.tier must reflect
// the subscribed plan so the amounts are right. Until that wiring exists, this no-ops
// safely (it just won't find a matching user).
async function fulfillSubscriptionInvoice(invoice, eventId) {
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) return; // ignore one-off (non-subscription) invoices
  // Grant on the first subscription invoice and on each renewal cycle only. Proration /
  // mid-cycle update invoices are not a new token period, so they're skipped.
  // v3.0.961 -- TD-836. TWO QUESTIONS OFF ONE FIELD, AND THEY HAVE DIFFERENT ANSWERS.
  //
  //   DOES THIS INVOICE GRANT A NEW MONTH OF TOKENS?  Only a create or a cycle. A
  //   mid-cycle upgrade is not a new token period, and granting on one would hand out a
  //   second allotment inside a single billing month.
  //
  //   DOES THIS INVOICE NEED A RECEIPT?  Ian: every charge. A prorated upgrade takes money
  //   from a real card the moment it is made, so it does.
  //
  // They were one condition doing double duty. Written as two named booleans so that
  // widening the receipt could not silently widen the grant -- which is the mistake this
  // shape exists to make impossible.
  const reason = invoice.billing_reason || '';
  const isPeriod = (reason === 'subscription_create' || reason === 'subscription_cycle');
  const isProration = (reason === 'subscription_update');
  if (!isPeriod && !isProration) return null;
  const db = await getDb();
  // Webhook ordering is NOT guaranteed: invoice.paid can arrive before the
  // customer.subscription.created event that sets users.tier + links the sub. Sync the
  // subscription FIRST so the tier and sub->user link are current before we grant --
  // otherwise ensureMonthlyGrant reads a stale tier (e.g. still copper right after an
  // upgrade) and grants the wrong allotment, which the once-per-cycle marker then locks
  // in for the whole billing period. Non-fatal if the retrieve fails.
  try {
    const sub = await stripeProvider.getSubscription(subId);
    if (sub) await syncSubscriptionToUser(sub);
  } catch (e) { console.error('invoice pre-grant sync failed (non-fatal):', e.message); }
  // Resolve the user from the subscription id (preferred), else the customer id.
  let user = await db.prepare('SELECT id, tier FROM users WHERE stripe_subscription_id = ?').get(subId);
  if (!user && invoice.customer) {
    user = await db.prepare('SELECT id, tier FROM users WHERE stripe_customer_id = ?').get(invoice.customer);
  }
  if (!user) return null; // subscription not linked to a user yet
  // One grant per invoice id = one grant per billing period. ensureMonthlyGrant reads
  // the user's account tier (users.tier) for the UTOLT + CO amounts and expires any
  // leftover use-it-or-lose-it balance before granting the new period.
  // GUARDED BY isPeriod: a proration must not grant a second allotment inside one month.
  let _granted = null;
  if (isPeriod) {
    _granted = await ensureMonthlyGrant(user.id, invoice.id);
    try { await grantTierSignupBonus(user.id, user.tier); } catch (e) {}
  }
  // v3.0.961 -- TD-836. The amount is invoice.amount_paid, which is what left the card --
  // for a proration that is the difference, not the full plan price.
  const _amt = (invoice.amount_paid != null) ? invoice.amount_paid : invoice.total;
  const _tierName = (user.tier || '').charAt(0).toUpperCase() + (user.tier || '').slice(1);
  // v3.0.962 -- TD-837. The opening sentence moved to RECEIPT_COPY in routes/email.js, keyed
  // on the same three kinds this function already distinguishes. It was three strings here
  // and would have had to be three more in the preview.
  return { kind: (reason === 'subscription_create' ? 'subscription' : (isProration ? 'proration' : 'renewal')),
           userId: user.id, reference: invoice.id,
           itemName: (_tierName ? (_tierName + ' subscription') : 'Subscription'),
           amountCents: _amt, currency: invoice.currency,
           // ensureMonthlyGrant reports the two buckets SEPARATELY -- { skipped, cycle, utlt,
           // cot } -- and has no total. Reading _granted.total gives undefined and the row
           // silently vanishes from the receipt, which is the exact shape of bug this batch
           // is about: a thing that looks sent and is not there.
           tokensGranted: (_granted && !_granted.skipped) ? ((_granted.utlt || 0) + (_granted.cot || 0)) : null,
           // v3.0.966 -- TD-841. NULL WHEN THERE WAS NOTHING TO EXPIRE, so row() drops the line
           // entirely rather than printing a meaningless "0". Only a renewal can expire anything;
           // a first subscription has no prior period and an upgrade does not expire at all.
           tokensExpired: (_granted && !_granted.skipped && _granted.expired > 0) ? _granted.expired : null,
           tierLabel: _tierName || null };
}

// ------------------------------------------------------------
// Mid-cycle UPGRADE proration.
// ------------------------------------------------------------
// When a subscriber moves to a richer plan partway through a billing period, hand
// them the DIFFERENCE in monthly allotment right away (Stripe prorates the money
// separately). This is ADDITIVE -- unlike a renewal it does NOT expire the current
// cycle's use-it-or-lose-it balance; it only adds the extra the upgrade entitles them
// to. Downgrades grant nothing (the smaller allotment just takes effect next renewal).
// Idempotent per opts.key.
//
// Proration model: grants the FULL monthly difference immediately (new - old, per
// bucket), not a day-weighted fraction -- cleanest with whole tokens and the more
// generous, common choice. To day-weight instead, multiply dUtlt/dCot by
// (secondsLeftInPeriod / periodLengthSeconds) and round before crediting.
async function applyUpgradeProration(userId, oldTierName, newTierName, opts = {}) {
  if (!userId) return { skipped: true };
  const pos = function (v) { const x = parseInt(v, 10); return (Number.isFinite(x) && x > 0) ? x : 0; };
  const oldT = getTier(oldTierName) || {};
  const newT = getTier(newTierName) || {};
  const dUtlt = Math.max(0, pos(newT.monthly_utlt) - pos(oldT.monthly_utlt));
  const dCot  = Math.max(0, pos(newT.monthly_cot)  - pos(oldT.monthly_cot));
  if (dUtlt === 0 && dCot === 0) return { skipped: true, reason: 'no_increase' };
  const db = await getDb();
  // Idempotency: one upgrade top-up per key (the Stripe event id). Matches either
  // bucket's marker so a utlt-only or cot-only top-up still short-circuits a retry.
  if (opts.key) {
    const got = await db.prepare(
      "SELECT 1 AS x FROM token_ledger WHERE user_id = ? AND source = ? AND event_type IN ('upgrade_grant','upgrade_cot_grant') LIMIT 1"
    ).get(userId, opts.key);
    if (got) return { skipped: true, reason: 'already_applied' };
  }
  if (dUtlt > 0) await creditTokens(userId, dUtlt, { bucket: 'utlt', event_type: 'upgrade_grant', source: opts.key || 'upgrade', stripe_event_id: opts.eventId || null });
  if (dCot > 0)  await creditTokens(userId, dCot,  { bucket: 'cot', event_type: 'upgrade_cot_grant', source: opts.key || 'upgrade', stripe_event_id: opts.eventId || null });
  return { skipped: false, from: oldTierName, to: newTierName, utlt: dUtlt, cot: dCot };
}

// Mid-cycle plan change -> upgrade proration. Stripe fires customer.subscription.updated
// with previous_attributes describing the change. We map the NEW price (current first
// item) and the OLD price (from previous_attributes, falling back to the user's stored
// tier) to tier names; if the user moved up, the difference is granted immediately.
// Safely no-ops until STRIPE_TIER_PRICES is configured (tierForPrice returns null), and
// skips downgrades / non-plan updates.
//
// More robust once the subscription-management flow exists: call applyUpgradeProration
// directly from the upgrade handler with the tiers it already knows, instead of
// re-deriving them from the event here.
async function fulfillSubscriptionUpdate(subscription, previousAttributes, eventId) {
  if (!subscription || !subscription.id) return;
  let newPriceId = null, oldPriceId = null;
  try { newPriceId = subscription.items.data[0].price.id; } catch (e) { newPriceId = null; }
  try { oldPriceId = previousAttributes.items.data[0].price.id; } catch (e) { oldPriceId = null; }
  const newTier = stripeProvider.tierForPrice(newPriceId);
  if (!newTier) return; // price not mapped to a tier yet -> nothing to do
  const db = await getDb();
  // v3.0.966 -- TD-842. email and name are selected because this path now SENDS something.
  const user = await db.prepare('SELECT id, tier, email, name FROM users WHERE stripe_subscription_id = ?').get(subscription.id);
  if (!user) return;
  let oldTier = oldPriceId ? stripeProvider.tierForPrice(oldPriceId) : null;
  if (!oldTier) oldTier = user.tier || null;
  if (!oldTier || oldTier === newTier) return; // no actionable change
  const _up = await applyUpgradeProration(user.id, oldTier, newTier, { key: eventId, eventId: eventId });
  // v3.0.966 -- TD-842. Tokens moved on a day when no charge happened, so the TD-836 receipt
  // path (which hangs off invoice.paid) never ran and the customer was told nothing.
  if (_up && !_up.skipped) {
    const _upLabel = String(newTier || "").charAt(0).toUpperCase() + String(newTier || "").slice(1);
    await sendPurchaseReceipt({
      kind: 'upgrade',
      userId: user.id,
      // The Stripe event id: unique per upgrade, and what makes the send idempotent.
      reference: eventId,
      itemName: (_upLabel ? (_upLabel + ' subscription') : 'Subscription'),
      tierLabel: _upLabel || null,
      // The difference granted immediately, both buckets, which is what applyUpgradeProration
      // just credited. Never a new month -- an upgrade tops up, it does not renew.
      tokensGranted: ((_up.utlt || 0) + (_up.cot || 0))
    });
  }
}

// ------------------------------------------------------------
// Signup bonus: credit the Story Master (campaign owner / invite creator)
// N carry-over (cot) tokens when a UNIQUE person joins one of their
// campaigns -- brand-new signup or existing subscriber accepting an invite.
// One bonus per unique (SM, joiner) pair, ever: the same person re-joining
// another of that SM's campaigns does not pay again. Configured on the admin
// Dashboard -> Settings (signup_bonus_cot, default 0 = off). Returns the
// number of tokens granted (0 if off or already paid).
// ------------------------------------------------------------
// One-time subscription/signup welcome bonus to the SUBSCRIBER, in carry-over
// tokens. HIGH-WATER MARK: a tier's bonus is granted only when it outranks EVERY
// tier the user has already claimed -- rewards moving UP, never a downgrade or a
// re-claim. Tracked in token_ledger so it cannot be re-farmed. DISTINCT from
// grantSignupBonus (the referral bonus paid to a Story Master).
// Analytics record of a generation (charged OR free), parallel to token_ledger.
// Best-effort: NEVER throws into the caller -- the money ledger stays authoritative,
// and a missed analytics row must never block a spend or a user's generation.
async function recordGeneration(userId, opts = {}) {
  try {
    if (!userId) return;
    const db = await getDb();
    // v3.6.76 -- TD-1148 stage 1: what it really cost us. Given by the caller (a video take), else priced by its kind
    // (pictures by model, transcription by the minute), plus whatever Claude this request has used since the last record.
    const cost = await costOfGeneration(opts);
    await db.prepare(
      'INSERT INTO generation_events (user_id, event_type, tokens_redeemed, quantity, unit, model, related_campaign_id, related_session_id, cost_usd, in_tokens, out_tokens, cost_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      userId,
      String(opts.event_type || 'unknown'),
      parseInt(opts.tokens_redeemed, 10) || 0,
      (opts.quantity == null ? null : (parseInt(opts.quantity, 10) || 0)),
      (opts.unit || null),
      (opts.model || null),
      (opts.related_campaign_id || null),
      (opts.related_session_id || null),
      cost.usd, cost.inTok, cost.outTok, cost.source
    );
  } catch (e) { try { console.warn('recordGeneration non-fatal:', e.message); } catch (_e) {} }
}
// v3.6.76 -- TD-1148 stage 1. { usd, inTok, outTok, source }; usd null when nothing about it is known.
async function costOfGeneration(opts) {
  const out = { usd: null, inTok: null, outTok: null, source: null };
  try {
    const ac = require('../services/aiCost');
    const parts = [];
    let usd = null;
    const given = Number(opts.cost_usd);
    const qty = (opts.quantity == null) ? 1 : (Number(opts.quantity) || 0);
    if (opts.cost_usd != null && Number.isFinite(given) && given >= 0) { usd = given; parts.push('given'); }
    else if (opts.unit === 'images') { const u = await ac.imageUsd(opts.model); if (u != null) { usd = u * Math.max(1, qty); parts.push('image'); } }
    else if (opts.event_type === 'audio_transcript') { usd = (await ac.audioMinuteUsd()) * qty; parts.push('audio'); }
    const c = ac.takeClaude();
    if (c.calls) { usd = (usd || 0) + c.usd; out.inTok = c.in; out.outTok = c.out; parts.push('claude x' + c.calls); }
    if (usd != null) out.usd = Math.round(usd * 1e6) / 1e6;
    out.source = parts.length ? parts.join('+') : null;
  } catch (e) { /* the cost is a record, never a blocker */ }
  return out;
}

async function grantTierSignupBonus(userId, tierName) {
  if (!userId || !tierName) return 0;
  try {
    const tier = getTier(tierName);
    const amount = parseInt((tier && tier.signup_bonus) || 0, 10);
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    const rank = parseInt((tier && tier.rank), 10);
    if (!Number.isFinite(rank)) return 0;
    const db = await getDb();
    // High-water mark: grant only when this tier outranks EVERY tier the user has
    // already claimed a sign-up bonus for. A downgrade to a lower (or already-
    // claimed) tier grants nothing; this also subsumes the per-tier de-dupe.
    const claimed = await db.prepare("SELECT source FROM token_ledger WHERE user_id = ? AND event_type = 'tier_signup_bonus'").all(userId);
    let highWater = -1;
    (claimed || []).forEach(function (r) {
      const nm = (r && r.source && r.source.indexOf('tier:') === 0) ? r.source.slice(5) : '';
      if (!nm) return;
      const cr = parseInt((getTier(nm) || {}).rank, 10);
      if (Number.isFinite(cr) && cr > highWater) highWater = cr;
    });
    if (rank <= highWater) return 0;
    await creditTokens(userId, amount, { bucket: 'cot', event_type: 'tier_signup_bonus', source: 'tier:' + tierName });
    return amount;
  } catch (e) { try { console.error('grantTierSignupBonus failed (non-fatal):', e.message); } catch (_e) {} return 0; }
}

async function grantSignupBonus(smUserId, joinerUserId, opts = {}) {
  if (!smUserId || !joinerUserId || smUserId === joinerUserId) return 0;
  const db = await getDb();
  const row = await db.prepare("SELECT value FROM app_settings WHERE setting_key = 'signup_bonus_cot'").get();
  const n = row && row.value != null ? parseInt(row.value, 10) : 0;
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Unique-person dedupe: skip if this SM was already paid a signup bonus
  // triggered by this same joiner.
  const prior = await db.prepare(
    "SELECT 1 FROM token_ledger WHERE user_id = ? AND triggered_by_user_id = ? AND event_type = 'signup_bonus' LIMIT 1"
  ).get(smUserId, joinerUserId);
  if (prior) return 0;
  await creditTokens(smUserId, n, {
    bucket: 'cot',
    event_type: 'signup_bonus',
    source: opts.source || 'signup_bonus',
    triggered_by_user_id: joinerUserId,
    related_campaign_id: opts.campaignId || null
  });
  return n;
}

// Size-scaled charge for a generation action. rateKey = units (words/panels)
// per token; floorKey = minimum tokens. Returns max(floor, floor(size/rate));
// rate 0 disables the scaled term, and 0/0 charges nothing.
async function computeGenCharge(size, rateKey, floorKey) {
  const db = await getDb();
  async function g(k){ const r = await db.prepare('SELECT value FROM app_settings WHERE setting_key = ?').get(k); const n = r ? parseInt(r.value, 10) : 0; return (Number.isFinite(n) && n >= 0) ? n : 0; }
  const rate = await g(rateKey);
  const floor = await g(floorKey);
  const sz = (Number.isFinite(size) && size > 0) ? size : 0;
  const scaled = (rate > 0) ? Math.floor(sz / rate) : 0;
  const charge = Math.max(floor, scaled);
  return charge > 0 ? charge : 0;
}

// v3.6.89 -- TD-1148 stage 3 (Ian, 2026-11-17: "1 token for every 4000 in and 1 token for every 2500 out ... even a tiny
// story costs 2 tokens... 1 min in. 1 min out ... round the total... not each"). Generate Story and Generate Narrative.
// Words in: the customer's own words (Ian: option 1), never our instructions. Words out: what Claude wrote (its output
// tokens x 3/4). Each part at least its floor; the two added and rounded once to the nearest token. A rate of 0 charges
// that part its floor only. Before the run we check the balance using the Already Written recommended words
// (written_max_words, 3000) as the words out; the exact charge is made when the words come back.
const INOUT_DEFAULTS = { in: 4000, out: 2500, floorIn: 1, floorOut: 1 };
async function inOutRates(kind) {
  const db = await getDb();
  const g = async function (k, dflt) { const r = await db.prepare('SELECT value FROM app_settings WHERE setting_key = ?').get(k); const n = r ? parseInt(r.value, 10) : NaN; return (Number.isFinite(n) && n >= 0) ? n : dflt; };
  const p = 'gen_' + (kind === 'narrative' ? 'narrative' : 'story') + '_';
  let inDef = INOUT_DEFAULTS.in;
  if (kind !== 'narrative') { const old = await g('gen_story_words_per_token', 0); if (old > 0) inDef = old; }   // the old Story rate becomes words in
  const est = await g('written_max_words', 3000);
  return { in: await g(p + 'words_in_per_token', inDef), out: await g(p + 'words_out_per_token', INOUT_DEFAULTS.out),
    floorIn: await g(p + 'floor_in', INOUT_DEFAULTS.floorIn), floorOut: await g(p + 'floor_out', INOUT_DEFAULTS.floorOut), estOut: est >= 100 ? est : 3000 };
}
function inOutTokens(r, wordsIn, wordsOut) {
  if (!r) return 0;
  const part = function (w, rate, floor) { return Math.max(Number(floor) || 0, Number(rate) > 0 ? (Number(w) || 0) / Number(rate) : 0); };
  const t = part(wordsIn, r.in, r.floorIn) + part(wordsOut, r.out, r.floorOut);
  return Math.max(0, Math.floor(t + 0.5 + 1e-9));
}

module.exports = {
  computeGenCharge,
  inOutRates,    // v3.6.89
  inOutTokens,   // v3.6.89
  router,
  getTokenCost,
  getTokenCostPin,   // v3.6.80
  getBalance,
  canAfford,
  characterReserveStatus,
  creditTokens,
  grantSignupBonus,
  grantTierSignupBonus,
  recordGeneration,
  spendTokens,
  ensureMonthlyGrant,
  fulfillSubscriptionInvoice,
  applyUpgradeProration,
  fulfillSubscriptionUpdate,
  syncSubscriptionToUser,
  linkSubscriptionCheckout,
  stripeWebhook,
  // v3.1.43 -- TD-934. A redeemed gift pass stacks by exactly the rule a bought one does.
  passStackFrom,
  passAddMonths,
  // v3.1.45 -- exported so the batch tests can drive a pass purchase end to end with Stripe stubbed.
  fulfillPassCheckout
};
