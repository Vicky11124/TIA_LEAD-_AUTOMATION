import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';

process.env.SKIP_AUTO_START = 'true';

import {
  initializeDb,
  closeDb,
  getDbStatus,
  resolveDataDir,
  resolveDefaultDbPath,
  resolveExportsDir,
  resolveBackupsDir,
  resolveImportsDir
} from '../db';
import { runMigrations } from '../migrations';
import { calculateLeadScore } from '../scoring/lead-scorer';
import { getExcelFileBuffer } from '../export/excel-export';
import { app } from '../server';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 1.1: Fresh database enables WAL mode and applies versioned migrations idempotently', async () => {
  const tmpDir = makeTempDir('tia-fresh-');
  const dbPath = path.join(tmpDir, 'fresh.db');

  try {
    const db = await initializeDb(dbPath);
    const status = await getDbStatus();
    assert.equal(status.journal_mode.toLowerCase(), 'wal');
    assert.ok(status.migrations.length >= 11);
    assert.deepEqual(
      status.migrations.map((m) => m.version),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
    );

    // Idempotency check
    const secondRun = await runMigrations(db);
    assert.equal(secondRun.length, status.migrations.length);

    const tables = await db.all<Array<{ name: string }>>(
      `SELECT name FROM sqlite_master WHERE type='table'`
    );
    const tableNames = new Set(tables.map((t) => t.name));
    for (const expected of [
      'businesses',
      'schema_migrations',
      'data_sources',
      'source_records',
      'contact_points',
      'contacts',
      'merge_decisions',
      'processing_jobs',
      'crawl_jobs',
      'enrichment_jobs',
      'verification_logs',
      'ai_usage_logs',
      'export_jobs',
      'suppression_records',
      'budget_settings',
      'website_discovery_logs'
    ]) {
      assert.ok(tableNames.has(expected), `Expected table ${expected} to exist`);
    }

    const integrity = await db.get<{ integrity_check: string }>('PRAGMA integrity_check;');
    assert.equal(integrity?.integrity_check, 'ok');
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 1.2: Migrating a copy of existing leads.db preserves all 136 businesses and existing data', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  assert.ok(fs.existsSync(sourceDb), `Source DB not found at ${sourceDb}`);

  const tmpDir = makeTempDir('tia-copy-');
  const copyDbPath = path.join(tmpDir, 'leads_copy.db');
  fs.copyFileSync(sourceDb, copyDbPath);

  // Snapshot existing rows read-only before migration
  const preDb = await open({ filename: copyDbPath, driver: sqlite3.Database });
  const preBusinesses = await preDb.all<Array<Record<string, any>>>(
    'SELECT id, name, phone, email, website, lead_score, source FROM businesses ORDER BY id ASC'
  );
  const preCacheCount = await preDb.get<{ c: number }>('SELECT COUNT(*) as c FROM website_cache');
  const preHistoryCount = await preDb.get<{ c: number }>('SELECT COUNT(*) as c FROM search_history');
  await preDb.close();

  assert.ok(preBusinesses.length >= 136);

  try {
    const db = await initializeDb(copyDbPath);
    const status = await getDbStatus();
    assert.equal(status.journal_mode.toLowerCase(), 'wal');
    assert.ok(status.migrations.length >= 4);

    const postBusinesses = await db.all<Array<Record<string, any>>>(
      'SELECT id, name, phone, email, website, lead_score, source FROM businesses ORDER BY id ASC'
    );
    const postCacheCount = await db.get<{ c: number }>('SELECT COUNT(*) as c FROM website_cache');
    const postHistoryCount = await db.get<{ c: number }>('SELECT COUNT(*) as c FROM search_history');

    assert.deepEqual(postBusinesses, preBusinesses);
    assert.equal(postCacheCount?.c, preCacheCount?.c);
    assert.equal(postHistoryCount?.c, preHistoryCount?.c);

    // Verify google_place_id column was safely added
    const cols = await db.all<Array<{ name: string }>>('PRAGMA table_info(businesses)');
    assert.ok(cols.some((c) => c.name === 'google_place_id'));
    assert.ok(cols.some((c) => c.name === 'qualification_status'));

    const integrity = await db.get<{ integrity_check: string }>('PRAGMA integrity_check;');
    assert.equal(integrity?.integrity_check, 'ok');
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 1.3: Express API endpoints and export/scoring regressions pass on migrated DB copy', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-api-');
  const copyDbPath = path.join(tmpDir, 'leads_api.db');
  fs.copyFileSync(sourceDb, copyDbPath);

  const db = await initializeDb(copyDbPath);
  const preRowCount = (await db.get<{ c: number }>('SELECT COUNT(*) as c FROM businesses'))!.c;
  assert.ok(preRowCount >= 136);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Health (/health and /api/health)
    const rootHealthRes = await fetch(`${baseUrl}/health`);
    assert.equal(rootHealthRes.status, 200);
    const rootHealthJson = (await rootHealthRes.json()) as any;
    assert.equal(rootHealthJson.status, 'ok');
    assert.equal(rootHealthJson.businesses_count, preRowCount);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as any;
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.journal_mode.toLowerCase(), 'wal');
    assert.ok(healthJson.migration_version >= 4);
    assert.equal(healthJson.businesses_count, preRowCount);
    assert.ok(healthJson.data_dir);
    assert.ok(healthJson.exports_dir);
    assert.ok(healthJson.backups_dir);

    // Persistent DB_PATH / DATA_DIR path resolution
    const prevDbPath = process.env.DB_PATH;
    try {
      process.env.DB_PATH = path.join(os.tmpdir(), 'render-disk-sim', 'leads.db');
      assert.equal(resolveDefaultDbPath(), path.resolve(process.env.DB_PATH));
      assert.equal(resolveDataDir(), path.dirname(path.resolve(process.env.DB_PATH)));
      assert.equal(resolveExportsDir(), path.join(path.dirname(path.resolve(process.env.DB_PATH)), 'exports'));
      assert.equal(resolveBackupsDir(), path.join(path.dirname(path.resolve(process.env.DB_PATH)), 'backups'));
      assert.equal(resolveImportsDir(), path.join(path.dirname(path.resolve(process.env.DB_PATH)), 'imports'));
    } finally {
      if (prevDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = prevDbPath;
    }

    // Businesses list & filters
    const listRes = await fetch(`${baseUrl}/api/businesses`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as any[];
    assert.equal(listJson.length, preRowCount);

    const filteredRes = await fetch(`${baseUrl}/api/businesses?filterWebsite=true`);
    assert.equal(filteredRes.status, 200);
    const filteredJson = (await filteredRes.json()) as any[];
    assert.ok(filteredJson.every((b) => Boolean(b.website && String(b.website).trim())));

    // Search
    const firstName = String(listJson[0].name).slice(0, 4);
    const searchRes = await fetch(`${baseUrl}/api/businesses/search?q=${encodeURIComponent(firstName)}`);
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as any[];
    assert.ok(searchJson.length >= 1);

    // History & Usage & Check Limit (offline, no paid calls)
    const historyRes = await fetch(`${baseUrl}/api/history`);
    assert.equal(historyRes.status, 200);
    const historyJson = (await historyRes.json()) as any[];
    assert.equal(historyJson.length, 4);

    const usageRes = await fetch(`${baseUrl}/api/usage`);
    assert.equal(usageRes.status, 200);
    const usageJson = (await usageRes.json()) as any;
    assert.equal(typeof usageJson.daily_limit, 'number');

    const limitRes = await fetch(`${baseUrl}/api/check-limit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ num_results: 25 })
    });
    assert.equal(limitRes.status, 200);
    const limitJson = (await limitRes.json()) as any;
    assert.equal(limitJson.requested_results, 25);

    // CSV & Excel exports
    const csvRes = await fetch(`${baseUrl}/api/export/csv`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    const csvLines = csvText.trim().split('\n');
    assert.equal(csvLines.length, preRowCount + 1); // 1 header + rows

    const xlsxRes = await fetch(`${baseUrl}/api/export/excel`);
    assert.equal(xlsxRes.status, 200);
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    assert.equal(xlsxBuf.slice(0, 2).toString('utf8'), 'PK');

    // Scoring & Excel helper sanity
    const noSiteScore = calculateLeadScore({ name: 'Test Co', source: 'test' });
    assert.equal(noSiteScore, 95);
    const directBuf = getExcelFileBuffer([{ name: 'Test Co', source: 'test' }]);
    assert.equal(directBuf.slice(0, 2).toString('utf8'), 'PK');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

