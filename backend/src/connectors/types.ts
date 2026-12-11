import { CandidateInput } from '../normalization/deduplicator';

export interface ConnectorMetadata {
  code: string;
  name: string;
  sourceType: 'registry' | 'geospatial' | 'regulatory' | 'csv_seed' | 'geoparquet_stac';
  supportedCountries: string[];
  supportedIndustries: string[];
  supportedFields: string[];
  limitations: string[];
  licenseNotice: string;
  attributionRequirement: string;
  supportsFileImport: boolean;
  supportsApiFetch: boolean;
  acceptedFileExtensions: string[];
}

export interface ConnectorCandidate extends CandidateInput {
  osmTags?: Record<string, string>;
  sicMappingType?: 'sic_uk' | 'sic_us';
}

export interface ConnectorImportOptions {
  filePath?: string;
  rawContent?: string;
  apiQuery?: {
    query?: string;
    cik?: string;
    countryCode?: string;
    mode?: 'basic' | 'advanced';
    sicCodes?: string[];
    companyStatus?: string;
    companyType?: string;
    incorporatedFrom?: string;
    incorporatedTo?: string;
  };
  httpGet?: (url: string, headers?: Record<string, string>) => Promise<any>;
  countryFilter?: string;
  industryFilter?: string;
  cursor?: string;
  limit?: number;
  batchSize?: number;
  onBatch?: (candidates: ConnectorCandidate[], nextCursor?: string) => Promise<void> | void;
}

export interface ConnectorError {
  recordRef: string;
  message: string;
}

export interface ConnectorImportResult {
  candidates: ConnectorCandidate[];
  nextCursor?: string;
  hasMore: boolean;
  totalRead: number;
  errors: ConnectorError[];
}

export interface SourceConnector {
  getMetadata(): ConnectorMetadata;
  fetchBatch(options: ConnectorImportOptions): Promise<ConnectorImportResult>;
}

