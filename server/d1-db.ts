import { normalizeSqlParams, type DbClient, type DbRunResult, type DbStatementSpec } from './db-types.ts';

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first?<T = unknown>(colName?: string): Promise<T | null>;
  all<T = unknown>(): Promise<{ results?: T[]; success?: boolean }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<T[]>;
}

export interface D1ConnectionCheckResult {
  connected: boolean;
  engine: 'd1';
  latencyMs: number;
  error?: string;
}

export async function testD1Connection(d1?: D1DatabaseLike): Promise<D1ConnectionCheckResult> {
  if (!d1) {
    return {
      connected: false,
      engine: 'd1',
      latencyMs: 0,
      error: 'Cloudflare D1 database binding "DB" is not configured.',
    };
  }
  const startedAt = Date.now();
  try {
    const result = await d1.prepare('SELECT 1 AS ok').all<{ ok?: number }>();
    const row = Array.isArray(result.results) ? result.results[0] : undefined;
    const connected = row?.ok === 1;
    return {
      connected,
      engine: 'd1',
      latencyMs: Date.now() - startedAt,
      ...(connected ? {} : { error: 'D1 health query returned an unexpected result.' }),
    };
  } catch (err) {
    return {
      connected: false,
      engine: 'd1',
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export class D1DbClient implements DbClient {
  readonly engine = 'd1' as const;
  private readonly d1: D1DatabaseLike;

  constructor(d1: D1DatabaseLike) {
    this.d1 = d1;
  }

  private bind(sql: string, params: unknown[] = []): D1PreparedStatementLike {
    const stmt = this.d1.prepare(sql);
    const normalized = normalizeSqlParams(params);
    return normalized.length > 0 ? stmt.bind(...normalized) : stmt;
  }

  async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const result = await this.bind(sql, params).all<T>();
    return Array.isArray(result.results) ? result.results[0] : undefined;
  }

  async queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.bind(sql, params).all<T>();
    return Array.isArray(result.results) ? result.results : [];
  }

  async execute(sql: string, params: unknown[] = []): Promise<DbRunResult> {
    const result = await this.bind(sql, params).run();
    return { changes: result.meta?.changes ?? 0 };
  }

  async batch(statements: DbStatementSpec[]): Promise<void> {
    if (statements.length === 0) return;
    const prepared = statements.map((item) => this.bind(item.sql, item.params ?? []));
    await this.d1.batch(prepared);
  }
}
