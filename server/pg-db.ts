import pg from 'pg';
import {
  DatabaseConfigError,
  normalizeSqlParams,
  type DatabaseStatus,
  type DbClient,
  type DbRunResult,
  type DbStatementSpec,
} from './db-types.ts';
import { getRuntimeEnvVar, isPlaceholderValue, isVercelRuntime } from './env.ts';

// Parse PostgreSQL int8/bigint (OID 20, e.g. COUNT(*)) as JS numbers when safe.
pg.types.setTypeParser(20, (val: string) => {
  const num = Number(val);
  return Number.isSafeInteger(num) ? num : val;
});

export interface PgQueryResultLike<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number | null;
  affectedRows?: number | null;
}

export interface PgClientLike {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResultLike<T>>;
  release?: () => void;
}

export interface PgPoolLike extends PgClientLike {
  connect?: () => Promise<PgClientLike>;
  end?: () => Promise<void>;
}

export interface PgConnectionCheckResult {
  connected: boolean;
  engine: 'postgres';
  latencyMs: number;
  error?: string;
}

/**
 * Safely converts unquoted `?` SQLite-style parameter placeholders into PostgreSQL `$1, $2, ...`
 * positional parameters without touching string literals, quoted identifiers, dollar-quoted blocks,
 * or SQL comments. Values are never concatenated into the SQL string.
 */
export function convertPlaceholdersToPg(sql: string): string {
  let out = '';
  let paramIndex = 1;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Single-line SQL comment: -- ... \n
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // Block SQL comment: /* ... */
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Single-quoted literal: '...' (with '' escape)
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
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Double-quoted identifier: "..." (with "" escape)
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
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Dollar-quoted literal: $tag$...$tag$
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) {
          out += sql.slice(i);
          break;
        }
        out += sql.slice(i, end + tag.length);
        i = end + tag.length;
        continue;
      }
    }

    if (ch === '?') {
      out += `$${paramIndex++}`;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function getDatabaseUrl(): string | null {
  const candidates = [
    getRuntimeEnvVar('DATABASE_URL'),
    getRuntimeEnvVar('POSTGRES_URL'),
    getRuntimeEnvVar('NEON_DATABASE_URL'),
  ];
  for (const raw of candidates) {
    if (!raw || isPlaceholderValue(raw)) continue;
    let cleaned = raw.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
    for (let i = 0; i < 3; i++) {
      const before = cleaned;
      cleaned = cleaned
        .replace(/^(?:export\s+)?(?:DATABASE_URL|POSTGRES_URL|NEON_DATABASE_URL)\s*=\s*/i, '')
        .replace(/^psql\s+/i, '')
        .trim()
        .replace(/^["'`\u201C\u201D\u2018\u2019]+|["'`\u201C\u201D\u2018\u2019]+$/g, '')
        .trim();
      if (cleaned === before) break;
    }
    if (!cleaned || isPlaceholderValue(cleaned)) continue;
    if (/^(?:postgres|postgresql):\/\//i.test(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

export function buildPgPoolConfig(connectionString: string): pg.PoolConfig {
  let ssl: pg.PoolConfig['ssl'];
  try {
    const parsed = new URL(connectionString);
    const hostname = parsed.hostname.toLowerCase();
    const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
    const isLocal = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';

    if (sslMode === 'disable') {
      ssl = false;
    } else if (!isLocal || (sslMode && sslMode !== 'allow' && sslMode !== 'prefer')) {
      ssl = {
        rejectUnauthorized: getRuntimeEnvVar('PG_SSL_REJECT_UNAUTHORIZED') !== 'false',
      };
    }
  } catch {
    ssl = {
      rejectUnauthorized: getRuntimeEnvVar('PG_SSL_REJECT_UNAUTHORIZED') !== 'false',
    };
  }

  const parsedMax = Number(getRuntimeEnvVar('PG_POOL_MAX'));
  const defaultMax = isVercelRuntime() ? 5 : 10;
  const max = Number.isFinite(parsedMax) && parsedMax >= 1 && parsedMax <= 50 ? Math.floor(parsedMax) : defaultMax;

  return {
    connectionString,
    ssl,
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  };
}

export class PgDbClient implements DbClient {
  readonly engine = 'postgres' as const;
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const pgSql = convertPlaceholdersToPg(sql);
    const normalized = normalizeSqlParams(params);
    const result = await this.pool.query<T>(pgSql, normalized);
    return Array.isArray(result.rows) ? result.rows[0] : undefined;
  }

  async queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const pgSql = convertPlaceholdersToPg(sql);
    const normalized = normalizeSqlParams(params);
    const result = await this.pool.query<T>(pgSql, normalized);
    return Array.isArray(result.rows) ? result.rows : [];
  }

  async execute(sql: string, params: unknown[] = []): Promise<DbRunResult> {
    const pgSql = convertPlaceholdersToPg(sql);
    const normalized = normalizeSqlParams(params);
    const result = await this.pool.query(pgSql, normalized);
    const count =
      typeof result.rowCount === 'number'
        ? result.rowCount
        : typeof result.affectedRows === 'number'
        ? result.affectedRows
        : 0;
    return { changes: count };
  }

  async batch(statements: DbStatementSpec[]): Promise<void> {
    if (statements.length === 0) return;

    if (typeof this.pool.connect === 'function') {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        for (const item of statements) {
          const pgSql = convertPlaceholdersToPg(item.sql);
          const normalized = normalizeSqlParams(item.params ?? []);
          await client.query(pgSql, normalized);
        }
        await client.query('COMMIT');
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve original error
        }
        throw err;
      } finally {
        client.release?.();
      }
      return;
    }

    // Single-connection PgClientLike fallback (e.g. PGlite in tests)
    await this.pool.query('BEGIN');
    try {
      for (const item of statements) {
        const pgSql = convertPlaceholdersToPg(item.sql);
        const normalized = normalizeSqlParams(item.params ?? []);
        await this.pool.query(pgSql, normalized);
      }
      await this.pool.query('COMMIT');
    } catch (err) {
      try {
        await this.pool.query('ROLLBACK');
      } catch {
        // Preserve original error
      }
      throw err;
    }
  }
}

interface GlobalPgCache {
  __buddyPgPool?: pg.Pool;
  __buddyPgUrl?: string;
  __buddyPgClient?: PgDbClient;
}

const globalCache = globalThis as unknown as GlobalPgCache;

export function getPgPool(): pg.Pool {
  const url = getDatabaseUrl();
  if (!url) {
    throw new DatabaseConfigError(
      'DATABASE_URL is not configured. Set your Neon PostgreSQL DATABASE_URL environment variable (starting with postgresql://) and redeploy.'
    );
  }

  if (globalCache.__buddyPgPool && globalCache.__buddyPgUrl === url) {
    return globalCache.__buddyPgPool;
  }

  if (globalCache.__buddyPgPool) {
    void globalCache.__buddyPgPool.end().catch(() => {});
  }

  const pool = new pg.Pool(buildPgPoolConfig(url));
  pool.on('error', (err) => {
    console.error('[Buddy PostgreSQL Pool Error]', err.message);
  });

  globalCache.__buddyPgPool = pool;
  globalCache.__buddyPgUrl = url;
  globalCache.__buddyPgClient = new PgDbClient(pool);
  return pool;
}

export function getPgDb(): PgDbClient {
  const pool = getPgPool();
  if (!globalCache.__buddyPgClient) {
    globalCache.__buddyPgClient = new PgDbClient(pool);
  }
  return globalCache.__buddyPgClient;
}

export function getPostgresDatabaseStatus(): DatabaseStatus {
  const url = getDatabaseUrl();
  if (!url) {
    return {
      engine: 'postgres',
      durable: false,
      mode: 'misconfigured',
      warning:
        'DATABASE_URL is not configured. Add your Neon PostgreSQL connection string in Vercel Project Settings -> Environment Variables.',
    };
  }
  return {
    engine: 'postgres',
    durable: true,
    mode: 'postgres_pool',
    warning: null,
  };
}

export async function testPostgresConnection(client?: PgDbClient): Promise<PgConnectionCheckResult> {
  const startedAt = Date.now();
  try {
    const db = client ?? getPgDb();
    const row = await db.queryOne<{ ok?: number | string }>('SELECT 1 AS ok');
    const connected = Number(row?.ok) === 1;
    return {
      connected,
      engine: 'postgres',
      latencyMs: Date.now() - startedAt,
      ...(connected ? {} : { error: 'PostgreSQL health query returned an unexpected result.' }),
    };
  } catch (err) {
    return {
      connected: false,
      engine: 'postgres',
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function closePgPool(): Promise<void> {
  const pool = globalCache.__buddyPgPool;
  globalCache.__buddyPgPool = undefined;
  globalCache.__buddyPgUrl = undefined;
  globalCache.__buddyPgClient = undefined;
  if (pool) {
    await pool.end();
  }
}
