import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  applySqlFileToD1,
  collectSqliteTableCounts,
  compareRowCounts,
  exportSqliteToD1Sql,
  MIGRATION_TABLES,
  queryD1TableCounts,
} from '../scripts/migrate-sqlite-to-d1.ts';
import { createApp } from '../server/node-app.ts';
import { closeDb } from '../server/sqlite-db.ts';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not resolve free port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.status === 200 || res.status === 503) {
        return;
      }
    } catch {
      /* worker still booting */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for wrangler dev at ${url}`);
}

async function startWranglerWorker(
  persistDir: string,
  extraVars: string[] = []
): Promise<{
  url: string;
  stop: () => Promise<void>;
}> {
  const distIndexPath = path.resolve(process.cwd(), 'dist', 'index.html');
  if (!fs.existsSync(distIndexPath)) {
    execFileSync('npm', ['run', 'build'], { cwd: process.cwd(), stdio: 'pipe' });
  }
  const port = await getFreePort();
  const inspectorPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];
  const wranglerBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'wrangler');

  const extraVarArgs: string[] = [];
  for (const v of extraVars) {
    extraVarArgs.push('--var', v);
  }

  const child: ChildProcessWithoutNullStreams = spawn(
    wranglerBin,
    [
      'dev',
      '--local',
      '--port',
      String(port),
      '--inspector-port',
      String(inspectorPort),
      '--ip',
      '127.0.0.1',
      '--persist-to',
      persistDir,
      '--var',
      'APP_URL:https://buddy-elder-ai.pages.dev',
      '--var',
      'ALLOWED_ORIGINS:https://buddy-elder-ai.pages.dev,https://*.buddy-elder-ai.pages.dev,https://buddy-ai-agent-3103.pages.dev,https://*.buddy-ai-agent-3103.pages.dev',
      '--var',
      'JWT_SECRET:cloudflare-worker-test-jwt-secret-key-2026',
      '--var',
      'ADMIN_PASSCODE:CfAdminPass#2026',
      ...extraVarArgs,
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, CI: '1' },
      detached: true,
    }
  );

  child.stdout.on('data', (chunk) => logs.push(String(chunk)));
  child.stderr.on('data', (chunk) => logs.push(String(chunk)));

  const killProcessGroup = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* already exited */
      }
    }
  };

  try {
    await waitForHealth(baseUrl, 35_000);
  } catch (err) {
    killProcessGroup('SIGKILL');
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    throw new Error(
      `${err instanceof Error ? err.message : String(err)}\nWrangler output:\n${logs.join('')}`
    );
  }

  const stop = async () => {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (child.exitCode !== null || child.killed) {
      killProcessGroup('SIGKILL');
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killProcessGroup('SIGKILL');
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        killProcessGroup('SIGKILL');
        resolve();
      });
      killProcessGroup('SIGTERM');
    });
  };

  return { url: baseUrl, stop };
}

test('Cloudflare D1 migration SQL (0001 + 0002) is Wrangler-safe, preserves data, and validates schema integrity on local D1', () => {
  const wranglerConfigRaw = fs.readFileSync(path.resolve(process.cwd(), 'wrangler.jsonc'), 'utf8');
  const wranglerConfig = JSON.parse(wranglerConfigRaw) as {
    name: string;
    main: string;
    assets?: {
      directory: string;
      binding?: string;
      not_found_handling?: string;
      run_worker_first?: string[] | boolean;
    };
    d1_databases: Array<{ binding: string; database_name: string; database_id: string; migrations_dir?: string }>;
  };
  assert.equal(wranglerConfig.name, 'buddy-ai-agent2');
  assert.equal(wranglerConfig.main, 'server/app.ts');
  assert.equal(wranglerConfig.assets?.directory, './dist');
  assert.equal(wranglerConfig.assets?.binding, 'ASSETS');
  assert.equal(wranglerConfig.assets?.not_found_handling, 'single-page-application');
  assert.ok(Array.isArray(wranglerConfig.assets?.run_worker_first));
  assert.ok(wranglerConfig.assets?.run_worker_first.includes('/api/*'));
  assert.equal(wranglerConfig.d1_databases[0]?.binding, 'DB');
  assert.equal(wranglerConfig.d1_databases[0]?.database_name, 'buddy-ai-agent-db');
  assert.equal(wranglerConfig.d1_databases[0]?.database_id, '82e419cd-236a-41cd-a27e-2a7e9feeaddb');
  assert.equal(wranglerConfig.d1_databases[0]?.migrations_dir, 'migrations');

  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.deepEqual(migrationFiles, [
    '0001_initial_schema.sql',
    '0002_user_preferences_and_auth_indexes.sql',
  ]);

  let combinedSql = '';
  for (const file of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    // Wrangler D1 rejects explicit transaction wrappers and unsupported top-level PRAGMA statements
    assert.equal(/^\s*(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/im.test(sql), false, `Unsafe statement in ${file}`);
    // Preserve existing production data: migrations must never drop/truncate/delete existing tables or rows
    assert.equal(/\b(?:DROP\s+TABLE|DROP\s+INDEX|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i.test(sql), false, `Destructive SQL in ${file}`);
    combinedSql += `\n${sql}`;
  }

  const requiredCoreTables = [
    'users',
    'sessions',
    'user_settings',
    'conversations',
    'messages',
    'password_resets',
    'system_config',
    'audit_logs',
    'notifications',
    'user_preferences',
  ];
  for (const table of requiredCoreTables) {
    assert.ok(MIGRATION_TABLES.includes(table as (typeof MIGRATION_TABLES)[number]), `Missing ${table} in MIGRATION_TABLES`);
  }
  for (const table of MIGRATION_TABLES) {
    assert.ok(combinedSql.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `Missing table ${table} in migrations`);
  }

  const expectedIndexes = [
    'idx_sessions_token',
    'idx_caregiver_links_senior',
    'idx_caregiver_links_caregiver',
    'idx_messages_conv',
    'idx_checkins_senior_date',
    'idx_alerts_senior_status',
    'idx_alerts_dedupe',
    'idx_reminders_senior',
    'idx_notifications_user',
    'idx_users_email_active',
    'idx_sessions_user_expires',
    'idx_password_resets_user_created',
    'idx_conversations_user_updated',
    'idx_audit_logs_user_created',
    'idx_user_preferences_user',
  ];
  for (const idx of expectedIndexes) {
    assert.ok(combinedSql.includes(`CREATE INDEX IF NOT EXISTS ${idx}`), `Missing index ${idx} in migrations`);
  }

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-d1-mig-'));
  try {
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'migrations', 'apply', 'buddy-ai-agent-db', '--local', '--persist-to', stateDir],
      { cwd: process.cwd(), stdio: 'pipe' }
    );

    const counts = queryD1TableCounts({
      databaseName: 'buddy-ai-agent-db',
      target: 'local',
      persistTo: stateDir,
    });
    assert.equal(Object.keys(counts).length, MIGRATION_TABLES.length);
    assert.equal(Object.keys(counts).length, 21);

    const runD1Json = (command: string) => {
      const stdout = execFileSync(
        'npx',
        ['wrangler', 'd1', 'execute', 'buddy-ai-agent-db', '--local', '--persist-to', stateDir, '--json', '--command', command],
        { cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe' }
      );
      return JSON.parse(stdout) as Array<{ results?: Array<Record<string, unknown>> }>;
    };

    // Confirm all 15 custom indexes and all 21 tables exist in local D1 sqlite_master
    const schemaCheck = runD1Json(
      `SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY type, name;`
    );
    const schemaRows = schemaCheck[0]?.results ?? [];
    const createdTables = new Set(schemaRows.filter((r) => r.type === 'table').map((r) => String(r.name)));
    const createdIndexes = new Set(schemaRows.filter((r) => r.type === 'index').map((r) => String(r.name)));
    for (const table of MIGRATION_TABLES) {
      assert.ok(createdTables.has(table), `Table ${table} not found in D1 sqlite_master`);
    }
    for (const idx of expectedIndexes) {
      assert.ok(createdIndexes.has(idx), `Index ${idx} not found in D1 sqlite_master`);
    }

    // Confirm users stores password_hash (never plain-text password column) and FK integrity has 0 violations
    const usersColsOut = runD1Json(`PRAGMA table_info('users'); PRAGMA foreign_key_check;`);
    const userColNames = new Set((usersColsOut[0]?.results ?? []).map((r) => String(r.name)));
    assert.equal(userColNames.has('password_hash'), true);
    assert.equal(userColNames.has('password'), false);
    assert.equal((usersColsOut[1]?.results ?? []).length, 0);

    // Verify FK + UNIQUE(user_id, preference_key) + ON DELETE CASCADE behavior on user_preferences
    runD1Json(
      `INSERT INTO users (id, email, name, role, password_hash, created_at, updated_at) VALUES ('u-test-1', 'schema@example.com', 'Schema Test', 'senior', 'scrypt:salt:hash', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'); INSERT INTO user_preferences (id, user_id, preference_key, preference_value, category) VALUES ('pref-1', 'u-test-1', 'voice_tone', 'calm', 'accessibility');`
    );
    assert.throws(() => {
      runD1Json(
        `INSERT INTO user_preferences (id, user_id, preference_key, preference_value, category) VALUES ('pref-dup', 'u-test-1', 'voice_tone', 'cheerful', 'accessibility');`
      );
    });
    const cascadeOut = runD1Json(
      `DELETE FROM users WHERE id = 'u-test-1'; SELECT COUNT(*) AS cnt FROM user_preferences WHERE user_id = 'u-test-1';`
    );
    const remainingPrefs = Number(cascadeOut[1]?.results?.[0]?.cnt ?? -1);
    assert.equal(remainingPrefs, 0);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Live Cloudflare Worker (workerd) + D1 executes auth, session refresh, CORS, check-ins, scam checker, lessons, and conversations', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-cf-worker-'));
  let stopWorker: (() => Promise<void>) | undefined;

  try {
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'migrations', 'apply', 'buddy-ai-agent-db', '--local', '--persist-to', stateDir],
      { cwd: process.cwd(), stdio: 'pipe' }
    );

    const started = await startWranglerWorker(stateDir);
    stopWorker = started.stop;
    const workerUrl = started.url;
    const pagesOrigin = 'https://ab12cd34.buddy-elder-ai.pages.dev';

    // 1. /api/health (GET & HEAD) confirms D1 engine and Gemini 2.5 defaults
    const healthRes = await fetch(`${workerUrl}/api/health`, {
      headers: { Origin: pagesOrigin },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('access-control-allow-origin'), pagesOrigin);
    assert.equal(healthRes.headers.get('access-control-allow-credentials'), 'true');
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      workerRunning: boolean;
      database: { engine: string; durable: boolean; mode: string; d1BindingPresent: boolean; ok: boolean };
      ai: { model: string; fallbackModel: string };
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.workerRunning, true);
    assert.equal(healthJson.database.engine, 'd1');
    assert.equal(healthJson.database.durable, true);
    assert.equal(healthJson.database.mode, 'cloudflare_d1');
    assert.equal(healthJson.database.d1BindingPresent, true);
    assert.equal(healthJson.database.ok, true);
    assert.equal(healthJson.ai.model, 'gemini-2.5-flash');
    assert.equal(healthJson.ai.fallbackModel, 'gemini-2.5-flash-lite');

    // Verify Workers Static Assets serve the React/Vite app and SPA fallback routes
    const rootHtmlRes = await fetch(`${workerUrl}/`);
    assert.equal(rootHtmlRes.status, 200);
    assert.ok((rootHtmlRes.headers.get('content-type') || '').includes('text/html'));
    const rootHtml = await rootHtmlRes.text();
    assert.ok(rootHtml.includes('<div id="root">'));

    const spaRouteRes = await fetch(`${workerUrl}/scam-check`);
    assert.equal(spaRouteRes.status, 200);
    assert.ok((spaRouteRes.headers.get('content-type') || '').includes('text/html'));

    // Verify dedicated D1 connection test endpoint (/api/health/db)
    const dbHealthRes = await fetch(`${workerUrl}/api/health/db`, {
      headers: { Origin: pagesOrigin },
    });
    assert.equal(dbHealthRes.status, 200);
    const dbHealthJson = (await dbHealthRes.json()) as {
      ok: boolean;
      connected: boolean;
      engine: string;
      tableCount: number;
    };
    assert.equal(dbHealthJson.ok, true);
    assert.equal(dbHealthJson.connected, true);
    assert.equal(dbHealthJson.engine, 'd1');
    assert.ok(dbHealthJson.tableCount >= 21);

    const headHealthRes = await fetch(`${workerUrl}/api/health`, { method: 'HEAD' });
    assert.equal(headHealthRes.status, 200);

    // 2. Scoped Pages CORS preflight works for login & session; untrusted Pages origin rejected
    const loginPreflight = await fetch(`${workerUrl}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://buddy-ai-agent-3103.pages.dev',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, Authorization, X-Requested-With',
      },
    });
    assert.equal(loginPreflight.status, 204);
    assert.equal(loginPreflight.headers.get('access-control-allow-origin'), 'https://buddy-ai-agent-3103.pages.dev');
    assert.equal(loginPreflight.headers.get('access-control-allow-credentials'), 'true');
    assert.ok((loginPreflight.headers.get('access-control-allow-methods') || '').includes('POST'));

    const goodPreflight = await fetch(`${workerUrl}/api/auth/session`, {
      method: 'OPTIONS',
      headers: { Origin: pagesOrigin },
    });
    assert.equal(goodPreflight.status, 204);
    assert.equal(goodPreflight.headers.get('access-control-allow-origin'), pagesOrigin);

    const badPreflight = await fetch(`${workerUrl}/api/auth/login`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil-site.pages.dev' },
    });
    assert.equal(badPreflight.status, 403);

    // 3. Register -> Cookie + JWT -> Login -> Invalid Login -> Cookie & Bearer Session -> Forgot/Reset -> Logout
    const regRes = await fetch(`${workerUrl}/api/auth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: pagesOrigin,
        'X-Requested-With': 'BuddyElderAI',
      },
      body: JSON.stringify({
        name: 'Suman Patil',
        email: 'suman.cf@example.com',
        phone: '+919822001122',
        password: 'CfPassword#2026',
        role: 'senior',
        language: 'en',
      }),
    });
    assert.equal(regRes.status, 201);
    const regCookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
    const regBody = (await regRes.json()) as { token: string; user: { id: string; email: string } };
    assert.ok(regCookie.startsWith('buddy_session='));
    assert.ok(regBody.token.split('.').length === 3);

    const badLogin = await fetch(`${workerUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: pagesOrigin, 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'suman.cf@example.com', password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${workerUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: pagesOrigin, 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'suman.cf@example.com', password: 'CfPassword#2026' }),
    });
    assert.equal(goodLogin.status, 200);
    const loginCookie = (goodLogin.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(loginCookie.startsWith('buddy_session='));
    const loginBody = (await goodLogin.json()) as { token: string };

    const cookieSessionRes = await fetch(`${workerUrl}/api/auth/session`, {
      headers: { Origin: pagesOrigin, Cookie: loginCookie },
    });
    assert.equal(cookieSessionRes.status, 200);
    const cookieSessionJson = (await cookieSessionRes.json()) as { authenticated: boolean; user: { email: string } };
    assert.equal(cookieSessionJson.authenticated, true);
    assert.equal(cookieSessionJson.user.email, 'suman.cf@example.com');

    const sessionRes = await fetch(`${workerUrl}/api/auth/session`, {
      headers: { Origin: pagesOrigin, Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(sessionRes.status, 200);
    const sessionJson = (await sessionRes.json()) as { authenticated: boolean; user: { email: string } };
    assert.equal(sessionJson.authenticated, true);
    assert.equal(sessionJson.user.email, 'suman.cf@example.com');

    const forgotRes = await fetch(`${workerUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: pagesOrigin, 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'suman.cf@example.com' }),
    });
    assert.equal(forgotRes.status, 200);
    const forgotJson = (await forgotRes.json()) as { ok: boolean; devResetCode?: string };
    assert.equal(forgotJson.ok, true);
    assert.equal(forgotJson.devResetCode, undefined);

    const badResetRes = await fetch(`${workerUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: pagesOrigin, 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'suman.cf@example.com', code: '000000', newPassword: 'NewPassword#2026' }),
    });
    assert.equal(badResetRes.status, 400);

    const authHeaders = {
      'Content-Type': 'application/json',
      Origin: pagesOrigin,
      'X-Requested-With': 'BuddyElderAI',
      Authorization: `Bearer ${loginBody.token}`,
    };

    const checkinRes = await fetch(`${workerUrl}/api/checkins`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mood: 'good', medicationTaken: 'yes', feelsSafe: true, note: 'Feeling great on D1' }),
    });
    assert.equal(checkinRes.status, 201);

    const scamRes = await fetch(`${workerUrl}/api/scam/analyze`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        inputType: 'sms',
        content: 'URGENT: Your KYC expired. Click bit.ly/kyc-now and share OTP.',
        language: 'en',
      }),
    });
    assert.equal(scamRes.status, 200);
    const scamJson = (await scamRes.json()) as { riskLevel: string; persisted: boolean };
    assert.equal(scamJson.riskLevel, 'RED');
    assert.equal(scamJson.persisted, true);

    const convRes = await fetch(`${workerUrl}/api/ai/conversations`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Worker D1 Chat', language: 'en' }),
    });
    assert.equal(convRes.status, 201);
    const convJson = (await convRes.json()) as { conversation: { id: string; title: string } };
    assert.equal(convJson.conversation.title, 'Worker D1 Chat');

    const getConvRes = await fetch(`${workerUrl}/api/ai/conversations/${convJson.conversation.id}/messages`, {
      headers: { Origin: pagesOrigin, Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(getConvRes.status, 200);
    const getConvJson = (await getConvRes.json()) as {
      conversation: { id: string; title: string };
      messages: unknown[];
    };
    assert.equal(getConvJson.conversation.id, convJson.conversation.id);
    assert.ok(Array.isArray(getConvJson.messages));

    const updateSettingsRes = await fetch(`${workerUrl}/api/settings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ text_size: 'lg', theme: 'dark', voice_speed: 'slow' }),
    });
    assert.equal(updateSettingsRes.status, 200);

    const getSettingsRes = await fetch(`${workerUrl}/api/settings`, {
      headers: { Origin: pagesOrigin, Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(getSettingsRes.status, 200);
    const getSettingsJson = (await getSettingsRes.json()) as {
      settings: { text_size: string; theme: string; voice_speed: string };
    };
    assert.equal(getSettingsJson.settings.text_size, 'lg');
    assert.equal(getSettingsJson.settings.theme, 'dark');
    assert.equal(getSettingsJson.settings.voice_speed, 'slow');

    const lessonsRes = await fetch(`${workerUrl}/api/lessons`, {
      headers: { Origin: pagesOrigin, Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(lessonsRes.status, 200);

    // 4. Logout invalidates session token cleanly
    const logoutRes = await fetch(`${workerUrl}/api/auth/logout`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(logoutRes.status, 200);
    const postLogoutSession = await fetch(`${workerUrl}/api/auth/session`, {
      headers: { Origin: pagesOrigin, Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(postLogoutSession.status, 200);
    const postLogoutJson = (await postLogoutSession.json()) as { authenticated: boolean };
    assert.equal(postLogoutJson.authenticated, false);

    // 5. Unknown endpoint returns JSON 404 (never HTML or 405)
    const notFoundRes = await fetch(`${workerUrl}/api/not-a-real-route`);
    assert.equal(notFoundRes.status, 404);
    assert.ok((notFoundRes.headers.get('content-type') || '').includes('application/json'));
  } finally {
    if (stopWorker) await stopWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('server/app.ts ExportedHandler routes /api/* via env.DB.prepare(...).all(), serves ASSETS, and handles missing DB safely', async () => {
  const { default: appWorker } = await import('../server/app.ts');
  const { testD1Connection } = await import('../server/d1-db.ts');

  // 1. Missing env.DB binding returns structured JSON 503 safely
  const missingDbCheck = await testD1Connection(undefined);
  assert.equal(missingDbCheck.connected, false);
  assert.equal(missingDbCheck.engine, 'd1');

  const healthRes = await appWorker.fetch(new Request('https://buddy-ai-agent.example.workers.dev/api/health'), {});
  assert.equal(healthRes.status, 503);
  const healthBody = (await healthRes.json()) as {
    ok: boolean;
    workerRunning: boolean;
    database: { engine: string; ok: boolean; mode: string; d1BindingPresent: boolean };
  };
  assert.equal(healthBody.ok, false);
  assert.equal(healthBody.workerRunning, true);
  assert.equal(healthBody.database.engine, 'd1');
  assert.equal(healthBody.database.ok, false);
  assert.equal(healthBody.database.d1BindingPresent, false);
  assert.equal(healthBody.database.mode, 'misconfigured');

  const dbCheckRes = await appWorker.fetch(new Request('https://buddy-ai-agent.example.workers.dev/api/health/db'), {});
  assert.equal(dbCheckRes.status, 503);
  const dbCheckBody = (await dbCheckRes.json()) as { ok: boolean; connected: boolean };
  assert.equal(dbCheckBody.ok, false);
  assert.equal(dbCheckBody.connected, false);

  const loginRes = await appWorker.fetch(
    new Request('https://buddy-ai-agent.example.workers.dev/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'test@example.com', password: 'password123' }),
    }),
    {}
  );
  assert.equal(loginRes.status, 503);
  const loginBody = (await loginRes.json()) as { code: string };
  assert.equal(loginBody.code, 'DATABASE_NOT_PERSISTENT');

  // 2. Bound env.DB invokes env.DB.prepare(...).all() and non-/api/* routes delegate to env.ASSETS
  const preparedQueries: string[] = [];
  const fakeD1 = {
    prepare(sql: string) {
      preparedQueries.push(sql);
      return {
        bind() {
          return this;
        },
        async all<T>() {
          if (sql.includes('SELECT 1 AS ok')) {
            return { results: [{ ok: 1 }] as T[], success: true };
          }
          if (sql.includes('sqlite_master')) {
            const allTables = [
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
            ].map((name) => ({ name }));
            return { results: allTables as T[], success: true };
          }
          return { results: [] as T[], success: true };
        },
        async run() {
          return { meta: { changes: 0 } };
        },
      };
    },
    async batch() {
      return [];
    },
  };

  const directConn = await testD1Connection(fakeD1);
  assert.equal(directConn.connected, true);

  const okDbCheck = await appWorker.fetch(new Request('https://buddy-ai-agent.example.workers.dev/api/health/db'), {
    DB: fakeD1,
  });
  assert.equal(okDbCheck.status, 200);
  const okDbJson = (await okDbCheck.json()) as {
    ok: boolean;
    connected: boolean;
    schemaReady: boolean;
    engine: string;
    tableCount: number;
  };
  assert.equal(okDbJson.ok, true);
  assert.equal(okDbJson.connected, true);
  assert.equal(okDbJson.schemaReady, true);
  assert.equal(okDbJson.engine, 'd1');
  assert.equal(okDbJson.tableCount, 21);
  assert.ok(preparedQueries.some((q) => q.includes('SELECT 1 AS ok')));

  let assetsCalled = false;
  const assetRes = await appWorker.fetch(new Request('https://buddy-ai-agent.example.workers.dev/'), {
    DB: fakeD1,
    ASSETS: {
      async fetch() {
        assetsCalled = true;
        return new Response('<html><body>Buddy</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      },
    },
  });
  assert.equal(assetsCalled, true);
  assert.equal(assetRes.status, 200);
});

test('SQLite -> D1 migration script exports non-destructively, preserves row-count parity across all 21 tables, and preserves user login + data in Worker', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-sqlite-to-d1-'));
  const sourceDbPath = path.join(workDir, 'legacy-sqlite.db');
  const exportSqlPath = path.join(workDir, 'd1-import.sql');
  const d1StateDir = path.join(workDir, 'd1-state');
  const prevDbPath = process.env.BUDDY_DB_PATH;

  let nodeServer: ReturnType<typeof createApp> | undefined;
  let stopWorker: (() => Promise<void>) | undefined;

  try {
    // 1. Seed a real SQLite DB through Node API routes (users, settings, sessions, checkins, scam, conversations, audit_logs)
    closeDb();
    process.env.BUDDY_DB_PATH = sourceDbPath;
    nodeServer = createApp();
    const nodeUrl = await new Promise<string>((resolve) => {
      nodeServer!.listen(0, '127.0.0.1', () => {
        const addr = nodeServer!.address() as { port: number };
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });

    const regRes = await fetch(`${nodeUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({
        name: 'Migrated Senior',
        email: 'migrated@example.com',
        phone: '+919811112233',
        password: 'OriginalPassword#99',
        role: 'senior',
        language: 'en',
      }),
    });
    assert.equal(regRes.status, 201);
    const { token } = (await regRes.json()) as { token: string };

    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'BuddyElderAI',
      Authorization: `Bearer ${token}`,
    };
    await fetch(`${nodeUrl}/api/checkins`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mood: 'good', medicationTaken: 'yes', feelsSafe: true, note: 'Migrated note' }),
    });
    await fetch(`${nodeUrl}/api/scam/analyze`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ inputType: 'sms', content: 'Share OTP immediately for bank KYC', language: 'en' }),
    });
    await fetch(`${nodeUrl}/api/ai/conversations`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Migrated Conversation', language: 'en' }),
    });

    nodeServer.closeAllConnections?.();
    await new Promise<void>((resolve) => nodeServer!.close(() => resolve()));
    nodeServer = undefined;
    closeDb();

    const sourceBeforeStat = fs.statSync(sourceDbPath);
    const sourceBeforeBytes = fs.readFileSync(sourceDbPath);

    // 2. Run SQLite -> D1 export + apply into fresh D1 instance + verify parity
    const exported = exportSqliteToD1Sql({
      sourceDbPath,
      outSqlPath: exportSqlPath,
    });
    assert.ok(exported.totalRows >= 7);
    assert.equal(exported.counts.users, 1);
    assert.equal(exported.counts.check_ins, 1);
    assert.equal(exported.counts.scam_assessments, 1);
    assert.equal(exported.counts.conversations, 1);
    assert.equal(fs.existsSync(exported.outCountsPath), true);

    // Source SQLite database must remain completely untouched
    const sourceAfterStat = fs.statSync(sourceDbPath);
    const sourceAfterBytes = fs.readFileSync(sourceDbPath);
    assert.equal(sourceAfterStat.size, sourceBeforeStat.size);
    assert.equal(Buffer.compare(sourceBeforeBytes, sourceAfterBytes), 0);

    execFileSync(
      'npx',
      ['wrangler', 'd1', 'migrations', 'apply', 'buddy-ai-agent-db', '--local', '--persist-to', d1StateDir],
      { cwd: process.cwd(), stdio: 'pipe' }
    );
    applySqlFileToD1({
      databaseName: 'buddy-ai-agent-db',
      sqlPath: exportSqlPath,
      target: 'local',
      persistTo: d1StateDir,
    });

    const sourceCounts = collectSqliteTableCounts(sourceDbPath);
    const destCounts = queryD1TableCounts({
      databaseName: 'buddy-ai-agent-db',
      target: 'local',
      persistTo: d1StateDir,
    });
    const parity = compareRowCounts(sourceCounts, destCounts);
    assert.equal(parity.allMatch, true, JSON.stringify(parity.tables));
    assert.equal(parity.totalSourceRows, parity.totalDestRows);

    // 3. Boot Cloudflare Worker against migrated D1 and verify existing user logs in with original password & sees migrated records
    const started = await startWranglerWorker(d1StateDir);
    stopWorker = started.stop;

    const loginRes = await fetch(`${started.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'migrated@example.com', password: 'OriginalPassword#99' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = (await loginRes.json()) as { token: string; user: { name: string } };
    assert.equal(loginJson.user.name, 'Migrated Senior');

    const checkinsRes = await fetch(`${started.url}/api/checkins`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(checkinsRes.status, 200);
    const checkinsJson = (await checkinsRes.json()) as { todayCheckIn: { note: string } | null };
    assert.equal(checkinsJson.todayCheckIn?.note, 'Migrated note');

    const convsRes = await fetch(`${started.url}/api/ai/conversations`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(convsRes.status, 200);
    const convsJson = (await convsRes.json()) as { conversations: Array<{ title: string }> };
    assert.equal(convsJson.conversations[0]?.title, 'Migrated Conversation');
  } finally {
    if (stopWorker) await stopWorker();
    if (nodeServer) await new Promise<void>((resolve) => nodeServer!.close(() => resolve()));
    closeDb();
    if (prevDbPath === undefined) delete process.env.BUDDY_DB_PATH;
    else process.env.BUDDY_DB_PATH = prevDbPath;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Cloudflare Pages Function proxy (functions/api/[[path]].ts) prevents HTTP 405 by forwarding /api/* or returning JSON 503', async () => {
  const { onRequest } = await import('../functions/api/[[path]].ts');

  // 1. Unconfigured Pages fallback returns structured JSON 503 (never HTTP 405)
  const unconfiguredRes = await onRequest({
    request: new Request('https://buddy-ai-agent-3103.pages.dev/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', password: 'password123' }),
    }),
    env: {},
  });
  assert.equal(unconfiguredRes.status, 503);
  assert.ok((unconfiguredRes.headers.get('content-type') || '').includes('application/json'));
  const unconfiguredBody = (await unconfiguredRes.json()) as { code: string };
  assert.equal(unconfiguredBody.code, 'WORKER_URL_NOT_CONFIGURED');

  // 2. Rejects *.pages.dev loop-back in BACKEND_API_URL
  const loopRes = await onRequest({
    request: new Request('https://buddy-ai-agent-3103.pages.dev/api/auth/login', { method: 'POST' }),
    env: { BACKEND_API_URL: 'https://buddy-ai-agent.pages.dev' },
  });
  assert.equal(loopRes.status, 503);

  // 3. Service Binding ("API") forwards POST /api/auth/login directly to the Worker handler
  let forwardedMethod = '';
  let forwardedUrl = '';
  const serviceBindingRes = await onRequest({
    request: new Request('https://buddy-ai-agent-3103.pages.dev/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'user@example.com', password: 'password123' }),
    }),
    env: {
      API: {
        async fetch(req: Request) {
          forwardedMethod = req.method;
          forwardedUrl = req.url;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      },
    },
  });
  assert.equal(serviceBindingRes.status, 200);
  assert.equal(forwardedMethod, 'POST');
  assert.equal(forwardedUrl, 'https://buddy-ai-agent-3103.pages.dev/api/auth/login');
});

test('server/app.ts detects missing D1 tables (e.g. password_resets) and includes CORS headers on error responses', async () => {
  const { default: appWorker } = await import('../server/app.ts');
  const allowedOrigin = 'https://buddy-ai-agent-3103.pages.dev';

  // Fake D1 where users exists, but password_resets is missing
  const partialD1 = {
    prepare(sql: string) {
      return {
        bind() {
          return this;
        },
        async all<T>() {
          if (sql.includes('SELECT 1 AS ok')) {
            return { results: [{ ok: 1 }] as T[], success: true };
          }
          if (sql.includes('sqlite_master')) {
            return { results: [{ name: 'users' }, { name: 'sessions' }] as T[], success: true };
          }
          if (sql.includes('FROM users WHERE email')) {
            return { results: [{ id: 'u1', is_active: 1 }] as T[], success: true };
          }
          if (sql.includes('password_resets')) {
            throw new Error('D1_ERROR: no such table: password_resets');
          }
          return { results: [] as T[], success: true };
        },
        async run() {
          if (sql.includes('password_resets')) {
            throw new Error('D1_ERROR: no such table: password_resets');
          }
          return { meta: { changes: 0 } };
        },
      };
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      for (const s of statements) await s.run();
      return [];
    },
  };

  // 1. /api/health/db reports missingTables cleanly with 503 JSON
  const dbHealthRes = await appWorker.fetch(
    new Request('https://buddy-ai-agent.example.workers.dev/api/health/db', {
      headers: { Origin: allowedOrigin },
    }),
    { DB: partialD1, ALLOWED_ORIGINS: allowedOrigin }
  );
  assert.equal(dbHealthRes.status, 503);
  assert.equal(dbHealthRes.headers.get('access-control-allow-origin'), allowedOrigin);
  assert.equal(dbHealthRes.headers.get('access-control-allow-credentials'), 'true');
  const dbHealthJson = (await dbHealthRes.json()) as {
    ok: boolean;
    schemaReady: boolean;
    code: string;
    missingTables: string[];
  };
  assert.equal(dbHealthJson.ok, false);
  assert.equal(dbHealthJson.schemaReady, false);
  assert.equal(dbHealthJson.code, 'DATABASE_SCHEMA_MISSING');
  assert.ok(dbHealthJson.missingTables.includes('password_resets'));

  // 2. /api/auth/forgot-password returns structured 503 DATABASE_SCHEMA_MISSING with CORS headers
  const forgotMissingRes = await appWorker.fetch(
    new Request('https://buddy-ai-agent.example.workers.dev/api/auth/forgot-password', {
      method: 'POST',
      headers: {
        Origin: allowedOrigin,
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
      },
      body: JSON.stringify({ email: 'senior@example.com' }),
    }),
    { DB: partialD1, ALLOWED_ORIGINS: allowedOrigin }
  );
  assert.equal(forgotMissingRes.status, 503);
  assert.equal(forgotMissingRes.headers.get('access-control-allow-origin'), allowedOrigin);
  const forgotMissingJson = (await forgotMissingRes.json()) as { code: string; error: string };
  assert.equal(forgotMissingJson.code, 'DATABASE_SCHEMA_MISSING');
  assert.ok(forgotMissingJson.error.includes('password_resets'));

  // 3. Invalid JSON 400 error response also preserves CORS headers
  const badJsonRes = await appWorker.fetch(
    new Request('https://buddy-ai-agent.example.workers.dev/api/auth/login', {
      method: 'POST',
      headers: {
        Origin: allowedOrigin,
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
      },
      body: '{invalid-json',
    }),
    { DB: partialD1, ALLOWED_ORIGINS: allowedOrigin }
  );
  assert.equal(badJsonRes.status, 400);
  assert.equal(badJsonRes.headers.get('access-control-allow-origin'), allowedOrigin);
  assert.equal(badJsonRes.headers.get('access-control-allow-credentials'), 'true');
  const badJsonBody = (await badJsonRes.json()) as { code: string };
  assert.equal(badJsonBody.code, 'INVALID_JSON');
});

test('Live Cloudflare Worker (workerd) + D1 supports duplicate-signup 409, caregiver permissions, and Gemini AI success + quota failure isolation', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-cf-gemini-'));
  let stopWorker: (() => Promise<void>) | undefined;
  let geminiMode: 'ok' | 'quota' = 'ok';

  // Local mock Gemini HTTP server reachable from workerd via GOOGLE_GEMINI_BASE_URL
  const mockGeminiServer = http.createServer((req, res) => {
    const reqUrl = req.url || '';
    if (req.method === 'GET' && reqUrl.includes('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
          ],
        })
      );
      return;
    }

    if (req.method === 'POST' && reqUrl.includes(':generateContent')) {
      if (geminiMode === 'quota') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: 'Quota exceeded for quota metric RequestsPerDay.',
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
                parts: [{ text: 'Hello! Tap the green phone icon to answer a call safely.' }],
              },
              finishReason: 'STOP',
            },
          ],
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 404, message: 'Not found' } }));
  });

  await new Promise<void>((resolve) => mockGeminiServer.listen(0, '127.0.0.1', () => resolve()));
  const geminiAddr = mockGeminiServer.address() as { port: number };
  const mockGeminiBaseUrl = `http://127.0.0.1:${geminiAddr.port}`;

  try {
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'migrations', 'apply', 'buddy-ai-agent-db', '--local', '--persist-to', stateDir],
      { cwd: process.cwd(), stdio: 'pipe' }
    );

    const started = await startWranglerWorker(stateDir, [
      'GEMINI_API_KEY:AIzaSyFakeWorkerTestKey12345678901234567',
      `GOOGLE_GEMINI_BASE_URL:${mockGeminiBaseUrl}`,
    ]);
    stopWorker = started.stop;
    const workerUrl = started.url;

    // 0. Verify /api/health/db passes with all 21 tables on live D1
    const liveDbHealth = await fetch(`${workerUrl}/api/health/db`);
    assert.equal(liveDbHealth.status, 200);
    const liveDbJson = (await liveDbHealth.json()) as { ok: boolean; schemaReady: boolean; missingTables: string[] };
    assert.equal(liveDbJson.ok, true);
    assert.equal(liveDbJson.schemaReady, true);
    assert.deepEqual(liveDbJson.missingTables, []);

    // 1. Register Senior + Duplicate Signup 409 check
    const seniorReg = await fetch(`${workerUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({
        name: 'Asha Senior',
        email: 'asha.senior@example.com',
        password: 'SeniorPassword#1',
        role: 'senior',
        language: 'en',
      }),
    });
    assert.equal(seniorReg.status, 201);
    const seniorData = (await seniorReg.json()) as { token: string; user: { id: string } };

    const dupReg = await fetch(`${workerUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({
        name: 'Asha Duplicate',
        email: 'asha.senior@example.com',
        password: 'SeniorPassword#1',
        role: 'senior',
      }),
    });
    assert.equal(dupReg.status, 409);

    // 2. Register Caregiver & verify role/invite permission enforcement
    const caregiverReg = await fetch(`${workerUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({
        name: 'Rohan Caregiver',
        email: 'rohan.caregiver@example.com',
        password: 'CaregiverPassword#1',
        role: 'caregiver',
        language: 'en',
      }),
    });
    assert.equal(caregiverReg.status, 201);
    const caregiverData = (await caregiverReg.json()) as { token: string };

    // Caregiver cannot access senior-only /api/checkins directly (403)
    const forbiddenSeniorRoute = await fetch(`${workerUrl}/api/checkins`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
        Authorization: `Bearer ${caregiverData.token}`,
      },
      body: JSON.stringify({ mood: 'good' }),
    });
    assert.equal(forbiddenSeniorRoute.status, 403);

    // Senior creates caregiver invite -> Caregiver accepts -> Caregiver sees linked senior
    const inviteRes = await fetch(`${workerUrl}/api/permissions/invite`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
        Authorization: `Bearer ${seniorData.token}`,
      },
      body: JSON.stringify({ relationship: 'Son', sharingLevel: 'balanced' }),
    });
    assert.equal(inviteRes.status, 201);
    const inviteJson = (await inviteRes.json()) as { inviteCode: string };
    assert.ok(inviteJson.inviteCode.startsWith('BE-'));

    const acceptRes = await fetch(`${workerUrl}/api/caregiver/link`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
        Authorization: `Bearer ${caregiverData.token}`,
      },
      body: JSON.stringify({ inviteCode: inviteJson.inviteCode }),
    });
    assert.equal(acceptRes.status, 200);

    const overviewRes = await fetch(`${workerUrl}/api/caregiver/dashboard`, {
      headers: { Authorization: `Bearer ${caregiverData.token}` },
    });
    assert.equal(overviewRes.status, 200);
    const overviewJson = (await overviewRes.json()) as { seniors: Array<{ seniorId: string; seniorName: string }> };
    assert.equal(overviewJson.seniors[0]?.seniorId, seniorData.user.id);
    assert.equal(overviewJson.seniors[0]?.seniorName, 'Asha Senior');

    // 3. Gemini AI chat works inside workerd and persists messages in D1
    const convRes = await fetch(`${workerUrl}/api/ai/conversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
        Authorization: `Bearer ${seniorData.token}`,
      },
      body: JSON.stringify({ title: 'Phone Help', language: 'en' }),
    });
    assert.equal(convRes.status, 201);
    const convData = (await convRes.json()) as { conversation: { id: string } };

    const chatOkRes = await fetch(`${workerUrl}/api/ai/conversations/${convData.conversation.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
        Authorization: `Bearer ${seniorData.token}`,
      },
      body: JSON.stringify({ message: 'How do I answer a call?', language: 'en' }),
    });
    assert.equal(chatOkRes.status, 200);
    const chatOkJson = (await chatOkRes.json()) as {
      assistantMessage: { content: string };
      userMessage: { content: string };
    };
    assert.ok(chatOkJson.assistantMessage.content.includes('green phone icon'));

    // 4. Gemini quota exhaustion returns structured 429 AI_QUOTA_EXHAUSTED (no fake AI answer) and auth still works
    geminiMode = 'quota';
    const chatQuotaRes = await fetch(`${workerUrl}/api/ai/conversations/${convData.conversation.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'BuddyElderAI',
        Authorization: `Bearer ${seniorData.token}`,
      },
      body: JSON.stringify({ message: 'My question during quota outage', language: 'en' }),
    });
    assert.equal(chatQuotaRes.status, 429);
    const chatQuotaJson = (await chatQuotaRes.json()) as {
      code: string;
      quotaExhausted: boolean;
      userMessageSaved: boolean;
    };
    assert.equal(chatQuotaJson.code, 'AI_QUOTA_EXHAUSTED');
    assert.equal(chatQuotaJson.quotaExhausted, true);
    assert.equal(chatQuotaJson.userMessageSaved, true);

    // Verify question was saved in D1 and login/session/password-reset still work independently of Gemini
    const msgsRes = await fetch(`${workerUrl}/api/ai/conversations/${convData.conversation.id}/messages`, {
      headers: { Authorization: `Bearer ${seniorData.token}` },
    });
    assert.equal(msgsRes.status, 200);
    const msgsJson = (await msgsRes.json()) as { messages: Array<{ content: string; role: string }> };
    assert.ok(msgsJson.messages.some((m) => m.role === 'user' && m.content === 'My question during quota outage'));

    const postQuotaLogin = await fetch(`${workerUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'asha.senior@example.com', password: 'SeniorPassword#1' }),
    });
    assert.equal(postQuotaLogin.status, 200);
    const postQuotaJson = (await postQuotaLogin.json()) as { token: string };

    // 5. Forgot password writes to D1 password_resets without leaking devResetCode in production, and session restores cleanly
    const forgotRes = await fetch(`${workerUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'asha.senior@example.com' }),
    });
    assert.equal(forgotRes.status, 200);
    const forgotJson = (await forgotRes.json()) as { ok: boolean; devResetCode?: string };
    assert.equal(forgotJson.ok, true);
    assert.equal(forgotJson.devResetCode, undefined);

    const invalidResetRes = await fetch(`${workerUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({
        email: 'asha.senior@example.com',
        code: '000000',
        newPassword: 'SeniorPassword#2',
      }),
    });
    assert.equal(invalidResetRes.status, 400);

    const restoredSession = await fetch(`${workerUrl}/api/auth/session`, {
      headers: { Authorization: `Bearer ${postQuotaJson.token}` },
    });
    assert.equal(restoredSession.status, 200);
    const sessionJson = (await restoredSession.json()) as { authenticated: boolean; user: { email: string } };
    assert.equal(sessionJson.authenticated, true);
    assert.equal(sessionJson.user.email, 'asha.senior@example.com');
  } finally {
    if (stopWorker) await stopWorker();
    await new Promise<void>((resolve) => mockGeminiServer.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
