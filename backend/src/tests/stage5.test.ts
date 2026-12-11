import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';

process.env.SKIP_AUTO_START = 'true';

import { initializeDb, closeDb } from '../db';
import { app } from '../server';
import { runSourceImport } from '../services/import-service';
import { runWebsiteDiscovery } from '../discovery/website-discovery';
import {
  evaluateCompanyQualification,
  resolveContactCandidate
} from '../services/validation-qualification';
import {
  getCompanyQualificationExplanation,
  getQualityControlReport,
  getQualityControlSummary
} from '../services/quality-control';
import {
  cancelJob,
  claimNextBatch,
  createJob,
  getJobDetails,
  pauseJob,
  recoverInterruptedJobs,
  resumeJob,
  retryFailedBatches,
  runJobWorkerUntilIdle,
  waitForJob
} from '../services/job-queue';
import { getDashboardAnalytics } from '../services/analytics-service';
import { streamExportToWritable } from '../services/export-service';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function collectStreamString(stream: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

test('Stage 5.1: Authoritative 11-rule qualification, duplicate/pending/provenance exclusion and QC reports work', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-s5qc-');
  const copyDb = path.join(tmpDir, 'leads_s5qc.db');
  fs.copyFileSync(sourceDb, copyDb);

  try {
    const db = await initializeDb(copyDb);

    // Import clean qualified company, missing-phone company, and UTF-8 company
    await runSourceImport(db, {
      sourceCode: 'official_website_seed',
      rawContent: [
        'company_name,website,country,industry,email,phone,registration_number',
        '"Élan Legal LLP","https://elanlegal.co.uk","UK","Law Firms","info@elanlegal.co.uk","020 7946 0101","OC900001"',
        '"NoPhone Co Ltd","https://nophone.co.uk","UK","Retail","sales@nophone.co.uk","","09000002"',
        '"Mismatch Co Ltd","https://mismatchco.co.uk","UK","Accounting","","020 7946 0202","09000003"'
      ].join('\n')
    });
    await runWebsiteDiscovery(db, { limit: 10 });

    const elan = await db.get<any>(`SELECT id FROM businesses WHERE registration_number = 'OC900001'`);
    const noPhone = await db.get<any>(`SELECT id FROM businesses WHERE registration_number = '09000002'`);
    const mismatch = await db.get<any>(`SELECT id FROM businesses WHERE registration_number = '09000003'`);

    // Add domain-mismatched email candidate to Mismatch Co
    await db.run(
      `INSERT INTO contact_points (company_id, point_type, value, normalized_value, source_url, extraction_method, validation_status, email_class, domain_consistent, review_status)
       VALUES (?, 'general_email', 'info@parentgroup.co.uk', 'info@parentgroup.co.uk', 'https://mismatchco.co.uk/contact', 'mailto_link', 'valid_syntax', 'general_business', 0, 'needs_review')`,
      [mismatch.id]
    );

    const dupBeforeRow = await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM businesses WHERE COALESCE(is_duplicate, 0) = 1`);
    const dupBefore = dupBeforeRow?.c || 0;

    // Create a duplicate and a pending-review company
    const dupRes = await db.run(
      `INSERT INTO businesses (name, domain, website, country_code, country, general_email, email, main_phone, phone, is_duplicate, merged_into_id, source, contact_source_url)
       VALUES ('Elan Duplicate', 'elanlegal.co.uk', 'https://elanlegal.co.uk', 'GB', 'United Kingdom', 'info@elanlegal.co.uk', 'info@elanlegal.co.uk', '+442079460101', '+442079460101', 1, ?, 'official_website_seed', 'https://elanlegal.co.uk')`,
      [elan.id]
    );
    const noProvRes = await db.run(
      `INSERT INTO businesses (name, domain, website, country_code, country, general_email, email, main_phone, phone, source)
       VALUES ('No Provenance Ltd', 'noprov.co.uk', 'https://noprov.co.uk', 'GB', 'United Kingdom', 'info@noprov.co.uk', 'info@noprov.co.uk', '+442079460303', '+442079460303', '')`
    );

    // Evaluate all
    const elanQual = await evaluateCompanyQualification(db, elan.id, { checkMx: true, mxLookup: async () => true });
    assert.equal(elanQual.qualificationAccepted, true);
    assert.equal(elanQual.qualificationStatus, 'qualified');
    assert.equal(elanQual.mxDomainStatus, 'domain_mx_present');
    assert.equal(elanQual.externalVerificationStatus, 'unverified');
    assert.equal(elanQual.explanation.length, 11);
    assert.ok(elanQual.explanation.every((e) => e.passed));

    const noPhoneQual = await evaluateCompanyQualification(db, noPhone.id);
    assert.equal(noPhoneQual.qualificationAccepted, false);
    assert.ok(noPhoneQual.exclusionReasons.includes('missing_business_phone'));

    const dupQual = await evaluateCompanyQualification(db, dupRes.lastID!);
    assert.equal(dupQual.qualificationAccepted, false);
    assert.equal(dupQual.qualificationStatus, 'rejected');
    assert.ok(dupQual.exclusionReasons.includes('record_is_duplicate'));

    const noProvQual = await evaluateCompanyQualification(db, noProvRes.lastID!);
    assert.equal(noProvQual.qualificationAccepted, false);
    assert.ok(noProvQual.exclusionReasons.includes('missing_source_evidence'));
    assert.ok(noProvQual.exclusionReasons.includes('email_missing_provenance'));
    assert.ok(noProvQual.exclusionReasons.includes('phone_missing_provenance'));

    // Before approving domain mismatch exception -> rejected/blocked
    const mismatchBefore = await evaluateCompanyQualification(db, mismatch.id);
    assert.equal(mismatchBefore.qualificationAccepted, false);
    assert.ok(mismatchBefore.exclusionReasons.includes('email_domain_mismatch'));

    // Approve documented exception -> now qualifies
    const cpRow = await db.get<any>(`SELECT id FROM contact_points WHERE company_id = ? AND point_type = 'general_email'`, [mismatch.id]);
    await resolveContactCandidate(db, cpRow.id, 'accept', 'Confirmed subsidiary using parent domain');
    const mismatchAfter = await getCompanyQualificationExplanation(db, mismatch.id);
    assert.equal(mismatchAfter.qualificationAccepted, true);

    // QC Summary & Reports
    const qcSum = await getQualityControlSummary(db);
    assert.ok(qcSum.counts.duplicates >= 1);
    assert.ok(qcSum.counts.missing_phone >= 1);
    assert.ok(qcSum.rejectionReasons.length >= 1);

    const dupReport = await getQualityControlReport(db, { category: 'duplicates', page: 1, pageSize: 10 });
    assert.equal(dupReport.total, dupBefore + 1);

    // Confirm original records remain intact
    const origCount = await db.get<{ c: number }>(
      `SELECT COUNT(*) as c FROM businesses WHERE source NOT IN ('official_website_seed', '')`
    );
    assert.ok((origCount?.c || 0) >= 136);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 5.2: Persistent job queue prevents concurrent double-claims, recovers on restart, retries and dead-letters', async () => {
  const tmpDir = makeTempDir('tia-s5jobs-');
  const dbPath = path.join(tmpDir, 's5jobs.db');

  try {
    const db = await initializeDb(dbPath);
    const ids: number[] = [];
    for (let i = 1; i <= 10; i++) {
      const r = await db.run(
        `INSERT INTO businesses (name, country_code, country, source) VALUES (?, 'GB', 'United Kingdom', 'test')`,
        [`Batch Co ${i}`]
      );
      ids.push(r.lastID!);
    }

    // 1. Atomic concurrent batch claim check
    const job = await createJob(db, { jobType: 'qualification_evaluation', companyIds: ids, batchSize: 2, concurrency: 3, maxAttempts: 2 });
    await db.run(`UPDATE processing_jobs SET status = 'running' WHERE id = ?`, [job.id]);

    const claimedIds = new Set<number>();
    const claimResults = await Promise.all([
      claimNextBatch(db, job.id, 'w1'),
      claimNextBatch(db, job.id, 'w2'),
      claimNextBatch(db, job.id, 'w3')
    ]);
    for (const c of claimResults) {
      assert.ok(c !== null);
      assert.ok(!claimedIds.has(c!.id), 'Two workers must never claim the same batch');
      claimedIds.add(c!.id);
    }

    // 2. Restart recovery resets claimed batches to pending & pauses running job
    const recovered = await recoverInterruptedJobs(db);
    assert.deepEqual(recovered, [job.id]);
    const recoveredJob = await getJobDetails(db, job.id);
    assert.equal(recoveredJob?.job.status, 'paused');
    assert.ok(recoveredJob?.batches.every((b) => b.status === 'pending'));

    // 3. Pause, resume and completion with custom processor
    await db.run(`UPDATE processing_jobs SET status = 'running' WHERE id = ?`, [job.id]);
    await pauseJob(db, job.id);
    await db.run(`UPDATE processing_jobs SET status = 'running' WHERE id = ?`, [job.id]);

    const seenItems = new Set<number>();
    await runJobWorkerUntilIdle(db, job.id, {
      processor: async (_db, itemIds) => {
        for (const id of itemIds) seenItems.add(id);
        return { processed: itemIds.length, qualified: 0 };
      }
    });
    assert.equal(seenItems.size, 10);
    const finished = await getJobDetails(db, job.id);
    assert.equal(finished?.job.status, 'completed');
    assert.equal(finished?.job.processed_items, 10);

    // 4. Retry & dead-letter handling + retryFailedBatches
    const failJob = await createJob(db, { jobType: 'qualification_evaluation', companyIds: ids.slice(0, 4), batchSize: 2, concurrency: 1, maxAttempts: 2 });
    await db.run(`UPDATE processing_jobs SET status = 'running' WHERE id = ?`, [failJob.id]);
    await runJobWorkerUntilIdle(db, failJob.id, {
      processor: async (_db, itemIds) => {
        if (itemIds.includes(ids[0])) throw new Error('Simulated batch failure');
        return { processed: itemIds.length, qualified: 0 };
      },
      retryBaseDelaySec: 0
    });
    const afterFail = await getJobDetails(db, failJob.id);
    assert.equal(afterFail?.deadLetters.length, 2);
    assert.equal(afterFail?.job.dead_letter_count, 2);

    // Retry failed batches cleanly
    await retryFailedBatches(db, failJob.id, {
      processor: async (_db, itemIds) => ({ processed: itemIds.length, qualified: itemIds.length })
    });
    await waitForJob(failJob.id);
    const afterRetry = await getJobDetails(db, failJob.id);
    assert.equal(afterRetry?.job.status, 'completed');

    // Cancel test
    const cancelTarget = await createJob(db, { jobType: 'qc_audit', companyIds: ids, batchSize: 5 });
    const cancelled = await cancelJob(db, cancelTarget.id);
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 5.3: Analytics dashboard accuracy and chunked streaming exports exclude invalid records', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-s5exp-');
  const copyDb = path.join(tmpDir, 'leads_s5exp.db');
  fs.copyFileSync(sourceDb, copyDb);

  await initializeDb(copyDb);

  // Import 2 companies (1 qualified with UTF-8 + comma/quote escaping, 1 incomplete)
  const db = await initializeDb(copyDb);
  const preTotal = (await db.get<{ c: number }>('SELECT COUNT(*) as c FROM businesses'))!.c;
  await runSourceImport(db, {
    sourceCode: 'official_website_seed',
    rawContent: [
      'company_name,website,country,industry,email,phone,address,registration_number',
      '"Müller, ""Partners"" GmbH","https://muellerpartners.de","Germany","Law Firms","kontakt@muellerpartners.de","+49 30 1234567","Straße 1, Berlin","DE1001"',
      '"Missing Email Ltd","https://noemail.co.uk","UK","Retail","","020 7946 0888","1 High St","UK1002"'
    ].join('\n')
  });
  await runWebsiteDiscovery(db, { limit: 10 });
  const mueller = await db.get<any>(`SELECT id FROM businesses WHERE registration_number = 'DE1001'`);
  const noEmail = await db.get<any>(`SELECT id FROM businesses WHERE registration_number = 'UK1002'`);

  // Make Mueller accepted (add accepted general email + phone provenance)
  await db.run(
    `UPDATE contact_points SET review_status = 'accepted', email_class = 'general_business', domain_consistent = 1 WHERE company_id = ?`,
    [mueller.id]
  );
  await evaluateCompanyQualification(db, mueller.id);
  await evaluateCompanyQualification(db, noEmail.id);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Analytics check
    const analytics = await getDashboardAnalytics(db);
    assert.equal(analytics.overview.total_discovered, preTotal + 2);
    assert.equal(analytics.overview.qualified_companies, 1);
    assert.equal(analytics.performance.throughput_per_hour, null); // no fake throughput before timed batches!

    // Chunked streaming export (chunkSize = 2 forces multiple chunks)
    const pt = new PassThrough();
    const textPromise = collectStreamString(pt);
    const expMeta = await streamExportToWritable(db, pt, { type: 'qualified', format: 'csv', chunkSize: 2 });
    pt.end();
    const qualifiedCsv = await textPromise;

    assert.equal(expMeta.totalRows, 1);
    assert.ok(qualifiedCsv.includes('Müller'));
    assert.ok(qualifiedCsv.includes('""Partners""')); // RFC-4180 escaped quotes
    assert.ok(!qualifiedCsv.includes('Missing Email Ltd')); // Incomplete excluded!

    // HTTP Streaming APIs & async job endpoint (returns 202 immediately)
    const expRes = await fetch(`${baseUrl}/api/exports/stream?type=qualified&format=csv`);
    assert.equal(expRes.status, 200);
    const expBody = await expRes.text();
    assert.ok(expBody.includes('muellerpartners.de'));
    assert.ok(!expBody.includes('noemail.co.uk'));

    const jobCreateRes = await fetch(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobType: 'qc_audit', companyIds: [mueller.id, noEmail.id], batchSize: 1, concurrency: 2 })
    });
    assert.equal(jobCreateRes.status, 201);
    const createdJob = (await jobCreateRes.json()) as any;

    const startRes = await fetch(`${baseUrl}/api/jobs/${createdJob.id}/start`, { method: 'POST' });
    assert.equal(startRes.status, 202);
    await waitForJob(createdJob.id);

    const dashRes = await fetch(`${baseUrl}/api/analytics/dashboard`);
    assert.equal(dashRes.status, 200);
    const dashJson = (await dashRes.json()) as any;
    assert.ok(dashJson.performance.measured_items_processed >= 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
