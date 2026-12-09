import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type Database from 'better-sqlite3';
import type { WorkerRecord } from './types.js';

export const SESSION_COOKIE = 'orch_session';
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface AuthOptions {
  /** Maintainer password from `ORCHESTRATOR_ADMIN_PASSWORD`. Auth is disabled when omitted. */
  adminPassword?: string;
  sessionTtlMs?: number;
}

export interface AuthService {
  /** False when no maintainer password is configured (local/development mode). */
  enabled: boolean;
  /** Create a login session. Returns null for a wrong password. */
  login(password: string): { token: string; expiresAt: string } | null;
  logout(req: IncomingMessage): void;
  /** True when the request carries a valid maintainer session cookie or token. */
  hasSession(req: IncomingMessage): boolean;
  /** Resolve an approved worker from the request's bearer token or `token` query. */
  workerFromRequest(
    db: Database.Database,
    req: IncomingMessage,
  ): WorkerRecord | null;
  /** WS handshake gate: maintainer session or approved worker token. */
  isWsAuthorized(db: Database.Database, req: IncomingMessage): boolean;
  sessionCookie(token: string): string;
  clearedSessionCookie(): string;
}

/** Hash a worker key before it is persisted; only this digest is stored. */
export function hashWorkerKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** Generate the one-time worker key returned by the approval endpoint. */
export function generateWorkerKey(): string {
  return randomBytes(32).toString('base64url');
}

export function createAuth(options: AuthOptions = {}): AuthService {
  const password = options.adminPassword?.trim();
  const enabled = Boolean(password);
  const ttl = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const passwordDigest = password
    ? createHash('sha256').update(password).digest()
    : null;
  const sessions = new Map<string, number>();

  const isSession = (token: string | null): boolean => {
    if (!token) {
      return false;
    }
    const expiresAt = sessions.get(token);
    if (expiresAt === undefined) {
      return false;
    }
    if (expiresAt <= Date.now()) {
      sessions.delete(token);
      return false;
    }
    return true;
  };

  const requestToken = (req: IncomingMessage): string | null =>
    cookieToken(req) ?? bearerToken(req) ?? queryToken(req);

  const workerFromToken = (
    db: Database.Database,
    token: string | null,
  ): WorkerRecord | null => {
    if (!token) {
      return null;
    }
    return (
      (db
        .prepare('SELECT * FROM workers WHERE keyHash = ?')
        .get(hashWorkerKey(token)) as WorkerRecord | undefined) ?? null
    );
  };

  return {
    enabled,
    login(passwordInput) {
      if (!passwordDigest) {
        return null;
      }
      const providedDigest = createHash('sha256').update(passwordInput).digest();
      if (!timingSafeEqual(passwordDigest, providedDigest)) {
        return null;
      }
      const token = randomBytes(32).toString('base64url');
      const expiresAt = Date.now() + ttl;
      sessions.set(token, expiresAt);
      return { token, expiresAt: new Date(expiresAt).toISOString() };
    },
    logout(req) {
      const token = requestToken(req);
      if (token) {
        sessions.delete(token);
      }
    },
    hasSession(req) {
      if (!enabled) {
        return true;
      }
      return isSession(cookieToken(req) ?? bearerToken(req) ?? queryToken(req));
    },
    workerFromRequest(db, req) {
      return workerFromToken(db, bearerToken(req) ?? queryToken(req));
    },
    isWsAuthorized(db, req) {
      if (!enabled) {
        return true;
      }
      return (
        isSession(cookieToken(req) ?? bearerToken(req) ?? queryToken(req)) ||
        workerFromToken(db, bearerToken(req) ?? queryToken(req))?.status ===
          'approved'
      );
    },
    sessionCookie(token) {
      return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(ttl / 1000)}`;
    },
    clearedSessionCookie() {
      return `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
    },
  };
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function cookieToken(req: IncomingMessage): string | null {
  const header = req.headers.cookie;
  if (!header) {
    return null;
  }
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    if (part.slice(0, separator).trim() !== SESSION_COOKIE) {
      continue;
    }
    const raw = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function queryToken(req: IncomingMessage): string | null {
  const url = new URL(req.url ?? '/', 'http://localhost');
  return url.searchParams.get('token');
}
