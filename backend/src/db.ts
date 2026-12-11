import sqlite3 from 'sqlite3';
import { open, Database as SqliteDatabase } from 'sqlite';
import { Pool, PoolClient, types as pgTypes } from 'pg';
import fs from 'fs';
import path from 'path';
import { runMigrations, AppliedMigration } from './migrations';

// Parse PostgreSQL INT8 (COUNT, BIGINT SUM/ID) and NUMERIC floats to JS numbers
// so API payloads stay numeric-compatible with SQLite responses.
pgTypes.setTypeParser(20, (val: string) => parseInt(val, 10));
pgTypes.setTypeParser(1700, (val: string) => parseFloat(val));

export type DbDialect = 'sqlite' | 'postgres';

export interface DbRunResult {
  changes?: number;
  lastID?: number;
  rowCount?: number;
}

export interface AppDatabase {
  readonly dialect: DbDialect;
  get<T = any>(sql: string, params?: any[]): Promise<T | undefined>;
  all<T = any[]>(sql: string, params?: any[]): Promise<T>;
  run(sql: string, params?: any[]): Promise<DbRunResult>;
  exec(sql: string): Promise<void>;
  insertReturningId(sql: string, params?: any[]): Promise<number>;
  withTransaction<T>(fn: (tx: AppDatabase) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type Database = AppDatabase;

let db: AppDatabase | null = null;
let currentDbPath: string | null = null;
let appliedMigrations: AppliedMigration[] = [];

export function resolveDataDir(): string {
  const dataDir = (process.env.DATA_DIR || process.env.RENDER_DISK_PATH || '').trim();
  if (dataDir) {
    return path.resolve(dataDir);
  }
  if (process.env.DB_PATH && process.env.DB_PATH.trim().length > 0) {
    return path.dirname(path.resolve(process.env.DB_PATH.trim()));
  }
  return path.resolve(__dirname, '..');
}

export function resolveDefaultDbPath(): string {
  if (process.env.DB_PATH && process.env.DB_PATH.trim().length > 0) {
    return path.resolve(process.env.DB_PATH.trim());
  }
  const explicitDataDir = (process.env.DATA_DIR || process.env.RENDER_DISK_PATH || '').trim();
  if (explicitDataDir) {
    return path.join(path.resolve(explicitDataDir), 'leads.db');
  }
  return path.resolve(__dirname, '..', 'leads.db');
}

export function resolveExportsDir(): string {
  const configured = (process.env.DAILY_EXPORT_DIR || '').trim();
  return configured ? path.resolve(configured) : path.join(resolveDataDir(), 'exports');
}

export function resolveBackupsDir(): string {
  const configured = (process.env.BACKUPS_DIR || '').trim();
  return configured ? path.resolve(configured) : path.join(resolveDataDir(), 'backups');
}

export function resolveImportsDir(): string {
  const configured = (process.env.ALLOWED_IMPORT_DIR || '').trim();
  if (configured) {
    return path.resolve(configured);
  }
  const hasPersistentEnv = Boolean(
    (process.env.DB_PATH || '').trim() ||
    (process.env.DATA_DIR || '').trim() ||
    (process.env.RENDER_DISK_PATH || '').trim()
  );
  return hasPersistentEnv
    ? path.join(resolveDataDir(), 'imports')
    : path.resolve(__dirname, '..', 'imports');
}

/**
 * Convert SQLite-style positional `?` placeholders into PostgreSQL `$1, $2, ...`
 * while preserving `?` characters inside string literals, quoted identifiers, and comments.
 */
export function convertPlaceholdersToPg(sql: string): string {
  let out = '';
  let paramIdx = 1;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];

    // Single-quoted string literal (handles '' escape)
    if (ch === "'") {
      out += ch;
      i++;
      while (i < len) {
        out += sql[i];
        if (sql[i] === "'") {
          if (i + 1 < len && sql[i + 1] === "'") {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Double-quoted identifier (handles "" escape)
    if (ch === '"') {
      out += ch;
      i++;
      while (i < len) {
        out += sql[i];
        if (sql[i] === '"') {
          if (i + 1 < len && sql[i + 1] === '"') {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Line comment --
    if (ch === '-' && i + 1 < len && sql[i + 1] === '-') {
      while (i < len && sql[i] !== '\n') {
        out += sql[i++];
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && i + 1 < len && sql[i + 1] === '*') {
      out += '/*';
      i += 2;
      while (i < len) {
        if (sql[i] === '*' && i + 1 < len && sql[i + 1] === '/') {
          out += '*/';
          i += 2;
          break;
        }
        out += sql[i++];
      }
      continue;
    }

    if (ch === '?') {
      out += `$${paramIdx++}`;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

function normalizePgParams(params?: any[]): any[] {
  if (!params || params.length === 0) return [];
  return params.map((p) => (p === undefined ? null : p));
}

function isPostgresConnectionString(value?: string): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith('postgres://') || trimmed.startsWith('postgresql://');
}

function sanitizeConnectionDisplay(connectionString: string): string {
  try {
    const u = new URL(connectionString);
    return `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}${u.pathname}`;
  } catch {
    return 'postgresql://[configured]';
  }
}

function buildPgSslConfig(connectionString: string): boolean | { rejectUnauthorized: boolean } {
  const envSslMode = (process.env.PGSSLMODE || '').trim().toLowerCase();
  if (envSslMode === 'disable') return false;

  try {
    const u = new URL(connectionString);
    const qsMode = (u.searchParams.get('sslmode') || '').trim().toLowerCase();
    if (qsMode === 'disable') return false;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1') {
      return qsMode === 'require' ? { rejectUnauthorized: false } : false;
    }
    return { rejectUnauthorized: false };
  } catch {
    return { rejectUnauthorized: false };
  }
}

function stripConflictingSslParams(connectionString: string): string {
  try {
    const u = new URL(connectionString);
    u.searchParams.delete('sslmode');
    return u.toString();
  } catch {
    return connectionString;
  }
}

class SqliteDbAdapter implements AppDatabase {
  readonly dialect: DbDialect = 'sqlite';
  private savepointSeq = 0;
  private readonly isTxScope: boolean;

  constructor(private readonly raw: SqliteDatabase, isTxScope: boolean = false) {
    this.isTxScope = isTxScope;
  }

  get rawSqlite(): SqliteDatabase {
    return this.raw;
  }

  async get<T = any>(sql: string, params: any[] = []): Promise<T | undefined> {
    return this.raw.get<T>(sql, params);
  }

  async all<T = any[]>(sql: string, params: any[] = []): Promise<T> {
    return this.raw.all<T>(sql, params);
  }

  async run(sql: string, params: any[] = []): Promise<DbRunResult> {
    const res = await this.raw.run(sql, params);
    return {
      changes: res.changes,
      lastID: res.lastID,
      rowCount: res.changes
    };
  }

  async exec(sql: string): Promise<void> {
    await this.raw.exec(sql);
  }

  async insertReturningId(sql: string, params: any[] = []): Promise<number> {
    const res = await this.raw.run(sql, params);
    if (res.lastID === undefined) {
      throw new Error('Expected lastID from SQLite INSERT');
    }
    return res.lastID;
  }

  async withTransaction<T>(fn: (tx: AppDatabase) => Promise<T>): Promise<T> {
    if (this.isTxScope) {
      const sp = `sp_${++this.savepointSeq}`;
      await this.raw.exec(`SAVEPOINT ${sp}`);
      try {
        const result = await fn(this);
        await this.raw.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        await this.raw.exec(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
        await this.raw.exec(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
        throw err;
      }
    }

    return runSerializedSqliteTx(this.raw, async () => {
      const txAdapter = new SqliteDbAdapter(this.raw, true);
      return fn(txAdapter);
    });
  }

  async close(): Promise<void> {
    if (!this.isTxScope) {
      await this.raw.close();
    }
  }
}

class PgClientAdapter implements AppDatabase {
  readonly dialect: DbDialect = 'postgres';
  private savepointSeq = 0;

  constructor(
    private readonly client: PoolClient,
    private readonly poolRef?: Pool
  ) {}

  async get<T = any>(sql: string, params?: any[]): Promise<T | undefined> {
    const res = await this.client.query(convertPlaceholdersToPg(sql), normalizePgParams(params));
    return res.rows[0] as T | undefined;
  }

  async all<T = any[]>(sql: string, params?: any[]): Promise<T> {
    const res = await this.client.query(convertPlaceholdersToPg(sql), normalizePgParams(params));
    return res.rows as unknown as T;
  }

  async run(sql: string, params?: any[]): Promise<DbRunResult> {
    const res = await this.client.query(convertPlaceholdersToPg(sql), normalizePgParams(params));
    const count = res.rowCount ?? 0;
    const returnedId = res.rows?.[0]?.id;
    return {
      changes: count,
      rowCount: count,
      lastID: returnedId !== undefined ? Number(returnedId) : undefined
    };
  }

  async exec(sql: string): Promise<void> {
    await this.client.query(sql);
  }

  async insertReturningId(sql: string, params?: any[]): Promise<number> {
    const hasReturning = /\breturning\b/i.test(sql);
    const finalSql = hasReturning ? sql : `${sql.trim().replace(/;$/, '')} RETURNING id`;
    const res = await this.client.query(convertPlaceholdersToPg(finalSql), normalizePgParams(params));
    const id = res.rows?.[0]?.id;
    if (id === undefined || id === null) {
      throw new Error('Expected RETURNING id from PostgreSQL INSERT');
    }
    return Number(id);
  }

  async withTransaction<T>(fn: (tx: AppDatabase) => Promise<T>): Promise<T> {
    const sp = `sp_${++this.savepointSeq}`;
    await this.client.query(`SAVEPOINT ${sp}`);
    try {
      const result = await fn(this);
      await this.client.query(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      await this.client.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
      await this.client.query(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
      throw err;
    }
  }

  async close(): Promise<void> {
    // Transaction-scoped client lifecycle is managed by PgPoolAdapter.withTransaction
  }
}

export class PgPoolAdapter implements AppDatabase {
  readonly dialect: DbDialect = 'postgres';

  constructor(private readonly pool: Pool) {}

  get rawPool(): Pool {
    return this.pool;
  }

  async get<T = any>(sql: string, params?: any[]): Promise<T | undefined> {
    const res = await this.pool.query(convertPlaceholdersToPg(sql), normalizePgParams(params));
    return res.rows[0] as T | undefined;
  }

  async all<T = any[]>(sql: string, params?: any[]): Promise<T> {
    const res = await this.pool.query(convertPlaceholdersToPg(sql), normalizePgParams(params));
    return res.rows as unknown as T;
  }

  async run(sql: string, params?: any[]): Promise<DbRunResult> {
    const res = await this.pool.query(convertPlaceholdersToPg(sql), normalizePgParams(params));
    const count = res.rowCount ?? 0;
    const returnedId = res.rows?.[0]?.id;
    return {
      changes: count,
      rowCount: count,
      lastID: returnedId !== undefined ? Number(returnedId) : undefined
    };
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async insertReturningId(sql: string, params?: any[]): Promise<number> {
    const hasReturning = /\breturning\b/i.test(sql);
    const finalSql = hasReturning ? sql : `${sql.trim().replace(/;$/, '')} RETURNING id`;
    const res = await this.pool.query(convertPlaceholdersToPg(finalSql), normalizePgParams(params));
    const id = res.rows?.[0]?.id;
    if (id === undefined || id === null) {
      throw new Error('Expected RETURNING id from PostgreSQL INSERT');
    }
    return Number(id);
  }

  async withTransaction<T>(fn: (tx: AppDatabase) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const txAdapter = new PgClientAdapter(client, this.pool);
      const result = await fn(txAdapter);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Run a unit of work under a dedicated PostgreSQL session advisory lock
   * (used for startup migration locking and multi-instance scheduler protection).
   */
  async withAdvisoryLock<T>(lockId: number, fn: (txOrClient: AppDatabase) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [lockId]);
      const clientAdapter = new PgClientAdapter(client, this.pool);
      return await fn(clientAdapter);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [lockId]).catch(() => {});
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

const txQueues = new WeakMap<SqliteDatabase, Promise<void>>();

async function runSerializedSqliteTx<T>(
  raw: SqliteDatabase,
  fn: () => Promise<T>
): Promise<T> {
  const prev = txQueues.get(raw) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((res) => { release = res; });
  txQueues.set(raw, prev.then(() => next, () => next));

  await prev;
  try {
    await raw.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn();
      await raw.exec('COMMIT');
      return result;
    } catch (err) {
      await raw.exec('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    release();
  }
}

export function createPgPoolFromUrl(connectionString: string): Pool {
  const ssl = buildPgSslConfig(connectionString);
  const cleanUrl = stripConflictingSslParams(connectionString);
  const pool = new Pool({
    connectionString: cleanUrl,
    ssl,
    max: Math.max(2, Math.min(30, Number(process.env.PG_POOL_MAX || 10))),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 10_000)
  });
  pool.on('error', (err) => {
    console.error('[PostgreSQL Pool Error]', err?.message || err);
  });
  return pool;
}

export async function initializeDb(target?: string): Promise<AppDatabase> {
  const envDatabaseUrl = (process.env.DATABASE_URL || '').trim();
  const explicitTarget = target ? target.trim() : '';

  const usePostgres = explicitTarget
    ? isPostgresConnectionString(explicitTarget)
    : isPostgresConnectionString(envDatabaseUrl);

  if (usePostgres) {
    const connStr = explicitTarget || envDatabaseUrl;
    const maskedTarget = sanitizeConnectionDisplay(connStr);

    if (db && db.dialect === 'postgres' && currentDbPath === maskedTarget) {
      return db;
    }
    if (db) {
      await db.close();
      db = null;
      currentDbPath = null;
    }

    const pool = createPgPoolFromUrl(connStr);
    const adapter = new PgPoolAdapter(pool);
    db = adapter;
    currentDbPath = maskedTarget;

    // Verify connectivity & apply schema migrations under a session advisory lock
    await adapter.withAdvisoryLock(812345, async () => {
      appliedMigrations = await runMigrations(adapter);
    });
    return adapter;
  }

  const targetPath = explicitTarget ? path.resolve(explicitTarget) : resolveDefaultDbPath();
  if (db && db.dialect === 'sqlite' && currentDbPath === targetPath) {
    return db;
  }
  if (db) {
    await db.close();
    db = null;
    currentDbPath = null;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  const rawSqlite = await open({
    filename: targetPath,
    driver: sqlite3.Database
  });
  currentDbPath = targetPath;

  await rawSqlite.exec('PRAGMA journal_mode = WAL;');
  await rawSqlite.exec('PRAGMA synchronous = NORMAL;');
  await rawSqlite.exec('PRAGMA busy_timeout = 5000;');
  await rawSqlite.exec('PRAGMA foreign_keys = ON;');
  await rawSqlite.exec('PRAGMA temp_store = MEMORY;');

  const adapter = new SqliteDbAdapter(rawSqlite);
  db = adapter;
  appliedMigrations = await runMigrations(adapter);

  return adapter;
}

export function getDb(): AppDatabase {
  if (!db) throw new Error('Database not initialized');
  return db;
}

export async function getDbStatus(): Promise<{
  dialect: DbDialect;
  path: string | null;
  journal_mode: string;
  migrations: AppliedMigration[];
}> {
  const activeDb = getDb();
  let journalMode = activeDb.dialect === 'postgres' ? 'postgresql' : 'unknown';

  if (activeDb.dialect === 'sqlite') {
    const modeRow = await activeDb.get<{ journal_mode: string }>('PRAGMA journal_mode;');
    journalMode = modeRow?.journal_mode || 'unknown';
  }

  const migrations = await activeDb.all<AppliedMigration[]>(
    'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
  );
  appliedMigrations = migrations;

  return {
    dialect: activeDb.dialect,
    path: currentDbPath,
    journal_mode: journalMode,
    migrations: appliedMigrations
  };
}

export async function closeDb(): Promise<void> {
  if (db) {
    await db.close();
    db = null;
    currentDbPath = null;
    appliedMigrations = [];
  }
}

/**
 * Execute work inside a client-scoped ACID transaction.
 * Callers MUST pass the received `tx` adapter to all queries inside `fn` so
 * PostgreSQL pool operations remain bound to the same transaction client.
 */
export async function withDbTransaction<T>(
  targetDb: AppDatabase,
  fn: (tx: AppDatabase) => Promise<T>
): Promise<T> {
  return targetDb.withTransaction(fn);
}

// ─── Cross-Dialect SQL Helpers ─────────────────────────────────────────────────

export function sqlNow(dialect: DbDialect): string {
  return dialect === 'postgres' ? 'NOW()' : "datetime('now')";
}

export function sqlNowMinusHours(dialect: DbDialect, hours: number): string {
  const safeHours = Math.max(1, Math.floor(hours));
  return dialect === 'postgres'
    ? `NOW() - INTERVAL '${safeHours} hours'`
    : `datetime('now', '-${safeHours} hours')`;
}

export function sqlNowPlusCadenceHours(dialect: DbDialect, col: string = 'cadence_hours'): string {
  return dialect === 'postgres'
    ? `NOW() + make_interval(hours => ${col})`
    : `datetime('now', '+' || ${col} || ' hours')`;
}

export function sqlNowPlusSecondsPlaceholder(dialect: DbDialect): string {
  return dialect === 'postgres'
    ? "NOW() + (? * INTERVAL '1 second')"
    : "datetime('now', '+' || ? || ' seconds')";
}

export function sqlUtcTodayPredicate(dialect: DbDialect, col: string): string {
  return dialect === 'postgres'
    ? `(${col} AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date`
    : `date(${col}) = date('now')`;
}

export function isUniqueConstraintError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return code === '23505' || code === 'SQLITE_CONSTRAINT' || /UNIQUE|unique constraint|duplicate key/i.test(msg);
}
