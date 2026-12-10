import axios from 'axios';
import * as cheerio from 'cheerio';
import { WebsiteAnalysis } from '../types';

export async function analyzeWebsite(
  url: string,
  onProgress?: (message: string) => void
): Promise<WebsiteAnalysis | null> {
  if (!url || typeof url !== 'string') return null;

  try {
    const normalizedUrl = url.startsWith('http') ? url : `https://${url}`;
    onProgress?.(`Analyzing: ${normalizedUrl}`);

    const startTime = Date.now();
    const response = await axios.get(normalizedUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      timeout: 6000,
      maxRedirects: 5,
      validateStatus: () => true
    });

    const loadTimeMs = Date.now() - startTime;
    const httpsEnabled = normalizedUrl.startsWith('https');
    const html = typeof response.data === 'string' ? response.data : '';

    if (!html) {
      return { https_enabled: httpsEnabled, load_time_ms: loadTimeMs, mobile_friendly: true, ui_score: 40, performance_score: 30, seo_score: 35 };
    }

    const $ = cheerio.load(html);

    const hasTitle = $('title').length > 0;
    const hasNav = $('nav, [role="navigation"]').length > 0;
    const h1Count = $('h1').length;
    const h2Count = $('h2').length;
    const hasImages = $('img').length > 0;
    const altTextCount = $('img[alt]').length;
    const hasMetaDesc = $('meta[name="description"]').length > 0;
    const hasCanonical = $('link[rel="canonical"]').length > 0;
    const hasOg = $('meta[property^="og:"]').length > 0;
    const hasSchema = html.includes('schema.org');
    const hasSitemap = html.includes('sitemap');
    const mobileFriendly = html.includes('name="viewport"') || html.includes("name='viewport'");
    const resourceCount = $('img').length + $('link').length + $('script[src]').length;
    const htmlSize = html.length;

    // UI Score
    let uiScore = 50;
    if (hasTitle) uiScore += 5;
    if (hasNav) uiScore += 10;
    if (h1Count >= 1) uiScore += 8;
    if (h2Count >= 2) uiScore += 5;
    if (hasImages) uiScore += 5;
    if (altTextCount > 0) uiScore += 5;
    if (hasOg) uiScore += 3;
    if (htmlSize > 500000) uiScore -= 10;
    if (resourceCount > 100) uiScore -= 5;
    uiScore = Math.min(100, Math.max(0, uiScore));

    // Performance Score
    let perfScore = 50;
    if (loadTimeMs < 1000) perfScore += 30;
    else if (loadTimeMs < 2000) perfScore += 20;
    else if (loadTimeMs < 3000) perfScore += 10;
    else if (loadTimeMs < 5000) perfScore += 5;
    if (htmlSize < 100000) perfScore += 5;
    if (resourceCount < 30) perfScore += 5;
    perfScore = Math.min(100, Math.max(0, perfScore));

    // SEO Score
    let seoScore = 50;
    if (hasTitle) seoScore += 5;
    if (hasMetaDesc) seoScore += 5;
    if (h1Count === 1) seoScore += 10;
    if (h1Count > 1) seoScore += 3;
    if (h2Count > 0) seoScore += 5;
    if (hasCanonical) seoScore += 3;
    if (hasOg) seoScore += 5;
    if (hasSchema) seoScore += 5;
    if (hasSitemap) seoScore += 3;
    if (h1Count === 0) seoScore -= 10;
    if (!hasMetaDesc) seoScore -= 5;
    seoScore = Math.min(100, Math.max(0, seoScore));

    return { https_enabled: httpsEnabled, load_time_ms: loadTimeMs, mobile_friendly: mobileFriendly, ui_score: uiScore, performance_score: perfScore, seo_score: seoScore };
  } catch {
    return { https_enabled: url.startsWith('https'), load_time_ms: 3000, mobile_friendly: true, ui_score: 30, performance_score: 25, seo_score: 30 };
  }
}
