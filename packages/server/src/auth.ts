import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DataContext } from '@emu/core';

const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
export const MIN_PASSWORD_LENGTH = 12;
/** Failed sign-ins per username before the username is locked. */
export const LOGIN_MAX_FAILURES = 5;
/** How long a locked username stays locked. Failures older than this start a new count. */
export const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_RECORD_RETENTION_MS = 24 * 60 * 60 * 1000;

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

/**
 * Failed sign-ins per username across all client addresses before the username is locked for everyone.
 * It is far above LOGIN_MAX_FAILURES so one attacker cannot lock an account with a handful of requests,
 * but a distributed guessing run against one name is still stopped. An administrator can unlock it.
 */
export const LOGIN_USER_MAX_FAILURES = 50;

/** Lock row for one username from one client address. Usernames cannot contain '|', so the pair is unambiguous. */
function pairKey(username: string, ip: string): string {
  return `ip:${ip}|${loginLockKey(username)}`;
}

export function ensureLoginLockTable(db: SqliteHandle): void {
  db.exec(`CREATE TABLE IF NOT EXISTS "FW_LoginLock" (
    username TEXT PRIMARY KEY,
    failures INTEGER NOT NULL DEFAULT 0,
    lastFailureAt TEXT NOT NULL,
    lockedUntil TEXT
  )`);
}

function lockedUntilOf(db: SqliteHandle, key: string, now: number): string | null {
  const row = db.prepare('SELECT lockedUntil FROM "FW_LoginLock" WHERE username=?').get(key) as { lockedUntil: string | null } | undefined;
  if (!row?.lockedUntil) return null;
  return Date.parse(row.lockedUntil) > now ? row.lockedUntil : null;
}

/**
 * Returns the lock expiry (ISO) while sign-in is locked, otherwise null. Persisted in FW_LoginLock.
 * With a client address, the lock applies to that username from that address, or to the username
 * everywhere once it has had LOGIN_USER_MAX_FAILURES failures. Without one, only the username-wide row counts.
 */
export function activeLoginLock(db: SqliteHandle, username: string, now: number = Date.now(), ip?: string): string | null {
  const userWide = lockedUntilOf(db, loginLockKey(username), now);
  if (ip === undefined) return userWide;
  return lockedUntilOf(db, pairKey(username, ip), now) ?? userWide;
}

function countFailure(db: SqliteHandle, key: string, max: number, now: number): { locked: boolean; lockedUntil: string | null } {
  const row = db.prepare('SELECT failures, lastFailureAt FROM "FW_LoginLock" WHERE username=?').get(key) as { failures: number; lastFailureAt: string } | undefined;
  const stale = !row || now - Date.parse(row.lastFailureAt) > LOGIN_LOCK_MS;
  let failures = (stale ? 0 : row.failures) + 1;
  let lockedUntil: string | null = null;
  if (failures >= max) {
    lockedUntil = new Date(now + LOGIN_LOCK_MS).toISOString();
    failures = 0;
  }
  db.prepare(`INSERT INTO "FW_LoginLock" (username, failures, lastFailureAt, lockedUntil) VALUES (?,?,?,?)
    ON CONFLICT(username) DO UPDATE SET failures=excluded.failures, lastFailureAt=excluded.lastFailureAt, lockedUntil=excluded.lockedUntil`)
    .run(key, failures, new Date(now).toISOString(), lockedUntil);
  return { locked: lockedUntil !== null, lockedUntil };
}

/**
 * Counts one failed sign-in. With a client address the failure counts against that username+address
 * (locked after LOGIN_MAX_FAILURES) and against the username overall (locked after LOGIN_USER_MAX_FAILURES),
 * so a stranger cannot lock someone else's account from another address. Without an address it keeps the
 * older username-only behavior.
 */
export function recordLoginFailure(db: SqliteHandle, username: string, now: number = Date.now(), ip?: string): { locked: boolean; lockedUntil: string | null } {
  const key = loginLockKey(username);
  let outcome: { locked: boolean; lockedUntil: string | null };
  if (ip === undefined) outcome = countFailure(db, key, LOGIN_MAX_FAILURES, now);
  else {
    outcome = countFailure(db, pairKey(username, ip), LOGIN_MAX_FAILURES, now);
    countFailure(db, key, LOGIN_USER_MAX_FAILURES, now);
  }
  // Keep the table bounded when attackers try many distinct usernames.
  db.prepare('DELETE FROM "FW_LoginLock" WHERE lastFailureAt < ? AND (lockedUntil IS NULL OR lockedUntil < ?)')
    .run(new Date(now - LOGIN_RECORD_RETENTION_MS).toISOString(), new Date(now).toISOString());
  return outcome;
}

/** Clears the failure counts after a successful sign-in (this address and the username overall). */
export function clearLoginFailures(db: SqliteHandle, username: string, ip?: string): void {
  db.prepare('DELETE FROM "FW_LoginLock" WHERE username=?').run(loginLockKey(username));
  if (ip !== undefined) db.prepare('DELETE FROM "FW_LoginLock" WHERE username=?').run(pairKey(username, ip));
}

/** Administrator unlock: removes every lock and failure count for the username, from any address. */
export function unlockLogin(db: SqliteHandle, username: string): void {
  const key = loginLockKey(username);
  db.prepare(`DELETE FROM "FW_LoginLock" WHERE username=? OR (substr(username,1,3)='ip:' AND substr(username, instr(username,'|')+1)=?)`).run(key, key);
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
