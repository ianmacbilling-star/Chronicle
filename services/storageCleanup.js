'use strict';
// v3.2.68 -- TD-1006. The monthly storage clean-up. Once a month each environment looks at pictures under uploads/ in
// its OWN bucket that nothing in its own database uses (services/storageAudit.js decides, history tables aside) and
// that are over 30 days old. Mode (Dashboard > Tools, the Monthly job toggle): report (Off, the default: email the
// numbers) or hold (On). 'off' (silent) is still understood but no longer offered.
// v3.2.69 -- TD-1006. Nothing is deleted from the main bucket by the clean-up any more (Ian 2026-10-24): an unused
// picture MOVES to the holding bucket (R2_HOLDING_BUCKET, default campaignia-holding) under <environment>/uploads/...,
// copied first, the copy checked, and only then removed from the main bucket. Put back copies pictures home; a picture
// put back is never moved again (the keep list). Pictures leave holding for good only by Ian's Empty holding button,
// or when the monthly run in Move to holding mode finds them held over 90 days (Ian 2026-10-24).
// Refused unless the environment is on its own bucket and the holding bucket is a third one, or when over 60% of the
// bucket looks unused (that would mean the check is wrong). Only counts are kept for the last run.
// v3.2.74 -- EVERY FOLDER (Ian, 2026-10-25): pictures, archived pictures, saved books / Bookshelf copies / order
// covers, published story PDFs (all over 30 days) and print PDFs (over 90). Held as <environment>/<folder>/<name>, so
// Put back returns each file to its folder. Besides the 60% brake on the whole bucket, a folder where more than 85%
// looks orphaned (with at least 10 files) is left alone that run -- the check failing for one folder looks like that.
const storage = require('../storage/storage');
const audit = require('./storageAudit');

const MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_UNUSED_SHARE = 0.6;
const MAX_FOLDER_SHARE = 0.85, FOLDER_MIN_FILES = 10;   // v3.2.74
const FOLDER_NAMES = ['uploads', 'archives', 'optimized', 'story', 'print'];
const MODES = ['off', 'report', 'hold'];
const KEEP_MAX = 20000;
const HOLD_DAYS = 90;
const S = { running: false, phase: null, done: 0, total: 0, startedAt: null, finishedAt: null, last: null, error: null, job: null };

async function getSetting(db, key) { try { const r = await db.prepare('SELECT value FROM app_settings WHERE setting_key = ?').get(key); return r ? r.value : null; } catch (e) { return null; } }
async function setSetting(db, key, value) {
  const ex = await db.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get(key);
  if (ex) await db.prepare('UPDATE app_settings SET value = ? WHERE setting_key = ?').run(String(value), key);
  else await db.prepare('INSERT INTO app_settings (setting_key, value) VALUES (?, ?)').run(key, String(value));
}
async function getMode(db) { let m = await getSetting(db, 'storage_cleanup_mode'); if (m === 'delete') m = 'hold'; return MODES.indexOf(m) >= 0 ? m : 'report'; }
async function setMode(db, m) { if (MODES.indexOf(m) < 0) throw new Error('Mode must be off, report or hold.'); await setSetting(db, 'storage_cleanup_mode', m); return m; }

// Pictures put back are never moved again.
async function getKeep(db) { try { const a = JSON.parse(await getSetting(db, 'storage_cleanup_keep') || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
async function addKeep(db, keys) {
  if (!keys.length) return;
  const set = new Set(await getKeep(db)); keys.forEach(function (k) { set.add(k); });
  await setSetting(db, 'storage_cleanup_keep', JSON.stringify(Array.from(set).slice(-KEEP_MAX)));
}

function envName() { return process.env.RAILWAY_ENVIRONMENT_NAME || process.env.NODE_ENV || 'local'; }
function holdPrefix() { return String(envName()).toLowerCase().replace(/[^a-z0-9-]/g, '-') + '/'; }
function heldKey(key) { return holdPrefix() + key; }

function holdingOk() {
  const own = storage.bucketName(), hold = storage.holdingBucket();
  const shared = String(process.env.R2_SHARED_BUCKET || '').trim();
  if (!hold) return { ok: false, why: 'No holding bucket is set.' };
  if (hold === own || hold === shared || hold === 'chronicle-images' || hold === 'campaignia-staging-images') return { ok: false, why: 'The holding bucket must be a bucket of its own, not ' + hold + '.' };
  return { ok: true, why: '' };
}
function deletionAllowed() {
  const env = envName(), own = storage.bucketName();
  const shared = String(process.env.R2_SHARED_BUCKET || '').trim();
  if (shared && shared === own) return { ok: false, why: 'R2_SHARED_BUCKET is this environment\'s own bucket.' };
  if (env === 'production' && own !== 'chronicle-images') return { ok: false, why: 'Production is expected on chronicle-images, but uses ' + own + '.' };
  if (env !== 'production' && own === 'chronicle-images') return { ok: false, why: 'This is ' + env + ', which must not move pictures out of production\'s bucket (chronicle-images). Set R2_BUCKET.' };
  return holdingOk();
}

async function status(db) {
  let last = null; try { last = JSON.parse(await getSetting(db, 'storage_cleanup_last') || 'null'); } catch (e) { last = null; }
  return { env: envName(), bucket: storage.bucketName(), holdBucket: storage.holdingBucket(), holdPrefix: holdPrefix(), mode: await getMode(db),
    allowed: deletionAllowed(), month: await getSetting(db, 'storage_cleanup_month'), keep: (await getKeep(db)).length,
    last: last, job: S.job, running: S.running, phase: S.phase, done: S.done, total: S.total, error: S.error };
}

// Four at a time, counting progress.
async function pool(list, fn) {
  let i = 0; S.total = list.length; S.done = 0;
  const w = async function () { while (i < list.length) { const x = list[i++]; await fn(x); S.done++; } };
  await Promise.all([w(), w(), w(), w()]);
}

// One picture to holding: copy, check the copy, then remove it from the main bucket. Throws if any step fails, so
// the picture stays where it was (or, if only the last step failed, sits in both, which is harmless).
async function moveOne(it, own, hold) {
  const r = await storage.copyBetween(own, it.key, hold, heldKey(it.key));
  if (r !== 'copied') throw new Error('not copied: ' + r);
  const h = await storage.headObject(hold, heldKey(it.key));
  if (!h || (it.size != null && h.size !== it.size)) throw new Error('the held copy did not check out');
  await storage.deleteKey(it.key);
}

// One run. doMove false = report only.
async function run(db, doMove, now) {
  now = now || Date.now();
  const rep = await audit.orphanReport(db, { now: now, forMove: true });   // v3.2.74 -- every folder
  if (rep.error) throw new Error(rep.error);
  const keep = new Set(await getKeep(db));
  const items = rep.items.filter(function (it) { return !keep.has(it.key); });
  const kept = rep.items.length - items.length;
  const unusedBytes = items.reduce(function (a, it) { return a + (it.size || 0); }, 0);
  const byFolder = {};
  (rep.folders || []).forEach(function (f) { byFolder[f.prefix.slice(0, -1)] = { listed: f.listed, waitDays: f.min_age_days, unused: 0, unusedBytes: 0, moved: 0, movedBytes: 0, skipped: false }; });
  items.forEach(function (it) { const b = byFolder[it.folder]; if (b) { b.unused++; b.unusedBytes += it.size || 0; } });
  const out = { at: new Date(now).toISOString(), env: rep.env, bucket: storage.bucketName(), holdBucket: storage.holdingBucket(), mode: doMove ? 'hold' : 'report',
    listed: rep.listed, listedBytes: rep.listed_bytes, inUse: rep.in_use, tooNew: rep.recent, unused: items.length, unusedBytes: unusedBytes, putBackBefore: kept,
    byFolder: byFolder, moved: 0, movedBytes: 0, nowInUse: 0, failed: 0, refused: '', skippedFolders: [], savedBooks: rep.saved_books || 0 };
  if (doMove && items.length) {
    const allowed = deletionAllowed();
    if (!allowed.ok) out.refused = allowed.why;
    else if (rep.listed && items.length / rep.listed > MAX_UNUSED_SHARE) out.refused = 'More than ' + Math.round(MAX_UNUSED_SHARE * 100) + '% of the bucket looks unused (' + items.length + ' of ' + rep.listed + '); nothing moved, as that suggests the check is wrong.';
    else {
      // v3.2.74 -- a folder that looks almost entirely orphaned is left alone this run.
      Object.keys(byFolder).forEach(function (k) { const b = byFolder[k]; if (b.listed >= FOLDER_MIN_FILES && b.unused / b.listed > MAX_FOLDER_SHARE) { b.skipped = true; out.skippedFolders.push(k); } });
      const fresh = await audit.referencedKeys(db);   // the last look, just before moving
      const todo = items.filter(function (it) { if (byFolder[it.folder] && byFolder[it.folder].skipped) return false; if (fresh.refs.has(it.key)) { out.nowInUse++; return false; } return true; });
      const own = storage.bucketName(), hold = storage.holdingBucket();
      S.phase = 'moving to holding';
      await pool(todo, async function (it) {
        try { await moveOne(it, own, hold); out.moved++; out.movedBytes += it.size || 0; const b = byFolder[it.folder]; if (b) { b.moved++; b.movedBytes += it.size || 0; } }
        catch (e) { out.failed++; }
      });
    }
  }
  await setSetting(db, 'storage_cleanup_last', JSON.stringify(out));
  return out;
}

function mb(n) { return ((n || 0) / 1048576).toFixed(1) + ' MB'; }
const FOLDER_LABELS = { uploads: 'pictures', archives: 'archived pictures', optimized: 'saved books and covers', story: 'story PDFs', print: 'print PDFs' };
// v3.8.35 -- the email says what happened this run, where things stand now, and what the next run will do (Ian,
// 2026-12-02: "I'm having a hard time telling what the current state is and what actually happened"). The monitor
// email shows this in a box about 64 characters wide, so every line stays under that.
const TABLE_LABELS = { uploads: 'Pictures', archives: 'Archived pictures', optimized: 'Saved books, covers', story: 'Story PDFs', print: 'Print PDFs' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function num(n) { return String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function mbc(n) { const s = ((n || 0) / 1048576).toFixed(1).split('.'); return num(+s[0]) + '.' + s[1] + ' MB'; }
function day(t) { const d = new Date(t); return isNaN(d) ? '?' : (d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear()); }
function dayShort(t) { const d = new Date(t); return isNaN(d) ? '?' : (d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()]); }
// The monthly run happens on the 1st (from 09:00 UTC): the next one after `now`.
function nextRunAt(now) { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 9, 0, 0); }
// What is in holding after this run, and what the next run will delete. Reads the holding bucket; moves nothing.
async function holdingNow(now) {
  const ok = holdingOk(); if (!ok.ok) return { error: ok.why };
  const h = await held();
  const next = nextRunAt(now), cut = next - HOLD_DAYS * 86400000;
  const out = { count: h.length, bytes: 0, oldest: null, byFolder: {}, nextRun: next, dueCount: 0, dueBytes: 0, firstDue: null };
  h.forEach(function (o) {
    out.bytes += o.size || 0;
    out.byFolder[o.folder] = (out.byFolder[o.folder] || 0) + 1;
    const t = Date.parse(o.heldSince || '');
    if (!isNaN(t)) {
      if (out.oldest == null || t < out.oldest) out.oldest = t;
      if (t <= cut) { out.dueCount++; out.dueBytes += o.size || 0; }
      else if (out.firstDue == null || t + HOLD_DAYS * 86400000 < out.firstDue) out.firstDue = t + HOLD_DAYS * 86400000;
    }
  });
  return out;
}
async function addHolding(o, now) { try { o.holding = await holdingNow(now || Date.now()); } catch (e) { o.holding = { error: (e && e.message) || 'could not read the holding bucket' }; } return o; }
function dots(label, w) { label = '  ' + label + ' '; while (label.length < w) label += '.'; return label + ' '; }   // label column, dotted out to w
function row(label, count, bytes) {
  let s = dots(label, 30) + pad(num(count), 6) + ' files';
  if (bytes != null) s += pad(mbc(bytes), 14);
  return s;
}
function pad(s, w, left) { s = String(s); while (s.length < w) s = left ? (s + ' ') : (' ' + s); return s; }
function summaryText(o) {
  const NL = String.fromCharCode(10), L = [], hold = o.mode === 'hold', H = o.holding || null;
  const envName = String(o.env || '').charAt(0).toUpperCase() + String(o.env || '').slice(1);
  const at = new Date(o.at);
  L.push(envName + ', ' + day(o.at) + ', ' + (isNaN(at) ? '' : (('0' + at.getUTCHours()).slice(-2) + ':' + ('0' + at.getUTCMinutes()).slice(-2) + ' UTC')));
  L.push('Main storage: ' + o.bucket);
  L.push('Holding: ' + o.holdBucket);
  L.push('');
  L.push('THIS RUN' + (hold ? '' : ' (report only: nothing was moved)'));
  if (hold) {
    L.push(row('Moved to holding', o.moved, o.movedBytes));
    if (o.emptied) {
      if (o.emptied.failed === -1) L.push(dots('Deleted for good', 30) + 'could not check holding');
      else L.push(row('Deleted for good', o.emptied.deleted, o.emptied.deletedBytes));
      L.push('    (only files held ' + HOLD_DAYS + '+ days are deleted)');
    }
    L.push(dots('Skipped, in use again', 30) + pad(num(o.nowInUse), 6));
    L.push(dots('Failed', 30) + pad(num(o.failed + (o.emptied && o.emptied.failed > 0 ? o.emptied.failed : 0)), 6));
    if (o.skippedFolders && o.skippedFolders.length) L.push('  Left alone (over 85% looked unused): ' + o.skippedFolders.map(function (k) { return TABLE_LABELS[k] || k; }).join(', '));
  } else {
    L.push(row('Would move to holding', o.unused, o.unusedBytes));
    L.push('  Turn the Monthly job On (Dashboard > Tools) to move them.');
  }
  if (o.refused) { L.push('  NOT MOVED: ' + o.refused); }
  L.push('');
  L.push('WHERE THINGS STAND NOW');
  const left = (o.listed || 0) - (o.moved || 0);
  L.push(row('Main storage', left, (o.listedBytes || 0) - (o.movedBytes || 0)));
  L.push('  ' + dots('In use', 28) + pad(num(o.inUse), 6));
  L.push('  ' + dots('Not used yet, too new', 28) + pad(num(o.tooNew), 6));
  L.push('      (moved if still unused at 30 days; print PDFs 90)');
  if (o.putBackBefore) L.push('  ' + dots('Put back before, kept', 28) + pad(num(o.putBackBefore), 6));
  const rest = left - (o.inUse || 0) - (o.tooNew || 0) - (o.putBackBefore || 0);
  if (rest > 0) L.push('  ' + dots('Unused, not moved', 28) + pad(num(rest), 6));
  if (H && !H.error) {
    L.push(row('Holding', H.count, H.bytes));
    if (H.oldest != null) L.push('  ' + dots('Oldest held since', 28) + day(H.oldest));
    L.push('    Put back or delete: Dashboard > Tools >');
    L.push('    Manage holding bucket');
  } else L.push(dots('Holding', 30) + 'could not be read' + (H && H.error ? (': ' + H.error) : ''));
  L.push('');
  L.push('NEXT RUN, about ' + day(H && H.nextRun ? H.nextRun : nextRunAt(Date.parse(o.at) || Date.now())));
  if (!hold) L.push('  The Monthly job is Off: nothing is moved or deleted.');
  else {
    if (H && !H.error) {
      L.push(row('Will be deleted for good', H.dueCount, H.dueBytes));
      if (!H.dueCount && H.firstDue) L.push('    (nothing reaches ' + HOLD_DAYS + ' days in holding until ' + dayShort(H.firstDue) + ')');
      else L.push('    (held ' + HOLD_DAYS + ' days by then)');
    }
    L.push(dots('May be moved to holding', 30) + 'up to ' + num(o.tooNew));
    L.push('    (any still unused and old enough by then)');
  }
  L.push('');
  const b = o.byFolder || {}, ks = FOLDER_NAMES.filter(function (k) { return b[k] || (H && H.byFolder && H.byFolder[k]); });
  L.push(pad('BY FOLDER', 22, true) + pad('Unused', 8) + pad(hold ? 'Moved' : '', 8) + pad('Held now', 10));
  let tu = 0, tm = 0, th = 0;
  ks.forEach(function (k) {
    const f = b[k] || { unused: 0, moved: 0 }, hn = H && H.byFolder ? (H.byFolder[k] || 0) : 0;
    tu += f.unused || 0; tm += f.moved || 0; th += hn;
    L.push(pad('  ' + TABLE_LABELS[k], 22, true) + pad(num(f.unused), 8) + pad(hold ? (f.skipped ? 'skipped' : num(f.moved)) : '', 8) + pad(H && !H.error ? num(hn) : '?', 10));
  });
  L.push(pad('  Total', 22, true) + pad(num(tu), 8) + pad(hold ? num(tm) : '', 8) + pad(H && !H.error ? num(th) : '?', 10));
  return L.join(NL);
}
function subjectLine(o) {
  if (o.mode !== 'hold') return 'Storage clean-up on ' + o.env + ': report only, ' + num(o.unused) + ' could move';
  return 'Storage clean-up on ' + o.env + ': ' + num(o.moved) + ' moved to holding, ' + num(o.emptied ? Math.max(0, o.emptied.deleted) : 0) + ' deleted';
}
async function mail(o) { try { await require('../routes/email').sendAlertEmail(subjectLine(o), summaryText(o)); } catch (e) {} }

// One background job at a time (a run, a put back, or emptying holding), with progress.
function startJob(phase, fn) {
  if (S.running) throw new Error('Something is already running (' + S.phase + ').');
  Object.assign(S, { running: true, phase: phase, done: 0, total: 0, startedAt: new Date().toISOString(), finishedAt: null, error: null });
  (async function () {
    try { await fn(); S.phase = 'finished'; }
    catch (e) { S.error = (e && e.message) || String(e); S.phase = 'error'; }
    finally { S.running = false; S.finishedAt = new Date().toISOString(); }
  })();
}

// The Dashboard's Run now.
async function runNow(db, doMove) {
  startJob('checking', async function () { const o = await run(db, !!doMove); await addHolding(o); S.last = o; await mail(o); });
  return status(db);
}

// The scheduler's monthly call. Marks the month BEFORE running, so a restart can never run it twice.
async function maybeMonthly(db, nowDate) {
  const now = nowDate || new Date();
  const month = now.toISOString().slice(0, 7);
  if (now.getUTCHours() < 9 && now.getUTCDate() === 1) return null;
  const mode = await getMode(db);
  if (mode === 'off') return null;
  if (await getSetting(db, 'storage_cleanup_month') === month) return null;
  if (S.running) return null;
  await setSetting(db, 'storage_cleanup_month', month);
  // v3.5.01 -- first, any picture still on fal goes to our storage and its rows are re-pointed (services/falCopy.js),
  // so nothing is judged under an old fal address. Its own try: a failure here never stops the clean-up.
  let fal = null;
  try { fal = await require('./falCopy').beforeMonthly(db); } catch (e) { console.error('[storage clean-up] pictures-on-fal step failed:', e && e.message); }
  S.running = true; S.phase = 'checking';
  try {
    const o = await run(db, mode === 'hold', now.getTime());
    if (fal) o.fal = { found: fal.found, copied: fal.copied, gone: fal.gone.length, failed: fal.failed.length };
    if (mode === 'hold' && holdingOk().ok) { try { S.phase = 'emptying holding'; o.emptied = await emptyOld(HOLD_DAYS, now.getTime()); } catch (e) { o.emptied = { days: HOLD_DAYS, deleted: 0, deletedBytes: 0, tooRecent: 0, failed: -1 }; }
      await setSetting(db, 'storage_cleanup_last', JSON.stringify(o)); }
    await addHolding(o, now.getTime());   // v3.8.35 -- what is in holding after the run, for the email
    S.last = o; S.phase = 'finished'; await mail(o); return o;
  }
  finally { S.running = false; S.finishedAt = new Date().toISOString(); }
}

// ---- Holding -------------------------------------------------------------------------------------------------
async function held() {   // v3.2.74 -- every folder of this environment
  const list = await storage.listObjects(holdPrefix(), storage.holdingBucket());
  return (list || []).map(function (o) { const key = o.key.slice(holdPrefix().length); return { key: key, folder: key.split('/')[0], size: o.size, heldSince: o.lastModified }; })
    .filter(function (o) { return FOLDER_NAMES.indexOf(o.folder) >= 0; });
}
async function holdingSummary() {
  const ok = holdingOk(); if (!ok.ok) return { bucket: storage.holdingBucket(), prefix: holdPrefix(), error: ok.why };
  const h = await held();
  const dates = h.map(function (o) { return o.heldSince; }).filter(Boolean).sort();
  const byFolder = {};
  h.forEach(function (o) { const b = byFolder[o.folder] = byFolder[o.folder] || { count: 0, bytes: 0 }; b.count++; b.bytes += o.size || 0; });
  return { bucket: storage.holdingBucket(), prefix: holdPrefix(), count: h.length, bytes: h.reduce(function (a, o) { return a + (o.size || 0); }, 0),
    oldest: dates[0] || null, newest: dates[dates.length - 1] || null, byFolder: byFolder };
}
async function heldCsv() {
  const h = await held();
  return 'key,folder,held_since,size_bytes\n' + h.map(function (o) { return o.key + ',' + o.folder + ',' + (o.heldSince || '') + ',' + (o.size || 0); }).join('\n') + '\n';
}

// A file's name or its web address -> the keys it could be: one when the folder is in it (an address always has
// it), one per folder for a bare name. [] when it cannot be read. v3.2.74 -- every folder (was uploads/ only).
function nameToKeys(s) {
  s = String(s || '').trim().split(/[?#]/)[0].replace(/[.,;:)\]'"]+$/, '');   // v3.2.70 -- a trailing full stop or comma
  if (!s) return [];
  const m = s.match(/(?:^|\/)(uploads|archives|optimized|story|print)\/([A-Za-z0-9._\-]+)$/);
  if (m) return (m[2] !== '.' && m[2] !== '..') ? [m[1] + '/' + m[2]] : [];
  if (!/^[A-Za-z0-9._\-]+$/.test(s) || s === '.' || s === '..') return [];
  return FOLDER_NAMES.map(function (f) { return f + '/' + s; });
}
function nameToKey(s) { const k = nameToKeys(s); return k.length ? k[0] : null; }   // kept for the old callers: a bare name reads as uploads/

// One picture home: never over a file that is already there; copy, check, then remove the held copy.
async function restoreOne(key, own, hold) {
  if (await storage.headObject(own, key)) return 'already';
  const r = await storage.copyBetween(hold, heldKey(key), own, key);
  if (r === 'missing') return 'notheld';
  if (r !== 'copied') throw new Error('not copied: ' + r);
  if (!(await storage.headObject(own, key))) throw new Error('not back');
  await storage.deleteHeld(heldKey(key));
  return 'restored';
}
async function restore(db, names, all) {
  const ok = holdingOk(); if (!ok.ok) throw new Error(ok.why);
  startJob('putting back', async function () {
    const res = { kind: 'restore', at: new Date().toISOString(), restored: 0, already: 0, notHeld: 0, unreadable: 0, failed: 0 };
    let keys;
    const heldList = await held();
    if (all) keys = heldList.map(function (o) { return o.key; });
    else {
      // v3.2.74 -- a bare name is looked up in every folder; the one that is held is the one put back.
      const heldSet = new Set(heldList.map(function (o) { return o.key; }));
      keys = []; (names || []).forEach(function (n) { const c = nameToKeys(n); if (!c.length) { if (String(n || '').trim()) res.unreadable++; return; }
        const k = c.filter(function (x) { return heldSet.has(x); })[0] || c[0]; if (keys.indexOf(k) < 0) keys.push(k); });
    }
    const own = storage.bucketName(), hold = storage.holdingBucket(), back = [];
    await pool(keys, async function (k) {
      try { const r = await restoreOne(k, own, hold); if (r === 'restored') { res.restored++; back.push(k); } else if (r === 'already') { res.already++; back.push(k); } else res.notHeld++; }
      catch (e) { res.failed++; }
    });
    await addKeep(db, back);
    S.job = res;
  });
  return status(db);
}
// v3.2.70 -- TD-1006. Put back every held picture that the check now finds in use (it learned to open saved books
// after 2,290 had been moved). Runs the full check first; never puts back what is still unused.
async function restoreInUse(db) {
  const ok = holdingOk(); if (!ok.ok) throw new Error(ok.why);
  startJob('checking what is in use', async function () {
    const res = { kind: 'restore', inUse: true, at: new Date().toISOString(), checked: 0, restored: 0, already: 0, notHeld: 0, unreadable: 0, failed: 0 };
    const fresh = await audit.referencedKeys(db);
    const h = await held();   // every folder since v3.2.74
    res.checked = h.length;
    const keys = h.map(function (o) { return o.key; }).filter(function (k) { return fresh.refs.has(k); });
    S.phase = 'putting back';
    const own = storage.bucketName(), hold = storage.holdingBucket();
    await pool(keys, async function (k) {
      try { const r = await restoreOne(k, own, hold); if (r === 'restored') res.restored++; else if (r === 'already') res.already++; else res.notHeld++; }
      catch (e) { res.failed++; }
    });
    S.job = res;
  });
  return status(db);
}
async function emptyHolding(db, olderThanDays) {
  const ok = holdingOk(); if (!ok.ok) throw new Error(ok.why);
  const days = Math.max(0, parseInt(olderThanDays, 10) || 0);
  startJob('emptying holding', async function () { S.job = await emptyOld(days); });
  return status(db);
}
// This environment's held pictures held at least `days` days (0 = all), deleted for good.
async function emptyOld(days, now) {
  const res = { kind: 'empty', at: new Date(now || Date.now()).toISOString(), days: days, deleted: 0, deletedBytes: 0, tooRecent: 0, failed: 0 };
  const cut = (now || Date.now()) - days * 86400000;
  const h = await held();
  const todo = h.filter(function (o) { const t = Date.parse(o.heldSince || ''); if (days && !(t <= cut)) { res.tooRecent++; return false; } return true; });
  await pool(todo, async function (o) {
    try { await storage.deleteHeld(heldKey(o.key)); res.deleted++; res.deletedBytes += o.size || 0; }
    catch (e) { res.failed++; }
  });
  return res;
}

module.exports = { status, run, runNow, maybeMonthly, getMode, setMode, deletionAllowed, holdingOk, summaryText, holdingSummary, heldCsv,
  nameToKey, nameToKeys, restore, restoreInUse, emptyHolding, MIN_AGE_MS, MAX_UNUSED_SHARE, MAX_FOLDER_SHARE, HOLD_DAYS,
  getKeep };   // v3.5.06 -- the report reads the same keep list the move does
