import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import './Stage2Panels.css';

interface AutomationSettings {
  is_enabled: number;
  dry_run: number;
  auto_crawl_discovered: number;
  auto_qualify: number;
  daily_export_enabled: number;
  daily_export_hour_utc: number;
  last_daily_export_at: string | null;
  last_daily_export_path: string | null;
  max_crawl_per_run: number;
  crawl_concurrency: number;
}

interface SourceSchedule {
  id: number;
  source_code: string;
  source_name?: string;
  is_enabled: number;
  cadence_hours: number;
  country_filter: string | null;
  industry_filter: string | null;
  batch_limit: number;
  dry_run: number;
  last_release_id: string | null;
  last_checked_at: string | null;
  last_successful_run_at: string | null;
  next_scheduled_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
}

function AutomationDashboardPanel() {
  const [settings, setSettings] = useState<AutomationSettings | null>(null);
  const [schedules, setSchedules] = useState<SourceSchedule[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [runsPage, setRunsPage] = useState(1);
  const [runsTotalPages, setRunsTotalPages] = useState(1);
  const [analytics, setAnalytics] = useState<any>(null);
  const [duckdb, setDuckdb] = useState<any>(null);
  const [failedJobs, setFailedJobs] = useState<any[]>([]);

  const [runSource, setRunSource] = useState('overture_places');
  const [runCountry, setRunCountry] = useState('');
  const [runIndustry, setRunIndustry] = useState('');
  const [runLimit, setRunLimit] = useState(25);
  const [runDryRun, setRunDryRun] = useState(true);
  const [busy, setBusy] = useState(false);
  const [checkingSource, setCheckingSource] = useState<string | null>(null);
  const [releaseFeedback, setReleaseFeedback] = useState<{
    kind: 'success' | 'notice' | 'error';
    text: string;
  } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      const res = await axios.get(`/api/automation/overview?page=${runsPage}`);
      setSettings(res.data.settings || null);
      setSchedules(res.data.schedules || []);
      setRuns(res.data.runs?.items || []);
      setRunsTotalPages(res.data.runs?.totalPages || 1);
      setAnalytics(res.data.analytics || null);
      setDuckdb(res.data.duckdb || null);
      setFailedJobs(res.data.failedJobs || []);
    } catch {
      setErrorMsg('Failed to load automation overview.');
    }
  }, [runsPage]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const patchSettings = async (patch: Record<string, any>) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await axios.patch('/api/automation/settings', patch);
      setSettings(res.data);
      setStatusMsg('Automation settings updated.');
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.error || 'Failed to update automation settings.');
    }
  };

  const patchSchedule = async (sourceCode: string, patch: Record<string, any>) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await axios.patch(`/api/automation/schedules/${encodeURIComponent(sourceCode)}`, patch);
      setStatusMsg(`Updated schedule for ${sourceCode}.`);
      await loadOverview();
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.error || `Failed to update schedule for ${sourceCode}.`);
    }
  };

  const checkRelease = async (sourceCode: string) => {
    setErrorMsg(null);
    setStatusMsg(null);
    setReleaseFeedback(null);
    setCheckingSource(sourceCode);
    setBusy(true);
    try {
      const res = await axios.post(`/api/automation/schedules/${encodeURIComponent(sourceCode)}/check-release`, {});
      const data = res.data || {};
      const note = data.note || data.details?.note || '';
      const latest = data.latestReleaseId || 'n/a';
      const hasUpdate = Boolean(data.hasUpdate);
      const summary = hasUpdate
        ? `${sourceCode}: New release available (${latest}).${note ? ` ${note}` : ''}`
        : `${sourceCode}: No new release (latest=${latest}).${note ? ` ${note}` : ''}`;
      setStatusMsg(summary);
      setReleaseFeedback({
        kind: hasUpdate ? 'success' : 'notice',
        text: summary
      });
      await loadOverview();
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.message || `Release check failed for ${sourceCode}.`;
      setErrorMsg(msg);
      setReleaseFeedback({
        kind: 'error',
        text: `${sourceCode} release check failed: ${msg}`
      });
    } finally {
      setCheckingSource(null);
      setBusy(false);
    }
  };

  const triggerManualRun = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      const res = await axios.post('/api/automation/runs', {
        sourceCode: runSource,
        countryFilter: runCountry || undefined,
        industryFilter: runIndustry || undefined,
        limit: runLimit,
        dryRun: runDryRun
      });
      if (res.data.skipped) {
        setStatusMsg(res.data.reason || 'Run skipped (no new release).');
      } else if (res.data.dryRun || res.data.status === 'dry_run_preview') {
        setStatusMsg(`Dry-run preview completed (${res.data.records_discovered} discovered, 0 database writes).`);
      } else {
        setStatusMsg(`Pipeline run #${res.data.id} finished (${res.data.status}, dryRun=${res.data.dry_run === 1}).`);
      }
      await loadOverview();
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.error || 'Pipeline run failed.');
    } finally {
      setBusy(false);
    }
  };

  const controlRun = async (id: number, action: 'pause' | 'resume' | 'retry' | 'cancel') => {
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      await axios.post(`/api/automation/runs/${id}/${action}`, {});
      setStatusMsg(`Run #${id}: ${action} applied.`);
      await loadOverview();
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.error || `Failed to ${action} run #${id}.`);
    } finally {
      setBusy(false);
    }
  };

  const triggerSchedulerTick = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      const res = await axios.post('/api/automation/tick', {});
      if (res.data.skipped) {
        setStatusMsg(`Scheduler tick skipped: ${res.data.reason}`);
      } else {
        setStatusMsg(`Scheduler tick completed: ${res.data.runsTriggered} run(s) triggered.`);
      }
      await loadOverview();
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.error || 'Scheduler tick failed.');
    } finally {
      setBusy(false);
    }
  };

  const runDailyExport = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      const res = await axios.post('/api/automation/daily-export/run', {});
      setStatusMsg(`Daily qualified CSV snapshot saved (${res.data.rowCount} rows) -> ${res.data.filePath}`);
      await loadOverview();
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.error || 'Daily CSV export snapshot failed.');
    } finally {
      setBusy(false);
    }
  };

  const ov = analytics?.overview;
  const perf = analytics?.performance;
  const spend = analytics?.spend;
  const jobs = analytics?.jobs;

  return (
    <div>
      {statusMsg && <div className="stage2-notice">{statusMsg}</div>}
      {errorMsg && <div className="stage2-error">{errorMsg}</div>}

      {/* Global Automation Controls */}
      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <div>
            <h2>Automation &amp; Overture Pipeline Controls</h2>
            <p className="panel-subtitle">
              Automated discovery, deduplication, website crawling, qualification, and daily CSV snapshots remain disabled &amp; dry-run by default.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary" onClick={loadOverview} disabled={busy}>
              Refresh
            </button>
            <button type="button" className="btn btn-secondary" onClick={triggerSchedulerTick} disabled={busy}>
              Run Scheduler Tick
            </button>
          </div>
        </div>

        {duckdb && (
          <div className="stage2-notice" style={{ marginTop: '0.75rem' }}>
            <strong>Overture GeoParquet Engine:</strong>{' '}
            {duckdb.available ? `Ready (${duckdb.runtime || duckdb.mode})` : 'DuckDB not installed on host'} — {duckdb.detail || duckdb.details}
          </div>
        )}

        {settings && (
          <div className="stage2-form-grid" style={{ marginTop: '1rem' }}>
            <div className="stage2-card">
              <h3>Master Controls</h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.5rem' }}>
                <label>
                  <input
                    type="checkbox"
                    checked={settings.is_enabled === 1}
                    onChange={(e) => patchSettings({ is_enabled: e.target.checked })}
                  />{' '}
                  Enable Automatic Scheduler
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={settings.dry_run === 1}
                    onChange={(e) => patchSettings({ dry_run: e.target.checked })}
                  />{' '}
                  Dry-Run Mode (no DB writes / crawls during scheduled runs)
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={settings.auto_crawl_discovered === 1}
                    onChange={(e) => patchSettings({ auto_crawl_discovered: e.target.checked })}
                  />{' '}
                  Auto-Crawl Official Websites
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={settings.auto_qualify === 1}
                    onChange={(e) => patchSettings({ auto_qualify: e.target.checked })}
                  />{' '}
                  Auto-Run 11-Rule Qualification
                </label>
              </div>
            </div>

            <div className="stage2-card">
              <h3>Daily Qualified CSV Export Schedule</h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.5rem' }}>
                <label>
                  <input
                    type="checkbox"
                    checked={settings.daily_export_enabled === 1}
                    onChange={(e) => patchSettings({ daily_export_enabled: e.target.checked })}
                  />{' '}
                  Enable Daily Qualified CSV Snapshot
                </label>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <span>Export Hour (UTC):</span>
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={settings.daily_export_hour_utc}
                    style={{ width: '70px' }}
                    onChange={(e) => patchSettings({ daily_export_hour_utc: Number(e.target.value) })}
                  />
                </div>
                <div style={{ fontSize: '0.85rem', color: '#475569' }}>
                  Last snapshot: {settings.last_daily_export_at || 'Never'}
                </div>
                {settings.last_daily_export_path && (
                  <div style={{ fontSize: '0.8rem', color: '#475569', wordBreak: 'break-all' }}>
                    Path: {settings.last_daily_export_path}
                  </div>
                )}
                <button type="button" className="btn btn-primary" onClick={runDailyExport} disabled={busy}>
                  Run Daily Qualified CSV Snapshot Now
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Pipeline Metrics & Costs */}
      {ov && (
        <div className="stage2-panel">
          <h2>Measured Funnel, Throughput &amp; API Spend</h2>
          <div className="stage5-kpi-grid" style={{ marginTop: '0.75rem' }}>
            <div className="stage2-card">
              <div className="kpi-label">Discovered / Unique</div>
              <div className="kpi-value">{ov.total_discovered} / {ov.unique_companies}</div>
            </div>
            <div className="stage2-card">
              <div className="kpi-label">Websites Found</div>
              <div className="kpi-value">{ov.websites_available}</div>
            </div>
            <div className="stage2-card">
              <div className="kpi-label">General Emails / Main Phones</div>
              <div className="kpi-value">{ov.emails_available} / {ov.phones_available}</div>
            </div>
            <div className="stage2-card">
              <div className="kpi-label">Both Contacts / Valid Syntax</div>
              <div className="kpi-value">{ov.both_contacts_available} / {ov.syntactically_valid_contacts}</div>
            </div>
            <div className="stage2-card">
              <div className="kpi-label">Fully Qualified</div>
              <div className="kpi-value">{ov.qualified_companies}</div>
            </div>
            <div className="stage2-card">
              <div className="kpi-label">Failed Jobs / Retries</div>
              <div className="kpi-value">
                {(jobs?.failed || 0)} / {runs.reduce((acc, r) => acc + Number(r.retry_count || 0), 0)}
              </div>
            </div>
            <div className="stage2-card">
              <div className="kpi-label">Measured Throughput</div>
              <div className="kpi-value">
                {perf?.throughput_per_hour != null ? `${perf.throughput_per_hour}/hr` : 'Not measured'}
              </div>
            </div>
            <div className="stage2-card">
              <div className="kpi-label">Actual / Est. API Spend</div>
              <div className="kpi-value">
                ${Number(spend?.total_estimated_spend_usd || 0).toFixed(4)}
              </div>
            </div>
          </div>
          {failedJobs.length > 0 && (
            <div className="stage2-error" style={{ marginTop: '0.75rem' }}>
              {failedJobs.length} failed/dead-lettered queue job(s) recorded. Inspect Jobs &amp; Exports for batch recovery.
            </div>
          )}
        </div>
      )}

      {/* Source Schedules */}
      <div className="stage2-panel">
        <h2>Source Schedules &amp; Release Checks</h2>
        <p className="panel-subtitle">
          Each source has an independent cadence (do not assume daily) and checks for new releases or updated files before importing.
        </p>
        {releaseFeedback && (
          <div
            className={
              releaseFeedback.kind === 'error'
                ? 'stage2-error'
                : releaseFeedback.kind === 'success'
                  ? 'stage2-success'
                  : 'stage2-notice'
            }
            role="status"
          >
            {releaseFeedback.text}
          </div>
        )}
        <div style={{ overflowX: 'auto' }}>
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Source</th>
                <th>Enabled</th>
                <th>Dry-Run</th>
                <th>Cadence (hrs)</th>
                <th>Country</th>
                <th>Industry</th>
                <th>Last Release / Hash</th>
                <th>Last Successful Run</th>
                <th>Next Scheduled Run</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {schedules.map((s) => (
                <tr key={s.source_code}>
                  <td>
                    <strong>{s.source_name || s.source_code}</strong>
                    <div style={{ fontSize: '0.75rem', color: '#64748b' }}>{s.source_code}</div>
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      checked={s.is_enabled === 1}
                      onChange={(e) => patchSchedule(s.source_code, { is_enabled: e.target.checked })}
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      checked={s.dry_run === 1}
                      onChange={(e) => patchSchedule(s.source_code, { dry_run: e.target.checked })}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      min={1}
                      max={8760}
                      value={s.cadence_hours}
                      style={{ width: '75px' }}
                      onChange={(e) => patchSchedule(s.source_code, { cadence_hours: Number(e.target.value) })}
                    />
                  </td>
                  <td>{s.country_filter || 'All enabled'}</td>
                  <td>{s.industry_filter || 'All enabled'}</td>
                  <td style={{ fontSize: '0.8rem' }}>{s.last_release_id || '—'}</td>
                  <td style={{ fontSize: '0.8rem' }}>{s.last_successful_run_at || 'Never'}</td>
                  <td style={{ fontSize: '0.8rem' }}>{s.next_scheduled_run_at || 'Not scheduled'}</td>
                  <td>
                    <span className={`badge ${s.last_status === 'failed' ? 'badge-danger' : 'badge-neutral'}`}>
                      {s.last_status || 'idle'}
                    </span>
                    {s.last_checked_at && (
                      <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '0.2rem' }}>
                        Checked: {s.last_checked_at}
                      </div>
                    )}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => checkRelease(s.source_code)}
                      disabled={busy}
                    >
                      {checkingSource === s.source_code ? 'Checking...' : 'Check Release'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pipeline Runs */}
      <div className="stage2-panel">
        <h2>End-to-End Pipeline Runs</h2>
        <div className="stage2-form-grid" style={{ marginBottom: '1rem' }}>
          <div>
            <label>Source</label>
            <select value={runSource} onChange={(e) => setRunSource(e.target.value)}>
              {schedules.map((s) => (
                <option key={s.source_code} value={s.source_code}>
                  {s.source_name || s.source_code}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label>Country Code Filter (optional)</label>
            <input
              type="text"
              placeholder="e.g. GB, US, AE"
              value={runCountry}
              onChange={(e) => setRunCountry(e.target.value)}
            />
          </div>
          <div>
            <label>Industry Filter (optional)</label>
            <input
              type="text"
              placeholder="e.g. hospitality, retail"
              value={runIndustry}
              onChange={(e) => setRunIndustry(e.target.value)}
            />
          </div>
          <div>
            <label>Batch Limit</label>
            <input
              type="number"
              min={1}
              max={1000}
              value={runLimit}
              onChange={(e) => setRunLimit(Number(e.target.value) || 25)}
            />
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
          <label>
            <input type="checkbox" checked={runDryRun} onChange={(e) => setRunDryRun(e.target.checked)} /> Dry-Run (safe preview only)
          </label>
          <button type="button" className="btn btn-primary" onClick={triggerManualRun} disabled={busy}>
            {runDryRun ? 'Run Pipeline Dry-Run' : 'Execute Controlled Pipeline Run'}
          </button>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Run</th>
                <th>Source / Release</th>
                <th>Mode</th>
                <th>Status / Stage</th>
                <th>Discovered</th>
                <th>Inserted / Merged / Flagged</th>
                <th>Websites / Emails / Phones</th>
                <th>Qualified</th>
                <th>Retries</th>
                <th>Controls</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 ? (
                <tr>
                  <td colSpan={10} style={{ textAlign: 'center', color: '#64748b' }}>
                    No automated pipeline runs recorded yet.
                  </td>
                </tr>
              ) : (
                runs.map((r) => (
                  <tr key={r.id}>
                    <td>#{r.id}</td>
                    <td>
                      <strong>{r.source_code}</strong>
                      <div style={{ fontSize: '0.75rem', color: '#64748b' }}>{r.release_id || '—'}</div>
                    </td>
                    <td>{r.dry_run === 1 ? 'Dry-Run' : 'Live'}</td>
                    <td>
                      <span className="badge badge-neutral">{r.status}</span>
                      <div style={{ fontSize: '0.75rem', color: '#64748b' }}>{r.current_stage}</div>
                      {r.error_message && (
                        <div style={{ fontSize: '0.75rem', color: '#b91c1c' }}>{r.error_message}</div>
                      )}
                    </td>
                    <td>{r.records_discovered}</td>
                    <td>
                      {r.records_inserted} / {r.records_merged} / {r.records_flagged}
                    </td>
                    <td>
                      {r.websites_found} / {r.emails_extracted} / {r.phones_extracted}
                    </td>
                    <td>{r.qualified_count}</td>
                    <td>{r.retry_count}</td>
                    <td style={{ display: 'flex', gap: '0.25rem', flexWrap: 'wrap' }}>
                      {r.status === 'running' && (
                        <button type="button" className="btn btn-secondary" onClick={() => controlRun(r.id, 'pause')}>
                          Pause
                        </button>
                      )}
                      {r.status === 'paused' && (
                        <button type="button" className="btn btn-secondary" onClick={() => controlRun(r.id, 'resume')}>
                          Resume
                        </button>
                      )}
                      {['failed', 'cancelled'].includes(r.status) && (
                        <button type="button" className="btn btn-secondary" onClick={() => controlRun(r.id, 'retry')}>
                          Retry
                        </button>
                      )}
                      {['pending', 'running', 'paused'].includes(r.status) && (
                        <button type="button" className="btn btn-secondary" onClick={() => controlRun(r.id, 'cancel')}>
                          Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.75rem' }}>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={runsPage <= 1}
            onClick={() => setRunsPage((p) => Math.max(1, p - 1))}
          >
            Previous
          </button>
          <span>
            Page {runsPage} of {runsTotalPages}
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={runsPage >= runsTotalPages}
            onClick={() => setRunsPage((p) => Math.min(runsTotalPages, p + 1))}
          >
            Next
          </button>
        </div>
      </div>
    </div>
  );
}

export default AutomationDashboardPanel;

