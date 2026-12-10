import axios from 'axios';
import * as cheerio from 'cheerio';
import { Business } from '../types';

export async function collectFromFacebook(
  keyword: string,
  location: string,
  limit: number,
  onProgress: (message: string) => void
): Promise<Business[]> {
  const results: Business[] = [];
  const seen = new Set<string>();

  try {
    onProgress(`Searching Facebook pages for "${keyword}" in ${location}...`);

    // Search DuckDuckGo for Facebook business pages
    const query = `site:facebook.com/pages "${keyword}" "${location}"`;
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;

    const resp = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
      },
      timeout: 8000
    });

    const $ = cheerio.load(resp.data);
    const fbUrls: string[] = [];

    $('.result').each((_i: number, el: any) => {
      if (fbUrls.length >= limit * 2) return;
      const titleEl = $(el).find('.result__title a, a.result__a');
      const rawHref = titleEl.attr('href') || '';
      let pageUrl = '';
      if (rawHref.includes('uddg=')) {
        const m = rawHref.match(/uddg=([^&]+)/);
        if (m) pageUrl = decodeURIComponent(m[1]);
      } else if (rawHref.startsWith('http')) {
        pageUrl = rawHref;
      }
      if (pageUrl.includes('facebook.com') && !fbUrls.includes(pageUrl)) {
        fbUrls.push(pageUrl);
      }
    });

    // Scrape each Facebook page for contact info
    await Promise.allSettled(fbUrls.slice(0, limit).map(async (fbUrl) => {
      try {
        const pageResp = await axios.get(fbUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept-Language': 'en-US,en;q=0.5'
          },
          timeout: 6000,
          validateStatus: () => true
        });

        const page$ = cheerio.load(pageResp.data);

        // Try OG tags
        const name = page$('meta[property="og:title"]').attr('content') ||
                    page$('title').text().split('|')[0].trim() || '';

        if (!name || name.length < 2 || seen.has(name.toLowerCase())) return;

        const text = page$.text();
        const phoneMatch = text.match(/(\+?1?\s?)?\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/);
        const phone = phoneMatch ? phoneMatch[0].trim() : undefined;

        const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
        const email = emailMatch ? emailMatch[0] : undefined;

        const websiteMatch = text.match(/Website[:\s]+([https?:\/\/\S]+)/i);
        const website = websiteMatch ? websiteMatch[1].trim() : undefined;

        seen.add(name.toLowerCase());
        results.push({ name, phone, email, website, address: location, source: 'Facebook' });
        onProgress(`Facebook: ${name}`);
      } catch { /* skip this page */ }
    }));
  } catch (err) {
    console.error('[Facebook] Error:', err instanceof Error ? err.message : err);
  }

  return results;
}
