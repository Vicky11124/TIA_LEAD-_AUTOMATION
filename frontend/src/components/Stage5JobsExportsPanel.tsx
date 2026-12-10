import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import './Stage2Panels.css';

function Stage5JobsExportsPanel() {
  const [jobs, setJobs] = useState<any[]>([]);
  const [jobPage, setJobPage] = useState(1);
  const [jobTotalPages, setJobTotalPages] = useState(1);
  const [selectedJobDetails, setSelectedJobDetails] = useState<any>(null);

  const [jobType, setJobType] = useState('qualification_evaluation');
  const [batchSize, setBatchSize] = useState(25);
  const [concurrency, setConcurrency] = useState(2);
  const [limit, setLimit] = useState(200);

  const [exportHistory, setExportHistory] = useState<any[]>([]);
  const [countryFilter, setCountryFilter] = useState('');
  const [industryFilter, setIndustryFilter] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadJobsAndExports = useCallback(async () => {
    try {
      const [jRes, eRes] = await Promise.all([
        axios.get(`/api/jobs?page=${jobPage}&pageSize=15`),
        axios.get('/api/exports/history?page=1&pageSize=15')
      ]);
      setJobs(jRes.data.items || []);
      setJobTotalPages(jRes.data.totalPages || 1);
      setExportHistory(eRes.data.items || []);
    } catch {
      setErrorMsg('Failed to load job queue or export history.');
    }
  }, [jobPage]);

  useEffect(() => {
    loadJobsAndExports();
  }, [loadJobsAndExports]);

  const handleCreateAndStartJob = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const createRes = await axios.post('/api/jobs', {
        jobType,
        batchSize,
        concurrency,
        limit
      });
      const jobId = createRes.data.id;
      await axios.post(`/api/jobs/${jobId}/start`);
      setStatusMsg(`Background job #${jobId} (${jobType}) started.`);
      loadJobsAndExports();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Failed to start job');
    }
  };

  const handleJobAction = async (id: number, action: 'start' | 'pause' | 'resume' | 'cancel' | 'retry-failed') => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await axios.post(`/api/jobs/${id}/${action}`);
      setStatusMsg(`Job #${id}: ${action} requested.`);
      loadJobsAndExports();
      if (selectedJobDetails?.job?.id === id) {
        const dRes = await axios.get(`/api/jobs/${id}`);
        setSelectedJobDetails(dRes.data);
      }
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || `Job ${action} failed`);
    }
  };

  const inspectJob = async (id: number) => {
    const res = await axios.get(`/api/jobs/${id}`);
    setSelectedJobDetails(res.data);
  };

  const triggerStreamingDownload = async (type: string, format: 'csv' | 'json') => {
    const qs = new URLSearchParams({ type, format });
    if (countryFilter.trim()) qs.set('countryFilter', countryFilter.trim());
    if (industryFilter.trim()) qs.set('industryFilter', industryFilter.trim());
    const base = (axios.defaults.baseURL || '').replace(/\/+$/, '');
    const url = `${base}/api/exports/stream?${qs.toString()}`;
    window.open(url, '_blank');
    setTimeout(loadJobsAndExports, 1000);
  };

  return (
    <div>
      {errorMsg && <div className="stage2-error">{errorMsg}</div>}
      {statusMsg && <div className="stage2-success">{statusMsg}</div>}

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <h2>Persistent Job Queue</h2>
          <button type="button" className="btn btn-secondary" onClick={loadJobsAndExports}>Refresh</button>
        </div>

        <div className="stage2-form-grid">
          <div className="stage2-field">
            <label>Job Type</label>
            <select value={jobType} onChange={(e) => setJobType(e.target.value)}>
              <option value="qualification_evaluation">Qualification Evaluation</option>
              <option value="qc_audit">Quality Control Audit</option>
            </select>
          </div>
          <div className="stage2-field">
            <label>Record Limit</label>
            <input type="number" min={1} max={5000} value={limit} onChange={(e) => setLimit(Number(e.target.value) || 200)} />
          </div>
          <div className="stage2-field">
            <label>Batch Size</label>
            <input type="number" min={1} max={200} value={batchSize} onChange={(e) => setBatchSize(Number(e.target.value) || 25)} />
          </div>
          <div className="stage2-field">
            <label>Worker Concurrency</label>
            <input type="number" min={1} max={8} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value) || 2)} />
          </div>
        </div>

        <div className="stage2-actions">
          <button type="button" className="btn btn-primary" onClick={handleCreateAndStartJob}>
            Create &amp; Start Background Job
          </button>
        </div>

        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Type</th>
                <th>Status</th>
                <th>Progress</th>
                <th>Qualified / Dead-Letter</th>
                <th>Avg Item Time</th>
                <th>Controls</th>
              </tr>
            </thead>
            <tbody>
              {jobs.length === 0 ? (
                <tr><td colSpan={7}>No background jobs created yet.</td></tr>
              ) : jobs.map((j) => (
                <tr key={j.id}>
                  <td>#{j.id}</td>
                  <td>{j.job_type}</td>
                  <td><span className={`status-pill ${j.status === 'completed' ? 'ok' : j.status === 'failed' ? 'warn' : 'muted'}`}>{j.status}</span></td>
                  <td>{j.processed_items} / {j.total_items} ({j.completed_batches ?? 0}/{j.total_batches ?? 0} batches)</td>
                  <td>{j.qualified_items} qualified / {j.dead_letter_count ?? 0} dead-letter</td>
                  <td>{j.avg_item_ms ? `${j.avg_item_ms} ms` : '—'}</td>
                  <td>
                    <div className="stage2-actions">
                      <button type="button" className="btn btn-secondary" onClick={() => inspectJob(j.id)}>Inspect</button>
                      {j.status === 'pending' && <button type="button" className="btn btn-primary" onClick={() => handleJobAction(j.id, 'start')}>Start</button>}
                      {j.status === 'running' && <button type="button" className="btn btn-secondary" onClick={() => handleJobAction(j.id, 'pause')}>Pause</button>}
                      {j.status === 'paused' && <button type="button" className="btn btn-primary" onClick={() => handleJobAction(j.id, 'resume')}>Resume</button>}
                      {['pending', 'running', 'paused'].includes(j.status) && <button type="button" className="btn btn-secondary" onClick={() => handleJobAction(j.id, 'cancel')}>Cancel</button>}
                      {(j.dead_letter_count > 0 || j.failed_items > 0) && <button type="button" className="btn btn-secondary" onClick={() => handleJobAction(j.id, 'retry-failed')}>Retry Failed</button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="stage2-pagination">
          <span>Page {jobPage} of {jobTotalPages}</span>
          <div className="stage2-actions">
            <button type="button" className="btn btn-secondary" disabled={jobPage <= 1} onClick={() => setJobPage((p) => p - 1)}>Previous</button>
            <button type="button" className="btn btn-secondary" disabled={jobPage >= jobTotalPages} onClick={() => setJobPage((p) => p + 1)}>Next</button>
          </div>
        </div>

        {selectedJobDetails && (
          <div style={{ marginTop: '1.25rem' }}>
            <h3>Job #{selectedJobDetails.job.id} Batches ({selectedJobDetails.batches.length}) &amp; Logs</h3>
            <p style={{ fontSize: '0.84rem', color: '#475569' }}>
              Dead Letters: {selectedJobDetails.deadLetters.length} | Checkpoint Cursor: {selectedJobDetails.job.checkpoint_cursor}
            </p>
            <pre className="provenance-pre">
              {selectedJobDetails.logs.slice(0, 8).map((l: any) => `[${l.created_at}] ${l.level.toUpperCase()}: ${l.message}`).join('\n') || 'No logs'}
            </pre>
          </div>
        )}
      </div>

      <div className="stage2-panel">
        <h2>Streaming Exports &amp; Delivery Reports</h2>
        <div className="stage2-form-grid">
          <div className="stage2-field">
            <label>Optional Country Filter (ISO2)</label>
            <input type="text" placeholder="e.g. GB, US, AE, PK" value={countryFilter} onChange={(e) => setCountryFilter(e.target.value)} />
          </div>
          <div className="stage2-field">
            <label>Optional Industry Filter</label>
            <input type="text" placeholder="e.g. law_firms, retail" value={industryFilter} onChange={(e) => setIndustryFilter(e.target.value)} />
          </div>
        </div>

        <div className="stage2-actions">
          <button type="button" className="btn btn-primary" onClick={() => triggerStreamingDownload('qualified', 'csv')}>
            Export Qualified Companies (CSV)
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => triggerStreamingDownload('all', 'csv')}>
            Export All Unique Companies (CSV)
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => triggerStreamingDownload('rejected', 'csv')}>
            Export Rejected Companies (CSV)
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => triggerStreamingDownload('pending_review', 'csv')}>
            Export Pending Review (CSV)
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => triggerStreamingDownload('qc_report', 'csv')}>
            Quality Control Report (CSV)
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => triggerStreamingDownload('processing_summary', 'json')}>
            Processing Summary (JSON)
          </button>
        </div>

        <h3>Export Snapshot History</h3>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr><th>ID</th><th>Dataset</th><th>Format</th><th>Status</th><th>Rows</th><th>Completed</th></tr>
            </thead>
            <tbody>
              {exportHistory.length === 0 ? (
                <tr><td colSpan={6}>No exports generated yet.</td></tr>
              ) : exportHistory.map((ex) => (
                <tr key={ex.id}>
                  <td>#{ex.id}</td>
                  <td>{ex.export_type}</td>
                  <td>{ex.format}</td>
                  <td><span className={`status-pill ${ex.status === 'completed' ? 'ok' : 'warn'}`}>{ex.status}</span></td>
                  <td>{ex.total_rows}</td>
                  <td>{ex.completed_at || ex.created_at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default Stage5JobsExportsPanel;

