import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import './Stage2Panels.css';

interface Stage3CrawlPanelProps {
  onDataChanged?: () => void;
}

function Stage3CrawlPanel({ onDataChanged }: Stage3CrawlPanelProps) {
  const [summary, setSummary] = useState<any>(null);
  const [qualRows, setQualRows] = useState<any[]>([]);
  const [qualFilter, setQualFilter] = useState('');
  const [missingOnly, setMissingOnly] = useState(false);
  const [qualPage, setQualPage] = useState(1);
  const [qualTotalPages, setQualTotalPages] = useState(1);

  const [websiteCandidates, setWebsiteCandidates] = useState<any[]>([]);
  const [candFilter, setCandFilter] = useState('needs_review');
  const [candDecisionFilter, setCandDecisionFilter] = useState('');
  const [candPage, setCandPage] = useState(1);
  const [candTotalPages, setCandTotalPages] = useState(1);
  const [candTotal, setCandTotal] = useState(0);
  const [verifySummary, setVerifySummary] = useState<any>(null);
  const [verifyBatchSize, setVerifyBatchSize] = useState(10);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyFeedback, setVerifyFeedback] = useState<{ kind: 'success' | 'notice' | 'error'; text: string } | null>(null);
  const [expandedCandidateId, setExpandedCandidateId] = useState<number | null>(null);

  const [crawlJobs, setCrawlJobs] = useState<any[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const [crawlPages, setCrawlPages] = useState<any[]>([]);

  const [contactCandidates, setContactCandidates] = useState<any[]>([]);
  const [contactFilter, setContactFilter] = useState('needs_review');

  const [batchLimit, setBatchLimit] = useState(10);
  const [busy, setBusy] = useState(false);
  const [tavilyStatus, setTavilyStatus] = useState<any>(null);
  const [tavilyCompanies, setTavilyCompanies] = useState<any[]>([]);
  const [tavilyFilter, setTavilyFilter] = useState('pending');
  const [tavilyPage, setTavilyPage] = useState(1);
  const [tavilyTotalPages, setTavilyTotalPages] = useState(1);
  const [tavilyLogs, setTavilyLogs] = useState<any[]>([]);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [tavilyBatchSize, setTavilyBatchSize] = useState(10);
  const [tavilyBusyAction, setTavilyBusyAction] = useState<string | null>(null);
  const [tavilyFeedback, setTavilyFeedback] = useState<{ kind: 'success' | 'notice' | 'error'; text: string } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [qRes, wcRes, vsRes, jobsRes, cpRes, tvRes] = await Promise.all([
        axios.get(`/api/qualification/results?status=${encodeURIComponent(qualFilter)}&missingOnly=${missingOnly}&page=${qualPage}&pageSize=15`),
        axios.get(`/api/discovery/candidates?status=${encodeURIComponent(candFilter)}&recommendedDecision=${encodeURIComponent(candDecisionFilter)}&page=${candPage}&pageSize=25`),
        axios.get('/api/discovery/candidates/verification-summary'),
        axios.get('/api/crawl/jobs?page=1&pageSize=10'),
        axios.get(`/api/contacts/candidates?reviewStatus=${encodeURIComponent(contactFilter)}&page=1&pageSize=25`),
        axios.get(`/api/discovery/tavily/status?filter=${encodeURIComponent(tavilyFilter)}&page=${tavilyPage}&pageSize=10`)
      ]);
      setSummary(qRes.data.summary || null);
      setQualRows(qRes.data.items || []);
      setQualTotalPages(qRes.data.totalPages || 1);
      setWebsiteCandidates(wcRes.data.items || []);
      setCandTotalPages(wcRes.data.totalPages || 1);
      setCandTotal(wcRes.data.total || 0);
      setVerifySummary(vsRes.data || null);
      setCrawlJobs(jobsRes.data.items || []);
      setContactCandidates(cpRes.data.items || []);
      setTavilyStatus(tvRes.data.summary || null);
      setTavilyCompanies(tvRes.data.companies?.items || []);
      setTavilyTotalPages(tvRes.data.companies?.totalPages || 1);
      setTavilyLogs(tvRes.data.logs?.items || []);
    } catch {
      setErrorMsg('Failed to load Stage 3 pipeline data.');
    }
  }, [qualFilter, missingOnly, qualPage, candFilter, candDecisionFilter, candPage, contactFilter, tavilyFilter, tavilyPage]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const loadJobPages = async (jobId: number) => {
    setSelectedJobId(jobId);
    const res = await axios.get(`/api/crawl/jobs/${jobId}/pages?page=1&pageSize=30`);
    setCrawlPages(res.data.items || []);
  };

  const handleRunDiscovery = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await axios.post('/api/discovery/run', { limit: batchLimit });
      const items = res.data.items || [];
      setStatusMsg(`Website discovery processed ${items.length} companies.`);
      loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Website discovery failed');
    } finally {
      setBusy(false);
    }
  };

  const handleStartCrawl = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await axios.post('/api/crawl/start', { limit: batchLimit });
      setStatusMsg(`Crawl job #${res.data.id} finished with status "${res.data.status}".`);
      loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Controlled crawl failed');
    } finally {
      setBusy(false);
    }
  };

  const handleEvaluateQualification = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await axios.post('/api/qualification/evaluate', { limit: 50, checkMx: false });
      const items = res.data.items || [];
      const qualified = items.filter((i: any) => i.qualificationAccepted).length;
      setStatusMsg(`Evaluated ${items.length} companies (${qualified} qualified).`);
      loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Qualification evaluation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleTestTavily = async () => {
    setTavilyBusyAction('test');
    setTavilyFeedback(null);
    try {
      const res = await axios.post('/api/discovery/tavily/test', {});
      setTavilyFeedback({ kind: 'success', text: res.data.message || 'Tavily connection verified.' });
      await loadAll();
    } catch (err: any) {
      setTavilyFeedback({
        kind: 'error',
        text: err?.response?.data?.error || err?.message || 'Tavily connection test failed.'
      });
    } finally {
      setTavilyBusyAction(null);
    }
  };

  const handleTavilyRunBatch = async (companyIds?: number[]) => {
    setTavilyBusyAction(companyIds ? 'selected' : 'batch');
    setTavilyFeedback(null);
    try {
      const res = await axios.post('/api/discovery/tavily/run', {
        companyIds,
        limit: tavilyBatchSize,
        forceRetry: Boolean(companyIds && companyIds.length > 0)
      });
      const d = res.data;
      setTavilyFeedback({
        kind: d.failed > 0 && d.confirmed === 0 ? 'error' : d.confirmed > 0 ? 'success' : 'notice',
        text: `Tavily batch completed: ${d.processed} searched (${d.confirmed} confirmed, ${d.needsReview} review, ${d.noneFound} none found, ${d.failed} failed, ${d.creditsConsumed} credits used).`
      });
      if (companyIds) setSelectedIds([]);
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setTavilyFeedback({
        kind: 'error',
        text: err?.response?.data?.error || err?.message || 'Tavily website discovery failed.'
      });
    } finally {
      setTavilyBusyAction(null);
    }
  };

  const handleTavilyRetryFailed = async () => {
    setTavilyBusyAction('retry');
    setTavilyFeedback(null);
    try {
      const res = await axios.post('/api/discovery/tavily/retry-failed', { limit: tavilyBatchSize });
      const d = res.data;
      setTavilyFeedback({
        kind: d.failed > 0 && d.confirmed === 0 ? 'error' : d.confirmed > 0 ? 'success' : 'notice',
        text: `Retried failed searches: ${d.processed} processed (${d.confirmed} confirmed, ${d.needsReview} review, ${d.failed} failed, ${d.creditsConsumed} credits used).`
      });
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setTavilyFeedback({
        kind: 'error',
        text: err?.response?.data?.error || err?.message || 'Retry failed searches errored.'
      });
    } finally {
      setTavilyBusyAction(null);
    }
  };

  const toggleSelectedCompany = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleResolveWebsite = async (id: number, action: 'approve' | 'reject') => {
    setVerifyFeedback(null);
    try {
      await axios.post(`/api/discovery/candidates/${id}/resolve`, { action });
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setVerifyFeedback({
        kind: 'error',
        text: err?.response?.data?.error || `Failed to ${action} website candidate.`
      });
    }
  };

  const handleToggleAutoVerify = async (enabled: boolean) => {
    setVerifyFeedback(null);
    try {
      const res = await axios.patch('/api/discovery/verification/settings', { autoVerifyEnabled: enabled });
      setVerifySummary(res.data.summary || null);
      setVerifyFeedback({
        kind: 'notice',
        text: enabled
          ? 'Automatic Verification enabled: eligible 85-100 candidates with strong identity evidence may be auto-applied when Auto-Apply runs.'
          : 'Automatic Verification disabled (recommendation-only mode active).'
      });
    } catch (err: any) {
      setVerifyFeedback({
        kind: 'error',
        text: err?.response?.data?.error || 'Failed to update Automatic Verification setting.'
      });
    }
  };

  const handleVerifyCandidates = async (candidateIds?: number[]) => {
    setVerifyBusy(true);
    setVerifyFeedback(null);
    try {
      const autoEnabled = Boolean(verifySummary?.autoVerifyEnabled);
      const res = await axios.post('/api/discovery/candidates/verify', {
        candidateIds,
        limit: verifyBatchSize,
        applyAutoDecisions: autoEnabled
      });
      const d = res.data;
      if (d.summary) setVerifySummary(d.summary);
      setVerifyFeedback({
        kind: d.verificationFailed > 0 && d.processed === d.verificationFailed ? 'error' : 'success',
        text: `Verified ${d.processed} candidates (${d.autoApproveRecommended} recommended auto-approve, ${d.manualReview} manual review, ${d.rejectRecommended} recommended reject, ${d.verificationFailed} failed${d.autoApprovedApplied ? `, ${d.autoApprovedApplied} auto-approved` : ''}${d.stoppedEarly ? ', stopped early' : ''}).`
      });
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setVerifyFeedback({
        kind: 'error',
        text: err?.response?.data?.error || 'Candidate verification failed.'
      });
    } finally {
      setVerifyBusy(false);
    }
  };

  const handleStopVerification = async () => {
    try {
      await axios.post('/api/discovery/candidates/verify/stop');
      setVerifyFeedback({ kind: 'notice', text: 'Stop requested; finishing active request safely...' });
    } catch {
      // Ignore stop error if idle
    }
  };

  const handleBulkApproveQualified = async () => {
    setVerifyBusy(true);
    setVerifyFeedback(null);
    try {
      const res = await axios.post('/api/discovery/candidates/bulk-approve', {});
      const d = res.data;
      if (d.summary) setVerifySummary(d.summary);
      setVerifyFeedback({
        kind: d.approved > 0 ? 'success' : 'notice',
        text: `Bulk approve completed: ${d.approved} approved, ${d.skippedExistingWebsite} skipped (existing confirmed website), ${d.skippedNotQualified} skipped (not qualified).`
      });
      await loadAll();
      onDataChanged?.();
    } catch (err: any) {
      setVerifyFeedback({
        kind: 'error',
        text: err?.response?.data?.error || 'Bulk approval failed.'
      });
    } finally {
      setVerifyBusy(false);
    }
  };

  const handleResolveContact = async (id: number, action: 'accept' | 'reject') => {
    await axios.post(`/api/contacts/candidates/${id}/resolve`, { action });
    loadAll();
    onDataChanged?.();
  };

  const handleJobControl = async (jobId: number, action: 'pause' | 'resume' | 'cancel') => {
    try {
      await axios.post(`/api/crawl/jobs/${jobId}/${action}`);
      loadAll();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || `Failed to ${action} job`);
    }
  };

  return (
    <div>
      {errorMsg && <div className="stage2-error">{errorMsg}</div>}
      {statusMsg && <div className="stage2-success">{statusMsg}</div>}

      <div className="stage2-panel">
        <h2>Website Discovery &amp; Contact Extraction (Modules C &amp; E)</h2>
        {summary && (
          <div className="source-cards-grid">
            <div className="source-card">
              <div className="source-meta-line">Awaiting Discovery</div>
              <strong>{summary.awaiting_discovery ?? 0}</strong> / {summary.total_unique ?? 0} unique
            </div>
            <div className="source-card">
              <div className="source-meta-line">Websites Present</div>
              <strong>{summary.websites_present ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Emails Present</div>
              <strong>{summary.emails_present ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Phones Present</div>
              <strong>{summary.phones_present ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Strictly Qualified</div>
              <strong>{summary.qualified_count ?? 0}</strong>
            </div>
          </div>
        )}

        <div className="stage2-form-grid">
          <div className="stage2-field">
            <label>Controlled Batch Size (max 100)</label>
            <input
              type="number"
              min={1}
              max={100}
              value={batchLimit}
              onChange={(e) => setBatchLimit(Math.min(100, Math.max(1, Number(e.target.value) || 10)))}
            />
          </div>
          <div className="stage2-field" style={{ display: 'flex', alignItems: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary" onClick={handleRunDiscovery} disabled={busy}>
              Run Website Discovery
            </button>
            <button type="button" className="btn btn-primary" onClick={handleStartCrawl} disabled={busy}>
              Start Controlled Crawl
            </button>
            <button type="button" className="btn btn-secondary" onClick={handleEvaluateQualification} disabled={busy}>
              Evaluate Qualification
            </button>
          </div>
        </div>
      </div>

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <div>
            <h2>Website Discovery (Tavily Search API)</h2>
            <p className="panel-subtitle">
              Basic search (max 5 results/company), excludes directories &amp; registries, skips already confirmed websites, and spends credits only on manual trigger.
            </p>
          </div>
          {tavilyStatus && (
            <span className={`status-pill ${tavilyStatus.apiKeyConfigured ? 'ok' : 'warn'}`}>
              {tavilyStatus.apiKeyConfigured ? 'TAVILY_API_KEY Configured' : 'TAVILY_API_KEY Not Set'}
            </span>
          )}
        </div>

        {tavilyStatus && (
          <div className="source-cards-grid" style={{ marginTop: '0.75rem' }}>
            <div className="source-card">
              <div className="source-meta-line">Pending Companies</div>
              <strong>{tavilyStatus.pendingCompanies ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Search Completed</div>
              <strong>{tavilyStatus.searchCompleted ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Websites Found</div>
              <strong>{tavilyStatus.websitesFound ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Manual Review Required</div>
              <strong>{tavilyStatus.manualReviewRequired ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Search Failures</div>
              <strong>{tavilyStatus.searchFailures ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Tavily Credits Consumed</div>
              <strong>{tavilyStatus.tavilyCreditsConsumed ?? 0}</strong>
            </div>
          </div>
        )}

        {tavilyFeedback && (
          <div
            className={
              tavilyFeedback.kind === 'error'
                ? 'stage2-error'
                : tavilyFeedback.kind === 'success'
                  ? 'stage2-success'
                  : 'stage2-notice'
            }
          >
            {tavilyFeedback.text}
          </div>
        )}

        <div className="stage2-form-grid" style={{ marginTop: '0.75rem' }}>
          <div className="stage2-field">
            <label>Tavily Batch Size (1–50)</label>
            <input
              type="number"
              min={1}
              max={50}
              value={tavilyBatchSize}
              onChange={(e) => setTavilyBatchSize(Math.min(50, Math.max(1, Number(e.target.value) || 10)))}
            />
          </div>
          <div className="stage2-field">
            <label>Filter Companies</label>
            <select
              className="filter-select"
              value={tavilyFilter}
              onChange={(e) => {
                setTavilyFilter(e.target.value);
                setTavilyPage(1);
              }}
            >
              <option value="pending">Pending Discovery</option>
              <option value="companies_house_pending">Companies House Missing Website</option>
              <option value="confirmed">Website Confirmed</option>
              <option value="needs_review">Needs Manual Review</option>
              <option value="failed">Search Failures</option>
              <option value="none_found">None Found</option>
              <option value="">All Unique Companies</option>
            </select>
          </div>
          <div className="stage2-field" style={{ display: 'flex', alignItems: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleTestTavily}
              disabled={Boolean(tavilyBusyAction)}
            >
              {tavilyBusyAction === 'test' ? 'Testing...' : 'Test Tavily Connection'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => handleTavilyRunBatch()}
              disabled={Boolean(tavilyBusyAction)}
            >
              {tavilyBusyAction === 'batch' ? 'Searching Batch...' : 'Process Next Batch'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => handleTavilyRunBatch(selectedIds)}
              disabled={Boolean(tavilyBusyAction) || selectedIds.length === 0}
            >
              {tavilyBusyAction === 'selected' ? 'Searching Selected...' : `Search Selected (${selectedIds.length})`}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleTavilyRetryFailed}
              disabled={Boolean(tavilyBusyAction)}
            >
              {tavilyBusyAction === 'retry' ? 'Retrying Failed...' : 'Retry Failed Searches'}
            </button>
          </div>
        </div>

        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Select</th>
                <th>Company</th>
                <th>Source / Reg #</th>
                <th>Location</th>
                <th>Discovered Website</th>
                <th>Source Result / Query</th>
                <th>Confidence</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {tavilyCompanies.length === 0 ? (
                <tr><td colSpan={8}>No companies match the selected discovery filter.</td></tr>
              ) : tavilyCompanies.map((c) => (
                <tr key={c.id}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(c.id)}
                      onChange={() => toggleSelectedCompany(c.id)}
                    />
                  </td>
                  <td><strong>{c.name}</strong></td>
                  <td style={{ fontSize: '0.8rem' }}>
                    {c.source || '—'}
                    {c.registration_number && <div>#{c.registration_number}</div>}
                  </td>
                  <td>{[c.city, c.country_code].filter(Boolean).join(', ') || '—'}</td>
                  <td>
                    {c.website ? (
                      <a href={c.website} target="_blank" rel="noopener noreferrer">{c.domain || c.website}</a>
                    ) : '—'}
                  </td>
                  <td style={{ fontSize: '0.78rem', maxWidth: '240px', wordBreak: 'break-word' }}>
                    {c.website_discovery_source_url ? (
                      <a href={c.website_discovery_source_url} target="_blank" rel="noopener noreferrer">
                        {c.website_discovery_source_url}
                      </a>
                    ) : null}
                    {c.website_discovery_query && (
                      <div style={{ color: '#64748b' }}>Q: {c.website_discovery_query}</div>
                    )}
                    {c.website_discovery_error && (
                      <div style={{ color: '#b91c1c' }}>Err: {c.website_discovery_error}</div>
                    )}
                  </td>
                  <td>
                    {c.website_discovery_confidence != null
                      ? `${Math.round(Number(c.website_discovery_confidence) * 100)}%`
                      : '—'}
                  </td>
                  <td>
                    <span className={`status-pill ${c.website_discovery_status === 'confirmed' ? 'ok' : c.website_discovery_status === 'failed' ? 'warn' : 'muted'}`}>
                      {c.website_discovery_status || 'pending'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="stage2-pagination">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={tavilyPage <= 1}
            onClick={() => setTavilyPage((p) => Math.max(1, p - 1))}
          >
            Previous
          </button>
          <span>Page {tavilyPage} of {tavilyTotalPages}</span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={tavilyPage >= tavilyTotalPages}
            onClick={() => setTavilyPage((p) => Math.min(tavilyTotalPages, p + 1))}
          >
            Next
          </button>
        </div>

        {tavilyLogs.length > 0 && (
          <div style={{ marginTop: '1rem' }}>
            <h3>Recent Tavily Search Logs</h3>
            <div className="stage2-table-wrap">
              <table className="stage2-table">
                <thead>
                  <tr>
                    <th>Company</th>
                    <th>Query</th>
                    <th>Status</th>
                    <th>Selected Domain</th>
                    <th>Credits</th>
                    <th>Error / Timestamp</th>
                  </tr>
                </thead>
                <tbody>
                  {tavilyLogs.slice(0, 8).map((l) => (
                    <tr key={l.id}>
                      <td>{l.company_name || `#${l.company_id}`}</td>
                      <td style={{ fontSize: '0.78rem' }}>{l.search_query}</td>
                      <td>{l.status}</td>
                      <td>{l.selected_domain || '—'}</td>
                      <td>{l.credits_consumed}</td>
                      <td style={{ fontSize: '0.78rem' }}>
                        {l.error_message ? <span style={{ color: '#b91c1c' }}>{l.error_message}</span> : l.searched_at}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <div>
            <h2>Website Candidates (Manual Review &amp; Automated Verification)</h2>
            <p className="panel-subtitle">
              Evaluates candidate domains with controlled crawling against Companies House legal name, registration number, address, and contacts. Missing fields stay neutral.
            </p>
          </div>
          <label className="filter-checkbox" style={{ fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={Boolean(verifySummary?.autoVerifyEnabled)}
              onChange={(e) => handleToggleAutoVerify(e.target.checked)}
            />
            Automatic Verification ({verifySummary?.autoVerifyEnabled ? 'Enabled' : 'Disabled — Recommendation Only'})
          </label>
        </div>

        {verifySummary && (
          <div className="source-cards-grid" style={{ marginTop: '0.75rem' }}>
            <div className="source-card">
              <div className="source-meta-line">Auto-Approved</div>
              <strong>{verifySummary.autoApprovedCount ?? 0}</strong>
              <div className="source-meta-line">Ready to Approve: {verifySummary.autoApproveRecommendedCount ?? 0}</div>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Recommended Rejections</div>
              <strong>{verifySummary.recommendedRejectionsCount ?? 0}</strong>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Manual Review</div>
              <strong>{verifySummary.manualReviewCount ?? 0}</strong>
              <div className="source-meta-line">Unverified Pending: {verifySummary.unverifiedPending ?? 0}</div>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Verification Failures</div>
              <strong>{verifySummary.verificationFailedCount ?? 0}</strong>
            </div>
          </div>
        )}

        {verifyFeedback && (
          <div
            className={
              verifyFeedback.kind === 'error'
                ? 'stage2-error'
                : verifyFeedback.kind === 'success'
                  ? 'stage2-success'
                  : 'stage2-notice'
            }
            style={{ marginTop: '0.75rem' }}
          >
            {verifyFeedback.text}
          </div>
        )}

        <div className="stage2-form-grid" style={{ marginTop: '0.75rem' }}>
          <div className="stage2-field">
            <label>Verification Batch Size (1–50)</label>
            <input
              type="number"
              min={1}
              max={50}
              value={verifyBatchSize}
              onChange={(e) => setVerifyBatchSize(Math.min(50, Math.max(1, Number(e.target.value) || 10)))}
            />
          </div>
          <div className="stage2-field">
            <label>Review Status</label>
            <select
              className="filter-select"
              value={candFilter}
              onChange={(e) => {
                setCandFilter(e.target.value);
                setCandPage(1);
              }}
            >
              <option value="needs_review">Needs Review</option>
              <option value="confirmed">Confirmed</option>
              <option value="rejected">Rejected</option>
              <option value="">All</option>
            </select>
          </div>
          <div className="stage2-field">
            <label>Verification Recommendation</label>
            <select
              className="filter-select"
              value={candDecisionFilter}
              onChange={(e) => {
                setCandDecisionFilter(e.target.value);
                setCandPage(1);
              }}
            >
              <option value="">All Recommendations</option>
              <option value="unverified">Unverified Pending Only</option>
              <option value="auto_approve_recommended">Auto-Approve Recommended (85–100)</option>
              <option value="manual_review">Manual Review (60–84)</option>
              <option value="reject_recommended">Recommended Reject (&lt;60)</option>
              <option value="verification_failed">Verification Failed</option>
            </select>
          </div>
          <div className="stage2-field" style={{ display: 'flex', alignItems: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => handleVerifyCandidates()}
              disabled={verifyBusy}
            >
              {verifyBusy ? 'Verifying...' : 'Verify Candidates'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleStopVerification}
              disabled={!verifyBusy}
            >
              Stop Verification
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleBulkApproveQualified}
              disabled={verifyBusy || !(verifySummary?.autoApproveRecommendedCount > 0)}
              title="Approves only candidates passing all automatic approval checks (score 85–100 + strong identity evidence + zero contradictions)"
            >
              Bulk Approve Qualified ({verifySummary?.autoApproveRecommendedCount ?? 0})
            </button>
          </div>
        </div>

        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Domain / URL</th>
                <th>Source / Tavily</th>
                <th>Match Score</th>
                <th>Recommendation &amp; Explanation</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {websiteCandidates.length === 0 ? (
                <tr><td colSpan={7}>No website candidates in this filter.</td></tr>
              ) : websiteCandidates.map((wc) => {
                let explanation: any = null;
                try {
                  explanation = wc.verification_explanation_json ? JSON.parse(wc.verification_explanation_json) : null;
                } catch {
                  explanation = null;
                }
                const rec = wc.recommended_decision as string | null;
                const isExpanded = expandedCandidateId === wc.id;
                return (
                  <React.Fragment key={wc.id}>
                    <tr>
                      <td>
                        <strong>{wc.company_name}</strong>
                        {wc.registration_number && (
                          <div style={{ fontSize: '0.72rem', color: '#64748b' }}>Reg #{wc.registration_number}</div>
                        )}
                      </td>
                      <td>
                        <a href={wc.website_url} target="_blank" rel="noopener noreferrer">{wc.normalized_domain}</a>
                        {wc.source_result_url && (
                          <div style={{ fontSize: '0.72rem', color: '#64748b', maxWidth: '220px', wordBreak: 'break-word' }}>
                            Source: <a href={wc.source_result_url} target="_blank" rel="noopener noreferrer">{wc.source_result_url}</a>
                          </div>
                        )}
                      </td>
                      <td style={{ fontSize: '0.8rem' }}>
                        {wc.discovery_source}
                        <div>Tavily: {Math.round((wc.discovery_confidence || 0) * 100)}%</div>
                      </td>
                      <td>
                        {wc.verification_score !== null && wc.verification_score !== undefined ? (
                          <strong>{wc.verification_score}/100</strong>
                        ) : '—'}
                      </td>
                      <td style={{ fontSize: '0.78rem', maxWidth: '280px' }}>
                        {rec ? (
                          <div>
                            <span
                              className={`status-pill ${
                                rec === 'auto_approve_recommended'
                                  ? 'ok'
                                  : rec === 'manual_review'
                                    ? 'muted'
                                    : 'warn'
                              }`}
                            >
                              {rec}
                            </span>
                            {wc.verification_error && (
                              <div style={{ color: '#b91c1c', marginTop: '0.2rem' }}>{wc.verification_error}</div>
                            )}
                            {explanation?.reasons?.length > 0 && (
                              <div style={{ color: '#475569', marginTop: '0.2rem' }}>
                                {explanation.reasons.slice(0, 3).join(', ')}
                              </div>
                            )}
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ marginTop: '0.25rem', padding: '0.15rem 0.45rem', fontSize: '0.72rem' }}
                              onClick={() => setExpandedCandidateId(isExpanded ? null : wc.id)}
                            >
                              {isExpanded ? 'Hide Details' : 'Details'}
                            </button>
                          </div>
                        ) : (
                          <span style={{ color: '#64748b' }}>Not verified yet</span>
                        )}
                      </td>
                      <td>
                        <span className={`status-pill ${wc.verification_status === 'confirmed' ? 'ok' : wc.verification_status === 'rejected' ? 'muted' : 'warn'}`}>
                          {wc.verification_status}{wc.auto_approved ? ' (auto)' : ''}
                        </span>
                      </td>
                      <td>
                        {wc.verification_status !== 'confirmed' && (
                          <div className="stage2-actions">
                            <button type="button" className="btn btn-primary" onClick={() => handleResolveWebsite(wc.id, 'approve')}>Approve</button>
                            <button type="button" className="btn btn-secondary" onClick={() => handleResolveWebsite(wc.id, 'reject')}>Reject</button>
                          </div>
                        )}
                      </td>
                    </tr>
                    {isExpanded && explanation && (
                      <tr>
                        <td colSpan={7} style={{ background: '#f8fafc', fontSize: '0.78rem', padding: '0.75rem' }}>
                          <div>
                            <strong>Domain Classification:</strong>{' '}
                            <code>{explanation.domainClassification || 'unverified_domain'}</code>{' '}
                            {explanation.domainClassificationReason ? `— ${explanation.domainClassificationReason}` : ''}
                          </div>
                          <div style={{ marginTop: '0.2rem' }}>
                            <strong>Independent Domain Ownership:</strong> {explanation.independentDomainOwnership ? 'Yes' : 'No'} |{' '}
                            <strong>Strong Identity Evidence:</strong> {explanation.hasStrongIdentityEvidence ? 'Yes' : 'No'} |{' '}
                            {explanation.subScores && (
                              <>
                                <strong>Sub-Scores:</strong> Ownership {explanation.subScores.domainOwnership}/35, Identity{' '}
                                {explanation.subScores.identityMatch}/45, Usability &amp; Contacts{' '}
                                {explanation.subScores.usabilityAndContacts}/20 |{' '}
                              </>
                            )}
                            <strong>Verified At:</strong> {wc.verified_at || '—'}
                          </div>
                          {explanation.contradictions?.length > 0 && (
                            <div style={{ color: '#b91c1c', marginTop: '0.25rem' }}>
                              <strong>Contradictions:</strong> {explanation.contradictions.join('; ')}
                            </div>
                          )}
                          {explanation.breakdown?.length > 0 && (
                            <ul style={{ margin: '0.35rem 0 0 1.2rem' }}>
                              {explanation.breakdown.map((b: any, idx: number) => (
                                <li key={idx}>
                                  <code>{b.criterion}</code> ({b.points}/{b.maxPoints}, {b.status}): {b.detail}
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="stage2-pagination">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={candPage <= 1}
            onClick={() => setCandPage((p) => Math.max(1, p - 1))}
          >
            Previous
          </button>
          <span>Page {candPage} of {candTotalPages} ({candTotal} candidates)</span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={candPage >= candTotalPages}
            onClick={() => setCandPage((p) => Math.min(candTotalPages, p + 1))}
          >
            Next
          </button>
        </div>
      </div>

      <div className="stage2-panel">
        <h2>Controlled Crawl Jobs</h2>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Job ID</th>
                <th>Status</th>
                <th>Companies</th>
                <th>Pages Fetched</th>
                <th>Pages Failed</th>
                <th>Controls</th>
              </tr>
            </thead>
            <tbody>
              {crawlJobs.length === 0 ? (
                <tr><td colSpan={6}>No crawl jobs recorded yet.</td></tr>
              ) : crawlJobs.map((job) => (
                <tr key={job.id}>
                  <td>#{job.id}</td>
                  <td><span className={`status-pill ${job.status === 'completed' ? 'ok' : 'warn'}`}>{job.status}</span></td>
                  <td>{job.processed_items} / {job.total_items}</td>
                  <td>{job.total_pages_fetched ?? 0}</td>
                  <td>{job.total_pages_failed ?? 0}</td>
                  <td>
                    <div className="stage2-actions">
                      <button type="button" className="btn btn-secondary" onClick={() => loadJobPages(job.id)}>Pages</button>
                      {(job.status === 'running' || job.status === 'pending') && (
                        <button type="button" className="btn btn-secondary" onClick={() => handleJobControl(job.id, 'pause')}>Pause</button>
                      )}
                      {job.status === 'paused' && (
                        <button type="button" className="btn btn-primary" onClick={() => handleJobControl(job.id, 'resume')}>Resume</button>
                      )}
                      {['running', 'pending', 'paused'].includes(job.status) && (
                        <button type="button" className="btn btn-secondary" onClick={() => handleJobControl(job.id, 'cancel')}>Cancel</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {selectedJobId && (
          <div className="stage2-table-wrap">
            <h3>Crawled Pages for Job #{selectedJobId}</h3>
            <table className="stage2-table">
              <thead>
                <tr>
                  <th>Company</th>
                  <th>URL</th>
                  <th>Depth</th>
                  <th>Status</th>
                  <th>HTTP</th>
                  <th>Emails / Phones</th>
                  <th>Note</th>
                </tr>
              </thead>
              <tbody>
                {crawlPages.map((p) => (
                  <tr key={p.id}>
                    <td>{p.company_name}</td>
                    <td>{p.normalized_url}</td>
                    <td>{p.depth}</td>
                    <td>{p.status}</td>
                    <td>{p.http_status || '—'}</td>
                    <td>{p.emails_extracted} / {p.phones_extracted}</td>
                    <td>{p.error_message || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <h2>Extracted Contact Candidates</h2>
          <select className="filter-select" value={contactFilter} onChange={(e) => setContactFilter(e.target.value)}>
            <option value="needs_review">Needs Review</option>
            <option value="accepted">Accepted</option>
            <option value="rejected">Rejected</option>
            <option value="">All</option>
          </select>
        </div>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Type</th>
                <th>Value</th>
                <th>Class / Domain Match</th>
                <th>Validation</th>
                <th>Source URL</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {contactCandidates.length === 0 ? (
                <tr><td colSpan={7}>No extracted contacts in this filter.</td></tr>
              ) : contactCandidates.map((cp) => (
                <tr key={cp.id}>
                  <td>{cp.company_name}</td>
                  <td>{cp.point_type}</td>
                  <td><strong>{cp.normalized_value || cp.value}</strong></td>
                  <td>
                    {cp.email_class || '—'}
                    {cp.domain_consistent !== null && ` (domain match: ${cp.domain_consistent ? 'yes' : 'no'})`}
                  </td>
                  <td>{cp.validation_status}</td>
                  <td style={{ fontSize: '0.78rem' }}>{cp.source_url || '—'}</td>
                  <td>
                    <div className="stage2-actions">
                      <button type="button" className="btn btn-primary" onClick={() => handleResolveContact(cp.id, 'accept')}>Accept</button>
                      <button type="button" className="btn btn-secondary" onClick={() => handleResolveContact(cp.id, 'reject')}>Reject</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="stage2-pagination">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={candPage <= 1}
            onClick={() => setCandPage((p) => Math.max(1, p - 1))}
          >
            Previous
          </button>
          <span>Page {candPage} of {candTotalPages} ({candTotal} candidates)</span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={candPage >= candTotalPages}
            onClick={() => setCandPage((p) => Math.min(candTotalPages, p + 1))}
          >
            Next
          </button>
        </div>
      </div>

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <h2>Qualification Status</h2>
          <div className="stage2-actions">
            <label className="filter-checkbox">
              <input type="checkbox" checked={missingOnly} onChange={(e) => { setMissingOnly(e.target.checked); setQualPage(1); }} />
              Missing Contact Fields Only
            </label>
            <select className="filter-select" value={qualFilter} onChange={(e) => { setQualFilter(e.target.value); setQualPage(1); }}>
              <option value="">All Statuses</option>
              <option value="qualified">Qualified</option>
              <option value="validated">Validated</option>
              <option value="needs_manual_review">Needs Manual Review</option>
              <option value="both_contacts_found">Both Contacts Found</option>
              <option value="email_found">Email Found</option>
              <option value="phone_found">Phone Found</option>
              <option value="website_found">Website Found</option>
              <option value="discovered">Discovered</option>
              <option value="rejected">Rejected</option>
            </select>
          </div>
        </div>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Domain</th>
                <th>Email (Status)</th>
                <th>Phone (Status)</th>
                <th>Qualification</th>
                <th>Exclusion Reason</th>
              </tr>
            </thead>
            <tbody>
              {qualRows.map((row) => (
                <tr key={row.id}>
                  <td><strong>{row.name}</strong></td>
                  <td>{row.domain || '—'}</td>
                  <td>
                    <div>{row.general_email || row.email || 'missing'}</div>
                    <div style={{ fontSize: '0.75rem', color: '#64748b' }}>{row.email_verification_status}</div>
                  </td>
                  <td>
                    <div>{row.main_phone || row.phone || 'missing'}</div>
                    <div style={{ fontSize: '0.75rem', color: '#64748b' }}>{row.phone_validation_status}</div>
                  </td>
                  <td>
                    <span className={`status-pill ${row.qualification_accepted ? 'ok' : 'warn'}`}>
                      {row.qualification_status}
                    </span>
                  </td>
                  <td style={{ fontSize: '0.78rem', color: '#64748b' }}>{row.exclusion_reason || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="stage2-pagination">
          <span>Page {qualPage} of {qualTotalPages}</span>
          <div className="stage2-actions">
            <button type="button" className="btn btn-secondary" disabled={qualPage <= 1} onClick={() => setQualPage((p) => p - 1)}>Previous</button>
            <button type="button" className="btn btn-secondary" disabled={qualPage >= qualTotalPages} onClick={() => setQualPage((p) => p + 1)}>Next</button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default Stage3CrawlPanel;

