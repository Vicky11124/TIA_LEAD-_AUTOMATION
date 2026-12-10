import fs from 'fs';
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

function padCik(cik: string | number): string {
  return String(cik).replace(/\D/g, '').padStart(10, '0');
}

function mapSecSubmission(item: any, retrievedAt: string): ConnectorCandidate | null {
  const name = (item?.name || item?.title || item?.company_name || '').trim();
  const rawCik = item?.cik || item?.cik_str;
  if (!name || !rawCik) return null;

  const cik = padCik(rawCik);
  const sic = item?.sic ? String(item.sic).trim() : undefined;
  const sicDesc = item?.sicDescription ? String(item.sicDescription).trim() : undefined;

  const bizAddr = item?.addresses?.business;
  const mailAddr = item?.addresses?.mailing;
  const chosenAddr = bizAddr && (bizAddr.street1 || bizAddr.city) ? bizAddr : mailAddr;
  const isBusinessAddress = Boolean(bizAddr && (bizAddr.street1 || bizAddr.city));

  const street = chosenAddr
    ? [chosenAddr.street1, chosenAddr.street2].filter(Boolean).join(', ').trim()
    : (item?.address || undefined);

  return {
    externalId: cik,
    sourceCode: 'sec_edgar',
    sourceUrl: `https://www.sec.gov/edgar/browse/?CIK=${cik}`,
    retrievedAt,
    name,
    registrationNumber: cik,
    categoryRaw: sicDesc || (sic ? `SIC ${sic}` : undefined),
    sicCodes: sic ? [sic] : [],
    sicMappingType: 'sic_us',
    address: street || undefined,
    city: chosenAddr?.city || item?.city || undefined,
    state: chosenAddr?.stateOrCountry || item?.state || undefined,
    zip: chosenAddr?.zipCode || item?.zip || undefined,
    country: 'United States',
    countryCode: 'US',
    addressType: isBusinessAddress ? 'trading' : 'unknown',
    website: item?.website || undefined,
    phone: item?.phone || undefined,
    rawPayload: item
  };
}

export class SecEdgarConnector implements SourceConnector {
  getMetadata(): ConnectorMetadata {
    return {
      code: 'sec_edgar',
      name: 'SEC EDGAR (US)',
      sourceType: 'regulatory',
      supportedCountries: ['US'],
      supportedIndustries: [
        'retail',
        'hospitality',
        'financial_services',
        'estate_agents',
        'law_firms',
        'accounting',
        'technology',
        'healthcare',
        'other'
      ],
      supportedFields: [
        'name',
        'cikRegistrationNumber',
        'sicCodes',
        'businessAddress',
        'phone',
        'website',
        'sourceUrl'
      ],
      limitations: [
        'Covers US SEC reporting/public entities only (not private US SMBs).',
        'Official submissions JSON rarely includes general business email addresses.',
        'Official SEC endpoints require a descriptive User-Agent header and <= 10 requests/second.'
      ],
      licenseNotice: 'Public domain US Securities and Exchange Commission EDGAR public filing data.',
      attributionRequirement: 'Include SEC EDGAR URL provenance and comply with SEC fair-access rate limits.',
      supportsFileImport: true,
      supportsApiFetch: true,
      acceptedFileExtensions: ['.json', '.csv']
    };
  }

  async fetchBatch(options: ConnectorImportOptions): Promise<ConnectorImportResult> {
    const retrievedAt = new Date().toISOString();
    const errors: ConnectorError[] = [];
    const collected: ConnectorCandidate[] = [];
    const offset = Math.max(0, parseInt(options.cursor || '0', 10) || 0);
    const limit = options.limit && options.limit > 0 ? options.limit : 500;

    if (options.filePath && options.filePath.toLowerCase().endsWith('.csv')) {
      const res = await streamCsvFile(options.filePath, {
        offset,
        limit,
        batchSize: options.batchSize || 200,
        onBatch: async (rows) => {
          const batch: ConnectorCandidate[] = [];
          for (let i = 0; i < rows.length; i++) {
            const cand = mapSecSubmission(rows[i], retrievedAt);
            if (cand) batch.push(cand);
            else errors.push({ recordRef: `row:${i}`, message: 'Missing SEC CIK or company name' });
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

    if (options.filePath || options.rawContent) {
      const content = options.rawContent ?? fs.readFileSync(options.filePath!, 'utf8');
      const trimmed = content.trim();
      let items: any[] = [];

      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          items = parsed;
        } else if (parsed?.cik && parsed?.name) {
          // Single SEC submissions/CIK*.json object
          items = [parsed];
        } else if (parsed?.fields && Array.isArray(parsed?.data)) {
          // SEC company_tickers_exchange.json format: { fields: [...], data: [[...]] }
          const fields: string[] = parsed.fields;
          items = parsed.data.map((arr: any[]) => {
            const obj: Record<string, any> = {};
            fields.forEach((f, idx) => { obj[f] = arr[idx]; });
            return obj;
          });
        } else {
          // SEC company_tickers.json format: { "0": { cik_str, ticker, title }, ... }
          items = Object.values(parsed);
        }
      } else {
        items = parseCsvText(trimmed);
      }

      const slice = items.slice(offset, offset + limit);
      for (let i = 0; i < slice.length; i++) {
        const cand = mapSecSubmission(slice[i], retrievedAt);
        if (cand) collected.push(cand);
        else errors.push({ recordRef: `item:${offset + i}`, message: 'Missing SEC CIK or name' });
      }

      if (options.onBatch && collected.length > 0) {
        await options.onBatch(collected, String(offset + slice.length));
      }

      return {
        candidates: options.onBatch ? [] : collected,
        nextCursor: String(offset + slice.length),
        hasMore: offset + slice.length < items.length,
        totalRead: slice.length,
        errors
      };
    }

    if (options.apiQuery?.cik) {
      const cik = padCik(options.apiQuery.cik);
      const userAgent = process.env.SEC_EDGAR_USER_AGENT || 'TIALeadIntelligence/1.0 (compliance@example.com)';
      const url = `https://data.sec.gov/submissions/CIK${cik}.json`;
      const data = options.httpGet
        ? await options.httpGet(url, { 'User-Agent': userAgent, Accept: 'application/json' })
        : (
            await axios.get(url, {
              headers: { 'User-Agent': userAgent, Accept: 'application/json' },
              timeout: 10000
            })
          ).data;

      const cand = mapSecSubmission(data, retrievedAt);
      if (cand) {
        collected.push(cand);
        if (options.onBatch) await options.onBatch(collected, '1');
      }
      return {
        candidates: options.onBatch ? [] : collected,
        nextCursor: '1',
        hasMore: false,
        totalRead: cand ? 1 : 0,
        errors
      };
    }

    throw new Error('SecEdgarConnector requires filePath, rawContent, or apiQuery.cik');
  }
}

