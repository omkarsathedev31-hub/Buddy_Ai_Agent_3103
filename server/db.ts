import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseConfigError, type DatabaseStatus, type DbClient } from './db-types.ts';
import { isWorkerRuntime } from './env.ts';

export { DatabaseConfigError, type DatabaseStatus, type DbClient, type DbRunResult, type DbStatementSpec } from './db-types.ts';

interface DefaultDbProvider {
  getDb: () => DbClient;
  getDatabaseStatus: () => DatabaseStatus;
  closeDb?: () => void;
  resetDbForTests?: () => void;
}

const dbContextStore = new AsyncLocalStorage<DbClient>();
let defaultProvider: DefaultDbProvider | null = null;

export function registerDefaultDbProvider(provider: DefaultDbProvider): void {
  defaultProvider = provider;
}

export function runWithDb<T>(db: DbClient, fn: () => Promise<T>): Promise<T> {
  return dbContextStore.run(db, fn);
}

export function getActiveContextDb(): DbClient | null {
  return dbContextStore.getStore() ?? null;
}

export function getDb(): DbClient {
  const ctxDb = dbContextStore.getStore();
  if (ctxDb) {
    return ctxDb;
  }
  if (!isWorkerRuntime() && defaultProvider) {
    return defaultProvider.getDb();
  }
  throw new DatabaseConfigError(
    'Database binding is not configured. Bind a Cloudflare D1 database as "DB" in wrangler.jsonc (or initialize the local SQLite provider in Node.js).'
  );
}

export function getDatabaseStatus(): DatabaseStatus {
  const ctxDb = dbContextStore.getStore();
  if (ctxDb?.engine === 'd1') {
    return {
      engine: 'd1',
      durable: true,
      mode: 'cloudflare_d1',
      warning: null,
    };
  }
  if (!isWorkerRuntime() && defaultProvider) {
    return defaultProvider.getDatabaseStatus();
  }
  return {
    engine: 'd1',
    durable: false,
    mode: 'misconfigured',
    warning: 'Cloudflare D1 database binding "DB" is missing or uninitialized.',
  };
}

export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    const row = await getDb().queryOne<{ ok?: number }>('SELECT 1 AS ok');
    return row?.ok === 1;
  } catch {
    return false;
  }
}
