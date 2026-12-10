import { Database } from 'sqlite';
import {
  normalizeCompanyName,
  normalizeWebsiteAndDomain
} from '../normalization/normalizer';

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
}

export type PublicWebsiteSearchProvider = (company: {
  id: number;
  name: string;
  countryCode?: string | null;
  city?: string | null;
  address?: string | null;
}) => Promise<PublicWebsiteSearchResult[]>;

export interface WebsiteDiscoveryOutcome {
  companyId: number;
  companyName: string;
  status: 'confirmed' | 'needs_review' | 'none_found';
  chosenWebsite?: string;
  chosenDomain?: string;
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
  titleOrSnippet?: string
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
      score = Math.min(0.95, score + 0.08);
      reasons.push('title_snippet_match');
    }
  }

  if (countryCode && COUNTRY_CCTLD_MAP[countryCode]) {
    if (COUNTRY_CCTLD_MAP[countryCode].some((tld) => domain.endsWith(tld))) {
      score = Math.min(0.96, score + 0.04);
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
    if (webNorm.isAggregatorDomain) return; // Never accept directory/social/aggregator as official site

    const scored = scoreDomainAgainstCompany(
      webNorm.domain,
      company.name,
      company.country_code,
      typeof evidence.title === 'string' ? `${evidence.title} ${evidence.snippet || ''}` : undefined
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
      address: company.address
    });
    for (const r of results) {
      addCandidate(r.url, `public_search:${r.sourceName}`, 0.5, {
        title: r.title,
        snippet: r.snippet,
        searchSource: r.sourceName
      });
    }
  }

  return Array.from(byDomain.values()).sort((a, b) => b.confidence - a.confidence);
}

function decideCandidates(candidates: DiscoveredWebsiteCandidate[]): {
  status: 'confirmed' | 'needs_review' | 'none_found';
  chosen?: DiscoveredWebsiteCandidate;
  decided: DiscoveredWebsiteCandidate[];
} {
  if (candidates.length === 0) {
    return { status: 'none_found', decided: [] };
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    if (only.confidence >= 0.8) {
      const confirmed: DiscoveredWebsiteCandidate = { ...only, verificationStatus: 'confirmed' };
      return { status: 'confirmed', chosen: confirmed, decided: [confirmed] };
    }
    const review: DiscoveredWebsiteCandidate = { ...only, verificationStatus: 'needs_review' };
    return { status: 'needs_review', decided: [review] };
  }

  // Multiple distinct candidate domains: retain for review unless an existing confirmed seed/record dominates clearly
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
  options: { companyIds?: number[]; limit?: number; searchProvider?: PublicWebsiteSearchProvider } = {}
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
    const { status, chosen, decided } = decideCandidates(candidates);
    outcomes.push({
      companyId: company.id,
      companyName: company.name,
      status,
      chosenWebsite: chosen?.websiteUrl,
      chosenDomain: chosen?.normalizedDomain,
      candidates: decided
    });
  }
  return outcomes;
}

export async function runWebsiteDiscovery(
  db: Database,
  options: { companyIds?: number[]; limit?: number; searchProvider?: PublicWebsiteSearchProvider } = {}
): Promise<WebsiteDiscoveryOutcome[]> {
  const outcomes = await previewWebsiteDiscovery(db, options);
  const now = new Date().toISOString();

  await db.exec('BEGIN IMMEDIATE');
  try {
    for (const out of outcomes) {
      for (const c of out.candidates) {
        await db.run(
          `INSERT INTO website_candidates (
            company_id, website_url, normalized_domain, discovery_source, discovery_confidence, verification_status, evidence_json, discovered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(company_id, LOWER(normalized_domain)) DO UPDATE SET
            website_url = excluded.website_url,
            discovery_confidence = MAX(website_candidates.discovery_confidence, excluded.discovery_confidence),
            verification_status = CASE
              WHEN website_candidates.verification_status IN ('confirmed', 'rejected') THEN website_candidates.verification_status
              ELSE excluded.verification_status
            END,
            evidence_json = excluded.evidence_json`,
          [
            out.companyId,
            c.websiteUrl,
            c.normalizedDomain,
            c.discoverySource,
            c.confidence,
            c.verificationStatus,
            JSON.stringify(c.evidence),
            now
          ]
        );
      }

      if (out.status === 'confirmed' && out.chosenWebsite && out.chosenDomain) {
        const topCand = out.candidates[0];
        await db.run(
          `UPDATE businesses SET
            website = ?,
            domain = ?,
            website_discovery_status = 'confirmed',
            website_discovery_source = ?,
            website_discovery_confidence = ?,
            website_discovered_at = ?,
            qualification_status = CASE
              WHEN qualification_status = 'discovered' THEN 'website_found'
              ELSE qualification_status
            END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
          [out.chosenWebsite, out.chosenDomain, topCand.discoverySource, topCand.confidence, now, out.companyId]
        );
      } else if (out.status === 'needs_review') {
        await db.run(
          `UPDATE businesses SET
            website_discovery_status = 'needs_review',
            website_discovered_at = ?,
            qualification_status = CASE
              WHEN qualification_status = 'discovered' THEN 'needs_manual_review'
              ELSE qualification_status
            END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
          [now, out.companyId]
        );
      } else {
        await db.run(
          `UPDATE businesses SET
            website_discovery_status = 'none_found',
            website_discovered_at = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
          [now, out.companyId]
        );
      }
    }
    await db.exec('COMMIT');
  } catch (err) {
    await db.exec('ROLLBACK').catch(() => {});
    throw err;
  }

  return outcomes;
}

export async function listWebsiteCandidates(
  db: Database,
  options: { status?: string; companyId?: number; page?: number; pageSize?: number } = {}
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
    `SELECT wc.*, b.name as company_name, b.country_code, b.city, b.website_discovery_status
     FROM website_candidates wc
     JOIN businesses b ON b.id = wc.company_id
     ${where}
     ORDER BY wc.id DESC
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
  reviewedBy: string = 'operator'
): Promise<{ ok: boolean; status: string }> {
  const cand = await db.get<any>(`SELECT * FROM website_candidates WHERE id = ?`, [candidateId]);
  if (!cand) throw new Error(`Website candidate ${candidateId} not found`);

  if (action === 'reject') {
    await db.run(
      `UPDATE website_candidates SET verification_status = 'rejected', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`,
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

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.run(
      `UPDATE website_candidates SET verification_status = 'confirmed', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [reviewedBy, candidateId]
    );
    await db.run(
      `UPDATE website_candidates SET verification_status = 'rejected', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
       WHERE company_id = ? AND id != ? AND verification_status IN ('needs_review', 'pending')`,
      [reviewedBy, cand.company_id, candidateId]
    );
    await db.run(
      `UPDATE businesses SET
        website = ?,
        domain = ?,
        website_discovery_status = 'confirmed',
        website_discovery_source = ?,
        website_discovery_confidence = ?,
        website_discovered_at = CURRENT_TIMESTAMP,
        qualification_status = CASE
          WHEN qualification_status IN ('discovered', 'needs_manual_review') THEN 'website_found'
          ELSE qualification_status
        END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
      [cand.website_url, cand.normalized_domain, cand.discovery_source, cand.discovery_confidence, cand.company_id]
    );
    await db.exec('COMMIT');
  } catch (err) {
    await db.exec('ROLLBACK').catch(() => {});
    throw err;
  }

  return { ok: true, status: 'confirmed' };
}

