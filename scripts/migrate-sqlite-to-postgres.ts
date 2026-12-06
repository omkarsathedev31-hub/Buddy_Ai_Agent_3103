import '../server/env-file.ts';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { buildPgPoolConfig, getDatabaseUrl, type PgPoolLike } from '../server/pg-db.ts';
import { runPostgresMigrations } from './migrate-postgres.ts';

/**
 * Foreign-key-safe parent-to-child order across all 21 Buddy Elder AI tables.
 */
export const MIGRATION_TABLES = [
  'users',
  'system_config',
  'user_settings',
  'user_preferences',
  'sessions',
  'password_resets',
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

export type MigrationTableName = (typeof MIGRATION_TABLES)[number];

export interface SqliteExportResult {
  sourceDbPath: string;
  outSqlPath: string;
  outCountsPath: string;
  totalRows: number;
  counts: Record<string, number>;
}

export interface RowCountParityRow {
  table: string;
  sourceCount: number;
  destCount: number;
  match: boolean;
}

export interface RowCountParityReport {
  allMatch: boolean;
  totalSourceRows: number;
  totalDestRows: number;
  tables: RowCountParityRow[];
}

export function pgSqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `'\\x${Buffer.from(value).toString('hex')}'::bytea`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export function collectSqliteTableCounts(dbPath: string): Record<string, number> {
  const resolved = path.resolve(dbPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Source SQLite database not found at: ${resolved}`);
  }
  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    const existingTables = new Set(
      (
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );

    const counts: Record<string, number> = {};
    for (const table of MIGRATION_TABLES) {
      if (!existingTables.has(table)) {
        counts[table] = 0;
        continue;
      }
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(table)}`)
        .get() as { cnt: number } | undefined;
      counts[table] = Number(row?.cnt ?? 0);
    }
    return counts;
  } finally {
    db.close();
  }
}

export function exportSqliteToPostgresSql(opts: {
  sourceDbPath: string;
  outSqlPath: string;
  outCountsPath?: string;
}): SqliteExportResult {
  const sourceDbPath = path.resolve(opts.sourceDbPath);
  const outSqlPath = path.resolve(opts.outSqlPath);
  const outCountsPath = path.resolve(
    opts.outCountsPath ?? outSqlPath.replace(/\.sql$/i, '') + '-counts.json'
  );

  if (!fs.existsSync(sourceDbPath)) {
    throw new Error(`Source SQLite database not found at: ${sourceDbPath}`);
  }

  fs.mkdirSync(path.dirname(outSqlPath), { recursive: true });
  fs.mkdirSync(path.dirname(outCountsPath), { recursive: true });

  const db = new DatabaseSync(sourceDbPath, { readOnly: true });
  const counts: Record<string, number> = {};
  const lines: string[] = [
    `-- Buddy Elder AI SQLite -> PostgreSQL (Neon) Non-Destructive Data Export`,
    `-- Generated at: ${new Date().toISOString()}`,
    `-- Safe to re-run: uses INSERT ... ON CONFLICT DO NOTHING (never deletes or overwrites rows).`,
    ``,
    `BEGIN;`,
    ``,
  ];

  let totalRows = 0;

  try {
    const existingTables = new Set(
      (
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );

    for (const table of MIGRATION_TABLES) {
      if (!existingTables.has(table)) {
        counts[table] = 0;
        lines.push(`-- Table ${table}: not present in source DB (0 rows)`);
        continue;
      }
      const rows = db.prepare(`SELECT * FROM ${quoteIdent(table)}`).all() as Array<Record<string, unknown>>;
      counts[table] = rows.length;
      totalRows += rows.length;
      if (rows.length === 0) {
        lines.push(`-- Table ${table}: 0 rows`);
        continue;
      }
      lines.push(`-- Table ${table}: ${rows.length} row(s)`);
      const columns = Object.keys(rows[0]);
      const colList = columns.map(quoteIdent).join(', ');
      for (const row of rows) {
        const vals = columns.map((col) => pgSqlLiteral(row[col])).join(', ');
        lines.push(`INSERT INTO ${quoteIdent(table)} (${colList}) VALUES (${vals}) ON CONFLICT DO NOTHING;`);
      }
      lines.push('');
    }
  } finally {
    db.close();
  }

  lines.push(`COMMIT;`, '');
  fs.writeFileSync(outSqlPath, lines.join('\n'), 'utf8');
  fs.writeFileSync(outCountsPath, JSON.stringify({ generatedAt: new Date().toISOString(), totalRows, counts }, null, 2), 'utf8');

  return { sourceDbPath, outSqlPath, outCountsPath, totalRows, counts };
}

export async function importSqliteIntoPostgres(opts: {
  sourceDbPath: string;
  pool: PgPoolLike;
}): Promise<{ insertedAttempts: number; parity: RowCountParityReport }> {
  const sourceDbPath = path.resolve(opts.sourceDbPath);
  if (!fs.existsSync(sourceDbPath)) {
    throw new Error(`Source SQLite database not found at: ${sourceDbPath}`);
  }

  await runPostgresMigrations(opts.pool);
  const sourceCounts = collectSqliteTableCounts(sourceDbPath);

  const sqlite = new DatabaseSync(sourceDbPath, { readOnly: true });
  let insertedAttempts = 0;
  try {
    const existingTables = new Set(
      (
        sqlite
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );

    const runImport = async (client: { query: PgPoolLike['query'] }) => {
      await client.query('BEGIN');
      try {
        for (const table of MIGRATION_TABLES) {
          if (!existingTables.has(table)) continue;
          const rows = sqlite.prepare(`SELECT * FROM ${quoteIdent(table)}`).all() as Array<Record<string, unknown>>;
          if (rows.length === 0) continue;
          const columns = Object.keys(rows[0]);
          const colList = columns.map(quoteIdent).join(', ');
          const placeholders = columns.map((_, idx) => `$${idx + 1}`).join(', ');
          const insertSql = `INSERT INTO ${quoteIdent(table)} (${colList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;
          for (const row of rows) {
            await client.query(insertSql, columns.map((col) => (row[col] === undefined ? null : row[col])));
            insertedAttempts += 1;
          }
        }
        await client.query('COMMIT');
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    };

    if (typeof opts.pool.connect === 'function') {
      const client = await opts.pool.connect();
      try {
        await runImport(client);
      } finally {
        client.release?.();
      }
    } else {
      await runImport(opts.pool);
    }
  } finally {
    sqlite.close();
  }

  const destCounts = await queryPostgresTableCounts(opts.pool);
  const parity = compareRowCounts(sourceCounts, destCounts);
  return { insertedAttempts, parity };
}

export async function queryPostgresTableCounts(pool: PgPoolLike): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of MIGRATION_TABLES) {
    const res = await pool.query<{ cnt: number | string }>(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(table)}`);
    counts[table] = Number(res.rows[0]?.cnt ?? 0);
  }
  return counts;
}

export function compareRowCounts(
  sourceCounts: Record<string, number>,
  destCounts: Record<string, number>
): RowCountParityReport {
  let totalSourceRows = 0;
  let totalDestRows = 0;
  const tables: RowCountParityRow[] = MIGRATION_TABLES.map((table) => {
    const sourceCount = Number(sourceCounts[table] ?? 0);
    const destCount = Number(destCounts[table] ?? 0);
    totalSourceRows += sourceCount;
    totalDestRows += destCount;
    return {
      table,
      sourceCount,
      destCount,
      match: destCount >= sourceCount,
    };
  });
  return {
    allMatch: tables.every((t) => t.match),
    totalSourceRows,
    totalDestRows,
    tables,
  };
}

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
Buddy Elder AI — SQLite to Neon PostgreSQL Migration Utility (Non-Destructive)

Usage:
  npm run db:migrate:sqlite-to-postgres -- [options]

Options:
  --source <path>    Source SQLite DB file (default: ./data/buddy-elder.db)
  --out <path>       Output PostgreSQL SQL dump (default: ./data/postgres-data-import.sql)
  --apply            Import directly into DATABASE_URL using parameterized queries (ON CONFLICT DO NOTHING)
  --verify-only      Verify row counts between source SQLite and DATABASE_URL without writing
`);
    return;
  }

  const sourceDbPath = getArgValue(args, '--source') || process.env.BUDDY_DB_PATH?.trim() || path.join(process.cwd(), 'data', 'buddy-elder.db');
  const outSqlPath = getArgValue(args, '--out') || path.join(process.cwd(), 'data', 'postgres-data-import.sql');
  const apply = args.includes('--apply');
  const verifyOnly = args.includes('--verify-only');

  if (!verifyOnly && !apply) {
    const exported = exportSqliteToPostgresSql({ sourceDbPath, outSqlPath });
    console.log(`Exported ${exported.totalRows} row(s) across 21 tables to ${exported.outSqlPath}`);
    console.log(`Row-count manifest written to ${exported.outCountsPath}`);
    return;
  }

  const url = getDatabaseUrl();
  if (!url) {
    console.error('ERROR: DATABASE_URL is required for --apply or --verify-only.');
    process.exit(1);
  }

  const pool = new pg.Pool(buildPgPoolConfig(url));
  try {
    if (verifyOnly) {
      const sourceCounts = collectSqliteTableCounts(sourceDbPath);
      const destCounts = await queryPostgresTableCounts(pool);
      const parity = compareRowCounts(sourceCounts, destCounts);
      console.log(`Source rows: ${parity.totalSourceRows} | PostgreSQL rows: ${parity.totalDestRows} | Valid: ${parity.allMatch}`);
      if (!parity.allMatch) {
        for (const row of parity.tables.filter((t) => !t.match)) {
          console.error(`  Mismatch in ${row.table}: source=${row.sourceCount}, postgres=${row.destCount}`);
        }
        process.exit(1);
      }
      return;
    }

    const result = await importSqliteIntoPostgres({ sourceDbPath, pool });
    console.log(`Processed ${result.insertedAttempts} row(s) with ON CONFLICT DO NOTHING.`);
    console.log(
      `Source rows: ${result.parity.totalSourceRows} | PostgreSQL rows: ${result.parity.totalDestRows} | Parity OK: ${result.parity.allMatch}`
    );
    if (!result.parity.allMatch) {
      process.exit(1);
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[Buddy SQLite->Postgres Migration Error]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
