import type { DbClient, DbStatementSpec } from './db-types.ts';
import { getRuntimeEnvVar } from './env.ts';

export const PG_REQUIRED_TABLES = [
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

const SCHEMA_LOCK_KEY = 728194631;

/**
 * Embedded, idempotent, non-destructive PostgreSQL DDL matching:
 * - migrations/0001_initial_schema.sql
 * - migrations/0002_user_preferences_and_auth_indexes.sql
 *
 * Kept inline so Vercel serverless bundles (`api/index.ts`) can safely initialize
 * an empty Neon PostgreSQL database without relying on filesystem SQL tracing.
 * Never contains DROP, TRUNCATE, or DELETE statements.
 */
export const PG_SCHEMA_MIGRATIONS: ReadonlyArray<{
  filename: string;
  statements: readonly string[];
}> = [
  {
    filename: '0001_initial_schema.sql',
    statements: [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        phone TEXT,
        role TEXT NOT NULL CHECK (role IN ('senior', 'caregiver', 'admin')),
        password_hash TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'hi', 'mr', 'hinglish')),
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS password_resets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS system_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS user_settings (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        text_size TEXT NOT NULL DEFAULT 'normal' CHECK (text_size IN ('sm', 'normal', 'lg', 'xl')),
        contrast_mode TEXT NOT NULL DEFAULT 'standard' CHECK (contrast_mode IN ('standard', 'high')),
        theme TEXT NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark')),
        reduced_motion INTEGER NOT NULL DEFAULT 0,
        voice_enabled INTEGER NOT NULL DEFAULT 1,
        voice_speed TEXT NOT NULL DEFAULT 'normal' CHECK (voice_speed IN ('slow', 'normal', 'fast')),
        voice_name TEXT,
        notifications_enabled INTEGER NOT NULL DEFAULT 1,
        onboarding_completed INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS emergency_contacts (
        id TEXT PRIMARY KEY,
        senior_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        relationship TEXT NOT NULL,
        phone TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS caregiver_links (
        id TEXT PRIMARY KEY,
        senior_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        caregiver_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        invite_code TEXT NOT NULL UNIQUE,
        relationship TEXT NOT NULL DEFAULT 'Family Member',
        sharing_level TEXT NOT NULL DEFAULT 'balanced' CHECK (sharing_level IN ('minimal', 'balanced', 'full')),
        permissions_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS permission_requests (
        id TEXT PRIMARY KEY,
        link_id TEXT NOT NULL REFERENCES caregiver_links(id) ON DELETE CASCADE,
        senior_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        caregiver_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        requested_level TEXT NOT NULL CHECK (requested_level IN ('minimal', 'balanced', 'full')),
        requested_permissions_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
        reviewed_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS permission_history (
        id TEXT PRIMARY KEY,
        senior_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        link_id TEXT,
        action TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'en',
        last_status TEXT NOT NULL DEFAULT 'idle' CHECK (last_status IN ('idle', 'pending', 'responded', 'failed')),
        last_error_code TEXT,
        last_error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'en',
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS check_ins (
        id TEXT PRIMARY KEY,
        senior_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        checkin_date TEXT NOT NULL,
        mood TEXT NOT NULL CHECK (mood IN ('good', 'okay', 'not_good')),
        medication_taken TEXT,
        needs_help INTEGER,
        wants_family_call INTEGER,
        feels_safe INTEGER,
        note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(senior_id, checkin_date)
      )`,
      `CREATE TABLE IF NOT EXISTS scam_assessments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        input_type TEXT NOT NULL,
        content TEXT NOT NULL,
        risk_level TEXT NOT NULL CHECK (risk_level IN ('GREEN', 'YELLOW', 'RED')),
        explanation TEXT NOT NULL,
        indicators_json TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS lesson_progress (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        lesson_id TEXT NOT NULL,
        completed_steps_json TEXT NOT NULL,
        is_completed INTEGER NOT NULL DEFAULT 0,
        last_step INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        UNIQUE(user_id, lesson_id)
      )`,
      `CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY,
        senior_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('critical', 'warning', 'informational')),
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        explanation TEXT NOT NULL,
        recommended_action TEXT NOT NULL,
        dedupe_key TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'resolved')),
        reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        senior_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        scheduled_for TEXT NOT NULL,
        voice_enabled INTEGER NOT NULL DEFAULT 1,
        delivery_status TEXT NOT NULL DEFAULT 'scheduled' CHECK (delivery_status IN ('scheduled', 'sent', 'acknowledged', 'failed')),
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS messaging_onboarding (
        id TEXT PRIMARY KEY,
        senior_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        setup_mode TEXT NOT NULL DEFAULT 'self' CHECK (setup_mode IN ('self', 'caregiver_assisted')),
        senior_phone TEXT,
        status TEXT NOT NULL DEFAULT 'not_started' CHECK (
          status IN ('not_started', 'instructions_viewed', 'ready_to_send', 'user_confirmed', 'backend_verified')
        ),
        verified_at TEXT,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash)`,
      `CREATE INDEX IF NOT EXISTS idx_caregiver_links_senior ON caregiver_links(senior_id, status)`,
      `CREATE INDEX IF NOT EXISTS idx_caregiver_links_caregiver ON caregiver_links(caregiver_id, status)`,
      `CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_checkins_senior_date ON check_ins(senior_id, checkin_date DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_alerts_senior_status ON alerts(senior_id, status, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_alerts_dedupe ON alerts(senior_id, dedupe_key)`,
      `CREATE INDEX IF NOT EXISTS idx_reminders_senior ON reminders(senior_id, scheduled_for)`,
      `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, created_at DESC)`,
    ],
  },
  {
    filename: '0002_user_preferences_and_auth_indexes.sql',
    statements: [
      `CREATE TABLE IF NOT EXISTS user_preferences (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        preference_key TEXT NOT NULL,
        preference_value TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        UNIQUE(user_id, preference_key)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_users_email_active ON users(email, is_active)`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_user_expires ON sessions(user_id, expires_at)`,
      `CREATE INDEX IF NOT EXISTS idx_password_resets_user_created ON password_resets(user_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_conversations_user_updated ON conversations(user_id, updated_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_logs_user_created ON audit_logs(user_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_user_preferences_user ON user_preferences(user_id, category, preference_key)`,
    ],
  },
];

const readyClients = new WeakSet<DbClient>();
const inFlightClients = new WeakMap<DbClient, Promise<boolean>>();

export function isAutoMigrateEnabled(): boolean {
  const raw = getRuntimeEnvVar('BUDDY_AUTO_MIGRATE');
  if (!raw) return true;
  const lowered = raw.trim().toLowerCase();
  return lowered !== 'false' && lowered !== '0' && lowered !== 'off' && lowered !== 'no';
}

export function isMissingRelationError(err: unknown): { missing: boolean; table?: string } {
  const message = err instanceof Error ? err.message : String(err ?? '');
  const pgCode =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  const sqliteMissingMatch = message.match(/no such table:\s*([a-z0-9_]+)/i);
  const pgMissingMatch = message.match(/relation\s+"?(?:public\.)?([a-z0-9_]+)"?\s+does not exist/i);
  if (pgCode === '42P01' || sqliteMissingMatch || pgMissingMatch) {
    return {
      missing: true,
      table: pgMissingMatch?.[1] || sqliteMissingMatch?.[1] || 'unknown',
    };
  }
  return { missing: false };
}

/**
 * Ensures all 21 Buddy Elder AI PostgreSQL tables and 15 indexes exist.
 * - Instant no-op once verified for a given DbClient instance.
 * - Single-flight per DbClient + PostgreSQL transaction advisory lock across serverless cold starts.
 * - Fast path: if all 21 tables already exist, executes zero DDL statements.
 * - Non-destructive: only executes CREATE TABLE/INDEX IF NOT EXISTS and records applied filenames
 *   in schema_migrations so `npm run db:migrate` stays in sync.
 */
export async function ensurePostgresSchema(db: DbClient): Promise<{ ready: boolean; created: boolean }> {
  if (db.engine !== 'postgres' || !isAutoMigrateEnabled()) {
    return { ready: true, created: false };
  }

  if (readyClients.has(db)) {
    return { ready: true, created: false };
  }

  const existingPromise = inFlightClients.get(db);
  if (existingPromise) {
    const created = await existingPromise;
    return { ready: true, created };
  }

  const initPromise = (async (): Promise<boolean> => {
    const tableRows = await db.queryAll<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`
    );
    const existingSet = new Set(tableRows.map((r) => r.name));
    const missing = PG_REQUIRED_TABLES.filter((t) => !existingSet.has(t));

    if (missing.length === 0) {
      readyClients.add(db);
      return false;
    }

    const nowIso = new Date().toISOString();
    const statements: DbStatementSpec[] = [
      { sql: `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK_KEY})` },
      {
        sql: `CREATE TABLE IF NOT EXISTS schema_migrations (
          filename TEXT PRIMARY KEY,
          applied_at TEXT NOT NULL
        )`,
      },
    ];

    for (const migration of PG_SCHEMA_MIGRATIONS) {
      for (const stmt of migration.statements) {
        statements.push({ sql: stmt });
      }
      statements.push({
        sql: `INSERT INTO schema_migrations (filename, applied_at) VALUES (?, ?) ON CONFLICT (filename) DO NOTHING`,
        params: [migration.filename, nowIso],
      });
    }

    await db.batch(statements);
    readyClients.add(db);
    console.log(
      `[Buddy PostgreSQL Schema] Auto-initialized ${missing.length} missing table(s) non-destructively (21 tables, 15 indexes ready).`
    );
    return true;
  })();

  inFlightClients.set(db, initPromise);
  try {
    const created = await initPromise;
    return { ready: true, created };
  } catch (err) {
    inFlightClients.delete(db);
    throw err;
  }
}
