import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import './Stage2Panels.css';

interface ProviderStatus {
  provider: string;
  is_enabled: number;
  dry_run: number;
  is_paused: number;
  pause_reason: string | null;
  model_name: string | null;
  max_requests_per_job: number;
  max_credits_per_job: number;
  daily_credit_limit: number;
  daily_budget_usd: number;
  per_job_budget_usd: number;
  cost_per_credit_usd: number | null;
  hasApiKey: boolean;
  usageToday: {
    requestsToday: number;
    failuresToday: number;
    knownCreditsToday: number;
    unknownCreditRequestsToday: number;
    inputTokensToday: number;
    outputTokensToday: number;
    estimatedSpendTodayUsd: number;
    actualSpendTodayUsd: number | null;
    remainingDailyBudgetUsd: number;
    remainingDailyCredits: number | null;
  };
}

function Stage4AiApolloPanel() {
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [apolloLogs, setApolloLogs] = useState<any[]>([]);
  const [aiLogs, setAiLogs] = useState<any[]>([]);
  const [apolloPage, setApolloPage] = useState(1);
  const [apolloTotalPages, setApolloTotalPages] = useState(1);
  const [aiPage, setAiPage] = useState(1);
  const [aiTotalPages, setAiTotalPages] = useState(1);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [sRes, apRes, aiRes] = await Promise.all([
        axios.get('/api/integrations/status'),
        axios.get(`/api/integrations/apollo/logs?page=${apolloPage}&pageSize=15`),
        axios.get(`/api/integrations/ai/logs?page=${aiPage}&pageSize=15`)
      ]);
      setProviders(sRes.data.providers || []);
      setApolloLogs(apRes.data.items || []);
      setApolloTotalPages(apRes.data.totalPages || 1);
      setAiLogs(aiRes.data.items || []);
      setAiTotalPages(aiRes.data.totalPages || 1);
    } catch {
      setErrorMsg('Failed to load Apollo & AI integration settings.');
    }
  }, [apolloPage, aiPage]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const updateSetting = async (provider: string, patch: Record<string, unknown>) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await axios.patch(`/api/integrations/${provider}/settings`, patch);
      setStatusMsg(`Updated ${provider} settings.`);
      loadData();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || `Failed to update ${provider}`);
    }
  };

  const togglePause = async (p: ProviderStatus) => {
    setErrorMsg(null);
    setStatusMsg(null);
    const endpoint = p.is_paused ? 'resume' : 'pause';
    await axios.post(`/api/integrations/${p.provider}/${endpoint}`);
    setStatusMsg(`${p.provider} ${p.is_paused ? 'resumed' : 'paused'}.`);
    loadData();
  };

  const runApolloDryRunTest = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await axios.post('/api/apollo/enrich', { limit: 3, dryRun: true });
      setStatusMsg(`Apollo dry-run complete: processed ${res.data.processed} companies (0 live calls, 0 credits spent).`);
      loadData();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Apollo dry-run failed');
    }
  };

  return (
    <div>
      {errorMsg && <div className="stage2-error">{errorMsg}</div>}
      {statusMsg && <div className="stage2-success">{statusMsg}</div>}

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <h2>Apollo.io &amp; AI Orchestration Controls (Modules D &amp; F)</h2>
          <button type="button" className="btn btn-secondary" onClick={runApolloDryRunTest}>
            Test Apollo Dry-Run (0 Credits)
          </button>
        </div>
        <p style={{ fontSize: '0.86rem', color: '#475569', marginBottom: '1rem' }}>
          All paid integrations remain <strong>disabled</strong> and in <strong>dry-run mode</strong> by default. API keys are read strictly from backend environment variables and never sent to the browser.
        </p>

        <div className="source-cards-grid">
          {providers.map((p) => (
            <div key={p.provider} className="source-card">
              <div className="source-card-header">
                <strong style={{ textTransform: 'uppercase' }}>{p.provider}</strong>
                <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                  <span className={`status-pill ${p.is_enabled ? 'ok' : 'muted'}`}>
                    {p.is_enabled ? 'Enabled' : 'Disabled'}
                  </span>
                  <span className={`status-pill ${p.dry_run ? 'warn' : 'ok'}`}>
                    {p.dry_run ? 'Dry-Run' : 'Live Mode'}
                  </span>
                  {p.is_paused === 1 && <span className="status-pill warn">Paused</span>}
                </div>
              </div>

              <div className="source-meta-line">
                <strong>Env Key:</strong> {p.hasApiKey ? 'Configured' : 'Not Configured'}
                {p.model_name && <> | <strong>Model:</strong> {p.model_name}</>}
              </div>
              <div className="source-meta-line">
                <strong>Daily Budget:</strong> ${p.daily_budget_usd.toFixed(2)} |{' '}
                <strong>Remaining:</strong> ${p.usageToday.remainingDailyBudgetUsd.toFixed(4)}
              </div>
              <div className="source-meta-line">
                <strong>Today Spend (Est):</strong> ${p.usageToday.estimatedSpendTodayUsd.toFixed(4)} |{' '}
                <strong>Requests:</strong> {p.usageToday.requestsToday} (Failures: {p.usageToday.failuresToday})
              </div>
              {p.provider === 'apollo' ? (
                <div className="source-meta-line">
                  <strong>Credits Today:</strong> {p.usageToday.knownCreditsToday} / {p.daily_credit_limit} (Unknown: {p.usageToday.unknownCreditRequestsToday}) |{' '}
                  <strong>Actual Spend:</strong> {p.usageToday.actualSpendTodayUsd !== null ? `$${p.usageToday.actualSpendTodayUsd}` : 'Unknown'}
                </div>
              ) : (
                <div className="source-meta-line">
                  <strong>Tokens Today:</strong> {p.usageToday.inputTokensToday} in / {p.usageToday.outputTokensToday} out
                </div>
              )}
              {p.pause_reason && (
                <div className="source-meta-line" style={{ color: '#991b1b' }}>
                  <strong>Pause Reason:</strong> {p.pause_reason}
                </div>
              )}

              <div className="stage2-form-grid" style={{ marginTop: '0.75rem', marginBottom: '0.5rem' }}>
                <div className="stage2-field">
                  <label>Daily USD Budget</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    defaultValue={p.daily_budget_usd}
                    onBlur={(e) => updateSetting(p.provider, { daily_budget_usd: Number(e.target.value) })}
                  />
                </div>
                <div className="stage2-field">
                  <label>Max Requests / Job</label>
                  <input
                    type="number"
                    min="1"
                    defaultValue={p.max_requests_per_job}
                    onBlur={(e) => updateSetting(p.provider, { max_requests_per_job: Number(e.target.value) })}
                  />
                </div>
                {p.model_name !== null && (
                  <div className="stage2-field">
                    <label>Model</label>
                    <input
                      type="text"
                      defaultValue={p.model_name}
                      onBlur={(e) => updateSetting(p.provider, { model_name: e.target.value })}
                    />
                  </div>
                )}
              </div>

              <div className="stage2-actions">
                <button
                  type="button"
                  className={`btn ${p.is_enabled ? 'btn-secondary' : 'btn-primary'}`}
                  onClick={() => updateSetting(p.provider, { is_enabled: !p.is_enabled })}
                >
                  {p.is_enabled ? 'Disable' : 'Enable'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => updateSetting(p.provider, { dry_run: !p.dry_run })}
                >
                  {p.dry_run ? 'Switch to Live' : 'Set Dry-Run'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => togglePause(p)}>
                  {p.is_paused ? 'Resume' : 'Pause'}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="stage2-panel">
        <h2>Apollo Request &amp; Credit History</h2>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Endpoint</th>
                <th>Company</th>
                <th>Mode</th>
                <th>Status</th>
                <th>Credits</th>
                <th>Est / Actual Cost</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {apolloLogs.length === 0 ? (
                <tr><td colSpan={8}>No Apollo requests recorded yet.</td></tr>
              ) : apolloLogs.map((log) => (
                <tr key={log.id}>
                  <td>{log.request_timestamp}</td>
                  <td>{log.endpoint}</td>
                  <td>{log.company_name || (log.company_id ? `#${log.company_id}` : '—')}</td>
                  <td>{log.dry_run ? 'Dry-Run' : 'Live'}</td>
                  <td>
                    <span className={`status-pill ${log.success ? 'ok' : 'warn'}`}>
                      {log.success ? `OK (${log.http_status || 200})` : `Failed (${log.http_status || 'err'})`}
                    </span>
                  </td>
                  <td>{log.credits_unknown ? 'Unknown' : log.credits_consumed}</td>
                  <td>
                    {log.estimated_cost_usd !== null ? `$${log.estimated_cost_usd}` : '—'} /{' '}
                    {log.actual_cost_usd !== null ? `$${log.actual_cost_usd}` : 'Unknown'}
                  </td>
                  <td style={{ fontSize: '0.78rem', color: '#991b1b' }}>{log.error_message || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="stage2-pagination">
          <span>Page {apolloPage} of {apolloTotalPages}</span>
          <div className="stage2-actions">
            <button type="button" className="btn btn-secondary" disabled={apolloPage <= 1} onClick={() => setApolloPage((p) => p - 1)}>Previous</button>
            <button type="button" className="btn btn-secondary" disabled={apolloPage >= apolloTotalPages} onClick={() => setApolloPage((p) => p + 1)}>Next</button>
          </div>
        </div>
      </div>

      <div className="stage2-panel">
        <h2>AI Orchestration Usage History</h2>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Provider / Model</th>
                <th>Task</th>
                <th>Mode</th>
                <th>Tokens (In / Out)</th>
                <th>Cost</th>
                <th>Confidence / Valid</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {aiLogs.length === 0 ? (
                <tr><td colSpan={8}>No AI requests recorded yet.</td></tr>
              ) : aiLogs.map((log) => (
                <tr key={log.id}>
                  <td>{log.created_at}</td>
                  <td>{log.provider} ({log.model})</td>
                  <td>{log.task_type}</td>
                  <td>{log.dry_run ? 'Dry-Run' : 'Live'}</td>
                  <td>{log.input_tokens} / {log.output_tokens}</td>
                  <td>${Number(log.cost_usd || 0).toFixed(6)}</td>
                  <td>{log.confidence !== null ? log.confidence : '—'} / {log.validation_passed ? 'Yes' : 'No'}</td>
                  <td><span className={`status-pill ${log.status === 'success' || log.status === 'dry_run' ? 'ok' : 'warn'}`}>{log.status}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="stage2-pagination">
          <span>Page {aiPage} of {aiTotalPages}</span>
          <div className="stage2-actions">
            <button type="button" className="btn btn-secondary" disabled={aiPage <= 1} onClick={() => setAiPage((p) => p - 1)}>Previous</button>
            <button type="button" className="btn btn-secondary" disabled={aiPage >= aiTotalPages} onClick={() => setAiPage((p) => p + 1)}>Next</button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default Stage4AiApolloPanel;

