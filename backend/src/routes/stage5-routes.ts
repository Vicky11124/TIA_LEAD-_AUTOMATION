import { Router, Request, Response } from 'express';
import { getDb } from '../db';
import { getDashboardAnalytics } from '../services/analytics-service';
import {
  getCompanyQualificationExplanation,
  getQualityControlReport,
  getQualityControlSummary,
  QcReportCategory
} from '../services/quality-control';
import {
  cancelJob,
  createJob,
  getJobDetails,
  listJobs,
  pauseJob,
  resumeJob,
  retryFailedBatches,
  startJob
} from '../services/job-queue';
import {
  ExportDatasetType,
  listExportHistory,
  streamExportToWritable
} from '../services/export-service';

const VALID_QC_CATEGORIES = new Set<QcReportCategory>([
  'duplicates',
  'missing_email',
  'missing_phone',
  'invalid_email',
  'invalid_phone',
  'domain_mismatch',
  'missing_provenance',
  'pending_review',
  'rejected'
]);

const VALID_EXPORT_TYPES = new Set<ExportDatasetType>([
  'qualified',
  'all',
  'rejected',
  'pending_review',
  'qc_report',
  'processing_summary'
]);

export function createStage5Router(): Router {
  const router = Router();

  // ── Dashboard & Analytics ──────────────────────────────────────────────────
  router.get('/analytics/dashboard', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await getDashboardAnalytics(db));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to compute analytics' });
    }
  });

  // ── Quality Control ────────────────────────────────────────────────────────
  router.get('/qc/summary', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await getQualityControlSummary(db));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load QC summary' });
    }
  });

  router.get('/qc/report', async (req: Request, res: Response) => {
    try {
      const category = String(req.query.category || 'rejected') as QcReportCategory;
      if (!VALID_QC_CATEGORIES.has(category)) {
        res.status(400).json({ error: `Invalid QC category: ${category}` });
        return;
      }
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '25'), 10) || 25));
      const db = getDb();
      res.json(await getQualityControlReport(db, { category, page, pageSize }));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load QC report' });
    }
  });

  router.get('/qc/companies/:id/explanation', async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!id) {
        res.status(400).json({ error: 'Invalid company id' });
        return;
      }
      const db = getDb();
      const reEvaluate = req.query.reEvaluate === 'true';
      res.json(await getCompanyQualificationExplanation(db, id, reEvaluate));
    } catch (err: any) {
      res.status(404).json({ error: err?.message || 'Explanation not found' });
    }
  });

  // ── Persistent Job Queue ───────────────────────────────────────────────────
  router.post('/jobs', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { jobType, companyIds, limit, batchSize, concurrency, maxAttempts, config, dedupeKey } = req.body || {};
      if (!jobType || typeof jobType !== 'string') {
        res.status(400).json({ error: 'jobType is required' });
        return;
      }
      const job = await createJob(db, {
        jobType,
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number) : undefined,
        limit: limit ? Number(limit) : undefined,
        batchSize: batchSize ? Number(batchSize) : undefined,
        concurrency: concurrency ? Number(concurrency) : undefined,
        maxAttempts: maxAttempts ? Number(maxAttempts) : undefined,
        config,
        dedupeKey
      });
      res.status(201).json(job);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to create job' });
    }
  });

  router.post('/jobs/:id/start', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const job = await startJob(db, parseInt(req.params.id, 10));
      res.status(202).json(job);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to start job' });
    }
  });

  router.post('/jobs/:id/pause', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await pauseJob(db, parseInt(req.params.id, 10)));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to pause job' });
    }
  });

  router.post('/jobs/:id/resume', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const job = await resumeJob(db, parseInt(req.params.id, 10));
      res.status(202).json(job);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to resume job' });
    }
  });

  router.post('/jobs/:id/cancel', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await cancelJob(db, parseInt(req.params.id, 10)));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to cancel job' });
    }
  });

  router.post('/jobs/:id/retry-failed', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const job = await retryFailedBatches(db, parseInt(req.params.id, 10));
      res.status(202).json(job);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to retry failed batches' });
    }
  });

  router.get('/jobs', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(String(req.query.pageSize || '20'), 10) || 20));
      const jobType = (req.query.jobType as string | undefined) || undefined;
      res.json(await listJobs(db, { page, pageSize, jobType }));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list jobs' });
    }
  });

  router.get('/jobs/:id', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const details = await getJobDetails(db, parseInt(req.params.id, 10));
      if (!details) {
        res.status(404).json({ error: 'Job not found' });
        return;
      }
      res.json(details);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to get job details' });
    }
  });

  // ── Streaming Exports & Delivery Reports ───────────────────────────────────
  router.get('/exports/stream', async (req: Request, res: Response) => {
    try {
      const type = String(req.query.type || 'qualified') as ExportDatasetType;
      if (!VALID_EXPORT_TYPES.has(type)) {
        res.status(400).json({ error: `Invalid export type: ${type}` });
        return;
      }
      const format = req.query.format === 'json' ? 'json' : 'csv';
      const countryFilter = (req.query.countryFilter as string | undefined) || undefined;
      const industryFilter = (req.query.industryFilter as string | undefined) || undefined;

      const db = getDb();
      const ext = format === 'json' ? 'json' : 'csv';
      const filename = `tia_${type}_${new Date().toISOString().slice(0, 10)}.${ext}`;

      res.setHeader('Content-Type', format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

      await streamExportToWritable(db, res, { type, format, countryFilter, industryFilter });
      res.end();
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({ error: err?.message || 'Streaming export failed' });
      } else {
        res.end();
      }
    }
  });

  router.get('/exports/history', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(String(req.query.pageSize || '20'), 10) || 20));
      res.json(await listExportHistory(db, { page, pageSize }));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load export history' });
    }
  });

  return router;
}

