import crypto from 'node:crypto';
import type http from 'node:http';
import type {
  AuthSessionInfo,
  AuthSessionKind,
  PairingCodeResponse,
  WorkerScope,
} from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';

export interface AuthManagerOptions {
  now?: () => number;
  pairingCodeTtlMs?: number;
  webSessionTtlMs?: number;
  workerTokenTtlMs?: number;
}

export interface IssuedAuthSession {
  token: string;
  info: AuthSessionInfo;
}

export type AuthErrorCode =
  | 'UNAUTHENTICATED'
  | 'INVALID_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_REVOKED'
  | 'TOKEN_KIND_MISMATCH'
  | 'INVALID_SCOPE'
  | 'PAIRING_CODE_INVALID'
  | 'PAIRING_CODE_EXPIRED'
  | 'LOOPBACK_FORBIDDEN';

export class AuthError extends Error {
  constructor(
    message: string,
    public readonly code: AuthErrorCode,
    public readonly statusCode: number = 401,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

interface PendingPairingCode {
  code: string;
  kind: AuthSessionKind;
  scope?: WorkerScope;
  expiresAtMs: number;
}

const DEFAULT_PAIRING_CODE_TTL_MS = 120_000;
const DEFAULT_WEB_SESSION_TTL_MS = 12 * 3600_000;
const DEFAULT_WORKER_TOKEN_TTL_MS = 3600_000;
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1']);
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'] as const;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeTokenInput(bearerOrCookieToken: string): string {
  if (typeof bearerOrCookieToken !== 'string') return '';
  const trimmed = bearerOrCookieToken.trim();
  if (!trimmed) return '';
  if (/^bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^bearer\s+/i, '').trim();
  }
  return trimmed;
}

function validateWorkerScope(scope: WorkerScope | undefined): WorkerScope {
  if (
    !scope ||
    typeof scope.bindingId !== 'string' ||
    !scope.bindingId.trim() ||
    typeof scope.hostId !== 'string' ||
    !scope.hostId.trim() ||
    typeof scope.cwd !== 'string' ||
    !scope.cwd.trim() ||
    typeof scope.allowDrafts !== 'boolean'
  ) {
    throw new AuthError(
      'Worker session requires a valid single-workspace WorkerScope (bindingId, hostId, cwd, allowDrafts)',
      'INVALID_SCOPE',
      400,
    );
  }
  return {
    bindingId: scope.bindingId.trim(),
    hostId: scope.hostId.trim(),
    cwd: scope.cwd.trim(),
    allowDrafts: scope.allowDrafts,
  };
}

export class AuthManager {
  private readonly pairingCodes = new Map<string, PendingPairingCode>();

  constructor(
    private readonly store: SqliteStore,
    private readonly options: AuthManagerOptions = {},
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private purgeExpiredPairingCodes(nowMs: number): void {
    for (const [code, entry] of this.pairingCodes.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this.pairingCodes.delete(code);
      }
    }
  }

  issuePairingCode(
    kind: AuthSessionKind,
    scope?: WorkerScope,
    ttlMs = this.options.pairingCodeTtlMs ?? DEFAULT_PAIRING_CODE_TTL_MS,
  ): PairingCodeResponse {
    if (kind !== 'web_user' && kind !== 'orca_worker') {
      throw new AuthError(`Unsupported auth session kind: ${String(kind)}`, 'INVALID_SCOPE', 400);
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new AuthError('Pairing code ttlMs must be a positive finite number', 'INVALID_SCOPE', 400);
    }

    let normalizedScope: WorkerScope | undefined;
    if (kind === 'orca_worker') {
      normalizedScope = validateWorkerScope(scope);
    } else if (scope !== undefined) {
      throw new AuthError('web_user pairing codes cannot carry a WorkerScope', 'INVALID_SCOPE', 400);
    }

    const nowMs = this.now();
    this.purgeExpiredPairingCodes(nowMs);

    const code = crypto.randomBytes(16).toString('hex');
    const expiresAtMs = nowMs + ttlMs;
    this.pairingCodes.set(code, {
      code,
      kind,
      scope: normalizedScope,
      expiresAtMs,
    });

    return {
      code,
      kind,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ...(normalizedScope ? { scope: { ...normalizedScope } } : {}),
    };
  }

  exchangePairingCode(code: string): IssuedAuthSession {
    if (typeof code !== 'string' || !code.trim()) {
      throw new AuthError('Missing pairing code', 'PAIRING_CODE_INVALID', 401);
    }
    const trimmed = code.trim();

    // Consume atomically before validation so a code can never be replayed.
    const entry = this.pairingCodes.get(trimmed);
    this.pairingCodes.delete(trimmed);

    if (!entry) {
      throw new AuthError('Invalid or already consumed pairing code', 'PAIRING_CODE_INVALID', 401);
    }
    if (this.now() >= entry.expiresAtMs) {
      throw new AuthError('Pairing code expired', 'PAIRING_CODE_EXPIRED', 401);
    }

    if (entry.kind === 'orca_worker') {
      return this.issueWorkerToken(
        entry.scope!,
        this.options.workerTokenTtlMs ?? DEFAULT_WORKER_TOKEN_TTL_MS,
      );
    }
    return this.issueWebSession(this.options.webSessionTtlMs ?? DEFAULT_WEB_SESSION_TTL_MS);
  }

  issueWebSession(
    ttlMs = this.options.webSessionTtlMs ?? DEFAULT_WEB_SESSION_TTL_MS,
  ): IssuedAuthSession {
    return this.createSession('web_user', undefined, ttlMs);
  }

  issueWorkerToken(
    scope: WorkerScope,
    ttlMs = this.options.workerTokenTtlMs ?? DEFAULT_WORKER_TOKEN_TTL_MS,
  ): IssuedAuthSession {
    const normalizedScope = validateWorkerScope(scope);
    return this.createSession('orca_worker', normalizedScope, ttlMs);
  }

  private createSession(
    kind: AuthSessionKind,
    scope: WorkerScope | undefined,
    ttlMs: number,
  ): IssuedAuthSession {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new AuthError('Session ttlMs must be a positive finite number', 'INVALID_SCOPE', 400);
    }
    const createdAtMs = this.now();
    const rawCredential = crypto.randomBytes(32).toString('base64url');
    const sessionHash = sha256Hex(rawCredential);
    const info: AuthSessionInfo = {
      sessionId: `ses_${crypto.randomUUID().slice(0, 12)}`,
      kind,
      ...(scope ? { scope: { ...scope } } : {}),
      createdAt: new Date(createdAtMs).toISOString(),
      expiresAt: new Date(createdAtMs + ttlMs).toISOString(),
    };
    this.store.saveAuthSession(sessionHash, info);
    return { token: rawCredential, info };
  }

  authenticate(bearerOrCookieToken: string, expectedKind: AuthSessionKind): AuthSessionInfo {
    const rawCredential = normalizeTokenInput(bearerOrCookieToken);
    if (!rawCredential) {
      throw new AuthError('Missing authentication credential', 'UNAUTHENTICATED', 401);
    }

    const sessionHash = sha256Hex(rawCredential);
    const info = this.store.getAuthSession(sessionHash);
    if (!info) {
      throw new AuthError('Invalid authentication credential', 'INVALID_TOKEN', 401);
    }
    if (info.revokedAt) {
      throw new AuthError('Authentication credential has been revoked', 'TOKEN_REVOKED', 401);
    }
    if (this.now() >= Date.parse(info.expiresAt)) {
      throw new AuthError('Authentication credential has expired', 'TOKEN_EXPIRED', 401);
    }
    if (info.kind !== expectedKind) {
      throw new AuthError(
        `Authentication kind mismatch: expected ${expectedKind}, got ${info.kind}`,
        'TOKEN_KIND_MISMATCH',
        403,
      );
    }
    if (expectedKind === 'orca_worker' && !info.scope) {
      throw new AuthError('Worker credential missing workspace scope', 'INVALID_SCOPE', 403);
    }
    return info;
  }

  assertWorkerScope(
    info: AuthSessionInfo,
    target: { bindingId?: string; hostId?: string; cwd?: string; requireDrafts?: boolean },
  ): WorkerScope {
    if (info.kind !== 'orca_worker' || !info.scope) {
      throw new AuthError('Credential is not a scoped orca_worker session', 'TOKEN_KIND_MISMATCH', 403);
    }
    const scope = info.scope;
    if (target.bindingId !== undefined && target.bindingId !== scope.bindingId) {
      throw new AuthError('Worker credential is not authorized for this binding', 'INVALID_SCOPE', 403);
    }
    if (target.hostId !== undefined && target.hostId !== scope.hostId) {
      throw new AuthError('Worker credential is not authorized for this host', 'INVALID_SCOPE', 403);
    }
    if (target.cwd !== undefined && target.cwd !== scope.cwd) {
      throw new AuthError('Worker credential is not authorized for this workspace path', 'INVALID_SCOPE', 403);
    }
    if (target.requireDrafts && !scope.allowDrafts) {
      throw new AuthError('Draft creation is disabled for this worker scope', 'INVALID_SCOPE', 403);
    }
    return scope;
  }

  revokeToken(bearerOrCookieToken: string): boolean {
    const rawCredential = normalizeTokenInput(bearerOrCookieToken);
    if (!rawCredential) return false;
    const sessionHash = sha256Hex(rawCredential);
    const existing = this.store.getAuthSession(sessionHash);
    if (!existing) return false;
    if (!existing.revokedAt) {
      this.store.revokeAuthSession(sessionHash, new Date(this.now()).toISOString());
    }
    return true;
  }

  revokeByBinding(bindingId: string): void {
    this.store.revokeAuthSessionsByBinding(bindingId, new Date(this.now()).toISOString());
  }

  revokeAllByKind(kind: AuthSessionKind): void {
    this.store.revokeAuthSessionsByKind(kind, new Date(this.now()).toISOString());
  }

  extractTokenFromRequest(
    req: http.IncomingMessage,
    url?: URL | null,
    cookieName = 'mh_session',
  ): string | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && /^bearer\s+/i.test(authHeader.trim())) {
      const extracted = normalizeTokenInput(authHeader);
      if (extracted) return extracted;
    }

    const cookieHeader = req.headers.cookie;
    if (typeof cookieHeader === 'string' && cookieHeader.trim()) {
      for (const part of cookieHeader.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx <= 0) continue;
        const name = part.slice(0, eqIdx).trim();
        if (name === cookieName) {
          const val = decodeURIComponent(part.slice(eqIdx + 1).trim());
          if (val) return val;
        }
      }
    }

    const queryCred = url?.searchParams.get('token');
    if (queryCred && queryCred.trim()) {
      return queryCred.trim();
    }
    return null;
  }

  validateLoopbackRequest(req: http.IncomingMessage, expectedPort?: number): boolean {
    const remoteAddress = req.socket?.remoteAddress;
    if (!remoteAddress || !LOOPBACK_ADDRESSES.has(remoteAddress)) {
      return false;
    }

    const port = expectedPort ?? req.socket?.localPort;
    if (!port || !Number.isInteger(port) || port <= 0) {
      return false;
    }

    const hostHeader = req.headers.host;
    if (
      typeof hostHeader !== 'string' ||
      !LOOPBACK_HOSTS.some((name) => hostHeader === `${name}:${port}`)
    ) {
      return false;
    }

    const secFetchSite = req.headers['sec-fetch-site'];
    if (
      typeof secFetchSite === 'string' &&
      secFetchSite.trim().toLowerCase() === 'cross-site'
    ) {
      return false;
    }
    if (Array.isArray(secFetchSite)) {
      return false;
    }

    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      if (typeof originHeader !== 'string' || originHeader !== `http://${hostHeader}`) {
        return false;
      }
    }

    return true;
  }
}
