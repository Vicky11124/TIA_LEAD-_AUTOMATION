import { Database } from 'sqlite';
import { CompaniesHouseConnector } from '../connectors/companies-house';
import { OpenStreetMapConnector } from '../connectors/openstreetmap';
import { SecEdgarConnector } from '../connectors/sec-edgar';
import { WebsiteSeedConnector } from '../connectors/website-seed';
import { DuckDbQueryExecutor, OverturePlacesConnector, resolveOvertureCategoriesForIndustry } from '../connectors/overture-places';
import { ConnectorCandidate, ConnectorImportOptions, ConnectorMetadata, SourceConnector } from '../connectors/types';
import { withDbTransaction } from '../db';
import { ingestCandidate, NormalizedPreviewRecord, previewCandidate } from '../normalization/deduplicator';
import { normalizeCountry } from '../normalization/normalizer';
import { listCountries, listIndustries, resolveIndustry } from './taxonomy-service';

const CONNECTORS: SourceConnector[] = [
  new OverturePlacesConnector(),
  new CompaniesHouseConnector(),
  new OpenStreetMapConnector(),
  new SecEdgarConnector(),
  new WebsiteSeedConnector()
];

const CONNECTOR_MAP = new Map<string, SourceConnector>(
  CONNECTORS.map((c) => [c.getMetadata().code, c])
);

export function getConnector(code: string): SourceConnector | undefined {
  return CONNECTOR_MAP.get(code);
}

export async function listSources(db: Database): Promise<Array<ConnectorMetadata & { id: number; is_enabled: number }>> {
  const dbRows = await db.all<Array<{ id: number; code: string; is_enabled: number }>>(
    `SELECT id, code, is_enabled FROM data_sources`
  );
  const byCode = new Map(dbRows.map((r) => [r.code, r]));

  return CONNECTORS.map((c) => {
    const meta = c.getMetadata();
    const row = byCode.get(meta.code);
    return {
      ...meta,
      id: row?.id ?? 0,
      is_enabled: row?.is_enabled ?? 1
    };
  });
}

async function resolveCandidateWithTaxonomy(
  db: Database,
  cand: ConnectorCandidate
): Promise<ConnectorCandidate> {
  const res = await resolveIndustry(db, {
    sicCodes: cand.sicCodes,
    naicsCodes: cand.naicsCodes,
    osmTags: cand.osmTags,
    rawLabel: cand.categoryRaw,
    sicMappingType: cand.sicMappingType
  });

  return {
    ...cand,
    categoryRaw: res.industryRaw || cand.categoryRaw,
    industryNormalized: res.industryNormalized
  };
}

function passesFilters(
  cand: ConnectorCandidate,
  countryFilter?: string,
  industryFilter?: string,
  enabledCountries?: Set<string>,
  enabledIndustries?: Set<string>
): boolean {
  const normCountry = normalizeCountry(cand.countryCode || cand.country);
  const effectiveCountry = (normCountry.countryCode || cand.countryCode || '').toUpperCase();

  if (countryFilter && countryFilter.trim()) {
    const target = normalizeCountry(countryFilter).countryCode || countryFilter.trim().toUpperCase();
    if (effectiveCountry && effectiveCountry !== target) return false;
    if (!effectiveCountry) return false;
  } else if (enabledCountries && effectiveCountry && !enabledCountries.has(effectiveCountry)) {
    return false;
  }

  const effectiveIndustry = (cand.industryNormalized || 'other').toLowerCase();
  if (industryFilter && industryFilter.trim()) {
    if (effectiveIndustry !== industryFilter.trim().toLowerCase()) return false;
  } else if (enabledIndustries && !enabledIndustries.has(effectiveIndustry)) {
    return false;
  }

  return true;
}

export interface PreviewImportRequest {
  sourceCode: string;
  filePath?: string;
  rawContent?: string;
  countryFilter?: string;
  industryFilter?: string;
  limit?: number;
  cursor?: string;
  stacCatalogUrl?: string;
  releaseId?: string;
  categories?: string[];
  queryExecutor?: DuckDbQueryExecutor;
  httpGet?: (url: string, headers?: Record<string, string>) => Promise<any>;
  apiQuery?: ConnectorImportOptions['apiQuery'];
  apiDelayMs?: number;
  retryDelayMs?: number;
}

export async function previewSourceImport(
  db: Database,
  req: PreviewImportRequest
): Promise<{
  source: ConnectorMetadata;
  items: NormalizedPreviewRecord[];
  totalRead: number;
  hasMore: boolean;
  nextCursor?: string;
  errors: Array<{ recordRef: string; message: string }>;
}> {
  const connector = getConnector(req.sourceCode);
  if (!connector) {
    throw new Error(`Unknown source connector: ${req.sourceCode}`);
  }

  const limit = Math.min(100, Math.max(1, req.limit || 25));
  const resolvedCategories = req.categories && req.categories.length > 0
    ? req.categories
    : resolveOvertureCategoriesForIndustry(req.industryFilter);
  const batchRes = await (connector as any).fetchBatch({
    filePath: req.filePath,
    rawContent: req.rawContent,
    countryFilter: req.countryFilter,
    industryFilter: req.industryFilter,
    cursor: req.cursor,
    limit,
    stacCatalogUrl: req.stacCatalogUrl,
    releaseId: req.releaseId,
    categories: resolvedCategories,
    queryExecutor: req.queryExecutor,
    httpGet: req.httpGet,
    apiQuery: req.apiQuery,
    apiDelayMs: req.apiDelayMs,
    retryDelayMs: req.retryDelayMs
  });

  const items: NormalizedPreviewRecord[] = [];
  for (const cand of batchRes.candidates) {
    const resolved = await resolveCandidateWithTaxonomy(db, cand);
    if (!passesFilters(resolved, req.countryFilter, req.industryFilter)) continue;
    items.push(await previewCandidate(db, resolved));
  }

  return {
    source: connector.getMetadata(),
    items,
    totalRead: batchRes.totalRead,
    hasMore: batchRes.hasMore,
    nextCursor: batchRes.nextCursor,
    errors: batchRes.errors
  };
}

export interface RunImportRequest {
  sourceCode: string;
  filePath?: string;
  rawContent?: string;
  countryFilter?: string;
  industryFilter?: string;
  limit?: number;
  batchSize?: number;
  cursor?: string;
  stacCatalogUrl?: string;
  releaseId?: string;
  categories?: string[];
  queryExecutor?: DuckDbQueryExecutor;
  httpGet?: (url: string, headers?: Record<string, string>) => Promise<any>;
  apiQuery?: ConnectorImportOptions['apiQuery'];
  apiDelayMs?: number;
  retryDelayMs?: number;
}

export async function runSourceImport(db: Database, req: RunImportRequest) {
  const connector = getConnector(req.sourceCode);
  if (!connector) {
    throw new Error(`Unknown source connector: ${req.sourceCode}`);
  }

  const sourceRow = await db.get<{ id: number; is_enabled: number }>(
    `SELECT id, is_enabled FROM data_sources WHERE code = ?`,
    [req.sourceCode]
  );
  if (!sourceRow) {
    throw new Error(`Source ${req.sourceCode} is not registered in data_sources`);
  }
  if (!sourceRow.is_enabled) {
    throw new Error(`Source ${req.sourceCode} is currently disabled`);
  }

  const enabledCountries = new Set((await listCountries(db, { enabledOnly: true })).map((c) => c.code.toUpperCase()));
  const enabledIndustries = new Set((await listIndustries(db, { enabledOnly: true })).map((i) => i.code.toLowerCase()));

  const importMode = req.filePath ? 'file' : (req.rawContent ? 'preview' : 'api');
  const insertImport = await db.run(
    `INSERT INTO source_imports (source_id, import_mode, file_path, country_filter, industry_filter, status, cursor_checkpoint, started_at)
     VALUES (?, ?, ?, ?, ?, 'running', ?, CURRENT_TIMESTAMP)`,
    [sourceRow.id, importMode, req.filePath || null, req.countryFilter || null, req.industryFilter || null, req.cursor || null]
  );
  const importId = insertImport.lastID!;

  let recordsRead = 0;
  let recordsImported = 0;
  let recordsMerged = 0;
  let recordsFlaggedReview = 0;
  let recordsSkipped = 0;
  const touchedCompanyIds = new Set<number>();
  const insertedCompanyIds = new Set<number>();
  const createdSourceRecordIds = new Set<number>();
  const allErrors: Array<{ recordRef: string; message: string }> = [];

  try {
    const resolvedCategories = req.categories && req.categories.length > 0
      ? req.categories
      : resolveOvertureCategoriesForIndustry(req.industryFilter);

    const res = await (connector as any).fetchBatch({
      filePath: req.filePath,
      rawContent: req.rawContent,
      countryFilter: req.countryFilter,
      industryFilter: req.industryFilter,
      cursor: req.cursor,
      limit: req.limit && req.limit > 0 ? req.limit : 1000,
      batchSize: Math.min(500, Math.max(10, req.batchSize || 200)),
      stacCatalogUrl: req.stacCatalogUrl,
      releaseId: req.releaseId,
      categories: resolvedCategories,
      queryExecutor: req.queryExecutor,
      httpGet: req.httpGet,
      apiQuery: req.apiQuery,
      apiDelayMs: req.apiDelayMs,
      retryDelayMs: req.retryDelayMs,
      onBatch: async (candidates: ConnectorCandidate[], nextCursor?: string) => {
        await withDbTransaction(db, async () => {
          for (const cand of candidates) {
            recordsRead++;
            const resolved = await resolveCandidateWithTaxonomy(db, cand);
            if (!passesFilters(resolved, req.countryFilter, req.industryFilter, enabledCountries, enabledIndustries)) {
              recordsSkipped++;
              continue;
            }
            const outcome = await ingestCandidate(db, sourceRow.id, resolved);
            touchedCompanyIds.add(outcome.companyId);
            if (outcome.action === 'inserted') {
              recordsImported++;
              insertedCompanyIds.add(outcome.companyId);
              createdSourceRecordIds.add(outcome.sourceRecordId);
            } else if (outcome.action === 'merged') {
              recordsMerged++;
              createdSourceRecordIds.add(outcome.sourceRecordId);
            } else if (outcome.action === 'updated_existing_source') {
              recordsMerged++;
            } else if (outcome.action === 'flagged_review') {
              recordsFlaggedReview++;
              insertedCompanyIds.add(outcome.companyId);
              createdSourceRecordIds.add(outcome.sourceRecordId);
            } else if (outcome.action === 'skipped_unchanged') {
              recordsSkipped++;
            }
          }
          await db.run(
            `UPDATE source_imports
             SET cursor_checkpoint = ?, records_read = ?, records_imported = ?, records_merged = ?,
                 records_flagged_review = ?, records_skipped = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [nextCursor || null, recordsRead, recordsImported, recordsMerged, recordsFlaggedReview, recordsSkipped, importId]
          );
        });
      }
    });

    allErrors.push(...res.errors);

    await db.run(
      `UPDATE source_imports
       SET status = 'completed',
           cursor_checkpoint = ?,
           records_read = ?,
           records_imported = ?,
           records_merged = ?,
           records_flagged_review = ?,
           records_skipped = ?,
           error_count = ?,
           errors_json = ?,
           completed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        res.nextCursor || null,
        recordsRead || res.totalRead,
        recordsImported,
        recordsMerged,
        recordsFlaggedReview,
        recordsSkipped,
        allErrors.length,
        JSON.stringify(allErrors.slice(0, 100)),
        importId
      ]
    );

    return {
      importId,
      sourceCode: req.sourceCode,
      status: 'completed',
      recordsRead: recordsRead || res.totalRead,
      recordsImported,
      recordsMerged,
      recordsFlaggedReview,
      recordsSkipped,
      touchedCompanyIds: Array.from(touchedCompanyIds),
      insertedCompanyIds: Array.from(insertedCompanyIds),
      createdSourceRecordIds: Array.from(createdSourceRecordIds),
      errorCount: allErrors.length,
      errors: allErrors.slice(0, 50),
      hasMore: res.hasMore,
      nextCursor: res.nextCursor
    };
  } catch (err: any) {
    const message = err?.message || 'Import failed';
    await db.run(
      `UPDATE source_imports
       SET status = 'failed',
           records_read = ?,
           records_imported = ?,
           records_merged = ?,
           records_flagged_review = ?,
           records_skipped = ?,
           error_count = ?,
           errors_json = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        recordsRead,
        recordsImported,
        recordsMerged,
        recordsFlaggedReview,
        recordsSkipped,
        allErrors.length + 1,
        JSON.stringify([...allErrors.slice(0, 99), { recordRef: 'import', message }]),
        importId
      ]
    );
    throw err;
  }
}

export async function listSourceImports(
  db: Database,
  options: { page?: number; pageSize?: number } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize || 20));
  const offset = (page - 1) * pageSize;

  const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM source_imports`);
  const items = await db.all<any[]>(
    `SELECT si.*, ds.code as source_code, ds.name as source_name
     FROM source_imports si
     JOIN data_sources ds ON ds.id = si.source_id
     ORDER BY si.id DESC
     LIMIT ? OFFSET ?`,
    [pageSize, offset]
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
