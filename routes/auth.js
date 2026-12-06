const express = require('express');
const { getPass } = require('../services/billing/passes');   // v3.0.924 -- TD-780 Push 7
const router = express.Router();
const bcrypt = require('bcryptjs');
const { getDb, getAppSettingInt } = require('../database/db');
const { getTier, isTrialExpired, lapseTrialIfExpired, isPaidTier, isLoneCopper, TIERS, ownTier, passIsLive, isOnFreeTrial, memberCapState } = require('../middleware/tiers');   // v3.2.45 memberCapState (TD-1007)
const stripeProvider = require('../services/billing/stripeProvider');
const { requireAdmin, requireAdminOrTester, isTesterEmail, noteTester } = require('../middleware/auth');   // TF-02: gate testing endpoints to admins; v3.0.672 TD-475 adds the tester list
const { ensureMonthlyGrant, grantSignupBonus, grantTierSignupBonus } = require('./tokens');
const { sendJoinNotificationEmail, sendPlayerJoinedWelcomeEmail, sendWelcomeEmail } = require('./email');

// Current Terms of Service / EULA version. Bump when the terms change so we
// can require re-acceptance later. Stored per user at sign-up.
const TOS_VERSION = '1.3';   // v3.2.96 -- TD-1030: matches the pages (1.2 had not been carried here)

// Whole years between a YYYY-MM-DD date string and today. Returns null if
// the input is not a valid date.
function ageFromDob(dob) {
  if (!dob) return null;
  var d = new Date(dob);
  if (isNaN(d.getTime())) return null;
  var now = new Date();
  var age = now.getFullYear() - d.getFullYear();
  var m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age;
}

// Welcome grant for new accounts. We grant the NEW user's tier allotment
// (monthly_utlt + monthly_cot from the tier config -- the Free Trial tier for
// fresh signups) via ensureMonthlyGrant, so the admin Dashboard tier settings
// are the single source of truth and a new account starts identical to a
// 'reset to fresh'. (Previously a hardcoded flat 100 cot, which ignored the
// trial tier config and bypassed the use-it-or-lose-it bucket + session reserve.)

// Pen name: trims, treats blank as null, enforces case-insensitive uniqueness
// across users (DB has a matching unique index). Returns { ok:true, value }
// (value is undefined when the field was not sent, null when cleared) or
// { ok:false, error }.
async function resolvePenName(db, raw, excludeUserId) {
  if (raw === undefined) return { ok: true, value: undefined };
  var pen = (raw == null ? "" : String(raw)).trim();
  if (!pen) return { ok: true, value: null };
  if (pen.length > 40) return { ok: false, error: "Pen name must be 40 characters or fewer" };
  var clash = await db.prepare("SELECT id FROM users WHERE lower(pen_name) = lower(?) AND id <> ?").get(pen, excludeUserId || 0);
  if (clash) return { ok: false, error: "That pen name is already taken" };
  return { ok: true, value: pen };
}

// ============================================================
// v3.0.924 -- TD-780 Push 7. WHAT MAY BE STASHED IN users.pending_plan, DECIDED ONCE.
//
// Returns the canonical value to store, or null to store nothing. A tier keeps its bare name so
// no existing row changes meaning; a pass is stored as "pass:<id>".
//
// THE PASS BRANCH DELIBERATELY HAS NO LIST OF IDS. getPass() is the catalog the checkout charges
// from and it returns null for anything it does not know, so an id can be added to
// services/billing/passes.js and work here with no edit. A second list is how a landing page ends
// up offering a pass that signup silently drops.
// ============================================================
function pendingPlanValue(raw) {
  const v = (typeof raw === 'string') ? raw.trim().toLowerCase() : '';
  if (!v) return null;
  if (v === 'silver' || v === 'gold') return v;   // v3.8.10: Platinum is coming soon, so it is not stashed for sign-up
  if (v.indexOf('pass:') === 0) {
    const id = v.slice(5);
    try { return getPass(id) ? ('pass:' + id) : null; } catch (e) { return null; }
  }
  return null;
}

// v3.3.98 -- TD-1083. WHAT IS WRONG WITH A PROMO CODE AT SIGN-UP, or null. The v3.3.56 / v3.3.61 checks, moved here
// unchanged from /register so /promo-check can say the same thing the moment the box is left. A code we do not
// know is never a problem (ad-link attribution).
async function promoSignupProblem(db, _pcCheck, plan) {
      try {
        const _row = await db.prepare('SELECT active, expires_at, max_redemptions, redeemed_count, action_type, products FROM promo_codes WHERE code = ?').get(_pcCheck);
        let _why = null;
        if (_row) {
          if (!_row.active) _why = 'is no longer active';
          else if (_row.expires_at && new Date(_row.expires_at) < new Date()) _why = 'has expired';
          else if (_row.action_type === 'make_tester' && _row.max_redemptions && Number(_row.redeemed_count) >= Number(_row.max_redemptions)) _why = 'has been used up';
        }
        if (_why) return 'The promo code ' + _pcCheck + ' ' + _why + '. Remove it, or enter a different code, to continue.';
        // v3.3.61 -- TD-1073. THE CODE IS FOR A DIFFERENT PLAN THAN THE ONE CHOSEN (Ian: "If I try to use a gold [code]
        // on a silver sign up I should get a Warning message"; "Warn and stop"). Only when a plan was chosen on the
        // way in (a pass or a tier button) and the code names the products it covers; a plain sign-up, a tester code
        // and a code with no product list are not checked, since what they will buy is not known yet.
        const _planNow = pendingPlanValue(plan);
        let _prods = _row ? _row.products : null;
        if (typeof _prods === 'string') { try { _prods = JSON.parse(_prods); } catch (e) { _prods = null; } }
        if (_row && _planNow && _row.action_type !== 'make_tester' && Array.isArray(_prods) && _prods.length) {
          const _key = (_planNow.indexOf('pass:') === 0) ? 'pass' : ('sub:' + _planNow);
          if (_prods.indexOf(_key) < 0) {
            const _name = function (k) {
              if (k === 'pass') return 'a Gold Pass';
              if (k === 'token_pack') return 'token packs';
              if (k === 'book') return 'printed books';
              if (k.indexOf('sub:') === 0) return 'the ' + k.charAt(4).toUpperCase() + k.slice(5) + ' plan';
              return k;
            };
            const _for = _prods.map(_name);
            const _forText = _for.length > 1 ? (_for.slice(0, -1).join(', ') + ' or ' + _for[_for.length - 1]) : _for[0];
            const _chosen = _name(_key);
            return 'The promo code ' + _pcCheck + ' is for ' + _forText + ', and you are signing up for ' + _chosen +
              '. Remove the code to continue with ' + _chosen + ', or go back and choose the plan the code is for.';
          }
        }
      } catch (e) { console.error('promo pre-check failed (non-fatal):', e.message); }
      return null;
}

// v3.3.98 -- TD-1083. The sign-up form asks this when the promo box is left (tester note 2026-10-31: someone with a
// dead code filled in the whole form before being told). The same answer /register gives; an error here never
// blocks anything, since /register checks again.
router.post('/promo-check', async function(req, res) {
  try {
    const code = (req.body && req.body.code) ? String(req.body.code).trim().toUpperCase().slice(0, 40) : '';
    if (!code) return res.json({ ok: true });
    const db = await getDb();
    const why = await promoSignupProblem(db, code, req.body.plan);
    res.json(why ? { error: why, field: 'promo' } : { ok: true });
  } catch (e) { res.json({ ok: true }); }
});

router.post('/register', async function(req, res) {
  try {
    const { name, email, password, invite_token, pen_name, dob, accept_terms, accept_upload, promo_code, plan } = req.body;
    if (!name || !email || !password) return res.json({ error: 'All fields required' });
    if (password.length < 8) return res.json({ error: 'Password must be at least 8 characters' });

    // Age + consent gate. DOB is required (age verification). v3.2.30 -- the minimum is 18, not 13:
    // fal's terms (and Google's, for the models it runs) require every end user to be 18 or older
    // (claude/IMAGE_PROVIDER_VERIFICATION_FINDINGS.md, TD-1001). Existing accounts are left as they are
    // (Ian, 2026-10-21). Both attestations must be checked to create an account.
    const userAge = ageFromDob(dob);
    if (userAge === null) return res.json({ error: 'Please enter a valid date of birth.' });
    if (userAge < 18) return res.json({ error: 'You must be at least 18 years old to create an account.' });
    if (!accept_terms) return res.json({ error: 'You must read and accept the Terms of Service to create an account.' });
    if (!accept_upload) return res.json({ error: 'You must accept the content/copyright agreement to create an account.' });

    const db = await getDb();
    // v3.2.04 -- TD-939. Emails without case: Ian@x.com and ian@x.com are one address.
    const existing = await db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email.toLowerCase().trim());
    if (existing) return res.json({ error: 'An account with this email already exists' });

    // v3.3.56 -- TD-1069. A PROMO CODE WE KNOW BUT THAT CANNOT BE USED IS SAID SO, BEFORE THE ACCOUNT IS MADE (tester
    // finding 2026-10-31: a used-up or expired code was silently ignored and the person was sent on to a full-price
    // checkout believing it had been applied). Switched off, past its expiry, or -- for a Make a Tester code, whose
    // uses we count ourselves -- out of uses: the sign-up stops and names the code. A code we do not know at all is
    // still taken as before (ad-link attribution).
    // v3.3.98 -- TD-1083: the checks themselves are in promoSignupProblem(), shared with /promo-check.
    const _pcCheck = promo_code ? String(promo_code).trim().toUpperCase().slice(0, 40) : '';
    if (_pcCheck) {
      const _pcWhy = await promoSignupProblem(db, _pcCheck, plan);
      if (_pcWhy) return res.json({ error: _pcWhy, field: 'promo' });
    }

    const penRes = await resolvePenName(db, pen_name, 0);
    if (!penRes.ok) return res.json({ error: penRes.error });

    const hash = await bcrypt.hash(password, 10);
    const now = new Date().toISOString();
    // New accounts start on the FREE TRIAL tier (rank 0): generous, watermarked,
    // capped (1 campaign / 1 session / a few characters) with a session-token
    // reserve, and a 30-day window. They lapse to Copper at expiry (lazy, on next
    // activity -- see lapseTrialIfExpired). trial_started_at stamps the window.
    // Brand-new accounts that join via a valid invite should land on COPPER (the
    // free floor), NOT the 30-day Free Trial -- the trial is only for cold signups.
    // Decide this BEFORE the insert so the welcome token grant matches the tier.
    let preInvite = null;
    let willJoinViaInvite = false;
    if (invite_token && typeof invite_token === 'string') {
      try {
        preInvite = await db.prepare('SELECT * FROM campaign_invites WHERE token = ?').get(invite_token);
        const _ie = ((preInvite && preInvite.email_hint) || '').trim().toLowerCase();
        const _re = (email || '').trim().toLowerCase();
        willJoinViaInvite = !!(preInvite && !preInvite.used_at && new Date(preInvite.expires_at) >= new Date() && (!_ie || _ie === _re));
        // v3.2.45 -- TD-1007. A brand-new account is never on a paid plan, so it must fit under the campaign's members
        // cap. If the campaign is full the account is made as an ordinary sign-up (the Free Trial), and the invite stays
        // unused so it still works from the invite page once there is room.
        if (willJoinViaInvite) {
          const _st = await memberCapState(db, preInvite.campaign_id, { excludeInviteId: preInvite.id });
          if (_st.cap !== null && _st.freeMembers >= _st.cap) willJoinViaInvite = false;
        }
      } catch (e) { preInvite = null; willJoinViaInvite = false; }
    }
    const regTier = willJoinViaInvite ? 'copper' : 'trial';
    const trialStart = willJoinViaInvite ? null : now;
    const result = await db.prepare(
      // v3.4.69 -- TD-1105: the account belongs to the brand it signed up through (services/brands.js forSignup: the
      // staging switch or variable, else the landing page the visitor came through, else Campaignia; always Campaignia on
      // production while no other brand is live).
      'INSERT INTO users (name, email, password, tier, created_at, last_active_at, trial_started_at, pen_name, date_of_birth, tos_accepted_version, tos_accepted_at, upload_terms_accepted, home_brand) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(name.trim(), email.toLowerCase().trim(), hash, regTier, now, now, trialStart, penRes.value || null, dob, TOS_VERSION, now, true, require('../services/brands').forSignup(req));

    const newUserId = result.lastInsertRowid;

    // Welcome grant — credit the new account so they can immediately use
    // the product. Wrapped in its own try/catch so a grant failure never
    // breaks registration itself (worst case: user is created with 0
    // tokens, admin can credit later via the testing widget).
    try {
      await ensureMonthlyGrant(newUserId);
      try { await grantTierSignupBonus(newUserId, regTier); } catch (e) {}
    } catch (grantErr) {
      console.error('Signup grant failed (non-fatal):', grantErr.message);
    }

    // Full-strict email verification: new accounts start UNVERIFIED and get NO session.
    // The person must click the emailed link -- which starts the trial clock and logs
    // them in -- before they can enter the app. Closes the ghost-trial cost/abuse hole.
    try {
      await db.prepare('UPDATE users SET email_verified = false WHERE id = ?').run(newUserId);
      await require('./email').sendVerificationEmail(newUserId, name.trim(), email.toLowerCase().trim());
    } catch (verErr) { console.error('Verification email failed:', verErr.message); }
    // v3.3.50 -- TD-1063. A "MAKE A TESTER" CODE (Ian: "I'd want it to make them a tester on platinum"). Any code of
    // that kind -- there may be several -- makes the new account a tester on Platinum, and skips the payment page a
    // Platinum link would otherwise send them to ("A sign up that has that code type... should skip the stripe step").
    // The use is CLAIMED in one statement that also checks the total-uses cap, so two sign-ups at once cannot both
    // take the last use. On, unexpired and under its cap, or it does nothing and the account is an ordinary sign-up.
    let _madeTester = false;
    try {
      const _tc = promo_code ? String(promo_code).trim().toUpperCase().slice(0, 40) : '';
      if (_tc) {
        const _tp = await db.prepare("SELECT id, active, expires_at FROM promo_codes WHERE code = ? AND action_type = 'make_tester'").get(_tc);
        if (_tp && _tp.active && (!_tp.expires_at || new Date(_tp.expires_at) >= new Date())) {
          const _claim = await db.prepare(
            'UPDATE promo_codes SET redeemed_count = redeemed_count + 1 WHERE id = ? AND active = TRUE AND (max_redemptions IS NULL OR redeemed_count < max_redemptions) RETURNING id'
          ).get(_tp.id);
          if (_claim && _claim.id) {
            await db.prepare(
              "UPDATE users SET is_tester = TRUE, tester_source = ?, tester_since = ?, tier = 'gold', subscription_status = 'active', pending_plan = NULL WHERE id = ?"   /* v3.8.10: testers are Gold (was Platinum) */
            ).run('code:' + _tc, now, newUserId);
            _madeTester = true;
            noteTester(email.toLowerCase().trim(), true);
          }
        }
      }
    } catch (testerErr) { console.error('Tester code failed (non-fatal):', testerErr.message); }

    // Remember a paid-plan choice from the landing page so we can route them to
    // checkout AFTER they verify (they aren't logged in until then).
    try {
      const _plan = _madeTester ? null : pendingPlanValue(plan);   // v3.3.50 -- a tester code skips the payment page
      if (_plan) {
        await db.prepare('UPDATE users SET pending_plan = ? WHERE id = ?').run(_plan, newUserId);
        // READ IT BACK. This write has always been wrapped in a non-fatal catch, which is right --
        // a failed stash must not cost somebody their account. But it means a rejected value
        // (a CHECK constraint, a column too narrow) disappears without a trace, and the person
        // then signs up for a pass, verifies, lands in the app and is never taken to checkout.
        // Confirmed TEXT with no length cap on 2026-09-16; this is the guard against it changing.
        const _back = await db.prepare('SELECT pending_plan FROM users WHERE id = ?').get(newUserId);
        if (!_back || _back.pending_plan !== _plan) {
          console.error('pending_plan did not stick for user ' + newUserId +
                        ': wanted ' + _plan + ', column holds ' + JSON.stringify(_back && _back.pending_plan));
        }
      }
    } catch (planErr) { console.error('pending_plan store failed (non-fatal):', planErr.message); }

    // Promo attribution (signup context): record which code/ad brought this account
    // in. No token grant on signup -- grants are purchase-only. Records the code even
    // if it does not match a known promo_codes row so no attribution data is lost.
    // Non-fatal: a failure here never breaks registration.
    try {
      const _pc = promo_code ? String(promo_code).trim().toUpperCase().slice(0, 40) : '';
      if (_pc) {
        await db.prepare('UPDATE users SET signup_promo_code = ? WHERE id = ?').run(_pc, newUserId);
        const _promo = await db.prepare('SELECT id FROM promo_codes WHERE code = ?').get(_pc);
        await db.prepare(
          'INSERT INTO promo_redemptions (promo_code_id, code, user_id, context, applied) VALUES (?, ?, ?, ?, ?)'
        ).run(_promo ? _promo.id : null, _pc, newUserId, 'signup', _madeTester ? JSON.stringify({ tester: true, tier: 'gold' }) : null);   // v3.3.50
      }
    } catch (promoErr) { console.error('Signup promo capture failed (non-fatal):', promoErr.message); }

    // Phase 3: if registration came in via an invite link, auto-accept
    // the invite now. Same all-or-nothing semantics as the signup grant:
    // if the auto-accept fails, registration still succeeds — the user
    // can revisit the invite link manually and click Accept.
    let autoJoinedCampaignId = null;
    if (willJoinViaInvite && preInvite) {
      try {
        const invite = preInvite;
        {
          await db.prepare(
            'INSERT INTO campaign_members (campaign_id, user_id, role) VALUES (?, ?, ?) ' +
            'ON CONFLICT (campaign_id, user_id) DO NOTHING'
          ).run(invite.campaign_id, newUserId, invite.role);
          if (invite.character_id) {
            await db.prepare(
              'UPDATE characters SET owner_user_id = ?, is_claimed = true WHERE id = ?'
            ).run(newUserId, invite.character_id);
          }
          await db.prepare(
            'UPDATE campaign_invites SET used_at = ?, used_by = ? WHERE id = ?'
          ).run(new Date().toISOString(), newUserId, invite.id);
          autoJoinedCampaignId = invite.campaign_id;

          // Signup bonus: credit the Story Master for this unique new joiner.
          // Non-fatal; never breaks signup. Drives the email bonus line below.
          let grantedBonus = 0;
          try {
            grantedBonus = await grantSignupBonus(invite.created_by, newUserId, { campaignId: invite.campaign_id, source: 'invite_signup:' + invite.id });
          } catch (bonusErr) {
            console.error('Signup-bonus grant failed (non-fatal):', bonusErr.message);
          }

          // Phase 3 Deploy 3 — fire join-lifecycle emails (DM notification
          // + player welcome). Same pattern as routes/invites.js accept,
          // but here the player has JUST been created so we have their
          // info inline. Non-fatal — failures just log.
          try {
            const ctx = await db.prepare(
              'SELECT c.name AS campaign_name, dm.email AS dm_email, dm.name AS dm_name ' +
              'FROM campaigns c JOIN users dm ON dm.id = ? WHERE c.id = ?'
            ).get(invite.created_by, invite.campaign_id);
            let charInfo = null;
            if (invite.character_id) {
              charInfo = await db.prepare(
                'SELECT name, cls FROM characters WHERE id = ?'
              ).get(invite.character_id);
            }
            if (ctx) {
              const base = process.env.APP_URL || ('https://' + req.get('host'));
              const campaignUrl = base.replace(/\/$/, '') + '/app.html#campaign=' + invite.campaign_id;
              await sendJoinNotificationEmail({
                dm_email: ctx.dm_email,
                dm_name: ctx.dm_name || 'Story Master',
                player_name: name.trim(),
                player_email: email.toLowerCase().trim(),
                campaign_name: ctx.campaign_name,
                character_name: charInfo ? charInfo.name : null,
                character_class: charInfo ? charInfo.cls : null,
                campaign_url: campaignUrl,
                bonus_tokens: grantedBonus
              });
              await sendPlayerJoinedWelcomeEmail({
                player_email: email.toLowerCase().trim(),
                player_name: name.trim(),
                dm_name: ctx.dm_name || 'your DM',
                brand_email: ctx.dm_email,   // v3.8.87: the story owner's brand
                campaign_name: ctx.campaign_name,
                character_name: charInfo ? charInfo.name : null,
                character_class: charInfo ? charInfo.cls : null,
                campaign_url: campaignUrl
              });
            }
          } catch (emailErr) {
            console.error('Register-invite emails error:', emailErr.message);
          }
        }
      } catch (inviteErr) {
        console.error('Auto-accept invite on register failed (non-fatal):', inviteErr.message);
      }
    }

    // Welcome email moved to verification -- it now greets a real, confirmed account
    // (see the /verify route) instead of a possibly-fake signup.
    res.json({
      success: true,
      needs_verification: true,
      name: name.trim(),
      email: email.toLowerCase().trim()
    });
  } catch(e) {
    console.error('Register error:', e.message);
    res.json({ error: 'Registration failed. Please try again.' });
  }
});

// GET /api/auth/verify?token=... -- full-strict email verification. Marks the account
// verified, STARTS the trial clock now (not at signup), logs the person in, and sends
// them into the app. Invalid/expired tokens bounce to login with a notice. Invite-path
// accounts (trial_started_at was null) keep null -- verifying doesn't grant them a trial.
router.get('/verify', async function (req, res) {
  try {
    const token = String((req.query || {}).token || '');
    if (!token) return res.redirect('/login?verify=invalid');
    const db = await getDb();
    const user = await db.prepare('SELECT * FROM users WHERE verify_token = ? AND verify_token_expires > ?').get(token, new Date().toISOString());
    if (!user) return res.redirect('/login?verify=expired');
    const now = new Date().toISOString();
    const trialStart = user.trial_started_at ? now : user.trial_started_at;
    await db.prepare('UPDATE users SET email_verified = true, verify_token = NULL, verify_token_expires = NULL, trial_started_at = ?, last_active_at = ? WHERE id = ?').run(trialStart, now, user.id);
    // v3.1.47 -- the address this person just proved they own. Gifts sent to it show in their banner.
    // A profile edit later never changes it. Its own try: it must never stop anyone verifying.
    try { await db.prepare('UPDATE users SET verified_email = lower(email) WHERE id = ?').run(user.id); } catch (e) { console.error('verified_email not saved:', e.message); }
    // Welcome email fires here (a real, activated account). Invite-path accounts
    // (trial_started_at was null) already received the campaign welcome, so only
    // regular trial signups get the general welcome. Non-fatal.
    if (user.trial_started_at) { try { await sendWelcomeEmail(user.name, user.email); } catch (e) {} }
    req.session.userId = user.id;
    req.session.userName = user.name;
    req.session.userEmail = user.email;
    // v3.0.924 -- the SAME decision function that stored it decides how to resume it. The pass
    // id is re-validated here rather than trusted: the catalog can have changed between signup
    // and verification, and a pass that no longer exists should drop the person into the app
    // rather than into a checkout that will refuse them.
    var _pending = pendingPlanValue(user.pending_plan);
    if (_pending) {
      try { await db.prepare('UPDATE users SET pending_plan = NULL WHERE id = ?').run(user.id); } catch (e) {}
      return res.redirect('/app.html?verified=1&start_checkout=' + encodeURIComponent(_pending));
    }
    res.redirect('/app.html?verified=1');
  } catch (e) {
    console.error('Verify error:', e.message);
    res.redirect('/login?verify=error');
  }
});

router.post('/login', async function(req, res) {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.json({ error: 'Email and password required' });

    const db = await getDb();
    // v3.2.04 -- TD-939. Without case, so an address once saved with a capital letter signs in again.
    // An exact match first, in case two old accounts differ only by case.
    const _loginEmail = String(email).toLowerCase().trim();
    const user = await db.prepare('SELECT * FROM users WHERE lower(email) = ? ORDER BY CASE WHEN email = ? THEN 0 ELSE 1 END, id LIMIT 1').get(_loginEmail, _loginEmail);
    if (!user) return res.json({ error: 'Invalid email or password' });

    const match = await bcrypt.compare(password, user.password);
    if (!match) return res.json({ error: 'Invalid email or password' });

    // Full-strict: unverified accounts cannot log in until they confirm their email.
    if (user.email_verified === false) {
      return res.json({ error: 'email_unverified', needs_verification: true, email: user.email });
    }

    // Account lifecycle: logging in reactivates a suspended account
    // (within the retention window) -- clears the suspend flag + clock.
    let reactivated = false;
    if (user.status === 'suspended') {
      await db.prepare("UPDATE users SET status = 'active', suspended_at = NULL WHERE id = ?").run(user.id);
      reactivated = true;
    }

    // Account-lifecycle: a login is the strongest 'still interested' signal,
    // so stamp last_active_at unconditionally (logins are infrequent). Resets
    // the idle clock. Non-fatal.
    try { await db.prepare('UPDATE users SET last_active_at = ?, idle_warned_at = NULL WHERE id = ?').run(new Date().toISOString(), user.id); } catch (e) {}

    req.session.userId = user.id;
    req.session.userName = user.name;
    req.session.userEmail = user.email;

    res.json({ success: true, name: user.name, email: user.email, reactivated: reactivated });
  } catch(e) {
    console.error('Login error:', e.message);
    res.json({ error: 'Login failed. Please try again.' });
  }
});

router.get('/me', async function(req, res) {
  if (!req.session || !req.session.userId) return res.json({ authenticated: false });
  try {
    const db = await getDb();
    const user = await db.prepare('SELECT id, name, email, tier, pass_tier, pass_expires_at, trial_started_at, subscription_status, current_period_end, cancel_at_period_end, sub_paused_until, stripe_customer_id, stripe_subscription_id, render_thinking, pen_name, vocab, notify_promo, notify_features, notify_activity, pending_email, pending_email_expires FROM users WHERE id = ?').get(req.session.userId);
    if (!user) return res.json({ authenticated: false });

    await lapseTrialIfExpired(user, db);
    // v3.0.919 -- TD-780 Push 3. THE FEATURES A PASS HOLDER SEES ARE THE PASS'S FEATURES.
    // This is the read every session makes, so getting it wrong means the screen says Copper
    // while the server treats them as Platinum -- and the user believes the screen.
    const tier = getTier(ownTier(user));
    const trialExpired = isTrialExpired(user);
    // Free trial = within the configured window from trial_started_at and not yet
    // converted to a paid plan. Drives the on-screen trial watermark.
    // v3.0.940 -- ONE NUMBER. This function wrote 30 out twice while isTrialExpired() and the
    // scheduler both read getTier('trial').trial_days -- which is EDITABLE in the tier config.
    // Raise the trial to 45 days in the dashboard and the lapse and the emails would move while
    // the watermark and the day counter stayed at 30.
    let _trialDays = 30;
    try { _trialDays = getTier('trial').trial_days || 30; } catch (e) { _trialDays = 30; }
    const _trialMs = _trialDays * 24 * 60 * 60 * 1000;
    // On the free trial = the trial is the best thing this account has, AND it is inside the
    // window. Keyed off the TIER, not subscription_status: a paid subscriber whose Stripe
    // subscription is in its own 'trialing' period would otherwise be misread as on our trial.
    //
    // v3.0.953 -- TD-806. THROUGH ownTier, VIA ONE SHARED DEFINITION. This read user.tier, so an
    // account that bought a Platinum Pass on top of a Free Trial still reported inFreeTrial and
    // the storyboard still stamped CAMPAIGNIA TRIAL on their images -- while the badge in the
    // same payload, which does go through ownTier, correctly said Platinum.
    const inFreeTrial = isOnFreeTrial(user);

    // Calculate trial days remaining, and WHEN IT ENDS.
    // v3.0.940 -- trialEndsAt is new. WHERE YOU STAND had a row for a subscription and a row for a
    // pass and nothing for the third way to hold a tier, so a trial account's only visible date was
    // whatever stale subscription figure Fault 1 let through. Computed here rather than in the
    // browser: the client already has no business owning this number, and it would have been the
    // fifth copy of it.
    let trialDaysLeft = null;
    let trialEndsAt = null;
    if (user.tier === 'trial' && user.trial_started_at) {
      const started = new Date(user.trial_started_at);
      const expires = new Date(started.getTime() + _trialMs);
      trialEndsAt = isFinite(expires.getTime()) ? expires.toISOString() : null;
      trialDaysLeft = Math.max(0, Math.ceil((expires - new Date()) / (24 * 60 * 60 * 1000)));
    }

    // Is this user an admin? Source of truth = ADMIN_EMAILS env var.
    // Surfaced to the frontend so admin-only UI (e.g. testing widgets)
    // can show/hide cleanly. Backend endpoints still enforce admin
    // gating server-side; this is just for UI.
    const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim()).filter(Boolean);
    const isAdmin = adminEmails.includes(user.email);
    // v3.0.672 -- TD-475. Same contract as isAdmin: a hint for the UI, never a capability. Every
    // route this unlocks re-reads the env var itself, so a forged response buys nothing.
    const isTester = isTesterEmail(user.email);

    // v3.0.672 -- TD-475. COMING OFF THE LIST PUTS THEM BACK ON THEIR SUBSCRIPTION.
    //
    // Ian: "if they have a subscription with Stripe we know what they are and can put them back to
    // it." The tester list is an env var, so removal leaves no event and no row to clean up -- the
    // only place it can be noticed is a read, and this is the read every session makes.
    //
    // GATED ON A SUBSCRIPTION THAT ACTUALLY ENDED, not on the absence of one. If it fired whenever
    // subscription_status was empty it would drop every account on an environment where Stripe was
    // never configured -- which is staging today, where a hundred accounts have a null status and a
    // tier set by hand. So: they must HAVE a subscription, and it must be in a state Stripe considers
    // finished. past_due and incomplete are excluded on purpose; those are the grace states TD-473
    // decided to honour.
    let _tierNow = user.tier || 'copper';
    if (!isTester && user.stripe_subscription_id &&
        ['canceled', 'unpaid', 'incomplete_expired', 'paused'].indexOf(user.subscription_status || '') >= 0 &&
        ['silver', 'gold', 'platinum'].indexOf(_tierNow) >= 0) {
      try {
        await db.prepare("UPDATE users SET tier = 'copper' WHERE id = ?").run(user.id);
        _tierNow = 'copper';
        user.tier = 'copper';
      } catch (e) { console.error('tester reconcile failed (non-fatal):', e && e.message); }
    }

    // v3.0.358 -- the Optimize estimate is computed client-side and has to divide by the same
    // cents-per-loop the SERVER will charge with, or the number quoted drifts from the number
    // billed the moment an admin changes the dashboard field. Read-only, not sensitive, and
    // every user needs it -- the admin settings route is admin-gated so it cannot serve this.
    let _layoutLoopCents = 8;
    try { const _c = await getAppSettingInt('layout_loop_cost_cents', 8); if (Number.isFinite(_c) && _c >= 1) _layoutLoopCents = _c; } catch (e) {}

    res.json({
      authenticated: true,
      layoutLoopCostCents: _layoutLoopCents,
      name: user.name,
      email: user.email,
      // v3.2.04 -- TD-939. An email change waiting for its link, only while that link is still good.
      pendingEmail: (user.pending_email && user.pending_email_expires && new Date(user.pending_email_expires).getTime() > Date.now()) ? user.pending_email : null,
      id: user.id,
      // v3.0.919 -- `tier` is what they HAVE, so existing readers stay correct with no change.
      // accountTier and pass are ADDITIVE, for the account card in Push 6: what is theirs by
      // subscription, and what the pass adds on top. Never merged into one value -- somebody
      // has to be able to see that their Gold is still underneath.
      tier: ownTier(user),
      accountTier: user.tier || 'copper',
      pass: passIsLive(user) ? { tier: user.pass_tier, expiresAt: user.pass_expires_at } : null,
      tierName: tier.name,
      isTester: isTester,
      tierFeatures: tier,
      trialExpired: trialExpired,
      trialDaysLeft: trialDaysLeft,
      // v3.0.940 -- WAS `|| 'trialing'`, and that is a live status. Any account holding a
      // stripe_subscription_id with a null status therefore read as a CURRENT SUBSCRIBER, and the
      // account page drew its subscription rows off a stale current_period_end. Not-knowing must
      // not answer yes; hasLiveSubscription already treats '' as no.
      subscriptionStatus: user.subscription_status || '',
      currentPeriodEnd: user.current_period_end || null,
      cancelAtPeriodEnd: !!user.cancel_at_period_end,
      // v3.1.45 -- TD-938. When billing is paused for a pass, the date it restarts. Only while in the future.
      subPausedUntil: (user.sub_paused_until && new Date(user.sub_paused_until).getTime() > Date.now()) ? user.sub_paused_until : null,
      loneCopper: await isLoneCopper(user.id),
      lapsed: await require('../middleware/tiers').hadKeysOnce(user.id),   // v3.8.93: frozen words only for access that ran out
      hasBilling: !!user.stripe_customer_id,
      hasSubscription: !!user.stripe_subscription_id,
      renderThinking: !!user.render_thinking,
      penName: user.pen_name || '',
      inFreeTrial: inFreeTrial,
      trialStartedAt: user.trial_started_at || null,
      trialEndsAt: trialEndsAt,   // v3.0.940 -- null unless they are ON the trial tier with a start date
      vocab: user.vocab || 'ttrpg',
      notifyPromo: user.notify_promo !== false,
      notifyFeatures: user.notify_features !== false,
      notifyActivity: user.notify_activity !== false,
      is_admin: isAdmin,
      // v3.4.94 -- the Video Lab tab: admins always, everyone else while the Dashboard video switch is on.
      videoOn: isAdmin ? true : await (async function () { try { const r = await db.prepare('SELECT value FROM app_settings WHERE setting_key = ?').get('video_lab_on'); return !!(r && String(r.value) === '1'); } catch (e) { return false; } })(),
      // v3.0.973 -- TD-873. The footer stamp, from the one file that knows it. Read through
      // require(), which memoises, and defaulted to '' so a missing or malformed version-info
      // can only ever leave the footer reading 'Campaignia' -- never a number that is a lie.
      appVersion: (function () { try { return String((require('../version-info.json') || {}).version || ''); } catch (e) { return ''; } })(),
      // v3.8.14 -- the tiers as the Dashboard has set them (getTier merges the tier_config overrides), not the code
      // defaults, so the Account page's plan cards show the same prices and tokens as everything else.
      allTiers: Object.keys(TIERS).reduce(function (o, k) { o[k] = getTier(k); return o; }, {})
    });
  } catch(e) {
    res.json({ authenticated: false });
  }
});

router.post('/logout', async function(req, res) {
  // Debug Mode is intentionally ephemeral: always reset it to OFF on logout so it
  // can never silently persist into the next session. Best-effort; never block logout.
  try {
    if (req.session && req.session.userId) {
      const db = await getDb();
      await db.prepare('UPDATE users SET debug_mode = false WHERE id = ?').run(req.session.userId);
    }
  } catch (e) { try { console.warn('[logout] debug_mode reset failed: ' + (e && e.message)); } catch (_e) {} }
  // v3.8.04 -- SIGNING OUT KEEPS YOUR BRAND (Ian, 2026-11-23: signed out from Campaignia, "/" showed the old home in the Story
  // look). Signed out, the brand comes from the last landing page (cmp_entry), which can be Story after a visit to /memories.
  // The brand the session was in becomes that landing page, so the page after sign-out matches the app you just left.
  try {
    var _b = (req.session && req.session.brand) || 'campaignia';
    if (/^[a-z0-9-]{1,20}$/.test(_b)) res.cookie('cmp_entry', _b, { path: '/', sameSite: 'lax', secure: !!req.secure, httpOnly: false, maxAge: 180 * 24 * 60 * 60 * 1000 });
  } catch (e) {}
  req.session.destroy();
  res.json({ success: true });
});

// POST /api/auth/suspend -- self-service account suspension. Holds the
// account + all data; the user reactivates by simply logging back in.
// Stamps suspended_at to start the retention clock the future sweep job
// will act on. Destroys the current session. (Permanent delete is a
// separate, later flow.)
router.post('/suspend', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const db = await getDb();
    const now = new Date().toISOString();
    const uid = req.session.userId;

    // TF-05 (A): cancel any paid subscription so billing stops. Stripe fires
    // customer.subscription.deleted -> the webhook reconciles the tier to copper.
    // Non-fatal: a missing/already-canceled sub (or unconfigured billing in
    // dev/sandbox) must never block the user from suspending their account.
    const u = await db.prepare('SELECT tier, stripe_subscription_id FROM users WHERE id = ?').get(uid);
    if (u && u.stripe_subscription_id && stripeProvider.isConfigured()) {
      try { await stripeProvider.cancelSubscription(u.stripe_subscription_id); }
      catch (e) { console.error('Suspend: subscription cancel failed:', e.message); }
    }

    // v3.0.919 -- TD-780 Push 3. A LIVE PASS IS DELIBERATELY LEFT ALONE HERE.
    // Ian, 2026-09-16, asked directly: "nothing should happen if a pass holder hits suspend."
    // A pass buys TIME, not usage, so the clock simply keeps running -- and a suspended account
    // cannot sign in, so a live pass on one is inert anyway. Freezing the remaining days and
    // restoring them on unsuspend is more generous and a great deal more state to get wrong.
    // This comment exists so that the ABSENCE of a pass_tier write here reads as a decision
    // rather than an oversight; the batch guard asserts nothing in this route touches them.
    // TF-05 (B): a suspended account returns on the FREE tier. Drop paid tiers
    // to copper now (idempotent with the cancel webhook); leave trial/copper as
    // is so a trial simply resumes (and lapses naturally if it expires).
    const nextTier = (u && isPaidTier(u.tier)) ? 'copper' : (u ? u.tier : 'copper');
    await db.prepare("UPDATE users SET status = 'suspended', suspended_at = ?, tier = ? WHERE id = ?").run(now, nextTier, uid);
    req.session.destroy();
    res.json({ success: true });
  } catch (e) {
    console.error('Suspend error:', e.message);
    res.status(500).json({ error: 'Could not suspend account. Please try again.' });
  }
});

// POST /api/auth/set-tier -- TESTING ONLY: lets the signed-in user switch
// their OWN tier so we can exercise tier-gated features (style locking,
// archive caps, effective tier). NOT a real upgrade path -- remove before
// production (paid tiers will be Stripe-gated). Grep 'set-tier' to find it.
// v3.0.672 -- TD-475. ADMIN OR TESTER. Self-only: every write below names req.session.userId.
//
// v3.0.944 -- AND IT CAN NOW SET A NEXT BILLING DATE, WHICH MEANS IT HAS TO INVENT A SUBSCRIPTION.
//
// Ian: "for a subscription setting... can you give me a billing date so I can set that too. Like
// the free trial." A date on its own would have rendered NOTHING: since v3.0.942 every money
// sentence on the account page is gated on hasBillingSubscription(), which needs hasSubscription,
// which is !!users.stripe_subscription_id -- and a testing account has never been through Stripe.
//
// SO IT PLANTS AN ID, AND THE ID IS DELIBERATELY NOT PLAUSIBLE: sub_TESTING_<userid>. It cannot
// collide with a real Stripe id, it is unmistakable in a row or a log line, and -- the reason that
// matters -- it is EXACTLY recognisable, which is what lets this route take back only what it put
// there.
//
// THE RULE, AND IT IS THE WHOLE DESIGN: THIS PANEL CREATES AND DESTROYS ITS OWN ID, NEVER A REAL
// ONE. With a date, the id is planted only into an EMPTY column. Without a date, the testing id is
// removed along with the columns that go with it, and a real subscription is left untouched. That
// second half is not tidiness: Pass mode calls this route with tier 'copper' and no date, and a
// pass holder still carrying a subscription id is exactly the half-state v3.0.943 was built to
// stop this panel producing.
router.post('/set-tier', requireAdminOrTester, async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const tier = (req.body && typeof req.body.tier === 'string') ? req.body.tier.trim().toLowerCase() : '';
  if (!TIERS[tier]) return res.status(400).json({ error: 'Unknown tier' });

  // OPTIONAL. Absent or empty means 'no billing date', which is a real answer and not an error --
  // it is what Pass mode and the plain tier flip both send. A malformed one IS an error, rather
  // than a silent fall-through to the clearing branch that would look like it had worked.
  //
  // STORED AT THE END OF THE CHOSEN DAY, same convention as /set-pass above and for the same
  // reason: midnight would make a date set to 'today' already in the past the moment it was saved.
  const periodRaw = (req.body && typeof req.body.period_end === 'string') ? req.body.period_end.trim() : '';
  let periodEnd = null;
  if (periodRaw) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(periodRaw)) return res.status(400).json({ error: 'Next billing date must be a YYYY-MM-DD date' });
    const whenPE = new Date(periodRaw + 'T23:59:59.000Z');
    if (isNaN(whenPE.getTime())) return res.status(400).json({ error: 'That is not a real date' });
    periodEnd = whenPE.toISOString();
  }
  // The one subscription id this panel is allowed to create, and therefore the only one it is
  // allowed to destroy. Compared with = rather than LIKE on purpose -- LIKE would treat the
  // underscores as wildcards, and a pattern that matches more than it was written for is how a
  // testing control ends up deleting a real customer's subscription id.
  const testSubId = 'sub_TESTING_' + req.session.userId;
  // v3.6.62 -- ENDED (the Yesterday (ended) quick date, Ian 2026-11-16): a subscription that has run out, as a real one
  // looks after Stripe's subscription.deleted: Copper, status canceled, the past date kept, the id kept. Only ever on the
  // stand-in id: an account holding a real Stripe subscription is refused, so this cannot mark a real one cancelled.
  const ended = !!(req.body && req.body.ended === true && periodEnd);

  try {
    const db = await getDb();
    if (ended) {
      const cur = await db.prepare('SELECT stripe_subscription_id FROM users WHERE id = ?').get(req.session.userId);
      const sid = (cur && cur.stripe_subscription_id) || '';
      if (sid && sid !== testSubId) return res.status(400).json({ error: 'This account has a real subscription, so it cannot be set to ended here.' });
      await db.prepare("UPDATE users SET tier = 'copper', subscription_status = 'canceled', current_period_end = ?, cancel_at_period_end = FALSE, stripe_subscription_id = ? WHERE id = ?")
        .run(periodEnd, testSubId, req.session.userId);
      return res.json({ success: true, tier: 'copper', ended: true, currentPeriodEnd: periodEnd });
    }
    // Flipping TO the trial tier starts a fresh 30-day window so it won't lapse
    // straight back to copper on the next request (use the Free Trial date control
    // to backdate the start when testing expiry/lapse).
    if (tier === 'trial') {
      await db.prepare("UPDATE users SET tier = ?, subscription_status = 'trialing', trial_started_at = ? WHERE id = ?").run(tier, new Date().toISOString(), req.session.userId);
    } else if (periodEnd) {
      // v3.0.944 -- A BILLING DATE WAS CHOSEN, SO THIS ACCOUNT IS TO LOOK LIKE A SUBSCRIBER.
      //
      // cancel_at_period_end IS CLEARED. Without it an account that has bought a pass keeps
      // saying 'ending' for ever -- v3.0.935 sets that flag on purchase and nothing here would
      // ever unset it, so the one control meant to put the account back to a plain subscriber
      // could not actually do it.
      //
      // COALESCE(NULLIF(...)) IS THE 'ONLY INTO AN EMPTY COLUMN' HALF OF THE RULE. A real Stripe
      // id survives this write untouched; only a blank column gets the stand-in.
      await db.prepare(
        "UPDATE users SET tier = ?, subscription_status = 'active', current_period_end = ?, cancel_at_period_end = FALSE, " +
        "stripe_subscription_id = COALESCE(NULLIF(stripe_subscription_id, ''), ?) WHERE id = ?"
      ).run(tier, periodEnd, testSubId, req.session.userId);
    } else {
      // Switching to any non-trial tier means the account is no longer on the free
      // trial, so mark it active. inFreeTrial / userInFreeTrial key off
      // subscription_status, so without this the tier override alone leaves the
      // account flagged as trialing (and blocked from publishing). Matches the
      // trial-testing OFF path.
      //
      // v3.0.944 -- NO BILLING DATE, SO THIS ACCOUNT IS NOT TO LOOK LIKE A SUBSCRIBER.
      //
      // Every CASE below tests the id the row held BEFORE this statement -- Postgres evaluates an
      // UPDATE's SET expressions against the old row, so all three agree with each other even
      // though the first of them is rewriting the very column the other two are reading.
      //
      // A REAL SUBSCRIPTION FALLS THROUGH EVERY ELSE BRANCH UNCHANGED. That is the other half of
      // the rule, and it is why this is not simply 'set the columns to null'.
      await db.prepare(
        "UPDATE users SET tier = ?, subscription_status = 'active', " +
        "stripe_subscription_id = CASE WHEN stripe_subscription_id = ? THEN NULL ELSE stripe_subscription_id END, " +
        "current_period_end = CASE WHEN stripe_subscription_id = ? THEN NULL ELSE current_period_end END, " +
        "cancel_at_period_end = CASE WHEN stripe_subscription_id = ? THEN FALSE ELSE cancel_at_period_end END " +
        "WHERE id = ?"
      ).run(tier, testSubId, testSubId, testSubId, req.session.userId);
    }
    res.json({ success: true, tier: tier, currentPeriodEnd: periodEnd });
  } catch (e) {
    console.error('set-tier error:', e.message);
    res.status(500).json({ error: 'Could not change tier. Please try again.' });
  }
});

// POST /api/auth/set-pass -- TESTING ONLY, and the sibling of /set-tier above.
// v3.0.921 -- TD-780 Push 4b. ADMIN OR TESTER. Self-only: every write names req.session.userId.
//
// Lets the signed-in user give themselves a pass, or take it away, so the pass paths can be
// exercised before a purchase path exists. It does NOT touch users.tier -- a pass is additive,
// and keeping the two separate here is what makes Copper-with-a-pass testable at all.
//
// THE DATE IS STORED AT THE END OF THE CHOSEN DAY. A date input gives YYYY-MM-DD, and midnight
// would mean a pass set to expire "today" was already dead the moment it was saved -- which
// reads as a bug rather than as a boundary. 23:59:59 makes the chosen day the last day it works.
router.post('/set-pass', requireAdminOrTester, async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const raw = (req.body && typeof req.body.pass_tier === 'string') ? req.body.pass_tier.trim().toLowerCase() : '';
  try {
    const db = await getDb();
    if (!raw) {
      await db.prepare('UPDATE users SET pass_tier = NULL, pass_expires_at = NULL WHERE id = ?').run(req.session.userId);
      return res.json({ success: true, pass: null });
    }
    if (!TIERS[raw]) return res.status(400).json({ error: 'Unknown tier for a pass' });
    const on = (req.body && typeof req.body.expires_on === 'string') ? req.body.expires_on.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) return res.status(400).json({ error: 'Expiry must be a YYYY-MM-DD date' });
    const when = new Date(on + 'T23:59:59.000Z');
    if (isNaN(when.getTime())) return res.status(400).json({ error: 'That is not a real date' });
    await db.prepare('UPDATE users SET pass_tier = ?, pass_expires_at = ? WHERE id = ?')
      .run(raw, when.toISOString(), req.session.userId);
    res.json({ success: true, pass: { tier: raw, expiresAt: when.toISOString() } });
  } catch (e) {
    console.error('set-pass error:', e.message);
    res.status(500).json({ error: 'Could not set the pass. Please try again.' });
  }
});

// v3.2.04 -- TD-939. NAME AND PEN NAME ONLY. The email used to be written here straight from the
// request: no check that it was a real address, no confirmation, and it kept its case, so an
// address saved with a capital letter could never sign in again (sign-in lowercases). An email
// change is now its own confirmed flow, below (POST /change-email). A page that still sends the
// unchanged email is fine; one that sends a DIFFERENT email is refused and nothing is saved, so an
// old cached page can never switch an address without the link.
router.put('/profile', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { name, email, pen_name } = req.body || {};
  const db = await getDb();
  const cur = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
  if (!cur) return res.status(401).json({ error: 'Not authenticated' });
  if (email !== undefined && email !== null && normEmail(email) !== normEmail(cur.email)) {
    return res.json({ error: 'Email changes now need confirming. Please reload the page and try again.' });
  }
  const cleanName = String(name == null ? '' : name).trim();
  if (!cleanName) return res.json({ error: 'Your name is required.' });
  const now = new Date().toISOString();
  const penRes = await resolvePenName(db, pen_name, req.session.userId);
  if (!penRes.ok) return res.json({ error: penRes.error });
  if (penRes.value !== undefined) {
    await db.prepare('UPDATE users SET name=?, pen_name=?, edited_at=?, edited_by=? WHERE id=?')
      .run(cleanName, penRes.value, now, req.session.userId, req.session.userId);
  } else {
    await db.prepare('UPDATE users SET name=?, edited_at=?, edited_by=? WHERE id=?')
      .run(cleanName, now, req.session.userId, req.session.userId);
  }
  req.session.userName = cleanName;
  res.json({ success: true });
});

// =================================================================================================
// v3.2.04 -- TD-939. CHANGING THE EMAIL ADDRESS, CONFIRMED (Ian, 2026-10-18).
//
//   1. POST /change-email { email, current_password }: the password must be right and the address
//      must look real and belong to nobody else (case ignored). Nothing switches yet. The new address
//      is held as pending_email with a 24-hour link sent to it, and the OLD address is told a change
//      was asked for. Sign-in, receipts and every email keep using the old address until the click.
//   2. GET /change-email/confirm?token=...: the click. Checked again that nobody took the address
//      meanwhile, then email and verified_email (the gift badge address) become the new one and the
//      Stripe customer email follows, so Stripe's own invoices go there too.
//   3. POST /change-email/resend and /change-email/cancel, for the "Waiting for confirmation" line.
//
// Emails are compared without case everywhere, and stored lowercase from here on.
// Support sessions cannot use any of this: the impersonation guard refuses /api/auth/change-email*
// and each route checks again, so a guard edit alone can never open it.
// Only a hash of the link token is stored, so a database read cannot be turned into a confirmation.
// =================================================================================================
const crypto = require('crypto');
const EMAIL_CHANGE_HOURS = 24;
const EMAIL_CHANGE_RESEND_SECS = 60;

function normEmail(v) { return String(v == null ? '' : v).trim().toLowerCase(); }
function looksLikeEmail(v) {
  return typeof v === 'string' && v.length >= 6 && v.length <= 254 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/.test(v);
}
function hashEmailToken(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
// "n***@example.com" for the heads-up to the old address: enough to recognise, not to harvest.
function maskEmail(e) {
  const s = normEmail(e); const at = s.indexOf('@');
  if (at < 1) return s;
  return s.charAt(0) + '***' + s.slice(at);
}
function inSupportSession(req) { return !!(req.session && req.session.impersonatorId); }
function supportRefusal(res) {
  return res.status(403).json({ error: 'impersonation_denied', message: 'Not available while viewing as another user (change the email). Exit the support session first.' });
}
function appBaseUrl() { return (process.env.APP_URL || 'https://campaignia.com').replace(/\/$/, ''); }

// Makes a fresh link for the user's pending address and sends it. Returns the pending address.
async function sendEmailChangeLink(db, user, newEmail) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + EMAIL_CHANGE_HOURS * 3600 * 1000).toISOString();
  const now = new Date().toISOString();
  await db.prepare('UPDATE users SET pending_email = ?, pending_email_token = ?, pending_email_expires = ?, pending_email_sent_at = ? WHERE id = ?')
    .run(newEmail, hashEmailToken(token), expires, now, user.id);
  const url = appBaseUrl() + '/api/auth/change-email/confirm?token=' + token;
  await require('./email').sendEmailChangeConfirmEmail(user.name, newEmail, url);
  return newEmail;
}

router.post('/change-email', async function (req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  if (inSupportSession(req)) return supportRefusal(res);
  try {
    const body = req.body || {};
    const newEmail = normEmail(body.email);
    const pw = (body.current_password != null) ? String(body.current_password) : '';
    if (!looksLikeEmail(newEmail)) return res.json({ error: 'That does not look like an email address.' });
    if (!pw) return res.json({ error: 'Enter your current password to change your email.' });
    const db = await getDb();
    const user = await db.prepare('SELECT id, name, email, password FROM users WHERE id = ?').get(req.session.userId);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (newEmail === normEmail(user.email)) return res.json({ error: 'That is already your email address.' });
    const match = await bcrypt.compare(pw, user.password || '');
    if (!match) return res.json({ error: 'Your current password is incorrect.' });
    const taken = await db.prepare('SELECT id FROM users WHERE lower(email) = ? AND id <> ?').get(newEmail, user.id);
    if (taken) return res.json({ error: 'That email address is already used by another account.' });
    await sendEmailChangeLink(db, user, newEmail);
    // The heads-up to the old address. Its own try: a failure here must not undo the request.
    try { await require('./email').sendEmailChangeNoticeEmail(user.name, user.email, maskEmail(newEmail)); }
    catch (e) { console.error('[email-change] heads-up to the old address failed for user ' + user.id + ':', e && e.message); }
    res.json({ success: true, pendingEmail: newEmail });
  } catch (e) {
    console.error('[email-change] request failed:', e && e.message);
    res.status(500).json({ error: 'Could not start the email change. Please try again.' });
  }
});

router.post('/change-email/resend', async function (req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  if (inSupportSession(req)) return supportRefusal(res);
  try {
    const db = await getDb();
    const user = await db.prepare('SELECT id, name, email, pending_email, pending_email_expires, pending_email_sent_at FROM users WHERE id = ?').get(req.session.userId);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (!user.pending_email || !user.pending_email_expires || new Date(user.pending_email_expires).getTime() <= Date.now()) {
      return res.json({ error: 'There is no email change waiting. Enter the new address again.' });
    }
    const last = user.pending_email_sent_at ? new Date(user.pending_email_sent_at).getTime() : 0;
    if (last && Date.now() - last < EMAIL_CHANGE_RESEND_SECS * 1000) {
      return res.json({ error: 'We sent a link a moment ago. Please wait a minute before asking again.' });
    }
    const taken = await db.prepare('SELECT id FROM users WHERE lower(email) = ? AND id <> ?').get(normEmail(user.pending_email), user.id);
    if (taken) {
      await db.prepare('UPDATE users SET pending_email = NULL, pending_email_token = NULL, pending_email_expires = NULL, pending_email_sent_at = NULL WHERE id = ?').run(user.id);
      return res.json({ error: 'That email address is now used by another account.', pendingEmail: null });
    }
    await sendEmailChangeLink(db, user, normEmail(user.pending_email));
    res.json({ success: true, pendingEmail: normEmail(user.pending_email) });
  } catch (e) {
    console.error('[email-change] resend failed:', e && e.message);
    res.status(500).json({ error: 'Could not resend the link. Please try again.' });
  }
});

router.post('/change-email/cancel', async function (req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  if (inSupportSession(req)) return supportRefusal(res);
  try {
    const db = await getDb();
    await db.prepare('UPDATE users SET pending_email = NULL, pending_email_token = NULL, pending_email_expires = NULL, pending_email_sent_at = NULL WHERE id = ?').run(req.session.userId);
    res.json({ success: true, pendingEmail: null });
  } catch (e) {
    console.error('[email-change] cancel failed:', e && e.message);
    res.status(500).json({ error: 'Could not cancel. Please try again.' });
  }
});

// The click. No sign-in needed (the link may be opened on another device); the token is the proof.
// Lands in the app when this browser is signed in as the same person, otherwise on the sign-in page.
router.get('/change-email/confirm', async function (req, res) {
  const signedInAs = (req.session && req.session.userId) || null;
  function land(result, userId) {
    const here = (signedInAs && userId && String(signedInAs) === String(userId)) ? '/app.html' : '/login';
    return res.redirect(here + '?email_change=' + result);
  }
  try {
    const token = String((req.query || {}).token || '');
    if (!/^[0-9a-f]{64}$/.test(token)) return land('invalid', null);
    const db = await getDb();
    const user = await db.prepare('SELECT id, email, pending_email, pending_email_expires, stripe_customer_id FROM users WHERE pending_email_token = ?').get(hashEmailToken(token));
    if (!user || !user.pending_email) return land('invalid', null);
    if (!user.pending_email_expires || new Date(user.pending_email_expires).getTime() <= Date.now()) return land('expired', user.id);
    const newEmail = normEmail(user.pending_email);
    const clear = 'UPDATE users SET pending_email = NULL, pending_email_token = NULL, pending_email_expires = NULL, pending_email_sent_at = NULL WHERE id = ?';
    const taken = await db.prepare('SELECT id FROM users WHERE lower(email) = ? AND id <> ?').get(newEmail, user.id);
    if (taken) { await db.prepare(clear).run(user.id); return land('taken', user.id); }
    const now = new Date().toISOString();
    try {
      // Fenced on the token still being this one, so a second click or a newer link cannot apply twice.
      await db.prepare('UPDATE users SET email = ?, verified_email = ?, pending_email = NULL, pending_email_token = NULL, pending_email_expires = NULL, pending_email_sent_at = NULL, edited_at = ?, edited_by = ? WHERE id = ? AND pending_email_token = ?')
        .run(newEmail, newEmail, now, user.id, user.id, hashEmailToken(token));
    } catch (e) {
      // The case-insensitive unique index: someone took the address between the check and the write.
      console.error('[email-change] confirm write refused for user ' + user.id + ':', e && e.message);
      await db.prepare(clear).run(user.id);
      return land('taken', user.id);
    }
    const after = await db.prepare('SELECT email FROM users WHERE id = ?').get(user.id);
    if (!after || normEmail(after.email) !== newEmail) return land('invalid', user.id);
    if (signedInAs && String(signedInAs) === String(user.id) && !inSupportSession(req)) req.session.userEmail = newEmail;
    // Stripe follows. Never blocks the change: a failure is logged and the next checkout still works.
    if (user.stripe_customer_id && stripeProvider.isConfigured()) {
      try { await stripeProvider.updateCustomerEmail(user.stripe_customer_id, newEmail); }
      catch (e) { console.error('[email-change] Stripe customer email not updated for user ' + user.id + ':', e && e.message); }
    }
    console.log('[email-change] user ' + user.id + ' changed their email');
    return land('done', user.id);
  } catch (e) {
    console.error('[email-change] confirm failed:', e && e.message);
    return land('error', null);
  }
});

router.put('/password', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  // TF-01: the frontend sends snake_case (current_password/new_password). Accept
  // both that and camelCase so the contract can't silently break again.
  const currentPassword = (req.body.current_password != null) ? req.body.current_password : req.body.currentPassword;
  const newPassword = (req.body.new_password != null) ? req.body.new_password : req.body.newPassword;
  if (!currentPassword || !newPassword) return res.json({ error: 'Both your current and new password are required.' });
  if (String(newPassword).length < 8) return res.json({ error: 'New password must be at least 8 characters.' });
  const db = await getDb();
  const user = await db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (!user) return res.json({ error: 'User not found' });
  const match = await bcrypt.compare(currentPassword, user.password);
  if (!match) return res.json({ error: 'Current password is incorrect' });
  const hash = await bcrypt.hash(newPassword, 10);
  await db.prepare('UPDATE users SET password=? WHERE id=?').run(hash, req.session.userId);
  res.json({ success: true });
});

router.put('/apikey', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { api_key, fal_key } = req.body;
  const db = await getDb();
  const now = new Date().toISOString();
  if (api_key !== undefined) {
    await db.prepare('UPDATE users SET api_key=?, edited_at=?, edited_by=? WHERE id=?')
      .run(api_key || null, now, req.session.userId, req.session.userId);
  }
  if (fal_key !== undefined) {
    await db.prepare('UPDATE users SET fal_key=?, edited_at=?, edited_by=? WHERE id=?')
      .run(fal_key || null, now, req.session.userId, req.session.userId);
  }
  res.json({ success: true });
});

// Per-user image rendering preferences (e.g. AI "thinking").
router.put('/render-settings', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const db = await getDb();
    const now = new Date().toISOString();
    const thinking = (req.body && req.body.thinking) ? 1 : 0;
    await db.prepare('UPDATE users SET render_thinking=?, edited_at=?, edited_by=? WHERE id=?')
      .run(thinking, now, req.session.userId, req.session.userId);
    res.json({ success: true, render_thinking: thinking });
  } catch (e) {
    console.error('render-settings error:', e.message);
    res.status(500).json({ error: 'Could not save settings' });
  }
});

// TESTING ONLY: put the signed-in account in/out of the free trial so we can
// exercise the trial watermark. Sets subscription_status + trial_started_at.
// Self only. REMOVE with the other testing controls before production.
// v3.0.672 -- TD-475. Self-only (writes req.session.userId), so admin OR tester.
router.put('/trial-testing', requireAdminOrTester, async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const db = await getDb();
    const now = new Date().toISOString();
    const inTrial = !!(req.body && req.body.inTrial);
    // v3.0.944 -- the same stand-in id /set-tier plants, so the trial can take back what the
    // subscription mode put there. Same rule, same exact comparison, same hands-off for a real one.
    const testSubId = 'sub_TESTING_' + req.session.userId;
    let startedAt = null;
    if (inTrial) {
      const raw = req.body && req.body.started_at;
      if (raw) { const d = new Date(raw); if (!isNaN(d.getTime())) startedAt = d.toISOString(); }
      if (!startedAt) startedAt = now;
      // Put the account ON the real trial TIER (badge + caps engage, exactly like a
      // fresh signup) and start the window. Persisted in the DB -> survives logins.
      //
      // v3.0.944 -- AND IT TAKES THE STAND-IN SUBSCRIPTION WITH IT. Set Gold with a billing date,
      // then flip to Free Trial, and without these three CASEs the account is a trial still
      // holding sub_TESTING_<id> and a future billing date. Nothing renders that today, because
      // the trial tier has no price and hasBillingSubscription() is false -- which is exactly what
      // makes it the kind of quiet wrong state that surfaces as a bug the next time somebody asks
      // a slightly different question of the same row. A REAL subscription is left alone.
      await db.prepare("UPDATE users SET tier = 'trial', subscription_status = 'trialing', trial_started_at = ?, " +
        "stripe_subscription_id = CASE WHEN stripe_subscription_id = ? THEN NULL ELSE stripe_subscription_id END, " +
        "current_period_end = CASE WHEN stripe_subscription_id = ? THEN NULL ELSE current_period_end END, " +
        "cancel_at_period_end = CASE WHEN stripe_subscription_id = ? THEN FALSE ELSE cancel_at_period_end END, " +
        "edited_at = ?, edited_by = ? WHERE id = ?")
        .run(startedAt, testSubId, testSubId, testSubId, now, req.session.userId, req.session.userId);
    } else {
      // Out of trial: drop a trial account to copper (the real post-trial tier); leave
      // any non-trial tier untouched so this never clobbers a tier set via the override.
      await db.prepare("UPDATE users SET tier = CASE WHEN tier = 'trial' THEN 'copper' ELSE tier END, subscription_status = 'active', edited_at = ?, edited_by = ? WHERE id = ?")
        .run(now, req.session.userId, req.session.userId);
    }
    const trow = await db.prepare('SELECT tier FROM users WHERE id = ?').get(req.session.userId);
    res.json({ success: true, inTrial: inTrial, trial_started_at: startedAt, tier: trow ? trow.tier : null });
  } catch (e) {
    console.error('trial-testing error:', e.message);
    res.status(500).json({ error: 'Could not update trial state' });
  }
});

router.get('/apikey', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const db = await getDb();
  const user = await db.prepare('SELECT api_key, fal_key FROM users WHERE id=?').get(req.session.userId);
  res.json({ api_key: user ? (user.api_key || '') : '', fal_key: user ? (user.fal_key || '') : '' });
});

// PUT /api/auth/tier - admin only tier change
router.put('/tier', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const { user_id, tier } = req.body;
  const validTiers = ['copper', 'silver', 'gold', 'platinum'];

  const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim());
  const db = await getDb();
  const user = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
  if (!user || !adminEmails.includes(user.email)) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  if (!validTiers.includes(tier)) return res.json({ error: 'Invalid tier' });

  const now = new Date().toISOString();
  await db.prepare('UPDATE users SET tier = ?, edited_at = ? WHERE id = ?')
    .run(tier, now, user_id || req.session.userId);

  res.json({ success: true });
});

// GET /api/auth/usage - current usage counts for the account page
router.get('/usage', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const db = await getDb();
    const uid = req.session.userId;

    const campaigns = await db.prepare(
      'SELECT COUNT(*) AS c FROM campaigns WHERE id IN (SELECT campaign_id FROM campaign_members WHERE user_id = ? AND role = \'dm\') AND is_active = true'
    ).get(uid);

    const sessions = await db.prepare(
      'SELECT COUNT(*) AS c FROM sessions s JOIN campaigns c ON s.campaign_id = c.id JOIN campaign_members cm ON cm.campaign_id = c.id WHERE cm.user_id = ? AND cm.role = \'dm\''
    ).get(uid);

    const storyboards = await db.prepare(
      'SELECT COUNT(DISTINCT m.session_id) AS c FROM moments m ' +
      'JOIN sessions s ON m.session_id = s.id ' +
      'JOIN campaigns c ON s.campaign_id = c.id ' +
      "JOIN campaign_members cm ON cm.campaign_id = c.id WHERE cm.user_id = ? AND cm.role = 'dm'"
    ).get(uid);

    // Image generation counts. month_key is 'YYYY-MM'.
    // When Stripe lands, swap the monthly count to the billing-cycle range.
    var d = new Date();
    var monthKey = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2);

    const imagesAllTime = await db.prepare(
      'SELECT COUNT(*) AS c FROM image_generations WHERE user_id = ?'
    ).get(uid);

    const imagesThisMonth = await db.prepare(
      'SELECT COUNT(*) AS c FROM image_generations WHERE user_id = ? AND month_key = ?'
    ).get(uid, monthKey);

    res.json({
      campaigns: campaigns ? campaigns.c : 0,
      sessions: sessions ? sessions.c : 0,
      storyboards: storyboards ? storyboards.c : 0,
      imagesAllTime: imagesAllTime ? imagesAllTime.c : 0,
      imagesThisMonth: imagesThisMonth ? imagesThisMonth.c : 0
    });
  } catch(e) {
    res.json({ campaigns: 0, sessions: 0, storyboards: 0, imagesAllTime: 0, imagesThisMonth: 0 });
  }
});

// v3.2.71 -- the image-model routes are gone: every picture uses Nano (FAL_IMAGE_MODEL / FAL_IMAGE_EDIT_MODEL in Railway).

// ---- Guided Tours: data + per-user progress -------------------------------
// GET /api/auth/tours -> the data-driven tour step definitions (public/tours.json).
router.get('/tours', function(req, res) {
  try {
    const fs = require('fs');
    const path = require('path');
    const file = path.join(__dirname, '..', 'public', 'tours.json');
    const raw = fs.readFileSync(file, 'utf8');
    res.json(JSON.parse(raw));
  } catch (e) {
    console.error('tours load error:', e.message);
    res.json({ version: 0, tours: {} });
  }
});

// GET /api/auth/tour-progress -> map of { viewId: true } for the current user.
router.get('/tour-progress', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const db = await getDb();
    const row = await db.prepare('SELECT tour_progress FROM users WHERE id = ?').get(req.session.userId);
    let tp = row && row.tour_progress;
    if (typeof tp === 'string') { try { tp = JSON.parse(tp); } catch (e) { tp = {}; } }
    // v3.1.21 -- Ian: "When I'm in as an Imposter... Can you make it so It doesn't trigger the Tour's?"
    // Inside a support session no tour starts by itself (the page reads `suppress`), and nothing here
    // is written either -- see tour-complete -- so the customer still gets their own tours.
    res.json({ progress: tp || {}, suppress: !!req.session.impersonatorId });
  } catch (e) {
    console.error('tour-progress error:', e.message);
    res.json({ progress: {} });
  }
});

// PATCH /api/auth/tour-complete  body { viewId } -> marks that tour as seen.
router.patch('/tour-complete', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  const viewId = (req.body && req.body.viewId) ? String(req.body.viewId) : '';
  if (!/^[a-z0-9_-]+$/i.test(viewId)) return res.status(400).json({ error: 'Bad viewId' });
  // v3.1.21 -- a tour an admin opens by hand inside a support session is not the customer seeing it.
  if (req.session.impersonatorId) return res.json({ success: true, skipped: 'support session' });
  try {
    const db = await getDb();
    const row = await db.prepare('SELECT tour_progress FROM users WHERE id = ?').get(req.session.userId);
    let tp = row && row.tour_progress;
    if (typeof tp === 'string') { try { tp = JSON.parse(tp); } catch (e) { tp = {}; } }
    if (!tp || typeof tp !== 'object') tp = {};
    tp[viewId] = true;
    await db.prepare('UPDATE users SET tour_progress = ?::jsonb WHERE id = ?').run(JSON.stringify(tp), req.session.userId);
    res.json({ success: true, progress: tp });
  } catch (e) {
    console.error('tour-complete error:', e.message);
    res.status(500).json({ error: 'Could not save' });
  }
});

// PUT /api/auth/preferences -- the account's e-mail notification switches.
// v3.0.847 -- this comment used to read "POST /api/auth/tour-reset ... (testing)", which
// belongs to a route sixteen lines further down. A comment sitting above the wrong route
// is worse than no comment: it is the first thing a reader trusts.
router.put('/preferences', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const db = await getDb();
    var b = req.body || {};
    var promo = b.notify_promo !== false;
    var features = b.notify_features !== false;
    var activity = b.notify_activity !== false;
    const now = new Date().toISOString();
    await db.prepare('UPDATE users SET notify_promo=?, notify_features=?, notify_activity=?, edited_at=?, edited_by=? WHERE id=?')
      .run(promo, features, activity, now, req.session.userId, req.session.userId);
    res.json({ success: true, notifyPromo: promo, notifyFeatures: features, notifyActivity: activity });
  } catch (e) {
    console.error('Save preferences error:', e.message);
    res.json({ error: 'Could not save your preferences right now.' });
  }
});

// POST /api/auth/tour-reset -- clears the CURRENT USER'S tour history so the guided
// tours play again. Reached from the Account page: "Show guided tours again".
//
// v3.0.847 -- TD-699. THE ADMIN GATE IS REMOVED, and the reason it was ever here is the
// whole lesson. This route was born a developer testing helper, called only by
// devClearTours() inside the admin-only debug panel, so requireAdminOrTester was correct
// on the day it was written. v3.0.672 then reused the SAME route for a button on the
// ordinary Account page and did not widen the gate to match its new audience -- so every
// non-admin, non-tester account got "Admin access required" printed at it, verbatim from
// the middleware, for pressing a button about its own preferences.
//
// A ROUTE THAT GAINS A NEW CALLER HAS GAINED A NEW AUDIENCE. That is the same shape as
// the rule-applied-to-one-path-and-not-its-twin faults in §5c of the working rules, seen
// from the other end: not a rule missing from a second site, but a site whose
// requirements changed while its guard stayed still.
//
// SAFE TO OPEN, and this is the part that had to be checked rather than assumed: the
// UPDATE below binds req.session.userId and nothing else. There is no id in the body, no
// id in the query, and no way to name another account -- so an authenticated caller can
// only ever clear their own tour_progress. It is now gated exactly like the two routes it
// belongs with, PATCH /tour-complete and GET /tour-progress, which have always been open
// to any signed-in user and write the same column.
//
// The tester gate STAYS on /set-tier and /trial-testing, which really are developer
// endpoints and really do change what an account is entitled to.
router.post('/tour-reset', async function(req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const db = await getDb();
    // v3.3.23 -- and the Getting started pill comes back with the tours (Ian, 2026-10-28: "if I clear the Tours...
    // then it puts that pill there"). gs_offer is not a screen name, so no tour reads it; GET /api/help/start does,
    // and POST /api/help/start/seen drops it once the guide has been opened.
    await db.prepare("UPDATE users SET tour_progress = '{\"gs_offer\": true}'::jsonb WHERE id = ?").run(req.session.userId);
    res.json({ success: true });
  } catch (e) {
    console.error('tour-reset error:', e.message);
    res.status(500).json({ error: 'Could not clear' });
  }
});

// v3.4.75 -- TD-1105. BRAND THEME on the Account page (Ian, 2026-11-06: everyone, and customers switch
// themselves). GET says which brands this person may pick and which one the account is on; PUT saves a pick
// to users.home_brand. Both bind req.session.userId only, so nobody can change another account.
// The PUT also updates the brand cached in the session (services/brands.js reads home_brand once per
// sign-in), so the next page load shows the new brand without signing out.
router.get('/brand', async function (req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const brands = require('../services/brands');
    const db = await getDb();
    const u = await db.prepare('SELECT home_brand FROM users WHERE id = ?').get(req.session.userId);
    res.json(brands.choicesFor(req, u && u.home_brand));
  } catch (e) {
    console.error('Brand read error:', e.message);
    res.json({ show: false });
  }
});
router.put('/brand', async function (req, res) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const brands = require('../services/brands');
    const key = String((req.body && req.body.brand) || '').trim().toLowerCase();
    if (!brands.canChoose(req, key)) return res.status(400).json({ error: 'That look is not available.' });
    const db = await getDb();
    const now = new Date().toISOString();
    await db.prepare('UPDATE users SET home_brand=?, edited_at=?, edited_by=? WHERE id=?').run(key, now, req.session.userId, req.session.userId);
    req.session.brand = key;
    req.session.brandUid = req.session.userId;
    res.json(Object.assign({ success: true }, brands.choicesFor(req, key)));
  } catch (e) {
    console.error('Brand save error:', e.message);
    res.json({ error: 'Could not save your choice right now.' });
  }
});

module.exports = router;
