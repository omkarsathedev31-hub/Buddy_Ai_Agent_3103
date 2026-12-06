export interface DbStatementSpec {
  sql: string;
  params?: unknown[];
}

export interface DbRunResult {
  changes: number;
}

export interface DbClient {
  readonly engine: 'postgres' | 'sqlite';
  queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  execute(sql: string, params?: unknown[]): Promise<DbRunResult>;
  batch(statements: DbStatementSpec[]): Promise<void>;
}

export interface DatabaseStatus {
  engine: 'postgres' | 'sqlite';
  durable: boolean;
  mode: 'postgres_pool' | 'memory' | 'custom_path' | 'local_disk' | 'misconfigured';
  warning: string | null;
}

export class DatabaseConfigError extends Error {
  code = 'DATABASE_NOT_PERSISTENT';
  statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConfigError';
  }
}

export function normalizeSqlParams(params: unknown[] = []): unknown[] {
  return params.map((value) => (value === undefined ? null : value));
}
