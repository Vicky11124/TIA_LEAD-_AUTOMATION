export interface Business {
  id?: number;
  google_place_id?: string;
  name: string;
  category?: string;
  description?: string;
  address?: string;
  city?: string;
  state?: string;
  country?: string;
  zip?: string;
  phone?: string;
  email?: string;
  website?: string;
  google_maps_url?: string;
  rating?: number;
  review_count?: number;
  https_enabled?: boolean;
  load_time_ms?: number;
  mobile_friendly?: boolean;
  ui_score?: number;
  performance_score?: number;
  seo_score?: number;
  lead_score?: number;
  source: string;
  created_at?: string;
  updated_at?: string;
}

export interface ScraperProgress {
  type: 'progress' | 'complete' | 'error';
  status: string;
  businesses_found: number;
  websites_analyzed: number;
  emails_found: number;
  percent_complete?: number;
  estimated_seconds_remaining?: number;
  elapsed_seconds?: number;
  error?: string;
}

export interface WebsiteAnalysis {
  https_enabled: boolean;
  load_time_ms: number;
  mobile_friendly: boolean;
  ui_score: number;
  performance_score: number;
  seo_score: number;
}

export interface ScrapingRequest {
  keyword: string;
  location: string;
  num_results: number;
  sources: string[];
}

export interface ApiUsageStats {
  today_ops: number;
  daily_limit: number;
  remaining_daily: number;
  month_ops: number;
  monthly_limit: number;
  remaining_monthly: number;
  job_limit: number;
  max_results_per_job: number;
  scraper_enabled: boolean;
  has_api_key: boolean;
  estimated_today_cost: string;
  estimated_month_cost: string;
  cost_note: string;
  ops_by_endpoint: Record<string, number>;
}

export interface ApiLimitCheckResult {
  allowed: boolean;
  reason?: string;
  estimated_ops: number;
  requested_results: number;
  remaining_daily: number;
  remaining_monthly: number;
  job_limit: number;
  max_results_per_job: number;
  scraper_enabled: boolean;
  has_api_key: boolean;
  estimated_job_cost: string;
}
