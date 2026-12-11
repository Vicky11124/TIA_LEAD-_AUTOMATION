import axios from 'axios';
import crypto from 'crypto';
import { parseCsvText, streamCsvFile } from '../utils/csv-parser';
import {
  ConnectorCandidate,
  ConnectorError,
  ConnectorImportOptions,
  ConnectorImportResult,
  ConnectorMetadata,
  SourceConnector
} from './types';

export interface CompaniesHouseFetchOptions extends ConnectorImportOptions {
  releaseId?: string;
  apiKey?: string;
  maxRetries?: number;
  retryDelayMs?: number;
  apiDelayMs?: number;
}

const DEFAULT_BASE_URL = 'https://api.company-information.service.gov.uk';

const INDUSTRY_TO_UK_SIC: Record<string, string[]> = {
  retail: ['47110', '47190', '47510', '47710', '47910'],
  hospitality: ['55100', '55201', '56101', '56102', '56301', '56302'],
  financial_services: ['64110', '64191', '64205', '64999', '65110', '66190', '66220'],
  estate_agents: ['68100', '68201', '68202', '68209', '68310', '68320'],
  law_firms: ['69101', '69102', '69109'],
  accounting: ['69201', '69202', '69203'],
  construction: ['41201', '41202', '43210', '43220'],
  technology: ['62012', '62020', '62090'],
  healthcare: ['86101', '86210', '86230']
};

export function getCompaniesHouseApiBaseUrl(): string {
  const configured = (process.env.COMPANIES_HOUSE_API_BASE_URL || '').trim();
  return (configured || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

export function getCompaniesHouseApiKey(overrideKey?: string): string {
  return (overrideKey !== undefined ? overrideKey : process.env.COMPANIES_HOUSE_API_KEY || '').trim();
}

export function buildCompaniesHouseAuthHeader(apiKey: string): string {
  return `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
}

export function resolveCompaniesHouseSicCodes(
  industryFilter?: string,
  explicitSicCodes?: string[]
): string[] {
  if (Array.isArray(explicitSicCodes) && explicitSicCodes.length > 0) {
    return explicitSicCodes
      .map((s) => String(s).trim())
      .filter((s) => /^\d{4,5}$/.test(s));
  }
  if (!industryFilter || !industryFilter.trim()) return [];
  return INDUSTRY_TO_UK_SIC[industryFilter.trim().toLowerCase()] || [];
}

function computeChRecordHash(obj: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryDelayMs(headers: Record<string, any> | undefined, attempt: number, baseMs: number): number {
  const retryAfter = headers?.['retry-after'];
  if (retryAfter !== undefined) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(30_000, Math.round(secs * 1000));
    }
  }
  const reset = headers?.['x-ratelimit-reset'];
  if (reset !== undefined) {
    const resetEpochSec = Number(reset);
    if (Number.isFinite(resetEpochSec)) {
      const waitMs = Math.max(0, resetEpochSec * 1000 - Date.now());
      if (waitMs > 0 && waitMs <= 30_000) return waitMs;
    }
  }
  return Math.min(15_000, baseMs * Math.pow(2, attempt));
}

export async function companiesHouseApiGet(
  url: string,
  options: {
    apiKey?: string;
    httpGet?: (url: string, headers?: Record<string, string>) => Promise<any>;
    maxRetries?: number;
    retryDelayMs?: number;
  } = {}
): Promise<{ data: any; rateLimitRemaining?: number }> {
  const apiKey = getCompaniesHouseApiKey(options.apiKey);
  if (!apiKey && !options.httpGet) {
    throw new Error(
      'COMPANIES_HOUSE_API_KEY is not configured; provide a Bulk CSV/ZIP file or set COMPANIES_HOUSE_API_KEY.'
    );
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'TIALeadIntelligence/1.0'
  };
  if (apiKey) {
    headers.Authorization = buildCompaniesHouseAuthHeader(apiKey);
  }

  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(0, options.retryDelayMs ?? 400);

  let lastErr: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (options.httpGet) {
        const data = await options.httpGet(url, headers);
        return { data };
      }

      const res = await axios.get(url, {
        headers,
        timeout: 15_000
      });
      const remainRaw = res.headers?.['x-ratelimit-remain'];
      const rateLimitRemaining = remainRaw !== undefined && Number.isFinite(Number(remainRaw))
        ? Number(remainRaw)
        : undefined;
      return { data: res.data, rateLimitRemaining };
    } catch (err: any) {
      lastErr = err;
      const status = Number(err?.status ?? err?.response?.status ?? 0);

      if (status === 401 || status === 403) {
        throw new Error(`Companies House API authentication failed (HTTP ${status}). Check COMPANIES_HOUSE_API_KEY.`);
      }

      const isTransient =
        status === 429 ||
        (status >= 500 && status <= 599) ||
        ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNABORTED'].includes(String(err?.code || ''));

      if (!isTransient || attempt >= maxRetries) {
        const safeMsg = status
          ? `Companies House API request failed with HTTP ${status}`
          : err?.message || 'Companies House API request failed';
        throw new Error(safeMsg);
      }

      const waitMs = parseRetryDelayMs(err?.response?.headers || err?.headers, attempt, baseDelayMs);
      await sleep(waitMs);
    }
  }

  throw new Error(lastErr?.message || 'Companies House API request failed');
}

function extractSicCode(sicText?: string): string | undefined {
  if (!sicText) return undefined;
  const m = sicText.trim().match(/^(\d{4,5})\b/);
  return m ? m[1] : undefined;
}

function mapCompaniesHouseRow(row: Record<string, string>, retrievedAt: string): ConnectorCandidate | null {
  const name = (row['CompanyName'] || row['company_name'] || row['name'] || '').trim();
  const regNumber = (row[' CompanyNumber'] || row['CompanyNumber'] || row['company_number'] || '').trim();
  if (!name || !regNumber) return null;

  const status = (row['CompanyStatus'] || row['company_status'] || '').trim();
  const addrParts = [
    row['RegAddress.AddressLine1'],
    row['RegAddress.AddressLine2'],
    row['RegAddress.CareOf'],
    row['RegAddress.POBox']
  ]
    .map((s) => (s || '').trim())
    .filter(Boolean);

  const city = (row['RegAddress.PostTown'] || '').trim() || undefined;
  const state = (row['RegAddress.County'] || '').trim() || undefined;
  const zip = (row['RegAddress.PostCode'] || '').trim() || undefined;
  const country = (row['RegAddress.Country'] || 'United Kingdom').trim();

  const sicTexts = [
    row['SICCode.SicText_1'],
    row['SICCode.SicText_2'],
    row['SICCode.SicText_3'],
    row['SICCode.SicText_4']
  ]
    .map((s) => (s || '').trim())
    .filter((s) => s && s !== 'None Supplied');

  const sicCodes = sicTexts.map((t) => extractSicCode(t)).filter((s): s is string => Boolean(s));
  const uri =
    (row['URI'] || '').trim() ||
    `https://find-and-update.company-information.service.gov.uk/company/${encodeURIComponent(regNumber)}`;

  return {
    externalId: regNumber,
    sourceCode: 'companies_house',
    sourceUrl: uri,
    retrievedAt,
    name,
    registrationNumber: regNumber,
    companyStatus: status || undefined,
    categoryRaw: sicTexts[0] || undefined,
    sicCodes,
    sicMappingType: 'sic_uk',
    address: addrParts.join(', ') || undefined,
    city,
    state,
    zip,
    country,
    countryCode: 'GB',
    addressType: 'registered_office', // Explicitly never treated as verified trading location
    recordHash: computeChRecordHash({ name, regNumber, status, addrParts, city, zip, sicCodes }),
    rawPayload: { ...row }
  };
}

function mapCompaniesHouseApiItem(
  item: any,
  retrievedAt: string,
  releaseId?: string
): ConnectorCandidate | null {
  const regNumber = String(item?.company_number || '').trim();
  const name = String(item?.company_name || item?.title || '').trim();
  if (!regNumber || !name) return null;

  const addr = item?.registered_office_address || item?.address || {};
  const addrParts = [addr.premises, addr.address_line_1, addr.address_line_2]
    .map((s) => (s ? String(s).trim() : ''))
    .filter(Boolean);

  const sicCodes = Array.isArray(item?.sic_codes)
    ? item.sic_codes.map((s: any) => String(s).trim()).filter(Boolean)
    : [];

  const profileHref = item?.links?.company_profile || item?.links?.self;
  const sourceUrl = profileHref && String(profileHref).startsWith('http')
    ? String(profileHref)
    : `https://find-and-update.company-information.service.gov.uk/company/${encodeURIComponent(regNumber)}`;

  const status = item?.company_status ? String(item.company_status).trim() : undefined;
  const city = addr.locality ? String(addr.locality).trim() : undefined;
  const state = addr.region ? String(addr.region).trim() : undefined;
  const zip = addr.postal_code ? String(addr.postal_code).trim() : undefined;
  const country = addr.country ? String(addr.country).trim() : 'United Kingdom';

  return {
    externalId: regNumber,
    sourceCode: 'companies_house',
    sourceUrl,
    retrievedAt,
    name,
    registrationNumber: regNumber,
    companyStatus: status,
    categoryRaw: sicCodes.length > 0 ? sicCodes.join(',') : (item?.company_type ? String(item.company_type) : undefined),
    sicCodes,
    sicMappingType: 'sic_uk',
    address: addrParts.join(', ') || undefined,
    city,
    state,
    zip,
    country,
    countryCode: 'GB',
    addressType: 'registered_office',
    releaseId,
    recordHash: computeChRecordHash({
      regNumber,
      name,
      status,
      sicCodes,
      address: addrParts,
      city,
      zip,
      dateOfCreation: item?.date_of_creation || null
    }),
    rawPayload: item
  };
}

export async function probeCompaniesHouseApiFeed(options: {
  apiKey?: string;
  industryFilter?: string;
  sicCodes?: string[];
  incorporatedFrom?: string;
  httpGet?: (url: string, headers?: Record<string, string>) => Promise<any>;
  maxRetries?: number;
  retryDelayMs?: number;
} = {}): Promise<{
  totalHits: number;
  latestCompanyNumber: string | null;
  latestCompanyName: string | null;
  latestDateOfCreation: string | null;
  sicCodes: string[];
  rateLimitRemaining?: number;
  endpointUrl: string;
}> {
  const baseUrl = getCompaniesHouseApiBaseUrl();
  const sicCodes = resolveCompaniesHouseSicCodes(options.industryFilter, options.sicCodes);
  const qs = new URLSearchParams({
    company_status: 'active',
    size: '1',
    start_index: '0'
  });
  if (sicCodes.length > 0) qs.set('sic_codes', sicCodes.join(','));
  if (options.incorporatedFrom) qs.set('incorporated_from', options.incorporatedFrom);

  const url = `${baseUrl}/advanced-search/companies?${qs.toString()}`;
  const { data, rateLimitRemaining } = await companiesHouseApiGet(url, {
    apiKey: options.apiKey,
    httpGet: options.httpGet,
    maxRetries: options.maxRetries ?? 2,
    retryDelayMs: options.retryDelayMs ?? 300
  });

  const items = Array.isArray(data?.items) ? data.items : [];
  const first = items[0];
  return {
    totalHits: Number(data?.hits ?? data?.total_results ?? items.length ?? 0),
    latestCompanyNumber: first?.company_number ? String(first.company_number) : null,
    latestCompanyName: first?.company_name ? String(first.company_name) : null,
    latestDateOfCreation: first?.date_of_creation ? String(first.date_of_creation) : null,
    sicCodes,
    rateLimitRemaining,
    endpointUrl: url
  };
}

export class CompaniesHouseConnector implements SourceConnector {
  getMetadata(): ConnectorMetadata {
    return {
      code: 'companies_house',
      name: 'Companies House (UK)',
      sourceType: 'registry',
      supportedCountries: ['GB'],
      supportedIndustries: [
        'retail',
        'hospitality',
        'financial_services',
        'estate_agents',
        'law_firms',
        'accounting',
        'construction',
        'technology',
        'healthcare',
        'other'
      ],
      supportedFields: [
        'name',
        'registrationNumber',
        'companyStatus',
        'registeredOfficeAddress',
        'sicCodes',
        'sourceUrl'
      ],
      limitations: [
        'UK registered companies only (country GB).',
        'Official Companies House API and Bulk dataset do NOT include business email addresses, phone numbers, or official websites.',
        'Addresses are registered office addresses (often accountants or formation agents), not verified trading locations.',
        'Live API rate limit is 600 requests per 5-minute window and requires COMPANIES_HOUSE_API_KEY.'
      ],
      licenseNotice: 'Contains public sector information licensed under the Open Government Licence v3.0.',
      attributionRequirement: 'Attribute Companies House / Crown copyright under OGL v3.0 when redistributing.',
      supportsFileImport: true,
      supportsApiFetch: true,
      acceptedFileExtensions: ['.csv', '.zip', '.gz']
    };
  }

  async fetchBatch(options: CompaniesHouseFetchOptions): Promise<ConnectorImportResult> {
    const retrievedAt = new Date().toISOString();
    const errors: ConnectorError[] = [];
    const collected: ConnectorCandidate[] = [];
    const offset = Math.max(0, parseInt(options.cursor || '0', 10) || 0);
    const limit = options.limit && options.limit > 0 ? options.limit : 500;

    if (options.filePath) {
      const streamRes = await streamCsvFile(options.filePath, {
        offset,
        limit,
        batchSize: options.batchSize || 200,
        onBatch: async (rows) => {
          const batchCandidates: ConnectorCandidate[] = [];
          for (let i = 0; i < rows.length; i++) {
            try {
              const cand = mapCompaniesHouseRow(rows[i], retrievedAt);
              if (cand) {
                batchCandidates.push(cand);
              } else {
                errors.push({ recordRef: `row:${i}`, message: 'Missing CompanyName or CompanyNumber' });
              }
            } catch (err: any) {
              errors.push({ recordRef: `row:${i}`, message: err?.message || 'Parse error' });
            }
          }
          if (options.onBatch) {
            await options.onBatch(batchCandidates);
          } else {
            collected.push(...batchCandidates);
          }
        }
      });

      return {
        candidates: collected,
        nextCursor: String(streamRes.nextOffset),
        hasMore: streamRes.hasMore,
        totalRead: streamRes.totalRead,
        errors
      };
    }

    if (options.rawContent) {
      const allRows = parseCsvText(options.rawContent);
      const slice = allRows.slice(offset, offset + limit);
      for (let i = 0; i < slice.length; i++) {
        const cand = mapCompaniesHouseRow(slice[i], retrievedAt);
        if (cand) {
          collected.push(cand);
        } else {
          errors.push({ recordRef: `row:${offset + i + 1}`, message: 'Missing CompanyName or CompanyNumber' });
        }
      }
      if (options.onBatch && collected.length > 0) {
        await options.onBatch(collected, String(offset + slice.length));
      }
      return {
        candidates: options.onBatch ? [] : collected,
        nextCursor: String(offset + slice.length),
        hasMore: offset + slice.length < allRows.length,
        totalRead: slice.length,
        errors
      };
    }

    const baseUrl = getCompaniesHouseApiBaseUrl();

    // Basic keyword search compatibility (/search/companies)
    if (options.apiQuery?.query && options.apiQuery.mode !== 'advanced') {
      const url = `${baseUrl}/search/companies?q=${encodeURIComponent(
        options.apiQuery.query
      )}&items_per_page=${Math.min(100, limit)}&start_index=${offset}`;

      const { data } = await companiesHouseApiGet(url, {
        apiKey: options.apiKey,
        httpGet: options.httpGet,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs
      });

      const items = Array.isArray(data?.items) ? data.items : [];
      for (const item of items) {
        const cand = mapCompaniesHouseApiItem(item, retrievedAt, options.releaseId);
        if (cand) collected.push(cand);
      }

      if (options.onBatch && collected.length > 0) {
        await options.onBatch(collected, String(offset + items.length));
      }

      const totalResults = Number(data?.total_results ?? items.length);
      return {
        candidates: options.onBatch ? [] : collected,
        nextCursor: String(offset + items.length),
        hasMore: offset + items.length < totalResults,
        totalRead: items.length,
        errors
      };
    }

    // Official Advanced Search REST API with incremental start_index pagination & checkpoints
    const apiKey = getCompaniesHouseApiKey(options.apiKey);
    if (!apiKey && !options.httpGet) {
      throw new Error(
        'COMPANIES_HOUSE_API_KEY is not configured; set COMPANIES_HOUSE_API_KEY in backend environment variables or supply a Bulk CSV/ZIP file.'
      );
    }

    const pageSize = Math.min(100, Math.max(1, options.batchSize || Math.min(100, limit)));
    const sicCodes = resolveCompaniesHouseSicCodes(options.industryFilter, options.apiQuery?.sicCodes);
    const companyStatus = (options.apiQuery?.companyStatus || 'active').trim().toLowerCase();
    const companyType = options.apiQuery?.companyType?.trim().toLowerCase();

    let currentOffset = offset;
    let totalRead = 0;
    let totalMatched = 0;
    let totalHits = Number.POSITIVE_INFINITY;
    let hasMore = false;
    const apiDelayMs = options.apiDelayMs ?? 250;

    while (totalMatched < limit) {
      const remaining = limit - totalMatched;
      const requestSize = Math.min(pageSize, remaining);
      const qs = new URLSearchParams({
        company_status: companyStatus,
        size: String(requestSize),
        start_index: String(currentOffset)
      });
      if (companyType) qs.set('company_type', companyType);
      if (sicCodes.length > 0) qs.set('sic_codes', sicCodes.join(','));
      if (options.apiQuery?.query) qs.set('company_name_includes', options.apiQuery.query);
      if (options.apiQuery?.incorporatedFrom) qs.set('incorporated_from', options.apiQuery.incorporatedFrom);
      if (options.apiQuery?.incorporatedTo) qs.set('incorporated_to', options.apiQuery.incorporatedTo);

      const url = `${baseUrl}/advanced-search/companies?${qs.toString()}`;
      const { data, rateLimitRemaining } = await companiesHouseApiGet(url, {
        apiKey: options.apiKey,
        httpGet: options.httpGet,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs
      });

      const items = Array.isArray(data?.items) ? data.items : [];
      if (data?.hits !== undefined || data?.total_results !== undefined) {
        totalHits = Number(data?.hits ?? data?.total_results);
      }

      const pageCandidates: ConnectorCandidate[] = [];
      for (let i = 0; i < items.length; i++) {
        try {
          const rawItem = items[i];
          const itemStatus = String(rawItem?.company_status || '').trim().toLowerCase();
          const itemType = String(rawItem?.company_type || '').trim().toLowerCase();
          if (companyStatus && itemStatus && itemStatus !== companyStatus) {
            continue;
          }
          if (companyType && itemType && itemType !== companyType) {
            continue;
          }
          const cand = mapCompaniesHouseApiItem(rawItem, retrievedAt, options.releaseId);
          if (cand) pageCandidates.push(cand);
          else errors.push({ recordRef: `api:${currentOffset + i}`, message: 'Missing company_name or company_number' });
        } catch (err: any) {
          errors.push({ recordRef: `api:${currentOffset + i}`, message: err?.message || 'API mapping error' });
        }
      }

      totalRead += items.length;
      totalMatched += pageCandidates.length;
      currentOffset += items.length;

      if (options.onBatch) {
        if (pageCandidates.length > 0) {
          await options.onBatch(pageCandidates, String(currentOffset));
        }
      } else {
        collected.push(...pageCandidates);
      }

      const exhausted = items.length < requestSize || currentOffset >= totalHits;
      hasMore = !exhausted;
      if (exhausted || items.length === 0 || totalMatched >= limit || totalRead >= limit * 4) {
        break;
      }

      // Gentle throttle; slow down more if API warns low remaining quota in 5-min window
      const throttleMs = rateLimitRemaining !== undefined && rateLimitRemaining < 25
        ? Math.max(apiDelayMs, 2000)
        : apiDelayMs;
      await sleep(throttleMs);
    }

    return {
      candidates: options.onBatch ? [] : collected,
      nextCursor: String(currentOffset),
      hasMore,
      totalRead,
      errors
    };
  }
}
