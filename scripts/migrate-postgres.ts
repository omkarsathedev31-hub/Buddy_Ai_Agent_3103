import '../server/env-file.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { buildPgPoolConfig, getDatabaseUrl, type PgClientLike, type PgPoolLike } from '../server/pg-db.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');

export const REQUIRED_TABLES = [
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
] as const;

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
  totalFiles: number;
  existingTables: string[];
  missingTables: string[];
}

export function listMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR): string[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));
}

export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2);
      if (end === -1) break;
      current += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        current += sql.slice(i);
        break;
      }
      current += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === "'") {
          if (j + 1 < len && sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      current += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '"') {
          if (j + 1 < len && sql[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      current += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

export async function runPostgresMigrations(
  pool: PgPoolLike,
  opts: { migrationsDir?: string; dryRun?: boolean; statusOnly?: boolean } = {}
): Promise<MigrationRunResult> {
  const migrationsDir = opts.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const files = listMigrationFiles(migrationsDir);

  const runWithClient = async <T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> => {
    if (typeof pool.connect === 'function') {
      const client = await pool.connect();
      try {
        return await fn(client);
      } finally {
        client.release?.();
      }
    }
    return fn(pool);
  };

  return runWithClient(async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )
    `);

    const appliedRows = await client.query<{ filename: string }>(
      `SELECT filename FROM schema_migrations ORDER BY filename ASC`
    );
    const appliedSet = new Set(appliedRows.rows.map((r) => r.filename));

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const file of files) {
      if (appliedSet.has(file)) {
        skipped.push(file);
        continue;
      }
      if (opts.statusOnly || opts.dryRun) {
        applied.push(file);
        continue;
      }

      const rawSql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      if (/\b(?:DROP\s+TABLE|TRUNCATE\s+TABLE)\b/i.test(rawSql)) {
        throw new Error(`Refusing destructive migration statement in ${file}.`);
      }
      const statements = splitSqlStatements(rawSql);

      await client.query('BEGIN');
      try {
        for (const stmt of statements) {
          await client.query(stmt);
        }
        await client.query(
          `INSERT INTO schema_migrations (filename, applied_at) VALUES ($1, $2) ON CONFLICT (filename) DO NOTHING`,
          [file, new Date().toISOString()]
        );
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback secondary error
        }
        throw new Error(
          `Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const tableRows = await client.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename ASC`
    );
    const existingTables = tableRows.rows.map((r) => r.name);
    const existingSet = new Set(existingTables);
    const missingTables = REQUIRED_TABLES.filter((t) => !existingSet.has(t));

    return {
      applied,
      skipped,
      totalFiles: files.length,
      existingTables,
      missingTables,
    };
  });
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const statusOnly = args.has('--status');
  const dryRun = args.has('--dry-run');

  const url = getDatabaseUrl();
  if (!url) {
    console.error(
      'ERROR: DATABASE_URL is not set. Add your Neon PostgreSQL DATABASE_URL in .env or shell environment and retry.'
    );
    process.exit(1);
  }

  const pool = new pg.Pool(buildPgPoolConfig(url));
  try {
    const result = await runPostgresMigrations(pool, { statusOnly, dryRun });
    if (statusOnly) {
      console.log(`Applied migrations (${result.skipped.length}): ${result.skipped.join(', ') || 'none'}`);
      console.log(`Pending migrations (${result.applied.length}): ${result.applied.join(', ') || 'none'}`);
    } else if (dryRun) {
      console.log(`[dry-run] Would apply (${result.applied.length}): ${result.applied.join(', ') || 'none'}`);
      console.log(`[dry-run] Already applied (${result.skipped.length}): ${result.skipped.join(', ') || 'none'}`);
    } else {
      console.log(`Applied migrations (${result.applied.length}): ${result.applied.join(', ') || 'none (up to date)'}`);
      console.log(`Skipped already-applied (${result.skipped.length}): ${result.skipped.join(', ') || 'none'}`);
    }
    console.log(
      `Public tables present: ${result.existingTables.length} | Missing required tables: ${result.missingTables.length}`
    );
    if (!statusOnly && !dryRun && result.missingTables.length > 0) {
      console.error(`Missing tables: ${result.missingTables.join(', ')}`);
      process.exit(1);
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[Buddy DB Migrate Error]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
