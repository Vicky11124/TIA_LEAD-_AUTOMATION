import { Database, withDbTransaction } from '../db';
import {
  normalizeAddress,
  normalizeCompanyName,
  normalizeCountry,
  normalizeEmail,
  normalizePhone,
  normalizeWebsiteAndDomain,
  tokenJaccardSimilarity
} from './normalizer';

export interface CandidateInput {
  externalId: string;
  sourceCode: string;
  sourceUrl?: string;
  retrievedAt?: string;
  name: string;
  registrationNumber?: string;
  companyStatus?: string;
  categoryRaw?: string;
  sicCodes?: string[];
  naicsCodes?: string[];
  industryNormalized?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  countryCode?: string;
  addressType?: 'trading' | 'registered_office' | 'unknown';
  website?: string;
  email?: string;
  phone?: string;
  latitude?: number;
  longitude?: number;
  overtureGersId?: string;
  releaseId?: string;
  confidence?: number;
  recordHash?: string;
  rawPayload: Record<string, unknown>;
}

export interface IngestOutcome {
  action: 'inserted' | 'merged' | 'flagged_review' | 'updated_existing_source' | 'skipped_unchanged';
  companyId: number;
  sourceRecordId: number;
  mergeDecisionId?: number;
  matchRule?: string;
  confidence?: number;
}

export interface NormalizedPreviewRecord {
  externalId: string;
  sourceCode: string;
  name: string;
  normalizedName: string;
  registrationNumber?: string;
  country?: string;
  countryCode?: string;
  industryRaw?: string;
  industryNormalized?: string;
  website?: string;
  domain?: string;
  email?: string;
  emailValid: boolean;
  phone?: string;
  phoneValid: boolean;
  address?: string;
  addressType: string;
  potentialMatchCompanyId?: number;
  potentialMatchRule?: string;
  wouldAutoMerge: boolean;
}

function cleanNonEmpty(val?: string | null): string | undefined {
  const s = (val || '').trim();
  return s.length > 0 ? s : undefined;
}

export function normalizeCandidate(input: CandidateInput) {
  const nameNorm = normalizeCompanyName(input.name);
  const countryNorm = normalizeCountry(input.countryCode || input.country);
  const resolvedCountryCode = input.countryCode?.toUpperCase() || countryNorm.countryCode;
  const resolvedCountryName = countryNorm.countryName || cleanNonEmpty(input.country);

  const webNorm = normalizeWebsiteAndDomain(input.website);
  const emailNorm = normalizeEmail(input.email);
  const phoneNorm = normalizePhone(input.phone, resolvedCountryCode);
  const normalizedAddress = normalizeAddress({
    address: input.address,
    city: input.city,
    state: input.state,
    zip: input.zip,
    country: resolvedCountryName
  });

  return {
    name: input.name.trim(),
    normalizedName: nameNorm.normalized,
    nameTokens: nameNorm.tokens,
    registrationNumber: cleanNonEmpty(input.registrationNumber)?.toUpperCase(),
    country: resolvedCountryName,
    countryCode: resolvedCountryCode,
    website: webNorm.valid ? webNorm.website : undefined,
    domain: webNorm.valid && !webNorm.isAggregatorDomain ? webNorm.domain : undefined,
    email: emailNorm.valid ? emailNorm.email : undefined,
    emailValid: emailNorm.valid,
    phone: phoneNorm.valid ? phoneNorm.e164 : cleanNonEmpty(input.phone),
    phoneE164: phoneNorm.valid ? phoneNorm.e164 : undefined,
    phoneValid: phoneNorm.valid,
    address: cleanNonEmpty(input.address),
    normalizedAddress,
    city: cleanNonEmpty(input.city),
    state: cleanNonEmpty(input.state),
    zip: cleanNonEmpty(input.zip)?.toUpperCase(),
    addressType: input.addressType || 'unknown',
    industryRaw: cleanNonEmpty(input.categoryRaw),
    industryNormalized: cleanNonEmpty(input.industryNormalized),
    sicCodes: input.sicCodes?.filter(Boolean) || []
  };
}

interface ExistingCompanyRow {
  id: number;
  name: string;
  normalized_name: string | null;
  domain: string | null;
  registration_number: string | null;
  country_code: string | null;
  country: string | null;
  phone: string | null;
  main_phone: string | null;
  email: string | null;
  general_email: string | null;
  website: string | null;
  address: string | null;
  normalized_address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  industry_raw: string | null;
  industry_normalized: string | null;
  sic_codes: string | null;
}

async function findIdentityMatch(
  db: Database,
  norm: ReturnType<typeof normalizeCandidate>
): Promise<{
  matchType: 'auto_merge' | 'flag_review' | 'none';
  company?: ExistingCompanyRow;
  rule?: string;
  confidence?: number;
  evidence?: Record<string, unknown>;
}> {
  // 1. Registration number + country_code (strongest legal identifier)
  if (norm.registrationNumber && norm.countryCode) {
    const row = await db.get<ExistingCompanyRow>(
      `SELECT * FROM businesses
       WHERE is_duplicate = 0
         AND UPPER(registration_number) = ?
         AND country_code = ?
       LIMIT 1`,
      [norm.registrationNumber, norm.countryCode]
    );
    if (row) {
      return {
        matchType: 'auto_merge',
        company: row,
        rule: 'exact_registration_number',
        confidence: 1.0,
        evidence: { registrationNumber: norm.registrationNumber, countryCode: norm.countryCode }
      };
    }
  }

  // 2. Normalised domain match
  if (norm.domain) {
    const row = await db.get<ExistingCompanyRow>(
      `SELECT * FROM businesses
       WHERE is_duplicate = 0
         AND LOWER(domain) = ?
       LIMIT 1`,
      [norm.domain.toLowerCase()]
    );
    if (row) {
      if (row.country_code && norm.countryCode && row.country_code !== norm.countryCode) {
        return {
          matchType: 'flag_review',
          company: row,
          rule: 'domain_country_conflict',
          confidence: 0.75,
          evidence: { domain: norm.domain, existingCountry: row.country_code, incomingCountry: norm.countryCode }
        };
      }
      return {
        matchType: 'auto_merge',
        company: row,
        rule: 'exact_domain',
        confidence: 0.95,
        evidence: { domain: norm.domain }
      };
    }
  }

  // 3. Normalised name + country (requires supporting signal to auto-merge; otherwise flag for review)
  if (norm.normalizedName) {
    const countryClause = norm.countryCode ? `AND (country_code IS NULL OR country_code = ?)` : '';
    const candidates = await db.all<ExistingCompanyRow[]>(
      `SELECT * FROM businesses
       WHERE is_duplicate = 0
         AND (
           LOWER(COALESCE(normalized_name, '')) = ?
           OR LOWER(name) = ?
         )
         ${countryClause}
       LIMIT 10`,
      norm.countryCode
        ? [norm.normalizedName, norm.name.toLowerCase(), norm.countryCode]
        : [norm.normalizedName, norm.name.toLowerCase()]
    );

    for (const row of candidates) {
      const samePhone = Boolean(
        norm.phoneE164 &&
          (row.main_phone === norm.phoneE164 ||
            (row.phone && row.phone.replace(/\D/g, '').slice(-7) === norm.phoneE164.replace(/\D/g, '').slice(-7)))
      );
      const sameZip = Boolean(norm.zip && row.zip && row.zip.toUpperCase() === norm.zip);
      const sameCityAndAddr = Boolean(
        norm.city &&
          row.city &&
          row.city.toLowerCase() === norm.city.toLowerCase() &&
          norm.normalizedAddress &&
          row.normalized_address &&
          (row.normalized_address.includes(norm.normalizedAddress.slice(0, 18)) ||
            norm.normalizedAddress.includes(row.normalized_address.slice(0, 18)))
      );

      if (samePhone || sameZip || sameCityAndAddr) {
        return {
          matchType: 'auto_merge',
          company: row,
          rule: 'name_country_supporting',
          confidence: 0.9,
          evidence: { normalizedName: norm.normalizedName, samePhone, sameZip, sameCityAndAddr }
        };
      }

      // Name matches without supporting identity signal: DO NOT auto-merge
      return {
        matchType: 'flag_review',
        company: row,
        rule: 'exact_name_without_supporting_signal',
        confidence: 0.65,
        evidence: {
          normalizedName: norm.normalizedName,
          existingName: row.name,
          incomingName: norm.name,
          existingCountry: row.country_code || row.country,
          incomingCountry: norm.countryCode || norm.country
        }
      };
    }

    // Fuzzy token check within same country using first-token prefix narrowing (avoids full-table scans)
    if (norm.nameTokens.length >= 2 && norm.countryCode) {
      const firstToken = norm.nameTokens[0];
      if (firstToken.length >= 3) {
        const fuzzyCandidates = await db.all<ExistingCompanyRow[]>(
          `SELECT * FROM businesses
           WHERE is_duplicate = 0
             AND country_code = ?
             AND LOWER(normalized_name) LIKE ?
           LIMIT 15`,
          [norm.countryCode, `%${firstToken}%`]
        );
        for (const row of fuzzyCandidates) {
          const rowTokens = normalizeCompanyName(row.normalized_name || row.name).tokens;
          const sim = tokenJaccardSimilarity(norm.nameTokens, rowTokens);
          const minTokens = Math.min(norm.nameTokens.length, rowTokens.length);
          if (sim >= 0.8 || (minTokens >= 2 && sim >= 0.65)) {
            return {
              matchType: 'flag_review',
              company: row,
              rule: 'similar_name_only',
              confidence: Number(sim.toFixed(2)),
              evidence: {
                similarity: Number(sim.toFixed(2)),
                existingName: row.name,
                incomingName: norm.name,
                countryCode: norm.countryCode
              }
            };
          }
        }
      }
    }
  }

  // 4. Shared E.164 phone number with different company name -> flag for review rather than merging
  if (norm.phoneE164) {
    const phoneRow = await db.get<ExistingCompanyRow>(
      `SELECT * FROM businesses
       WHERE is_duplicate = 0
         AND (main_phone = ? OR phone = ?)
       LIMIT 1`,
      [norm.phoneE164, norm.phoneE164]
    );
    if (phoneRow) {
      const rowNorm = normalizeCompanyName(phoneRow.normalized_name || phoneRow.name);
      const sim = tokenJaccardSimilarity(norm.nameTokens, rowNorm.tokens);
      if (sim < 0.6) {
        return {
          matchType: 'flag_review',
          company: phoneRow,
          rule: 'shared_phone_different_name',
          confidence: 0.55,
          evidence: {
            phone: norm.phoneE164,
            existingName: phoneRow.name,
            incomingName: norm.name
          }
        };
      }
    }
  }

  return { matchType: 'none' };
}

export async function previewCandidate(
  db: Database,
  input: CandidateInput
): Promise<NormalizedPreviewRecord> {
  const norm = normalizeCandidate(input);
  const match = await findIdentityMatch(db, norm);

  return {
    externalId: input.externalId,
    sourceCode: input.sourceCode,
    name: norm.name,
    normalizedName: norm.normalizedName,
    registrationNumber: norm.registrationNumber,
    country: norm.country,
    countryCode: norm.countryCode,
    industryRaw: norm.industryRaw,
    industryNormalized: norm.industryNormalized,
    website: norm.website,
    domain: norm.domain,
    email: norm.email,
    emailValid: norm.emailValid,
    phone: norm.phoneE164 || norm.phone,
    phoneValid: norm.phoneValid,
    address: norm.address,
    addressType: norm.addressType,
    potentialMatchCompanyId: match.company?.id,
    potentialMatchRule: match.rule,
    wouldAutoMerge: match.matchType === 'auto_merge'
  };
}

async function upsertContactPoint(
  db: Database,
  companyId: number,
  pointType: 'general_email' | 'main_phone',
  value: string,
  normalizedValue: string | undefined,
  sourceUrl: string | undefined,
  sourceCode: string,
  validationStatus: string
): Promise<void> {
  await db.run(
    `INSERT INTO contact_points
      (company_id, point_type, value, normalized_value, source_url, extraction_method, validation_status)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (company_id, point_type, LOWER(value)) DO NOTHING`,
    [companyId, pointType, value, normalizedValue || value, sourceUrl || null, `source:${sourceCode}`, validationStatus]
  );
}

export async function ingestCandidate(
  db: Database,
  sourceId: number,
  input: CandidateInput
): Promise<IngestOutcome> {
  const norm = normalizeCandidate(input);
  const retrievedAt = input.retrievedAt || new Date().toISOString();
  const sicText = norm.sicCodes.length > 0 ? norm.sicCodes.join(',') : null;

  // Check if this exact source record was already imported (incremental update support)
  const existingSourceRec = await db.get<{ id: number; company_id: number | null; record_hash: string | null }>(
    `SELECT id, company_id, record_hash FROM source_records WHERE source_id = ? AND external_id = ?`,
    [sourceId, input.externalId]
  );

  if (existingSourceRec && existingSourceRec.company_id) {
    if (input.recordHash && existingSourceRec.record_hash === input.recordHash) {
      return {
        action: 'skipped_unchanged',
        companyId: existingSourceRec.company_id,
        sourceRecordId: existingSourceRec.id
      };
    }

    await db.run(
      `UPDATE source_records
       SET raw_name = ?, raw_domain = ?, raw_country = ?, raw_industry = ?,
           raw_payload_json = ?, provenance_url = ?, release_id = ?, record_hash = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        norm.name,
        norm.domain || null,
        norm.country || null,
        norm.industryRaw || null,
        JSON.stringify(input.rawPayload),
        input.sourceUrl || null,
        input.releaseId || null,
        input.recordHash || null,
        existingSourceRec.id
      ]
    );
    const mainPhoneVal = norm.phoneE164 || null;
    const rawPhoneVal = norm.phoneE164 || norm.phone || null;
    const mainPhoneExpr = mainPhoneVal
      ? `CASE WHEN primary_source_id = ? THEN ? ELSE COALESCE(NULLIF(main_phone, ''), ?) END`
      : `COALESCE(NULLIF(main_phone, ''), ?)`;
    const phoneExpr = rawPhoneVal
      ? `CASE WHEN primary_source_id = ? THEN ? ELSE COALESCE(NULLIF(phone, ''), ?) END`
      : `COALESCE(NULLIF(phone, ''), ?)`;

    await db.run(
      `UPDATE businesses SET
        website = COALESCE(NULLIF(website, ''), ?),
        domain = COALESCE(NULLIF(domain, ''), ?),
        general_email = COALESCE(NULLIF(general_email, ''), ?),
        email = COALESCE(NULLIF(email, ''), ?),
        main_phone = ${mainPhoneExpr},
        phone = ${phoneExpr},
        latitude = COALESCE(latitude, ?),
        longitude = COALESCE(longitude, ?),
        overture_gers_id = COALESCE(overture_gers_id, ?),
        overture_release_id = COALESCE(?, overture_release_id),
        overture_confidence = COALESCE(?, overture_confidence),
        updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        norm.website || null,
        norm.domain || null,
        norm.email || null,
        norm.email || null,
        ...(mainPhoneVal ? [sourceId, mainPhoneVal, mainPhoneVal] : [null]),
        ...(rawPhoneVal ? [sourceId, rawPhoneVal, rawPhoneVal] : [null]),
        input.latitude ?? null,
        input.longitude ?? null,
        input.overtureGersId || null,
        input.releaseId || null,
        input.confidence ?? null,
        existingSourceRec.company_id
      ]
    );
    return {
      action: 'updated_existing_source',
      companyId: existingSourceRec.company_id,
      sourceRecordId: existingSourceRec.id
    };
  }

  const match = await findIdentityMatch(db, norm);

  let companyId: number;
  let action: IngestOutcome['action'] = 'inserted';
  let mergeDecisionId: number | undefined;

  if (match.matchType === 'auto_merge' && match.company) {
    companyId = match.company.id;
    action = 'merged';

    // Preserve existing non-empty values; only fill missing fields
    await db.run(
      `UPDATE businesses SET
        normalized_name = COALESCE(NULLIF(normalized_name, ''), ?),
        domain = COALESCE(NULLIF(domain, ''), ?),
        website = COALESCE(NULLIF(website, ''), ?),
        registration_number = COALESCE(NULLIF(registration_number, ''), ?),
        country_code = COALESCE(NULLIF(country_code, ''), ?),
        country = COALESCE(NULLIF(country, ''), ?),
        address = COALESCE(NULLIF(address, ''), ?),
        normalized_address = COALESCE(NULLIF(normalized_address, ''), ?),
        city = COALESCE(NULLIF(city, ''), ?),
        state = COALESCE(NULLIF(state, ''), ?),
        zip = COALESCE(NULLIF(zip, ''), ?),
        industry_raw = COALESCE(NULLIF(industry_raw, ''), ?),
        industry_normalized = COALESCE(NULLIF(industry_normalized, ''), ?),
        sic_codes = COALESCE(NULLIF(sic_codes, ''), ?),
        general_email = COALESCE(NULLIF(general_email, ''), ?),
        email = COALESCE(NULLIF(email, ''), ?),
        main_phone = COALESCE(NULLIF(main_phone, ''), ?),
        phone = COALESCE(NULLIF(phone, ''), ?),
        latitude = COALESCE(latitude, ?),
        longitude = COALESCE(longitude, ?),
        overture_gers_id = COALESCE(overture_gers_id, ?),
        overture_release_id = COALESCE(?, overture_release_id),
        overture_confidence = COALESCE(?, overture_confidence),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
      [
        norm.normalizedName || null,
        norm.domain || null,
        norm.website || null,
        norm.registrationNumber || null,
        norm.countryCode || null,
        norm.country || null,
        norm.address || null,
        norm.normalizedAddress || null,
        norm.city || null,
        norm.state || null,
        norm.zip || null,
        norm.industryRaw || null,
        norm.industryNormalized || null,
        sicText,
        norm.email || null,
        norm.email || null,
        norm.phoneE164 || null,
        norm.phoneE164 || norm.phone || null,
        input.latitude ?? null,
        input.longitude ?? null,
        input.overtureGersId || null,
        input.releaseId || null,
        input.confidence ?? null,
        companyId
      ]
    );
  } else {
    // Insert as a distinct company record (even if flagged for review; never auto-merge uncertain matches)
    companyId = await db.insertReturningId(
      `INSERT INTO businesses (
        name, normalized_name, category, industry_raw, industry_normalized, sic_codes,
        registration_number, address, normalized_address, address_type,
        city, state, zip, country, country_code,
        phone, main_phone, email, general_email, website, domain,
        email_verification_status, phone_validation_status,
        qualification_status, primary_source_id, source, source_url, retrieved_at,
        latitude, longitude, overture_gers_id, overture_release_id, overture_confidence
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        norm.name,
        norm.normalizedName || null,
        norm.industryNormalized || norm.industryRaw || null,
        norm.industryRaw || null,
        norm.industryNormalized || null,
        sicText,
        norm.registrationNumber || null,
        norm.address || null,
        norm.normalizedAddress || null,
        norm.addressType,
        norm.city || null,
        norm.state || null,
        norm.zip || null,
        norm.country || null,
        norm.countryCode || null,
        norm.phoneE164 || norm.phone || null,
        norm.phoneE164 || null,
        norm.email || null,
        norm.email || null,
        norm.website || null,
        norm.domain || null,
        norm.email ? 'syntactically_valid' : 'unverified',
        norm.phoneValid ? 'format_valid' : 'unverified',
        'discovered',
        sourceId,
        input.sourceCode,
        input.sourceUrl || null,
        retrievedAt,
        input.latitude ?? null,
        input.longitude ?? null,
        input.overtureGersId || null,
        input.releaseId || null,
        input.confidence ?? null
      ]
    );
  }

  // Record source provenance
  const sourceRecordId = await db.insertReturningId(
    `INSERT INTO source_records (
      source_id, external_id, company_id, raw_name, raw_domain, raw_country, raw_industry, raw_payload_json, provenance_url, release_id, record_hash, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sourceId,
      input.externalId,
      companyId,
      norm.name,
      norm.domain || null,
      norm.country || null,
      norm.industryRaw || null,
      JSON.stringify(input.rawPayload),
      input.sourceUrl || null,
      input.releaseId || null,
      input.recordHash || null,
      retrievedAt
    ]
  );

  // Record contact points when present
  if (norm.email) {
    await upsertContactPoint(
      db,
      companyId,
      'general_email',
      norm.email,
      norm.email,
      input.sourceUrl,
      input.sourceCode,
      'syntactically_valid'
    );
  }
  if (norm.phoneE164) {
    await upsertContactPoint(
      db,
      companyId,
      'main_phone',
      norm.phone || norm.phoneE164,
      norm.phoneE164,
      input.sourceUrl,
      input.sourceCode,
      'format_valid'
    );
  }

  // Record merge decision if auto-merged or flagged for review
  if (match.matchType === 'auto_merge' && match.company) {
    mergeDecisionId = await db.insertReturningId(
      `INSERT INTO merge_decisions (
        surviving_company_id, candidate_company_id, source_record_id, match_rule, confidence, decision_status, evidence_json, decided_by, decided_at
      ) VALUES (?, NULL, ?, ?, ?, 'auto_merged', ?, 'system', CURRENT_TIMESTAMP)`,
      [
        companyId,
        sourceRecordId,
        match.rule || 'auto',
        match.confidence ?? 0.9,
        JSON.stringify(match.evidence || {})
      ]
    );
  } else if (match.matchType === 'flag_review' && match.company) {
    action = 'flagged_review';
    mergeDecisionId = await db.insertReturningId(
      `INSERT INTO merge_decisions (
        surviving_company_id, candidate_company_id, source_record_id, match_rule, confidence, decision_status, evidence_json
      ) VALUES (?, ?, ?, ?, ?, 'pending_review', ?)`,
      [
        match.company.id,
        companyId,
        sourceRecordId,
        match.rule || 'uncertain',
        match.confidence ?? 0.6,
        JSON.stringify(match.evidence || {})
      ]
    );
  }

  return {
    action,
    companyId,
    sourceRecordId,
    mergeDecisionId,
    matchRule: match.rule,
    confidence: match.confidence
  };
}

export async function listMergeReviews(
  db: Database,
  options: { status?: string; page?: number; pageSize?: number } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize || 25));
  const offset = (page - 1) * pageSize;

  const where = options.status ? `WHERE md.decision_status = ?` : '';
  const params = options.status ? [options.status] : [];

  const totalRow = await db.get<{ total: number }>(
    `SELECT COUNT(*) as total FROM merge_decisions md ${where}`,
    params
  );
  const items = await db.all<any[]>(
    `SELECT
       md.*,
       s.name as surviving_name, s.domain as surviving_domain, s.country_code as surviving_country,
       s.main_phone as surviving_phone, s.address as surviving_address, s.registration_number as surviving_reg_no,
       c.name as candidate_name, c.domain as candidate_domain, c.country_code as candidate_country,
       c.main_phone as candidate_phone, c.address as candidate_address, c.registration_number as candidate_reg_no,
       sr.raw_name as source_raw_name, sr.provenance_url as source_provenance_url
     FROM merge_decisions md
     LEFT JOIN businesses s ON s.id = md.surviving_company_id
     LEFT JOIN businesses c ON c.id = md.candidate_company_id
     LEFT JOIN source_records sr ON sr.id = md.source_record_id
     ${where}
     ORDER BY md.id DESC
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

export async function resolveMergeReview(
  db: Database,
  reviewId: number,
  action: 'approve' | 'reject',
  decidedBy: string = 'operator'
): Promise<{ ok: boolean; status: string }> {
  const review = await db.get<any>(`SELECT * FROM merge_decisions WHERE id = ?`, [reviewId]);
  if (!review) {
    throw new Error(`Merge review ${reviewId} not found`);
  }

  if (action === 'reject') {
    await db.run(
      `UPDATE merge_decisions SET decision_status = 'rejected', decided_by = ?, decided_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [decidedBy, reviewId]
    );
    return { ok: true, status: 'rejected' };
  }

  // Approve: merge candidate_company_id into surviving_company_id
  if (review.candidate_company_id && review.surviving_company_id && review.candidate_company_id !== review.surviving_company_id) {
    const candidate = await db.get<any>(`SELECT * FROM businesses WHERE id = ?`, [review.candidate_company_id]);
    if (candidate) {
      await withDbTransaction(db, async (tx) => {
        await tx.run(
          `UPDATE businesses SET
            domain = COALESCE(NULLIF(domain, ''), ?),
            website = COALESCE(NULLIF(website, ''), ?),
            registration_number = COALESCE(NULLIF(registration_number, ''), ?),
            general_email = COALESCE(NULLIF(general_email, ''), ?),
            email = COALESCE(NULLIF(email, ''), ?),
            main_phone = COALESCE(NULLIF(main_phone, ''), ?),
            phone = COALESCE(NULLIF(phone, ''), ?),
            industry_raw = COALESCE(NULLIF(industry_raw, ''), ?),
            industry_normalized = COALESCE(NULLIF(industry_normalized, ''), ?),
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
          [
            candidate.domain,
            candidate.website,
            candidate.registration_number,
            candidate.general_email,
            candidate.email,
            candidate.main_phone,
            candidate.phone,
            candidate.industry_raw,
            candidate.industry_normalized,
            review.surviving_company_id
          ]
        );
        await tx.run(
          `UPDATE businesses SET is_duplicate = 1, merged_into_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [review.surviving_company_id, review.candidate_company_id]
        );
        await tx.run(
          `UPDATE source_records SET company_id = ?, updated_at = CURRENT_TIMESTAMP WHERE company_id = ?`,
          [review.surviving_company_id, review.candidate_company_id]
        );
        await tx.run(
          `UPDATE merge_decisions SET decision_status = 'approved', decided_by = ?, decided_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [decidedBy, reviewId]
        );
      });
    }
  } else {
    await db.run(
      `UPDATE merge_decisions SET decision_status = 'approved', decided_by = ?, decided_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [decidedBy, reviewId]
    );
  }

  return { ok: true, status: 'approved' };
}

export async function getCompanyProvenance(db: Database, companyId: number) {
  const company = await db.get<any>(`SELECT * FROM businesses WHERE id = ?`, [companyId]);
  if (!company) return null;

  const sourceRecords = await db.all<any[]>(
    `SELECT sr.*, ds.code as source_code, ds.name as source_name, ds.license_notice
     FROM source_records sr
     JOIN data_sources ds ON ds.id = sr.source_id
     WHERE sr.company_id = ?
     ORDER BY sr.id DESC`,
    [companyId]
  );

  const contactPoints = await db.all<any[]>(
    `SELECT * FROM contact_points WHERE company_id = ? ORDER BY id DESC`,
    [companyId]
  );

  const mergeDecisions = await db.all<any[]>(
    `SELECT * FROM merge_decisions WHERE surviving_company_id = ? OR candidate_company_id = ? ORDER BY id DESC`,
    [companyId, companyId]
  );

  return {
    company,
    sourceRecords,
    contactPoints,
    mergeDecisions
  };
}
