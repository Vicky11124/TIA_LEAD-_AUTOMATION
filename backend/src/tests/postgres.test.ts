import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

process.env.SKIP_AUTO_START = 'true';

import {
  closeDb,
  convertPlaceholdersToPg,
  getDb,
  getDbStatus,
  initializeDb,
  withDbTransaction
} from '../db';
import { runMigrations } from '../migrations';
import { runSourceImport } from '../services/import-service';
import {
  getTavilyDiscoveryStatus,
  runTavilyWebsiteDiscovery
} from '../discovery/website-discovery';
import { startCrawlJob } from '../crawler/controlled-crawler';
import { evaluateCompanyQualification } from '../services/validation-qualification';
import {
  claimNextBatch,
  createJob,
  getJobDetails,
  recoverInterruptedJobs,
  runJobWorkerUntilIdle,
  waitForJob
} from '../services/job-queue';
import { getDashboardAnalytics } from '../services/analytics-service';
import { getQualityControlSummary } from '../services/quality-control';
import { streamExportToWritable } from '../services/export-service';
import { checkAndAuthorizeRequest, updateProviderSettings } from '../services/budget-controller';
import { tickScheduler } from '../services/source-scheduler';
import { app } from '../server';

interface PgHarness {
  databaseUrl: string;
  stop: () => Promise<void>;
}

async function startIsolatedPostgres(): Promise<PgHarness> {
  const externalUrl = (process.env.TEST_DATABASE_URL || '').trim();
  if (externalUrl) {
    return {
      databaseUrl: externalUrl,
      stop: async () => { }
    };
  }

  const pglite = new PGlite();
  await pglite.waitReady;
  const socketServer = new PGLiteSocketServer({
    db: pglite,
    host: '127.0.0.1',
    port: 0,
    maxConnections: 10
  });
  await socketServer.start();
  const conn = socketServer.getServerConn(); // 127.0.0.1:<port>

  return {
    databaseUrl: `postgresql://postgres:postgres@${conn}/postgres?sslmode=disable`,
    stop: async () => {
      await socketServer.stop();
      await pglite.close();
    }
  };
}

async function collectStream(stream: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  return Buffer.concat(chunks).toString('utf8');
}

test('Postgres.1: Placeholder translation preserves strings/comments and converts positional parameters', () => {
  const converted = convertPlaceholdersToPg(
    `SELECT * FROM data_sources WHERE url = 'https://example.com?a=1&b=?' -- keep ? in comment\n AND code = ? AND /* ? */ name LIKE ?`
  );
  assert.equal(
    converted,
    `SELECT * FROM data_sources WHERE url = 'https://example.com?a=1&b=?' -- keep ? in comment\n AND code = $1 AND /* ? */ name LIKE $2`
  );
});

test('Postgres.2: Connection pool, migrations 1-10 idempotency, seeds, transactions, and API contracts pass on PostgreSQL', async () => {
  const prevUrl = process.env.DATABASE_URL;
  const harness = await startIsolatedPostgres();
  process.env.DATABASE_URL = harness.databaseUrl;

  let httpServer: http.Server | null = null;

  try {
    const db = await initializeDb();
    assert.equal(db.dialect, 'postgres');

    const status = await getDbStatus();
    assert.equal(status.dialect, 'postgres');
    assert.equal(status.journal_mode, 'postgresql');
    assert.equal(status.migrations.length, 11);
    assert.deepEqual(
      status.migrations.map((m) => m.version),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
    );
    // Never expose credentials in status.path
    assert.ok(status.path && !status.path.includes(':postgres@'));

    // Re-run migrations idempotently
    const secondRun = await runMigrations(db);
    assert.equal(secondRun.length, 11);

    const pgTables = await db.all<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`
    );
    const names = new Set(pgTables.map((t) => t.table_name));
    assert.ok(names.has('businesses'));
    assert.ok(names.has('website_discovery_logs'));
    assert.ok(names.has('job_batches'));
    assert.ok(names.has('source_schedules'));
    assert.equal(names.size, 36);

    // Check default safety seeds
    const autoRow = await db.get<any>(`SELECT * FROM automation_settings WHERE id = 1`);
    assert.equal(autoRow.is_enabled, 0);
    assert.equal(autoRow.dry_run, 1);

    // Client-scoped transaction rollback & savepoint isolation
    await assert.rejects(async () => {
      await withDbTransaction(db, async (tx) => {
        await tx.run(`INSERT INTO businesses (name, source) VALUES (?, 'rollback_test')`, ['Rollback Corp']);
        throw new Error('Force rollback');
      });
    }, /Force rollback/);

    const rolledBack = await db.get<any>(`SELECT * FROM businesses WHERE source = 'rollback_test'`);
    assert.equal(rolledBack, undefined);

    await withDbTransaction(db, async (tx) => {
      const id = await tx.insertReturningId(
        `INSERT INTO businesses (name, country, country_code, email, phone, website, source) VALUES (?, 'United Kingdom', 'GB', 'hello@outer.co.uk', '+442079460900', 'https://outer.co.uk', 'tx_test')`,
        ['Outer Co Ltd']
      );
      assert.ok(id > 0);
      await tx.withTransaction(async (innerTx) => {
        await innerTx.run(`INSERT INTO businesses (name, source) VALUES ('Inner Rollback Ltd', 'tx_test')`);
        throw new Error('Inner failure');
      }).catch(() => { });
    });

    const txRows = await db.all<any[]>(`SELECT name FROM businesses WHERE source = 'tx_test'`);
    assert.equal(txRows.length, 1);
    assert.equal(txRows[0].name, 'Outer Co Ltd');

    // Verify Express API endpoints on PostgreSQL (/health, /api/businesses filter params, /api/businesses/search)
    httpServer = app.listen(0);
    const addr = httpServer.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson: any = await healthRes.json();
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.dialect, 'postgres');
    assert.equal(healthJson.migration_version, 11);
    assert.equal(healthJson.businesses_count, 1);

    const bizRes = await fetch(`${baseUrl}/api/businesses?filterEmail=true&filterWebsite=true&filterPhone=true`);
    assert.equal(bizRes.status, 200);
    const bizList: any[] = await bizRes.json() as any[];
    assert.equal(bizList.length, 1);
    assert.equal(bizList[0].name, 'Outer Co Ltd');

    const searchRes = await fetch(`${baseUrl}/api/businesses/search?q=outer`);
    assert.equal(searchRes.status, 200);
    const searchList: any[] = await searchRes.json() as any[];
    assert.equal(searchList.length, 1);
  } finally {
    if (httpServer) {
      await new Promise<void>((res) => httpServer!.close(() => res()));
    }
    await closeDb();
    await harness.stop();
    if (prevUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevUrl;
  }
});

test('Postgres.3: Stage 2-5 import, Tavily discovery (010), crawler, SKIP LOCKED queue, budgets & streaming export pass on PostgreSQL', async () => {
  const prevUrl = process.env.DATABASE_URL;
  const harness = await startIsolatedPostgres();
  process.env.DATABASE_URL = harness.databaseUrl;

  try {
    const db = await initializeDb();
    assert.equal(getDb().dialect, 'postgres');

    // 1. Seed import via official_website_seed
    const csvSeed = [
      'company_name,website,country,industry,email,phone',
      'Apex Legal Group Ltd,https://apexlegal.co.uk,United Kingdom,Law Firms,,',
      'Beacon Accounting Ltd,,United Kingdom,Accounting,,'
    ].join('\n');

    const impRes = await runSourceImport(db, {
      sourceCode: 'official_website_seed',
      rawContent: csvSeed
    });
    assert.equal(impRes.recordsImported, 2);

    const beacon = await db.get<any>(`SELECT id FROM businesses WHERE name = ?`, ['Beacon Accounting Ltd']);
    assert.ok(beacon?.id);

    // 2. Mocked Tavily Website Discovery -> verifies Migration 010 tables & ON CONFLICT(LOWER(...))
    const tvRes = await runTavilyWebsiteDiscovery(db, {
      companyIds: [beacon.id],
      apiKey: 'tvly-test-key',
      httpPost: async () => ({
        status: 200,
        data: {
          query: 'Beacon Accounting Ltd United Kingdom',
          response_time: 0.1,
          results: [
            {
              title: 'Beacon Accounting Ltd | Official Chartered Accountants',
              url: 'https://beaconaccounting.co.uk/',
              content: 'Beacon Accounting Ltd official UK website.',
              score: 0.96
            }
          ]
        }
      })
    });
    assert.equal(tvRes.confirmed, 1);
    const tvStatus = await getTavilyDiscoveryStatus(db);
    assert.equal(tvStatus.websitesFound, 2);
    assert.equal(tvStatus.searchCompleted, 1);
    assert.equal(tvStatus.tavilyCreditsConsumed, 1);

    // 3. Controlled Crawler + Contact Extraction (CASE WHEN confidence max + crawl_pages ON CONFLICT DO NOTHING)
    const apex = await db.get<any>(`SELECT id FROM businesses WHERE name = ?`, ['Apex Legal Group Ltd']);
    await startCrawlJob(db, {
      companyIds: [apex.id, beacon.id],
      config: { minDelayMsPerDomain: 1, maxPagesPerCompany: 3 },
      httpFetcher: async (url) => {
        if (url.endsWith('/robots.txt')) {
          return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /' };
        }
        if (url.includes('apexlegal.co.uk')) {
          return {
            status: 200,
            headers: {},
            body: `<html><body>Contact <a href="mailto:info@apexlegal.co.uk">info@apexlegal.co.uk</a> or call <a href="tel:+442079460111">+44 20 7946 0111</a></body></html>`
          };
        }
        return {
          status: 200,
          headers: {},
          body: `<html><body>Email <a href="mailto:hello@beaconaccounting.co.uk">hello@beaconaccounting.co.uk</a> Tel <a href="tel:+442079460222">+44 20 7946 0222</a></body></html>`
        };
      }
    });

    // 4. Concurrent SKIP LOCKED batch claiming & worker execution
    const job = await createJob(db, {
      jobType: 'qualification_evaluation',
      companyIds: [apex.id, beacon.id],
      batchSize: 1,
      concurrency: 2,
      maxAttempts: 2,
      config: { checkMx: false }
    });
    assert.equal(job.total_items, 2);

    await db.run(`UPDATE processing_jobs SET status = 'running' WHERE id = ?`, [job.id]);
    const claims = await Promise.all([
      claimNextBatch(db, job.id, 'pg-w1'),
      claimNextBatch(db, job.id, 'pg-w2'),
      claimNextBatch(db, job.id, 'pg-w3'),
      claimNextBatch(db, job.id, 'pg-w4')
    ]);
    const claimedIds = claims.filter(Boolean).map((c) => c!.id);
    assert.equal(claimedIds.length, 2);
    assert.equal(new Set(claimedIds).size, 2);

    // Return claimed batches cleanly and run full qualification job to completion
    await db.run(`UPDATE processing_jobs SET status = 'paused' WHERE id = ?`, [job.id]);
    await recoverInterruptedJobs(db); // reset stale claimed -> pending? Mark running first to test recovery:
    await db.run(`UPDATE processing_jobs SET status = 'running' WHERE id = ?`, [job.id]);
    const recovered = await recoverInterruptedJobs(db);
    assert.ok(recovered.includes(job.id));

    await db.run(`UPDATE processing_jobs SET status = 'running' WHERE id = ?`, [job.id]);
    await runJobWorkerUntilIdle(db, job.id);
    await waitForJob(job.id);

    const details = await getJobDetails(db, job.id);
    assert.equal(details?.job?.status, 'completed');
    assert.equal(details?.job?.qualified_items, 2);

    // Direct qualification check + analytics numeric types + QC + streaming CSV
    const evalApex = await evaluateCompanyQualification(db, apex.id, { checkMx: false });
    assert.equal(evalApex.qualificationAccepted, true);

    const analytics = await getDashboardAnalytics(db);
    assert.equal(typeof analytics.overview.qualified_companies, 'number');
    assert.equal(analytics.overview.qualified_companies, 2);

    const qc = await getQualityControlSummary(db);
    assert.equal(Number(qc.counts.qualified), 2);

    const out = new PassThrough();
    const csvPromise = collectStream(out);
    const exportMeta = await streamExportToWritable(db, out, { type: 'qualified', format: 'csv' });
    out.end();
    const csv = await csvPromise;
    assert.equal(exportMeta.totalRows, 2);
    assert.match(csv, /info@apexlegal\.co\.uk/);
    assert.match(csv, /hello@beaconaccounting\.co\.uk/);

    // 5. Budget controller UTC predicate & scheduler SQL date expressions
    await updateProviderSettings(db, 'gemini', { is_enabled: false, dry_run: true });
    const budgetCheck = await checkAndAuthorizeRequest(db, { provider: 'gemini' });
    assert.equal(budgetCheck.allowed, true);
    assert.equal(budgetCheck.dryRun, true);

    const tick = await tickScheduler(db);
    assert.equal(tick.skipped, true);
  } finally {
    await closeDb();
    await harness.stop();
    if (prevUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevUrl;
  }
});
