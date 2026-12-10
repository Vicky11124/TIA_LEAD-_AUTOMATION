import axios from 'axios';
import { parseCsvText, streamCsvFile } from '../utils/csv-parser';
import {
  ConnectorCandidate,
  ConnectorError,
  ConnectorImportOptions,
  ConnectorImportResult,
  ConnectorMetadata,
  SourceConnector
} from './types';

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
    rawPayload: { ...row }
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
        'Bulk dataset and public registry do NOT include business email addresses, phone numbers, or official websites.',
        'Addresses are registered office addresses (often accountants or formation agents), not verified trading locations.'
      ],
      licenseNotice: 'Contains public sector information licensed under the Open Government Licence v3.0.',
      attributionRequirement: 'Attribute Companies House / Crown copyright under OGL v3.0 when redistributing.',
      supportsFileImport: true,
      supportsApiFetch: true,
      acceptedFileExtensions: ['.csv', '.zip', '.gz']
    };
  }

  async fetchBatch(options: ConnectorImportOptions): Promise<ConnectorImportResult> {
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

    if (options.apiQuery?.query) {
      const apiKey = (process.env.COMPANIES_HOUSE_API_KEY || '').trim();
      if (!apiKey && !options.httpGet) {
        throw new Error('COMPANIES_HOUSE_API_KEY is not configured; provide a bulk CSV/ZIP file or set COMPANIES_HOUSE_API_KEY.');
      }

      const url = `https://api.company-information.service.gov.uk/search/companies?q=${encodeURIComponent(
        options.apiQuery.query
      )}&items_per_page=${Math.min(100, limit)}&start_index=${offset}`;

      const authHeader = apiKey ? `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}` : '';
      const data = options.httpGet
        ? await options.httpGet(url, authHeader ? { Authorization: authHeader } : {})
        : (
            await axios.get(url, {
              headers: { Authorization: authHeader, Accept: 'application/json' },
              timeout: 10000
            })
          ).data;

      const items = Array.isArray(data?.items) ? data.items : [];
      for (const item of items) {
        if (!item?.title || !item?.company_number) continue;
        const addr = item.address || {};
        const addrParts = [addr.premises, addr.address_line_1, addr.address_line_2].filter(Boolean);
        collected.push({
          externalId: String(item.company_number),
          sourceCode: 'companies_house',
          sourceUrl: `https://find-and-update.company-information.service.gov.uk/company/${encodeURIComponent(item.company_number)}`,
          retrievedAt,
          name: String(item.title).trim(),
          registrationNumber: String(item.company_number).trim(),
          companyStatus: item.company_status,
          categoryRaw: Array.isArray(item.sic_codes) ? item.sic_codes.join(',') : undefined,
          sicCodes: Array.isArray(item.sic_codes) ? item.sic_codes.map(String) : [],
          sicMappingType: 'sic_uk',
          address: addrParts.join(', ') || undefined,
          city: addr.locality,
          zip: addr.postal_code,
          country: addr.country || 'United Kingdom',
          countryCode: 'GB',
          addressType: 'registered_office',
          rawPayload: item
        });
      }

      if (options.onBatch && collected.length > 0) {
        await options.onBatch(collected, String(offset + items.length));
      }

      const totalResults = Number(data?.total_results || items.length);
      return {
        candidates: options.onBatch ? [] : collected,
        nextCursor: String(offset + items.length),
        hasMore: offset + items.length < totalResults,
        totalRead: items.length,
        errors
      };
    }

    throw new Error('CompaniesHouseConnector requires filePath, rawContent, or apiQuery.query');
  }
}

