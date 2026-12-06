const express = require('express');
const router = express.Router();
const { getDb } = require('../database/db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const crypto = require('crypto');
// v3.4.60 -- two brands: email colors come from the brand's theme sheet (public/css/themes/campaignia.css), read once at start-up.
// Email programs ignore CSS var(), so the server writes the actual color into each email.
const TC = require('../services/themeColors');
const EMAIL_ASSET_BASE = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '') + '/images';
// Point at OUR font sheet, not Google's. Most mail clients strip webfonts entirely, so this is not
// about reliability -- it is about not handing a third party a request every time someone opens an
// email from us, when we already serve the same files ourselves. The stylesheet has full fallbacks,
// so a client that ignores it is unaffected.
const EMAIL_FONT_CSS = (process.env.APP_URL || 'https://campaignia.com').replace(/\/$/, '') + '/css/fonts.css';

// ============================================================
// EMAIL SERVICE
// ============================================================

async function sendEmail(to, subject, html, opts) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('RESEND_API_KEY not set');
    throw new Error('Email service not configured');
  }

  const { Resend } = require('resend');
  const resend = new Resend(apiKey);

  const fromEmail = process.env.FROM_EMAIL || 'noreply@campaignia.com';

  // v3.4.79 -- TD-1105. Brand words: an email to an account on Story says story/chapter where the template says
  // campaign/session (services/brands.js emailBrand, swapText, swapHtml). The sender stays Campaignia. People's
  // own words are wrapped by keep() where they are put in, and every marker is stripped here on every brand.
  // opts.noWords: messages written by people (the Guild) and reports to support are sent exactly as given.
  var _subject = subject, _html = html; var _ident = null;   // v3.8.83
  try {
    var _B = require('../services/brands');
    var _bk = (opts && opts.noWords) ? null : ((opts && opts.brand !== undefined) ? opts.brand : await _B.emailBrand(getDb, to));   // v3.8.87: a caller may name the brand (an invitee may have no account yet)
    if (_bk) { _subject = _B.swapText(_bk, _subject); _html = _B.swapHtml(_bk, _html); _html = _B.emailLook(_bk, _html); }   // v3.4.82: and the brand's colors
    if (_bk && _B.EMAIL_IDENTITY && _B.EMAIL_IDENTITY[_bk]) { _ident = _B.EMAIL_IDENTITY[_bk]; _subject = _B.brandEmailText(_bk, _subject); _html = _B.brandEmailHtml(_bk, _html); }   // v3.8.83: the brand's name, sender and links
  } catch (_be) { console.error('[brand words] email: ' + (_be && _be.message || _be)); }
  if (_subject != null) _subject = String(_subject).replace(/[\u0001\u0002]/g, '');
  if (_html != null) _html = String(_html).replace(/[\u0001\u0002]/g, '');

  const payload = {
    from: _ident ? (_ident.name + ' <' + _ident.from + '>') : ('Campaignia <' + fromEmail + '>'),   // v3.8.83: a Rememoir account's mail comes from rememoir.com
    to: to,
    subject: _subject,
    html: _html
  };
  if (opts && opts.bcc) payload.bcc = opts.bcc;
  if (opts && opts.replyTo) payload.replyTo = opts.replyTo;   // v3.3.06: the Resend SDK reads replyTo and drops reply_to, so every reply went to FROM_EMAIL
  if (_ident && !(opts && opts.replyTo)) payload.replyTo = _ident.replyTo;   // v3.8.83
  const { data, error } = await resend.emails.send(payload);

  if (error) throw new Error(error.message);
  return data;
}

function passwordResetHTML(name, resetUrl) {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet">
  <style>
    body { font-family: Georgia, serif; background: ${TC['panel']}; color: ${TC['accent-pale']}; margin: 0; padding: 0; }
    .container { max-width: 520px; margin: 40px auto; background: ${TC['page-bg']}; border: 2px solid #000000; border-radius: 0; overflow: hidden; }
    .header { background: ${TC['page-bg']}; padding: 32px; text-align: center; border-bottom: 1px solid rgba(${TC['accent-rgb']},0.2); }
    .logo { font-family: 'Cinzel', Georgia, serif; font-size: 26px; font-weight: 700; color: ${TC['accent']}; letter-spacing: 4px; vertical-align: middle; }
    .body { padding: 32px; }
    .title { font-size: 20px; color: ${TC['accent']}; margin-bottom: 12px; }
    .text { font-size: 14px; line-height: 1.7; color: ${TC['accent-pale']}; margin-bottom: 20px; }
    .btn { display: inline-block; padding: 14px 32px; background: ${TC['button-cta']}; color: ${TC['on-panel']}; text-decoration: none; border-radius:0; font-weight: 700; font-size: 14px; letter-spacing: 1px; }
    .footer { padding: 20px 32px; border-top: 1px solid rgba(${TC['accent-rgb']},0.15); font-size: 12px; color: rgba(${TC['accent-rgb']},0.4); text-align: center; }
    .divider { width: 40px; height: 1px; background: rgba(${TC['accent-rgb']},0.4); margin: 16px auto; }
  </style>
</head>
<body>
  <div class="container">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div class="body">
      <div class="title">Password Reset Request</div>
      <div class="text">Greetings, ${name}.</div>
      <div class="text">We received a request to reset the password for your Campaignia account. Click the button below to choose a new password. This link expires in 1 hour.</div>
      <div style="text-align:center;margin:28px 0;">
        <a href="${resetUrl}" class="btn">Reset My Password</a>
      </div>
      <div class="text" style="font-size:12px;color:rgba(${TC['accent-rgb']},0.5);">If you didn't request this, you can safely ignore this email. Your password won't change.</div>
    </div>
    <div class="footer">
      campaignia.com &nbsp;·&nbsp; You make it legendary. Campaignia makes it forever.
    </div>
  </div>
</body>
</html>`;
}

function verifyEmailHTML(name, verifyUrl) {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet">
  <style>
    body { font-family: Georgia, serif; background: ${TC['panel']}; color: ${TC['accent-pale']}; margin: 0; padding: 0; }
    .container { max-width: 520px; margin: 40px auto; background: ${TC['page-bg']}; border: 2px solid #000000; border-radius: 0; overflow: hidden; }
    .body { padding: 32px; }
    .title { font-size: 20px; color: ${TC['accent']}; margin-bottom: 12px; }
    .text { font-size: 14px; line-height: 1.7; color: ${TC['accent-pale']}; margin-bottom: 20px; }
    .btn { display: inline-block; padding: 14px 32px; background: ${TC['button-cta']}; color: ${TC['on-panel']}; text-decoration: none; border-radius:0; font-weight: 700; font-size: 14px; letter-spacing: 1px; }
    .footer { padding: 20px 32px; border-top: 1px solid rgba(${TC['accent-rgb']},0.15); font-size: 12px; color: rgba(${TC['accent-rgb']},0.4); text-align: center; }
  </style>
</head>
<body>
  <div class="container">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div class="body">
      <div class="title">Confirm your email</div>
      <div class="text">Greetings, ${name}.</div>
      <div class="text">Welcome to Campaignia! Confirm your email address to activate your account and begin your free trial. This link expires in 24 hours.</div>
      <div style="text-align:center;margin:28px 0;">
        <a href="${verifyUrl}" class="btn">Confirm my email</a>
      </div>
      <div class="text" style="font-size:12px;color:rgba(${TC['accent-rgb']},0.5);">Your 30-day free trial begins the moment you confirm. If you didn't create a Campaignia account, you can safely ignore this email.</div>
    </div>
    <div class="footer">
      campaignia.com &nbsp;&middot;&nbsp; You make it legendary. Campaignia makes it forever.
    </div>
  </div>
</body>
</html>`;
}

// v3.8.87 -- REMEMOIR WORDING (Ian, 2026-12-06; contributors, not players). Four emails had gamer wording for a Rememoir
// account: welcome, invite, someone joined, welcome to the story. They keep their Campaignia layout and the Rememoir text
// replaces fixed sentences of it (_rw); sendEmail then gives them Rememoir's name, sender, logo, footer and links. The brand
// is the story owner's: brand_user_id (the inviter) or brand_email (the owner), else the recipient's. Campaignia unchanged.
async function _rmBrand(o, to) {
  try {
    var B = require('../services/brands');
    if (o && o.brand_user_id != null) { var k = await B.accountBrand(getDb, o.brand_user_id); return (k !== B.DEFAULT_BRAND && B.EMAIL_IDENTITY && B.EMAIL_IDENTITY[k]) ? k : null; }
    var e = (o && o.brand_email) || to;
    return e ? await B.emailBrand(getDb, e) : null;
  } catch (e) { console.error('[rememoir wording] brand: ' + (e && e.message || e)); return null; }
}
function _rw(html, pairs) { var s = String(html); pairs.forEach(function (p) { s = s.split(p[0]).join(p[1]); }); return s; }
function _rmWelcome(html) {
  return _rw(String(html).replace(/<img src=\"[^\"]*\/Campaignia_Mark\.png\" alt=\"\" width=\"14\" height=\"19\" style=\"vertical-align:middle;margin-right:8px;\" \/>/g, ''), [
    ["Thank you for signing up &mdash; we're absolutely thrilled to have you. Campaignia turns your imagination into illustrated comics and print-ready graphic novels, so the stories you tell become something you can hold, share, and keep forever.",
     'Thank you for joining us. Rememoir turns your memories, notes and photos into beautifully illustrated books, so the stories that matter become something you can hold, share and keep forever.'],
    ['Turn your session transcripts into illustrated story panels', 'Write or upload your stories, a chapter at a time'],
    ['AI-powered moment extraction that finds the scenes worth drawing', 'We find the moments worth illustrating'],
    ['Original AI art for your panels, in the style you choose', 'Original artwork in the style you choose'],
    ['Assemble it all into a graphic novel you can print and hold', 'Put it all together into a book you can print and give'],
    ["This is going to be good. Jump in and make something legendary &mdash; we can't wait to see what your heroes get up to. Enjoy the adventure!", "We can't wait to see the stories you'll tell."],
    ['>Start Your Campaign</a>', '>Start Your Story</a>']
  ]);
}
function _rmInvite(html) {
  return _rw(html, [
    [' invited you to a campaign</div>', ' invited you to contribute to a story</div>'],
    ['A place in the story awaits you.', 'Your memories belong in this story too.'],
    [';">Campaign</div>', ';">Story</div>'],
    ['>Playing as</div>', '>Appearing as</div>']
  ]);
}
function _rmJoin(html, playerName) {
  return _rw(html, [
    ['Your invitation has been accepted. The party grows.', 'Your invitation has been accepted. ' + playerName + ' is now a contributor to your story.'],
    ['Our thanks for bringing a new adventurer to Campaignia.', 'Our thanks for bringing a new storyteller to Rememoir.'],
    [';">Player</div>', ';">Contributor</div>'],
    ['>Now playing</div>', '>Appearing as</div>'],
    ['>In campaign</div>', '>Story</div>'],
    ['>Open Campaign</a>', '>Open Story</a>']
  ]);
}
function _rmPlayerWelcome(html) {
  return _rw(html, [
    ["You've successfully joined ", "You're now a contributor to "],
    ["'s campaign. Your place in the story is secured.", "'s story."],
    [';">Campaign</div>', ';">Story</div>'],
    ['>Your character</div>', '>Appearing as</div>'],
    ['>Run by</div>', '>Started by</div>'],
    ['>Enter the Campaign</a>', '>Open the Story</a>'],
    ['From here you can view storyboards, see your fellow adventurers, and follow the story as it unfolds. Create your own version, build your own storyboard &mdash; the adventure begins.',
     'From here you can read the story as it grows, see who else is contributing, and add your own memories and chapters.']
  ]);
}
function welcomeHTML(name) {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet">
  <style>
    body { font-family: Georgia, serif; background: ${TC['panel']}; color: ${TC['accent-pale']}; margin: 0; padding: 0; }
    .container { max-width: 520px; margin: 40px auto; background: ${TC['page-bg']}; border: 2px solid #000000; border-radius: 0; overflow: hidden; }
    .header { background: ${TC['page-bg']}; padding: 32px; text-align: center; border-bottom: 1px solid rgba(${TC['accent-rgb']},0.2); }
    .logo { font-family: 'Cinzel', Georgia, serif; font-size: 26px; font-weight: 700; color: ${TC['accent']}; letter-spacing: 4px; vertical-align: middle; }
    .body { padding: 32px; }
    .title { font-size: 22px; color: ${TC['accent']}; margin-bottom: 12px; }
    .text { font-size: 14px; line-height: 1.7; color: ${TC['accent-pale']}; margin-bottom: 16px; }
    .feature { padding: 10px 14px; background: rgba(${TC['accent-rgb']},0.06); margin-bottom: 8px; font-size: 13px; }
    .btn { display: inline-block; padding: 14px 32px; background: ${TC['button-cta']}; color: ${TC['on-panel']}; text-decoration: none; border-radius:0; font-weight: 700; font-size: 14px; letter-spacing: 1px; }
    .divider { width: 40px; height: 1px; background: rgba(${TC['accent-rgb']},0.4); margin: 16px auto; }
    .footer { padding: 20px 32px; border-top: 1px solid rgba(${TC['accent-rgb']},0.15); font-size: 12px; color: rgba(${TC['accent-rgb']},0.4); text-align: center; }
  </style>
</head>
<body>
  <div class="container">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div class="body">
      <div class="title">Welcome to Campaignia, ${name}!</div>
      <div class="text">Thank you for signing up &mdash; we're absolutely thrilled to have you. Campaignia turns your imagination into illustrated comics and print-ready graphic novels, so the stories you tell become something you can hold, share, and keep forever.</div>
      <div class="feature"><img src="${EMAIL_ASSET_BASE}/Campaignia_Mark.png" alt="" width="14" height="19" style="vertical-align:middle;margin-right:8px;" />Turn your session transcripts into illustrated story panels</div>
      <div class="feature"><img src="${EMAIL_ASSET_BASE}/Campaignia_Mark.png" alt="" width="14" height="19" style="vertical-align:middle;margin-right:8px;" />AI-powered moment extraction that finds the scenes worth drawing</div>
      <div class="feature"><img src="${EMAIL_ASSET_BASE}/Campaignia_Mark.png" alt="" width="14" height="19" style="vertical-align:middle;margin-right:8px;" />Original AI art for your panels, in the style you choose</div>
      <div class="feature"><img src="${EMAIL_ASSET_BASE}/Campaignia_Mark.png" alt="" width="14" height="19" style="vertical-align:middle;margin-right:8px;" />Assemble it all into a graphic novel you can print and hold</div>
      <div class="text" style="margin-top:20px;">This is going to be good. Jump in and make something legendary &mdash; we can't wait to see what your heroes get up to. Enjoy the adventure!</div>
      <div style="text-align:center;margin:24px 0;">
        <a href="${(process.env.APP_URL || 'https://campaignia.com').replace(/\/$/, '')}" class="btn">Start Your Campaign</a><!-- v3.8.99: the site's own address (staging stays on staging; production is campaignia.com, which a Rememoir email turns into rememoir.com) -->
      </div>
    </div>
    <div class="footer">
      campaignia.com &nbsp;·&nbsp; You make it legendary. Campaignia makes it forever.
    </div>
  </div>
</body>
</html>`;
}

// ============================================================
// ROUTES
// ============================================================

// POST /api/email/forgot-password
router.post('/forgot-password', async function(req, res) {
  const { email } = req.body;
  if (!email) return res.json({ error: 'Email required' });

  try {
    const db = await getDb();
    // v3.2.04 -- TD-939. Without case; an exact match first if two old accounts differ only by case.
    const _resetEmail = String(email).toLowerCase().trim();
    const user = await db.prepare('SELECT * FROM users WHERE lower(email) = ? ORDER BY CASE WHEN email = ? THEN 0 ELSE 1 END, id LIMIT 1').get(_resetEmail, _resetEmail);

    // Always return success to prevent email enumeration
    if (!user) return res.json({ success: true });

    // Generate reset token
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1 hour

    await db.prepare('UPDATE users SET reset_token = ?, reset_token_expires = ? WHERE id = ?')
      .run(token, expires, user.id);

    const resetUrl = (process.env.APP_URL || 'https://campaignia.com') + '/reset-password.html?token=' + token;

    await sendEmail(user.email, 'Reset your Campaignia password', passwordResetHTML(user.name, resetUrl));

    res.json({ success: true });
  } catch(e) {
    console.error('Forgot password error:', e.message);
    res.json({ success: true }); // Don't reveal errors
  }
});

// POST /api/email/reset-password
router.post('/reset-password', async function(req, res) {
  const { token, password } = req.body;
  if (!token || !password) return res.json({ error: 'Token and password required' });
  if (password.length < 8) return res.json({ error: 'Password must be at least 8 characters' });

  try {
    const db = await getDb();
    const user = await db.prepare(
      'SELECT * FROM users WHERE reset_token = ? AND reset_token_expires > ?'
    ).get(token, new Date().toISOString());

    if (!user) return res.json({ error: 'This reset link has expired or is invalid. Please request a new one.' });

    const bcrypt = require('bcryptjs');
    const hash = await bcrypt.hash(password, 10);
    const now = new Date().toISOString();

    await db.prepare('UPDATE users SET password = ?, reset_token = NULL, reset_token_expires = NULL, edited_at = ? WHERE id = ?')
      .run(hash, now, user.id);

    res.json({ success: true });
  } catch(e) {
    console.error('Reset password error:', e.message);
    res.json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/email/resend-verification { email } -- re-send the confirm link. Always
// returns success (no account enumeration); only re-sends for unverified accounts.
router.post('/resend-verification', async function (req, res) {
  try {
    const email = String((req.body || {}).email || '').toLowerCase().trim();
    if (!email) return res.json({ success: true });
    const db = await getDb();
    // v3.2.04 -- TD-939. Without case, exact match first.
    const user = await db.prepare('SELECT id, name, email, email_verified FROM users WHERE lower(email) = ? ORDER BY CASE WHEN email = ? THEN 0 ELSE 1 END, id LIMIT 1').get(email, email);
    if (user && user.email_verified === false) {
      await sendVerificationEmail(user.id, user.name, user.email);
    }
    res.json({ success: true });
  } catch (e) {
    console.error('Resend verification error:', e.message);
    res.json({ success: true });
  }
});

// Generate a verification token, store it on the user (24h), and send the confirm
// email. Called from register (signup) and from the resend endpoint.
async function sendVerificationEmail(userId, name, email) {
  const db = await getDb();
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await db.prepare('UPDATE users SET verify_token = ?, verify_token_expires = ? WHERE id = ?').run(token, expires, userId);
  const verifyUrl = (process.env.APP_URL || 'https://campaignia.com') + '/api/auth/verify?token=' + token;
  await sendEmail(email, 'Confirm your Campaignia email', verifyEmailHTML(name || 'there', verifyUrl));
}

// Internal function to send welcome email (called from auth route)
async function sendWelcomeEmail(name, email) {
  try {
    var _wb = await _rmBrand({}, email);   // v3.8.87 -- Rememoir wording (Ian, 2026-12-06)
    if (_wb === 'brand2') await sendEmail(email, 'Welcome to Rememoir — let\'s keep your stories', _rmWelcome(welcomeHTML(name)), { brand: _wb });
    else await sendEmail(email, 'Welcome to Campaignia — Your adventure begins!', welcomeHTML(name));
  } catch(e) {
    console.error('Welcome email error:', e.message); // Non-fatal
  }
}

// ============================================================
// PHASE 3 DEPLOY 3 — Invite/join lifecycle emails
// ============================================================
// Three email types, all triggered by the invite flow:
// - inviteEmail: to the invitee when DM creates (or reactivates) an invite
// - joinNotificationEmail: to the DM when the invitee accepts
// - playerJoinedWelcomeEmail: to the new player after accepting
//
// All three are wrapped at the call site in try/catch so an email
// failure never breaks the underlying action (create-invite, accept,
// register-with-invite). Logged for debugging.

function inviteEmailHTML(invitee_hint, dm_name, campaign_name, character_name, character_class, invite_url, expires_at) {
  const charLine = character_name
    ? (character_class ? character_name + ' &mdash; ' + character_class : character_name)
    : 'your character';
  const charBlock = character_name
    ? `<div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);margin-top:10px;">Playing as</div>
        <div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${charLine}</div>`
    : '';
  const expiresDate = expires_at ? new Date(expires_at).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }) : '';
  // Inline styles: strict mail clients strip <head><style>, so style every element directly.
  return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet"></head>
<body style="margin:0;padding:24px 0;background:${TC['panel']};">
  <div style="max-width:520px;margin:0 auto;background:${TC['page-bg']};border:2px solid #000000;border-radius:0;overflow:hidden;font-family:Georgia,serif;color:${TC['accent-pale']};">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div style="padding:32px;">
      <div style="font-size:20px;color:${TC['accent']};margin-bottom:12px;">${dm_name} invited you to a campaign</div>
      <div style="font-size:14px;line-height:1.7;color:${TC['accent-pale']};margin-bottom:20px;">A place in the story awaits you.</div>
      <div style="background:rgba(0,0,0,0.3);border:1px solid rgba(${TC['accent-rgb']},0.18);border-radius:0;padding:16px 18px;margin:16px 0;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);">Campaign</div>
        <div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${campaign_name}</div>
        ${charBlock}
        ${expiresDate ? `<div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);margin-top:10px;">Invitation expires</div><div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${expiresDate}</div>` : ''}
      </div>
      <div style="text-align:center;margin:28px 0;">
        <a href="${invite_url}" style="display:inline-block;padding:14px 32px;background:${TC['button-cta']};color:${TC['on-panel']};text-decoration:none;border-radius:0;font-weight:700;font-size:14px;letter-spacing:1px;">Accept Invitation</a>
      </div>
      <div style="font-size:12px;line-height:1.7;color:rgba(${TC['accent-rgb']},0.55);margin-bottom:20px;">If you don't have a Campaignia account yet, the link will let you create one and join in the same step.</div>
      <div style="font-size:12px;line-height:1.7;color:rgba(${TC['accent-rgb']},0.55);margin-bottom:20px;">If the button doesn't work, paste this link into your browser:<br/><span style="color:${TC['accent']};word-break:break-all;">${invite_url}</span></div>
    </div>
    <div style="padding:20px 32px;border-top:1px solid rgba(${TC['accent-rgb']},0.15);font-size:12px;color:rgba(${TC['accent-rgb']},0.4);text-align:center;">
      campaignia.com &nbsp;&middot;&nbsp; You make it legendary. Campaignia makes it forever.
    </div>
  </div>
</body>
</html>`;
}

function joinNotificationHTML(dm_name, player_name, player_email, campaign_name, character_name, character_class, campaign_url, bonus_tokens) {
  const charLine = character_name
    ? (character_class ? character_name + ' &mdash; ' + character_class : character_name)
    : 'a character';
  const charBlock = character_name
    ? `<div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);margin-top:10px;">Now playing</div>
        <div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${charLine}</div>`
    : '';
  const bonusBlock = (bonus_tokens && bonus_tokens > 0)
    ? `<div style="background:rgba(${TC['accent-rgb']},0.12);border:1px solid rgba(${TC['accent-rgb']},0.4);border-radius:0;padding:18px;margin:16px 0;text-align:center;">
        <div style="font-size:18px;color:${TC['accent']};font-weight:700;">You earned ${bonus_tokens} free tokens!</div>
        <div style="font-size:13px;line-height:1.6;color:${TC['accent-pale']};margin-top:6px;">Our thanks for bringing a new adventurer to Campaignia. They are already in your balance.</div>
      </div>`
    : '';
  // NOTE: styles are INLINE on purpose. Several mail clients (Gmail, Outlook)
  // strip <head><style> blocks, which left this email rendering as unstyled
  // text on white. Inline styles survive everywhere.
  return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet"></head>
<body style="margin:0;padding:24px 0;background:${TC['panel']};">
  <div style="max-width:520px;margin:0 auto;background:${TC['page-bg']};border:2px solid #000000;border-radius:0;overflow:hidden;font-family:Georgia,serif;color:${TC['accent-pale']};">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div style="padding:32px;">
      <div style="font-size:20px;color:${TC['accent']};margin-bottom:12px;">${player_name} joined ${campaign_name}</div>
      <div style="font-size:14px;line-height:1.7;color:${TC['accent-pale']};margin-bottom:20px;">Greetings, ${dm_name}.</div>
      <div style="font-size:14px;line-height:1.7;color:${TC['accent-pale']};margin-bottom:20px;">Your invitation has been accepted. The party grows.</div>
      ${bonusBlock}
      <div style="background:rgba(0,0,0,0.3);border:1px solid rgba(${TC['accent-rgb']},0.18);border-radius:0;padding:16px 18px;margin:16px 0;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);">Player</div>
        <div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${player_name} <span style="color:rgba(${TC['accent-rgb']},0.6);font-size:13px;">&nbsp;${player_email}</span></div>
        ${charBlock}
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);margin-top:10px;">In campaign</div>
        <div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${campaign_name}</div>
      </div>
      <div style="text-align:center;margin:28px 0;">
        <a href="${campaign_url}" style="display:inline-block;padding:14px 32px;background:${TC['button-cta']};color:${TC['on-panel']};text-decoration:none;border-radius:0;font-weight:700;font-size:14px;letter-spacing:1px;">Open Campaign</a>
      </div>
    </div>
    <div style="padding:20px 32px;border-top:1px solid rgba(${TC['accent-rgb']},0.15);font-size:12px;color:rgba(${TC['accent-rgb']},0.4);text-align:center;">
      campaignia.com &nbsp;&middot;&nbsp; You make it legendary. Campaignia makes it forever.
    </div>
  </div>
</body>
</html>`;
}

function playerJoinedWelcomeHTML(player_name, dm_name, campaign_name, character_name, character_class, campaign_url) {
  const charLine = character_name
    ? (character_class ? character_name + ' &mdash; ' + character_class : character_name)
    : 'your character';
  const charBlock = character_name
    ? `<div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);margin-top:10px;">Your character</div>
        <div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${charLine}</div>`
    : '';
  // Inline styles: strict mail clients strip <head><style>, so style every element directly.
  return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet"></head>
<body style="margin:0;padding:24px 0;background:${TC['panel']};">
  <div style="max-width:520px;margin:0 auto;background:${TC['page-bg']};border:2px solid #000000;border-radius:0;overflow:hidden;font-family:Georgia,serif;color:${TC['accent-pale']};">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div style="padding:32px;">
      <div style="font-size:20px;color:${TC['accent']};margin-bottom:12px;">Welcome to ${campaign_name}</div>
      <div style="font-size:14px;line-height:1.7;color:${TC['accent-pale']};margin-bottom:20px;">Greetings, ${player_name}.</div>
      <div style="font-size:14px;line-height:1.7;color:${TC['accent-pale']};margin-bottom:20px;">You've successfully joined ${dm_name}'s campaign. Your place in the story is secured.</div>
      <div style="background:rgba(0,0,0,0.3);border:1px solid rgba(${TC['accent-rgb']},0.18);border-radius:0;padding:16px 18px;margin:16px 0;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);">Campaign</div>
        <div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${campaign_name}</div>
        ${charBlock}
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:rgba(${TC['accent-rgb']},0.7);margin-top:10px;">Run by</div>
        <div style="font-size:15px;color:${TC['accent-pale']};margin-top:2px;">${dm_name}</div>
      </div>
      <div style="text-align:center;margin:28px 0;">
        <a href="${campaign_url}" style="display:inline-block;padding:14px 32px;background:${TC['button-cta']};color:${TC['on-panel']};text-decoration:none;border-radius:0;font-weight:700;font-size:14px;letter-spacing:1px;">Enter the Campaign</a>
      </div>
      <div style="font-size:12px;line-height:1.7;color:rgba(${TC['accent-rgb']},0.55);margin-bottom:20px;">From here you can view storyboards, see your fellow adventurers, and follow the story as it unfolds. Create your own version, build your own storyboard &mdash; the adventure begins.</div>
    </div>
    <div style="padding:20px 32px;border-top:1px solid rgba(${TC['accent-rgb']},0.15);font-size:12px;color:rgba(${TC['accent-rgb']},0.4);text-align:center;">
      campaignia.com &nbsp;&middot;&nbsp; You make it legendary. Campaignia makes it forever.
    </div>
  </div>
</body>
</html>`;
}

// Send an invite email. Used when a DM creates a new invite AND when
// they reactivate an existing one.
async function sendInviteEmail(opts) {
  // opts: { to_email, dm_name, campaign_name, character_name, character_class, invite_url, expires_at }
  try {
    opts = Object.assign({}, opts, { campaign_name: require('../services/brands').keep(opts.campaign_name), character_name: require('../services/brands').keep(opts.character_name), character_class: require('../services/brands').keep(opts.character_class) });   // v3.4.79 -- people's words are not swapped
    const _ib = await _rmBrand(opts, opts.to_email);   // v3.8.87 -- by the inviter's brand: the invitee may have no account
    const subject = _ib === 'brand2' ? `${opts.dm_name} invited you to contribute to ${opts.campaign_name}` : `${opts.dm_name} invited you to ${opts.campaign_name}`;
    let html = inviteEmailHTML(opts.to_email, opts.dm_name, opts.campaign_name, opts.character_name, opts.character_class, opts.invite_url, opts.expires_at);
    if (_ib === 'brand2') html = _rmInvite(html);
    await sendEmail(opts.to_email, subject, html, _ib ? { brand: _ib } : undefined);
  } catch (e) {
    console.error('Invite email error:', e.message); // Non-fatal
  }
}

// Send a join-notification email to the DM when an invitee accepts.
async function sendJoinNotificationEmail(opts) {
  // opts: { dm_email, dm_name, player_name, player_email, campaign_name, character_name, character_class, campaign_url }
  try {
    opts = Object.assign({}, opts, { campaign_name: require('../services/brands').keep(opts.campaign_name), character_name: require('../services/brands').keep(opts.character_name), character_class: require('../services/brands').keep(opts.character_class) });   // v3.4.79 -- people's words are not swapped
    const subject = `${opts.player_name} joined ${opts.campaign_name}`;
    let html = joinNotificationHTML(opts.dm_name, opts.player_name, opts.player_email, opts.campaign_name, opts.character_name, opts.character_class, opts.campaign_url, opts.bonus_tokens);
    const _jb = await _rmBrand({}, opts.dm_email);   // v3.8.87
    if (_jb === 'brand2') html = _rmJoin(html, opts.player_name);
    await sendEmail(opts.dm_email, subject, html);
  } catch (e) {
    console.error('Join notification email error:', e.message); // Non-fatal
  }
}

// Send a welcome email to the new player after they accept an invite.
async function sendPlayerJoinedWelcomeEmail(opts) {
  // opts: { player_email, player_name, dm_name, campaign_name, character_name, character_class, campaign_url }
  try {
    opts = Object.assign({}, opts, { campaign_name: require('../services/brands').keep(opts.campaign_name), character_name: require('../services/brands').keep(opts.character_name), character_class: require('../services/brands').keep(opts.character_class) });   // v3.4.79 -- people's words are not swapped
    const subject = `Welcome to ${opts.campaign_name}`;
    let html = playerJoinedWelcomeHTML(opts.player_name, opts.dm_name, opts.campaign_name, opts.character_name, opts.character_class, opts.campaign_url);
    const _pb = await _rmBrand(opts, opts.player_email);   // v3.8.87 -- by the story owner's brand (brand_email)
    if (_pb === 'brand2') html = _rmPlayerWelcome(html);
    await sendEmail(opts.player_email, subject, html, _pb ? { brand: _pb } : undefined);
  } catch (e) {
    console.error('Player welcome email error:', e.message); // Non-fatal
  }
}

// ============================================================
// MONITORING ALERTS
// Major-event notifications (failed startup, DB down/recovered,
// app crash) sent to monitoring@. Production-only: gated behind
// ALERTS_ENABLED so staging restarts don't generate noise.
// NEVER throws — safe to call from crash/shutdown handlers.
// ============================================================
// Report from the public Library -- a reader flagging a story/image. Sends to
// the support inbox. Best-effort: never throws back to the caller (the route
// returns success regardless so we do not leak whether mail is configured).
async function sendReportEmail(opts) {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) { console.error('[report] RESEND_API_KEY not set'); return false; }
    const to = process.env.SUPPORT_EMAIL || 'support@campaignia.com';
    const from = process.env.FROM_EMAIL || 'noreply@campaignia.com';
    function esc(v){ return String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
    const ts = new Date().toISOString();
    const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#222;">' +
      '<h2 style="margin:0 0 12px;">Library content report</h2>' +
      '<p><strong>Story:</strong> ' + esc(opts.storyTitle || '(unknown)') + '</p>' +
      '<p><strong>Story ID:</strong> ' + esc(opts.storyId) + '</p>' +
      '<p><strong>Story URL:</strong> ' + esc(opts.storyUrl || '') + '</p>' +
      '<p><strong>Reporter email:</strong> ' + esc(opts.reporterEmail || '(not provided)') + '</p>' +
      '<p><strong>Reason:</strong></p>' +
      '<pre style="white-space:pre-wrap;background:#f4f4f4;border:1px solid #ddd;border-radius:0;padding:12px;">' + esc(opts.reason || '') + '</pre>' +
      '<p style="color:#888;font-size:12px;">Received ' + esc(ts) + '</p>' +
      '</div>';
    const { Resend } = require('resend');
    const resend = new Resend(apiKey);
    const payload = {
      from: 'Campaignia Reports <' + from + '>',
      to: to,
      subject: '[Campaignia] Content report: ' + (opts.storyTitle || ('story #' + opts.storyId)),
      html: html
    };
    if (opts.reporterEmail) payload.replyTo = opts.reporterEmail;   // v3.3.06: replyTo (see sendEmail)
    const { error } = await resend.emails.send(payload);
    if (error) { console.error('[report] send failed:', error.message); return false; }
    return true;
  } catch (e) {
    console.error('[report] unexpected error:', (e && e.message) ? e.message : e);
    return false;
  }
}

async function sendAlertEmail(subject, message, opts) {
  try {
    if (process.env.ALERTS_ENABLED !== 'true') {
      console.log('[alert suppressed: ALERTS_ENABLED!=true] ' + subject);
      return false;
    }
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) { console.error('[alert] RESEND_API_KEY not set'); return false; }
    const alertTo = process.env.ALERT_EMAIL || 'monitoring@campaignia.com';
    // v3.1.60 -- opts.alsoSupport copies SUPPORT_EMAIL as well (every dispute, Ian 2026-10-12). One send to
    // both addresses, and never the same address twice.
    const supportTo = (opts && opts.alsoSupport) ? (process.env.SUPPORT_EMAIL || 'support@campaignia.com') : '';
    const to = (supportTo && supportTo.trim().toLowerCase() !== alertTo.trim().toLowerCase()) ? [alertTo, supportTo] : alertTo;
    const from = process.env.ALERT_FROM || 'monitoring@campaignia.com';
    const env = process.env.RAILWAY_ENVIRONMENT_NAME || process.env.NODE_ENV || 'production';
    const appUrl = process.env.APP_URL || '(APP_URL not set)';
    const ts = new Date().toISOString();
    const safe = String(message == null ? '' : message)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;background:${TC['page-bg']};color:${TC['accent-pale']};margin:0;padding:24px;">
  <div style="max-width:560px;margin:0 auto;background:${TC['page-bg']};border:1px solid rgba(${TC['accent-rgb']},0.25);border-radius:0;overflow:hidden;">
    <div style="background:${TC['page-bg']};padding:18px 24px;border-bottom:1px solid rgba(${TC['accent-rgb']},0.2);font-weight:700;letter-spacing:1px;color:${TC['accent']};">CAMPAIGNIA MONITOR</div>
    <div style="padding:24px;">
      <div style="font-size:18px;color:${TC['on-panel']};margin-bottom:14px;">${subject}</div>
      <pre style="white-space:pre-wrap;font-family:Consolas,monospace;font-size:13px;line-height:1.6;color:${TC['accent-pale']};background:rgba(0,0,0,0.25);border:1px solid rgba(${TC['accent-rgb']},0.15);border-radius:0;padding:14px;margin:0 0 18px;">${safe}</pre>
      <div style="font-size:12px;color:rgba(${TC['accent-rgb']},0.55);line-height:1.8;">
        Environment: ${env}<br>App: ${appUrl}<br>Time: ${ts}
      </div>
    </div>
  </div>
</body></html>`;
    const { Resend } = require('resend');
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({
      from: 'Campaignia Monitor <' + from + '>',
      to: to,
      subject: '[Campaignia] ' + subject,
      html: html
    });
    if (error) { console.error('[alert] send failed:', error.message); return false; }
    console.log('[alert sent] ' + subject);
    return true;
  } catch (e) {
    console.error('[alert] unexpected error:', (e && e.message) ? e.message : e);
    return false;
  }
}

function orderConfirmationHTML(name, order) {
  order = order || {};
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  // v3.0.964 -- TD-839, carrying v3.0.963's receipt fix across to the two order emails.
  // Fixed widths pair with the fixed table layout below: the columns are decided by these
  // numbers rather than by the widest thing inside them. PREVENTIVE -- nothing rendered here is
  // long and unbreakable today, but Tracking is wired to a real carrier number that print.js
  // already fetches and does not yet pass, and a book title is whatever the reader typed.
  function row(label, value) {
    if (value == null || value === '') return '';
    return '<tr><td width="40%" style="width:40%;padding:6px 8px 6px 0;color:rgba(' + TC['accent-rgb'] + ',0.6);font-size:13px;vertical-align:top;">' + esc(label) +
      '</td><td width="60%" style="width:60%;padding:6px 0;color:' + TC['accent-pale'] + ';font-size:13px;text-align:right;vertical-align:top;">' + esc(value) + '</td></tr>';
  }
  var fmt = [order.binding, order.colorTier, order.coverFinish].filter(Boolean).join(', ');
  var total = (order.total != null) ? ('$' + Number(order.total).toFixed(2) + ' ' + (order.currency || 'USD')) : '';
  var card = (order.cardBrand && order.cardLast4) ? (order.cardBrand + ' ****' + order.cardLast4) : '';
  var sh = order.shipTo || {};
  var addr = [sh.name, sh.street1, sh.street2, [sh.city, sh.stateCode, sh.postcode].filter(Boolean).join(' '), sh.countryCode].filter(Boolean).join(', ');
  var bookTitle = order.bookTitle || order.orderName || order.campaignName || 'Your book';
  var rows = '';
  rows += row('Order number', order.orderNo);
  rows += row('Book title', order.bookTitle);
  rows += row('Campaign', order.campaignName);
  rows += row('Format', fmt);
  rows += row('Pages', order.pageCount);
  rows += row('Quantity', order.quantity);
  rows += row('Total', total);
  rows += row('Paid with', card);
  rows += row('Ship to', addr);
  rows += row('Tracking', order.trackingNumber || 'Sent to Printer, Awaiting Tracking');
  var trackBtn = order.trackingUrl ? ('<div style="text-align:center;margin:24px 0;"><a href="' + esc(order.trackingUrl) + '" class="btn">Track your shipment</a></div>') : '';
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet">
  <style>
    body { font-family: Georgia, serif; background: ${TC['panel']}; color: ${TC['accent-pale']}; margin: 0; padding: 0; }
    .container { max-width: 520px; margin: 40px auto; background: ${TC['page-bg']}; border: 2px solid #000000; border-radius: 0; overflow: hidden; }
    .header { background: ${TC['page-bg']}; padding: 32px; text-align: center; border-bottom: 1px solid rgba(${TC['accent-rgb']},0.2); }
    .logo { font-family: 'Cinzel', Georgia, serif; font-size: 26px; font-weight: 700; color: ${TC['accent']}; letter-spacing: 4px; vertical-align: middle; }
    .body { padding: 32px; }
    .title { font-size: 22px; color: ${TC['accent']}; margin-bottom: 12px; }
    .text { font-size: 14px; line-height: 1.7; color: ${TC['accent-pale']}; margin-bottom: 16px; }
    .btn { display: inline-block; padding: 14px 32px; background: ${TC['button-cta']}; color: ${TC['on-panel']}; text-decoration: none; border-radius:0; font-weight: 700; font-size: 14px; letter-spacing: 1px; }
    .divider { width: 40px; height: 1px; background: rgba(${TC['accent-rgb']},0.4); margin: 16px auto; }
    .footer { padding: 20px 32px; border-top: 1px solid rgba(${TC['accent-rgb']},0.15); font-size: 12px; color: rgba(${TC['accent-rgb']},0.4); text-align: center; }
    table { width: 100%; border-collapse: collapse; }
  </style>
</head>
<body>
  <div class="container">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div class="body">
      <div class="title">Thank you${name ? ', ' + esc(name) : ''}!</div>
      <div class="text">Your print order for <strong>${esc(bookTitle)}</strong> has been received and sent to print. Here are the details:</div>
      <div style="margin:18px 0;padding:14px 16px;background:rgba(${TC['accent-rgb']},0.06);border:1px solid rgba(${TC['accent-rgb']},0.2);border-radius:0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;table-layout:fixed;">${rows}</table>
      </div>
      ${trackBtn}
      <div class="text" style="font-size:13px;color:rgba(${TC['accent-rgb']},0.6);">You can view this order any time on your My Orders page.</div>
    </div>
    <div class="footer">Campaignia &middot; Order confirmation for your print purchase.</div>
  </div>
</body>
</html>`;
}

// ============================================================
// v3.0.961 -- TD-836. THE RECEIPT FOR EVERYTHING THAT IS NOT A PRINT ORDER.
//
// ONE TEMPLATE FOR FOUR KINDS OF PURCHASE, because they differ only in which rows have a
// value. A row with nothing in it is omitted, so a token pack does not carry an empty
// "Pass runs until" line and a subscription does not carry an empty "Tokens added".
//
// AMOUNTS COME FROM STRIPE, IN CENTS, AND ARE FORMATTED HERE. The caller passes
// amount_cents exactly as the Stripe session or invoice reported it -- never a price read
// back out of our own catalog, because the catalog can be edited after a sale and a receipt
// that disagrees with the card statement is worse than no receipt at all.
// ============================================================
function purchaseReceiptHTML(name, receipt) {
  receipt = receipt || {};
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  // v3.0.963 -- TD-838. THE COLUMNS ARE NOT NEGOTIABLE BY THEIR CONTENTS.
  //
  // These widths pair with table-layout:fixed below. Together they mean the columns are decided
  // by these numbers rather than by the widest thing inside them, so no value can push the table
  // past the panel the way a 55-character Stripe id did.
  //
  // Belt and braces, not the fix: the fix is that the long opaque value is gone from this table
  // altogether. This is here so the NEXT long value -- an itemName, say -- cannot do it again.
  // vertical-align:top keeps a wrapped value level with its label rather than floating.
  function row(label, value) {
    if (value == null || value === '') return '';
    return '<tr><td width="40%" style="width:40%;padding:6px 8px 6px 0;color:rgba(' + TC['accent-rgb'] + ',0.6);font-size:13px;vertical-align:top;">' + esc(label) +
      '</td><td width="60%" style="width:60%;padding:6px 0;color:' + TC['accent-pale'] + ';font-size:13px;text-align:right;vertical-align:top;">' + esc(value) + '</td></tr>';
  }
  function money(cents, currency) {
    if (cents == null || !isFinite(Number(cents))) return '';
    return '$' + (Number(cents) / 100).toFixed(2) + ' ' + String(currency || 'USD').toUpperCase();
  }
  function when(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
    } catch (e) { return ''; }
  }
  var card = (receipt.cardBrand && receipt.cardLast4) ? (receipt.cardBrand + ' ****' + receipt.cardLast4) : '';
  var rows = '';
  rows += row('Purchase', receipt.itemName);
  rows += row('For', receipt.giftFor || '');              // v3.1.46 -- gift receipts only; dropped when empty
  rows += row('Delivery', receipt.giftDelivery || '');
  rows += row('Gift code', receipt.giftCode || '');        // v3.1.47 -- made at purchase
  rows += row('Keep it safe', receipt.giftCode ? 'Anyone with the code can redeem it' : '');
  rows += row('Amount', money(receipt.amountCents, receipt.currency));
  rows += row('Paid with', card);
  rows += row('Date', when(receipt.paidAt));
  rows += row('Tokens added', receipt.tokensGranted != null ? receipt.tokensGranted : '');
  // v3.0.966 -- TD-841. THE MISSING MIDDLE TERM.
  //
  // A renewal expires whatever use-it-or-lose-it tokens were left and THEN grants the new
  // period, so the balance moves by grant minus expiry while this receipt quoted only the
  // grant. Tamika: 442 - 2 + 30 = 470, receipt said 30, and both numbers were correct.
  //
  // SHOWN AS A NEGATIVE so the column reads as arithmetic rather than as a second credit.
  // Only rendered when something actually expired -- tokens.js sends null otherwise and row()
  // drops the line, so a first subscription and an upgrade are unchanged.
  rows += row('Expired from last period', (receipt.tokensExpired != null && Number(receipt.tokensExpired) > 0) ? ('-' + receipt.tokensExpired) : '');
  rows += row('Token balance', receipt.balanceAfter != null ? receipt.balanceAfter : '');
  rows += row('Plan', receipt.tierLabel);
  rows += row('Runs until', when(receipt.runsUntil));
  rows += row('Your subscription', receipt.subscriptionNote || '');   // v3.1.45 -- TD-938; dropped when empty
  // v3.0.963 -- TD-838. A NUMBER THE CUSTOMER CAN QUOTE, OR NOTHING AT ALL.
  //
  // This was receipt.reference -- the Stripe session or invoice id. Ian: "You've got reference
  // keys in there... not Purchase IDs", and "hide the whole line if you don't have a legit
  // purchase ID that's short."
  //
  // purchaseNo is set only where a token_purchases row exists, which is packs and passes. A
  // subscription charge has no purchase record, so this renders nothing and row() drops the
  // line -- which is the instruction, and better than showing a key only support can use.
  //
  // receipt.reference IS STILL CARRIED, and is still what the receipt ledger keys on so a
  // Stripe retry cannot mail twice. It is simply not shown to anybody.
  rows += row('Purchase ID', receipt.purchaseNo);
  var lead = receipt.leadIn || 'Thank you for your purchase. Here are the details:';
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet">
  <style>
    body { font-family: Georgia, serif; background: ${TC['panel']}; color: ${TC['accent-pale']}; margin: 0; padding: 0; }
    .container { max-width: 520px; margin: 40px auto; background: ${TC['page-bg']}; border: 2px solid #000000; border-radius: 0; overflow: hidden; }
    .body { padding: 32px; }
    .title { font-size: 22px; color: ${TC['accent']}; margin-bottom: 12px; }
    .text { font-size: 14px; line-height: 1.7; color: ${TC['accent-pale']}; margin-bottom: 16px; }
    .footer { padding: 20px 32px; border-top: 1px solid rgba(${TC['accent-rgb']},0.15); font-size: 12px; color: rgba(${TC['accent-rgb']},0.4); text-align: center; }
    table { width: 100%; border-collapse: collapse; }
  </style>
</head>
<body>
  <div class="container">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div class="body">
      <div class="title">Thank you${name ? ', ' + esc(name) : ''}!</div>
      <div class="text">${esc(lead)}</div>
      <div style="margin:18px 0;padding:14px 16px;background:rgba(${TC['accent-rgb']},0.06);border:1px solid rgba(${TC['accent-rgb']},0.2);border-radius:0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;table-layout:fixed;">${rows}</table>
      </div>
      <div class="text" style="font-size:13px;color:rgba(${TC['accent-rgb']},0.6);">${receipt.kind === 'gift' ? ('Questions about your gift? Write to ' + esc(process.env.SUPPORT_EMAIL || 'support@campaignia.com') + ' and quote the purchase ID.') : 'You can see your plan, your passes and your token balance any time on My Account.'}</div>
    </div>
    <div class="footer">Campaignia &middot; Receipt for your purchase.</div>
  </div>
</body>
</html>`;
}

// v3.0.962 -- TD-837. THE WORDS FOR EACH KIND OF RECEIPT, IN ONE PLACE.
//
// These lived in routes/tokens.js, beside the code that sends them. They are here now for one
// reason: the admin preview has to produce THE SAME EMAIL a customer gets, and the only way to
// guarantee that is for there to be one copy of the words and one function that builds the
// message. Every other preview in this file restates its subject by hand -- order_confirmation's
// is a hand-typed copy of the one in sendOrderConfirmationEmail -- and those are free to drift
// the day either side is edited. A preview that drifts answers a question nobody asked.
//
// tokens.js keeps the money and no longer carries the prose.
var RECEIPT_COPY = {
  pack:         { subject: 'Your Campaignia token purchase',
                  leadIn: 'Thank you for your purchase. Here are the details:' },
  pass:         { subject: 'Your Campaignia pass purchase',
                  leadIn: 'Your pass is active. Here are the details:' },
  subscription: { subject: 'Your Campaignia subscription',
                  leadIn: 'Your subscription is active. Here are the details:' },
  renewal:      { subject: 'Your Campaignia subscription renewal',
                  leadIn: 'Your subscription payment has gone through. Here are the details:' },
  // v3.0.966 -- TD-842. THE LEAD-IN CARRIES THE FACT THE TOKENS CANNOT.
  //
  // An upgrade grants the difference in allotment the moment it takes effect, but Stripe
  // prorates the CHARGE onto the next invoice -- so the customer sees tokens appear on a day
  // no money moved, and weeks later a proration receipt for a plan change they have been
  // using ever since. Both halves are named here, because being told only one of them is
  // what produced the question this entry exists to answer.
  //
  // DISTINCT FROM `proration`, which is that later charge. Same plan change, two events,
  // two mails, and collapsing them would put the wrong date on one of them.
  upgrade:      { subject: 'Your Campaignia plan upgrade',
                  leadIn: 'Your new plan is active and the extra tokens are already on your account. There is nothing to pay today \u2014 the charge for the change will appear on your next invoice.' },
  proration:    { subject: 'Your Campaignia plan change',
                  leadIn: 'Your plan change has been charged. Here are the details:' },
  // v3.1.46 -- TD-934. The buyer's receipt for a gift. v3.1.47: the code is on it (made at purchase),
  // and the buyer is told they will hear when it is redeemed (Ian, 2026-10-01).
  gift:         { subject: 'Your Campaignia gift receipt',
                  leadIn: 'Thank you for your gift. It never expires, and we will email you when it is redeemed. Here are the details:' }
};

// THE ONE BUILDER. Both the live send and the admin preview call this, so what an admin sees
// in their inbox is what a customer receives, to the byte. An unknown kind still produces a
// usable receipt rather than throwing -- a purchase that took money must never fail to report
// itself because a label was missing.
// It returns the NORMALISED RECEIPT alongside the message -- the one with the lead-in filled
// in -- purely so a caller can prove the preview and the live send agree by driving the sender
// with exactly what the preview drew. The route reads subject and html and ignores it.
function receiptEmail(name, receipt) {
  var r = Object.assign({}, receipt || {});
  var copy = RECEIPT_COPY[r.kind] || {};
  if (!r.leadIn && copy.leadIn) r.leadIn = copy.leadIn;
  return { subject: copy.subject || 'Your Campaignia receipt', html: purchaseReceiptHTML(name, r), receipt: r };
}

// THROWS ON FAILURE, unlike sendOrderConfirmationEmail beside it, and that is deliberate.
// The caller records the receipt in the ledger only after this resolves, so a mail failure
// leaves the slot unclaimed and a later Stripe retry can still deliver it. Swallowing here
// would make every failure permanent and invisible -- which is the bug v3.0.961 was about.
//
// NO SUBJECT OVERRIDE. The caller passes the FACTS of the purchase and this decides the words,
// because an override is how the two copies start disagreeing again.
async function sendPurchaseReceiptEmail(opts) {
  opts = opts || {};
  if (!opts.to_email) throw new Error('purchase receipt: no address');
  var built = receiptEmail(opts.name, opts.receipt || {});
  await sendEmail(opts.to_email, built.subject, built.html);
}

async function sendOrderConfirmationEmail(opts) {
  // opts: { to_email, name, order }
  try {
    var order = opts.order || {};
    order = Object.assign({}, order, { bookTitle: require('../services/brands').keep(order.bookTitle), orderName: require('../services/brands').keep(order.orderName), campaignName: require('../services/brands').keep(order.campaignName) });   // v3.4.79 -- people's words are not swapped
    var subject = 'Your Campaignia order is confirmed' + (order.orderNo ? ' (' + order.orderNo + ')' : '');
    var html = orderConfirmationHTML(opts.name, order);
    await sendEmail(opts.to_email, subject, html);
  } catch (e) {
    console.error('Order confirmation email error:', e.message); // Non-fatal
  }
}

function orderProblemHTML(name, order) {
  order = order || {};
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  // v3.0.964 -- TD-839, carrying v3.0.963's receipt fix across to the two order emails.
  // Fixed widths pair with the fixed table layout below: the columns are decided by these
  // numbers rather than by the widest thing inside them. PREVENTIVE -- nothing rendered here is
  // long and unbreakable today, but Tracking is wired to a real carrier number that print.js
  // already fetches and does not yet pass, and a book title is whatever the reader typed.
  function row(label, value) {
    if (value == null || value === '') return '';
    return '<tr><td width="40%" style="width:40%;padding:6px 8px 6px 0;color:rgba(' + TC['accent-rgb'] + ',0.6);font-size:13px;vertical-align:top;">' + esc(label) +
      '</td><td width="60%" style="width:60%;padding:6px 0;color:' + TC['accent-pale'] + ';font-size:13px;text-align:right;vertical-align:top;">' + esc(value) + '</td></tr>';
  }
  var fmt = [order.binding, order.colorTier, order.coverFinish].filter(Boolean).join(', ');
  var bookTitle = order.bookTitle || order.orderName || order.campaignName || 'your book';
  var rows = '';
  rows += row('Order number', order.orderNo);
  rows += row('Book title', order.bookTitle);
  rows += row('Campaign', order.campaignName);
  rows += row('Format', fmt);
  rows += row('Pages', order.pageCount);
  rows += row('Quantity', order.quantity);
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet">
  <style>
    body { font-family: Georgia, serif; background: ${TC['panel']}; color: ${TC['accent-pale']}; margin: 0; padding: 0; }
    .container { max-width: 520px; margin: 40px auto; background: ${TC['page-bg']}; border: 2px solid #000000; border-radius: 0; overflow: hidden; }
    .header { background: ${TC['page-bg']}; padding: 32px; text-align: center; border-bottom: 1px solid rgba(${TC['accent-rgb']},0.2); }
    .logo { font-family: 'Cinzel', Georgia, serif; font-size: 26px; font-weight: 700; color: ${TC['accent']}; letter-spacing: 4px; vertical-align: middle; }
    .body { padding: 32px; }
    .title { font-size: 22px; color: ${TC['accent']}; margin-bottom: 12px; }
    .text { font-size: 14px; line-height: 1.7; color: ${TC['accent-pale']}; margin-bottom: 16px; }
    .divider { width: 40px; height: 1px; background: rgba(${TC['accent-rgb']},0.4); margin: 16px auto; }
    .footer { padding: 20px 32px; border-top: 1px solid rgba(${TC['accent-rgb']},0.15); font-size: 12px; color: rgba(${TC['accent-rgb']},0.4); text-align: center; }
    table { width: 100%; border-collapse: collapse; }
  </style>
</head>
<body>
  <div class="container">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div class="body">
      <div class="title">There was a problem with your order</div>
      <div class="text">${name ? esc(name) + ', we' : 'We'} ran into a problem while placing your print order for <strong>${esc(bookTitle)}</strong>, so it has not been sent to print.</div>
      <div class="text">If your card was charged, that charge will be reversed. Our team has been notified and will look into it &mdash; you can also reply to this email and we&rsquo;ll help sort it out.</div>
      ${rows ? '<div style="margin:18px 0;padding:14px 16px;background:rgba(' + TC['accent-rgb'] + ',0.06);border:1px solid rgba(' + TC['accent-rgb'] + ',0.2);border-radius:0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;table-layout:fixed;">' + rows + '</table></div>' : ''}
      <div class="text" style="font-size:13px;color:rgba(${TC['accent-rgb']},0.6);">Sorry for the inconvenience.</div>
    </div>
    <div class="footer">Campaignia &middot; Support@campaignia.com</div>
  </div>
</body>
</html>`;
}

// v3.0.783 -- TD-582. THE REPORT THAT LETS A PAID, UNSHIPPED ORDER BE RESEARCHED AND REFUNDED.
//
// Goes to SUPPORT, not to the customer, and carries the things a refund actually needs: who
// they are, what they paid, the Stripe payment id (with a direct dashboard link), the vendor
// job id if one was ever minted, and the error verbatim.
//
// NOT gated on ALERTS_ENABLED, unlike sendAlertEmail. That switch exists so monitoring noise can
// be turned off in an environment; this is somebody's money in a state nobody has looked at, and
// there is no environment where the right behaviour is silence.
//
// EVERY VALUE IS ESCAPED. The error text is vendor output and the order name is user input, and
// both land in HTML -- the same care the feedback template takes for the same reason.
function orderFailureReportHTML(o) {
  function esc(v) {
    return String(v == null || v === '' ? '\u2014' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function row(label, value, mono) {
    return '<tr>' +
      '<td style="padding:6px 12px 6px 0;vertical-align:top;color:' + TC['gold-dim-label'] + ';white-space:nowrap;">' + esc(label) + '</td>' +
      '<td style="padding:6px 0;vertical-align:top;color:' + TC['accent-pale'] + ';' +
        (mono ? 'font-family:Consolas,Menlo,monospace;font-size:12px;word-break:break-all;' : '') + '">' +
        value + '</td></tr>';
  }
  function txt(label, value, mono) { return row(label, esc(value), mono); }
  var money = (o.amount != null && o.amount !== '')
    ? (esc(o.amount) + ' ' + esc(o.currency || 'USD')) : '\u2014';
  // The one-click path to the refund. Stripe ids are prefixed and the prefix names the object,
  // so the link is built from the id we hold rather than from a guess about which id it is.
  var piLink = o.stripePaymentIntentId
    ? ('<a href="https://dashboard.stripe.com/payments/' + esc(o.stripePaymentIntentId) + '" ' +
       'style="color:' + TC['accent'] + ';">' + esc(o.stripePaymentIntentId) + '</a>')
    : '\u2014';
  var card = (o.cardBrand || o.cardLast4)
    ? (esc(o.cardBrand || 'card') + ' \u2022\u2022\u2022\u2022 ' + esc(o.cardLast4 || '????')) : '\u2014';
  var fmt = [o.binding, o.colorTier, o.coverFinish, o.paper].filter(Boolean).map(esc).join(', ') || '\u2014';
  var files =
    (o.interiorPdfUrl ? '<a href="' + esc(o.interiorPdfUrl) + '" style="color:' + TC['accent'] + ';">interior</a>' : 'interior missing') +
    ' &nbsp;|&nbsp; ' +
    (o.coverPdfUrl ? '<a href="' + esc(o.coverPdfUrl) + '" style="color:' + TC['accent'] + ';">cover</a>' : 'cover missing');
  return '<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;background:' + TC['page-bg'] + ';color:' + TC['accent-pale'] + ';margin:0;padding:24px;">' +
    '<div style="max-width:640px;margin:0 auto;border:1px solid rgba(' + TC['accent-rgb'] + ',0.25);padding:20px;">' +
    '<h2 style="margin:0 0 4px;color:' + TC['accent'] + ';font-size:18px;">Paid order did not reach the printer</h2>' +
    '<div style="color:' + TC['gold-dim-label'] + ';font-size:12px;margin-bottom:16px;">' +
      'The customer has been charged and no print job exists. This needs a refund or a resubmission.</div>' +
    '<table style="border-collapse:collapse;font-size:13px;width:100%;">' +
      txt('Order', o.orderName || o.bookTitle) +
      txt('Order number', o.externalId, true) +
      txt('Book title', o.bookTitle) +
      txt('Campaign', o.campaignName) +
      txt('Customer', o.customerName) +
      txt('Customer email', o.customerEmail, true) +
      txt('User id', o.userId, true) +
      row('Amount paid', money) +
      row('Stripe payment', piLink, true) +
      txt('Stripe session', o.stripeSessionId, true) +
      row('Card', card) +
      txt('Printer job id', o.providerOrderId || 'none -- never created', true) +
      row('Format', fmt) +
      txt('Pages / quantity', String(o.pageCount == null ? '?' : o.pageCount) + ' / ' + String(o.quantity == null ? '?' : o.quantity)) +
      txt('Printer cost / tax', String(o.providerCost == null ? '?' : o.providerCost) + ' / ' + String(o.providerTax == null ? '?' : o.providerTax)) +
      row('Print files', files) +
      txt('Internal order id', o.orderId, true) +
    '</table>' +
    '<div style="margin-top:16px;padding:12px;border:1px solid rgba(' + TC['accent-rgb'] + ',0.25);">' +
      '<div style="color:' + TC['gold-dim-label'] + ';font-size:12px;margin-bottom:6px;">What failed</div>' +
      '<div style="font-family:Consolas,Menlo,monospace;font-size:12px;word-break:break-word;">' + esc(o.error) + '</div>' +
    '</div></div></body></html>';
}
async function sendOrderFailureReport(o) {
  var order = o || {};
  var to = process.env.SUPPORT_EMAIL || 'support@campaignia.com';
  var subject = 'ACTION NEEDED: paid order did not reach the printer' +
    (order.externalId ? ' (' + order.externalId + ')' : '') +
    (order.customerEmail ? ' -- ' + order.customerEmail : '');
  await sendEmail(to, subject, orderFailureReportHTML(order),
    { replyTo: order.customerEmail || undefined, noWords: true });   // v3.4.79 -- a report to support, sent as written
}
async function sendOrderProblemEmail(opts) {
  // opts: { to_email, name, order }. Sends to the customer and BCCs support.
  try {
    var order = opts.order || {};
    order = Object.assign({}, order, { bookTitle: require('../services/brands').keep(order.bookTitle), orderName: require('../services/brands').keep(order.orderName), campaignName: require('../services/brands').keep(order.campaignName) });   // v3.4.79 -- people's words are not swapped
    var subject = 'There was a problem with your Campaignia order' + (order.orderNo ? ' (' + order.orderNo + ')' : '');
    var html = orderProblemHTML(opts.name, order);
    // v3.0.783 -- TD-582. The BCC is gone: support receives sendOrderFailureReport instead, which
    // carries the payment id and the amounts this message deliberately does not. Two emails to
    // support would be worse than one, and the one that arrives should be the actionable one.
    await sendEmail(opts.to_email, subject, html);
  } catch (e) {
    console.error('Order problem email error:', e.message); // Non-fatal
  }
}

function feedbackHTML(opts) {
  function esc(v){ return String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
  return '<div style="font-family:Arial,sans-serif;max-width:600px;color:#222;">' +
    '<h2 style="color:' + TC['success'] + ';margin:0 0 12px;">New Campaignia feedback</h2>' +
    '<p style="margin:4px 0;"><strong>Category:</strong> ' + esc(opts.category || 'Other') + '</p>' +
    (opts.subject ? '<p style="margin:4px 0;"><strong>Subject:</strong> ' + esc(opts.subject) + '</p>' : '') +
    '<p style="margin:4px 0;"><strong>From:</strong> ' + esc(opts.from_name || '') + ' (' + esc(opts.from_email || '') + ')</p>' +
    '<p style="margin:4px 0;"><strong>Plan:</strong> ' + esc(opts.tier || '') + '</p>' +
    '<hr style="border:none;border-top:1px solid #ddd;margin:14px 0;"/>' +
    '<p style="white-space:pre-wrap;line-height:1.5;">' + esc(opts.message || '') + '</p>' +
  '</div>';
}

async function sendFeedbackEmail(opts) {
  const subject = '[Campaignia Feedback] ' + (opts.category || 'Other') + (opts.subject ? ' - ' + opts.subject : '');
  await sendEmail('support@campaignia.com', subject, feedbackHTML(opts), { replyTo: opts.from_email });
}

// ============================================================
// Trial lifecycle emails (scheduler-driven, production-gated)
// ------------------------------------------------------------
// One parametrized template, four milestones. Sent by the daily
// scheduler pass; idempotency is enforced by the lifecycle_emails
// table (not here). Production gating lives in the scheduler too.
// ============================================================
const TRIAL_LIFECYCLE_COPY = {
  trial_ending_soon: {
    subject: 'Your Campaignia trial ends in about a week',
    headline: 'One week left on your free trial',
    body: 'Your free trial wraps up in about a week. Upgrade to keep your campaigns, sessions, and the full set of art and styling options &mdash; and pick up right where you left off.',
    cta: 'Choose a plan'
  },
  trial_expired: {
    subject: 'Your Campaignia free trial has ended',
    headline: 'Your free trial has ended',
    body: 'Your trial has wrapped up, so your account has moved to the free Copper tier. Your work is safe &mdash; upgrade any time to bring back unlimited campaigns, more moments, and every styling option.',
    cta: 'See plans'
  },
  trial_week_after: {
    subject: 'Your campaigns are still here',
    headline: 'We saved your spot',
    body: 'It has been a week since your trial ended, and everything you created is still waiting for you. Whenever you are ready, a paid plan brings your full toolkit back in a single click.',
    cta: 'Come back'
  },
  trial_month_after: {
    subject: 'Your Campaignia campaigns are waiting',
    headline: 'Still here whenever you are ready',
    body: 'It has been a month &mdash; no pressure. Your stories and characters are safe on your account. If you would like to keep building, choose a plan and everything returns instantly.',
    cta: 'Pick a plan'
  }
};

function trialLifecycleHTML(copy, name, ctaUrl) {
  const safeName = (name || 'there');
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet"></head>
<body style="margin:0;padding:24px 0;background:${TC['panel']};">
  <div style="max-width:520px;margin:0 auto;background:${TC['page-bg']};border:2px solid #000000;border-radius:0;overflow:hidden;font-family:Georgia,serif;color:${TC['accent-pale']};">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div style="padding:32px;">
      <div style="font-size:20px;color:${TC['on-panel']};margin-bottom:16px;">${copy.headline}</div>
      <div style="font-size:15px;line-height:1.7;color:${TC['accent-pale']};margin-bottom:24px;">Hi ${safeName},<br><br>${copy.body}</div>
      <a href="${ctaUrl}" style="display:inline-block;background:${TC['button-cta']};color:${TC['on-panel']};text-decoration:none;font-weight:700;padding:12px 28px;border-radius:0;letter-spacing:0.5px;">${copy.cta}</a>
    </div>
    <div style="padding:18px 32px;border-top:1px solid rgba(${TC['accent-rgb']},0.15);font-size:11px;color:rgba(${TC['accent-rgb']},0.5);">You are receiving this because you created a Campaignia account.</div>
  </div>
</body>
</html>`;
}

async function sendTrialLifecycleEmail(kind, name, email) {
  const copy = TRIAL_LIFECYCLE_COPY[kind];
  if (!copy) { console.error('[lifecycle] unknown kind: ' + kind); return false; }
  const appUrl = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  const ctaUrl = appUrl + '/app.html';
  await sendEmail(email, copy.subject, trialLifecycleHTML(copy, name, ctaUrl));
  return true;
}

// Account-lifecycle idle warning (ACCOUNT_LIFECYCLE_SPEC). Sent by the sweep to a
// lone copper account that has gone idle past the threshold, before it is suspended.
// Reuses the lifecycle email shell. Production gating lives in the scheduler.
const IDLE_WARNING_COPY = {
  subject: 'Your Campaignia account will be paused if it stays idle',
  headline: 'We will pause your account if it stays idle',
  body: 'Your account is on the free Copper tier with no active Story Master coverage, and it has been quiet for a while. If it stays idle it will be temporarily suspended &mdash; your campaigns, characters, and books are kept safe, and a single login brings everything right back. Log in any time to keep your account active.',
  cta: 'Open Campaignia'
};

async function sendIdleWarningEmail(name, email) {
  const appUrl = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  const ctaUrl = appUrl + '/app.html';
  await sendEmail(email, IDLE_WARNING_COPY.subject, trialLifecycleHTML(IDLE_WARNING_COPY, name, ctaUrl));
  return true;
}

// Account-lifecycle suspension notice (ACCOUNT_LIFECYCLE_SPEC Phase 3). Sent when a
// warned, still-idle lone copper account is suspended. Reactivation is automatic on
// next login, so the message is reassuring, not punitive.
const SUSPENDED_COPY = {
  subject: 'Your Campaignia account has been paused',
  headline: 'Your account has been paused',
  body: 'Because your account stayed idle after our last note, we have temporarily paused it. Nothing is lost &mdash; your campaigns, characters, and books are all kept safe. Just log back in any time and your account reactivates instantly, right where you left off.',
  cta: 'Reactivate my account'
};

async function sendSuspendedEmail(name, email) {
  const appUrl = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  const ctaUrl = appUrl + '/app.html';
  await sendEmail(email, SUSPENDED_COPY.subject, trialLifecycleHTML(SUSPENDED_COPY, name, ctaUrl));
  return true;
}

// Account-lifecycle purge warning (ACCOUNT_LIFECYCLE_SPEC Phase 4). Escalating
// 'your account will be closed on DATE' notices to a suspended account nearing the
// purge window. daysLeft + dateStr are passed in by the sweep.
async function sendPurgeWarningEmail(name, email, daysLeft, dateStr) {
  const appUrl = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  const ctaUrl = appUrl + '/app.html';
  const copy = {
    subject: 'Your Campaignia account will be closed in ' + daysLeft + ' days',
    headline: 'Your account will be closed on ' + dateStr,
    body: 'Your account has been paused and inactive for a while, so it is scheduled to be closed on ' + dateStr + ' (' + daysLeft + ' days from now). Log back in any time before then to reactivate it and keep everything you have made. After that date the account is closed.',
    cta: 'Reactivate my account'
  };
  await sendEmail(email, copy.subject, trialLifecycleHTML(copy, name, ctaUrl));
  return true;
}

// v3.0.936 -- TD-780 Push 8 of 8. THE PASS EXPIRY MAILS.
//
// TWO THINGS ARE DELIBERATELY ABSENT FROM THIS COPY.
//
// IT DOES NOT SAY "RENEW". A pass holder has two ways to carry on -- another pass, which STACKS
// its months onto the end of the one they have, or a subscription -- and which is better depends
// on how long they expect to keep going. The mail points at the plans page and lets them choose,
// rather than steering them at the one that happens to cost more.
//
// IT DOES NOT SAY "YOU WILL LOSE YOUR WORK", because they will not. Copper keeps everything they
// have made; what ends is the Platinum toolkit. A deadline mail that overstates the loss is the
// kind a reader remembers for the wrong reason.
async function sendPassEndingSoonEmail(name, email, tierName, dateStr, daysLeft) {
  const appUrl = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  const ctaUrl = appUrl + '/app.html';
  const copy = {
    subject: 'Your Campaignia ' + tierName + ' pass ends in ' + daysLeft + ' days',
    headline: 'Your ' + tierName + ' pass ends on ' + dateStr,
    body: 'Your ' + tierName + ' pass runs out on ' + dateStr + ' (' + daysLeft + ' days from now), ' +
      'and your account moves to the free Copper tier. <b>Everything you have made stays exactly ' +
      'where it is</b> &mdash; what ends is ' + tierName + ' access. To keep going you can buy ' +
      'another pass, which adds its months onto the end of this one, or start a subscription.',
    cta: 'See passes and plans'
  };
  await sendEmail(email, copy.subject, trialLifecycleHTML(copy, name, ctaUrl));
  return true;
}

// Sent on the day the pass runs out. Past tense, no deadline, no pressure -- the moment for urgency
// has been and gone, and this one is here so nobody discovers the change by finding a button greyed
// out mid-session.
async function sendPassExpiredEmail(name, email, tierName) {
  const appUrl = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  const ctaUrl = appUrl + '/app.html';
  const copy = {
    subject: 'Your Campaignia ' + tierName + ' pass has ended',
    headline: 'Your ' + tierName + ' pass has ended',
    body: 'Your ' + tierName + ' pass has run its course, so your account has moved to the free ' +
      'Copper tier. Your campaigns, characters and books are all still there. Whenever you want ' +
      tierName + ' back, another pass or a subscription turns it on again in one step.',
    cta: 'See passes and plans'
  };
  await sendEmail(email, copy.subject, trialLifecycleHTML(copy, name, ctaUrl));
  return true;
}

// Final 'account closed' notice, sent at tombstone time (before the address is
// scrubbed). We do not delete stored content yet -- that reclaim runs later.
async function sendAccountClosedEmail(name, email) {
  const appUrl = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  const ctaUrl = appUrl + '/app.html';
  const copy = {
    subject: 'Your Campaignia account has been closed',
    headline: 'Your account has been closed',
    body: 'Your account stayed inactive through our reminders, so it has now been closed. If this was a mistake or you would like to start again, you are always welcome to create a new account.',
    cta: 'Visit Campaignia'
  };
  await sendEmail(email, copy.subject, trialLifecycleHTML(copy, name, ctaUrl));
  return true;
}

async function sendHelpTranscriptEmail(opts) {
  opts = opts || {};
  const apiKey = process.env.RESEND_API_KEY;
  // v3.1.53 -- SAY WHY A HELP EMAIL DID NOT GO. Ian: "I haven't gotten any help emails lately." Every way
  // this function could fail used to be silent, so nothing in the logs said whether an email was even tried.
  if (!apiKey) { console.error('[help transcript email] not sent: RESEND_API_KEY is not set'); throw new Error('RESEND_API_KEY is not set'); }
  const to = process.env.SUPPORT_EMAIL || 'support@campaignia.com';
  const fromEmail = process.env.FROM_EMAIL || 'noreply@campaignia.com';
  const u = opts.user || {};
  const who = (u.name ? u.name : 'Unknown') + ' <' + (u.email || 'no-email') + '>' + (u.id != null ? ' (id ' + u.id + ')' : '');
  const triggerLabel = (opts.trigger === 'logout') ? 'User logged out' : 'AI marked the conversation complete';
  const msgs = Array.isArray(opts.messages) ? opts.messages : [];
  const lines = msgs.map(function (m) {
    const tag = (m.role === 'user') ? 'USER' : 'HELP';
    return '[' + tag + '] ' + String(m.content == null ? '' : m.content);
  });
  const when = new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  const bodyText =
    'Campaignia in-app help transcript' +
    '\nTrigger: ' + triggerLabel +
    '\nUser: ' + who +
    (u.tier ? ('\nTier: ' + u.tier) : '') +
    (opts.viewName ? ('\nScreen: ' + opts.viewName) : '') +
    (opts.campaignName ? ('\nCampaign: ' + opts.campaignName) : '') +
    '\nWhen: ' + when +
    '\nTurns: ' + msgs.length +
    '\n\n' + (lines.length ? lines.join('\n\n') : '(no messages)') + '\n';
  const esc = function (x) { return String(x == null ? '' : x).replace(/[&<>]/g, function (ch) { return ch === '&' ? '&amp;' : (ch === '<' ? '&lt;' : '&gt;'); }); };
  const html =
    '<p style="font:14px/1.5 sans-serif;">Help transcript (' + esc(triggerLabel) + ') from ' + esc(who) + '.</p>' +
    '<p style="font:14px/1.5 sans-serif;">Screen: ' + esc(opts.viewName || '-') + (opts.campaignName ? (' &middot; Campaign: ' + esc(opts.campaignName)) : '') + '</p>' +
    '<p style="font:14px/1.5 sans-serif;">Turns: ' + msgs.length + '. Full transcript attached.</p>';
  const stamp = new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
  const fileName = 'campaignia-help-' + (u.id != null ? u.id : 'user') + '-' + stamp + '.txt';
  try {
    const { Resend } = require('resend');
    const resend = new Resend(apiKey);
    // Resend does not throw when it refuses an email (a bad sender, an unverified domain, a limit): it
    // returns { error }. That was ignored, so a refused email looked sent. Now it is logged and thrown.
    const _sent = await resend.emails.send({
      from: 'Campaignia Help <' + fromEmail + '>',
      to: to,
      subject: 'Help transcript - ' + (u.email || ('user ' + (u.id != null ? u.id : '?'))) + ' (' + ((opts.trigger === 'logout') ? 'logout' : 'AI-done') + ')',
      html: html,
      attachments: [{ filename: fileName, content: Buffer.from(bodyText, 'utf8').toString('base64') }]
    });
    if (_sent && _sent.error) throw new Error((_sent.error && _sent.error.message) || 'Resend refused the email');
    console.log('[help transcript email] sent to ' + to + ' (' + (opts.trigger === 'logout' ? 'logout' : 'AI-done') + ')');
  } catch (e) {
    try { console.error('[help transcript email] not sent to ' + to + ' from ' + fromEmail + ': ' + (e && e.message)); } catch (_e) {}
    throw e;
  }
}

// ============================================================
// v3.1.43 -- TD-934. THE GIFT EMAIL (spec: claude/GIFT_CERTIFICATES_SPEC.md section 4).
//
// EVERYTHING A BUYER TYPED IS ESCAPED: their name, the recipient's name and the message all land
// in HTML, and a gift message is the one field in this file a stranger writes. The message keeps
// its line breaks and nothing else.
//
// The code is printed as well as linked, so it can be typed if the button is stripped or the link
// mangled. "Never expires" is stated because it is true and because the law asks for the terms to
// be clear (spec section 8).
// ============================================================
function giftEmailHTML(g) {
  function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  var msg = g.message ? esc(g.message).replace(/\r?\n/g, '<br>') : '';
  var packNote = (g.itemKind === 'pack')
    ? '<div style="font-size:13px;line-height:1.6;color:rgba(' + TC['accent-pale-rgb'] + ',0.75);margin-top:14px;">Tokens can be added to any Campaignia account except one on the Free Trial.</div>'
    : '';
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet"></head>
<body style="margin:0;padding:24px 0;background:${TC['panel']};">
  <div style="max-width:520px;margin:0 auto;background:${TC['page-bg']};border:2px solid #000000;border-radius:0;overflow:hidden;font-family:Georgia,serif;color:${TC['accent-pale']};">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div style="padding:32px;">
      <div style="font-size:20px;color:${TC['on-panel']};margin-bottom:16px;">${esc(g.fromName)} sent you a gift</div>
      <div style="font-size:15px;line-height:1.7;color:${TC['accent-pale']};margin-bottom:18px;">Hi ${esc(g.recipientName || 'there')},<br><br>${esc(g.fromName)} has given you <b>${esc(g.description)}</b>.</div>
      ${msg ? '<div style="font-size:15px;line-height:1.7;color:' + TC['on-panel'] + ';border-left:3px solid ' + TC['accent'] + ';padding:4px 0 4px 14px;margin:0 0 22px;font-style:italic;">' + msg + '</div>' : ''}
      <a href="${esc(g.redeemUrl)}" style="display:inline-block;background:${TC['button-cta']};color:${TC['on-panel']};text-decoration:none;font-weight:700;padding:12px 28px;border-radius:0;letter-spacing:0.5px;">Redeem your gift</a>
      <div style="font-size:13px;line-height:1.7;color:rgba(${TC['accent-pale-rgb']},0.75);margin-top:22px;">Or go to ${esc(g.redeemBase)} and enter this code:</div>
      <div style="font-family:'Courier New',monospace;font-size:20px;letter-spacing:2px;color:${TC['on-panel']};margin-top:6px;">${esc(g.code)}</div>
      <div style="font-size:13px;line-height:1.6;color:rgba(${TC['accent-pale-rgb']},0.75);margin-top:14px;">This gift never expires. You will need a free Campaignia account to use it.</div>
      ${packNote}
    </div>
    <div style="padding:18px 32px;border-top:1px solid rgba(${TC['accent-rgb']},0.15);font-size:11px;color:rgba(${TC['accent-rgb']},0.5);">You are receiving this because someone sent you a Campaignia gift at this address. Keep the code private: anyone with it can redeem the gift.</div>
  </div>
</body>
</html>`;
}

function giftEmail(row, code) {
  var app = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  var describe = require('../services/gifts').describeGift;
  var fromName = row.buyer_name || 'Someone';
  var g = {
    fromName: fromName, recipientName: row.recipient_name, message: row.message,
    description: describe(row), itemKind: row.item_kind, code: code,
    redeemBase: app.replace(/^https?:\/\//, '') + '/redeem',
    redeemUrl: app + '/redeem?code=' + encodeURIComponent(code)
  };
  return { subject: fromName + ' sent you a Campaignia gift', html: giftEmailHTML(g) };
}

// v3.8.90 -- A GIFT'S EMAILS COME IN THE BRAND OF THE SITE IT WAS BOUGHT ON (gift_certificates.brand, Ian 2026-12-06), for the
// recipient, the buyer's copy, the receipt and the redeemed note. An older gift, or one made from the Dashboard, has none and
// goes by each recipient's account as before.
function _giftBrandOpts(row) {
  var k = row && row.brand;
  if (!k) return undefined;
  try { var B = require('../services/brands'); return { brand: (k !== B.DEFAULT_BRAND && B.EMAIL_IDENTITY && B.EMAIL_IDENTITY[k]) ? k : null }; } catch (e) { return undefined; }
}
async function sendGiftEmail(row, code) {
  if (row) row = Object.assign({}, row, { message: require('../services/brands').keep(row.message) });   // v3.4.79 -- the buyer's message is not swapped
  var built = giftEmail(row, code);
  await sendEmail(row.recipient_email, built.subject, built.html, _giftBrandOpts(row));   // v3.8.90
  // v3.1.46 -- THE BUYER'S COPY, for a paid gift, once the recipient's has gone. Best-effort: the gift
  // is delivered whether or not this lands, so its failure is logged and never thrown.
  if (row && !row.comp && row.buyer_email && String(row.buyer_email).toLowerCase() !== String(row.recipient_email || '').toLowerCase()) {
    try {
      var copy = giftBuyerCopy(row, code);
      await sendEmail(row.buyer_email, copy.subject, copy.html, _giftBrandOpts(row));   // v3.8.90
    } catch (e) { console.error('[gifts] buyer copy failed for gift ' + row.id + ':', e && e.message); }
  }
  return true;
}

function giftBuyerCopy(row, code) {
  var esc = function (v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
  var describe = require('../services/gifts').describeGift;
  var app = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  var copy = {
    headline: 'Your gift to ' + esc(row.recipient_name || row.recipient_email) + ' has been delivered',
    body: 'We have emailed <b>' + esc(describe(row)) + '</b> to ' + esc(row.recipient_email) + '. ' +
      'Here is a copy of the code, in case it is easier to hand over yourself:<br><br>' +
      '<span style="font-family:\'Courier New\',monospace;font-size:18px;letter-spacing:2px;color:' + TC['on-panel'] + ';">' + esc(code) + '</span><br><br>' +
      'It is redeemed at ' + esc(app.replace(/^https?:\/\//, '')) + '/redeem and never expires. Keep it private: anyone with the code can use it.<br><br>' +
      'We will email you again when it is redeemed.',
    cta: 'Give another gift'
  };
  // The shared shell's footer says "you created a Campaignia account", which a guest buyer did not.
  // The shell puts the name in raw, and a guest typed this one: it is escaped here.
  var html = trialLifecycleHTML(copy, esc(row.buyer_name || 'there'), app + '/gift')
    .replace('You are receiving this because you created a Campaignia account.', 'You are receiving this because you bought a Campaignia gift.');
  return { subject: 'Your Campaignia gift to ' + (row.recipient_name || row.recipient_email) + ' has been delivered', html: html };
}

// v3.1.47 -- "YOUR GIFT WAS REDEEMED", to the buyer of a paid gift (Ian, 2026-10-01). It says when,
// and to whom the gift was sent -- never which account took it.
function giftRedeemedEmail(row) {
  var esc = function (v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
  var describe = require('../services/gifts').describeGift;
  var app = (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
  var to = row.recipient_name || row.recipient_email;
  var when = '';
  try { when = new Date(row.redeemed_at || Date.now()).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/New_York' }); } catch (e) { when = ''; }
  var copy = {
    headline: 'Your gift to ' + esc(to) + ' has been redeemed',
    body: 'Good news: <b>' + esc(describe(row)) + '</b>, your gift to ' + esc(to) + ', was redeemed' + (when ? ' on ' + esc(when) : '') + '. ' +
      'Thank you for giving Campaignia.',
    cta: 'Give another gift'
  };
  var html = trialLifecycleHTML(copy, esc(row.buyer_name || 'there'), app + '/gift')
    .replace('You are receiving this because you created a Campaignia account.', 'You are receiving this because you bought a Campaignia gift.');
  return { subject: 'Your Campaignia gift to ' + to + ' has been redeemed', html: html };
}

async function sendGiftRedeemedEmail(row) {
  if (!row || row.comp || !row.buyer_email) return false;
  var built = giftRedeemedEmail(row);
  await sendEmail(row.buyer_email, built.subject, built.html, _giftBrandOpts(row));   // v3.8.90
  return true;
}

// v3.1.46 -- the buyer's receipt, through the same receipt builder every purchase uses.
function giftReceipt(row, code) {
  var describe = require('../services/gifts').describeGift;
  var when = row.deliver_on ? String(row.deliver_on instanceof Date ? row.deliver_on.toISOString() : row.deliver_on).slice(0, 10) : '';
  var nice = '';
  if (when) { try { nice = new Date(when + 'T12:00:00Z').toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }); } catch (e) { nice = when; } }
  return {
    kind: 'gift', reference: 'gift:' + row.id, purchaseNo: 'GIFT-' + row.id,
    itemName: 'Gift: ' + describe(row), amountCents: row.price_cents, currency: row.currency || 'usd',
    paidAt: new Date().toISOString(),
    giftFor: (row.recipient_name ? row.recipient_name + ' (' + row.recipient_email + ')' : row.recipient_email),
    giftDelivery: nice ? ('Emailed to them on ' + nice + ' at 9am Eastern') : 'Emailed to them now',
    giftCode: code || ''
  };
}

async function sendGiftReceiptEmail(row, code) {
  if (!row || !row.buyer_email) return false;
  var built = receiptEmail(row.buyer_name || 'there', giftReceipt(row, code));
  await sendEmail(row.buyer_email, built.subject, built.html, _giftBrandOpts(row));   // v3.8.90
  return true;
}

// ============================================================
// ADMIN: Email preview / test-send  (admin-gated)
// Sends a copy of any transactional template, populated with realistic
// sample data, to the requesting admin's own email so they can see how
// it renders in a real inbox. Reuses the production sendEmail()/Resend path.
// ============================================================
function _previewAppUrl() {
  return (process.env.APP_URL || 'https://chroniclemygame.com').replace(/\/$/, '');
}

function buildEmailPreview(type, name) {
  var who = name || 'Ian';
  var app = _previewAppUrl();
  var sampleOrder = {
    orderNo: 'CMP-2026-00042',
    trackingNumber: '9400111899223197428490',
    bookTitle: 'The Sunless Citadel',
    campaignName: 'Curse of the Crimson Throne',
    binding: 'Perfect Bound', colorTier: 'Premium Color', coverFinish: 'Matte',
    pageCount: 84, quantity: 1,
    total: 34.99, currency: 'USD',
    cardBrand: 'Visa', cardLast4: '4242',
    shipTo: { name: who, street1: '123 Adventurer Way', city: 'Hiawassee', stateCode: 'GA', postcode: '30546', countryCode: 'US' }
  };
  switch (type) {
    case 'welcome':
      return { subject: 'Welcome to Campaignia \u2014 Your adventure begins!', html: welcomeHTML(who) };
    case 'password_reset':
      return { subject: 'Reset your Campaignia password', html: passwordResetHTML(who, app + '/reset-password.html?token=SAMPLE-TOKEN') };
    case 'invite':
      return { subject: 'Marisol invited you to Curse of the Crimson Throne', html: inviteEmailHTML('newplayer@example.com', 'Marisol', 'Curse of the Crimson Throne', 'Thorin Ironfist', 'Paladin', app + '/invite.html?token=SAMPLE-TOKEN', 'January 30, 2026') };
    case 'join_notification':
      return { subject: 'Thorin Ironfist joined Curse of the Crimson Throne', html: joinNotificationHTML('Marisol', 'Thorin Ironfist', 'newplayer@example.com', 'Curse of the Crimson Throne', 'Thorin Ironfist', 'Paladin', app + '/app.html', 50) };
    case 'player_joined_welcome':
      return { subject: 'Welcome to Curse of the Crimson Throne', html: playerJoinedWelcomeHTML('Thorin Ironfist', 'Marisol', 'Curse of the Crimson Throne', 'Thorin Ironfist', 'Paladin', app + '/app.html') };
    case 'order_confirmation':
      return { subject: 'Your Campaignia order is confirmed (' + sampleOrder.orderNo + ')', html: orderConfirmationHTML(who, sampleOrder) };
    case 'order_problem':
      return { subject: 'There was a problem with your Campaignia order (' + sampleOrder.orderNo + ')', html: orderProblemHTML(who, sampleOrder) };
    // v3.0.962 -- TD-837. THROUGH receiptEmail(), THE SAME FUNCTION THE LIVE SEND USES.
    // Not a restatement of the subject and the lead-in: the same ones, from RECEIPT_COPY.
    case 'receipt_pack':
      return receiptEmail(who, { kind: 'pack', reference: 'cs_test_b1NKkHaBSFDLtc7EFM9on2damqTwxEXgBYTf4lU9EJdcGQY', purchaseNo: 'tp-00042',
        itemName: 'Medium token pack', amountCents: 4000, currency: 'usd',
        tokensGranted: 250, balanceAfter: 293,
        cardBrand: 'Visa', cardLast4: '4242', paidAt: '2026-09-21T15:25:00.000Z' });
    case 'receipt_pass':
      return receiptEmail(who, { kind: 'pass', reference: 'cs_test_c2PLmQdXvRtYuIoPaSdFgHjKlZxCvBnM4qWeRtYuIoP7aSdF', purchaseNo: 'tp-00043',
        itemName: '3 Month Gold Pass', amountCents: 7900, currency: 'usd',
        tokensGranted: 200, balanceAfter: 243, tierLabel: 'platinum',
        runsUntil: '2026-12-21T00:00:00.000Z', subscriptionNote: 'Silver paused until December 21, 2026, then it restarts by itself',
        cardBrand: 'Visa', cardLast4: '4242', paidAt: '2026-09-21T15:25:00.000Z' });
    case 'receipt_subscription':
      return receiptEmail(who, { kind: 'subscription', reference: 'in_1UIE4oFtFqbShreeDSZhnl3p',
        itemName: 'Gold subscription', amountCents: 1900, currency: 'usd',
        tokensGranted: 120, balanceAfter: 120, tierLabel: 'Gold',
        cardBrand: 'Visa', cardLast4: '4242', paidAt: '2026-09-21T15:25:00.000Z' });
    case 'receipt_renewal':
      return receiptEmail(who, { kind: 'renewal', reference: 'in_1VJF5pGuGrcTissfETAimo4q',
        itemName: 'Gold subscription', amountCents: 1900, currency: 'usd',
        tokensGranted: 120, balanceAfter: 412, tierLabel: 'Gold',
        cardBrand: 'Visa', cardLast4: '4242', paidAt: '2026-10-21T15:25:00.000Z' });
    case 'receipt_proration':
      // A mid-cycle upgrade charges the DIFFERENCE and grants no new month of tokens, so this
      // sample deliberately carries no tokens row -- that is what the real one looks like.
      return receiptEmail(who, { kind: 'proration', reference: 'in_1WKG6qHvHsdUjttgFUBjnp5r',
        itemName: 'Gold subscription', amountCents: 640, currency: 'usd',
        balanceAfter: 412, tierLabel: 'Gold',
        cardBrand: 'Visa', cardLast4: '4242', paidAt: '2026-10-05T15:25:00.000Z' });
    case 'receipt_upgrade':
      // v3.0.966 -- TD-842. NO amountCents AND NO CARD, because nothing is charged on the day
      // an upgrade takes effect. That absence is what this sample is for: it is what the real
      // one looks like, and seeing it is how anyone checks the lead-in says so.
      return receiptEmail(who, { kind: 'upgrade', reference: 'evt_1XLH7rIwItevUkuhGVCkoq6s',
        itemName: 'Gold subscription', tierLabel: 'Gold',
        tokensGranted: 15, balanceAfter: 457,
        paidAt: '2026-10-05T15:25:00.000Z' });
    // v3.1.43 -- TD-934. Through giftEmail(), the same function the live send uses. The sample code
    // is made of characters a real code can never contain (0, O, 1), so it can never redeem anything.
    case 'receipt_gift':
      return receiptEmail(who, giftReceipt({ id: 42, item_kind: 'pass', months: 3, tokens: 200, price_cents: 7900, currency: 'usd',
        recipient_name: 'Thorin', recipient_email: 'thorin@example.com', deliver_on: '2026-12-25' }, 'GIFT-0O01-SAMP-LE00'));
    case 'gift_redeemed':
      return giftRedeemedEmail({ id: 42, item_kind: 'pass', months: 3, tokens: 200, recipient_name: 'Thorin', recipient_email: 'thorin@example.com',
        buyer_name: who, redeemed_at: new Date().toISOString() });
    case 'gift_buyer_copy':
      return giftBuyerCopy({ id: 42, item_kind: 'pass', months: 3, tokens: 200, recipient_name: 'Thorin', recipient_email: 'thorin@example.com', buyer_name: who }, 'GIFT-0O01-SAMP-LE00');
    case 'gift':
      return giftEmail({ buyer_name: 'Marisol', recipient_name: who, item_kind: 'pass', months: 3, tokens: 200,
        message: 'Happy birthday! Now you can finally turn our campaign into a book.' }, 'GIFT-0O01-SAMP-LE00');
    case 'feedback':
      return { subject: '[Campaignia Feedback] Bug report - Storyboard not loading', html: feedbackHTML({ category: 'Bug report', subject: 'Storyboard not loading', from_name: who, from_email: 'player@example.com', tier: 'Gold', message: 'The storyboard spinner never finishes on my last session. I tried refreshing a few times with no luck.' }) };
    case 'trial_ending_soon':
    case 'trial_expired':
    case 'trial_week_after':
    case 'trial_month_after': {
      var copy = TRIAL_LIFECYCLE_COPY[type];
      return { subject: copy.subject, html: trialLifecycleHTML(copy, who, app + '/app.html') };
    }
    case 'idle_warning':
      return { subject: IDLE_WARNING_COPY.subject, html: trialLifecycleHTML(IDLE_WARNING_COPY, who, app + '/app.html') };
    case 'suspended':
      return { subject: SUSPENDED_COPY.subject, html: trialLifecycleHTML(SUSPENDED_COPY, who, app + '/app.html') };
    case 'purge_warning': {
      var pcopy = {
        subject: 'Your Campaignia account will be closed in 7 days',
        headline: 'Your account will be closed on February 15, 2026',
        body: 'Your account has been paused and inactive for a while, so it is scheduled to be closed on February 15, 2026 (7 days from now). Log back in any time before then to reactivate it and keep everything you have made. After that date the account is closed.',
        cta: 'Reactivate my account'
      };
      return { subject: pcopy.subject, html: trialLifecycleHTML(pcopy, who, app + '/app.html') };
    }
    case 'account_closed': {
      var ccopy = {
        subject: 'Your Campaignia account has been closed',
        headline: 'Your account has been closed',
        body: 'Your account stayed inactive through our reminders, so it has now been closed. If this was a mistake or you would like to start again, you are always welcome to create a new account.',
        cta: 'Visit Campaignia'
      };
      return { subject: ccopy.subject, html: trialLifecycleHTML(ccopy, who, app + '/app.html') };
    }
    default:
      return null;
  }
}

// POST /api/email/preview  { type }  -> sends the sample to the admin's own email.
router.post('/preview', requireAuth, requireAdmin, async function (req, res) {
  try {
    var type = (req.body && req.body.type) ? String(req.body.type) : '';
    var db = await getDb();
    var user = await db.prepare('SELECT email, name FROM users WHERE id = ?').get(req.session.userId);
    if (!user || !user.email) return res.status(400).json({ error: 'No email on your account.' });
    var built = buildEmailPreview(type, user.name);
    if (!built) return res.status(400).json({ error: 'Unknown email type: ' + type });
    // v3.8.88 (Ian, 2026-12-06: "sends based on the brand of the user"): the test comes in the signed-in account's brand. For
    // Rememoir, the four emails with Rememoir wording get it, and the game samples become a family story.
    var _pvb = await _rmBrand({ brand_user_id: req.session.userId }, user.email);
    if (_pvb === 'brand2') {
      var _rmt = { welcome: function (h) { return _rmWelcome(h); }, invite: function (h) { return _rmInvite(h); }, join_notification: function (h) { return _rmJoin(h, 'Thorin Ironfist'); }, player_joined_welcome: function (h) { return _rmPlayerWelcome(h); } };
      if (_rmt[type]) built.html = _rmt[type](built.html);
      if (type === 'welcome') built.subject = 'Welcome to Rememoir \u2014 let\'s keep your stories';
      if (type === 'invite') built.subject = built.subject.replace(' invited you to ', ' invited you to contribute to ');
      var _smp = [['Curse of the Crimson Throne', 'Grandma Rose\'s Story'], ['The Sunless Citadel', 'Summers at the Lake'], ['Thorin Ironfist', 'Pat'], ['Paladin', 'Grandmother'], ['Marisol', 'Owen']];
      _smp.forEach(function (p) { built.html = built.html.split(p[0]).join(p[1]); built.subject = built.subject.split(p[0]).join(p[1]); });
    }
    await sendEmail(user.email, '[TEST] ' + built.subject, built.html, { brand: _pvb || null });
    res.json({ success: true, sentTo: user.email + (_pvb === 'brand2' ? ' (Rememoir)' : ' (Campaignia)'), type: type, brand: _pvb || 'campaignia' });
  } catch (e) {
    console.error('Email preview error:', e.message);
    res.status(500).json({ error: (e && e.message) ? e.message : 'Failed to send preview.' });
  }
});

// v3.1.60 -- A DISPUTE ON ANY PURCHASE (Ian, 2026-10-12: "Email Support on every dispute... not just
// redeemed gifts"). To the alert address AND support, behind ALERTS_ENABLED like every alert. Plain facts
// and a link: whether to respond with evidence or accept is decided in Stripe. disputeAlertText is pure
// so the guard can drive it.
// info: { dispute (Stripe Dispute object), paymentIntentId, details (stripeProvider.paymentDetails, or
// null), gift ({ action, giftId } from handleGiftPaymentReversal, or null), livemode }
function disputeAlertText(info) {
  info = info || {};
  const d = info.dispute || {};
  const det = info.details || null;
  const money = (typeof d.amount === 'number') ? ((d.currency ? String(d.currency).toUpperCase() + ' ' : '') + (d.amount / 100).toFixed(2)) : 'unknown';
  const reason = String(d.reason || 'not given').replace(/_/g, ' ');
  const dueSecs = d.evidence_details && d.evidence_details.due_by;
  const due = dueSecs ? new Date(dueSecs * 1000).toISOString().slice(0, 10) : 'see Stripe';
  const meta = (det && det.metadata) || {};
  const smeta = (det && det.sessionMetadata) || {};
  const kind = meta.kind || smeta.kind || (smeta.pack_id ? 'pack' : '');
  const WHAT = { gift: 'a gift certificate', pass: 'a Gold Pass', print_order: 'a printed book order', pack: 'a token pack', upgrade: 'a plan upgrade' };
  const what = WHAT[kind] || (det && det.description) || 'not recorded on the payment (most likely a subscription payment); see Stripe';
  const g = info.gift;
  let giftLine = '';
  if (g && g.giftId) {
    giftLine = g.action === 'voided' ? ('Gift ' + g.giftId + ' was cancelled: its code no longer works.')
      : g.action === 'redeemed' ? ('Gift ' + g.giftId + ' had ALREADY BEEN REDEEMED. Nothing was taken back automatically; decide by hand.')
      : ('Gift ' + g.giftId + ': no change made.');
  }
  const link = 'https://dashboard.stripe.com/' + (info.livemode ? '' : 'test/') + (d.id ? ('disputes/' + d.id) : ('payments/' + (info.paymentIntentId || '')));
  const lines = ['A customer has disputed a payment (a chargeback).', '',
    'Amount: ' + money, 'Reason: ' + reason, 'Evidence due by: ' + due,
    'Customer: ' + ((det && det.email) || 'unknown'), 'What it was for: ' + what];
  if (giftLine) lines.push(giftLine);
  lines.push('Payment: ' + (info.paymentIntentId || 'unknown'), 'Dispute: ' + (d.id || 'unknown'), '',
    'Open it in Stripe: ' + link, '',
    'Nothing else was done automatically. Respond with evidence in Stripe before the deadline, or accept the dispute there.');
  return { subject: 'Payment disputed: ' + money + (WHAT[kind] ? ' (' + WHAT[kind] + ')' : ''), message: lines.join(String.fromCharCode(10)) };
}
async function sendDisputeAlertEmail(info) {
  const t = disputeAlertText(info);
  return sendAlertEmail(t.subject, t.message, { alsoSupport: true });
}

// v3.2.04 -- TD-939. CHANGING THE ACCOUNT EMAIL. Two emails, in the same dress as the sign-up
// confirmation: the link to the NEW address (nothing switches until it is clicked), and a heads-up
// to the OLD address so a change nobody asked for is noticed. Called from routes/auth.js.
function emailChangeShell(title, inner) {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <link href="${EMAIL_FONT_CSS}" rel="stylesheet">
  <style>
    body { font-family: Georgia, serif; background: ${TC['panel']}; color: ${TC['accent-pale']}; margin: 0; padding: 0; }
    .container { max-width: 520px; margin: 40px auto; background: ${TC['page-bg']}; border: 2px solid #000000; border-radius: 0; overflow: hidden; }
    .body { padding: 32px; }
    .title { font-size: 20px; color: ${TC['accent']}; margin-bottom: 12px; }
    .text { font-size: 14px; line-height: 1.7; color: ${TC['accent-pale']}; margin-bottom: 20px; }
    .btn { display: inline-block; padding: 14px 32px; background: ${TC['button-cta']}; color: ${TC['on-panel']}; text-decoration: none; border-radius:0; font-weight: 700; font-size: 14px; letter-spacing: 1px; }
    .footer { padding: 20px 32px; border-top: 1px solid rgba(${TC['accent-rgb']},0.15); font-size: 12px; color: rgba(${TC['accent-rgb']},0.4); text-align: center; }
  </style>
</head>
<body>
  <div class="container">
    <div style="line-height:0;font-size:0;"><img src="${EMAIL_ASSET_BASE}/Campaignia_Email_Banner_v2.png" alt="Campaignia - You make it legendary. Campaignia makes it forever." width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;" /></div>
    <div class="body">
      <div class="title">${title}</div>
      ${inner}
    </div>
    <div class="footer">
      campaignia.com &nbsp;&middot;&nbsp; You make it legendary. Campaignia makes it forever.
    </div>
  </div>
</body>
</html>`;
}
// v3.2.06/v3.2.07 -- Ian, 2026-10-18: these come from FROM_EMAIL (noreply@) like every other email, and the
// heads-up says in so many words to email support rather than "reply to this email". Replies still go to
// support. Same fallback as the other emails that name support.
function emailChangeSupport() { return String(process.env.SUPPORT_EMAIL || 'support@campaignia.com').trim(); }
function emailChangeEsc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

function emailChangeConfirmHTML(name, newEmail, url) {
  return emailChangeShell('Confirm your new email', `
      <div class="text">Greetings, ${emailChangeEsc(name || 'there')}.</div>
      <div class="text">You asked to change the email on your Campaignia account to <strong>${emailChangeEsc(newEmail)}</strong>. Click below to confirm it. Until you do, your account keeps using your current email. This link expires in 24 hours.</div>
      <div style="text-align:center;margin:28px 0;">
        <a href="${emailChangeEsc(url)}" class="btn">Confirm my new email</a>
      </div>
      <div class="text" style="font-size:12px;color:rgba(${TC['accent-rgb']},0.5);">If you didn't ask for this, you can ignore this email and nothing will change.</div>`);
}

function emailChangeNoticeHTML(name, maskedNewEmail) {
  return emailChangeShell('Your email is being changed', `
      <div class="text">Greetings, ${emailChangeEsc(name || 'there')}.</div>
      <div class="text">Someone signed in to your Campaignia account asked to change its email to <strong>${emailChangeEsc(maskedNewEmail)}</strong>. Nothing changes until the link sent to that address is clicked, and until then this address stays in charge of your account.</div>
      <div class="text">If this was you, there is nothing more to do here.</div>
      <div class="text">If it wasn't you, sign in and change your password straight away, then cancel the change on your My Account page. If you can't sign in, email us at <a href="mailto:${emailChangeEsc(emailChangeSupport())}" style="color:${TC['accent']};">${emailChangeEsc(emailChangeSupport())}</a> and we'll help.</div>`);
}

async function sendEmailChangeConfirmEmail(name, newEmail, url) {
  await sendEmail(newEmail, 'Confirm your new Campaignia email', emailChangeConfirmHTML(name, newEmail, url), { replyTo: emailChangeSupport() });
}
async function sendEmailChangeNoticeEmail(name, oldEmail, maskedNewEmail) {
  await sendEmail(oldEmail, 'Your Campaignia email is being changed', emailChangeNoticeHTML(name, maskedNewEmail), { replyTo: emailChangeSupport() });
}

module.exports = { sendEmailChangeConfirmEmail, sendEmailChangeNoticeEmail, disputeAlertText, sendDisputeAlertEmail, router, sendGiftEmail, giftEmail, sendGiftReceiptEmail, giftReceipt, giftBuyerCopy, sendGiftRedeemedEmail, giftRedeemedEmail, sendPurchaseReceiptEmail, sendPassEndingSoonEmail, sendPassExpiredEmail, sendOrderFailureReport, sendWelcomeEmail, sendVerificationEmail, sendInviteEmail, sendJoinNotificationEmail, sendPlayerJoinedWelcomeEmail, sendAlertEmail, sendOrderConfirmationEmail, sendOrderProblemEmail, sendReportEmail, sendFeedbackEmail, sendTrialLifecycleEmail, sendIdleWarningEmail, sendSuspendedEmail, sendPurgeWarningEmail, sendAccountClosedEmail, sendHelpTranscriptEmail };

// v3.3.01 -- TD-1037 ARTIST MARKETPLACE. Make contact and the review notes (routes/marketplace.js) send through
// the one sendEmail above, with the sender's address as reply-to so the two members talk directly.
// Added to the exports here rather than by editing the long list above.
module.exports.sendMarketplaceEmail = function (to, subject, html, replyTo) {
  return sendEmail(to, subject, html, replyTo ? { replyTo: replyTo, noWords: true } : { noWords: true });   // v3.4.79 -- members' own messages, sent as written
};

// v3.8.81 -- THE SO IT BEGINS CONTACT FORM (Ian, 2026-12-06). A visitor's message from so-it-begins.com goes to
// info@so-it-begins.com (Cloudflare forwards it to Ian's Zoho inbox) with the visitor as reply-to; the page never shows an
// address. Sent exactly as written (noWords). Throws on failure so the form can say it did not send.
module.exports.sendContactEmail = function (o) {
  function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  var html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#222;">' +
    '<p><strong>From:</strong> ' + esc(o.email) + '</p>' +
    '<p><strong>Subject:</strong> ' + esc(o.subject) + '</p>' +
    '<pre style="white-space:pre-wrap;font-family:inherit;background:#f4f4f4;border:1px solid #ddd;padding:12px;">' + esc(o.message) + '</pre>' +
    '<p style="color:#888;font-size:12px;">Sent from the contact form on ' + esc(o.site || 'so-it-begins.com') + ', ' + esc(new Date().toISOString()) + '</p></div>';
  return sendEmail(process.env.CONTACT_EMAIL || 'info@so-it-begins.com', '[so-it-begins.com] ' + String(o.subject).slice(0, 160), html, { replyTo: o.email, noWords: true });
};
