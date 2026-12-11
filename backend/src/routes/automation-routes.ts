import { Router, Request, Response } from 'express';
import { getDb } from '../db';
import { resolveSafeImportPath } from '../utils/safe-path';
import {
  getAutomationSettings,
  updateAutomationSettings,
  listSourceSchedules,
  updateSourceSchedule,
  checkSourceReleaseStatus,
  runDailyExportSnapshot,
  tickScheduler,
  getAutomationOverview
} from '../services/source-scheduler';
import {
  runEndToEndPipeline,
  pausePipelineRun,
  resumePipelineRun,
  cancelPipelineRun,
  retryPipelineRun,
  listPipelineRuns
} from '../services/automation-pipeline';

export function createAutomationRouter(): Router {
  const router = Router();

  // ── Overview ───────────────────────────────────────────────────────────────
  router.get('/automation/overview', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const overview = await getAutomationOverview(db, page);
      res.json(overview);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load automation overview' });
    }
  });

  // ── Global Automation Settings ─────────────────────────────────────────────
  router.get('/automation/settings', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await getAutomationSettings(db));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to read automation settings' });
    }
  });

  router.patch('/automation/settings', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const updated = await updateAutomationSettings(db, req.body || {});
      res.json(updated);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update automation settings' });
    }
  });

  // ── Source Schedules ───────────────────────────────────────────────────────
  router.get('/automation/schedules', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json({ items: await listSourceSchedules(db) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list source schedules' });
    }
  });

  router.patch('/automation/schedules/:sourceCode', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const body = { ...(req.body || {}) };
      if (typeof body.file_path === 'string' && body.file_path.trim().length > 0) {
        body.file_path = resolveSafeImportPath(body.file_path);
      } else if (body.file_path === '') {
        body.file_path = null;
      }
      const updated = await updateSourceSchedule(db, req.params.sourceCode, body);
      res.json(updated);
    } catch (err: any) {
      const msg = err?.message || 'Failed to update schedule';
      const status = msg.includes('not found') ? 404 : msg.includes('Access denied') ? 403 : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.post('/automation/schedules/:sourceCode/check-release', async (req: Request, res: Response) => {
    const sourceCode = String(req.params.sourceCode || '').trim();
    if (!sourceCode) {
      res.status(400).json({ error: 'sourceCode parameter is required' });
      return;
    }
    try {
      const db = getDb();
      const result = await checkSourceReleaseStatus(db, sourceCode, {
        stacCatalogUrl: typeof req.body?.stacCatalogUrl === 'string' ? req.body.stacCatalogUrl : undefined
      });
      res.json(result);
    } catch (err: any) {
      const msg = err?.message || 'Failed to check release';
      console.error(`[Automation] Release check failed for "${sourceCode}": ${msg}`);
      const status = msg.includes('not found') ? 404 : /ENOTFOUND|ECONN|ETIMEDOUT|timeout|status code/i.test(msg) ? 502 : 400;
      res.status(status).json({ error: msg });
    }
  });

  // ── End-to-End Pipeline Runs ───────────────────────────────────────────────
  router.get('/automation/runs', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(String(req.query.pageSize || '20'), 10) || 20));
      res.json(await listPipelineRuns(db, { page, pageSize }));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list pipeline runs' });
    }
  });

  router.post('/automation/runs', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const {
        sourceCode,
        filePath,
        rawContent,
        countryFilter,
        industryFilter,
        limit,
        dryRun,
        forceImport,
        releaseId,
        categories,
        cursor,
        apiQuery,
        autoDiscover,
        autoCrawl,
        autoQualify,
        checkMx,
        batchSize,
        concurrency
      } = req.body || {};

      if (!sourceCode || typeof sourceCode !== 'string') {
        res.status(400).json({ error: 'sourceCode is required' });
        return;
      }

      const safePath =
        typeof filePath === 'string' && filePath.trim().length > 0
          ? resolveSafeImportPath(filePath)
          : undefined;

      const result = await runEndToEndPipeline(db, {
        sourceCode,
        filePath: safePath,
        rawContent: typeof rawContent === 'string' ? rawContent : undefined,
        countryFilter,
        industryFilter,
        limit: limit !== undefined ? Math.min(10000, Math.max(1, Number(limit))) : undefined,
        dryRun: dryRun !== undefined ? Boolean(dryRun) : true,
        forceImport: Boolean(forceImport),
        releaseId,
        categories: Array.isArray(categories) ? categories : undefined,
        cursor: typeof cursor === 'string' ? cursor : undefined,
        apiQuery: apiQuery && typeof apiQuery === 'object' ? apiQuery : undefined,
        autoDiscover: autoDiscover !== undefined ? Boolean(autoDiscover) : undefined,
        autoCrawl: autoCrawl !== undefined ? Boolean(autoCrawl) : undefined,
        autoQualify: autoQualify !== undefined ? Boolean(autoQualify) : undefined,
        checkMx: checkMx !== undefined ? Boolean(checkMx) : false,
        batchSize: batchSize !== undefined ? Number(batchSize) : undefined,
        concurrency: concurrency !== undefined ? Number(concurrency) : undefined
      });
      res.json(result);
    } catch (err: any) {
      const msg = err?.message || 'Failed to run pipeline';
      const status = msg.includes('Access denied')
        ? 403
        : msg.includes('Duplicate job')
        ? 409
        : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.post('/automation/runs/:id/pause', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      res.json(await pausePipelineRun(db, id));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to pause run' });
    }
  });

  router.post('/automation/runs/:id/resume', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      res.json(await resumePipelineRun(db, id));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to resume run' });
    }
  });

  router.post('/automation/runs/:id/retry', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      res.json(await retryPipelineRun(db, id));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to retry run' });
    }
  });

  router.post('/automation/runs/:id/cancel', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      res.json(await cancelPipelineRun(db, id));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to cancel run' });
    }
  });

  // ── Scheduler Tick & Daily Export ──────────────────────────────────────────
  router.post('/automation/tick', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await tickScheduler(db));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Scheduler tick failed' });
    }
  });

  router.post('/automation/daily-export/run', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await runDailyExportSnapshot(db));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Daily export failed' });
    }
  });

  return router;
}

