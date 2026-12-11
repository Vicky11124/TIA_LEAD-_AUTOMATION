import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.SKIP_AUTO_START = 'true';

import { initializeDb, closeDb } from '../db';
import { app } from '../server';
import {
  CompaniesHouseConnector,
  buildCompaniesHouseAuthHeader,
  companiesHouseApiGet
} from '../connectors/companies-house';
import {
  buildOvertureDuckDbQuery,
  discoverLatestOvertureRelease
} from '../connectors/overture-places';
import { runSourceImport } from '../services/import-service';
import {
  getAutomationSettings,
  listSourceSchedules,
  updateAutomationSettings,
  updateSourceSchedule,
  checkSourceReleaseStatus,
  runDailyExportSnapshot,
  tickScheduler
} from '../services/source-scheduler';
import {
  runEndToEndPipeline,
  pausePipelineRun,
  resumePipelineRun,
  cancelPipelineRun,
  retryPipelineRun,
  listPipelineRuns
} from '../services/automation-pipeline';
import { PublicWebsiteSearchResult } from '../discovery/website-discovery';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Automation.1: Overture STAC release discovery and filtered DuckDB SQL pushdown builder work', async () => {
  const release = await discoverLatestOvertureRelease({
    lastReleaseId: '2026-01-21.0',
    httpGet: async (url) => {
      if (url.includes('catalog.json')) {
        return {
          latest: '2026-02-18.0',
          links: [{ rel: 'child', href: './2026-02-18.0/catalog.json' }]
        };
      }
      if (url.includes('collection.json')) {
        return {
          assets: {
            parquet: { href: 's3://overturemaps-us-west-2/release/2026-02-18.0/theme=places/type=place/*.parquet' }
          }
        };
      }
      return {};
    }
  });

  assert.equal(release.releaseId, '2026-02-18.0');
  assert.equal(release.isNewerThanLast, true);
  assert.match(release.parquetUri, /theme=places\/type=place/);

  const sql = buildOvertureDuckDbQuery({
    parquetUri: release.parquetUri,
    countryCode: 'GB',
    categories: ['restaurant', 'cafe'],
    minConfidence: 0.7,
    bbox: [-0.5, 51.2, 0.3, 51.7],
    limit: 50,
    offset: 10
  });

  assert.match(sql, /read_parquet\('s3:\/\/overturemaps-us-west-2\/release\/2026-02-18\.0\/theme=places\/type=place\/\*\.parquet'\)/);
  assert.match(sql, /addresses\[1\]\.country = 'GB'/);
  assert.match(sql, /taxonomy\.primary IN \('restaurant', 'cafe'\) OR basic_category IN \('restaurant', 'cafe'\)/);
  assert.match(sql, /confidence >= 0\.7/);
  assert.match(sql, /bbox\.xmin >= -0\.5/);
  assert.match(sql, /LIMIT 50 OFFSET 10/);
});

test('Automation.2: Overture GeoJSON import, GERS ID, coordinates, provenance, and incremental record_hash skip/update work', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-auto-overture-');
  const copyDb = path.join(tmpDir, 'leads_auto2.db');
  fs.copyFileSync(sourceDb, copyDb);

  try {
    const db = await initializeDb(copyDb);
    const baseline = await db.get<{ cnt: number }>(`SELECT COUNT(*) as cnt FROM businesses`);
    assert.equal(baseline?.cnt, 834);

    const geojson = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: '08f194ad2d1305410386c5a37d2b4e11',
          geometry: { type: 'Point', coordinates: [-0.1276, 51.5072] },
          properties: {
            id: '08f194ad2d1305410386c5a37d2b4e11',
            names: { primary: 'Camden Roasters Ltd' },
            categories: { primary: 'cafe', alternate: ['bakery'] },
            websites: ['https://camdenroasters.example.co.uk'],
            emails: ['hello@camdenroasters.example.co.uk'],
            phones: ['+442079460911'],
            addresses: [{ freeform: '14 Chalk Farm Rd', locality: 'London', postcode: 'NW1 8AG', country: 'GB' }],
            confidence: 0.94,
            sources: [{ dataset: 'Meta' }, { dataset: 'Microsoft' }]
          }
        }
      ]
    });

    const first = await runSourceImport(db, {
      sourceCode: 'overture_places',
      rawContent: geojson,
      releaseId: '2026-02-18.0'
    });
    assert.equal(first.recordsImported, 1);

    const row = await db.get<any>(
      `SELECT * FROM businesses WHERE overture_gers_id = ?`,
      ['08f194ad2d1305410386c5a37d2b4e11']
    );
    assert.ok(row);
    assert.equal(row.overture_release_id, '2026-02-18.0');
    assert.equal(Number(row.latitude).toFixed(4), '51.5072');
    assert.equal(Number(row.longitude).toFixed(4), '-0.1276');
    assert.equal(Number(row.overture_confidence), 0.94);

    const srcRec = await db.get<any>(
      `SELECT sr.release_id, sr.record_hash, sr.provenance_url
       FROM source_records sr
       JOIN data_sources ds ON ds.id = sr.source_id
       WHERE sr.company_id = ? AND ds.code = 'overture_places'`,
      [row.id]
    );
    assert.equal(srcRec.release_id, '2026-02-18.0');
    assert.ok(srcRec.record_hash);
    assert.match(srcRec.provenance_url, /explore\.overturemaps\.org/);

    // Re-importing identical record incrementally skips redundant update
    const second = await runSourceImport(db, {
      sourceCode: 'overture_places',
      rawContent: geojson,
      releaseId: '2026-02-18.0'
    });
    assert.equal(second.recordsSkipped, 1);
    assert.equal(second.recordsMerged, 0);

    // Updating release + phone triggers incremental merge
    const updatedGeojson = geojson.replace('+442079460911', '+442079460999');
    const third = await runSourceImport(db, {
      sourceCode: 'overture_places',
      rawContent: updatedGeojson,
      releaseId: '2026-03-01.0'
    });
    assert.equal(third.recordsMerged, 1);
    const updatedRow = await db.get<any>(`SELECT main_phone, overture_release_id FROM businesses WHERE id = ?`, [row.id]);
    assert.equal(updatedRow.main_phone, '+442079460999');
    assert.equal(updatedRow.overture_release_id, '2026-03-01.0');

    const srcMeta = await db.get<any>(`SELECT license_notice FROM data_sources WHERE code = 'overture_places'`);
    assert.match(srcMeta.license_notice, /CDLA-Permissive-2\.0/);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Automation.3: Default safety flags, scheduler release gating, duplicate run guard, and end-to-end mocked pipeline work', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-auto-pipe-');
  const copyDb = path.join(tmpDir, 'leads_auto3.db');
  const exportDir = path.join(tmpDir, 'exports');
  fs.copyFileSync(sourceDb, copyDb);

  try {
    const db = await initializeDb(copyDb);

    // 1. Paid integrations and automation schedules default to disabled + dry-run
    const integrations = await db.all<any[]>(`SELECT provider, is_enabled, dry_run FROM integration_settings`);
    for (const p of integrations) {
      assert.equal(p.is_enabled, 0, `${p.provider} must be disabled by default`);
      assert.equal(p.dry_run, 1, `${p.provider} must default to dry_run=1`);
    }
    const autoSettings = await getAutomationSettings(db);
    assert.equal(autoSettings.is_enabled, 0);
    assert.equal(autoSettings.dry_run, 1);
    assert.equal(autoSettings.daily_export_enabled, 0);

    const schedules = await listSourceSchedules(db);
    assert.ok(schedules.length >= 5);
    for (const s of schedules) {
      assert.equal(s.is_enabled, 0, `Schedule ${s.source_code} must default to disabled`);
      assert.equal(s.dry_run, 1, `Schedule ${s.source_code} must default to dry_run=1`);
    }

    // Tick while disabled skips immediately
    const skippedTick = await tickScheduler(db);
    assert.equal(skippedTick.skipped, true);

    // 2. End-to-end mocked pipeline: Overture DuckDB -> Normalisation -> Website Discovery -> Controlled Crawl -> Validation -> Qualification -> Export
    const mockDuckDbExecutor = async () => [
      {
        gers_id: 'gers-e2e-qualified-1',
        name: 'Thames Legal Advisory LLP',
        category_primary: 'law_firm',
        category_alternate: ['legal_services'],
        address_freeform: '22 Fleet Street',
        locality: 'London',
        region: 'Greater London',
        postcode: 'EC4Y 1AA',
        country_code: 'GB',
        website: null,
        email: null,
        phone: null,
        confidence: 0.92,
        sources: [{ dataset: 'Meta' }],
        latitude: 51.514,
        longitude: -0.109
      },
      {
        gers_id: 'gers-e2e-incomplete-2',
        name: 'Soho Bistro No Phone Ltd',
        category_primary: 'restaurant',
        category_alternate: [],
        address_freeform: '5 Dean Street',
        locality: 'London',
        region: 'Greater London',
        postcode: 'W1D 3RQ',
        country_code: 'GB',
        website: 'https://sohobistro.example.co.uk',
        email: null,
        phone: null,
        confidence: 0.88,
        sources: [{ dataset: 'Overture' }],
        latitude: 51.513,
        longitude: -0.132
      }
    ];

    const mockHttpGet = async (url: string) => {
      if (url.includes('catalog.json')) return { latest: '2026-03-01.0', links: [] };
      if (url.includes('collection.json')) return { assets: { parquet: { href: 's3://overture/2026-03-01.0/*.parquet' } } };
      return {};
    };

    const mockWebsiteSearch = async (company: { name: string }): Promise<PublicWebsiteSearchResult[]> => {
      if (company.name.includes('Thames Legal')) {
        return [
          {
            url: 'https://thameslegal.example.co.uk',
            title: 'Thames Legal Advisory LLP - Official Website',
            snippet: 'London corporate law firm on Fleet Street',
            sourceName: 'mock_public_search'
          }
        ];
      }
      return [];
    };

    const mockHttpFetcher = async (url: string) => {
      if (url.endsWith('/robots.txt')) {
        return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nAllow: /' };
      }
      if (url.startsWith('https://thameslegal.example.co.uk')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `<html><head><title>Thames Legal</title></head><body>
            <a href="/contact">Contact Us</a>
            <footer>General Email: <a href="mailto:enquiries@thameslegal.example.co.uk">enquiries@thameslegal.example.co.uk</a>
            Main Tel: <a href="tel:+442079460822">+44 20 7946 0822</a></footer>
          </body></html>`
        };
      }
      if (url.startsWith('https://sohobistro.example.co.uk')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `<html><body>Email <a href="mailto:info@sohobistro.example.co.uk">info@sohobistro.example.co.uk</a> (no phone listed)</body></html>`
        };
      }
      return { status: 404, headers: {}, body: '' };
    };

    const runResult: any = await runEndToEndPipeline(db, {
      sourceCode: 'overture_places',
      countryFilter: 'GB',
      dryRun: false,
      httpGet: mockHttpGet,
      queryExecutor: mockDuckDbExecutor,
      websiteSearchProvider: mockWebsiteSearch,
      httpFetcher: mockHttpFetcher,
      crawlerConfig: { minDelayMsPerDomain: 0, maxPagesPerCompany: 3 },
      checkMx: false,
      autoCrawl: true,
      autoQualify: true,
      exportSnapshotDir: exportDir
    });

    assert.equal(runResult.status, 'completed');
    assert.equal(runResult.records_discovered, 2);
    assert.equal(runResult.records_inserted, 2);
    assert.equal(runResult.websites_found, 2);
    assert.ok(runResult.emails_extracted >= 2);
    assert.ok(runResult.phones_extracted >= 1);
    assert.equal(runResult.qualified_count, 1);

    // Qualified company check
    const qualifiedCo = await db.get<any>(`SELECT * FROM businesses WHERE overture_gers_id = 'gers-e2e-qualified-1'`);
    assert.equal(qualifiedCo.qualification_accepted, 1);
    assert.equal(qualifiedCo.general_email, 'enquiries@thameslegal.example.co.uk');
    assert.equal(qualifiedCo.main_phone, '+442079460822');

    // Incomplete company retained with explicit rejection reason
    const rejectedCo = await db.get<any>(`SELECT * FROM businesses WHERE overture_gers_id = 'gers-e2e-incomplete-2'`);
    assert.equal(rejectedCo.qualification_accepted, 0);
    assert.equal(rejectedCo.qualification_status, 'email_found');
    assert.match(String(rejectedCo.exclusion_reason), /missing_business_phone/i);

    // Daily export snapshot contains ONLY qualified company (excludes Soho Bistro)
    assert.ok(fs.existsSync(runResult.export_file_path));
    const csvContent = fs.readFileSync(runResult.export_file_path, 'utf8');
    assert.match(csvContent, /Thames Legal Advisory LLP/);
    assert.doesNotMatch(csvContent, /Soho Bistro No Phone Ltd/);

    // Release check matches schedule last_release_id -> skips re-import unless forced
    await updateSourceSchedule(db, 'overture_places', { is_enabled: true, dry_run: false, cadence_hours: 168 });
    await db.run(`UPDATE source_schedules SET last_release_id = '2026-03-01.0', last_successful_run_at = CURRENT_TIMESTAMP WHERE source_code = 'overture_places'`);
    const relCheck = await checkSourceReleaseStatus(db, 'overture_places', { httpGet: mockHttpGet });
    assert.equal(relCheck.hasUpdate, false);

    // Duplicate active run guard
    const insActive = await db.run(
      `INSERT INTO pipeline_runs (source_code, status, current_stage) VALUES ('companies_house', 'running', 'import')`
    );
    const activeRunId = insActive.lastID!;
    await assert.rejects(
      () => runEndToEndPipeline(db, { sourceCode: 'companies_house', dryRun: true, rawContent: 'CompanyName\nA' }),
      /Duplicate job prevented/
    );

    // Pause, resume, cancel, retry lifecycle
    const paused = await pausePipelineRun(db, activeRunId);
    assert.equal(paused.status, 'paused');
    const resumed = await resumePipelineRun(db, activeRunId);
    assert.equal(resumed.status, 'running');
    const cancelled = await cancelPipelineRun(db, activeRunId);
    assert.equal(cancelled.status, 'cancelled');

    // Retry lifecycle (dry-run returns preview with zero writes to pipeline_runs)
    const runsBeforeDryRetry = (await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM pipeline_runs`))!.c;
    const retried: any = await retryPipelineRun(db, activeRunId, {
      dryRun: true,
      exportSnapshotDir: path.join(tmpDir, 'dry_exports'),
      rawContent: 'CompanyName,CompanyNumber,RegAddress.Country,CompanyStatus\nRETRY UK LTD,99887766,United Kingdom,Active'
    });
    assert.equal(retried.status, 'dry_run_preview');
    assert.equal(retried.id, null);
    assert.equal(retried.db_writes_performed, 0);
    assert.equal(retried.records_discovered, 1);
    const runsAfterDryRetry = (await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM pipeline_runs`))!.c;
    assert.equal(runsAfterDryRetry, runsBeforeDryRetry);
    assert.equal(fs.existsSync(path.join(tmpDir, 'dry_exports')), false);

    // Failure rollback: crash after import rolls back partial inserted businesses/source_records & leaves no active jobs
    const bizCountBeforeFail = (await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM businesses`))!.c;
    const srCountBeforeFail = (await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM source_records`))!.c;
    await assert.rejects(
      () =>
        runEndToEndPipeline(db, {
          sourceCode: 'companies_house',
          dryRun: false,
          autoCrawl: true,
          autoQualify: true,
          rawContent: 'CompanyName,CompanyNumber,RegAddress.Country,CompanyStatus\n"ROLLBACK FAILING LTD",88776655,"United Kingdom",Active',
          websiteSearchProvider: async () => {
            throw new Error('Simulated fatal pipeline outage');
          }
        }),
      /Simulated fatal pipeline outage/
    );
    const bizCountAfterFail = (await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM businesses`))!.c;
    const srCountAfterFail = (await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM source_records`))!.c;
    assert.equal(bizCountAfterFail, bizCountBeforeFail);
    assert.equal(srCountAfterFail, srCountBeforeFail);
    const lingeringJobs = await db.get<{ c: number }>(
      `SELECT COUNT(*) as c FROM processing_jobs WHERE status IN ('pending', 'running')`
    );
    assert.equal(lingeringJobs?.c, 0);
    const failedRunRow = await db.get<any>(
      `SELECT status, error_message FROM pipeline_runs WHERE source_code = 'companies_house' ORDER BY id DESC LIMIT 1`
    );
    assert.equal(failedRunRow.status, 'failed');
    assert.match(String(failedRunRow.error_message), /Simulated fatal pipeline outage/);

    const paged = await listPipelineRuns(db, { page: 1, pageSize: 2 });
    assert.equal(paged.items.length, 2);
    assert.ok(paged.total >= 2);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Automation.4: Automation API endpoints work and daily CSV snapshot updates automation_settings', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-auto-api-');
  const copyDb = path.join(tmpDir, 'leads_auto4.db');
  fs.copyFileSync(sourceDb, copyDb);

  await initializeDb(copyDb);
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as any).port;

  try {
    const ovRes = await fetch(`http://127.0.0.1:${port}/api/automation/overview?page=1`);
    assert.equal(ovRes.status, 200);
    const ovData: any = await ovRes.json();
    assert.equal(ovData.settings.is_enabled, 0);
    assert.equal(ovData.settings.dry_run, 1);
    assert.ok(Array.isArray(ovData.schedules));
    assert.ok(ovData.analytics.overview.total_discovered >= 834);
    assert.ok(ovData.analytics.overview.unique_companies >= 817);

    // Patch global settings & run manual CSV export snapshot into temp dir
    const patchRes = await fetch(`http://127.0.0.1:${port}/api/automation/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ daily_export_hour_utc: 6 })
    });
    assert.equal(patchRes.status, 200);
    const patched: any = await patchRes.json();
    assert.equal(patched.daily_export_hour_utc, 6);

    // Release check endpoints across non-Overture connectors, CORS preflight, and 404 validation
    const preflightRes = await fetch(`http://127.0.0.1:${port}/api/automation/schedules/overture_places/check-release`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://tia-lead-automation.vercel.app',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.ok([200, 204].includes(preflightRes.status));
    assert.ok(preflightRes.headers.get('access-control-allow-origin'));

    const prevChKey = process.env.COMPANIES_HOUSE_API_KEY;
    delete process.env.COMPANIES_HOUSE_API_KEY;
    try {
      for (const srcCode of ['companies_house', 'openstreetmap', 'sec_edgar', 'official_website_seed']) {
        const crRes = await fetch(`http://127.0.0.1:${port}/api/automation/schedules/${srcCode}/check-release`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        assert.equal(crRes.status, 200);
        const crJson: any = await crRes.json();
        assert.equal(crJson.sourceCode, srcCode);
        assert.equal(crJson.hasUpdate, false);
        assert.equal(crJson.status, srcCode === 'companies_house' ? 'no_api_key' : 'no_feed_configured');
        assert.ok(crJson.note && crJson.note.length > 0);
        assert.ok(crJson.checkedAt);
      }
    } finally {
      if (prevChKey !== undefined) process.env.COMPANIES_HOUSE_API_KEY = prevChKey;
    }

    const notFoundRes = await fetch(`http://127.0.0.1:${port}/api/automation/schedules/unknown_source/check-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(notFoundRes.status, 404);

    // Local file config triggers update_available without enabling schedule
    const sampleFile = path.join(tmpDir, 'sample_seed.csv');
    fs.writeFileSync(sampleFile, 'company_name,website\nAcme,https://acme.example.co.uk\n');
    const dbConn = await initializeDb(copyDb);
    await dbConn.run(
      `UPDATE source_schedules SET config_json = ? WHERE source_code = 'official_website_seed'`,
      [JSON.stringify({ filePath: sampleFile })]
    );
    const fileCrRes = await fetch(`http://127.0.0.1:${port}/api/automation/schedules/official_website_seed/check-release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(fileCrRes.status, 200);
    const fileCrJson: any = await fileCrRes.json();
    assert.equal(fileCrJson.hasUpdate, true);
    assert.equal(fileCrJson.status, 'update_available');

    const db = await initializeDb(copyDb);
    const snap = await runDailyExportSnapshot(db, path.join(tmpDir, 'daily_csv'));
    assert.ok(fs.existsSync(snap.filePath));
    const afterSettings = await updateAutomationSettings(db, { is_enabled: false, dry_run: true });
    assert.equal(afterSettings.is_enabled, 0);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Automation.5: Companies House API connector supports Basic auth, retries, incremental pagination, checkpoints and dedup', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-auto-ch-');
  const copyDb = path.join(tmpDir, 'leads_ch5.db');
  fs.copyFileSync(sourceDb, copyDb);

  const prevKey = process.env.COMPANIES_HOUSE_API_KEY;
  process.env.COMPANIES_HOUSE_API_KEY = 'ch-test-secret-key';

  try {
    // 1. Auth header & error redaction + transient retry handling
    assert.equal(
      buildCompaniesHouseAuthHeader('ch-test-secret-key'),
      `Basic ${Buffer.from('ch-test-secret-key:').toString('base64')}`
    );

    let retryCount = 0;
    const retriedRes = await companiesHouseApiGet('https://api.company-information.service.gov.uk/advanced-search/companies', {
      retryDelayMs: 0,
      httpGet: async () => {
        retryCount++;
        if (retryCount === 1) {
          const e: any = new Error('Too Many Requests');
          e.status = 429;
          throw e;
        }
        return { hits: 1, items: [] };
      }
    });
    assert.equal(retryCount, 2);
    assert.equal(retriedRes.data.hits, 1);

    await assert.rejects(
      () =>
        companiesHouseApiGet('https://api.company-information.service.gov.uk/advanced-search/companies', {
          httpGet: async () => {
            const e: any = new Error('Unauthorized');
            e.status = 401;
            throw e;
          }
        }),
      (err: any) => {
        assert.match(err.message, /HTTP 401/);
        assert.doesNotMatch(err.message, /ch-test-secret-key/);
        return true;
      }
    );

    // 2. Paginated /advanced-search/companies fetch with industry SIC mapping & no fabricated emails/phones
    const mockCatalog = [
      {
        company_number: '11223344',
        company_name: 'FLEET SOLICITORS LLP',
        company_status: 'active',
        company_type: 'llp',
        date_of_creation: '2026-10-01',
        sic_codes: ['69102'],
        registered_office_address: {
          address_line_1: '10 Temple Avenue',
          locality: 'London',
          postal_code: 'EC4Y 0HA',
          country: 'United Kingdom'
        }
      },
      {
        company_number: '22334455',
        company_name: 'THAMES CHAMBERS LTD',
        company_status: 'active',
        company_type: 'ltd',
        date_of_creation: '2026-09-15',
        sic_codes: ['69101'],
        registered_office_address: {
          address_line_1: '5 Chancery Lane',
          locality: 'London',
          postal_code: 'WC2A 1LG',
          country: 'United Kingdom'
        }
      },
      {
        company_number: '33445566',
        company_name: 'MIDLANDS LEGAL GROUP LTD',
        company_status: 'active',
        company_type: 'ltd',
        date_of_creation: '2026-08-20',
        sic_codes: ['69109'],
        registered_office_address: {
          address_line_1: '1 Colmore Row',
          locality: 'Birmingham',
          postal_code: 'B3 2BJ',
          country: 'United Kingdom'
        }
      }
    ];

    const capturedAuthHeaders: string[] = [];
    const mockChHttpGet = async (url: string, headers?: Record<string, string>) => {
      if (headers?.Authorization) capturedAuthHeaders.push(headers.Authorization);
      const u = new URL(url);
      const startIndex = Number(u.searchParams.get('start_index') || '0');
      const size = Number(u.searchParams.get('size') || '25');
      assert.match(u.pathname, /\/advanced-search\/companies/);
      assert.equal(u.searchParams.get('company_status'), 'active');
      if (u.searchParams.get('sic_codes')) {
        assert.match(String(u.searchParams.get('sic_codes')), /69102/);
      }
      return {
        hits: mockCatalog.length,
        items: mockCatalog.slice(startIndex, startIndex + size)
      };
    };

    const ch = new CompaniesHouseConnector();
    const pageOne = await ch.fetchBatch({
      industryFilter: 'law_firms',
      cursor: '0',
      limit: 2,
      batchSize: 1,
      apiDelayMs: 0,
      httpGet: mockChHttpGet
    });
    assert.equal(pageOne.candidates.length, 2);
    assert.equal(pageOne.nextCursor, '2');
    assert.equal(pageOne.hasMore, true);
    assert.equal(pageOne.candidates[0].email, undefined);
    assert.equal(pageOne.candidates[0].phone, undefined);
    assert.equal(pageOne.candidates[0].addressType, 'registered_office');
    assert.match(capturedAuthHeaders[0], /^Basic /);

    // 3. Scheduler Check Release reports API status + checkpoint & pipeline saves incremental checkpoint
    const db = await initializeDb(copyDb);
    await db.run(`UPDATE source_schedules SET industry_filter = 'law_firms' WHERE source_code = 'companies_house'`);
    const chSchedule = await db.get<any>(`SELECT * FROM source_schedules WHERE source_code = 'companies_house'`);
    assert.equal(chSchedule.is_enabled, 0);
    assert.equal(chSchedule.dry_run, 1);

    const releaseStatus = await checkSourceReleaseStatus(db, 'companies_house', { httpGet: mockChHttpGet });
    assert.equal(releaseStatus.status, 'update_available');
    assert.equal(releaseStatus.hasUpdate, true);
    assert.equal((releaseStatus.details as any).apiConfigured, true);
    assert.equal((releaseStatus.details as any).totalHits, 3);
    assert.equal((releaseStatus.details as any).checkpoint, '0');

    // Run 2-record batch through full pipeline (imports first 2, saves cursor='2')
    const run1: any = await runEndToEndPipeline(db, {
      scheduleId: chSchedule.id,
      sourceCode: 'companies_house',
      industryFilter: 'law_firms',
      limit: 2,
      dryRun: false,
      autoCrawl: false,
      autoQualify: true,
      apiDelayMs: 0,
      httpGet: mockChHttpGet
    });
    assert.equal(run1.status, 'completed');
    assert.equal(run1.records_inserted, 2);
    assert.equal(run1.qualified_count, 0); // Must NOT qualify without email/phone

    const schedAfterRun1 = await db.get<any>(`SELECT config_json FROM source_schedules WHERE id = ?`, [chSchedule.id]);
    assert.equal(JSON.parse(schedAfterRun1.config_json).apiCursor, '2');

    // Second run resumes at checkpoint '2' and ingests ONLY the 3rd company, wrapping checkpoint back to '0'
    const run2: any = await runEndToEndPipeline(db, {
      scheduleId: chSchedule.id,
      sourceCode: 'companies_house',
      industryFilter: 'law_firms',
      limit: 2,
      dryRun: false,
      autoCrawl: false,
      autoQualify: true,
      apiDelayMs: 0,
      forceImport: true,
      httpGet: mockChHttpGet
    });
    assert.equal(run2.status, 'completed');
    assert.equal(run2.records_discovered, 1);
    assert.equal(run2.records_inserted, 1);
    const schedAfterRun2 = await db.get<any>(`SELECT config_json FROM source_schedules WHERE id = ?`, [chSchedule.id]);
    assert.equal(JSON.parse(schedAfterRun2.config_json).apiCursor, '0');

    // Duplicate prevention: re-running from start_index='0' skips identical records via record_hash
    const dupRes = await runSourceImport(db, {
      sourceCode: 'companies_house',
      industryFilter: 'law_firms',
      cursor: '0',
      limit: 3,
      apiDelayMs: 0,
      apiQuery: { mode: 'advanced' },
      httpGet: mockChHttpGet
    });
    assert.equal(dupRes.recordsImported, 0);
    assert.equal(dupRes.recordsSkipped, 3);

    // companyType='ltd' + autoDiscover=false excludes LPs and dissolved entities and preserves 'pending' discovery status
    const mixedHttpGet = async (url: string) => {
      assert.match(url, /company_type=ltd/);
      return {
        hits: 3,
        items: [
          {
            company_name: 'EXCLUDED PARTNERSHIP LP',
            company_number: 'NL990001',
            company_status: 'active',
            company_type: 'limited-partnership',
            sic_codes: ['47110']
          },
          {
            company_name: 'DISSOLVED RETAIL LTD',
            company_number: '11990002',
            company_status: 'dissolved',
            company_type: 'ltd',
            sic_codes: ['47110']
          },
          {
            company_name: 'NORTHBRIDGE RETAIL LTD',
            company_number: '11990003',
            company_status: 'active',
            company_type: 'ltd',
            sic_codes: ['47110'],
            registered_office_address: { address_line_1: '10 Market St', locality: 'Manchester', postal_code: 'M1 1AA' }
          }
        ]
      };
    };

    const ltdRun: any = await runEndToEndPipeline(db, {
      sourceCode: 'companies_house',
      countryFilter: 'GB',
      cursor: '0',
      limit: 5,
      dryRun: false,
      autoDiscover: false,
      autoCrawl: false,
      autoQualify: false,
      apiDelayMs: 0,
      apiQuery: { mode: 'advanced', companyType: 'ltd', companyStatus: 'active', sicCodes: ['47110'] },
      httpGet: mixedHttpGet
    });
    assert.equal(ltdRun.status, 'completed');
    assert.equal(ltdRun.records_inserted, 1);
    const ltdRow = await db.get<any>(`SELECT name, source, website_discovery_status FROM businesses WHERE registration_number = '11990003'`);
    assert.equal(ltdRow.name, 'NORTHBRIDGE RETAIL LTD');
    assert.equal(ltdRow.website_discovery_status, 'pending');
    const lpExcluded = await db.get<any>(`SELECT id FROM businesses WHERE registration_number = 'NL990001'`);
    assert.equal(lpExcluded, undefined);
  } finally {
    if (prevKey === undefined) delete process.env.COMPANIES_HOUSE_API_KEY;
    else process.env.COMPANIES_HOUSE_API_KEY = prevKey;
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
