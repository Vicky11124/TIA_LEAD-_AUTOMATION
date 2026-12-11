import { Database, withDbTransaction } from '../db';
import {
  normalizeCompanyName,
  normalizeWebsiteAndDomain
} from '../normalization/normalizer';
import {
  buildCompanyWebsiteSearchQuery,
  isTavilyConfigured,
  TavilyHttpPost,
  tavilySearch
} from './tavily-search';

export interface DiscoveredWebsiteCandidate {
  websiteUrl: string;
  normalizedDomain: string;
  discoverySource: string;
  confidence: number;
  verificationStatus: 'confirmed' | 'needs_review' | 'rejected' | 'pending';
  evidence: Record<string, unknown>;
}

export interface PublicWebsiteSearchResult {
  url: string;
  title?: string;
  snippet?: string;
  sourceName: string;
  score?: number;
}

export type PublicWebsiteSearchProvider = (company: {
  id: number;
  name: string;
  countryCode?: string | null;
  city?: string | null;
  address?: string | null;
  registrationNumber?: string | null;
}) => Promise<PublicWebsiteSearchResult[]>;

export interface WebsiteDiscoveryOutcome {
  companyId: number;
  companyName: string;
  status: 'confirmed' | 'needs_review' | 'none_found' | 'failed' | 'skipped_confirmed';
  chosenWebsite?: string;
  chosenDomain?: string;
  searchQuery?: string;
  sourceResultUrl?: string;
  confidenceScore?: number;
  creditsConsumed?: number;
  errorMessage?: string;
  candidates: DiscoveredWebsiteCandidate[];
}

const COUNTRY_CCTLD_MAP: Record<string, string[]> = {
  GB: ['.co.uk', '.uk', '.org.uk', '.ltd.uk'],
  AE: ['.ae'],
  PK: ['.pk', '.com.pk'],
  DE: ['.de'],
  FR: ['.fr'],
  NL: ['.nl'],
  IE: ['.ie'],
  ES: ['.es'],
  IT: ['.it'],
  CH: ['.ch'],
  SA: ['.sa'],
  QA: ['.qa'],
  ZA: ['.za']
};

function scoreDomainAgainstCompany(
  domain: string,
  companyName: string,
  countryCode?: string | null,
  titleOrSnippet?: string,
  city?: string | null,
  registrationNumber?: string | null
): { confidence: number; reasons: string[] } {
  const nameNorm = normalizeCompanyName(companyName);
  const domainLabel = domain.split('.')[0].replace(/[^a-z0-9]/g, '');
  const tokens = nameNorm.tokens.filter((t) => t.length >= 2);
  const reasons: string[] = [];

  let score = 0.5;
  if (tokens.length > 0) {
    const joined = tokens.join('');
    if (domainLabel === joined) {
      score = 0.92;
      reasons.push('exact_company_name_domain');
    } else {
      const matchedTokens = tokens.filter((t) => domainLabel.includes(t));
      const ratio = matchedTokens.length / tokens.length;
      if (ratio >= 0.75) {
        score = 0.85;
        reasons.push('strong_token_overlap');
      } else if (ratio >= 0.4 || (tokens[0] && domainLabel.includes(tokens[0]))) {
        score = 0.68;
        reasons.push('partial_token_overlap');
      } else {
        score = 0.45;
        reasons.push('weak_domain_name_similarity');
      }
    }
  }

  if (titleOrSnippet) {
    const lowerText = titleOrSnippet.toLowerCase();
    const firstTokens = tokens.slice(0, 2);
    if (firstTokens.length > 0 && firstTokens.every((t) => lowerText.includes(t))) {
      score = Math.min(0.96, score + 0.08);
      reasons.push('title_snippet_match');
    }
    if (city && city.trim().length >= 3 && lowerText.includes(city.trim().toLowerCase())) {
      score = Math.min(0.97, score + 0.04);
      reasons.push('location_match');
    }
    if (registrationNumber && registrationNumber.trim().length >= 5 && lowerText.includes(registrationNumber.trim().toLowerCase())) {
      score = Math.min(0.98, score + 0.04);
      reasons.push('registration_number_match');
    }
  }

  if (countryCode && COUNTRY_CCTLD_MAP[countryCode]) {
    if (COUNTRY_CCTLD_MAP[countryCode].some((tld) => domain.endsWith(tld))) {
      score = Math.min(0.98, score + 0.04);
      reasons.push(`cctld_match:${countryCode}`);
    }
  }

  return { confidence: Number(score.toFixed(2)), reasons };
}

async function gatherCandidatesForCompany(
  db: Database,
  company: any,
  searchProvider?: PublicWebsiteSearchProvider
): Promise<DiscoveredWebsiteCandidate[]> {
  const byDomain = new Map<string, DiscoveredWebsiteCandidate>();

  const addCandidate = (
    rawUrl: string | undefined | null,
    source: string,
    baseConfidence: number,
    evidence: Record<string, unknown>
  ) => {
    const webNorm = normalizeWebsiteAndDomain(rawUrl);
    if (!webNorm.valid || !webNorm.domain || !webNorm.website) return;
    if (webNorm.isAggregatorDomain) return; // Never accept directory/social/aggregator/registry as official site

    const scored = scoreDomainAgainstCompany(
      webNorm.domain,
      company.name,
      company.country_code,
      typeof evidence.title === 'string' ? `${evidence.title} ${evidence.snippet || ''}` : undefined,
      company.city,
      company.registration_number
    );
    const confidence = Number(Math.max(baseConfidence, scored.confidence).toFixed(2));
    const existing = byDomain.get(webNorm.domain);
    if (!existing || confidence > existing.confidence) {
      byDomain.set(webNorm.domain, {
        websiteUrl: webNorm.website,
        normalizedDomain: webNorm.domain,
        discoverySource: source,
        confidence,
        verificationStatus: 'pending',
        evidence: { ...evidence, reasons: scored.reasons }
      });
    }
  };

  // Priority 1: Website already present on company record
  if (company.website) {
    addCandidate(company.website, 'existing_record', 0.92, { from: 'businesses.website' });
  } else if (company.domain) {
    addCandidate(`https://${company.domain}`, 'existing_record', 0.9, { from: 'businesses.domain' });
  }

  // Priority 2: Official website seed or other source_records attached to this company
  const srcRows = await db.all<Array<{ source_code: string; raw_payload_json: string; provenance_url: string | null }>>(
    `SELECT ds.code as source_code, sr.raw_payload_json, sr.provenance_url
     FROM source_records sr
     JOIN data_sources ds ON ds.id = sr.source_id
     WHERE sr.company_id = ?
     ORDER BY CASE WHEN ds.code = 'official_website_seed' THEN 0 ELSE 1 END, sr.id ASC`,
    [company.id]
  );

  for (const sr of srcRows) {
    try {
      const payload = JSON.parse(sr.raw_payload_json || '{}');
      const candidateUrl =
        payload.website || payload.url || payload.domain || payload.official_website || payload.tags?.website || payload.tags?.['contact:website'];
      if (candidateUrl) {
        const isSeed = sr.source_code === 'official_website_seed';
        addCandidate(
          String(candidateUrl),
          isSeed ? 'official_website_seed' : `source_record:${sr.source_code}`,
          isSeed ? 0.92 : 0.85,
          { sourceCode: sr.source_code, provenanceUrl: sr.provenance_url }
        );
      }
    } catch { /* ignore malformed payload */ }
  }

  // Priority 3: Optional permitted public search provider (only when still missing or asked)
  if (byDomain.size === 0 && searchProvider) {
    const results = await searchProvider({
      id: company.id,
      name: company.name,
      countryCode: company.country_code,
      city: company.city,
      address: company.address,
      registrationNumber: company.registration_number
    });
    for (const r of results) {
      addCandidate(r.url, `public_search:${r.sourceName}`, 0.5, {
        title: r.title,
        snippet: r.snippet,
        searchSource: r.sourceName,
        sourceResultUrl: r.url
      });
    }
  }

  return Array.from(byDomain.values()).sort((a, b) => b.confidence - a.confidence);
}

function decideCandidates(
  candidates: DiscoveredWebsiteCandidate[],
  minConfidence: number = 0.8
): {
  status: 'confirmed' | 'needs_review' | 'none_found';
  chosen?: DiscoveredWebsiteCandidate;
  decided: DiscoveredWebsiteCandidate[];
} {
  if (candidates.length === 0) {
    return { status: 'none_found', decided: [] };
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    if (only.confidence >= minConfidence) {
      const confirmed: DiscoveredWebsiteCandidate = { ...only, verificationStatus: 'confirmed' };
      return { status: 'confirmed', chosen: confirmed, decided: [confirmed] };
    }
    const review: DiscoveredWebsiteCandidate = { ...only, verificationStatus: 'needs_review' };
    return { status: 'needs_review', decided: [review] };
  }

  // Multiple distinct candidate domains: retain for review unless an existing authoritative seed/record dominates clearly
  const top = candidates[0];
  const second = candidates[1];
  const topIsAuthoritative = top.discoverySource === 'existing_record' || top.discoverySource === 'official_website_seed';
  if (topIsAuthoritative && top.confidence - second.confidence >= 0.25) {
    const decided = candidates.map((c, idx) => ({
      ...c,
      verificationStatus: (idx === 0 ? 'confirmed' : 'needs_review') as 'confirmed' | 'needs_review'
    }));
    return { status: 'confirmed', chosen: decided[0], decided };
  }

  const decided = candidates.map((c) => ({ ...c, verificationStatus: 'needs_review' as const }));
  return { status: 'needs_review', decided };
}

export async function previewWebsiteDiscovery(
  db: Database,
  options: { companyIds?: number[]; limit?: number; searchProvider?: PublicWebsiteSearchProvider; minConfidence?: number } = {}
): Promise<WebsiteDiscoveryOutcome[]> {
  const limit = Math.min(100, Math.max(1, options.limit || 25));
  const companies = options.companyIds && options.companyIds.length > 0
    ? await db.all<any[]>(
        `SELECT * FROM businesses WHERE COALESCE(is_duplicate, 0) = 0 AND id IN (${options.companyIds.map(() => '?').join(',')})`,
        options.companyIds
      )
    : await db.all<any[]>(
        `SELECT * FROM businesses
         WHERE COALESCE(is_duplicate, 0) = 0
           AND COALESCE(website_discovery_status, 'pending') IN ('pending', 'needs_review')
         ORDER BY id ASC LIMIT ?`,
        [limit]
      );

  const outcomes: WebsiteDiscoveryOutcome[] = [];
  for (const company of companies) {
    const candidates = await gatherCandidatesForCompany(db, company, options.searchProvider);
    const { status, chosen, decided } = decideCandidates(candidates, options.minConfidence ?? 0.8);
    outcomes.push({
      companyId: company.id,
      companyName: company.name,
      status,
      chosenWebsite: chosen?.websiteUrl,
      chosenDomain: chosen?.normalizedDomain,
      confidenceScore: decided[0]?.confidence,
      candidates: decided
    });
  }
  return outcomes;
}

export async function runWebsiteDiscovery(
  db: Database,
  options: { companyIds?: number[]; limit?: number; searchProvider?: PublicWebsiteSearchProvider; minConfidence?: number } = {}
): Promise<WebsiteDiscoveryOutcome[]> {
  const outcomes = await previewWebsiteDiscovery(db, options);
  const now = new Date().toISOString();

  await withDbTransaction(db, async (tx) => {
    for (const out of outcomes) {
      for (const c of out.candidates) {
        await tx.run(
          `INSERT INTO website_candidates (
            company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, evidence_json, search_query, source_result_url, discovered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(company_id, LOWER(normalized_domain)) DO UPDATE SET
            website_url = excluded.website_url,
            discovery_confidence = CASE WHEN excluded.discovery_confidence > website_candidates.discovery_confidence THEN excluded.discovery_confidence ELSE website_candidates.discovery_confidence END,
            verification_status = CASE
              WHEN website_candidates.verification_status IN ('confirmed', 'rejected') THEN website_candidates.verification_status
              ELSE excluded.verification_status
            END,
            evidence_json = excluded.evidence_json,
            search_query = COALESCE(excluded.search_query, website_candidates.search_query),
            source_result_url = COALESCE(excluded.source_result_url, website_candidates.source_result_url)`,
          [
            out.companyId,
            c.websiteUrl,
            c.normalizedDomain,
            c.discoverySource,
            c.confidence,
            c.verificationStatus,
            JSON.stringify(c.evidence),
            out.searchQuery || null,
            typeof c.evidence?.sourceResultUrl === 'string' ? c.evidence.sourceResultUrl : c.websiteUrl,
            now
          ]
        );
      }

      if (out.status === 'confirmed' && out.chosenWebsite && out.chosenDomain) {
        const topCand = out.candidates[0];
        await tx.run(
          `UPDATE businesses SET
            website = ?,
            domain = ?,
            website_discovery_status = 'confirmed',
            website_discovery_source = ?,
            website_discovery_confidence = ?,
            website_discovered_at = ?,
            website_discovery_error = NULL,
            qualification_status = CASE
              WHEN qualification_status = 'discovered' THEN 'website_found'
              ELSE qualification_status
            END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
          [out.chosenWebsite, out.chosenDomain, topCand.discoverySource, topCand.confidence, now, out.companyId]
        );
      } else if (out.status === 'needs_review') {
        await tx.run(
          `UPDATE businesses SET
            website_discovery_status = 'needs_review',
            website_discovered_at = ?,
            website_discovery_error = NULL,
            qualification_status = CASE
              WHEN qualification_status = 'discovered' THEN 'needs_manual_review'
              ELSE qualification_status
            END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
          [now, out.companyId]
        );
      } else {
        await tx.run(
          `UPDATE businesses SET
            website_discovery_status = 'none_found',
            website_discovered_at = ?,
            website_discovery_error = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
          [now, out.companyId]
        );
      }
    }
  });

  return outcomes;
}

export async function runTavilyWebsiteDiscovery(
  db: Database,
  options: {
    companyIds?: number[];
    limit?: number;
    forceRetry?: boolean;
    retryFailed?: boolean;
    minConfidence?: number;
    apiKey?: string;
    httpPost?: TavilyHttpPost;
    maxRetries?: number;
    retryDelayMs?: number;
  } = {}
): Promise<{
  processed: number;
  skippedConfirmed: number;
  confirmed: number;
  needsReview: number;
  noneFound: number;
  failed: number;
  creditsConsumed: number;
  items: WebsiteDiscoveryOutcome[];
}> {
  const limit = Math.min(50, Math.max(1, options.limit || 10));
  const minConfidence = options.minConfidence ?? (Number(process.env.WEBSITE_DISCOVERY_CONFIDENCE_THRESHOLD) || 0.8);

  let targetCompanies: any[];
  if (options.companyIds && options.companyIds.length > 0) {
    targetCompanies = await db.all<any[]>(
      `SELECT * FROM businesses WHERE COALESCE(is_duplicate, 0) = 0 AND id IN (${options.companyIds.map(() => '?').join(',')}) ORDER BY id ASC`,
      options.companyIds
    );
  } else if (options.retryFailed) {
    targetCompanies = await db.all<any[]>(
      `SELECT * FROM businesses
       WHERE COALESCE(is_duplicate, 0) = 0
         AND COALESCE(website_discovery_status, 'pending') IN ('failed', 'none_found')
         AND COALESCE(website, '') = ''
       ORDER BY id ASC LIMIT ?`,
      [limit]
    );
  } else {
    targetCompanies = await db.all<any[]>(
      `SELECT * FROM businesses
       WHERE COALESCE(is_duplicate, 0) = 0
         AND COALESCE(website, '') = ''
         AND COALESCE(website_discovery_status, 'pending') = 'pending'
       ORDER BY CASE WHEN source = 'companies_house' THEN 0 ELSE 1 END, id ASC
       LIMIT ?`,
      [limit]
    );
  }

  let skippedConfirmed = 0;
  let confirmed = 0;
  let needsReview = 0;
  let noneFound = 0;
  let failed = 0;
  let totalCreditsConsumed = 0;
  const items: WebsiteDiscoveryOutcome[] = [];

  for (const company of targetCompanies) {
    // Prevent duplicate searches on companies with an already confirmed website unless retry explicitly requested
    if (!options.forceRetry && company.website_discovery_status === 'confirmed' && company.website && String(company.website).trim()) {
      skippedConfirmed++;
      items.push({
        companyId: company.id,
        companyName: company.name,
        status: 'skipped_confirmed',
        chosenWebsite: company.website,
        chosenDomain: company.domain || undefined,
        creditsConsumed: 0,
        candidates: []
      });
      continue;
    }

    // Check deterministic existing website/seed first so we don't waste Tavily credits
    const localCandidates = await gatherCandidatesForCompany(db, company);
    if (localCandidates.length > 0) {
      const { status, chosen, decided } = decideCandidates(localCandidates, minConfidence);
      const outcome: WebsiteDiscoveryOutcome = {
        companyId: company.id,
        companyName: company.name,
        status,
        chosenWebsite: chosen?.websiteUrl,
        chosenDomain: chosen?.normalizedDomain,
        confidenceScore: decided[0]?.confidence,
        creditsConsumed: 0,
        candidates: decided
      };
      await persistDiscoveryOutcome(db, outcome, 'existing_record', null, []);
      if (status === 'confirmed') confirmed++;
      else if (status === 'needs_review') needsReview++;
      else noneFound++;
      items.push(outcome);
      continue;
    }

    const searchQuery = buildCompanyWebsiteSearchQuery({
      name: company.name,
      city: company.city,
      country: company.country,
      countryCode: company.country_code,
      registrationNumber: company.registration_number
    });

    try {
      const tavilyRes = await tavilySearch({
        query: searchQuery,
        searchDepth: 'basic',
        maxResults: 5,
        apiKey: options.apiKey,
        httpPost: options.httpPost,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs
      });

      totalCreditsConsumed += tavilyRes.creditsConsumed;

      // Score and exclude directories, social sites, Companies House, review sites
      const byDomain = new Map<string, DiscoveredWebsiteCandidate>();
      for (const r of tavilyRes.results) {
        const webNorm = normalizeWebsiteAndDomain(r.url);
        if (!webNorm.valid || !webNorm.domain || !webNorm.website) continue;
        if (webNorm.isAggregatorDomain) continue;

        const scored = scoreDomainAgainstCompany(
          webNorm.domain,
          company.name,
          company.country_code,
          `${r.title} ${r.content}`,
          company.city,
          company.registration_number
        );
        // Slightly factor Tavily search relevance score without exceeding deterministic bounds
        const tavilyBoost = r.score >= 0.75 ? 0.03 : 0;
        const confidence = Number(Math.min(0.98, scored.confidence + tavilyBoost).toFixed(2));
        const existing = byDomain.get(webNorm.domain);
        if (!existing || confidence > existing.confidence) {
          byDomain.set(webNorm.domain, {
            websiteUrl: webNorm.website,
            normalizedDomain: webNorm.domain,
            discoverySource: 'tavily',
            confidence,
            verificationStatus: 'pending',
            evidence: {
              title: r.title,
              snippet: r.content,
              tavilyScore: r.score,
              sourceResultUrl: r.url,
              searchQuery,
              reasons: scored.reasons
            }
          });
        }
      }

      const ranked = Array.from(byDomain.values()).sort((a, b) => b.confidence - a.confidence);
      const { status, chosen, decided } = decideCandidates(ranked, minConfidence);
      const topCand = decided[0];
      const sourceResultUrl = typeof topCand?.evidence?.sourceResultUrl === 'string'
        ? topCand.evidence.sourceResultUrl
        : chosen?.websiteUrl;

      const outcome: WebsiteDiscoveryOutcome = {
        companyId: company.id,
        companyName: company.name,
        status,
        chosenWebsite: chosen?.websiteUrl,
        chosenDomain: chosen?.normalizedDomain,
        searchQuery,
        sourceResultUrl,
        confidenceScore: topCand?.confidence,
        creditsConsumed: tavilyRes.creditsConsumed,
        candidates: decided
      };

      await persistDiscoveryOutcome(db, outcome, 'tavily', searchQuery, tavilyRes.results);
      if (status === 'confirmed') confirmed++;
      else if (status === 'needs_review') needsReview++;
      else noneFound++;
      items.push(outcome);
    } catch (err: any) {
      const errMsg = err?.message || 'Tavily search failed';
      failed++;
      const failOutcome: WebsiteDiscoveryOutcome = {
        companyId: company.id,
        companyName: company.name,
        status: 'failed',
        searchQuery,
        creditsConsumed: 0,
        errorMessage: errMsg,
        candidates: []
      };
      await persistDiscoveryOutcome(db, failOutcome, 'tavily', searchQuery, []);
      items.push(failOutcome);

      // Fail fast on authentication failure so remaining companies don't spam invalid credentials
      if (/HTTP 401|HTTP 403|not configured/i.test(errMsg)) {
        break;
      }
    }
  }

  return {
    processed: items.length - skippedConfirmed,
    skippedConfirmed,
    confirmed,
    needsReview,
    noneFound,
    failed,
    creditsConsumed: totalCreditsConsumed,
    items
  };
}

async function persistDiscoveryOutcome(
  db: Database,
  out: WebsiteDiscoveryOutcome,
  provider: string,
  searchQuery: string | null,
  rawResults: any[]
): Promise<void> {
  const now = new Date().toISOString();
  await withDbTransaction(db, async (tx) => {
    for (const c of out.candidates) {
      const resultUrl = typeof c.evidence?.sourceResultUrl === 'string' ? c.evidence.sourceResultUrl : c.websiteUrl;
      await tx.run(
        `INSERT INTO website_candidates (
          company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, evidence_json, search_query, source_result_url, discovered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(company_id, LOWER(normalized_domain)) DO UPDATE SET
          website_url = excluded.website_url,
          discovery_source = excluded.discovery_source,
          discovery_confidence = CASE WHEN excluded.discovery_confidence > website_candidates.discovery_confidence THEN excluded.discovery_confidence ELSE website_candidates.discovery_confidence END,
          verification_status = CASE
            WHEN website_candidates.verification_status IN ('confirmed', 'rejected') THEN website_candidates.verification_status
            ELSE excluded.verification_status
          END,
          evidence_json = excluded.evidence_json,
          search_query = excluded.search_query,
          source_result_url = excluded.source_result_url`,
        [
          out.companyId,
          c.websiteUrl,
          c.normalizedDomain,
          c.discoverySource,
          c.confidence,
          c.verificationStatus,
          JSON.stringify(c.evidence),
          searchQuery,
          resultUrl,
          now
        ]
      );
    }

    if (searchQuery) {
      await tx.run(
        `INSERT INTO website_discovery_logs (
          company_id, search_provider, search_query, search_depth, status,
          selected_website_url, selected_domain, source_result_url, confidence_score,
          credits_consumed, error_message, results_json, searched_at
        ) VALUES (?, ?, ?, 'basic', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          out.companyId,
          provider,
          searchQuery,
          out.status,
          out.chosenWebsite || null,
          out.chosenDomain || null,
          out.sourceResultUrl || null,
          out.confidenceScore ?? null,
          out.creditsConsumed ?? 0,
          out.errorMessage || null,
          JSON.stringify(rawResults.slice(0, 5)),
          now
        ]
      );
    }

    if (out.status === 'confirmed' && out.chosenWebsite && out.chosenDomain) {
      const topCand = out.candidates[0];
      await tx.run(
        `UPDATE businesses SET
          website = ?,
          domain = ?,
          website_discovery_status = 'confirmed',
          website_discovery_source = ?,
          website_discovery_confidence = ?,
          website_discovery_query = ?,
          website_discovery_source_url = ?,
          website_discovery_error = NULL,
          website_discovered_at = ?,
          qualification_status = CASE
            WHEN qualification_status IN ('discovered', 'needs_manual_review') THEN 'website_found'
            ELSE qualification_status
          END,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
        [
          out.chosenWebsite,
          out.chosenDomain,
          topCand.discoverySource,
          topCand.confidence,
          searchQuery,
          out.sourceResultUrl || out.chosenWebsite,
          now,
          out.companyId
        ]
      );
    } else if (out.status === 'needs_review') {
      await tx.run(
        `UPDATE businesses SET
          website_discovery_status = 'needs_review',
          website_discovery_query = COALESCE(?, website_discovery_query),
          website_discovery_source_url = COALESCE(?, website_discovery_source_url),
          website_discovery_error = NULL,
          website_discovered_at = ?,
          qualification_status = CASE
            WHEN qualification_status = 'discovered' THEN 'needs_manual_review'
            ELSE qualification_status
          END,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
        [searchQuery, out.sourceResultUrl || null, now, out.companyId]
      );
    } else if (out.status === 'failed') {
      await tx.run(
        `UPDATE businesses SET
          website_discovery_status = 'failed',
          website_discovery_query = COALESCE(?, website_discovery_query),
          website_discovery_error = ?,
          website_discovered_at = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
        [searchQuery, out.errorMessage || 'Discovery failed', now, out.companyId]
      );
    } else {
      await tx.run(
        `UPDATE businesses SET
          website_discovery_status = 'none_found',
          website_discovery_query = COALESCE(?, website_discovery_query),
          website_discovery_error = NULL,
          website_discovered_at = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
        [searchQuery, now, out.companyId]
      );
    }
  });
}

export async function getTavilyDiscoveryStatus(db: Database) {
  const row = await db.get<any>(`
    SELECT
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND COALESCE(website, '') = '' AND COALESCE(website_discovery_status, 'pending') = 'pending' THEN 1 ELSE 0 END) as pending_companies,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND (website_discovered_at IS NOT NULL OR COALESCE(website_discovery_status, 'pending') != 'pending') THEN 1 ELSE 0 END) as search_completed,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND (website_discovery_status = 'confirmed' OR COALESCE(website, '') != '') THEN 1 ELSE 0 END) as websites_found,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND website_discovery_status = 'needs_review' THEN 1 ELSE 0 END) as manual_review_required,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND website_discovery_status = 'failed' THEN 1 ELSE 0 END) as search_failures
    FROM businesses
  `);

  const creditsRow = await db.get<{ total_credits: number; total_searches: number }>(
    `SELECT COALESCE(SUM(credits_consumed), 0) as total_credits, COUNT(*) as total_searches
     FROM website_discovery_logs
     WHERE search_provider = 'tavily'`
  );

  return {
    apiKeyConfigured: isTavilyConfigured(),
    pendingCompanies: Number(row?.pending_companies || 0),
    searchCompleted: Number(row?.search_completed || 0),
    websitesFound: Number(row?.websites_found || 0),
    manualReviewRequired: Number(row?.manual_review_required || 0),
    searchFailures: Number(row?.search_failures || 0),
    tavilyCreditsConsumed: Number(creditsRow?.total_credits || 0),
    tavilySearchesCount: Number(creditsRow?.total_searches || 0)
  };
}

export async function listTavilyDiscoveryCompanies(
  db: Database,
  options: { filter?: string; page?: number; pageSize?: number } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize || 15));
  const offset = (page - 1) * pageSize;

  const conds = ['COALESCE(is_duplicate, 0) = 0'];
  const params: any[] = [];
  const f = (options.filter || '').trim();
  if (f === 'pending') {
    conds.push(`COALESCE(website, '') = '' AND COALESCE(website_discovery_status, 'pending') = 'pending'`);
  } else if (f === 'companies_house_pending') {
    conds.push(`source = 'companies_house' AND COALESCE(website, '') = ''`);
  } else if (f) {
    conds.push(`website_discovery_status = ?`);
    params.push(f);
  }

  const where = `WHERE ${conds.join(' AND ')}`;
  const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM businesses ${where}`, params);
  const items = await db.all<any[]>(
    `SELECT id, name, source, registration_number, city, country_code,
            website, domain, website_discovery_status, website_discovery_source,
            website_discovery_confidence, website_discovery_query,
            website_discovery_source_url, website_discovery_error, website_discovered_at
     FROM businesses
     ${where}
     ORDER BY CASE WHEN source = 'companies_house' THEN 0 ELSE 1 END, id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );

  const total = totalRow?.total || 0;
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

export async function listTavilyDiscoveryLogs(
  db: Database,
  options: { page?: number; pageSize?: number } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize || 15));
  const offset = (page - 1) * pageSize;

  const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM website_discovery_logs`);
  const items = await db.all<any[]>(
    `SELECT l.id, l.company_id, b.name as company_name, l.search_provider, l.search_query,
            l.search_depth, l.status, l.selected_website_url, l.selected_domain,
            l.source_result_url, l.confidence_score, l.credits_consumed, l.error_message, l.searched_at
     FROM website_discovery_logs l
     LEFT JOIN businesses b ON b.id = l.company_id
     ORDER BY l.id DESC
     LIMIT ? OFFSET ?`,
    [pageSize, offset]
  );

  const total = totalRow?.total || 0;
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

export async function listWebsiteCandidates(
  db: Database,
  options: { status?: string; recommendedDecision?: string; companyId?: number; page?: number; pageSize?: number } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize || 25));
  const offset = (page - 1) * pageSize;

  const conds: string[] = [];
  const params: any[] = [];
  if (options.status) {
    conds.push('wc.verification_status = ?');
    params.push(options.status);
  }
  if (options.recommendedDecision) {
    if (options.recommendedDecision === 'unverified') {
      conds.push('wc.verified_at IS NULL');
    } else {
      conds.push('wc.recommended_decision = ?');
      params.push(options.recommendedDecision);
    }
  }
  if (options.companyId) {
    conds.push('wc.company_id = ?');
    params.push(options.companyId);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';

  const totalRow = await db.get<{ total: number }>(
    `SELECT COUNT(*) as total FROM website_candidates wc ${where}`,
    params
  );
  const items = await db.all<any[]>(
    `SELECT wc.*, b.name as company_name, b.registration_number, b.country_code, b.city, b.zip,
            b.website as confirmed_website, b.website_discovery_status
     FROM website_candidates wc
     JOIN businesses b ON b.id = wc.company_id
     ${where}
     ORDER BY CASE WHEN wc.verified_at IS NULL THEN 0 ELSE 1 END, wc.company_id DESC, wc.verification_score DESC NULLS LAST, wc.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );

  const total = totalRow?.total || 0;
  return {
    items,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize))
  };
}

export async function resolveWebsiteCandidate(
  db: Database,
  candidateId: number,
  action: 'approve' | 'reject',
  reviewedBy: string = 'operator',
  authorizeOverwrite: boolean = false
): Promise<{ ok: boolean; status: string }> {
  const cand = await db.get<any>(`SELECT * FROM website_candidates WHERE id = ?`, [candidateId]);
  if (!cand) throw new Error(`Website candidate ${candidateId} not found`);

  if (action === 'reject') {
    await db.run(
      `UPDATE website_candidates SET verification_status = 'rejected', auto_approved = 0, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [reviewedBy, candidateId]
    );
    const remaining = await db.get<{ c: number }>(
      `SELECT COUNT(*) as c FROM website_candidates WHERE company_id = ? AND verification_status IN ('confirmed', 'needs_review', 'pending')`,
      [cand.company_id]
    );
    if ((remaining?.c || 0) === 0) {
      await db.run(
        `UPDATE businesses SET website_discovery_status = 'none_found', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [cand.company_id]
      );
    }
    return { ok: true, status: 'rejected' };
  }

  const company = await db.get<any>(
    `SELECT id, website, domain, website_discovery_status FROM businesses WHERE id = ?`,
    [cand.company_id]
  );
  const hasExistingConfirmed =
    company &&
    company.website_discovery_status === 'confirmed' &&
    Boolean(company.website && String(company.website).trim()) &&
    String(company.domain || '').toLowerCase() !== String(cand.normalized_domain || '').toLowerCase();

  if (hasExistingConfirmed && !authorizeOverwrite) {
    throw new Error(
      `Company #${cand.company_id} already has a confirmed website (${company.website}). Explicit overwrite authorization is required.`
    );
  }

  await withDbTransaction(db, async (tx) => {
    await tx.run(
      `UPDATE website_candidates SET verification_status = 'confirmed', auto_approved = 0, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [reviewedBy, candidateId]
    );
    await tx.run(
      `UPDATE website_candidates SET verification_status = 'rejected', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
       WHERE company_id = ? AND id != ? AND verification_status IN ('needs_review', 'pending')`,
      [reviewedBy, cand.company_id, candidateId]
    );
    await tx.run(
      `UPDATE businesses SET
        website = ?,
        domain = ?,
        website_discovery_status = 'confirmed',
        website_discovery_source = ?,
        website_discovery_confidence = ?,
        website_discovery_source_url = ?,
        website_discovery_error = NULL,
        website_discovered_at = CURRENT_TIMESTAMP,
        qualification_status = CASE
          WHEN qualification_status IN ('discovered', 'needs_manual_review') THEN 'website_found'
          ELSE qualification_status
        END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
      [
        cand.website_url,
        cand.normalized_domain,
        cand.discovery_source,
        cand.discovery_confidence,
        cand.source_result_url || cand.website_url,
        cand.company_id
      ]
    );
  });

  return { ok: true, status: 'confirmed' };
}
