import axios from 'axios';
import { Business } from '../types';
import { getDb } from '../db';
import { reserveQuota, recordApiUsage, releaseReservedQuota } from '../services/api-limiter';

interface GooglePlaceItem {
  id?: string;
  displayName?: { text?: string; languageCode?: string };
  primaryTypeDisplayName?: { text?: string; languageCode?: string };
  primaryType?: string;
  editorialSummary?: { text?: string; languageCode?: string };
  formattedAddress?: string;
  addressComponents?: Array<{
    longText?: string;
    shortText?: string;
    types?: string[];
  }>;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
  rating?: number;
  userRatingCount?: number;
  googleMapsUri?: string;
}

export async function collectFromGooglePlacesApi(
  keyword: string,
  location: string,
  numResults: number,
  onProgress: (message: string) => void
): Promise<Business[]> {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY || '';
  if (!apiKey.trim()) {
    throw new Error('GOOGLE_MAPS_API_KEY is not configured in environment variables.');
  }

  const db = getDb();
  const businesses: Business[] = [];
  let pageToken: string | undefined = undefined;
  let fetchedPages = 0;
  const maxPages = Math.ceil(numResults / 20);

  onProgress(`Searching Google Places API for "${keyword}" in ${location}...`);

  while (businesses.length < numResults && fetchedPages < maxPages) {
    // 1. Quota reservation before issuing HTTP request
    const quotaAllowed = await reserveQuota(1);
    if (!quotaAllowed) {
      onProgress('⚠️ API SAFETY LIMIT REACHED: Halting Google Places API requests.');
      throw new Error('API SAFETY LIMIT REACHED: Scraping halted to prevent exceeding configured daily/monthly operation limits.');
    }

    let responseData: any = null;
    try {
      const payload: any = {
        textQuery: `${keyword} ${location}`,
        pageSize: Math.min(20, numResults - businesses.length)
      };
      if (pageToken) payload.pageToken = pageToken;

      const url = 'https://places.googleapis.com/v1/places:searchText';
      const response = await axios.post(url, payload, {
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'places.id,places.displayName,places.primaryTypeDisplayName,places.primaryType,places.formattedAddress,places.addressComponents,places.nationalPhoneNumber,places.internationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.googleMapsUri,places.editorialSummary,nextPageToken'
        },
        timeout: 12000
      });

      responseData = response.data;
      fetchedPages++;

      // Record 1 billable operation for places:searchText
      await recordApiUsage('places:searchText', 1);

    } catch (err: any) {
      releaseReservedQuota(1);
      const errMsg = err.response?.data?.error?.message || err.message || 'Unknown network error';
      console.error('[Google Places API Error]', errMsg);
      if (err.response?.status === 400 || err.response?.status === 403) {
        throw new Error(`Google Places API Error (${err.response.status}): ${errMsg}`);
      }
      break; // break loop on network error
    }

    const places: GooglePlaceItem[] = responseData?.places || [];
    pageToken = responseData?.nextPageToken;

    if (places.length === 0) {
      break;
    }

    for (const place of places) {
      if (businesses.length >= numResults) break;

      const placeId = place.id;
      const name = place.displayName?.text?.trim() || '';
      if (!name) continue;

      // ── Check SQLite Google Places Cache ─────────────────────────────────────
      if (placeId) {
        try {
          const cached = await db.get(`SELECT * FROM google_places_cache WHERE place_id = ?`, [placeId]);
          if (cached) {
            const cachedBusiness: Business = JSON.parse(cached.data);
            businesses.push(cachedBusiness);
            onProgress(`[Cache Hit] Loaded "${name}" from local DB.`);
            continue;
          }
        } catch { /* proceed */ }
      }

      // ── Parse Address Components ──────────────────────────────────────────────
      let city: string | undefined;
      let state: string | undefined;
      let country: string | undefined;
      let zip: string | undefined;

      if (Array.isArray(place.addressComponents)) {
        for (const comp of place.addressComponents) {
          const types = comp.types || [];
          if (types.includes('locality')) city = comp.longText || comp.shortText;
          else if (types.includes('administrative_area_level_1')) state = comp.shortText || comp.longText;
          else if (types.includes('country')) country = comp.longText || comp.shortText;
          else if (types.includes('postal_code')) zip = comp.longText || comp.shortText;
        }
      }

      // If city is missing, try parsing formattedAddress
      if (!city && place.formattedAddress) {
        const parts = place.formattedAddress.split(',').map(s => s.trim());
        if (parts.length >= 2) city = parts[parts.length - 2];
      }

      const business: Business = {
        google_place_id: placeId,
        name,
        category: place.primaryTypeDisplayName?.text || place.primaryType || keyword,
        description: place.editorialSummary?.text,
        address: place.formattedAddress || location,
        city: city || location.split(',')[0],
        state,
        country: country || 'USA',
        zip,
        phone: place.nationalPhoneNumber || place.internationalPhoneNumber,
        website: place.websiteUri,
        rating: place.rating,
        review_count: place.userRatingCount,
        google_maps_url: place.googleMapsUri,
        source: 'Google Places API'
      };

      businesses.push(business);

      // Save to SQLite google_places_cache
      if (placeId) {
        await db.run(
          `INSERT INTO google_places_cache (place_id, data, created_at)
           VALUES (?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(place_id) DO UPDATE SET
             data = excluded.data,
             created_at = CURRENT_TIMESTAMP`,
          [placeId, JSON.stringify(business)]
        ).catch(() => {});
      }
    }

    onProgress(`Google Places API: Discovered ${businesses.length} businesses (${fetchedPages}/${maxPages} pages)...`);

    if (!pageToken) break;
  }

  return businesses;
}

