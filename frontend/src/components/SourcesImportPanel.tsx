import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import './Stage2Panels.css';

interface SourceMeta {
  id: number;
  code: string;
  name: string;
  sourceType: string;
  supportedCountries: string[];
  supportedFields: string[];
  limitations: string[];
  licenseNotice: string;
  attributionRequirement: string;
  acceptedFileExtensions: string[];
  is_enabled: number;
}

interface PreviewRow {
  externalId: string;
  sourceCode: string;
  name: string;
  normalizedName: string;
  registrationNumber?: string;
  countryCode?: string;
  industryRaw?: string;
  industryNormalized?: string;
  domain?: string;
  email?: string;
  phone?: string;
  addressType: string;
  wouldAutoMerge: boolean;
  potentialMatchRule?: string;
}

interface ImportHistoryRow {
  id: number;
  source_code: string;
  source_name: string;
  file_path: string | null;
  country_filter: string | null;
  industry_filter: string | null;
  status: string;
  records_read: number;
  records_imported: number;
  records_merged: number;
  records_flagged_review: number;
  records_skipped: number;
  error_count: number;
  created_at: string;
}

interface SourcesImportPanelProps {
  onImportComplete?: () => void;
}

function SourcesImportPanel({ onImportComplete }: SourcesImportPanelProps) {
  const [sources, setSources] = useState<SourceMeta[]>([]);
  const [selectedSource, setSelectedSource] = useState<string>('companies_house');
  const [countries, setCountries] = useState<Array<{ code: string; name: string }>>([]);
  const [industries, setIndustries] = useState<Array<{ code: string; name: string }>>([]);
  const [countryFilter, setCountryFilter] = useState('');
  const [industryFilter, setIndustryFilter] = useState('');
  const [filePath, setFilePath] = useState('');
  const [availableFiles, setAvailableFiles] = useState<Array<{ name: string; sizeBytes: number }>>([]);
  const [importDir, setImportDir] = useState('');
  const [rawContent, setRawContent] = useState('');
  const [limit, setLimit] = useState(50);

  const [previewRows, setPreviewRows] = useState<PreviewRow[]>([]);
  const [imports, setImports] = useState<ImportHistoryRow[]>([]);
  const [importPage, setImportPage] = useState(1);
  const [importTotalPages, setImportTotalPages] = useState(1);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadMetadata = useCallback(async () => {
    try {
      const [srcRes, cRes, iRes, fRes] = await Promise.all([
        axios.get('/api/sources'),
        axios.get('/api/countries?enabledOnly=true'),
        axios.get('/api/industries?enabledOnly=true'),
        axios.get('/api/imports/files')
      ]);
      setSources(srcRes.data.items || []);
      setCountries(cRes.data.items || []);
      setIndustries(iRes.data.items || []);
      setAvailableFiles(fRes.data.files || []);
      setImportDir(fRes.data.directory || '');
    } catch {
      setErrorMsg('Failed to load source connector metadata.');
    }
  }, []);

  const loadImports = useCallback(async (page: number) => {
    try {
      const res = await axios.get(`/api/imports?page=${page}&pageSize=10`);
      setImports(res.data.items || []);
      setImportTotalPages(res.data.totalPages || 1);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    loadMetadata();
  }, [loadMetadata]);

  useEffect(() => {
    loadImports(importPage);
  }, [importPage, loadImports]);

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setErrorMsg('Browser upload preview is capped at 5 MB. For large bulk CSV/ZIP/PBF files, enter the local server file path.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setRawContent(String(reader.result || ''));
      setErrorMsg(null);
    };
    reader.readAsText(file);
  };

  const handlePreview = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setLoading(true);
    try {
      const res = await axios.post('/api/imports/preview', {
        sourceCode: selectedSource,
        filePath: filePath.trim() || undefined,
        rawContent: rawContent.trim() || undefined,
        countryFilter: countryFilter || undefined,
        industryFilter: industryFilter || undefined,
        limit
      });
      setPreviewRows(res.data.items || []);
      setStatusMsg(`Previewed ${(res.data.items || []).length} normalised records (read ${res.data.totalRead} raw rows).`);
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Preview failed');
    } finally {
      setLoading(false);
    }
  };

  const handleRunImport = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setLoading(true);
    try {
      const res = await axios.post('/api/imports/run', {
        sourceCode: selectedSource,
        filePath: filePath.trim() || undefined,
        rawContent: rawContent.trim() || undefined,
        countryFilter: countryFilter || undefined,
        industryFilter: industryFilter || undefined,
        limit
      });
      const d = res.data;
      setStatusMsg(
        `Import #${d.importId} completed: ${d.recordsImported} inserted, ${d.recordsMerged} merged, ${d.recordsFlaggedReview} flagged for review, ${d.recordsSkipped} skipped.`
      );
      loadImports(1);
      setImportPage(1);
      onImportComplete?.();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Import failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <div className="stage2-panel">
        <h2>Source Connectors (Module A)</h2>
        <div className="source-cards-grid">
          {sources.map((src) => (
            <div
              key={src.code}
              className={`source-card ${selectedSource === src.code ? 'selected' : ''}`}
              onClick={() => setSelectedSource(src.code)}
              style={{ cursor: 'pointer' }}
            >
              <div className="source-card-header">
                <strong>{src.name}</strong>
                <span className="source-badge-type">{src.sourceType}</span>
              </div>
              <div className="source-meta-line">
                <strong>Files:</strong> {src.acceptedFileExtensions.join(', ')}
              </div>
              <div className="source-meta-line">
                <strong>Licence:</strong> {src.licenseNotice}
              </div>
              <ul className="source-limitations">
                {src.limitations.map((lim, idx) => (
                  <li key={idx}>{lim}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <h3>Import &amp; Normalisation Preview</h3>
        <div className="stage2-form-grid">
          <div className="stage2-field">
            <label>Source Connector</label>
            <select value={selectedSource} onChange={(e) => setSelectedSource(e.target.value)}>
              {sources.map((s) => (
                <option key={s.code} value={s.code}>{s.name}</option>
              ))}
            </select>
          </div>
          <div className="stage2-field">
            <label>Country Filter</label>
            <select value={countryFilter} onChange={(e) => setCountryFilter(e.target.value)}>
              <option value="">All Enabled Countries</option>
              {countries.map((c) => (
                <option key={c.code} value={c.code}>{c.name} ({c.code})</option>
              ))}
            </select>
          </div>
          <div className="stage2-field">
            <label>Industry Filter</label>
            <select value={industryFilter} onChange={(e) => setIndustryFilter(e.target.value)}>
              <option value="">All Enabled Industries</option>
              {industries.map((ind) => (
                <option key={ind.code} value={ind.code}>{ind.name}</option>
              ))}
            </select>
          </div>
          <div className="stage2-field">
            <label>Batch / Record Limit</label>
            <input
              type="number"
              min={1}
              max={10000}
              value={limit}
              onChange={(e) => setLimit(Math.max(1, Number(e.target.value) || 25))}
            />
          </div>
        </div>

        <div className="stage2-form-grid">
          <div className="stage2-field">
            <label>Local File in Import Directory ({importDir || 'backend/imports'})</label>
            {availableFiles.length > 0 && (
              <select
                value={availableFiles.some((f) => f.name === filePath) ? filePath : ''}
                onChange={(e) => { if (e.target.value) setFilePath(e.target.value); }}
                style={{ marginBottom: '0.4rem' }}
              >
                <option value="">-- Select a file in imports/ --</option>
                {availableFiles.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name} ({(f.sizeBytes / (1024 * 1024)).toFixed(1)} MB)
                  </option>
                ))}
              </select>
            )}
            <input
              type="text"
              placeholder="e.g. greater-london-261208.osm.pbf or BasicCompanyData.zip"
              value={filePath}
              onChange={(e) => setFilePath(e.target.value)}
            />
          </div>
          <div className="stage2-field">
            <label>Or Upload Small Sample File (&le;5 MB CSV/JSON/OSM)</label>
            <input type="file" accept=".csv,.json,.geojson,.osm,.txt" onChange={handleFileUpload} />
          </div>
        </div>

        <div className="stage2-field">
          <label>Or Paste Sample CSV / JSON Content</label>
          <textarea
            rows={4}
            placeholder="Paste sample rows here to preview normalisation before importing..."
            value={rawContent}
            onChange={(e) => setRawContent(e.target.value)}
          />
        </div>

        {errorMsg && <div className="stage2-error">{errorMsg}</div>}
        {statusMsg && <div className="stage2-success">{statusMsg}</div>}

        <div className="stage2-actions">
          <button type="button" className="btn btn-secondary" onClick={handlePreview} disabled={loading}>
            Preview Normalised Records
          </button>
          <button type="button" className="btn btn-primary" onClick={handleRunImport} disabled={loading}>
            Run Permitted Import
          </button>
        </div>

        {previewRows.length > 0 && (
          <div className="stage2-table-wrap">
            <h3>Normalised Preview ({previewRows.length})</h3>
            <table className="stage2-table">
              <thead>
                <tr>
                  <th>Name (Normalised)</th>
                  <th>Reg No</th>
                  <th>Country</th>
                  <th>Industry (Raw &rarr; Norm)</th>
                  <th>Domain</th>
                  <th>Email / Phone</th>
                  <th>Address Type</th>
                  <th>Dedup Prediction</th>
                </tr>
              </thead>
              <tbody>
                {previewRows.map((row) => (
                  <tr key={`${row.sourceCode}-${row.externalId}`}>
                    <td>
                      <strong>{row.name}</strong>
                      <div style={{ fontSize: '0.78rem', color: '#64748b' }}>{row.normalizedName}</div>
                    </td>
                    <td>{row.registrationNumber || '—'}</td>
                    <td>{row.countryCode || '—'}</td>
                    <td>
                      <div style={{ fontSize: '0.78rem', color: '#64748b' }}>{row.industryRaw || '—'}</div>
                      <strong>{row.industryNormalized || 'other'}</strong>
                    </td>
                    <td>{row.domain || '—'}</td>
                    <td>
                      <div>{row.email || '—'}</div>
                      <div>{row.phone || '—'}</div>
                    </td>
                    <td>{row.addressType}</td>
                    <td>
                      {row.wouldAutoMerge ? (
                        <span className="status-pill ok">Auto-Merge ({row.potentialMatchRule})</span>
                      ) : row.potentialMatchRule ? (
                        <span className="status-pill warn">Review ({row.potentialMatchRule})</span>
                      ) : (
                        <span className="status-pill muted">New Company</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="stage2-panel">
        <h2>Import History</h2>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Source</th>
                <th>Status</th>
                <th>Read</th>
                <th>Inserted</th>
                <th>Merged</th>
                <th>Flagged Review</th>
                <th>Skipped</th>
                <th>Errors</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {imports.length === 0 ? (
                <tr><td colSpan={10}>No imports recorded yet.</td></tr>
              ) : imports.map((imp) => (
                <tr key={imp.id}>
                  <td>#{imp.id}</td>
                  <td>{imp.source_name}</td>
                  <td>
                    <span className={`status-pill ${imp.status === 'completed' ? 'ok' : imp.status === 'failed' ? 'warn' : 'muted'}`}>
                      {imp.status}
                    </span>
                  </td>
                  <td>{imp.records_read}</td>
                  <td>{imp.records_imported}</td>
                  <td>{imp.records_merged}</td>
                  <td>{imp.records_flagged_review}</td>
                  <td>{imp.records_skipped}</td>
                  <td>{imp.error_count}</td>
                  <td>{imp.created_at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="stage2-pagination">
          <span>Page {importPage} of {importTotalPages}</span>
          <div className="stage2-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={importPage <= 1}
              onClick={() => setImportPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={importPage >= importTotalPages}
              onClick={() => setImportPage((p) => p + 1)}
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default SourcesImportPanel;

