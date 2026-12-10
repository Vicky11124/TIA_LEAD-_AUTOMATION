import axios from 'axios';
import * as cheerio from 'cheerio';
import { Business } from '../types';

export async function collectFromGoogleSearch(
  keyword: string,
  location: string,
  limit: number,
  onProgress: (message: string) => void
): Promise<Business[]> {
  const results: Business[] = [];
  const seen = new Set<string>();

  try {
    onProgress(`Searching web for "${keyword}" businesses in ${location}...`);

    // Use DuckDuckGo (not Google directly — avoids CAPTCHA)
    const query = `"${keyword}" "${location}" phone contact`;
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;

    const resp = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
      },
      timeout: 8000
    });

    const $ = cheerio.load(resp.data);

    $('.result').each((_i: number, el: any) => {
      if (results.length >= limit) return;

      const titleEl = $(el).find('.result__title a, a.result__a');
      let name = titleEl.text().trim().split(' - ')[0].split(' | ')[0].trim();
      const rawHref = titleEl.attr('href') || '';
      let website: string | undefined;

      if (rawHref.includes('uddg=')) {
        const m = rawHref.match(/uddg=([^&]+)/);
        if (m) website = decodeURIComponent(m[1]);
      } else if (rawHref.startsWith('http')) {
        website = rawHref;
      }

      const snippet = $(el).find('.result__snippet').text();

      // Extract phone from snippet
      const pm = snippet.match(/(\+?1?\s?)?\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/);
      const phone = pm ? pm[0].trim() : undefined;

      // Skip non-business results
      if (!name || name.length < 2) return;
      if (!website) return;
      if (seen.has(name.toLowerCase())) return;
      if (
        website.includes('google.com') ||
        website.includes('facebook.com') ||
        website.includes('yelp.com') ||
        website.includes('yellowpages.com') ||
        website.includes('wikipedia.org') ||
        website.includes('duckduckgo.com')
      ) return;

      seen.add(name.toLowerCase());
      results.push({ name, website, phone, address: location, source: 'Web Search' });
    });

    onProgress(`Web search found ${results.length} additional businesses.`);
  } catch (err) {
    console.error('[GoogleSearch] Error:', err instanceof Error ? err.message : err);
  }

  return results;
}
