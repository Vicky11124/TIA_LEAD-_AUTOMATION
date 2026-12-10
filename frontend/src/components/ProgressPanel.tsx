import React, { useState, useEffect } from 'react';
import './ProgressPanel.css';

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

interface ProgressPanelProps {
  progress: ScraperProgress | null;
}

function formatTime(seconds?: number): string {
  if (seconds === undefined || seconds < 0 || isNaN(seconds)) return '--:--';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${secs < 10 ? '0' : ''}${secs}s`;
}

function ProgressPanel({ progress }: ProgressPanelProps) {
  const [localElapsed, setLocalElapsed] = useState<number>(0);
  const [localEta, setLocalEta] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!progress) return;
    if (progress.elapsed_seconds !== undefined) {
      setLocalElapsed(progress.elapsed_seconds);
    }
    if (progress.estimated_seconds_remaining !== undefined) {
      setLocalEta(progress.estimated_seconds_remaining);
    }
  }, [progress]);

  const progressType = progress?.type;

  useEffect(() => {
    if (progressType !== 'progress') return;

    const timer = setInterval(() => {
      setLocalElapsed((prev) => prev + 1);
      setLocalEta((prev) => (prev !== undefined && prev > 0 ? prev - 1 : 0));
    }, 1000);

    return () => clearInterval(timer);
  }, [progressType]);

  if (!progress) return null;

  const isError = progress.type === 'error';
  const isComplete = progress.type === 'complete';
  const percent = isComplete ? 100 : Math.min(99, Math.max(1, progress.percent_complete ?? 5));

  return (
    <div className={`progress-panel ${isError ? 'error' : isComplete ? 'complete' : 'progress'}`}>
      <div className="progress-content">
        <div className="progress-header">
          <div className="progress-status">
            {isError && <span className="status-icon error">✗</span>}
            {isComplete && <span className="status-icon complete">✓</span>}
            {!isError && !isComplete && <span className="status-icon loading">◌</span>}
            <div className="status-text-container">
              <span className="status-text">{progress.status}</span>
              {!isError && !isComplete && (
                <div className="status-timer-badges">
                  <span className="badge badge-eta">⏱️ Est. Remaining: {formatTime(localEta)}</span>
                  <span className="badge badge-elapsed">⏳ Elapsed: {formatTime(localElapsed)}</span>
                </div>
              )}
            </div>
          </div>
          {!isError && !isComplete && (
            <div className="percentage-display">{percent}%</div>
          )}
        </div>

        {!isError && (
          <div className="progress-bar-wrapper">
            <div className="progress-bar-track">
              <div
                className="progress-bar-fill"
                style={{ width: `${percent}%` }}
              ></div>
            </div>
            <div className="progress-bar-labels">
              <span>Stage Progress</span>
              <span>{percent}% Complete</span>
            </div>
          </div>
        )}

        <div className="progress-metrics">
          <div className="metric">
            <span className="metric-label">Businesses Found</span>
            <span className="metric-value">{progress.businesses_found}</span>
          </div>
          <div className="metric">
            <span className="metric-label">Websites Analyzed</span>
            <span className="metric-value">{progress.websites_analyzed}</span>
          </div>
          <div className="metric">
            <span className="metric-label">Emails Found</span>
            <span className="metric-value">{progress.emails_found}</span>
          </div>
          <div className="metric metric-highlight">
            <span className="metric-label">{isComplete ? 'Total Duration' : 'Est. Time Left'}</span>
            <span className="metric-value">
              {isComplete ? formatTime(localElapsed) : formatTime(localEta)}
            </span>
          </div>
        </div>

        {isError && progress.error && (
          <div className="error-message">
            <p>{progress.error}</p>
          </div>
        )}

        {isComplete && (
          <div className="complete-message">
            <p>✨ Scraping complete in {formatTime(localElapsed)}! Results are now available below.</p>
          </div>
        )}
      </div>
    </div>
  );
}

export default ProgressPanel;
