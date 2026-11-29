import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

/**
 * FK-safe insertion order across all 21 Buddy Elder AI tables.
 * Parent tables precede child tables so D1 foreign keys succeed without toggling PRAGMA.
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

export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'boolean') {
    return value ? '1' : '0';
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const hex = Buffer.from(value).toString('hex');
    return `X'${hex}'`;
  }
  const str = String(value).replace(/'/g, "''");
  return `'${str}'`;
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

export function exportSqliteToD1Sql(opts: {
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
    `-- Buddy Elder AI SQLite -> Cloudflare D1 Data Export`,
    `-- Generated at: ${new Date().toISOString()}`,
    `-- Safe to re-run against an initialized D1 schema (INSERT OR IGNORE).`,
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

      const colInfo = db
        .prepare(`PRAGMA table_info(${quoteIdent(table)})`)
        .all() as Array<{ name: string }>;
      const columns = colInfo.map((c) => c.name);
      if (columns.length === 0) {
        counts[table] = 0;
        continue;
      }

      const rows = db
        .prepare(`SELECT ${columns.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)}`)
        .all() as Array<Record<string, unknown>>;

      counts[table] = rows.length;
      totalRows += rows.length;
      lines.push(`-- Table ${table}: ${rows.length} row(s)`);

      const colList = columns.map(quoteIdent).join(', ');
      for (const row of rows) {
        const values = columns.map((col) => sqlLiteral(row[col])).join(', ');
        lines.push(`INSERT OR IGNORE INTO ${quoteIdent(table)} (${colList}) VALUES (${values});`);
      }
      lines.push('');
    }
  } finally {
    db.close();
  }

  fs.writeFileSync(outSqlPath, lines.join('\n'), 'utf8');
  fs.writeFileSync(
    outCountsPath,
    JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        sourceDbPath,
        totalRows,
        counts,
      },
      null,
      2
    ),
    'utf8'
  );

  return {
    sourceDbPath,
    outSqlPath,
    outCountsPath,
    totalRows,
    counts,
  };
}

export function compareRowCounts(
  sourceCounts: Record<string, number>,
  destCounts: Record<string, number>
): RowCountParityReport {
  let allMatch = true;
  let totalSourceRows = 0;
  let totalDestRows = 0;
  const tables: RowCountParityRow[] = [];

  for (const table of MIGRATION_TABLES) {
    const src = Number(sourceCounts[table] ?? 0);
    const dst = Number(destCounts[table] ?? 0);
    const match = src === dst;
    if (!match) allMatch = false;
    totalSourceRows += src;
    totalDestRows += dst;
    tables.push({ table, sourceCount: src, destCount: dst, match });
  }

  return {
    allMatch,
    totalSourceRows,
    totalDestRows,
    tables,
  };
}

export function queryD1TableCounts(opts: {
  databaseName: string;
  target: 'local' | 'remote';
  persistTo?: string;
}): Record<string, number> {
  const sql = MIGRATION_TABLES.map(
    (table) => `SELECT '${table}' AS table_name, COUNT(*) AS cnt FROM ${quoteIdent(table)};`
  ).join(' ');

  const args = [
    'wrangler',
    'd1',
    'execute',
    opts.databaseName,
    opts.target === 'remote' ? '--remote' : '--local',
    ...(opts.persistTo ? ['--persist-to', opts.persistTo] : []),
    '--json',
    '--command',
    sql,
  ];

  const stdout = execFileSync('npx', args, { encoding: 'utf8' });
  const parsed = JSON.parse(stdout) as Array<{
    results?: Array<{ table_name?: string; cnt?: number }>;
  }>;
  const counts: Record<string, number> = {};
  for (const table of MIGRATION_TABLES) {
    counts[table] = 0;
  }
  if (Array.isArray(parsed)) {
    for (const batchItem of parsed) {
      for (const row of batchItem.results ?? []) {
        if (row.table_name && row.table_name in counts) {
          counts[row.table_name] = Number(row.cnt ?? 0);
        }
      }
    }
  }
  return counts;
}

export function applySqlFileToD1(opts: {
  databaseName: string;
  sqlPath: string;
  target: 'local' | 'remote';
  persistTo?: string;
}): void {
  const args = [
    'wrangler',
    'd1',
    'execute',
    opts.databaseName,
    opts.target === 'remote' ? '--remote' : '--local',
    ...(opts.persistTo ? ['--persist-to', opts.persistTo] : []),
    '--file',
    path.resolve(opts.sqlPath),
  ];
  execFileSync('npx', args, { stdio: 'inherit' });
}

function parseCliArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function printCliHelp(): void {
  console.log(`
Buddy Elder AI — SQLite to Cloudflare D1 Migration & Verification Utility

Usage:
  tsx scripts/migrate-sqlite-to-d1.ts [options]

Options:
  --source <path>       Source SQLite DB file (default: BUDDY_DB_PATH or ./data/buddy-elder.db)
  --out <path>          Output SQL dump path (default: ./data/d1-data-import.sql)
  --db <name>           D1 database name from wrangler.jsonc (default: buddy-ai-agent-db)
  --apply-local         Import generated SQL into local Wrangler D1 and verify row-count parity
  --apply-remote        Import generated SQL into remote Cloudflare D1 and verify row-count parity
  --verify-only         Skip export/import and verify source SQLite vs D1 row counts
  --persist-to <dir>    Optional Wrangler local D1 state directory
  --help                Show this help text
`);
}

function runCli(): void {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printCliHelp();
    return;
  }

  const sourceDbPath = path.resolve(
    typeof args.source === 'string'
      ? args.source
      : process.env.BUDDY_DB_PATH?.trim() || path.join(process.cwd(), 'data', 'buddy-elder.db')
  );
  const outSqlPath = path.resolve(
    typeof args.out === 'string'
      ? args.out
      : path.join(process.cwd(), 'data', 'd1-data-import.sql')
  );
  const databaseName = typeof args.db === 'string' ? args.db : 'buddy-ai-agent-db';
  const persistTo = typeof args['persist-to'] === 'string' ? args['persist-to'] : undefined;
  const target: 'local' | 'remote' | null = args['apply-remote']
    ? 'remote'
    : args['apply-local']
    ? 'local'
    : null;

  let sourceCounts: Record<string, number>;
  if (args['verify-only']) {
    sourceCounts = collectSqliteTableCounts(sourceDbPath);
    console.log('Collected source SQLite row counts:', sourceCounts);
  } else {
    const exported = exportSqliteToD1Sql({ sourceDbPath, outSqlPath });
    sourceCounts = exported.counts;
    console.log(`Exported ${exported.totalRows} total row(s) from ${exported.sourceDbPath}`);
    console.log(`SQL import file: ${exported.outSqlPath}`);
    console.log(`Row-count manifest: ${exported.outCountsPath}`);
  }

  if (target) {
    if (!args['verify-only']) {
      console.log(`Applying SQL export to ${target} D1 database "${databaseName}"...`);
      applySqlFileToD1({ databaseName, sqlPath: outSqlPath, target, persistTo });
    }
    console.log(`Verifying row-count parity against ${target} D1 database "${databaseName}"...`);
    const destCounts = queryD1TableCounts({ databaseName, target, persistTo });
    const parity = compareRowCounts(sourceCounts, destCounts);
    for (const row of parity.tables) {
      const tag = row.match ? 'OK' : 'MISMATCH';
      console.log(`  [${tag}] ${row.table}: source=${row.sourceCount}, d1=${row.destCount}`);
    }
    console.log(
      `Total rows: source=${parity.totalSourceRows}, d1=${parity.totalDestRows}, parity=${parity.allMatch ? 'MATCHED' : 'FAILED'}`
    );
    if (!parity.allMatch) {
      process.exit(1);
    }
  }
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  runCli();
}
