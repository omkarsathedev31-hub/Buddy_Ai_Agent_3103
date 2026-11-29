import './env-file.ts';
import './sqlite-db.ts';
import http from 'node:http';
import { createApiRouter, getMessagingConfigStatus } from './app.ts';
import { getAiStatus } from './ai.ts';
import { getDatabaseStatus, getDb } from './db.ts';
import type { WebRouter } from './router.ts';

async function readIncomingBody(req: http.IncomingMessage): Promise<Uint8Array | undefined> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function buildWebHeaders(nodeHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

export async function nodeRequestToWebRequest(req: http.IncomingMessage): Promise<Request> {
  const rawProto = req.headers['x-forwarded-proto'];
  const protoHeader = Array.isArray(rawProto) ? rawProto[0] : rawProto;
  const protocol = protoHeader?.split(',')[0]?.trim().toLowerCase() === 'https' ? 'https' : 'http';
  const rawHost = req.headers['x-forwarded-host'] ?? req.headers.host;
  const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.split(',')[0]?.trim() || '127.0.0.1:3000';
  const reqPath = req.url || '/';
  const url = new URL(reqPath, `${protocol}://${host}`);
  const headers = buildWebHeaders(req.headers);
  const body = await readIncomingBody(req);

  return new Request(url.toString(), {
    method: req.method || 'GET',
    headers,
    body: body ? Buffer.from(body) : undefined,
  });
}

export async function writeWebResponseToNode(
  webRes: Response,
  nodeRes: http.ServerResponse
): Promise<void> {
  const headersWithGetSetCookie = webRes.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies =
    typeof headersWithGetSetCookie.getSetCookie === 'function'
      ? headersWithGetSetCookie.getSetCookie()
      : [];

  for (const [key, value] of webRes.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    nodeRes.setHeader(key, value);
  }
  if (setCookies.length > 0) {
    nodeRes.setHeader('Set-Cookie', setCookies);
  } else {
    const singleCookie = webRes.headers.get('set-cookie');
    if (singleCookie) {
      nodeRes.setHeader('Set-Cookie', singleCookie);
    }
  }

  nodeRes.statusCode = webRes.status;
  if (!webRes.body) {
    nodeRes.end();
    return;
  }
  const buf = Buffer.from(await webRes.arrayBuffer());
  nodeRes.end(buf);
}

export function createNodeRequestListener(router: WebRouter = createApiRouter()) {
  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    void (async () => {
      try {
        const webReq = await nodeRequestToWebRequest(req);
        const remoteAddress = req.socket?.remoteAddress || '';
        const webRes = await router.handle(webReq, remoteAddress);
        await writeWebResponseToNode(webRes, res);
      } catch (err) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({
              success: false,
              code: 'SERVER_ERROR',
              error: err instanceof Error ? err.message : 'Unexpected server error.',
            })
          );
        }
      }
    })();
  };
}

export interface NodeBuddyServer extends http.Server {
  locals: {
    buddyMeta: {
      dbMode: string;
      dbReady: boolean;
      aiConfigured: boolean;
      messagingConfigured: boolean;
    };
  };
}

export function createApp(): NodeBuddyServer {
  let dbReady = true;
  try {
    getDb();
  } catch (err) {
    dbReady = false;
    console.error(
      '[Buddy Elder AI DB Init Error]',
      err instanceof Error ? err.message : String(err)
    );
  }

  const router = createApiRouter();
  const dbStatus = getDatabaseStatus();
  const aiStatus = getAiStatus();
  const buddyMeta = {
    dbMode: dbStatus.mode,
    dbReady,
    aiConfigured: aiStatus.configured,
    messagingConfigured: false,
  };
  void getMessagingConfigStatus()
    .then((msg) => {
      buddyMeta.messagingConfigured = msg.configured;
    })
    .catch(() => {
      /* ignore startup snapshot failure */
    });

  const srv = http.createServer(createNodeRequestListener(router)) as NodeBuddyServer;
  srv.locals = { buddyMeta };
  return srv;
}
