import React, { useState, useEffect, useCallback } from 'react';
import './SearchPanel.css';

interface SearchPanelProps {
  onSearch: (keyword: string, location: string, numResults: number, sources: string[]) => void;
  disabled: boolean;
}

interface HistoryItem {
  id: number;
  keyword: string;
  location: string;
  num_results: number;
  sources: string;
  ran_at: string;
}

interface ApiUsageStats {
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
}

interface ApiLimitCheckResult {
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

const KEYWORD_OPTIONS = [
  'Construction Companies', 'Plumbers', 'Digital Agencies', 'Electricians',
  'Real Estate Agents', 'Restaurants', 'Dentists', 'Lawyers & Legal Services',
  'HVAC Services', 'Auto Repair Shops', 'Roofing Contractors', 'Cleaning Services',
  'Accountants & Tax Services', 'Landscaping Services', 'Fitness Centers & Gyms',
  'Solar Energy Companies', 'Medical Clinics', 'Hair Salons & Spas', 'Web Designers',
];

const LOCATION_OPTIONS = [
  'Houston, Texas', 'New York, NY', 'Los Angeles, CA', 'Chicago, IL',
  'Miami, FL', 'Dallas, TX', 'Phoenix, AZ', 'Atlanta, GA',
  'Austin, TX', 'Seattle, WA', 'San Francisco, CA', 'Denver, CO',
  'Boston, MA', 'Toronto, ON, Canada', 'London, UK', 'Sydney, Australia',
];

const NUM_RESULTS_OPTIONS = [10, 25, 50, 100, 250, 500, 1000];

function SearchPanel({ onSearch, disabled }: SearchPanelProps) {
  const [keyword, setKeyword] = useState('');
  const [location, setLocation] = useState('');
  const [numResults, setNumResults] = useState(50);
  const [useGoogleMaps, setUseGoogleMaps] = useState(true);
  const [useDirectories, setUseDirectories] = useState(true);
  const [useFacebook, setUseFacebook] = useState(false);
  const [history, setHistory] = useState<HistoryItem[]>([]);

  // Usage & Safety Limiter State
  const [usageStats, setUsageStats] = useState<ApiUsageStats | null>(null);
  const [showPreJobModal, setShowPreJobModal] = useState(false);
  const [limitCheck, setLimitCheck] = useState<ApiLimitCheckResult | null>(null);
  const [isCheckingLimit, setIsCheckingLimit] = useState(false);

  const fetchUsageStats = useCallback(async () => {
    try {
      const res = await fetch('/api/usage');
      if (res.ok) {
        const data = await res.json();
        setUsageStats(data);
      }
    } catch { /* ignore */ }
  }, []);

  const fetchHistory = useCallback(async () => {
    try {
      const res = await fetch('/api/history');
      if (res.ok) {
        const data = await res.json();
        setHistory(Array.isArray(data) ? data : []);
      }
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    fetchHistory();
    fetchUsageStats();
    const interval = setInterval(fetchUsageStats, 10000);
    return () => clearInterval(interval);
  }, [fetchHistory, fetchUsageStats]);

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyword.trim() || !location.trim()) {
      alert('Please enter keyword and location');
      return;
    }
    const sources: string[] = [];
    if (useGoogleMaps) sources.push('google-maps');
    if (useDirectories) sources.push('directories');
    if (useFacebook) sources.push('facebook');
    if (sources.length === 0) { alert('Please select at least one source'); return; }

    setIsCheckingLimit(true);
    try {
      const res = await fetch('/api/check-limit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ num_results: numResults })
      });
      const checkData: ApiLimitCheckResult = await res.json();
      setLimitCheck(checkData);
      setShowPreJobModal(true);
    } catch {
      alert('Failed to check API safety limits with server.');
    } finally {
      setIsCheckingLimit(false);
    }
  };

  const confirmStartScrape = () => {
    setShowPreJobModal(false);
    const sources: string[] = [];
    if (useGoogleMaps) sources.push('google-maps');
    if (useDirectories) sources.push('directories');
    if (useFacebook) sources.push('facebook');
    onSearch(keyword, location, numResults, sources);
    // Refresh history after a short delay
    setTimeout(fetchHistory, 1500);
    setTimeout(fetchUsageStats, 2000);
  };

  const rerunSearch = (item: HistoryItem) => {
    if (disabled) return;
    setKeyword(item.keyword);
    setLocation(item.location);
    setNumResults(item.num_results);
    try {
      const sources: string[] = JSON.parse(item.sources);
      setUseGoogleMaps(sources.includes('google-maps'));
      setUseDirectories(sources.includes('directories'));
      setUseFacebook(sources.includes('facebook'));
    } catch { /* keep current */ }
  };

  const todayPercent = usageStats ? Math.min(100, Math.round((usageStats.today_ops / usageStats.daily_limit) * 100)) : 0;
  const monthPercent = usageStats ? Math.min(100, Math.round((usageStats.month_ops / usageStats.monthly_limit) * 100)) : 0;

  const isProtectionActive = usageStats?.scraper_enabled && usageStats?.has_api_key && todayPercent < 100 && monthPercent < 100;

  return (
    <div className="search-panel">
      <div className="search-panel-content">

        {/* ── API Usage & Safety Dashboard Widget ───────────────────────────── */}
        <div className="usage-dashboard">
          <div className="usage-dashboard-header">
            <span className="usage-title">📊 GOOGLE API USAGE & SAFETY</span>
            <span className={`protection-badge ${isProtectionActive ? 'active' : 'error'}`}>
              {isProtectionActive ? '🟢 API Protection: ACTIVE' : '🔴 API PROTECTION ERROR / DISABLED'}
            </span>
          </div>

          {!usageStats?.has_api_key && (
            <div className="key-warning">
              ⚠️ <strong>No API Key Configured:</strong> Set <code>GOOGLE_MAPS_API_KEY</code> in backend <code>.env</code> file. Browser fallback active.
            </div>
          )}

          {usageStats && (
            <div className="usage-grid">
              <div className="usage-card">
                <div className="usage-card-label">Today Operations</div>
                <div className="usage-progress-bar">
                  <div className="usage-progress-fill" style={{ width: `${todayPercent}%` }}></div>
                </div>
                <div className="usage-card-stats">
                  <span><strong>{usageStats.today_ops.toLocaleString()}</strong> / {usageStats.daily_limit.toLocaleString()}</span>
                  <span className="usage-remaining">Rem: {usageStats.remaining_daily.toLocaleString()}</span>
                </div>
              </div>

              <div className="usage-card">
                <div className="usage-card-label">This Month Operations</div>
                <div className="usage-progress-bar">
                  <div className="usage-progress-fill month-fill" style={{ width: `${monthPercent}%` }}></div>
                </div>
                <div className="usage-card-stats">
                  <span><strong>{usageStats.month_ops.toLocaleString()}</strong> / {usageStats.monthly_limit.toLocaleString()}</span>
                  <span className="usage-remaining">Rem: {usageStats.remaining_monthly.toLocaleString()}</span>
                </div>
              </div>

              <div className="usage-card">
                <div className="usage-card-label">Job & Cost Info</div>
                <div className="usage-metrics">
                  <div><span>Job Limit:</span> <strong>{usageStats.job_limit} ops</strong></div>
                  <div><span>Today Est:</span> <strong>{usageStats.estimated_today_cost}</strong></div>
                  <div><span>Month Est:</span> <strong>{usageStats.estimated_month_cost}</strong></div>
                </div>
              </div>
            </div>
          )}

          <div className="disclaimer-note">
            ℹ️ <em>Rates are configurable estimates & non-authoritative. Refer to Google Cloud Console for official billing & cloud budgets.</em>
          </div>
        </div>

        <h2>Search Parameters</h2>

        <form onSubmit={handleFormSubmit} className="search-form">
          <div className="form-group">
            <label htmlFor="keyword">Keyword</label>
            <input
              type="text" id="keyword" list="keyword-list"
              placeholder="Select or type keyword (e.g., Plumbers)"
              value={keyword} onChange={(e) => setKeyword(e.target.value)}
              disabled={disabled || isCheckingLimit} autoComplete="off"
            />
            <datalist id="keyword-list">
              {KEYWORD_OPTIONS.map((item) => <option key={item} value={item} />)}
            </datalist>
          </div>

          <div className="form-group">
            <label htmlFor="location">Location</label>
            <input
              type="text" id="location" list="location-list"
              placeholder="Select or type location (e.g., Houston, TX)"
              value={location} onChange={(e) => setLocation(e.target.value)}
              disabled={disabled || isCheckingLimit} autoComplete="off"
            />
            <datalist id="location-list">
              {LOCATION_OPTIONS.map((item) => <option key={item} value={item} />)}
            </datalist>
          </div>

          <div className="form-row">
            <div className="form-group">
              <label htmlFor="numResults">Number of Results</label>
              <select id="numResults" value={numResults} onChange={(e) => setNumResults(Number(e.target.value))} disabled={disabled || isCheckingLimit}>
                {NUM_RESULTS_OPTIONS.map((num) => <option key={num} value={num}>{num}</option>)}
              </select>
            </div>
          </div>

          <div className="form-group">
            <label>Sources</label>
            <div className="checkbox-group">
              <label className="checkbox-item">
                <input type="checkbox" checked={useGoogleMaps} onChange={(e) => setUseGoogleMaps(e.target.checked)} disabled={disabled || isCheckingLimit} />
                <span>Google Places API</span>
              </label>
              <label className="checkbox-item">
                <input type="checkbox" checked={useDirectories} onChange={(e) => setUseDirectories(e.target.checked)} disabled={disabled || isCheckingLimit} />
                <span>Yelp & Directories</span>
              </label>
              <label className="checkbox-item">
                <input type="checkbox" checked={useFacebook} onChange={(e) => setUseFacebook(e.target.checked)} disabled={disabled || isCheckingLimit} />
                <span>Facebook Pages</span>
              </label>
            </div>
          </div>

          <button type="submit" className="btn-submit" disabled={disabled || isCheckingLimit}>
            {disabled ? '⏳ Scraping...' : (isCheckingLimit ? '🔍 Checking Limits...' : '🚀 START SCRAPING')}
          </button>
        </form>

        {history.length > 0 && (
          <div className="search-history">
            <h3>Recent Searches</h3>
            <div className="history-pills">
              {history.map((item) => (
                <button
                  key={item.id}
                  className="history-pill"
                  onClick={() => rerunSearch(item)}
                  disabled={disabled}
                  title={`${item.keyword} in ${item.location} — ${item.num_results} results`}
                >
                  🔄 {item.keyword} · {item.location}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="info-box">
          <p>
            💡 <strong>V2 Lead Scraper:</strong> Direct <strong>Google Places API (New)</strong> business discovery with Place ID caching, safety operation limits, local website UI/Performance/SEO analysis, email extraction, and automated lead scoring.
          </p>
        </div>
      </div>

      {/* ── Pre-Job Confirmation / Blocked Safety Modal ───────────────────── */}
      {showPreJobModal && limitCheck && (
        <div className="modal-overlay">
          <div className="modal-content">
            {limitCheck.allowed ? (
              <>
                <div className="modal-header modal-success">
                  ⚡ Ready to Scrape
                </div>
                <div className="modal-body">
                  <p>You are about to search for <strong>{numResults} businesses</strong> for <code>"{keyword}"</code> in <code>{location}</code>.</p>

                  <div className="modal-details-grid">
                    <div><span>Est. API Operations:</span> <strong>~{limitCheck.estimated_ops} ops</strong></div>
                    <div><span>Est. Usage Cost:</span> <strong>{limitCheck.estimated_job_cost}</strong></div>
                    <div><span>Daily Budget Remaining:</span> <strong>{limitCheck.remaining_daily.toLocaleString()} ops</strong></div>
                    <div><span>Monthly Budget Remaining:</span> <strong>{limitCheck.remaining_monthly.toLocaleString()} ops</strong></div>
                  </div>

                  <p className="modal-note">Our backend safety limiter will monitor every API HTTP request atomically and halt if limits are reached.</p>
                </div>
                <div className="modal-actions">
                  <button className="btn-modal btn-cancel" onClick={() => setShowPreJobModal(false)}>
                    [ CANCEL ]
                  </button>
                  <button className="btn-modal btn-confirm" onClick={confirmStartScrape}>
                    [ 🚀 START SCRAPING ]
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="modal-header modal-danger">
                  🛑 JOB BLOCKED
                </div>
                <div className="modal-body">
                  <div className="blocked-alert">
                    <strong>API Safety Limit Triggered:</strong> {limitCheck.reason}
                  </div>

                  <div className="modal-details-grid">
                    <div><span>Requested Results:</span> <strong>{numResults}</strong></div>
                    <div><span>Est. Ops Required:</span> <strong>~{limitCheck.estimated_ops} ops</strong></div>
                    <div><span>Daily Remaining:</span> <strong>{limitCheck.remaining_daily.toLocaleString()} ops</strong></div>
                    <div><span>Monthly Remaining:</span> <strong>{limitCheck.remaining_monthly.toLocaleString()} ops</strong></div>
                  </div>

                  <p className="modal-note">Reduce the number of results or update safety limit configuration in backend <code>.env</code>.</p>
                </div>
                <div className="modal-actions">
                  <button className="btn-modal btn-cancel btn-block-close" onClick={() => setShowPreJobModal(false)}>
                    [ CLOSE / CANCEL ]
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default SearchPanel;
