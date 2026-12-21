import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { pool } from './db.js';
import { HttpError } from './errors.js';

const scrypt = promisify(scryptCb);
const SESSION_DAYS = 30;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt}$${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [, salt, hex] = stored.split('$');
  const key = await scrypt(password, salt, 64);
  const expected = Buffer.from(hex, 'hex');
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// Used when no account matches, so a failed login costs the same time either way.
let dummyHash;
const getDummyHash = async () => (dummyHash ??= await hashPassword('not-a-real-password'));

export const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

async function issueToken(userId) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await pool.query(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
    [sha256(token), userId, expiresAt],
  );
  return token;
}

export async function signup(body) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!EMAIL_RE.test(email) || email.length > 254) {
    throw new HttpError(400, 'invalid_input', 'Enter a valid email address.');
  }
  if (!name || name.length > 40) throw new HttpError(400, 'invalid_input', 'Name must be 1 to 40 characters.');
  if (password.length < 8 || password.length > 200) {
    throw new HttpError(400, 'invalid_input', 'Password must be 8 to 200 characters.');
  }
  // Signup always creates a fan. Admins are only created from configuration.
  const { rows: existing } = await pool.query('SELECT 1 FROM users WHERE email = $1', [email]);
  if (existing.length) throw new HttpError(409, 'email_taken', 'An account with this email already exists.');

  const { rows } = await pool.query(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'fan')
     RETURNING id, email, name, role`,
    [email, name, await hashPassword(password)],
  );
  return { token: await issueToken(rows[0].id), user: publicUser(rows[0]) };
}

export async function login(body) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  const user = rows[0];
  // Always run one scrypt so response time does not reveal whether the email exists.
  const ok = await verifyPassword(password, user?.password_hash ?? (await getDummyHash()));
  if (!user || !ok) throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect.');
  return { token: await issueToken(user.id), user: publicUser(user) };
}

export async function requireAuth(req, _res, next) {
  try {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
    if (!m) throw new HttpError(401, 'unauthenticated', 'Sign in to continue.');
    const { rows } = await pool.query(
      `SELECT u.id, u.email, u.name, u.role
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [sha256(m[1])],
    );
    if (!rows[0]) throw new HttpError(401, 'unauthenticated', 'Your session has expired. Sign in again.');
    req.user = rows[0];
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAdmin(req, _res, next) {
  if (req.user?.role !== 'admin') return next(new HttpError(403, 'forbidden', 'Only admins can do that.'));
  next();
}

// Creates or promotes the admin account named in the environment. Runs at boot.
export async function ensureAdmin() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return;
  await pool.query(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, 'Admin', $2, 'admin')
     ON CONFLICT (email) DO UPDATE SET role = 'admin'`,
    [email, await hashPassword(password)],
  );
}
