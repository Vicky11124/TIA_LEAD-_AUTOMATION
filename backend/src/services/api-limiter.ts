import fs from 'fs';
import path from 'path';
import { getDb } from '../db';
import { ApiUsageStats, ApiLimitCheckResult } from '../types';

let inMemoryReservedOps = 0;

function loadEnv() {
  const possiblePaths = [
    path.join(process.cwd(), '.env'),
    path.join(process.cwd(), '../.env'),
    path.join(__dirname, '../.env'),
    path.join(__dirname, '../../.env')
  ];
  for (const envPath of possiblePaths) {
    if (fs.existsSync(envPath)) {
      const lines = fs.readFileSync(envPath, 'utf8').split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          const key = trimmed.substring(0, eqIdx).trim();
          const value = trimmed.substring(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
          process.env[key] = value;
        }
      }
      break;
    }
  }
}

function getTodayStr(): string {
  return new Date().toISOString().split('T')[0]; // YYYY-MM-DD
}

function getMonthStr(): string {
  return new Date().toISOString().substring(0, 7); // YYYY-MM
}

export function getConfiguredLimits() {
  loadEnv();
  const dailyLimit = parseInt(process.env.GOOGLE_DAILY_LIMIT || '5000', 10);
  const monthlyLimit = parseInt(process.env.GOOGLE_MONTHLY_LIMIT || '35000', 10);
  const jobLimit = parseInt(process.env.GOOGLE_JOB_LIMIT || '1000', 10);
  const maxResultsPerJob = parseInt(process.env.MAX_RESULTS_PER_JOB || '1000', 10);
  const scraperEnabled = process.env.SCRAPER_ENABLED !== 'false';
  const apiKey = process.env.GOOGLE_MAPS_API_KEY || '';

  const textSearchCostPer1000 = parseFloat(process.env.GOOGLE_TEXT_SEARCH_COST_PER_1000 || '32.00');
  const detailsCostPer1000 = parseFloat(process.env.GOOGLE_PLACE_DETAILS_COST_PER_1000 || '17.00');

  const hasApiKey = apiKey.trim().length > 0 && apiKey.trim() !== 'your_google_maps_api_key_here';

  return {
    dailyLimit,
    monthlyLimit,
    jobLimit,
    maxResultsPerJob,
    scraperEnabled,
    hasApiKey,
    textSearchCostPer1000,
    detailsCostPer1000
  };
}

export async function getUsageStats(): Promise<ApiUsageStats> {
  const db = getDb();
  const today = getTodayStr();
  const month = getMonthStr();
  const limits = getConfiguredLimits();

  const todayRow = await db.get(
    `SELECT SUM(operations) as total FROM api_usage_logs WHERE date_str = ?`,
    [today]
  ).catch(() => ({ total: 0 }));

  const monthRow = await db.get(
    `SELECT SUM(operations) as total FROM api_usage_logs WHERE month_str = ?`,
    [month]
  ).catch(() => ({ total: 0 }));

  const endpointRows = await db.all(
    `SELECT endpoint, SUM(operations) as total FROM api_usage_logs WHERE month_str = ? GROUP BY endpoint`,
    [month]
  ).catch(() => []);

  const opsByEndpoint: Record<string, number> = {};
  endpointRows.forEach((r: any) => {
    opsByEndpoint[r.endpoint] = r.total || 0;
  });

  const todayOps = (todayRow?.total || 0) + inMemoryReservedOps;
  const monthOps = (monthRow?.total || 0) + inMemoryReservedOps;

  const remainingDaily = Math.max(0, limits.dailyLimit - todayOps);
  const remainingMonthly = Math.max(0, limits.monthlyLimit - monthOps);

  // Unauthoritative cost estimate calculation
  const textSearchOpsToday = opsByEndpoint['places:searchText'] || 0;
  const estTodayCostVal = ((textSearchOpsToday / 1000) * limits.textSearchCostPer1000).toFixed(2);
  const estMonthCostVal = ((monthOps / 1000) * limits.textSearchCostPer1000).toFixed(2);

  return {
    today_ops: todayOps,
    daily_limit: limits.dailyLimit,
    remaining_daily: remainingDaily,
    month_ops: monthOps,
    monthly_limit: limits.monthlyLimit,
    remaining_monthly: remainingMonthly,
    job_limit: limits.jobLimit,
    max_results_per_job: limits.maxResultsPerJob,
    scraper_enabled: limits.scraperEnabled,
    has_api_key: limits.hasApiKey,
    estimated_today_cost: `$${estTodayCostVal}`,
    estimated_month_cost: `$${estMonthCostVal}`,
    cost_note: 'Unauthoritative estimate based on admin rate settings. Refer to Google Cloud Console for actual billing.',
    ops_by_endpoint: opsByEndpoint
  };
}

export async function checkJobLimit(requestedResults: number): Promise<ApiLimitCheckResult> {
  const limits = getConfiguredLimits();
  const stats = await getUsageStats();

  const estOpsNeeded = Math.max(1, Math.ceil(requestedResults / 20));

  if (!limits.scraperEnabled) {
    return {
      allowed: false,
      reason: 'Scraper is disabled via global kill switch (SCRAPER_ENABLED=false).',
      estimated_ops: estOpsNeeded,
      requested_results: requestedResults,
      remaining_daily: stats.remaining_daily,
      remaining_monthly: stats.remaining_monthly,
      job_limit: limits.jobLimit,
      max_results_per_job: limits.maxResultsPerJob,
      scraper_enabled: false,
      has_api_key: limits.hasApiKey,
      estimated_job_cost: `$${((estOpsNeeded / 1000) * limits.textSearchCostPer1000).toFixed(4)}`
    };
  }

  if (!limits.hasApiKey) {
    return {
      allowed: false,
      reason: 'GOOGLE_MAPS_API_KEY is not configured in backend environment (.env).',
      estimated_ops: estOpsNeeded,
      requested_results: requestedResults,
      remaining_daily: stats.remaining_daily,
      remaining_monthly: stats.remaining_monthly,
      job_limit: limits.jobLimit,
      max_results_per_job: limits.maxResultsPerJob,
      scraper_enabled: true,
      has_api_key: false,
      estimated_job_cost: '$0.00'
    };
  }

  if (requestedResults > limits.maxResultsPerJob) {
    return {
      allowed: false,
      reason: `Requested results (${requestedResults}) exceeds maximum allowed results per job (${limits.maxResultsPerJob}).`,
      estimated_ops: estOpsNeeded,
      requested_results: requestedResults,
      remaining_daily: stats.remaining_daily,
      remaining_monthly: stats.remaining_monthly,
      job_limit: limits.jobLimit,
      max_results_per_job: limits.maxResultsPerJob,
      scraper_enabled: true,
      has_api_key: true,
      estimated_job_cost: `$${((estOpsNeeded / 1000) * limits.textSearchCostPer1000).toFixed(4)}`
    };
  }

  if (estOpsNeeded > limits.jobLimit) {
    return {
      allowed: false,
      reason: `Estimated job operations (${estOpsNeeded}) exceeds per-job safety limit (${limits.jobLimit}).`,
      estimated_ops: estOpsNeeded,
      requested_results: requestedResults,
      remaining_daily: stats.remaining_daily,
      remaining_monthly: stats.remaining_monthly,
      job_limit: limits.jobLimit,
      max_results_per_job: limits.maxResultsPerJob,
      scraper_enabled: true,
      has_api_key: true,
      estimated_job_cost: `$${((estOpsNeeded / 1000) * limits.textSearchCostPer1000).toFixed(4)}`
    };
  }

  if (estOpsNeeded > stats.remaining_daily) {
    return {
      allowed: false,
      reason: `Job requires ~${estOpsNeeded} operations, but only ${stats.remaining_daily} daily operations remain under safety limit.`,
      estimated_ops: estOpsNeeded,
      requested_results: requestedResults,
      remaining_daily: stats.remaining_daily,
      remaining_monthly: stats.remaining_monthly,
      job_limit: limits.jobLimit,
      max_results_per_job: limits.maxResultsPerJob,
      scraper_enabled: true,
      has_api_key: true,
      estimated_job_cost: `$${((estOpsNeeded / 1000) * limits.textSearchCostPer1000).toFixed(4)}`
    };
  }

  if (estOpsNeeded > stats.remaining_monthly) {
    return {
      allowed: false,
      reason: `Job requires ~${estOpsNeeded} operations, but only ${stats.remaining_monthly} monthly operations remain under safety limit.`,
      estimated_ops: estOpsNeeded,
      requested_results: requestedResults,
      remaining_daily: stats.remaining_daily,
      remaining_monthly: stats.remaining_monthly,
      job_limit: limits.jobLimit,
      max_results_per_job: limits.maxResultsPerJob,
      scraper_enabled: true,
      has_api_key: true,
      estimated_job_cost: `$${((estOpsNeeded / 1000) * limits.textSearchCostPer1000).toFixed(4)}`
    };
  }

  return {
    allowed: true,
    estimated_ops: estOpsNeeded,
    requested_results: requestedResults,
    remaining_daily: stats.remaining_daily,
    remaining_monthly: stats.remaining_monthly,
    job_limit: limits.jobLimit,
    max_results_per_job: limits.maxResultsPerJob,
    scraper_enabled: true,
    has_api_key: true,
    estimated_job_cost: `$${((estOpsNeeded / 1000) * limits.textSearchCostPer1000).toFixed(4)}`
  };
}

export async function reserveQuota(opsNeeded: number): Promise<boolean> {
  const stats = await getUsageStats();
  if (opsNeeded > stats.remaining_daily || opsNeeded > stats.remaining_monthly) {
    return false;
  }
  inMemoryReservedOps += opsNeeded;
  return true;
}

export async function recordApiUsage(endpoint: string, opsCount: number = 1): Promise<void> {
  const db = getDb();
  const today = getTodayStr();
  const month = getMonthStr();

  inMemoryReservedOps = Math.max(0, inMemoryReservedOps - opsCount);

  await db.run(
    `INSERT INTO api_usage_logs (date_str, month_str, endpoint, operations) VALUES (?, ?, ?, ?)`,
    [today, month, endpoint, opsCount]
  );
}

export function releaseReservedQuota(opsCount: number = 1): void {
  inMemoryReservedOps = Math.max(0, inMemoryReservedOps - opsCount);
}

