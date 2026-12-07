// Sign-in: users, passwords and sessions.
// Roles: OWNER can do everything; VIEWER can see everything and change nothing (enforced on the server
// for every request, not just hidden in the screens).
// Passwords are stored as scrypt hashes (never in plain text). A session is a random token in an
// HttpOnly cookie; only a hash of the token is stored, so a copy of the database can't be used to sign in.
const crypto = require('node:crypto');
const { ValidationError } = require('./ledger');

const ROLES = { OWNER: 'Owner', VIEWER: 'Viewer (view only)' };
const SESSION_DAYS = 14;
const COOKIE = 'gl_session';
const fail = (msg) => { throw new ValidationError(msg); };
const clean = (s) => (s == null ? '' : String(s).trim());
const now = () => new Date().toISOString();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const test = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}

function checkPassword(password) {
  if (String(password || '').length < 8) fail('Passwords need at least 8 characters');
  if (String(password).length > 200) fail('That password is too long');
}

const publicUser = (u) => u && { id: u.id, username: u.username, name: u.name, role: u.role, role_label: ROLES[u.role], is_active: !!u.is_active, created_at: u.created_at, last_login_at: u.last_login_at };
const userCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
const activeOwners = (db) => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'OWNER' AND is_active = 1").get().n;

function validateUser(db, input, existingId = null) {
  const username = clean(input.username).toLowerCase();
  if (!/^[a-z0-9._@-]{3,50}$/.test(username)) fail('Username: 3–50 letters, numbers, dots, dashes or @ (no spaces)');
  const name = clean(input.name) || fail('Name is required (it appears in the audit log)');
  const role = clean(input.role).toUpperCase() || 'VIEWER';
  if (!ROLES[role]) fail('Role must be Owner or Viewer');
  const taken = db.prepare('SELECT id FROM users WHERE username = ? AND id <> ?').get(username, existingId ?? 0);
  if (taken) fail(`The username "${username}" is already taken`);
  return { username, name, role };
}

function createUser(db, input) {
  const u = validateUser(db, input);
  checkPassword(input.password);
  const r = db.prepare('INSERT INTO users (username, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(u.username, u.name, u.role, hashPassword(input.password), now());
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid));
}

// First account, created from the computer running the app. Always an owner.
function setupOwner(db, input) {
  if (userCount(db) > 0) fail('Setup is already done. Sign in instead');
  return createUser(db, { ...input, role: 'OWNER' });
}

function listUsers(db) {
  return db.prepare('SELECT * FROM users ORDER BY is_active DESC, role, name COLLATE NOCASE').all().map(publicUser);
}

function updateUser(db, id, input, actor) {
  const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id) || fail('User not found');
  const u = validateUser(db, { ...existing, ...input }, id);
  const is_active = input.is_active === undefined ? existing.is_active : (input.is_active ? 1 : 0);
  // Never lock everyone out: the last active owner stays an active owner.
  const losesOwner = existing.role === 'OWNER' && existing.is_active && (u.role !== 'OWNER' || !is_active);
  if (losesOwner && activeOwners(db) <= 1) fail('This is the only owner. Add another owner first, or keep this one');
  if (actor && actor.id === id && !is_active) fail("You can't deactivate your own account");
  db.prepare('UPDATE users SET username = ?, name = ?, role = ?, is_active = ? WHERE id = ?').run(u.username, u.name, u.role, is_active, id);
  if (!is_active || u.role !== existing.role) endSessions(db, id); // takes effect right away
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

// An owner sets a new password for someone (e.g. they forgot theirs). Signs them out everywhere.
function resetPassword(db, id, password) {
  db.prepare('SELECT id FROM users WHERE id = ?').get(id) || fail('User not found');
  checkPassword(password);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), id);
  endSessions(db, id);
  return { ok: true };
}

// Anyone can change their own password; other devices are signed out.
function changeOwnPassword(db, user, { current_password, new_password }, keepToken) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  if (!verifyPassword(current_password, row.password_hash)) fail('Your current password is not correct');
  checkPassword(new_password);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(new_password), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(user.id, sha256(keepToken || ''));
  return { ok: true };
}

// ---------- sign-in attempts: slow down password guessing ----------
const attempts = new Map(); // key -> { count, until }
const LIMIT = 8, LOCK_MINUTES = 15;
function throttled(key) {
  const a = attempts.get(key);
  return a && a.count >= LIMIT && a.until > Date.now() ? Math.ceil((a.until - Date.now()) / 60000) : 0;
}
function noteFailure(key) {
  const a = attempts.get(key) && attempts.get(key).until > Date.now() ? attempts.get(key) : { count: 0 };
  attempts.set(key, { count: a.count + 1, until: Date.now() + LOCK_MINUTES * 60000 });
}

function login(db, { username, password }, ip) {
  const user = clean(username).toLowerCase();
  for (const key of [`u:${user}`, `ip:${ip}`]) {
    const wait = throttled(key);
    if (wait) fail(`Too many failed sign-in attempts. Try again in ${wait} minute${wait === 1 ? '' : 's'}`);
  }
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(user);
  // Same message whether the username or the password is wrong, so usernames can't be discovered.
  const ok = row && verifyPassword(password, row.password_hash);
  if (!ok || !row.is_active) {
    noteFailure(`u:${user}`); noteFailure(`ip:${ip}`);
    fail(ok ? 'This account has been deactivated. Ask the owner to turn it back on' : 'Wrong username or password');
  }
  attempts.delete(`u:${user}`);
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(sha256(token), row.id, now(), expires);
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), row.id);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()); // tidy up old sessions
  return { token, expires, user: publicUser(row) };
}

function userForToken(db, token) {
  if (!token) return null;
  const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.is_active = 1`).get(sha256(token), now());
  return row ? publicUser(row) : null;
}

function logout(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}
function endSessions(db, userId) { db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId); }

function readCookie(req, name = COOKIE) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function sessionCookie(token, { secure, expires } = {}) {
  const parts = [`${COOKIE}=${token ? encodeURIComponent(token) : ''}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  parts.push(token ? `Expires=${new Date(expires).toUTCString()}` : 'Max-Age=0');
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// The very first account can only be created from the computer running the app (not over the
// network or through a tunnel), so nobody else can claim the owner account.
function isLocalRequest(req) {
  const ip = req.socket.remoteAddress || '';
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  const proxied = req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-host'];
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip) && ['localhost', '127.0.0.1', '[::1]'].includes(host) && !proxied;
}

// The visitor's real address. Through Cloudflare's tunnel every request arrives from this computer
// (127.0.0.1), with the visitor's address in CF-Connecting-IP; only trust that header from the tunnel.
function clientIp(req) {
  const ip = req.socket.remoteAddress || '';
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);
  return (loopback && (req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim())) || ip;
}

module.exports = {
  clientIp,
  ROLES, COOKIE, hashPassword, verifyPassword, userCount, createUser, setupOwner, listUsers, updateUser, resetPassword,
  changeOwnPassword, login, logout, userForToken, readCookie, sessionCookie, isLocalRequest,
};
