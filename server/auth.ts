import crypto from 'node:crypto';
import { SESSION_COOKIE_NAME } from '../shared/types.ts';
import type { PublicUser, UserRole, UserSettings } from '../shared/types.ts';
import { getDb } from './db.ts';
import { getAdminPasscode, getJwtConfigStatus, getJwtSecret, getRuntimeEnvVar, JwtConfigError } from './env.ts';
import { isMissingRelationError } from './pg-schema.ts';
import type { RouteNext, RouterRequest, RouterResponse } from './router.ts';

export { SESSION_COOKIE_NAME };
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type AuthDiagnosticEvent =
  | 'LOGIN_REQUEST_RECEIVED'
  | 'CREDENTIALS_VALIDATED'
  | 'JWT_GENERATED'
  | 'AUTH_RESPONSE_SENT'
  | 'AUTH_ME_REQUEST_RECEIVED'
  | 'JWT_VALIDATION_RESULT'
  | 'DATABASE_USER_LOOKUP_RESULT'
  | 'SESSION_VALIDATION_RESULT';

/**
 * Emits structured, secret-free authentication diagnostic logs.
 * NEVER pass passwords, raw JWT tokens, cookie strings, JWT secrets, or DATABASE_URL here.
 */
export function logAuthDiagnostic(event: AuthDiagnosticEvent, details: Record<string, unknown>): void {
  if (getRuntimeEnvVar('BUDDY_AUTH_DEBUG') === 'false') return;
  console.info(`[Buddy Auth] ${event}`, {
    ...details,
    timestamp: new Date().toISOString(),
  });
}

export function parseSessionExpiryMs(raw: unknown): number {
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Support seconds (10 digits) or milliseconds (13 digits)
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return Number.NaN;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      return num < 1e12 ? num * 1000 : num;
    }
    // Treat space-separated PostgreSQL TIMESTAMP without timezone as UTC
    const normalized =
      /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
        ? `${trimmed.replace(/\s+/, 'T')}Z`
        : trimmed;
    return new Date(normalized).getTime();
  }
  return Number.NaN;
}

function isRowActive(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    return lower !== '0' && lower !== 'false' && lower !== 'f' && lower !== '';
  }
  return Boolean(raw);
}

export type AuthenticatedRequest = RouterRequest;

export const JWT_ISSUER = 'buddy-elder-ai';
export const JWT_AUDIENCE = 'buddy-elder-ai-web';

export interface AuthJwtPayload {
  sub: string;
  email: string;
  role: UserRole;
  jti: string;
  iat: number;
  exp: number;
  iss?: string;
  aud?: string;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(input: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
  const b64 = padded.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return Buffer.from(b64, 'base64');
  } catch {
    return null;
  }
}

export function signAuthJwt(payload: AuthJwtPayload): string {
  const normalizedPayload: AuthJwtPayload = {
    ...payload,
    iss: payload.iss ?? JWT_ISSUER,
    aud: payload.aud ?? JWT_AUDIENCE,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncode(JSON.stringify(normalizedPayload));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.createHmac('sha256', getJwtSecret()).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export type JwtVerifyResult =
  | { valid: true; payload: AuthJwtPayload }
  | { valid: false; reason: 'expired' | 'invalid_signature' | 'malformed' | 'invalid' };

export function verifyAuthJwt(token: string): JwtVerifyResult {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'malformed' };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) {
    return { valid: false, reason: 'malformed' };
  }

  const headerBuf = base64UrlDecode(headerB64);
  const payloadBuf = base64UrlDecode(payloadB64);
  const sigBuf = base64UrlDecode(sigB64);
  if (!headerBuf || !payloadBuf || !sigBuf) {
    return { valid: false, reason: 'malformed' };
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto.createHmac('sha256', getJwtSecret()).update(signingInput).digest();
  if (sigBuf.length !== expectedSig.length || !crypto.timingSafeEqual(sigBuf, expectedSig)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  let header: { alg?: unknown; typ?: unknown };
  let payload: Partial<AuthJwtPayload>;
  try {
    header = JSON.parse(headerBuf.toString('utf8')) as { alg?: unknown; typ?: unknown };
    payload = JSON.parse(payloadBuf.toString('utf8')) as Partial<AuthJwtPayload>;
  } catch {
    return { valid: false, reason: 'malformed' };
  }

  if (header.alg !== 'HS256' || header.typ !== 'JWT') {
    return { valid: false, reason: 'invalid' };
  }

  if (
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    typeof payload.email !== 'string' ||
    typeof payload.role !== 'string' ||
    typeof payload.jti !== 'string' ||
    !payload.jti ||
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number' ||
    (payload.iss !== undefined && payload.iss !== JWT_ISSUER) ||
    (payload.aud !== undefined && payload.aud !== JWT_AUDIENCE)
  ) {
    return { valid: false, reason: 'invalid' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.exp <= nowSec) {
    return { valid: false, reason: 'expired' };
  }

  return {
    valid: true,
    payload: payload as AuthJwtPayload,
  };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derived = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function pruneExpiredSessions(): Promise<void> {
  const db = getDb();
  const nowIso = new Date().toISOString();
  await db.execute(`DELETE FROM sessions WHERE expires_at <= ?`, [nowIso]);
}

export async function createSession(
  userId: string
): Promise<{ sessionId: string; token: string; expiresAt: string }> {
  const db = getDb();
  const userRow = await db.queryOne<{ id: string; email: string; role: UserRole }>(
    `SELECT id, email, role FROM users WHERE id = ? LIMIT 1`,
    [userId]
  );
  if (!userRow) {
    throw new Error('Cannot create session for unknown user.');
  }

  const normalizedUserId = String(userRow.id).trim();
  const sessionId = crypto.randomUUID();
  const now = new Date();
  const nowIso = now.toISOString();
  const iat = Math.floor(now.getTime() / 1000);
  const exp = Math.floor((now.getTime() + SESSION_TTL_MS) / 1000);
  const expiresAt = new Date(exp * 1000).toISOString();

  const token = signAuthJwt({
    sub: normalizedUserId,
    email: userRow.email,
    role: userRow.role,
    jti: sessionId,
    iat,
    exp,
  });
  const tokenHash = hashToken(token);

  await db.batch([
    {
      sql: `DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?`,
      params: [normalizedUserId, nowIso],
    },
    {
      sql: `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
      params: [sessionId, normalizedUserId, tokenHash, expiresAt, nowIso],
    },
  ]);

  const jwtCfg = getJwtConfigStatus();
  logAuthDiagnostic('JWT_GENERATED', {
    userId: normalizedUserId,
    role: userRow.role,
    sessionIdPrefix: sessionId.slice(0, 8),
    tokenHashPrefix: tokenHash.slice(0, 8),
    expiresAt,
    jwtSecretSource: jwtCfg.source,
    jwtSecretFingerprint: jwtCfg.fingerprint,
    dbEngine: db.engine,
  });

  return { sessionId, token, expiresAt };
}

export async function deleteSessionByHash(tokenHash: string): Promise<void> {
  const db = getDb();
  await db.execute(`DELETE FROM sessions WHERE token_hash = ?`, [tokenHash]);
}

export async function deleteSessionByToken(token: string): Promise<void> {
  const db = getDb();
  const tokenHash = hashToken(token);
  let verifiedSessionId: string | null = null;
  try {
    const check = verifyAuthJwt(token);
    if (check.valid && check.payload.jti) {
      verifiedSessionId = check.payload.jti.trim();
    }
  } catch {
    // Ignore JWT config errors during idempotent logout cleanup
  }
  if (verifiedSessionId) {
    await db.execute(`DELETE FROM sessions WHERE token_hash = ? OR id = ?`, [tokenHash, verifiedSessionId]);
    return;
  }
  await db.execute(`DELETE FROM sessions WHERE token_hash = ?`, [tokenHash]);
}

export function isHttpsRequest(req: RouterRequest): boolean {
  const rawForwardedProto = req.headers['x-forwarded-proto'];
  if (typeof rawForwardedProto === 'string') {
    const firstProto = rawForwardedProto.split(',')[0].trim().toLowerCase();
    if (firstProto === 'https') return true;
    if (firstProto === 'http') return false;
  }

  if (req.secure || req.protocol === 'https') return true;

  const rawForwardedHost = req.headers['x-forwarded-host'];
  const forwardedHost = typeof rawForwardedHost === 'string' ? rawForwardedHost.split(',')[0]?.trim() : undefined;
  const host = forwardedHost || req.headers.host || req.url.host || '';
  const isLocalHost = /^(localhost|127\.0\.0\.1|\[::1\]|::1)(:\d+)?$/i.test(host);

  if (isLocalHost) {
    return false;
  }

  if (typeof req.headers.origin === 'string' && req.headers.origin.startsWith('https://')) return true;
  if (typeof req.headers.referer === 'string' && req.headers.referer.startsWith('https://')) return true;

  if (getRuntimeEnvVar('APP_URL')?.startsWith('https://')) {
    return true;
  }
  return false;
}

export function setSessionCookie(
  req: RouterRequest,
  res: RouterResponse,
  token: string,
  expiresAtMs?: number
): void {
  const nowMs = Date.now();
  const targetMs =
    typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs
      ? expiresAtMs
      : nowMs + SESSION_TTL_MS;
  const maxAgeSec = Math.max(1, Math.floor((targetMs - nowMs) / 1000));
  const expiresUtc = new Date(targetMs).toUTCString();
  const isHttps = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
    `Expires=${expiresUtc}`,
  ];
  if (isHttps) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: RouterRequest, res: RouterResponse): void {
  const isHttps = isHttpsRequest(req);
  const baseParts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (isHttps) {
    // Expire both the CHIPS Partitioned cookie and any legacy unpartitioned cookie
    // left over from earlier deployments so browsers never resend stale ghost cookies.
    res.setHeader('Set-Cookie', [
      [...baseParts, 'SameSite=None', 'Secure', 'Partitioned'].join('; '),
      [...baseParts, 'SameSite=None', 'Secure'].join('; '),
    ]);
    return;
  }
  res.setHeader('Set-Cookie', [...baseParts, 'SameSite=Lax'].join('; '));
}

export function parseCookies(cookieHeader: string | string[] | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const joined = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  const result: Record<string, string> = {};
  for (const part of joined.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function isUsableTokenValue(val: string | undefined | null): val is string {
  if (!val) return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return false;
  return true;
}

export function extractSessionCookies(req: RouterRequest): string[] {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return [];
  const values: string[] = [];
  const seen = new Set<string>();
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== SESSION_COOKIE_NAME) continue;
    let rawVal = part.slice(idx + 1).trim();
    if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      rawVal = rawVal.slice(1, -1).trim();
    }
    let decoded = rawVal;
    try {
      decoded = decodeURIComponent(rawVal);
    } catch {
      decoded = rawVal;
    }
    if (isUsableTokenValue(decoded) && !seen.has(decoded)) {
      seen.add(decoded);
      values.push(decoded);
    }
  }
  return values;
}

export interface AuthTokenCandidate {
  token: string;
  source: 'bearer' | 'cookie';
}

export function extractCandidateTokens(req: RouterRequest): AuthTokenCandidate[] {
  const candidates: AuthTokenCandidate[] = [];
  const seen = new Set<string>();

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (isUsableTokenValue(bearer)) {
      seen.add(bearer);
      candidates.push({ token: bearer, source: 'bearer' });
    }
  }

  for (const cookieToken of extractSessionCookies(req)) {
    if (!seen.has(cookieToken)) {
      seen.add(cookieToken);
      candidates.push({ token: cookieToken, source: 'cookie' });
    }
  }

  return candidates;
}

export function extractToken(req: RouterRequest): string | null {
  return extractCandidateTokens(req)[0]?.token ?? null;
}

export function hasSessionCookieHeader(req: RouterRequest): boolean {
  return extractSessionCookies(req).length > 0;
}

export type SessionFailureDetail =
  | 'jwt_expired'
  | 'jwt_invalid_signature'
  | 'jwt_malformed'
  | 'jwt_invalid'
  | 'session_row_missing'
  | 'session_id_mismatch'
  | 'user_not_found'
  | 'user_mismatch'
  | 'session_expired'
  | 'user_inactive';

export type SessionValidationResult =
  | {
      status: 'valid';
      user: PublicUser;
      sessionId: string;
      expiresAt: string;
      tokenHash: string;
      renewed: boolean;
      jwtNeedsRefresh: boolean;
    }
  | {
      status: 'not_found' | 'expired' | 'inactive';
      detail: SessionFailureDetail;
    };

export async function validateSessionToken(
  token: string,
  context?: { endpoint?: string; source?: 'bearer' | 'cookie' }
): Promise<SessionValidationResult> {
  const jwtCheck = verifyAuthJwt(token);
  const tokenHash = hashToken(token);
  const tokenHashPrefix = tokenHash.slice(0, 8);
  const jwtCfg = getJwtConfigStatus();

  if (!jwtCheck.valid) {
    logAuthDiagnostic('JWT_VALIDATION_RESULT', {
      endpoint: context?.endpoint,
      source: context?.source,
      valid: false,
      reason: jwtCheck.reason,
      tokenHashPrefix,
      jwtSecretSource: jwtCfg.source,
      jwtSecretFingerprint: jwtCfg.fingerprint,
    });
    if (jwtCheck.reason === 'expired') {
      await deleteSessionByHash(tokenHash);
      return { status: 'expired', detail: 'jwt_expired' };
    }
    const detail: SessionFailureDetail =
      jwtCheck.reason === 'invalid_signature'
        ? 'jwt_invalid_signature'
        : jwtCheck.reason === 'malformed'
          ? 'jwt_malformed'
          : 'jwt_invalid';
    return { status: 'not_found', detail };
  }

  logAuthDiagnostic('JWT_VALIDATION_RESULT', {
    endpoint: context?.endpoint,
    source: context?.source,
    valid: true,
    userId: jwtCheck.payload.sub,
    sessionIdPrefix: jwtCheck.payload.jti.slice(0, 8),
    tokenHashPrefix,
    jwtSecretSource: jwtCfg.source,
  });

  const db = getDb();
  const row = await db.queryOne<{
    session_id: string;
    session_user_id: string;
    expires_at: string | Date;
    id: string | null;
    email: string | null;
    name: string | null;
    phone: string | null;
    role: UserRole | null;
    language: PublicUser['language'] | null;
    is_active: number | boolean | string | null;
    created_at: string | Date | null;
  }>(
    `SELECT
       s.id AS session_id,
       s.user_id AS session_user_id,
       s.expires_at,
       u.id,
       u.email,
       u.name,
       u.phone,
       u.role,
       u.language,
       u.is_active,
       u.created_at
     FROM sessions s
     LEFT JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?
     LIMIT 1`,
    [tokenHash]
  );

  if (!row) {
    let sessionIdExists = false;
    try {
      const byId = await db.queryOne<{ id: string }>(`SELECT id FROM sessions WHERE id = ? LIMIT 1`, [
        jwtCheck.payload.jti,
      ]);
      sessionIdExists = Boolean(byId?.id);
    } catch {
      // Diagnostic-only lookup
    }
    logAuthDiagnostic('SESSION_VALIDATION_RESULT', {
      endpoint: context?.endpoint,
      source: context?.source,
      valid: false,
      detail: 'session_row_missing',
      sessionIdExists,
      userId: jwtCheck.payload.sub,
      sessionIdPrefix: jwtCheck.payload.jti.slice(0, 8),
      tokenHashPrefix,
      dbEngine: db.engine,
      jwtSecretSource: jwtCfg.source,
      jwtSecretFingerprint: jwtCfg.fingerprint,
    });
    return { status: 'not_found', detail: 'session_row_missing' };
  }

  const rowSessionId = String(row.session_id).trim();
  const rowSessionUserId = String(row.session_user_id).trim();

  if (rowSessionId !== jwtCheck.payload.jti) {
    logAuthDiagnostic('SESSION_VALIDATION_RESULT', {
      endpoint: context?.endpoint,
      source: context?.source,
      valid: false,
      detail: 'session_id_mismatch',
      tokenHashPrefix,
    });
    return { status: 'not_found', detail: 'session_id_mismatch' };
  }

  const rowUserId = row.id ? String(row.id).trim() : null;
  if (!rowUserId || !row.email || !row.role) {
    logAuthDiagnostic('DATABASE_USER_LOOKUP_RESULT', {
      endpoint: context?.endpoint,
      found: false,
      userId: jwtCheck.payload.sub,
    });
    return { status: 'not_found', detail: 'user_not_found' };
  }

  if (rowUserId !== jwtCheck.payload.sub || rowSessionUserId !== jwtCheck.payload.sub) {
    logAuthDiagnostic('DATABASE_USER_LOOKUP_RESULT', {
      endpoint: context?.endpoint,
      found: true,
      matchedSubject: false,
    });
    return { status: 'not_found', detail: 'user_mismatch' };
  }

  const normalizedCreatedAt =
    row.created_at instanceof Date
      ? row.created_at.toISOString()
      : typeof row.created_at === 'string' && row.created_at.trim()
        ? row.created_at.trim()
        : new Date().toISOString();
  const normalizedLanguage: PublicUser['language'] =
    row.language && ['en', 'hi', 'mr', 'hinglish'].includes(row.language) ? row.language : 'en';
  const normalizedName =
    typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.email.split('@')[0] || 'User';

  const active = isRowActive(row.is_active);
  logAuthDiagnostic('DATABASE_USER_LOOKUP_RESULT', {
    endpoint: context?.endpoint,
    found: true,
    matchedSubject: true,
    userId: rowUserId,
    role: row.role,
    active,
  });

  const expiresMs = parseSessionExpiryMs(row.expires_at);
  const nowMs = Date.now();
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    await deleteSessionByHash(tokenHash);
    logAuthDiagnostic('SESSION_VALIDATION_RESULT', {
      endpoint: context?.endpoint,
      source: context?.source,
      valid: false,
      detail: 'session_expired',
      userId: rowUserId,
      sessionIdPrefix: rowSessionId.slice(0, 8),
    });
    return { status: 'expired', detail: 'session_expired' };
  }

  if (!active) {
    logAuthDiagnostic('SESSION_VALIDATION_RESULT', {
      endpoint: context?.endpoint,
      source: context?.source,
      valid: false,
      detail: 'user_inactive',
      userId: rowUserId,
    });
    return { status: 'inactive', detail: 'user_inactive' };
  }

  // Preserve sliding renewal up to the signed JWT's own `exp` claim so
  // DB rows, browser cookies, and JWT verification never drift or trigger extra writes.
  const jwtExpMs = jwtCheck.payload.exp * 1000;
  let effectiveExpiresMs = Math.min(expiresMs, jwtExpMs);
  let renewed = false;
  if (expiresMs - nowMs < SESSION_TTL_MS / 2) {
    const candidateMs = Math.min(nowMs + SESSION_TTL_MS, jwtExpMs);
    if (candidateMs > expiresMs + 1000) {
      effectiveExpiresMs = candidateMs;
      await db.execute(`UPDATE sessions SET expires_at = ? WHERE id = ?`, [
        new Date(effectiveExpiresMs).toISOString(),
        rowSessionId,
      ]);
      renewed = true;
    }
  }
  const jwtNeedsRefresh = jwtExpMs - nowMs < SESSION_TTL_MS / 2;
  const effectiveExpiresAt = new Date(effectiveExpiresMs).toISOString();

  logAuthDiagnostic('SESSION_VALIDATION_RESULT', {
    endpoint: context?.endpoint,
    source: context?.source,
    valid: true,
    userId: rowUserId,
    role: row.role,
    sessionIdPrefix: rowSessionId.slice(0, 8),
    renewed,
    jwtNeedsRefresh,
  });

  return {
    status: 'valid',
    user: {
      id: rowUserId,
      email: row.email,
      name: normalizedName,
      phone: row.phone,
      role: row.role,
      language: normalizedLanguage,
      is_active: true,
      created_at: normalizedCreatedAt,
    },
    sessionId: rowSessionId,
    expiresAt: effectiveExpiresAt,
    tokenHash,
    renewed,
    jwtNeedsRefresh,
  };
}

const SESSION_ROTATION_GRACE_MS = 5 * 60 * 1000;

/**
 * Extends an active user session past the original JWT `exp` when fewer than half
 * of SESSION_TTL_MS remains. Keeps the previous session row valid for a short grace
 * window so concurrent in-flight requests and background tabs never receive a false 401.
 */
export async function rotateNearExpirySession(
  previousSessionId: string,
  previousExpiresAt: string,
  userId: string
): Promise<{ sessionId: string; token: string; expiresAt: string }> {
  const fresh = await createSession(userId);
  const nowMs = Date.now();
  const prevMs = parseSessionExpiryMs(previousExpiresAt);
  const graceMs = Number.isFinite(prevMs)
    ? Math.min(prevMs, nowMs + SESSION_ROTATION_GRACE_MS)
    : nowMs + SESSION_ROTATION_GRACE_MS;
  if (graceMs > nowMs) {
    await getDb().execute(`UPDATE sessions SET expires_at = ? WHERE id = ?`, [
      new Date(graceMs).toISOString(),
      previousSessionId,
    ]);
  }
  return fresh;
}

export type RequestSessionResolution =
  | {
      status: 'valid';
      user: PublicUser;
      sessionId: string;
      expiresAt: string;
      token: string;
      tokenHash: string;
      source: 'bearer' | 'cookie';
      renewed: boolean;
      jwtNeedsRefresh: boolean;
    }
  | {
      status: 'missing';
    }
  | {
      status: 'not_found' | 'expired' | 'inactive';
      detail: SessionFailureDetail;
    };

export async function resolveSessionForRequest(req: RouterRequest): Promise<RequestSessionResolution> {
  const candidates = extractCandidateTokens(req);
  if (candidates.length === 0) {
    logAuthDiagnostic('SESSION_VALIDATION_RESULT', {
      endpoint: req.path,
      tokenReceived: false,
      status: 'missing',
    });
    return { status: 'missing' };
  }

  const detailPriority: Record<SessionFailureDetail, number> = {
    user_inactive: 100,
    session_expired: 90,
    jwt_expired: 85,
    jwt_invalid_signature: 80,
    session_row_missing: 70,
    user_mismatch: 65,
    session_id_mismatch: 60,
    user_not_found: 55,
    jwt_invalid: 30,
    jwt_malformed: 10,
  };

  let failureStatus: 'not_found' | 'expired' | 'inactive' = 'not_found';
  let failureDetail: SessionFailureDetail | null = null;

  for (const candidate of candidates) {
    const validation = await validateSessionToken(candidate.token, {
      endpoint: req.path,
      source: candidate.source,
    });
    if (validation.status === 'valid') {
      return {
        status: 'valid',
        user: validation.user,
        sessionId: validation.sessionId,
        expiresAt: validation.expiresAt,
        token: candidate.token,
        tokenHash: validation.tokenHash,
        source: candidate.source,
        renewed: validation.renewed,
        jwtNeedsRefresh: validation.jwtNeedsRefresh,
      };
    }
    if (validation.status === 'inactive') {
      failureStatus = 'inactive';
      failureDetail = validation.detail;
    } else if (validation.status === 'expired' && failureStatus === 'not_found') {
      failureStatus = 'expired';
      failureDetail = validation.detail;
    } else if (
      failureStatus === 'not_found' &&
      (failureDetail === null || detailPriority[validation.detail] > detailPriority[failureDetail])
    ) {
      failureDetail = validation.detail;
    }
  }

  return { status: failureStatus, detail: failureDetail ?? 'session_row_missing' };
}

export async function verifyCsrf(req: RouterRequest, res: RouterResponse, next: RouteNext): Promise<void> {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    await next();
    return;
  }
  if (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) {
    await next();
    return;
  }
  const customHeader = req.headers['x-requested-with'];
  if (customHeader === 'BuddyElderAI') {
    await next();
    return;
  }
  const origin = req.headers.origin;
  const rawForwardedHost = req.headers['x-forwarded-host'];
  const forwardedHost = typeof rawForwardedHost === 'string' ? rawForwardedHost.split(',')[0]?.trim() : undefined;
  const host = forwardedHost || req.headers.host || req.url.host;
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host === host) {
        await next();
        return;
      }
    } catch {
      // fall through to 403
    }
  }
  res.status(403).json({ error: 'Invalid request origin or missing security header.' });
}

export async function requireAuth(req: AuthenticatedRequest, res: RouterResponse, next: RouteNext): Promise<void> {
  let resolution: RequestSessionResolution;
  try {
    resolution = await resolveSessionForRequest(req);
  } catch (err) {
    if (err instanceof JwtConfigError) {
      console.error('[Buddy Auth Config Error]', {
        endpoint: req.path,
        code: err.code,
      });
      res.status(503).json({
        success: false,
        code: err.code,
        error: err.message,
      });
      return;
    }
    const missingRel = isMissingRelationError(err);
    console.error('[Buddy Auth DB Error]', {
      endpoint: req.path,
      error: err instanceof Error ? err.message : String(err),
    });
    res.status(503).json({
      success: false,
      code: missingRel.missing ? 'DATABASE_SCHEMA_MISSING' : 'DATABASE_ERROR',
      error: missingRel.missing
        ? `Database table "${missingRel.table}" is missing. Apply PostgreSQL migrations with "npm run db:migrate".`
        : 'Unable to verify your session right now. Please try again in a moment.',
    });
    return;
  }

  if (resolution.status === 'missing') {
    res.status(401).json({
      success: false,
      code: 'AUTH_REQUIRED',
      error: 'Authentication required. Please sign in.',
    });
    return;
  }

  if (resolution.status !== 'valid') {
    const jwtCfg = getJwtConfigStatus();
    if (getRuntimeEnvVar('BUDDY_AUTH_DEBUG') !== 'false') {
      const candidateSources = extractCandidateTokens(req).map((c) => c.source);
      console.warn('[Buddy Auth Failure]', {
        endpoint: req.path,
        method: req.method,
        status: resolution.status,
        reason: resolution.detail,
        candidateCount: candidateSources.length,
        candidateSources,
        hasAuthorizationHeader:
          typeof req.headers.authorization === 'string' && /^Bearer\s+/i.test(req.headers.authorization),
        hasSessionCookie: hasSessionCookieHeader(req),
        jwtSecretSource: jwtCfg.source,
        jwtSecretFingerprint: jwtCfg.fingerprint,
        timestamp: new Date().toISOString(),
      });
    }
    // Only clear the browser cookie on explicit deactivated accounts (403).
    // Never emit Max-Age=0 on transient/stale 401 responses: a late in-flight
    // response from another tab or pre-login cold start would overwrite and wipe
    // a newly issued valid session cookie right before client recovery runs.
    if (resolution.status === 'expired') {
      res.status(401).json({
        success: false,
        code: 'SESSION_EXPIRED',
        reason: resolution.detail,
        error: 'Session expired. Please sign in again.',
      });
      return;
    }
    if (resolution.status === 'inactive') {
      if (hasSessionCookieHeader(req)) {
        clearSessionCookie(req, res);
      }
      res.status(403).json({
        success: false,
        code: 'ACCOUNT_INACTIVE',
        reason: resolution.detail,
        error: 'Account is deactivated. Please contact an administrator.',
      });
      return;
    }
    const detailMessages: Record<SessionFailureDetail, string> = {
      jwt_invalid_signature:
        'Session not found or expired. Signing key mismatch — verify JWT_SECRET in Vercel settings and sign in again.',
      jwt_malformed:
        'Session not found or expired. Your authentication token is invalid — please sign in again.',
      jwt_invalid:
        'Session not found or expired. Your authentication token is invalid — please sign in again.',
      user_not_found:
        'Session not found or expired. The account for this session could not be found — please sign in again.',
      user_mismatch:
        'Session not found or expired. Session credentials did not match your account — please sign in again.',
      session_id_mismatch:
        'Session not found or expired. Session credentials did not match — please sign in again.',
      session_row_missing: 'Session not found or expired. Please sign in again.',
      jwt_expired: 'Session expired. Please sign in again.',
      session_expired: 'Session expired. Please sign in again.',
      user_inactive: 'Account is deactivated. Please contact an administrator.',
    };
    res.status(401).json({
      success: false,
      code: 'SESSION_NOT_FOUND',
      reason: resolution.detail,
      error: detailMessages[resolution.detail] ?? 'Session not found or expired. Please sign in again.',
    });
    return;
  }

  if (resolution.renewed && hasSessionCookieHeader(req)) {
    setSessionCookie(req, res, resolution.token, Date.parse(resolution.expiresAt));
  }

  req.user = resolution.user;
  req.sessionId = resolution.sessionId;
  req.sessionExpiresAt = resolution.expiresAt;
  req.sessionTokenHash = resolution.tokenHash;
  await next();
}

export function requireRole(...roles: UserRole[]) {
  return async (req: AuthenticatedRequest, res: RouterResponse, next: RouteNext): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: 'You do not have permission to access this resource.' });
      return;
    }
    await next();
  };
}

export async function ensureDefaultSettings(userId: string): Promise<UserSettings> {
  const db = getDb();
  const existing = await db.queryOne<
    Omit<UserSettings, 'reduced_motion' | 'voice_enabled' | 'notifications_enabled' | 'onboarding_completed'> & {
      reduced_motion: number;
      voice_enabled: number;
      notifications_enabled: number;
      onboarding_completed: number;
    }
  >(`SELECT * FROM user_settings WHERE user_id = ?`, [userId]);

  if (existing) {
    return {
      ...existing,
      reduced_motion: Boolean(existing.reduced_motion),
      voice_enabled: Boolean(existing.voice_enabled),
      notifications_enabled: Boolean(existing.notifications_enabled),
      onboarding_completed: Boolean(existing.onboarding_completed),
    };
  }

  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO user_settings (
      user_id, text_size, contrast_mode, theme, reduced_motion,
      voice_enabled, voice_speed, voice_name, notifications_enabled,
      onboarding_completed, updated_at
    ) VALUES (?, 'normal', 'standard', 'light', 0, 1, 'normal', NULL, 1, 0, ?)
    ON CONFLICT (user_id) DO NOTHING`,
    [userId, now]
  );

  const inserted = await db.queryOne<
    Omit<UserSettings, 'reduced_motion' | 'voice_enabled' | 'notifications_enabled' | 'onboarding_completed'> & {
      reduced_motion: number;
      voice_enabled: number;
      notifications_enabled: number;
      onboarding_completed: number;
    }
  >(`SELECT * FROM user_settings WHERE user_id = ?`, [userId]);

  if (inserted) {
    return {
      ...inserted,
      reduced_motion: Boolean(inserted.reduced_motion),
      voice_enabled: Boolean(inserted.voice_enabled),
      notifications_enabled: Boolean(inserted.notifications_enabled),
      onboarding_completed: Boolean(inserted.onboarding_completed),
    };
  }

  return {
    user_id: userId,
    text_size: 'normal',
    contrast_mode: 'standard',
    theme: 'light',
    reduced_motion: false,
    voice_enabled: true,
    voice_speed: 'normal',
    voice_name: null,
    notifications_enabled: true,
    onboarding_completed: false,
    updated_at: now,
  };
}

export async function hasAdminConfigured(): Promise<{
  hasEnvPasscode: boolean;
  hasClaimedPasscode: boolean;
  hasAdminUser: boolean;
}> {
  const db = getDb();
  const hasEnvPasscode = Boolean(getAdminPasscode());
  const claimedRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM system_config WHERE key = 'admin_passcode_hash'`
  );
  const adminUserRow = await db.queryOne<{ id: string }>(
    `SELECT id FROM users WHERE role = 'admin' LIMIT 1`
  );
  return {
    hasEnvPasscode,
    hasClaimedPasscode: Boolean(claimedRow?.value),
    hasAdminUser: Boolean(adminUserRow?.id),
  };
}

export async function verifyAdminPasscode(passcode: string): Promise<boolean> {
  const envPass = getAdminPasscode();
  if (envPass) {
    const a = Buffer.from(passcode);
    const b = Buffer.from(envPass);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
  const db = getDb();
  const claimedRow = await db.queryOne<{ value: string }>(
    `SELECT value FROM system_config WHERE key = 'admin_passcode_hash'`
  );
  if (!claimedRow?.value) return false;
  return verifyPassword(passcode, claimedRow.value);
}
