import './server/env-file.ts';
import './server/sqlite-db.ts';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAiStatus, warmUpGeminiModelDiscovery } from './server/ai.ts';
import { createApiRouter, getConfiguredCorsOrigins, getMessagingConfigStatus } from './server/app.ts';
import { closeActiveDatabases, getDatabaseStatus, getDb } from './server/db.ts';
import {
  getGeminiKeyInfo,
  isJwtSecretConfiguredInEnv,
  isProductionRuntime,
  isRailwayRuntime,
  validateGeminiStartupConfig,
} from './server/env.ts';
import { createApp, createNodeRequestListener } from './server/node-app.ts';
import { describePostgresConnection, getDatabaseUrl, testPostgresConnection } from './server/pg-db.ts';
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

function isApiOrHealthPath(reqUrl: string | undefined): boolean {
  const pathname = (reqUrl || '/').split('?')[0];
  return pathname === '/health' || pathname === '/api' || pathname.startsWith('/api/');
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

  if (decodedPath === '/' || decodedPath === '') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'buddy-elder-ai-api',
        health: '/health',
        apiHealth: '/api/health',
      })
    );
    return;
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end('Build output not found. Run npm run build first.');
}

async function startServer() {
  const PORT = Number(process.env.PORT) || 3000;
  const isProd = isProductionRuntime();
  const isRailway = isRailwayRuntime();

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
    if (isApiOrHealthPath(req.url)) {
      apiListener(req, res);
      return;
    }

    if (vite) {
      vite.middlewares(req, res);
      return;
    }

    serveStaticDist(distDir, req, res);
  });

  // Bind 0.0.0.0:PORT immediately so Railway/container healthchecks (GET /health)
  // respond with 200 { status: "ok" } without waiting on remote DB cold starts.
  httpServer.listen(PORT, '0.0.0.0', () => {
    const dbStatus = getDatabaseStatus();
    const aiStatus = getAiStatus();
    const corsConfig = getConfiguredCorsOrigins();
    const keyInfo = getGeminiKeyInfo();
    const aiStartup = validateGeminiStartupConfig();
    const jwtSecretConfigured = isJwtSecretConfiguredInEnv();
    const pgUrl = getDatabaseUrl();

    const missingEnvVars: string[] = [];
    if (isProd && !pgUrl) missingEnvVars.push('DATABASE_URL');
    if (isProd && !jwtSecretConfigured) missingEnvVars.push('JWT_SECRET');
    if (isProd && !corsConfig.hasAllowedOriginsEnv) missingEnvVars.push('ALLOWED_ORIGINS');
    if (!keyInfo.configured) missingEnvVars.push('GEMINI_API_KEY');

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
      `Buddy Elder AI server running on http://0.0.0.0:${PORT} (${isRailway ? 'railway-production' : isProd ? 'production' : 'development'})`,
      {
        dbEngine: dbStatus.engine,
        dbMode: dbStatus.mode,
        dbDurable: dbStatus.durable,
        dbLocation: resolvedDbLocation,
        aiConfigured: aiStatus.configured,
        aiKeySource: keyInfo.source,
        corsAllowedOriginsCount: corsConfig.origins.length,
        healthEndpoints: ['/health', '/api/health', '/api/health/db'],
      }
    );

    if (missingEnvVars.length > 0) {
      console.warn(
        `[Buddy Startup Env Check] Missing environment variable(s): ${missingEnvVars.join(', ')}.`
      );
    } else {
      console.log('[Buddy Startup Env Check] All required environment variables are set.');
    }

    console.log(
      `[Buddy CORS Startup] Allowed origins (${corsConfig.origins.length}): ${corsConfig.origins.join(', ')}` +
        (corsConfig.wildcardPatterns.length > 0
          ? ` | scoped patterns: ${corsConfig.wildcardPatterns.join(', ')}`
          : '')
    );
    if (isProd && !corsConfig.hasAllowedOriginsEnv) {
      console.warn(
        '[Buddy CORS Startup] ALLOWED_ORIGINS is not explicitly set; using built-in production origin(s). ' +
          'Set ALLOWED_ORIGINS=https://buddy-ai-agent-3103.vercel.app (comma-separated for multiple) in Railway Variables.'
      );
    }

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
      console.error(
        '[Buddy Auth Startup] ERROR: JWT_SECRET environment variable is missing or shorter than 16 chars. ' +
          'Authentication routes will fail closed (HTTP 503 JWT_SECRET_MISSING) until JWT_SECRET is configured.'
      );
    } else {
      console.log('[Buddy Auth Startup] JWT signing using per-process ephemeral secret (development mode).');
    }

    // Non-blocking startup database verification & schema check (never crashes the server)
    void (async () => {
      if (pgUrl) {
        const summary = describePostgresConnection(pgUrl);
        if (summary.poolingHint) {
          console.warn(`[Buddy DB Startup] ${summary.poolingHint}`);
        }
        const probe = await testPostgresConnection();
        if (probe.connected) {
          console.log(
            `Database connected (${summary.provider}, host=${summary.host}:${summary.port}, pooled=${summary.pooled}, ssl=${summary.sslEnabled}, rejectUnauthorized=${summary.rejectUnauthorized}, ${probe.latencyMs}ms)`
          );
          try {
            await ensurePostgresSchema(getDb());
          } catch (schemaErr) {
            console.error(
              '[Buddy DB Startup] Schema verification failed:',
              schemaErr instanceof Error ? schemaErr.message : String(schemaErr)
            );
          }
        } else {
          console.error(
            `[Buddy DB Startup] Database connection failed (${summary.provider}, ${summary.host}:${summary.port}): ${probe.error || 'Unknown error'}`
          );
        }
      } else if (isProd) {
        console.error(
          '[Buddy DB Startup] Database connection skipped: DATABASE_URL is not configured in production.'
        );
      } else {
        try {
          getDb();
          console.log(`Database connected (sqlite, local=${resolvedDbLocation})`);
        } catch (dbErr) {
          console.error(
            '[Buddy DB Startup] Local SQLite initialization failed:',
            dbErr instanceof Error ? dbErr.message : String(dbErr)
          );
        }
      }

      const messagingStatus = await getMessagingConfigStatus().catch(() => ({ configured: false }));
      if (messagingStatus.configured) {
        console.log('[Buddy Messaging Startup] Phone messaging number configured.');
      }
    })();

    if (aiStartup.configured && aiStartup.valid) {
      void warmUpGeminiModelDiscovery()
        .then((models) => {
          if (models.length > 0) {
            console.log(
              `[Buddy AI Startup Discovery] Verified ${models.length} chat model(s); top: ${models.slice(0, 4).join(', ')}`
            );
          }
        })
        .catch(() => {
          /* ignore background warmup failure */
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
  process.on('unhandledRejection', (reason) => {
    const safeMsg = reason instanceof Error ? `${reason.name}: ${reason.message}` : 'Unhandled promise rejection';
    console.error('[Buddy Elder AI Unhandled Rejection]', safeMsg);
  });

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
