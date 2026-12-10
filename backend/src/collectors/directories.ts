import axios from 'axios';
import * as cheerio from 'cheerio';
import { Business } from '../types';

export async function collectFromDirectories(
  keyword: string,
  location: string,
  numResults: number,
  onProgress: (message: string) => void
): Promise<Business[]> {
  const businesses: Business[] = [];

  onProgress(`Searching directories for "${keyword}" in ${location}...`);

  // Try Yelp
  const yelpResults = await scrapeYelp(keyword, location, numResults, onProgress);
  businesses.push(...yelpResults);

  // Try YellowPages (often 403 but worth trying)
  if (businesses.length < numResults) {
    const ypResults = await scrapeYellowPages(keyword, location, numResults - businesses.length, onProgress);
    businesses.push(...ypResults);
  }

  onProgress(`Directories collection complete: ${businesses.length} found`);
  return businesses;
}

async function scrapeYelp(
  keyword: string,
  location: string,
  limit: number,
  onProgress: (message: string) => void
): Promise<Business[]> {
  const results: Business[] = [];
  try {
    onProgress('Searching Yelp...');
    const url = `https://www.yelp.com/search?find_desc=${encodeURIComponent(keyword)}&find_loc=${encodeURIComponent(location)}`;
    const resp = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
        'Connection': 'keep-alive',
        'Upgrade-Insecure-Requests': '1'
      },
      timeout: 10000,
      maxRedirects: 3,
      validateStatus: () => true
    });

    if (resp.status !== 200) {
      console.error(`[Yelp] HTTP ${resp.status}`);
      return results;
    }

    const $ = cheerio.load(resp.data);

    // Yelp listing selectors
    $('[class*="businessName"], h3 a, .css-1m051bw a').each((_i: number, el: any) => {
      if (results.length >= limit) return;
      const name = $(el).text().trim();
      if (!name || name.length < 2) return;

      const parent = $(el).closest('[class*="arrange-unit"], [class*="container"], li');
      const phoneText = parent.find('[class*="phone"], .biz-phone').first().text().trim();
      const addressText = parent.find('address, [class*="secondaryAttributes"]').first().text().trim();
      const ratingEl = parent.find('[class*="rating"], .star-rating').first();
      const ratingLabel = ratingEl.attr('aria-label') || '';
      const rm = ratingLabel.match(/([\d.]+)/i);
      const rating = rm ? parseFloat(rm[1]) : undefined;
      const reviewText = parent.find('[class*="reviewCount"]').first().text().trim();
      const rcm = reviewText.match(/([\d,]+)/);
      const reviewCount = rcm ? parseInt(rcm[1].replace(/,/g, ''), 10) : undefined;

      const pm = phoneText.match(/(\+?1?\s?)?\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/);
      const phone = pm ? pm[0].trim() : undefined;

      if (name) {
        results.push({
          name,
          phone,
          address: addressText || location,
          rating,
          review_count: reviewCount,
          source: 'Yelp'
        });
        onProgress(`Yelp: ${name}`);
      }
    });

    // Alternative: parse JSON-LD data from page
    if (results.length === 0) {
      $('script[type="application/ld+json"]').each((_i: number, el: any) => {
        if (results.length >= limit) return;
        try {
          const json = JSON.parse($(el).html() || '{}');
          const items = Array.isArray(json) ? json : [json];
          for (const item of items) {
            if (results.length >= limit) break;
            if (item['@type'] === 'LocalBusiness' || item.name) {
              const name = item.name;
              const phone = item.telephone;
              const address = item.address?.streetAddress || item.address || location;
              const rating = item.aggregateRating?.ratingValue;
              const reviewCount = item.aggregateRating?.reviewCount;
              if (name && name.length > 2) {
                results.push({ name, phone, address, rating: rating ? parseFloat(rating) : undefined, review_count: reviewCount ? parseInt(reviewCount) : undefined, source: 'Yelp' });
              }
            }
          }
        } catch { /* skip */ }
      });
    }
  } catch (err) {
    console.error('[Yelp] Error:', err instanceof Error ? err.message : err);
  }
  return results;
}

async function scrapeYellowPages(
  keyword: string,
  location: string,
  limit: number,
  onProgress: (message: string) => void
): Promise<Business[]> {
  const results: Business[] = [];
  try {
    onProgress('Searching YellowPages...');
    const url = `https://www.yellowpages.com/search?search_terms=${encodeURIComponent(keyword)}&geo_location_terms=${encodeURIComponent(location)}`;
    const resp = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      timeout: 8000,
      validateStatus: () => true
    });
    if (resp.status !== 200) { console.error(`[YellowPages] HTTP ${resp.status}`); return results; }
    const $ = cheerio.load(resp.data);
    $('.result, .v-card').each((_i: number, el: any) => {
      if (results.length >= limit) return;
      const name = $(el).find('.business-name, .business-name span').first().text().trim();
      const phone = $(el).find('.phone').first().text().trim();
      const address = $(el).find('.street-address, .address').first().text().trim();
      const website = $(el).find('a.track-visit-website').attr('href');
      if (name && name.length > 2) {
        results.push({ name, phone: phone || undefined, address: address || location, website: website || undefined, source: 'YellowPages' });
      }
    });
  } catch (err) {
    console.error('[YellowPages] Error:', err instanceof Error ? err.message : err);
  }
  return results;
}
