import axios from 'axios';
import * as cheerio from 'cheerio';

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

export async function extractEmail(url: string): Promise<string | null> {
  if (!url || typeof url !== 'string') return null;

  const normalizedUrl = url.startsWith('http') ? url : `https://${url}`;

  const urlsToCheck: string[] = [normalizedUrl];
  try {
    const base = new URL(normalizedUrl);
    const origin = `${base.protocol}//${base.host}`;
    urlsToCheck.push(
      `${origin}/contact`,
      `${origin}/contact-us`,
      `${origin}/about`,
      `${origin}/team`,
      `${origin}/our-team`,
      `${origin}/staff`
    );
  } catch { /* invalid url */ }

  // Check ALL pages simultaneously
  const results = await Promise.allSettled(
    urlsToCheck.map(pageUrl => fetchEmailFromPage(pageUrl))
  );

  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      return result.value;
    }
  }

  return null;
}

async function fetchEmailFromPage(pageUrl: string): Promise<string | null> {
  try {
    const response = await axios.get(pageUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      timeout: 4000,
      maxRedirects: 2,
      validateStatus: () => true
    });

    const html = typeof response.data === 'string' ? response.data : '';
    if (!html) return null;

    const $ = cheerio.load(html);

    // 1. Mailto links
    const mailtoLinks = $('a[href^="mailto:"]');
    for (let i = 0; i < mailtoLinks.length; i++) {
      const href = $(mailtoLinks[i]).attr('href');
      if (href) {
        const email = href.replace('mailto:', '').split('?')[0].trim();
        if (isValidEmail(email)) return email;
      }
    }

    // 2. Text regex scan
    const text = $.text();
    const emails = text.match(EMAIL_REGEX) || [];
    for (const email of emails) {
      if (isValidEmail(email)) return email;
    }

    return null;
  } catch {
    return null;
  }
}

function isValidEmail(email: string): boolean {
  if (!email || email.length < 5 || email.length > 80) return false;
  const lower = email.toLowerCase();
  const falsePositives = [
    '.png', '.jpg', '.jpeg', '.svg', '.gif', '.webp', '.css', '.js',
    'example.com', 'yourdomain.com', 'sentry.io', 'wixpress.com',
    'domain.com', 'email.com', 'test.com'
  ];
  return !falsePositives.some(fp => lower.includes(fp));
}
