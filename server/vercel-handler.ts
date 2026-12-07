import type http from 'node:http';
import { getSharedApiRouter } from './app.ts';
import { runWithDb, type DbClient } from './db.ts';
import { isProductionRuntime, runWithRuntimeEnv } from './env.ts';

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds the 2 MB size limit.');
    this.name = 'PayloadTooLargeError';
  }
}

export type VercelIncomingRequest = http.IncomingMessage & {
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
};

export interface VercelHandlerOptions {
  db?: DbClient;
  env?: Record<string, unknown>;
  defaultPath?: string;
}

/**
 * Serializes a body that was already parsed by a serverless runtime when the raw Node stream
 * has already been consumed. Never invokes lazy getters on unconsumed streams so malformed JSON
 * still reaches WebRouter's strict 400 INVALID_JSON handler with CORS headers.
 */
function readPreparsedBody(req: VercelIncomingRequest): Uint8Array | undefined {
  const desc = Object.getOwnPropertyDescriptor(req, 'body');
  if (!desc || desc.get) {
    return undefined;
  }
  const value = desc.value;
  if (value === undefined || value === null) return undefined;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  return Buffer.from(JSON.stringify(value), 'utf8');
}

async function readRequestBodyBytes(req: VercelIncomingRequest): Promise<Uint8Array | undefined> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return undefined;
  }

  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_REQUEST_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }

  if (req.readableEnded) {
    const preparsed = readPreparsedBody(req);
    if (preparsed && preparsed.byteLength > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    return preparsed;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  if (chunks.length > 0) {
    return Buffer.concat(chunks);
  }

  const preparsed = readPreparsedBody(req);
  if (preparsed && preparsed.byteLength > MAX_REQUEST_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }
  return preparsed;
}

function buildWebHeaders(nodeHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (key.toLowerCase() === 'cookie') {
        headers.set(key, value.join('; '));
      } else {
        for (const item of value) headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

const GENERIC_REWRITE_PATHS = new Set([
  '/',
  '/api',
  '/api/',
  '/api/index',
  '/api/index/',
  '/api/index.ts',
  '/api/[...path]',
  '/api/[...path]/',
]);

function readFirstHeader(headers: http.IncomingHttpHeaders, name: string): string | null {
  const raw = headers[name];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractSubpathFromSegments(values: string[]): string {
  return values
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
    .join('/')
    .replace(/^\/+/, '')
    .replace(/^api(?:\/|$)/i, '');
}

function extractHeaderOriginalPath(
  headers: http.IncomingHttpHeaders
): { pathname: string; searchParams?: URLSearchParams } | null {
  const urlHeaderNames = [
    'x-vercel-original-url',
    'x-original-url',
    'x-rewrite-url',
    'x-forwarded-uri',
    'x-invoke-path',
  ];

  for (const name of urlHeaderNames) {
    const raw = readFirstHeader(headers, name);
    if (!raw) continue;
    try {
      // Strip any external scheme/host and only ever inspect pathname + query
      const parsed = raw.startsWith('/')
        ? new URL(raw, 'http://internal.local')
        : /^https?:\/\//i.test(raw)
          ? new URL(raw)
          : new URL(`/${raw}`, 'http://internal.local');
      if (!GENERIC_REWRITE_PATHS.has(parsed.pathname)) {
        return { pathname: parsed.pathname, searchParams: parsed.searchParams };
      }
    } catch {
      // Ignore malformed proxy header
    }
  }

  const routeMatches = readFirstHeader(headers, 'x-now-route-matches');
  if (routeMatches) {
    try {
      const params = new URLSearchParams(routeMatches);
      const matched = params.getAll('1').length > 0 ? params.getAll('1') : params.getAll('path');
      const cleanSub = extractSubpathFromSegments(matched);
      if (cleanSub) {
        return { pathname: `/api/${cleanSub}` };
      }
    } catch {
      // Ignore malformed x-now-route-matches header
    }
  }

  return null;
}

/**
 * Normalizes Vercel Serverless Function URLs across all rewrite styles:
 * - Direct preserved URLs (`/api/ai/conversations?limit=20`)
 * - Rewrites with query params (`/api/index?__path=ai/conversations&limit=20`, multi-value arrays, or `path`)
 * - Runtime `req.query.__path` / `req.query.path` strings or arrays
 * - Proxy/rewrite headers (`x-vercel-original-url`, `x-original-url`, `x-rewrite-url`, `x-forwarded-uri`,
 *   `x-invoke-path`, `x-now-route-matches`) when Vercel resets `req.url` to `/api`
 * Also collapses duplicate slashes and any accidental `/api/api/...` prefix to `/api/...`.
 */
export function resolveVercelApiUrl(req: VercelIncomingRequest, defaultPath?: string): URL {
  const rawProto = req.headers['x-forwarded-proto'];
  const protoHeader = Array.isArray(rawProto) ? rawProto[0] : rawProto;
  const protocol = protoHeader?.split(',')[0]?.trim().toLowerCase() === 'http' ? 'http' : 'https';
  const rawHost = req.headers['x-forwarded-host'] ?? req.headers.host;
  const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.split(',')[0]?.trim() || 'localhost';

  const incoming = new URL(req.url || defaultPath || '/api', `${protocol}://${host}`);
  const isGenericEntry = GENERIC_REWRITE_PATHS.has(incoming.pathname);

  const hasUnderscorePath = incoming.searchParams.has('__path');
  const hasPathParam = isGenericEntry && incoming.searchParams.has('path');

  if (hasUnderscorePath || hasPathParam) {
    const paramKey = hasUnderscorePath ? '__path' : 'path';
    const rawValues = incoming.searchParams.getAll(paramKey);
    incoming.searchParams.delete(paramKey);
    const cleanSub = extractSubpathFromSegments(rawValues);
    incoming.pathname = cleanSub ? `/api/${cleanSub}` : defaultPath || '/api';
  } else if (isGenericEntry) {
    const queryRaw = req.query?.__path ?? req.query?.path;
    const queryValues = Array.isArray(queryRaw) ? queryRaw : typeof queryRaw === 'string' ? [queryRaw] : [];
    const cleanSub = extractSubpathFromSegments(queryValues);

    if (cleanSub) {
      incoming.pathname = `/api/${cleanSub}`;
    } else {
      const fromHeader = extractHeaderOriginalPath(req.headers);
      if (fromHeader) {
        incoming.pathname = fromHeader.pathname;
        if (fromHeader.searchParams) {
          for (const [k, v] of fromHeader.searchParams.entries()) {
            if (k === '__path' || k === 'path') continue;
            if (!incoming.searchParams.has(k)) {
              incoming.searchParams.append(k, v);
            }
          }
        }
      } else {
        incoming.pathname = defaultPath || '/api';
      }
    }
  }

  // Collapse repeated slashes and duplicate /api/api prefixes
  incoming.pathname = incoming.pathname
    .replace(/\/{2,}/g, '/')
    .replace(/^(\/api)+(?=\/|$)/i, '/api');

  if (incoming.pathname === '/api/') {
    incoming.pathname = '/api';
  } else if (incoming.pathname !== '/api' && !incoming.pathname.startsWith('/api/')) {
    incoming.pathname = `/api${incoming.pathname.startsWith('/') ? '' : '/'}${incoming.pathname}`;
  }

  return incoming;
}

export async function writeWebResponse(webRes: Response, nodeRes: http.ServerResponse): Promise<void> {
  const headersWithGetSetCookie = webRes.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies =
    typeof headersWithGetSetCookie.getSetCookie === 'function'
      ? headersWithGetSetCookie.getSetCookie()
      : [];

  let hasCacheControl = false;
  for (const [key, value] of webRes.headers.entries()) {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie') continue;
    if (lower === 'cache-control') hasCacheControl = true;
    nodeRes.setHeader(key, value);
  }
  if (!hasCacheControl) {
    nodeRes.setHeader('Cache-Control', 'no-store, max-age=0');
  }
  if (setCookies.length === 1) {
    nodeRes.setHeader('Set-Cookie', setCookies[0]);
  } else if (setCookies.length > 1) {
    nodeRes.setHeader('Set-Cookie', setCookies);
  } else {
    const singleCookie = webRes.headers.get('set-cookie');
    if (singleCookie) nodeRes.setHeader('Set-Cookie', singleCookie);
  }

  nodeRes.statusCode = webRes.status;
  if (!webRes.body) {
    nodeRes.end();
    return;
  }
  const buf = Buffer.from(await webRes.arrayBuffer());
  nodeRes.end(buf);
}

/**
 * Handles a single Vercel Serverless Function request for `/api` and `/api/*`.
 * Never calls `app.listen()`, never writes to the local filesystem, and always emits JSON
 * (except 204/HEAD empty bodies).
 */
export async function handleVercelRequest(
  req: VercelIncomingRequest,
  res: http.ServerResponse,
  options: VercelHandlerOptions = {}
): Promise<void> {
  try {
    const url = resolveVercelApiUrl(req, options.defaultPath);
    const headers = buildWebHeaders(req.headers);
    const body = await readRequestBodyBytes(req);
    const webReq = new Request(url.toString(), {
      method: (req.method || 'GET').toUpperCase(),
      headers,
      body: body ? Buffer.from(body) : undefined,
    });

    const remoteAddress = req.socket?.remoteAddress || '';
    const router = getSharedApiRouter();
    const runtimeEnv: Record<string, unknown> = {
      NODE_ENV: process.env.NODE_ENV || 'production',
      VERCEL: '1',
      ...(options.env ?? {}),
    };

    const webRes = await runWithRuntimeEnv(runtimeEnv, () =>
      options.db ? runWithDb(options.db, () => router.handle(webReq, remoteAddress)) : router.handle(webReq, remoteAddress)
    );

    await writeWebResponse(webRes, res);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      if (!res.headersSent) {
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.end(
          JSON.stringify({
            success: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: err.message,
          })
        );
      }
      return;
    }
    const errMsg = err instanceof Error ? err.message : 'Unexpected server error.';
    console.error('[Buddy Vercel Function Error]', errMsg);
    if (!res.headersSent) {
      const hideDetails = isProductionRuntime() || Boolean(process.env.VERCEL);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.end(
        JSON.stringify({
          success: false,
          code: 'SERVER_ERROR',
          error: hideDetails ? 'Unexpected server error.' : errMsg,
        })
      );
    }
  }
}
