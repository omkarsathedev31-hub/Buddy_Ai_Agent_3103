import {
  AUTH_HEADER_NAME,
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  SESSION_COOKIE_NAME,
} from '../../shared/types.ts';

export { SESSION_COOKIE_NAME };

export const DEFAULT_API_TIMEOUT_MS = 15_000;
export const AI_CHAT_TIMEOUT_MS = 28_000;

export interface SavedErrorUserMessage {
  id: string;
  conversation_id?: string;
  role: 'user' | 'assistant';
  content: string;
  language: string;
  created_at: string;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  reason?: string;
  retryAfterSeconds?: number;
  rateLimitSource?: string;
  quotaExhausted?: boolean;
  userMessageSaved?: boolean;
  userMessage?: SavedErrorUserMessage;
  model?: string;
  fallbackAttempted?: boolean;
  attemptedModels?: string[];

  constructor(
    message: string,
    status: number,
    code?: string,
    meta?: {
      reason?: string;
      retryAfterSeconds?: number;
      rateLimitSource?: string;
      quotaExhausted?: boolean;
      userMessageSaved?: boolean;
      userMessage?: SavedErrorUserMessage;
      model?: string;
      fallbackAttempted?: boolean;
      attemptedModels?: string[];
    }
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.reason = meta?.reason;
    this.retryAfterSeconds = meta?.retryAfterSeconds;
    this.rateLimitSource = meta?.rateLimitSource;
    this.quotaExhausted = meta?.quotaExhausted;
    this.userMessageSaved = meta?.userMessageSaved;
    this.userMessage = meta?.userMessage;
    this.model = meta?.model;
    this.fallbackAttempted = meta?.fallbackAttempted;
    this.attemptedModels = meta?.attemptedModels;
  }
}

let memoryAuthToken: string | null = null;
let authGeneration = 0;
let onUnauthorizedHandler: ((message: string) => void) | null = null;
let onSessionRecoveredHandler: ((payload: { token: string; user?: unknown; settings?: unknown }) => void) | null = null;

type SessionRecoveryOutcome =
  | { status: 'recovered'; token: string; user?: unknown; settings?: unknown }
  | { status: 'invalid' }
  | { status: 'transient'; statusCode: number; code: string; message: string };

let inFlightRecovery: Promise<SessionRecoveryOutcome> | null = null;

const SESSION_AUTH_ERROR_CODES = new Set([
  'AUTH_REQUIRED',
  'SESSION_EXPIRED',
  'SESSION_NOT_FOUND',
  'AUTH_ERROR',
]);

async function attemptSessionRecovery(baseUrl: string): Promise<SessionRecoveryOutcome> {
  if (inFlightRecovery) return inFlightRecovery;
  inFlightRecovery = (async (): Promise<SessionRecoveryOutcome> => {
    const recoveryUrl = buildApiUrl(baseUrl, '/api/auth/session');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const checkRes = await fetch(recoveryUrl, {
        method: 'GET',
        credentials: 'include',
        headers: { [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE },
        signal: controller.signal,
      });
      if (checkRes.status === 401) {
        return { status: 'invalid' };
      }
      if (checkRes.status >= 500) {
        let serverMsg = 'Unable to verify your session right now due to a temporary server error. Please try again.';
        let serverCode = defaultCodeForStatus(checkRes.status) ?? 'SERVER_ERROR';
        try {
          const parsed = (await checkRes.json()) as Record<string, unknown>;
          const extracted = extractApiError(parsed, checkRes.status);
          serverMsg = extracted.message;
          if (extracted.code) serverCode = extracted.code;
        } catch {
          // Keep safe default message
        }
        return { status: 'transient', statusCode: checkRes.status, code: serverCode, message: serverMsg };
      }
      if (!checkRes.ok) {
        return { status: 'invalid' };
      }
      const raw = await checkRes.text();
      const parsed = JSON.parse(raw) as {
        authenticated?: unknown;
        token?: unknown;
        user?: unknown;
        settings?: unknown;
      };
      if (parsed.authenticated === true && typeof parsed.token === 'string' && parsed.token.trim()) {
        return {
          status: 'recovered',
          token: parsed.token.trim(),
          user: parsed.user,
          settings: parsed.settings,
        };
      }
      return { status: 'invalid' };
    } catch {
      return {
        status: 'transient',
        statusCode: 0,
        code: 'NETWORK_ERROR',
        message: 'Temporary connection issue while checking your session. You are still signed in — please try again.',
      };
    } finally {
      clearTimeout(timer);
      inFlightRecovery = null;
    }
  })();
  return inFlightRecovery;
}

export function setAuthToken(token: string | null): void {
  const normalized = typeof token === 'string' && token.trim() ? token.trim() : null;
  if (memoryAuthToken !== normalized) {
    authGeneration += 1;
  }
  memoryAuthToken = normalized;
  if (normalized && typeof console !== 'undefined' && typeof console.debug === 'function') {
    console.debug('[Buddy Auth] TOKEN_PERSISTED', {
      hasToken: true,
      strategy: 'httponly-cookie+memory-bearer',
    });
  }
}

export function bumpAuthGeneration(): void {
  authGeneration += 1;
}

export function setOnUnauthorizedHandler(handler: ((message: string) => void) | null): void {
  onUnauthorizedHandler = handler;
}

export function setOnSessionRecoveredHandler(
  handler: ((payload: { token: string; user?: unknown; settings?: unknown }) => void) | null
): void {
  onSessionRecoveredHandler = handler;
}

export interface BackendHealthResponse {
  ok: boolean;
  status: 'ok' | 'degraded';
  runtime?: string;
  uptimeSeconds?: number;
  nodeVersion?: string;
  ai?: { configured: boolean; model: string; fallbackModel?: string | null };
  auth?: { jwtSecretConfigured: boolean; source: string; warning?: string | null };
  messaging?: { configured: boolean; number: string | null; error?: string | null };
  database?: { engine: string; durable: boolean; mode: string; warning?: string | null; ok?: boolean };
  adminSetup?: { hasEnvPasscode: boolean; hasClaimedPasscode: boolean; hasAdminUser: boolean };
}

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export function isVercelHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === 'vercel.app' || lower.endsWith('.vercel.app');
}

export function isAiStudioPreviewHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return /^ais-(?:dev|pre)-[a-z0-9.-]+\.run\.app$/.test(lower);
}

function normalizeBareBackendUrl(cleaned: string): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned) || cleaned.startsWith('/')) {
    return cleaned;
  }
  if (/^(?:localhost(?::\d+)?|127\.0\.0\.1(?::\d+)?)(?:\/.*)?$/i.test(cleaned)) {
    return `http://${cleaned}`;
  }
  if (/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:\/.*)?$/i.test(cleaned)) {
    return `https://${cleaned}`;
  }
  return cleaned;
}

function hasPlaceholderBackendHost(raw: string): boolean {
  return /[<>]/.test(raw) || /\b(your-subdomain|your-project|your-backend|example-backend)\b/i.test(raw);
}

export function buildApiUrl(baseUrl: string, path: string): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '').replace(/(?:\/api)+$/i, '');
  const withLeadingSlash = (path.startsWith('/') ? path : `/${path}`).replace(/\/{2,}/g, '/');
  const dedupedPath = withLeadingSlash.replace(/^(\/api)+(?=\/|$)/i, '/api');
  return cleanBase ? `${cleanBase}${dedupedPath}` : dedupedPath;
}

export function resolveApiBase(
  raw: unknown,
  currentLocation: { protocol: string; hostname: string; origin: string } | undefined =
    typeof window !== 'undefined' ? window.location : undefined,
  isDev: boolean = Boolean(import.meta.env?.DEV)
): { baseUrl: string; configError?: string } {
  if (currentLocation && isAiStudioPreviewHostname(currentLocation.hostname)) {
    return { baseUrl: '' };
  }

  const rawStr = typeof raw === 'string' ? raw.trim().replace(/^["']+|["']+$/g, '').trim() : '';

  // Unified full-stack deployment (Vercel / local Vite+Node / custom domain):
  // Empty value, "/", or "/api" cleanly uses same-origin "/api/*" requests.
  if (!rawStr || rawStr === 'undefined' || rawStr === 'null' || rawStr === '/' || /^\/api\/?$/i.test(rawStr)) {
    return { baseUrl: '' };
  }

  if (hasPlaceholderBackendHost(rawStr)) {
    return {
      baseUrl: '',
      configError:
        'VITE_API_BASE_URL still contains a placeholder URL. Leave it unset (or set it to /api) for same-origin Vercel deployments, or replace it with a real https:// backend URL.',
    };
  }

  const stripped = rawStr.replace(/\/+$/, '').replace(/(?:\/api)+$/i, '');
  const cleaned = normalizeBareBackendUrl(stripped);
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return {
      baseUrl: '',
      configError: 'VITE_API_BASE_URL is malformed. Expected a full https:// or http:// backend URL.',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      baseUrl: '',
      configError: 'VITE_API_BASE_URL must use https:// or http://.',
    };
  }

  // In local development on localhost/127.0.0.1, route to the local Node + Vite server (port 3000)
  // rather than accidentally sending dev traffic to a remote production URL copied into .env.
  if (currentLocation && isLocalHostname(currentLocation.hostname) && isDev && !isLocalHostname(parsed.hostname)) {
    return { baseUrl: '' };
  }

  // Never allow a deployed production site on a public hostname to call localhost/127.0.0.1
  if (currentLocation && !isLocalHostname(currentLocation.hostname) && isLocalHostname(parsed.hostname)) {
    return {
      baseUrl: '',
      configError:
        'VITE_API_BASE_URL cannot point to localhost on a deployed website. Leave it unset (or set to /api) for same-origin Vercel deployments, or use your live https:// backend URL.',
    };
  }

  if (
    currentLocation &&
    currentLocation.protocol === 'https:' &&
    parsed.protocol === 'http:' &&
    !isLocalHostname(parsed.hostname)
  ) {
    return {
      baseUrl: '',
      configError: 'VITE_API_BASE_URL must use https:// when the website is served over HTTPS.',
    };
  }

  // On unified Vercel deployments, if VITE_API_BASE_URL matches the active browser origin,
  // normalize to relative same-origin `/api/*` requests.
  if (
    currentLocation &&
    parsed.origin.toLowerCase() === currentLocation.origin.toLowerCase()
  ) {
    return { baseUrl: '' };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/(?:\/api)+$/i, '');
  return { baseUrl: `${parsed.origin}${cleanPath}` };
}

export function getApiBaseConfig(): { baseUrl: string; configError?: string } {
  return resolveApiBase(import.meta.env?.VITE_API_BASE_URL);
}

let startupValidationRan = false;
export function validateApiConfigAtStartup(): { baseUrl: string; configError?: string } {
  const cfg = getApiBaseConfig();
  if (!startupValidationRan && typeof window !== 'undefined') {
    startupValidationRan = true;
    if (cfg.configError) {
      console.error(`[Buddy API Config] ${cfg.configError}`);
    }
  }
  return cfg;
}

validateApiConfigAtStartup();

function looksLikeHtml(text: string, contentType: string): boolean {
  const lowerType = contentType.toLowerCase();
  if (lowerType.includes('text/html') || lowerType.includes('application/xhtml+xml')) {
    return true;
  }
  const head = text.trimStart().slice(0, 120);
  return /^(?:<!--[\s\S]*?-->\s*)?<(?:!doctype\s+html|html|head|body)\b/i.test(head);
}

function defaultCodeForStatus(status: number): string | undefined {
  if (status === 401) return 'AUTH_ERROR';
  if (status === 403) return 'FORBIDDEN_ERROR';
  if (status === 404) return 'NOT_FOUND';
  if (status === 405) return 'METHOD_NOT_ALLOWED';
  if (status === 429) return 'RATE_LIMIT';
  if (status === 503) return 'SERVICE_UNAVAILABLE';
  if (status === 504) return 'TIMEOUT_ERROR';
  if (status >= 500) return 'SERVER_ERROR';
  return undefined;
}

function parseRetryAfterHeader(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (Number.isFinite(num) && num > 0) return Math.ceil(num);
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : undefined;
  }
  return undefined;
}

function extractApiError(
  data: Record<string, unknown>,
  fallbackStatus: number,
  retryAfterHeader?: number
): {
  message: string;
  code?: string;
  reason?: string;
  retryAfterSeconds?: number;
  rateLimitSource?: string;
  quotaExhausted?: boolean;
  userMessageSaved?: boolean;
  userMessage?: SavedErrorUserMessage;
  model?: string;
  fallbackAttempted?: boolean;
  attemptedModels?: string[];
} {
  const nestedError = data.error;
  const obj = nestedError && typeof nestedError === 'object' ? (nestedError as Record<string, unknown>) : undefined;
  const reason =
    typeof obj?.reason === 'string'
      ? obj.reason
      : typeof data.reason === 'string'
      ? data.reason
      : undefined;

  const rawRetry =
    typeof obj?.retryAfterSeconds === 'number'
      ? obj.retryAfterSeconds
      : typeof data.retryAfterSeconds === 'number'
      ? data.retryAfterSeconds
      : retryAfterHeader;
  const retryAfterSeconds =
    typeof rawRetry === 'number' && Number.isFinite(rawRetry) && rawRetry > 0 ? Math.ceil(rawRetry) : undefined;

  const rateLimitSource =
    typeof obj?.rateLimitSource === 'string'
      ? obj.rateLimitSource
      : typeof data.rateLimitSource === 'string'
      ? data.rateLimitSource
      : undefined;

  const quotaExhausted =
    typeof obj?.quotaExhausted === 'boolean'
      ? obj.quotaExhausted
      : typeof data.quotaExhausted === 'boolean'
      ? data.quotaExhausted
      : undefined;

  const userMessageSaved = typeof data.userMessageSaved === 'boolean' ? data.userMessageSaved : undefined;
  const rawUserMessage =
    data.userMessage && typeof data.userMessage === 'object' ? (data.userMessage as SavedErrorUserMessage) : undefined;
  const userMessage =
    rawUserMessage && typeof rawUserMessage.id === 'string' && typeof rawUserMessage.content === 'string'
      ? rawUserMessage
      : undefined;
  const model = typeof data.model === 'string' ? data.model : undefined;
  const fallbackAttempted = typeof data.fallbackAttempted === 'boolean' ? data.fallbackAttempted : undefined;
  const rawAttempted = Array.isArray(obj?.attemptedModels)
    ? obj.attemptedModels
    : Array.isArray(data.attemptedModels)
    ? data.attemptedModels
    : undefined;
  const attemptedModels = rawAttempted?.filter((m): m is string => typeof m === 'string');

  const extraMeta = {
    reason,
    retryAfterSeconds,
    rateLimitSource,
    quotaExhausted,
    userMessageSaved,
    userMessage,
    model,
    fallbackAttempted,
    attemptedModels,
  };

  if (obj) {
    const msg = typeof obj.message === 'string' && obj.message.trim() ? obj.message : undefined;
    const code =
      typeof obj.code === 'string'
        ? obj.code
        : typeof data.code === 'string'
        ? data.code
        : defaultCodeForStatus(fallbackStatus);
    if (msg) return { message: msg, code, ...extraMeta };
  }
  if (typeof nestedError === 'string' && nestedError.trim()) {
    return {
      message: nestedError,
      code: typeof data.code === 'string' ? data.code : defaultCodeForStatus(fallbackStatus),
      ...extraMeta,
    };
  }
  if (typeof data.message === 'string' && data.message.trim()) {
    return {
      message: data.message,
      code: typeof data.code === 'string' ? data.code : defaultCodeForStatus(fallbackStatus),
      ...extraMeta,
    };
  }
  const friendlyDefaultMessage =
    fallbackStatus === 401
      ? 'Your session has expired. Please sign in again.'
      : fallbackStatus === 403
      ? 'You do not have permission to perform this action.'
      : fallbackStatus === 404
      ? 'The requested API route was not found on the backend server.'
      : fallbackStatus === 429
      ? 'Too many requests right now. Please wait a moment and try again.'
      : fallbackStatus === 502 || fallbackStatus === 503 || fallbackStatus === 504
      ? 'The server is temporarily unavailable. Please tap Retry in a moment.'
      : fallbackStatus >= 500
      ? 'Something went wrong on the server. Please try again in a moment.'
      : `Request failed with status ${fallbackStatus}. Please try again.`;
  return {
    message: friendlyDefaultMessage,
    code: typeof data.code === 'string' ? data.code : defaultCodeForStatus(fallbackStatus),
    ...extraMeta,
  };
}

const NON_RETRYABLE_ERROR_CODES = new Set([
  'NETWORK_OFFLINE',
  'REQUEST_ABORTED',
  'INVALID_API_URL',
  'INVALID_RESPONSE',
  'METHOD_NOT_ALLOWED',
  'JWT_SECRET_MISSING',
  'DATABASE_SCHEMA_MISSING',
  'DATABASE_NOT_PERSISTENT',
  'AI_NOT_CONFIGURED',
  'AUTH_REQUIRED',
  'SESSION_EXPIRED',
  'SESSION_NOT_FOUND',
  'AUTH_ERROR',
  'RATE_LIMITED',
  'CONVERSATION_NOT_FOUND',
  'SESSION_RECOVERY_TRANSIENT',
]);

function isRetryableTransientError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.code && NON_RETRYABLE_ERROR_CODES.has(err.code)) return false;
  if (err.status === 0) {
    return err.code === 'BACKEND_UNAVAILABLE' || err.code === 'CORS_OR_BACKEND_ERROR';
  }
  return err.status === 502 || err.status === 503 || err.status === 504;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError('Request was cancelled.', 0, 'REQUEST_ABORTED'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiError('Request was cancelled.', 0, 'REQUEST_ABORTED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  skipAuthRecovery?: boolean;
  /** Number of exponential-backoff retries on transient failures (default: 3 for GET, 0 for mutations). */
  retries?: number;
  /** Base delay in ms for exponential backoff (default: 150ms -> 150, 300, 600ms). */
  retryBaseDelayMs?: number;
}

class RecoveryTransientError extends Error {
  readonly apiError: ApiError;
  constructor(apiError: ApiError) {
    super(apiError.message);
    this.apiError = apiError;
  }
}

async function apiRequestOnce<T>(
  path: string,
  baseUrl: string,
  options: ApiRequestOptions
): Promise<T> {
  const method = options.method ?? 'GET';
  const reqAuthGeneration = authGeneration;
  const sentToken = memoryAuthToken;
  const headers: Record<string, string> = {
    [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE,
  };
  if (sentToken) {
    headers[AUTH_HEADER_NAME] = `Bearer ${sentToken}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const targetUrl = buildApiUrl(baseUrl, path);
  const normalizedPath = targetUrl.startsWith('http') ? new URL(targetUrl).pathname : targetUrl;
  const timeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  const controller = new AbortController();
  const externalSignal = options.signal;
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new ApiError('Request was cancelled.', 0, 'REQUEST_ABORTED');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let res: Response;
  try {
    res = await fetch(targetUrl, {
      method,
      credentials: 'include',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    if (externalSignal?.aborted && !timedOut) {
      throw new ApiError('Request was cancelled.', 0, 'REQUEST_ABORTED');
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(
        'The Buddy Elder AI server took too long to respond. Please tap Retry in a moment.',
        504,
        'TIMEOUT_ERROR'
      );
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new ApiError(
        'You appear to be offline. Please check your internet connection and try again.',
        0,
        'NETWORK_OFFLINE'
      );
    }
    const browserOrigin = typeof window !== 'undefined' ? window.location.origin : '';
    let isCrossOrigin = false;
    if (baseUrl) {
      try {
        isCrossOrigin = !browserOrigin || new URL(baseUrl).origin !== browserOrigin;
      } catch {
        isCrossOrigin = true;
      }
    }
    if (isCrossOrigin) {
      throw new ApiError(
        `Could not connect to the configured backend server (${baseUrl}). Verify that the backend is running, VITE_API_BASE_URL is correct, and ALLOWED_ORIGINS includes ${browserOrigin || 'this site origin'}.`,
        0,
        'CORS_OR_BACKEND_ERROR'
      );
    }
    throw new ApiError(
      'The Buddy Elder AI backend server is unavailable. Locally, run npm run dev (port 3000); in production, verify your /api backend deployment or VITE_API_BASE_URL.',
      0,
      'BACKEND_UNAVAILABLE'
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  const contentType = res.headers.get('content-type') || '';
  const rawText = await res.text();
  const trimmed = rawText.trim();

  let data: Record<string, unknown> = {};
  let parsedJson = false;

  if (
    trimmed.length > 0 &&
    (contentType.toLowerCase().includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('['))
  ) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      } else {
        data = { value: parsed };
      }
      parsedJson = true;
    } catch {
      parsedJson = false;
    }
  }

  if (!parsedJson) {
    if (looksLikeHtml(rawText, contentType)) {
      throw new ApiError(
        `The backend API returned an HTML page instead of JSON (HTTP ${res.status || 502} on ${normalizedPath}). Locally, run npm run dev (port 3000); on Vercel, verify that api/index.ts and vercel.json /api rewrites are deployed.`,
        res.status || 502,
        'INVALID_RESPONSE'
      );
    }
    if (!res.ok) {
      if (res.status === 405) {
        const targetOrigin = targetUrl.startsWith('http')
          ? new URL(targetUrl).origin
          : typeof window !== 'undefined'
          ? window.location.origin
          : 'the current host';
        throw new ApiError(
          `API request (${method} ${normalizedPath}) received HTTP 405 Method Not Allowed from ${targetOrigin}. Verify that the Vercel serverless function (api/index.ts) and vercel.json /api rewrites are active and that the request uses a supported HTTP method.`,
          405,
          'METHOD_NOT_ALLOWED'
        );
      }
      throw new ApiError(
        trimmed || `Request failed with status ${res.status}.`,
        res.status,
        defaultCodeForStatus(res.status)
      );
    }
    if (res.status !== 204 && trimmed.length > 0) {
      throw new ApiError(
        'The server returned an unexpected response format. Please try again in a moment.',
        res.status || 502,
        'INVALID_RESPONSE'
      );
    }
  }

  if (!res.ok || data.success === false) {
    const headerRetry = parseRetryAfterHeader(res.headers.get('retry-after'));
    const errInfo = extractApiError(data, res.status || 500, headerRetry);
    if (res.status === 401 && typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[Buddy Auth] UNAUTHORIZED_RESPONSE', {
        endpoint: normalizedPath,
        code: errInfo.code ?? 'AUTH_ERROR',
        reason: errInfo.reason ?? null,
        hadBearerToken: Boolean(headers['Authorization']),
      });
    }
    const isSessionAuthError = !errInfo.code || SESSION_AUTH_ERROR_CODES.has(errInfo.code);
    if (
      res.status === 401 &&
      isSessionAuthError &&
      !normalizedPath.startsWith('/api/auth/') &&
      reqAuthGeneration === authGeneration &&
      !options.skipAuthRecovery
    ) {
      const recovery = await attemptSessionRecovery(baseUrl);
      if (authGeneration !== reqAuthGeneration) {
        // Another login/logout completed while recovery was in flight; never clear the newer session.
      } else if (recovery.status === 'recovered') {
        if (recovery.token !== sentToken) {
          setAuthToken(recovery.token);
        }
        onSessionRecoveredHandler?.({
          token: recovery.token,
          user: recovery.user,
          settings: recovery.settings,
        });
        return apiRequestOnce<T>(path, baseUrl, { ...options, skipAuthRecovery: true, retries: 0 });
      } else if (recovery.status === 'transient') {
        throw new RecoveryTransientError(
          new ApiError(recovery.message, recovery.statusCode, recovery.code)
        );
      } else if (onUnauthorizedHandler) {
        onUnauthorizedHandler(errInfo.message);
      }
    } else if (
      res.status === 401 &&
      isSessionAuthError &&
      onUnauthorizedHandler &&
      !normalizedPath.startsWith('/api/auth/') &&
      reqAuthGeneration === authGeneration
    ) {
      onUnauthorizedHandler(errInfo.message);
    }
    throw new ApiError(errInfo.message, res.status || 500, errInfo.code, {
      reason: errInfo.reason,
      retryAfterSeconds: errInfo.retryAfterSeconds,
      rateLimitSource: errInfo.rateLimitSource,
      quotaExhausted: errInfo.quotaExhausted,
      userMessageSaved: errInfo.userMessageSaved,
      userMessage: errInfo.userMessage,
      model: errInfo.model,
      fallbackAttempted: errInfo.fallbackAttempted,
      attemptedModels: errInfo.attemptedModels,
    });
  }

  return data as T;
}

export async function apiRequest<T>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  const { baseUrl, configError } = getApiBaseConfig();
  if (configError) {
    throw new ApiError(configError, 0, 'INVALID_API_URL');
  }

  const method = options.method ?? 'GET';
  const defaultRetries = method === 'GET' ? 3 : 0;
  const maxRetries = Math.max(0, Math.min(3, options.retries ?? defaultRetries));
  const baseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 150);

  let attempt = 0;
  while (true) {
    try {
      return await apiRequestOnce<T>(path, baseUrl, options);
    } catch (err) {
      if (err instanceof RecoveryTransientError) {
        throw err.apiError;
      }
      if (attempt >= maxRetries || !isRetryableTransientError(err)) {
        throw err;
      }
      const delayMs = baseDelayMs * 2 ** attempt;
      attempt += 1;
      await sleepWithAbort(delayMs, options.signal);
    }
  }
}

export async function checkBackendHealth(timeoutMs = 10_000): Promise<BackendHealthResponse> {
  const health = await apiRequest<BackendHealthResponse>('/api/health', { timeoutMs, retries: 0 });
  if (!health || health.ok !== true || health.status !== 'ok') {
    throw new ApiError(
      'Backend server reported a degraded health state.',
      503,
      'BACKEND_DEGRADED'
    );
  }
  if (health.database && health.database.ok === false) {
    throw new ApiError(
      health.database.warning || 'Backend database health check failed.',
      503,
      'DATABASE_UNAVAILABLE'
    );
  }
  return health;
}
