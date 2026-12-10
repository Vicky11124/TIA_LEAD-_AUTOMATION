import axios from 'axios';

export interface TavilySearchResultItem {
  title: string;
  url: string;
  content: string;
  score: number;
}

export interface TavilySearchResponse {
  query: string;
  results: TavilySearchResultItem[];
  creditsConsumed: number;
  responseTimeSec?: number;
  requestId?: string;
}

export type TavilyHttpPost = (
  url: string,
  body: Record<string, any>,
  headers: Record<string, string>
) => Promise<{ status?: number; headers?: Record<string, any>; data: any }>;

export function getTavilyApiKey(overrideKey?: string): string {
  return (overrideKey !== undefined ? overrideKey : process.env.TAVILY_API_KEY || '').trim();
}

export function getTavilyApiBaseUrl(): string {
  const configured = (process.env.TAVILY_API_BASE_URL || '').trim();
  return (configured || 'https://api.tavily.com').replace(/\/+$/, '');
}

export function isTavilyConfigured(): boolean {
  return getTavilyApiKey().length > 0;
}

export function buildCompanyWebsiteSearchQuery(company: {
  name: string;
  city?: string | null;
  country?: string | null;
  countryCode?: string | null;
  registrationNumber?: string | null;
}): string {
  const parts: string[] = [String(company.name || '').trim()];
  if (company.city && String(company.city).trim()) {
    parts.push(String(company.city).trim());
  }
  const countryLabel =
    company.countryCode === 'GB'
      ? 'UK'
      : company.country && String(company.country).trim()
        ? String(company.country).trim()
        : company.countryCode && String(company.countryCode).trim()
          ? String(company.countryCode).trim()
          : '';
  if (countryLabel) parts.push(countryLabel);
  if (company.registrationNumber && String(company.registrationNumber).trim()) {
    parts.push(String(company.registrationNumber).trim());
  }
  parts.push('official website');
  return parts.filter(Boolean).join(' ').slice(0, 240);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function tavilySearch(options: {
  query: string;
  apiKey?: string;
  maxResults?: number;
  searchDepth?: 'basic' | 'advanced';
  maxRetries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  httpPost?: TavilyHttpPost;
}): Promise<TavilySearchResponse> {
  const apiKey = getTavilyApiKey(options.apiKey);
  if (!apiKey && !options.httpPost) {
    throw new Error('TAVILY_API_KEY is not configured in environment variables.');
  }

  const baseUrl = getTavilyApiBaseUrl();
  const endpoint = `${baseUrl}/search`;
  const searchDepth = options.searchDepth || 'basic';
  const maxResults = Math.min(5, Math.max(1, options.maxResults ?? 5));

  const payload = {
    query: options.query,
    search_depth: searchDepth,
    max_results: maxResults,
    include_answer: false,
    include_raw_content: false,
    include_usage: true
  };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey || 'mock-key'}`
  };

  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const baseDelayMs = Math.max(0, options.retryDelayMs ?? 500);
  const timeoutMs = Math.max(1000, options.timeoutMs ?? 15_000);

  let lastErr: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = options.httpPost
        ? await options.httpPost(endpoint, payload, headers)
        : await axios.post(endpoint, payload, { headers, timeout: timeoutMs });

      const data = res.data || {};
      const rawResults = Array.isArray(data.results) ? data.results : [];
      const results: TavilySearchResultItem[] = rawResults.slice(0, 5).map((r: any) => ({
        title: String(r?.title || ''),
        url: String(r?.url || ''),
        content: String(r?.content || ''),
        score: Number.isFinite(Number(r?.score)) ? Number(r.score) : 0.5
      }));

      const creditsConsumed = Number.isFinite(Number(data?.usage?.credits))
        ? Number(data.usage.credits)
        : searchDepth === 'advanced'
          ? 2
          : 1;

      return {
        query: options.query,
        results,
        creditsConsumed,
        responseTimeSec: data?.response_time !== undefined ? Number(data.response_time) : undefined,
        requestId: data?.request_id ? String(data.request_id) : undefined
      };
    } catch (err: any) {
      lastErr = err;
      const status = Number(err?.status ?? err?.response?.status ?? 0);

      if (status === 401 || status === 403) {
        throw new Error(`Tavily API authentication failed (HTTP ${status}). Check TAVILY_API_KEY.`);
      }

      const isTransient =
        status === 429 ||
        (status >= 500 && status <= 599) ||
        ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNABORTED'].includes(String(err?.code || ''));

      if (!isTransient || attempt >= maxRetries) {
        const detail = status
          ? `Tavily API request failed with HTTP ${status}`
          : err?.message || 'Tavily API request failed';
        throw new Error(detail);
      }

      const retryAfterRaw = err?.response?.headers?.['retry-after'] ?? err?.headers?.['retry-after'];
      const retryAfterSec = retryAfterRaw !== undefined ? Number(retryAfterRaw) : NaN;
      const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec >= 0
        ? Math.min(20_000, Math.round(retryAfterSec * 1000))
        : Math.min(15_000, baseDelayMs * Math.pow(2, attempt));
      await sleep(waitMs);
    }
  }

  throw new Error(lastErr?.message || 'Tavily API request failed');
}

export async function testTavilyConnection(options: {
  apiKey?: string;
  httpPost?: TavilyHttpPost;
} = {}): Promise<{
  ok: boolean;
  message: string;
  creditsConsumed: number;
  latencyMs: number;
  resultsCount: number;
}> {
  const start = Date.now();
  const res = await tavilySearch({
    query: 'Companies House UK official website',
    maxResults: 1,
    searchDepth: 'basic',
    apiKey: options.apiKey,
    httpPost: options.httpPost
  });
  return {
    ok: true,
    message: `Tavily API connection verified (${res.results.length} result returned, ${res.creditsConsumed} credit used).`,
    creditsConsumed: res.creditsConsumed,
    latencyMs: Date.now() - start,
    resultsCount: res.results.length
  };
}

