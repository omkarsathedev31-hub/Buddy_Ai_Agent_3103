export interface PagesApiProxyEnv {
  API?: {
    fetch(request: Request): Promise<Response>;
  };
  BACKEND_API_URL?: string;
  API_BASE_URL?: string;
  WORKER_API_URL?: string;
}

export interface PagesFunctionContext {
  request: Request;
  env: PagesApiProxyEnv;
}

function isPagesHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === 'pages.dev' || lower.endsWith('.pages.dev');
}

function resolveUpstreamOrigin(env: PagesApiProxyEnv, currentOrigin: string): string | null {
  const candidates = [env.BACKEND_API_URL, env.API_BASE_URL, env.WORKER_API_URL];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().replace(/^["']+|["']+$/g, '').replace(/\/+$/, '').replace(/(?:\/api)+$/i, '');
    if (!cleaned || /[<>]/.test(cleaned) || /\byour-subdomain\b/i.test(cleaned)) continue;
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      if (isPagesHost(parsed.hostname) || parsed.origin.toLowerCase() === currentOrigin.toLowerCase()) continue;
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Cloudflare Pages Function fallback for /api/* requests.
 * Prevents Cloudflare Pages static hosting from returning HTTP 405 Method Not Allowed
 * when a POST/PUT/DELETE /api/* request lands on the Pages origin:
 * - If a Service Binding ("API") or BACKEND_API_URL env var is configured on Pages, forwards directly to the Worker.
 * - Otherwise returns an explicit JSON 503 diagnostic explaining how to configure VITE_API_BASE_URL or BACKEND_API_URL.
 */
export async function onRequest(context: PagesFunctionContext): Promise<Response> {
  const { request, env } = context;

  if (env.API && typeof env.API.fetch === 'function') {
    return env.API.fetch(request);
  }

  const incomingUrl = new URL(request.url);
  const upstreamBase = resolveUpstreamOrigin(env, incomingUrl.origin);
  if (upstreamBase) {
    const targetUrl = `${upstreamBase}${incomingUrl.pathname}${incomingUrl.search}`;
    const headers = new Headers(request.headers);
    headers.set('X-Forwarded-Host', incomingUrl.host);
    headers.set('X-Forwarded-Proto', incomingUrl.protocol.replace(/:$/, ''));
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const proxiedRequest = new Request(targetUrl, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });
    return fetch(proxiedRequest);
  }

  return new Response(
    JSON.stringify({
      success: false,
      code: 'WORKER_URL_NOT_CONFIGURED',
      error:
        'API request reached the Cloudflare Pages frontend without a configured Worker backend URL. Set VITE_API_BASE_URL at build time (or BACKEND_API_URL / Service Binding "API" on the Pages project) to your Cloudflare Worker URL.',
    }),
    {
      status: 503,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    }
  );
}
