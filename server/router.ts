import type { PublicUser } from '../shared/types.ts';
import { isProductionRuntime } from './env.ts';

export class InvalidJsonBodyError extends Error {
  readonly isJsonSyntaxError = true;
  constructor() {
    super('Invalid JSON request body.');
    this.name = 'InvalidJsonBodyError';
  }
}

export interface RouterRequest {
  raw: Request;
  method: string;
  path: string;
  url: URL;
  params: Record<string, string>;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  ip: string;
  protocol: 'http' | 'https';
  secure: boolean;
  user?: PublicUser;
  sessionId?: string;
  sessionExpiresAt?: string;
  sessionTokenHash?: string;
  requestId?: string;
}

export class RouterResponse {
  statusCode = 200;
  readonly headers = new Headers();
  private finalResponse: Response | null = null;

  get headersSent(): boolean {
    return this.finalResponse !== null;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string | string[]): this {
    if (name.toLowerCase() === 'set-cookie') {
      if (Array.isArray(value)) {
        for (const item of value) this.headers.append('Set-Cookie', item);
      } else {
        this.headers.append('Set-Cookie', value);
      }
      return this;
    }
    this.headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    return this;
  }

  json(payload: unknown): Response {
    if (!this.headers.has('Content-Type')) {
      this.headers.set('Content-Type', 'application/json; charset=utf-8');
    }
    this.finalResponse = new Response(JSON.stringify(payload), {
      status: this.statusCode,
      headers: this.headers,
    });
    return this.finalResponse;
  }

  end(body?: string): Response {
    this.finalResponse = new Response(body ?? null, {
      status: this.statusCode,
      headers: this.headers,
    });
    return this.finalResponse;
  }

  toResponse(): Response {
    if (this.finalResponse) {
      return this.finalResponse;
    }
    return new Response(null, {
      status: this.statusCode,
      headers: this.headers,
    });
  }
}

export type RouteNext = () => Promise<void> | void;
export type RouteHandler = (req: RouterRequest, res: RouterResponse, next: RouteNext) => Promise<void> | void;
export type ErrorHandler = (err: unknown, req: RouterRequest, res: RouterResponse) => Promise<void> | void;

interface MiddlewareEntry {
  prefix: string | null;
  handler: RouteHandler;
}

interface RouteEntry {
  method: string;
  segments: string[];
  paramNames: Array<string | null>;
  handlers: RouteHandler[];
}

function normalizeRoutePath(path: string): string {
  if (!path || path === '/') return '/';
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

function splitSegments(path: string): string[] {
  const norm = normalizeRoutePath(path);
  if (norm === '/') return [];
  return norm.slice(1).split('/');
}

function compileRoute(method: string, pattern: string, handlers: RouteHandler[]): RouteEntry {
  const segments = splitSegments(pattern);
  const paramNames = segments.map((seg) => (seg.startsWith(':') ? seg.slice(1) : null));
  return {
    method: method.toUpperCase(),
    segments,
    paramNames,
    handlers,
  };
}

function matchRoute(entry: RouteEntry, method: string, pathname: string): Record<string, string> | null {
  const matchesMethod =
    entry.method === method ||
    entry.method === 'ALL' ||
    (method === 'HEAD' && entry.method === 'GET');
  if (!matchesMethod) {
    return null;
  }
  const pathSegs = splitSegments(pathname);
  if (pathSegs.length !== entry.segments.length) {
    return null;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < entry.segments.length; i++) {
    const paramName = entry.paramNames[i];
    if (paramName) {
      try {
        params[paramName] = decodeURIComponent(pathSegs[i]);
      } catch {
        params[paramName] = pathSegs[i];
      }
    } else if (entry.segments[i] !== pathSegs[i]) {
      return null;
    }
  }
  return params;
}

function normalizeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function parseRequestBody(request: Request, headers: Record<string, string>, maxBytes = 1024 * 1024): Promise<unknown> {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return undefined;
  }
  const contentType = headers['content-type'] ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return undefined;
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new InvalidJsonBodyError();
  }
  if (!text.trim()) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InvalidJsonBodyError();
  }
}

export class WebRouter {
  private readonly middlewares: MiddlewareEntry[] = [];
  private readonly routes: RouteEntry[] = [];
  private errorHandler: ErrorHandler | null = null;
  readonly locals: Record<string, unknown> = {};

  use(prefixOrHandler: string | RouteHandler, maybeHandler?: RouteHandler): this {
    if (typeof prefixOrHandler === 'string' && maybeHandler) {
      this.middlewares.push({ prefix: normalizeRoutePath(prefixOrHandler), handler: maybeHandler });
    } else if (typeof prefixOrHandler === 'function') {
      this.middlewares.push({ prefix: null, handler: prefixOrHandler });
    }
    return this;
  }

  onError(handler: ErrorHandler): this {
    this.errorHandler = handler;
    return this;
  }

  get(path: string, ...handlers: RouteHandler[]): this {
    this.routes.push(compileRoute('GET', path, handlers));
    return this;
  }

  post(path: string, ...handlers: RouteHandler[]): this {
    this.routes.push(compileRoute('POST', path, handlers));
    return this;
  }

  put(path: string, ...handlers: RouteHandler[]): this {
    this.routes.push(compileRoute('PUT', path, handlers));
    return this;
  }

  patch(path: string, ...handlers: RouteHandler[]): this {
    this.routes.push(compileRoute('PATCH', path, handlers));
    return this;
  }

  delete(path: string, ...handlers: RouteHandler[]): this {
    this.routes.push(compileRoute('DELETE', path, handlers));
    return this;
  }

  async handle(request: Request, remoteAddress = ''): Promise<Response> {
    const url = new URL(request.url);
    const pathname = normalizeRoutePath(url.pathname);
    const headers = normalizeHeaders(request.headers);
    const forwardedProto = headers['x-forwarded-proto']?.split(',')[0]?.trim().toLowerCase();
    const protocol: 'http' | 'https' =
      forwardedProto === 'https' || url.protocol === 'https:' ? 'https' : 'http';
    const ip =
      headers['x-vercel-forwarded-for']?.split(',')[0]?.trim() ||
      headers['x-real-ip']?.trim() ||
      headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      remoteAddress ||
      'unknown';

    const query: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      if (!(key in query)) query[key] = value;
    });

    const req: RouterRequest = {
      raw: request,
      method: request.method.toUpperCase(),
      path: pathname,
      url,
      params: {},
      query,
      headers,
      body: undefined,
      ip,
      protocol,
      secure: protocol === 'https',
    };
    const res = new RouterResponse();

    try {
      // Run global/prefix middlewares matching request path (sets CORS & security headers first)
      for (const mw of this.middlewares) {
        if (mw.prefix !== null) {
          const matchesPrefix = pathname === mw.prefix || pathname.startsWith(`${mw.prefix}/`);
          if (!matchesPrefix) continue;
        }
        let nextCalled = false;
        await mw.handler(req, res, () => {
          nextCalled = true;
        });
        if (res.headersSent || !nextCalled) {
          return res.toResponse();
        }
      }

      req.body = await parseRequestBody(request, headers);

      // Match concrete route
      for (const route of this.routes) {
        const params = matchRoute(route, req.method, pathname);
        if (!params) continue;
        req.params = params;
        for (const handler of route.handlers) {
          let nextCalled = false;
          await handler(req, res, () => {
            nextCalled = true;
          });
          if (res.headersSent || !nextCalled) {
            break;
          }
        }
        const routeRes = res.toResponse();
        if (req.method === 'HEAD') {
          return new Response(null, { status: routeRes.status, headers: routeRes.headers });
        }
        return routeRes;
      }

      // Return 405 Method Not Allowed when path exists for a different HTTP method
      if (!res.headersSent) {
        const pathSegs = splitSegments(pathname);
        const allowedMethods = new Set<string>();
        for (const route of this.routes) {
          if (route.segments.length !== pathSegs.length) continue;
          let pathMatches = true;
          for (let i = 0; i < route.segments.length; i++) {
            if (!route.paramNames[i] && route.segments[i] !== pathSegs[i]) {
              pathMatches = false;
              break;
            }
          }
          if (pathMatches && route.method !== 'ALL') {
            allowedMethods.add(route.method);
            if (route.method === 'GET') allowedMethods.add('HEAD');
          }
        }
        if (allowedMethods.size > 0) {
          const allowList = Array.from(allowedMethods).sort().join(', ');
          res.setHeader('Allow', allowList);
          res.status(405).json({
            success: false,
            code: 'METHOD_NOT_ALLOWED',
            error: `Method ${req.method} is not allowed on ${pathname}. Allowed: ${allowList}.`,
          });
          return res.toResponse();
        }
        res.status(404).json({
          success: false,
          code: 'NOT_FOUND',
          error: 'API endpoint not found.',
        });
      }
      return res.toResponse();
    } catch (err) {
      if (this.errorHandler) {
        await this.errorHandler(err, req, res);
        return res.toResponse();
      }
      const errMessage = err instanceof Error ? err.message : 'Unexpected server error.';
      console.error('[Buddy Elder AI Router Error]', {
        method: req.method,
        path: req.path,
        message: errMessage,
      });
      res.status(500).json({
        success: false,
        code: 'SERVER_ERROR',
        error: isProductionRuntime() ? 'Unexpected server error.' : errMessage,
      });
      return res.toResponse();
    }
  }
}
