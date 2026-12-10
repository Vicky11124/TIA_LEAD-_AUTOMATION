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

  const [crawlJobs, setCrawlJobs] = useState<any[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const [crawlPages, setCrawlPages] = useState<any[]>([]);

  const [contactCandidates, setContactCandidates] = useState<any[]>([]);
  const [contactFilter, setContactFilter] = useState('needs_review');

  const [batchLimit, setBatchLimit] = useState(10);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [qRes, wcRes, jobsRes, cpRes] = await Promise.all([
        axios.get(`/api/qualification/results?status=${encodeURIComponent(qualFilter)}&missingOnly=${missingOnly}&page=${qualPage}&pageSize=15`),
        axios.get(`/api/discovery/candidates?status=${encodeURIComponent(candFilter)}&page=1&pageSize=20`),
        axios.get('/api/crawl/jobs?page=1&pageSize=10'),
        axios.get(`/api/contacts/candidates?reviewStatus=${encodeURIComponent(contactFilter)}&page=1&pageSize=25`)
      ]);
      setSummary(qRes.data.summary || null);
      setQualRows(qRes.data.items || []);
      setQualTotalPages(qRes.data.totalPages || 1);
      setWebsiteCandidates(wcRes.data.items || []);
      setCrawlJobs(jobsRes.data.items || []);
      setContactCandidates(cpRes.data.items || []);
    } catch {
      setErrorMsg('Failed to load Stage 3 pipeline data.');
    }
  }, [qualFilter, missingOnly, qualPage, candFilter, contactFilter]);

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

  const handleResolveWebsite = async (id: number, action: 'approve' | 'reject') => {
    await axios.post(`/api/discovery/candidates/${id}/resolve`, { action });
    loadAll();
    onDataChanged?.();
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
          <h2>Website Candidates</h2>
          <select className="filter-select" value={candFilter} onChange={(e) => setCandFilter(e.target.value)}>
            <option value="needs_review">Needs Review</option>
            <option value="confirmed">Confirmed</option>
            <option value="rejected">Rejected</option>
            <option value="">All</option>
          </select>
        </div>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Domain / URL</th>
                <th>Source</th>
                <th>Confidence</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {websiteCandidates.length === 0 ? (
                <tr><td colSpan={6}>No website candidates in this filter.</td></tr>
              ) : websiteCandidates.map((wc) => (
                <tr key={wc.id}>
                  <td>{wc.company_name}</td>
                  <td><a href={wc.website_url} target="_blank" rel="noopener noreferrer">{wc.normalized_domain}</a></td>
                  <td>{wc.discovery_source}</td>
                  <td>{Math.round((wc.discovery_confidence || 0) * 100)}%</td>
                  <td><span className={`status-pill ${wc.verification_status === 'confirmed' ? 'ok' : 'warn'}`}>{wc.verification_status}</span></td>
                  <td>
                    {wc.verification_status !== 'confirmed' && (
                      <div className="stage2-actions">
                        <button type="button" className="btn btn-primary" onClick={() => handleResolveWebsite(wc.id, 'approve')}>Approve</button>
                        <button type="button" className="btn btn-secondary" onClick={() => handleResolveWebsite(wc.id, 'reject')}>Reject</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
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

