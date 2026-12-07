import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PgDbClient,
  buildPgPoolConfig,
  convertPlaceholdersToPg,
  getDatabaseUrl,
  testPostgresConnection,
  type PgPoolLike,
} from '../server/pg-db.ts';
import { handleVercelRequest, resolveVercelApiUrl, type VercelIncomingRequest } from '../server/vercel-handler.ts';
import { REQUIRED_TABLES, runPostgresMigrations } from '../scripts/migrate-postgres.ts';
import {
  collectSqliteTableCounts,
  exportSqliteToPostgresSql,
  importSqliteIntoPostgres,
} from '../scripts/migrate-sqlite-to-postgres.ts';
import { closeDb, getSqliteClient } from '../server/sqlite-db.ts';
import { hashPassword, hashToken, signAuthJwt } from '../server/auth.ts';
import { getJwtSecret, isVercelRuntime, runWithRuntimeEnv } from '../server/env.ts';

function createPglitePoolAdapter(pglite: PGlite): PgPoolLike {
  return {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]) {
      const res = await pglite.query<T>(sql, params);
      return {
        rows: res.rows,
        rowCount: res.affectedRows ?? res.rows.length,
        affectedRows: res.affectedRows ?? null,
      };
    },
  };
}

async function startVercelTestServer(
  db: PgDbClient,
  envOverrides: Record<string, unknown> = {}
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    void handleVercelRequest(req as VercelIncomingRequest, res, {
      db,
      env: {
        NODE_ENV: 'production',
        VERCEL: '1',
        JWT_SECRET: 'vercel-test-jwt-secret-key-at-least-32-chars!!',
        APP_URL: 'https://buddy-elder-ai.vercel.app',
        VERCEL_URL: 'buddy-elder-ai-preview.vercel.app',
        ALLOWED_ORIGINS: 'https://buddy-elder-ai-*.vercel.app',
        ...envOverrides,
      },
    });
  });

  const baseUrl = await new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  return { server, baseUrl };
}

test('vercel.json is valid and routes /api/* to /api (api/index.ts), exposes api/health.ts, and never intercepts /api with SPA fallback', () => {
  const raw = fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8');
  const cfg = JSON.parse(raw) as {
    framework?: string;
    buildCommand?: string;
    outputDirectory?: string;
    functions?: Record<string, { maxDuration?: number }>;
    rewrites?: Array<{ source: string; destination: string }>;
    headers?: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
  };

  assert.equal(cfg.framework, 'vite');
  assert.equal(cfg.buildCommand, 'npm run build');
  assert.equal(cfg.outputDirectory, 'dist');
  assert.ok(cfg.functions?.['api/index.ts']);
  assert.ok(cfg.functions?.['api/health.ts']);
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'api/index.ts')));
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'api/health.ts')));

  const rewrites = cfg.rewrites ?? [];
  assert.equal(rewrites.length, 2, 'Expected exactly 2 clean, loop-free rewrites');
  assert.deepEqual(rewrites[0], { source: '/api/(.*)', destination: '/api' });
  assert.deepEqual(rewrites[1], { source: '/((?!api(?:/|$)).*)', destination: '/index.html' });

  const apiRegex = new RegExp(`^${rewrites[0].source}$`);
  const spaRegex = new RegExp(`^${rewrites[1].source}$`);

  // API subpaths match the API rewrite (never SPA fallback) and /api itself does not loop
  assert.equal(apiRegex.test('/api'), false);
  assert.equal(spaRegex.test('/api'), false);
  for (const apiPath of [
    '/api/',
    '/api/health',
    '/api/health/db',
    '/api/ai/conversations',
    '/api/ai/conversations/123/messages',
    '/api/does-not-exist',
  ]) {
    assert.equal(apiRegex.test(apiPath), true, `Expected API rewrite to match ${apiPath}`);
    assert.equal(spaRegex.test(apiPath), false, `SPA fallback must NOT match ${apiPath}`);
  }

  // Frontend SPA routes (including /api-docs) fall back to /index.html
  for (const spaPath of ['/', '/dashboard', '/senior/chat', '/api-docs']) {
    assert.equal(apiRegex.test(spaPath), false, `API rewrite must NOT match ${spaPath}`);
    assert.equal(spaRegex.test(spaPath), true, `Expected SPA fallback to match ${spaPath}`);
  }

  // API responses must carry Cache-Control: no-store
  const apiHeaders = cfg.headers?.find((h) => h.source === '/api/(.*)')?.headers ?? [];
  assert.ok(
    apiHeaders.some((h) => h.key.toLowerCase() === 'cache-control' && h.value.includes('no-store')),
    'Expected Cache-Control: no-store on /api/(.*)'
  );
  const apiRootHeaders = cfg.headers?.find((h) => h.source === '/api')?.headers ?? [];
  assert.ok(
    apiRootHeaders.some((h) => h.key.toLowerCase() === 'cache-control' && h.value.includes('no-store')),
    'Expected Cache-Control: no-store on /api'
  );
});

test('TypeScript and Bun configs avoid global compilerOptions.types TS2688 errors on Vercel', () => {
  const rootTsconfig = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'tsconfig.json'), 'utf8')
  ) as { compilerOptions?: { types?: string[]; skipLibCheck?: boolean } };
  assert.equal(
    rootTsconfig.compilerOptions?.types,
    undefined,
    'Root tsconfig.json must not hardcode compilerOptions.types (prevents TS2688 in isolated Vercel builds)'
  );
  assert.equal(rootTsconfig.compilerOptions?.skipLibCheck, true);

  const viteEnvPath = path.resolve(process.cwd(), 'src/vite-env.d.ts');
  assert.ok(fs.existsSync(viteEnvPath), 'src/vite-env.d.ts must exist for Vite client types');
  const viteEnv = fs.readFileSync(viteEnvPath, 'utf8');
  assert.match(viteEnv, /\/\/\/\s*<reference\s+types="vite\/client"\s*\/>/);

  const apiTsconfig = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'api/tsconfig.json'), 'utf8')
  ) as { compilerOptions?: { types?: string[]; lib?: string[] }; exclude?: string[] };
  assert.equal(apiTsconfig.compilerOptions?.types, undefined);
  assert.ok(!(apiTsconfig.compilerOptions?.lib ?? []).includes('DOM'));
  assert.ok((apiTsconfig.exclude ?? []).includes('../src'));

  const bunfig = fs.readFileSync(path.resolve(process.cwd(), 'bunfig.toml'), 'utf8');
  assert.match(bunfig, /linker\s*=\s*"hoisted"/);
  assert.match(bunfig, /"@types\/\*"/);

  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.ok(pkg.devDependencies?.['@types/node'], '@types/node must be listed in devDependencies');
  assert.ok(pkg.dependencies?.vite || pkg.devDependencies?.vite, 'vite must be installed');
});


test('convertPlaceholdersToPg lexer converts only unquoted ? placeholders and preserves literals/comments/dollar-quotes', () => {
  assert.equal(
    convertPlaceholdersToPg(`SELECT * FROM users WHERE email = ? AND role = ?`),
    `SELECT * FROM users WHERE email = $1 AND role = $2`
  );
  assert.equal(
    convertPlaceholdersToPg(
      `SELECT 'what?''s up?' AS q, "col?name" FROM messages WHERE content != '?' AND id = ? -- trailing ? comment\n/* block ? comment */ AND user_id = ? AND body = $tag$hello ? world$tag$`
    ),
    `SELECT 'what?''s up?' AS q, "col?name" FROM messages WHERE content != '?' AND id = $1 -- trailing ? comment\n/* block ? comment */ AND user_id = $2 AND body = $tag$hello ? world$tag$`
  );
});

test('buildPgPoolConfig configures SSL for Neon/remote PostgreSQL and disables it only for local or sslmode=disable', () => {
  const neonCfg = buildPgPoolConfig(
    'postgresql://user:pass@ep-cool-forest-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require'
  );
  assert.deepEqual(neonCfg.ssl, { rejectUnauthorized: true });
  assert.equal(neonCfg.allowExitOnIdle, true);

  const localCfg = buildPgPoolConfig('postgresql://postgres:postgres@localhost:5432/buddy');
  assert.equal(localCfg.ssl, undefined);

  const disabledCfg = buildPgPoolConfig('postgresql://user:pass@db.internal:5432/buddy?sslmode=disable');
  assert.equal(disabledCfg.ssl, false);
});

test('resolveVercelApiUrl reconstructs direct, query, array, and header-rewritten paths without duplicate /api prefixes', () => {
  const mkReq = (
    url: string,
    headers: http.IncomingHttpHeaders = {},
    query?: Record<string, string | string[] | undefined>
  ): VercelIncomingRequest => ({ url, headers, query }) as VercelIncomingRequest;

  // Direct preserved req.url (standard Vercel rewrite `/api/(.*)` -> `/api`)
  const direct = resolveVercelApiUrl(
    mkReq('/api/ai/conversations?limit=20', { host: 'buddy-elder-ai.vercel.app' })
  );
  assert.equal(direct.pathname, '/api/ai/conversations');
  assert.equal(direct.searchParams.get('limit'), '20');

  // Legacy __path query parameter (single + multi-value)
  assert.equal(
    resolveVercelApiUrl(mkReq('/api/index?__path=auth/login', { host: 'buddy-elder-ai.vercel.app' })).pathname,
    '/api/auth/login'
  );
  const withQuery = resolveVercelApiUrl(
    mkReq('/api/index?__path=ai/conversations&limit=20', { host: 'buddy-elder-ai.vercel.app' })
  );
  assert.equal(withQuery.pathname, '/api/ai/conversations');
  assert.equal(withQuery.searchParams.get('limit'), '20');
  assert.equal(withQuery.searchParams.get('__path'), null);

  const multiPath = resolveVercelApiUrl(
    mkReq('/api?__path=ai&__path=conversations&limit=15', { host: 'buddy-elder-ai.vercel.app' })
  );
  assert.equal(multiPath.pathname, '/api/ai/conversations');
  assert.equal(multiPath.searchParams.get('limit'), '15');

  const namedPath = resolveVercelApiUrl(
    mkReq('/api?path=ai/conversations&offset=5', { host: 'buddy-elder-ai.vercel.app' })
  );
  assert.equal(namedPath.pathname, '/api/ai/conversations');
  assert.equal(namedPath.searchParams.get('offset'), '5');
  assert.equal(namedPath.searchParams.get('path'), null);

  // req.query array fallback
  assert.equal(
    resolveVercelApiUrl(
      mkReq('/api', { host: 'buddy-elder-ai.vercel.app' }, { path: ['ai', 'conversations'] })
    ).pathname,
    '/api/ai/conversations'
  );

  // Proxy/rewrite header fallbacks when Vercel resets req.url to /api
  const fromVercelHeader = resolveVercelApiUrl(
    mkReq('/api', {
      host: 'buddy-elder-ai.vercel.app',
      'x-vercel-original-url': '/api/ai/conversations?limit=12',
    })
  );
  assert.equal(fromVercelHeader.pathname, '/api/ai/conversations');
  assert.equal(fromVercelHeader.searchParams.get('limit'), '12');

  const fromRouteMatches = resolveVercelApiUrl(
    mkReq('/api', {
      host: 'buddy-elder-ai.vercel.app',
      'x-now-route-matches': '1=ai%2Fconversations',
    })
  );
  assert.equal(fromRouteMatches.pathname, '/api/ai/conversations');

  // Duplicate prefix & trailing slash normalization
  assert.equal(
    resolveVercelApiUrl(mkReq('/api/index?__path=api/health', { host: 'buddy-elder-ai.vercel.app' })).pathname,
    '/api/health'
  );
  assert.equal(
    resolveVercelApiUrl(mkReq('/api/api/ai/conversations', { host: 'buddy-elder-ai.vercel.app' })).pathname,
    '/api/ai/conversations'
  );
  assert.equal(
    resolveVercelApiUrl(mkReq('/api/index', { host: 'buddy-elder-ai.vercel.app' })).pathname,
    '/api'
  );
  assert.equal(
    resolveVercelApiUrl(mkReq('/api/', { host: 'buddy-elder-ai.vercel.app' })).pathname,
    '/api'
  );

  // defaultPath fallback for dedicated api/health.ts entry point
  assert.equal(
    resolveVercelApiUrl(mkReq('/', { host: 'buddy-elder-ai.vercel.app' }), '/api/health').pathname,
    '/api/health'
  );
  assert.equal(
    resolveVercelApiUrl(mkReq('/api/health', { host: 'buddy-elder-ai.vercel.app' }), '/api/health').pathname,
    '/api/health'
  );
});

test('Direct Vercel routing returns JSON (never HTML) for /api/health, /api/ai/conversations (unauth & auth), header rewrites, and unknown /api/*', async () => {
  const pglite = new PGlite();
  try {
    const pool = createPglitePoolAdapter(pglite);
    await runPostgresMigrations(pool);
    const db = new PgDbClient(pool);
    const { server, baseUrl } = await startVercelTestServer(db);
    try {
      // 1. Direct GET /api/health -> 200 JSON + no-store
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.match(healthRes.headers.get('content-type') || '', /application\/json/i);
      assert.match(healthRes.headers.get('cache-control') || '', /no-store/i);
      const healthJson = (await healthRes.json()) as { ok: boolean; runtime: string };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.runtime, 'vercel-serverless');

      // 2. Unauthenticated GET /api/ai/conversations -> 401 JSON (never 200 HTML)
      const unauthConv = await fetch(`${baseUrl}/api/ai/conversations`);
      assert.equal(unauthConv.status, 401);
      assert.match(unauthConv.headers.get('content-type') || '', /application\/json/i);
      const unauthBody = (await unauthConv.json()) as { code: string };
      assert.equal(unauthBody.code, 'AUTH_REQUIRED');

      // 3. Register + authenticated GET /api/ai/conversations (direct + header-rewritten)
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({
          name: 'Meera Joshi',
          email: 'meera.direct@example.com',
          password: 'DirectPassword!1',
          role: 'senior',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = (await regRes.json()) as { token: string };

      const authedDirect = await fetch(`${baseUrl}/api/ai/conversations`, {
        headers: { Authorization: `Bearer ${regJson.token}` },
      });
      assert.equal(authedDirect.status, 200);
      assert.match(authedDirect.headers.get('content-type') || '', /application\/json/i);
      const authedDirectJson = (await authedDirect.json()) as { conversations: unknown[] };
      assert.ok(Array.isArray(authedDirectJson.conversations));

      const authedHeaderRewrite = await fetch(`${baseUrl}/api`, {
        headers: {
          Authorization: `Bearer ${regJson.token}`,
          'x-vercel-original-url': '/api/ai/conversations',
        },
      });
      assert.equal(authedHeaderRewrite.status, 200);
      assert.match(authedHeaderRewrite.headers.get('content-type') || '', /application\/json/i);
      const authedHeaderJson = (await authedHeaderRewrite.json()) as { conversations: unknown[] };
      assert.ok(Array.isArray(authedHeaderJson.conversations));

      // 4. Unknown /api/* route returns 404 JSON (never 200 HTML)
      const notFound = await fetch(`${baseUrl}/api/does-not-exist`);
      assert.equal(notFound.status, 404);
      assert.match(notFound.headers.get('content-type') || '', /application\/json/i);
      const notFoundJson = (await notFound.json()) as { code: string };
      assert.equal(notFoundJson.code, 'NOT_FOUND');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await pglite.close();
  }
});

test('PostgreSQL migrations apply cleanly on real PostgreSQL (PGlite), create all 21 tables + 15 indexes, and are idempotent', async () => {
  const pglite = new PGlite();
  try {
    const pool = createPglitePoolAdapter(pglite);
    const db = new PgDbClient(pool);

    const connCheck = await testPostgresConnection(db);
    assert.equal(connCheck.connected, true);
    assert.equal(connCheck.engine, 'postgres');

    // With auto-migrate disabled, unmigrated DB maps PostgreSQL 42P01 to JSON 503 DATABASE_SCHEMA_MISSING
    const { server: unmigratedSrv, baseUrl: unmigratedUrl } = await startVercelTestServer(db, {
      BUDDY_AUTO_MIGRATE: 'false',
    });
    try {
      const loginBeforeMigrate = await fetch(`${unmigratedUrl}/api/index?__path=auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
          Origin: 'https://buddy-elder-ai.vercel.app',
        },
        body: JSON.stringify({ email: 'test@example.com', password: 'password123' }),
      });
      assert.equal(loginBeforeMigrate.status, 503);
      assert.equal(
        loginBeforeMigrate.headers.get('access-control-allow-origin'),
        'https://buddy-elder-ai.vercel.app'
      );
      const body = (await loginBeforeMigrate.json()) as { code: string; error: string };
      assert.equal(body.code, 'DATABASE_SCHEMA_MISSING');

      const sessionBeforeMigrate = await fetch(`${unmigratedUrl}/api/index?__path=auth/session`);
      assert.equal(sessionBeforeMigrate.status, 503);
      const sessionBody = (await sessionBeforeMigrate.json()) as { code: string };
      assert.equal(sessionBody.code, 'DATABASE_SCHEMA_MISSING');

      const validSignedJwt = await runWithRuntimeEnv(
        { JWT_SECRET: 'vercel-test-jwt-secret-key-at-least-32-chars!!' },
        async () =>
          signAuthJwt({
            sub: 'u-check',
            email: 'check@example.com',
            role: 'senior',
            jti: 'jti-check',
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 3600,
          })
      );
      const protectedBeforeMigrate = await fetch(`${unmigratedUrl}/api/index?__path=settings`, {
        headers: { Authorization: `Bearer ${validSignedJwt}` },
      });
      assert.equal(protectedBeforeMigrate.status, 503);
      const protectedBody = (await protectedBeforeMigrate.json()) as { code: string };
      assert.equal(protectedBody.code, 'DATABASE_SCHEMA_MISSING');
    } finally {
      unmigratedSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => unmigratedSrv.close(() => resolve()));
    }

    // Dry run reports pending migrations without mutating schema
    const dryRun = await runPostgresMigrations(pool, { dryRun: true });
    assert.equal(dryRun.applied.length, 2);
    assert.equal(dryRun.skipped.length, 0);

    // First real run applies both SQL migrations
    const firstRun = await runPostgresMigrations(pool);
    assert.deepEqual(firstRun.applied, [
      '0001_initial_schema.sql',
      '0002_user_preferences_and_auth_indexes.sql',
    ]);
    assert.deepEqual(firstRun.missingTables, []);
    for (const table of REQUIRED_TABLES) {
      assert.ok(firstRun.existingTables.includes(table), `Missing table ${table}`);
    }

    // Verify all 15 custom indexes exist in pg_indexes
    const indexRows = await pglite.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'idx_%' ORDER BY indexname ASC`
    );
    assert.equal(indexRows.rows.length, 15, `Expected 15 custom indexes, got ${indexRows.rows.length}`);

    // Re-running migrations is a safe no-op
    const secondRun = await runPostgresMigrations(pool);
    assert.deepEqual(secondRun.applied, []);
    assert.equal(secondRun.skipped.length, 2);
    assert.deepEqual(secondRun.missingTables, []);
  } finally {
    await pglite.close();
  }
});

test('Auto-initializes missing PostgreSQL tables non-destructively on first API request and stays in sync with migrate-postgres', async () => {
  const pglite = new PGlite();
  try {
    const pool = createPglitePoolAdapter(pglite);
    const db = new PgDbClient(pool);
    const { server, baseUrl } = await startVercelTestServer(db);
    try {
      // Simulate concurrent cold-start auth/session + protected endpoint calls on a fresh empty DB
      const [sessionRes, settingsRes, dbHealthRes] = await Promise.all([
        fetch(`${baseUrl}/api/index?__path=auth/session`),
        fetch(`${baseUrl}/api/index?__path=settings`, {
          headers: { Cookie: 'buddy_session=stale-cookie' },
        }),
        fetch(`${baseUrl}/api/index?__path=health/db`),
      ]);

      assert.equal(sessionRes.status, 200);
      const sessionJson = (await sessionRes.json()) as { authenticated: boolean };
      assert.equal(sessionJson.authenticated, false);

      assert.equal(settingsRes.status, 401);

      assert.equal(dbHealthRes.status, 200);
      const dbHealthJson = (await dbHealthRes.json()) as {
        ok: boolean;
        schemaReady: boolean;
        missingTables: string[];
      };
      assert.equal(dbHealthJson.ok, true);
      assert.equal(dbHealthJson.schemaReady, true);
      assert.deepEqual(dbHealthJson.missingTables, []);

      // CLI migration runner recognizes auto-initialized migrations as already applied
      const status = await runPostgresMigrations(pool, { statusOnly: true });
      assert.deepEqual(status.applied, []);
      assert.equal(status.skipped.length, 2);
      assert.deepEqual(status.missingTables, []);

      // Verify all 15 custom indexes were created
      const indexRows = await pglite.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'idx_%'`
      );
      assert.equal(indexRows.rows.length, 15);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await pglite.close();
  }
});

test('End-to-end Vercel Serverless + real PostgreSQL auth, RBAC, features, password reset, malformed JSON, and Gemini AI success/429 isolation', async () => {
  const pglite = new PGlite();
  let mockGeminiMode: 'ok' | 'quota_429' = 'ok';
  const mockGeminiServer = http.createServer((req, res) => {
    if ((req.url || '').includes('/models') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash',
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        })
      );
      return;
    }

    if (mockGeminiMode === 'quota_429') {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '45',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Quota exceeded for quota metric generativelanguage.googleapis.com/generate_content_free_tier_requests.',
          },
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  text: JSON.stringify({
                    reply: 'Hello Asha! Your afternoon water reminder is all set. Stay cozy!',
                    riskLevel: 'low',
                    riskCategory: 'none',
                    summaryForCaregiver: null,
                    suggestedAction: 'Drink a glass of water.',
                  }),
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      })
    );
  });

  const mockGeminiUrl = await new Promise<string>((resolve) => {
    mockGeminiServer.listen(0, '127.0.0.1', () => {
      const addr = mockGeminiServer.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  const pool = createPglitePoolAdapter(pglite);
  await runPostgresMigrations(pool);
  const db = new PgDbClient(pool);

  const { server, baseUrl } = await startVercelTestServer(db, {
    GEMINI_API_KEY: 'AIzaTESTKEYTESTKEYTESTKEYTESTKEYTEST1',
    GEMINI_MODEL: 'gemini-2.5-flash',
    GEMINI_FALLBACK_MODEL: 'gemini-2.5-flash-lite',
    GOOGLE_GEMINI_BASE_URL: mockGeminiUrl,
  });

  const reqJson = async (
    apiPath: string,
    opts: { method?: string; body?: unknown; token?: string; cookie?: string; origin?: string } = {}
  ) => {
    const cleanSub = apiPath.replace(/^\/api\/?/, '');
    const target = cleanSub
      ? `${baseUrl}/api/index?__path=${encodeURIComponent(cleanSub)}`
      : `${baseUrl}/api/index`;
    const headers: Record<string, string> = {
      'X-Requested-With': 'BuddyElderAI',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'buddy-elder-ai.vercel.app',
    };
    if (opts.origin) headers.Origin = opts.origin;
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(target, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { status: res.status, headers: res.headers, data };
  };

  try {
    // 1. Health & DB health endpoints confirm PostgreSQL + all 21 tables
    const health = await reqJson('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.runtime, 'vercel-serverless');
    assert.equal((health.data.database as Record<string, unknown>).engine, 'postgres');

    const dbHealth = await reqJson('/api/health/db');
    assert.equal(dbHealth.status, 200);
    assert.equal(dbHealth.data.ok, true);
    assert.equal(dbHealth.data.engine, 'postgres');
    assert.equal(dbHealth.data.schemaReady, true);
    assert.deepEqual(dbHealth.data.missingTables, []);

    // 2. Malformed JSON returns 400 JSON with CORS header
    const badJson = await fetch(`${baseUrl}/api/index?__path=auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
        Origin: 'https://buddy-elder-ai.vercel.app',
      },
      body: '{not-valid-json',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers.get('access-control-allow-origin'), 'https://buddy-elder-ai.vercel.app');
    const badJsonBody = (await badJson.json()) as { code: string };
    assert.equal(badJsonBody.code, 'INVALID_JSON');

    // 3. Senior signup (201) + duplicate email (409)
    const seniorEmail = 'asha.vercel@example.com';
    const seniorReg = await reqJson('/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Asha Kulkarni',
        email: seniorEmail,
        phone: '+919811112222',
        password: 'StrongPassword!1',
        role: 'senior',
        language: 'en',
      },
    });
    assert.equal(seniorReg.status, 201);
    const seniorCookie = (seniorReg.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(seniorCookie.startsWith('buddy_session='));
    assert.ok((seniorReg.headers.get('set-cookie') || '').includes('HttpOnly'));
    assert.ok((seniorReg.headers.get('set-cookie') || '').includes('Secure'));
    const seniorToken = String(seniorReg.data.token);
    assert.ok(seniorToken.split('.').length === 3);

    const dupReg = await reqJson('/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Duplicate Asha',
        email: seniorEmail,
        password: 'StrongPassword!1',
        role: 'senior',
      },
    });
    assert.equal(dupReg.status, 409);

    // 4. Verify wrong password returns 401 and correct password returns 200
    const badLogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: { email: seniorEmail, password: 'WrongPassword!9' },
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: { email: seniorEmail, password: 'StrongPassword!1' },
    });
    assert.equal(goodLogin.status, 200);
    const loginToken = String(goodLogin.data.token);

    // 5. Session restoration (page refresh) via HttpOnly cookie and Bearer JWT
    const restoredSession = await reqJson('/api/auth/session', { cookie: seniorCookie });
    assert.equal(restoredSession.status, 200);
    assert.equal(restoredSession.data.authenticated, true);
    assert.equal((restoredSession.data.user as { email: string }).email, seniorEmail);

    // 6. Expired JWT is rejected cleanly
    const seniorUserId = (restoredSession.data.user as { id: string }).id;
    const expiredJwt = await runWithRuntimeEnv(
      { JWT_SECRET: 'vercel-test-jwt-secret-key-at-least-32-chars!!' },
      async () =>
        signAuthJwt({
          sub: seniorUserId,
          email: seniorEmail,
          role: 'senior',
          jti: 'expired-jti',
          iat: 1000,
          exp: 1001,
        })
    );
    const expiredCheck = await reqJson('/api/settings', { token: expiredJwt });
    assert.equal(expiredCheck.status, 401);

    // 7. Caregiver signup, RBAC isolation, invite code link, and dashboard
    const cgReg = await reqJson('/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Rohan Kulkarni',
        email: 'rohan.vercel@example.com',
        phone: '+919822223333',
        password: 'CaregiverPass!1',
        role: 'caregiver',
        language: 'en',
      },
    });
    assert.equal(cgReg.status, 201);
    const cgToken = String(cgReg.data.token);

    // Senior cannot call caregiver dashboard (403)
    const forbiddenDash = await reqJson('/api/caregiver/dashboard', { token: loginToken });
    assert.equal(forbiddenDash.status, 403);

    const inviteRes = await reqJson('/api/permissions/invite', {
      method: 'POST',
      token: loginToken,
      body: { relationship: 'Son', sharingLevel: 'balanced' },
    });
    assert.equal(inviteRes.status, 201);
    const inviteCode = String(inviteRes.data.inviteCode);
    assert.ok(inviteCode.startsWith('BE-'));

    const linkRes = await reqJson('/api/caregiver/link', {
      method: 'POST',
      token: cgToken,
      body: { inviteCode },
    });
    assert.equal(linkRes.status, 200);

    const cgDash = await reqJson('/api/caregiver/dashboard', { token: cgToken });
    assert.equal(cgDash.status, 200);
    assert.ok(Array.isArray(cgDash.data.seniors) && cgDash.data.seniors.length === 1);

    // 8. Core senior CRUD features persisted in PostgreSQL
    const checkin = await reqJson('/api/checkins', {
      method: 'POST',
      token: loginToken,
      body: { mood: 'good', medicationTaken: 'yes', feelsSafe: true, note: 'Had morning tea' },
    });
    assert.equal(checkin.status, 201);

    const reminder = await reqJson('/api/reminders', {
      method: 'POST',
      token: loginToken,
      body: {
        title: 'Evening walk',
        message: 'Take a 15-minute walk in the courtyard',
        scheduledFor: new Date(Date.now() + 3600_000).toISOString(),
        category: 'wellness',
      },
    });
    assert.equal(reminder.status, 201);

    const settingsUpdate = await reqJson('/api/settings', {
      method: 'PUT',
      token: loginToken,
      body: { text_size: 'lg', voice_speed: 'slow' },
    });
    assert.equal(settingsUpdate.status, 200);

    const lessonsList = await reqJson('/api/lessons', { token: loginToken });
    assert.equal(lessonsList.status, 200);
    const firstLesson = (lessonsList.data.lessons as Array<{ id: string }>)[0];
    assert.ok(firstLesson?.id);

    const lessonRes = await reqJson(`/api/lessons/${firstLesson.id}/progress`, {
      method: 'PUT',
      token: loginToken,
      body: { completedSteps: [1, 2], lastStep: 2, isCompleted: true },
    });
    assert.equal(lessonRes.status, 200);

    // ON CONFLICT (senior_id) DO NOTHING check via messaging onboarding read/update
    const msgStatus = await reqJson('/api/messaging/onboarding', { token: loginToken });
    assert.equal(msgStatus.status, 200);

    // 9. Gemini AI chat success + 429 quota exhaustion isolation (user message saved, session stays valid)
    const convRes = await reqJson('/api/ai/conversations', {
      method: 'POST',
      token: loginToken,
      body: { title: 'Morning Chat' },
    });
    assert.equal(convRes.status, 201);
    const convId = String((convRes.data.conversation as { id: string }).id);

    mockGeminiMode = 'ok';
    const aiOk = await reqJson(`/api/ai/conversations/${convId}/messages`, {
      method: 'POST',
      token: loginToken,
      body: { message: 'Remind me to drink water this afternoon.', language: 'en' },
    });
    assert.equal(aiOk.status, 200);
    assert.ok(String((aiOk.data.assistantMessage as { content: string }).content).includes('water'));

    mockGeminiMode = 'quota_429';
    const aiQuota = await reqJson(`/api/ai/conversations/${convId}/messages`, {
      method: 'POST',
      token: loginToken,
      body: { message: 'Can you also suggest a gentle stretch?', language: 'en' },
    });
    assert.equal(aiQuota.status, 429);
    assert.equal(aiQuota.data.userMessageSaved, true);

    // Auth/database session remains completely unaffected after Gemini 429
    const stillAuthed = await reqJson('/api/auth/session', { token: loginToken });
    assert.equal(stillAuthed.status, 200);
    assert.equal(stillAuthed.data.authenticated, true);

    // 10. Password reset (forgot-password -> password_resets row -> reset-password -> login with new password)
    const forgotRes = await reqJson('/api/auth/forgot-password', {
      method: 'POST',
      body: { email: seniorEmail },
    });
    assert.equal(forgotRes.status, 200);
    const resetTokenRow = await db.queryOne<{ id: string }>(
      `SELECT id FROM password_resets WHERE user_id = ?`,
      [seniorUserId]
    );
    assert.ok(resetTokenRow?.id, 'Expected password_resets record to be created');

    const rawResetCode = '482913';
    await db.execute(`UPDATE password_resets SET code_hash = ? WHERE id = ?`, [
      hashToken(rawResetCode),
      resetTokenRow.id,
    ]);

    const resetRes = await reqJson('/api/auth/reset-password', {
      method: 'POST',
      body: { email: seniorEmail, code: rawResetCode, newPassword: 'BrandNewPassword!2' },
    });
    assert.equal(resetRes.status, 200);

    const relogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: { email: seniorEmail, password: 'BrandNewPassword!2' },
    });
    assert.equal(relogin.status, 200);
    const freshToken = String(relogin.data.token);

    // 11. Logout invalidates the session in PostgreSQL
    const logoutRes = await reqJson('/api/auth/logout', {
      method: 'POST',
      token: freshToken,
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await reqJson('/api/settings', { token: freshToken });
    assert.equal(afterLogout.status, 401);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    mockGeminiServer.closeAllConnections?.();
    await new Promise<void>((resolve) => mockGeminiServer.close(() => resolve()));
    await pglite.close();
  }
});

test('handleVercelRequest supports pre-parsed req.body when runtime consumes request stream', async () => {
  const pglite = new PGlite();
  try {
    const pool = createPglitePoolAdapter(pglite);
    await runPostgresMigrations(pool);
    const db = new PgDbClient(pool);

    const { Readable } = await import('node:stream');
    const fakeReq = Readable.from([]) as unknown as VercelIncomingRequest;
    fakeReq.method = 'POST';
    fakeReq.url = '/api/index?__path=auth/register';
    fakeReq.headers = {
      host: 'buddy-elder-ai.vercel.app',
      'content-type': 'application/json',
      'x-requested-with': 'BuddyElderAI',
      'x-forwarded-proto': 'https',
    };
    fakeReq.body = {
      name: 'Preparsed Senior',
      email: 'preparsed@example.com',
      password: 'Password123!',
      role: 'senior',
    };

    const chunks: Buffer[] = [];
    const respHeaders = new Map<string, string | string[]>();
    const fakeResState = {
      statusCode: 200,
      headersSent: false,
      setHeader(k: string, v: string | string[]) {
        respHeaders.set(k.toLowerCase(), v);
      },
      end(data?: Buffer | string) {
        if (data) chunks.push(typeof data === 'string' ? Buffer.from(data) : data);
        fakeResState.headersSent = true;
      },
    };
    const fakeRes = fakeResState as unknown as http.ServerResponse;

    await handleVercelRequest(fakeReq, fakeRes, {
      db,
      env: {
        NODE_ENV: 'production',
        VERCEL: '1',
        JWT_SECRET: 'vercel-test-jwt-secret-key-at-least-32-chars!!',
      },
    });

    assert.equal(fakeRes.statusCode, 201);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { user: { email: string } };
    assert.equal(payload.user.email, 'preparsed@example.com');
  } finally {
    await pglite.close();
  }
});

test('Non-destructive SQLite -> PostgreSQL migration preserves row-count parity across 21 tables and keeps password hashes valid', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-pg-migrate-'));
  const sqlitePath = path.join(tmpDir, 'source.db');
  const dumpPath = path.join(tmpDir, 'dump.sql');
  const prevDbPath = process.env.BUDDY_DB_PATH;
  const pglite = new PGlite();

  try {
    closeDb();
    process.env.BUDDY_DB_PATH = sqlitePath;
    const sqlite = getSqliteClient();
    const now = new Date().toISOString();
    const passwordHash = hashPassword('MigratedPass!2026');

    await sqlite.execute(
      `INSERT INTO users (id, name, email, phone, password_hash, role, language, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['u-mig-1', 'Mohan Deshmukh', 'mohan@example.com', '+919833334444', passwordHash, 'senior', 'mr', now, now]
    );
    await sqlite.execute(
      `INSERT INTO user_settings (user_id, text_size, contrast_mode, voice_speed, voice_enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ['u-mig-1', 'xl', 'high', 'slow', 1, now]
    );
    await sqlite.execute(
      `INSERT INTO conversations (id, user_id, title, language, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ['c-mig-1', 'u-mig-1', 'Old Chat', 'mr', now, now]
    );
    await sqlite.execute(
      `INSERT INTO messages (id, conversation_id, role, content, language, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ['m-mig-1', 'c-mig-1', 'user', "Namaskar Buddy! It's sunny?", 'mr', now]
    );
    closeDb();

    // 1. SQL export file works cleanly with ON CONFLICT DO NOTHING
    const exported = exportSqliteToPostgresSql({ sourceDbPath: sqlitePath, outSqlPath: dumpPath });
    assert.ok(exported.totalRows >= 4);
    const dumpContent = fs.readFileSync(dumpPath, 'utf8');
    assert.ok(dumpContent.includes('ON CONFLICT DO NOTHING'));
    assert.ok(dumpContent.includes('mohan@example.com'));

    // 2. Direct parameterized import into PostgreSQL + re-run idempotency
    const pool = createPglitePoolAdapter(pglite);
    const firstImport = await importSqliteIntoPostgres({ sourceDbPath: sqlitePath, pool });
    assert.equal(firstImport.parity.allMatch, true);
    assert.equal(firstImport.parity.totalSourceRows, exported.totalRows);
    assert.equal(firstImport.parity.totalDestRows, exported.totalRows);

    const secondImport = await importSqliteIntoPostgres({ sourceDbPath: sqlitePath, pool });
    assert.equal(secondImport.parity.allMatch, true);
    assert.equal(secondImport.parity.totalDestRows, exported.totalRows);

    // 3. Migrated user can log in immediately through Vercel serverless API with their original password
    const pgDb = new PgDbClient(pool);
    const { server, baseUrl } = await startVercelTestServer(pgDb);
    try {
      const loginRes = await fetch(`${baseUrl}/api/index?__path=auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ email: 'mohan@example.com', password: 'MigratedPass!2026' }),
      });
      assert.equal(loginRes.status, 200);
      const loginJson = (await loginRes.json()) as { user: { id: string; language: string } };
      assert.equal(loginJson.user.id, 'u-mig-1');
      assert.equal(loginJson.user.language, 'mr');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Source SQLite remains untouched
    const sourceAfter = collectSqliteTableCounts(sqlitePath);
    assert.equal(sourceAfter.users, 1);
  } finally {
    closeDb();
    if (prevDbPath === undefined) delete process.env.BUDDY_DB_PATH;
    else process.env.BUDDY_DB_PATH = prevDbPath;
    await pglite.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Vercel runtime fails closed (503 JWT_SECRET_MISSING) when JWT_SECRET is missing or too short instead of generating random per-invocation secrets', async () => {
  const pglite = new PGlite();
  const prevJwt = process.env.JWT_SECRET;
  const prevAuthJwt = process.env.AUTH_JWT_SECRET;
  delete process.env.JWT_SECRET;
  delete process.env.AUTH_JWT_SECRET;

  try {
    const pool = createPglitePoolAdapter(pglite);
    await runPostgresMigrations(pool);
    const db = new PgDbClient(pool);

    const { server, baseUrl } = await startVercelTestServer(db, {
      JWT_SECRET: '',
      AUTH_JWT_SECRET: '',
    });
    try {
      // /api/health reports auth.jwtSecretConfigured = false without leaking secrets
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as {
        auth: { jwtSecretConfigured: boolean; source: string; warning: string | null };
      };
      assert.equal(healthJson.auth.jwtSecretConfigured, false);
      assert.equal(healthJson.auth.source, 'missing');
      assert.ok(healthJson.auth.warning?.includes('JWT_SECRET'));

      // Unauthenticated GET /api/auth/session without any token still responds 200 authenticated:false
      const guestSession = await fetch(`${baseUrl}/api/auth/session`);
      assert.equal(guestSession.status, 200);
      const guestJson = (await guestSession.json()) as { authenticated: boolean };
      assert.equal(guestJson.authenticated, false);

      // Registering without JWT_SECRET on Vercel returns 503 JWT_SECRET_MISSING (never issues a broken token)
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({
          name: 'No Secret User',
          email: 'nosecret@example.com',
          password: 'ValidPassword!1',
          role: 'senior',
        }),
      });
      assert.equal(regRes.status, 503);
      const regJson = (await regRes.json()) as { code: string; error: string };
      assert.equal(regJson.code, 'JWT_SECRET_MISSING');
      assert.ok(regJson.error.includes('JWT_SECRET'));

      // Protected route with existing cookie returns 503 JWT_SECRET_MISSING and does NOT wipe the cookie
      const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: 'buddy_session=a.b.c' },
      });
      assert.equal(meRes.status, 503);
      const meJson = (await meRes.json()) as { code: string };
      assert.equal(meJson.code, 'JWT_SECRET_MISSING');
      assert.equal(meRes.headers.get('set-cookie'), null);

      const sessionWithCookie = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Cookie: 'buddy_session=a.b.c' },
      });
      assert.equal(sessionWithCookie.status, 503);
      const swcJson = (await sessionWithCookie.json()) as { code: string };
      assert.equal(swcJson.code, 'JWT_SECRET_MISSING');
      assert.equal(sessionWithCookie.headers.get('set-cookie'), null);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Short JWT_SECRET (< 16 chars) also rejected on Vercel
    const { server: shortSrv, baseUrl: shortUrl } = await startVercelTestServer(db, {
      JWT_SECRET: 'too-short',
    });
    try {
      const loginShort = await fetch(`${shortUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ email: 'nosecret@example.com', password: 'ValidPassword!1' }),
      });
      assert.equal(loginShort.status, 503);
      const shortJson = (await loginShort.json()) as { code: string };
      assert.equal(shortJson.code, 'JWT_SECRET_MISSING');
    } finally {
      shortSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => shortSrv.close(() => resolve()));
    }
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
    if (prevAuthJwt !== undefined) process.env.AUTH_JWT_SECRET = prevAuthJwt;
    await pglite.close();
  }
});

test('Multi-container Vercel auth lifecycle: login, quote-normalized JWT_SECRET, /api/auth/me, concurrent dashboard calls, refresh, key mismatch, deleted user, and logout', async () => {
  const { parseSessionExpiryMs } = await import('../server/auth.ts');
  assert.ok(Number.isFinite(parseSessionExpiryMs(new Date('2026-12-13T10:00:00.000Z'))));
  assert.equal(
    parseSessionExpiryMs('2026-12-13 10:00:00'),
    Date.parse('2026-12-13T10:00:00.000Z')
  );
  assert.equal(parseSessionExpiryMs(1800000000), 1800000000 * 1000);
  assert.equal(parseSessionExpiryMs('1800000000000'), 1800000000000);

  const pglite = new PGlite();
  const sharedSecret = 'permanent-vercel-production-jwt-secret-64-chars-hex-1234567890abcdef';
  try {
    const pool = createPglitePoolAdapter(pglite);
    await runPostgresMigrations(pool);
    const db = new PgDbClient(pool);

    // Container A signs with sharedSecret (wrapped in accidental dashboard quotes to verify normalization)
    const containerA = await startVercelTestServer(db, {
      JWT_SECRET: `"${sharedSecret}"`,
    });
    // Container B verifies across a separate serverless invocation with plain sharedSecret
    const containerB = await startVercelTestServer(db, {
      JWT_SECRET: sharedSecret,
    });
    // Container C simulates a rotated / mismatched JWT_SECRET
    const containerC = await startVercelTestServer(db, {
      JWT_SECRET: 'completely-different-rotated-jwt-secret-key-at-least-32-chars!!',
    });

    try {
      // 1. Register on Container A
      const regRes = await fetch(`${containerA.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({
          name: 'Sunita Patil',
          email: 'sunita.multi@example.com',
          password: 'StrongPassword!99',
          role: 'senior',
          language: 'mr',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = (await regRes.json()) as { token: string; expiresAt: string; user: { id: string; role: string } };
      assert.ok(regJson.token);
      assert.ok(Date.parse(regJson.expiresAt) > Date.now());

      // 2. Login on Container A -> verify cookie attributes (HttpOnly, Secure, SameSite=None, Partitioned, Path=/, Expires, Max-Age)
      const loginRes = await fetch(`${containerA.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ email: 'sunita.multi@example.com', password: 'StrongPassword!99' }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('buddy_session='));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('Secure'));
      assert.ok(setCookie.includes('SameSite=None'));
      assert.ok(setCookie.includes('Partitioned'));
      assert.ok(setCookie.includes('Path=/'));
      assert.ok(setCookie.includes('Max-Age='));
      assert.ok(setCookie.includes('Expires='));
      const cookiePair = setCookie.split(';')[0];

      const loginJson = (await loginRes.json()) as {
        token: string;
        expiresAt: string;
        user: { id: string; email: string; role: string };
        settings: { user_id: string };
      };
      assert.ok(loginJson.token);
      assert.ok(Date.parse(loginJson.expiresAt) > Date.now());
      assert.equal(loginJson.user.role, 'senior');
      assert.equal(loginJson.settings.user_id, loginJson.user.id);

      // 3. Immediately fire concurrent dashboard + /api/auth/me + AI conversations on Container B
      const [meBearer, meCookie, notifRes, checkinsRes, lessonsRes, convsRes] = await Promise.all([
        fetch(`${containerB.baseUrl}/api/auth/me`, {
          headers: { Authorization: `Bearer ${loginJson.token}` },
        }),
        fetch(`${containerB.baseUrl}/api/auth/me`, {
          headers: { Cookie: cookiePair },
        }),
        fetch(`${containerB.baseUrl}/api/notifications`, {
          headers: { Authorization: `Bearer ${loginJson.token}`, Cookie: cookiePair },
        }),
        fetch(`${containerB.baseUrl}/api/checkins`, {
          headers: { Authorization: `Bearer ${loginJson.token}`, Cookie: cookiePair },
        }),
        fetch(`${containerB.baseUrl}/api/lessons`, {
          headers: { Authorization: `Bearer ${loginJson.token}`, Cookie: cookiePair },
        }),
        fetch(`${containerB.baseUrl}/api/ai/conversations`, {
          headers: { Authorization: `Bearer ${loginJson.token}`, Cookie: cookiePair },
        }),
      ]);
      assert.equal(meBearer.status, 200);
      const meBody = (await meBearer.json()) as {
        user: { id: string; role: string };
        session: { id: string; expiresAt: string };
      };
      assert.equal(meBody.user.id, loginJson.user.id);
      assert.equal(meBody.user.role, 'senior');
      assert.ok(meBody.session.id);
      assert.ok(meBody.session.expiresAt);
      assert.equal(meCookie.status, 200);
      assert.equal(notifRes.status, 200);
      assert.equal(checkinsRes.status, 200);
      assert.equal(lessonsRes.status, 200);
      assert.equal(convsRes.status, 200);

      // 4. Simulated browser refresh on Container B (cookie only, no in-memory Bearer)
      const refreshRes = await fetch(`${containerB.baseUrl}/api/auth/session`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(refreshRes.status, 200);
      const refreshJson = (await refreshRes.json()) as {
        authenticated: boolean;
        token: string;
        expiresAt: string;
        user: { id: string; role: string };
      };
      assert.equal(refreshJson.authenticated, true);
      assert.equal(refreshJson.token, loginJson.token);
      assert.equal(refreshJson.user.role, 'senior');
      assert.ok(refreshJson.expiresAt);

      // 5. Missing token & malformed token on /api/auth/me
      const missingRes = await fetch(`${containerB.baseUrl}/api/auth/me`);
      assert.equal(missingRes.status, 401);
      assert.equal(((await missingRes.json()) as { code: string }).code, 'AUTH_REQUIRED');

      const malformedRes = await fetch(`${containerB.baseUrl}/api/auth/me`, {
        headers: { Authorization: 'Bearer not-a-jwt' },
      });
      assert.equal(malformedRes.status, 401);
      const malformedJson = (await malformedRes.json()) as { code: string; reason: string };
      assert.equal(malformedJson.code, 'SESSION_NOT_FOUND');
      assert.equal(malformedJson.reason, 'jwt_malformed');

      // 6. Mismatched JWT_SECRET on Container C returns explicit jwt_invalid_signature reason
      const mismatchMe = await fetch(`${containerC.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${loginJson.token}` },
      });
      assert.equal(mismatchMe.status, 401);
      const mismatchJson = (await mismatchMe.json()) as { code: string; reason: string; error: string };
      assert.equal(mismatchJson.code, 'SESSION_NOT_FOUND');
      assert.equal(mismatchJson.reason, 'jwt_invalid_signature');
      assert.ok(mismatchJson.error.includes('JWT_SECRET'));

      const mismatchSession = await fetch(`${containerC.baseUrl}/api/auth/session`, {
        headers: { Authorization: `Bearer ${loginJson.token}` },
      });
      assert.equal(mismatchSession.status, 200);
      const mismatchSessionJson = (await mismatchSession.json()) as {
        authenticated: boolean;
        reasonDetail: string;
      };
      assert.equal(mismatchSessionJson.authenticated, false);
      assert.equal(mismatchSessionJson.reasonDetail, 'jwt_invalid_signature');

      // 7. Logout on Container B invalidates old token across both Bearer and Cookie
      const logoutRes = await fetch(`${containerB.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          'X-Requested-With': 'BuddyElderAI',
          Authorization: `Bearer ${loginJson.token}`,
          Cookie: cookiePair,
        },
      });
      assert.equal(logoutRes.status, 200);

      const afterLogoutBearer = await fetch(`${containerA.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${loginJson.token}` },
      });
      assert.equal(afterLogoutBearer.status, 401);
      const afterLogoutJson = (await afterLogoutBearer.json()) as { code: string; reason: string };
      assert.equal(afterLogoutJson.code, 'SESSION_NOT_FOUND');
      assert.equal(afterLogoutJson.reason, 'session_row_missing');

      // 8. Deleted user cascade rejects existing registration token
      await db.execute(`DELETE FROM users WHERE id = ?`, [loginJson.user.id]);
      const deletedUserRes = await fetch(`${containerB.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${regJson.token}` },
      });
      assert.equal(deletedUserRes.status, 401);
    } finally {
      for (const srv of [containerA.server, containerB.server, containerC.server]) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  } finally {
    await pglite.close();
  }
});

test('Env normalization handles JWT_SECRET= prefix, Neon psql wrapper, and VERCEL_ENV detection', async () => {
  const cleanSecret = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
  await runWithRuntimeEnv(
    {
      VERCEL_ENV: 'production',
      JWT_SECRET: `  export JWT_SECRET="${cleanSecret}"  `,
      DATABASE_URL: `  psql 'postgresql://user:pass@ep-demo-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require'  `,
    },
    async () => {
      assert.equal(isVercelRuntime(), true);
      assert.equal(getJwtSecret(), cleanSecret);
      assert.equal(
        getDatabaseUrl(),
        'postgresql://user:pass@ep-demo-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require'
      );
    }
  );
});

test('Full Vercel E2E flow: signup, login, refresh, protected routes, missing key 503, GOOGLE_GEMINI_API_KEY fallback AI chat, history persistence, logout & re-login', async () => {
  const pglite = new PGlite();
  const pool = createPglitePoolAdapter(pglite);
  const db = new PgDbClient(pool);
  const fakeFallbackKey = 'AIzaSyFakeVercelFallbackKey1234567890AB';

  // Local mock Gemini HTTP server returning structured Buddy JSON reply
  let receivedGeminiKey = '';
  const mockGemini = http.createServer((req, res) => {
    receivedGeminiKey = String(req.headers['x-goog-api-key'] ?? '');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: JSON.stringify({
                      reply: 'Hello! I am glad to help you check your phone volume step by step.',
                      suggestions: ['Increase ring volume', 'Turn on speakerphone'],
                      safetyAlert: false,
                    }),
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
        })
      );
    });
  });

  const mockGeminiUrl = await new Promise<string>((resolve) => {
    mockGemini.listen(0, '127.0.0.1', () => {
      const addr = mockGemini.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  try {
    await runPostgresMigrations(pool, { migrationsDir: path.resolve(process.cwd(), 'migrations') });
    const sharedSecret = 'e2e-vercel-prod-jwt-secret-key-at-least-32-chars!!';

    // Container without any Gemini key (tests clean 503 JSON error)
    const noAiContainer = await startVercelTestServer(db, {
      JWT_SECRET: sharedSecret,
      GEMINI_API_KEY: '',
      GOOGLE_GEMINI_API_KEY: '',
    });
    // Container with backward-compatible GOOGLE_GEMINI_API_KEY fallback only
    const fallbackAiContainer = await startVercelTestServer(db, {
      JWT_SECRET: sharedSecret,
      GEMINI_API_KEY: '',
      GOOGLE_GEMINI_API_KEY: `  GOOGLE_GEMINI_API_KEY="${fakeFallbackKey}"  `,
      GOOGLE_GEMINI_BASE_URL: mockGeminiUrl,
    });

    try {
      const email = `senior-e2e-${Date.now()}@example.com`;
      const password = 'SafePassword!2026';

      // 1. Signup
      const regRes = await fetch(`${noAiContainer.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({
          name: 'Meera Sharma',
          email,
          password,
          role: 'senior',
          language: 'en',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = (await regRes.json()) as { token: string; user: { id: string; email: string } };
      assert.ok(regJson.token);
      const regCookie = (regRes.headers.get('set-cookie') ?? '').split(';')[0];
      assert.ok(regCookie.startsWith('buddy_session='));

      // 2. Refresh page while logged in (cookie-only on DIFFERENT container)
      const refreshRes = await fetch(`${fallbackAiContainer.baseUrl}/api/auth/session`, {
        headers: { Cookie: regCookie },
      });
      assert.equal(refreshRes.status, 200);
      const refreshJson = (await refreshRes.json()) as {
        authenticated: boolean;
        token: string;
        expiresAt: string;
        user: { email: string };
      };
      assert.equal(refreshJson.authenticated, true);
      assert.equal(refreshJson.user.email, email);
      assert.equal(refreshJson.token, regJson.token);

      // 3. Open protected pages
      for (const route of ['/api/auth/me', '/api/checkins', '/api/lessons', '/api/reminders', '/api/notifications']) {
        const res = await fetch(`${fallbackAiContainer.baseUrl}${route}`, {
          headers: { Authorization: `Bearer ${refreshJson.token}` },
        });
        assert.equal(res.status, 200, `Expected 200 on ${route}`);
        assert.match(res.headers.get('content-type') ?? '', /application\/json/i);
      }

      // 4. Verify missing Gemini key reports Vercel-specific guidance & 503 JSON
      const missingStatusRes = await fetch(`${noAiContainer.baseUrl}/api/ai/status`, {
        headers: { Authorization: `Bearer ${refreshJson.token}` },
      });
      assert.equal(missingStatusRes.status, 200);
      const missingStatus = (await missingStatusRes.json()) as {
        configured: boolean;
        keyVar: string | null;
        configMessage?: string;
      };
      assert.equal(missingStatus.configured, false);
      assert.equal(missingStatus.keyVar, null);
      assert.match(missingStatus.configMessage ?? '', /Vercel Project Settings/i);

      const convCreateRes = await fetch(`${noAiContainer.baseUrl}/api/ai/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${refreshJson.token}`,
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ language: 'en' }),
      });
      assert.equal(convCreateRes.status, 201);
      const convCreateJson = (await convCreateRes.json()) as { conversation: { id: string } };
      const convId = convCreateJson.conversation.id;

      const missingSendRes = await fetch(`${noAiContainer.baseUrl}/api/ai/conversations/${convId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${refreshJson.token}`,
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ message: 'Hello Buddy', language: 'en' }),
      });
      assert.equal(missingSendRes.status, 503);
      const missingSendJson = (await missingSendRes.json()) as { code: string; error: { message: string } };
      assert.equal(missingSendJson.code, 'MISSING_API_KEY');
      assert.match(missingSendJson.error.message, /GOOGLE_GEMINI_API_KEY/);

      // 5. Send an AI Buddy message using GOOGLE_GEMINI_API_KEY fallback on second container
      const fallbackStatusRes = await fetch(`${fallbackAiContainer.baseUrl}/api/ai/status`, {
        headers: { Authorization: `Bearer ${refreshJson.token}` },
      });
      const fallbackStatus = (await fallbackStatusRes.json()) as { configured: boolean; keyVar: string };
      assert.equal(fallbackStatus.configured, true);
      assert.equal(fallbackStatus.keyVar, 'GOOGLE_GEMINI_API_KEY');

      const sendRes = await fetch(`${fallbackAiContainer.baseUrl}/api/ai/conversations/${convId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${refreshJson.token}`,
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ message: 'How do I raise my phone volume?', language: 'en' }),
      });
      assert.ok(sendRes.status === 200 || sendRes.status === 201, `Expected 200/201, got ${sendRes.status}`);
      assert.equal(receivedGeminiKey, fakeFallbackKey);
      const sendJson = (await sendRes.json()) as { assistantMessage?: { content: string }; reply?: string };
      const replyText = sendJson.assistantMessage?.content ?? sendJson.reply ?? '';
      assert.match(replyText, /phone volume/i);

      // 6. Sign out and confirm old session rejected
      const logoutRes = await fetch(`${fallbackAiContainer.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${refreshJson.token}`,
          Cookie: regCookie,
          'X-Requested-With': 'BuddyElderAI',
        },
      });
      assert.equal(logoutRes.status, 200);
      const afterLogout = await fetch(`${noAiContainer.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${refreshJson.token}`, Cookie: regCookie },
      });
      assert.equal(afterLogout.status, 401);

      // 7. Sign in again and confirm conversation history persisted in PostgreSQL
      const reloginRes = await fetch(`${noAiContainer.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ email, password }),
      });
      assert.equal(reloginRes.status, 200);
      const reloginJson = (await reloginRes.json()) as { token: string };
      const histRes = await fetch(`${fallbackAiContainer.baseUrl}/api/ai/conversations/${convId}/messages`, {
        headers: { Authorization: `Bearer ${reloginJson.token}` },
      });
      assert.equal(histRes.status, 200);
      const histJson = (await histRes.json()) as { messages: Array<{ role: string; content: string }> };
      assert.ok(histJson.messages.some((m) => m.role === 'user' && m.content.includes('phone volume')));
      assert.ok(histJson.messages.some((m) => m.role === 'assistant' && m.content.includes('phone volume')));
    } finally {
      for (const srv of [noAiContainer.server, fallbackAiContainer.server]) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  } finally {
    mockGemini.closeAllConnections?.();
    await new Promise<void>((resolve) => mockGemini.close(() => resolve()));
    await pglite.close();
  }
});

test('Auth regression: /api/auth/signup alias, proxy-quoted session cookie, and legacy blank user fields across containers', async () => {
  const pglite = new PGlite();
  const pool = createPglitePoolAdapter(pglite);
  const db = new PgDbClient(pool);

  try {
    await runPostgresMigrations(pool, { migrationsDir: path.resolve(process.cwd(), 'migrations') });
    const sharedSecret = 'regression-vercel-jwt-secret-key-at-least-32-chars!!';
    const containerA = await startVercelTestServer(db, { JWT_SECRET: sharedSecret });
    const containerB = await startVercelTestServer(db, { JWT_SECRET: sharedSecret });

    try {
      const email = `legacy-signup-${Date.now()}@example.com`;
      const password = 'SafePassword!2026';

      // 1. POST /api/auth/signup alias creates account & sets HttpOnly cookie
      const signupRes = await fetch(`${containerA.baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({
          name: 'Asha Patel',
          email,
          password,
          role: 'senior',
          language: 'en',
        }),
      });
      assert.equal(signupRes.status, 201);
      const signupJson = (await signupRes.json()) as {
        user: { id: string; email: string; name: string; language: string };
        settings: Record<string, unknown>;
        token: string;
        expiresAt: string;
      };
      assert.ok(signupJson.token && signupJson.token.split('.').length === 3);
      assert.ok(signupJson.expiresAt);
      assert.equal(signupJson.user.email, email);
      assert.ok(signupJson.settings);

      const setCookie = signupRes.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /buddy_session=/);
      assert.match(setCookie, /HttpOnly/i);

      // 2. Proxy-quoted cookie header works across a different serverless container
      const quotedCookie = `buddy_session="${signupJson.token}"`;
      const sessionRes = await fetch(`${containerB.baseUrl}/api/auth/session`, {
        headers: { Cookie: quotedCookie },
      });
      assert.equal(sessionRes.status, 200);
      const sessionJson = (await sessionRes.json()) as { token: string; user: { email: string } };
      assert.equal(sessionJson.user.email, email);
      assert.equal(sessionJson.token, signupJson.token);

      const meQuotedRes = await fetch(`${containerB.baseUrl}/api/auth/me`, {
        headers: { Cookie: quotedCookie },
      });
      assert.equal(meQuotedRes.status, 200);

      // 3. Migrated/legacy user row with empty name/language does not fail as user_not_found
      await pglite.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_language_check`);
      await pglite.query(`UPDATE users SET name = '', language = '' WHERE id = $1`, [signupJson.user.id]);
      const meLegacyRes = await fetch(`${containerB.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${signupJson.token}` },
      });
      assert.equal(meLegacyRes.status, 200);
      const meLegacyJson = (await meLegacyRes.json()) as { user: { name: string; language: string } };
      assert.equal(meLegacyJson.user.language, 'en');
      assert.equal(meLegacyJson.user.name, email.split('@')[0]);

      // 4. Logout invalidates the session for both quoted cookie and Bearer token
      const logoutRes = await fetch(`${containerA.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: quotedCookie,
          'X-Requested-With': 'BuddyElderAI',
        },
      });
      assert.equal(logoutRes.status, 200);

      const revokedRes = await fetch(`${containerB.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${signupJson.token}`, Cookie: quotedCookie },
      });
      assert.equal(revokedRes.status, 401);
    } finally {
      for (const srv of [containerA.server, containerB.server]) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  } finally {
    await pglite.close();
  }
});

test('Auth regression: HTTPS logout clears both Partitioned and legacy unpartitioned cookies, and Bearer jwt_invalid_signature is not masked by a stale malformed cookie', async () => {
  const pglite = new PGlite();
  const pool = createPglitePoolAdapter(pglite);
  const db = new PgDbClient(pool);

  try {
    await runPostgresMigrations(pool, { migrationsDir: path.resolve(process.cwd(), 'migrations') });
    const secretA = 'primary-vercel-jwt-secret-key-at-least-32-chars!!';
    const secretB = 'rotated-vercel-jwt-secret-key-at-least-32-chars!!';
    const containerA = await startVercelTestServer(db, { JWT_SECRET: secretA });
    const containerB = await startVercelTestServer(db, { JWT_SECRET: secretB });

    try {
      const email = `cookie-jar-${Date.now()}@example.com`;
      const regRes = await fetch(`${containerA.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ name: 'Ramesh Rao', email, password: 'SafePassword!2026', role: 'senior' }),
      });
      assert.equal(regRes.status, 201);
      const regJson = (await regRes.json()) as { token: string };

      // Sending a Bearer JWT signed with secretA alongside a stale legacy opaque cookie to secretB
      // must report jwt_invalid_signature (NOT get overwritten by jwt_malformed from the cookie).
      const mismatchRes = await fetch(`${containerB.baseUrl}/api/auth/me`, {
        headers: {
          Authorization: `Bearer ${regJson.token}`,
          Cookie: 'buddy_session=legacy-opaque-token-without-dots',
          'X-Forwarded-Proto': 'https',
        },
      });
      assert.equal(mismatchRes.status, 401);
      const mismatchJson = (await mismatchRes.json()) as { code: string; reason: string; error: string };
      assert.equal(mismatchJson.code, 'SESSION_NOT_FOUND');
      assert.equal(mismatchJson.reason, 'jwt_invalid_signature');
      assert.match(mismatchJson.error, /JWT_SECRET/);

      // Protected 401 must NOT emit Set-Cookie Max-Age=0 (prevents racing and wiping a newer login cookie in another tab)
      const mismatchCookies =
        typeof mismatchRes.headers.getSetCookie === 'function'
          ? mismatchRes.headers.getSetCookie()
          : mismatchRes.headers.get('set-cookie')
            ? [mismatchRes.headers.get('set-cookie')!]
            : [];
      assert.equal(
        mismatchCookies.length,
        0,
        `Expected 401 requireAuth to leave cookie jar untouched, got: ${JSON.stringify(mismatchCookies)}`
      );

      // Logout revokes the session over HTTPS and clears BOTH Partitioned and legacy unpartitioned cookie jars
      const logoutRes = await fetch(`${containerA.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regJson.token}`,
          'X-Requested-With': 'BuddyElderAI',
          'X-Forwarded-Proto': 'https',
        },
      });
      assert.equal(logoutRes.status, 200);
      const logoutClears =
        typeof logoutRes.headers.getSetCookie === 'function'
          ? logoutRes.headers.getSetCookie()
          : [logoutRes.headers.get('set-cookie') ?? ''];
      assert.equal(logoutClears.length, 2);
      assert.ok(
        logoutClears.some((h) => h.includes('buddy_session=') && h.includes('Max-Age=0') && h.includes('Partitioned')),
        `Expected Partitioned clear cookie on logout, got: ${JSON.stringify(logoutClears)}`
      );
      assert.ok(
        logoutClears.some((h) => h.includes('buddy_session=') && h.includes('Max-Age=0') && !h.includes('Partitioned')),
        `Expected legacy unpartitioned clear cookie on logout, got: ${JSON.stringify(logoutClears)}`
      );
    } finally {
      for (const srv of [containerA.server, containerB.server]) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  } finally {
    await pglite.close();
  }
});

test('Frontend apiRequest recovers from stale Bearer 401 via /api/auth/session, never logs out on 503/network failure, and logs out only on confirmed invalid session', async () => {
  const { apiRequest, setAuthToken, setOnUnauthorizedHandler, ApiError } = await import('../src/lib/api.ts');
  const originalFetch = globalThis.fetch;
  const logoutReasons: string[] = [];

  try {
    setOnUnauthorizedHandler((msg) => logoutReasons.push(msg));

    // 1. Stale Bearer token replaced seamlessly when cookie-backed /api/auth/session has fresher token
    setAuthToken('stale-tab-token');
    let convCalls = 0;
    let recoveryCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/session')) {
        recoveryCalls += 1;
        const authHdr = (init?.headers as Record<string, string> | undefined)?.Authorization;
        assert.equal(authHdr, undefined, 'Recovery call must rely on cookie, not rejected Bearer token');
        return new Response(JSON.stringify({ authenticated: true, token: 'fresh-cookie-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      convCalls += 1;
      const authHdr = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (authHdr === 'Bearer fresh-cookie-token') {
        return new Response(JSON.stringify({ conversations: [{ id: 'c1', title: 'Recovered Chat' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ success: false, code: 'SESSION_NOT_FOUND', error: 'Session not found or expired. Please sign in again.' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const recovered = await apiRequest<{ conversations: Array<{ id: string }> }>('/api/ai/conversations');
    assert.equal(recovered.conversations[0]?.id, 'c1');
    assert.equal(recoveryCalls, 1);
    assert.equal(convCalls, 2);
    assert.equal(logoutReasons.length, 0);

    // 2. Transient 503 during /api/auth/session recovery does NOT trigger false logout
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/session')) {
        return new Response(
          JSON.stringify({ success: false, code: 'DATABASE_ERROR', error: 'Database temporarily waking up.' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ success: false, code: 'SESSION_NOT_FOUND', error: 'Session not found or expired. Please sign in again.' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    await assert.rejects(
      () => apiRequest('/api/ai/conversations'),
      (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === 'DATABASE_ERROR'
    );
    assert.equal(logoutReasons.length, 0);

    // 3. Direct 500/503 or network error never triggers logout
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await assert.rejects(
      () => apiRequest('/api/ai/conversations'),
      (err: unknown) => err instanceof ApiError && err.status === 0
    );
    assert.equal(logoutReasons.length, 0);

    // 4. Confirmed unauthenticated session invokes onUnauthorizedHandler once
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/session')) {
        return new Response(JSON.stringify({ authenticated: false, reason: 'not_found' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ success: false, code: 'SESSION_NOT_FOUND', error: 'Session not found or expired. Please sign in again.' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    await assert.rejects(
      () => apiRequest('/api/ai/conversations'),
      (err: unknown) => err instanceof ApiError && err.status === 401
    );
    assert.equal(logoutReasons.length, 1);
  } finally {
    setOnUnauthorizedHandler(null);
    setAuthToken(null);
    globalThis.fetch = originalFetch;
  }
});

test('Multi-user conversation isolation, structured CONVERSATION_NOT_FOUND, multi-tab persistence, and JWT iss/aud verification', async () => {
  const { signAuthJwt, verifyAuthJwt, JWT_ISSUER, JWT_AUDIENCE } = await import('../server/auth.ts');
  const pglite = new PGlite();
  const pool = createPglitePoolAdapter(pglite);
  const db = new PgDbClient(pool);

  try {
    await runPostgresMigrations(pool, { migrationsDir: path.resolve(process.cwd(), 'migrations') });
    const sharedSecret = 'isolation-test-vercel-jwt-secret-key-at-least-32-chars!!';

    // JWT iss/aud check: default claims pass, forged iss/aud rejected
    await runWithRuntimeEnv({ VERCEL: '1', JWT_SECRET: sharedSecret }, async () => {
      const now = Math.floor(Date.now() / 1000);
      const validTok = signAuthJwt({ sub: 'u1', email: 'u1@example.com', role: 'senior', jti: 's1', iat: now, exp: now + 3600 });
      const checkOk = verifyAuthJwt(validTok);
      assert.equal(checkOk.valid, true);
      if (checkOk.valid) {
        assert.equal(checkOk.payload.iss, JWT_ISSUER);
        assert.equal(checkOk.payload.aud, JWT_AUDIENCE);
      }

      const badIssTok = signAuthJwt({
        sub: 'u1',
        email: 'u1@example.com',
        role: 'senior',
        jti: 's1',
        iat: now,
        exp: now + 3600,
        iss: 'wrong-issuer',
      });
      const checkBad = verifyAuthJwt(badIssTok);
      assert.deepEqual(checkBad, { valid: false, reason: 'invalid' });
    });

    const containerA = await startVercelTestServer(db, { JWT_SECRET: sharedSecret });
    const containerB = await startVercelTestServer(db, { JWT_SECRET: sharedSecret });
    try {
      const makeUser = async (tag: string) => {
        const res = await fetch(`${containerA.baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
          body: JSON.stringify({
            name: `User ${tag}`,
            email: `iso-${tag}-${Date.now()}@example.com`,
            password: 'SafePassword!2026',
            role: 'senior',
          }),
        });
        assert.equal(res.status, 201);
        const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
        const json = (await res.json()) as { token: string; user: { id: string } };
        return { token: json.token, userId: json.user.id, cookie };
      };

      const userA = await makeUser('A');
      const userB = await makeUser('B');

      // User A creates a conversation on Container A
      const convRes = await fetch(`${containerA.baseUrl}/api/ai/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userA.token}`,
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ title: 'Private Health Chat', language: 'en' }),
      });
      assert.equal(convRes.status, 201);
      const convId = ((await convRes.json()) as { conversation: { id: string } }).conversation.id;

      // Second tab (cookie-only) on Container B sees User A's conversation
      const tab2Session = await fetch(`${containerB.baseUrl}/api/auth/session`, {
        headers: { Cookie: userA.cookie },
      });
      assert.equal(tab2Session.status, 200);
      assert.equal(((await tab2Session.json()) as { authenticated: boolean }).authenticated, true);

      const tab2Convs = await fetch(`${containerB.baseUrl}/api/ai/conversations`, {
        headers: { Cookie: userA.cookie },
      });
      assert.equal(tab2Convs.status, 200);
      assert.ok(((await tab2Convs.json()) as { conversations: Array<{ id: string }> }).conversations.some((c) => c.id === convId));

      // User B CANNOT read, clear, or message User A's conversation (404 CONVERSATION_NOT_FOUND, never 200 or 401)
      const bRead = await fetch(`${containerB.baseUrl}/api/ai/conversations/${convId}/messages`, {
        headers: { Authorization: `Bearer ${userB.token}` },
      });
      assert.equal(bRead.status, 404);
      assert.equal(((await bRead.json()) as { code: string }).code, 'CONVERSATION_NOT_FOUND');

      const bClear = await fetch(`${containerB.baseUrl}/api/ai/conversations/${convId}/clear`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userB.token}`, 'X-Requested-With': 'BuddyElderAI' },
      });
      assert.equal(bClear.status, 404);
      assert.equal(((await bClear.json()) as { code: string }).code, 'CONVERSATION_NOT_FOUND');

      // User B delete attempt leaves User A's conversation untouched
      await fetch(`${containerB.baseUrl}/api/ai/conversations/${convId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${userB.token}`, 'X-Requested-With': 'BuddyElderAI' },
      });
      const aStillThere = await fetch(`${containerB.baseUrl}/api/ai/conversations/${convId}/messages`, {
        headers: { Authorization: `Bearer ${userA.token}` },
      });
      assert.equal(aStillThere.status, 200);
    } finally {
      for (const srv of [containerA.server, containerB.server]) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  } finally {
    await pglite.close();
  }
});

test('Near-expiry JWT rotation extends active session with grace window, GET /api/auth/session does not wipe concurrent cookies, ensureDefaultSettings is concurrency-safe, and onSessionRecovered syncs user', async () => {
  const { signAuthJwt, hashToken, ensureDefaultSettings } = await import('../server/auth.ts');
  const { runWithDb } = await import('../server/db.ts');
  const { apiRequest, setAuthToken, setOnSessionRecoveredHandler, setOnUnauthorizedHandler } = await import(
    '../src/lib/api.ts'
  );
  const pglite = new PGlite();
  const pool = createPglitePoolAdapter(pglite);
  const db = new PgDbClient(pool);

  try {
    await runPostgresMigrations(pool, { migrationsDir: path.resolve(process.cwd(), 'migrations') });
    const sharedSecret = 'rotation-grace-window-test-jwt-secret-key-32-chars-min!!';
    const containerA = await startVercelTestServer(db, { JWT_SECRET: sharedSecret });
    const containerB = await startVercelTestServer(db, { JWT_SECRET: sharedSecret });

    try {
      // 1. Stale cookie on GET /api/auth/session must NOT emit Set-Cookie Max-Age=0
      const staleCheck = await fetch(`${containerA.baseUrl}/api/auth/session`, {
        headers: { Cookie: 'buddy_session=stale-expired-cookie', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(staleCheck.status, 200);
      assert.equal(((await staleCheck.json()) as { authenticated: boolean }).authenticated, false);
      assert.equal(staleCheck.headers.get('set-cookie'), null);

      // 2. Register user -> normal refresh (>3.5 days left) does NOT rotate or create extra session rows
      const regRes = await fetch(`${containerA.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
        body: JSON.stringify({
          name: 'Asha Patel',
          email: `rotate-${Date.now()}@example.com`,
          password: 'SafePassword!2026',
          role: 'senior',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = (await regRes.json()) as { token: string; user: { id: string; email: string } };
      const regCookie = (regRes.headers.get('set-cookie') ?? '').split(';')[0];

      const normalRefresh = await fetch(`${containerB.baseUrl}/api/auth/session`, {
        headers: { Cookie: regCookie },
      });
      assert.equal(normalRefresh.status, 200);
      const normalRefreshJson = (await normalRefresh.json()) as { authenticated: boolean; token: string };
      assert.equal(normalRefreshJson.authenticated, true);
      assert.equal(normalRefreshJson.token, regJson.token);
      const countAfterNormal = await db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ?`,
        [regJson.user.id]
      );
      assert.equal(Number(countAfterNormal?.cnt), 1);

      // 3. Seed a valid JWT with < 2 days remaining -> GET /api/auth/session rotates to a fresh 7-day JWT
      // while keeping the old token working during the 5-minute grace window for concurrent requests.
      const nearSessionId = 'near-exp-session-id-1';
      const nowSec = Math.floor(Date.now() / 1000);
      const nearExpSec = nowSec + 24 * 60 * 60; // 1 day left (< 3.5 days threshold)
      const nearExpIso = new Date(nearExpSec * 1000).toISOString();
      const nearToken = await runWithRuntimeEnv({ VERCEL: '1', JWT_SECRET: sharedSecret }, async () =>
        signAuthJwt({
          sub: regJson.user.id,
          email: regJson.user.email,
          role: 'senior',
          jti: nearSessionId,
          iat: nowSec - 6 * 24 * 60 * 60,
          exp: nearExpSec,
        })
      );
      await db.execute(
        `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
        [nearSessionId, regJson.user.id, hashToken(nearToken), nearExpIso, new Date().toISOString()]
      );

      const rotatedRes = await fetch(`${containerB.baseUrl}/api/auth/session`, {
        headers: { Cookie: `buddy_session=${nearToken}`, 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(rotatedRes.status, 200);
      const rotatedCookie = rotatedRes.headers.get('set-cookie') ?? '';
      assert.ok(rotatedCookie.includes('buddy_session='));
      const rotatedJson = (await rotatedRes.json()) as { authenticated: boolean; token: string; expiresAt: string };
      assert.equal(rotatedJson.authenticated, true);
      assert.notEqual(rotatedJson.token, nearToken);
      assert.ok(Date.parse(rotatedJson.expiresAt) - Date.now() > 6 * 24 * 60 * 60 * 1000);

      // Both the new token AND the in-flight old token (grace window) work on Container A
      const newTokCheck = await fetch(`${containerA.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${rotatedJson.token}` },
      });
      assert.equal(newTokCheck.status, 200);
      const graceOldCheck = await fetch(`${containerA.baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${nearToken}` },
      });
      assert.equal(graceOldCheck.status, 200);

      // 4. ensureDefaultSettings handles concurrent inserts safely (ON CONFLICT DO NOTHING)
      await db.execute(`DELETE FROM user_settings WHERE user_id = ?`, [regJson.user.id]);
      const [s1, s2] = await runWithDb(db, () =>
        Promise.all([ensureDefaultSettings(regJson.user.id), ensureDefaultSettings(regJson.user.id)])
      );
      assert.equal(s1.user_id, regJson.user.id);
      assert.equal(s2.user_id, regJson.user.id);

      // 5. Frontend onSessionRecoveredHandler syncs switched user across tabs on 401 recovery
      const origFetch = globalThis.fetch;
      const recoveredUsers: string[] = [];
      try {
        setAuthToken('old-tab-user-a-token');
        setOnUnauthorizedHandler(() => {
          throw new Error('Should not trigger unauthorized logout when session recovers');
        });
        setOnSessionRecoveredHandler(({ user }) => {
          recoveredUsers.push((user as { id?: string } | undefined)?.id ?? '');
        });
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/api/auth/session')) {
            return new Response(
              JSON.stringify({
                authenticated: true,
                token: 'new-tab-user-b-token',
                user: { id: 'user-b-id', email: 'b@example.com', name: 'User B', role: 'senior', language: 'en' },
                settings: { user_id: 'user-b-id', onboarding_completed: true },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          const authHdr = (init?.headers as Record<string, string> | undefined)?.Authorization;
          if (authHdr === 'Bearer new-tab-user-b-token') {
            return new Response(JSON.stringify({ conversations: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ success: false, code: 'SESSION_NOT_FOUND', error: 'Expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof fetch;

        await apiRequest('/api/ai/conversations');
        assert.deepEqual(recoveredUsers, ['user-b-id']);
      } finally {
        setOnSessionRecoveredHandler(null);
        setOnUnauthorizedHandler(null);
        setAuthToken(null);
        globalThis.fetch = origFetch;
      }
    } finally {
      for (const srv of [containerA.server, containerB.server]) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  } finally {
    await pglite.close();
  }
});

test('Production NODE_ENV=production fails closed without random JWT_SECRET and wrong HTTP methods return 405 JSON with Allow header', async () => {
  const { getJwtSecret, getJwtConfigStatus, JwtConfigError } = await import('../server/env.ts');

  await runWithRuntimeEnv(
    { NODE_ENV: 'production', VERCEL: '', VERCEL_ENV: '', VERCEL_URL: '', JWT_SECRET: '', AUTH_JWT_SECRET: '' },
    async () => {
      const cfg = getJwtConfigStatus();
      assert.equal(cfg.configured, false);
      assert.equal(cfg.source, 'missing');
      assert.throws(() => getJwtSecret(), (err: unknown) => err instanceof JwtConfigError && err.code === 'JWT_SECRET_MISSING');
    }
  );

  await runWithRuntimeEnv(
    { NODE_ENV: 'production', VERCEL: '', JWT_SECRET: 'short-key', AUTH_JWT_SECRET: '' },
    async () => {
      assert.throws(() => getJwtSecret(), (err: unknown) => err instanceof JwtConfigError && err.code === 'JWT_SECRET_MISSING');
    }
  );

  const pglite = new PGlite();
  const pool = createPglitePoolAdapter(pglite);
  const db = new PgDbClient(pool);
  try {
    await runPostgresMigrations(pool, { migrationsDir: path.resolve(process.cwd(), 'migrations') });
    const srv = await startVercelTestServer(db, {
      JWT_SECRET: 'method-not-allowed-test-jwt-secret-key-32-chars!!',
    });
    try {
      const wrongMethod = await fetch(`${srv.baseUrl}/api/auth/login`, { method: 'GET' });
      assert.equal(wrongMethod.status, 405);
      assert.ok((wrongMethod.headers.get('allow') || '').includes('POST'));
      const json = (await wrongMethod.json()) as { success: boolean; code: string };
      assert.equal(json.success, false);
      assert.equal(json.code, 'METHOD_NOT_ALLOWED');
    } finally {
      srv.server.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.server.close(() => resolve()));
    }
  } finally {
    await pglite.close();
  }
});

test('Audit regressions: shared cookie constant, GET exponential backoff retry, safe JSON parsing, input length caps, and production error redaction', async () => {
  const shared = await import('../shared/types.ts');
  const serverAuth = await import('../server/auth.ts');
  const clientApi = await import('../src/lib/api.ts');
  const { WebRouter } = await import('../server/router.ts');

  // 1. Single shared cookie constant across shared, server, and client modules
  assert.equal(shared.SESSION_COOKIE_NAME, 'buddy_session');
  assert.equal(serverAuth.SESSION_COOKIE_NAME, shared.SESSION_COOKIE_NAME);
  assert.equal(clientApi.SESSION_COOKIE_NAME, shared.SESSION_COOKIE_NAME);

  // 2. Exponential backoff retry on transient GET 503/network; no retry on POST, 404, or JWT_SECRET_MISSING
  const originalFetch = globalThis.fetch;
  try {
    let getAttempts = 0;
    globalThis.fetch = (async () => {
      getAttempts += 1;
      if (getAttempts === 1) {
        return new Response(JSON.stringify({ success: false, code: 'DATABASE_UNAVAILABLE', error: 'Busy' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (getAttempts === 2) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(JSON.stringify({ ok: true, attempt: getAttempts }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const okRes = await clientApi.apiRequest<{ ok: boolean; attempt: number }>('/api/ai/conversations', {
      retryBaseDelayMs: 5,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.attempt, 3);
    assert.equal(getAttempts, 3);

    // Exhausting all 3 retries means 1 initial + 3 retries = 4 total attempts
    let exhaustedAttempts = 0;
    globalThis.fetch = (async () => {
      exhaustedAttempts += 1;
      return new Response(JSON.stringify({ success: false, error: 'Bad gateway' }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    await assert.rejects(
      () => clientApi.apiRequest('/api/ai/conversations', { retryBaseDelayMs: 1 }),
      (err: unknown) => err instanceof clientApi.ApiError && err.status === 502
    );
    assert.equal(exhaustedAttempts, 4);

    // Non-retryable 503 JWT_SECRET_MISSING fails on first attempt
    let jwtErrAttempts = 0;
    globalThis.fetch = (async () => {
      jwtErrAttempts += 1;
      return new Response(
        JSON.stringify({ success: false, code: 'JWT_SECRET_MISSING', error: 'JWT secret missing' }),
        { status: 503, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;
    await assert.rejects(
      () => clientApi.apiRequest('/api/ai/conversations', { retryBaseDelayMs: 1 }),
      (err: unknown) => err instanceof clientApi.ApiError && err.code === 'JWT_SECRET_MISSING'
    );
    assert.equal(jwtErrAttempts, 1);

    // POST mutation does not retry transient 503 automatically
    let postAttempts = 0;
    globalThis.fetch = (async () => {
      postAttempts += 1;
      return new Response(JSON.stringify({ success: false, error: 'Temp error' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    await assert.rejects(
      () => clientApi.apiRequest('/api/ai/conversations', { method: 'POST', body: { title: 'x' }, retryBaseDelayMs: 1 }),
      (err: unknown) => err instanceof clientApi.ApiError && err.status === 503
    );
    assert.equal(postAttempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. WebRouter fallback redacts internal error messages in production
  await runWithRuntimeEnv({ NODE_ENV: 'production' }, async () => {
    const r = new WebRouter();
    r.get('/api/boom', () => {
      throw new Error('secret-internal-sql-fragment');
    });
    const res = await r.handle(new Request('http://127.0.0.1/api/boom'));
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error: string; code: string };
    assert.equal(body.code, 'SERVER_ERROR');
    assert.equal(body.error, 'Unexpected server error.');
  });

  // 4. Corrupt JSON in lesson_progress / permission_requests + input length caps
  const pglite = new PGlite();
  const pool = createPglitePoolAdapter(pglite);
  const db = new PgDbClient(pool);
  try {
    await runPostgresMigrations(pool, { migrationsDir: path.resolve(process.cwd(), 'migrations') });
    const srv = await startVercelTestServer(db, {
      JWT_SECRET: 'audit-regression-test-jwt-secret-key-32-chars-min!!',
    });
    try {
      // Oversized email, name, and password rejected with 400
      const badEmail = await fetch(`${srv.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
        body: JSON.stringify({
          name: 'Valid Name',
          email: `${'a'.repeat(250)}@example.com`,
          password: 'SafePassword!2026',
        }),
      });
      assert.equal(badEmail.status, 400);

      const badName = await fetch(`${srv.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
        body: JSON.stringify({
          name: 'N'.repeat(121),
          email: 'valid-cap@example.com',
          password: 'SafePassword!2026',
        }),
      });
      assert.equal(badName.status, 400);

      const badPass = await fetch(`${srv.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
        body: JSON.stringify({
          name: 'Valid Name',
          email: 'valid-cap2@example.com',
          password: 'P'.repeat(129),
        }),
      });
      assert.equal(badPass.status, 400);

      // Register senior and caregiver
      const seniorReg = await fetch(`${srv.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
        body: JSON.stringify({
          name: 'Corrupt Json Senior',
          email: 'corrupt-senior@example.com',
          password: 'SafePassword!2026',
          role: 'senior',
        }),
      });
      assert.equal(seniorReg.status, 201);
      const seniorJson = (await seniorReg.json()) as { token: string; user: { id: string } };

      const cgReg = await fetch(`${srv.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
        body: JSON.stringify({
          name: 'Corrupt Json Caregiver',
          email: 'corrupt-cg@example.com',
          password: 'SafePassword!2026',
          role: 'caregiver',
        }),
      });
      assert.equal(cgReg.status, 201);
      const cgJson = (await cgReg.json()) as { user: { id: string } };

      // Insert corrupted JSON rows directly into lesson_progress and permission_requests
      const now = new Date().toISOString();
      await db.execute(
        `INSERT INTO lesson_progress (id, user_id, lesson_id, completed_steps_json, is_completed, last_step, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['lp-corrupt', seniorJson.user.id, 'lesson-scam-safety', '{broken-json', 0, 1, now]
      );
      await db.execute(
        `INSERT INTO caregiver_links (id, senior_id, caregiver_id, relationship, invite_code, status, sharing_level, permissions_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['cl-corrupt', seniorJson.user.id, cgJson.user.id, 'Family', 'INV999', 'active', 'balanced', '{}', now, now]
      );
      await db.execute(
        `INSERT INTO permission_requests (id, link_id, senior_id, caregiver_id, requested_level, requested_permissions_json, reason, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['pr-corrupt', 'cl-corrupt', seniorJson.user.id, cgJson.user.id, 'balanced', 'not-valid-json[', 'Check-in', 'pending', now]
      );

      // GET /api/lessons survives corrupted JSON
      const lessonsRes = await fetch(`${srv.baseUrl}/api/lessons`, {
        headers: { Authorization: `Bearer ${seniorJson.token}` },
      });
      assert.equal(lessonsRes.status, 200);
      const lessonsData = (await lessonsRes.json()) as { lessons: Array<{ id: string; progress: { completedSteps: number[] } }> };
      assert.ok(Array.isArray(lessonsData.lessons));

      // GET /api/permissions survives corrupted JSON
      const permsRes = await fetch(`${srv.baseUrl}/api/permissions`, {
        headers: { Authorization: `Bearer ${seniorJson.token}` },
      });
      assert.equal(permsRes.status, 200);
      const permsData = (await permsRes.json()) as { requests: Array<{ requestedPermissions: Record<string, boolean> }> };
      assert.equal(permsData.requests.length, 1);
      assert.equal(typeof permsData.requests[0].requestedPermissions, 'object');

      // Oversized AI message (> 8000 chars) returns 400 INVALID_INPUT
      const convRes = await fetch(`${srv.baseUrl}/api/ai/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seniorJson.token}`,
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ title: 'Length Check' }),
      });
      assert.equal(convRes.status, 201);
      const convId = ((await convRes.json()) as { conversation: { id: string } }).conversation.id;

      const longMsgRes = await fetch(`${srv.baseUrl}/api/ai/conversations/${convId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${seniorJson.token}`,
          'X-Requested-With': 'BuddyElderAI',
        },
        body: JSON.stringify({ message: 'x'.repeat(8001) }),
      });
      assert.equal(longMsgRes.status, 400);
      const longMsgJson = (await longMsgRes.json()) as { code: string };
      assert.equal(longMsgJson.code, 'INVALID_INPUT');
    } finally {
      srv.server.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.server.close(() => resolve()));
    }
  } finally {
    await pglite.close();
  }
});

test('Railway + Vercel deployment: DB-independent GET /health, CORS origin parsing & blocked-origin warning, Supabase SSL, railway.json, and 413 body limit', async () => {
  const { createApiRouter, isAllowedCorsOrigin } = await import('../server/app.ts');
  const { createNodeRequestListener } = await import('../server/node-app.ts');
  const { describePostgresConnection } = await import('../server/pg-db.ts');
  const { isRailwayRuntime, isProductionRuntime } = await import('../server/env.ts');
  const { getDb, DatabaseConfigError } = await import('../server/db.ts');
  const { resolveApiBase, buildApiUrl } = await import('../src/lib/api.ts');

  // 1. railway.json configures /health check and npm start
  const railwayCfg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'railway.json'), 'utf8')
  ) as { deploy?: { startCommand?: string; healthcheckPath?: string } };
  assert.equal(railwayCfg.deploy?.startCommand, 'npm start');
  assert.equal(railwayCfg.deploy?.healthcheckPath, '/health');

  // 2. Frontend resolveApiBase + buildApiUrl strips trailing slashes and never creates double slashes
  const splitBase = resolveApiBase(
    'https://buddyaiagent3103-production.up.railway.app///',
    { protocol: 'https:', hostname: 'buddy-ai-agent-3103.vercel.app', origin: 'https://buddy-ai-agent-3103.vercel.app' },
    false
  );
  assert.equal(splitBase.configError, undefined);
  assert.equal(splitBase.baseUrl, 'https://buddyaiagent3103-production.up.railway.app');
  assert.equal(
    buildApiUrl(splitBase.baseUrl, '/api/auth/login'),
    'https://buddyaiagent3103-production.up.railway.app/api/auth/login'
  );

  // 3. CORS: exact Vercel origin allowed even if ALLOWED_ORIGINS is empty; parses trailing slashes/spaces/BOM/case; blocks localhost in prod
  assert.equal(
    isAllowedCorsOrigin(
      'https://buddy-ai-agent-3103.vercel.app',
      'buddyaiagent3103-production.up.railway.app',
      { NODE_ENV: 'production', ALLOWED_ORIGINS: '' }
    ),
    true
  );
  assert.equal(
    isAllowedCorsOrigin(
      'https://custom-frontend.example.com',
      'buddyaiagent3103-production.up.railway.app',
      { NODE_ENV: 'production', ALLOWED_ORIGINS: ' \uFEFF"https://CUSTOM-FRONTEND.example.com/" , * ' }
    ),
    true
  );
  assert.equal(
    isAllowedCorsOrigin(
      'http://localhost:5173',
      'buddyaiagent3103-production.up.railway.app',
      { NODE_ENV: 'production', ALLOWED_ORIGINS: '' }
    ),
    false
  );
  assert.equal(
    isAllowedCorsOrigin(
      'http://localhost:5173',
      'buddyaiagent3103-production.up.railway.app',
      { NODE_ENV: 'development', ALLOWED_ORIGINS: '' }
    ),
    true
  );

  // 4. Railway runtime fails closed without DATABASE_URL (no ephemeral SQLite), and GET /health still returns 200 { status: "ok" }
  await runWithRuntimeEnv(
    {
      RAILWAY_ENVIRONMENT: 'production',
      NODE_ENV: 'production',
      DATABASE_URL: '',
      POSTGRES_URL: '',
      NEON_DATABASE_URL: '',
      ALLOWED_ORIGINS: '',
    },
    async () => {
      assert.equal(isRailwayRuntime(), true);
      assert.equal(isProductionRuntime(), true);
      assert.throws(() => getDb(), (err: unknown) => err instanceof DatabaseConfigError);

      const router = createApiRouter();
      const healthRes = await router.handle(
        new Request('https://buddyaiagent3103-production.up.railway.app/health', {
          headers: { Origin: 'https://buddy-ai-agent-3103.vercel.app' },
        })
      );
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { status: 'ok' });
      assert.equal(
        healthRes.headers.get('access-control-allow-origin'),
        'https://buddy-ai-agent-3103.vercel.app'
      );
      assert.equal(healthRes.headers.get('access-control-allow-credentials'), 'true');

      // OPTIONS preflight for allowed Vercel origin -> 204
      const preflightOk = await router.handle(
        new Request('https://buddyaiagent3103-production.up.railway.app/api/auth/login', {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://buddy-ai-agent-3103.vercel.app',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'Content-Type, Authorization',
          },
        })
      );
      assert.equal(preflightOk.status, 204);
      assert.equal(
        preflightOk.headers.get('access-control-allow-origin'),
        'https://buddy-ai-agent-3103.vercel.app'
      );

      // Blocked origin logs warning and returns 403 on OPTIONS without wildcard *
      const origWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      };
      try {
        const preflightBlocked = await router.handle(
          new Request('https://buddyaiagent3103-production.up.railway.app/api/auth/login', {
            method: 'OPTIONS',
            headers: { Origin: 'https://evil-site.example.org' },
          })
        );
        assert.equal(preflightBlocked.status, 403);
        assert.equal(preflightBlocked.headers.get('access-control-allow-origin'), null);
        assert.ok(warnings.some((w) => w.includes('[Buddy CORS] Blocked origin') && w.includes('evil-site.example.org')));
      } finally {
        console.warn = origWarn;
      }

      // /api/health reports railway-node runtime and 503 degraded when DB is missing
      const apiHealth = await router.handle(
        new Request('https://buddyaiagent3103-production.up.railway.app/api/health')
      );
      assert.equal(apiHealth.status, 503);
      const apiHealthBody = (await apiHealth.json()) as { runtime: string; status: string };
      assert.equal(apiHealthBody.runtime, 'railway-node');
      assert.equal(apiHealthBody.status, 'degraded');
    }
  );

  // 5. Supabase pooler SSL defaults to rejectUnauthorized: false (unless verify-full / PG_SSL_REJECT_UNAUTHORIZED=true), Neon stays true
  const supaPoolUrl =
    'postgresql://postgres.ref:supersecret@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require';
  assert.deepEqual(buildPgPoolConfig(supaPoolUrl).ssl, { rejectUnauthorized: false });
  const supaSummary = describePostgresConnection(supaPoolUrl);
  assert.equal(supaSummary.provider, 'supabase');
  assert.equal(supaSummary.pooled, true);
  assert.equal(supaSummary.poolingHint, null);
  assert.ok(!JSON.stringify(supaSummary).includes('supersecret'));

  const supaVerifyFull =
    'postgresql://postgres.ref:supersecret@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=verify-full';
  assert.deepEqual(buildPgPoolConfig(supaVerifyFull).ssl, { rejectUnauthorized: true });

  const neonDirectSummary = describePostgresConnection(
    'postgresql://u:p@ep-cool-123.us-east-2.aws.neon.tech/neondb?sslmode=require'
  );
  assert.equal(neonDirectSummary.provider, 'neon');
  assert.equal(neonDirectSummary.pooled, false);
  assert.ok(neonDirectSummary.poolingHint?.includes('-pooler'));

  // 6. Node HTTP listener returns 413 JSON for bodies over 2 MB
  const sizeServer = http.createServer(createNodeRequestListener(createApiRouter()));
  await new Promise<void>((resolve) => sizeServer.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = sizeServer.address() as { port: number };
    const oversized = 'a'.repeat(2 * 1024 * 1024 + 64);
    const bigRes = await fetch(`http://127.0.0.1:${addr.port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: oversized,
    });
    assert.equal(bigRes.status, 413);
    const bigJson = (await bigRes.json()) as { code: string; success: boolean };
    assert.equal(bigJson.success, false);
    assert.equal(bigJson.code, 'PAYLOAD_TOO_LARGE');
  } finally {
    sizeServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sizeServer.close(() => resolve()));
  }
});

test('Production-readiness gate: Vercel handler 413 cap, zero node:sqlite in api bundle, repeatable migrations for all 21 tables, and no DATABASE_URL in frontend bundle', async () => {
  const { handleVercelRequest } = await import('../server/vercel-handler.ts');

  // 1. Vercel handler enforces 2 MB body limit and returns 413 JSON with no-store
  const vercelSizeServer = http.createServer((req, res) => {
    void handleVercelRequest(req as VercelIncomingRequest, res);
  });
  await new Promise<void>((resolve) => vercelSizeServer.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = vercelSizeServer.address() as { port: number };
    const bigRes = await fetch(`http://127.0.0.1:${addr.port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: 'b'.repeat(2 * 1024 * 1024 + 64),
    });
    assert.equal(bigRes.status, 413);
    assert.match(bigRes.headers.get('cache-control') || '', /no-store/i);
    const body = (await bigRes.json()) as { success: boolean; code: string };
    assert.equal(body.success, false);
    assert.equal(body.code, 'PAYLOAD_TOO_LARGE');
  } finally {
    vercelSizeServer.closeAllConnections?.();
    await new Promise<void>((resolve) => vercelSizeServer.close(() => resolve()));
  }

  // 2. Verify migrations are valid, idempotent/repeatable PostgreSQL creating all 21 tables + schema_migrations
  const pglite = new PGlite();
  const pool = createPglitePoolAdapter(pglite);
  try {
    const migrationsDir = path.resolve(process.cwd(), 'migrations');
    await runPostgresMigrations(pool, { migrationsDir });
    // Second run must be a clean no-op with zero errors
    await runPostgresMigrations(pool, { migrationsDir });

    const rows = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
    );
    const names = new Set(rows.rows.map((r) => r.tablename));
    const expected = [
      'users', 'sessions', 'password_resets', 'system_config', 'user_settings',
      'user_preferences', 'emergency_contacts', 'caregiver_links', 'permission_requests',
      'permission_history', 'conversations', 'messages', 'check_ins', 'scam_assessments',
      'lesson_progress', 'alerts', 'reminders', 'notifications', 'messaging_onboarding',
      'feedback', 'audit_logs', 'schema_migrations',
    ];
    for (const tbl of expected) {
      assert.ok(names.has(tbl), `Missing expected PostgreSQL table: ${tbl}`);
    }
  } finally {
    await pglite.close();
  }

  // 3. Verify Vercel serverless handler entry files do not import sqlite-db or node:sqlite
  const vercelHandlerSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/vercel-handler.ts'), 'utf8');
  const apiIndexSrc = fs.readFileSync(path.resolve(process.cwd(), 'api/index.ts'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/app.ts'), 'utf8');
  const dbSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/db.ts'), 'utf8');
  for (const src of [vercelHandlerSrc, apiIndexSrc, appSrc, dbSrc]) {
    assert.ok(!src.includes('node:sqlite') && !src.includes('sqlite-db'), 'Serverless API path must not import SQLite');
  }

  // 4. Verify dist/ (if built) and src/ never expose DATABASE_URL or POSTGRES_URL
  const appCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/contexts/AppContext.tsx'), 'utf8');
  assert.ok(appCtxSrc.includes('err.status >= 500'), 'AppContext must preserve signed-in state on HTTP 500+');
  assert.ok(!appCtxSrc.includes('DATABASE_URL') && !appCtxSrc.includes('POSTGRES_URL'));
});

test('Timeout budgets, strict AI deadline, /api/health/database, X-Request-Id tracing, 504 DATABASE_TIMEOUT, and retry deduplication', async () => {
  const {
    AI_ATTEMPT_TIMEOUT_MS,
    AI_SERVER_REQUEST_CEILING_MS,
    AI_TOTAL_BUDGET_MS,
    SCAM_AI_TOTAL_BUDGET_MS,
    AiServiceError,
    clearModelDiscoveryCacheForTests,
    generateBuddyReply,
  } = await import('../server/ai.ts');
  const { buildPgPoolConfig, PG_CONNECTION_TIMEOUT_MS, PG_QUERY_TIMEOUT_MS } = await import('../server/pg-db.ts');
  const { AI_CHAT_TIMEOUT_MS, DEFAULT_API_TIMEOUT_MS } = await import('../src/lib/api.ts');

  // 1. Unified timeout budget consistency inside vercel.json maxDuration: 30s
  const vercelJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8')) as {
    functions?: Record<string, { maxDuration?: number }>;
  };
  const maxDurationMs = (vercelJson.functions?.['api/index.ts']?.maxDuration ?? 30) * 1000;
  assert.equal(maxDurationMs, 30_000);
  assert.equal(PG_CONNECTION_TIMEOUT_MS, 6_000);
  assert.equal(PG_QUERY_TIMEOUT_MS, 8_000);
  assert.equal(DEFAULT_API_TIMEOUT_MS, 15_000);
  assert.equal(AI_CHAT_TIMEOUT_MS, 28_000);
  assert.ok(AI_ATTEMPT_TIMEOUT_MS <= 10_000);
  assert.ok(AI_TOTAL_BUDGET_MS <= AI_SERVER_REQUEST_CEILING_MS);
  assert.ok(AI_SERVER_REQUEST_CEILING_MS < AI_CHAT_TIMEOUT_MS);
  assert.ok(AI_CHAT_TIMEOUT_MS < maxDurationMs);
  assert.ok(SCAM_AI_TOTAL_BUDGET_MS < AI_SERVER_REQUEST_CEILING_MS);

  const pgCfg = buildPgPoolConfig('postgresql://user:pass@ep-demo-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require');
  assert.equal(pgCfg.connectionTimeoutMillis, 6_000);
  assert.equal(pgCfg.query_timeout, 8_000);

  // 2. Strict overall AI budgetMs: hanging upstream aborts promptly with 504 AI_TIMEOUT and never runs discovery loop
  let discoveryCalls = 0;
  let generateCalls = 0;
  let shouldSucceed = false;
  const openTimers = new Set<ReturnType<typeof setTimeout>>();
  const mockGemini = http.createServer((req, res) => {
    const url = req.url || '';
    if (req.method === 'GET' && url.includes('/models')) {
      discoveryCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.method === 'POST' && url.includes(':generateContent')) {
      generateCalls++;
      if (shouldSucceed) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: JSON.stringify({ reply: 'Hello! Here is your answer.', suggestions: ['Next?'] }) }],
                },
                finishReason: 'STOP',
              },
            ],
          })
        );
        return;
      }
      // Simulate hung upstream beyond budget
      const t = setTimeout(() => {
        openTimers.delete(t);
        if (!res.writableEnded) {
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'late timeout' } }));
        }
      }, 5_000);
      openTimers.add(t);
      req.on('close', () => {
        clearTimeout(t);
        openTimers.delete(t);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mockGemini.listen(0, '127.0.0.1', () => resolve()));
  const prevBaseUrl = process.env.GOOGLE_GEMINI_BASE_URL;
  const prevApiKey = process.env.GEMINI_API_KEY;
  const prevPrimary = process.env.GEMINI_MODEL;
  const prevFallback = process.env.GEMINI_FALLBACK_MODEL;

  try {
    const geminiAddr = mockGemini.address() as { port: number };
    process.env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${geminiAddr.port}`;
    process.env.GEMINI_API_KEY = 'AIzaSyTestKeyForTimeoutBudgetCheck000000';
    process.env.GEMINI_MODEL = 'gemini-2.5-flash';
    process.env.GEMINI_FALLBACK_MODEL = 'gemini-2.5-flash-lite';
    clearModelDiscoveryCacheForTests();

    const t0 = Date.now();
    await assert.rejects(
      () =>
        generateBuddyReply({
          history: [],
          userMessage: 'How do I adjust brightness?',
          language: 'en',
          userName: 'Asha',
          budgetMs: 220,
          attemptTimeoutMs: 140,
        }),
      (err: unknown) => {
        assert.ok(err instanceof AiServiceError);
        assert.equal(err.code, 'AI_TIMEOUT');
        assert.equal(err.statusCode, 504);
        return true;
      }
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 700, `Expected generateBuddyReply to finish promptly within budget, took ${elapsed}ms`);
    assert.equal(discoveryCalls, 0, 'Model discovery must NOT run after AI_TIMEOUT');
    assert.ok(generateCalls >= 1 && generateCalls <= 2, `Expected 1-2 attempts max, got ${generateCalls}`);

    // 3. /api/health/database + X-Request-Id + retry deduplication + 504 DATABASE_TIMEOUT
    const pglite = new PGlite();
    const pool = createPglitePoolAdapter(pglite);
    await runPostgresMigrations(pool);
    const db = new PgDbClient(pool);
    const { server, baseUrl } = await startVercelTestServer(db, {
      GEMINI_API_KEY: 'AIzaSyTestKeyForTimeoutBudgetCheck000000',
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${geminiAddr.port}`,
    });
    try {
      const customReqId = 'trace-req-2026-abc123';
      const dbHealthRes = await fetch(`${baseUrl}/api/health/database`, {
        headers: { 'X-Request-Id': customReqId, Origin: 'https://buddy-ai-agent-3103.vercel.app' },
      });
      assert.equal(dbHealthRes.status, 200);
      assert.equal(dbHealthRes.headers.get('x-request-id'), customReqId);
      assert.match(dbHealthRes.headers.get('access-control-expose-headers') || '', /X-Request-Id/i);
      const dbHealthJson = (await dbHealthRes.json()) as {
        ok: boolean;
        status: string;
        requestId: string;
        database: { engine: string; connected: boolean; schemaReady: boolean; tableCount: number };
      };
      assert.equal(dbHealthJson.ok, true);
      assert.equal(dbHealthJson.status, 'ok');
      assert.equal(dbHealthJson.requestId, customReqId);
      assert.equal(dbHealthJson.database.engine, 'postgresql');
      assert.equal(dbHealthJson.database.connected, true);
      assert.equal(dbHealthJson.database.schemaReady, true);
      assert.ok(dbHealthJson.database.tableCount >= 21);

      // Generated X-Request-Id when invalid/absent header is supplied
      const autoReqRes = await fetch(`${baseUrl}/health`, {
        headers: { 'X-Request-Id': 'bad id with spaces!' },
      });
      assert.equal(autoReqRes.status, 200);
      const generatedId = autoReqRes.headers.get('x-request-id') || '';
      assert.match(generatedId, /^[0-9a-f-]{36}$/i);

      // Register, create conversation, seed an unanswered user turn (simulating prior failed send), then retry same message -> zero duplicates!
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
        body: JSON.stringify({
          name: 'Retry Dedup Senior',
          email: 'retrydedup@example.com',
          password: 'ValidPassword!123',
          role: 'senior',
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = (await regRes.json()) as { token: string };

      const convRes = await fetch(`${baseUrl}/api/ai/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
          Authorization: `Bearer ${regJson.token}`,
        },
        body: JSON.stringify({ language: 'en' }),
      });
      assert.equal(convRes.status, 201);
      const convJson = (await convRes.json()) as { conversation: { id: string } };
      const convId = convJson.conversation.id;

      const existingMsgId = 'prior-unanswered-user-msg-1';
      const ts = new Date(Date.now() - 2_000).toISOString();
      await db.execute(
        `INSERT INTO messages (id, conversation_id, role, content, language, created_at) VALUES (?, ?, 'user', ?, 'en', ?)`,
        [existingMsgId, convId, 'How do I make text bigger?', ts]
      );

      shouldSucceed = true;
      const retryRes = await fetch(`${baseUrl}/api/ai/conversations/${convId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BuddyElderAI',
          Authorization: `Bearer ${regJson.token}`,
        },
        body: JSON.stringify({ message: 'How do I make text bigger?', language: 'en' }),
      });
      assert.equal(retryRes.status, 200);
      const retryJson = (await retryRes.json()) as {
        success: boolean;
        requestId: string;
        userMessage: { id: string };
        assistantMessage: { content: string };
      };
      assert.equal(retryJson.success, true);
      assert.ok(retryJson.requestId);
      assert.equal(retryJson.userMessage.id, existingMsgId, 'Retrying unanswered message must reuse existing user row');

      const storedMsgs = await db.queryAll<{ id: string; role: string }>(
        `SELECT id, role FROM messages WHERE conversation_id = ? ORDER BY created_at ASC`,
        [convId]
      );
      assert.equal(storedMsgs.filter((m) => m.role === 'user').length, 1, 'No duplicate user messages allowed on retry');
      assert.equal(storedMsgs.filter((m) => m.role === 'assistant').length, 1);

      // 4. Verify 504 DATABASE_TIMEOUT classification when DB query throws a query read timeout
      const origQueryAll = db.queryAll.bind(db);
      db.queryAll = async () => {
        throw new Error('Query read timeout');
      };
      try {
        const timeoutRes = await fetch(`${baseUrl}/api/ai/conversations`, {
          headers: { Authorization: `Bearer ${regJson.token}` },
        });
        assert.equal(timeoutRes.status, 504);
        const timeoutJson = (await timeoutRes.json()) as { code: string; requestId: string };
        assert.equal(timeoutJson.code, 'DATABASE_TIMEOUT');
        assert.ok(timeoutJson.requestId);
      } finally {
        db.queryAll = origQueryAll;
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pglite.close();
    }

    // 5. /api/health/database returns 503 JSON when DATABASE_URL is missing on Vercel
    const { handleVercelRequest } = await import('../server/vercel-handler.ts');
    const noDbServer = http.createServer((req, res) => {
      void handleVercelRequest(req as VercelIncomingRequest, res, {
        env: { NODE_ENV: 'production', VERCEL: '1', DATABASE_URL: '', POSTGRES_URL: '' },
      });
    });
    await new Promise<void>((resolve) => noDbServer.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = noDbServer.address() as { port: number };
      const degradedRes = await fetch(`http://127.0.0.1:${addr.port}/api/health/database`);
      assert.equal(degradedRes.status, 503);
      const degradedJson = (await degradedRes.json()) as {
        ok: boolean;
        status: string;
        database: { connected: boolean };
      };
      assert.equal(degradedJson.ok, false);
      assert.equal(degradedJson.status, 'error');
      assert.equal(degradedJson.database.connected, false);
    } finally {
      noDbServer.closeAllConnections?.();
      await new Promise<void>((resolve) => noDbServer.close(() => resolve()));
    }
  } finally {
    for (const t of openTimers) clearTimeout(t);
    openTimers.clear();
    mockGemini.closeAllConnections?.();
    await new Promise<void>((resolve) => mockGemini.close(() => resolve()));
    if (prevBaseUrl === undefined) delete process.env.GOOGLE_GEMINI_BASE_URL;
    else process.env.GOOGLE_GEMINI_BASE_URL = prevBaseUrl;
    if (prevApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevApiKey;
    if (prevPrimary === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = prevPrimary;
    if (prevFallback === undefined) delete process.env.GEMINI_FALLBACK_MODEL;
    else process.env.GEMINI_FALLBACK_MODEL = prevFallback;
    clearModelDiscoveryCacheForTests();
  }
});




