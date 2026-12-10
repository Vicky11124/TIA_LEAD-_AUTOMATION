import { Database } from 'sqlite';
import { evaluateCompanyQualification } from './validation-qualification';

export type QcReportCategory =
  | 'duplicates'
  | 'missing_email'
  | 'missing_phone'
  | 'invalid_email'
  | 'invalid_phone'
  | 'domain_mismatch'
  | 'missing_provenance'
  | 'pending_review'
  | 'rejected';

const CATEGORY_WHERE_MAP: Record<QcReportCategory, string> = {
  duplicates: 'COALESCE(is_duplicate, 0) = 1 OR merged_into_id IS NOT NULL',
  missing_email: "COALESCE(is_duplicate, 0) = 0 AND COALESCE(general_email, email, '') = ''",
  missing_phone: "COALESCE(is_duplicate, 0) = 0 AND COALESCE(main_phone, phone, '') = ''",
  invalid_email: "COALESCE(is_duplicate, 0) = 0 AND email_verification_status = 'invalid_syntax'",
  invalid_phone: "COALESCE(is_duplicate, 0) = 0 AND phone_validation_status = 'invalid_format'",
  domain_mismatch: "COALESCE(is_duplicate, 0) = 0 AND COALESCE(exclusion_reason, '') LIKE '%email_domain_mismatch%'",
  missing_provenance: "COALESCE(is_duplicate, 0) = 0 AND (COALESCE(exclusion_reason, '') LIKE '%missing_provenance%' OR COALESCE(exclusion_reason, '') LIKE '%missing_source_evidence%')",
  pending_review: "COALESCE(is_duplicate, 0) = 0 AND qualification_status = 'needs_manual_review'",
  rejected: "qualification_status = 'rejected' OR (qualification_accepted = 0 AND COALESCE(exclusion_reason, '') != '')"
};

export async function getQualityControlSummary(db: Database) {
  const counts = await db.get<any>(`
    SELECT
      COUNT(*) as total_records,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 1 OR merged_into_id IS NOT NULL THEN 1 ELSE 0 END) as duplicates,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND COALESCE(general_email, email, '') = '' THEN 1 ELSE 0 END) as missing_email,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND COALESCE(main_phone, phone, '') = '' THEN 1 ELSE 0 END) as missing_phone,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND email_verification_status = 'invalid_syntax' THEN 1 ELSE 0 END) as invalid_email,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND phone_validation_status = 'invalid_format' THEN 1 ELSE 0 END) as invalid_phone,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND COALESCE(exclusion_reason, '') LIKE '%email_domain_mismatch%' THEN 1 ELSE 0 END) as domain_mismatch,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND (COALESCE(exclusion_reason, '') LIKE '%missing_provenance%' OR COALESCE(exclusion_reason, '') LIKE '%missing_source_evidence%') THEN 1 ELSE 0 END) as missing_provenance,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND qualification_status = 'needs_manual_review' THEN 1 ELSE 0 END) as pending_review,
      SUM(CASE WHEN qualification_status = 'rejected' THEN 1 ELSE 0 END) as rejected,
      SUM(CASE WHEN COALESCE(is_duplicate, 0) = 0 AND qualification_accepted = 1 THEN 1 ELSE 0 END) as qualified
    FROM businesses
  `);

  const rejectionReasonsMap = new Map<string, number>();
  // Stream in bounded chunks via OFFSET/LIMIT so memory stays small
  let offset = 0;
  const chunk = 1000;
  while (true) {
    const rows = await db.all<Array<{ exclusion_reason: string | null }>>(
      `SELECT exclusion_reason FROM businesses WHERE COALESCE(exclusion_reason, '') != '' LIMIT ? OFFSET ?`,
      [chunk, offset]
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      const parts = String(r.exclusion_reason || '').split(';').map((s) => s.trim()).filter(Boolean);
      for (const p of parts) {
        rejectionReasonsMap.set(p, (rejectionReasonsMap.get(p) || 0) + 1);
      }
    }
    if (rows.length < chunk) break;
    offset += chunk;
  }

  const rejectionReasons = Array.from(rejectionReasonsMap.entries())
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);

  return {
    counts,
    rejectionReasons
  };
}

export async function getQualityControlReport(
  db: Database,
  options: { category: QcReportCategory; page?: number; pageSize?: number }
) {
  const where = CATEGORY_WHERE_MAP[options.category];
  if (!where) {
    throw new Error(`Invalid QC category: ${options.category}`);
  }

  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize || 25));
  const offset = (page - 1) * pageSize;

  const totalRow = await db.get<{ total: number }>(
    `SELECT COUNT(*) as total FROM businesses WHERE ${where}`
  );
  const items = await db.all<any[]>(
    `SELECT id, name, domain, website, country_code, country,
            COALESCE(general_email, email) as email,
            COALESCE(main_phone, phone) as phone,
            email_verification_status, phone_validation_status,
            contacts_present_status, contacts_valid_status,
            qualification_accepted, qualification_status,
            external_verification_status, exclusion_reason,
            contact_source_url, source_url, is_duplicate, merged_into_id
     FROM businesses
     WHERE ${where}
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [pageSize, offset]
  );

  const total = totalRow?.total || 0;
  return {
    category: options.category,
    items,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize))
  };
}

export async function getCompanyQualificationExplanation(
  db: Database,
  companyId: number,
  reEvaluate: boolean = false
) {
  if (reEvaluate) {
    await evaluateCompanyQualification(db, companyId);
  }
  const company = await db.get<any>(`SELECT * FROM businesses WHERE id = ?`, [companyId]);
  if (!company) throw new Error(`Company ${companyId} not found`);

  let rules: any[] = [];
  if (company.qualification_explanation_json) {
    try {
      rules = JSON.parse(company.qualification_explanation_json);
    } catch { rules = []; }
  }
  if (rules.length === 0) {
    const ev = await evaluateCompanyQualification(db, companyId);
    rules = ev.explanation;
  }

  const contactPoints = await db.all<any[]>(
    `SELECT * FROM contact_points WHERE company_id = ? ORDER BY id DESC`,
    [companyId]
  );
  const mergeDecisions = await db.all<any[]>(
    `SELECT * FROM merge_decisions WHERE surviving_company_id = ? OR candidate_company_id = ? ORDER BY id DESC`,
    [companyId, companyId]
  );
  const verificationLogs = await db.all<any[]>(
    `SELECT * FROM verification_logs WHERE company_id = ? ORDER BY id DESC LIMIT 20`,
    [companyId]
  );

  return {
    companyId: company.id,
    companyName: company.name,
    qualificationAccepted: Number(company.qualification_accepted || 0) === 1,
    qualificationStatus: company.qualification_status,
    contactsPresentStatus: company.contacts_present_status,
    contactsValidStatus: company.contacts_valid_status,
    emailVerificationStatus: company.email_verification_status,
    phoneValidationStatus: company.phone_validation_status,
    externalVerificationStatus: company.external_verification_status,
    exclusionReason: company.exclusion_reason,
    rules,
    contactPoints,
    mergeDecisions,
    verificationLogs
  };
}

