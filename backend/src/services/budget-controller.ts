import { Database, sqlUtcTodayPredicate } from '../db';

export type IntegrationProvider = 'apollo' | 'gemini' | 'groq' | 'claude';

export interface ProviderSettings {
  provider: IntegrationProvider;
  is_enabled: number;
  dry_run: number;
  is_paused: number;
  pause_reason: string | null;
  model_name: string | null;
  max_requests_per_job: number;
  max_credits_per_job: number;
  daily_credit_limit: number;
  daily_budget_usd: number;
  per_job_budget_usd: number;
  cost_per_credit_usd: number | null;
  updated_at: string;
}

export interface ProviderUsageToday {
  requestsToday: number;
  failuresToday: number;
  knownCreditsToday: number;
  unknownCreditRequestsToday: number;
  inputTokensToday: number;
  outputTokensToday: number;
  estimatedSpendTodayUsd: number;
  actualSpendTodayUsd: number | null;
  remainingDailyBudgetUsd: number;
  remainingDailyCredits: number | null;
}

export function hasProviderApiKey(provider: IntegrationProvider): boolean {
  const envMap: Record<IntegrationProvider, string[]> = {
    apollo: ['APOLLO_API_KEY'],
    gemini: ['GEMINI_API_KEY', 'GOOGLE_GEMINI_API_KEY'],
    groq: ['GROQ_API_KEY'],
    claude: ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY']
  };
  for (const name of envMap[provider]) {
    const val = (process.env[name] || '').trim();
    if (val.length > 0 && !val.startsWith('your_')) {
      return true;
    }
  }
  return false;
}

export async function getProviderSettings(
  db: Database,
  provider: IntegrationProvider
): Promise<ProviderSettings> {
  const row = await db.get<ProviderSettings>(
    `SELECT * FROM integration_settings WHERE provider = ?`,
    [provider]
  );
  if (!row) {
    throw new Error(`Integration provider "${provider}" is not configured`);
  }
  return row;
}

export async function getProviderUsageToday(
  db: Database,
  provider: IntegrationProvider
): Promise<ProviderUsageToday> {
  const settings = await getProviderSettings(db, provider);

  if (provider === 'apollo') {
    const row = await db.get<any>(
      `SELECT
         COUNT(*) as requests_today,
         SUM(CASE WHEN success = 0 AND dry_run = 0 THEN 1 ELSE 0 END) as failures_today,
         COALESCE(SUM(CASE WHEN dry_run = 0 THEN COALESCE(credits_consumed, 0) ELSE 0 END), 0) as known_credits_today,
         SUM(CASE WHEN dry_run = 0 AND credits_unknown = 1 THEN 1 ELSE 0 END) as unknown_credit_requests_today,
         COALESCE(SUM(CASE WHEN dry_run = 0 THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END), 0) as est_spend,
         SUM(CASE WHEN dry_run = 0 AND actual_cost_usd IS NOT NULL THEN actual_cost_usd ELSE NULL END) as actual_spend
       FROM apollo_usage_logs
       WHERE ${sqlUtcTodayPredicate(db.dialect, 'request_timestamp')} AND dry_run = 0`
    );

    const estSpend = Number(row?.est_spend || 0);
    const knownCredits = Number(row?.known_credits_today || 0);
    return {
      requestsToday: Number(row?.requests_today || 0),
      failuresToday: Number(row?.failures_today || 0),
      knownCreditsToday: knownCredits,
      unknownCreditRequestsToday: Number(row?.unknown_credit_requests_today || 0),
      inputTokensToday: 0,
      outputTokensToday: 0,
      estimatedSpendTodayUsd: Number(estSpend.toFixed(4)),
      actualSpendTodayUsd: row?.actual_spend !== null && row?.actual_spend !== undefined ? Number(Number(row.actual_spend).toFixed(4)) : null,
      remainingDailyBudgetUsd: Number(Math.max(0, settings.daily_budget_usd - estSpend).toFixed(4)),
      remainingDailyCredits: settings.daily_credit_limit > 0
        ? Math.max(0, settings.daily_credit_limit - knownCredits)
        : null
    };
  }

  const row = await db.get<any>(
    `SELECT
       COUNT(*) as requests_today,
       SUM(CASE WHEN status != 'success' AND dry_run = 0 THEN 1 ELSE 0 END) as failures_today,
       COALESCE(SUM(CASE WHEN dry_run = 0 THEN input_tokens ELSE 0 END), 0) as input_tokens,
       COALESCE(SUM(CASE WHEN dry_run = 0 THEN output_tokens ELSE 0 END), 0) as output_tokens,
       COALESCE(SUM(CASE WHEN dry_run = 0 THEN cost_usd ELSE 0 END), 0) as est_spend
     FROM ai_usage_logs
     WHERE provider = ? AND ${sqlUtcTodayPredicate(db.dialect, 'created_at')} AND dry_run = 0`,
    [provider]
  );

  const estSpend = Number(row?.est_spend || 0);
  return {
    requestsToday: Number(row?.requests_today || 0),
    failuresToday: Number(row?.failures_today || 0),
    knownCreditsToday: 0,
    unknownCreditRequestsToday: 0,
    inputTokensToday: Number(row?.input_tokens || 0),
    outputTokensToday: Number(row?.output_tokens || 0),
    estimatedSpendTodayUsd: Number(estSpend.toFixed(6)),
    actualSpendTodayUsd: null,
    remainingDailyBudgetUsd: Number(Math.max(0, settings.daily_budget_usd - estSpend).toFixed(6)),
    remainingDailyCredits: null
  };
}

export async function getAllIntegrationStatuses(db: Database) {
  const providers: IntegrationProvider[] = ['apollo', 'gemini', 'groq', 'claude'];
  const list = [];
  for (const p of providers) {
    const settings = await getProviderSettings(db, p);
    const usage = await getProviderUsageToday(db, p);
    list.push({
      ...settings,
      hasApiKey: hasProviderApiKey(p),
      usageToday: usage
    });
  }
  return list;
}

export async function updateProviderSettings(
  db: Database,
  provider: IntegrationProvider,
  patch: Partial<{
    is_enabled: boolean;
    dry_run: boolean;
    model_name: string;
    max_requests_per_job: number;
    max_credits_per_job: number;
    daily_credit_limit: number;
    daily_budget_usd: number;
    per_job_budget_usd: number;
    cost_per_credit_usd: number | null;
  }>
): Promise<ProviderSettings> {
  const current = await getProviderSettings(db, provider);
  await db.run(
    `UPDATE integration_settings SET
      is_enabled = ?,
      dry_run = ?,
      model_name = ?,
      max_requests_per_job = ?,
      max_credits_per_job = ?,
      daily_credit_limit = ?,
      daily_budget_usd = ?,
      per_job_budget_usd = ?,
      cost_per_credit_usd = ?,
      updated_at = CURRENT_TIMESTAMP
     WHERE provider = ?`,
    [
      patch.is_enabled !== undefined ? (patch.is_enabled ? 1 : 0) : current.is_enabled,
      patch.dry_run !== undefined ? (patch.dry_run ? 1 : 0) : current.dry_run,
      patch.model_name !== undefined ? patch.model_name : current.model_name,
      patch.max_requests_per_job !== undefined ? Math.max(1, Math.floor(patch.max_requests_per_job)) : current.max_requests_per_job,
      patch.max_credits_per_job !== undefined ? Math.max(0, Math.floor(patch.max_credits_per_job)) : current.max_credits_per_job,
      patch.daily_credit_limit !== undefined ? Math.max(0, Math.floor(patch.daily_credit_limit)) : current.daily_credit_limit,
      patch.daily_budget_usd !== undefined ? Math.max(0, Number(patch.daily_budget_usd)) : current.daily_budget_usd,
      patch.per_job_budget_usd !== undefined ? Math.max(0, Number(patch.per_job_budget_usd)) : current.per_job_budget_usd,
      patch.cost_per_credit_usd !== undefined ? patch.cost_per_credit_usd : current.cost_per_credit_usd,
      provider
    ]
  );
  return getProviderSettings(db, provider);
}

export async function pauseProvider(
  db: Database,
  provider: IntegrationProvider,
  reason: string = 'Paused by operator'
): Promise<ProviderSettings> {
  await db.run(
    `UPDATE integration_settings SET is_paused = 1, pause_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE provider = ?`,
    [reason, provider]
  );
  return getProviderSettings(db, provider);
}

export async function resumeProvider(
  db: Database,
  provider: IntegrationProvider
): Promise<ProviderSettings> {
  await db.run(
    `UPDATE integration_settings SET is_paused = 0, pause_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE provider = ?`,
    [provider]
  );
  return getProviderSettings(db, provider);
}

export interface BudgetCheckResult {
  allowed: boolean;
  dryRun: boolean;
  autoPaused: boolean;
  reason?: string;
  settings: ProviderSettings;
  usageToday: ProviderUsageToday;
}

export async function checkAndAuthorizeRequest(
  db: Database,
  params: {
    provider: IntegrationProvider;
    processingJobId?: number;
    requestedCredits?: number;
    estimatedCostUsd?: number;
    forceDryRun?: boolean;
  }
): Promise<BudgetCheckResult> {
  const settings = await getProviderSettings(db, params.provider);
  const usageToday = await getProviderUsageToday(db, params.provider);
  const dryRun = params.forceDryRun !== undefined ? params.forceDryRun : settings.dry_run === 1;

  if (dryRun) {
    return { allowed: true, dryRun: true, autoPaused: false, settings, usageToday };
  }

  if (settings.is_enabled !== 1) {
    return {
      allowed: false,
      dryRun: false,
      autoPaused: false,
      reason: `Provider "${params.provider}" is disabled by default. Operator must explicitly enable it.`,
      settings,
      usageToday
    };
  }

  if (settings.is_paused === 1) {
    return {
      allowed: false,
      dryRun: false,
      autoPaused: false,
      reason: settings.pause_reason || `Provider "${params.provider}" is currently paused.`,
      settings,
      usageToday
    };
  }

  const estCost = Math.max(0, params.estimatedCostUsd || 0);
  const reqCredits = Math.max(0, params.requestedCredits || 0);

  const triggerAutoPause = async (reason: string): Promise<BudgetCheckResult> => {
    const pausedSettings = await pauseProvider(db, params.provider, reason);
    if (params.processingJobId) {
      await db.run(
        `UPDATE processing_jobs SET status = 'paused', paused_at = CURRENT_TIMESTAMP, error_message = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status IN ('running', 'pending')`,
        [reason, params.processingJobId]
      );
    }
    return {
      allowed: false,
      dryRun: false,
      autoPaused: true,
      reason,
      settings: pausedSettings,
      usageToday
    };
  };

  if (settings.daily_budget_usd > 0 && usageToday.estimatedSpendTodayUsd + estCost > settings.daily_budget_usd) {
    return triggerAutoPause(
      `Daily USD budget reached for ${params.provider} ($${usageToday.estimatedSpendTodayUsd.toFixed(4)} / $${settings.daily_budget_usd.toFixed(2)})`
    );
  }

  if (
    params.provider === 'apollo' &&
    settings.daily_credit_limit > 0 &&
    usageToday.knownCreditsToday + reqCredits > settings.daily_credit_limit
  ) {
    return triggerAutoPause(
      `Daily Apollo credit limit reached (${usageToday.knownCreditsToday} / ${settings.daily_credit_limit})`
    );
  }

  if (params.processingJobId) {
    let jobRequests = 0;
    let jobCredits = 0;
    let jobSpend = 0;

    if (params.provider === 'apollo') {
      const jr = await db.get<any>(
        `SELECT COUNT(*) as reqs, COALESCE(SUM(COALESCE(credits_consumed, 0)), 0) as creds, COALESCE(SUM(COALESCE(estimated_cost_usd, 0)), 0) as spend
         FROM apollo_usage_logs WHERE processing_job_id = ? AND dry_run = 0`,
        [params.processingJobId]
      );
      jobRequests = Number(jr?.reqs || 0);
      jobCredits = Number(jr?.creds || 0);
      jobSpend = Number(jr?.spend || 0);
    } else {
      const jr = await db.get<any>(
        `SELECT COUNT(*) as reqs, COALESCE(SUM(cost_usd), 0) as spend
         FROM ai_usage_logs WHERE processing_job_id = ? AND provider = ? AND dry_run = 0`,
        [params.processingJobId, params.provider]
      );
      jobRequests = Number(jr?.reqs || 0);
      jobSpend = Number(jr?.spend || 0);
    }

    if (jobRequests + 1 > settings.max_requests_per_job) {
      return triggerAutoPause(
        `Per-job request limit reached for ${params.provider} (${jobRequests} / ${settings.max_requests_per_job})`
      );
    }
    if (params.provider === 'apollo' && settings.max_credits_per_job > 0 && jobCredits + reqCredits > settings.max_credits_per_job) {
      return triggerAutoPause(
        `Per-job Apollo credit limit reached (${jobCredits} / ${settings.max_credits_per_job})`
      );
    }
    if (settings.per_job_budget_usd > 0 && jobSpend + estCost > settings.per_job_budget_usd) {
      return triggerAutoPause(
        `Per-job USD budget reached for ${params.provider} ($${jobSpend.toFixed(4)} / $${settings.per_job_budget_usd.toFixed(2)})`
      );
    }
  }

  return { allowed: true, dryRun: false, autoPaused: false, settings, usageToday };
}

export async function recordApolloUsageLog(
  db: Database,
  entry: {
    processingJobId?: number;
    companyId?: number;
    endpoint: string;
    dryRun: boolean;
    success: boolean;
    httpStatus?: number;
    creditsConsumed?: number | null;
    estimatedCostUsd?: number | null;
    actualCostUsd?: number | null;
    remainingDailyBudgetUsd?: number | null;
    errorMessage?: string;
    responseMetadata?: Record<string, unknown>;
  }
): Promise<void> {
  const creditsUnknown = entry.creditsConsumed === null || entry.creditsConsumed === undefined ? 1 : 0;
  await db.run(
    `INSERT INTO apollo_usage_logs (
      processing_job_id, company_id, endpoint, dry_run, success, http_status,
      credits_consumed, credits_unknown, estimated_cost_usd, actual_cost_usd,
      remaining_daily_budget_usd, error_message, response_metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.processingJobId || null,
      entry.companyId || null,
      entry.endpoint,
      entry.dryRun ? 1 : 0,
      entry.success ? 1 : 0,
      entry.httpStatus || null,
      entry.creditsConsumed ?? null,
      creditsUnknown,
      entry.estimatedCostUsd ?? null,
      entry.actualCostUsd ?? null,
      entry.remainingDailyBudgetUsd ?? null,
      entry.errorMessage || null,
      entry.responseMetadata ? JSON.stringify(entry.responseMetadata) : null
    ]
  );
}

