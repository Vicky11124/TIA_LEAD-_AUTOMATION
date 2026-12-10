import sqlite3 from 'sqlite3';
import { open, Database } from 'sqlite';
import fs from 'fs';
import path from 'path';
import { runMigrations, AppliedMigration } from './migrations';

let db: Database | null = null;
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

export async function initializeDb(dbPath?: string): Promise<Database> {
  const targetPath = dbPath ? path.resolve(dbPath) : resolveDefaultDbPath();
  if (db && currentDbPath === targetPath) {
    return db;
  }
  if (db && currentDbPath !== targetPath) {
    await db.close();
    db = null;
    currentDbPath = null;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  db = await open({
    filename: targetPath,
    driver: sqlite3.Database
  });
  currentDbPath = targetPath;

  await db.exec('PRAGMA journal_mode = WAL;');
  await db.exec('PRAGMA synchronous = NORMAL;');
  await db.exec('PRAGMA busy_timeout = 5000;');
  await db.exec('PRAGMA foreign_keys = ON;');
  await db.exec('PRAGMA temp_store = MEMORY;');

  appliedMigrations = await runMigrations(db);

  return db;
}

export function getDb(): Database {
  if (!db) throw new Error('Database not initialized');
  return db;
}

export async function getDbStatus(): Promise<{
  path: string | null;
  journal_mode: string;
  migrations: AppliedMigration[];
}> {
  const activeDb = getDb();
  const modeRow = await activeDb.get<{ journal_mode: string }>('PRAGMA journal_mode;');
  const migrations = await activeDb.all<AppliedMigration[]>(
    'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
  );
  appliedMigrations = migrations;
  return {
    path: currentDbPath,
    journal_mode: modeRow?.journal_mode || 'unknown',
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

const txQueues = new WeakMap<Database, Promise<void>>();

/**
 * Serialize explicit SQLite write transactions on a shared Database connection
 * to prevent SQLITE_ERROR: cannot start a transaction within a transaction.
 */
export async function withDbTransaction<T>(
  targetDb: Database,
  fn: () => Promise<T>
): Promise<T> {
  const prev = txQueues.get(targetDb) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((res) => { release = res; });
  txQueues.set(targetDb, prev.then(() => next, () => next));

  await prev;
  try {
    await targetDb.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn();
      await targetDb.exec('COMMIT');
      return result;
    } catch (err) {
      await targetDb.exec('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    release();
  }
}
