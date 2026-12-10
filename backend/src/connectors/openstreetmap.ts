import fs from 'fs';
import * as cheerio from 'cheerio';
import { streamOsmPbfFile } from '../utils/osm-pbf-parser';
import { normalizeCountry } from '../normalization/normalizer';
import {
  ConnectorCandidate,
  ConnectorError,
  ConnectorImportOptions,
  ConnectorImportResult,
  ConnectorMetadata,
  SourceConnector
} from './types';

const BUSINESS_TAG_KEYS = new Set([
  'shop',
  'amenity',
  'office',
  'craft',
  'tourism',
  'healthcare',
  'industrial',
  'company'
]);

const NON_BUSINESS_AMENITIES = new Set([
  'bench',
  'waste_basket',
  'recycling',
  'toilets',
  'drinking_water',
  'parking',
  'bicycle_parking',
  'post_box',
  'telephone',
  'fountain',
  'shelter',
  'atm'
]);

function isBusinessOsmElement(tags: Record<string, string>): boolean {
  if (!tags.name || tags.name.trim().length < 2) return false;
  if (tags.amenity && NON_BUSINESS_AMENITIES.has(tags.amenity.toLowerCase())) {
    return false;
  }
  for (const key of BUSINESS_TAG_KEYS) {
    if (tags[key]) return true;
  }
  if (tags.building && ['commercial', 'retail', 'office', 'industrial', 'hotel'].includes(tags.building.toLowerCase())) {
    return true;
  }
  return false;
}

function mapOsmTagsToCandidate(
  osmType: 'node' | 'way' | 'relation',
  id: number | string,
  tags: Record<string, string>,
  retrievedAt: string,
  defaultCountry?: string
): ConnectorCandidate | null {
  if (!isBusinessOsmElement(tags)) return null;

  const street = [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ').trim();
  const fullAddr = tags['addr:full'] || street || undefined;
  const city = tags['addr:city'] || tags['addr:town'] || tags['addr:suburb'] || undefined;
  const state = tags['addr:state'] || tags['addr:county'] || undefined;
  const zip = tags['addr:postcode'] || undefined;
  const country = tags['addr:country'] || defaultCountry || undefined;

  const website = tags.website || tags['contact:website'] || tags.url || undefined;
  const email = tags.email || tags['contact:email'] || undefined;
  const phone = tags.phone || tags['contact:phone'] || tags.telephone || tags['contact:mobile'] || undefined;

  const primaryTag =
    (tags.office ? `office=${tags.office}` : undefined) ||
    (tags.shop ? `shop=${tags.shop}` : undefined) ||
    (tags.amenity ? `amenity=${tags.amenity}` : undefined) ||
    (tags.tourism ? `tourism=${tags.tourism}` : undefined) ||
    (tags.healthcare ? `healthcare=${tags.healthcare}` : undefined) ||
    (tags.craft ? `craft=${tags.craft}` : undefined) ||
    (tags.industrial ? `industrial=${tags.industrial}` : undefined);

  return {
    externalId: `${osmType}/${id}`,
    sourceCode: 'openstreetmap',
    sourceUrl: `https://www.openstreetmap.org/${osmType}/${id}`,
    retrievedAt,
    name: tags.name.trim(),
    categoryRaw: primaryTag,
    osmTags: tags,
    address: fullAddr,
    city,
    state,
    zip,
    country,
    countryCode: normalizeCountry(country).countryCode,
    addressType: fullAddr || city || zip ? 'trading' : 'unknown',
    website,
    email,
    phone,
    rawPayload: { osmType, id, tags }
  };
}

export class OpenStreetMapConnector implements SourceConnector {
  getMetadata(): ConnectorMetadata {
    return {
      code: 'openstreetmap',
      name: 'OpenStreetMap / Geofabrik',
      sourceType: 'geospatial',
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
      supportedFields: ['name', 'website', 'email', 'phone', 'address', 'osmTags', 'sourceUrl'],
      limitations: [
        'Volunteer-contributed POI data; coverage and tag completeness vary significantly by country and city.',
        'Many entries lack email addresses or phone numbers.',
        'Large Geofabrik regional .osm.pbf extracts should be filtered by country/region before bulk processing.'
      ],
      licenseNotice: 'Data © OpenStreetMap contributors, licensed under the Open Database License (ODbL 1.0).',
      attributionRequirement: 'Required attribution: "© OpenStreetMap contributors" (ODbL 1.0).',
      supportsFileImport: true,
      supportsApiFetch: false,
      acceptedFileExtensions: ['.osm.pbf', '.pbf', '.osm', '.json', '.geojson']
    };
  }

  async fetchBatch(options: ConnectorImportOptions): Promise<ConnectorImportResult> {
    const retrievedAt = new Date().toISOString();
    const errors: ConnectorError[] = [];
    const collected: ConnectorCandidate[] = [];
    const offset = Math.max(0, parseInt(options.cursor || '0', 10) || 0);
    const limit = options.limit && options.limit > 0 ? options.limit : 500;
    const defaultCountry = options.countryFilter;

    if (options.filePath && options.filePath.toLowerCase().endsWith('.pbf')) {
      let totalMatched = 0;
      const pbfRes = await streamOsmPbfFile(options.filePath, {
        offset,
        limit,
        filter: (el) => isBusinessOsmElement(el.tags),
        onElements: async (elements) => {
          totalMatched += elements.length;
          const batch: ConnectorCandidate[] = [];
          for (const el of elements) {
            const cand = mapOsmTagsToCandidate(el.osmType, el.id, el.tags, retrievedAt, defaultCountry);
            if (cand) batch.push(cand);
          }
          if (batch.length > 0) {
            if (options.onBatch) await options.onBatch(batch);
            else collected.push(...batch);
          }
        }
      });

      return {
        candidates: collected,
        nextCursor: String(pbfRes.nextOffset),
        hasMore: pbfRes.hasMore,
        totalRead: totalMatched,
        errors
      };
    }

    const content = options.rawContent ?? (options.filePath ? fs.readFileSync(options.filePath, 'utf8') : '');
    if (!content) {
      throw new Error('OpenStreetMapConnector requires filePath or rawContent');
    }

    const trimmed = content.trim();
    const allElements: Array<{ osmType: 'node' | 'way' | 'relation'; id: number | string; tags: Record<string, string> }> = [];

    if (trimmed.startsWith('<')) {
      // OSM XML (.osm)
      const $ = cheerio.load(trimmed, { xmlMode: true });
      $('node, way, relation').each((_i, el) => {
        const tagName = (el as any).tagName as 'node' | 'way' | 'relation';
        const id = $(el).attr('id') || '';
        const tags: Record<string, string> = {};
        $(el)
          .find('tag')
          .each((_j, tagEl) => {
            const k = $(tagEl).attr('k');
            const v = $(tagEl).attr('v');
            if (k && v !== undefined) tags[k] = v;
          });
        if (id && Object.keys(tags).length > 0) {
          allElements.push({ osmType: tagName, id, tags });
        }
      });
    } else {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed?.elements)) {
        // Overpass JSON
        for (const el of parsed.elements) {
          if (el?.id && el?.tags) {
            allElements.push({
              osmType: el.type === 'way' || el.type === 'relation' ? el.type : 'node',
              id: el.id,
              tags: el.tags
            });
          }
        }
      } else if (Array.isArray(parsed?.features)) {
        // GeoJSON
        for (const feat of parsed.features) {
          const props = feat?.properties || {};
          const rawId = feat?.id || props['@id'] || props.id || '';
          const parts = String(rawId).split('/');
          const osmType = parts[0] === 'way' || parts[0] === 'relation' ? parts[0] : 'node';
          const id = parts[1] || rawId;
          if (id) {
            allElements.push({ osmType, id, tags: props });
          }
        }
      } else {
        throw new Error('Unrecognized OpenStreetMap JSON structure (expected Overpass elements or GeoJSON features)');
      }
    }

    const slice = allElements.slice(offset, offset + limit);
    for (const el of slice) {
      const cand = mapOsmTagsToCandidate(el.osmType, el.id, el.tags, retrievedAt, defaultCountry);
      if (cand) collected.push(cand);
    }

    if (options.onBatch && collected.length > 0) {
      await options.onBatch(collected, String(offset + slice.length));
    }

    return {
      candidates: options.onBatch ? [] : collected,
      nextCursor: String(offset + slice.length),
      hasMore: offset + slice.length < allElements.length,
      totalRead: slice.length,
      errors
    };
  }
}
