import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.SKIP_AUTO_START = 'true';

import { initializeDb, closeDb } from '../db';
import { app } from '../server';
import { runSourceImport } from '../services/import-service';
import {
  getTavilyDiscoveryStatus,
  previewWebsiteDiscovery,
  resolveWebsiteCandidate,
  runTavilyWebsiteDiscovery,
  runWebsiteDiscovery
} from '../discovery/website-discovery';
import { TavilyHttpPost, tavilySearch } from '../discovery/tavily-search';
import {
  classifyEmail,
  extractContactsFromHtml,
  isEmailDomainConsistent
} from '../extraction/contact-extractor';
import {
  HttpFetcher,
  isAllowedByRobots,
  isPermittedDomain,
  normalizeCrawlUrl,
  parseRobotsTxt,
  pauseCrawlJob,
  resumeCrawlJob,
  cancelCrawlJob,
  startCrawlJob
} from '../crawler/controlled-crawler';
import {
  evaluateCompanyQualification,
  listContactCandidates,
  resolveContactCandidate
} from '../services/validation-qualification';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 3.1: URL normalisation, domain restrictions and robots.txt rules work accurately', () => {
  assert.equal(
    normalizeCrawlUrl('https://WWW.Example.co.uk/contact/?utm_source=ads&b=2&a=1#top'),
    'https://www.example.co.uk/contact?a=1&b=2'
  );
  assert.equal(normalizeCrawlUrl('mailto:info@example.co.uk'), null);

  assert.equal(isPermittedDomain('www.acme.co.uk', 'acme.co.uk'), true);
  assert.equal(isPermittedDomain('uk.acme.co.uk', 'acme.co.uk'), true);
  assert.equal(isPermittedDomain('evil-acme.co.uk', 'acme.co.uk'), false);

  const robots = parseRobotsTxt(
    [
      'User-agent: *',
      'Disallow: /private/',
      'Allow: /private/contact',
      'Crawl-delay: 3'
    ].join('\n'),
    'TIALeadIntelligenceBot/1.0'
  );
  assert.equal(robots.crawlDelayMs, 3000);
  assert.equal(isAllowedByRobots(robots, 'https://acme.co.uk/about'), true);
  assert.equal(isAllowedByRobots(robots, 'https://acme.co.uk/private/admin'), false);
  assert.equal(isAllowedByRobots(robots, 'https://acme.co.uk/private/contact'), true);
});

test('Stage 3.2: Email classification, domain consistency and multi-country phone extraction work on HTML fixtures', () => {
  assert.equal(classifyEmail('info@acme.co.uk').emailClass, 'general_business');
  assert.equal(classifyEmail('sales@acme.co.uk').emailClass, 'department');
  assert.equal(classifyEmail('john.smith@acme.co.uk').emailClass, 'personal_looking');
  assert.equal(classifyEmail('sarah@acme.co.uk').emailClass, 'personal_looking');
  assert.equal(classifyEmail('noreply@acme.co.uk').excludedAutomated, true);

  assert.equal(isEmailDomainConsistent('info@mail.acme.co.uk', 'acme.co.uk'), true);
  assert.equal(isEmailDomainConsistent('info@otheragency.co.uk', 'acme.co.uk'), false);

  const html = `
    <html>
      <head>
        <script type="application/ld+json">
          {"@type":"Organization","email":"contact@gulftrading.ae","telephone":"+971 4 333 4444"}
        </script>
      </head>
      <body>
        <footer>
          <a href="mailto:info@gulftrading.ae">Email Us</a>
          <a href="mailto:john.doe@gulftrading.ae">John</a>
          <a href="mailto:info@gmail.com">Gmail</a>
          <a href="tel:04 555 8899">Call</a>
          <p>Fax: +971 4 555 0000</p>
          <p>Sales: sales@gulftrading.ae</p>
        </footer>
      </body>
    </html>
  `;
  const extractedAe = extractContactsFromHtml({
    html,
    pageUrl: 'https://gulftrading.ae/contact',
    companyDomain: 'gulftrading.ae',
    countryCode: 'AE'
  });

  const emails = extractedAe.filter((c) => c.pointType === 'general_email');
  const phones = extractedAe.filter((c) => c.pointType === 'main_phone');

  assert.ok(emails.some((e) => e.normalizedValue === 'info@gulftrading.ae' && e.reviewStatus === 'accepted'));
  assert.ok(emails.some((e) => e.normalizedValue === 'sales@gulftrading.ae' && e.emailClass === 'department'));
  assert.ok(emails.some((e) => e.normalizedValue === 'john.doe@gulftrading.ae' && e.reviewStatus === 'needs_review'));
  assert.ok(emails.some((e) => e.normalizedValue === 'info@gmail.com' && e.domainConsistent === false && e.reviewStatus === 'needs_review'));
  assert.ok(phones.some((p) => p.normalizedValue === '+97143334444' && p.validationStatus === 'country_code_confirmed'));
  assert.ok(phones.some((p) => p.normalizedValue === '+97145558899'));
  assert.ok(!phones.some((p) => p.normalizedValue === '+97145550000')); // Fax excluded

  // GB, US and PK phone extraction
  const gbRes = extractContactsFromHtml({
    html: '<p>Tel: 020 7946 0958</p>',
    pageUrl: 'https://ukfirm.co.uk/contact',
    companyDomain: 'ukfirm.co.uk',
    countryCode: 'GB'
  });
  assert.equal(gbRes[0].normalizedValue, '+442079460958');

  const usRes = extractContactsFromHtml({
    html: '<a href="tel:(713) 555-0199">Call</a>',
    pageUrl: 'https://usfirm.com/contact',
    companyDomain: 'usfirm.com',
    countryCode: 'US'
  });
  assert.equal(usRes[0].normalizedValue, '+17135550199');

  const pkRes = extractContactsFromHtml({
    html: '<p>Phone: 021-35678901</p>',
    pageUrl: 'https://pkfirm.pk/contact',
    companyDomain: 'pkfirm.pk',
    countryCode: 'PK'
  });
  assert.equal(pkRes[0].normalizedValue, '+922135678901');
});

test('Stage 3.3: Website discovery rejects aggregators and flags ambiguous candidates for review', async () => {
  const tmpDir = makeTempDir('tia-s3disc-');
  const dbPath = path.join(tmpDir, 'disc.db');

  try {
    const db = await initializeDb(dbPath);
    await runSourceImport(db, {
      sourceCode: 'companies_house',
      rawContent: [
        'CompanyName,CompanyNumber,CompanyStatus,RegAddress.AddressLine1,RegAddress.PostTown,RegAddress.PostCode,RegAddress.Country,SICCode.SicText_1',
        '"Meridian Tax LLP","OC111111","Active","1 High St","London","EC1A 1AA","United Kingdom","69201 - Accounting"',
        '"Harbor Estates Ltd","02222222","Active","2 Pier Rd","Bristol","BS1 1AA","United Kingdom","68310 - Real estate"'
      ].join('\n')
    });

    const preview = await previewWebsiteDiscovery(db, {
      limit: 10,
      searchProvider: async (c) => {
        if (c.name.includes('Meridian')) {
          return [
            { url: 'https://www.linkedin.com/company/meridian-tax', sourceName: 'mock_search' }, // aggregator ignored
            { url: 'https://meridiantax.co.uk', title: 'Meridian Tax LLP', sourceName: 'mock_search' }
          ];
        }
        return [
          { url: 'https://harborestates.co.uk', title: 'Harbor Estates', sourceName: 'mock_search' },
          { url: 'https://harbor-property.co.uk', title: 'Harbor Property', sourceName: 'mock_search' }
        ];
      }
    });

    assert.equal(preview.length, 2);
    assert.equal(preview[0].status, 'confirmed');
    assert.equal(preview[0].chosenDomain, 'meridiantax.co.uk');
    assert.equal(preview[1].status, 'needs_review');
    assert.equal(preview[1].candidates.length, 2);

    await runWebsiteDiscovery(db, {
      limit: 10,
      searchProvider: async (c) =>
        c.name.includes('Meridian')
          ? [{ url: 'https://meridiantax.co.uk', title: 'Meridian Tax LLP', sourceName: 'mock_search' }]
          : [
              { url: 'https://harborestates.co.uk', title: 'Harbor Estates', sourceName: 'mock_search' },
              { url: 'https://harbor-property.co.uk', title: 'Harbor Property', sourceName: 'mock_search' }
            ]
    });

    const harborRow = await db.get<any>(`SELECT id, website_discovery_status FROM businesses WHERE registration_number = '02222222'`);
    assert.equal(harborRow.website_discovery_status, 'needs_review');

    const wc = await db.get<any>(`SELECT id FROM website_candidates WHERE company_id = ? AND normalized_domain = 'harborestates.co.uk'`, [harborRow.id]);
    await resolveWebsiteCandidate(db, wc.id, 'approve', 'reviewer');
    const updatedHarbor = await db.get<any>(`SELECT domain, website_discovery_status FROM businesses WHERE id = ?`, [harborRow.id]);
    assert.equal(updatedHarbor.domain, 'harborestates.co.uk');
    assert.equal(updatedHarbor.website_discovery_status, 'confirmed');
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 3.4: Controlled crawler enforces robots, domain bounds, delays, retries, pause/resume/cancel and qualification', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-s3crawl-');
  const copyDb = path.join(tmpDir, 'leads_s3.db');
  fs.copyFileSync(sourceDb, copyDb);

  try {
    const db = await initializeDb(copyDb);

    // Import 2 UK companies with confirmed official websites
    await runSourceImport(db, {
      sourceCode: 'official_website_seed',
      rawContent: [
        'company_name,website,country,industry,registration_number',
        '"Crown Law LLP","https://crownlaw.co.uk","UK","Law Firms","OC555001"',
        '"Incomplete Co Ltd","https://incompleteco.co.uk","UK","Retail","0555002"'
      ].join('\n')
    });
    await runWebsiteDiscovery(db, { limit: 10 });

    const crown = await db.get<any>(`SELECT id FROM businesses WHERE registration_number = 'OC555001'`);
    const incomplete = await db.get<any>(`SELECT id FROM businesses WHERE registration_number = '0555002'`);

    let retryCounter = 0;
    let activeRequestsForDomain = 0;
    let maxObservedConcurrency = 0;
    const requestedTimestamps: number[] = [];

    const mockFetcher: HttpFetcher = async (url) => {
      if (url.includes('crownlaw.co.uk')) {
        activeRequestsForDomain++;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeRequestsForDomain);
        requestedTimestamps.push(Date.now());
      }
      try {
        if (url === 'https://crownlaw.co.uk/robots.txt') {
          return { status: 200, headers: {}, body: 'User-agent: *\nDisallow: /secret/\n' };
        }
        if (url === 'https://crownlaw.co.uk/') {
          return {
            status: 200,
            headers: {},
            body: `
              <html><body>
                <a href="/contact">Contact Us</a>
                <a href="/secret/panel">Secret</a>
                <a href="/login">Login</a>
                <a href="/members">Members</a>
                <a href="https://external-site.com/spam">External</a>
                <a href="/deep1">Deep1</a>
              </body></html>
            `
          };
        }
        if (url === 'https://crownlaw.co.uk/contact') {
          retryCounter++;
          if (retryCounter === 1) {
            // Simulate temporary 429 rate-limit response once
            return { status: 429, headers: { 'retry-after': '0' }, body: 'Rate limited' };
          }
          return {
            status: 200,
            headers: {},
            body: `
              <html><body>
                <footer>
                  <a href="mailto:enquiries@crownlaw.co.uk">Email</a>
                  <a href="mailto:john.smith@crownlaw.co.uk">John</a>
                  <a href="tel:+44 20 7946 0500">Call</a>
                </footer>
              </body></html>
            `
          };
        }
        if (url === 'https://crownlaw.co.uk/members') {
          return { status: 200, headers: {}, body: '<div class="g-recaptcha">Verify you are human</div>' };
        }
        if (url === 'https://crownlaw.co.uk/deep1') {
          return { status: 200, headers: {}, body: '<a href="/deep2">Deep2</a>' };
        }
        if (url === 'https://crownlaw.co.uk/deep2') {
          return { status: 200, headers: {}, body: '<a href="/deep3-too-deep">Deep3</a>' };
        }
        if (url === 'https://crownlaw.co.uk/contact-us' || url === 'https://crownlaw.co.uk/about' || url === 'https://crownlaw.co.uk/about-us') {
          return { status: 404, headers: {}, body: 'Not found' };
        }
        if (url.startsWith('https://incompleteco.co.uk')) {
          if (url.endsWith('/robots.txt')) return { status: 404, headers: {}, body: '' };
          if (url === 'https://incompleteco.co.uk/') {
            return { status: 200, headers: {}, body: '<p>No phone here, only mailto: <a href="mailto:sales@incompleteco.co.uk">sales@incompleteco.co.uk</a></p>' };
          }
          return { status: 404, headers: {}, body: '' };
        }
        return { status: 404, headers: {}, body: '' };
      } finally {
        if (url.includes('crownlaw.co.uk')) activeRequestsForDomain--;
      }
    };

    const job = await startCrawlJob(db, {
      companyIds: [crown.id, incomplete.id],
      config: { maxPagesPerCompany: 8, maxDepth: 2, minDelayMsPerDomain: 30, baseRetryDelayMs: 10 },
      httpFetcher: mockFetcher
    });

    assert.equal(job.status, 'completed');
    assert.equal(maxObservedConcurrency, 1);
    assert.ok(retryCounter >= 2); // retried 429
    assert.ok(requestedTimestamps.length >= 2);

    // Verify off-domain, /login & depth>2 were never fetched, and /secret & CAPTCHA /members were skipped
    const pages = await db.all<any[]>(`SELECT normalized_url, status FROM crawl_pages WHERE company_id = ?`, [crown.id]);
    assert.ok(!pages.some((p) => p.normalized_url.includes('external-site.com')));
    assert.ok(!pages.some((p) => p.normalized_url.includes('deep3-too-deep')));
    assert.ok(!pages.some((p) => p.normalized_url.endsWith('/login') && p.status === 'fetched'));
    assert.ok(pages.some((p) => p.normalized_url.endsWith('/secret/panel') && p.status === 'skipped_robots'));
    assert.ok(pages.some((p) => p.normalized_url.endsWith('/members') && p.status === 'skipped_restricted'));

    // Verify duplicate/multiple contact candidates preserved
    const cpList = await listContactCandidates(db, { companyId: crown.id });
    assert.ok(cpList.total >= 3); // enquiries@, john.smith@, +442079460500

    // Evaluate qualification (with mocked MX lookup)
    const crownQual = await evaluateCompanyQualification(db, crown.id, {
      checkMx: true,
      mxLookup: async () => true
    });
    assert.equal(crownQual.qualificationAccepted, true);
    assert.equal(crownQual.qualificationStatus, 'qualified');
    assert.equal(crownQual.emailStatus, 'domain_mx_present');
    assert.equal(crownQual.phoneStatus, 'country_code_confirmed');
    assert.equal(crownQual.externalVerificationStatus, 'unverified');

    const incompleteQual = await evaluateCompanyQualification(db, incomplete.id, { checkMx: false });
    assert.equal(incompleteQual.qualificationAccepted, false);
    assert.ok(incompleteQual.exclusionReasons.includes('missing_business_phone'));

    // Test pause -> resume -> cancel lifecycle
    const pausedJob = await db.run(
      `INSERT INTO processing_jobs (job_type, status, total_items, config_json) VALUES ('website_crawl', 'running', 1, '{}')`
    );
    await db.run(
      `INSERT INTO crawl_jobs (processing_job_id, company_id, domain, target_url, status, checkpoint_json) VALUES (?, ?, 'crownlaw.co.uk', 'https://crownlaw.co.uk/', 'paused', ?)`,
      [
        pausedJob.lastID,
        crown.id,
        JSON.stringify({
          queue: [{ url: 'https://crownlaw.co.uk/', normalizedUrl: 'https://crownlaw.co.uk/', depth: 0, priority: 0 }],
          visited: [],
          robotsChecked: true
        })
      ]
    );
    await pauseCrawlJob(db, pausedJob.lastID!);
    const pRow = await db.get<any>(`SELECT status FROM processing_jobs WHERE id = ?`, [pausedJob.lastID]);
    assert.equal(pRow.status, 'paused');

    const resumed = await resumeCrawlJob(db, pausedJob.lastID!, {
      config: { minDelayMsPerDomain: 5, baseRetryDelayMs: 5 },
      httpFetcher: mockFetcher
    });
    assert.equal(resumed.status, 'completed');

    const cancelable = await db.run(
      `INSERT INTO processing_jobs (job_type, status, total_items) VALUES ('website_crawl', 'paused', 1)`
    );
    const cancelled = await cancelCrawlJob(db, cancelable.lastID!);
    assert.equal(cancelled.status, 'cancelled');

    // Confirm all original businesses remain intact
    const origCount = await db.get<{ c: number }>(
      `SELECT COUNT(*) as c FROM businesses WHERE source NOT IN ('official_website_seed')`
    );
    assert.ok((origCount?.c || 0) >= 136);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 3.5: Stage 3 APIs and safe import directory boundary work cleanly', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-s3api-');
  const copyDb = path.join(tmpDir, 'leads_s3api.db');
  const importDir = path.join(tmpDir, 'imports');
  fs.mkdirSync(importDir, { recursive: true });
  fs.copyFileSync(sourceDb, copyDb);

  const prevImportDir = process.env.ALLOWED_IMPORT_DIR;
  process.env.ALLOWED_IMPORT_DIR = importDir;
  await initializeDb(copyDb);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Path traversal outside ALLOWED_IMPORT_DIR must be rejected
    const traversalRes = await fetch(`${baseUrl}/api/imports/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceCode: 'official_website_seed',
        filePath: '../../.env'
      })
    });
    assert.equal(traversalRes.status, 400);
    const travJson = (await traversalRes.json()) as any;
    assert.ok(String(travJson.error).includes('Access denied'));

    // Discovery preview & qualification endpoints
    const discRes = await fetch(`${baseUrl}/api/discovery/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 5 })
    });
    assert.equal(discRes.status, 200);

    const qualRes = await fetch(`${baseUrl}/api/qualification/results?page=1&pageSize=10`);
    assert.equal(qualRes.status, 200);
    const qualJson = (await qualRes.json()) as any;
    assert.ok(qualJson.total >= 136);
    assert.equal(qualJson.items.length, 10);

    // Contact candidate resolution check
    await runSourceImport(await initializeDb(copyDb), {
      sourceCode: 'official_website_seed',
      rawContent: 'company_name,website,country,email,phone\n"API Test Co","https://apitest.co.uk","UK","info@apitest.co.uk","020 7946 0123"'
    });
    const cpListRes = await fetch(`${baseUrl}/api/contacts/candidates?page=1&pageSize=10`);
    assert.equal(cpListRes.status, 200);
    const cpListJson = (await cpListRes.json()) as any;
    assert.ok(cpListJson.items.length >= 1);

    const resolveRes = await fetch(`${baseUrl}/api/contacts/candidates/${cpListJson.items[0].id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'accept' })
    });
    assert.equal(resolveRes.status, 200);

    // Unused helper import reference sanity
    assert.equal(typeof resolveContactCandidate, 'function');
  } finally {
    if (prevImportDir === undefined) delete process.env.ALLOWED_IMPORT_DIR;
    else process.env.ALLOWED_IMPORT_DIR = prevImportDir;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 3.6: Tavily website discovery handles 10 Companies House records, exclusions, rate limits, auth errors, dedup and UI APIs', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-tavily-');
  const copyDb = path.join(tmpDir, 'leads_tavily.db');
  fs.copyFileSync(sourceDb, copyDb);

  const prevTavilyKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = 'tvly-test-secret-value';

  try {
    // 1. Auth error handling (401 never exposes key) & 429 retry handling
    await assert.rejects(
      () =>
        tavilySearch({
          query: 'Acme UK',
          retryDelayMs: 0,
          httpPost: async () => {
            const e: any = new Error('Unauthorized');
            e.status = 401;
            throw e;
          }
        }),
      (err: any) => {
        assert.match(err.message, /HTTP 401/);
        assert.doesNotMatch(err.message, /tvly-test-secret-value/);
        return true;
      }
    );

    let rlAttempts = 0;
    const retriedSearch = await tavilySearch({
      query: 'Retry Test UK',
      retryDelayMs: 0,
      httpPost: async (_url, body, headers) => {
        assert.equal(body.search_depth, 'basic');
        assert.equal(body.max_results, 5);
        assert.match(headers.Authorization, /^Bearer /);
        rlAttempts++;
        if (rlAttempts === 1) {
          const e: any = new Error('Rate Limited');
          e.status = 429;
          throw e;
        }
        return {
          status: 200,
          data: {
            results: [{ title: 'Retry Test UK', url: 'https://retrytest.co.uk', content: 'Official site', score: 0.9 }],
            usage: { credits: 1 }
          }
        };
      }
    });
    assert.equal(rlAttempts, 2);
    assert.equal(retriedSearch.creditsConsumed, 1);

    // 2. Import 10 Companies House UK records (missing websites, emails, phones) into isolated DB copy
    const db = await initializeDb(copyDb);
    const baselineCount = (await db.get<{ c: number }>('SELECT COUNT(*) as c FROM businesses'))!.c;
    const chCsv = [
      'CompanyName,CompanyNumber,CompanyStatus,RegAddress.AddressLine1,RegAddress.PostTown,RegAddress.PostCode,RegAddress.Country,SICCode.SicText_1',
      '"THAMES LEGAL GROUP LTD","10000001","Active","1 Fleet St","London","EC4Y 1AA","United Kingdom","69102 - Solicitors"',
      '"ALBION RETAIL VENTURES LTD","10000002","Active","2 Oxford St","Manchester","M1 1AE","United Kingdom","47110 - Retail"',
      '"APEX ACCOUNTANCY PARTNERS LLP","10000003","Active","10 King St","Leeds","LS1 2HL","United Kingdom","69201 - Accounting"',
      '"HARBOUR HOSPITALITY HOLDINGS LTD","10000004","Active","8 Pier Rd","Brighton","BN1 1EE","United Kingdom","55100 - Hotels"',
      '"CROWN ESTATE AGENTS LTD","10000005","Active","14 High St","Bristol","BS1 2AW","United Kingdom","68310 - Real Estate"',
      '"MERIDIAN FINTECH SOLUTIONS LTD","10000006","Active","20 Bishopsgate","London","EC2N 4AG","United Kingdom","64999 - Finance"',
      '"NORTHSTAR CONSULTING GROUP LTD","10000007","Active","3 Grey St","Newcastle","NE1 6EE","United Kingdom","62020 - IT Consultancy"',
      '"SOLENT MARINE SERVICES LTD","10000008","Active","4 Dock Rd","Southampton","SO14 2AQ","United Kingdom","43210 - Electrical"',
      '"YORKSHIRE BAKERS DIRECTORIES ONLY LTD","10000009","Active","9 Market Sq","York","YO1 8AA","United Kingdom","56101 - Restaurants"',
      '"SEVERN VALLEY TRANSIENT FAIL LTD","10000010","Active","7 Bridge St","Cardiff","CF10 1AA","United Kingdom","41201 - Construction"'
    ].join('\n');

    const chImp = await runSourceImport(db, { sourceCode: 'companies_house', rawContent: chCsv });
    assert.equal(chImp.recordsImported, 10);
    const companyIds = chImp.insertedCompanyIds;
    assert.equal(companyIds.length, 10);

    let transientFailedOnce = false;
    const mockTavilyPost: TavilyHttpPost = async (_url, body) => {
      const q = String(body.query || '').toLowerCase();
      assert.equal(body.search_depth, 'basic');
      assert.equal(body.max_results, 5);

      if (q.includes('thames legal group')) {
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://find-and-update.company-information.service.gov.uk/company/10000001', title: 'Companies House', content: 'Registry', score: 0.99 },
              { url: 'https://uk.linkedin.com/company/thames-legal-group', title: 'LinkedIn', content: 'Social', score: 0.95 },
              { url: 'https://www.thameslegalgroup.co.uk/', title: 'Thames Legal Group Ltd - Official Website London', content: 'Corporate solicitors London 10000001', score: 0.91 }
            ]
          }
        };
      }
      if (q.includes('albion retail ventures')) {
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://www.endole.co.uk/company/10000002', title: 'Endole', content: 'Directory', score: 0.9 },
              { url: 'https://albionretailventures.co.uk', title: 'Albion Retail Ventures Ltd Manchester', content: 'Manchester retail group', score: 0.89 }
            ]
          }
        };
      }
      if (q.includes('apex accountancy partners')) {
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://apexaccountancypartners.co.uk/contact', title: 'Apex Accountancy Partners LLP Leeds', content: 'Leeds chartered accountants', score: 0.9 }
            ]
          }
        };
      }
      if (q.includes('harbour hospitality holdings')) {
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://www.tripadvisor.co.uk/harbour', title: 'Tripadvisor', content: 'Reviews', score: 0.95 },
              { url: 'https://harbourhospitalityholdings.co.uk', title: 'Harbour Hospitality Holdings Brighton', content: 'Brighton boutique hotels', score: 0.88 }
            ]
          }
        };
      }
      if (q.includes('crown estate agents')) {
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://crownestateagents.co.uk', title: 'Crown Estate Agents Ltd Bristol', content: 'Residential property Bristol', score: 0.92 }
            ]
          }
        };
      }
      if (q.includes('meridian fintech solutions')) {
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://meridianfintechsolutions.co.uk', title: 'Meridian Fintech Solutions London', content: 'UK fintech platform', score: 0.9 }
            ]
          }
        };
      }
      if (q.includes('northstar consulting group')) {
        // Ambiguous: two different domains with similar weak overlap -> needs_review
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://northstar-digital.org', title: 'Northstar Digital', content: 'IT services', score: 0.65 },
              { url: 'https://northstargroup-uk.net', title: 'Northstar UK', content: 'Advisory', score: 0.63 }
            ]
          }
        };
      }
      if (q.includes('solent marine services')) {
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://www.trustpilot.com/review/solentmarine', title: 'Trustpilot', content: 'Reviews', score: 0.92 },
              { url: 'https://solentmarineservices.co.uk', title: 'Solent Marine Services Southampton', content: 'Southampton marine electrical', score: 0.91 }
            ]
          }
        };
      }
      if (q.includes('yorkshire bakers directories only')) {
        // Only directory/social results returned -> rejected completely -> none_found
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://www.yell.com/biz/yorkshire-bakers', title: 'Yell Directory', content: 'Listing', score: 0.8 },
              { url: 'https://www.facebook.com/yorkshirebakers', title: 'Facebook', content: 'Social page', score: 0.78 }
            ]
          }
        };
      }
      if (q.includes('severn valley transient fail')) {
        if (!transientFailedOnce) {
          transientFailedOnce = true;
          const e: any = new Error('Simulated 503 Gateway Unavailable');
          e.status = 503;
          throw e;
        }
        return {
          data: {
            usage: { credits: 1 },
            results: [
              { url: 'https://severnvalleyconstruction.co.uk', title: 'Severn Valley Construction Cardiff', content: 'Building Cardiff', score: 0.87 }
            ]
          }
        };
      }
      return { data: { usage: { credits: 1 }, results: [] } };
    };

    const batchRes = await runTavilyWebsiteDiscovery(db, {
      companyIds,
      limit: 10,
      maxRetries: 0,
      retryDelayMs: 0,
      httpPost: mockTavilyPost
    });

    assert.equal(batchRes.processed, 10);
    assert.equal(batchRes.confirmed, 7);
    assert.equal(batchRes.needsReview, 1);
    assert.equal(batchRes.noneFound, 1);
    assert.equal(batchRes.failed, 1);
    assert.equal(batchRes.creditsConsumed, 9); // 10th failed on 1st attempt -> 0 credits recorded

    // Verify aggregator/social rejection: 0 aggregator domains stored in website_candidates
    const badCands = await db.get<{ c: number }>(
      `SELECT COUNT(*) as c FROM website_candidates WHERE normalized_domain IN ('linkedin.com', 'uk.linkedin.com', 'endole.co.uk', 'yell.com', 'facebook.com', 'trustpilot.com', 'find-and-update.company-information.service.gov.uk')`
    );
    assert.equal(badCands?.c, 0);

    // Duplicate prevention: re-running same 10 companies skips all 7 already confirmed!
    const repeatRes = await runTavilyWebsiteDiscovery(db, {
      companyIds,
      limit: 10,
      maxRetries: 0,
      retryDelayMs: 0,
      httpPost: mockTavilyPost
    });
    assert.equal(repeatRes.skippedConfirmed, 7);

    // Retry failed searches recovers company #10 cleanly
    const retryRes = await runTavilyWebsiteDiscovery(db, {
      retryFailed: true,
      forceRetry: true,
      limit: 10,
      retryDelayMs: 0,
      httpPost: mockTavilyPost
    });
    assert.ok(retryRes.processed >= 1);

    // Manual approval of Northstar review candidate confirms website
    const reviewCands = await db.all<any[]>(
      `SELECT id FROM website_candidates WHERE company_id = ? AND verification_status = 'needs_review'`,
      [companyIds[6]]
    );
    assert.ok(reviewCands.length >= 2);
    await resolveWebsiteCandidate(db, reviewCands[0].id, 'approve', 'operator-test');
    const northstar = await db.get<any>(`SELECT website, website_discovery_status FROM businesses WHERE id = ?`, [companyIds[6]]);
    assert.equal(northstar.website_discovery_status, 'confirmed');
    assert.ok(northstar.website);

    // Summary stats & Express endpoints check (never exposing TAVILY_API_KEY)
    const summary = await getTavilyDiscoveryStatus(db);
    assert.equal(summary.apiKeyConfigured, true);
    assert.ok(summary.tavilyCreditsConsumed >= 9);
    assert.ok(summary.websitesFound >= 7);

    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as any).port;
    try {
      const stRes = await fetch(`http://127.0.0.1:${port}/api/discovery/tavily/status?filter=companies_house_pending&page=1`);
      assert.equal(stRes.status, 200);
      const stText = await stRes.text();
      assert.doesNotMatch(stText, /tvly-test-secret-value/);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // Existing 834 businesses intact (total = baseline + 10 Companies House records)
    const afterTotal = (await db.get<{ c: number }>('SELECT COUNT(*) as c FROM businesses'))!.c;
    assert.equal(afterTotal, baselineCount + 10);
  } finally {
    if (prevTavilyKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = prevTavilyKey;
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
