import { parseCsvText, streamCsvFile } from '../utils/csv-parser';
import { normalizeCountry } from '../normalization/normalizer';
import {
  ConnectorCandidate,
  ConnectorError,
  ConnectorImportOptions,
  ConnectorImportResult,
  ConnectorMetadata,
  SourceConnector
} from './types';

function pickField(row: Record<string, string>, keys: string[]): string | undefined {
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(row)) {
    lowerMap.set(k.trim().toLowerCase(), v);
  }
  for (const key of keys) {
    const val = lowerMap.get(key.toLowerCase());
    if (val && val.trim()) return val.trim();
  }
  return undefined;
}

function mapSeedRow(
  row: Record<string, string>,
  index: number,
  retrievedAt: string,
  defaultCountry?: string
): ConnectorCandidate | null {
  const name = pickField(row, ['company_name', 'company', 'name', 'business_name', 'organisation', 'organization']);
  const website = pickField(row, ['website', 'url', 'domain', 'official_website', 'web']);
  if (!name && !website) return null;

  const resolvedName = name || website!;
  const country = pickField(row, ['country', 'country_code', 'nation']) || defaultCountry;
  const email = pickField(row, ['email', 'business_email', 'general_email', 'contact_email']);
  const phone = pickField(row, ['phone', 'telephone', 'main_phone', 'business_phone']);
  const address = pickField(row, ['address', 'street', 'street_address']);
  const city = pickField(row, ['city', 'town', 'locality']);
  const state = pickField(row, ['state', 'county', 'region', 'province']);
  const zip = pickField(row, ['zip', 'postcode', 'postal_code']);
  const industry = pickField(row, ['industry', 'category', 'sector']);
  const regNo = pickField(row, ['registration_number', 'company_number', 'reg_no', 'cik']);
  const sourceUrl = pickField(row, ['source_url', 'source']) || (website ? (website.startsWith('http') ? website : `https://${website}`) : undefined);
  const externalId = pickField(row, ['external_id', 'id']) || `${website || resolvedName}#${index}`;

  return {
    externalId,
    sourceCode: 'official_website_seed',
    sourceUrl,
    retrievedAt,
    name: resolvedName,
    registrationNumber: regNo,
    categoryRaw: industry,
    address,
    city,
    state,
    zip,
    country,
    countryCode: normalizeCountry(country).countryCode,
    addressType: address ? 'trading' : 'unknown',
    website,
    email,
    phone,
    rawPayload: { ...row }
  };
}

export class WebsiteSeedConnector implements SourceConnector {
  getMetadata(): ConnectorMetadata {
    return {
      code: 'official_website_seed',
      name: 'Official Website Seed Importer',
      sourceType: 'csv_seed',
      supportedCountries: ['GB', 'US', 'AE', 'PK', 'DE', 'FR', 'NL', 'IE', 'ES', 'IT', 'CH', 'SA', 'QA', 'ZA', 'EG', 'NG', 'KE', 'TR', 'PL', 'SE'],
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
      supportedFields: ['name', 'website', 'country', 'industry', 'email', 'phone', 'address', 'registrationNumber'],
      limitations: [
        'Only imports fields present in user-supplied CSV files; does not crawl websites during Stage 2 import.',
        'Accuracy and permissions depend on the origin of the supplied CSV file.'
      ],
      licenseNotice: 'User-supplied official website seed CSV; ensure dataset compliance before import.',
      attributionRequirement: 'Preserves per-row source_url when provided.',
      supportsFileImport: true,
      supportsApiFetch: false,
      acceptedFileExtensions: ['.csv', '.gz', '.zip']
    };
  }

  async fetchBatch(options: ConnectorImportOptions): Promise<ConnectorImportResult> {
    const retrievedAt = new Date().toISOString();
    const errors: ConnectorError[] = [];
    const collected: ConnectorCandidate[] = [];
    const offset = Math.max(0, parseInt(options.cursor || '0', 10) || 0);
    const limit = options.limit && options.limit > 0 ? options.limit : 500;

    if (options.filePath) {
      let rowCounter = offset;
      const res = await streamCsvFile(options.filePath, {
        offset,
        limit,
        batchSize: options.batchSize || 200,
        onBatch: async (rows) => {
          const batch: ConnectorCandidate[] = [];
          for (const row of rows) {
            rowCounter++;
            const cand = mapSeedRow(row, rowCounter, retrievedAt, options.countryFilter);
            if (cand) batch.push(cand);
            else errors.push({ recordRef: `row:${rowCounter}`, message: 'Row missing both company name and website' });
          }
          if (options.onBatch) await options.onBatch(batch);
          else collected.push(...batch);
        }
      });

      return {
        candidates: collected,
        nextCursor: String(res.nextOffset),
        hasMore: res.hasMore,
        totalRead: res.totalRead,
        errors
      };
    }

    if (options.rawContent) {
      const rows = parseCsvText(options.rawContent);
      const slice = rows.slice(offset, offset + limit);
      for (let i = 0; i < slice.length; i++) {
        const cand = mapSeedRow(slice[i], offset + i + 1, retrievedAt, options.countryFilter);
        if (cand) collected.push(cand);
        else errors.push({ recordRef: `row:${offset + i + 1}`, message: 'Row missing both company name and website' });
      }
      if (options.onBatch && collected.length > 0) {
        await options.onBatch(collected, String(offset + slice.length));
      }
      return {
        candidates: options.onBatch ? [] : collected,
        nextCursor: String(offset + slice.length),
        hasMore: offset + slice.length < rows.length,
        totalRead: slice.length,
        errors
      };
    }

    throw new Error('WebsiteSeedConnector requires filePath or rawContent');
  }
}
