import React, { useState } from 'react';
import axios from 'axios';
import './ResultsTable.css';
import './Stage2Panels.css';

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

interface ResultsTableProps {
  businesses: Business[];
}

function ResultsTable({ businesses }: ResultsTableProps) {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [provenanceData, setProvenanceData] = useState<any | null>(null);
  const [loadingProvenance, setLoadingProvenance] = useState(false);

  const openProvenance = async (companyId?: number) => {
    if (!companyId) return;
    setLoadingProvenance(true);
    try {
      const res = await axios.get(`/api/companies/${companyId}/provenance`);
      setProvenanceData(res.data);
    } catch {
      alert('Failed to load provenance details');
    } finally {
      setLoadingProvenance(false);
    }
  };

  const getScoreColor = (score: number | undefined) => {
    if (!score) return '#999';
    if (score >= 80) return '#70AD47';
    if (score >= 60) return '#4472C4';
    if (score >= 40) return '#FFC000';
    return '#C5504A';
  };

  const formatUrl = (url: string | undefined) => {
    if (!url) return '';
    try {
      const u = new URL(url.startsWith('http') ? url : `https://${url}`);
      return u.hostname.replace('www.', '');
    } catch { return url; }
  };

  const copyToClipboard = async (text: string, fieldId: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(fieldId);
      setTimeout(() => setCopiedField(null), 1500);
    } catch {
      // Fallback
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopiedField(fieldId);
      setTimeout(() => setCopiedField(null), 1500);
    }
  };

  const getSourceBadgeStyle = (source?: string) => {
    const s = (source || '').toLowerCase();
    if (s.includes('google')) return { background: '#e8f0fe', color: '#1a73e8', border: '1px solid #c5d8fb' };
    if (s.includes('yelp')) return { background: '#fff0f0', color: '#d32323', border: '1px solid #fbb' };
    if (s.includes('facebook')) return { background: '#e8f0ff', color: '#1877f2', border: '1px solid #b3c9ff' };
    if (s.includes('yellow')) return { background: '#fffbe6', color: '#c8900a', border: '1px solid #ffe599' };
    return { background: '#f0f0f0', color: '#555', border: '1px solid #ddd' };
  };

  return (
    <div className="results-table-container">
      <div className="table-wrapper">
        <table className="results-table">
          <thead>
            <tr>
              <th>Business</th>
              <th>Location</th>
              <th>Phone</th>
              <th>Email</th>
              <th>Rating</th>
              <th>UI</th>
              <th>Perf</th>
              <th>SEO</th>
              <th className="lead-score-column">Lead Score</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {businesses.map((business) => (
              <React.Fragment key={business.id}>
                <tr className={selectedId === business.id ? 'selected' : ''}>
                  <td className="name-cell">
                    <div className="business-name">{business.name}</div>
                    {business.category && <div className="category">{business.category}</div>}
                    {business.source && (
                      <span className="source-badge" style={getSourceBadgeStyle(business.source)}>
                        {business.source}
                      </span>
                    )}
                  </td>
                  <td>
                    {business.city && <div>{business.city}, {business.state}</div>}
                    {business.address && <div className="address-small">{business.address}</div>}
                  </td>
                  <td>
                    {business.phone ? (
                      <div className="copy-field">
                        <a href={`tel:${business.phone}`}>{business.phone}</a>
                        <button
                          className={`copy-btn ${copiedField === `phone-${business.id}` ? 'copied' : ''}`}
                          onClick={() => copyToClipboard(business.phone!, `phone-${business.id}`)}
                          title="Copy phone"
                        >
                          {copiedField === `phone-${business.id}` ? '✓' : '📋'}
                        </button>
                      </div>
                    ) : (
                      <span className="empty">—</span>
                    )}
                  </td>
                  <td>
                    {business.email ? (
                      <div className="copy-field">
                        <span className="email-badge">✉</span>
                        <a href={`mailto:${business.email}`} className="email-link">
                          {business.email}
                        </a>
                        <button
                          className={`copy-btn ${copiedField === `email-${business.id}` ? 'copied' : ''}`}
                          onClick={() => copyToClipboard(business.email!, `email-${business.id}`)}
                          title="Copy email"
                        >
                          {copiedField === `email-${business.id}` ? '✓' : '📋'}
                        </button>
                      </div>
                    ) : (
                      <span className="empty no-email">✕ no email</span>
                    )}
                  </td>
                  <td className="rating-cell">
                    {business.rating ? (
                      <span className="rating">⭐ {business.rating.toFixed(1)}</span>
                    ) : (
                      <span className="empty">—</span>
                    )}
                  </td>
                  <td className="score-cell">
                    {business.ui_score !== undefined && (
                      <div className="score-badge" style={{ borderColor: getScoreColor(business.ui_score) }}>
                        {business.ui_score}
                      </div>
                    )}
                  </td>
                  <td className="score-cell">
                    {business.performance_score !== undefined && (
                      <div className="score-badge" style={{ borderColor: getScoreColor(business.performance_score) }}>
                        {business.performance_score}
                      </div>
                    )}
                  </td>
                  <td className="score-cell">
                    {business.seo_score !== undefined && (
                      <div className="score-badge" style={{ borderColor: getScoreColor(business.seo_score) }}>
                        {business.seo_score}
                      </div>
                    )}
                  </td>
                  <td className="lead-score-cell">
                    <div className="lead-score" style={{ backgroundColor: getScoreColor(business.lead_score), color: 'white' }}>
                      {business.lead_score || '—'}
                    </div>
                  </td>
                  <td className="actions-cell">
                    <button
                      className="btn-expand"
                      onClick={() => setSelectedId(selectedId === business.id ? null : (business.id ?? null))}
                      title="View details"
                    >
                      {selectedId === business.id ? '▼' : '▶'}
                    </button>
                  </td>
                </tr>

                {selectedId === business.id && (
                  <tr className="details-row">
                    <td colSpan={10}>
                      <div className="business-details">
                        <div className="detail-grid">
                          <div className="detail-item">
                            <label>Website</label>
                            {business.website ? (
                              <a href={business.website} target="_blank" rel="noopener noreferrer">
                                {formatUrl(business.website)}
                              </a>
                            ) : <span className="empty">No website</span>}
                          </div>
                          <div className="detail-item">
                            <label>HTTPS</label>
                            <span className={business.https_enabled ? 'yes' : 'no'}>
                              {business.https_enabled ? '✓ Yes' : business.https_enabled === false ? '✗ No' : '—'}
                            </span>
                          </div>
                          <div className="detail-item">
                            <label>Mobile Friendly</label>
                            <span className={business.mobile_friendly ? 'yes' : 'no'}>
                              {business.mobile_friendly ? '✓ Yes' : business.mobile_friendly === false ? '✗ No' : '—'}
                            </span>
                          </div>
                          <div className="detail-item">
                            <label>Load Time</label>
                            {business.load_time_ms ? (
                              <span>{(business.load_time_ms / 1000).toFixed(2)}s</span>
                            ) : <span className="empty">—</span>}
                          </div>
                          <div className="detail-item">
                            <label>Source</label>
                            <span>{business.source || '—'}</span>
                          </div>
                          <div className="detail-item">
                            <label>Reviews</label>
                            <span>{business.review_count || '—'}</span>
                          </div>
                          <div className="detail-item">
                            <label>Provenance</label>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ padding: '0.35rem 0.75rem', fontSize: '0.82rem' }}
                              disabled={loadingProvenance}
                              onClick={() => openProvenance(business.id)}
                            >
                              View Source Provenance
                            </button>
                          </div>
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <div className="table-footer">
        <p>Total: <strong>{businesses.length}</strong> businesses</p>
      </div>

      {provenanceData && (
        <div className="provenance-modal-backdrop" onClick={() => setProvenanceData(null)}>
          <div className="provenance-modal" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <h3>Source Provenance: {provenanceData.company?.name}</h3>
              <button type="button" className="btn btn-secondary" onClick={() => setProvenanceData(null)}>
                Close
              </button>
            </div>
            <p style={{ fontSize: '0.88rem', marginBottom: '0.75rem' }}>
              <strong>Domain:</strong> {provenanceData.company?.domain || '—'} |{' '}
              <strong>Reg No:</strong> {provenanceData.company?.registration_number || '—'} |{' '}
              <strong>Country:</strong> {provenanceData.company?.country_code || provenanceData.company?.country || '—'} |{' '}
              <strong>Industry:</strong> {provenanceData.company?.industry_normalized || provenanceData.company?.category || '—'}
            </p>
            <h4>Source Records ({provenanceData.sourceRecords?.length || 0})</h4>
            {provenanceData.sourceRecords?.length > 0 ? (
              provenanceData.sourceRecords.map((sr: any) => (
                <div key={sr.id} style={{ marginBottom: '0.75rem', paddingBottom: '0.5rem', borderBottom: '1px solid #e2e8f0' }}>
                  <div><strong>{sr.source_name}</strong> ({sr.external_id}) — {sr.ingested_at}</div>
                  {sr.provenance_url && (
                    <div style={{ fontSize: '0.82rem' }}>
                      <a href={sr.provenance_url} target="_blank" rel="noopener noreferrer">{sr.provenance_url}</a>
                    </div>
                  )}
                  <div style={{ fontSize: '0.78rem', color: '#64748b' }}>{sr.license_notice}</div>
                  <pre className="provenance-pre">{sr.raw_payload_json}</pre>
                </div>
              ))
            ) : (
              <p style={{ fontSize: '0.85rem', color: '#64748b' }}>
                Legacy record from source: {provenanceData.company?.source || 'unknown'} (imported prior to Stage 2).
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default ResultsTable;
