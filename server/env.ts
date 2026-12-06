import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export type EnvValueSource = 'process' | '.env.local' | '.env' | 'vercel';

export interface EnvLoadReport {
  directory: string;
  filesRead: string[];
  overridden: string[];
  conflicts: string[];
  sources: Record<string, EnvValueSource>;
}

const PLACEHOLDER_VALUES = new Set([
  'MY_GOOGLE_GEMINI_API_KEY',
  'MY_GEMINI_API_KEY',
  'MY_APP_URL',
  'your-google-gemini-api-key',
  'your-gemini-api-key',
  'your-strong-admin-passcode',
  'your-messaging-number-with-country-code',
  '+<country_code><number>',
  'postgresql://user:password@ep-example.us-east-2.aws.neon.tech/neondb?sslmode=require',
  'change-me',
]);

const envContextStore = new AsyncLocalStorage<Record<string, unknown>>();

let lastEnvReport: EnvLoadReport = {
  directory: '',
  filesRead: [],
  overridden: [],
  conflicts: [],
  sources: {},
};

export function runWithRuntimeEnv<T>(env: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  return envContextStore.run(env, fn);
}

export function isVercelRuntime(): boolean {
  const ctx = envContextStore.getStore();
  if (ctx && typeof ctx.VERCEL === 'string') {
    return ctx.VERCEL === '1' || ctx.VERCEL.toLowerCase() === 'true';
  }
  return typeof process !== 'undefined' && (process.env?.VERCEL === '1' || process.env?.VERCEL === 'true');
}

export function getRuntimeEnvVar(name: string): string | undefined {
  const ctx = envContextStore.getStore();
  if (ctx && name in ctx) {
    const val = ctx[name];
    if (typeof val === 'string') return val;
  }
  if (typeof process !== 'undefined' && process.env) {
    return process.env[name];
  }
  return undefined;
}

export function getRuntimeEnvSnapshot(): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  if (typeof process !== 'undefined' && process.env) {
    for (const [k, v] of Object.entries(process.env)) {
      merged[k] = v;
    }
  }
  const ctx = envContextStore.getStore();
  if (ctx) {
    for (const [k, v] of Object.entries(ctx)) {
      if (typeof v === 'string') {
        merged[k] = v;
      }
    }
  }
  return merged;
}

export function setEnvLoadReport(report: EnvLoadReport): void {
  lastEnvReport = report;
}

export function getEnvLoadReport(): EnvLoadReport {
  if (isVercelRuntime()) {
    return {
      directory: 'vercel-serverless',
      filesRead: [],
      overridden: [],
      conflicts: [],
      sources: {},
    };
  }
  return lastEnvReport;
}

export function isPlaceholderValue(value: string | undefined | null): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_VALUES.has(trimmed);
}

/**
 * Normalizes a pasted API key: removes zero-width characters/BOM, surrounding whitespace, wrapping quotes,
 * and an accidentally pasted "GEMINI_API_KEY=" / "Bearer " prefix.
 */
export function normalizeApiKey(raw: string | undefined | null): string {
  if (!raw) return '';
  let value = raw.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  const quotes = '"\'`\u201C\u201D\u2018\u2019';
  for (let i = 0; i < 3; i++) {
    const before = value;
    if (value.length >= 2 && quotes.includes(value[0]) && quotes.includes(value[value.length - 1])) {
      value = value.slice(1, -1).trim();
    }
    value = value.replace(/^(?:export\s+)?(?:GOOGLE_)?GEMINI_API_KEY\s*=\s*/i, '').trim();
    value = value.replace(/^Bearer\s+/i, '').trim();
    if (value === before) break;
  }
  return value;
}

export type GeminiKeyVarName = 'GEMINI_API_KEY' | 'GOOGLE_GEMINI_API_KEY';

function resolveGeminiKeyEntry(): { key: string; varName: GeminiKeyVarName } | null {
  const candidates: Array<{ varName: GeminiKeyVarName; raw: string | undefined }> = [
    { varName: 'GEMINI_API_KEY', raw: getRuntimeEnvVar('GEMINI_API_KEY') },
    { varName: 'GOOGLE_GEMINI_API_KEY', raw: getRuntimeEnvVar('GOOGLE_GEMINI_API_KEY') },
  ];
  for (const candidate of candidates) {
    if (isPlaceholderValue(candidate.raw)) continue;
    const normalized = normalizeApiKey(candidate.raw);
    if (!normalized || isPlaceholderValue(normalized)) continue;
    return { key: normalized, varName: candidate.varName };
  }
  return null;
}

export function getGeminiApiKey(): string | null {
  return resolveGeminiKeyEntry()?.key ?? null;
}

export interface GeminiKeyInfo {
  configured: boolean;
  varName: GeminiKeyVarName | null;
  source: EnvValueSource | 'none';
  length: number;
  formatIssue: string | null;
  looksLikeStandardKey: boolean;
  fingerprint: string | null;
}

export function getGeminiKeyInfo(): GeminiKeyInfo {
  const entry = resolveGeminiKeyEntry();
  if (!entry) {
    return {
      configured: false,
      varName: null,
      source: 'none',
      length: 0,
      formatIssue: null,
      looksLikeStandardKey: false,
      fingerprint: null,
    };
  }

  const { key, varName } = entry;
  let formatIssue: string | null = null;
  if (/\s/.test(key)) {
    formatIssue = `${varName} contains whitespace or a line break in the middle of the value.`;
  } else if (/[^\x21-\x7E]/.test(key)) {
    formatIssue = `${varName} contains non-ASCII or non-printable characters.`;
  } else if (key.length < 20) {
    formatIssue = `${varName} is unusually short; it may have been truncated when pasted.`;
  }

  const source: EnvValueSource = isVercelRuntime()
    ? 'vercel'
    : lastEnvReport.sources[varName] ?? 'process';

  return {
    configured: true,
    varName,
    source,
    length: key.length,
    formatIssue,
    looksLikeStandardKey: /^(?:AIza[0-9A-Za-z_-]{35}|AQ\.[0-9A-Za-z_.-]{20,})$/.test(key),
    fingerprint: crypto.createHash('sha256').update(key).digest('hex').slice(0, 8),
  };
}

export interface GeminiStartupValidation {
  configured: boolean;
  valid: boolean;
  varName: GeminiKeyVarName | null;
  source: EnvValueSource | 'none';
  message: string;
}

export function validateGeminiStartupConfig(): GeminiStartupValidation {
  const info = getGeminiKeyInfo();
  const envReport = getEnvLoadReport();
  if (!info.configured) {
    return {
      configured: false,
      valid: false,
      varName: null,
      source: 'none',
      message: isVercelRuntime()
        ? 'GEMINI_API_KEY is not configured in Vercel Project Settings -> Environment Variables.'
        : `GEMINI_API_KEY was not found (or is still a placeholder) in process.env or .env files ` +
          `(checked ${envReport.directory || process.cwd()}; files found: ${envReport.filesRead.join(', ') || 'none'}). ` +
          `Set GEMINI_API_KEY in Vercel Environment Variables or .env and restart the server.`,
    };
  }
  if (info.formatIssue) {
    return {
      configured: true,
      valid: false,
      varName: info.varName,
      source: info.source,
      message: info.formatIssue,
    };
  }
  return {
    configured: true,
    valid: true,
    varName: info.varName,
    source: info.source,
    message: `Gemini API key loaded from ${info.varName} (source: ${info.source}, length: ${info.length}).`,
  };
}

export function getAdminPasscode(): string | null {
  const raw = getRuntimeEnvVar('ADMIN_PASSCODE');
  if (isPlaceholderValue(raw)) return null;
  return raw!.trim();
}

export function normalizePhoneWithCountryCode(
  raw: string
): { valid: true; e164: string } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'Phone number cannot be empty.' };
  }

  const collapsed = trimmed.replace(/[\s().-]+/g, '');
  if (!collapsed.startsWith('+')) {
    return {
      valid: false,
      error: 'Phone number must include a country code starting with "+" (8 to 15 digits).',
    };
  }

  const digits = collapsed.slice(1);
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    return {
      valid: false,
      error: 'Phone number must start with "+" followed by country code and 8 to 15 digits total.',
    };
  }

  return { valid: true, e164: `+${digits}` };
}

export function getRawEnvMessagingNumber(): string | null {
  const raw = getRuntimeEnvVar('BUDDY_MESSAGING_NUMBER');
  if (isPlaceholderValue(raw)) return null;
  return raw!.trim();
}

let ephemeralFallbackJwtSecret: string | null = null;

export function isJwtSecretConfiguredInEnv(): boolean {
  const raw = getRuntimeEnvVar('JWT_SECRET') || getRuntimeEnvVar('AUTH_JWT_SECRET');
  return Boolean(raw && !isPlaceholderValue(raw) && raw.trim().length >= 16);
}

export function getJwtSecret(): string {
  const raw = getRuntimeEnvVar('JWT_SECRET') || getRuntimeEnvVar('AUTH_JWT_SECRET');
  if (raw && !isPlaceholderValue(raw)) {
    return raw.trim();
  }
  if (!ephemeralFallbackJwtSecret) {
    ephemeralFallbackJwtSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralFallbackJwtSecret;
}
