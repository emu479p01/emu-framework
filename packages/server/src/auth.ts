import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DataContext } from '@emu/core';
import { clientAddressKey } from './clientAddress.js';

const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
export const MIN_PASSWORD_LENGTH = 12;
/** Failed sign-ins per username and client address before that pair is locked. */
export const LOGIN_MAX_FAILURES = 5;
/** How long a locked pair stays locked. Failures older than this start a new count. */
export const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_RECORD_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Failures for one username, from any address, before further attempts are slowed down. */
export const LOGIN_ACCOUNT_SOFT_LIMIT = 50;
const LOGIN_MAX_THROTTLE_MS = 60 * 1000;
/** How long a browser that signed in successfully is exempt from the account-wide throttle. */
export const LOGIN_TRUST_MS = 30 * 24 * 60 * 60 * 1000;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 32);
  return timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

let dummyPasswordHash: string | undefined;
/**
 * Spends the same scrypt time as a real password check. Used for unknown, disabled and locked
 * usernames so response timing does not reveal whether a username exists or is locked.
 */
export function equalizeLoginTiming(password: string): void {
  dummyPasswordHash ??= hashPassword(randomBytes(16).toString('hex'));
  verifyPassword(password, dummyPasswordHash);
}

export interface AuthUser {
  username: string;
  displayName: string;
  locale: string;
}

/** Validates credentials and creates a DB session; returns the token or null. */
export function login(ctx: DataContext, username: string, password: string): string | null {
  const user = ctx.select('FW_User').whereEq({ username }).firstOnly();
  if (!user || !user.f.enabled) {
    equalizeLoginTiming(password);
    return null;
  }
  if (!verifyPassword(password, user.f.passwordHash as string)) return null;

  const token = randomUUID() + randomBytes(16).toString('hex');
  ctx
    .newRecord('FW_Session')
    .setMany({
      token,
      username,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    })
    .insert();
  return token;
}

/** Minimal shape of the better-sqlite3 handle the framework database exposes. */
export interface SqliteHandle {
  exec(sql: string): unknown;
  prepare(sql: string): { get(...params: unknown[]): unknown; run(...params: unknown[]): unknown };
}

/** Match the exact username used by the case-sensitive sign-in lookup. */
export function loginLockKey(username: string): string {
  return username.length <= 128 ? username : `sha256:${createHash("sha256").update(username).digest("hex")}:${username.slice(0, 64)}`;
}

/** Lock row for one username from one client address. Usernames cannot contain '|', so the pair is unambiguous. */
function pairKey(username: string, ip: string): string {
  return `ip:${clientAddressKey(ip)}|${loginLockKey(username)}`;
}

/** Account-wide row. Usernames cannot contain '|', so it cannot collide with a plain username row. */
function accountKey(username: string): string {
  return `acct|${loginLockKey(username)}`;
}

/**
 * Trust is bound to a random per-browser token, not to the client address: many clients can share
 * one address (NAT, or a reverse proxy), and an address exemption would cover all of them.
 */
function trustKey(username: string, deviceToken: string): string {
  return `${createHash('sha256').update(deviceToken).digest('hex')}|${loginLockKey(username)}`;
}

export function ensureLoginLockTable(db: SqliteHandle): void {
  db.exec(`CREATE TABLE IF NOT EXISTS "FW_LoginLock" (
    username TEXT PRIMARY KEY,
    failures INTEGER NOT NULL DEFAULT 0,
    lastFailureAt TEXT NOT NULL,
    lockedUntil TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS "FW_LoginTrust" (
    key TEXT PRIMARY KEY,
    lastSuccessAt TEXT NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0
  )`);
  pruneLoginTrust(db, Date.now());
}

function pruneLoginTrust(db: SqliteHandle, now: number): void {
  db.prepare('DELETE FROM "FW_LoginTrust" WHERE lastSuccessAt < ?').run(new Date(now - LOGIN_TRUST_MS).toISOString());
}

export function isTrustedDevice(db: SqliteHandle, username: string, deviceToken: string | undefined, now: number): boolean {
  if (!deviceToken) return false;
  return Boolean(db.prepare('SELECT 1 FROM "FW_LoginTrust" WHERE key=? AND lastSuccessAt >= ?')
    .get(trustKey(username, deviceToken), new Date(now - LOGIN_TRUST_MS).toISOString()));
}

/** Records a successful sign-in from the browser holding `deviceToken`. */
export function rememberLoginDevice(db: SqliteHandle, username: string, deviceToken: string, now: number = Date.now(), previousToken?: string): void {
  pruneLoginTrust(db, now);
  if (previousToken) db.prepare('DELETE FROM "FW_LoginTrust" WHERE key=?').run(trustKey(username, previousToken));
  db.prepare(`INSERT INTO "FW_LoginTrust" (key, lastSuccessAt, failures) VALUES (?,?,0)
    ON CONFLICT(key) DO UPDATE SET lastSuccessAt=excluded.lastSuccessAt, failures=0`)
    .run(trustKey(username, deviceToken), new Date(now).toISOString());
}

/** Forgets every trusted browser for a username, e.g. after a password change. */
export function revokeLoginTrust(db: SqliteHandle, username: string): void {
  db.prepare(`DELETE FROM "FW_LoginTrust" WHERE substr(key, instr(key,'|')+1)=?`).run(loginLockKey(username));
}

function lockedUntilOf(db: SqliteHandle, key: string, now: number): string | null {
  const row = db.prepare('SELECT lockedUntil FROM "FW_LoginLock" WHERE username=?').get(key) as { lockedUntil: string | null } | undefined;
  if (!row?.lockedUntil) return null;
  return Date.parse(row.lockedUntil) > now ? row.lockedUntil : null;
}

/** Options for HTTP sign-ins: `throttlePair` when the client address may be shared by everyone. */
export interface LoginAttemptOptions { throttlePair?: boolean; deviceToken?: string }

/** HTTP sign-ins are checked per client address and, unless the browser is trusted, per account. */
export function activeLoginLock(db: SqliteHandle, username: string, now: number = Date.now(), ip?: string, options: LoginAttemptOptions = {}): string | null {
  if (ip === undefined) return lockedUntilOf(db, loginLockKey(username), now);
  const trusted = isTrustedDevice(db, username, options.deviceToken, now);
  if (trusted && options.throttlePair) return null;
  return lockedUntilOf(db, pairKey(username, ip), now)
    ?? (trusted ? null : lockedUntilOf(db, accountKey(username), now));
}

/** `delayFor` returns how long to block after the given number of failures (0 = not at all). */
function countFailure(db: SqliteHandle, key: string, delayFor: (failures: number) => number, resetOnBlock: boolean, now: number): { locked: boolean; lockedUntil: string | null } {
  const row = db.prepare('SELECT failures, lastFailureAt FROM "FW_LoginLock" WHERE username=?').get(key) as { failures: number; lastFailureAt: string } | undefined;
  const stale = !row || now - Date.parse(row.lastFailureAt) > LOGIN_LOCK_MS;
  let failures = (stale ? 0 : row.failures) + 1;
  const delay = delayFor(failures);
  const lockedUntil = delay > 0 ? new Date(now + delay).toISOString() : null;
  if (lockedUntil && resetOnBlock) failures = 0;
  db.prepare(`INSERT INTO "FW_LoginLock" (username, failures, lastFailureAt, lockedUntil) VALUES (?,?,?,?)
    ON CONFLICT(username) DO UPDATE SET failures=excluded.failures, lastFailureAt=excluded.lastFailureAt, lockedUntil=excluded.lockedUntil`)
    .run(key, failures, new Date(now).toISOString(), lockedUntil);
  return { locked: lockedUntil !== null, lockedUntil };
}

const pairLock = (failures: number): number => (failures >= LOGIN_MAX_FAILURES ? LOGIN_LOCK_MS : 0);
const pairThrottle = (failures: number): number =>
  failures >= LOGIN_MAX_FAILURES ? Math.min(LOGIN_MAX_THROTTLE_MS, 5000 * 2 ** (failures - LOGIN_MAX_FAILURES)) : 0;
const accountThrottle = (failures: number): number =>
  failures >= LOGIN_ACCOUNT_SOFT_LIMIT ? Math.min(LOGIN_MAX_THROTTLE_MS, 2000 * 2 ** ((failures - LOGIN_ACCOUNT_SOFT_LIMIT) / 10)) : 0;

/** Call only for attempts whose password was actually checked. */
export function recordLoginFailure(db: SqliteHandle, username: string, now: number = Date.now(), ip?: string, options: LoginAttemptOptions = {}): { locked: boolean; lockedUntil: string | null; accountThrottledUntil: string | null } {
  let outcome: { locked: boolean; lockedUntil: string | null };
  let accountThrottledUntil: string | null = null;
  if (ip === undefined) {
    outcome = countFailure(db, loginLockKey(username), pairLock, true, now);
  } else {
    outcome = options.throttlePair
      ? countFailure(db, pairKey(username, ip), pairThrottle, false, now)
      : countFailure(db, pairKey(username, ip), pairLock, true, now);
    accountThrottledUntil = countFailure(db, accountKey(username), accountThrottle, false, now).lockedUntil;
  }
  // A trusted browser that keeps failing loses its exemption.
  if (options.deviceToken) {
    const key = trustKey(username, options.deviceToken);
    db.prepare('UPDATE "FW_LoginTrust" SET failures=failures+1 WHERE key=?').run(key);
    db.prepare('DELETE FROM "FW_LoginTrust" WHERE key=? AND failures>=?').run(key, LOGIN_MAX_FAILURES);
  }
  // Keep the table bounded when attackers try many distinct usernames.
  db.prepare('DELETE FROM "FW_LoginLock" WHERE lastFailureAt < ? AND (lockedUntil IS NULL OR lockedUntil < ?)')
    .run(new Date(now - LOGIN_RECORD_RETENTION_MS).toISOString(), new Date(now).toISOString());
  return { ...outcome, accountThrottledUntil };
}

/**
 * Clears the failure counts after a successful sign-in (this address and the plain username row).
 * The account row is kept: it expires by its window, so the owner signing in does not reset an attacker's throttle.
 */
export function clearLoginFailures(db: SqliteHandle, username: string, ip?: string): void {
  db.prepare('DELETE FROM "FW_LoginLock" WHERE username=?').run(loginLockKey(username));
  if (ip !== undefined) db.prepare('DELETE FROM "FW_LoginLock" WHERE username=?').run(pairKey(username, ip));
}

/** Administrator unlock: removes every lock and failure count for the username, from any address. */
export function unlockLogin(db: SqliteHandle, username: string): void {
  const key = loginLockKey(username);
  db.prepare(`DELETE FROM "FW_LoginLock" WHERE username=? OR username=? OR (substr(username,1,3)='ip:' AND substr(username, instr(username,'|')+1)=?)`).run(key, accountKey(username), key);
}

export function createSession(ctx: DataContext, username: string): string {
  const token = randomUUID() + randomBytes(16).toString('hex');
  ctx.newRecord('FW_Session').setMany({
    token,
    username,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
  }).insert();
  return token;
}

export function revokeSessions(ctx: DataContext, username: string): void {
  for (const session of ctx.select('FW_Session').whereEq({ username }).toArray()) session.delete();
}

export function logout(ctx: DataContext, token: string): void {
  const session = ctx.select('FW_Session').whereEq({ token }).firstOnly();
  session?.delete();
}

export function resolveSession(ctx: DataContext, token: string | undefined): AuthUser | null {
  if (!token) return null;
  const session = ctx.select('FW_Session').whereEq({ token }).firstOnly();
  if (!session) return null;
  if (new Date(session.f.expiresAt as string) < new Date()) {
    session.delete();
    return null;
  }
  const user = ctx.select('FW_User').whereEq({ username: session.f.username }).firstOnly();
  if (!user || !user.f.enabled) return null;
  return {
    username: user.f.username as string,
    displayName: (user.f.displayName as string) ?? (user.f.username as string),
    locale: (user.f.locale as string) || 'en',
  };
}
