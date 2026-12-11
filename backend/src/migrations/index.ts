import crypto from 'crypto';
import type { AppDatabase } from '../db';
import { PG_MIGRATIONS } from './pg-migrations';

export type Database = AppDatabase;

export interface Migration {
  version: number;
  name: string;
  up: (db: AppDatabase) => Promise<void>;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  applied_at: string;
}

async function ensureColumn(
  db: Database,
  table: string,
  column: string,
  definition: string
): Promise<void> {
  const cols = await db.all<Array<{ name: string }>>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: '001_baseline_schema',
    up: async (db: Database) => {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS businesses (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          google_place_id TEXT,
          name TEXT NOT NULL,
          category TEXT,
          description TEXT,
          address TEXT,
          city TEXT,
          state TEXT,
          country TEXT,
          zip TEXT,
          phone TEXT,
          email TEXT,
          website TEXT,
          google_maps_url TEXT,
          rating REAL,
          review_count INTEGER,
          https_enabled BOOLEAN,
          load_time_ms REAL,
          mobile_friendly BOOLEAN,
          ui_score INTEGER,
          performance_score INTEGER,
          seo_score INTEGER,
          lead_score INTEGER,
          source TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS google_places_cache (
          place_id TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS api_usage_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          date_str TEXT NOT NULL,
          month_str TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          operations INTEGER NOT NULL DEFAULT 1,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS scrape_sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          keyword TEXT NOT NULL,
          location TEXT NOT NULL,
          status TEXT DEFAULT 'running',
          total_found INTEGER DEFAULT 0,
          websites_analyzed INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS scrape_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id INTEGER,
          message TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (session_id) REFERENCES scrape_sessions(id)
        );

        CREATE TABLE IF NOT EXISTS search_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          keyword TEXT NOT NULL,
          location TEXT NOT NULL,
          num_results INTEGER NOT NULL,
          sources TEXT NOT NULL,
          ran_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS website_cache (
          url TEXT PRIMARY KEY,
          https_enabled BOOLEAN,
          load_time_ms REAL,
          mobile_friendly BOOLEAN,
          ui_score INTEGER,
          performance_score INTEGER,
          seo_score INTEGER,
          analyzed_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_business_unique
        ON businesses(LOWER(name), LOWER(COALESCE(phone, '')), LOWER(COALESCE(website, '')));

        CREATE INDEX IF NOT EXISTS idx_api_usage_date ON api_usage_logs(date_str);
        CREATE INDEX IF NOT EXISTS idx_api_usage_month ON api_usage_logs(month_str);
      `);

      // SQLite cannot ADD COLUMN ... UNIQUE via ALTER TABLE on existing tables; add column then unique index.
      await ensureColumn(db, 'businesses', 'google_place_id', 'TEXT');
      await db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_businesses_google_place_id
        ON businesses(google_place_id);
      `);
    }
  },
  {
    version: 2,
    name: '002_lead_intelligence_company_columns',
    up: async (db: Database) => {
      const additions: Array<[string, string]> = [
        ['normalized_name', 'TEXT'],
        ['domain', 'TEXT'],
        ['registration_number', 'TEXT'],
        ['country_code', 'TEXT'],
        ['industry_raw', 'TEXT'],
        ['industry_normalized', 'TEXT'],
        ['sic_codes', 'TEXT'],
        ['linkedin_url', 'TEXT'],
        ['general_email', 'TEXT'],
        ['main_phone', 'TEXT'],
        ['alt_phone', 'TEXT'],
        ['contact_page_url', 'TEXT'],
        ['contact_source_url', 'TEXT'],
        ['email_verification_status', "TEXT DEFAULT 'unverified'"],
        ['phone_validation_status', "TEXT DEFAULT 'unverified'"],
        ['qualification_status', "TEXT DEFAULT 'discovered'"],
        ['exclusion_reason', 'TEXT'],
        ['is_suppressed', 'INTEGER DEFAULT 0'],
        ['primary_source_id', 'INTEGER'],
        ['merged_into_id', 'INTEGER']
      ];

      for (const [col, def] of additions) {
        await ensureColumn(db, 'businesses', col, def);
      }

      await db.exec(`
        CREATE INDEX IF NOT EXISTS idx_businesses_domain ON businesses(LOWER(domain));
        CREATE INDEX IF NOT EXISTS idx_businesses_normalized_name ON businesses(LOWER(normalized_name));
        CREATE INDEX IF NOT EXISTS idx_businesses_name_lower ON businesses(LOWER(name));
        CREATE INDEX IF NOT EXISTS idx_businesses_reg_number ON businesses(registration_number);
        CREATE INDEX IF NOT EXISTS idx_businesses_country ON businesses(country_code, country);
        CREATE INDEX IF NOT EXISTS idx_businesses_industry ON businesses(industry_normalized);
        CREATE INDEX IF NOT EXISTS idx_businesses_email ON businesses(LOWER(email), LOWER(general_email));
        CREATE INDEX IF NOT EXISTS idx_businesses_qualification ON businesses(qualification_status);
      `);
    }
  },
  {
    version: 3,
    name: '003_lead_intelligence_entities',
    up: async (db: Database) => {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS data_sources (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          source_type TEXT NOT NULL,
          license_notice TEXT,
          config_json TEXT,
          is_enabled INTEGER NOT NULL DEFAULT 1,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS source_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id INTEGER NOT NULL,
          external_id TEXT NOT NULL,
          company_id INTEGER,
          raw_name TEXT,
          raw_domain TEXT,
          raw_country TEXT,
          raw_industry TEXT,
          raw_payload_json TEXT NOT NULL,
          provenance_url TEXT,
          ingested_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (source_id) REFERENCES data_sources(id),
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_source_records_unique
          ON source_records(source_id, external_id);
        CREATE INDEX IF NOT EXISTS idx_source_records_company
          ON source_records(company_id);

        CREATE TABLE IF NOT EXISTS contact_points (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          company_id INTEGER NOT NULL,
          point_type TEXT NOT NULL,
          value TEXT NOT NULL,
          normalized_value TEXT,
          source_url TEXT,
          extraction_method TEXT,
          validation_status TEXT NOT NULL DEFAULT 'present',
          validation_details_json TEXT,
          confidence REAL DEFAULT 1.0,
          extracted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          verified_at DATETIME,
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_points_unique
          ON contact_points(company_id, point_type, LOWER(value));
        CREATE INDEX IF NOT EXISTS idx_contact_points_status
          ON contact_points(point_type, validation_status);

        CREATE TABLE IF NOT EXISTS contacts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          company_id INTEGER NOT NULL,
          full_name TEXT,
          first_name TEXT,
          last_name TEXT,
          title TEXT,
          seniority TEXT,
          work_email TEXT,
          email_status TEXT DEFAULT 'unverified',
          direct_phone TEXT,
          mobile_phone TEXT,
          phone_status TEXT DEFAULT 'unverified',
          linkedin_url TEXT,
          source TEXT NOT NULL,
          external_contact_id TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );
        CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts(company_id);
        CREATE INDEX IF NOT EXISTS idx_contacts_email ON contacts(LOWER(work_email));

        CREATE TABLE IF NOT EXISTS merge_decisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          surviving_company_id INTEGER NOT NULL,
          candidate_company_id INTEGER,
          source_record_id INTEGER,
          match_rule TEXT NOT NULL,
          confidence REAL NOT NULL,
          decision_status TEXT NOT NULL DEFAULT 'pending_review',
          evidence_json TEXT,
          decided_by TEXT,
          decided_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (surviving_company_id) REFERENCES businesses(id),
          FOREIGN KEY (candidate_company_id) REFERENCES businesses(id),
          FOREIGN KEY (source_record_id) REFERENCES source_records(id)
        );
        CREATE INDEX IF NOT EXISTS idx_merge_decisions_status
          ON merge_decisions(decision_status);

        CREATE TABLE IF NOT EXISTS processing_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_type TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          dedupe_key TEXT,
          config_json TEXT,
          checkpoint_json TEXT,
          total_items INTEGER NOT NULL DEFAULT 0,
          processed_items INTEGER NOT NULL DEFAULT 0,
          failed_items INTEGER NOT NULL DEFAULT 0,
          qualified_items INTEGER NOT NULL DEFAULT 0,
          budget_limit_usd REAL,
          spent_usd REAL NOT NULL DEFAULT 0,
          error_message TEXT,
          started_at DATETIME,
          paused_at DATETIME,
          completed_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_processing_jobs_status
          ON processing_jobs(status, job_type);
        CREATE INDEX IF NOT EXISTS idx_processing_jobs_dedupe
          ON processing_jobs(dedupe_key);

        CREATE TABLE IF NOT EXISTS crawl_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          processing_job_id INTEGER,
          company_id INTEGER NOT NULL,
          domain TEXT,
          target_url TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          next_retry_at DATETIME,
          last_error TEXT,
          result_json TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id),
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );
        CREATE INDEX IF NOT EXISTS idx_crawl_jobs_status
          ON crawl_jobs(status, next_retry_at);
        CREATE INDEX IF NOT EXISTS idx_crawl_jobs_domain
          ON crawl_jobs(domain);

        CREATE TABLE IF NOT EXISTS enrichment_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          processing_job_id INTEGER,
          provider TEXT NOT NULL,
          company_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          credits_used INTEGER NOT NULL DEFAULT 0,
          cost_usd REAL NOT NULL DEFAULT 0,
          request_payload_json TEXT,
          response_summary_json TEXT,
          error_message TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id),
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );
        CREATE INDEX IF NOT EXISTS idx_enrichment_jobs_status
          ON enrichment_jobs(provider, status);
        CREATE INDEX IF NOT EXISTS idx_enrichment_jobs_company
          ON enrichment_jobs(company_id);

        CREATE TABLE IF NOT EXISTS verification_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          company_id INTEGER,
          contact_point_id INTEGER,
          contact_id INTEGER,
          channel TEXT NOT NULL,
          provider TEXT NOT NULL,
          status TEXT NOT NULL,
          details_json TEXT,
          cost_usd REAL NOT NULL DEFAULT 0,
          verified_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (company_id) REFERENCES businesses(id),
          FOREIGN KEY (contact_point_id) REFERENCES contact_points(id),
          FOREIGN KEY (contact_id) REFERENCES contacts(id)
        );
        CREATE INDEX IF NOT EXISTS idx_verification_logs_company
          ON verification_logs(company_id, channel);

        CREATE TABLE IF NOT EXISTS ai_usage_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          processing_job_id INTEGER,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          task_type TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd REAL NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'success',
          error_message TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id)
        );
        CREATE INDEX IF NOT EXISTS idx_ai_usage_logs_provider
          ON ai_usage_logs(provider, created_at);

        CREATE TABLE IF NOT EXISTS export_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          export_type TEXT NOT NULL,
          format TEXT NOT NULL,
          filter_json TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          total_rows INTEGER NOT NULL DEFAULT 0,
          processed_rows INTEGER NOT NULL DEFAULT 0,
          file_path TEXT,
          error_message TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          completed_at DATETIME
        );
        CREATE INDEX IF NOT EXISTS idx_export_jobs_status
          ON export_jobs(status);

        CREATE TABLE IF NOT EXISTS suppression_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_type TEXT NOT NULL,
          value_normalized TEXT NOT NULL,
          reason TEXT,
          source TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_suppression_unique
          ON suppression_records(entity_type, LOWER(value_normalized));

        CREATE TABLE IF NOT EXISTS budget_settings (
          provider TEXT PRIMARY KEY,
          daily_limit_usd REAL,
          monthly_limit_usd REAL,
          per_job_limit_usd REAL,
          warning_threshold_pct INTEGER NOT NULL DEFAULT 80,
          auto_pause INTEGER NOT NULL DEFAULT 1,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
    }
  },
  {
    version: 4,
    name: '004_stage2_discovery_dedup_taxonomy',
    up: async (db: Database) => {
      const businessAdditions: Array<[string, string]> = [
        ['normalized_address', 'TEXT'],
        ['address_type', "TEXT DEFAULT 'unknown'"],
        ['source_url', 'TEXT'],
        ['retrieved_at', 'DATETIME'],
        ['is_duplicate', 'INTEGER NOT NULL DEFAULT 0']
      ];
      for (const [col, def] of businessAdditions) {
        await ensureColumn(db, 'businesses', col, def);
      }

      await db.exec(`
        CREATE INDEX IF NOT EXISTS idx_businesses_duplicate ON businesses(is_duplicate, merged_into_id);
        CREATE INDEX IF NOT EXISTS idx_businesses_name_country ON businesses(LOWER(normalized_name), country_code);
        CREATE INDEX IF NOT EXISTS idx_businesses_phone_main ON businesses(main_phone);

        CREATE TABLE IF NOT EXISTS countries (
          code TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          region TEXT NOT NULL,
          calling_code TEXT NOT NULL,
          is_enabled INTEGER NOT NULL DEFAULT 1,
          aliases_json TEXT NOT NULL DEFAULT '[]',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_countries_enabled ON countries(is_enabled, region);

        CREATE TABLE IF NOT EXISTS industries (
          code TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT,
          is_enabled INTEGER NOT NULL DEFAULT 1,
          is_custom INTEGER NOT NULL DEFAULT 0,
          keywords_json TEXT NOT NULL DEFAULT '[]',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_industries_enabled ON industries(is_enabled);

        CREATE TABLE IF NOT EXISTS industry_mappings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          industry_code TEXT NOT NULL,
          mapping_type TEXT NOT NULL,
          source_pattern TEXT NOT NULL,
          source_label TEXT,
          priority INTEGER NOT NULL DEFAULT 100,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (industry_code) REFERENCES industries(code) ON DELETE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_industry_mappings_unique
          ON industry_mappings(mapping_type, LOWER(source_pattern));
        CREATE INDEX IF NOT EXISTS idx_industry_mappings_industry
          ON industry_mappings(industry_code);

        CREATE TABLE IF NOT EXISTS source_imports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id INTEGER NOT NULL,
          import_mode TEXT NOT NULL,
          file_path TEXT,
          country_filter TEXT,
          industry_filter TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          cursor_checkpoint TEXT,
          records_read INTEGER NOT NULL DEFAULT 0,
          records_imported INTEGER NOT NULL DEFAULT 0,
          records_merged INTEGER NOT NULL DEFAULT 0,
          records_flagged_review INTEGER NOT NULL DEFAULT 0,
          records_skipped INTEGER NOT NULL DEFAULT 0,
          error_count INTEGER NOT NULL DEFAULT 0,
          errors_json TEXT,
          started_at DATETIME,
          completed_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (source_id) REFERENCES data_sources(id)
        );
        CREATE INDEX IF NOT EXISTS idx_source_imports_status ON source_imports(status, source_id);
      `);

      // Seed initial source connectors
      const sources: Array<[string, string, string, string]> = [
        [
          'companies_house',
          'Companies House (UK)',
          'registry',
          'Contains public sector information licensed under the Open Government Licence v3.0.'
        ],
        [
          'openstreetmap',
          'OpenStreetMap / Geofabrik',
          'geospatial',
          'Data © OpenStreetMap contributors, licensed under the Open Database License (ODbL 1.0).'
        ],
        [
          'sec_edgar',
          'SEC EDGAR (US)',
          'regulatory',
          'Public domain US Securities and Exchange Commission EDGAR filings; subject to SEC fair-access rate limits and User-Agent policy.'
        ],
        [
          'official_website_seed',
          'Official Website Seed Importer',
          'csv_seed',
          'User-supplied official company website lists; source rights depend on provided dataset.'
        ]
      ];
      for (const [code, name, sourceType, license] of sources) {
        await db.run(
          `INSERT OR IGNORE INTO data_sources (code, name, source_type, license_notice, is_enabled) VALUES (?, ?, ?, ?, 1)`,
          [code, name, sourceType, license]
        );
      }

      // Seed initial countries (UK, US, UAE, Pakistan, + EMEA)
      const countries: Array<[string, string, string, string, string[]]> = [
        ['GB', 'United Kingdom', 'UK & EMEA', '+44', ['UK', 'U.K.', 'Great Britain', 'England', 'Scotland', 'Wales', 'Northern Ireland', 'United Kingdom']],
        ['US', 'United States', 'North America', '+1', ['USA', 'U.S.', 'U.S.A.', 'United States', 'United States of America']],
        ['AE', 'United Arab Emirates', 'Middle East (EMEA)', '+971', ['UAE', 'U.A.E.', 'United Arab Emirates', 'Dubai', 'Abu Dhabi', 'Sharjah']],
        ['PK', 'Pakistan', 'South Asia', '+92', ['Pakistan', 'PK']],
        ['DE', 'Germany', 'Europe (EMEA)', '+49', ['Germany', 'Deutschland', 'DE']],
        ['FR', 'France', 'Europe (EMEA)', '+33', ['France', 'FR']],
        ['NL', 'Netherlands', 'Europe (EMEA)', '+31', ['Netherlands', 'The Netherlands', 'Holland', 'NL']],
        ['IE', 'Ireland', 'Europe (EMEA)', '+353', ['Ireland', 'Republic of Ireland', 'IE']],
        ['ES', 'Spain', 'Europe (EMEA)', '+34', ['Spain', 'Espana', 'ES']],
        ['IT', 'Italy', 'Europe (EMEA)', '+39', ['Italy', 'Italia', 'IT']],
        ['CH', 'Switzerland', 'Europe (EMEA)', '+41', ['Switzerland', 'CH']],
        ['SA', 'Saudi Arabia', 'Middle East (EMEA)', '+966', ['Saudi Arabia', 'KSA', 'SA']],
        ['QA', 'Qatar', 'Middle East (EMEA)', '+974', ['Qatar', 'QA']],
        ['ZA', 'South Africa', 'Africa (EMEA)', '+27', ['South Africa', 'ZA']],
        ['EG', 'Egypt', 'Middle East & Africa (EMEA)', '+20', ['Egypt', 'EG']],
        ['NG', 'Nigeria', 'Africa (EMEA)', '+234', ['Nigeria', 'NG']],
        ['KE', 'Kenya', 'Africa (EMEA)', '+254', ['Kenya', 'KE']],
        ['TR', 'Turkey', 'EMEA', '+90', ['Turkey', 'Turkiye', 'TR']],
        ['PL', 'Poland', 'Europe (EMEA)', '+48', ['Poland', 'PL']],
        ['SE', 'Sweden', 'Europe (EMEA)', '+46', ['Sweden', 'SE']]
      ];
      for (const [code, name, region, callingCode, aliases] of countries) {
        await db.run(
          `INSERT OR IGNORE INTO countries (code, name, region, calling_code, is_enabled, aliases_json) VALUES (?, ?, ?, ?, 1, ?)`,
          [code, name, region, callingCode, JSON.stringify(aliases)]
        );
      }

      // Seed required industry groups
      const industries: Array<[string, string, string, string[]]> = [
        ['retail', 'Retail', 'Retail stores, e-commerce, wholesale and consumer shops', ['retail', 'shop', 'store', 'supermarket', 'boutique', 'ecommerce', 'merchant']],
        ['hospitality', 'Hospitality', 'Hotels, restaurants, cafes, catering and tourism', ['hospitality', 'hotel', 'restaurant', 'cafe', 'bar', 'catering', 'resort', 'pub']],
        ['financial_services', 'Financial Services', 'Banking, insurance, wealth management, fintech and lending', ['financial', 'finance', 'bank', 'banking', 'insurance', 'investment', 'credit', 'brokerage', 'wealth', 'fintech']],
        ['estate_agents', 'Estate Agents / Real Estate', 'Estate agents, property management, lettings and real estate', ['real estate', 'estate agent', 'estate agents', 'property', 'lettings', 'realtor', 'broker']],
        ['law_firms', 'Law Firms', 'Solicitors, legal practices, barristers and legal advisory', ['law', 'legal', 'solicitor', 'attorney', 'lawyer', 'advocate', 'notary']],
        ['accounting', 'Accounting', 'Accountants, bookkeeping, audit and tax advisory', ['accounting', 'accountant', 'tax', 'audit', 'bookkeeping', 'cpa', 'chartered accountant']],
        ['construction', 'Construction & Trades', 'Builders, contractors, civil engineering and trades', ['construction', 'builder', 'contractor', 'engineering', 'plumbing', 'electrical', 'roofing']],
        ['technology', 'Technology & Software', 'Software, IT consulting, SaaS and digital services', ['software', 'technology', 'tech', 'it ', 'saas', 'cloud', 'digital', 'cyber']],
        ['healthcare', 'Healthcare', 'Clinics, dental, medical practices and pharmacies', ['healthcare', 'clinic', 'medical', 'dental', 'dentist', 'pharmacy', 'hospital', 'doctor']],
        ['other', 'Other Business Sectors', 'General B2B sectors not matched to a primary group', []]
      ];
      for (const [code, name, desc, keywords] of industries) {
        await db.run(
          `INSERT OR IGNORE INTO industries (code, name, description, is_enabled, is_custom, keywords_json) VALUES (?, ?, ?, 1, 0, ?)`,
          [code, name, desc, JSON.stringify(keywords)]
        );
      }

      // Seed initial SIC / NAICS / OSM tag mappings
      const mappings: Array<[string, string, string, string, number]> = [
        // UK SIC prefixes/codes
        ['retail', 'sic_uk', '47', 'Retail trade, except of motor vehicles', 10],
        ['hospitality', 'sic_uk', '55', 'Accommodation', 10],
        ['hospitality', 'sic_uk', '56', 'Food and beverage service activities', 10],
        ['financial_services', 'sic_uk', '64', 'Financial service activities', 10],
        ['financial_services', 'sic_uk', '65', 'Insurance, reinsurance and pension funding', 10],
        ['financial_services', 'sic_uk', '66', 'Activities auxiliary to financial services', 10],
        ['estate_agents', 'sic_uk', '68', 'Real estate activities', 10],
        ['law_firms', 'sic_uk', '6910', 'Legal activities', 5],
        ['accounting', 'sic_uk', '6920', 'Accounting, bookkeeping and auditing activities; tax consultancy', 5],
        ['construction', 'sic_uk', '41', 'Construction of buildings', 10],
        ['construction', 'sic_uk', '43', 'Specialised construction activities', 10],
        ['technology', 'sic_uk', '62', 'Computer programming, consultancy and related activities', 10],
        ['healthcare', 'sic_uk', '86', 'Human health activities', 10],
        // US SIC prefixes (SEC EDGAR)
        ['retail', 'sic_us', '52', 'Retail Trade - Building Materials & Hardware', 10],
        ['retail', 'sic_us', '53', 'Retail Trade - General Merchandise', 10],
        ['retail', 'sic_us', '54', 'Retail Trade - Food Stores', 10],
        ['retail', 'sic_us', '56', 'Retail Trade - Apparel', 10],
        ['retail', 'sic_us', '59', 'Retail Trade - Miscellaneous Retail', 10],
        ['hospitality', 'sic_us', '5812', 'Eating Places', 5],
        ['hospitality', 'sic_us', '7011', 'Hotels and Motels', 5],
        ['financial_services', 'sic_us', '60', 'Depository Institutions', 10],
        ['financial_services', 'sic_us', '61', 'Nondepository Credit Institutions', 10],
        ['financial_services', 'sic_us', '62', 'Security & Commodity Brokers', 10],
        ['financial_services', 'sic_us', '63', 'Insurance Carriers', 10],
        ['estate_agents', 'sic_us', '65', 'Real Estate', 10],
        ['law_firms', 'sic_us', '8111', 'Legal Services', 5],
        ['accounting', 'sic_us', '8721', 'Accounting, Auditing, and Bookkeeping Services', 5],
        ['technology', 'sic_us', '737', 'Computer Programming & Data Processing', 10],
        ['healthcare', 'sic_us', '80', 'Health Services', 10],
        // NAICS prefixes
        ['retail', 'naics', '44', 'Retail Trade', 10],
        ['retail', 'naics', '45', 'Retail Trade', 10],
        ['hospitality', 'naics', '72', 'Accommodation and Food Services', 10],
        ['financial_services', 'naics', '52', 'Finance and Insurance', 10],
        ['estate_agents', 'naics', '531', 'Real Estate', 10],
        ['law_firms', 'naics', '5411', 'Legal Services', 5],
        ['accounting', 'naics', '5412', 'Accounting, Tax Preparation, Bookkeeping, and Payroll Services', 5],
        ['construction', 'naics', '23', 'Construction', 10],
        ['technology', 'naics', '5415', 'Computer Systems Design and Related Services', 10],
        ['healthcare', 'naics', '621', 'Ambulatory Health Care Services', 10],
        // OSM tags
        ['retail', 'osm_tag', 'shop=*', 'OpenStreetMap shop tag', 20],
        ['hospitality', 'osm_tag', 'amenity=restaurant', 'OpenStreetMap restaurant', 10],
        ['hospitality', 'osm_tag', 'amenity=cafe', 'OpenStreetMap cafe', 10],
        ['hospitality', 'osm_tag', 'amenity=bar', 'OpenStreetMap bar', 10],
        ['hospitality', 'osm_tag', 'amenity=pub', 'OpenStreetMap pub', 10],
        ['hospitality', 'osm_tag', 'tourism=hotel', 'OpenStreetMap hotel', 10],
        ['financial_services', 'osm_tag', 'amenity=bank', 'OpenStreetMap bank', 10],
        ['financial_services', 'osm_tag', 'office=financial', 'OpenStreetMap financial office', 10],
        ['financial_services', 'osm_tag', 'office=insurance', 'OpenStreetMap insurance office', 10],
        ['estate_agents', 'osm_tag', 'office=estate_agent', 'OpenStreetMap estate agent', 10],
        ['law_firms', 'osm_tag', 'office=lawyer', 'OpenStreetMap lawyer office', 10],
        ['law_firms', 'osm_tag', 'office=notary', 'OpenStreetMap notary office', 10],
        ['accounting', 'osm_tag', 'office=accountant', 'OpenStreetMap accountant office', 10],
        ['accounting', 'osm_tag', 'office=tax_advisor', 'OpenStreetMap tax advisor', 10],
        ['technology', 'osm_tag', 'office=it', 'OpenStreetMap IT office', 10],
        ['healthcare', 'osm_tag', 'amenity=clinic', 'OpenStreetMap clinic', 10],
        ['healthcare', 'osm_tag', 'amenity=dentist', 'OpenStreetMap dentist', 10],
        ['healthcare', 'osm_tag', 'amenity=pharmacy', 'OpenStreetMap pharmacy', 10]
      ];
      for (const [indCode, mapType, pattern, label, priority] of mappings) {
        await db.run(
          `INSERT OR IGNORE INTO industry_mappings (industry_code, mapping_type, source_pattern, source_label, priority) VALUES (?, ?, ?, ?, ?)`,
          [indCode, mapType, pattern, label, priority]
        );
      }
    }
  },
  {
    version: 5,
    name: '005_stage3_discovery_crawl_contact_qualification',
    up: async (db: Database) => {
      const businessAdditions: Array<[string, string]> = [
        ['website_discovery_status', "TEXT DEFAULT 'pending'"],
        ['website_discovery_source', 'TEXT'],
        ['website_discovery_confidence', 'REAL'],
        ['website_discovered_at', 'DATETIME'],
        ['qualification_accepted', 'INTEGER NOT NULL DEFAULT 0'],
        ['qualification_checked_at', 'DATETIME'],
        ['contacts_present_status', "TEXT DEFAULT 'none'"],
        ['contacts_valid_status', "TEXT DEFAULT 'none'"],
        ['external_verification_status', "TEXT DEFAULT 'unverified'"]
      ];
      for (const [col, def] of businessAdditions) {
        await ensureColumn(db, 'businesses', col, def);
      }

      const crawlJobAdditions: Array<[string, string]> = [
        ['pages_fetched', 'INTEGER NOT NULL DEFAULT 0'],
        ['pages_failed', 'INTEGER NOT NULL DEFAULT 0'],
        ['max_pages', 'INTEGER NOT NULL DEFAULT 10'],
        ['max_depth', 'INTEGER NOT NULL DEFAULT 2'],
        ['checkpoint_json', 'TEXT'],
        ['started_at', 'DATETIME'],
        ['paused_at', 'DATETIME'],
        ['completed_at', 'DATETIME']
      ];
      for (const [col, def] of crawlJobAdditions) {
        await ensureColumn(db, 'crawl_jobs', col, def);
      }

      const contactPointAdditions: Array<[string, string]> = [
        ['email_class', 'TEXT'],
        ['domain_consistent', 'INTEGER'],
        ['review_status', "TEXT NOT NULL DEFAULT 'accepted'"],
        ['is_selected', 'INTEGER NOT NULL DEFAULT 0'],
        ['evidence_snippet', 'TEXT']
      ];
      for (const [col, def] of contactPointAdditions) {
        await ensureColumn(db, 'contact_points', col, def);
      }

      await db.exec(`
        CREATE TABLE IF NOT EXISTS website_candidates (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          company_id INTEGER NOT NULL,
          website_url TEXT NOT NULL,
          normalized_domain TEXT NOT NULL,
          discovery_source TEXT NOT NULL,
          discovery_confidence REAL NOT NULL DEFAULT 0.5,
          verification_status TEXT NOT NULL DEFAULT 'pending',
          evidence_json TEXT,
          discovered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          reviewed_by TEXT,
          reviewed_at DATETIME,
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_website_candidates_unique
          ON website_candidates(company_id, LOWER(normalized_domain));
        CREATE INDEX IF NOT EXISTS idx_website_candidates_status
          ON website_candidates(verification_status, company_id);

        CREATE TABLE IF NOT EXISTS crawl_pages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          crawl_job_id INTEGER NOT NULL,
          company_id INTEGER NOT NULL,
          url TEXT NOT NULL,
          normalized_url TEXT NOT NULL,
          depth INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          http_status INTEGER,
          content_bytes INTEGER,
          error_message TEXT,
          emails_extracted INTEGER NOT NULL DEFAULT 0,
          phones_extracted INTEGER NOT NULL DEFAULT 0,
          fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (crawl_job_id) REFERENCES crawl_jobs(id),
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_crawl_pages_unique
          ON crawl_pages(crawl_job_id, normalized_url);
        CREATE INDEX IF NOT EXISTS idx_crawl_pages_company
          ON crawl_pages(company_id, status);

        CREATE INDEX IF NOT EXISTS idx_businesses_discovery_status
          ON businesses(website_discovery_status);
        CREATE INDEX IF NOT EXISTS idx_businesses_qualification_accepted
          ON businesses(qualification_accepted, qualification_status);
        CREATE INDEX IF NOT EXISTS idx_contact_points_review
          ON contact_points(review_status, point_type);
      `);
    }
  },
  {
    version: 6,
    name: '006_stage4_apollo_ai_orchestration',
    up: async (db: Database) => {
      const businessAdditions: Array<[string, string]> = [
        ['apollo_enrichment_status', "TEXT DEFAULT 'not_enriched'"],
        ['apollo_org_id', 'TEXT'],
        ['apollo_enriched_at', 'DATETIME']
      ];
      for (const [col, def] of businessAdditions) {
        await ensureColumn(db, 'businesses', col, def);
      }

      const enrichmentAdditions: Array<[string, string]> = [
        ['credits_unknown', 'INTEGER NOT NULL DEFAULT 0'],
        ['dry_run', 'INTEGER NOT NULL DEFAULT 0']
      ];
      for (const [col, def] of enrichmentAdditions) {
        await ensureColumn(db, 'enrichment_jobs', col, def);
      }

      const aiLogAdditions: Array<[string, string]> = [
        ['company_id', 'INTEGER'],
        ['dry_run', 'INTEGER NOT NULL DEFAULT 0'],
        ['confidence', 'REAL'],
        ['validation_passed', 'INTEGER NOT NULL DEFAULT 1'],
        ['retry_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['latency_ms', 'INTEGER']
      ];
      for (const [col, def] of aiLogAdditions) {
        await ensureColumn(db, 'ai_usage_logs', col, def);
      }

      const contactAdditions: Array<[string, string]> = [
        ['contact_type', "TEXT DEFAULT 'decision_maker'"],
        ['provenance_json', 'TEXT']
      ];
      for (const [col, def] of contactAdditions) {
        await ensureColumn(db, 'contacts', col, def);
      }

      await db.exec(`
        CREATE TABLE IF NOT EXISTS integration_settings (
          provider TEXT PRIMARY KEY,
          is_enabled INTEGER NOT NULL DEFAULT 0,
          dry_run INTEGER NOT NULL DEFAULT 1,
          is_paused INTEGER NOT NULL DEFAULT 0,
          pause_reason TEXT,
          model_name TEXT,
          max_requests_per_job INTEGER NOT NULL DEFAULT 25,
          max_credits_per_job INTEGER NOT NULL DEFAULT 25,
          daily_credit_limit INTEGER NOT NULL DEFAULT 100,
          daily_budget_usd REAL NOT NULL DEFAULT 5.0,
          per_job_budget_usd REAL NOT NULL DEFAULT 2.0,
          cost_per_credit_usd REAL,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS apollo_usage_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          processing_job_id INTEGER,
          company_id INTEGER,
          endpoint TEXT NOT NULL,
          request_timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
          dry_run INTEGER NOT NULL DEFAULT 0,
          success INTEGER NOT NULL DEFAULT 0,
          http_status INTEGER,
          credits_consumed INTEGER,
          credits_unknown INTEGER NOT NULL DEFAULT 1,
          estimated_cost_usd REAL,
          actual_cost_usd REAL,
          remaining_daily_budget_usd REAL,
          error_message TEXT,
          response_metadata_json TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id),
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );

        CREATE INDEX IF NOT EXISTS idx_apollo_usage_time ON apollo_usage_logs(request_timestamp, success);
        CREATE INDEX IF NOT EXISTS idx_apollo_usage_company ON apollo_usage_logs(company_id);
        CREATE INDEX IF NOT EXISTS idx_ai_usage_company ON ai_usage_logs(company_id, task_type);
        CREATE INDEX IF NOT EXISTS idx_businesses_apollo_status ON businesses(apollo_enrichment_status);
      `);

      // Seed default-disabled, dry-run integration settings
      const defaults: Array<[string, string | null, number, number, number, number]> = [
        ['apollo', null, 25, 25, 100, 5.0],
        ['gemini', 'gemini-2.0-flash', 50, 0, 0, 5.0],
        ['groq', 'llama-3.1-8b-instant', 50, 0, 0, 2.0],
        ['claude', 'claude-3-5-haiku-latest', 25, 0, 0, 3.0]
      ];
      for (const [provider, modelName, maxReq, maxCred, dailyCred, dailyUsd] of defaults) {
        await db.run(
          `INSERT OR IGNORE INTO integration_settings (
            provider, is_enabled, dry_run, is_paused, model_name,
            max_requests_per_job, max_credits_per_job, daily_credit_limit, daily_budget_usd, per_job_budget_usd
          ) VALUES (?, 0, 1, 0, ?, ?, ?, ?, ?, ?)`,
          [provider, modelName, maxReq, maxCred, dailyCred, dailyUsd, Math.min(2.0, dailyUsd)]
        );
      }
    }
  },
  {
    version: 7,
    name: '007_stage5_qualification_jobs_qc_exports',
    up: async (db: Database) => {
      await ensureColumn(db, 'businesses', 'qualification_explanation_json', 'TEXT');
      await ensureColumn(db, 'contact_points', 'exception_approved', 'INTEGER NOT NULL DEFAULT 0');
      await ensureColumn(db, 'contact_points', 'exception_reason', 'TEXT');

      const jobAdditions: Array<[string, string]> = [
        ['batch_size', 'INTEGER NOT NULL DEFAULT 25'],
        ['concurrency', 'INTEGER NOT NULL DEFAULT 2'],
        ['max_attempts', 'INTEGER NOT NULL DEFAULT 3'],
        ['worker_id', 'TEXT'],
        ['heartbeat_at', 'DATETIME'],
        ['checkpoint_cursor', 'INTEGER NOT NULL DEFAULT 0'],
        ['avg_item_ms', 'REAL'],
        ['dead_letter_count', 'INTEGER NOT NULL DEFAULT 0']
      ];
      for (const [col, def] of jobAdditions) {
        await ensureColumn(db, 'processing_jobs', col, def);
      }

      await db.exec(`
        CREATE TABLE IF NOT EXISTS job_batches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          processing_job_id INTEGER NOT NULL,
          batch_index INTEGER NOT NULL,
          item_ids_json TEXT NOT NULL,
          item_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending',
          worker_id TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          next_retry_at DATETIME,
          claimed_at DATETIME,
          completed_at DATETIME,
          duration_ms INTEGER,
          last_error TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_job_batches_unique
          ON job_batches(processing_job_id, batch_index);
        CREATE INDEX IF NOT EXISTS idx_job_batches_claim
          ON job_batches(processing_job_id, status, next_retry_at, batch_index);

        CREATE TABLE IF NOT EXISTS job_dead_letters (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          processing_job_id INTEGER NOT NULL,
          job_batch_id INTEGER NOT NULL,
          company_id INTEGER,
          payload_json TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id),
          FOREIGN KEY (job_batch_id) REFERENCES job_batches(id)
        );
        CREATE INDEX IF NOT EXISTS idx_job_dead_letters_job
          ON job_dead_letters(processing_job_id);

        CREATE TABLE IF NOT EXISTS job_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          processing_job_id INTEGER NOT NULL,
          level TEXT NOT NULL DEFAULT 'info',
          message TEXT NOT NULL,
          details_json TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id)
        );
        CREATE INDEX IF NOT EXISTS idx_job_logs_job
          ON job_logs(processing_job_id, id);
      `);
    }
  },
  {
    version: 8,
    name: '008_drop_legacy_business_unique_index',
    up: async (db: Database) => {
      // Legacy V1 unique index on (LOWER(name), phone, website) blocked legitimate multi-source
      // records and uncertain same-name candidates flagged for manual review when phone/website are empty.
      await db.exec(`
        DROP INDEX IF EXISTS idx_business_unique;
        CREATE INDEX IF NOT EXISTS idx_businesses_name_phone_website
          ON businesses(LOWER(name), LOWER(COALESCE(phone, '')), LOWER(COALESCE(website, '')));
      `);
    }
  },
  {
    version: 9,
    name: '009_automation_overture_scheduler',
    up: async (db: Database) => {
      const businessAdditions: Array<[string, string]> = [
        ['latitude', 'REAL'],
        ['longitude', 'REAL'],
        ['overture_gers_id', 'TEXT'],
        ['overture_release_id', 'TEXT'],
        ['overture_confidence', 'REAL']
      ];
      for (const [col, def] of businessAdditions) {
        await ensureColumn(db, 'businesses', col, def);
      }

      await ensureColumn(db, 'source_records', 'release_id', 'TEXT');
      await ensureColumn(db, 'source_records', 'record_hash', 'TEXT');

      await db.exec(`
        CREATE INDEX IF NOT EXISTS idx_businesses_overture_gers
          ON businesses(overture_gers_id);
        CREATE INDEX IF NOT EXISTS idx_source_records_release
          ON source_records(source_id, release_id);

        CREATE TABLE IF NOT EXISTS source_schedules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_code TEXT NOT NULL UNIQUE,
          is_enabled INTEGER NOT NULL DEFAULT 0,
          cadence_hours INTEGER NOT NULL DEFAULT 168,
          country_filter TEXT,
          industry_filter TEXT,
          batch_limit INTEGER NOT NULL DEFAULT 100,
          dry_run INTEGER NOT NULL DEFAULT 1,
          last_checked_at DATETIME,
          last_release_id TEXT,
          last_successful_run_at DATETIME,
          next_scheduled_run_at DATETIME,
          last_status TEXT DEFAULT 'idle',
          last_error TEXT,
          config_json TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS automation_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          is_enabled INTEGER NOT NULL DEFAULT 0,
          dry_run INTEGER NOT NULL DEFAULT 1,
          auto_crawl_discovered INTEGER NOT NULL DEFAULT 1,
          auto_qualify INTEGER NOT NULL DEFAULT 1,
          daily_export_enabled INTEGER NOT NULL DEFAULT 0,
          daily_export_hour_utc INTEGER NOT NULL DEFAULT 2,
          last_daily_export_at DATETIME,
          last_daily_export_path TEXT,
          max_crawl_per_run INTEGER NOT NULL DEFAULT 25,
          crawl_concurrency INTEGER NOT NULL DEFAULT 1,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS pipeline_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          schedule_id INTEGER,
          source_code TEXT NOT NULL,
          release_id TEXT,
          dry_run INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'pending',
          current_stage TEXT,
          processing_job_id INTEGER,
          records_discovered INTEGER NOT NULL DEFAULT 0,
          records_inserted INTEGER NOT NULL DEFAULT 0,
          records_merged INTEGER NOT NULL DEFAULT 0,
          records_flagged INTEGER NOT NULL DEFAULT 0,
          websites_found INTEGER NOT NULL DEFAULT 0,
          emails_extracted INTEGER NOT NULL DEFAULT 0,
          phones_extracted INTEGER NOT NULL DEFAULT 0,
          qualified_count INTEGER NOT NULL DEFAULT 0,
          export_file_path TEXT,
          retry_count INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          started_at DATETIME,
          completed_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (schedule_id) REFERENCES source_schedules(id),
          FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id)
        );
        CREATE INDEX IF NOT EXISTS idx_pipeline_runs_status
          ON pipeline_runs(status, source_code);
      `);

      await db.run(
        `INSERT OR IGNORE INTO data_sources (code, name, source_type, license_notice, is_enabled)
         VALUES (
           'overture_places',
           'Overture Maps Places',
           'geoparquet_stac',
           'Overture Maps Foundation Places dataset (CDLA-Permissive-2.0); underlying source attributions preserved per record.',
           1
         )`
      );

      await db.run(
        `INSERT OR IGNORE INTO automation_settings (id, is_enabled, dry_run, auto_crawl_discovered, auto_qualify, daily_export_enabled)
         VALUES (1, 0, 1, 1, 1, 0)`
      );

      const defaultSchedules: Array<[string, number, number]> = [
        ['overture_places', 720, 100],      // monthly release check
        ['companies_house', 720, 100],      // monthly bulk / incremental
        ['openstreetmap', 168, 100],        // weekly extract
        ['sec_edgar', 168, 100],            // weekly filings
        ['official_website_seed', 168, 100] // weekly seed check
      ];
      for (const [code, cadenceHours, batchLimit] of defaultSchedules) {
        await db.run(
          `INSERT OR IGNORE INTO source_schedules (source_code, is_enabled, cadence_hours, batch_limit, dry_run, last_status)
           VALUES (?, 0, ?, ?, 1, 'idle')`,
          [code, cadenceHours, batchLimit]
        );
      }
    }
  },
  {
    version: 10,
    name: '010_tavily_website_discovery',
    up: async (db: Database) => {
      await ensureColumn(db, 'businesses', 'website_discovery_query', 'TEXT');
      await ensureColumn(db, 'businesses', 'website_discovery_source_url', 'TEXT');
      await ensureColumn(db, 'businesses', 'website_discovery_error', 'TEXT');

      await ensureColumn(db, 'website_candidates', 'search_query', 'TEXT');
      await ensureColumn(db, 'website_candidates', 'source_result_url', 'TEXT');

      await db.exec(`
        CREATE TABLE IF NOT EXISTS website_discovery_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          company_id INTEGER,
          search_provider TEXT NOT NULL DEFAULT 'tavily',
          search_query TEXT NOT NULL,
          search_depth TEXT NOT NULL DEFAULT 'basic',
          status TEXT NOT NULL,
          selected_website_url TEXT,
          selected_domain TEXT,
          source_result_url TEXT,
          confidence_score REAL,
          credits_consumed INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          results_json TEXT,
          searched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (company_id) REFERENCES businesses(id)
        );
        CREATE INDEX IF NOT EXISTS idx_website_discovery_logs_company
          ON website_discovery_logs(company_id, searched_at);
        CREATE INDEX IF NOT EXISTS idx_website_discovery_logs_status
          ON website_discovery_logs(status);
      `);
    }
  },
  {
    version: 11,
    name: '011_website_candidate_verification',
    up: async (db: Database) => {
      await ensureColumn(db, 'website_candidates', 'verification_score', 'INTEGER');
      await ensureColumn(db, 'website_candidates', 'recommended_decision', 'TEXT');
      await ensureColumn(db, 'website_candidates', 'verification_explanation_json', 'TEXT');
      await ensureColumn(db, 'website_candidates', 'extracted_identity_json', 'TEXT');
      await ensureColumn(db, 'website_candidates', 'verified_at', 'DATETIME');
      await ensureColumn(db, 'website_candidates', 'auto_approved', 'INTEGER NOT NULL DEFAULT 0');
      await ensureColumn(db, 'website_candidates', 'verification_error', 'TEXT');

      await ensureColumn(db, 'automation_settings', 'auto_verify_candidates', 'INTEGER NOT NULL DEFAULT 0');

      await db.exec(`
        CREATE INDEX IF NOT EXISTS idx_website_candidates_decision
          ON website_candidates(recommended_decision, verification_status);
      `);
    }
  }
];

function computeChecksum(migration: { version: number; name: string; up: (db: AppDatabase) => Promise<void> }): string {
  return crypto
    .createHash('sha256')
    .update(`${migration.version}:${migration.name}:${migration.up.toString()}`)
    .digest('hex')
    .slice(0, 16);
}

export async function runMigrations(db: AppDatabase): Promise<AppliedMigration[]> {
  if (db.dialect === 'postgres') {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);
  } else {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
  }

  const applied = await db.all<AppliedMigration[]>(
    `SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC`
  );
  const appliedMap = new Map<number, AppliedMigration>(applied.map((m) => [m.version, m]));

  const migrationsToRun = db.dialect === 'postgres' ? PG_MIGRATIONS : MIGRATIONS;

  for (const migration of migrationsToRun) {
    const checksum = computeChecksum(migration);
    const existing = appliedMap.get(migration.version);
    if (existing) {
      if (existing.name !== migration.name) {
        throw new Error(
          `Migration version ${migration.version} name mismatch: expected ${migration.name}, found ${existing.name}`
        );
      }
      continue;
    }

    await db.withTransaction(async (tx) => {
      await migration.up(tx);
      await tx.run(
        `INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)`,
        [migration.version, migration.name, checksum]
      );
    });
  }

  return db.all<AppliedMigration[]>(
    `SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC`
  );
}

