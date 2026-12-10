import { Database } from 'sqlite';

function pct(part: number, total: number): number {
  if (!total || total <= 0) return 0;
  return Number(((part / total) * 100).toFixed(2));
}

export async function getDashboardAnalytics(db: Database) {
  const counts = await db.get<any>(`
    SELECT
      COUNT(*) as total_discovered,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND merged_into_id IS NULL THEN 1 ELSE 0 END) as unique_companies,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND COALESCE(website, '') != '' THEN 1 ELSE 0 END) as websites_available,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND COALESCE(general_email, email, '') != '' THEN 1 ELSE 0 END) as emails_available,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND COALESCE(main_phone, phone, '') != '' THEN 1 ELSE 0 END) as phones_available,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND COALESCE(general_email, email, '') != '' AND COALESCE(main_phone, phone, '') != '' THEN 1 ELSE 0 END) as both_contacts_available,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND email_verification_status IN ('valid_syntax', 'domain_mx_present', 'externally_verified') THEN 1 ELSE 0 END) as email_valid_count,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND phone_validation_status IN ('valid_format', 'country_code_confirmed', 'externally_verified') THEN 1 ELSE 0 END) as phone_valid_count,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND contacts_valid_status = 'both_valid' THEN 1 ELSE 0 END) as syntactically_valid_contacts,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND qualification_accepted = 1 THEN 1 ELSE 0 END) as qualified_companies,
      SUM(CASE WHEN qualification_status = 'rejected' THEN 1 ELSE 0 END) as rejected_companies,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND qualification_status = 'needs_manual_review' THEN 1 ELSE 0 END) as pending_review,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 1 OR merged_into_id IS NOT NULL THEN 1 ELSE 0 END) as duplicate_records
    FROM businesses
  `);

  const unique = Number(counts?.unique_companies || 0);
  const qualified = Number(counts?.qualified_companies || 0);
  const emails = Number(counts?.emails_available || 0);
  const phones = Number(counts?.phones_available || 0);
  const bothContacts = Number(counts?.both_contacts_available || 0);

  // Measured throughput from completed job batches only
  const perfRow = await db.get<any>(`
    SELECT
      COALESCE(SUM(item_count), 0) as items_done,
      COALESCE(SUM(duration_ms), 0) as total_ms
    FROM job_batches
    WHERE status = 'completed' AND duration_ms > 0
  `);
  const itemsDone = Number(perfRow?.items_done || 0);
  const totalMs = Number(perfRow?.total_ms || 0);
  const avgProcessingMs = itemsDone > 0 ? Number((totalMs / itemsDone).toFixed(2)) : null;
  const throughputPerHour = avgProcessingMs && avgProcessingMs > 0
    ? Number(((3_600_000 / avgProcessingMs)).toFixed(1))
    : null;

  // ETA only when an active running job has measured progress
  const activeJob = await db.get<any>(`
    SELECT id, job_type, total_items, processed_items, avg_item_ms
    FROM processing_jobs
    WHERE status = 'running'
    ORDER BY id DESC
    LIMIT 1
  `);
  let activeJobEtaSeconds: number | null = null;
  if (activeJob && activeJob.processed_items > 0 && activeJob.avg_item_ms > 0) {
    const remainingItems = Math.max(0, activeJob.total_items - activeJob.processed_items);
    activeJobEtaSeconds = Math.round((remainingItems * activeJob.avg_item_ms) / 1000);
  }

  const jobCounts = await db.get<any>(`
    SELECT
      SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) as running,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
      SUM(CASE WHEN status = 'paused' THEN 1 ELSE 0 END) as paused,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled
    FROM processing_jobs
  `);

  const apolloRow = await db.get<any>(`
    SELECT
      COUNT(*) as total_requests,
      SUM(CASE WHEN dry_run = 0 THEN 1 ELSE 0 END) as live_requests,
      SUM(CASE WHEN dry_run = 0 AND success = 0 THEN 1 ELSE 0 END) as failed_requests,
      COALESCE(SUM(CASE WHEN dry_run = 0 THEN COALESCE(credits_consumed, 0) ELSE 0 END), 0) as known_credits,
      SUM(CASE WHEN dry_run = 0 AND credits_unknown = 1 THEN 1 ELSE 0 END) as unknown_credit_requests,
      COALESCE(SUM(CASE WHEN dry_run = 0 THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END), 0) as est_usd,
      SUM(CASE WHEN dry_run = 0 AND actual_cost_usd IS NOT NULL THEN actual_cost_usd ELSE NULL END) as actual_usd
    FROM apollo_usage_logs
  `);

  const aiRow = await db.get<any>(`
    SELECT
      COUNT(*) as total_requests,
      SUM(CASE WHEN dry_run = 0 THEN 1 ELSE 0 END) as live_requests,
      COALESCE(SUM(CASE WHEN dry_run = 0 THEN input_tokens ELSE 0 END), 0) as input_tokens,
      COALESCE(SUM(CASE WHEN dry_run = 0 THEN output_tokens ELSE 0 END), 0) as output_tokens,
      COALESCE(SUM(CASE WHEN dry_run = 0 THEN cost_usd ELSE 0 END), 0) as est_usd
    FROM ai_usage_logs
  `);

  const bySource = await db.all<any[]>(
    `SELECT COALESCE(source, 'unknown') as source, COUNT(*) as total,
       SUM(CASE WHEN qualification_accepted = 1 THEN 1 ELSE 0 END) as qualified
     FROM businesses WHERE COALESCE(is_duplicate, 0) = 0 GROUP BY COALESCE(source, 'unknown') ORDER BY total DESC LIMIT 20`
  );
  const byCountry = await db.all<any[]>(
    `SELECT COALESCE(country_code, country, 'unknown') as country, COUNT(*) as total,
       SUM(CASE WHEN qualification_accepted = 1 THEN 1 ELSE 0 END) as qualified
     FROM businesses WHERE COALESCE(is_duplicate, 0) = 0 GROUP BY COALESCE(country_code, country, 'unknown') ORDER BY total DESC LIMIT 20`
  );
  const byIndustry = await db.all<any[]>(
    `SELECT COALESCE(industry_normalized, category, 'other') as industry, COUNT(*) as total,
       SUM(CASE WHEN qualification_accepted = 1 THEN 1 ELSE 0 END) as qualified
     FROM businesses WHERE COALESCE(is_duplicate, 0) = 0 GROUP BY COALESCE(industry_normalized, category, 'other') ORDER BY total DESC LIMIT 20`
  );

  const apolloEstUsd = Number(apolloRow?.est_usd || 0);
  const aiEstUsd = Number(aiRow?.est_usd || 0);
  const totalEstimatedSpendUsd = Number((apolloEstUsd + aiEstUsd).toFixed(6));

  return {
    measuredAt: new Date().toISOString(),
    overview: {
      total_discovered: Number(counts?.total_discovered || 0),
      unique_companies: unique,
      websites_available: Number(counts?.websites_available || 0),
      emails_available: emails,
      phones_available: phones,
      both_contacts_available: bothContacts,
      email_valid_count: Number(counts?.email_valid_count || 0),
      phone_valid_count: Number(counts?.phone_valid_count || 0),
      syntactically_valid_contacts: Number(counts?.syntactically_valid_contacts || 0),
      qualified_companies: qualified,
      rejected_companies: Number(counts?.rejected_companies || 0),
      pending_review: Number(counts?.pending_review || 0),
      duplicate_records: Number(counts?.duplicate_records || 0)
    },
    coverage: {
      qualification_pct: pct(qualified, unique),
      email_coverage_pct: pct(emails, unique),
      phone_coverage_pct: pct(phones, unique),
      joint_coverage_pct: pct(bothContacts, unique)
    },
    performance: {
      measured_items_processed: itemsDone,
      avg_processing_time_ms: avgProcessingMs,
      throughput_per_hour: throughputPerHour,
      active_job_id: activeJob?.id || null,
      estimated_remaining_seconds: activeJobEtaSeconds,
      measurement_note: itemsDone === 0
        ? 'No completed batch timings recorded yet; throughput and ETA remain null until measured.'
        : 'Measured from completed job_batches durations.'
    },
    jobs: {
      running: Number(jobCounts?.running || 0),
      pending: Number(jobCounts?.pending || 0),
      paused: Number(jobCounts?.paused || 0),
      completed: Number(jobCounts?.completed || 0),
      failed: Number(jobCounts?.failed || 0),
      cancelled: Number(jobCounts?.cancelled || 0)
    },
    spend: {
      apollo: {
        total_requests: Number(apolloRow?.total_requests || 0),
        live_requests: Number(apolloRow?.live_requests || 0),
        failed_requests: Number(apolloRow?.failed_requests || 0),
        known_credits_consumed: Number(apolloRow?.known_credits || 0),
        unknown_credit_requests: Number(apolloRow?.unknown_credit_requests || 0),
        estimated_spend_usd: Number(apolloEstUsd.toFixed(4)),
        actual_spend_usd: apolloRow?.actual_usd !== null && apolloRow?.actual_usd !== undefined ? Number(Number(apolloRow.actual_usd).toFixed(4)) : null
      },
      ai: {
        total_requests: Number(aiRow?.total_requests || 0),
        live_requests: Number(aiRow?.live_requests || 0),
        input_tokens: Number(aiRow?.input_tokens || 0),
        output_tokens: Number(aiRow?.output_tokens || 0),
        estimated_cost_usd: Number(aiEstUsd.toFixed(6))
      },
      total_estimated_spend_usd: totalEstimatedSpendUsd,
      spend_note: 'AI and credit costs are estimated from configured rates unless actual provider billing is disclosed.'
    },
    breakdowns: {
      bySource,
      byCountry,
      byIndustry
    }
  };
}

