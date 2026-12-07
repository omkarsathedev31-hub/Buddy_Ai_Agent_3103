import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseConfigError, type DatabaseStatus, type DbClient } from './db-types.ts';
import { isRailwayRuntime, isVercelRuntime } from './env.ts';
import { closePgPool, getDatabaseUrl, getPgDb, getPostgresDatabaseStatus } from './pg-db.ts';

export {
  DatabaseConfigError,
  type DatabaseStatus,
  type DbClient,
  type DbRunResult,
  type DbStatementSpec,
} from './db-types.ts';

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

  // Always prefer Neon/PostgreSQL when DATABASE_URL (or POSTGRES_URL) is configured.
  if (getDatabaseUrl()) {
    return getPgDb();
  }

  // Never store persistent data on ephemeral container/serverless filesystems (Vercel or Railway).
  if (isVercelRuntime() || isRailwayRuntime()) {
    const target = isRailwayRuntime()
      ? 'Railway Service -> Variables'
      : 'Vercel Project Settings -> Environment Variables';
    throw new DatabaseConfigError(
      `DATABASE_URL is not configured. Add your Neon/Supabase PostgreSQL DATABASE_URL in ${target} and redeploy.`
    );
  }

  if (defaultProvider) {
    return defaultProvider.getDb();
  }

  throw new DatabaseConfigError(
    'No database is configured. Set DATABASE_URL to your Neon PostgreSQL connection string (or use local SQLite in development).'
  );
}

export function getDatabaseStatus(): DatabaseStatus {
  const ctxDb = dbContextStore.getStore();
  if (ctxDb?.engine === 'postgres') {
    return {
      engine: 'postgres',
      durable: true,
      mode: 'postgres_pool',
      warning: null,
    };
  }
  if (ctxDb?.engine === 'sqlite') {
    return {
      engine: 'sqlite',
      durable: true,
      mode: 'local_disk',
      warning: null,
    };
  }

  if (getDatabaseUrl()) {
    return getPostgresDatabaseStatus();
  }

  if (isVercelRuntime() || isRailwayRuntime()) {
    return getPostgresDatabaseStatus();
  }

  if (defaultProvider) {
    return defaultProvider.getDatabaseStatus();
  }

  return getPostgresDatabaseStatus();
}

export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    const row = await getDb().queryOne<{ ok?: number | string }>('SELECT 1 AS ok');
    return Number(row?.ok) === 1;
  } catch {
    return false;
  }
}

export async function closeActiveDatabases(): Promise<void> {
  await closePgPool();
  defaultProvider?.closeDb?.();
}
