import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import './Stage2Panels.css';

function Stage5DashboardPanel() {
  const [analytics, setAnalytics] = useState<any>(null);
  const [qcSummary, setQcSummary] = useState<any>(null);
  const [qcCategory, setQcCategory] = useState('rejected');
  const [qcRows, setQcRows] = useState<any[]>([]);
  const [qcPage, setQcPage] = useState(1);
  const [qcTotalPages, setQcTotalPages] = useState(1);
  const [explanation, setExplanation] = useState<any>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAnalyticsAndSummary = useCallback(async () => {
    try {
      const [aRes, qRes] = await Promise.all([
        axios.get('/api/analytics/dashboard'),
        axios.get('/api/qc/summary')
      ]);
      setAnalytics(aRes.data);
      setQcSummary(qRes.data);
    } catch {
      setErrorMsg('Failed to load analytics dashboard.');
    }
  }, []);

  const loadQcReport = useCallback(async () => {
    try {
      const res = await axios.get(`/api/qc/report?category=${encodeURIComponent(qcCategory)}&page=${qcPage}&pageSize=15`);
      setQcRows(res.data.items || []);
      setQcTotalPages(res.data.totalPages || 1);
    } catch {
      setErrorMsg('Failed to load QC report.');
    }
  }, [qcCategory, qcPage]);

  useEffect(() => {
    loadAnalyticsAndSummary();
  }, [loadAnalyticsAndSummary]);

  useEffect(() => {
    loadQcReport();
  }, [loadQcReport]);

  const openExplanation = async (companyId: number) => {
    const res = await axios.get(`/api/qc/companies/${companyId}/explanation`);
    setExplanation(res.data);
  };

  return (
    <div>
      {errorMsg && <div className="stage2-error">{errorMsg}</div>}

      {analytics && (
        <div className="stage2-panel">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
            <h2>Processing Analytics Dashboard</h2>
            <button type="button" className="btn btn-secondary" onClick={loadAnalyticsAndSummary}>
              Refresh Metrics
            </button>
          </div>

          <h3>Pipeline Overview (Measured Counts)</h3>
          <div className="source-cards-grid">
            <div className="source-card"><div className="source-meta-line">Total Discovered</div><strong>{analytics.overview.total_discovered}</strong></div>
            <div className="source-card"><div className="source-meta-line">Unique Companies</div><strong>{analytics.overview.unique_companies}</strong></div>
            <div className="source-card"><div className="source-meta-line">Websites Available</div><strong>{analytics.overview.websites_available}</strong></div>
            <div className="source-card"><div className="source-meta-line">Emails Available</div><strong>{analytics.overview.emails_available}</strong> ({analytics.coverage.email_coverage_pct}%)</div>
            <div className="source-card"><div className="source-meta-line">Phones Available</div><strong>{analytics.overview.phones_available}</strong> ({analytics.coverage.phone_coverage_pct}%)</div>
            <div className="source-card"><div className="source-meta-line">Both Contacts</div><strong>{analytics.overview.both_contacts_available}</strong> ({analytics.coverage.joint_coverage_pct}%)</div>
            <div className="source-card"><div className="source-meta-line">Syntactically Valid Both</div><strong>{analytics.overview.syntactically_valid_contacts}</strong></div>
            <div className="source-card"><div className="source-meta-line">Qualified Companies</div><strong>{analytics.overview.qualified_companies}</strong> ({analytics.coverage.qualification_pct}%)</div>
            <div className="source-card"><div className="source-meta-line">Rejected Companies</div><strong>{analytics.overview.rejected_companies}</strong></div>
            <div className="source-card"><div className="source-meta-line">Pending Review</div><strong>{analytics.overview.pending_review}</strong></div>
            <div className="source-card"><div className="source-meta-line">Duplicate Records</div><strong>{analytics.overview.duplicate_records}</strong></div>
          </div>

          <h3>Throughput &amp; Spend</h3>
          <div className="source-cards-grid">
            <div className="source-card">
              <div className="source-meta-line">Measured Throughput</div>
              <strong>{analytics.performance.throughput_per_hour !== null ? `${analytics.performance.throughput_per_hour} / hr` : 'Not measured yet'}</strong>
              <div className="source-meta-line">Avg Item Time: {analytics.performance.avg_processing_time_ms !== null ? `${analytics.performance.avg_processing_time_ms} ms` : '—'}</div>
              <div className="source-meta-line">Active Job ETA: {analytics.performance.estimated_remaining_seconds !== null ? `${analytics.performance.estimated_remaining_seconds}s` : 'No active timed job'}</div>
            </div>
            <div className="source-card">
              <div className="source-meta-line">Apollo Usage (Measured vs Estimated)</div>
              <strong>Credits: {analytics.spend.apollo.known_credits_consumed}</strong> (Unknown reqs: {analytics.spend.apollo.unknown_credit_requests})
              <div className="source-meta-line">Est. Spend: ${analytics.spend.apollo.estimated_spend_usd}</div>
              <div className="source-meta-line">Actual Spend: {analytics.spend.apollo.actual_spend_usd !== null ? `$${analytics.spend.apollo.actual_spend_usd}` : 'Unknown'}</div>
            </div>
            <div className="source-card">
              <div className="source-meta-line">AI Usage &amp; Total Estimated Spend</div>
              <strong>Tokens: {analytics.spend.ai.input_tokens} in / {analytics.spend.ai.output_tokens} out</strong>
              <div className="source-meta-line">AI Est. Cost: ${analytics.spend.ai.estimated_cost_usd}</div>
              <div className="source-meta-line">Total Est. Spend: ${analytics.spend.total_estimated_spend_usd}</div>
            </div>
          </div>
          <p style={{ fontSize: '0.8rem', color: '#64748b' }}>
            {analytics.performance.measurement_note} {analytics.spend.spend_note}
          </p>
        </div>
      )}

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <h2>Quality Control Reports</h2>
          <select className="filter-select" value={qcCategory} onChange={(e) => { setQcCategory(e.target.value); setQcPage(1); }}>
            <option value="rejected">Rejected Records</option>
            <option value="pending_review">Pending Review</option>
            <option value="duplicates">Duplicate Records</option>
            <option value="missing_email">Missing Email</option>
            <option value="missing_phone">Missing Phone</option>
            <option value="invalid_email">Invalid Email Syntax</option>
            <option value="invalid_phone">Invalid Phone Format</option>
            <option value="domain_mismatch">Email / Domain Mismatch</option>
            <option value="missing_provenance">Missing Provenance</option>
          </select>
        </div>

        {qcSummary?.rejectionReasons?.length > 0 && (
          <div style={{ margin: '0.75rem 0', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            {qcSummary.rejectionReasons.slice(0, 10).map((rr: any) => (
              <span key={rr.reason} className="status-pill muted">{rr.reason}: {rr.count}</span>
            ))}
          </div>
        )}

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
                <th>Explain</th>
              </tr>
            </thead>
            <tbody>
              {qcRows.length === 0 ? (
                <tr><td colSpan={7}>No records in this QC bucket.</td></tr>
              ) : qcRows.map((r) => (
                <tr key={r.id}>
                  <td><strong>{r.name}</strong></td>
                  <td>{r.domain || '—'}</td>
                  <td>{r.email || 'missing'} ({r.email_verification_status})</td>
                  <td>{r.phone || 'missing'} ({r.phone_validation_status})</td>
                  <td>{r.qualification_status}</td>
                  <td style={{ fontSize: '0.78rem', color: '#64748b' }}>{r.exclusion_reason || '—'}</td>
                  <td>
                    <button type="button" className="btn btn-secondary" onClick={() => openExplanation(r.id)}>
                      Explain
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="stage2-pagination">
          <span>Page {qcPage} of {qcTotalPages}</span>
          <div className="stage2-actions">
            <button type="button" className="btn btn-secondary" disabled={qcPage <= 1} onClick={() => setQcPage((p) => p - 1)}>Previous</button>
            <button type="button" className="btn btn-secondary" disabled={qcPage >= qcTotalPages} onClick={() => setQcPage((p) => p + 1)}>Next</button>
          </div>
        </div>
      </div>

      {explanation && (
        <div className="provenance-modal-backdrop" onClick={() => setExplanation(null)}>
          <div className="provenance-modal" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <h3>Qualification Explanation: {explanation.companyName}</h3>
              <button type="button" className="btn btn-secondary" onClick={() => setExplanation(null)}>Close</button>
            </div>
            <p style={{ fontSize: '0.88rem', marginBottom: '0.75rem' }}>
              <strong>Accepted:</strong> {explanation.qualificationAccepted ? 'Yes' : 'No'} |{' '}
              <strong>Status:</strong> {explanation.qualificationStatus} |{' '}
              <strong>Presence:</strong> {explanation.contactsPresentStatus} |{' '}
              <strong>Validity:</strong> {explanation.contactsValidStatus} |{' '}
              <strong>External Verification:</strong> {explanation.externalVerificationStatus}
            </p>
            <table className="stage2-table">
              <thead>
                <tr><th>Rule</th><th>Result</th><th>Detail</th></tr>
              </thead>
              <tbody>
                {explanation.rules.map((rl: any) => (
                  <tr key={rl.rule}>
                    <td><code>{rl.rule}</code></td>
                    <td><span className={`status-pill ${rl.passed ? 'ok' : 'warn'}`}>{rl.passed ? 'PASS' : 'FAIL'}</span></td>
                    <td>{rl.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

export default Stage5DashboardPanel;

