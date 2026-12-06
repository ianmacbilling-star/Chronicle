// ============================================================
// TIER CONFIGURATION
// Change limits here or via environment variables
// ============================================================

const TIERS = {
  trial: {
    name: 'Free Trial',
    bookshelf_limit: 0,
    signup_bonus: 0,        // one-time per-tier CO welcome bonus (Dashboard-editable)
    rank: 0,
    access_rank: 3,    // bottom of hierarchy (lapses to copper) but Gold-level creative access. v3.8.10 (Ian, 2026-11-24): Gold until Platinum is live, then 4
    price: 0,
    monthly_utlt: 35,        // trial token grant (Gold-level since v3.8.10, the old Platinum numbers; tunable)
    monthly_cot: 20,
    trial_days: 30,
    max_campaigns: 1,
    max_sessions: 1,         // per campaign -- get them to ONE rendered session (the aha)
    max_characters: 4,       // per campaign (new)
    session_reserve: 8,      // tokens fenced off for sessions (enforced in Part B)
    // v3.2.45 -- TD-1007. Members a Story Master may have in ONE campaign who are not on a paid plan of their own
    // (members with their own paid plan or live pass never count). Pending, unexpired invites count. Blank = unlimited.
    max_free_members: 0,     // the Free Trial cannot invite at all (routes/invites.js)
    max_archives_per_campaign: 10,
    max_assets: null,
    moment_algorithm: 'extended',
    max_moments_short: 5,
    max_moments_medium: 8,
    max_moments_long: 12,
    max_moments_epic: 15,
    watermark: true,
    can_export: true,
    can_print: true,
    can_edit_prompts: true,
    // v3.0.891 -- TD-767. MAY THIS TIER CREATE A CAMPAIGN OR A SESSION AT ALL?
    // Copper cannot: it is invite-only and makes its own version of somebody else's
    // sessions. That was TWO hard-coded `user.tier === 'copper'` tests, inside
    // checkCampaignLimit and checkSessionLimit, which meant a third reader -- the
    // landing page's tier grid -- would have had to hard-code the same name a third
    // time to DESCRIBE what those two ENFORCE. Code-only, like watermark and
    // can_export: deliberately not in EDITABLE_TIER_FIELDS, because it is a product
    // shape rather than a dial.
    can_create: true,
    description: 'Generous free trial (watermarked); lapses to Copper'
  },
  copper: {
    name: 'Copper',
    bookshelf_limit: 0,
    signup_bonus: 0,        // one-time per-tier CO welcome bonus (Dashboard-editable)
    rank: 1,
    price: 0,
    monthly_utlt: 0,         // UTOLT: use-it-or-lose-it tokens granted each cycle (expires)
    monthly_cot: 0,          // CO: carry-over tokens granted each cycle (never expires)
    trial_days: 30,
    max_campaigns: 1,
    max_sessions: 5,         // per campaign
    max_archives_per_campaign: 5,
    max_assets: null,
    moment_algorithm: 'standard',
    max_moments_short: 3,    // < 2000 words
    max_moments_medium: 4,   // 2000-5000
    max_moments_long: 5,     // 5000-10000
    max_moments_epic: 6,     // 10000+
    watermark: false,
    // v3.6.56 -- TD-1155 (closes TD-781, the Copper export cliff). Ian, 2026-11-16: a frozen account "could still
    // download all their made content" and order a print of a book already made. Copper exports and prints.
    can_export: true,
    can_print: true,
    can_edit_prompts: true,
    // v3.0.891 -- TD-767. MAY THIS TIER CREATE A CAMPAIGN OR A SESSION AT ALL?
    // Copper cannot: it is invite-only and makes its own version of somebody else's
    // sessions. That was TWO hard-coded `user.tier === 'copper'` tests, inside
    // checkCampaignLimit and checkSessionLimit, which meant a third reader -- the
    // landing page's tier grid -- would have had to hard-code the same name a third
    // time to DESCRIBE what those two ENFORCE. Code-only, like watermark and
    // can_export: deliberately not in EDITABLE_TIER_FIELDS, because it is a product
    // shape rather than a dial.
    can_create: false,
    max_characters: null,
    session_reserve: 0,
    // v3.2.45 -- TD-1007. Members a Story Master may have in ONE campaign who are not on a paid plan of their own
    // (members with their own paid plan or live pass never count). Pending, unexpired invites count. Blank = unlimited.
    max_free_members: 0,   // a Copper Story Master is a lapsed one: no new members until they subscribe
    // v3.6.60 -- TD-1155: a lone Copper cannot buy tokens, so the card no longer promises that a Copper can buy them.
    description: 'Free · play in a paid Story Master\'s campaign · no monthly subscription'
  },
  // v3.8.10 -- THE TIER SHUFFLE (Ian, 2026-11-23/24; claude/TIER_SHUFFLE_SPEC.md). Video will launch as its own,
  // dearer Platinum. So every tier moved down one step: Silver now holds what Gold held, Gold holds what Platinum
  // held (everything, at $22), the old Silver is retired (only old testers were on it; they move to the new Silver),
  // and Platinum is Coming Soon: everything in Gold plus Animation, not buyable until it launches. The keys and
  // ranks did not move (2 Silver, 3 Gold, 4 Platinum); the Dashboard's tier_config overrides and the accounts
  // move with the one-time button on Dashboard > Tiers and Passes (POST /api/admin/tier-shuffle).
  silver: {
    name: 'Silver',
    bookshelf_limit: 10,
    signup_bonus: 0,        // one-time per-tier CO welcome bonus (Dashboard-editable)
    rank: 2,
    price: 15,
    monthly_utlt: 30,        // UTOLT granted each cycle (expires)
    monthly_cot: 15,         // CO granted each cycle (carries over)
    max_campaigns: 3,
    max_sessions: null,      // unlimited
    max_archives_per_campaign: 15,
    max_assets: null,
    moment_algorithm: 'extended',
    max_moments_short: 5,
    max_moments_medium: 8,
    max_moments_long: 12,
    max_moments_epic: 15,
    watermark: false,
    can_export: true,
    can_print: true,
    can_edit_prompts: true,
    can_create: true,         // see trial/copper for what can_create means (TD-767)
    max_characters: null,
    session_reserve: 0,
    max_free_members: 10,    // TD-1007: members who are not on a paid plan of their own; blank = unlimited
    description: '3 campaigns · unlimited sessions · unlimited characters · more free tokens · more moments · more styling options'
  },
  gold: {
    name: 'Gold',
    bookshelf_limit: 50,
    signup_bonus: 0,        // one-time per-tier CO welcome bonus (Dashboard-editable)
    rank: 3,
    price: 22,
    monthly_utlt: 35,        // UTOLT granted each cycle (expires)
    monthly_cot: 20,         // CO granted each cycle (carries over)
    max_campaigns: null,
    max_sessions: null,      // unlimited
    max_archives_per_campaign: 20,
    max_assets: null,
    moment_algorithm: 'extended',
    max_moments_short: 5,
    max_moments_medium: 8,
    max_moments_long: 12,
    max_moments_epic: 15,
    watermark: false,
    can_export: true,
    can_print: true,
    can_edit_prompts: true,
    can_create: true,         // see trial/copper for what can_create means (TD-767)
    max_characters: null,
    session_reserve: 0,
    max_free_members: 15,    // TD-1007: members who are not on a paid plan of their own; blank = unlimited
    description: 'unlimited campaigns · unlimited sessions · unlimited characters · even more free tokens · even more moments · all the styling options, including custom art styles'
  },
  platinum: {
    name: 'Platinum',
    bookshelf_limit: 50,
    signup_bonus: 0,        // one-time per-tier CO welcome bonus (Dashboard-editable)
    rank: 4,
    price: 22,
    monthly_utlt: 35,        // UTOLT granted each cycle (expires)
    monthly_cot: 20,         // CO granted each cycle (carries over)
    max_campaigns: null,
    max_sessions: null,      // unlimited
    max_archives_per_campaign: 20,
    max_assets: null,
    moment_algorithm: 'extended',
    max_moments_short: 5,
    max_moments_medium: 8,
    max_moments_long: 12,
    max_moments_epic: 15,
    watermark: false,
    can_export: true,
    can_print: true,
    can_edit_prompts: true,
    can_create: true,         // see trial/copper for what can_create means (TD-767)
    max_characters: null,
    session_reserve: 0,
    max_free_members: 15,    // TD-1007: members who are not on a paid plan of their own; blank = unlimited
    // v3.8.10 -- not buyable until video launches: /subscribe, /change-plan and sign-up refuse a coming_soon tier.
    // Price and tokens are Ian's to set on the Dashboard when it launches. animation: the new grid line.
    coming_soon: true,
    animation: true,
    description: 'Coming soon · everything in Gold, plus Animation'
  }
};

// ============================================================
// DB-BACKED TIER OVERRIDES (admin-editable; code TIERS = fallback).
// A single app_settings row ('tier_config') holds a JSON object of
// per-tier overrides for the whitelisted fields below. Loaded once at
// boot into TIER_OVERRIDES and refreshed on save, so getTier() stays
// synchronous. Missing/empty/corrupt config => code defaults.
// ============================================================
let TIER_OVERRIDES = {};

// Only these fields may be overridden from the admin UI (Phase A). The
// list grows in later phases (styles, startup tokens, SM bonus, ...).
const EDITABLE_TIER_FIELDS = [
  'price',
  'monthly_utlt',
  'monthly_cot',
  'max_campaigns',
  'max_sessions',
  'max_characters',
  'session_reserve',
  'max_archives_per_campaign',
  'max_assets',
  'max_moments_short',
  'max_moments_medium',
  'max_moments_long',
  'max_moments_epic',
  'signup_bonus',
  // v3.1.3 -- Ian: the Bookshelf size per tier from the Tiers and Passes tab. 0 = no Bookshelf. Not
  // nullable: an empty box falls back to the code default above, never to "unlimited".
  'bookshelf_limit',
  // v3.2.45 -- TD-1007 (Ian, 2026-10-23): members per campaign who are not on a paid plan of their own.
  'max_free_members'
];

// Fields where an empty value means "unlimited" (stored as null). Every
// other editable field is a required count: an empty value clears the
// override so the code default applies (never stored as null/NaN).
const NULLABLE_TIER_FIELDS = { max_assets: true, max_campaigns: true, max_sessions: true, max_characters: true, max_free_members: true };   // v3.2.45 max_free_members

// Read the tier_config row into the in-memory cache. Call at boot and
// after every save. Never throws -- on any error the cache is left as-is
// (code defaults remain the effective config).
async function loadTierConfig() {
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    const row = await db.prepare("SELECT value FROM app_settings WHERE setting_key = 'tier_config'").get();
    if (row && row.value) {
      const parsed = JSON.parse(row.value);
      if (parsed && typeof parsed === 'object') TIER_OVERRIDES = parsed;
    }
  } catch (e) {
    console.error('loadTierConfig failed (using code defaults):', e.message);
  }
  return TIER_OVERRIDES;
}

// A deep copy of the raw overrides (not merged with defaults).
function getTierOverrides() {
  return JSON.parse(JSON.stringify(TIER_OVERRIDES || {}));
}

// Save overrides for ONE tier. Whitelists + coerces values, merges them
// into the cache, persists the whole blob, and returns the tier's merged
// effective config.
async function saveTierConfig(tierName, values) {
  if (!TIERS[tierName]) throw new Error('Unknown tier: ' + tierName);
  const { getDb } = require('../database/db');
  const clean = Object.assign({}, TIER_OVERRIDES[tierName] || {});
  EDITABLE_TIER_FIELDS.forEach(function (f) {
    if (!values || !Object.prototype.hasOwnProperty.call(values, f)) return;
    const raw = values[f];
    const empty = (raw === null || raw === '' || raw === undefined);
    if (empty) {
      if (NULLABLE_TIER_FIELDS[f]) clean[f] = null; else delete clean[f];
      return;
    }
    const n = parseInt(raw, 10);
    if (isNaN(n)) {
      if (NULLABLE_TIER_FIELDS[f]) clean[f] = null; else delete clean[f];
      return;
    }
    if (NULLABLE_TIER_FIELDS[f] && n < 0) { clean[f] = null; return; } // -1 sentinel = unlimited
    clean[f] = n;
  });
  TIER_OVERRIDES[tierName] = clean;
  const db = await getDb();
  const json = JSON.stringify(TIER_OVERRIDES);
  // Upsert via existing-check (matches the image_model pattern in this repo,
  // which avoids the wrapper's RETURNING-id handling on ON CONFLICT).
  const existing = await db.prepare("SELECT setting_key FROM app_settings WHERE setting_key = 'tier_config'").get();
  if (existing) {
    await db.prepare("UPDATE app_settings SET value = ? WHERE setting_key = 'tier_config'").run(json);
  } else {
    await db.prepare("INSERT INTO app_settings (setting_key, value) VALUES ('tier_config', ?)").run(json);
  }
  return getTier(tierName);
}

function getTier(tierName) {
  const base = TIERS[tierName] || TIERS.copper;
  const ov = TIER_OVERRIDES[tierName];
  return ov ? Object.assign({}, base, ov) : base;
}

// v3.0.891 -- TD-767. ONE ANSWER TO "may this tier make a campaign or a session".
// Reads the merged tier so an override could in principle carry it, and defaults to
// TRUE for any tier that does not mention it -- a missing flag must never take a
// capability away from a paying account.
function canCreate(tierName) {
  return getTier(tierName).can_create !== false;
}

function getMomentRange(tier, wordCount) {
  const t = getTier(tier);
  // Returns an UPPER-BOUND cap (a ceiling, not a target). Word count selects
  // which tier cap applies; the extract prompt then instructs the model to use
  // FEWER than this when the story does not earn the full count.
  if (wordCount < 2000) return t.max_moments_short;
  if (wordCount < 5000) return t.max_moments_medium;
  if (wordCount < 10000) return t.max_moments_long;
  return t.max_moments_epic;
}

function isTrialExpired(user) {
  if (!user || user.tier !== 'trial') return false;
  if (!user.trial_started_at) return false;
  const trialDays = getTier('trial').trial_days;
  const started = new Date(user.trial_started_at);
  const expires = new Date(started.getTime() + trialDays * 24 * 60 * 60 * 1000);
  return new Date() > expires;
}

// Lazy trial lapse (no cron): when a trial user's window has elapsed, drop them
// to copper on their next activity. Mutates the in-memory user object AND
// persists, so callers can keep using `user` after this resolves.
async function lapseTrialIfExpired(user, db) {
  try {
    if (user && user.tier === 'trial' && isTrialExpired(user)) {
      await db.prepare('UPDATE users SET tier = ? WHERE id = ?').run('copper', user.id);
      user.tier = 'copper';
      try { require('../routes/tokens').grantTierSignupBonus(user.id, 'copper'); } catch (e) {}
      return true;
    }
  } catch (e) { /* non-fatal: keep current tier for this request */ }
  return false;
}

// v3.0.953 -- TD-806. IS THIS PERSON ACTUALLY ON THE FREE TRIAL?
//
// "Their subscription is the trial" is NOT the same question and has not been since passes
// shipped. A Free Trial account that buys a Platinum Pass keeps users.tier = 'trial' forever --
// that is the data model, not an oversight (ownTier's comment explains why overwriting it would
// destroy the record of what to restore and hand out a monthly allotment nobody bought).
//
// So the honest test is ownTier, and every consumer of "on the trial" goes through here: the
// watermark, the day counter, and anything added later.
function isOnFreeTrial(user, now) {
  if (!user) return false;
  if (ownTier(user, now) !== 'trial') return false;       // a live pass or a subscription wins
  if (!user.trial_started_at) return false;
  var days = 30;
  try { days = getTier('trial').trial_days || 30; } catch (e) { days = 30; }
  var started = new Date(user.trial_started_at).getTime();
  if (!started || isNaN(started)) return false;
  return ((now ? now.getTime() : Date.now()) - started) < (days * 24 * 60 * 60 * 1000);
}

// Middleware to check campaign limit
async function checkCampaignLimit(req, res, next) {
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });

    await lapseTrialIfExpired(user, db);
    // v3.0.953 -- TD-806. ownTier, not users.tier. A pass holder was told their Free Trial
    // allowed one campaign, after a reload, because this asked what their SUBSCRIPTION was.
    // lapseTrialIfExpired runs first and may rewrite user.tier, so this must read AFTER it.
    const _own = ownTier(user);
    const tier = getTier(_own);

    // v3.0.891 -- the flag, not the name. Same sentence for Copper as before.
    if (!canCreate(_own)) {
      return res.status(403).json({ error: 'Creating campaigns is not available on the ' + tier.name + ' plan. Upgrade to a paid plan to start a new campaign.', code: 'CAMPAIGN_LIMIT' });
    }

    // Check campaign limit
    if (tier.max_campaigns !== null) {
      const count = await db.prepare(
        'SELECT COUNT(*) as count FROM campaigns WHERE user_id = ? AND is_active = true'
      ).get(req.session.userId);
      if (count.count >= tier.max_campaigns) {
        return res.status(403).json({
          error: `Your ${tier.name} plan allows ${tier.max_campaigns} active campaign${tier.max_campaigns > 1 ? 's' : ''}. Please upgrade or deactivate an existing campaign.`,
          code: 'CAMPAIGN_LIMIT'
        });
      }
    }

    req.userTier = tier;
    req.user = user;
    next();
  } catch(e) {
    next(e);
  }
}

// Middleware to check session limit
async function checkSessionLimit(req, res, next) {
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });

    await lapseTrialIfExpired(user, db);
    // v3.0.953 -- TD-806. ownTier. NOT reported by the bot -- found by the sweep, and it would
    // have been the next complaint: a pass holder capped at the trial's sessions per campaign.
    const _own = ownTier(user);
    const tier = getTier(_own);

    // v3.0.891 -- the flag, not the name. Same sentence for Copper as before.
    if (!canCreate(_own)) {
      return res.status(403).json({ error: 'Creating sessions is not available on the ' + tier.name + ' plan. Upgrade to a paid plan to add sessions.', code: 'SESSION_LIMIT' });
    }

    if (tier.max_sessions !== null) {
      const count = await db.prepare(
        'SELECT COUNT(*) as count FROM sessions WHERE campaign_id = ?'
      ).get(req.params.campaignId);
      if (count.count >= tier.max_sessions) {
        return res.status(403).json({
          error: `Your ${tier.name} plan allows ${tier.max_sessions} sessions per campaign. Please upgrade for unlimited sessions.`,
          code: 'SESSION_LIMIT'
        });
      }
    }

    req.userTier = tier;
    req.user = user;
    next();
  } catch(e) {
    next(e);
  }
}

// Middleware: per-campaign character cap (mainly the free trial). Unlimited when
// the tier max_characters is null/negative. Mirrors checkSessionLimit.
async function checkCharacterLimit(req, res, next) {
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    await lapseTrialIfExpired(user, db);
    // v3.0.953 -- TD-806. ownTier. Also not reported, also the same fault.
    const tier = getTier(ownTier(user));
    if (tier.max_characters !== null && tier.max_characters !== undefined && tier.max_characters >= 0) {
      const row = await db.prepare('SELECT COUNT(*) as count FROM characters WHERE campaign_id = ?').get(req.params.campaignId);
      if (Number(row.count) >= tier.max_characters) {
        return res.status(403).json({
          error: `Your ${tier.name} plan allows ${tier.max_characters} character${tier.max_characters === 1 ? '' : 's'} per campaign. Please upgrade for more.`,
          code: 'CHARACTER_LIMIT'
        });
      }
    }
    req.userTier = tier;
    req.user = user;
    next();
  } catch (e) {
    next(e);
  }
}

// Middleware to attach tier info to request
async function attachTier(req, res, next) {
  if (!req.session || !req.session.userId) return next();
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (user) {
      await lapseTrialIfExpired(user, db);
      req.user = user;
      // v3.0.918 -- ownTier, not user.tier. This is what every request sees as "my plan".
      req.userTier = getTier(ownTier(user));
      req.userPass = passIsLive(user) ? { tier: user.pass_tier, expires_at: user.pass_expires_at } : null;
      req.trialExpired = isTrialExpired(user);
    }
    next();
  } catch(e) { next(e); }
}

// ============================================================
// EFFECTIVE TIER (per campaign member). Tier permissions resolve in the
// campaign context, not purely per-account: a member's effective tier is
// the HIGHER of their own account tier and the campaign SM's tier.
// Computed live (never stored) so it's always correct when either party
// changes plan -- if an SM downgrades, players without a higher sub of
// their own immediately lose the richer features.
// ============================================================
function tierRank(tierName) {
  const t = TIERS[tierName];
  return t ? (t.rank || 1) : 1;
}

// ACCESS rank -- what a tier may CREATE (art / narrative / layout gating).
// Distinct from tierRank, which is hierarchy/seniority (maxTier, lapse
// direction, dashboard sort). Equal for the paid ladder, so paid tiers need
// no extra field; the Free Trial sets access_rank:4 to sit at the BOTTOM of
// the hierarchy (rank 0) yet the TOP of creative access. Style/layout gates
// read this; caps/watermark/ordering keep reading rank + tier config.
function accessRank(tierName) {
  const t = TIERS[tierName];
  if (!t) return 1;
  return (t.access_rank != null) ? t.access_rank : (t.rank || 1);
}

// The richer of two tier names, by rank.
function maxTier(a, b) {
  return tierRank(a) >= tierRank(b) ? a : b;
}

// ============================================================================
// v3.0.918 -- TD-780 Push 2. THE PLATINUM PASS, AND THE ONE PLACE IT IS RESOLVED.
//
// A pass is a one-time purchase granting Platinum for a fixed number of months. It lives in
// users.pass_tier / users.pass_expires_at and NEVER overwrites users.tier, because a buyer may
// already be Silver or Gold and overwriting would destroy the only record of what to restore.
// (It is also load-bearing: routes/tokens.js reads users.tier to size the MONTHLY allotment, and
// a pass grants ONE lump at purchase. If the pass were written into users.tier, a pass holder
// would collect a Platinum allowance every month on top of what they bought, forever.)
//
// SO users.tier NOW MEANS "what this account's SUBSCRIPTION entitles it to", AND ownTier() MEANS
// "what tier this person actually has". Every site that asks the second question must go through
// here. Ian, 2026-09-15: "no active pass holder should be on copper. They would still be platinum."
//
// TWO EXPRESSIONS OF ONE RULE, AND THEY CANNOT BE COLLAPSED.
//   ownTier()      the JS half, for a row already in hand.
//   sqlLivePass()  the SQL half, for bulk queries that cannot call a function per row -- the
//                  lifecycle sweep walks every Copper in one statement.
// This is the S5c twin shape with no way out, so the guard drives BOTH across the same matrix
// and requires the same answer. A rule in two places that nobody compares is how this project
// spends its afternoons.
//
// ONE HONEST IMPRECISION: the SQL half compares against the DATABASE's clock and the JS half
// against the APP's. On one UTC host they agree; under skew they can disagree by seconds at the
// instant of expiry. Nothing turns on that second -- lapse is lazy and the worst case is one more
// request served at Platinum -- but it is written down rather than discovered later.
// ============================================================================
function sqlLivePass(alias) {
  var p = alias ? (alias + '.') : '';
  return '(' + p + 'pass_tier IS NOT NULL AND ' + p + 'pass_expires_at IS NOT NULL AND ' +
         p + 'pass_expires_at > CURRENT_TIMESTAMP)';
}

// A row is only holding a pass if it has BOTH columns and the date is still ahead. `now` is
// injectable so the guard can stand on both sides of an expiry boundary without sleeping.
function passIsLive(row, now) {
  if (!row || !row.pass_tier || !row.pass_expires_at) return false;
  var raw = row.pass_expires_at;
  var ms = (raw instanceof Date) ? raw.getTime() : Date.parse(String(raw));
  if (!isFinite(ms)) return false;   // an unparseable date is NOT a live pass
  return ms > (now == null ? Date.now() : now);
}

// The answer to "what tier is this person". Takes the HIGHER of the account tier and a live
// pass, so a pass can only ever lift somebody -- a Gold subscriber who buys a Platinum pass is
// Platinum, and a Platinum subscriber holding some lesser pass stays Platinum.
// v3.0.923 -- TD-780 Push 5. THERE IS DELIBERATELY NO lapsePassIfExpired().
//
// The spec called for one, mirroring lapseTrialIfExpired -- a lazy write that clears the two
// columns once a pass has run out. It is NOT built, and the reason is not caution:
//
// CLEARING pass_expires_at WOULD UNDO v3.0.919. The account-lifecycle sweep starts a lapsed
// holder's idle clock at MAX(lone_since, last_active_at, last_purchase_at, pass_expires_at),
// precisely so somebody who bought twelve months, made their book in month one and went quiet
// is not already past the idle threshold the day their pass ends. Blank that column on lapse
// and the term becomes zero and the fix evaporates -- for exactly the people it was written
// for, and silently.
//
// Nothing needs the write anyway. passIsLive() is a date comparison, so an expired pass
// already reads as no pass everywhere, and the admin display is better off showing WHEN it
// ended than showing nothing. The date is the record; leave it alone.
function ownTier(row, now) {
  var base = (row && row.tier) || 'copper';
  if (!passIsLive(row, now)) return base;
  // A pass_tier that is not a real tier is refused rather than trusted. BE HONEST ABOUT WHAT
  // THIS DOES: today it changes no answer, because tierRank() returns `t.rank || 1` and so an
  // unknown name ranks 1, which never beats a real tier -- maxTier already discards it. It is
  // here for the day somebody tidies that `|| 1` away, at which point an unknown pass_tier
  // would start winning against the Free Trial. The guard asserts this line at the source
  // rather than by behaviour, because there is no behaviour to assert yet.
  if (!Object.prototype.hasOwnProperty.call(TIERS, row.pass_tier)) return base;
  return maxTier(base, row.pass_tier);
}

// A "paid" tier is any tier above the free floor -- i.e. a real subscription
// (Silver and up, rank >= 2). Trial (rank 0) and Copper (rank 1) are free.
function isPaidTier(tierName) {
  return tierRank(tierName) >= 2;
}

// TF-03: who may purchase token packs.
//   * own tier is paid (Silver/Gold/Platinum) -> yes (they hold a subscription)
//   * Copper -> only if a member of >=1 campaign whose SM holds a PAID tier
//     (they buy tokens to spend in that paid campaign)
//   * Free Trial, or a lone Copper with no paid SM -> no (must subscribe first)
// Fails CLOSED on error: the /checkout route calls this authoritatively and the
// only failing path is the initial tier read, which means the DB is down and
// the whole request would fail anyway -- so a paying user is never wrongly
// blocked in practice, while a Trial user can never slip through.
async function canPurchaseTokens(userId) {
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    const me = await db.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE id = ?').get(userId);
    const myTier = ownTier(me);   // v3.0.918 -- a live pass buys tokens like any paid plan
    if (isPaidTier(myTier)) return true;
    // v3.6.54 -- TD-1155 (Ian, 2026-11-16: "Block token purchases"). A Copper buys only while a member of
    // a campaign whose Story Master has a paid plan or live pass; a lone Copper is frozen and may not.
    // This reverses the account-lifecycle decision that let any Copper buy. The Free Trial still may not.
    if (myTier !== 'copper') return false;
    return !(await isLoneCopper(userId));
  } catch (e) {
    return false;
  }
}

// Lone copper: a copper account with NO paid Story Master coverage -- not a member
// of any campaign whose SM holds a paid tier. Drives the lifecycle idle clock and
// the upgrade nudge. Trial and paid accounts are never 'lone copper'. Fails safe
// to false (no nudge / no clock) on error.
async function isLoneCopper(userId) {
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    const me = await db.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE id = ?').get(userId);
    // v3.0.918 -- NO LIVE PASS HOLDER IS A COPPER. They are Platinum, so the account-lifecycle
    // clock must not run on them at all. It stops here rather than in each caller.
    const myTier = ownTier(me);
    if (myTier !== 'copper') return false;
    const paidTiers = Object.keys(TIERS).filter(function(t){ return isPaidTier(t); });
    if (!paidTiers.length) return true;
    const placeholders = paidTiers.map(function(){ return '?'; }).join(',');
    const row = await db.prepare(
      "SELECT 1 AS ok FROM campaign_members cm " +
      "JOIN campaign_members dm ON dm.campaign_id = cm.campaign_id AND dm.role = 'dm' " +
      "JOIN users u ON u.id = dm.user_id " +
      // v3.0.918 -- a Story Master covers their members on a live PASS as well as on a
      // subscription. In SQL rather than in JS because this walks every campaign a member is in.
      "WHERE cm.user_id = ? AND (u.tier IN (" + placeholders + ") OR " + sqlLivePass('u') + ") LIMIT 1"
    ).get([userId].concat(paidTiers));
    return !row;
  } catch (e) {
    return false;
  }
}

// Resolve a user's effective tier NAME within a campaign:
//   max(user's own account tier, the campaign SM's tier).
// Pass campaignId null/undefined to get the user's own tier. Pair the
// result with getTier() for the feature set. NOTE: account-level limits
// (e.g. max_campaigns) must still use the user's OWN tier -- joining a
// higher-tier SM does not grant account-level allowances.
async function getEffectiveTier(userId, campaignId) {
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    // v3.0.918 -- EVERY row that decides a tier now carries the pass columns. Selecting `tier`
    // alone is precisely how a pass holder silently becomes a Copper, because ownTier() has
    // nothing to read and falls back to the base.
    const me = await db.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE id = ?').get(userId);
    const myTier = ownTier(me);
    if (!campaignId) return myTier;
    // AND THE STORY MASTER TOO. A pass-holding SM lifts their members exactly as a subscribing
    // one does: the member bought nothing and cannot tell the difference.
    const sm = await db.prepare(
      "SELECT u.tier AS tier, u.pass_tier AS pass_tier, u.pass_expires_at AS pass_expires_at " +
      "FROM campaign_members cm JOIN users u ON u.id = cm.user_id " +
      "WHERE cm.campaign_id = ? AND cm.role = 'dm' LIMIT 1"
    ).get(campaignId);
    // the (sm && sm.tier) shape is kept so a Story Master row with no tier still falls back to
    // my own, exactly as before -- only the pass is new.
    const smTier = (sm && (sm.tier || sm.pass_tier)) ? ownTier(sm) : myTier;
    return maxTier(myTier, smTier);
  } catch (e) {
    return 'copper';
  }
}

// isTruePlatinum: the caller's OWN tier, ignoring anything inherited from a campaign.
//
// v3.0.634 -- Ian: "let's make it so Only Platinum users (True Platinum) can use the title builder."
// TRUE matters here. getEffectiveTier(uid, campaignId) deliberately returns the HIGHER of your tier
// and the Story Master's, so a Gold player in a Platinum SM's campaign gets Platinum art. That is
// right for what a book looks like and wrong for who owns a tool: passing null asks only about you.
//
// ONE DEFINITION. The Custom Art Style Builder makes the same test inline in routes/artStyles.js,
// and the Title Builder needed it in six more places across two routers. Seven hand-written copies
// of an entitlement check is how one of them ends up disagreeing, and the one that disagrees is the
// one that lets a paid feature through for free.
// v3.8.10 -- THE TIER SHUFFLE. These tools (custom art styles, the Title Builder, the Image Builder) moved from
// Platinum to GOLD AND ABOVE, by rank, so the coming Platinum keeps them. The name is kept for its twelve callers;
// isGoldPlus is the test by tier name. Free Trial is rank 0, so it stays out, as before.
function isGoldPlus(tierName) { return tierRank(tierName) >= 3; }
async function isTruePlatinum(userId) {
  try { return isGoldPlus(await getEffectiveTier(userId, null)); }
  catch (e) { return false; }   // never fail OPEN on an entitlement question
}
// v3.8.10 -- a tier that is shown but cannot be bought yet (Platinum until video launches).
function isComingSoon(tierName) { return !!(TIERS[tierName] && getTier(tierName).coming_soon); }

// Convenience: the effective tier's feature set (a TIERS entry).
async function getEffectiveTierFeatures(userId, campaignId) {
  return getTier(await getEffectiveTier(userId, campaignId));
}

// ============================================================
// STYLE TIER GATING. Each art/narrative style has a minimum tier RANK.
// A member may select/generate a style only if their EFFECTIVE tier rank
// (getEffectiveTier -> tierRank) is >= the style's min rank. Base styles
// sit at rank 1 (Copper/floor) so even a Copper member -- e.g. someone who
// inherited a campaign and runs it as SM at the floor tier -- always has a
// working art and narrative style. Ranks: 1 Copper, 2 Silver, 3 Gold,
// 4 Platinum. The Free Trial tier carries access_rank 4 (see accessRank above),
// so trial users see every art/narrative/layout option unlocked despite sitting
// at hierarchy rank 0. Edited here today; moves to a tier_config table
// (DB, admin-editable) when the Admin Dashboard lands -- callers read
// through the helpers below, never these maps directly.
// ============================================================
// v3.8.10 -- THE TIER SHUFFLE moved every style down one tier: 3 (old Gold) is now 2 (Silver), 4 (old Platinum)
// is now 3 (Gold). The old Silver styles stay at 2. The tier names in the trailing comments are the OLD ones.
const ART_STYLE_MIN_RANK = {
  'High fantasy illustration': 1,   // base / floor
  'Everyday life illustration': 2,  // Silver -- v3.0.836, TD-681. The non-fantasy counterpart
                                    // to the floor style. Silver because that is the lowest
                                    // SOLO tier: a Copper is always inside someone else's
                                    // campaign and inherits the higher effective tier, so
                                    // nobody who can OWN a Skill Story campaign is shut out.
  'Dark gritty comic book': 2,      // Silver   (was Gold)
  'Classic pen and ink': 2,         // Silver   (was Gold)
  'Charcoal drawing': 2,            // Gold  [v3.8.10: was 3]
  'Watercolor painterly': 2,        // Gold     (was Platinum)  [v3.8.10: was 3]
  'Anime manga style': 2,           // Silver   (was Platinum)
  'Fantasy oil painting': 2,        // Gold     (was Platinum)  [v3.8.10: was 3]
  'Comic book cel-shaded': 2,       // Gold     (was Platinum)  [v3.8.10: was 3]
  'Fantasy pastel': 2,              // Gold     (was Platinum)  [v3.8.10: was 3]
  // v3.0.825 -- TD-659. DARK FANTASY DROPS TO GOLD. Ian: "Let's drop it to Gold.
  // Custom art styles are platinum." It was the ONLY style at rank 4, which made
  // Platinum's art advantage one preset -- and it is the style every improvement
  // of 2026-09-01/02 was scoped to (the drama and atmosphere clauses, TD-651 and
  // TD-655), so at rank 4 that whole body of work reached Platinum and trials and
  // nobody else. CUSTOM ART STYLES ARE UNAFFECTED and remain the Platinum art
  // feature: they are gated somewhere else entirely, by a hard 'the OWNING party
  // must currently be true Platinum' check in resolveGenStyle (routes/images.js),
  // not by this map -- a 'custom:N' id is not a key here and never was.
  'Dark Fantasy': 2                 // Gold -- v3.0.825, TD-659 (was Platinum, v3.0.815, TD-642)  [v3.8.10: was 3]
};

const NARRATIVE_STYLE_MIN_RANK = {
  classic: 1,      // base / floor
  calm: 2,         // Silver -- v3.0.836, TD-681. Same reasoning as Everyday life above.
  epic: 2,         // Gold  [v3.8.10: was 3]
  journal: 2,      // Gold  [v3.8.10: was 3]
  cinematic: 2,    // Gold  [v3.8.10: was 3]
  dialogue: 2,     // Silver (Comic Dialogue; was Gold)
  lorekeeper: 3,   // Platinum  [v3.8.10: was 4]
  noir: 3,         // Platinum  [v3.8.10: was 4]
  grim: 3,         // Platinum  [v3.8.10: was 4]
  storybook: 3,    // Platinum  [v3.8.10: was 4]
  anime: 2,        // Silver (High-Drama Anime; was Platinum)
  outline: 1,      // every plan -- v3.1.27, TD-920 (Outline / I'll write it). Ian: "Every Plan".
  written: 1,      // every plan -- v3.1.49, TD-941 (Already Written). Ian: "Every Plan".
  howto: 2,        // Gold -- v3.2.80, TD-1015 (How To / Self Help / Instructional). Ian: "Gold".  [v3.8.10: was 3]
  news: 2          // Silver -- v3.2.80, TD-1015 (News Report). Ian: "Silver".
};

// Unknown ids default to the floor (rank 1) so a never-mapped style never
// hard-locks everyone out; the server also falls back to a base style.
function artStyleMinRank(id) { return ART_STYLE_MIN_RANK[id] || 1; }
function narrativeStyleMinRank(id) { return NARRATIVE_STYLE_MIN_RANK[id] || 1; }
function artStyleAllowed(effectiveRank, id) { return (effectiveRank || 1) >= artStyleMinRank(id); }
function narrativeStyleAllowed(effectiveRank, id) { return (effectiveRank || 1) >= narrativeStyleMinRank(id); }

// ============================================================================
// v3.2.45 -- TD-1007. HOW FULL IS THIS CAMPAIGN?
//
// Ian, 2026-10-23: "I'm worried that a company that makes stories may have one paying SM and then like 50 non
// paying copper members." Storage is the cost that grows: every member's version keeps its own pictures.
//
// THE RULES (Ian): only members who are NOT on a paid plan of their own count -- ownTier, so a live pass is a paid
// plan; the Free Trial and Copper are not. Pending invites count too (unused, not revoked, not expired), unless the
// address belongs to an account that is already on a paid plan. The cap is the STORY MASTER's plan's
// max_free_members (ownTier, so a pass-holding Story Master gets their pass's number); null = unlimited. Nobody is
// ever removed: a campaign over its cap keeps everyone, it just cannot add more.
//
// opts.excludeEmail -- an address about to be re-invited (its old invite is about to be revoked, so it is not
// counted twice). opts.excludeInviteId -- the invite being accepted or reactivated, counted by the caller.
// ============================================================================
async function memberCapState(db, campaignId, opts) {
  opts = opts || {};
  const now = Date.now();
  const sm = await db.prepare(
    "SELECT u.id, u.tier, u.pass_tier, u.pass_expires_at FROM campaign_members cm JOIN users u ON u.id = cm.user_id " +
    "WHERE cm.campaign_id = ? AND cm.role = 'dm'"
  ).get(campaignId);
  const smTier = sm ? ownTier(sm, now) : 'copper';
  const t = getTier(smTier);
  const raw = t.max_free_members;
  const cap = (raw === null || raw === undefined || raw === '' || !isFinite(Number(raw)) || Number(raw) < 0) ? null : Number(raw);
  const members = await db.prepare(
    "SELECT u.id, u.tier, u.pass_tier, u.pass_expires_at FROM campaign_members cm JOIN users u ON u.id = cm.user_id " +
    "WHERE cm.campaign_id = ? AND cm.role <> 'dm'"
  ).all(campaignId);
  const freeMembers = members.filter(function (m) { return !isPaidTier(ownTier(m, now)); }).length;
  const paidMembers = members.length - freeMembers;
  const invites = await db.prepare(
    "SELECT i.id, i.email_hint, i.expires_at, u.tier, u.pass_tier, u.pass_expires_at FROM campaign_invites i " +
    "LEFT JOIN users u ON LOWER(u.email) = LOWER(i.email_hint) " +
    "WHERE i.campaign_id = ? AND i.used_at IS NULL"
  ).all(campaignId);
  const exEmail = opts.excludeEmail ? String(opts.excludeEmail).trim().toLowerCase() : null;
  const seen = {};
  let pendingFree = 0;
  invites.forEach(function (i) {
    if (seen[i.id]) return; seen[i.id] = true;
    if (opts.excludeInviteId != null && Number(i.id) === Number(opts.excludeInviteId)) return;
    if (exEmail && String(i.email_hint || '').trim().toLowerCase() === exEmail) return;
    const exp = (i.expires_at instanceof Date) ? i.expires_at.getTime() : Date.parse(String(i.expires_at));
    if (!isFinite(exp) || exp < now) return;            // expired invites hold no place (Reactivate checks again)
    if (i.tier && isPaidTier(ownTier(i, now))) return;  // an account already on a paid plan never counts
    pendingFree++;
  });
  const used = freeMembers + pendingFree;
  // Would a higher paid plan allow more? (for the message only)
  let higher = false;
  Object.keys(TIERS).forEach(function (k) {
    if (!isPaidTier(k) || tierRank(k) <= tierRank(smTier)) return;
    const c = getTier(k).max_free_members;
    if (c === null || c === undefined || (cap !== null && Number(c) > cap)) higher = true;
  });
  return { cap: cap, used: used, freeMembers: freeMembers, paidMembers: paidMembers, pendingFree: pendingFree,
           full: cap !== null && used >= cap, smTier: smTier, tierName: t.name || smTier, higherPlanAllowsMore: higher };
}

// Is this person on a paid plan of their own? (a members-cap question: paid people never count)
function rowIsPaid(row) { return !!row && isPaidTier(ownTier(row)); }

// The words a Story Master sees when the campaign is full.
function memberCapMessage(st) {
  return 'This campaign is full: your ' + st.tierName + ' plan allows ' + st.cap + ' member' + (st.cap === 1 ? '' : 's') +
    ' who are not on a paid plan of their own, and invites waiting count too. Members with their own paid plan never count. ' +
    'Revoke an invite you no longer need' + (st.higherPlanAllowsMore ? ', or move to a higher plan for more' : '') + '.';
}

// ============================================================
// v3.6.54 -- TD-1155. FROZEN ACCOUNTS. Ian, 2026-11-16: "even if there is gas in the tank (tokens),
// we've taken their keys. They should only be able to download and access what is already there."
//
// Frozen IN A CAMPAIGN: neither the user nor the campaign's Story Master has keys. The user has keys
// with a paid plan, a live pass or a live Free Trial (ownTier; an expired trial is already Copper by
// lapseTrialIfExpired). The Story Master has keys with a paid plan or a live pass -- the same test
// isLoneCopper and getEffectiveTier use, so a trial Story Master does not cover Copper members.
// Ian: "The Frozen rules should apply on any campaign that doesn't have someone as an Active Story
// master" -- so Erin can spend in a paid Story Master's campaign and is frozen in her own lapsed one.
// Without a campaign, frozen means a lone Copper (no paid Story Master anywhere).
//
// Frozen means no spending (every route in FROZEN_SPEND_ROUTES is refused before any work is done,
// and spendTokens refuses as a backstop) and no buying (canPurchaseTokens). Viewing, downloading and
// printing what is already there stay open. Publishing was already refused (isPaidTier of the
// effective tier, routes/pdf.js publish-story). Tokens already held are never taken away.
// ============================================================
const FROZEN_ACCOUNT_MSG = "Your account is currently frozen and you won't be allowed to make new content without an active pass or subscription. Please upgrade to continue.";
const FROZEN_CAMPAIGN_MSG = 'This campaign has no active Story Master, so nothing new can be made in it. You can still view, download and print what is already here.';
// v3.8.93 (Ian, 2026-12-06): "frozen" is only for people whose access RAN OUT: once a subscriber, once a pass holder,
// a Free Trial that ended (Ian: yes, frozen), or a contributor in a story whose Story Master's plan ran out. A brand-new
// Copper member gets FREE_COPPER_MSG instead. Spending is refused the same either way; only the words differ.
const FREE_COPPER_MSG = "You're on the free Copper plan. To start your own campaign, choose a plan.";
async function hadKeysOnce(userId) {
  const { getDb } = require('../database/db');
  try {
    const db = await getDb();
    const u = await db.prepare('SELECT pass_tier, pass_expires_at, trial_started_at, subscription_status, stripe_subscription_id FROM users WHERE id = ?').get(userId);
    if (!u) return true;
    // v3.8.98 (testers, 2026-12-06: a never-paid Copper account an hour old was told it was frozen). subscription_status is
    // 'trialing' by default on every account, so it says nothing; and a trial counts only once its full length has RUN OUT
    // (a trial cut short by a downgrade or the testing panel is not one that ended).
    var _tMs = 30 * 864e5; try { _tMs = ((getTier('trial') || {}).trial_days || 30) * 864e5; } catch (e) {}
    var _trialRanOut = !!u.trial_started_at && (Date.now() - new Date(u.trial_started_at).getTime()) >= _tMs;
    if (u.pass_tier || u.pass_expires_at || u.stripe_subscription_id || _trialRanOut) return true;
    // A contributor in someone else's story was only ever let in by a paid Story Master (inviting is a paid feature).
    const m = await db.prepare("SELECT 1 AS ok FROM campaign_members WHERE user_id = ? AND role <> 'dm' LIMIT 1").get(userId);
    return !!m;
  } catch (e) { return true; }   // not knowing keeps the old words
}
function hasOwnKeys(t) { return isPaidTier(t) || t === 'trial'; }

async function frozenIn(userId, campaignId, me) {
  const { getDb } = require('../database/db');
  const db = await getDb();
  if (!me) me = await db.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE id = ?').get(userId);
  if (!me) return true;
  if (hasOwnKeys(ownTier(me))) return false;
  if (!campaignId) return await isLoneCopper(userId);
  const sm = await db.prepare(
    "SELECT u.tier AS tier, u.pass_tier AS pass_tier, u.pass_expires_at AS pass_expires_at " +
    "FROM campaign_members cm JOIN users u ON u.id = cm.user_id " +
    "WHERE cm.campaign_id = ? AND cm.role = 'dm' LIMIT 1"
  ).get(campaignId);
  return !(sm && isPaidTier(ownTier(sm)));
}

// Every route that spends tokens, refused for a frozen user BEFORE any work is done.
// [method, path (no query), where the campaign comes from, 'compose' = only when ?compose=1].
// 'url' = the first number captured; 'body' = campaign_id or campaignId in the body;
// 'moment' = the body's moment_id; 'builder' = the Image Builder picture in the url; 'none' = no campaign.
// A NEW ROUTE THAT SPENDS GOES HERE. spendTokens refuses a frozen user too, as a backstop, and logs it.
const FROZEN_SPEND_ROUTES = [
  ['POST', /^\/api\/extract\/ocr-pages\/(\d+)$/, 'url'],
  ['POST', /^\/api\/extract\/(\d+)\/\d+$/, 'url'],
  ['POST', /^\/api\/narrative\/generate\/(\d+)\/\d+$/, 'url'],
  ['POST', /^\/api\/narrative\/writing\/[^/]+\/(\d+)\/\d+$/, 'url'],
  ['POST', /^\/api\/campaigns\/(\d+)\/sessions\/\d+\/moments\/insert$/, 'url'],
  ['POST', /^\/api\/campaigns\/(\d+)\/characters\/(?:parse-sheet|\d+\/(?:rebuild-prompt|regenerate-reference|retouch-reference))$/, 'url'],
  ['POST', /^\/api\/campaigns\/(\d+)\/sessions\/\d+\/characters\/\d+\/(?:regenerate|retouch|restyle)-reference$/, 'url'],
  ['POST', /^\/api\/campaigns\/(\d+)\/assets\/(?:generate|suggestions\/\d+\/accept|\d+\/(?:retouch|regenerate))$/, 'url'],
  ['POST', /^\/api\/images\/(?:generate-moment|retouch-moment)$/, 'moment'],
  ['POST', /^\/api\/images\/(?:generate-all|title-build|title-retouch)$/, 'body'],
  ['POST', /^\/api\/images\/custom-style-preview$/, 'none'],
  ['POST', /^\/api\/images\/builder\/campaigns\/(\d+)\/generate$/, 'url'],
  ['POST', /^\/api\/images\/builder\/images\/(\d+)\/(?:regen|retouch)$/, 'builder'],
  ['POST', /^\/api\/art-styles\/custom\/analyze$/, 'none'],
  ['GET', /^\/api\/pdf\/layout-review\/(\d+)$/, 'url'],
  ['GET', /^\/api\/pdf\/pack-render\/(\d+)$/, 'url', 'compose'],
  ['POST', /^\/api\/audio\/start$/, 'body']
];
function frozenRouteOf(method, p, query) {
  for (let i = 0; i < FROZEN_SPEND_ROUTES.length; i++) {
    const r = FROZEN_SPEND_ROUTES[i];
    if (r[0] !== method) continue;
    const m = p.match(r[1]);
    if (!m) continue;
    if (r[3] === 'compose' && !(query && (query.compose === '1' || query.compose === 'true'))) return null;
    return { from: r[2], m: m };
  }
  return null;
}
async function frozenCampaignOf(req, hit) {
  const b = req.body || {};
  const num = function (v) { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };
  if (hit.from === 'url') return num(hit.m[1]);
  if (hit.from === 'body') return num(b.campaign_id) || num(b.campaignId);
  if (hit.from === 'none') return null;
  const { getDb } = require('../database/db');
  const db = await getDb();
  if (hit.from === 'moment') {
    const id = num(b.moment_id); if (!id) return null;
    const r = await db.prepare('SELECT s.campaign_id AS campaign_id FROM moments m JOIN sessions s ON s.id = m.session_id WHERE m.id = ?').get(id);
    return r ? num(r.campaign_id) : null;
  }
  if (hit.from === 'builder') {
    const r = await db.prepare('SELECT campaign_id FROM builder_images WHERE id = ?').get(num(hit.m[1]));
    return r ? num(r.campaign_id) : null;
  }
  return null;
}
// Mounted in server.js straight after attachTier, which loads req.user. Anyone with keys of their own
// passes at once with no further reads; only a Copper on a spending route is looked at. A failed
// lookup refuses (it is a spending route, and only a Copper reaches it), and says so.
async function frozenGate(req, res, next) {
  if (!req.session || !req.session.userId || !req.user) return next();
  if (hasOwnKeys(ownTier(req.user))) return next();
  const hit = frozenRouteOf(req.method, String(req.originalUrl || '').split('?')[0], req.query);
  if (!hit) return next();
  try {
    const campaignId = await frozenCampaignOf(req, hit);
    if (!(await frozenIn(req.session.userId, campaignId, req.user))) return next();
    const lone = await isLoneCopper(req.session.userId);
    return res.status(403).json({ error: 'FROZEN', message: lone ? ((await hadKeysOnce(req.session.userId)) ? FROZEN_ACCOUNT_MSG : FREE_COPPER_MSG) : FROZEN_CAMPAIGN_MSG });   // v3.8.93
  } catch (e) {
    console.error('[frozen] check failed: ' + (e && e.message));
    return res.status(503).json({ error: 'FROZEN_CHECK', message: 'We could not check your plan just now. Nothing was charged. Please try again.' });
  }
}

module.exports = { memberCapState, memberCapMessage, rowIsPaid, TIERS, getTier, canCreate, isTruePlatinum, isGoldPlus, isComingSoon, ownTier, passIsLive, sqlLivePass, isOnFreeTrial, loadTierConfig, getTierOverrides, saveTierConfig, EDITABLE_TIER_FIELDS, getMomentRange, isTrialExpired, lapseTrialIfExpired, checkCampaignLimit, checkSessionLimit, checkCharacterLimit, attachTier, tierRank, accessRank, maxTier, getEffectiveTier, getEffectiveTierFeatures, isPaidTier, canPurchaseTokens, isLoneCopper, hadKeysOnce, FREE_COPPER_MSG, frozenIn, frozenGate, frozenRouteOf, FROZEN_SPEND_ROUTES, FROZEN_ACCOUNT_MSG, FROZEN_CAMPAIGN_MSG, ART_STYLE_MIN_RANK, NARRATIVE_STYLE_MIN_RANK, artStyleMinRank, narrativeStyleMinRank, artStyleAllowed, narrativeStyleAllowed };
