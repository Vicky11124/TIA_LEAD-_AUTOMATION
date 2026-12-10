import { chromium } from 'playwright';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { Business } from '../types';

export async function collectFromGoogleMaps(
  keyword: string,
  location: string,
  numResults: number,
  onProgress: (message: string) => void
): Promise<Business[]> {
  const businesses: Business[] = [];
  let browser: any = null;

  try {
    onProgress(`Starting Google Maps search for "${keyword}" in ${location}...`);

    try {
      browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });
    } catch {
      console.log('[Google Maps] Browser unavailable, using web fallback');
    }

    if (browser) {
      const context = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        viewport: { width: 1366, height: 768 },
        locale: 'en-US'
      });

      const page = await context.newPage();
      const searchUrl = `https://www.google.com/maps/search/${encodeURIComponent(`${keyword} ${location}`)}`;

      onProgress('Opening Google Maps...');
      try {
        await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      } catch {
        /* continue */
      }
      await page.waitForTimeout(3000);

      // Dismiss consent/cookie dialogs
      try {
        for (const sel of [
          'button[aria-label*="Accept"]',
          'button:has-text("Accept all")',
          'button:has-text("I agree")'
        ]) {
          const btn = page.locator(sel).first();
          if (await btn.isVisible({ timeout: 800 })) {
            await btn.click();
            await page.waitForTimeout(600);
            break;
          }
        }
      } catch { /* no dialog */ }

      // Scroll the results feed to load listings
      onProgress('Loading listings...');
      try {
        const feed = page.locator('[role="feed"]');
        if (await feed.count() > 0) {
          const scrollTimes = Math.ceil(numResults / 4) + 3;
          for (let s = 0; s < scrollTimes; s++) {
            await feed.evaluate((el: Element) => {
              (el as HTMLElement).scrollTop += 2500;
            });
            await page.waitForTimeout(800);
          }
        }
      } catch { /* scroll failed */ }

      // Get all listing cards
      const cardLocator = page.locator('[role="feed"] > div > div:has(a[href*="/maps/place/"])');
      const cardCount = await cardLocator.count();
      onProgress(`Found ${cardCount} listings, extracting data...`);

      for (let i = 0; i < Math.min(cardCount, numResults); i++) {
        if (businesses.length >= numResults) break;
        try {
          const card = cardLocator.nth(i);

          // ── Get name from link aria-label (most reliable) ──────────────────
          let name = await card.locator('a[href*="/maps/place/"]').first().getAttribute('aria-label').catch(() => '') || '';
          // Fallback to heading text
          if (!name || name.length < 2) {
            name = await card.locator('.fontHeadlineSmall, .qBF1Pd').first().innerText().catch(() => '') || '';
          }
          if (!name || name.trim().length < 2) continue;
          name = name.trim();

          // ── Parse card innerText for phone, rating, address ───────────────
          // Format: "Name\nName\n4.8\nCategory · Address\nOpen · Hours · +1 XXX-XXX-XXXX\n\nWebsite..."
          const cardText = await card.innerText().catch(() => '');
          const lines = cardText.split('\n').map((l: string) => l.trim()).filter((l: string) => l.length > 0);

          let rating: number | undefined;
          let reviewCount: number | undefined;
          let phone: string | undefined;
          let address: string | undefined;
          let category: string | undefined;

          for (const line of lines) {
            // Rating: standalone number like "4.8" or "4.8 (1,234)"
            if (!rating) {
              const rm = line.match(/^([\d.]+)\s*(?:\([\d,]+\))?$/);
              if (rm && parseFloat(rm[1]) >= 1 && parseFloat(rm[1]) <= 5) {
                rating = parseFloat(rm[1]);
              }
            }
            // Review count in parentheses
            if (!reviewCount) {
              const rcm = line.match(/\(([\d,]+)\)/);
              if (rcm) reviewCount = parseInt(rcm[1].replace(/,/g, ''), 10);
            }
            // Phone number
            if (!phone) {
              const pm = line.match(/\+?1?\s?\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/);
              if (pm) phone = pm[0].trim();
            }
            // Category line: "Plumber · Address info" or just "Plumber"
            if (!category && line.includes('·')) {
              const parts = line.split('·').map((p: string) => p.trim());
              if (parts[0] && parts[0].length < 50 && !parts[0].match(/\d{3}/) && !parts[0].toLowerCase().includes('open')) {
                category = parts[0];
                // Address might be in parts[1] or parts[2]
                const addrPart = parts.find((p: string) => p.match(/\d+\s+\w/));
                if (addrPart) address = addrPart;
              }
            }
          }

          // ── Get website URL by clicking the card ──────────────────────────
          let website: string | undefined;
          try {
            await card.click();
            await page.waitForTimeout(2000);
            try {
              await page.waitForSelector('[data-item-id^="authority"], [data-item-id^="phone:tel:"]', { timeout: 4000 });
            } catch { /* ok */ }

            // Extract website from detail panel
            const websiteEl = page.locator('[data-item-id^="authority"] a, a[data-item-id="authority"], a[aria-label^="Website"]').first();
            if (await websiteEl.count() > 0) {
              const href = await websiteEl.getAttribute('href') || '';
              if (href && !href.includes('google.com')) website = href;
            }

            // If phone wasn't in card text, try detail panel
            if (!phone) {
              const phoneItems = await page.locator('[data-item-id^="phone:tel:"]').all();
              for (const el of phoneItems) {
                const itemId = await el.getAttribute('data-item-id') || '';
                const match = itemId.match(/phone:tel:(.+)/);
                if (match) { phone = match[1]; break; }
              }
            }
          } catch { /* no click/website */ }

          businesses.push({
            name,
            phone,
            website,
            address: address || location,
            rating,
            review_count: reviewCount,
            category,
            source: 'Google Maps',
            country: 'USA'
          });

          onProgress(`[${businesses.length}/${numResults}] ${name}`);
        } catch (e) {
          console.error('[Google Maps] Card error:', e instanceof Error ? e.message : e);
          continue;
        }
      }
    }
  } catch (error) {
    console.error('[Google Maps] Fatal error:', error instanceof Error ? error.message : error);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  // Web fallback if not enough results
  if (businesses.length < numResults) {
    const needed = numResults - businesses.length;
    onProgress(`Running web search fallback (need ${needed} more)...`);
    const fallback = await webSearchFallback(keyword, location, needed);
    businesses.push(...fallback);
    if (fallback.length > 0) onProgress(`Web fallback added ${fallback.length} more businesses.`);
  }

  return businesses;
}

async function webSearchFallback(keyword: string, location: string, limit: number): Promise<Business[]> {
  const results: Business[] = [];
  const seen = new Set<string>();

  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`${keyword} ${location}`)}`;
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
      const name = titleEl.text().trim().split(' - ')[0].split(' | ')[0].trim();
      const rawHref = titleEl.attr('href') || '';
      let website: string | undefined;
      if (rawHref.includes('uddg=')) {
        const m = rawHref.match(/uddg=([^&]+)/);
        if (m) website = decodeURIComponent(m[1]);
      } else if (rawHref.startsWith('http')) {
        website = rawHref;
      }
      const snippet = $(el).find('.result__snippet').text();
      let phone: string | undefined;
      const pm = snippet.match(/(\+?1?\s?)?\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}/);
      if (pm) phone = pm[0].trim();

      if (
        name && name.length > 2 &&
        website &&
        !seen.has(name.toLowerCase()) &&
        !website.includes('duckduckgo') &&
        !website.includes('wikipedia') &&
        !website.includes('yelp.com') &&
        !website.includes('yellowpages.com') &&
        !website.includes('google.com')
      ) {
        seen.add(name.toLowerCase());
        results.push({ name, website, phone, address: location, source: 'Web Search' });
      }
    });
  } catch (err) {
    console.error('[DDG Fallback] Error:', err instanceof Error ? err.message : err);
  }

  if (results.length < limit) {
    try {
      const osmUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(`${keyword} ${location}`)}&format=json&addressdetails=1&limit=${Math.min(limit, 25)}`;
      const osmResp = await axios.get(osmUrl, {
        headers: { 'User-Agent': 'LeadScraper/1.0' },
        timeout: 6000
      });
      if (Array.isArray(osmResp.data)) {
        for (const item of osmResp.data) {
          if (results.length >= limit) break;
          const name = (item.name || (item.display_name ? item.display_name.split(',')[0] : '')).trim();
          if (!name || name.length < 3 || seen.has(name.toLowerCase())) continue;
          seen.add(name.toLowerCase());
          const addrParts: string[] = [];
          if (item.address?.road) addrParts.push(item.address.road);
          if (item.address?.city || item.address?.town) addrParts.push(item.address.city || item.address.town);
          if (item.address?.state) addrParts.push(item.address.state);
          results.push({
            name,
            address: addrParts.join(', ') || location,
            category: item.type || keyword,
            source: 'OpenStreetMap'
          });
        }
      }
    } catch (err) {
      console.error('[OSM Fallback] Error:', err instanceof Error ? err.message : err);
    }
  }

  return results;
}
