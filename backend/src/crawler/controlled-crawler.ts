import axios from 'axios';
import * as cheerio from 'cheerio';
import { Database } from '../db';
import { extractContactsFromHtml, saveExtractedContacts } from '../extraction/contact-extractor';

export interface HttpFetchResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  contentBytes?: number;
}

export type HttpFetcher = (url: string, options: {
  timeoutMs: number;
  maxBytes: number;
  userAgent: string;
}) => Promise<HttpFetchResponse>;

export interface CrawlerConfig {
  maxPagesPerCompany: number;
  maxDepth: number;
  maxBytesPerPage: number;
  maxConcurrentPerDomain: number;
  minDelayMsPerDomain: number;
  requestTimeoutMs: number;
  maxRetries: number;
  baseRetryDelayMs: number;
  userAgent: string;
}

export const DEFAULT_CRAWLER_CONFIG: CrawlerConfig = {
  maxPagesPerCompany: 10,
  maxDepth: 2,
  maxBytesPerPage: 5 * 1024 * 1024, // 5 MB
  maxConcurrentPerDomain: 1,
  minDelayMsPerDomain: 2000, // >= 2 seconds between requests to same domain
  requestTimeoutMs: 10000,
  maxRetries: 2,
  baseRetryDelayMs: 500,
  userAgent: 'TIALeadIntelligenceBot/1.0 (+https://example.com/bot-policy)'
};

interface RobotsRule {
  type: 'allow' | 'disallow';
  pattern: string;
}

export interface ParsedRobots {
  rules: RobotsRule[];
  crawlDelayMs?: number;
}

interface QueueItem {
  url: string;
  normalizedUrl: string;
  depth: number;
  priority: number;
}

interface CrawlCheckpoint {
  queue: QueueItem[];
  visited: string[];
  robotsChecked: boolean;
  robots?: ParsedRobots;
}

const SKIP_EXTENSIONS = new Set([
  '.pdf', '.jpg', '.jpeg', '.png', '.gif', '.svg', '.webp', '.ico', '.css', '.js',
  '.json', '.xml', '.zip', '.gz', '.tar', '.mp4', '.mp3', '.avi', '.mov', '.woff',
  '.woff2', '.ttf', '.eot', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'
]);

const RESTRICTED_PATH_PATTERNS = [
  /\/login\b/i, /\/signin\b/i, /\/sign-in\b/i, /\/signup\b/i, /\/register\b/i,
  /\/wp-admin\b/i, /\/wp-login\b/i, /\/account\b/i, /\/checkout\b/i, /\/cart\b/i,
  /\/captcha\b/i, /\/auth\b/i, /\/oauth\b/i, /\/logout\b/i
];

const PRIORITY_PATH_KEYWORDS: Array<[RegExp, number]> = [
  [/^\/?$/, 0],
  [/\/contact(-us)?\b/i, 1],
  [/\/about(-us)?\b/i, 2],
  [/\/locations?\b/i, 3],
  [/\/company\b|\/imprint\b|\/legal\b|\/team\b/i, 4]
];

const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'ref'
]);

export function normalizeCrawlUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    parsed.hash = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    const pathname = parsed.pathname === '/' ? '/' : parsed.pathname.replace(/\/+$/, '');
    const search = parsed.searchParams.toString();
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${pathname}${search ? `?${search}` : ''}`;
  } catch {
    return null;
  }
}

export function isPermittedDomain(candidateHost: string, companyDomain: string): boolean {
  const ch = candidateHost.toLowerCase().replace(/^www\./, '');
  const cd = companyDomain.toLowerCase().replace(/^www\./, '');
  if (!ch || !cd) return false;
  return ch === cd || ch.endsWith(`.${cd}`);
}

function getPathPriority(urlStr: string): number {
  try {
    const u = new URL(urlStr);
    for (const [rx, prio] of PRIORITY_PATH_KEYWORDS) {
      if (rx.test(u.pathname)) return prio;
    }
  } catch { /* ignore */ }
  return 10;
}

export function hasRestrictedExtension(urlStr: string): boolean {
  try {
    const pathname = new URL(urlStr).pathname.toLowerCase();
    for (const ext of SKIP_EXTENSIONS) {
      if (pathname.endsWith(ext)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

export function isRestrictedPath(urlStr: string): boolean {
  try {
    const pathname = new URL(urlStr).pathname;
    return RESTRICTED_PATH_PATTERNS.some((rx) => rx.test(pathname));
  } catch {
    return true;
  }
}

export function parseRobotsTxt(content: string, userAgent: string): ParsedRobots {
  const lines = content.split(/\r?\n/);
  const botToken = userAgent.split('/')[0].toLowerCase();

  let currentAgents: string[] = [];
  const specificRules: RobotsRule[] = [];
  const wildcardRules: RobotsRule[] = [];
  let specificDelay: number | undefined;
  let wildcardDelay: number | undefined;

  for (const rawLine of lines) {
    const line = rawLine.split('#')[0].trim();
    if (!line) {
      currentAgents = [];
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const directive = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (directive === 'user-agent') {
      currentAgents.push(value.toLowerCase());
      continue;
    }

    const matchesSpecific = currentAgents.some((ua) => ua !== '*' && (botToken.includes(ua) || ua.includes(botToken)));
    const matchesWildcard = currentAgents.includes('*');

    if (!matchesSpecific && !matchesWildcard) continue;

    if (directive === 'disallow' || directive === 'allow') {
      if (directive === 'disallow' && value === '') continue;
      const rule: RobotsRule = { type: directive, pattern: value };
      if (matchesSpecific) specificRules.push(rule);
      else wildcardRules.push(rule);
    } else if (directive === 'crawl-delay') {
      const sec = parseFloat(value);
      if (!Number.isNaN(sec) && sec >= 0) {
        if (matchesSpecific) specificDelay = sec * 1000;
        else wildcardDelay = sec * 1000;
      }
    }
  }

  return specificRules.length > 0
    ? { rules: specificRules, crawlDelayMs: specificDelay }
    : { rules: wildcardRules, crawlDelayMs: wildcardDelay };
}

export function isAllowedByRobots(robots: ParsedRobots | undefined, urlStr: string): boolean {
  if (!robots || robots.rules.length === 0) return true;
  let pathWithQuery = '/';
  try {
    const u = new URL(urlStr);
    pathWithQuery = `${u.pathname}${u.search}`;
  } catch {
    return false;
  }

  // Longest matching rule wins (Allow beats Disallow on tie)
  let bestLen = -1;
  let allowed = true;
  for (const rule of robots.rules) {
    if (!rule.pattern) continue;
    const escaped = rule.pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const rx = new RegExp(`^${escaped}`);
    if (rx.test(pathWithQuery)) {
      const len = rule.pattern.length;
      if (len > bestLen || (len === bestLen && rule.type === 'allow')) {
        bestLen = len;
        allowed = rule.type === 'allow';
      }
    }
  }
  return allowed;
}

export function detectCaptchaOrLoginGate(html: string): boolean {
  const lower = html.toLowerCase();
  if (
    lower.includes('g-recaptcha') ||
    lower.includes('h-captcha') ||
    lower.includes('cf-turnstile') ||
    lower.includes('verify you are human') ||
    lower.includes('please enable cookies and reload')
  ) {
    return true;
  }
  const $ = cheerio.load(html);
  const hasPasswordInput = $('input[type="password"]').length > 0;
  const textLen = $('body').text().trim().length;
  if (hasPasswordInput && textLen < 400) {
    return true;
  }
  return false;
}

export const defaultAxiosFetcher: HttpFetcher = async (url, options) => {
  const response = await axios.get(url, {
    headers: {
      'User-Agent': options.userAgent,
      'Accept': 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5'
    },
    timeout: options.timeoutMs,
    maxContentLength: options.maxBytes,
    maxBodyLength: options.maxBytes,
    maxRedirects: 3,
    responseType: 'text',
    validateStatus: () => true
  });

  const body = typeof response.data === 'string' ? response.data : '';
  const contentBytes = Buffer.byteLength(body, 'utf8');
  if (contentBytes > options.maxBytes) {
    throw new Error(`Response exceeded maxBytesPerPage (${options.maxBytes})`);
  }

  const headers: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(response.headers || {})) {
    headers[k.toLowerCase()] = v as any;
  }

  return {
    status: response.status,
    headers,
    body,
    contentBytes
  };
};

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function parseRetryAfterMs(headerVal: string | string[] | undefined, fallbackMs: number): number {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (!raw) return fallbackMs;
  const seconds = Number(raw);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return Math.min(30000, Math.max(fallbackMs, seconds * 1000));
  }
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) {
    return Math.min(30000, Math.max(fallbackMs, dateMs - Date.now()));
  }
  return fallbackMs;
}

export class DomainRateGate {
  private lastRequestAt = new Map<string, number>();
  private inFlight = new Map<string, number>();

  async acquire(domain: string, minDelayMs: number, maxConcurrent: number): Promise<void> {
    while ((this.inFlight.get(domain) || 0) >= maxConcurrent) {
      await sleep(25);
    }
    this.inFlight.set(domain, (this.inFlight.get(domain) || 0) + 1);

    const prev = this.lastRequestAt.get(domain) || 0;
    const elapsed = Date.now() - prev;
    if (prev > 0 && elapsed < minDelayMs) {
      await sleep(minDelayMs - elapsed);
    }
    this.lastRequestAt.set(domain, Date.now());
  }

  release(domain: string): void {
    const cur = this.inFlight.get(domain) || 0;
    this.inFlight.set(domain, Math.max(0, cur - 1));
  }
}

export async function fetchWithRetry(
  fetcher: HttpFetcher,
  url: string,
  domain: string,
  config: CrawlerConfig,
  gate: DomainRateGate,
  delayMs: number
): Promise<HttpFetchResponse> {
  let attempt = 0;
  while (true) {
    await gate.acquire(domain, delayMs, config.maxConcurrentPerDomain);
    try {
      const resp = await fetcher(url, {
        timeoutMs: config.requestTimeoutMs,
        maxBytes: config.maxBytesPerPage,
        userAgent: config.userAgent
      });
      gate.release(domain);

      if ((resp.status === 429 || resp.status >= 500) && attempt < config.maxRetries) {
        const backoff = config.baseRetryDelayMs * Math.pow(2, attempt);
        const waitMs = resp.status === 429
          ? parseRetryAfterMs(resp.headers['retry-after'], backoff)
          : backoff;
        attempt++;
        await sleep(waitMs);
        continue;
      }

      return resp;
    } catch (err) {
      gate.release(domain);
      if (attempt < config.maxRetries) {
        const backoff = config.baseRetryDelayMs * Math.pow(2, attempt);
        attempt++;
        await sleep(backoff);
        continue;
      }
      throw err;
    }
  }
}

function buildInitialQueue(baseUrl: string): QueueItem[] {
  const normHome = normalizeCrawlUrl(baseUrl);
  if (!normHome) return [];
  const u = new URL(normHome);
  const origin = `${u.protocol}//${u.host}`;
  const seeds: QueueItem[] = [
    { url: normHome, normalizedUrl: normHome, depth: 0, priority: 0 }
  ];
  const commonPaths = ['/contact', '/contact-us', '/about', '/about-us'];
  for (const p of commonPaths) {
    const candidate = `${origin}${p}`;
    const norm = normalizeCrawlUrl(candidate);
    if (norm && norm !== normHome) {
      seeds.push({ url: norm, normalizedUrl: norm, depth: 1, priority: getPathPriority(norm) });
    }
  }
  return seeds;
}

export interface CrawlBatchOptions {
  companyIds?: number[];
  limit?: number;
  config?: Partial<CrawlerConfig>;
  httpFetcher?: HttpFetcher;
}

async function executeProcessingJob(
  db: Database,
  processingJobId: number,
  config: CrawlerConfig,
  fetcher: HttpFetcher
) {
  const gate = new DomainRateGate();

  const crawlJobs = await db.all<any[]>(
    `SELECT cj.*, b.name as company_name, b.domain as company_domain, b.country_code
     FROM crawl_jobs cj
     JOIN businesses b ON b.id = cj.company_id
     WHERE cj.processing_job_id = ?
       AND cj.status IN ('pending', 'running', 'paused')
     ORDER BY cj.id ASC`,
    [processingJobId]
  );

  for (const cj of crawlJobs) {
    const parent = await db.get<{ status: string }>(
      `SELECT status FROM processing_jobs WHERE id = ?`,
      [processingJobId]
    );
    if (!parent || parent.status === 'paused' || parent.status === 'cancelled') {
      if (parent?.status === 'paused') {
        await db.run(
          `UPDATE crawl_jobs SET status = 'paused', paused_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [cj.id]
        );
      }
      return;
    }

    const companyDomain = cj.domain || cj.company_domain;
    if (!companyDomain || !cj.target_url) {
      await db.run(
        `UPDATE crawl_jobs SET status = 'failed', last_error = 'Missing domain or target_url', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [cj.id]
      );
      continue;
    }

    await db.run(
      `UPDATE crawl_jobs SET status = 'running', started_at = COALESCE(started_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [cj.id]
    );

    const checkpoint: CrawlCheckpoint = cj.checkpoint_json
      ? JSON.parse(cj.checkpoint_json)
      : {
          queue: buildInitialQueue(cj.target_url),
          visited: [],
          robotsChecked: false
        };

    const visitedSet = new Set<string>(checkpoint.visited);
    let pagesFetched = cj.pages_fetched || 0;
    let pagesFailed = cj.pages_failed || 0;
    let totalEmails = 0;
    let totalPhones = 0;

    // Fetch robots.txt once per company crawl job
    if (!checkpoint.robotsChecked) {
      const rootUrl = `${new URL(cj.target_url).protocol}//${new URL(cj.target_url).host}/robots.txt`;
      try {
        const robotsResp = await fetchWithRetry(fetcher, rootUrl, companyDomain, config, gate, config.minDelayMsPerDomain);
        if (robotsResp.status >= 200 && robotsResp.status < 300 && robotsResp.body) {
          checkpoint.robots = parseRobotsTxt(robotsResp.body, config.userAgent);
        }
      } catch {
        // Proceed with default allow if robots.txt unreachable, respecting rate limits
      }
      checkpoint.robotsChecked = true;
      await db.run(
        `UPDATE crawl_jobs SET checkpoint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [JSON.stringify(checkpoint), cj.id]
      );
    }

    const effectiveDelayMs = Math.max(
      config.minDelayMsPerDomain,
      checkpoint.robots?.crawlDelayMs || 0
    );

    let interruptedByControl = false;

    while (checkpoint.queue.length > 0 && pagesFetched < config.maxPagesPerCompany) {
      const parentCheck = await db.get<{ status: string }>(
        `SELECT status FROM processing_jobs WHERE id = ?`,
        [processingJobId]
      );
      if (!parentCheck || parentCheck.status === 'paused' || parentCheck.status === 'cancelled') {
        interruptedByControl = true;
        const newStatus = parentCheck?.status === 'cancelled' ? 'cancelled' : 'paused';
        await db.run(
          `UPDATE crawl_jobs
           SET status = ?, checkpoint_json = ?, pages_fetched = ?, pages_failed = ?,
               paused_at = CASE WHEN ? = 'paused' THEN CURRENT_TIMESTAMP ELSE paused_at END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [newStatus, JSON.stringify(checkpoint), pagesFetched, pagesFailed, newStatus, cj.id]
        );
        break;
      }

      // Sort queue by priority then depth
      checkpoint.queue.sort((a, b) => a.priority - b.priority || a.depth - b.depth);
      const item = checkpoint.queue.shift()!;

      if (visitedSet.has(item.normalizedUrl)) continue;
      if (item.depth > config.maxDepth) continue;

      visitedSet.add(item.normalizedUrl);
      checkpoint.visited = Array.from(visitedSet);

      if (!isAllowedByRobots(checkpoint.robots, item.normalizedUrl)) {
        await db.run(
          `INSERT INTO crawl_pages (crawl_job_id, company_id, url, normalized_url, depth, status, error_message)
           VALUES (?, ?, ?, ?, ?, 'skipped_robots', 'Disallowed by robots.txt')
           ON CONFLICT (crawl_job_id, normalized_url) DO NOTHING`,
          [cj.id, cj.company_id, item.url, item.normalizedUrl, item.depth]
        );
        continue;
      }

      if (isRestrictedPath(item.normalizedUrl) || hasRestrictedExtension(item.normalizedUrl)) {
        await db.run(
          `INSERT INTO crawl_pages (crawl_job_id, company_id, url, normalized_url, depth, status, error_message)
           VALUES (?, ?, ?, ?, ?, 'skipped_restricted', 'Skipped restricted/non-HTML path')
           ON CONFLICT (crawl_job_id, normalized_url) DO NOTHING`,
          [cj.id, cj.company_id, item.url, item.normalizedUrl, item.depth]
        );
        continue;
      }

      try {
        const resp = await fetchWithRetry(
          fetcher,
          item.normalizedUrl,
          companyDomain,
          config,
          gate,
          effectiveDelayMs
        );
        const bytes = resp.contentBytes ?? Buffer.byteLength(resp.body || '', 'utf8');

        if (resp.status >= 400 || !resp.body) {
          pagesFailed++;
          await db.run(
            `INSERT INTO crawl_pages (crawl_job_id, company_id, url, normalized_url, depth, status, http_status, content_bytes, error_message)
             VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, ?)
             ON CONFLICT (crawl_job_id, normalized_url) DO NOTHING`,
            [cj.id, cj.company_id, item.url, item.normalizedUrl, item.depth, resp.status, bytes, `HTTP ${resp.status}`]
          );
          await db.run(
            `UPDATE crawl_jobs SET checkpoint_json = ?, pages_fetched = ?, pages_failed = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [JSON.stringify(checkpoint), pagesFetched, pagesFailed, cj.id]
          );
          continue;
        }

        if (detectCaptchaOrLoginGate(resp.body)) {
          await db.run(
            `INSERT INTO crawl_pages (crawl_job_id, company_id, url, normalized_url, depth, status, http_status, content_bytes, error_message)
             VALUES (?, ?, ?, ?, ?, 'skipped_restricted', ?, ?, 'CAPTCHA or login gate detected')
             ON CONFLICT (crawl_job_id, normalized_url) DO NOTHING`,
            [cj.id, cj.company_id, item.url, item.normalizedUrl, item.depth, resp.status, bytes]
          );
          continue;
        }

        pagesFetched++;
        const extracted = extractContactsFromHtml({
          html: resp.body,
          pageUrl: item.normalizedUrl,
          companyDomain,
          countryCode: cj.country_code
        });

        const saved = await saveExtractedContacts(db, cj.company_id, extracted);
        totalEmails += saved.emailsSaved;
        totalPhones += saved.phonesSaved;

        await db.run(
          `INSERT INTO crawl_pages (
            crawl_job_id, company_id, url, normalized_url, depth, status, http_status, content_bytes, emails_extracted, phones_extracted
          ) VALUES (?, ?, ?, ?, ?, 'fetched', ?, ?, ?, ?)
          ON CONFLICT (crawl_job_id, normalized_url) DO NOTHING`,
          [cj.id, cj.company_id, item.url, item.normalizedUrl, item.depth, resp.status, bytes, saved.emailsSaved, saved.phonesSaved]
        );

        // Discover same-domain child links if depth < maxDepth
        if (item.depth < config.maxDepth) {
          const $ = cheerio.load(resp.body);
          $('a[href]').each((_i, el) => {
            const href = ($(el).attr('href') || '').trim();
            if (!href || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) return;
            try {
              const abs = new URL(href, item.normalizedUrl).toString();
              const normChild = normalizeCrawlUrl(abs);
              if (!normChild) return;
              const childHost = new URL(normChild).hostname;
              if (!isPermittedDomain(childHost, companyDomain)) return;
              if (visitedSet.has(normChild)) return;
              if (checkpoint.queue.some((q) => q.normalizedUrl === normChild)) return;
              if (hasRestrictedExtension(normChild) || isRestrictedPath(normChild)) return;

              const prio = getPathPriority(normChild);
              // Bound discovered queue size to avoid infinite URL discovery
              if (checkpoint.queue.length < config.maxPagesPerCompany * 4) {
                checkpoint.queue.push({
                  url: normChild,
                  normalizedUrl: normChild,
                  depth: item.depth + 1,
                  priority: prio
                });
              }
            } catch { /* ignore invalid link */ }
          });
        }

        await db.run(
          `UPDATE crawl_jobs SET checkpoint_json = ?, pages_fetched = ?, pages_failed = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [JSON.stringify(checkpoint), pagesFetched, pagesFailed, cj.id]
        );
      } catch (err: any) {
        pagesFailed++;
        await db.run(
          `INSERT INTO crawl_pages (crawl_job_id, company_id, url, normalized_url, depth, status, error_message)
           VALUES (?, ?, ?, ?, ?, 'failed', ?)
           ON CONFLICT (crawl_job_id, normalized_url) DO NOTHING`,
          [cj.id, cj.company_id, item.url, item.normalizedUrl, item.depth, err?.message || 'Fetch error']
        );
        await db.run(
          `UPDATE crawl_jobs SET checkpoint_json = ?, pages_fetched = ?, pages_failed = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [JSON.stringify(checkpoint), pagesFetched, pagesFailed, err?.message || 'Fetch error', cj.id]
        );
      }
    }

    if (interruptedByControl) {
      return;
    }

    await db.run(
      `UPDATE crawl_jobs
       SET status = 'completed',
           checkpoint_json = ?,
           pages_fetched = ?,
           pages_failed = ?,
           result_json = ?,
           completed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        JSON.stringify(checkpoint),
        pagesFetched,
        pagesFailed,
        JSON.stringify({ emailsSaved: totalEmails, phonesSaved: totalPhones }),
        cj.id
      ]
    );

    await db.run(
      `UPDATE processing_jobs
       SET processed_items = processed_items + 1,
           failed_items = failed_items + ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [pagesFetched === 0 && pagesFailed > 0 ? 1 : 0, processingJobId]
    );
  }

  const finalParent = await db.get<{ status: string }>(
    `SELECT status FROM processing_jobs WHERE id = ?`,
    [processingJobId]
  );
  if (finalParent && finalParent.status === 'running') {
    await db.run(
      `UPDATE processing_jobs SET status = 'completed', completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [processingJobId]
    );
  }
}

export async function startCrawlJob(
  db: Database,
  options: CrawlBatchOptions = {}
) {
  const config: CrawlerConfig = {
    ...DEFAULT_CRAWLER_CONFIG,
    ...(options.config || {}),
    minDelayMsPerDomain: Math.max(0, options.config?.minDelayMsPerDomain ?? DEFAULT_CRAWLER_CONFIG.minDelayMsPerDomain),
    maxPagesPerCompany: Math.min(25, Math.max(1, options.config?.maxPagesPerCompany ?? DEFAULT_CRAWLER_CONFIG.maxPagesPerCompany)),
    maxDepth: Math.min(3, Math.max(0, options.config?.maxDepth ?? DEFAULT_CRAWLER_CONFIG.maxDepth))
  };
  const fetcher = options.httpFetcher || defaultAxiosFetcher;
  const limit = Math.min(100, Math.max(1, options.limit || 20));

  const companies = options.companyIds && options.companyIds.length > 0
    ? await db.all<any[]>(
        `SELECT * FROM businesses
         WHERE COALESCE(is_duplicate, 0) = 0
           AND website IS NOT NULL AND website != ''
           AND domain IS NOT NULL AND domain != ''
           AND id IN (${options.companyIds.map(() => '?').join(',')})`,
        options.companyIds
      )
    : await db.all<any[]>(
        `SELECT * FROM businesses
         WHERE COALESCE(is_duplicate, 0) = 0
           AND website_discovery_status = 'confirmed'
           AND website IS NOT NULL AND website != ''
           AND domain IS NOT NULL AND domain != ''
         ORDER BY id ASC LIMIT ?`,
        [limit]
      );

  if (companies.length === 0) {
    throw new Error('No companies with confirmed official websites found to crawl');
  }

  const processingJobId = await db.insertReturningId(
    `INSERT INTO processing_jobs (job_type, status, config_json, total_items, started_at)
     VALUES ('website_crawl', 'running', ?, ?, CURRENT_TIMESTAMP)`,
    [JSON.stringify(config), companies.length]
  );

  for (const c of companies) {
    await db.run(
      `INSERT INTO crawl_jobs (processing_job_id, company_id, domain, target_url, status, max_pages, max_depth)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      [processingJobId, c.id, c.domain, c.website, config.maxPagesPerCompany, config.maxDepth]
    );
  }

  await executeProcessingJob(db, processingJobId, config, fetcher);
  return db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [processingJobId]);
}

export async function pauseCrawlJob(db: Database, processingJobId: number) {
  const res = await db.run(
    `UPDATE processing_jobs SET status = 'paused', paused_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status IN ('running', 'pending')`,
    [processingJobId]
  );
  if (!res.changes) {
    throw new Error(`Crawl job ${processingJobId} cannot be paused (not running/pending)`);
  }
  return db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [processingJobId]);
}

export async function resumeCrawlJob(
  db: Database,
  processingJobId: number,
  options: { config?: Partial<CrawlerConfig>; httpFetcher?: HttpFetcher } = {}
) {
  const job = await db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [processingJobId]);
  if (!job) throw new Error(`Crawl job ${processingJobId} not found`);
  if (job.status !== 'paused') {
    throw new Error(`Crawl job ${processingJobId} is not paused (status: ${job.status})`);
  }

  const savedConfig = job.config_json ? JSON.parse(job.config_json) : {};
  const config: CrawlerConfig = {
    ...DEFAULT_CRAWLER_CONFIG,
    ...savedConfig,
    ...(options.config || {})
  };
  const fetcher = options.httpFetcher || defaultAxiosFetcher;

  await db.run(
    `UPDATE processing_jobs SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [processingJobId]
  );
  await executeProcessingJob(db, processingJobId, config, fetcher);
  return db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [processingJobId]);
}

export async function cancelCrawlJob(db: Database, processingJobId: number) {
  await db.run(
    `UPDATE processing_jobs SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status IN ('running', 'pending', 'paused')`,
    [processingJobId]
  );
  await db.run(
    `UPDATE crawl_jobs SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
     WHERE processing_job_id = ? AND status IN ('pending', 'running', 'paused')`,
    [processingJobId]
  );
  return db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [processingJobId]);
}

export async function listCrawlJobs(
  db: Database,
  options: { page?: number; pageSize?: number } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize || 20));
  const offset = (page - 1) * pageSize;

  const totalRow = await db.get<{ total: number }>(
    `SELECT COUNT(*) as total FROM processing_jobs WHERE job_type = 'website_crawl'`
  );
  const items = await db.all<any[]>(
    `SELECT pj.*,
       (SELECT COALESCE(SUM(pages_fetched), 0) FROM crawl_jobs cj WHERE cj.processing_job_id = pj.id) as total_pages_fetched,
       (SELECT COALESCE(SUM(pages_failed), 0) FROM crawl_jobs cj WHERE cj.processing_job_id = pj.id) as total_pages_failed
     FROM processing_jobs pj
     WHERE pj.job_type = 'website_crawl'
     ORDER BY pj.id DESC
     LIMIT ? OFFSET ?`,
    [pageSize, offset]
  );
  const total = totalRow?.total || 0;
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

export async function listCrawlPages(
  db: Database,
  processingJobId: number,
  options: { page?: number; pageSize?: number; status?: string } = {}
) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize || 30));
  const offset = (page - 1) * pageSize;

  const conds = ['cj.processing_job_id = ?'];
  const params: any[] = [processingJobId];
  if (options.status) {
    conds.push('cp.status = ?');
    params.push(options.status);
  }
  const where = `WHERE ${conds.join(' AND ')}`;

  const totalRow = await db.get<{ total: number }>(
    `SELECT COUNT(*) as total FROM crawl_pages cp JOIN crawl_jobs cj ON cj.id = cp.crawl_job_id ${where}`,
    params
  );
  const items = await db.all<any[]>(
    `SELECT cp.*, b.name as company_name
     FROM crawl_pages cp
     JOIN crawl_jobs cj ON cj.id = cp.crawl_job_id
     JOIN businesses b ON b.id = cp.company_id
     ${where}
     ORDER BY cp.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const total = totalRow?.total || 0;
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

