import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import { pool } from '../db/pool';
import { config } from '../config';

const COOKIE_NAME = 'seatline_session';
const SCRYPT_BYTES = 64;
const SESSION_SECONDS = config.sessionTtlSeconds;

export interface AuthUser { id: string; email: string; displayName: string }

function scrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, SCRYPT_BYTES, (error, key) => error ? reject(error) : resolve(key as Buffer));
  });
}

async function passwordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt);
  return `${salt.toString('hex')}:${derived.toString('hex')}`;
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [saltHex, expectedHex] = stored.split(':');
  if (!saltHex || !expectedHex) return false;
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'));
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function hashToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return undefined; }
  }
  return undefined;
}

function cookieValue(token: string, maxAge: number): string {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.isProduction ? '; Secure' : ''}`;
}

async function createSession(userId: string, res: Response): Promise<void> {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_SECONDS * 1000);
  await pool.query('INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)', [hashToken(token), userId, expiresAt]);
  await pool.query('DELETE FROM auth_sessions WHERE expires_at <= now()');
  res.setHeader('Set-Cookie', cookieValue(token, SESSION_SECONDS));
}

export async function register(email: string, displayName: string, password: string, res: Response): Promise<AuthUser> {
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedName = displayName.trim();
  const hash = await passwordHash(password);
  const id = randomUUID();
  try {
    await pool.query('INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)', [id, normalizedEmail, normalizedName, hash]);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw Object.assign(new Error('An account with this email already exists'), { statusCode: 409, code: 'EMAIL_IN_USE' });
    throw error;
  }
  await createSession(id, res);
  return { id, email: normalizedEmail, displayName: normalizedName };
}

export async function login(email: string, password: string, res: Response): Promise<AuthUser> {
  const result = await pool.query('SELECT id,email,display_name,password_hash FROM users WHERE lower(email)=lower($1)', [email.trim()]);
  if (!result.rowCount || !(await passwordMatches(password, result.rows[0].password_hash))) {
    throw Object.assign(new Error('Email or password is incorrect'), { statusCode: 401, code: 'INVALID_CREDENTIALS' });
  }
  const user = result.rows[0];
  await createSession(user.id, res);
  return { id: user.id, email: user.email, displayName: user.display_name };
}

export async function logout(req: Request, res: Response): Promise<void> {
  const token = readCookie(req, COOKIE_NAME);
  if (token) await pool.query('DELETE FROM auth_sessions WHERE token_hash=$1', [hashToken(token)]);
  res.setHeader('Set-Cookie', cookieValue('', 0));
}

export async function resolveSession(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = readCookie(req, COOKIE_NAME);
  if (!token || token.length !== 64) { next(); return; }
  try {
    const result = await pool.query(
      `SELECT u.id,u.email,u.display_name FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()`,
      [hashToken(token)]
    );
    if (result.rowCount) {
      const row = result.rows[0];
      req.authUser = { id: row.id, email: row.email, displayName: row.display_name };
      req.userId = row.id;
    }
    next();
  } catch (error) { next(error); }
}

export const sessionCookieName = COOKIE_NAME;

declare global {
  namespace Express {
    interface Request { userId?: string; authUser?: AuthUser }
  }
}
