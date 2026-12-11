import axios from 'axios';
import { Database } from '../db';
import { classifyEmail, isEmailDomainConsistent } from '../extraction/contact-extractor';
import {
  normalizeCountry,
  normalizeEmail,
  normalizePhone,
  normalizeWebsiteAndDomain
} from '../normalization/normalizer';
import {
  checkAndAuthorizeRequest,
  getProviderSettings,
  recordApolloUsageLog
} from '../services/budget-controller';

export interface ApolloHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  params?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

export interface ApolloHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  data: any;
}

export type ApolloHttpClient = (req: ApolloHttpRequest) => Promise<ApolloHttpResponse>;

export const APOLLO_SUPPORTED_ENDPOINTS = [
  'organizations/enrich',
  'mixed_companies/search',
  'mixed_people/search',
  'people/match'
] as const;

export type ApolloEndpoint = (typeof APOLLO_SUPPORTED_ENDPOINTS)[number];

export interface ApolloEnrichOptions {
  companyIds?: number[];
  limit?: number;
  includeDecisionMakers?: boolean;
  forceReenrich?: boolean;
  dryRun?: boolean;
  maxRetries?: number;
  retryDelayMs?: number;
  httpClient?: ApolloHttpClient;
}

const defaultApolloHttpClient: ApolloHttpClient = async (req) => {
  const resp = await axios.request({
    method: req.method,
    url: req.url,
    headers: req.headers,
    params: req.params,
    data: req.data,
    timeout: 12000,
    validateStatus: () => true
  });
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(resp.headers || {})) {
    headers[k.toLowerCase()] = v as any;
  }
  return { status: resp.status, headers, data: resp.data };
};

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function extractDisclosedCredits(resp: ApolloHttpResponse): number | null {
  const bodyCredits = resp.data?.credits_consumed ?? resp.data?.credits_used;
  if (typeof bodyCredits === 'number' && Number.isFinite(bodyCredits)) {
    return bodyCredits;
  }
  const hdr = resp.headers['x-credits-consumed'] || resp.headers['x-api-credits-used'];
  const raw = Array.isArray(hdr) ? hdr[0] : hdr;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (!Number.isNaN(parsed) && Number.isFinite(parsed)) return parsed;
  }
  return null;
}

async function ensureApolloSourceId(db: Database): Promise<number> {
  await db.run(
    `INSERT INTO data_sources (code, name, source_type, license_notice, is_enabled)
     VALUES ('apollo', 'Apollo.io API', 'enrichment_api', 'Commercial API usage subject to Apollo.io Terms of Service and plan restrictions.', 1)
     ON CONFLICT (code) DO NOTHING`
  );
  const row = await db.get<{ id: number }>(`SELECT id FROM data_sources WHERE code = 'apollo'`);
  return row!.id;
}

async function callApolloEndpoint(
  db: Database,
  params: {
    endpoint: ApolloEndpoint;
    method: 'GET' | 'POST';
    query?: Record<string, unknown>;
    body?: Record<string, unknown>;
    companyId?: number;
    processingJobId?: number;
    forceDryRun?: boolean;
    maxRetries?: number;
    retryDelayMs?: number;
    httpClient?: ApolloHttpClient;
  }
): Promise<{
  ok: boolean;
  dryRun: boolean;
  autoPaused: boolean;
  status?: number;
  data?: any;
  creditsConsumed: number | null;
  error?: string;
}> {
  const settings = await getProviderSettings(db, 'apollo');
  const estCost = settings.cost_per_credit_usd !== null && settings.cost_per_credit_usd !== undefined
    ? Number(settings.cost_per_credit_usd)
    : 0;

  const authCheck = await checkAndAuthorizeRequest(db, {
    provider: 'apollo',
    processingJobId: params.processingJobId,
    requestedCredits: 1,
    estimatedCostUsd: estCost,
    forceDryRun: params.forceDryRun
  });

  if (authCheck.dryRun) {
    await recordApolloUsageLog(db, {
      processingJobId: params.processingJobId,
      companyId: params.companyId,
      endpoint: params.endpoint,
      dryRun: true,
      success: true,
      creditsConsumed: null,
      estimatedCostUsd: 0,
      remainingDailyBudgetUsd: authCheck.usageToday.remainingDailyBudgetUsd,
      responseMetadata: { simulated: true, query: params.query, body: params.body }
    });
    return { ok: true, dryRun: true, autoPaused: false, creditsConsumed: null, data: { dry_run: true } };
  }

  if (!authCheck.allowed) {
    await recordApolloUsageLog(db, {
      processingJobId: params.processingJobId,
      companyId: params.companyId,
      endpoint: params.endpoint,
      dryRun: false,
      success: false,
      creditsConsumed: 0,
      estimatedCostUsd: 0,
      remainingDailyBudgetUsd: authCheck.usageToday.remainingDailyBudgetUsd,
      errorMessage: authCheck.reason
    });
    return {
      ok: false,
      dryRun: false,
      autoPaused: authCheck.autoPaused,
      creditsConsumed: 0,
      error: authCheck.reason
    };
  }

  const apiKey = (process.env.APOLLO_API_KEY || '').trim();
  const client = params.httpClient || defaultApolloHttpClient;
  if (!apiKey && !params.httpClient) {
    const errMsg = 'APOLLO_API_KEY is not configured in backend environment (.env).';
    await recordApolloUsageLog(db, {
      processingJobId: params.processingJobId,
      companyId: params.companyId,
      endpoint: params.endpoint,
      dryRun: false,
      success: false,
      creditsConsumed: 0,
      estimatedCostUsd: 0,
      remainingDailyBudgetUsd: authCheck.usageToday.remainingDailyBudgetUsd,
      errorMessage: errMsg
    });
    return { ok: false, dryRun: false, autoPaused: false, creditsConsumed: 0, error: errMsg };
  }

  const maxRetries = Math.max(0, params.maxRetries ?? 2);
  const baseDelay = Math.max(1, params.retryDelayMs ?? 200);
  const url = `https://api.apollo.io/api/v1/${params.endpoint}`;

  let attempt = 0;
  while (true) {
    let resp: ApolloHttpResponse;
    try {
      resp = await client({
        method: params.method,
        url,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache',
          'X-Api-Key': apiKey || 'mock-key'
        },
        params: params.query,
        data: params.body
      });
    } catch (err: any) {
      if (attempt < maxRetries) {
        attempt++;
        await sleep(baseDelay * Math.pow(2, attempt - 1));
        continue;
      }
      const errMsg = err?.message || 'Apollo network request failed';
      await recordApolloUsageLog(db, {
        processingJobId: params.processingJobId,
        companyId: params.companyId,
        endpoint: params.endpoint,
        dryRun: false,
        success: false,
        creditsConsumed: null,
        estimatedCostUsd: null,
        remainingDailyBudgetUsd: authCheck.usageToday.remainingDailyBudgetUsd,
        errorMessage: errMsg
      });
      return { ok: false, dryRun: false, autoPaused: false, creditsConsumed: null, error: errMsg };
    }

    const disclosedCredits = extractDisclosedCredits(resp);

    if ((resp.status === 429 || resp.status >= 500) && attempt < maxRetries) {
      const retryHdr = resp.headers['retry-after'];
      const retrySec = Number(Array.isArray(retryHdr) ? retryHdr[0] : retryHdr);
      const waitMs = !Number.isNaN(retrySec) && retrySec >= 0
        ? Math.min(5000, Math.max(baseDelay, retrySec * 1000))
        : baseDelay * Math.pow(2, attempt);
      attempt++;
      await sleep(waitMs);
      continue;
    }

    if (resp.status === 401 || resp.status === 403) {
      const errMsg = `Apollo authentication/permission error (${resp.status}): ${resp.data?.error || resp.data?.message || 'Invalid API key or plan restriction'}`;
      await recordApolloUsageLog(db, {
        processingJobId: params.processingJobId,
        companyId: params.companyId,
        endpoint: params.endpoint,
        dryRun: false,
        success: false,
        httpStatus: resp.status,
        creditsConsumed: 0,
        estimatedCostUsd: 0,
        remainingDailyBudgetUsd: authCheck.usageToday.remainingDailyBudgetUsd,
        errorMessage: errMsg
      });
      return { ok: false, dryRun: false, autoPaused: false, status: resp.status, creditsConsumed: 0, error: errMsg };
    }

    if (resp.status >= 400) {
      const errMsg = `Apollo API error (${resp.status}): ${resp.data?.error || resp.data?.message || 'Request failed'}`;
      await recordApolloUsageLog(db, {
        processingJobId: params.processingJobId,
        companyId: params.companyId,
        endpoint: params.endpoint,
        dryRun: false,
        success: false,
        httpStatus: resp.status,
        creditsConsumed: disclosedCredits,
        estimatedCostUsd: disclosedCredits !== null && settings.cost_per_credit_usd ? disclosedCredits * settings.cost_per_credit_usd : null,
        remainingDailyBudgetUsd: authCheck.usageToday.remainingDailyBudgetUsd,
        errorMessage: errMsg
      });
      return { ok: false, dryRun: false, autoPaused: false, status: resp.status, creditsConsumed: disclosedCredits, error: errMsg };
    }

    const estCostUsd = disclosedCredits !== null && settings.cost_per_credit_usd !== null
      ? Number((disclosedCredits * settings.cost_per_credit_usd).toFixed(6))
      : null;

    await recordApolloUsageLog(db, {
      processingJobId: params.processingJobId,
      companyId: params.companyId,
      endpoint: params.endpoint,
      dryRun: false,
      success: true,
      httpStatus: resp.status,
      creditsConsumed: disclosedCredits,
      estimatedCostUsd: estCostUsd,
      remainingDailyBudgetUsd: estCostUsd !== null
        ? Number(Math.max(0, authCheck.usageToday.remainingDailyBudgetUsd - estCostUsd).toFixed(4))
        : authCheck.usageToday.remainingDailyBudgetUsd,
      responseMetadata: {
        organizationId: resp.data?.organization?.id,
        peopleCount: Array.isArray(resp.data?.people) ? resp.data.people.length : undefined
      }
    });

    return {
      ok: true,
      dryRun: false,
      autoPaused: false,
      status: resp.status,
      data: resp.data,
      creditsConsumed: disclosedCredits
    };
  }
}

/**
 * Normalize & persist Apollo organization data without overwriting stronger existing contacts
 * and without ever mixing individual decision-maker contacts into company general fields.
 */
async function applyApolloOrganizationData(
  db: Database,
  apolloSourceId: number,
  company: any,
  org: any
): Promise<{ phoneFound: boolean; emailFound: boolean }> {
  const orgId = org.id ? String(org.id) : null;
  const webNorm = normalizeWebsiteAndDomain(org.website_url || org.primary_domain);
  const countryNorm = normalizeCountry(org.country || company.country_code || company.country);
  const effectiveCountryCode = countryNorm.countryCode || company.country_code;
  const endpointUrl = 'https://api.apollo.io/api/v1/organizations/enrich';

  // Provenance record
  if (orgId || company.domain || org.primary_domain) {
    const extId = orgId || `domain:${org.primary_domain || company.domain}`;
    await db.run(
      `INSERT INTO source_records (
        source_id, external_id, company_id, raw_name, raw_domain, raw_country, raw_industry, raw_payload_json, provenance_url
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, external_id) DO UPDATE SET
        raw_payload_json = excluded.raw_payload_json,
        updated_at = CURRENT_TIMESTAMP`,
      [
        apolloSourceId,
        extId,
        company.id,
        org.name || company.name,
        webNorm.domain || org.primary_domain || null,
        org.country || null,
        org.industry || null,
        JSON.stringify(org),
        endpointUrl
      ]
    );
  }

  let phoneFound = false;
  let emailFound = false;

  // Company-level main phone ONLY (from organization.primary_phone or organization.phone)
  const rawOrgPhone = org.primary_phone?.number || org.phone || org.sanitized_phone || '';
  if (rawOrgPhone) {
    const phoneNorm = normalizePhone(String(rawOrgPhone), effectiveCountryCode || undefined);
    if (phoneNorm.valid && phoneNorm.e164) {
      phoneFound = true;
      const existingMain = (company.main_phone || company.phone || '').trim();
      const reviewStatus = !existingMain || existingMain === phoneNorm.e164 ? 'accepted' : 'needs_review';
      await db.run(
        `INSERT INTO contact_points (
          company_id, point_type, value, normalized_value, source_url, extraction_method,
          validation_status, confidence, review_status, evidence_snippet
        ) VALUES (?, 'main_phone', ?, ?, ?, 'apollo_org_enrich', ?, 0.88, ?, 'Apollo organization primary_phone')
        ON CONFLICT(company_id, point_type, LOWER(value)) DO NOTHING`,
        [
          company.id,
          phoneNorm.e164,
          phoneNorm.e164,
          endpointUrl,
          phoneNorm.countryCode && effectiveCountryCode && phoneNorm.countryCode === effectiveCountryCode
            ? 'country_code_confirmed'
            : 'valid_format',
          reviewStatus
        ]
      );
      if (!existingMain) {
        await db.run(
          `UPDATE businesses SET main_phone = ?, phone = ?, contact_source_url = COALESCE(NULLIF(contact_source_url, ''), ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [phoneNorm.e164, phoneNorm.e164, endpointUrl, company.id]
        );
      }
    }
  }

  // Only accept an organization-level general email (never a personal/individual address)
  const rawOrgEmail = org.primary_email || org.general_email || '';
  if (rawOrgEmail) {
    const emailNorm = normalizeEmail(String(rawOrgEmail));
    if (emailNorm.valid && emailNorm.email && emailNorm.domain) {
      const { emailClass, excludedAutomated } = classifyEmail(emailNorm.email);
      if (!excludedAutomated && (emailClass === 'general_business' || emailClass === 'department')) {
        emailFound = true;
        const domainConsistent = isEmailDomainConsistent(emailNorm.domain, webNorm.domain || company.domain);
        const existingEmail = (company.general_email || company.email || '').trim();
        const reviewStatus = domainConsistent && (!existingEmail || existingEmail === emailNorm.email) ? 'accepted' : 'needs_review';
        await db.run(
          `INSERT INTO contact_points (
            company_id, point_type, value, normalized_value, source_url, extraction_method,
            validation_status, confidence, email_class, domain_consistent, review_status, evidence_snippet
          ) VALUES (?, 'general_email', ?, ?, ?, 'apollo_org_enrich', 'valid_syntax', 0.88, ?, ?, ?, 'Apollo organization general email')
          ON CONFLICT(company_id, point_type, LOWER(value)) DO NOTHING`,
          [company.id, emailNorm.email, emailNorm.email, endpointUrl, emailClass, domainConsistent ? 1 : 0, reviewStatus]
        );
        if (!existingEmail && reviewStatus === 'accepted') {
          await db.run(
            `UPDATE businesses SET general_email = ?, email = ?, contact_source_url = COALESCE(NULLIF(contact_source_url, ''), ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [emailNorm.email, emailNorm.email, endpointUrl, company.id]
          );
        }
      }
    }
  }

  // Update missing metadata safely without overwriting verified values
  await db.run(
    `UPDATE businesses SET
      apollo_org_id = COALESCE(apollo_org_id, ?),
      linkedin_url = COALESCE(NULLIF(linkedin_url, ''), ?),
      industry_raw = COALESCE(NULLIF(industry_raw, ''), ?),
      website = COALESCE(NULLIF(website, ''), ?),
      domain = COALESCE(NULLIF(domain, ''), ?),
      apollo_enrichment_status = ?,
      apollo_enriched_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [
      orgId,
      org.linkedin_url || null,
      org.industry || null,
      webNorm.valid && !webNorm.isAggregatorDomain ? webNorm.website : null,
      webNorm.valid && !webNorm.isAggregatorDomain ? webNorm.domain : null,
      phoneFound || emailFound ? 'enriched' : 'partial',
      company.id
    ]
  );

  return { phoneFound, emailFound };
}

/**
 * Store individual decision-maker contacts strictly in `contacts` table — NEVER in `businesses.general_email` or `main_phone`.
 */
async function saveApolloDecisionMakers(
  db: Database,
  company: any,
  people: any[],
  endpointUrl: string
): Promise<number> {
  let saved = 0;
  for (const person of people) {
    const extId = person.id ? String(person.id) : null;
    const emailNorm = person.email ? normalizeEmail(String(person.email)) : null;
    const workEmail = emailNorm && emailNorm.valid && emailNorm.email ? emailNorm.email : null;

    let directPhone: string | null = null;
    let mobilePhone: string | null = null;
    const phoneNums = Array.isArray(person.phone_numbers) ? person.phone_numbers : [];
    for (const pn of phoneNums) {
      const rawNum = pn?.sanitized_number || pn?.raw_number || '';
      const normPh = normalizePhone(rawNum, company.country_code || undefined);
      if (!normPh.valid || !normPh.e164) continue;
      if (pn?.type === 'mobile' && !mobilePhone) mobilePhone = normPh.e164;
      else if (!directPhone) directPhone = normPh.e164;
    }

    if (extId) {
      const existing = await db.get<{ id: number }>(
        `SELECT id FROM contacts WHERE company_id = ? AND external_contact_id = ?`,
        [company.id, extId]
      );
      if (existing) continue;
    }

    await db.run(
      `INSERT INTO contacts (
        company_id, full_name, first_name, last_name, title, seniority,
        work_email, email_status, direct_phone, mobile_phone, phone_status,
        linkedin_url, source, external_contact_id, contact_type, provenance_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'apollo', ?, 'decision_maker', ?)`,
      [
        company.id,
        person.name || [person.first_name, person.last_name].filter(Boolean).join(' ') || null,
        person.first_name || null,
        person.last_name || null,
        person.title || null,
        person.seniority || null,
        workEmail,
        workEmail ? 'valid_syntax' : 'missing',
        directPhone,
        mobilePhone,
        directPhone || mobilePhone ? 'valid_format' : 'missing',
        person.linkedin_url || null,
        extId,
        JSON.stringify({ endpoint: endpointUrl, retrievedAt: new Date().toISOString() })
      ]
    );
    saved++;
  }
  return saved;
}

export async function enrichCompaniesWithApollo(
  db: Database,
  options: ApolloEnrichOptions = {}
) {
  const limit = Math.min(100, Math.max(1, options.limit || 10));
  const companies = options.companyIds && options.companyIds.length > 0
    ? await db.all<any[]>(
        `SELECT * FROM businesses WHERE COALESCE(is_duplicate, 0) = 0 AND id IN (${options.companyIds.map(() => '?').join(',')})`,
        options.companyIds
      )
    : await db.all<any[]>(
        `SELECT * FROM businesses
         WHERE COALESCE(is_duplicate, 0) = 0
           AND (? = 1 OR COALESCE(apollo_enrichment_status, 'not_enriched') != 'enriched')
         ORDER BY id ASC LIMIT ?`,
        [options.forceReenrich ? 1 : 0, limit]
      );

  if (companies.length === 0) {
    return {
      processingJobId: null,
      status: 'completed',
      processed: 0,
      enriched: 0,
      skippedAlreadyEnriched: 0,
      decisionMakersSaved: 0,
      dryRun: Boolean(options.dryRun),
      results: []
    };
  }

  const processingJobId = await db.insertReturningId(
    `INSERT INTO processing_jobs (job_type, status, total_items, started_at, config_json)
     VALUES ('apollo_enrichment', 'running', ?, CURRENT_TIMESTAMP, ?)`,
    [companies.length, JSON.stringify({ includeDecisionMakers: Boolean(options.includeDecisionMakers), dryRun: options.dryRun })]
  );
  const apolloSourceId = await ensureApolloSourceId(db);

  let processed = 0;
  let enriched = 0;
  let skippedAlreadyEnriched = 0;
  let decisionMakersSaved = 0;
  let autoPaused = false;
  const results: any[] = [];

  for (const company of companies) {
    if (!options.forceReenrich && company.apollo_enrichment_status === 'enriched') {
      skippedAlreadyEnriched++;
      results.push({ companyId: company.id, status: 'skipped_already_enriched' });
      continue;
    }

    let org: any = null;
    let respCredits: number | null = null;
    let endpointUsed: ApolloEndpoint = company.domain ? 'organizations/enrich' : 'mixed_companies/search';

    const callRes = company.domain
      ? await callApolloEndpoint(db, {
          endpoint: 'organizations/enrich',
          method: 'GET',
          query: { domain: company.domain },
          companyId: company.id,
          processingJobId,
          forceDryRun: options.dryRun,
          maxRetries: options.maxRetries,
          retryDelayMs: options.retryDelayMs,
          httpClient: options.httpClient
        })
      : await callApolloEndpoint(db, {
          endpoint: 'mixed_companies/search',
          method: 'POST',
          body: { q_organization_name: company.name, page: 1, per_page: 1 },
          companyId: company.id,
          processingJobId,
          forceDryRun: options.dryRun,
          maxRetries: options.maxRetries,
          retryDelayMs: options.retryDelayMs,
          httpClient: options.httpClient
        });

    processed++;

    if (callRes.dryRun) {
      await db.run(
        `INSERT INTO enrichment_jobs (processing_job_id, provider, company_id, status, credits_used, credits_unknown, dry_run, response_summary_json)
         VALUES (?, 'apollo', ?, 'dry_run', 0, 1, 1, ?)`,
        [processingJobId, company.id, JSON.stringify({ endpoint: endpointUsed, simulated: true })]
      );
      results.push({ companyId: company.id, status: 'dry_run', endpoint: endpointUsed });
      continue;
    }

    if (!callRes.ok) {
      await db.run(
        `INSERT INTO enrichment_jobs (processing_job_id, provider, company_id, status, credits_used, credits_unknown, error_message)
         VALUES (?, 'apollo', ?, 'failed', ?, ?, ?)`,
        [processingJobId, company.id, callRes.creditsConsumed ?? 0, callRes.creditsConsumed === null ? 1 : 0, callRes.error]
      );
      results.push({ companyId: company.id, status: 'failed', error: callRes.error, autoPaused: callRes.autoPaused });
      if (callRes.autoPaused) {
        autoPaused = true;
        break;
      }
      continue;
    }

    respCredits = callRes.creditsConsumed;
    if (endpointUsed === 'organizations/enrich') {
      org = callRes.data?.organization || null;
    } else {
      org = Array.isArray(callRes.data?.organizations) ? callRes.data.organizations[0] : null;
    }

    if (!org) {
      await db.run(
        `UPDATE businesses SET apollo_enrichment_status = 'partial', apollo_enriched_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [company.id]
      );
      await db.run(
        `INSERT INTO enrichment_jobs (processing_job_id, provider, company_id, status, credits_used, credits_unknown, response_summary_json)
         VALUES (?, 'apollo', ?, 'not_found', ?, ?, ?)`,
        [processingJobId, company.id, respCredits ?? 0, respCredits === null ? 1 : 0, JSON.stringify({ found: false })]
      );
      results.push({ companyId: company.id, status: 'not_found' });
      continue;
    }

    const applied = await applyApolloOrganizationData(db, apolloSourceId, company, org);
    enriched++;

    if (options.includeDecisionMakers && (org.primary_domain || company.domain)) {
      const pplRes = await callApolloEndpoint(db, {
        endpoint: 'mixed_people/search',
        method: 'POST',
        body: {
          q_organization_domains: org.primary_domain || company.domain,
          page: 1,
          per_page: 5
        },
        companyId: company.id,
        processingJobId,
        forceDryRun: options.dryRun,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs,
        httpClient: options.httpClient
      });

      if (pplRes.ok && Array.isArray(pplRes.data?.people)) {
        decisionMakersSaved += await saveApolloDecisionMakers(
          db,
          company,
          pplRes.data.people,
          'https://api.apollo.io/api/v1/mixed_people/search'
        );
      } else if (pplRes.autoPaused) {
        autoPaused = true;
      }
    }

    await db.run(
      `INSERT INTO enrichment_jobs (processing_job_id, provider, company_id, status, credits_used, credits_unknown, response_summary_json)
       VALUES (?, 'apollo', ?, 'completed', ?, ?, ?)`,
      [processingJobId, company.id, respCredits ?? 0, respCredits === null ? 1 : 0, JSON.stringify(applied)]
    );

    results.push({ companyId: company.id, status: 'enriched', ...applied, creditsConsumed: respCredits });
    if (autoPaused) break;
  }

  const finalStatus = autoPaused ? 'paused' : 'completed';
  await db.run(
    `UPDATE processing_jobs SET status = ?, processed_items = ?, completed_at = CASE WHEN ? = 'completed' THEN CURRENT_TIMESTAMP ELSE NULL END, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [finalStatus, processed, finalStatus, processingJobId]
  );

  return {
    processingJobId,
    status: finalStatus,
    processed,
    enriched,
    skippedAlreadyEnriched,
    decisionMakersSaved,
    autoPaused,
    results
  };
}
