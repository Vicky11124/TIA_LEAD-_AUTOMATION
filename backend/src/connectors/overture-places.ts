import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import axios from 'axios';
import { normalizeCountry } from '../normalization/normalizer';
import {
  ConnectorCandidate,
  ConnectorError,
  ConnectorImportOptions,
  ConnectorImportResult,
  ConnectorMetadata,
  SourceConnector
} from './types';

const execFileAsync = promisify(execFile);

export const OVERTURE_STAC_CATALOG_URL = 'https://stac.overturemaps.org/catalog.json';

export interface OvertureReleaseInfo {
  releaseId: string;
  catalogUrl: string;
  placesCollectionUrl: string;
  parquetUri: string;
  parquetUris: string[];
  changelogUrl?: string;
  publishedAt?: string;
  isNewerThanLast?: boolean;
}

const COUNTRY_BBOX_MAP: Record<string, [number, number, number, number]> = {
  GB: [-8.65, 49.86, 1.77, 60.86],
  UK: [-8.65, 49.86, 1.77, 60.86],
  US: [-125.0, 24.3, -66.9, 49.5],
  AE: [51.5, 22.6, 56.4, 26.2],
  PK: [60.8, 23.6, 77.9, 37.1],
  IE: [-10.7, 51.3, -5.9, 55.5],
  DE: [5.8, 47.2, 15.1, 55.1],
  FR: [-5.2, 41.3, 9.6, 51.2],
  NL: [3.3, 50.7, 7.3, 53.6]
};

function boxesOverlap(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

export type DuckDbQueryExecutor = (sql: string) => Promise<Array<Record<string, any>>>;

export interface OvertureFetchOptions extends ConnectorImportOptions {
  stacCatalogUrl?: string;
  releaseId?: string;
  categories?: string[];
  minConfidence?: number;
  bbox?: [number, number, number, number]; // [minLon, minLat, maxLon, maxLat]
  queryExecutor?: DuckDbQueryExecutor;
}

const INDUSTRY_TO_OVERTURE_CATEGORIES: Record<string, string[]> = {
  retail: ['retail', 'shopping', 'supermarket', 'clothing_store', 'electronics_store', 'furniture_store', 'department_store'],
  hospitality: ['restaurant', 'hotel', 'cafe', 'bar', 'pub', 'bakery', 'fast_food_restaurant', 'resort'],
  financial_services: ['bank', 'financial_service', 'insurance_agency', 'credit_union', 'investment_service'],
  estate_agents: ['real_estate_agency', 'real_estate', 'property_management'],
  law_firms: ['lawyer', 'legal_services', 'law_firm', 'notary_public'],
  accounting: ['accountant', 'accounting', 'tax_consultant', 'bookkeeping_service'],
  construction: ['contractor', 'construction', 'plumber', 'electrician', 'roofing_contractor'],
  technology: ['software_company', 'it_services', 'computer_repair', 'web_designer'],
  healthcare: ['medical_clinic', 'dentist', 'pharmacy', 'hospital', 'doctor']
};

function sanitizeIso2(country?: string): string | undefined {
  if (!country) return undefined;
  const norm = normalizeCountry(country);
  const code = (norm.countryCode || country).trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : undefined;
}

function sanitizeCategoryToken(cat: string): string | null {
  const clean = cat.trim().toLowerCase();
  return /^[a-z0-9_]+$/.test(clean) ? clean : null;
}

export async function discoverLatestOvertureRelease(options: {
  stacCatalogUrl?: string;
  lastReleaseId?: string | null;
  countryCode?: string;
  bbox?: [number, number, number, number];
  httpGet?: (url: string, headers?: Record<string, string>) => Promise<any>;
} = {}): Promise<OvertureReleaseInfo> {
  const catalogUrl = options.stacCatalogUrl || OVERTURE_STAC_CATALOG_URL;
  const fetcher = options.httpGet || (async (url: string) => (await axios.get(url, { timeout: 15000 })).data);
  const root = await fetcher(catalogUrl);

  let releaseId: string | undefined = typeof root?.latest === 'string' ? root.latest : undefined;
  const childLinks: Array<{ rel?: string; href?: string; title?: string; latest?: boolean }> = Array.isArray(root?.links)
    ? root.links
    : [];

  if (!releaseId) {
    const latestChild = childLinks.find((l) => l.latest && typeof l.href === 'string');
    if (latestChild?.href) {
      const m = String(latestChild.href).match(/(\d{4}-\d{2}-\d{2}\.\d+)/);
      if (m) releaseId = m[1];
    }
  }

  if (!releaseId) {
    const releaseCandidates = childLinks
      .filter((l) => l.rel === 'child' && typeof l.href === 'string')
      .map((l) => {
        const m = String(l.href).match(/(\d{4}-\d{2}-\d{2}\.\d+)/);
        return m ? m[1] : null;
      })
      .filter((x): x is string => Boolean(x))
      .sort()
      .reverse();
    releaseId = releaseCandidates[0];
  }

  if (!releaseId) {
    throw new Error('Could not discover latest Overture Maps release ID from STAC catalog');
  }

  const baseStac = catalogUrl.replace(/\/catalog\.json$/i, '');
  let placesCollectionUrl = `${baseStac}/${releaseId}/places/place/collection.json`;

  const targetBbox =
    options.bbox ||
    (options.countryCode ? COUNTRY_BBOX_MAP[sanitizeIso2(options.countryCode) || ''] : undefined);

  let parquetUri = `https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release/${releaseId}/theme=places/type=place/*.parquet`;
  let parquetUris: string[] = [parquetUri];
  let publishedAt: string | undefined;
  let changelogUrl: string | undefined = `https://docs.overturemaps.org/release/${releaseId}/`;

  try {
    let placesCol: any = null;
    try {
      placesCol = await fetcher(placesCollectionUrl);
    } catch {
      // Fallback for mocked tests or alternative STAC layout
      const altUrl = `${baseStac}/${releaseId}/places/collection.json`;
      placesCol = await fetcher(altUrl);
      placesCollectionUrl = altUrl;
    }

    if (placesCol?.assets) {
      for (const asset of Object.values<any>(placesCol.assets)) {
        if (typeof asset?.href === 'string' && asset.href.includes('parquet')) {
          parquetUri = asset.href;
          parquetUris = [parquetUri];
          break;
        }
      }
    }

    // Live STAC collection links individual spatial shard items (e.g., 00000/00000.json ..)
    const itemLinks: Array<{ href: string }> = Array.isArray(placesCol?.links)
      ? placesCol.links.filter((l: any) => l.rel === 'item' && typeof l.href === 'string')
      : [];

    if (itemLinks.length > 0) {
      const colBboxes: any[] = Array.isArray(placesCol?.extent?.spatial?.bbox)
        ? placesCol.extent.spatial.bbox
        : [];
      const matchedIndices: number[] = [];

      if (targetBbox && colBboxes.length === itemLinks.length + 1) {
        const scored: Array<{ idx: number; score: number }> = [];
        for (let i = 0; i < itemLinks.length; i++) {
          const b = colBboxes[i + 1];
          if (Array.isArray(b) && b.length === 4 && boxesOverlap(targetBbox, b as [number, number, number, number])) {
            const ow = Math.max(0, Math.min(targetBbox[2], b[2]) - Math.max(targetBbox[0], b[0]));
            const oh = Math.max(0, Math.min(targetBbox[3], b[3]) - Math.max(targetBbox[1], b[1]));
            const shardArea = Math.max(0.01, (b[2] - b[0]) * (b[3] - b[1]));
            scored.push({ idx: i, score: (ow * oh) / shardArea });
          }
        }
        scored.sort((a, b) => b.score - a.score);
        matchedIndices.push(...scored.map((s) => s.idx));
      }

      const indicesToFetch = matchedIndices.length > 0
        ? matchedIndices
        : itemLinks.map((_, i) => i).slice(0, 4);

      const resolvedShardUris: string[] = [];
      for (const idx of indicesToFetch) {
        try {
          const itemUrl = new URL(itemLinks[idx].href, placesCollectionUrl).toString();
          const itemJson = await fetcher(itemUrl);
          if (
            targetBbox &&
            Array.isArray(itemJson?.bbox) &&
            itemJson.bbox.length === 4 &&
            !boxesOverlap(targetBbox, itemJson.bbox)
          ) {
            continue;
          }
          const href =
            itemJson?.assets?.aws?.href ||
            itemJson?.assets?.azure?.href ||
            itemJson?.assets?.parquet?.href;
          if (typeof href === 'string' && href.includes('.parquet')) {
            resolvedShardUris.push(href);
          }
          if (!publishedAt && itemJson?.properties?.datetime) {
            publishedAt = String(itemJson.properties.datetime);
          }
        } catch {
          // Ignore individual shard fetch issue and continue
        }
      }

      if (resolvedShardUris.length > 0) {
        parquetUris = resolvedShardUris;
        parquetUri = resolvedShardUris[0];
      }
    }

    if (!publishedAt && placesCol?.extent?.temporal?.interval?.[0]?.[0]) {
      publishedAt = String(placesCol.extent.temporal.interval[0][0]);
    }
    const clLink = Array.isArray(placesCol?.links)
      ? placesCol.links.find((l: any) => l.rel === 'changelog' || l.rel === 'release-notes')
      : undefined;
    if (clLink?.href) changelogUrl = String(clLink.href);
  } catch {
    // Collection metadata optional; fallback to canonical release GeoParquet path
  }

  const isNewerThanLast = !options.lastReleaseId || releaseId > options.lastReleaseId;

  return {
    releaseId,
    catalogUrl,
    placesCollectionUrl,
    parquetUri,
    parquetUris,
    changelogUrl,
    publishedAt,
    isNewerThanLast
  };
}

export function buildOvertureDuckDbQuery(params: {
  parquetUri: string | string[];
  countryCode?: string;
  categories?: string[];
  minConfidence?: number;
  bbox?: [number, number, number, number];
  limit: number;
  offset: number;
}): string {
  const uris = Array.isArray(params.parquetUri) ? params.parquetUri : [params.parquetUri];
  const fromExpr = uris.length === 1
    ? `read_parquet('${uris[0].replace(/'/g, "''")}')`
    : `read_parquet([${uris.map((u) => `'${u.replace(/'/g, "''")}'`).join(', ')}])`;

  const whereClauses: string[] = [
    'names.primary IS NOT NULL',
    "(operating_status IS NULL OR operating_status = 'open')"
  ];

  if (params.countryCode) {
    const iso = sanitizeIso2(params.countryCode);
    if (iso) {
      whereClauses.push(`addresses[1].country = '${iso}'`);
    }
  }

  if (params.categories && params.categories.length > 0) {
    const safeCats = params.categories
      .map(sanitizeCategoryToken)
      .filter((c): c is string => Boolean(c));
    if (safeCats.length > 0) {
      const catList = safeCats.map((c) => `'${c}'`).join(', ');
      whereClauses.push(`(taxonomy.primary IN (${catList}) OR basic_category IN (${catList}))`);
    }
  }

  if (params.minConfidence !== undefined && Number.isFinite(params.minConfidence)) {
    const conf = Math.max(0, Math.min(1, Number(params.minConfidence)));
    whereClauses.push(`confidence >= ${conf}`);
  }

  const effectiveBbox =
    params.bbox && params.bbox.length === 4 && params.bbox.every((n) => Number.isFinite(n))
      ? params.bbox
      : params.countryCode
        ? COUNTRY_BBOX_MAP[sanitizeIso2(params.countryCode) || '']
        : undefined;

  if (effectiveBbox) {
    const [minLon, minLat, maxLon, maxLat] = effectiveBbox;
    whereClauses.push(
      `bbox.xmin >= ${minLon} AND bbox.xmax <= ${maxLon} AND bbox.ymin >= ${minLat} AND bbox.ymax <= ${maxLat}`
    );
  }

  const limit = Math.min(1000, Math.max(1, Math.floor(params.limit)));
  const offset = Math.max(0, Math.floor(params.offset));

  return `
    INSTALL httpfs;
    LOAD httpfs;
    SET enable_progress_bar = false;
    SELECT
      id,
      names.primary AS name,
      taxonomy.primary AS category_primary,
      taxonomy.alternates AS category_alternate,
      basic_category,
      operating_status,
      confidence,
      addresses[1].freeform AS address_freeform,
      addresses[1].locality AS locality,
      addresses[1].region AS region,
      addresses[1].postcode AS postcode,
      addresses[1].country AS country_code,
      websites[1] AS website,
      emails[1] AS email,
      phones[1] AS phone,
      (bbox.ymin + bbox.ymax) / 2.0 AS latitude,
      (bbox.xmin + bbox.xmax) / 2.0 AS longitude,
      sources
    FROM ${fromExpr}
    WHERE ${whereClauses.join(' AND ')}
    LIMIT ${limit} OFFSET ${offset};
  `.trim();
}

export async function checkDuckDbAvailability(): Promise<{
  available: boolean;
  runtime: 'python_duckdb' | 'duckdb_cli' | 'none';
  mode: 'python_duckdb' | 'duckdb_cli' | 'none';
  command?: string;
  detail: string;
  details: string;
}> {
  const pythonCandidates = [
    process.env.PYTHON_BIN?.trim(),
    'python3',
    'python'
  ].filter((c): c is string => Boolean(c));

  for (const pyCmd of pythonCandidates) {
    try {
      const { stdout } = await execFileAsync(pyCmd, ['-c', 'import duckdb; print(duckdb.__version__)'], { timeout: 4000 });
      const detail = `Python duckdb ${stdout.trim()} (${pyCmd})`;
      return { available: true, runtime: 'python_duckdb', mode: 'python_duckdb', command: pyCmd, detail, details: detail };
    } catch { /* try next python binary */ }
  }

  const cliCandidates = [
    process.env.DUCKDB_BIN?.trim(),
    'duckdb',
    path.resolve(__dirname, '..', '..', 'bin', process.platform === 'win32' ? 'duckdb.exe' : 'duckdb')
  ].filter((c): c is string => Boolean(c));

  for (const cliCmd of cliCandidates) {
    try {
      if (path.isAbsolute(cliCmd) && !fs.existsSync(cliCmd)) continue;
      const { stdout } = await execFileAsync(cliCmd, ['--version'], { timeout: 4000 });
      const detail = `DuckDB CLI ${stdout.trim()} (${cliCmd})`;
      return { available: true, runtime: 'duckdb_cli', mode: 'duckdb_cli', command: cliCmd, detail, details: detail };
    } catch { /* try next CLI binary */ }
  }

  const detail = 'Neither Python duckdb ("pip install duckdb" / python3) nor duckdb CLI executable is installed. Local GeoJSON/JSON fixtures still work without DuckDB.';
  return {
    available: false,
    runtime: 'none',
    mode: 'none',
    detail,
    details: detail
  };
}

export const defaultDuckDbExecutor: DuckDbQueryExecutor = async (sql: string) => {
  const avail = await checkDuckDbAvailability();
  if (!avail.available || !avail.command) {
    throw new Error(avail.detail);
  }

  if (avail.runtime === 'python_duckdb') {
    const marker = '__TIA_DUCKDB_JSON_BEGIN__';
    const pyScript = [
      'import sys, json, duckdb',
      'sql = sys.stdin.read()',
      'con = duckdb.connect(":memory:")',
      'con.execute("SET enable_progress_bar = false;")',
      'res = con.execute(sql).fetchall()',
      'cols = [d[0] for d in con.description] if con.description else []',
      `print("${marker}")`,
      'print(json.dumps([dict(zip(cols, row)) for row in res], default=str))'
    ].join('\n');

    const child = execFile(avail.command, ['-c', pyScript], { timeout: 180000, maxBuffer: 25 * 1024 * 1024 });
    child.stdin?.write(sql);
    child.stdin?.end();
    const stdout = await new Promise<string>((resolve, reject) => {
      let out = '';
      let err = '';
      child.stdout?.on('data', (d) => { out += d; });
      child.stderr?.on('data', (d) => { err += d; });
      child.on('close', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(err || `DuckDB Python exit code ${code}`));
      });
    });
    const idx = stdout.indexOf(marker);
    const jsonText = idx >= 0 ? stdout.slice(idx + marker.length).trim() : stdout.trim();
    return JSON.parse(jsonText || '[]');
  }

  const { stdout } = await execFileAsync(avail.command, ['-json', '-c', sql], { timeout: 180000, maxBuffer: 25 * 1024 * 1024 });
  return JSON.parse(stdout || '[]');
};

function computeRecordHash(obj: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

function mapOvertureRowToCandidate(
  row: any,
  releaseId: string,
  retrievedAt: string
): ConnectorCandidate | null {
  const props = row?.properties ? row.properties : row;
  const gersId = String(row?.id || props?.id || props?.gers_id || '').trim();
  const name = String(
    props?.name || props?.names?.primary || ''
  ).trim();
  if (!gersId || !name) return null;

  const firstAddr = Array.isArray(props?.addresses) ? props.addresses[0] : undefined;
  const address = props?.address_freeform || firstAddr?.freeform || props?.address || undefined;
  const city = props?.locality || firstAddr?.locality || props?.city || undefined;
  const state = props?.region || firstAddr?.region || props?.state || undefined;
  const zip = props?.postcode || firstAddr?.postcode || props?.zip || undefined;
  const rawCountry = props?.country_code || firstAddr?.country || props?.country || undefined;
  const normCountry = normalizeCountry(rawCountry);

  const primaryCat =
    props?.category_primary ||
    props?.taxonomy?.primary ||
    props?.categories?.primary ||
    props?.basic_category ||
    props?.category ||
    undefined;
  const altCats = Array.isArray(props?.category_alternate)
    ? props.category_alternate
    : Array.isArray(props?.taxonomy?.alternates)
      ? props.taxonomy.alternates
      : Array.isArray(props?.categories?.alternate)
        ? props.categories.alternate
        : [];

  const website = props?.website || (Array.isArray(props?.websites) ? props.websites[0] : undefined);
  const email = props?.email || (Array.isArray(props?.emails) ? props.emails[0] : undefined);
  const phone = props?.phone || (Array.isArray(props?.phones) ? props.phones[0] : undefined);
  const confidence = props?.confidence !== undefined ? Number(props.confidence) : undefined;

  const coords = row?.geometry?.coordinates;
  const latitude = props?.latitude !== undefined
    ? Number(props.latitude)
    : Array.isArray(coords) && coords.length >= 2
      ? Number(coords[1])
      : undefined;
  const longitude = props?.longitude !== undefined
    ? Number(props.longitude)
    : Array.isArray(coords) && coords.length >= 2
      ? Number(coords[0])
      : undefined;

  const sources = Array.isArray(props?.sources) ? props.sources : [];
  const sourceNames = sources.map((s: any) => s?.dataset).filter(Boolean);
  const sourceAttribution = sourceNames.length > 0 ? sourceNames.join(', ') : 'Overture Maps Foundation';
  const rawPayload = {
    ...props,
    releaseId,
    gersId,
    categories: { primary: primaryCat, alternate: altCats },
    sources,
    sourceAttribution,
    coordinates: latitude !== undefined && longitude !== undefined ? { latitude, longitude } : undefined
  };

  return {
    externalId: gersId,
    sourceCode: 'overture_places',
    sourceUrl: `https://explore.overturemaps.org/#place=${encodeURIComponent(gersId)}`,
    retrievedAt,
    name,
    categoryRaw: primaryCat ? `${primaryCat}${altCats.length > 0 ? ` (${altCats.slice(0, 3).join(', ')})` : ''}` : undefined,
    address,
    city,
    state,
    zip,
    country: normCountry.countryName || rawCountry,
    countryCode: normCountry.countryCode || (rawCountry && String(rawCountry).length === 2 ? String(rawCountry).toUpperCase() : undefined),
    addressType: address ? 'trading' : 'unknown',
    website: website || undefined,
    email: email || undefined,
    phone: phone || undefined,
    latitude: Number.isFinite(latitude) ? latitude : undefined,
    longitude: Number.isFinite(longitude) ? longitude : undefined,
    overtureGersId: gersId,
    releaseId,
    confidence: Number.isFinite(confidence) ? confidence : undefined,
    recordHash: computeRecordHash(rawPayload),
    rawPayload
  };
}

export function resolveOvertureCategoriesForIndustry(industryCode?: string): string[] {
  if (!industryCode) return [];
  return INDUSTRY_TO_OVERTURE_CATEGORIES[industryCode.toLowerCase()] || [];
}

export class OverturePlacesConnector implements SourceConnector {
  getMetadata(): ConnectorMetadata {
    return {
      code: 'overture_places',
      name: 'Overture Maps Places',
      sourceType: 'geoparquet_stac',
      supportedCountries: ['GB', 'US', 'AE', 'PK', 'DE', 'FR', 'NL', 'IE', 'ES', 'IT', 'CH', 'SA', 'QA', 'ZA', 'EG', 'NG', 'KE', 'TR', 'PL', 'SE'],
      supportedIndustries: Object.keys(INDUSTRY_TO_OVERTURE_CATEGORIES),
      supportedFields: [
        'gersId',
        'name',
        'address',
        'coordinates',
        'website',
        'email',
        'phone',
        'taxonomy',
        'confidence',
        'releaseId',
        'sourceAttribution'
      ],
      limitations: [
        'Cloud GeoParquet queries require DuckDB (Python duckdb or DuckDB CLI) with httpfs; local GeoJSON/JSON fixtures work without DuckDB.',
        'Many Overture Places entries do not include business email addresses and require downstream website crawling.',
        'Release cadence is typically monthly via the official STAC catalog.'
      ],
      licenseNotice: 'Overture Maps Foundation Places data (CDLA-Permissive-2.0); individual place records preserve upstream source attributions (e.g., Meta, Microsoft, TomTom, OpenStreetMap ODbL 1.0).',
      attributionRequirement: 'Preserve Overture GERS ID, release ID, and per-record sources[].dataset attribution.',
      supportsFileImport: true,
      supportsApiFetch: true,
      acceptedFileExtensions: ['.geojson', '.json', '.ndjson']
    };
  }

  async fetchBatch(options: OvertureFetchOptions): Promise<ConnectorImportResult> {
    const retrievedAt = new Date().toISOString();
    const errors: ConnectorError[] = [];
    const collected: ConnectorCandidate[] = [];
    const offset = Math.max(0, parseInt(options.cursor || '0', 10) || 0);
    const limit = Math.min(1000, Math.max(1, options.limit || 100));

    // Mode 1: Local GeoJSON / JSON / NDJSON file or inline content
    if (options.filePath || options.rawContent) {
      const content = options.rawContent ?? fs.readFileSync(options.filePath!, 'utf8');
      const trimmed = content.trim();
      let rows: any[] = [];
      let releaseId = options.releaseId || 'local-overture-fixture';

      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          rows = parsed;
        } else if (Array.isArray(parsed?.features)) {
          releaseId = parsed.releaseId || parsed.release || releaseId;
          rows = parsed.features;
        } else if (Array.isArray(parsed?.places)) {
          releaseId = parsed.releaseId || parsed.release || releaseId;
          rows = parsed.places;
        } else {
          rows = [parsed];
        }
      } else {
        rows = trimmed
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      }

      const slice = rows.slice(offset, offset + limit);
      for (let i = 0; i < slice.length; i++) {
        try {
          const cand = mapOvertureRowToCandidate(slice[i], releaseId, retrievedAt);
          if (cand) collected.push(cand);
          else errors.push({ recordRef: `item:${offset + i}`, message: 'Missing Overture GERS id or primary name' });
        } catch (err: any) {
          errors.push({ recordRef: `item:${offset + i}`, message: err?.message || 'Parse error' });
        }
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

    // Mode 2: Official STAC Catalog Release Discovery + Filtered Cloud GeoParquet Query via DuckDB
    const countryCode = sanitizeIso2(options.countryFilter);
    const release = await discoverLatestOvertureRelease({
      stacCatalogUrl: options.stacCatalogUrl,
      countryCode,
      bbox: options.bbox,
      httpGet: options.httpGet
    });

    const releaseId = options.releaseId || release.releaseId;
    const sql = buildOvertureDuckDbQuery({
      parquetUri: release.parquetUris.length > 0 ? release.parquetUris : release.parquetUri,
      countryCode,
      categories: options.categories,
      minConfidence: options.minConfidence ?? 0.5,
      bbox: options.bbox,
      limit,
      offset
    });

    const executor = options.queryExecutor || defaultDuckDbExecutor;
    const rows = await executor(sql);

    for (let i = 0; i < rows.length; i++) {
      try {
        const cand = mapOvertureRowToCandidate(rows[i], releaseId, retrievedAt);
        if (cand) collected.push(cand);
        else errors.push({ recordRef: `row:${offset + i}`, message: 'Missing Overture GERS id or primary name' });
      } catch (err: any) {
        errors.push({ recordRef: `row:${offset + i}`, message: err?.message || 'Row mapping error' });
      }
    }

    if (options.onBatch && collected.length > 0) {
      await options.onBatch(collected, String(offset + rows.length));
    }

    return {
      candidates: options.onBatch ? [] : collected,
      nextCursor: String(offset + rows.length),
      hasMore: rows.length === limit,
      totalRead: rows.length,
      errors
    };
  }
}

