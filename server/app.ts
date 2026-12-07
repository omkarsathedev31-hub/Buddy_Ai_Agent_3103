import crypto from 'node:crypto';
import {
  PERMISSION_PRESETS,
  type AlertSeverity,
  type CheckinMood,
  type GranularPermissions,
  type MessagingOnboardingStatus,
  type MessagingSetupMode,
  type SharingLevel,
  type SupportedLanguage,
  type UserRole,
} from '../shared/types.ts';
import {
  AI_SERVER_REQUEST_CEILING_MS,
  AI_TOTAL_BUDGET_MS,
  analyzeScamContent,
  AiServiceError,
  generateBuddyReply,
  getAiStatus,
} from './ai.ts';
import { runGeminiDiagnostics } from './ai-diagnostics.ts';
import {
  clearSessionCookie,
  createSession,
  deleteSessionByToken,
  ensureDefaultSettings,
  extractCandidateTokens,
  hasAdminConfigured,
  hasSessionCookieHeader,
  hashPassword,
  hashToken,
  logAuthDiagnostic,
  requireAuth,
  requireRole,
  resolveSessionForRequest,
  rotateNearExpirySession,
  setSessionCookie,
  verifyAdminPasscode,
  verifyCsrf,
  verifyPassword,
  type AuthenticatedRequest,
  type RequestSessionResolution,
} from './auth.ts';
import { checkDatabaseHealth, DatabaseConfigError, getDatabaseStatus, getDb } from './db.ts';
import { ensurePostgresSchema, isMissingRelationError } from './pg-schema.ts';
import {
  getAdminPasscode,
  getJwtConfigStatus,
  getRawEnvMessagingNumber,
  getRuntimeEnvSnapshot,
  getRuntimeEnvVar,
  isRailwayRuntime,
  isVercelRuntime,
  JwtConfigError,
  normalizePhoneWithCountryCode,
} from './env.ts';
import { LESSONS_CATALOG } from './lessons.ts';
import {
  createAlertIfNotDuplicate,
  createNotification,
  getActiveCaregiverLink,
  parsePermissions,
  recordAuditLog,
  recordPermissionHistory,
} from './permissions.ts';
import { InvalidJsonBodyError, WebRouter, type RouteHandler } from './router.ts';

export function createRateLimiter(
  windowMs: number,
  maxRequests: number,
  options: { limiterName?: string; keyByUser?: boolean } = {}
): RouteHandler {
  const hits = new Map<string, number[]>();
  const limiterName = options.limiterName ?? 'api_limiter';
  const keyByUser = options.keyByUser ?? false;

  return async (req, res, next) => {
    const ip = req.ip || 'unknown';
    const userId = keyByUser ? (req as AuthenticatedRequest).user?.id : undefined;
    const bucketKey = userId ? `user:${userId}` : `ip:${ip}`;
    const now = Date.now();
    if (hits.size > 1000) {
      for (const [key, timestamps] of hits.entries()) {
        const active = timestamps.filter((ts) => now - ts < windowMs);
        if (active.length === 0) hits.delete(key);
        else hits.set(key, active);
      }
    }
    const list = (hits.get(bucketKey) ?? []).filter((ts) => now - ts < windowMs);
    if (list.length >= maxRequests) {
      const oldestTs = list[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      console.warn('[Buddy Rate Limit]', {
        rateLimitSource: 'api_limiter',
        limiter: limiterName,
        httpStatus: 429,
        retryAfter: retryAfterSeconds,
        endpoint: req.path,
        timestamp: new Date(now).toISOString(),
      });
      res.status(429).json({
        success: false,
        code: 'BACKEND_RATE_LIMIT',
        rateLimitSource: 'api_limiter',
        retryAfterSeconds,
        error: {
          code: 'BACKEND_RATE_LIMIT',
          message: `Buddy is helping many people right now. Please wait ${retryAfterSeconds} seconds before trying again.`,
          retryAfterSeconds,
          rateLimitSource: 'api_limiter',
        },
      });
      return;
    }
    list.push(now);
    hits.set(bucketKey, list);
    await next();
  };
}

export interface MessagingConfigStatus {
  configured: boolean;
  number: string | null;
  source: 'env' | 'database' | 'none';
  error: string | null;
}

export async function getMessagingConfigStatus(): Promise<MessagingConfigStatus> {
  const envRaw = getRawEnvMessagingNumber();
  if (envRaw) {
    const check = normalizePhoneWithCountryCode(envRaw);
    if (check.valid) {
      return { configured: true, number: check.e164, source: 'env', error: null };
    }
    return {
      configured: false,
      number: null,
      source: 'env',
      error: `BUDDY_MESSAGING_NUMBER is set in the server environment, but is invalid: ${check.error}`,
    };
  }

  try {
    const db = getDb();
    const row = await db.queryOne<{ value: string }>(
      `SELECT value FROM system_config WHERE key = 'buddy_messaging_number'`
    );
    const dbRaw = row?.value?.trim();
    if (dbRaw) {
      const check = normalizePhoneWithCountryCode(dbRaw);
      if (check.valid) {
        return { configured: true, number: check.e164, source: 'database', error: null };
      }
      return {
        configured: false,
        number: null,
        source: 'database',
        error: `Saved messaging number is invalid: ${check.error}`,
      };
    }
  } catch (err) {
    return {
      configured: false,
      number: null,
      source: 'none',
      error: err instanceof Error ? err.message : 'Database is not initialized.',
    };
  }

  return {
    configured: false,
    number: null,
    source: 'none',
    error: 'BUDDY_MESSAGING_NUMBER is not configured in the server environment or Admin Console.',
  };
}

function generateInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars[crypto.randomInt(0, chars.length)];
  }
  return `BE-${suffix}`;
}

export const DEFAULT_ALLOWED_FRONTEND_ORIGINS: readonly string[] = [
  'https://buddy-ai-agent-3103.vercel.app',
];

function normalizeOriginEntry(raw: string): string | null {
  const cleaned = raw
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim()
    .replace(/\/+$/, '');
  if (!cleaned) return null;
  try {
    const withScheme = /^[a-z]+:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function getConfiguredCorsOrigins(
  env: Record<string, string | undefined> = getRuntimeEnvSnapshot()
): { origins: string[]; wildcardPatterns: string[]; hasAllowedOriginsEnv: boolean } {
  const configuredOrigins = new Set<string>(DEFAULT_ALLOWED_FRONTEND_ORIGINS);

  for (const single of [
    env.FRONTEND_URL,
    env.APP_URL,
    env.VERCEL_URL,
    env.VERCEL_BRANCH_URL,
    env.VERCEL_PROJECT_PRODUCTION_URL,
  ]) {
    if (!single) continue;
    const norm = normalizeOriginEntry(single);
    if (norm) configuredOrigins.add(norm);
  }

  if (env.NODE_ENV !== 'production') {
    for (const devOrigin of [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:4173',
      'http://127.0.0.1:4173',
    ]) {
      configuredOrigins.add(devOrigin);
    }
  }

  const rawAllowed = (env.ALLOWED_ORIGINS ?? '').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  const wildcardPatterns: string[] = [];
  for (const rawEntry of rawAllowed.split(/[\s,;]+/)) {
    const clean = rawEntry.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
    if (!clean || clean === '*') continue;
    if (clean.includes('*')) {
      wildcardPatterns.push(clean);
      continue;
    }
    const norm = normalizeOriginEntry(clean);
    if (norm) configuredOrigins.add(norm);
  }

  return {
    origins: Array.from(configuredOrigins),
    wildcardPatterns,
    hasAllowedOriginsEnv: rawAllowed.length > 0,
  };
}

function matchesScopedWildcardOrigin(originUrl: URL, pattern: string): boolean {
  const cleaned = pattern.trim().replace(/^["']+|["']+$/g, '').replace(/\/+$/, '').toLowerCase();
  const match = cleaned.match(/^(https?):\/\/([^/]+)$/);
  if (!match) return false;
  const [, proto, hostPattern] = match;
  if (originUrl.protocol !== `${proto}:` || !hostPattern.includes('*')) return false;

  // Refuse overly broad wildcards like "*", "*.vercel.app", "*.com"
  const wildcardRemoved = hostPattern.replace(/\*/g, '');
  const labels = wildcardRemoved.split('.').filter(Boolean);
  if (
    !wildcardRemoved ||
    wildcardRemoved.startsWith('.vercel.app') ||
    labels.length < 3
  ) {
    return false;
  }

  const regexStr =
    '^' +
    hostPattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '[a-z0-9-]+') +
    '$';
  return new RegExp(regexStr, 'i').test(originUrl.hostname);
}

export function isAllowedCorsOrigin(
  originHeader: string,
  requestHost?: string,
  env: Record<string, string | undefined> = getRuntimeEnvSnapshot()
): boolean {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader.trim());
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  if (requestHost && parsedOrigin.host.toLowerCase() === requestHost.toLowerCase()) {
    const isLoopback =
      parsedOrigin.hostname === 'localhost' ||
      parsedOrigin.hostname === '127.0.0.1' ||
      parsedOrigin.hostname === '[::1]' ||
      parsedOrigin.hostname === '::1';
    if (env.NODE_ENV !== 'production' || isLoopback || parsedOrigin.protocol === 'https:') {
      return true;
    }
    return false;
  }

  const normalizedOrigin = parsedOrigin.origin.toLowerCase();
  const { origins, wildcardPatterns } = getConfiguredCorsOrigins(env);

  if (origins.includes(normalizedOrigin)) {
    return true;
  }

  return wildcardPatterns.some((pattern) => matchesScopedWildcardOrigin(parsedOrigin, pattern));
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseJsonNumberArray(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
      : [];
  } catch {
    return [];
  }
}

export function createApiRouter(): WebRouter {
  const router = new WebRouter();

  const REQUEST_ID_RE = /^[a-zA-Z0-9._-]{8,64}$/;

  // Security headers, request correlation ID, & explicit origin-allowlist CORS (never wildcard * with credentials)
  router.use(async (req, res, next) => {
    const incomingReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
    const requestId = REQUEST_ID_RE.test(incomingReqId) ? incomingReqId : crypto.randomUUID();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    let originAllowed = false;
    if (origin) {
      res.setHeader('Vary', 'Origin');
      const rawForwardedHost = req.headers['x-forwarded-host'];
      const forwardedHost = typeof rawForwardedHost === 'string' ? rawForwardedHost.split(',')[0]?.trim() : undefined;
      const host = forwardedHost || req.headers.host || req.url.host;
      const envSnapshot = getRuntimeEnvSnapshot();
      originAllowed = isAllowedCorsOrigin(origin, host, envSnapshot);
      if (originAllowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Request-Id');
        res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id');
        res.setHeader('Access-Control-Max-Age', '86400');
      } else {
        console.warn('[Buddy CORS] Blocked origin:', {
          origin,
          method: req.method,
          path: req.path,
          hasAllowedOriginsEnv: Boolean(envSnapshot.ALLOWED_ORIGINS?.trim()),
        });
      }
    }

    if (req.method === 'OPTIONS') {
      if (origin && !originAllowed) {
        res.status(403).json({
          success: false,
          code: 'CORS_ORIGIN_DENIED',
          error: 'Origin not allowed by CORS policy.',
        });
        return;
      }
      res.status(204).end();
      return;
    }
    await next();
  });

  // Lightweight liveness probe for Railway / load balancers (never touches the database)
  router.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({ status: 'ok' });
  });

  router.use('/api', verifyCsrf);

  // Non-destructive, single-flight PostgreSQL schema guard (instant no-op once verified)
  router.use('/api', async (req, _res, next) => {
    // Keep /api/health and /api/health/database fast & read-only on DB outage
    if (req.path === '/api/health' || req.path === '/api/health/database') {
      await next();
      return;
    }
    let db;
    try {
      db = getDb();
    } catch {
      await next();
      return;
    }
    if (db.engine === 'postgres') {
      try {
        await ensurePostgresSchema(db);
      } catch (err) {
        console.error(
          '[Buddy PostgreSQL Auto-Migrate Error]',
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    await next();
  });

  const authLimiter = createRateLimiter(60_000, 30, { limiterName: 'auth_limiter', keyByUser: false });
  const chatLimiter = createRateLimiter(60_000, 20, { limiterName: 'chat_limiter', keyByUser: true });
  const scamLimiter = createRateLimiter(60_000, 30, { limiterName: 'scam_limiter', keyByUser: true });
  const diagnoseLimiter = createRateLimiter(60_000, 3, { limiterName: 'ai_diagnose_limiter', keyByUser: true });

  // Health & Integration Status (reports live DB, AI & messaging readiness without secrets)
  router.get('/api/health', async (_req, res) => {
    const dbOk = await checkDatabaseHealth();
    const messaging = await getMessagingConfigStatus();
    const dbStatus = getDatabaseStatus();
    let adminSetup = {
      hasEnvPasscode: Boolean(getAdminPasscode()),
      hasClaimedPasscode: false,
      hasAdminUser: false,
    };
    if (dbOk) {
      try {
        adminSetup = await hasAdminConfigured();
      } catch {
        // Keep safe default fallback
      }
    }

    const runtime = isVercelRuntime()
      ? 'vercel-serverless'
      : isRailwayRuntime()
      ? 'railway-node'
      : 'node';
    const uptimeSeconds =
      typeof process !== 'undefined' && typeof process.uptime === 'function'
        ? Math.floor(process.uptime())
        : undefined;
    const nodeVersion =
      typeof process !== 'undefined' && typeof process.version === 'string'
        ? process.version
        : undefined;

    const jwtStatus = getJwtConfigStatus();
    res.status(dbOk ? 200 : 503).json({
      ok: dbOk,
      status: dbOk ? 'ok' : 'degraded',
      runtime,
      ...(uptimeSeconds !== undefined ? { uptimeSeconds } : {}),
      ...(nodeVersion ? { nodeVersion } : {}),
      ai: getAiStatus(),
      auth: {
        jwtSecretConfigured: jwtStatus.configured,
        source: jwtStatus.source,
        warning: jwtStatus.warning,
      },
      messaging: {
        configured: messaging.configured,
        number: messaging.number,
        error: messaging.error,
      },
      database: {
        ...dbStatus,
        configured: dbStatus.mode !== 'misconfigured',
        ok: dbOk,
      },
      adminSetup,
    });
  });

  const isDatabaseTimeoutError = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const code =
      'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : '';
    if (code === '57014') return true;
    const msg = err instanceof Error ? err.message : '';
    return /query read timeout|connection timeout|statement timeout|timeout expired/i.test(msg);
  };

  const sanitizeDbHealthError = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : 'Database connection check failed.';
    return raw.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-database-url]').slice(0, 300);
  };

  const runDatabaseHealthCheck = async () => {
    const startedAt = Date.now();
    const dbStatus = getDatabaseStatus();
    const requiredTables = [
      'users',
      'sessions',
      'password_resets',
      'system_config',
      'user_settings',
      'user_preferences',
      'emergency_contacts',
      'caregiver_links',
      'permission_requests',
      'permission_history',
      'conversations',
      'messages',
      'check_ins',
      'scam_assessments',
      'lesson_progress',
      'alerts',
      'reminders',
      'notifications',
      'messaging_onboarding',
      'feedback',
      'audit_logs',
    ];
    try {
      const db = getDb();
      const ping = await db.queryOne<{ ok?: number | string }>('SELECT 1 AS ok');
      const connected = Number(ping?.ok) === 1;
      let existingTables = new Set<string>();
      if (connected) {
        try {
          const tableQuery =
            db.engine === 'postgres'
              ? `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`
              : `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`;
          const rows = await db.queryAll<{ name: string }>(tableQuery);
          existingTables = new Set(rows.map((r) => r.name));
        } catch {
          existingTables = new Set<string>();
        }
      }
      const missingTables = connected ? requiredTables.filter((t) => !existingTables.has(t)) : requiredTables;
      const schemaReady = connected && missingTables.length === 0;
      const latencyMs = Date.now() - startedAt;
      const code = !connected
        ? 'DATABASE_UNAVAILABLE'
        : missingTables.length > 0
        ? 'DATABASE_SCHEMA_MISSING'
        : undefined;
      const error = !connected
        ? 'Database connectivity check returned an unexpected response.'
        : missingTables.length > 0
        ? `Database schema is missing table(s): ${missingTables.join(', ')}. Run "npm run db:migrate" against your DATABASE_URL.`
        : undefined;
      return {
        httpStatus: schemaReady ? 200 : 503,
        ok: schemaReady,
        connected,
        schemaReady,
        engine: db.engine,
        durable: dbStatus.durable,
        mode: dbStatus.mode,
        latencyMs,
        tableCount: existingTables.size,
        missingTables,
        ...(code ? { code } : {}),
        ...(error ? { error } : {}),
      };
    } catch (err) {
      const timedOut = isDatabaseTimeoutError(err);
      return {
        httpStatus: timedOut ? 504 : 503,
        ok: false,
        connected: false,
        schemaReady: false,
        engine: dbStatus.engine,
        durable: false,
        mode: dbStatus.mode,
        latencyMs: Date.now() - startedAt,
        tableCount: 0,
        missingTables: requiredTables,
        code: timedOut ? 'DATABASE_TIMEOUT' : 'DATABASE_UNAVAILABLE',
        error: sanitizeDbHealthError(err),
      };
    }
  };

  // Safe database connectivity & schema verification endpoints (PostgreSQL & local SQLite)
  router.get('/api/health/db', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const result = await runDatabaseHealthCheck();
    const { httpStatus, ...payload } = result;
    res.status(httpStatus === 504 ? 503 : httpStatus).json({
      ...payload,
      requestId: req.requestId,
    });
  });

  router.get('/api/health/database', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const result = await runDatabaseHealthCheck();
    const normalizedEngine = result.engine === 'postgres' ? 'postgresql' : result.engine;
    res.status(result.httpStatus === 200 ? 200 : 503).json({
      ok: result.ok,
      status: result.ok ? 'ok' : 'error',
      requestId: req.requestId,
      ...(result.code ? { code: result.code } : {}),
      ...(result.error ? { error: result.error } : {}),
      database: {
        engine: normalizedEngine,
        connected: result.connected,
        schemaReady: result.schemaReady,
        durable: result.durable,
        mode: result.mode,
        latencyMs: result.latencyMs,
        tableCount: result.tableCount,
        missingTables: result.missingTables,
        ...(result.error ? { error: result.error } : {}),
      },
    });
  });

  router.use('/api/auth', async (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    await next();
  });

  // Session Inspection (non-failing check used on app boot / browser refresh)
  router.get('/api/auth/session', async (req: AuthenticatedRequest, res) => {
    let adminSetup: Awaited<ReturnType<typeof hasAdminConfigured>>;
    let resolution: RequestSessionResolution;
    try {
      adminSetup = await hasAdminConfigured();
      resolution = await resolveSessionForRequest(req);
    } catch (err) {
      if (err instanceof JwtConfigError) {
        console.error('[Buddy Auth Session Config Error]', {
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
      console.error('[Buddy Auth Session DB Error]', {
        endpoint: req.path,
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(503).json({
        success: false,
        code: missingRel.missing ? 'DATABASE_SCHEMA_MISSING' : 'DATABASE_ERROR',
        error: missingRel.missing
          ? `Database table "${missingRel.table}" is missing. Apply PostgreSQL migrations with "npm run db:migrate".`
          : 'Unable to check your session right now. Please try again in a moment.',
      });
      return;
    }

    if (resolution.status !== 'valid') {
      // Only clear the browser cookie when an account is explicitly deactivated;
      // safe GET checks must not emit Max-Age=0 on stale cookies so a slow cold-start
      // check can never race and wipe a brand-new login cookie set in another tab.
      if (resolution.status === 'inactive' && hasSessionCookieHeader(req)) {
        clearSessionCookie(req, res);
      }
      res.json({
        authenticated: false,
        user: null,
        settings: null,
        adminSetup,
        ...(resolution.status !== 'missing'
          ? { reason: resolution.status, reasonDetail: resolution.detail }
          : {}),
      });
      return;
    }

    let responseToken = resolution.token;
    let responseExpiresAt = resolution.expiresAt;
    if (resolution.jwtNeedsRefresh) {
      const rotated = await rotateNearExpirySession(
        resolution.sessionId,
        resolution.expiresAt,
        resolution.user.id
      );
      responseToken = rotated.token;
      responseExpiresAt = rotated.expiresAt;
      setSessionCookie(req, res, responseToken, Date.parse(responseExpiresAt));
    } else if (resolution.renewed && hasSessionCookieHeader(req)) {
      setSessionCookie(req, res, responseToken, Date.parse(responseExpiresAt));
    }

    const settings = await ensureDefaultSettings(resolution.user.id);
    res.json({
      authenticated: true,
      token: responseToken,
      expiresAt: responseExpiresAt,
      user: resolution.user,
      settings,
      adminSetup,
    });
  });

  // Protected Current-User Endpoint
  router.get(
    '/api/auth/me',
    async (req: AuthenticatedRequest, _res, next) => {
      logAuthDiagnostic('AUTH_ME_REQUEST_RECEIVED', {
        endpoint: req.path,
        hasAuthorizationHeader: typeof req.headers.authorization === 'string' && /^Bearer\s+/i.test(req.headers.authorization),
        hasSessionCookie: hasSessionCookieHeader(req),
      });
      await next();
    },
    requireAuth,
    async (req: AuthenticatedRequest, res) => {
      const settings = await ensureDefaultSettings(req.user!.id);
      res.json({
        user: req.user!,
        settings,
        session: {
          id: req.sessionId ?? null,
          expiresAt: req.sessionExpiresAt ?? null,
        },
      });
    }
  );

  // Register / Signup (Senior or Caregiver only)
  const handleRegister: Parameters<WebRouter['post']>[1] = async (req, res) => {
    const { email, password, name, phone, role, language } = (req.body ?? {}) as {
      email?: string;
      password?: string;
      name?: string;
      phone?: string;
      role?: UserRole;
      language?: SupportedLanguage;
    };

    const cleanEmail = email?.trim().toLowerCase();
    const cleanName = name?.trim();
    const selectedRole: UserRole = role === 'caregiver' ? 'caregiver' : 'senior';
    const selectedLang: SupportedLanguage =
      language && ['en', 'hi', 'mr', 'hinglish'].includes(language) ? language : 'en';

    if (!cleanEmail || !cleanEmail.includes('@') || cleanEmail.length > 254) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (!cleanName || cleanName.length < 2 || cleanName.length > 120) {
      res.status(400).json({ error: 'Please enter your full name (2 to 120 characters).' });
      return;
    }
    if (!password || password.length < 6 || password.length > 128) {
      res.status(400).json({ error: 'Password must be between 6 and 128 characters long.' });
      return;
    }

    let cleanPhone: string | null = null;
    if (phone?.trim()) {
      const phoneCheck = normalizePhoneWithCountryCode(phone);
      if (!phoneCheck.valid) {
        res.status(400).json({ error: phoneCheck.error });
        return;
      }
      cleanPhone = phoneCheck.e164;
    }

    const db = getDb();
    const existing = await db.queryOne<{ id: string }>(`SELECT id FROM users WHERE email = ?`, [cleanEmail]);
    if (existing) {
      res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
      return;
    }

    const userId = crypto.randomUUID();
    const now = new Date().toISOString();
    const passwordHash = hashPassword(password);

    const statements = [
      {
        sql: `INSERT INTO users (id, email, name, phone, role, password_hash, language, is_active, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        params: [userId, cleanEmail, cleanName, cleanPhone, selectedRole, passwordHash, selectedLang, now, now],
      },
      ...(selectedRole === 'senior'
        ? [
            {
              sql: `INSERT INTO messaging_onboarding (id, senior_id, setup_mode, senior_phone, status, verified_at, updated_at)
                    VALUES (?, ?, 'self', ?, 'not_started', NULL, ?)
                    ON CONFLICT (senior_id) DO NOTHING`,
              params: [crypto.randomUUID(), userId, cleanPhone, now],
            },
          ]
        : []),
    ];
    await db.batch(statements);

    const settings = await ensureDefaultSettings(userId);
    const session = await createSession(userId);
    setSessionCookie(req, res, session.token, Date.parse(session.expiresAt));
    await recordAuditLog(userId, 'user.register', 'users', { role: selectedRole });

    res.status(201).json({
      user: {
        id: userId,
        email: cleanEmail,
        name: cleanName,
        phone: cleanPhone,
        role: selectedRole,
        language: selectedLang,
        is_active: true,
        created_at: now,
      },
      settings,
      token: session.token,
      expiresAt: session.expiresAt,
    });
  };
  router.post('/api/auth/register', authLimiter, handleRegister);
  router.post('/api/auth/signup', authLimiter, handleRegister);

  // Login
  router.post('/api/auth/login', authLimiter, async (req, res) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    const cleanEmail = email?.trim().toLowerCase();
    logAuthDiagnostic('LOGIN_REQUEST_RECEIVED', {
      endpoint: req.path,
      hasEmail: Boolean(cleanEmail),
      hasPassword: Boolean(password),
      secure: req.secure,
    });
    if (!cleanEmail || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const db = getDb();
    const row = await db.queryOne<{
      id: string;
      email: string;
      name: string;
      phone: string | null;
      role: UserRole;
      password_hash: string;
      language: SupportedLanguage;
      is_active: number | boolean | string;
      created_at: string;
    }>(`SELECT * FROM users WHERE email = ? LIMIT 1`, [cleanEmail]);

    if (!row || !verifyPassword(password, row.password_hash)) {
      logAuthDiagnostic('CREDENTIALS_VALIDATED', {
        valid: false,
        userFound: Boolean(row),
      });
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const isActive =
      typeof row.is_active === 'boolean'
        ? row.is_active
        : typeof row.is_active === 'string'
          ? row.is_active !== '0' && row.is_active.toLowerCase() !== 'false'
          : row.is_active !== 0;

    if (!isActive) {
      logAuthDiagnostic('CREDENTIALS_VALIDATED', {
        valid: false,
        userFound: true,
        reason: 'inactive',
        userId: row.id,
      });
      res.status(403).json({ error: 'This account is inactive. Please contact an administrator.' });
      return;
    }

    logAuthDiagnostic('CREDENTIALS_VALIDATED', {
      valid: true,
      userId: row.id,
      role: row.role,
    });

    const normalizedUserId = String(row.id).trim();
    const normalizedCreatedAt =
      (row.created_at as unknown) instanceof Date
        ? (row.created_at as unknown as Date).toISOString()
        : typeof row.created_at === 'string' && row.created_at.trim()
          ? row.created_at.trim()
          : new Date().toISOString();
    const normalizedLanguage: SupportedLanguage =
      row.language && ['en', 'hi', 'mr', 'hinglish'].includes(row.language) ? row.language : 'en';
    const normalizedName =
      typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.email.split('@')[0] || 'User';

    const settings = await ensureDefaultSettings(normalizedUserId);
    const session = await createSession(normalizedUserId);
    setSessionCookie(req, res, session.token, Date.parse(session.expiresAt));
    await recordAuditLog(normalizedUserId, 'user.login', 'sessions', { role: row.role });

    logAuthDiagnostic('AUTH_RESPONSE_SENT', {
      userId: normalizedUserId,
      role: row.role,
      sessionIdPrefix: session.sessionId.slice(0, 8),
      expiresAt: session.expiresAt,
      cookieSet: true,
      tokenIncluded: true,
    });

    res.json({
      user: {
        id: normalizedUserId,
        email: row.email,
        name: normalizedName,
        phone: row.phone,
        role: row.role,
        language: normalizedLanguage,
        is_active: true,
        created_at: normalizedCreatedAt,
      },
      settings,
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  // First-Run Admin Claim (only when no env passcode & no claimed passcode yet)
  router.post('/api/auth/admin/claim', authLimiter, async (req, res) => {
    const { email, name, passcode } = (req.body ?? {}) as { email?: string; name?: string; passcode?: string };
    const status = await hasAdminConfigured();
    if (status.hasEnvPasscode || status.hasClaimedPasscode) {
      res.status(403).json({ error: 'Admin access has already been configured. Please use Admin Sign In.' });
      return;
    }
    const cleanEmail = email?.trim().toLowerCase() || 'admin@buddyelder.local';
    const cleanName = name?.trim() || 'Platform Administrator';
    if (!cleanEmail.includes('@')) {
      res.status(400).json({ error: 'Please enter a valid administrator email address.' });
      return;
    }
    if (!passcode || passcode.length < 8) {
      res.status(400).json({ error: 'Admin passcode must be at least 8 characters.' });
      return;
    }

    const db = getDb();
    const existing = await db.queryOne<{ id: string; role: UserRole }>(
      `SELECT id, role FROM users WHERE email = ?`,
      [cleanEmail]
    );
    if (existing && existing.role !== 'admin') {
      res.status(403).json({ error: 'This email is already used by a non-administrator account.' });
      return;
    }

    const now = new Date().toISOString();
    const passHash = hashPassword(passcode);
    const userId = existing ? existing.id : crypto.randomUUID();

    await db.batch([
      {
        sql: `INSERT INTO system_config (key, value, updated_at) VALUES ('admin_passcode_hash', ?, ?)`,
        params: [passHash, now],
      },
      existing
        ? {
            sql: `UPDATE users SET role = 'admin', password_hash = ?, is_active = 1, updated_at = ? WHERE id = ?`,
            params: [passHash, now, userId],
          }
        : {
            sql: `INSERT INTO users (id, email, name, phone, role, password_hash, language, is_active, created_at, updated_at)
                  VALUES (?, ?, ?, NULL, 'admin', ?, 'en', 1, ?, ?)`,
            params: [userId, cleanEmail, cleanName, passHash, now, now],
          },
    ]);

    const settings = await ensureDefaultSettings(userId);
    const session = await createSession(userId);
    setSessionCookie(req, res, session.token, Date.parse(session.expiresAt));
    await recordAuditLog(userId, 'admin.claim', 'system_config', { email: cleanEmail });

    const userRow = (await db.queryOne<{
      id: string;
      email: string;
      name: string;
      phone: string | null;
      role: UserRole;
      language: SupportedLanguage;
      is_active: number;
      created_at: string;
    }>(`SELECT id, email, name, phone, role, language, is_active, created_at FROM users WHERE id = ?`, [userId]))!;

    res.status(201).json({
      user: { ...userRow, is_active: Boolean(userRow.is_active) },
      settings,
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  // Admin Passcode Sign In
  router.post('/api/auth/admin/login', authLimiter, async (req, res) => {
    const adminConfig = await hasAdminConfigured();
    if (!adminConfig.hasEnvPasscode && !adminConfig.hasClaimedPasscode) {
      res.status(503).json({
        error:
          'Administrator passcode is not configured on the server (ADMIN_PASSCODE is missing). Set ADMIN_PASSCODE in environment variables or complete first-run setup.',
        code: 'ADMIN_PASSCODE_MISSING',
      });
      return;
    }

    const { passcode, email } = (req.body ?? {}) as { passcode?: string; email?: string };
    if (!passcode || !passcode.trim()) {
      res.status(400).json({ error: 'Administrator passcode is required.' });
      return;
    }
    if (!(await verifyAdminPasscode(passcode))) {
      res.status(401).json({ error: 'Invalid administrator passcode.' });
      return;
    }

    const db = getDb();
    const cleanEmail = email?.trim().toLowerCase();

    type AdminRow = {
      id: string;
      email: string;
      name: string;
      phone: string | null;
      role: UserRole;
      language: SupportedLanguage;
      is_active: number;
      created_at: string;
    };

    let adminRow: AdminRow | undefined;
    if (cleanEmail) {
      const existingByEmail = await db.queryOne<AdminRow>(
        `SELECT id, email, name, phone, role, language, is_active, created_at FROM users WHERE email = ? LIMIT 1`,
        [cleanEmail]
      );
      if (existingByEmail && existingByEmail.role !== 'admin') {
        res.status(403).json({ error: 'This email is registered as a non-administrator account.' });
        return;
      }
      adminRow = existingByEmail;
    } else {
      adminRow = await db.queryOne<AdminRow>(
        `SELECT id, email, name, phone, role, language, is_active, created_at FROM users WHERE role = 'admin' AND is_active = 1 LIMIT 1`
      );
      if (!adminRow) {
        adminRow = await db.queryOne<AdminRow>(
          `SELECT id, email, name, phone, role, language, is_active, created_at FROM users WHERE role = 'admin' LIMIT 1`
        );
      }
    }

    if (adminRow && !adminRow.is_active) {
      res.status(403).json({ error: 'This administrator account is inactive. Please contact another administrator.' });
      return;
    }

    if (!adminRow) {
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      const adminEmail = cleanEmail || 'admin@buddyelder.local';
      await db.execute(
        `INSERT INTO users (id, email, name, phone, role, password_hash, language, is_active, created_at, updated_at)
         VALUES (?, ?, 'Platform Administrator', NULL, 'admin', ?, 'en', 1, ?, ?)`,
        [id, adminEmail, hashPassword(passcode), now, now]
      );
      adminRow = {
        id,
        email: adminEmail,
        name: 'Platform Administrator',
        phone: null,
        role: 'admin',
        language: 'en',
        is_active: 1,
        created_at: now,
      };
    }

    const settings = await ensureDefaultSettings(adminRow.id);
    const session = await createSession(adminRow.id);
    setSessionCookie(req, res, session.token, Date.parse(session.expiresAt));
    await recordAuditLog(adminRow.id, 'admin.login', 'sessions', {});

    res.json({
      user: { ...adminRow, is_active: Boolean(adminRow.is_active) },
      settings,
      token: session.token,
      expiresAt: session.expiresAt,
    });
  });

  // Forgot Password & Reset Password
  router.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
    const { email } = (req.body ?? {}) as { email?: string };
    const cleanEmail = email?.trim().toLowerCase();
    if (!cleanEmail) {
      res.status(400).json({ error: 'Please provide your registered email address.' });
      return;
    }

    const db = getDb();
    const user = await db.queryOne<{ id: string; is_active: number }>(
      `SELECT id, is_active FROM users WHERE email = ?`,
      [cleanEmail]
    );

    if (!user || !user.is_active) {
      res.json({
        ok: true,
        message: 'If that email exists, a verification reset code has been prepared.',
      });
      return;
    }

    const resetCode = String(crypto.randomInt(100000, 999999));
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();

    await db.batch([
      {
        sql: `UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL`,
        params: [nowIso, user.id],
      },
      {
        sql: `INSERT INTO password_resets (id, user_id, code_hash, expires_at, used_at, created_at)
              VALUES (?, ?, ?, ?, NULL, ?)`,
        params: [crypto.randomUUID(), user.id, hashToken(resetCode), expiresAt, nowIso],
      },
    ]);

    const responsePayload: Record<string, unknown> = {
      ok: true,
      message: 'Verification reset code generated. Enter the 6-digit code below to set a new password.',
    };
    if (getRuntimeEnvVar('NODE_ENV') !== 'production') {
      responsePayload.devResetCode = resetCode;
    }
    res.json(responsePayload);
  });

  router.post('/api/auth/reset-password', authLimiter, async (req, res) => {
    const { email, code, newPassword } = (req.body ?? {}) as {
      email?: string;
      code?: string;
      newPassword?: string;
    };
    const cleanEmail = email?.trim().toLowerCase();
    if (!cleanEmail || !code || !newPassword || newPassword.length < 6) {
      res.status(400).json({ error: 'Valid email, 6-digit code, and new password (min 6 chars) are required.' });
      return;
    }

    const db = getDb();
    const user = await db.queryOne<{ id: string }>(`SELECT id FROM users WHERE email = ?`, [cleanEmail]);
    if (!user) {
      res.status(400).json({ error: 'Invalid reset code or email.' });
      return;
    }

    const codeHash = hashToken(code.trim());
    const resetRow = await db.queryOne<{ id: string; expires_at: string; used_at: string | null }>(
      `SELECT id, expires_at, used_at FROM password_resets
       WHERE user_id = ? AND code_hash = ? ORDER BY created_at DESC LIMIT 1`,
      [user.id, codeHash]
    );

    if (!resetRow || resetRow.used_at || new Date(resetRow.expires_at).getTime() <= Date.now()) {
      res.status(400).json({ error: 'Reset code is invalid or expired.' });
      return;
    }

    const now = new Date().toISOString();
    await db.batch([
      {
        sql: `UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`,
        params: [hashPassword(newPassword), now, user.id],
      },
      {
        sql: `UPDATE password_resets SET used_at = ? WHERE id = ?`,
        params: [now, resetRow.id],
      },
      {
        sql: `DELETE FROM sessions WHERE user_id = ?`,
        params: [user.id],
      },
    ]);
    await recordAuditLog(user.id, 'user.password_reset', 'users', {});

    res.json({ ok: true, message: 'Password updated successfully. Please sign in.' });
  });

  // Logout (idempotent)
  router.post('/api/auth/logout', async (req: AuthenticatedRequest, res) => {
    try {
      for (const candidate of extractCandidateTokens(req)) {
        await deleteSessionByToken(candidate.token);
      }
    } catch {
      // Clear browser cookie even if session cleanup encounters an already-closed/missing row
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // Profile & Settings
  router.get('/api/settings', requireAuth, async (req: AuthenticatedRequest, res) => {
    const settings = await ensureDefaultSettings(req.user!.id);
    res.json({ user: req.user, settings });
  });

  router.put('/api/settings', requireAuth, async (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const body = (req.body ?? {}) as {
      name?: string;
      phone?: string;
      language?: SupportedLanguage;
      text_size?: 'sm' | 'normal' | 'lg' | 'xl';
      contrast_mode?: 'standard' | 'high';
      theme?: 'light' | 'dark';
      reduced_motion?: boolean;
      voice_enabled?: boolean;
      voice_speed?: 'slow' | 'normal' | 'fast';
      voice_name?: string | null;
      notifications_enabled?: boolean;
      onboarding_completed?: boolean;
    };

    const db = getDb();
    const now = new Date().toISOString();
    const currentSettings = await ensureDefaultSettings(userId);

    const nextName = body.name?.trim() || req.user!.name;
    let nextPhone = req.user!.phone;
    if (body.phone !== undefined) {
      const trimmedPhone = body.phone.trim();
      if (!trimmedPhone) {
        nextPhone = null;
      } else {
        const phoneCheck = normalizePhoneWithCountryCode(trimmedPhone);
        if (!phoneCheck.valid) {
          res.status(400).json({ error: phoneCheck.error });
          return;
        }
        nextPhone = phoneCheck.e164;
      }
    }
    const nextLang: SupportedLanguage =
      body.language && ['en', 'hi', 'mr', 'hinglish'].includes(body.language)
        ? body.language
        : req.user!.language;

    const nextTextSize =
      body.text_size && ['sm', 'normal', 'lg', 'xl'].includes(body.text_size)
        ? body.text_size
        : currentSettings.text_size;
    const nextContrast =
      body.contrast_mode && ['standard', 'high'].includes(body.contrast_mode)
        ? body.contrast_mode
        : currentSettings.contrast_mode;
    const nextTheme = body.theme && ['light', 'dark'].includes(body.theme) ? body.theme : currentSettings.theme;
    const nextReducedMotion =
      typeof body.reduced_motion === 'boolean' ? body.reduced_motion : currentSettings.reduced_motion;
    const nextVoiceEnabled =
      typeof body.voice_enabled === 'boolean' ? body.voice_enabled : currentSettings.voice_enabled;
    const nextVoiceSpeed =
      body.voice_speed && ['slow', 'normal', 'fast'].includes(body.voice_speed)
        ? body.voice_speed
        : currentSettings.voice_speed;
    const nextVoiceName = body.voice_name !== undefined ? body.voice_name : currentSettings.voice_name;
    const nextNotifications =
      typeof body.notifications_enabled === 'boolean'
        ? body.notifications_enabled
        : currentSettings.notifications_enabled;
    const nextOnboarding =
      typeof body.onboarding_completed === 'boolean'
        ? body.onboarding_completed
        : currentSettings.onboarding_completed;

    await db.batch([
      {
        sql: `UPDATE users SET name = ?, phone = ?, language = ?, updated_at = ? WHERE id = ?`,
        params: [nextName, nextPhone, nextLang, now, userId],
      },
      {
        sql: `UPDATE user_settings SET
                text_size = ?, contrast_mode = ?, theme = ?, reduced_motion = ?,
                voice_enabled = ?, voice_speed = ?, voice_name = ?,
                notifications_enabled = ?, onboarding_completed = ?, updated_at = ?
              WHERE user_id = ?`,
        params: [
          nextTextSize,
          nextContrast,
          nextTheme,
          nextReducedMotion ? 1 : 0,
          nextVoiceEnabled ? 1 : 0,
          nextVoiceSpeed,
          nextVoiceName,
          nextNotifications ? 1 : 0,
          nextOnboarding ? 1 : 0,
          now,
          userId,
        ],
      },
    ]);

    const updatedUser = {
      ...req.user!,
      name: nextName,
      phone: nextPhone,
      language: nextLang,
    };
    const updatedSettings = await ensureDefaultSettings(userId);
    res.json({ user: updatedUser, settings: updatedSettings });
  });

  // Data Export & Account Deletion
  router.get('/api/account/export', requireAuth, async (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const db = getDb();
    const [settings, emergencyContacts, checkIns, lessonProgress, scamAssessments, reminders, conversations] =
      await Promise.all([
        ensureDefaultSettings(userId),
        db.queryAll(`SELECT * FROM emergency_contacts WHERE senior_id = ?`, [userId]),
        db.queryAll(`SELECT * FROM check_ins WHERE senior_id = ? ORDER BY checkin_date DESC`, [userId]),
        db.queryAll(`SELECT * FROM lesson_progress WHERE user_id = ?`, [userId]),
        db.queryAll(`SELECT * FROM scam_assessments WHERE user_id = ?`, [userId]),
        db.queryAll(`SELECT * FROM reminders WHERE senior_id = ?`, [userId]),
        db.queryAll(`SELECT id, title, language, created_at FROM conversations WHERE user_id = ?`, [userId]),
      ]);
    res.json({
      exportedAt: new Date().toISOString(),
      user: req.user,
      settings,
      emergencyContacts,
      checkIns,
      lessonProgress,
      scamAssessments,
      reminders,
      conversations,
    });
  });

  router.delete('/api/account', requireAuth, async (req: AuthenticatedRequest, res) => {
    const userId = req.user!.id;
    const db = getDb();
    await db.execute(`DELETE FROM users WHERE id = ?`, [userId]);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // Emergency Contacts
  router.get('/api/senior/contacts', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const contacts = await db.queryAll(
      `SELECT * FROM emergency_contacts WHERE senior_id = ? ORDER BY is_primary DESC, created_at ASC`,
      [req.user!.id]
    );
    res.json({ contacts });
  });

  router.post('/api/senior/contacts', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const { name, relationship, phone, isPrimary } = (req.body ?? {}) as {
      name?: string;
      relationship?: string;
      phone?: string;
      isPrimary?: boolean;
    };
    if (!name?.trim() || !phone?.trim()) {
      res.status(400).json({ error: 'Contact name and phone number are required.' });
      return;
    }
    const cleanedPhone = phone.trim();
    if (!/^[+\d\s()-]{6,20}$/.test(cleanedPhone)) {
      res.status(400).json({ error: 'Please enter a valid phone number.' });
      return;
    }

    const db = getDb();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.batch([
      ...(isPrimary
        ? [{ sql: `UPDATE emergency_contacts SET is_primary = 0 WHERE senior_id = ?`, params: [req.user!.id] }]
        : []),
      {
        sql: `INSERT INTO emergency_contacts (id, senior_id, name, relationship, phone, is_primary, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: [id, req.user!.id, name.trim(), relationship?.trim() || 'Family', cleanedPhone, isPrimary ? 1 : 0, now],
      },
    ]);

    const contacts = await db.queryAll(
      `SELECT * FROM emergency_contacts WHERE senior_id = ? ORDER BY is_primary DESC, created_at ASC`,
      [req.user!.id]
    );
    res.status(201).json({ contacts });
  });

  router.delete('/api/senior/contacts/:id', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    await db.execute(`DELETE FROM emergency_contacts WHERE id = ? AND senior_id = ?`, [
      req.params.id,
      req.user!.id,
    ]);
    res.json({ ok: true });
  });

  // AI Buddy Chat
  router.get('/api/ai/status', requireAuth, async (_req, res) => {
    res.json(getAiStatus());
  });

  router.get('/api/ai/diagnose', requireAuth, requireRole('admin'), diagnoseLimiter, async (req, res) => {
    try {
      const probeModels = req.query.probe === '1' || req.query.probe === 'true';
      res.json({ success: true, report: await runGeminiDiagnostics({ probeModels }) });
    } catch {
      res.status(500).json({
        success: false,
        code: 'DIAGNOSTIC_FAILED',
        error: { code: 'DIAGNOSTIC_FAILED', message: 'Diagnostic could not run.' },
      });
    }
  });

  router.get('/api/ai/conversations', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const conversations = await db.queryAll(
      `SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC`,
      [req.user!.id]
    );
    res.json({ conversations });
  });

  router.post('/api/ai/conversations', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { title, language } = (req.body ?? {}) as { title?: string; language?: SupportedLanguage };
    const db = getDb();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const lang: SupportedLanguage =
      language && ['en', 'hi', 'mr', 'hinglish'].includes(language) ? language : req.user!.language;
    const convTitle = title?.trim() || 'New Conversation';

    await db.execute(
      `INSERT INTO conversations (id, user_id, title, language, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, req.user!.id, convTitle, lang, now, now]
    );

    const conversation = await db.queryOne(`SELECT * FROM conversations WHERE id = ?`, [id]);
    res.status(201).json({ conversation });
  });

  router.get('/api/ai/conversations/:id/messages', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const conv = await db.queryOne(`SELECT * FROM conversations WHERE id = ? AND user_id = ?`, [
      req.params.id,
      req.user!.id,
    ]);
    if (!conv) {
      res.status(404).json({
        success: false,
        code: 'CONVERSATION_NOT_FOUND',
        error: 'Conversation not found.',
      });
      return;
    }
    const messages = await db.queryAll(
      `SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC`,
      [req.params.id]
    );
    res.json({ success: true, conversation: conv, messages });
  });

  router.post('/api/ai/conversations/:id/messages', requireAuth, chatLimiter, async (req: AuthenticatedRequest, res) => {
    const startedAt = Date.now();
    const routePath = '/api/ai/conversations/:id/messages';
    const currentModel = getAiStatus().model;
    const convId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as {
      message?: unknown;
      language?: SupportedLanguage;
    };
    const { message, language } = body;
    const cleanMsg = typeof message === 'string' ? message.trim() : '';

    if (!convId || convId.length > 128) {
      res.status(400).json({
        success: false,
        code: 'INVALID_INPUT',
        error: {
          code: 'INVALID_INPUT',
          message: 'Invalid conversation ID.',
        },
      });
      return;
    }

    if (!cleanMsg) {
      res.status(400).json({
        success: false,
        code: 'INVALID_INPUT',
        error: {
          code: 'INVALID_INPUT',
          message: 'Please type or speak a question first.',
        },
      });
      return;
    }

    if (cleanMsg.length > 8000) {
      res.status(400).json({
        success: false,
        code: 'INVALID_INPUT',
        error: {
          code: 'INVALID_INPUT',
          message: 'Your message is too long. Please keep it under 8,000 characters.',
        },
      });
      return;
    }

    const requestId = req.requestId ?? crypto.randomUUID();
    let dbErrorCategory: string | null = null;
    let dbReadMs = 0;
    let dbWriteMs = 0;
    let aiMs = 0;
    let savedUserMessage:
      | {
          id: string;
          conversation_id: string;
          role: 'user';
          content: string;
          language: SupportedLanguage;
          created_at: string;
        }
      | undefined;

    try {
      const db = getDb();
      let conv: { id: string; title: string; language: SupportedLanguage } | undefined;
      let existingMessages: Array<{
        id: string;
        role: 'user' | 'assistant';
        content: string;
        language: SupportedLanguage;
        created_at: string;
      }>;

      const dbReadStart = Date.now();
      try {
        conv = await db.queryOne<{ id: string; title: string; language: SupportedLanguage }>(
          `SELECT id, title, language FROM conversations WHERE id = ? AND user_id = ?`,
          [convId, req.user!.id]
        );

        if (!conv) {
          res.status(404).json({
            success: false,
            code: 'CONVERSATION_NOT_FOUND',
            requestId,
            error: {
              code: 'CONVERSATION_NOT_FOUND',
              message: 'Conversation not found.',
            },
          });
          return;
        }

        existingMessages = await db.queryAll<{
          id: string;
          role: 'user' | 'assistant';
          content: string;
          language: SupportedLanguage;
          created_at: string;
        }>(
          `SELECT id, role, content, language, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at ASC`,
          [conv.id]
        );
      } catch (dbErr) {
        dbErrorCategory = 'conversation_read_error';
        throw dbErr;
      } finally {
        dbReadMs = Date.now() - dbReadStart;
      }

      const lang: SupportedLanguage =
        language && ['en', 'hi', 'mr', 'hinglish'].includes(language) ? language : req.user!.language;
      const nextTitle =
        conv.title === 'New Conversation' ? cleanMsg.slice(0, 48) + (cleanMsg.length > 48 ? '…' : '') : conv.title;

      const lastExisting = existingMessages[existingMessages.length - 1];
      const isRetryingLastUserTurn =
        Boolean(lastExisting) && lastExisting.role === 'user' && lastExisting.content.trim() === cleanMsg;

      let historyForAi: Array<{ role: 'user' | 'assistant'; content: string }>;
      const userWriteStart = Date.now();
      try {
        if (isRetryingLastUserTurn && lastExisting) {
          savedUserMessage = {
            id: lastExisting.id,
            conversation_id: conv.id,
            role: 'user',
            content: lastExisting.content,
            language: lang,
            created_at: lastExisting.created_at,
          };
          historyForAi = existingMessages.slice(0, -1).map((m) => ({ role: m.role, content: m.content }));
        } else {
          const lastMs = lastExisting ? Date.parse(lastExisting.created_at) : 0;
          const nowUser = new Date(Math.max(Date.now(), Number.isFinite(lastMs) ? lastMs + 1 : 0)).toISOString();
          const userMsgId = crypto.randomUUID();
          await db.batch([
            {
              sql: `INSERT INTO messages (id, conversation_id, role, content, language, created_at)
                    VALUES (?, ?, 'user', ?, ?, ?)`,
              params: [userMsgId, conv.id, cleanMsg, lang, nowUser],
            },
            {
              sql: `UPDATE conversations
                    SET title = ?, language = ?, last_status = 'pending', last_error_code = NULL, last_error_message = NULL, updated_at = ?
                    WHERE id = ?`,
              params: [nextTitle, lang, nowUser, conv.id],
            },
          ]);
          savedUserMessage = {
            id: userMsgId,
            conversation_id: conv.id,
            role: 'user',
            content: cleanMsg,
            language: lang,
            created_at: nowUser,
          };
          historyForAi = existingMessages.map((m) => ({ role: m.role, content: m.content }));
        }
      } catch (dbErr) {
        dbErrorCategory = 'message_write_error';
        throw dbErr;
      } finally {
        dbWriteMs += Date.now() - userWriteStart;
      }

      const elapsedBeforeAiMs = Date.now() - startedAt;
      const aiBudgetMs = Math.min(
        AI_TOTAL_BUDGET_MS,
        Math.max(4_000, AI_SERVER_REQUEST_CEILING_MS - elapsedBeforeAiMs)
      );
      const aiStart = Date.now();
      let aiResult: Awaited<ReturnType<typeof generateBuddyReply>>;
      try {
        aiResult = await generateBuddyReply({
          history: historyForAi,
          userMessage: cleanMsg,
          language: lang,
          userName: req.user!.name,
          budgetMs: aiBudgetMs,
        });
      } finally {
        aiMs = Date.now() - aiStart;
      }

      const userMs = Date.parse(savedUserMessage.created_at);
      const nowBot = new Date(Math.max(Date.now(), (Number.isFinite(userMs) ? userMs : 0) + 1)).toISOString();
      const botMsgId = crypto.randomUUID();

      const botWriteStart = Date.now();
      try {
        await db.batch([
          {
            sql: `INSERT INTO messages (id, conversation_id, role, content, language, created_at)
                  VALUES (?, ?, 'assistant', ?, ?, ?)`,
            params: [botMsgId, conv.id, aiResult.reply, lang, nowBot],
          },
          {
            sql: `UPDATE conversations
                  SET title = ?, language = ?, last_status = 'responded', last_error_code = NULL, last_error_message = NULL, updated_at = ?
                  WHERE id = ?`,
            params: [nextTitle, lang, nowBot, conv.id],
          },
        ]);
      } catch (dbErr) {
        dbErrorCategory = 'message_write_error';
        throw dbErr;
      } finally {
        dbWriteMs += Date.now() - botWriteStart;
      }

      const totalMs = Date.now() - startedAt;
      console.info('[Buddy AI Chat]', {
        requestId,
        endpoint: routePath,
        httpStatus: 200,
        errorCategory: null,
        dbReadMs,
        aiMs,
        dbWriteMs,
        totalMs,
        durationMs: totalMs,
        aiBudgetMs,
        retriedLastTurn: isRetryingLastUserTurn,
        model: aiResult.model,
        fallbackUsed: aiResult.fallbackUsed,
        attemptedModels: aiResult.attemptedModels,
        retryCount: aiResult.retryCount,
        timestamp: new Date().toISOString(),
        emptyResponse: false,
      });

      res.status(200).json({
        success: true,
        requestId,
        reply: aiResult.reply,
        response: aiResult.reply,
        conversationId: conv.id,
        conversationStatus: 'responded',
        model: aiResult.model,
        fallbackUsed: aiResult.fallbackUsed,
        attemptedModels: aiResult.attemptedModels,
        userMessage: savedUserMessage,
        assistantMessage: {
          id: botMsgId,
          conversation_id: conv.id,
          role: 'assistant',
          content: aiResult.reply,
          language: lang,
          created_at: nowBot,
        },
        suggestions: aiResult.suggestions,
        title: nextTitle,
      });
    } catch (err) {
      const totalMs = Date.now() - startedAt;
      if (err instanceof AiServiceError) {
        if (savedUserMessage) {
          const statusWriteStart = Date.now();
          try {
            await getDb().execute(
              `UPDATE conversations
               SET last_status = 'failed', last_error_code = ?, last_error_message = ?, updated_at = ?
               WHERE id = ?`,
              [err.code, err.message.slice(0, 500), new Date().toISOString(), convId]
            );
          } catch {
            // Never let status persistence override the structured AI error response
          } finally {
            dbWriteMs += Date.now() - statusWriteStart;
          }
        }
        if (err.retryAfterSeconds) {
          res.setHeader('Retry-After', String(err.retryAfterSeconds));
        }
        const isExpectedTransientOrConfig =
          err.code === 'AI_RATE_LIMIT' ||
          err.code === 'AI_QUOTA_EXHAUSTED' ||
          err.code === 'MISSING_API_KEY' ||
          err.code === 'AI_SAFETY_BLOCK' ||
          (err.code === 'UPSTREAM_ERROR' && err.statusCode === 503);
        const logFn = isExpectedTransientOrConfig ? console.warn : console.error;
        logFn('[Buddy AI Chat Notice]', {
          requestId,
          endpoint: routePath,
          rateLimitSource: err.rateLimitSource ?? null,
          httpStatus: err.statusCode,
          errorCategory: err.code,
          geminiErrorCode: err.geminiErrorCode ?? err.upstreamType ?? err.code,
          upstreamStatus: err.upstreamStatus ?? null,
          cause: err.upstreamType ?? null,
          model: err.model ?? currentModel,
          attemptedModels: err.attemptedModels ?? [err.model ?? currentModel],
          fallbackAttempted: err.fallbackAttempted ?? false,
          userMessageSaved: Boolean(savedUserMessage),
          retryAfter: err.retryAfterSeconds ?? null,
          retryCount: err.retryCount ?? 0,
          dbReadMs,
          aiMs,
          dbWriteMs,
          totalMs,
          durationMs: totalMs,
          timestamp: new Date().toISOString(),
          emptyResponse: err.code === 'AI_EMPTY_RESPONSE',
          dbErrorCategory: null,
        });
        res.status(err.statusCode).json({
          success: false,
          requestId,
          code: err.code,
          model: err.model ?? currentModel,
          ...(savedUserMessage ? { conversationStatus: 'failed' } : {}),
          ...(err.attemptedModels ? { attemptedModels: err.attemptedModels } : {}),
          ...(err.fallbackAttempted !== undefined ? { fallbackAttempted: err.fallbackAttempted } : {}),
          ...(savedUserMessage ? { userMessageSaved: true, userMessage: savedUserMessage } : {}),
          ...(err.rateLimitSource ? { rateLimitSource: err.rateLimitSource } : {}),
          ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
          ...(err.quotaExhausted !== undefined ? { quotaExhausted: err.quotaExhausted } : {}),
          ...(err.upstreamStatus !== undefined ? { upstreamStatus: err.upstreamStatus } : {}),
          ...(err.geminiErrorCode ? { geminiErrorCode: err.geminiErrorCode } : {}),
          error: {
            code: err.code,
            message: err.message,
            ...(err.attemptedModels ? { attemptedModels: err.attemptedModels } : {}),
            ...(err.rateLimitSource ? { rateLimitSource: err.rateLimitSource } : {}),
            ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
            ...(err.quotaExhausted !== undefined ? { quotaExhausted: err.quotaExhausted } : {}),
          },
        });
        return;
      }

      const timedOut = isDatabaseTimeoutError(err);
      const httpStatus = timedOut ? 504 : 500;
      const errCode = timedOut ? 'DATABASE_TIMEOUT' : 'AI_SERVICE_ERROR';
      const category = timedOut ? 'database_timeout' : (dbErrorCategory ?? 'unexpected_server_error');
      if (savedUserMessage && !dbErrorCategory) {
        try {
          await getDb().execute(
            `UPDATE conversations
             SET last_status = 'failed', last_error_code = ?, last_error_message = ?, updated_at = ?
             WHERE id = ?`,
            [
              errCode,
              timedOut
                ? 'The database took too long to respond. Please tap Retry in a moment.'
                : 'Buddy is temporarily unable to respond. Please try again in a moment.',
              new Date().toISOString(),
              convId,
            ]
          );
        } catch {
          // ignore
        }
      }
      console.error('[Buddy AI Chat Failure]', {
        requestId,
        endpoint: routePath,
        route: routePath,
        httpStatus,
        status: httpStatus,
        errorCategory: category,
        geminiErrorType: null,
        model: currentModel,
        dbReadMs,
        aiMs,
        dbWriteMs,
        totalMs,
        durationMs: totalMs,
        emptyResponse: false,
        dbErrorCategory,
      });
      res.status(httpStatus).json({
        success: false,
        requestId,
        code: errCode,
        ...(savedUserMessage
          ? { userMessageSaved: true, userMessage: savedUserMessage, conversationStatus: 'failed' }
          : {}),
        error: {
          code: errCode,
          message: timedOut
            ? 'The database took too long to respond. Please tap Retry in a moment.'
            : dbErrorCategory
            ? 'Unable to save your conversation right now. Please try again in a moment.'
            : 'Buddy is temporarily unable to respond. Please try again in a moment.',
        },
      });
    }
  });

  router.post('/api/ai/conversations/:id/clear', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const conv = await db.queryOne(`SELECT id FROM conversations WHERE id = ? AND user_id = ?`, [
      req.params.id,
      req.user!.id,
    ]);
    if (!conv) {
      res.status(404).json({
        success: false,
        code: 'CONVERSATION_NOT_FOUND',
        error: 'Conversation not found.',
      });
      return;
    }
    const now = new Date().toISOString();
    await db.batch([
      { sql: `DELETE FROM messages WHERE conversation_id = ?`, params: [req.params.id] },
      {
        sql: `UPDATE conversations
              SET last_status = 'idle', last_error_code = NULL, last_error_message = NULL, updated_at = ?
              WHERE id = ?`,
        params: [now, req.params.id],
      },
    ]);
    res.json({ ok: true });
  });

  router.delete('/api/ai/conversations/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    await db.execute(`DELETE FROM conversations WHERE id = ? AND user_id = ?`, [req.params.id, req.user!.id]);
    res.json({ ok: true });
  });

  // Scam Detection ("Is This Safe?")
  router.get('/api/scam/history', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const db = getDb();
      const assessments = await db.queryAll<{
        id: string;
        input_type: string;
        content: string;
        risk_level: 'GREEN' | 'YELLOW' | 'RED';
        explanation: string;
        indicators_json: string;
        actions_json: string;
        source: string;
        created_at: string;
      }>(`SELECT * FROM scam_assessments WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`, [req.user!.id]);

      res.json({
        success: true,
        assessments: assessments.map((a) => {
          const indicators = parseJsonStringArray(a.indicators_json);
          const recommendedActions = parseJsonStringArray(a.actions_json);
          return {
            ...a,
            indicators,
            recommendedActions,
            actions: recommendedActions,
          };
        }),
      });
    } catch {
      res.status(500).json({
        success: false,
        code: 'SCAM_HISTORY_ERROR',
        error: { code: 'SCAM_HISTORY_ERROR', message: 'Unable to load safety check history right now.' },
      });
    }
  });

  router.post('/api/scam/analyze', requireAuth, scamLimiter, async (req: AuthenticatedRequest, res) => {
    const startedAt = Date.now();
    const { content, inputType, language } = (req.body ?? {}) as {
      content?: unknown;
      inputType?: unknown;
      language?: SupportedLanguage;
    };
    const cleanContent = typeof content === 'string' ? content.trim() : '';
    if (!cleanContent) {
      res.status(400).json({
        success: false,
        code: 'INVALID_INPUT',
        error: {
          code: 'INVALID_INPUT',
          message: 'Please paste a message, link, or phone number to check.',
        },
      });
      return;
    }

    const lang: SupportedLanguage =
      language && ['en', 'hi', 'mr', 'hinglish'].includes(language) ? language : req.user!.language;
    const rawType = typeof inputType === 'string' ? inputType.trim().toLowerCase() : 'message';
    const typeLabel = ['sms', 'whatsapp', 'url', 'phone', 'email', 'message'].includes(rawType)
      ? rawType
      : 'message';

    try {
      const result = await analyzeScamContent({
        content: cleanContent.slice(0, 4000),
        inputType: typeLabel,
        language: lang,
      });

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      let persisted = true;

      try {
        const db = getDb();
        await db.execute(
          `INSERT INTO scam_assessments (
            id, user_id, input_type, content, risk_level, explanation,
            indicators_json, actions_json, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            req.user!.id,
            typeLabel,
            cleanContent.slice(0, 2000),
            result.riskLevel,
            result.explanation,
            JSON.stringify(result.indicators),
            JSON.stringify(result.recommendedActions),
            result.source,
            now,
          ]
        );
      } catch (dbErr) {
        persisted = false;
        console.error('[Buddy Scam Check DB Warning]', {
          route: '/api/scam/analyze',
          dbErrorCategory: 'assessment_insert_error',
          message: dbErr instanceof Error ? dbErr.message : 'DB insert failed',
        });
      }

      if (req.user!.role === 'senior' && (result.riskLevel === 'RED' || result.riskLevel === 'YELLOW')) {
        try {
          const dedupeKey = `scam_${hashToken(cleanContent.slice(0, 200))}`;
          await createAlertIfNotDuplicate({
            seniorId: req.user!.id,
            type: 'scam_alert',
            severity: result.riskLevel === 'RED' ? 'critical' : 'warning',
            title: result.riskLevel === 'RED' ? 'High-Risk Scam Message Checked' : 'Suspicious Message Checked',
            description: `${req.user!.name} checked a suspicious ${typeLabel} (${result.riskLevel}).`,
            explanation: result.explanation,
            recommendedAction: result.recommendedActions[0] || 'Check in with your family member gently.',
            dedupeKey,
          });
        } catch {
          // Alert dispatch failure must never break returning the safety result
        }
      }

      console.info('[Buddy Scam Check]', {
        route: '/api/scam/analyze',
        status: 200,
        inputType: typeLabel,
        riskLevel: result.riskLevel,
        source: result.source,
        fallbackReason: result.fallbackReason ?? null,
        persisted,
        durationMs: Date.now() - startedAt,
      });

      res.status(200).json({
        success: true,
        id,
        riskLevel: result.riskLevel,
        risk_level: result.riskLevel,
        explanation: result.explanation,
        indicators: result.indicators,
        recommendedActions: result.recommendedActions,
        actions: result.recommendedActions,
        requiresPause: result.requiresPause,
        source: result.source,
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
        persisted,
        created_at: now,
        assessment: {
          id,
          input_type: typeLabel,
          risk_level: result.riskLevel,
          riskLevel: result.riskLevel,
          explanation: result.explanation,
          indicators: result.indicators,
          recommendedActions: result.recommendedActions,
          actions: result.recommendedActions,
          requiresPause: result.requiresPause,
          source: result.source,
          ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
          created_at: now,
        },
      });
    } catch (err) {
      if (err instanceof AiServiceError) {
        res.status(err.statusCode).json({
          success: false,
          code: err.code,
          error: { code: err.code, message: err.message },
        });
        return;
      }
      console.error('[Buddy Scam Check Error]', {
        route: '/api/scam/analyze',
        durationMs: Date.now() - startedAt,
      });
      res.status(500).json({
        success: false,
        code: 'SCAM_CHECK_FAILED',
        error: {
          code: 'SCAM_CHECK_FAILED',
          message: 'Unable to analyze content right now. Please try again in a moment.',
        },
      });
    }
  });

  router.post('/api/scam/report', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const { content, notes } = (req.body ?? {}) as { content?: string; notes?: string };
    if (!content?.trim()) {
      res.status(400).json({ error: 'Please describe or paste the suspicious call/message.' });
      return;
    }

    const dedupeKey = `report_${hashToken(content.trim().slice(0, 150))}`;
    const alertRes = await createAlertIfNotDuplicate({
      seniorId: req.user!.id,
      type: 'scam_alert',
      severity: 'critical',
      title: 'Suspicious Call or Message Reported',
      description: `${req.user!.name} requested family review for a suspicious contact.`,
      explanation: notes?.trim() || content.trim().slice(0, 400),
      recommendedAction: 'Call your family member to verify and reassure them.',
      dedupeKey,
    });

    res.status(201).json({ ok: true, alertId: alertRes.id });
  });

  // Audio Reader Document Upload Parser
  router.post('/api/reader/parse-upload', requireAuth, async (req, res) => {
    const { filename, content } = (req.body ?? {}) as { filename?: string; content?: string };
    if (!filename || typeof content !== 'string') {
      res.status(400).json({ error: 'File name and content are required.' });
      return;
    }
    const ext = filename.toLowerCase().split('.').pop() || '';
    if (!['txt', 'md', 'csv', 'json', 'log'].includes(ext)) {
      res.status(400).json({
        error: `Unsupported file format (.${ext}). Please upload plain text (.txt, .md, .csv) or paste the text directly.`,
      });
      return;
    }
    if (!content.trim()) {
      res.status(400).json({ error: 'The uploaded document is empty.' });
      return;
    }
    res.json({ filename, text: content.slice(0, 50_000) });
  });

  // Digital Education Lessons & Progress
  router.get('/api/lessons', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const progressRows = await db.queryAll<{
      lesson_id: string;
      completed_steps_json: string;
      is_completed: number;
      last_step: number;
      updated_at: string;
    }>(`SELECT * FROM lesson_progress WHERE user_id = ?`, [req.user!.id]);

    const progressMap = new Map(
      progressRows.map((p) => [
        p.lesson_id,
        {
          completedSteps: parseJsonNumberArray(p.completed_steps_json),
          isCompleted: Boolean(p.is_completed),
          lastStep: p.last_step,
          updatedAt: p.updated_at,
        },
      ])
    );

    const lessons = LESSONS_CATALOG.map((lesson) => ({
      ...lesson,
      progress: progressMap.get(lesson.id) ?? {
        completedSteps: [],
        isCompleted: false,
        lastStep: 1,
        updatedAt: null,
      },
    }));

    const completedCount = lessons.filter((l) => l.progress.isCompleted).length;
    res.json({ lessons, completedCount, totalCount: lessons.length });
  });

  router.put('/api/lessons/:lessonId/progress', requireAuth, async (req: AuthenticatedRequest, res) => {
    const lesson = LESSONS_CATALOG.find((l) => l.id === req.params.lessonId);
    if (!lesson) {
      res.status(404).json({ error: 'Lesson not found.' });
      return;
    }

    const { completedSteps, lastStep, isCompleted } = (req.body ?? {}) as {
      completedSteps?: number[];
      lastStep?: number;
      isCompleted?: boolean;
    };

    const validSteps = Array.isArray(completedSteps)
      ? Array.from(new Set(completedSteps.filter((n) => Number.isInteger(n) && n >= 1)))
      : [];
    const stepPos = Number.isInteger(lastStep) && (lastStep as number) >= 1 ? (lastStep as number) : 1;
    const totalSteps = lesson.steps.en.length;
    const completed = Boolean(isCompleted) || validSteps.length >= totalSteps;

    const db = getDb();
    const now = new Date().toISOString();
    const existing = await db.queryOne<{ id: string }>(
      `SELECT id FROM lesson_progress WHERE user_id = ? AND lesson_id = ?`,
      [req.user!.id, lesson.id]
    );

    if (existing) {
      await db.execute(
        `UPDATE lesson_progress SET completed_steps_json = ?, is_completed = ?, last_step = ?, updated_at = ?
         WHERE id = ?`,
        [JSON.stringify(validSteps), completed ? 1 : 0, stepPos, now, existing.id]
      );
    } else {
      await db.execute(
        `INSERT INTO lesson_progress (id, user_id, lesson_id, completed_steps_json, is_completed, last_step, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [crypto.randomUUID(), req.user!.id, lesson.id, JSON.stringify(validSteps), completed ? 1 : 0, stepPos, now]
      );
    }

    res.json({
      lessonId: lesson.id,
      completedSteps: validSteps,
      isCompleted: completed,
      lastStep: stepPos,
      updatedAt: now,
    });
  });

  // Daily Check-in (Senior)
  router.get('/api/checkins', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const today = new Date().toISOString().slice(0, 10);
    const checkIns = await db.queryAll<{
      id: string;
      senior_id: string;
      checkin_date: string;
      mood: CheckinMood;
      medication_taken: string | null;
      needs_help: number | null;
      wants_family_call: number | null;
      feels_safe: number | null;
      note: string | null;
      created_at: string;
      updated_at: string;
    }>(`SELECT * FROM check_ins WHERE senior_id = ? ORDER BY checkin_date DESC LIMIT 30`, [req.user!.id]);

    const formatted = checkIns.map((c) => ({
      ...c,
      needs_help: c.needs_help === null ? null : Boolean(c.needs_help),
      wants_family_call: c.wants_family_call === null ? null : Boolean(c.wants_family_call),
      feels_safe: c.feels_safe === null ? null : Boolean(c.feels_safe),
    }));

    res.json({
      todayCheckIn: formatted.find((c) => c.checkin_date === today) || null,
      history: formatted,
    });
  });

  router.post('/api/checkins', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const { mood, medicationTaken, needsHelp, wantsFamilyCall, feelsSafe, note, date } = (req.body ?? {}) as {
      mood?: CheckinMood;
      medicationTaken?: 'yes' | 'no' | 'skipped' | null;
      needsHelp?: boolean | null;
      wantsFamilyCall?: boolean | null;
      feelsSafe?: boolean | null;
      note?: string;
      date?: string;
    };

    if (!mood || !['good', 'okay', 'not_good'].includes(mood)) {
      res.status(400).json({ error: 'Please select how you are feeling today.' });
      return;
    }

    const checkinDate = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date().toISOString().slice(0, 10);
    const db = getDb();
    const now = new Date().toISOString();

    const existing = await db.queryOne<{ id: string }>(
      `SELECT id FROM check_ins WHERE senior_id = ? AND checkin_date = ?`,
      [req.user!.id, checkinDate]
    );

    const needsHelpInt = needsHelp === null || needsHelp === undefined ? null : needsHelp ? 1 : 0;
    const wantsCallInt = wantsFamilyCall === null || wantsFamilyCall === undefined ? null : wantsFamilyCall ? 1 : 0;
    const feelsSafeInt = feelsSafe === null || feelsSafe === undefined ? null : feelsSafe ? 1 : 0;
    const medVal = medicationTaken ?? null;
    const cleanNote = note?.trim().slice(0, 500) || null;

    let id: string;
    let updated = false;

    if (existing) {
      id = existing.id;
      updated = true;
      await db.execute(
        `UPDATE check_ins SET mood = ?, medication_taken = ?, needs_help = ?, wants_family_call = ?, feels_safe = ?, note = ?, updated_at = ?
         WHERE id = ?`,
        [mood, medVal, needsHelpInt, wantsCallInt, feelsSafeInt, cleanNote, now, id]
      );
    } else {
      id = crypto.randomUUID();
      await db.execute(
        `INSERT INTO check_ins (
          id, senior_id, checkin_date, mood, medication_taken,
          needs_help, wants_family_call, feels_safe, note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, req.user!.id, checkinDate, mood, medVal, needsHelpInt, wantsCallInt, feelsSafeInt, cleanNote, now, now]
      );
    }

    if (feelsSafe === false) {
      await createAlertIfNotDuplicate({
        seniorId: req.user!.id,
        type: 'safety_alert',
        severity: 'critical',
        title: 'Safety Check-in Concern',
        description: `${req.user!.name} indicated they do not feel safe in today's check-in.`,
        explanation: cleanNote || 'Senior selected "No" for feeling safe during daily check-in.',
        recommendedAction: 'Call your family member promptly to check in.',
        dedupeKey: `checkin_unsafe_${checkinDate}`,
      });
    } else if (needsHelp === true || mood === 'not_good' || wantsFamilyCall === true) {
      await createAlertIfNotDuplicate({
        seniorId: req.user!.id,
        type: 'assistance_request',
        severity: needsHelp === true ? 'warning' : 'informational',
        title: wantsFamilyCall ? 'Family Call Requested' : 'Check-in Needs Attention',
        description: `${req.user!.name} checked in (${mood.replace('_', ' ')})${needsHelp ? ' and asked for help' : ''}.`,
        explanation: cleanNote || 'Reported during daily wellness check-in.',
        recommendedAction: 'Give your family member a friendly call.',
        dedupeKey: `checkin_help_${checkinDate}`,
      });
    }

    res.status(updated ? 200 : 201).json({
      updated,
      checkIn: {
        id,
        senior_id: req.user!.id,
        checkin_date: checkinDate,
        mood,
        medication_taken: medVal,
        needs_help: needsHelp ?? null,
        wants_family_call: wantsFamilyCall ?? null,
        feels_safe: feelsSafe ?? null,
        note: cleanNote,
        updated_at: now,
      },
    });
  });

  // Family Permission Centre (Senior)
  router.get('/api/permissions', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const [links, requests, history] = await Promise.all([
      db.queryAll<{
        id: string;
        senior_id: string;
        caregiver_id: string | null;
        invite_code: string;
        relationship: string;
        sharing_level: SharingLevel;
        permissions_json: string;
        status: string;
        caregiver_name: string | null;
        caregiver_email: string | null;
        caregiver_phone: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT cl.*, u.name as caregiver_name, u.email as caregiver_email, u.phone as caregiver_phone
         FROM caregiver_links cl
         LEFT JOIN users u ON u.id = cl.caregiver_id
         WHERE cl.senior_id = ?
         ORDER BY cl.created_at DESC`,
        [req.user!.id]
      ),
      db.queryAll<{
        id: string;
        link_id: string;
        requested_level: SharingLevel;
        requested_permissions_json: string;
        reason: string;
        status: string;
        caregiver_name: string;
        caregiver_email: string;
        created_at: string;
        reviewed_at: string | null;
      }>(
        `SELECT pr.*, u.name as caregiver_name, u.email as caregiver_email
         FROM permission_requests pr
         JOIN users u ON u.id = pr.caregiver_id
         WHERE pr.senior_id = ?
         ORDER BY pr.created_at DESC`,
        [req.user!.id]
      ),
      db.queryAll(
        `SELECT ph.*, u.name as actor_name
         FROM permission_history ph
         JOIN users u ON u.id = ph.actor_id
         WHERE ph.senior_id = ?
         ORDER BY ph.created_at DESC LIMIT 25`,
        [req.user!.id]
      ),
    ]);

    res.json({
      links: links.map((l) => ({
        ...l,
        permissions: parsePermissions(l.permissions_json, l.sharing_level),
      })),
      requests: requests.map((r) => ({
        ...r,
        requestedPermissions: parsePermissions(r.requested_permissions_json, r.requested_level),
      })),
      history,
    });
  });

  router.post('/api/permissions/invite', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const { relationship, sharingLevel } = (req.body ?? {}) as {
      relationship?: string;
      sharingLevel?: SharingLevel;
    };
    const level: SharingLevel =
      sharingLevel && ['minimal', 'balanced', 'full'].includes(sharingLevel) ? sharingLevel : 'balanced';
    const perms = PERMISSION_PRESETS[level];

    const db = getDb();
    const id = crypto.randomUUID();
    const inviteCode = generateInviteCode();
    const now = new Date().toISOString();

    await db.execute(
      `INSERT INTO caregiver_links (
        id, senior_id, caregiver_id, invite_code, relationship,
        sharing_level, permissions_json, status, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'pending', ?, ?)`,
      [id, req.user!.id, inviteCode, relationship?.trim() || 'Family Member', level, JSON.stringify(perms), now, now]
    );

    await recordPermissionHistory(req.user!.id, req.user!.id, id, 'invite.created', {
      relationship: relationship?.trim() || 'Family Member',
      sharingLevel: level,
    });

    res.status(201).json({
      id,
      inviteCode,
      sharingLevel: level,
      permissions: perms,
    });
  });

  router.put('/api/permissions/links/:linkId', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const link = await db.queryOne<{
      id: string;
      caregiver_id: string | null;
      sharing_level: SharingLevel;
      permissions_json: string;
      status: string;
    }>(`SELECT * FROM caregiver_links WHERE id = ? AND senior_id = ?`, [req.params.linkId, req.user!.id]);

    if (!link) {
      res.status(404).json({ error: 'Family member link not found.' });
      return;
    }

    const { sharingLevel, permissions } = (req.body ?? {}) as {
      sharingLevel?: SharingLevel;
      permissions?: Partial<GranularPermissions>;
    };

    const nextLevel: SharingLevel =
      sharingLevel && ['minimal', 'balanced', 'full'].includes(sharingLevel) ? sharingLevel : link.sharing_level;
    const basePerms = sharingLevel
      ? { ...PERMISSION_PRESETS[nextLevel] }
      : parsePermissions(link.permissions_json, nextLevel);
    const nextPerms: GranularPermissions = parsePermissions(
      JSON.stringify({
        ...basePerms,
        ...(permissions && typeof permissions === 'object' ? permissions : {}),
      }),
      nextLevel
    );

    const now = new Date().toISOString();
    await db.execute(
      `UPDATE caregiver_links SET sharing_level = ?, permissions_json = ?, updated_at = ? WHERE id = ?`,
      [nextLevel, JSON.stringify(nextPerms), now, link.id]
    );

    await recordPermissionHistory(req.user!.id, req.user!.id, link.id, 'permissions.updated', {
      sharingLevel: nextLevel,
      permissions: nextPerms,
    });
    if (link.caregiver_id) {
      await createNotification(
        link.caregiver_id,
        'permission_update',
        'Sharing Preferences Updated',
        `${req.user!.name} updated family sharing to ${nextLevel}.`
      );
    }

    res.json({ id: link.id, sharingLevel: nextLevel, permissions: nextPerms });
  });

  router.post(
    '/api/permissions/links/:linkId/revoke',
    requireAuth,
    requireRole('senior'),
    async (req: AuthenticatedRequest, res) => {
      const db = getDb();
      const link = await db.queryOne<{ id: string; caregiver_id: string | null }>(
        `SELECT * FROM caregiver_links WHERE id = ? AND senior_id = ?`,
        [req.params.linkId, req.user!.id]
      );

      if (!link) {
        res.status(404).json({ error: 'Family member link not found.' });
        return;
      }

      const now = new Date().toISOString();
      await db.execute(`UPDATE caregiver_links SET status = 'revoked', updated_at = ? WHERE id = ?`, [now, link.id]);
      await recordPermissionHistory(req.user!.id, req.user!.id, link.id, 'access.revoked', {});
      if (link.caregiver_id) {
        await createNotification(
          link.caregiver_id,
          'permission_revoked',
          'Family Access Revoked',
          `${req.user!.name} revoked sharing access.`
        );
      }
      res.json({ ok: true });
    }
  );

  router.post(
    '/api/permissions/requests/:requestId/respond',
    requireAuth,
    requireRole('senior'),
    async (req: AuthenticatedRequest, res) => {
      const { decision } = (req.body ?? {}) as { decision?: 'approved' | 'rejected' };
      if (decision !== 'approved' && decision !== 'rejected') {
        res.status(400).json({ error: 'Decision must be approved or rejected.' });
        return;
      }

      const db = getDb();
      const pr = await db.queryOne<{
        id: string;
        link_id: string;
        caregiver_id: string;
        requested_level: SharingLevel;
        requested_permissions_json: string;
        status: string;
      }>(`SELECT * FROM permission_requests WHERE id = ? AND senior_id = ?`, [
        req.params.requestId,
        req.user!.id,
      ]);

      if (!pr || pr.status !== 'pending') {
        res.status(404).json({ error: 'Pending sharing request not found.' });
        return;
      }

      const now = new Date().toISOString();
      const batchStatements = [
        {
          sql: `UPDATE permission_requests SET status = ?, reviewed_at = ? WHERE id = ?`,
          params: [decision, now, pr.id],
        },
        ...(decision === 'approved'
          ? [
              {
                sql: `UPDATE caregiver_links SET sharing_level = ?, permissions_json = ?, updated_at = ? WHERE id = ?`,
                params: [
                  pr.requested_level,
                  JSON.stringify(parsePermissions(pr.requested_permissions_json, pr.requested_level)),
                  now,
                  pr.link_id,
                ],
              },
            ]
          : []),
      ];
      await db.batch(batchStatements);

      await recordPermissionHistory(req.user!.id, req.user!.id, pr.link_id, `request.${decision}`, {
        requestedLevel: pr.requested_level,
      });
      await createNotification(
        pr.caregiver_id,
        'permission_request',
        `Sharing Request ${decision === 'approved' ? 'Approved' : 'Declined'}`,
        `${req.user!.name} ${decision} your request for ${pr.requested_level} sharing.`
      );

      res.json({ ok: true, status: decision });
    }
  );

  // Senior Messaging Onboarding
  router.get('/api/messaging/onboarding', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const msgConfig = await getMessagingConfigStatus();
    let row = await db.queryOne<{
      id: string;
      senior_id: string;
      setup_mode: MessagingSetupMode;
      senior_phone: string | null;
      status: MessagingOnboardingStatus;
      verified_at: string | null;
      updated_at: string;
    }>(`SELECT * FROM messaging_onboarding WHERE senior_id = ?`, [req.user!.id]);

    if (!row) {
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      await db.execute(
        `INSERT INTO messaging_onboarding (id, senior_id, setup_mode, senior_phone, status, verified_at, updated_at)
         VALUES (?, ?, 'self', ?, 'not_started', NULL, ?)`,
        [id, req.user!.id, req.user!.phone, now]
      );
      row = {
        id,
        senior_id: req.user!.id,
        setup_mode: 'self',
        senior_phone: req.user!.phone,
        status: 'not_started',
        verified_at: null,
        updated_at: now,
      };
    }

    res.json({
      configured: msgConfig.configured,
      messagingNumber: msgConfig.number,
      configError: msgConfig.error,
      source: msgConfig.source,
      onboarding: row,
      cliAvailable: !isVercelRuntime(),
    });
  });

  router.put('/api/messaging/onboarding', requireAuth, requireRole('senior'), async (req: AuthenticatedRequest, res) => {
    const { setupMode, seniorPhone, status } = (req.body ?? {}) as {
      setupMode?: MessagingSetupMode;
      seniorPhone?: string;
      status?: MessagingOnboardingStatus;
    };

    const allowedUserStatuses: MessagingOnboardingStatus[] = [
      'not_started',
      'instructions_viewed',
      'ready_to_send',
      'user_confirmed',
    ];
    if (status === 'backend_verified') {
      res.status(403).json({
        error: 'Backend verification can only be completed when the messaging backend receives HELLO from the senior phone.',
      });
      return;
    }

    const msgConfig = await getMessagingConfigStatus();
    if (status === 'user_confirmed' && !msgConfig.configured) {
      res.status(503).json({
        error: msgConfig.error || 'BUDDY_MESSAGING_NUMBER is not configured yet.',
        code: 'MESSAGING_NUMBER_MISSING',
      });
      return;
    }

    let normalizedPhone: string | null | undefined;
    if (seniorPhone !== undefined) {
      const trimmedPhone = seniorPhone.trim();
      if (!trimmedPhone) {
        normalizedPhone = null;
      } else {
        const phoneCheck = normalizePhoneWithCountryCode(trimmedPhone);
        if (!phoneCheck.valid) {
          res.status(400).json({ error: phoneCheck.error });
          return;
        }
        normalizedPhone = phoneCheck.e164;
      }
    }

    const db = getDb();
    const existing = await db.queryOne<{
      id: string;
      setup_mode: MessagingSetupMode;
      senior_phone: string | null;
      status: MessagingOnboardingStatus;
      verified_at: string | null;
    }>(`SELECT * FROM messaging_onboarding WHERE senior_id = ?`, [req.user!.id]);

    const nextMode: MessagingSetupMode =
      setupMode && ['self', 'caregiver_assisted'].includes(setupMode)
        ? setupMode
        : existing?.setup_mode || 'self';
    const nextPhone = normalizedPhone !== undefined ? normalizedPhone : existing?.senior_phone || req.user!.phone;
    const nextStatus: MessagingOnboardingStatus =
      status && allowedUserStatuses.includes(status)
        ? status
        : existing?.status || 'not_started';

    const now = new Date().toISOString();
    if (existing) {
      await db.execute(
        `UPDATE messaging_onboarding SET setup_mode = ?, senior_phone = ?, status = ?, updated_at = ? WHERE senior_id = ?`,
        [nextMode, nextPhone, nextStatus, now, req.user!.id]
      );
    } else {
      await db.execute(
        `INSERT INTO messaging_onboarding (id, senior_id, setup_mode, senior_phone, status, verified_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        [crypto.randomUUID(), req.user!.id, nextMode, nextPhone, nextStatus, now]
      );
    }

    await recordAuditLog(req.user!.id, 'messaging.onboarding_update', 'messaging_onboarding', {
      setupMode: nextMode,
      status: nextStatus,
    });

    const updated = await db.queryOne(`SELECT * FROM messaging_onboarding WHERE senior_id = ?`, [req.user!.id]);
    res.json({ onboarding: updated });
  });

  router.post(
    '/api/messaging/onboarding/disconnect',
    requireAuth,
    requireRole('senior'),
    async (req: AuthenticatedRequest, res) => {
      const db = getDb();
      const now = new Date().toISOString();
      await db.execute(
        `UPDATE messaging_onboarding SET status = 'not_started', verified_at = NULL, updated_at = ? WHERE senior_id = ?`,
        [now, req.user!.id]
      );
      await recordAuditLog(req.user!.id, 'messaging.disconnect', 'messaging_onboarding', {});
      const updated = await db.queryOne(`SELECT * FROM messaging_onboarding WHERE senior_id = ?`, [req.user!.id]);
      res.json({ onboarding: updated });
    }
  );

  // Reminders (Senior & Authorized Caregiver)
  router.get('/api/reminders', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    if (req.user!.role === 'senior') {
      const reminders = await db.queryAll(
        `SELECT r.*, u.name as created_by_name FROM reminders r
         JOIN users u ON u.id = r.created_by
         WHERE r.senior_id = ? ORDER BY r.scheduled_for ASC`,
        [req.user!.id]
      );
      res.json({ reminders });
      return;
    }

    if (req.user!.role === 'caregiver') {
      const seniorId = req.query.seniorId;
      if (!seniorId) {
        const links = await db.queryAll<{
          senior_id: string;
          sharing_level: SharingLevel;
          permissions_json: string;
        }>(`SELECT * FROM caregiver_links WHERE caregiver_id = ? AND status = 'active'`, [req.user!.id]);
        const permittedSeniorIds = links
          .filter((l) => parsePermissions(l.permissions_json, l.sharing_level).reminder_status)
          .map((l) => l.senior_id);
        if (permittedSeniorIds.length === 0) {
          res.json({ reminders: [] });
          return;
        }
        const placeholders = permittedSeniorIds.map(() => '?').join(',');
        const reminders = await db.queryAll(
          `SELECT r.*, u.name as senior_name FROM reminders r
           JOIN users u ON u.id = r.senior_id
           WHERE r.senior_id IN (${placeholders}) ORDER BY r.scheduled_for ASC`,
          permittedSeniorIds
        );
        res.json({ reminders });
        return;
      }

      const active = await getActiveCaregiverLink(req.user!.id, seniorId);
      if (!active || !active.permissions.reminder_status) {
        res.status(403).json({ error: 'Not authorized to view reminders for this senior.' });
        return;
      }
      const reminders = await db.queryAll(
        `SELECT * FROM reminders WHERE senior_id = ? ORDER BY scheduled_for ASC`,
        [seniorId]
      );
      res.json({ reminders });
      return;
    }

    const reminders = await db.queryAll(`SELECT * FROM reminders ORDER BY scheduled_for DESC LIMIT 100`);
    res.json({ reminders });
  });

  router.post('/api/reminders', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { seniorId, category, title, message, scheduledFor, voiceEnabled } = (req.body ?? {}) as {
      seniorId?: string;
      category?: string;
      title?: string;
      message?: string;
      scheduledFor?: string;
      voiceEnabled?: boolean;
    };

    const targetSeniorId = req.user!.role === 'senior' ? req.user!.id : seniorId;
    if (!targetSeniorId || !title?.trim() || !scheduledFor) {
      res.status(400).json({ error: 'Reminder title, schedule time, and senior target are required.' });
      return;
    }

    if (req.user!.role === 'caregiver') {
      const active = await getActiveCaregiverLink(req.user!.id, targetSeniorId);
      if (!active || !active.permissions.reminder_status) {
        res.status(403).json({ error: 'You do not have reminder permission for this senior.' });
        return;
      }
    } else if (req.user!.role !== 'senior') {
      res.status(403).json({ error: 'Only seniors or authorized caregivers can create reminders.' });
      return;
    }

    const db = getDb();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO reminders (
        id, senior_id, created_by, category, title, message,
        scheduled_for, voice_enabled, delivery_status, retry_count, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', 0, NULL, ?, ?)`,
      [
        id,
        targetSeniorId,
        req.user!.id,
        category?.trim() || 'custom',
        title.trim(),
        message?.trim() || title.trim(),
        scheduledFor,
        voiceEnabled === false ? 0 : 1,
        now,
        now,
      ]
    );

    await createNotification(
      targetSeniorId,
      'reminder',
      `New Reminder: ${title.trim()}`,
      `Scheduled for ${new Date(scheduledFor).toLocaleString()}`
    );

    const reminder = await db.queryOne(`SELECT * FROM reminders WHERE id = ?`, [id]);
    res.status(201).json({ reminder });
  });

  router.post(
    '/api/reminders/:id/acknowledge',
    requireAuth,
    requireRole('senior'),
    async (req: AuthenticatedRequest, res) => {
      const db = getDb();
      const reminder = await db.queryOne(`SELECT * FROM reminders WHERE id = ? AND senior_id = ?`, [
        req.params.id,
        req.user!.id,
      ]);
      if (!reminder) {
        res.status(404).json({ error: 'Reminder not found.' });
        return;
      }
      const now = new Date().toISOString();
      await db.execute(`UPDATE reminders SET delivery_status = 'acknowledged', updated_at = ? WHERE id = ?`, [
        now,
        req.params.id,
      ]);
      res.json({ ok: true, delivery_status: 'acknowledged' });
    }
  );

  router.post('/api/reminders/:id/deliver', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { simulateFailure } = (req.body ?? {}) as { simulateFailure?: boolean };
    const db = getDb();
    const reminder = await db.queryOne<{
      id: string;
      senior_id: string;
      title: string;
      message: string;
      retry_count: number;
    }>(`SELECT * FROM reminders WHERE id = ?`, [req.params.id]);
    if (!reminder) {
      res.status(404).json({ error: 'Reminder not found.' });
      return;
    }

    if (req.user!.role === 'caregiver') {
      const active = await getActiveCaregiverLink(req.user!.id, reminder.senior_id);
      if (!active || !active.permissions.reminder_status) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
    } else if (req.user!.role === 'senior' && reminder.senior_id !== req.user!.id) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const now = new Date().toISOString();
    if (simulateFailure) {
      await db.execute(
        `UPDATE reminders SET delivery_status = 'failed', retry_count = retry_count + 1, last_error = ?, updated_at = ? WHERE id = ?`,
        ['Delivery channel unavailable. Please retry.', now, reminder.id]
      );
      const updated = await db.queryOne(`SELECT * FROM reminders WHERE id = ?`, [reminder.id]);
      res.json({ reminder: updated });
      return;
    }

    await db.execute(
      `UPDATE reminders SET delivery_status = 'sent', last_error = NULL, updated_at = ? WHERE id = ?`,
      [now, reminder.id]
    );
    await createNotification(reminder.senior_id, 'reminder', `Reminder: ${reminder.title}`, reminder.message);

    const updated = await db.queryOne(`SELECT * FROM reminders WHERE id = ?`, [reminder.id]);
    res.json({ reminder: updated });
  });

  // Caregiver Portal
  router.post('/api/caregiver/link', requireAuth, requireRole('caregiver'), async (req: AuthenticatedRequest, res) => {
    const { inviteCode } = (req.body ?? {}) as { inviteCode?: string };
    const cleanCode = inviteCode?.trim().toUpperCase();
    if (!cleanCode) {
      res.status(400).json({ error: 'Please enter the family invite code.' });
      return;
    }

    const db = getDb();
    const link = await db.queryOne<{ id: string; senior_id: string; sharing_level: SharingLevel }>(
      `SELECT * FROM caregiver_links WHERE invite_code = ? AND status = 'pending'`,
      [cleanCode]
    );

    if (!link) {
      res.status(404).json({ error: 'Invite code is invalid or has already been used.' });
      return;
    }

    const existingActive = await db.queryOne(
      `SELECT id FROM caregiver_links WHERE senior_id = ? AND caregiver_id = ? AND status = 'active'`,
      [link.senior_id, req.user!.id]
    );
    if (existingActive) {
      res.status(409).json({ error: 'You are already linked to this senior.' });
      return;
    }

    const now = new Date().toISOString();
    await db.execute(
      `UPDATE caregiver_links SET caregiver_id = ?, status = 'active', updated_at = ? WHERE id = ?`,
      [req.user!.id, now, link.id]
    );

    await recordPermissionHistory(link.senior_id, req.user!.id, link.id, 'caregiver.linked', {
      caregiverEmail: req.user!.email,
    });
    await createNotification(
      link.senior_id,
      'family_linked',
      'Family Member Linked',
      `${req.user!.name} connected using your invite code.`
    );

    res.json({ ok: true, linkId: link.id, seniorId: link.senior_id });
  });

  router.get('/api/caregiver/dashboard', requireAuth, requireRole('caregiver'), async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const links = await db.queryAll<{
      id: string;
      senior_id: string;
      relationship: string;
      sharing_level: SharingLevel;
      permissions_json: string;
      senior_name: string;
      senior_phone: string | null;
      senior_language: SupportedLanguage;
    }>(
      `SELECT cl.*, u.name as senior_name, u.phone as senior_phone, u.language as senior_language
       FROM caregiver_links cl
       JOIN users u ON u.id = cl.senior_id
       WHERE cl.caregiver_id = ? AND cl.status = 'active'
       ORDER BY cl.updated_at DESC`,
      [req.user!.id]
    );

    const seniors = await Promise.all(
      links.map(async (link) => {
        const perms = parsePermissions(link.permissions_json, link.sharing_level);

        let latestCheckIn: Record<string, unknown> | null = null;
        let wellnessSummary: Record<string, unknown> | null = null;

        if (perms.checkin_status || perms.checkin_responses || perms.wellness_summaries) {
          const recentCheckins = await db.queryAll<{
            id: string;
            checkin_date: string;
            mood: CheckinMood;
            medication_taken: string | null;
            needs_help: number | null;
            wants_family_call: number | null;
            feels_safe: number | null;
            note: string | null;
            updated_at: string;
          }>(`SELECT * FROM check_ins WHERE senior_id = ? ORDER BY checkin_date DESC LIMIT 14`, [link.senior_id]);

          if (recentCheckins.length > 0 && (perms.checkin_status || perms.checkin_responses)) {
            const latest = recentCheckins[0];
            latestCheckIn = {
              checkin_date: latest.checkin_date,
              updated_at: latest.updated_at,
              completed: true,
              ...(perms.checkin_responses
                ? {
                    mood: latest.mood,
                    medication_taken: latest.medication_taken,
                    needs_help: latest.needs_help === null ? null : Boolean(latest.needs_help),
                    wants_family_call: latest.wants_family_call === null ? null : Boolean(latest.wants_family_call),
                    feels_safe: latest.feels_safe === null ? null : Boolean(latest.feels_safe),
                    note: latest.note,
                  }
                : {}),
            };
          }

          if (perms.wellness_summaries) {
            const last7 = recentCheckins.slice(0, 7);
            const moodCounts = { good: 0, okay: 0, not_good: 0 };
            for (const item of last7) {
              moodCounts[item.mood]++;
            }
            wellnessSummary = {
              checkInsLast7Days: last7.length,
              completionRatePercent: Math.round((last7.length / 7) * 100),
              moodCounts,
              history: perms.checkin_responses
                ? last7.map((c) => ({
                    checkin_date: c.checkin_date,
                    mood: c.mood,
                    medication_taken: c.medication_taken,
                  }))
                : [],
            };
          }
        }

        const allAlerts = await db.queryAll<{
          id: string;
          type: string;
          severity: AlertSeverity;
          title: string;
          description: string;
          explanation: string;
          recommended_action: string;
          is_read: number;
          status: string;
          created_at: string;
        }>(`SELECT * FROM alerts WHERE senior_id = ? ORDER BY created_at DESC LIMIT 30`, [link.senior_id]);

        const alerts = allAlerts.filter((a) => {
          if (a.type === 'scam_alert') return perms.scam_alerts;
          return perms.safety_alerts;
        });

        const reminders = perms.reminder_status
          ? await db.queryAll(`SELECT * FROM reminders WHERE senior_id = ? ORDER BY scheduled_for ASC`, [link.senior_id])
          : [];

        let activitySummary: Record<string, unknown> | null = null;
        if (perms.activity_summaries) {
          const [lessonsRow, scamRow] = await Promise.all([
            db.queryOne<{ cnt: number }>(
              `SELECT COUNT(*) as cnt FROM lesson_progress WHERE user_id = ? AND is_completed = 1`,
              [link.senior_id]
            ),
            db.queryOne<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM scam_assessments WHERE user_id = ?`, [
              link.senior_id,
            ]),
          ]);
          activitySummary = {
            lessonsCompleted: Number(lessonsRow?.cnt ?? 0),
            totalLessons: LESSONS_CATALOG.length,
            scamChecksCount: Number(scamRow?.cnt ?? 0),
          };
        }

        let aiSummary: Record<string, unknown> | null = null;
        if (perms.ai_summaries) {
          const convRow = await db.queryOne<{ cnt: number }>(
            `SELECT COUNT(*) as cnt FROM conversations WHERE user_id = ?`,
            [link.senior_id]
          );
          aiSummary = {
            conversationCount: Number(convRow?.cnt ?? 0),
            note: 'Private chat messages remain confidential to the senior.',
          };
        }

        const pendingRequests = await db.queryAll(
          `SELECT * FROM permission_requests WHERE link_id = ? ORDER BY created_at DESC LIMIT 5`,
          [link.id]
        );

        return {
          linkId: link.id,
          seniorId: link.senior_id,
          seniorName: link.senior_name,
          seniorLanguage: link.senior_language,
          relationship: link.relationship,
          sharingLevel: link.sharing_level,
          permissions: perms,
          seniorPhone: perms.contact_info ? link.senior_phone : null,
          latestCheckIn,
          wellnessSummary,
          alerts,
          reminders,
          activitySummary,
          aiSummary,
          pendingRequests,
        };
      })
    );

    res.json({ seniors });
  });

  router.post(
    '/api/caregiver/alerts/:alertId/status',
    requireAuth,
    requireRole('caregiver'),
    async (req: AuthenticatedRequest, res) => {
      const { status } = (req.body ?? {}) as { status?: 'reviewed' | 'resolved' };
      if (status !== 'reviewed' && status !== 'resolved') {
        res.status(400).json({ error: 'Status must be reviewed or resolved.' });
        return;
      }

      const db = getDb();
      const alert = await db.queryOne<{ id: string; senior_id: string; type: string }>(
        `SELECT * FROM alerts WHERE id = ?`,
        [req.params.alertId]
      );
      if (!alert) {
        res.status(404).json({ error: 'Alert not found.' });
        return;
      }

      const active = await getActiveCaregiverLink(req.user!.id, alert.senior_id);
      const allowed =
        active &&
        ((alert.type === 'scam_alert' && active.permissions.scam_alerts) ||
          (alert.type !== 'scam_alert' && active.permissions.safety_alerts));

      if (!allowed) {
        res.status(403).json({ error: 'Not authorized to manage this alert.' });
        return;
      }

      const now = new Date().toISOString();
      await db.execute(
        `UPDATE alerts SET status = ?, is_read = 1, reviewed_by = ?, updated_at = ? WHERE id = ?`,
        [status, req.user!.id, now, alert.id]
      );
      res.json({ ok: true, status });
    }
  );

  router.post(
    '/api/caregiver/permission-requests',
    requireAuth,
    requireRole('caregiver'),
    async (req: AuthenticatedRequest, res) => {
      const { linkId, requestedLevel, requestedPermissions, reason } = (req.body ?? {}) as {
        linkId?: string;
        requestedLevel?: SharingLevel;
        requestedPermissions?: Partial<GranularPermissions>;
        reason?: string;
      };

      if (!linkId || !requestedLevel || !['minimal', 'balanced', 'full'].includes(requestedLevel) || !reason?.trim()) {
        res.status(400).json({ error: 'Link ID, requested sharing level, and reason are required.' });
        return;
      }

      const db = getDb();
      const link = await db.queryOne<{ id: string; senior_id: string }>(
        `SELECT * FROM caregiver_links WHERE id = ? AND caregiver_id = ? AND status = 'active'`,
        [linkId, req.user!.id]
      );

      if (!link) {
        res.status(403).json({ error: 'Active link to this senior not found.' });
        return;
      }

      const mergedPerms = parsePermissions(
        JSON.stringify({
          ...PERMISSION_PRESETS[requestedLevel],
          ...(requestedPermissions && typeof requestedPermissions === 'object' ? requestedPermissions : {}),
        }),
        requestedLevel
      );
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await db.execute(
        `INSERT INTO permission_requests (
          id, link_id, senior_id, caregiver_id, requested_level,
          requested_permissions_json, reason, status, reviewed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
        [id, link.id, link.senior_id, req.user!.id, requestedLevel, JSON.stringify(mergedPerms), reason.trim(), now]
      );

      await createNotification(
        link.senior_id,
        'permission_request',
        'Family Sharing Request',
        `${req.user!.name} requested ${requestedLevel} sharing access: "${reason.trim()}"`
      );

      res.status(201).json({ id, status: 'pending' });
    }
  );

  // Notifications
  router.get('/api/notifications', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const notifications = await db.queryAll<{
      id: string;
      type: string;
      title: string;
      body: string;
      is_read: number;
      created_at: string;
    }>(`SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`, [req.user!.id]);

    res.json({
      notifications: notifications.map((n) => ({ ...n, is_read: Boolean(n.is_read) })),
      unreadCount: notifications.filter((n) => !n.is_read).length,
    });
  });

  router.post('/api/notifications/:id/read', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    await db.execute(`UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`, [
      req.params.id,
      req.user!.id,
    ]);
    res.json({ ok: true });
  });

  router.post('/api/notifications/read-all', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    await db.execute(`UPDATE notifications SET is_read = 1 WHERE user_id = ?`, [req.user!.id]);
    res.json({ ok: true });
  });

  // Feedback
  router.post('/api/feedback', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { category, rating, message } = (req.body ?? {}) as {
      category?: string;
      rating?: number;
      message?: string;
    };
    if (!message?.trim() || !rating || rating < 1 || rating > 5) {
      res.status(400).json({ error: 'Please provide a rating (1-5) and feedback message.' });
      return;
    }
    const db = getDb();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO feedback (id, user_id, category, rating, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, req.user!.id, category?.trim() || 'general', Math.round(rating), message.trim().slice(0, 1000), now]
    );
    res.status(201).json({ id, created_at: now });
  });

  router.get('/api/feedback', requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    if (req.user!.role === 'admin') {
      const items = await db.queryAll(
        `SELECT f.*, u.name as user_name, u.role as user_role FROM feedback f
         JOIN users u ON u.id = f.user_id ORDER BY f.created_at DESC LIMIT 50`
      );
      res.json({ feedback: items });
      return;
    }
    const items = await db.queryAll(`SELECT * FROM feedback WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`, [
      req.user!.id,
    ]);
    res.json({ feedback: items });
  });

  // Admin Portal
  router.get('/api/admin/overview', requireAuth, requireRole('admin'), async (_req, res) => {
    const db = getDb();
    const count = async (sql: string) => Number(((await db.queryOne<{ cnt: number }>(sql))?.cnt) ?? 0);
    const [
      totalUsers,
      seniors,
      caregivers,
      admins,
      totalCheckIns,
      openAlerts,
      scamAssessments,
      lessonsCompleted,
      feedbackCount,
      messaging,
    ] = await Promise.all([
      count(`SELECT COUNT(*) as cnt FROM users`),
      count(`SELECT COUNT(*) as cnt FROM users WHERE role = 'senior'`),
      count(`SELECT COUNT(*) as cnt FROM users WHERE role = 'caregiver'`),
      count(`SELECT COUNT(*) as cnt FROM users WHERE role = 'admin'`),
      count(`SELECT COUNT(*) as cnt FROM check_ins`),
      count(`SELECT COUNT(*) as cnt FROM alerts WHERE status != 'resolved'`),
      count(`SELECT COUNT(*) as cnt FROM scam_assessments`),
      count(`SELECT COUNT(*) as cnt FROM lesson_progress WHERE is_completed = 1`),
      count(`SELECT COUNT(*) as cnt FROM feedback`),
      getMessagingConfigStatus(),
    ]);

    res.json({
      stats: {
        totalUsers,
        seniors,
        caregivers,
        admins,
        totalCheckIns,
        openAlerts,
        scamAssessments,
        lessonsCompleted,
        feedbackCount,
      },
      ai: getAiStatus(),
      messaging,
      database: getDatabaseStatus(),
    });
  });

  router.get('/api/admin/users', requireAuth, requireRole('admin'), async (_req, res) => {
    const db = getDb();
    const users = await db.queryAll<{
      id: string;
      email: string;
      name: string;
      phone: string | null;
      role: UserRole;
      language: SupportedLanguage;
      is_active: number;
      created_at: string;
    }>(`SELECT id, email, name, phone, role, language, is_active, created_at FROM users ORDER BY created_at DESC`);
    res.json({ users: users.map((u) => ({ ...u, is_active: Boolean(u.is_active) })) });
  });

  router.patch('/api/admin/users/:id', requireAuth, requireRole('admin'), async (req: AuthenticatedRequest, res) => {
    const targetId = req.params.id;
    const { isActive, role } = (req.body ?? {}) as { isActive?: boolean; role?: UserRole };

    if (targetId === req.user!.id && isActive === false) {
      res.status(400).json({ error: 'You cannot deactivate your own active administrator account.' });
      return;
    }

    const db = getDb();
    const existing = await db.queryOne<{ id: string; role: UserRole; is_active: number }>(
      `SELECT id, role, is_active FROM users WHERE id = ?`,
      [targetId]
    );
    if (!existing) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    const nextActive = typeof isActive === 'boolean' ? (isActive ? 1 : 0) : existing.is_active;
    const nextRole: UserRole = role && ['senior', 'caregiver', 'admin'].includes(role) ? role : existing.role;
    const now = new Date().toISOString();

    await db.batch([
      {
        sql: `UPDATE users SET is_active = ?, role = ?, updated_at = ? WHERE id = ?`,
        params: [nextActive, nextRole, now, targetId],
      },
      ...(!nextActive ? [{ sql: `DELETE FROM sessions WHERE user_id = ?`, params: [targetId] }] : []),
    ]);

    await recordAuditLog(req.user!.id, 'admin.user_update', 'users', {
      targetId,
      isActive: Boolean(nextActive),
      role: nextRole,
    });
    res.json({ ok: true, id: targetId, is_active: Boolean(nextActive), role: nextRole });
  });

  router.put(
    '/api/admin/messaging-config',
    requireAuth,
    requireRole('admin'),
    async (req: AuthenticatedRequest, res) => {
      const { messagingNumber } = (req.body ?? {}) as { messagingNumber?: string };
      const clean = messagingNumber?.trim() || '';
      let normalizedValue = '';
      if (clean) {
        const phoneCheck = normalizePhoneWithCountryCode(clean);
        if (!phoneCheck.valid) {
          res.status(400).json({ error: phoneCheck.error });
          return;
        }
        normalizedValue = phoneCheck.e164;
      }

      const db = getDb();
      const now = new Date().toISOString();
      if (normalizedValue) {
        await db.execute(
          `INSERT INTO system_config (key, value, updated_at) VALUES ('buddy_messaging_number', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          [normalizedValue, now]
        );
      } else {
        await db.execute(`DELETE FROM system_config WHERE key = 'buddy_messaging_number'`);
      }
      await recordAuditLog(req.user!.id, 'admin.messaging_config', 'system_config', {
        configured: Boolean(normalizedValue),
      });
      const current = await getMessagingConfigStatus();
      res.json({
        ...current,
        envOverride: Boolean(getRawEnvMessagingNumber()),
      });
    }
  );

  router.get('/api/admin/audit-logs', requireAuth, requireRole('admin'), async (_req, res) => {
    const db = getDb();
    const logs = await db.queryAll(
      `SELECT a.*, u.email as actor_email FROM audit_logs a
       LEFT JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC LIMIT 40`
    );
    res.json({ logs });
  });

  router.onError((err, req, res) => {
    if (err instanceof InvalidJsonBodyError) {
      res.status(400).json({
        success: false,
        code: 'INVALID_JSON',
        error: 'Invalid JSON request body.',
      });
      return;
    }
    if (err instanceof JwtConfigError) {
      console.error('[Buddy Elder AI Auth Config Error]', {
        endpoint: req.path,
        code: err.code,
      });
      if (!res.headersSent) {
        res.status(503).json({
          success: false,
          code: err.code,
          error: err.message,
        });
      }
      return;
    }
    if (err instanceof DatabaseConfigError) {
      console.error('[Buddy Elder AI Database Config Error]', {
        endpoint: req.path,
        code: err.code,
        message: err.message,
      });
      if (!res.headersSent) {
        res.status(503).json({
          success: false,
          code: err.code,
          error: err.message,
        });
      }
      return;
    }
    const message = err instanceof Error ? err.message : 'Internal server error.';
    const pgCode =
      err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : undefined;
    const sqliteMissingMatch = message.match(/no such table:\s*([a-z0-9_]+)/i);
    const pgMissingMatch = message.match(/relation\s+"?(?:public\.)?([a-z0-9_]+)"?\s+does not exist/i);
    if (pgCode === '42P01' || sqliteMissingMatch || pgMissingMatch) {
      const missingName = pgMissingMatch?.[1] || sqliteMissingMatch?.[1] || 'unknown';
      console.error('[Buddy Elder AI Schema Missing]', {
        endpoint: req.path,
        table: missingName,
      });
      if (!res.headersSent) {
        res.status(503).json({
          success: false,
          code: 'DATABASE_SCHEMA_MISSING',
          error: `Database table "${missingName}" is missing. Apply PostgreSQL migrations with "npm run db:migrate".`,
        });
      }
      return;
    }
    if (isDatabaseTimeoutError(err)) {
      console.error('[Buddy Elder AI Database Timeout]', {
        requestId: req.requestId,
        endpoint: req.path,
        method: req.method,
        code: pgCode ?? 'TIMEOUT',
      });
      if (!res.headersSent) {
        res.status(504).json({
          success: false,
          code: 'DATABASE_TIMEOUT',
          requestId: req.requestId,
          error: 'The database took too long to respond. Please tap Retry in a moment.',
        });
      }
      return;
    }
    if (
      pgCode === 'ECONNREFUSED' ||
      pgCode === 'ENOTFOUND' ||
      pgCode === 'ETIMEDOUT' ||
      pgCode === '28P01' ||
      pgCode === '57P01' ||
      pgCode === '53300'
    ) {
      console.error('[Buddy Elder AI Database Connection Error]', {
        requestId: req.requestId,
        endpoint: req.path,
        code: pgCode,
      });
      if (!res.headersSent) {
        res.status(503).json({
          success: false,
          code: 'DATABASE_UNAVAILABLE',
          requestId: req.requestId,
          error: 'Could not connect to the database right now. Verify DATABASE_URL and try again shortly.',
        });
      }
      return;
    }
    console.error('[Buddy Elder AI API Error]', {
      requestId: req.requestId,
      endpoint: req.path,
      method: req.method,
      message,
    });
    if (!res.headersSent) {
      const hideInternalError =
        getRuntimeEnvVar('NODE_ENV') === 'production' || Boolean(getRuntimeEnvVar('VERCEL'));
      res.status(500).json({
        success: false,
        code: 'SERVER_ERROR',
        requestId: req.requestId,
        error: hideInternalError ? 'Unexpected server error.' : message,
      });
    }
  });

  return router;
}

let sharedApiRouter: ReturnType<typeof createApiRouter> | null = null;

export function getSharedApiRouter(): ReturnType<typeof createApiRouter> {
  if (!sharedApiRouter) {
    sharedApiRouter = createApiRouter();
  }
  return sharedApiRouter;
}
