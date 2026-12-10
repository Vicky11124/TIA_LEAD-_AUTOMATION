import fs from 'fs';
import path from 'path';
import { Database } from 'sqlite';
import { getDb, resolveExportsDir } from '../db';
import {
  checkDuckDbAvailability,
  discoverLatestOvertureRelease
} from '../connectors/overture-places';
import {
  getCompaniesHouseApiKey,
  probeCompaniesHouseApiFeed
} from '../connectors/companies-house';
import {
  EndToEndPipelineOptions,
  listPipelineRuns,
  runEndToEndPipeline
} from './automation-pipeline';
import { getDashboardAnalytics } from './analytics-service';
import { streamExportToWritable } from './export-service';
import { resolveSafeImportPath } from '../utils/safe-path';

let schedulerTimer: NodeJS.Timeout | null = null;
let tickInFlight = false;

export function getExportOutputDir(): string {
  return resolveExportsDir();
}

export async function getAutomationSettings(db: Database) {
  return db.get<any>(`SELECT * FROM automation_settings WHERE id = 1`);
}

export async function updateAutomationSettings(
  db: Database,
  patch: Partial<{
    is_enabled: boolean;
    dry_run: boolean;
    auto_crawl_discovered: boolean;
    auto_qualify: boolean;
    daily_export_enabled: boolean;
    daily_export_hour_utc: number;
    max_crawl_per_run: number;
    crawl_concurrency: number;
  }>
) {
  const cur = await getAutomationSettings(db);
  await db.run(
    `UPDATE automation_settings SET
      is_enabled = ?,
      dry_run = ?,
      auto_crawl_discovered = ?,
      auto_qualify = ?,
      daily_export_enabled = ?,
      daily_export_hour_utc = ?,
      max_crawl_per_run = ?,
      crawl_concurrency = ?,
      updated_at = CURRENT_TIMESTAMP
     WHERE id = 1`,
    [
      patch.is_enabled !== undefined ? (patch.is_enabled ? 1 : 0) : cur.is_enabled,
      patch.dry_run !== undefined ? (patch.dry_run ? 1 : 0) : cur.dry_run,
      patch.auto_crawl_discovered !== undefined ? (patch.auto_crawl_discovered ? 1 : 0) : cur.auto_crawl_discovered,
      patch.auto_qualify !== undefined ? (patch.auto_qualify ? 1 : 0) : cur.auto_qualify,
      patch.daily_export_enabled !== undefined ? (patch.daily_export_enabled ? 1 : 0) : cur.daily_export_enabled,
      patch.daily_export_hour_utc !== undefined ? Math.min(23, Math.max(0, Math.floor(patch.daily_export_hour_utc))) : cur.daily_export_hour_utc,
      patch.max_crawl_per_run !== undefined ? Math.min(200, Math.max(1, Math.floor(patch.max_crawl_per_run))) : cur.max_crawl_per_run,
      patch.crawl_concurrency !== undefined ? Math.min(5, Math.max(1, Math.floor(patch.crawl_concurrency))) : cur.crawl_concurrency
    ]
  );
  return getAutomationSettings(db);
}

export async function listSourceSchedules(db: Database) {
  return db.all<any[]>(`
    SELECT ss.*, ds.name as source_name, ds.license_notice
    FROM source_schedules ss
    LEFT JOIN data_sources ds ON ds.code = ss.source_code
    ORDER BY ss.id ASC
  `);
}

export async function updateSourceSchedule(
  db: Database,
  sourceCode: string,
  patch: Partial<{
    is_enabled: boolean;
    cadence_hours: number;
    country_filter: string | null;
    industry_filter: string | null;
    batch_limit: number;
    dry_run: boolean;
    file_path: string | null;
  }>
) {
  const cur = await db.get<any>(`SELECT * FROM source_schedules WHERE source_code = ?`, [sourceCode]);
  if (!cur) throw new Error(`Schedule for source "${sourceCode}" not found`);

  const curConfig = cur.config_json ? JSON.parse(cur.config_json) : {};
  if (patch.file_path !== undefined) {
    curConfig.filePath = patch.file_path ? resolveSafeImportPath(patch.file_path) : null;
  }

  const cadenceHours = patch.cadence_hours !== undefined ? Math.max(1, Math.floor(patch.cadence_hours)) : cur.cadence_hours;
  const nextRunUpdate =
    patch.is_enabled === true && !cur.next_scheduled_run_at
      ? new Date(Date.now() + 1000).toISOString()
      : cur.next_scheduled_run_at;

  await db.run(
    `UPDATE source_schedules SET
      is_enabled = ?,
      cadence_hours = ?,
      country_filter = ?,
      industry_filter = ?,
      batch_limit = ?,
      dry_run = ?,
      next_scheduled_run_at = ?,
      config_json = ?,
      updated_at = CURRENT_TIMESTAMP
     WHERE source_code = ?`,
    [
      patch.is_enabled !== undefined ? (patch.is_enabled ? 1 : 0) : cur.is_enabled,
      cadenceHours,
      patch.country_filter !== undefined ? (patch.country_filter || null) : cur.country_filter,
      patch.industry_filter !== undefined ? (patch.industry_filter || null) : cur.industry_filter,
      patch.batch_limit !== undefined ? Math.min(5000, Math.max(1, Math.floor(patch.batch_limit))) : cur.batch_limit,
      patch.dry_run !== undefined ? (patch.dry_run ? 1 : 0) : cur.dry_run,
      nextRunUpdate,
      JSON.stringify(curConfig),
      sourceCode
    ]
  );

  return db.get<any>(`SELECT * FROM source_schedules WHERE source_code = ?`, [sourceCode]);
}

export async function checkSourceReleaseStatus(
  db: Database,
  sourceCode: string,
  options: { stacCatalogUrl?: string; httpGet?: (url: string, headers?: Record<string, string>) => Promise<any> } = {}
) {
  const sched = await db.get<any>(`SELECT * FROM source_schedules WHERE source_code = ?`, [sourceCode]);
  if (!sched) throw new Error(`Schedule for source "${sourceCode}" not found`);

  let latestReleaseId: string | null = null;
  let hasUpdate = false;
  let status: 'update_available' | 'up_to_date' | 'no_feed_configured' | 'no_api_key' = 'no_feed_configured';
  let note = '';
  let details: Record<string, unknown> = {};

  let cfg: Record<string, any> = {};
  try {
    cfg = sched.config_json ? JSON.parse(sched.config_json) : {};
  } catch {
    cfg = {};
  }

  if (sourceCode === 'overture_places') {
    const info = await discoverLatestOvertureRelease({
      stacCatalogUrl: options.stacCatalogUrl,
      lastReleaseId: sched.last_release_id,
      countryCode: sched.country_filter || undefined,
      httpGet: options.httpGet
    });
    latestReleaseId = info.releaseId;
    hasUpdate = Boolean(info.isNewerThanLast);
    status = hasUpdate ? 'update_available' : 'up_to_date';
    note = hasUpdate
      ? `New Overture STAC release ${info.releaseId} available.`
      : `Already up to date on Overture release ${info.releaseId}.`;
    details = { ...info, note };
  } else if (cfg.filePath && fs.existsSync(cfg.filePath)) {
    const stat = fs.statSync(cfg.filePath);
    latestReleaseId = `file:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    hasUpdate = !sched.last_release_id || sched.last_release_id !== latestReleaseId;
    status = hasUpdate ? 'update_available' : 'up_to_date';
    note = hasUpdate
      ? `Updated local source file detected (${stat.size} bytes).`
      : 'Configured source file has not changed since last import.';
    details = { filePath: path.basename(String(cfg.filePath)), sizeBytes: stat.size, mtime: stat.mtime.toISOString(), note };
  } else if (sourceCode === 'companies_house') {
    const apiKey = getCompaniesHouseApiKey();
    const checkpointCursor = String(cfg.apiCursor || '0');
    if (!apiKey && !options.httpGet) {
      latestReleaseId = sched.last_release_id || null;
      hasUpdate = false;
      status = 'no_api_key';
      note = 'COMPANIES_HOUSE_API_KEY is not configured and no Bulk CSV/ZIP file is set. Add COMPANIES_HOUSE_API_KEY in environment variables to enable official Companies House API polling.';
      details = {
        mode: 'api',
        apiConfigured: false,
        checkpoint: checkpointCursor,
        incorporatedFrom: cfg.incorporatedFrom || null,
        note
      };
    } else {
      const probe = await probeCompaniesHouseApiFeed({
        industryFilter: sched.industry_filter || undefined,
        sicCodes: Array.isArray(cfg.sicCodes) ? cfg.sicCodes : undefined,
        incorporatedFrom: cfg.incorporatedFrom || undefined,
        httpGet: options.httpGet
      });
      const sicTag = probe.sicCodes.length > 0 ? probe.sicCodes.slice(0, 3).join('-') : 'all';
      latestReleaseId = `ch-api:${sicTag}:${probe.totalHits}:${probe.latestCompanyNumber || probe.latestDateOfCreation || '0'}`;
      hasUpdate = Number(checkpointCursor) > 0 || !sched.last_release_id || sched.last_release_id !== latestReleaseId;
      status = hasUpdate ? 'update_available' : 'up_to_date';
      note = Number(checkpointCursor) > 0
        ? `Companies House API ready (${probe.totalHits} active matches; resume checkpoint start_index=${checkpointCursor}).`
        : hasUpdate
          ? `Companies House API ready (${probe.totalHits} active matches; checkpoint=${checkpointCursor}).`
          : `Companies House API up to date (${probe.totalHits} active matches; checkpoint=${checkpointCursor}).`;
      details = {
        mode: 'api',
        apiConfigured: true,
        totalHits: probe.totalHits,
        sicCodes: probe.sicCodes,
        checkpoint: checkpointCursor,
        incorporatedFrom: cfg.incorporatedFrom || null,
        latestCompanyNumber: probe.latestCompanyNumber,
        latestDateOfCreation: probe.latestDateOfCreation,
        rateLimitRemaining: probe.rateLimitRemaining ?? null,
        note
      };
    }
  } else {
    latestReleaseId = sched.last_release_id || null;
    hasUpdate = false;
    status = 'no_feed_configured';
    note = 'No configured local file path or remote release feed for automatic polling.';
    details = { note };
  }

  const checkedAt = new Date().toISOString();
  await db.run(
    `UPDATE source_schedules SET last_checked_at = ?, updated_at = CURRENT_TIMESTAMP WHERE source_code = ?`,
    [checkedAt, sourceCode]
  );

  return {
    sourceCode,
    status,
    hasUpdate,
    latestReleaseId,
    lastReleaseId: sched.last_release_id,
    checkedAt,
    note,
    details
  };
}

export async function runDailyExportSnapshot(
  db: Database,
  exportDir?: string
): Promise<{ filePath: string; totalRows: number; exportJobId: number }> {
  const targetDir = exportDir ? path.resolve(exportDir) : getExportOutputDir();
  fs.mkdirSync(targetDir, { recursive: true });
  const dateTag = new Date().toISOString().slice(0, 10);
  const outPath = path.join(targetDir, `tia_qualified_daily_${dateTag}.csv`);
  const ws = fs.createWriteStream(outPath, { encoding: 'utf8' });
  const res = await streamExportToWritable(db, ws, { type: 'qualified', format: 'csv' });
  await new Promise<void>((resolve, reject) => {
    ws.on('finish', resolve);
    ws.on('error', reject);
    ws.end();
  });

  await db.run(
    `UPDATE automation_settings SET last_daily_export_at = CURRENT_TIMESTAMP, last_daily_export_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1`,
    [outPath]
  );

  return { filePath: outPath, totalRows: res.totalRows, exportJobId: res.exportJobId };
}

export async function tickScheduler(
  db: Database,
  options: Partial<EndToEndPipelineOptions> & { exportDir?: string } = {}
) {
  const settings = await getAutomationSettings(db);
  if (!settings || settings.is_enabled !== 1) {
    return { skipped: true, reason: 'Global automation is disabled', runsTriggered: 0 };
  }

  const dueSchedules = await db.all<any[]>(
    `SELECT * FROM source_schedules
     WHERE is_enabled = 1
       AND (next_scheduled_run_at IS NULL OR next_scheduled_run_at <= datetime('now'))
     ORDER BY id ASC`
  );

  const triggeredRuns: any[] = [];
  const skippedSchedules: Array<{ sourceCode: string; reason: string }> = [];

  for (const sched of dueSchedules) {
    const activeRun = await db.get<any>(
      `SELECT id FROM pipeline_runs WHERE source_code = ? AND status IN ('pending', 'running')`,
      [sched.source_code]
    );
    if (activeRun) {
      skippedSchedules.push({ sourceCode: sched.source_code, reason: `Active run #${activeRun.id} exists` });
      continue;
    }

    const cfg = sched.config_json ? JSON.parse(sched.config_json) : {};
    let releaseCheck: any;
    try {
      releaseCheck = await checkSourceReleaseStatus(db, sched.source_code, {
        stacCatalogUrl: options.stacCatalogUrl,
        httpGet: options.httpGet
      });
    } catch (err: any) {
      await db.run(
        `UPDATE source_schedules SET last_status = 'error', last_error = ?, next_scheduled_run_at = datetime('now', '+' || cadence_hours || ' hours'), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [err?.message || 'Release check failed', sched.id]
      );
      skippedSchedules.push({ sourceCode: sched.source_code, reason: err?.message || 'Release check failed' });
      continue;
    }

    if (!releaseCheck.hasUpdate && !options.forceImport) {
      await db.run(
        `UPDATE source_schedules SET next_scheduled_run_at = datetime('now', '+' || cadence_hours || ' hours'), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [sched.id]
      );
      skippedSchedules.push({ sourceCode: sched.source_code, reason: 'No new release or file update detected' });
      continue;
    }

    const run = await runEndToEndPipeline(db, {
      scheduleId: sched.id,
      sourceCode: sched.source_code,
      filePath: options.filePath || cfg.filePath || undefined,
      rawContent: options.rawContent,
      countryFilter: sched.country_filter || undefined,
      industryFilter: sched.industry_filter || undefined,
      cursor: cfg.apiCursor ? String(cfg.apiCursor) : undefined,
      apiQuery: sched.source_code === 'companies_house' && !options.filePath && !cfg.filePath
        ? { mode: 'advanced', sicCodes: cfg.sicCodes, incorporatedFrom: cfg.incorporatedFrom }
        : undefined,
      limit: sched.batch_limit || 100,
      dryRun: sched.dry_run === 1 || settings.dry_run === 1,
      releaseId: releaseCheck.latestReleaseId || undefined,
      stacCatalogUrl: options.stacCatalogUrl,
      httpGet: options.httpGet,
      queryExecutor: options.queryExecutor,
      websiteSearchProvider: options.websiteSearchProvider,
      httpFetcher: options.httpFetcher,
      crawlerConfig: options.crawlerConfig,
      mxLookup: options.mxLookup
    });

    await db.run(
      `UPDATE source_schedules SET next_scheduled_run_at = datetime('now', '+' || cadence_hours || ' hours'), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [sched.id]
    );
    triggeredRuns.push(run);
  }

  let dailyExport: any = null;
  if (settings.daily_export_enabled === 1) {
    const lastDay = settings.last_daily_export_at ? String(settings.last_daily_export_at).slice(0, 10) : null;
    const today = new Date().toISOString().slice(0, 10);
    if (lastDay !== today) {
      dailyExport = await runDailyExportSnapshot(db, options.exportDir);
    }
  }

  return {
    skipped: false,
    runsTriggered: triggeredRuns.length,
    triggeredRuns,
    skippedSchedules,
    dailyExport
  };
}

export async function getAutomationOverview(db: Database, runsPage: number = 1) {
  const [settings, schedules, runs, analytics, duckdb] = await Promise.all([
    getAutomationSettings(db),
    listSourceSchedules(db),
    listPipelineRuns(db, { page: runsPage, pageSize: 15 }),
    getDashboardAnalytics(db),
    checkDuckDbAvailability()
  ]);

  const failedJobs = await db.all<any[]>(
    `SELECT id, job_type, status, failed_items, dead_letter_count, error_message, updated_at
     FROM processing_jobs
     WHERE status = 'failed' OR dead_letter_count > 0
     ORDER BY id DESC LIMIT 20`
  );

  return {
    settings,
    schedules,
    runs,
    analytics,
    duckdb,
    failedJobs
  };
}

export function startSchedulerLoop(intervalMs: number = 60_000): void {
  if (schedulerTimer || process.env.SKIP_AUTO_START === 'true') return;
  schedulerTimer = setInterval(async () => {
    if (tickInFlight) return;
    tickInFlight = true;
    try {
      const db = getDb();
      await tickScheduler(db);
    } catch (err) {
      console.error('[Automation Scheduler Error]', err instanceof Error ? err.message : err);
    } finally {
      tickInFlight = false;
    }
  }, intervalMs);
}

export function stopSchedulerLoop(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

