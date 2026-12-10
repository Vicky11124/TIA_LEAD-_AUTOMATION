import { Writable } from 'stream';
import { Database } from 'sqlite';
import { getQualityControlSummary } from './quality-control';
import { getDashboardAnalytics } from './analytics-service';

export type ExportDatasetType =
  | 'qualified'
  | 'all'
  | 'rejected'
  | 'pending_review'
  | 'qc_report'
  | 'processing_summary';

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  const str = String(value);
  return `"${str.replace(/"/g, '""')}"`;
}

const COMPANY_CSV_HEADERS = [
  'ID',
  'Company Name',
  'Domain',
  'Website',
  'General Business Email',
  'Main Business Phone',
  'Country Code',
  'Country',
  'Industry',
  'Industry Raw',
  'Address',
  'Address Type',
  'Registration Number',
  'LinkedIn URL',
  'Qualification Status',
  'Qualification Accepted',
  'Email Verification Status',
  'Phone Validation Status',
  'External Verification Status',
  'Exclusion Reason',
  'Contact Source URL',
  'Source',
  'Source URL',
  'Retrieved At'
];

function formatCompanyCsvRow(r: any): string {
  return [
    escapeCsvCell(r.id),
    escapeCsvCell(r.name),
    escapeCsvCell(r.domain || ''),
    escapeCsvCell(r.website || ''),
    escapeCsvCell(r.general_email || r.email || ''),
    escapeCsvCell(r.main_phone || r.phone || ''),
    escapeCsvCell(r.country_code || ''),
    escapeCsvCell(r.country || ''),
    escapeCsvCell(r.industry_normalized || r.category || ''),
    escapeCsvCell(r.industry_raw || ''),
    escapeCsvCell(r.address || ''),
    escapeCsvCell(r.address_type || 'unknown'),
    escapeCsvCell(r.registration_number || ''),
    escapeCsvCell(r.linkedin_url || ''),
    escapeCsvCell(r.qualification_status || ''),
    escapeCsvCell(Number(r.qualification_accepted || 0) === 1 ? 'Yes' : 'No'),
    escapeCsvCell(r.email_verification_status || 'unverified'),
    escapeCsvCell(r.phone_validation_status || 'unverified'),
    escapeCsvCell(r.external_verification_status || 'unverified'),
    escapeCsvCell(r.exclusion_reason || ''),
    escapeCsvCell(r.contact_source_url || ''),
    escapeCsvCell(r.source || ''),
    escapeCsvCell(r.source_url || ''),
    escapeCsvCell(r.retrieved_at || r.created_at || '')
  ].join(',');
}

function getWhereForDataset(type: ExportDatasetType, countryFilter?: string, industryFilter?: string): { where: string; params: any[] } {
  const conds: string[] = [];
  const params: any[] = [];

  if (type === 'qualified') {
    conds.push('COALESCE(is_duplicate, 0) = 0');
    conds.push('qualification_accepted = 1');
  } else if (type === 'all') {
    conds.push('COALESCE(is_duplicate, 0) = 0');
  } else if (type === 'rejected') {
    conds.push("(qualification_status = 'rejected' OR (qualification_accepted = 0 AND COALESCE(exclusion_reason, '') != ''))");
  } else if (type === 'pending_review') {
    conds.push("COALESCE(is_duplicate, 0) = 0 AND qualification_status = 'needs_manual_review'");
  }

  if (countryFilter && countryFilter.trim()) {
    conds.push('(country_code = ? OR LOWER(country) = ?)');
    params.push(countryFilter.trim().toUpperCase(), countryFilter.trim().toLowerCase());
  }
  if (industryFilter && industryFilter.trim()) {
    conds.push("LOWER(COALESCE(industry_normalized, '')) = ?");
    params.push(industryFilter.trim().toLowerCase());
  }

  return {
    where: conds.length > 0 ? conds.join(' AND ') : '1=1',
    params
  };
}

/**
 * Streams UTF-8 CSV or JSON reports in bounded keyset chunks (O(1) memory) and logs snapshot in export_jobs.
 */
export async function streamExportToWritable(
  db: Database,
  writable: Writable,
  options: {
    type: ExportDatasetType;
    format?: 'csv' | 'json';
    countryFilter?: string;
    industryFilter?: string;
    chunkSize?: number;
  }
): Promise<{ exportJobId: number; totalRows: number }> {
  const format = options.format || (options.type === 'qc_report' || options.type === 'processing_summary' ? 'json' : 'csv');
  const snapshotAt = new Date().toISOString();
  const chunkSize = Math.min(2000, Math.max(50, options.chunkSize || 500));

  const jobRes = await db.run(
    `INSERT INTO export_jobs (export_type, format, filter_json, status)
     VALUES (?, ?, ?, 'running')`,
    [
      options.type,
      format,
      JSON.stringify({
        countryFilter: options.countryFilter || null,
        industryFilter: options.industryFilter || null,
        snapshotAt
      })
    ]
  );
  const exportJobId = jobRes.lastID!;

  try {
    if (options.type === 'qc_report') {
      const qc = await getQualityControlSummary(db);
      if (format === 'csv') {
        writable.write('\uFEFF');
        writable.write(`${['Category', 'Count', 'Snapshot Timestamp'].map(escapeCsvCell).join(',')}\n`);
        for (const [k, v] of Object.entries(qc.counts || {})) {
          writable.write(`${[escapeCsvCell(k), escapeCsvCell(v), escapeCsvCell(snapshotAt)].join(',')}\n`);
        }
        for (const rr of qc.rejectionReasons) {
          writable.write(`${[escapeCsvCell(`rejection_reason:${rr.reason}`), escapeCsvCell(rr.count), escapeCsvCell(snapshotAt)].join(',')}\n`);
        }
        const totalRows = Object.keys(qc.counts || {}).length + qc.rejectionReasons.length;
        await db.run(
          `UPDATE export_jobs SET status = 'completed', total_rows = ?, processed_rows = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [totalRows, totalRows, exportJobId]
        );
        return { exportJobId, totalRows };
      }
      writable.write(JSON.stringify({ snapshotAt, ...qc }, null, 2));
      await db.run(
        `UPDATE export_jobs SET status = 'completed', total_rows = 1, processed_rows = 1, completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [exportJobId]
      );
      return { exportJobId, totalRows: 1 };
    }

    if (options.type === 'processing_summary') {
      const analytics = await getDashboardAnalytics(db);
      if (format === 'csv') {
        writable.write('\uFEFF');
        writable.write(`${['Metric', 'Value', 'Snapshot Timestamp'].map(escapeCsvCell).join(',')}\n`);
        const entries = [
          ...Object.entries(analytics.overview),
          ...Object.entries(analytics.coverage),
          ['total_estimated_spend_usd', analytics.spend.total_estimated_spend_usd]
        ];
        for (const [k, v] of entries) {
          writable.write(`${[escapeCsvCell(k), escapeCsvCell(v), escapeCsvCell(snapshotAt)].join(',')}\n`);
        }
        await db.run(
          `UPDATE export_jobs SET status = 'completed', total_rows = ?, processed_rows = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [entries.length, entries.length, exportJobId]
        );
        return { exportJobId, totalRows: entries.length };
      }
      writable.write(JSON.stringify({ snapshotAt, ...analytics }, null, 2));
      await db.run(
        `UPDATE export_jobs SET status = 'completed', total_rows = 1, processed_rows = 1, completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [exportJobId]
      );
      return { exportJobId, totalRows: 1 };
    }

    // Company dataset CSV streaming via keyset pagination (id > lastId)
    const { where, params } = getWhereForDataset(options.type, options.countryFilter, options.industryFilter);

    // UTF-8 BOM + Header
    writable.write('\uFEFF');
    writable.write(`${COMPANY_CSV_HEADERS.map(escapeCsvCell).join(',')}\n`);

    let lastId = 0;
    let totalRows = 0;

    while (true) {
      const rows = await db.all<any[]>(
        `SELECT * FROM businesses
         WHERE (${where}) AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [...params, lastId, chunkSize]
      );
      if (rows.length === 0) break;

      let chunkStr = '';
      for (const r of rows) {
        chunkStr += `${formatCompanyCsvRow(r)}\n`;
        lastId = r.id;
        totalRows++;
      }
      writable.write(chunkStr);
      if (rows.length < chunkSize) break;
    }

    await db.run(
      `UPDATE export_jobs SET status = 'completed', total_rows = ?, processed_rows = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [totalRows, totalRows, exportJobId]
    );
    return { exportJobId, totalRows };
  } catch (err: any) {
    await db.run(
      `UPDATE export_jobs SET status = 'failed', error_message = ? WHERE id = ?`,
      [err?.message || 'Export failed', exportJobId]
    ).catch(() => {});
    throw err;
  }
}

export async function listExportHistory(db: Database, options: { page?: number; pageSize?: number } = {}) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize || 20));
  const offset = (page - 1) * pageSize;

  const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM export_jobs`);
  const items = await db.all<any[]>(
    `SELECT * FROM export_jobs ORDER BY id DESC LIMIT ? OFFSET ?`,
    [pageSize, offset]
  );
  const total = totalRow?.total || 0;
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

