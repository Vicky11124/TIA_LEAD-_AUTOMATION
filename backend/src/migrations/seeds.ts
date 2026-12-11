export const SEED_DATA_SOURCES: Array<[string, string, string, string]> = [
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

export const SEED_COUNTRIES: Array<[string, string, string, string, string[]]> = [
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

export const SEED_INDUSTRIES: Array<[string, string, string, string[]]> = [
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

export const SEED_INDUSTRY_MAPPINGS: Array<[string, string, string, string, number]> = [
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

export const SEED_INTEGRATION_SETTINGS: Array<[string, string | null, number, number, number, number]> = [
  ['apollo', null, 25, 25, 100, 5.0],
  ['gemini', 'gemini-2.0-flash', 50, 0, 0, 5.0],
  ['groq', 'llama-3.1-8b-instant', 50, 0, 0, 2.0],
  ['claude', 'claude-3-5-haiku-latest', 25, 0, 0, 3.0]
];

export const SEED_SCHEDULES: Array<[string, number, number]> = [
  ['overture_places', 720, 100],
  ['companies_house', 720, 100],
  ['openstreetmap', 168, 100],
  ['sec_edgar', 168, 100],
  ['official_website_seed', 168, 100]
];

