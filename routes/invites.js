// Phase 3 multi-user — invite creation, landing, acceptance.
//
// Design (locked in V3 handoff doc Section 15):
// - Each invite binds to a specific PC the invitee will own
// - 7-day expiration, single-use
// - DM provides invitee email at creation; stored as email_hint for the
//   landing page + welcome email. NOT enforced — forwarded links work.
// - Creating a new invite to the same (campaign, email) auto-revokes
//   any prior unused invite to that pair
// - Only PCs invitable (NPCs are DM-controlled)
// - Non-Chronicle users can be invited: invite_token passed to register
//   endpoint auto-accepts post-signup

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { getDb } = require('../database/db');
const { requireAuth, verifyCampaignDM, verifyCampaignMember, getCampaignRole } = require('../middleware/auth');
const { sendInviteEmail, sendJoinNotificationEmail, sendPlayerJoinedWelcomeEmail } = require('./email');
const { grantSignupBonus } = require('./tokens');
const { isPaidTier, ownTier, memberCapState, memberCapMessage, rowIsPaid } = require('../middleware/tiers');   // v3.2.45 members cap (TD-1007)

const INVITE_TTL_DAYS = 7;

// Generate a URL-safe single-use token. 32 random bytes → 43-char base64url.
function newInviteToken() {
  return crypto.randomBytes(32).toString('base64url');
}

// Compute expiry timestamp as ISO string.
function inviteExpiresAt() {
  const d = new Date();
  d.setDate(d.getDate() + INVITE_TTL_DAYS);
  return d.toISOString();
}

// POST /api/campaigns/:campaignId/invites
// DM-only. Body: { email, character_id?, character_name?, character_class? }
// Character is OPTIONAL: character_id (existing unclaimed PC), character_name
// (creates a stub PC), or neither (campaign access only, no character).
router.post('/campaigns/:campaignId/invites', requireAuth, verifyCampaignDM, async function(req, res) {
  // Inviting players is a paid feature -- Free Trial campaigns are single-player.
  // Enforced server-side so the client intercept can't be bypassed.
  try {
    const _idb = await getDb();
    // v3.0.919 -- TD-780 Push 3. ownTier, so a trial user holding a live pass may invite.
    const _iu = await _idb.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE id = ?').get(req.session.userId);
    if (_iu && ownTier(_iu) === 'trial') {
      return res.status(403).json({ error: 'Inviting players is a paid feature. Upgrade to a paid plan to invite your table.' });
    }
  } catch (e) { /* lookup failure -> fall through */ }
  const { email, character_id, character_name, character_class } = req.body || {};
  if (!email || typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({ error: 'Email is required' });
  }
  const campaignId = parseInt(req.params.campaignId, 10);
  const normalizedEmail = email.trim().toLowerCase();
  const db = await getDb();

  // v3.2.45 -- TD-1007. THE MEMBERS CAP. Checked before anything is written (no stub character, no revoke).
  // Someone already on a paid plan of their own never counts, so they can always be invited.
  try {
    const invitee = await db.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE LOWER(email) = ?').get(normalizedEmail);
    if (!rowIsPaid(invitee)) {
      const st = await memberCapState(db, campaignId, { excludeEmail: normalizedEmail });
      if (st.full) return res.status(403).json({ error: memberCapMessage(st), code: 'MEMBER_CAP', cap: st.cap, used: st.used });
    }
  } catch (e) { console.error('members cap check (invite):', e.message); return res.status(500).json({ error: 'Could not check the campaign size. Please try again.' }); }

  // Resolve the target character — either existing or new stub.
  let targetCharacterId = character_id ? parseInt(character_id, 10) : null;

  if (targetCharacterId) {
    // Verify the character belongs to this campaign, is a PC, and isn't
    // already claimed by another player.
    const ch = await db.prepare(
      'SELECT id, campaign_id, is_npc, owner_user_id FROM characters WHERE id = ?'
    ).get(targetCharacterId);
    if (!ch || ch.campaign_id !== campaignId) {
      return res.status(404).json({ error: 'Character not found in this campaign' });
    }
    if (ch.is_npc) {
      return res.status(400).json({ error: 'NPCs cannot be invited — invites are for PCs only' });
    }
    if (ch.owner_user_id) {
      return res.status(400).json({ error: 'That character already has a player' });
    }
  } else if (character_name && character_name.trim()) {
    // Create a stub PC awaiting claim. Marked is_claimed=false so the
    // Characters tab can show it as "awaiting invitee" in Deploy 2.
    // Note: the characters table column for character class is 'cls'
    // (not 'class' — 'class' is a reserved word in many SQL dialects).
    // `created_by` is NOT NULL on the characters table — we stamp the
    // DM who's creating the invite as the character's creator.
    const now = new Date().toISOString();
    const stubName = character_name.trim();
    const stubClass = (character_class || '').trim();
    const ins = await db.prepare(
      'INSERT INTO characters (campaign_id, name, cls, is_npc, is_claimed, owner_user_id, created_by, created_at) ' +
      'VALUES (?, ?, ?, false, false, NULL, ?, ?)'
    ).run(campaignId, stubName, stubClass, req.session.userId, now);
    targetCharacterId = ins.lastInsertRowid;
  }

  // Auto-revoke any prior unused invite to the same (campaign, email).
  // We mark them used_at = now (consumed) and leave used_by NULL — the
  // combination (used_at IS NOT NULL AND used_by IS NULL) means
  // "revoked / superseded by new invite," vs (used_at IS NOT NULL AND
  // used_by IS NOT NULL) which means "genuinely accepted by user N."
  // This sidesteps needing a sentinel value (we tried -1 originally,
  // but used_by is a FK to users.id and -1 doesn't exist there). Future
  // improvement if more states need distinguishing: a dedicated
  // revoked_at column.
  await db.prepare(
    'UPDATE campaign_invites SET used_at = ?, used_by = NULL ' +
    'WHERE campaign_id = ? AND LOWER(email_hint) = ? AND used_at IS NULL'
  ).run(new Date().toISOString(), campaignId, normalizedEmail);

  const token = newInviteToken();
  const expires = inviteExpiresAt();
  const result = await db.prepare(
    'INSERT INTO campaign_invites (token, campaign_id, character_id, role, email_hint, created_by, expires_at) ' +
    "VALUES (?, ?, ?, 'player', ?, ?, ?)"
  ).run(token, campaignId, targetCharacterId, normalizedEmail, req.session.userId, expires);

  // Build the URL the DM can copy. APP_URL is the canonical origin (set
  // per environment). Falls back to the request's host as a last resort.
  const base = process.env.APP_URL || ('https://' + req.get('host'));
  const url = base.replace(/\/$/, '') + '/invite/' + token;

  // Phase 3 Deploy 3 — also email the invitee. Look up the campaign name
  // and DM name for the email body. Email is non-fatal (sendInviteEmail
  // logs but doesn't throw). The frontend still shows the copyable URL
  // as a backup; the email is the new normal flow.
  let emailSent = false;
  try {
    const ctx = await db.prepare(
      'SELECT c.name AS campaign_name, u.name AS dm_name ' +
      'FROM campaigns c JOIN users u ON u.id = ? WHERE c.id = ?'
    ).get(req.session.userId, campaignId);
    let charInfo = null;
    if (targetCharacterId) {
      charInfo = await db.prepare(
        'SELECT name, cls FROM characters WHERE id = ?'
      ).get(targetCharacterId);
    }
    if (ctx && ctx.campaign_name) {
      await sendInviteEmail({
        to_email: normalizedEmail,
        dm_name: ctx.dm_name || 'Your Story Master',
        campaign_name: ctx.campaign_name,
        character_name: charInfo ? charInfo.name : null,
        character_class: charInfo ? charInfo.cls : null,
        invite_url: url,
        expires_at: expires,
        brand_user_id: req.session.userId   // v3.8.87: the email speaks the inviter's brand
      });
      emailSent = true;
    }
  } catch (e) {
    console.error('Invite email dispatch error:', e.message);
  }

  res.json({
    id: result.lastInsertRowid,
    token: token,
    url: url,
    expires_at: expires,
    character_id: targetCharacterId,
    email_hint: normalizedEmail,
    email_sent: emailSent
  });
});

// GET /api/invites/:token
// PUBLIC — no auth required. Returns invite metadata for the landing
// page so unauthenticated visitors can see what they're being invited
// to. Returns errors for expired, used, or invalid tokens.
router.get('/invites/:token', async function(req, res) {
  const db = await getDb();
  const row = await db.prepare(
    'SELECT i.token, i.campaign_id, i.character_id, i.role, i.email_hint, i.expires_at, i.used_at, ' +
    'c.name AS campaign_name, ' +
    'ch.name AS character_name, ch.cls AS character_class, ' +
    'u.name AS created_by_name ' +
    'FROM campaign_invites i ' +
    'JOIN campaigns c ON i.campaign_id = c.id ' +
    'LEFT JOIN characters ch ON i.character_id = ch.id ' +
    'JOIN users u ON i.created_by = u.id ' +
    'WHERE i.token = ?'
  ).get(req.params.token);

  if (!row) return res.status(404).json({ error: 'INVALID', message: 'Invitation not found' });
  if (row.used_at) return res.status(410).json({ error: 'USED', message: 'This invitation has already been used or revoked' });
  if (new Date(row.expires_at) < new Date()) {
    return res.status(410).json({ error: 'EXPIRED', message: 'This invitation has expired' });
  }

  res.json({
    token: row.token,
    campaign_name: row.campaign_name,
    character_name: row.character_name,
    character_class: row.character_class,
    role: row.role,
    invited_by: row.created_by_name,
    email_hint: row.email_hint,
    expires_at: row.expires_at
  });
});

// POST /api/invites/:token/accept
// Requires auth (the user accepting). Validates the invite, creates the
// campaign_members row, sets character ownership, marks invite used.
// v3.8.93 -- OPEN INVITES INSIDE THE APP (Ian, 2026-12-06: "if someone logs in without accepting an open invite... you get the
// option inside the app to accept it"). The signed-in person's own open invites: sent to their email, not accepted or
// cancelled, not expired, not declined in the app, and for a story they are not already in. Newest per story.
router.get('/me/invites', requireAuth, async function(req, res) {
  try {
    const db = await getDb();
    const me = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
    const em = ((me && me.email) || '').trim().toLowerCase();
    if (!em) return res.json({ invites: [] });
    const rows = await db.prepare(
      'SELECT i.token, i.campaign_id, i.expires_at, c.name AS campaign_name, u.name AS inviter_name, ch.name AS character_name ' +
      'FROM campaign_invites i JOIN campaigns c ON c.id = i.campaign_id ' +
      'LEFT JOIN users u ON u.id = i.created_by LEFT JOIN characters ch ON ch.id = i.character_id ' +
      'WHERE LOWER(i.email_hint) = ? AND i.used_at IS NULL AND i.dismissed_at IS NULL ' +
      'AND NOT EXISTS (SELECT 1 FROM campaign_members m WHERE m.campaign_id = i.campaign_id AND m.user_id = ?) ' +
      'ORDER BY i.id DESC'
    ).all(em, req.session.userId);
    const now = Date.now(); const seen = {}; const out = [];
    (rows || []).forEach(function (r) {
      if (!r.expires_at || new Date(r.expires_at).getTime() <= now || seen[r.campaign_id]) return;
      seen[r.campaign_id] = true;
      out.push({ token: r.token, campaign_id: r.campaign_id, campaign_name: r.campaign_name || '', inviter_name: r.inviter_name || '', character_name: r.character_name || '' });
    });
    res.json({ invites: out });
  } catch (e) {
    console.error('my invites:', e.message);
    res.json({ invites: [] });
  }
});
// Decline in the app (Ian: "Decline... with a Are you sure? and with a... you can always reaccept from the email"). Hides
// it in the app only: the invite stays open, so its email link still works until it expires or the Story Master cancels it.
router.post('/invites/:token/dismiss', requireAuth, async function(req, res) {
  try {
    const db = await getDb();
    const inv = await db.prepare('SELECT id, email_hint, used_at FROM campaign_invites WHERE token = ?').get(req.params.token);
    if (!inv) return res.status(404).json({ error: 'INVALID' });
    const me = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
    const em = ((me && me.email) || '').trim().toLowerCase();
    if (!em || (inv.email_hint || '').trim().toLowerCase() !== em) return res.status(403).json({ error: 'NOT_YOURS' });
    await db.prepare('UPDATE campaign_invites SET dismissed_at = ? WHERE id = ?').run(new Date().toISOString(), inv.id);
    res.json({ success: true });
  } catch (e) {
    console.error('dismiss invite:', e.message);
    res.status(500).json({ error: 'Could not decline the invitation. Please try again.' });
  }
});

router.post('/invites/:token/accept', requireAuth, async function(req, res) {
  const db = await getDb();
  const invite = await db.prepare(
    'SELECT * FROM campaign_invites WHERE token = ?'
  ).get(req.params.token);
  if (!invite) return res.status(404).json({ error: 'INVALID' });
  if (invite.used_at) return res.status(410).json({ error: 'USED' });
  if (new Date(invite.expires_at) < new Date()) return res.status(410).json({ error: 'EXPIRED' });

  // Bind the invite to the address it was sent to: the logged-in account's email
  // must match the invite's email_hint. Without this, a user signed in as a
  // different account could claim an invitation meant for someone else.
  const acceptingUser = await db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId);
  const _inviteEmail = (invite.email_hint || '').trim().toLowerCase();
  const _userEmail = ((acceptingUser && acceptingUser.email) || '').trim().toLowerCase();
  if (_inviteEmail && _userEmail && _inviteEmail !== _userEmail) {
    return res.status(403).json({
      error: 'EMAIL_MISMATCH',
      message: 'This invitation was sent to ' + invite.email_hint + ', but you are signed in as ' + acceptingUser.email + '. Please sign in with ' + invite.email_hint + ' to accept it.',
      invited_email: invite.email_hint
    });
  }

  // Reject if the accepting user is already a member of this campaign.
  // This prevents weird states (e.g. a DM accepting their own invite
  // would otherwise demote themselves to player, or stack memberships).
  const existing = await getCampaignRole(req.session.userId, invite.campaign_id);
  if (existing) {
    return res.status(409).json({ error: 'ALREADY_MEMBER', message: 'You are already in this campaign' });
  }

  // v3.2.45 -- TD-1007. THE MEMBERS CAP, AT THE DOOR. An invite held its place when it was sent, so this only bites
  // when the campaign filled up some other way (the Story Master's plan changed, or invites from before the cap).
  // Someone on a paid plan of their own always gets in. The invite stays unused, so it works once there is room.
  try {
    const me = await db.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE id = ?').get(req.session.userId);
    if (!rowIsPaid(me)) {
      const st = await memberCapState(db, invite.campaign_id, { excludeInviteId: invite.id });
      if (st.cap !== null && st.freeMembers >= st.cap) {
        return res.status(403).json({ error: 'CAMPAIGN_FULL', message: 'This campaign is full right now. Ask the Story Master to make room, or join from an account with its own paid plan.' });
      }
    }
  } catch (e) { console.error('members cap check (accept):', e.message); return res.status(500).json({ error: 'CAP_CHECK', message: 'Could not check the campaign size. Please try again.' }); }

  // Create the membership row.
  await db.prepare(
    'INSERT INTO campaign_members (campaign_id, user_id, role) VALUES (?, ?, ?) ' +
    'ON CONFLICT (campaign_id, user_id) DO NOTHING'
  ).run(invite.campaign_id, req.session.userId, invite.role);

  // Claim the character: set ownership, flip is_claimed to true.
  if (invite.character_id) {
    await db.prepare(
      'UPDATE characters SET owner_user_id = ?, is_claimed = true WHERE id = ?'
    ).run(req.session.userId, invite.character_id);
  }

  // Mark the invite consumed.
  await db.prepare(
    'UPDATE campaign_invites SET used_at = ?, used_by = ? WHERE id = ?'
  ).run(new Date().toISOString(), req.session.userId, invite.id);

  // Signup bonus: credit the Story Master for this unique joiner (existing
  // subscribers included). Non-fatal. grantedBonus drives the "you earned X
  // free tokens" line in the join-notification email below.
  let grantedBonus = 0;
  try {
    grantedBonus = await grantSignupBonus(invite.created_by, req.session.userId, { campaignId: invite.campaign_id, source: 'invite_accept:' + invite.id });
  } catch (bonusErr) {
    console.error('Signup-bonus grant failed (non-fatal):', bonusErr.message);
  }

  // Phase 3 Deploy 3 — fire the two join-lifecycle emails:
  // 1. notify the DM that the invitee accepted
  // 2. send the new player a welcome email
  // Both are non-fatal — failures are logged but never break accept.
  try {
    const ctx = await db.prepare(
      'SELECT c.name AS campaign_name, dm.email AS dm_email, dm.name AS dm_name, ' +
      'p.email AS player_email, p.name AS player_name ' +
      'FROM campaigns c ' +
      'JOIN users dm ON dm.id = ? ' +
      'JOIN users p ON p.id = ? ' +
      'WHERE c.id = ?'
    ).get(invite.created_by, req.session.userId, invite.campaign_id);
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
        player_name: ctx.player_name || 'Player',
        player_email: ctx.player_email || '',
        campaign_name: ctx.campaign_name,
        character_name: charInfo ? charInfo.name : null,
        character_class: charInfo ? charInfo.cls : null,
        campaign_url: campaignUrl,
        bonus_tokens: grantedBonus
      });
      await sendPlayerJoinedWelcomeEmail({
        player_email: ctx.player_email,
        player_name: ctx.player_name || 'Adventurer',
        dm_name: ctx.dm_name || 'your Story Master',
        brand_email: ctx.dm_email,   // v3.8.87: the story owner's brand
        campaign_name: ctx.campaign_name,
        character_name: charInfo ? charInfo.name : null,
        character_class: charInfo ? charInfo.cls : null,
        campaign_url: campaignUrl
      });
    }
  } catch (e) {
    console.error('Join-lifecycle email error:', e.message);
  }

  res.json({
    success: true,
    campaign_id: invite.campaign_id,
    character_id: invite.character_id
  });
});

// DELETE /api/campaigns/:campaignId/invites/:inviteId
// DM-only. Revokes a pending invite. Deploy 2 will use this from the
// Members tab "pending invites" list. For Deploy 1 it exists so that
// revocation logic is testable.
router.delete('/campaigns/:campaignId/invites/:inviteId', requireAuth, verifyCampaignDM, async function(req, res) {
  const db = await getDb();
  const inviteId = parseInt(req.params.inviteId, 10);
  const campaignId = parseInt(req.params.campaignId, 10);
  const inv = await db.prepare(
    'SELECT id, campaign_id, used_at FROM campaign_invites WHERE id = ?'
  ).get(inviteId);
  if (!inv || inv.campaign_id !== campaignId) {
    return res.status(404).json({ error: 'Invite not found' });
  }
  if (inv.used_at) return res.status(409).json({ error: 'Already used or revoked' });
  // Revoked invites have used_at set but used_by NULL — see comment on
  // the auto-revoke logic above for the rationale.
  await db.prepare(
    'UPDATE campaign_invites SET used_at = ?, used_by = NULL WHERE id = ?'
  ).run(new Date().toISOString(), inviteId);
  res.json({ success: true });
});

// ============================================================
// PHASE 3 DEPLOY 2 — Members tab endpoints
// ============================================================

// GET /api/campaigns/:campaignId/members
// Any member of the campaign can see who else is in it. Players can
// view the Members tab read-only; the .dm-only convention hides the
// action menus on the frontend.
//
// Returns one row per member with the fields the UI needs to render
// the list: identity, role, character owned (if any), joined date.
router.get('/campaigns/:campaignId/members', requireAuth, verifyCampaignMember, async function(req, res) {
  const db = await getDb();
  try {
    const members = await db.prepare(
      'SELECT cm.user_id, cm.role, cm.joined_at, ' +
      'u.name AS user_name, u.email AS user_email, ' +
      'ch.id AS character_id, ch.name AS character_name, ch.cls AS character_class, ' +
      'ch.canonical_reference_url AS character_image, ch.image_portrait AS character_portrait ' +
      'FROM campaign_members cm ' +
      'JOIN users u ON u.id = cm.user_id ' +
      'LEFT JOIN characters ch ON ch.owner_user_id = cm.user_id AND ch.campaign_id = cm.campaign_id ' +
      'WHERE cm.campaign_id = ? ' +
      "ORDER BY CASE cm.role WHEN 'dm' THEN 0 ELSE 1 END, cm.joined_at ASC"
    ).all(req.params.campaignId);
    res.json(members);
  } catch (e) {
    console.error('members list error:', e.message);
    res.status(500).json({ error: 'Could not load members' });
  }
});

// DELETE /api/campaigns/:campaignId/members/:userId
// DM-only. Remove a player from the campaign. Side effects:
// - delete the campaign_members row
// - any character they owned in this campaign: owner_user_id → NULL,
//   is_claimed → false (so the character is available for re-invite)
// - pending invites for that user's email are left alone (DM may have
//   sent other invites to the same email for different characters)
// - the user's tokens and image_generations rows are user-level and stay
//
// The DM cannot remove themselves. A second DM removing the first is
// not possible today (one-DM-per-campaign) — we'd revisit if that ever
// changes.
router.delete('/campaigns/:campaignId/members/:userId', requireAuth, verifyCampaignDM, async function(req, res) {
  const db = await getDb();
  const campaignId = parseInt(req.params.campaignId, 10);
  const targetUserId = parseInt(req.params.userId, 10);

  if (targetUserId === req.session.userId) {
    return res.status(400).json({ error: 'You cannot remove yourself from the campaign' });
  }

  // Confirm the target is actually a member of this campaign.
  const member = await db.prepare(
    'SELECT user_id, role FROM campaign_members WHERE campaign_id = ? AND user_id = ?'
  ).get(campaignId, targetUserId);
  if (!member) return res.status(404).json({ error: 'Member not found in this campaign' });
  if (member.role === 'dm') {
    return res.status(400).json({ error: 'Cannot remove the Story Master' });
  }

  // Release any characters they owned in this campaign.
  await db.prepare(
    'UPDATE characters SET owner_user_id = NULL, is_claimed = false WHERE campaign_id = ? AND owner_user_id = ?'
  ).run(campaignId, targetUserId);

  // Drop the membership row.
  await db.prepare(
    'DELETE FROM campaign_members WHERE campaign_id = ? AND user_id = ?'
  ).run(campaignId, targetUserId);

  res.json({ success: true });
});

// POST /api/campaigns/:campaignId/members/:userId/make-dm
// DM-only. Hands the Story Master role to an existing PLAYER of the
// campaign: the target is promoted to 'dm' and the current DM is demoted
// to 'player' (they remain in the campaign). One DM per campaign is
// preserved -- this is a swap, not an add. The campaign is stamped as
// inherited (inherited_at + inherited_from_user_id) for the tier-limit
// exemption + provenance. Only the current Story Master can do this
// (enforced by verifyCampaignDM).
router.post('/campaigns/:campaignId/members/:userId/make-dm', requireAuth, verifyCampaignDM, async function(req, res) {
  const db = await getDb();
  const campaignId = parseInt(req.params.campaignId, 10);
  const targetUserId = parseInt(req.params.userId, 10);
  const currentDmId = req.session.userId;

  if (targetUserId === currentDmId) {
    return res.status(400).json({ error: 'You are already the Story Master' });
  }

  const target = await db.prepare(
    'SELECT user_id, role FROM campaign_members WHERE campaign_id = ? AND user_id = ?'
  ).get(campaignId, targetUserId);
  if (!target) return res.status(404).json({ error: 'That player is not a member of this campaign' });
  if (target.role === 'dm') return res.status(400).json({ error: 'That member is already the Story Master' });

  // Paywall guard: the incoming Story Master must hold a campaign-capable paid
  // tier (Silver+). A Free Trial or Copper user would inherit a campaign they
  // cannot extend -- checkSessionLimit hard-blocks Copper -- so block the
  // handoff here rather than leave them with a half-dead campaign.
  // v3.0.919 -- TD-780 Push 3. A live pass is a campaign-capable plan, so it qualifies to
  // receive a handoff. The reasoning above is about whether the incoming Story Master can
  // EXTEND the campaign, and a pass holder can.
  const targetUser = await db.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE id = ?').get(targetUserId);
  if (!targetUser || !isPaidTier(ownTier(targetUser))) {
    return res.status(403).json({
      error: 'The new Story Master needs a Silver plan or higher. Ask them to upgrade before you hand off.',
      code: 'SM_NOT_PAID'
    });
  }

  // Swap roles: demote the current DM to player, promote the target to dm.
  await db.prepare(
    "UPDATE campaign_members SET role = 'player' WHERE campaign_id = ? AND user_id = ?"
  ).run(campaignId, currentDmId);
  await db.prepare(
    "UPDATE campaign_members SET role = 'dm' WHERE campaign_id = ? AND user_id = ?"
  ).run(campaignId, targetUserId);

  // Reconcile the canonical (role='dm') fork of every session so the new
  // Story Master's version becomes canonical and the old SM's stays intact
  // as a regular player version. Per session:
  //   - new SM already has a fork  -> flip roles (their fork becomes
  //     canonical; carry the old canonical's player_access_status so the
  //     session's player-visibility / lock state doesn't regress). The old
  //     canonical becomes a 'player' version the old SM keeps.
  //   - new SM has no fork here    -> hand them the existing canonical by
  //     reassigning its owner (collision-free: UNIQUE(session_id,user_id)
  //     can't trip because the new SM has no fork for this session yet).
  // Lazy player forks mean the no-fork branch is the common path. Done as a
  // per-session loop (not clever set-SQL) to stay correct across the
  // Postgres + SQLite wrappers and to preserve each fork's status exactly.
  const sessRows = await db.prepare('SELECT id FROM sessions WHERE campaign_id = ?').all(campaignId);
  for (const sRow of sessRows) {
    const sid = sRow.id;
    const oldFork = await db.prepare(
      "SELECT id, player_access_status FROM session_forks WHERE session_id = ? AND role = 'dm'"
    ).get(sid);
    if (!oldFork) continue; // no canonical yet -> nothing to transfer
    const newFork = await db.prepare(
      'SELECT id FROM session_forks WHERE session_id = ? AND user_id = ? ORDER BY id ASC'
    ).get(sid, targetUserId);
    if (newFork) {
      await db.prepare("UPDATE session_forks SET role = 'player' WHERE id = ?").run(oldFork.id);
      await db.prepare(
        "UPDATE session_forks SET role = 'dm', player_access_status = ? WHERE id = ?"
      ).run(oldFork.player_access_status, newFork.id);
    } else {
      await db.prepare('UPDATE session_forks SET user_id = ? WHERE id = ?').run(targetUserId, oldFork.id);
    }
  }

  // Stamp the campaign as inherited (provenance + tier-limit exemption hook).
  await db.prepare(
    'UPDATE campaigns SET inherited_at = ?, inherited_from_user_id = ? WHERE id = ?'
  ).run(new Date().toISOString(), currentDmId, campaignId);

  res.json({ success: true, new_dm_user_id: targetUserId });
});

// GET /api/campaigns/:campaignId/member-cap
// v3.2.45 -- TD-1007. The Story Master's "Members not on a paid plan: 4 of 10" line on the Members screen.
router.get('/campaigns/:campaignId/member-cap', requireAuth, verifyCampaignDM, async function(req, res) {
  try {
    const db = await getDb();
    const st = await memberCapState(db, parseInt(req.params.campaignId, 10), {});
    res.json({ cap: st.cap, used: st.used, free_members: st.freeMembers, pending: st.pendingFree, paid_members: st.paidMembers, full: st.full, plan: st.tierName });
  } catch (e) {
    console.error('member-cap error:', e.message);
    res.status(500).json({ error: 'Could not read the campaign size' });
  }
});

// GET /api/campaigns/:campaignId/invites
// Any member can see pending invites (per design decision May 30 2026:
// players see the list so they can anticipate who else is joining; the
// privacy implication of exposing invitee emails is accepted for now).
// Action endpoints (revoke, reactivate, create) stay DM-only — players
// see the list but can't act on it.
// "Pending" = no used_at set (not consumed and not revoked). Both
// active AND expired-but-not-revoked invites are returned — the UI
// shows "expires in X days" or an "expired" tag distinctly.
router.get('/campaigns/:campaignId/invites', requireAuth, verifyCampaignMember, async function(req, res) {
  const db = await getDb();
  try {
    const invites = await db.prepare(
      'SELECT i.id, i.token, i.email_hint, i.expires_at, i.created_at, ' +
      'ch.id AS character_id, ch.name AS character_name, ch.cls AS character_class ' +
      'FROM campaign_invites i ' +
      'LEFT JOIN characters ch ON ch.id = i.character_id ' +
      'WHERE i.campaign_id = ? AND i.used_at IS NULL ' +
      'ORDER BY i.created_at DESC'
    ).all(req.params.campaignId);

    const base = process.env.APP_URL || ('https://' + req.get('host'));
    const baseTrimmed = base.replace(/\/$/, '');
    const now = new Date();
    const enriched = invites.map(function(i) {
      const exp = new Date(i.expires_at);
      const expired = exp < now;
      return {
        id: i.id,
        token: i.token,
        url: baseTrimmed + '/invite/' + i.token,
        email_hint: i.email_hint,
        character_id: i.character_id,
        character_name: i.character_name,
        character_class: i.character_class,
        expires_at: i.expires_at,
        created_at: i.created_at,
        expired: expired
      };
    });
    res.json(enriched);
  } catch (e) {
    console.error('invites list error:', e.message);
    res.status(500).json({ error: 'Could not load invites' });
  }
});

// POST /api/campaigns/:campaignId/invites/:inviteId/reactivate
// DM-only. Silently bumps expires_at to now + 7 days. Used when the DM
// hits Copy link on an expired invite — same token survives, link is
// usable again. The token never changes (so any old URL the DM shared
// via Discord/email still works after reactivation). Also re-sends the
// invite email since reactivation is effectively a "ping again" gesture.
router.post('/campaigns/:campaignId/invites/:inviteId/reactivate', requireAuth, verifyCampaignDM, async function(req, res) {
  const db = await getDb();
  const inviteId = parseInt(req.params.inviteId, 10);
  const campaignId = parseInt(req.params.campaignId, 10);
  const inv = await db.prepare(
    'SELECT id, campaign_id, used_at, token, email_hint, character_id FROM campaign_invites WHERE id = ?'
  ).get(inviteId);
  if (!inv || inv.campaign_id !== campaignId) {
    return res.status(404).json({ error: 'Invite not found' });
  }
  if (inv.used_at) {
    return res.status(409).json({ error: 'This invite has been used or revoked — create a new one' });
  }
  // v3.2.45 -- TD-1007. An expired invite holds no place, so bringing it back must fit under the cap.
  try {
    const invitee = await db.prepare('SELECT tier, pass_tier, pass_expires_at FROM users WHERE LOWER(email) = ?').get(String(inv.email_hint || '').trim().toLowerCase());
    if (!rowIsPaid(invitee)) {
      const st = await memberCapState(db, campaignId, { excludeInviteId: inv.id });
      if (st.full) return res.status(403).json({ error: memberCapMessage(st), code: 'MEMBER_CAP', cap: st.cap, used: st.used });
    }
  } catch (e) { console.error('members cap check (reactivate):', e.message); return res.status(500).json({ error: 'Could not check the campaign size. Please try again.' }); }
  const newExpiry = inviteExpiresAt();
  await db.prepare(
    'UPDATE campaign_invites SET expires_at = ? WHERE id = ?'
  ).run(newExpiry, inviteId);

  // Re-send the invite email — non-fatal.
  try {
    const ctx = await db.prepare(
      'SELECT c.name AS campaign_name, u.name AS dm_name ' +
      'FROM campaigns c JOIN users u ON u.id = ? WHERE c.id = ?'
    ).get(req.session.userId, campaignId);
    let charInfo = null;
    if (inv.character_id) {
      charInfo = await db.prepare(
        'SELECT name, cls FROM characters WHERE id = ?'
      ).get(inv.character_id);
    }
    if (ctx && ctx.campaign_name && inv.email_hint) {
      const base = process.env.APP_URL || ('https://' + req.get('host'));
      const inviteUrl = base.replace(/\/$/, '') + '/invite/' + inv.token;
      await sendInviteEmail({
        to_email: inv.email_hint,
        dm_name: ctx.dm_name || 'Your Story Master',
        campaign_name: ctx.campaign_name,
        character_name: charInfo ? charInfo.name : null,
        character_class: charInfo ? charInfo.cls : null,
        invite_url: inviteUrl,
        expires_at: newExpiry,
        brand_user_id: req.session.userId   // v3.8.87
      });
    }
  } catch (e) {
    console.error('Reactivate email error:', e.message);
  }

  res.json({ success: true, expires_at: newExpiry, token: inv.token });
});

module.exports = router;
