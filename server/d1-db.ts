import { normalizeSqlParams, type DbClient, type DbRunResult, type DbStatementSpec } from './db-types.ts';

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = unknown>(colName?: string): Promise<T | null>;
  all<T = unknown>(): Promise<{ results?: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<T[]>;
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
    const row = await this.bind(sql, params).first<T>();
    return row ?? undefined;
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
