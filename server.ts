import './server/env-file.ts';
import './server/sqlite-db.ts';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAiStatus, warmUpGeminiModelDiscovery } from './server/ai.ts';
import { createApiRouter, getMessagingConfigStatus } from './server/app.ts';
import { closeActiveDatabases, getDatabaseStatus, getDb } from './server/db.ts';
import {
  getGeminiKeyInfo,
  isJwtSecretConfiguredInEnv,
  validateGeminiStartupConfig,
} from './server/env.ts';
import { createApp, createNodeRequestListener } from './server/node-app.ts';
import { ensurePostgresSchema } from './server/pg-schema.ts';
import { getDbPath } from './server/sqlite-db.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function isApiPath(reqUrl: string | undefined): boolean {
  const pathname = (reqUrl || '/').split('?')[0];
  return pathname === '/api' || pathname.startsWith('/api/');
}

function serveStaticDist(distDir: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const rawPathname = (req.url || '/').split('?')[0];
  let decodedPath = '/';
  try {
    decodedPath = decodeURIComponent(rawPathname);
  } catch {
    res.statusCode = 400;
    res.end('Bad Request');
    return;
  }

  const normalizedRel = path.posix.normalize(decodedPath).replace(/^\/+/, '');
  const candidate = path.resolve(distDir, normalizedRel);
  const insideDist = candidate === distDir || candidate.startsWith(distDir + path.sep);

  if (insideDist && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    const ext = path.extname(candidate).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
    fs.createReadStream(candidate).pipe(res);
    return;
  }

  const indexFile = path.join(distDir, 'index.html');
  if (fs.existsSync(indexFile)) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    fs.createReadStream(indexFile).pipe(res);
    return;
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end('Build output not found. Run npm run build first.');
}

async function startServer() {
  const PORT = Number(process.env.PORT) || 3000;
  const isProd = process.env.NODE_ENV === 'production';

  let dbReady = true;
  try {
    const activeDb = getDb();
    if (activeDb.engine === 'postgres') {
      await ensurePostgresSchema(activeDb);
    }
  } catch (err) {
    dbReady = false;
    console.error(
      '[Buddy Elder AI Startup DB Init Error]',
      err instanceof Error ? err.message : String(err)
    );
  }

  const apiRouter = createApiRouter();
  const apiListener = createNodeRequestListener(apiRouter);
  const vite = !isProd
    ? await (await import('vite')).createServer({
        server: { middlewareMode: true },
        appType: 'spa',
      })
    : null;
  const distDir = path.resolve(__dirname, 'dist');

  const httpServer = http.createServer((req, res) => {
    if (isApiPath(req.url)) {
      apiListener(req, res);
      return;
    }

    if (vite) {
      vite.middlewares(req, res);
      return;
    }

    serveStaticDist(distDir, req, res);
  });

  httpServer.listen(PORT, '0.0.0.0', async () => {
    const dbStatus = getDatabaseStatus();
    const aiStatus = getAiStatus();
    const messagingStatus = await getMessagingConfigStatus().catch(() => ({ configured: false }));
    let resolvedDbLocation = dbStatus.engine === 'postgres' ? 'DATABASE_URL (PostgreSQL)' : 'unconfigured';
    if (dbStatus.engine === 'sqlite') {
      try {
        resolvedDbLocation = getDbPath();
      } catch (err) {
        console.error(
          '[Buddy Elder AI Startup DB Config Error]',
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    console.log(
      `Buddy Elder AI server running on http://0.0.0.0:${PORT} (${isProd ? 'production' : 'development'})`,
      {
        dbEngine: dbStatus.engine,
        dbMode: dbStatus.mode,
        dbReady,
        aiConfigured: aiStatus.configured,
        messagingConfigured: messagingStatus.configured,
        dbDurable: dbStatus.durable,
        dbLocation: resolvedDbLocation,
        aiKeySource: getGeminiKeyInfo().source,
      }
    );

    const keyInfo = getGeminiKeyInfo();
    const aiStartup = validateGeminiStartupConfig();
    const jwtSecretConfigured = isJwtSecretConfiguredInEnv();
    console.log('AI Provider: Gemini');
    console.log(`AI Configuration: ${keyInfo.configured ? `Configured (${keyInfo.varName})` : 'NOT CONFIGURED'}`);
    if (!aiStartup.configured || !aiStartup.valid) {
      console.warn(`[Buddy AI Startup Validation] ${aiStartup.message}`);
    } else {
      console.log(`[Buddy AI Startup Validation] ${aiStartup.message}`);
    }
    if (jwtSecretConfigured) {
      console.log('[Buddy Auth Startup] JWT signing secret loaded from environment (HS256).');
    } else if (isProd) {
      console.warn(
        '[Buddy Auth Startup] WARNING: JWT_SECRET environment variable is missing or shorter than 16 chars; ' +
          'using a per-process ephemeral secret, which will invalidate active JWTs across server restarts.'
      );
    } else {
      console.log('[Buddy Auth Startup] JWT signing using per-process ephemeral secret (development mode).');
    }
    if (aiStartup.configured && aiStartup.valid) {
      void warmUpGeminiModelDiscovery().then((models) => {
        if (models.length > 0) {
          console.log(
            `[Buddy AI Startup Discovery] Verified ${models.length} chat model(s); top: ${models.slice(0, 4).join(', ')}`
          );
        }
      });
    }
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Buddy Elder AI] Received ${signal}. Closing server and checkpointing database...`);
    const forceTimer = setTimeout(() => {
      void closeActiveDatabases().finally(() => process.exit(1));
    }, 5000);
    forceTimer.unref();

    httpServer.close(() => {
      clearTimeout(forceTimer);
      void closeActiveDatabases().finally(() => process.exit(0));
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Stop the conflicting process or set PORT to another free port.`);
    } else if (err.code === 'EACCES') {
      console.error(`Permission denied binding to port ${PORT}. Try PORT=3000 or check OS firewall permissions.`);
    } else {
      console.error('Buddy Elder AI server error:', err.message);
    }
    void closeActiveDatabases().finally(() => process.exit(1));
  });
}

export { createApp };

startServer().catch((err) => {
  console.error('Failed to start server:', err instanceof Error ? err.message : err);
  void closeActiveDatabases().finally(() => process.exit(1));
});
