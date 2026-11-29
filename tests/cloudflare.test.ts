import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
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

async function startWranglerWorker(persistDir: string): Promise<{
  url: string;
  stop: () => Promise<void>;
}> {
  const port = await getFreePort();
  const inspectorPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];
  const wranglerBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'wrangler');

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
    d1_databases: Array<{ binding: string; database_name: string; database_id: string; migrations_dir?: string }>;
  };
  assert.equal(wranglerConfig.name, 'buddy-ai-agent-api');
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
      database: { engine: string; durable: boolean; mode: string; ok: boolean };
      ai: { model: string; fallbackModel: string };
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.database.engine, 'd1');
    assert.equal(healthJson.database.durable, true);
    assert.equal(healthJson.database.mode, 'cloudflare_d1');
    assert.equal(healthJson.database.ok, true);
    assert.equal(healthJson.ai.model, 'gemini-2.5-flash');
    assert.equal(healthJson.ai.fallbackModel, 'gemini-2.5-flash-lite');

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

test('Worker handler returns structured JSON 503 when env.DB binding is missing', async () => {
  const { createWorkerHandler } = await import('../server/worker.ts');
  const worker = createWorkerHandler();

  const healthRes = await worker.fetch(new Request('https://buddy-ai-agent-api.example.workers.dev/api/health'), {});
  assert.equal(healthRes.status, 503);
  const healthBody = (await healthRes.json()) as {
    ok: boolean;
    database: { engine: string; ok: boolean; mode: string };
  };
  assert.equal(healthBody.ok, false);
  assert.equal(healthBody.database.engine, 'd1');
  assert.equal(healthBody.database.ok, false);
  assert.equal(healthBody.database.mode, 'misconfigured');

  const loginRes = await worker.fetch(
    new Request('https://buddy-ai-agent-api.example.workers.dev/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BuddyElderAI' },
      body: JSON.stringify({ email: 'test@example.com', password: 'password123' }),
    }),
    {}
  );
  assert.equal(loginRes.status, 503);
  const loginBody = (await loginRes.json()) as { code: string };
  assert.equal(loginBody.code, 'DATABASE_NOT_PERSISTENT');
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
