import dns from 'dns';
import { Database } from 'sqlite';
import {
  classifyEmail,
  isEmailDomainConsistent
} from '../extraction/contact-extractor';
import {
  normalizeCountry,
  normalizeEmail,
  normalizePhone,
  normalizeWebsiteAndDomain
} from '../normalization/normalizer';

export type EmailValidationStatus =
  | 'missing'
  | 'invalid_syntax'
  | 'valid_syntax'
  | 'domain_mx_present'
  | 'externally_verified';

export type PhoneValidationStatus =
  | 'missing'
  | 'invalid_format'
  | 'valid_format'
  | 'country_code_confirmed'
  | 'externally_verified';

export type MxLookupFn = (domain: string) => Promise<boolean>;

export async function defaultMxLookup(domain: string): Promise<boolean> {
  try {
    const records = await Promise.race([
      dns.promises.resolveMx(domain),
      new Promise<never>((_res, rej) => setTimeout(() => rej(new Error('MX timeout')), 3000))
    ]);
    return Array.isArray(records) && records.length > 0;
  } catch {
    return false;
  }
}

export interface QualificationRuleResult {
  rule: string;
  passed: boolean;
  detail: string;
}

export interface QualificationEvaluation {
  companyId: number;
  companyName: string;
  emailStatus: EmailValidationStatus;
  phoneStatus: PhoneValidationStatus;
  mxDomainStatus: 'not_checked' | 'domain_mx_present' | 'mx_missing' | 'externally_verified';
  contactsPresentStatus: 'none' | 'email_only' | 'phone_only' | 'both_present';
  contactsValidStatus: 'none' | 'email_only' | 'phone_only' | 'both_valid';
  qualificationAccepted: boolean;
  qualificationStatus: string;
  externalVerificationStatus: string;
  exclusionReasons: string[];
  explanation: QualificationRuleResult[];
}

export async function evaluateCompanyQualification(
  db: Database,
  companyId: number,
  options: { checkMx?: boolean; mxLookup?: MxLookupFn } = {}
): Promise<QualificationEvaluation> {
  const company = await db.get<any>(`SELECT * FROM businesses WHERE id = ?`, [companyId]);
  if (!company) {
    throw new Error(`Company ${companyId} not found`);
  }

  const exclusionReasons: string[] = [];

  // Check duplicate & unresolved identity review
  const pendingMerge = await db.get<{ c: number }>(
    `SELECT COUNT(*) as c FROM merge_decisions
     WHERE decision_status = 'pending_review'
       AND (surviving_company_id = ? OR candidate_company_id = ?)`,
    [companyId, companyId]
  );
  const isDuplicate = Number(company.is_duplicate || 0) === 1 || Boolean(company.merged_into_id);
  const hasPendingMerge = (pendingMerge?.c || 0) > 0;
  if (isDuplicate) exclusionReasons.push('record_is_duplicate');
  if (hasPendingMerge) exclusionReasons.push('unresolved_identity_review');
  if (Number(company.is_suppressed || 0) === 1) exclusionReasons.push('record_suppressed');

  // Identity check
  const normCountry = normalizeCountry(company.country_code || company.country);
  const effectiveCountryCode = (company.country_code || normCountry.countryCode || '').toUpperCase();
  const hasIdentity = Boolean(company.name && String(company.name).trim());
  const hasCountry = Boolean(effectiveCountryCode || (company.country && String(company.country).trim()));
  if (!hasIdentity) exclusionReasons.push('missing_company_name');
  if (!hasCountry) exclusionReasons.push('missing_country');

  // Official website / source check
  const webNorm = normalizeWebsiteAndDomain(company.website || (company.domain ? `https://${company.domain}` : ''));
  const effectiveDomain = company.domain || (webNorm.valid && !webNorm.isAggregatorDomain ? webNorm.domain : undefined);
  const hasWebsite = Boolean(webNorm.valid && !webNorm.isAggregatorDomain && effectiveDomain);
  const pendingWebsiteCand = await db.get<{ c: number }>(
    `SELECT COUNT(*) as c FROM website_candidates WHERE company_id = ? AND verification_status = 'needs_review'`,
    [companyId]
  );
  const websiteNeedsReview = company.website_discovery_status === 'needs_review' || (pendingWebsiteCand?.c || 0) > 0;
  if (!hasWebsite) exclusionReasons.push('missing_official_website');
  if (websiteNeedsReview) exclusionReasons.push('website_needs_manual_review');

  const sourceRecCount = await db.get<{ c: number }>(
    `SELECT COUNT(*) as c FROM source_records WHERE company_id = ?`,
    [companyId]
  );
  const hasSourceEvidence = (sourceRecCount?.c || 0) > 0 || Boolean(company.source && String(company.source).trim());
  if (!hasSourceEvidence) exclusionReasons.push('missing_source_evidence');

  // Load contact points for company
  const contactPoints = await db.all<any[]>(
    `SELECT * FROM contact_points WHERE company_id = ? ORDER BY is_selected DESC, confidence DESC, id ASC`,
    [companyId]
  );

  const emailPoints = contactPoints.filter((cp) => cp.point_type === 'general_email' && cp.review_status !== 'rejected');
  const phonePoints = contactPoints.filter((cp) => cp.point_type === 'main_phone' && cp.review_status !== 'rejected');

  // Pick best email candidate (preferring accepted general/department over needs_review)
  const sortedEmails = [...emailPoints].sort((a, b) => {
    const aAcc = a.review_status === 'accepted' ? 1 : 0;
    const bAcc = b.review_status === 'accepted' ? 1 : 0;
    if (aAcc !== bAcc) return bAcc - aAcc;
    return (b.confidence || 0) - (a.confidence || 0);
  });

  const bestEmailPoint = sortedEmails[0];
  const rawEmail = bestEmailPoint?.value || company.general_email || company.email || '';

  let emailStatus: EmailValidationStatus = 'missing';
  let mxDomainStatus: QualificationEvaluation['mxDomainStatus'] =
    company.email_verification_status === 'externally_verified'
      ? 'externally_verified'
      : company.email_verification_status === 'domain_mx_present'
        ? 'domain_mx_present'
        : 'not_checked';
  let emailEligible = false;
  let emailDomainConsistent = false;
  let emailHasProvenance = false;

  if (rawEmail && String(rawEmail).trim()) {
    const normEm = normalizeEmail(rawEmail);
    if (!normEm.valid || !normEm.email || !normEm.domain) {
      emailStatus = 'invalid_syntax';
      exclusionReasons.push('email_invalid_syntax');
    } else {
      emailStatus = company.email_verification_status === 'externally_verified'
        ? 'externally_verified'
        : company.email_verification_status === 'domain_mx_present'
          ? 'domain_mx_present'
          : 'valid_syntax';

      const cls = bestEmailPoint?.email_class || classifyEmail(normEm.email).emailClass;
      if (cls !== 'general_business' && cls !== 'department') {
        exclusionReasons.push(`email_class_ineligible:${cls}`);
      } else {
        emailEligible = true;
      }

      const domainMatches = isEmailDomainConsistent(normEm.domain, effectiveDomain);
      const exceptionApproved = Number(bestEmailPoint?.exception_approved || 0) === 1;
      emailDomainConsistent = domainMatches || exceptionApproved;
      if (!emailDomainConsistent) {
        exclusionReasons.push('email_domain_mismatch');
      }

      emailHasProvenance = Boolean(bestEmailPoint?.source_url || company.contact_source_url || company.source_url);
      if (!emailHasProvenance) {
        exclusionReasons.push('email_missing_provenance');
      }

      if (options.checkMx && emailStatus === 'valid_syntax') {
        const mxFn = options.mxLookup || defaultMxLookup;
        const hasMx = await mxFn(normEm.domain);
        if (hasMx) {
          emailStatus = 'domain_mx_present';
          mxDomainStatus = 'domain_mx_present';
        } else {
          mxDomainStatus = 'mx_missing';
        }
        await db.run(
          `INSERT INTO verification_logs (company_id, contact_point_id, channel, provider, status, details_json)
           VALUES (?, ?, 'email', 'dns_mx', ?, ?)`,
          [
            companyId,
            bestEmailPoint?.id || null,
            emailStatus,
            JSON.stringify({ domain: normEm.domain, mxPresent: hasMx, note: 'MX presence does not prove mailbox existence' })
          ]
        );
      }

      if (bestEmailPoint?.id) {
        await db.run(
          `UPDATE contact_points SET validation_status = ?, verified_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [emailStatus, bestEmailPoint.id]
        );
      }
    }
  } else {
    exclusionReasons.push('missing_business_email');
  }

  // Phone evaluation
  const bestPhonePoint = phonePoints[0];
  const rawPhone = bestPhonePoint?.value || company.main_phone || company.phone || '';
  let phoneStatus: PhoneValidationStatus = 'missing';
  let phoneHasProvenance = false;

  if (rawPhone && String(rawPhone).trim()) {
    const normPh = normalizePhone(rawPhone, effectiveCountryCode || undefined);
    if (!normPh.valid || !normPh.e164) {
      phoneStatus = 'invalid_format';
      exclusionReasons.push('phone_invalid_format');
    } else if (company.phone_validation_status === 'externally_verified') {
      phoneStatus = 'externally_verified';
    } else if (
      normPh.countryCode &&
      (!effectiveCountryCode || normPh.countryCode.toUpperCase() === effectiveCountryCode)
    ) {
      phoneStatus = 'country_code_confirmed';
    } else {
      phoneStatus = 'valid_format';
    }

    if (phoneStatus !== 'invalid_format') {
      phoneHasProvenance = Boolean(bestPhonePoint?.source_url || company.contact_source_url || company.source_url);
      if (!phoneHasProvenance) {
        exclusionReasons.push('phone_missing_provenance');
      }
      if (bestPhonePoint?.id) {
        await db.run(
          `UPDATE contact_points SET validation_status = ?, verified_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [phoneStatus, bestPhonePoint.id]
        );
      }
    }
  } else {
    exclusionReasons.push('missing_business_phone');
  }

  const emailPresent = emailStatus !== 'missing';
  const phonePresent = phoneStatus !== 'missing';
  const contactsPresentStatus: QualificationEvaluation['contactsPresentStatus'] =
    emailPresent && phonePresent ? 'both_present' : emailPresent ? 'email_only' : phonePresent ? 'phone_only' : 'none';

  const emailValid = ['valid_syntax', 'domain_mx_present', 'externally_verified'].includes(emailStatus);
  const phoneValid = ['valid_format', 'country_code_confirmed', 'externally_verified'].includes(phoneStatus);
  const contactsValidStatus: QualificationEvaluation['contactsValidStatus'] =
    emailValid && phoneValid ? 'both_valid' : emailValid ? 'email_only' : phoneValid ? 'phone_only' : 'none';

  const hasAcceptedEmail = emailPoints.some((e) => e.review_status === 'accepted' && (e.email_class === 'general_business' || e.email_class === 'department'));
  const hasBlockingContactReview =
    (!hasAcceptedEmail && emailPoints.some((e) => e.review_status === 'needs_review')) ||
    phonePoints.some((p) => p.review_status === 'needs_review');
  if (hasBlockingContactReview) {
    exclusionReasons.push('unresolved_contact_review');
  }

  const qualificationAccepted =
    !isDuplicate &&
    !hasPendingMerge &&
    !hasBlockingContactReview &&
    Number(company.is_suppressed || 0) === 0 &&
    hasIdentity &&
    hasCountry &&
    hasWebsite &&
    !websiteNeedsReview &&
    hasSourceEvidence &&
    emailValid &&
    emailEligible &&
    emailDomainConsistent &&
    emailHasProvenance &&
    phoneValid &&
    phoneHasProvenance;

  const explanation: QualificationRuleResult[] = [
    { rule: '1_company_identity', passed: hasIdentity && Number(company.is_suppressed || 0) === 0, detail: hasIdentity ? 'Company name established and non-suppressed' : 'Missing company name or suppressed' },
    { rule: '2_unique_company', passed: !isDuplicate, detail: isDuplicate ? 'Duplicate record' : 'Unique company record' },
    { rule: '3_country_present', passed: hasCountry, detail: hasCountry ? `Country: ${effectiveCountryCode || company.country}` : 'Country missing' },
    { rule: '4_official_website_or_source', passed: hasWebsite && !websiteNeedsReview && hasSourceEvidence, detail: hasWebsite && hasSourceEvidence ? `Domain: ${effectiveDomain}` : 'Missing official domain or source evidence' },
    { rule: '5_general_email_present', passed: emailPresent && emailEligible, detail: emailPresent ? `Email class eligible: ${emailEligible}` : 'Missing general business email' },
    { rule: '6_email_syntax_valid', passed: emailValid, detail: `Email status: ${emailStatus}` },
    { rule: '7_email_domain_consistent', passed: emailDomainConsistent, detail: emailDomainConsistent ? 'Email domain consistent or exception approved' : 'Email domain does not match company domain' },
    { rule: '8_main_phone_present', passed: phonePresent, detail: phonePresent ? 'Main business phone present' : 'Missing main business phone' },
    { rule: '9_phone_format_valid', passed: phoneValid, detail: `Phone status: ${phoneStatus}` },
    { rule: '10_contact_provenance', passed: emailHasProvenance && phoneHasProvenance, detail: emailHasProvenance && phoneHasProvenance ? 'Both contacts have source URL provenance' : 'Missing source URL provenance for email or phone' },
    { rule: '11_no_unresolved_review', passed: !hasPendingMerge && !websiteNeedsReview && !hasBlockingContactReview, detail: !hasPendingMerge && !websiteNeedsReview && !hasBlockingContactReview ? 'No unresolved identity/website/contact review' : 'Pending manual review' }
  ];

  let qualificationStatus = 'discovered';
  if (isDuplicate || Number(company.is_suppressed || 0) === 1 || (!qualificationAccepted && (emailStatus === 'invalid_syntax' || phoneStatus === 'invalid_format' || exclusionReasons.includes('email_domain_mismatch')))) {
    qualificationStatus = 'rejected';
  } else if (qualificationAccepted) {
    qualificationStatus = 'qualified';
  } else if (hasPendingMerge || websiteNeedsReview || hasBlockingContactReview || emailPoints.some((e) => e.review_status === 'needs_review')) {
    qualificationStatus = 'needs_manual_review';
  } else if (emailValid && phoneValid) {
    qualificationStatus = 'validated';
  } else if (emailPresent && phonePresent) {
    qualificationStatus = 'both_contacts_found';
  } else if (emailPresent) {
    qualificationStatus = 'email_found';
  } else if (phonePresent) {
    qualificationStatus = 'phone_found';
  } else if (hasWebsite) {
    qualificationStatus = 'website_found';
  }

  const externalVerificationStatus =
    emailStatus === 'externally_verified' && phoneStatus === 'externally_verified'
      ? 'verified'
      : emailStatus === 'externally_verified' || phoneStatus === 'externally_verified'
        ? 'partial'
        : 'unverified';

  await db.run(
    `UPDATE businesses SET
      email_verification_status = ?,
      phone_validation_status = ?,
      contacts_present_status = ?,
      contacts_valid_status = ?,
      qualification_accepted = ?,
      qualification_status = ?,
      external_verification_status = ?,
      exclusion_reason = ?,
      qualification_explanation_json = ?,
      qualification_checked_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?`,
    [
      emailStatus,
      phoneStatus,
      contactsPresentStatus,
      contactsValidStatus,
      qualificationAccepted ? 1 : 0,
      qualificationStatus,
      externalVerificationStatus,
      exclusionReasons.length > 0 ? exclusionReasons.join('; ') : null,
      JSON.stringify(explanation),
      companyId
    ]
  );

  return {
    companyId,
    companyName: company.name,
    emailStatus,
    phoneStatus,
    mxDomainStatus,
    contactsPresentStatus,
    contactsValidStatus,
    qualificationAccepted,
    qualificationStatus,
    externalVerificationStatus,
    exclusionReasons,
    explanation
  };
}

export async function evaluateQualificationBatch(
  db: Database,
  options: { companyIds?: number[]; limit?: number; checkMx?: boolean; mxLookup?: MxLookupFn } = {}
): Promise<QualificationEvaluation[]> {
  const limit = Math.min(200, Math.max(1, options.limit || 50));
  const rows = options.companyIds && options.companyIds.length > 0
    ? await db.all<Array<{ id: number }>>(
        `SELECT id FROM businesses WHERE id IN (${options.companyIds.map(() => '?').join(',')})`,
        options.companyIds
      )
    : await db.all<Array<{ id: number }>>(
        `SELECT id FROM businesses ORDER BY id DESC LIMIT ?`,
        [limit]
      );

  const results: QualificationEvaluation[] = [];
  for (const r of rows) {
    results.push(await evaluateCompanyQualification(db, r.id, options));
  }
  return results;
}

export async function listContactCandidates(
  db: Database,
  options: {
    companyId?: number;
    pointType?: string;
    reviewStatus?: string;
    emailClass?: string;
    page?: number;
    pageSize?: number;
  } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize || 25));
  const offset = (page - 1) * pageSize;

  const conds: string[] = [];
  const params: any[] = [];
  if (options.companyId) {
    conds.push('cp.company_id = ?');
    params.push(options.companyId);
  }
  if (options.pointType) {
    conds.push('cp.point_type = ?');
    params.push(options.pointType);
  }
  if (options.reviewStatus) {
    conds.push('cp.review_status = ?');
    params.push(options.reviewStatus);
  }
  if (options.emailClass) {
    conds.push('cp.email_class = ?');
    params.push(options.emailClass);
  }

  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const totalRow = await db.get<{ total: number }>(
    `SELECT COUNT(*) as total FROM contact_points cp ${where}`,
    params
  );
  const items = await db.all<any[]>(
    `SELECT cp.*, b.name as company_name, b.domain as company_domain, b.country_code
     FROM contact_points cp
     JOIN businesses b ON b.id = cp.company_id
     ${where}
     ORDER BY cp.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );

  const total = totalRow?.total || 0;
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

export async function resolveContactCandidate(
  db: Database,
  contactPointId: number,
  action: 'accept' | 'reject',
  exceptionReason?: string
): Promise<{ ok: boolean; status: string }> {
  const cp = await db.get<any>(`SELECT * FROM contact_points WHERE id = ?`, [contactPointId]);
  if (!cp) throw new Error(`Contact candidate ${contactPointId} not found`);

  if (action === 'reject') {
    await db.run(
      `UPDATE contact_points SET review_status = 'rejected', is_selected = 0 WHERE id = ?`,
      [contactPointId]
    );
    await evaluateCompanyQualification(db, cp.company_id);
    return { ok: true, status: 'rejected' };
  }

  await db.exec('BEGIN IMMEDIATE');
  try {
    await db.run(
      `UPDATE contact_points SET is_selected = 0 WHERE company_id = ? AND point_type = ?`,
      [cp.company_id, cp.point_type]
    );
    const approveException = cp.domain_consistent === 0 ? 1 : Number(cp.exception_approved || 0);
    const excText = approveException ? (exceptionReason || 'Documented exception approved by operator') : cp.exception_reason;
    await db.run(
      `UPDATE contact_points SET review_status = 'accepted', is_selected = 1, exception_approved = ?, exception_reason = ? WHERE id = ?`,
      [approveException, excText || null, contactPointId]
    );
    if (cp.point_type === 'general_email') {
      await db.run(
        `UPDATE businesses SET general_email = ?, email = ?, contact_source_url = COALESCE(?, contact_source_url), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [cp.value, cp.value, cp.source_url, cp.company_id]
      );
    } else if (cp.point_type === 'main_phone') {
      await db.run(
        `UPDATE businesses SET main_phone = ?, phone = ?, contact_source_url = COALESCE(?, contact_source_url), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [cp.normalized_value || cp.value, cp.normalized_value || cp.value, cp.source_url, cp.company_id]
      );
    }
    await db.exec('COMMIT');
  } catch (err) {
    await db.exec('ROLLBACK').catch(() => {});
    throw err;
  }

  await evaluateCompanyQualification(db, cp.company_id);
  return { ok: true, status: 'accepted' };
}

export async function listQualificationResults(
  db: Database,
  options: { status?: string; missingOnly?: boolean; page?: number; pageSize?: number } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize || 25));
  const offset = (page - 1) * pageSize;

  const conds: string[] = ['COALESCE(is_duplicate, 0) = 0'];
  const params: any[] = [];
  if (options.status) {
    conds.push('qualification_status = ?');
    params.push(options.status);
  }
  if (options.missingOnly) {
    conds.push("COALESCE(contacts_present_status, 'none') != 'both_present'");
  }
  const where = `WHERE ${conds.join(' AND ')}`;

  const totalRow = await db.get<{ total: number }>(
    `SELECT COUNT(*) as total FROM businesses ${where}`,
    params
  );
  const items = await db.all<any[]>(
    `SELECT id, name, domain, website, country_code, country, general_email, email,
            main_phone, phone, website_discovery_status, email_verification_status,
            phone_validation_status, contacts_present_status, contacts_valid_status,
            qualification_accepted, qualification_status, external_verification_status,
            exclusion_reason, contact_source_url, qualification_checked_at
     FROM businesses
     ${where}
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );

  const summary = await db.get<any>(
    `SELECT
       COUNT(*) as total_unique,
       SUM(CASE WHEN COALESCE(website_discovery_status, 'pending') IN ('pending', 'needs_review') THEN 1 ELSE 0 END) as awaiting_discovery,
       SUM(CASE WHEN website IS NOT NULL AND website != '' THEN 1 ELSE 0 END) as websites_present,
       SUM(CASE WHEN COALESCE(general_email, email, '') != '' THEN 1 ELSE 0 END) as emails_present,
       SUM(CASE WHEN COALESCE(main_phone, phone, '') != '' THEN 1 ELSE 0 END) as phones_present,
       SUM(CASE WHEN qualification_accepted = 1 THEN 1 ELSE 0 END) as qualified_count
     FROM businesses
     WHERE COALESCE(is_duplicate, 0) = 0`
  );

  const total = totalRow?.total || 0;
  return {
    items,
    summary,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize))
  };
}

