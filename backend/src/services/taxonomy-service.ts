import { Database } from '../db';

export interface CountryRecord {
  code: string;
  name: string;
  region: string;
  calling_code: string;
  is_enabled: number;
  aliases: string[];
}

export interface IndustryMappingRecord {
  id: number;
  industry_code: string;
  mapping_type: string;
  source_pattern: string;
  source_label: string | null;
  priority: number;
}

export interface IndustryRecord {
  code: string;
  name: string;
  description: string | null;
  is_enabled: number;
  is_custom: number;
  keywords: string[];
  mappings: IndustryMappingRecord[];
}

export async function listCountries(
  db: Database,
  filters: { enabledOnly?: boolean; region?: string; search?: string } = {}
): Promise<CountryRecord[]> {
  const conds: string[] = [];
  const params: any[] = [];

  if (filters.enabledOnly) {
    conds.push('is_enabled = 1');
  }
  if (filters.region && filters.region.trim()) {
    conds.push('LOWER(region) LIKE ?');
    params.push(`%${filters.region.trim().toLowerCase()}%`);
  }
  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    conds.push('(LOWER(code) LIKE ? OR LOWER(name) LIKE ? OR LOWER(aliases_json) LIKE ?)');
    params.push(q, q, q);
  }

  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await db.all<any[]>(`SELECT * FROM countries ${where} ORDER BY is_enabled DESC, name ASC`, params);
  return rows.map((r) => ({
    code: r.code,
    name: r.name,
    region: r.region,
    calling_code: r.calling_code,
    is_enabled: r.is_enabled,
    aliases: JSON.parse(r.aliases_json || '[]')
  }));
}

export async function setCountryEnabled(
  db: Database,
  code: string,
  isEnabled: boolean
): Promise<CountryRecord | null> {
  const iso = code.trim().toUpperCase();
  const res = await db.run(
    `UPDATE countries SET is_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?`,
    [isEnabled ? 1 : 0, iso]
  );
  if (!res.changes) return null;
  const rows = await listCountries(db, {});
  return rows.find((r) => r.code === iso) || null;
}

export async function listIndustries(
  db: Database,
  filters: { enabledOnly?: boolean; search?: string } = {}
): Promise<IndustryRecord[]> {
  const conds: string[] = [];
  const params: any[] = [];
  if (filters.enabledOnly) conds.push('is_enabled = 1');
  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    conds.push('(LOWER(code) LIKE ? OR LOWER(name) LIKE ? OR LOWER(COALESCE(description, \'\')) LIKE ?)');
    params.push(q, q, q);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await db.all<any[]>(`SELECT * FROM industries ${where} ORDER BY is_enabled DESC, is_custom ASC, name ASC`, params);
  const mappings = await db.all<IndustryMappingRecord[]>(
    `SELECT id, industry_code, mapping_type, source_pattern, source_label, priority FROM industry_mappings ORDER BY priority ASC, id ASC`
  );

  const byInd = new Map<string, IndustryMappingRecord[]>();
  for (const m of mappings) {
    if (!byInd.has(m.industry_code)) byInd.set(m.industry_code, []);
    byInd.get(m.industry_code)!.push(m);
  }

  return rows.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    is_enabled: r.is_enabled,
    is_custom: r.is_custom,
    keywords: JSON.parse(r.keywords_json || '[]'),
    mappings: byInd.get(r.code) || []
  }));
}

export async function createIndustry(
  db: Database,
  input: {
    code?: string;
    name: string;
    description?: string;
    keywords?: string[];
    mappings?: Array<{ mappingType: string; sourcePattern: string; sourceLabel?: string; priority?: number }>;
  }
): Promise<IndustryRecord> {
  const name = input.name.trim();
  if (!name) throw new Error('Industry name is required');

  const code = (
    input.code?.trim() ||
    name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
  ).toLowerCase();

  if (!code) throw new Error('Invalid industry code');

  const keywords = (input.keywords || []).map((k) => k.trim().toLowerCase()).filter(Boolean);

  await db.run(
    `INSERT INTO industries (code, name, description, is_enabled, is_custom, keywords_json)
     VALUES (?, ?, ?, 1, 1, ?)`,
    [code, name, input.description?.trim() || null, JSON.stringify(keywords)]
  );

  if (Array.isArray(input.mappings)) {
    for (const m of input.mappings) {
      await addIndustryMapping(db, {
        industryCode: code,
        mappingType: m.mappingType,
        sourcePattern: m.sourcePattern,
        sourceLabel: m.sourceLabel,
        priority: m.priority
      });
    }
  }

  const all = await listIndustries(db, {});
  return all.find((i) => i.code === code)!;
}

export async function setIndustryEnabled(
  db: Database,
  code: string,
  isEnabled: boolean
): Promise<IndustryRecord | null> {
  const cleanCode = code.trim().toLowerCase();
  const res = await db.run(
    `UPDATE industries SET is_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?`,
    [isEnabled ? 1 : 0, cleanCode]
  );
  if (!res.changes) return null;
  const all = await listIndustries(db, {});
  return all.find((i) => i.code === cleanCode) || null;
}

export async function addIndustryMapping(
  db: Database,
  input: {
    industryCode: string;
    mappingType: string;
    sourcePattern: string;
    sourceLabel?: string;
    priority?: number;
  }
): Promise<IndustryMappingRecord> {
  const industryCode = input.industryCode.trim().toLowerCase();
  const mappingType = input.mappingType.trim().toLowerCase();
  const sourcePattern = input.sourcePattern.trim();
  if (!industryCode || !mappingType || !sourcePattern) {
    throw new Error('industryCode, mappingType, and sourcePattern are required');
  }

  await db.run(
    `INSERT INTO industry_mappings (industry_code, mapping_type, source_pattern, source_label, priority)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(mapping_type, LOWER(source_pattern)) DO UPDATE SET
       industry_code = excluded.industry_code,
       source_label = excluded.source_label,
       priority = excluded.priority`,
    [industryCode, mappingType, sourcePattern, input.sourceLabel?.trim() || null, input.priority ?? 50]
  );

  const row = await db.get<IndustryMappingRecord>(
    `SELECT id, industry_code, mapping_type, source_pattern, source_label, priority
     FROM industry_mappings WHERE mapping_type = ? AND LOWER(source_pattern) = LOWER(?)`,
    [mappingType, sourcePattern]
  );
  return row!;
}

export interface IndustryResolutionInput {
  sicCodes?: string[];
  naicsCodes?: string[];
  osmTags?: Record<string, string>;
  rawLabel?: string;
  sicMappingType?: 'sic_uk' | 'sic_us';
}

export interface IndustryResolutionResult {
  industryRaw?: string;
  industryNormalized: string;
  matchedRule?: string;
}

export async function resolveIndustry(
  db: Database,
  input: IndustryResolutionInput
): Promise<IndustryResolutionResult> {
  const mappings = await db.all<Array<IndustryMappingRecord & { industry_enabled: number }>>(
    `SELECT im.id, im.industry_code, im.mapping_type, im.source_pattern, im.source_label, im.priority, i.is_enabled as industry_enabled
     FROM industry_mappings im
     JOIN industries i ON i.code = im.industry_code
     ORDER BY im.priority ASC, LENGTH(im.source_pattern) DESC`
  );

  const sicList = (input.sicCodes || []).map((s) => s.replace(/\D/g, '')).filter(Boolean);
  const naicsList = (input.naicsCodes || []).map((s) => s.replace(/\D/g, '')).filter(Boolean);
  const rawLabel = (input.rawLabel || '').trim();

  // 1. SIC mapping (UK or US)
  if (sicList.length > 0) {
    const allowedTypes = input.sicMappingType ? [input.sicMappingType] : ['sic_uk', 'sic_us'];
    const sicMappings = mappings.filter((m) => allowedTypes.includes(m.mapping_type) && m.industry_enabled === 1);
    for (const code of sicList) {
      for (const m of sicMappings) {
        if (code.startsWith(m.source_pattern)) {
          return {
            industryRaw: rawLabel || code,
            industryNormalized: m.industry_code,
            matchedRule: `${m.mapping_type}:${m.source_pattern}`
          };
        }
      }
    }
  }

  // 2. NAICS mapping
  if (naicsList.length > 0) {
    const naicsMappings = mappings.filter((m) => m.mapping_type === 'naics' && m.industry_enabled === 1);
    for (const code of naicsList) {
      for (const m of naicsMappings) {
        if (code.startsWith(m.source_pattern)) {
          return {
            industryRaw: rawLabel || code,
            industryNormalized: m.industry_code,
            matchedRule: `naics:${m.source_pattern}`
          };
        }
      }
    }
  }

  // 3. OSM tags mapping (exact tag match first, then wildcard key=*)
  if (input.osmTags) {
    const osmMappings = mappings.filter((m) => m.mapping_type === 'osm_tag' && m.industry_enabled === 1);
    const entries = Object.entries(input.osmTags).map(([k, v]) => `${k.toLowerCase()}=${v.toLowerCase()}`);
    for (const m of osmMappings) {
      const pat = m.source_pattern.toLowerCase();
      if (!pat.endsWith('=*') && entries.includes(pat)) {
        return {
          industryRaw: rawLabel || pat,
          industryNormalized: m.industry_code,
          matchedRule: `osm_tag:${pat}`
        };
      }
    }
    for (const m of osmMappings) {
      const pat = m.source_pattern.toLowerCase();
      if (pat.endsWith('=*')) {
        const keyPrefix = pat.slice(0, -1); // "shop="
        const hit = entries.find((e) => e.startsWith(keyPrefix));
        if (hit) {
          return {
            industryRaw: rawLabel || hit,
            industryNormalized: m.industry_code,
            matchedRule: `osm_tag:${pat}`
          };
        }
      }
    }
  }

  // 4. Custom source_label mapping & industry keyword matching
  if (rawLabel) {
    const lowerLabel = rawLabel.toLowerCase();
    const labelMappings = mappings.filter(
      (m) => (m.mapping_type === 'source_label' || m.mapping_type === 'keyword') && m.industry_enabled === 1
    );
    for (const m of labelMappings) {
      if (lowerLabel.includes(m.source_pattern.toLowerCase())) {
        return {
          industryRaw: rawLabel,
          industryNormalized: m.industry_code,
          matchedRule: `${m.mapping_type}:${m.source_pattern}`
        };
      }
    }

    const industries = await listIndustries(db, { enabledOnly: true });
    for (const ind of industries) {
      if (ind.code === 'other') continue;
      if (ind.name.toLowerCase() === lowerLabel || ind.code === lowerLabel) {
        return {
          industryRaw: rawLabel,
          industryNormalized: ind.code,
          matchedRule: `industry_exact:${ind.code}`
        };
      }
      for (const kw of ind.keywords) {
        if (kw && lowerLabel.includes(kw.toLowerCase())) {
          return {
            industryRaw: rawLabel,
            industryNormalized: ind.code,
            matchedRule: `keyword:${kw}`
          };
        }
      }
    }
  }

  return {
    industryRaw: rawLabel || undefined,
    industryNormalized: 'other',
    matchedRule: 'fallback:other'
  };
}

