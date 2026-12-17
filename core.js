// Общая бизнес-логика: аккаунты, баланс, подписки и безопасный вход на продукт.
const crypto = require('crypto');
const db = require('./db');
const SESSION_DAYS = Math.max(1, Math.min(365, Math.floor(Number(process.env.SESSION_DAYS)) || 30));
// Длительность пробного периода в днях. TRIAL_DAYS=0 — пробный период выключен.
const _trialRaw = (process.env.TRIAL_DAYS || '').trim();
const TRIAL_DAYS = _trialRaw === '' ? 3 : Math.max(0, Math.min(365, Math.floor(Number(_trialRaw)) || 0));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randomCode() { let s = ''; for (const b of crypto.randomBytes(10)) s += ALPHABET[b % 32]; return s; }
const normalizeCode = input => String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
async function saveToken(userId, raw) {
  await db.query("INSERT INTO login_tokens(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '10 minutes')", [sha(raw), userId]);
}
async function createLoginLink(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await saveToken(userId, token);
  const base = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) throw new Error('PUBLIC_BASE_URL is not configured');
  return `${base.replace(/\/$/, '')}/login?token=${token}`;
}
async function createLoginCode(userId) { const code = randomCode(); await saveToken(userId, code); return code.slice(0,5) + '-' + code.slice(5); }
async function consumeToken(raw) {
  const q = await db.query('UPDATE login_tokens SET used_at=NOW() WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() RETURNING user_id', [sha(raw)]);
  return q.rowCount ? q.rows[0].user_id : null;
}
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+make_interval(days => $3))", [sha(token), userId, SESSION_DAYS]);
  return token;
}
async function getSubscription(userId) {
  const q = await db.query('SELECT expires_at FROM subscriptions WHERE user_id=$1 AND expires_at>NOW()', [userId]);
  return q.rowCount ? q.rows[0].expires_at : null;
}
async function getWallet(userId) {
  const q = await db.query('SELECT wallet_balance_kopecks FROM users WHERE id=$1', [userId]);
  return q.rowCount ? Number(q.rows[0].wallet_balance_kopecks) : 0;
}
async function extendSubscription(client, userId, days) {
  // Если подписка уже закончилась, прежняя личная ссылка навсегда перестаёт действовать (выдаётся новая).
  await client.query('UPDATE users SET link_key=NULL WHERE id=$1 AND EXISTS (SELECT 1 FROM subscriptions WHERE user_id=$1 AND expires_at<=NOW())', [userId]);
  const r = await client.query(
    `INSERT INTO subscriptions(user_id,expires_at) VALUES($1,NOW()+make_interval(days => $2))
     ON CONFLICT(user_id) DO UPDATE SET expires_at=GREATEST(subscriptions.expires_at,NOW())+make_interval(days => $2)
     RETURNING expires_at`, [userId, days]);
  return r.rows[0].expires_at;
}
async function grantDays(userId, days, adminTelegramId = null) {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const expiresAt = await extendSubscription(c, userId, days);
    await c.query("INSERT INTO payments(user_id,provider,days,amount_kopecks,status,paid_at) VALUES($1,'manual',$2,0,'paid',NOW())", [userId, days]);
    await c.query('COMMIT');
    return { expiresAt };
  } catch (e) { await c.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { c.release(); }
}
// Выдаёт пробный период один раз на аккаунт. Атомарно: повторный вызов (в т.ч. параллельный) вернёт null.
async function grantTrial(userId) {
  if (!TRIAL_DAYS) return null;
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const mark = await c.query('UPDATE users SET trial_granted_at=NOW() WHERE id=$1 AND trial_granted_at IS NULL RETURNING id', [userId]);
    if (!mark.rowCount) { await c.query('ROLLBACK'); return null; }
    const expiresAt = await extendSubscription(c, userId, TRIAL_DAYS);
    await c.query("INSERT INTO payments(user_id,provider,days,amount_kopecks,status,paid_at) VALUES($1,'trial',$2,0,'paid',NOW())", [userId, TRIAL_DAYS]);
    await c.query('COMMIT');
    return { expiresAt, days: TRIAL_DAYS };
  } catch (e) { await c.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { c.release(); }
}
const KEY_RE = /^[a-f0-9]{48}$/;
// Личная ссылка: одна и та же, пока действует подписка. Сама по себе вход не даёт — нужно подтверждение в Telegram.
async function getAccessLink(userId) {
  const base = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) throw new Error('PUBLIC_BASE_URL is not configured');
  const q = await db.query('UPDATE users SET link_key=COALESCE(link_key,$2) WHERE id=$1 RETURNING link_key', [userId, crypto.randomBytes(24).toString('hex')]);
  return `${base.replace(/\/$/, '')}/a/${q.rows[0].link_key}`;
}
async function findUserByKey(key) {
  if (!KEY_RE.test(String(key || ''))) return null;
  const q = await db.query('SELECT u.id,u.telegram_id,u.first_name,s.expires_at FROM users u LEFT JOIN subscriptions s ON s.user_id=u.id WHERE u.link_key=$1', [key]);
  if (!q.rowCount) return null;
  const r = q.rows[0];
  r.active = !!(r.expires_at && new Date(r.expires_at) > new Date());
  return r;
}
// Запрос входа: браузер получает secret (в cookie), бот — public_id (в кнопках). Подтвердить может только владелец аккаунта.
async function createLoginRequest(userId, ip, ua) {
  const recent = await db.query("SELECT COUNT(*)::int AS n FROM login_requests WHERE user_id=$1 AND created_at>NOW()-INTERVAL '10 minutes'", [userId]);
  if (recent.rows[0].n >= 5) return { tooMany: true };
  await db.query("UPDATE login_requests SET status='denied' WHERE user_id=$1 AND status='pending'", [userId]);
  const publicId = crypto.randomBytes(8).toString('hex'), secret = crypto.randomBytes(32).toString('hex');
  await db.query("INSERT INTO login_requests(public_id,secret_hash,user_id,ip,user_agent,expires_at) VALUES($1,$2,$3,$4,$5,NOW()+INTERVAL '5 minutes')",
    [publicId, sha(secret), userId, String(ip || '').slice(0, 64), String(ua || '').slice(0, 300)]);
  return { publicId, secret };
}
async function resolveLoginRequest(publicId, telegramId, approve) {
  const q = await db.query(
    `UPDATE login_requests r SET status=$3 FROM users u
     WHERE r.public_id=$1 AND u.id=r.user_id AND u.telegram_id=$2 AND r.status='pending' AND r.expires_at>NOW() RETURNING r.id`,
    [publicId, String(telegramId), approve ? 'approved' : 'denied']);
  return q.rowCount > 0;
}
async function claimLoginRequest(secret) {
  if (!/^[a-f0-9]{64}$/.test(String(secret || ''))) return { status: 'invalid' };
  const h = sha(secret);
  const ok = await db.query("UPDATE login_requests SET status='used' WHERE secret_hash=$1 AND status='approved' AND expires_at>NOW() RETURNING user_id", [h]);
  if (ok.rowCount) return { status: 'ok', userId: ok.rows[0].user_id };
  const q = await db.query('SELECT status,expires_at FROM login_requests WHERE secret_hash=$1', [h]);
  if (!q.rowCount || q.rows[0].status === 'used') return { status: 'invalid' };
  if (q.rows[0].status === 'denied') return { status: 'denied' };
  if (new Date(q.rows[0].expires_at) <= new Date()) return { status: 'expired' };
  return { status: 'pending' };
}
async function addBalance(telegramId, rubles, adminTelegramId) {
  const amount = Math.round(Number(rubles) * 100);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100000000) throw new Error('BAD_AMOUNT');
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const u = await c.query('SELECT id FROM users WHERE telegram_id=$1 FOR UPDATE', [String(telegramId)]);
    if (!u.rowCount) throw new Error('USER_NOT_FOUND');
    await c.query('UPDATE users SET wallet_balance_kopecks=wallet_balance_kopecks+$1 WHERE id=$2', [amount,u.rows[0].id]);
    await c.query("INSERT INTO wallet_transactions(user_id,type,amount_kopecks,description,admin_telegram_id) VALUES($1,'credit',$2,$3,$4)", [u.rows[0].id,amount,`Пополнение администратором на ${rubles} ₽`,adminTelegramId]);
    const bal = await c.query('SELECT wallet_balance_kopecks FROM users WHERE id=$1',[u.rows[0].id]);
    await c.query('COMMIT');
    return { userId:u.rows[0].id, balance:Number(bal.rows[0].wallet_balance_kopecks) };
  } catch(e) { await c.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { c.release(); }
}
async function purchaseDays(userId, days, priceKopecks) {
  if (![30,90].includes(days) || !Number.isSafeInteger(priceKopecks) || priceKopecks <= 0) throw new Error('BAD_PURCHASE');
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const u = await c.query('SELECT wallet_balance_kopecks FROM users WHERE id=$1 FOR UPDATE',[userId]);
    if (!u.rowCount) throw new Error('USER_NOT_FOUND');
    const balance = Number(u.rows[0].wallet_balance_kopecks);
    if (balance < priceKopecks) { await c.query('ROLLBACK'); return { insufficient:true, balance }; }
    await c.query('UPDATE users SET wallet_balance_kopecks=wallet_balance_kopecks-$1 WHERE id=$2',[priceKopecks,userId]);
    const expiresAt = await extendSubscription(c,userId,days);
    await c.query("INSERT INTO payments(user_id,provider,days,amount_kopecks,status,paid_at) VALUES($1,'wallet',$2,$3,'paid',NOW())",[userId,days,priceKopecks]);
    await c.query("INSERT INTO wallet_transactions(user_id,type,amount_kopecks,description) VALUES($1,'purchase',$2,$3)",[userId,priceKopecks,`Покупка доступа на ${days} дней`]);
    const b = await c.query('SELECT wallet_balance_kopecks FROM users WHERE id=$1',[userId]);
    await c.query('COMMIT');
    return { insufficient:false, expiresAt, balance:Number(b.rows[0].wallet_balance_kopecks) };
  } catch(e) { await c.query('ROLLBACK').catch(()=>{}); throw e; }
  finally { c.release(); }
}
async function revokeAccess(telegramId) {
  const q = await db.query('UPDATE subscriptions s SET expires_at=NOW() FROM users u WHERE s.user_id=u.id AND u.telegram_id=$1 RETURNING u.id',[String(telegramId)]);
  return q.rowCount > 0;
}
module.exports = { SESSION_DAYS, TRIAL_DAYS, grantTrial, getAccessLink, findUserByKey, createLoginRequest, resolveLoginRequest, claimLoginRequest, sha, normalizeCode, createLoginLink, createLoginCode, consumeToken, createSession, getSubscription, getWallet, grantDays, addBalance, purchaseDays, revokeAccess };
