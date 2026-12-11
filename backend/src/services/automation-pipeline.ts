import fs from 'fs';
import path from 'path';
import { Database, withDbTransaction } from '../db';
import {
  discoverLatestOvertureRelease,
  DuckDbQueryExecutor,
  OvertureReleaseInfo
} from '../connectors/overture-places';
import { previewSourceImport, runSourceImport } from './import-service';
import { ConnectorImportOptions } from '../connectors/types';
import { PublicWebsiteSearchProvider, runWebsiteDiscovery } from '../discovery/website-discovery';
import { CrawlerConfig, HttpFetcher, startCrawlJob } from '../crawler/controlled-crawler';
import { createJob, pauseJob, resumeJob, cancelJob, runJobWorkerUntilIdle } from './job-queue';
import { MxLookupFn } from './validation-qualification';
import { streamExportToWritable } from './export-service';

export interface EndToEndPipelineOptions {
  scheduleId?: number;
  sourceCode: string;
  filePath?: string;
  rawContent?: string;
  countryFilter?: string;
  industryFilter?: string;
  limit?: number;
  dryRun?: boolean;
  forceImport?: boolean;
  stacCatalogUrl?: string;
  releaseId?: string;
  categories?: string[];
  httpGet?: (url: string, headers?: Record<string, string>) => Promise<any>;
  queryExecutor?: DuckDbQueryExecutor;
  cursor?: string;
  apiQuery?: ConnectorImportOptions['apiQuery'];
  apiDelayMs?: number;
  retryDelayMs?: number;
  websiteSearchProvider?: PublicWebsiteSearchProvider;
  httpFetcher?: HttpFetcher;
  crawlerConfig?: Partial<CrawlerConfig>;
  checkMx?: boolean;
  mxLookup?: MxLookupFn;
  batchSize?: number;
  concurrency?: number;
  autoDiscover?: boolean;
  autoCrawl?: boolean;
  autoQualify?: boolean;
  exportSnapshotDir?: string;
}

export async function runEndToEndPipeline(
  db: Database,
  options: EndToEndPipelineOptions
) {
  const settings = await db.get<any>(`SELECT * FROM automation_settings WHERE id = 1`);
  const effectiveDryRun = options.dryRun !== undefined ? options.dryRun : (settings?.dry_run ?? 1) === 1;
  const autoDiscover = options.autoDiscover !== undefined ? options.autoDiscover : true;
  const autoCrawl = options.autoCrawl !== undefined ? options.autoCrawl : (settings?.auto_crawl_discovered ?? 1) === 1;
  const autoQualify = options.autoQualify !== undefined ? options.autoQualify : (settings?.auto_qualify ?? 1) === 1;

  // Prevent duplicate active pipeline run for the same source
  const activeRun = await db.get<any>(
    `SELECT id FROM pipeline_runs WHERE source_code = ? AND status IN ('pending', 'running')`,
    [options.sourceCode]
  );
  if (activeRun) {
    throw new Error(`Duplicate job prevented: pipeline run #${activeRun.id} is already active for ${options.sourceCode}`);
  }

  let releaseId = options.releaseId;
  let releaseInfo: OvertureReleaseInfo | undefined;

  if (options.sourceCode === 'overture_places' && !options.filePath && !options.rawContent && !releaseId) {
    const sched = options.scheduleId
      ? await db.get<any>(`SELECT last_release_id FROM source_schedules WHERE id = ?`, [options.scheduleId])
      : await db.get<any>(`SELECT last_release_id FROM source_schedules WHERE source_code = 'overture_places'`);

    releaseInfo = await discoverLatestOvertureRelease({
      stacCatalogUrl: options.stacCatalogUrl,
      lastReleaseId: sched?.last_release_id,
      countryCode: options.countryFilter,
      httpGet: options.httpGet
    });
    releaseId = releaseInfo.releaseId;

    if (!options.forceImport && sched?.last_release_id && !releaseInfo.isNewerThanLast) {
      return {
        skipped: true,
        reason: `Overture release ${releaseId} already imported (no newer release in STAC catalog).`,
        releaseId
      };
    }
  }

  let effectiveCursor = options.cursor;
  let effectiveApiQuery = options.apiQuery;
  let chScheduleRow: any = null;
  if (options.sourceCode === 'companies_house' && !options.filePath && !options.rawContent) {
    chScheduleRow = options.scheduleId
      ? await db.get<any>(`SELECT * FROM source_schedules WHERE id = ?`, [options.scheduleId])
      : await db.get<any>(`SELECT * FROM source_schedules WHERE source_code = 'companies_house'`);
    let chCfg: Record<string, any> = {};
    try {
      chCfg = chScheduleRow?.config_json ? JSON.parse(chScheduleRow.config_json) : {};
    } catch {
      chCfg = {};
    }
    if (!effectiveCursor && chCfg.apiCursor) {
      effectiveCursor = String(chCfg.apiCursor);
    }
    if (!effectiveApiQuery) {
      effectiveApiQuery = {
        mode: 'advanced',
        sicCodes: Array.isArray(chCfg.sicCodes) ? chCfg.sicCodes : undefined,
        incorporatedFrom: chCfg.incorporatedFrom || undefined
      };
    }
  }

  // Strict zero-write dry-run: perform preview in memory with NO writes to leads.db or exports
  if (effectiveDryRun) {
    const preview = await previewSourceImport(db, {
      sourceCode: options.sourceCode,
      filePath: options.filePath,
      rawContent: options.rawContent,
      countryFilter: options.countryFilter,
      industryFilter: options.industryFilter,
      cursor: effectiveCursor,
      limit: Math.min(100, options.limit || 25),
      stacCatalogUrl: options.stacCatalogUrl,
      releaseId,
      categories: options.categories,
      queryExecutor: options.queryExecutor,
      httpGet: options.httpGet,
      apiQuery: effectiveApiQuery,
      apiDelayMs: options.apiDelayMs,
      retryDelayMs: options.retryDelayMs
    });

    return {
      id: null,
      schedule_id: options.scheduleId || null,
      source_code: options.sourceCode,
      release_id: releaseId || null,
      dry_run: 1,
      dryRun: true,
      status: 'dry_run_preview',
      current_stage: 'preview',
      records_discovered: preview.items.length,
      records_inserted: 0,
      records_merged: 0,
      records_flagged: 0,
      websites_found: 0,
      emails_extracted: 0,
      phones_extracted: 0,
      qualified_count: 0,
      export_file_path: null,
      db_writes_performed: 0,
      items: preview.items,
      errors: preview.errors
    };
  }

  const pipelineRunId = await withDbTransaction(db, async (tx) => {
    return tx.insertReturningId(
      `INSERT INTO pipeline_runs (
        schedule_id, source_code, release_id, dry_run, status, current_stage, started_at
      ) VALUES (?, ?, ?, 0, 'running', 'import', CURRENT_TIMESTAMP)`,
      [options.scheduleId || null, options.sourceCode, releaseId || null]
    );
  });

  const updateStage = async (stage: string, fields: Record<string, any> = {}) => {
    const keys = Object.keys(fields);
    const sets = ['current_stage = ?', 'updated_at = CURRENT_TIMESTAMP', ...keys.map((k) => `${k} = ?`)];
    const vals = [stage, ...keys.map((k) => fields[k]), pipelineRunId];
    await db.run(`UPDATE pipeline_runs SET ${sets.join(', ')} WHERE id = ?`, vals);
  };

  let trackedImportId: number | null = null;
  let insertedCompanyIds: number[] = [];
  let createdSourceRecordIds: number[] = [];
  let crawlProcessingJobId: number | null = null;
  let qualProcessingJobId: number | null = null;
  let createdExportPath: string | null = null;

  try {
    // Check if paused/cancelled before import
    const checkStatus = async () => {
      const r = await db.get<{ status: string }>(`SELECT status FROM pipeline_runs WHERE id = ?`, [pipelineRunId]);
      return r?.status;
    };

    // 2. Import + Normalisation + Deduplication
    const importRes = await runSourceImport(db, {
      sourceCode: options.sourceCode,
      filePath: options.filePath,
      rawContent: options.rawContent,
      countryFilter: options.countryFilter,
      industryFilter: options.industryFilter,
      cursor: effectiveCursor,
      limit: options.limit || 100,
      stacCatalogUrl: options.stacCatalogUrl,
      releaseId,
      categories: options.categories,
      queryExecutor: options.queryExecutor,
      httpGet: options.httpGet,
      apiQuery: effectiveApiQuery,
      apiDelayMs: options.apiDelayMs,
      retryDelayMs: options.retryDelayMs
    });
    trackedImportId = importRes.importId;
    insertedCompanyIds = importRes.insertedCompanyIds || [];
    createdSourceRecordIds = importRes.createdSourceRecordIds || [];

    await updateStage('website_discovery', {
      records_discovered: importRes.recordsRead,
      records_inserted: importRes.recordsImported,
      records_merged: importRes.recordsMerged,
      records_flagged: importRes.recordsFlaggedReview
    });

    if ((await checkStatus()) !== 'running') {
      return db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [pipelineRunId]);
    }

    const touchedIds = importRes.touchedCompanyIds || [];
    let websitesFound = 0;
    let emailsExtracted = 0;
    let phonesExtracted = 0;
    let qualifiedCount = 0;

    // 3. Website Discovery
    if (autoDiscover && touchedIds.length > 0) {
      const discRes = await runWebsiteDiscovery(db, {
        companyIds: touchedIds,
        searchProvider: options.websiteSearchProvider
      });
      websitesFound = discRes.filter((d) => d.status === 'confirmed').length;
      await updateStage('crawl_extract', { websites_found: websitesFound });
    }

    if ((await checkStatus()) !== 'running') {
      return db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [pipelineRunId]);
    }

    // 4. Controlled Crawling & Contact Extraction
    if (autoCrawl && touchedIds.length > 0) {
      const confirmedRows = await db.all<Array<{ id: number }>>(
        `SELECT id FROM businesses
         WHERE id IN (${touchedIds.map(() => '?').join(',')})
           AND COALESCE(is_duplicate, 0) = 0
           AND website IS NOT NULL AND website != ''
           AND domain IS NOT NULL AND domain != ''
           AND website_discovery_status = 'confirmed'
         LIMIT ?`,
        [...touchedIds, settings?.max_crawl_per_run || 25]
      );

      if (confirmedRows.length > 0) {
        const crawlJob = await startCrawlJob(db, {
          companyIds: confirmedRows.map((r) => r.id),
          config: options.crawlerConfig,
          httpFetcher: options.httpFetcher
        });
        crawlProcessingJobId = crawlJob.id;
        const extractedSums = await db.get<{ emails: number; phones: number }>(
          `SELECT COALESCE(SUM(cp.emails_extracted), 0) as emails, COALESCE(SUM(cp.phones_extracted), 0) as phones
           FROM crawl_pages cp
           JOIN crawl_jobs cj ON cj.id = cp.crawl_job_id
           WHERE cj.processing_job_id = ?`,
          [crawlJob.id]
        );
        emailsExtracted = Number(extractedSums?.emails || 0);
        phonesExtracted = Number(extractedSums?.phones || 0);
      }
      await updateStage('validation_qualification', {
        emails_extracted: emailsExtracted,
        phones_extracted: phonesExtracted
      });
    }

    if ((await checkStatus()) !== 'running') {
      return db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [pipelineRunId]);
    }

    // 5. Validation & Qualification via SQLite Persistent Job Queue
    if (autoQualify && touchedIds.length > 0) {
      const qJob = await createJob(db, {
        jobType: 'qualification_evaluation',
        companyIds: touchedIds,
        batchSize: options.batchSize || 25,
        concurrency: options.concurrency || 2,
        config: { checkMx: Boolean(options.checkMx) },
        dedupeKey: `pipeline_${pipelineRunId}_qual`
      });
      qualProcessingJobId = qJob.id;
      await db.run(`UPDATE processing_jobs SET status = 'running', started_at = CURRENT_TIMESTAMP WHERE id = ?`, [qJob.id]);
      await db.run(`UPDATE pipeline_runs SET processing_job_id = ? WHERE id = ?`, [qJob.id, pipelineRunId]);

      await runJobWorkerUntilIdle(db, qJob.id, {
        processor: async (procDb, itemIds) => {
          const { evaluateCompanyQualification } = await import('./validation-qualification');
          let processed = 0;
          let qualified = 0;
          for (const cid of itemIds) {
            const ev = await evaluateCompanyQualification(procDb, cid, {
              checkMx: Boolean(options.checkMx),
              mxLookup: options.mxLookup
            });
            processed++;
            if (ev.qualificationAccepted) qualified++;
          }
          return { processed, qualified };
        }
      });

      const qAfter = await db.get<{ qualified_items: number }>(
        `SELECT qualified_items FROM processing_jobs WHERE id = ?`,
        [qJob.id]
      );
      qualifiedCount = Number(qAfter?.qualified_items || 0);
    }

    // 6. Optional Daily Export Snapshot
    let exportFilePath: string | null = null;
    if (options.exportSnapshotDir) {
      fs.mkdirSync(options.exportSnapshotDir, { recursive: true });
      const outPath = path.join(options.exportSnapshotDir, `qualified_pipeline_${pipelineRunId}.csv`);
      createdExportPath = outPath;
      const ws = fs.createWriteStream(outPath, { encoding: 'utf8' });
      await streamExportToWritable(db, ws, { type: 'qualified', format: 'csv' });
      await new Promise<void>((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
      exportFilePath = outPath;
    }

    await updateStage('completed', {
      status: 'completed',
      qualified_count: qualifiedCount,
      export_file_path: exportFilePath,
      completed_at: new Date().toISOString()
    });

    if (options.scheduleId && releaseId) {
      await db.run(
        `UPDATE source_schedules SET last_release_id = ?, last_successful_run_at = CURRENT_TIMESTAMP, last_status = 'completed', last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [releaseId, options.scheduleId]
      );
    } else if (options.scheduleId) {
      await db.run(
        `UPDATE source_schedules SET last_successful_run_at = CURRENT_TIMESTAMP, last_status = 'completed', last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [options.scheduleId]
      );
    }

    // Persist incremental API pagination checkpoint for Companies House API sweeps
    if (options.sourceCode === 'companies_house' && !options.filePath && !options.rawContent && chScheduleRow) {
      let nextCfg: Record<string, any> = {};
      try {
        nextCfg = chScheduleRow.config_json ? JSON.parse(chScheduleRow.config_json) : {};
      } catch {
        nextCfg = {};
      }
      nextCfg.apiCursor = importRes.hasMore ? String(importRes.nextCursor || '0') : '0';
      nextCfg.lastCheckpointAt = new Date().toISOString();
      await db.run(
        `UPDATE source_schedules SET config_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [JSON.stringify(nextCfg), chScheduleRow.id]
      );
    }

    return db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [pipelineRunId]);
  } catch (err: any) {
    const errMsg = err?.message || 'Pipeline run failed';
    // Roll back partially created records and fail child jobs cleanly so no orphan records or duplicate jobs remain
    try {
      await withDbTransaction(db, async (tx) => {
        for (const jobId of [crawlProcessingJobId, qualProcessingJobId]) {
          if (!jobId) continue;
          await tx.run(
            `UPDATE job_batches SET status = 'failed', last_error = ?, updated_at = CURRENT_TIMESTAMP
             WHERE processing_job_id = ? AND status IN ('pending', 'claimed', 'running')`,
            [errMsg, jobId]
          );
          await tx.run(
            `UPDATE processing_jobs SET status = 'failed', error_message = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND status IN ('pending', 'running', 'paused')`,
            [errMsg, jobId]
          );
          await tx.run(
            `UPDATE crawl_jobs SET status = 'failed', error_message = ?, updated_at = CURRENT_TIMESTAMP
             WHERE processing_job_id = ? AND status IN ('pending', 'running', 'paused')`,
            [errMsg, jobId]
          );
        }

        if (createdSourceRecordIds.length > 0) {
          const ph = createdSourceRecordIds.map(() => '?').join(',');
          await tx.run(`DELETE FROM merge_decisions WHERE source_record_id IN (${ph})`, createdSourceRecordIds);
          await tx.run(`DELETE FROM source_records WHERE id IN (${ph})`, createdSourceRecordIds);
        }

        if (insertedCompanyIds.length > 0) {
          const ph = insertedCompanyIds.map(() => '?').join(',');
          await tx.run(`DELETE FROM apollo_usage_logs WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(`DELETE FROM enrichment_jobs WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(`DELETE FROM verification_logs WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(`DELETE FROM contact_points WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(`DELETE FROM contacts WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(`DELETE FROM website_discovery_logs WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(`DELETE FROM website_candidates WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(`DELETE FROM crawl_pages WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(`DELETE FROM crawl_jobs WHERE company_id IN (${ph})`, insertedCompanyIds);
          await tx.run(
            `DELETE FROM merge_decisions WHERE surviving_company_id IN (${ph}) OR candidate_company_id IN (${ph})`,
            [...insertedCompanyIds, ...insertedCompanyIds]
          );
          await tx.run(`DELETE FROM businesses WHERE id IN (${ph})`, insertedCompanyIds);
        }

        if (trackedImportId) {
          await tx.run(
            `UPDATE source_imports SET status = 'failed', errors_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [JSON.stringify([{ recordRef: 'pipeline', message: errMsg }]), trackedImportId]
          );
        }

        await tx.run(
          `UPDATE pipeline_runs
           SET status = 'failed', error_message = ?, records_inserted = 0, records_merged = 0,
               records_flagged = 0, websites_found = 0, emails_extracted = 0, phones_extracted = 0,
               qualified_count = 0, export_file_path = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [errMsg, pipelineRunId]
        );
        if (options.scheduleId) {
          await tx.run(
            `UPDATE source_schedules SET last_status = 'failed', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [errMsg, options.scheduleId]
          );
        }
      });
    } catch {
      await db.run(
        `UPDATE pipeline_runs SET status = 'failed', error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [errMsg, pipelineRunId]
      );
    }

    if (createdExportPath && fs.existsSync(createdExportPath)) {
      try {
        fs.unlinkSync(createdExportPath);
      } catch { /* non-critical */ }
    }
    throw err;
  }
}

export async function pausePipelineRun(db: Database, runId: number) {
  const run = await db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [runId]);
  if (!run) throw new Error(`Pipeline run ${runId} not found`);
  if (!['pending', 'running'].includes(run.status)) {
    throw new Error(`Pipeline run ${runId} cannot be paused from status "${run.status}"`);
  }
  await db.run(`UPDATE pipeline_runs SET status = 'paused', updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [runId]);
  if (run.processing_job_id) {
    await pauseJob(db, run.processing_job_id).catch(() => {});
  }
  return db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [runId]);
}

export async function resumePipelineRun(db: Database, runId: number) {
  const run = await db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [runId]);
  if (!run) throw new Error(`Pipeline run ${runId} not found`);
  if (run.status !== 'paused') {
    throw new Error(`Pipeline run ${runId} is not paused`);
  }
  await db.run(`UPDATE pipeline_runs SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [runId]);
  if (run.processing_job_id) {
    await resumeJob(db, run.processing_job_id).catch(() => {});
  }
  return db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [runId]);
}

export async function cancelPipelineRun(db: Database, runId: number) {
  const run = await db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [runId]);
  if (!run) throw new Error(`Pipeline run ${runId} not found`);
  await db.run(`UPDATE pipeline_runs SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [runId]);
  if (run.processing_job_id) {
    await cancelJob(db, run.processing_job_id).catch(() => {});
  }
  return db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [runId]);
}

export async function retryPipelineRun(db: Database, runId: number, options: Partial<EndToEndPipelineOptions> = {}) {
  const run = await db.get<any>(`SELECT * FROM pipeline_runs WHERE id = ?`, [runId]);
  if (!run) throw new Error(`Pipeline run ${runId} not found`);
  await db.run(
    `UPDATE pipeline_runs SET retry_count = retry_count + 1, status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [runId]
  );
  return runEndToEndPipeline(db, {
    scheduleId: run.schedule_id || undefined,
    sourceCode: run.source_code,
    releaseId: run.release_id || undefined,
    dryRun: run.dry_run === 1,
    forceImport: true,
    ...options
  });
}

export async function listPipelineRuns(db: Database, options: { page?: number; pageSize?: number } = {}) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize || 20));
  const offset = (page - 1) * pageSize;

  const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM pipeline_runs`);
  const items = await db.all<any[]>(
    `SELECT * FROM pipeline_runs ORDER BY id DESC LIMIT ? OFFSET ?`,
    [pageSize, offset]
  );
  const total = totalRow?.total || 0;
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}
