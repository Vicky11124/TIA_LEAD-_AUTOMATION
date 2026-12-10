import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import './Stage2Panels.css';

interface MergeReviewRow {
  id: number;
  surviving_company_id: number;
  candidate_company_id: number | null;
  match_rule: string;
  confidence: number;
  decision_status: string;
  evidence_json: string | null;
  surviving_name: string | null;
  surviving_domain: string | null;
  surviving_country: string | null;
  surviving_phone: string | null;
  surviving_address: string | null;
  candidate_name: string | null;
  candidate_domain: string | null;
  candidate_country: string | null;
  candidate_phone: string | null;
  candidate_address: string | null;
  created_at: string;
}

interface DuplicateReviewPanelProps {
  onResolved?: () => void;
}

function DuplicateReviewPanel({ onResolved }: DuplicateReviewPanelProps) {
  const [statusFilter, setStatusFilter] = useState('pending_review');
  const [items, setItems] = useState<MergeReviewRow[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadReviews = useCallback(async () => {
    try {
      const qs = statusFilter ? `status=${encodeURIComponent(statusFilter)}&` : '';
      const res = await axios.get(`/api/dedup/reviews?${qs}page=${page}&pageSize=20`);
      setItems(res.data.items || []);
      setTotal(res.data.total || 0);
      setTotalPages(res.data.totalPages || 1);
      setErrorMsg(null);
    } catch {
      setErrorMsg('Failed to load duplicate review queue.');
    }
  }, [statusFilter, page]);

  useEffect(() => {
    loadReviews();
  }, [loadReviews]);

  const handleResolve = async (id: number, action: 'approve' | 'reject') => {
    try {
      await axios.post(`/api/dedup/reviews/${id}/resolve`, { action });
      loadReviews();
      onResolved?.();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Failed to resolve review');
    }
  };

  return (
    <div className="stage2-panel">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
        <h2>Deduplication Review Queue ({total})</h2>
        <select
          value={statusFilter}
          onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
          className="filter-select"
        >
          <option value="pending_review">Pending Review</option>
          <option value="auto_merged">Auto Merged</option>
          <option value="approved">Approved Merges</option>
          <option value="rejected">Rejected (Kept Separate)</option>
          <option value="">All Decisions</option>
        </select>
      </div>

      {errorMsg && <div className="stage2-error">{errorMsg}</div>}

      <div className="stage2-table-wrap">
        <table className="stage2-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Rule &amp; Confidence</th>
              <th>Existing / Surviving Company</th>
              <th>Incoming Candidate</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr><td colSpan={6}>No records in this queue.</td></tr>
            ) : items.map((row) => (
              <tr key={row.id}>
                <td>#{row.id}</td>
                <td>
                  <strong>{row.match_rule}</strong>
                  <div>Confidence: {Math.round((row.confidence || 0) * 100)}%</div>
                </td>
                <td>
                  <strong>{row.surviving_name || `Company #${row.surviving_company_id}`}</strong>
                  <div>Domain: {row.surviving_domain || '—'}</div>
                  <div>Country: {row.surviving_country || '—'} | Phone: {row.surviving_phone || '—'}</div>
                  <div style={{ fontSize: '0.78rem', color: '#64748b' }}>{row.surviving_address || ''}</div>
                </td>
                <td>
                  {row.candidate_company_id ? (
                    <>
                      <strong>{row.candidate_name || `Company #${row.candidate_company_id}`}</strong>
                      <div>Domain: {row.candidate_domain || '—'}</div>
                      <div>Country: {row.candidate_country || '—'} | Phone: {row.candidate_phone || '—'}</div>
                      <div style={{ fontSize: '0.78rem', color: '#64748b' }}>{row.candidate_address || ''}</div>
                    </>
                  ) : (
                    <span className="status-pill muted">Merged directly from source record</span>
                  )}
                </td>
                <td>
                  <span className={`status-pill ${row.decision_status === 'pending_review' ? 'warn' : 'ok'}`}>
                    {row.decision_status}
                  </span>
                </td>
                <td>
                  {row.decision_status === 'pending_review' ? (
                    <div className="stage2-actions">
                      <button type="button" className="btn btn-primary" onClick={() => handleResolve(row.id, 'approve')}>
                        Approve Merge
                      </button>
                      <button type="button" className="btn btn-secondary" onClick={() => handleResolve(row.id, 'reject')}>
                        Keep Separate
                      </button>
                    </div>
                  ) : (
                    <span>—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="stage2-pagination">
        <span>Page {page} of {totalPages}</span>
        <div className="stage2-actions">
          <button type="button" className="btn btn-secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            Previous
          </button>
          <button type="button" className="btn btn-secondary" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
            Next
          </button>
        </div>
      </div>
    </div>
  );
}

export default DuplicateReviewPanel;

