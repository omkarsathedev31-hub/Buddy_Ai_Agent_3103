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
      'ALLOWED_ORIGINS:https://buddy-elder-ai.pages.dev,https://*.buddy-elder-ai.pages.dev',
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

test('Cloudflare D1 migration SQL is Wrangler-safe and applies cleanly to local D1', () => {
  const wranglerConfigRaw = fs.readFileSync(path.resolve(process.cwd(), 'wrangler.jsonc'), 'utf8');
  const wranglerConfig = JSON.parse(wranglerConfigRaw) as {
    name: string;
    d1_databases: Array<{ binding: string; database_name: string; database_id: string }>;
  };
  assert.equal(wranglerConfig.name, 'buddy-ai-agent-api');
  assert.equal(wranglerConfig.d1_databases[0]?.binding, 'DB');
  assert.equal(wranglerConfig.d1_databases[0]?.database_name, 'buddy-ai-agent-db');
  assert.equal(wranglerConfig.d1_databases[0]?.database_id, '82e419cd-236a-41cd-a27e-2a7e9feeaddb');

  const migrationPath = path.resolve(process.cwd(), 'migrations', '0001_initial_schema.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');

  assert.equal(/^\s*(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/im.test(sql), false);
  for (const table of MIGRATION_TABLES) {
    assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `Missing table ${table} in migration SQL`);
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

    // 1. /api/health confirms D1 engine and Gemini 2.5 defaults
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

    // 2. Scoped Pages CORS preflight works; untrusted Pages origin rejected
    const goodPreflight = await fetch(`${workerUrl}/api/auth/session`, {
      method: 'OPTIONS',
      headers: { Origin: pagesOrigin },
    });
    assert.equal(goodPreflight.status, 204);
    assert.equal(goodPreflight.headers.get('access-control-allow-origin'), pagesOrigin);

    const badPreflight = await fetch(`${workerUrl}/api/auth/session`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil-site.pages.dev' },
    });
    assert.equal(badPreflight.status, 403);

    // 3. Register -> Cookie + JWT -> Login -> Invalid Login -> Session Hydration -> Protected Features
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
    const loginBody = (await goodLogin.json()) as { token: string };

    const sessionRes = await fetch(`${workerUrl}/api/auth/session`, {
      headers: { Origin: pagesOrigin, Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(sessionRes.status, 200);
    const sessionJson = (await sessionRes.json()) as { authenticated: boolean; user: { email: string } };
    assert.equal(sessionJson.authenticated, true);
    assert.equal(sessionJson.user.email, 'suman.cf@example.com');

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

    const lessonsRes = await fetch(`${workerUrl}/api/lessons`, {
      headers: { Origin: pagesOrigin, Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(lessonsRes.status, 200);

    // 4. Unknown endpoint returns JSON 404 (never HTML)
    const notFoundRes = await fetch(`${workerUrl}/api/not-a-real-route`);
    assert.equal(notFoundRes.status, 404);
    assert.ok((notFoundRes.headers.get('content-type') || '').includes('application/json'));
  } finally {
    if (stopWorker) await stopWorker();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('SQLite -> D1 migration script exports non-destructively, preserves row-count parity across all 20 tables, and preserves user login + data in Worker', async () => {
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
