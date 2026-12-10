import React, { useState, useEffect, useCallback, useRef } from 'react';
import './App.css';
import SearchPanel from './components/SearchPanel';
import ProgressPanel from './components/ProgressPanel';
import ResultsTable from './components/ResultsTable';
import SourcesImportPanel from './components/SourcesImportPanel';
import DuplicateReviewPanel from './components/DuplicateReviewPanel';
import TaxonomyPanel from './components/TaxonomyPanel';
import Stage3CrawlPanel from './components/Stage3CrawlPanel';
import Stage4AiApolloPanel from './components/Stage4AiApolloPanel';
import Stage5DashboardPanel from './components/Stage5DashboardPanel';
import Stage5JobsExportsPanel from './components/Stage5JobsExportsPanel';
import AutomationDashboardPanel from './components/AutomationDashboardPanel';
import axios from 'axios';

interface Business {
  id?: number;
  name: string;
  category?: string;
  address?: string;
  city?: string;
  state?: string;
  phone?: string;
  email?: string;
  website?: string;
  rating?: number;
  review_count?: number;
  https_enabled?: boolean;
  load_time_ms?: number;
  mobile_friendly?: boolean;
  ui_score?: number;
  performance_score?: number;
  seo_score?: number;
  lead_score?: number;
  source?: string;
}

interface ScraperProgress {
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

function App() {
  const [activeTab, setActiveTab] = useState<'discovery' | 'sources' | 'crawl' | 'integrations' | 'dedup' | 'taxonomy' | 'analytics' | 'jobs' | 'automation'>('discovery');
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [isScrapin, setIsScraping] = useState(false);
  const [progress, setProgress] = useState<ScraperProgress | null>(null);
  const [searchText, setSearchText] = useState('');
  const [sortBy, setSortBy] = useState('lead_score');
  const [filterEmail, setFilterEmail] = useState(false);
  const [filterWebsite, setFilterWebsite] = useState(false);
  const [apiNotice, setApiNotice] = useState<string | null>(null);

  const loadBusinesses = useCallback(async () => {
    try {
      const response = searchText
        ? await axios.get(`/api/businesses/search?q=${encodeURIComponent(searchText)}`)
        : await axios.get(
            `/api/businesses?sortBy=${sortBy}&filterEmail=${filterEmail}&filterWebsite=${filterWebsite}`
          );
      setBusinesses(Array.isArray(response.data) ? response.data : []);
      setApiNotice(null);
    } catch (error: any) {
      console.error('Failed to load businesses:', error);
      setBusinesses([]);
      setApiNotice(
        error?.message ||
          'Backend API is not connected on this host. Run the Node.js backend locally or set REACT_APP_API_URL.'
      );
    }
  }, [searchText, sortBy, filterEmail, filterWebsite]);

  const loadBusinessesRef = useRef(loadBusinesses);
  useEffect(() => {
    loadBusinessesRef.current = loadBusinesses;
  }, [loadBusinesses]);

  useEffect(() => {
    const apiBase = (process.env.REACT_APP_API_URL || '').trim().replace(/\/+$/, '');
    if (!apiBase && window.location.hostname.endsWith('.vercel.app')) {
      return;
    }
    const wsBase = apiBase
      ? apiBase.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
      : `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`;
    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket(wsBase);
      ws.onmessage = (event) => {
        const data: ScraperProgress = JSON.parse(event.data);
        setProgress(data);
        if (data.type === 'complete') {
          setIsScraping(false);
          loadBusinessesRef.current();
        } else if (data.type === 'error') {
          setIsScraping(false);
        }
      };
      ws.onerror = () => console.error('WebSocket error');
    } catch {
      // Ignore WebSocket errors when backend WS endpoint is unavailable
    }
    return () => {
      if (ws) ws.close();
    };
  }, []);

  useEffect(() => {
    loadBusinesses();
  }, [loadBusinesses]);

  const handleSearch = (keyword: string, location: string, numResults: number, sources: string[]) => {
    setIsScraping(true);
    setProgress({ type: 'progress', status: 'Starting scrape...', businesses_found: 0, websites_analyzed: 0, emails_found: 0 });
    axios.post('/api/scrape', { keyword, location, num_results: numResults, sources })
      .catch((error) => { console.error('Scraping failed:', error); setIsScraping(false); });
  };

  const handleExportExcel = async () => {
    try {
      const params = `filterEmail=${filterEmail}&filterWebsite=${filterWebsite}`;
      const response = await axios.get(`/api/export/excel?${params}`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([response.data]));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', 'leads.xlsx');
      document.body.appendChild(link);
      link.click();
      link.parentNode?.removeChild(link);
    } catch { alert('Failed to export to Excel'); }
  };

  const handleExportCSV = async () => {
    try {
      const params = `filterEmail=${filterEmail}&filterWebsite=${filterWebsite}`;
      const response = await axios.get(`/api/export/csv?${params}`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([response.data], { type: 'text/csv' }));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', 'leads.csv');
      document.body.appendChild(link);
      link.click();
      link.parentNode?.removeChild(link);
    } catch { alert('Failed to export to CSV'); }
  };

  const handleClear = async () => {
    if (window.confirm('Clear all businesses? This cannot be undone.')) {
      try {
        await axios.post('/api/clear');
        setBusinesses([]);
        setProgress(null);
      } catch { alert('Failed to clear data'); }
    }
  };

  return (
    <div className="app">
      <header className="app-header">
        <h1>TIA Lead Intelligence</h1>
        <p className="subtitle">B2B Company Discovery, Normalisation, Deduplication &amp; Enrichment Platform</p>
      </header>

      <main className="app-main">
        <div className="container">
          <div className="stage2-nav">
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'discovery' ? 'active' : ''}`}
              onClick={() => setActiveTab('discovery')}
            >
              Discovery &amp; Results
            </button>
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'sources' ? 'active' : ''}`}
              onClick={() => setActiveTab('sources')}
            >
              Source Importers
            </button>
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'crawl' ? 'active' : ''}`}
              onClick={() => setActiveTab('crawl')}
            >
              Website &amp; Contact Extraction
            </button>
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'integrations' ? 'active' : ''}`}
              onClick={() => setActiveTab('integrations')}
            >
              Apollo &amp; AI Controls
            </button>
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'dedup' ? 'active' : ''}`}
              onClick={() => setActiveTab('dedup')}
            >
              Duplicate Review
            </button>
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'taxonomy' ? 'active' : ''}`}
              onClick={() => setActiveTab('taxonomy')}
            >
              Countries &amp; Industries
            </button>
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'analytics' ? 'active' : ''}`}
              onClick={() => setActiveTab('analytics')}
            >
              Analytics &amp; QC
            </button>
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'jobs' ? 'active' : ''}`}
              onClick={() => setActiveTab('jobs')}
            >
              Jobs &amp; Exports
            </button>
            <button
              type="button"
              className={`stage2-tab ${activeTab === 'automation' ? 'active' : ''}`}
              onClick={() => setActiveTab('automation')}
            >
              Automation &amp; Overture
            </button>
          </div>

          {apiNotice && (
            <div className="stage2-error" style={{ marginBottom: '1rem' }}>
              <strong>Backend API Not Connected:</strong> {apiNotice}
            </div>
          )}

          {activeTab === 'sources' && <SourcesImportPanel onImportComplete={loadBusinesses} />}
          {activeTab === 'crawl' && <Stage3CrawlPanel onDataChanged={loadBusinesses} />}
          {activeTab === 'integrations' && <Stage4AiApolloPanel />}
          {activeTab === 'dedup' && <DuplicateReviewPanel onResolved={loadBusinesses} />}
          {activeTab === 'taxonomy' && <TaxonomyPanel />}
          {activeTab === 'analytics' && <Stage5DashboardPanel />}
          {activeTab === 'jobs' && <Stage5JobsExportsPanel />}
          {activeTab === 'automation' && <AutomationDashboardPanel />}

          {activeTab === 'discovery' && (
            <>
              <SearchPanel onSearch={handleSearch} disabled={isScrapin} />

          {(isScrapin || progress) && <ProgressPanel progress={progress} />}

          <div className="actions-bar">
            <div className="actions-left">
              <button onClick={handleExportExcel} disabled={businesses.length === 0} className="btn btn-primary">
                📥 Export Excel
              </button>
              <button onClick={handleExportCSV} disabled={businesses.length === 0} className="btn btn-primary">
                📄 Export CSV
              </button>
              <button onClick={handleClear} disabled={businesses.length === 0} className="btn btn-secondary">
                🗑️ Clear All
              </button>
            </div>
            <div className="actions-right">
              <input
                type="text"
                placeholder="Search businesses..."
                value={searchText}
                onChange={(e) => { setSearchText(e.target.value); if (e.target.value) loadBusinesses(); }}
                className="search-input"
              />
              <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="filter-select">
                <option value="lead_score">Sort: Lead Score</option>
                <option value="name">Sort: Name</option>
                <option value="rating">Sort: Rating</option>
              </select>
              <label className="filter-checkbox">
                <input type="checkbox" checked={filterEmail} onChange={(e) => setFilterEmail(e.target.checked)} />
                Has Email
              </label>
              <label className="filter-checkbox">
                <input type="checkbox" checked={filterWebsite} onChange={(e) => setFilterWebsite(e.target.checked)} />
                Has Website
              </label>
            </div>
          </div>

          <div className="results-container">
            <h2>Results ({businesses.length})</h2>
            {businesses.length > 0 ? (
              <ResultsTable businesses={businesses} />
            ) : (
              <div className="empty-state">
                <p>No businesses found. Start a scrape or adjust your filters.</p>
              </div>
            )}
          </div>
            </>
          )}
        </div>
      </main>

      <footer className="app-footer">
        <p>© 2026 TIA Lead Intelligence — Multi-Source B2B Discovery &amp; Enrichment</p>
      </footer>
    </div>
  );
}

export default App;
