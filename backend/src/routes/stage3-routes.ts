import { Router, Request, Response } from 'express';
import { getDb } from '../db';
import {
  listWebsiteCandidates,
  previewWebsiteDiscovery,
  resolveWebsiteCandidate,
  runWebsiteDiscovery
} from '../discovery/website-discovery';
import {
  cancelCrawlJob,
  listCrawlJobs,
  listCrawlPages,
  pauseCrawlJob,
  resumeCrawlJob,
  startCrawlJob
} from '../crawler/controlled-crawler';
import {
  evaluateQualificationBatch,
  listContactCandidates,
  listQualificationResults,
  resolveContactCandidate
} from '../services/validation-qualification';

export function createStage3Router(): Router {
  const router = Router();

  // ── Website Discovery (Module C) ───────────────────────────────────────────
  router.get('/discovery/candidates', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '25'), 10) || 25));
      const status = (req.query.status as string | undefined) || undefined;
      const companyId = req.query.companyId ? parseInt(String(req.query.companyId), 10) : undefined;
      res.json(await listWebsiteCandidates(db, { status, companyId, page, pageSize }));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list website candidates' });
    }
  });

  router.post('/discovery/preview', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { companyIds, limit } = req.body || {};
      const items = await previewWebsiteDiscovery(db, {
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number) : undefined,
        limit: limit ? Number(limit) : 25
      });
      res.json({ items });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Discovery preview failed' });
    }
  });

  router.post('/discovery/run', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { companyIds, limit } = req.body || {};
      const items = await runWebsiteDiscovery(db, {
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number) : undefined,
        limit: limit ? Number(limit) : 25
      });
      res.json({ items });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Discovery failed' });
    }
  });

  router.post('/discovery/candidates/:id/resolve', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      const action = req.body?.action;
      if (!id || (action !== 'approve' && action !== 'reject')) {
        res.status(400).json({ error: 'Valid candidate id and action (approve|reject) required' });
        return;
      }
      res.json(await resolveWebsiteCandidate(db, id, action, req.body?.reviewedBy || 'operator'));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to resolve website candidate' });
    }
  });

  // ── Controlled Crawler (Module C) ──────────────────────────────────────────
  router.post('/crawl/start', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { companyIds, limit, config } = req.body || {};
      const job = await startCrawlJob(db, {
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number) : undefined,
        limit: limit ? Number(limit) : 10,
        config
      });
      res.json(job);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to start crawl job' });
    }
  });

  router.post('/crawl/jobs/:id/pause', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await pauseCrawlJob(db, parseInt(req.params.id, 10)));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to pause job' });
    }
  });

  router.post('/crawl/jobs/:id/resume', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await resumeCrawlJob(db, parseInt(req.params.id, 10)));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to resume job' });
    }
  });

  router.post('/crawl/jobs/:id/cancel', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await cancelCrawlJob(db, parseInt(req.params.id, 10)));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to cancel job' });
    }
  });

  router.get('/crawl/jobs', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(String(req.query.pageSize || '20'), 10) || 20));
      res.json(await listCrawlJobs(db, { page, pageSize }));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list crawl jobs' });
    }
  });

  router.get('/crawl/jobs/:id/pages', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '30'), 10) || 30));
      const status = (req.query.status as string | undefined) || undefined;
      res.json(await listCrawlPages(db, id, { page, pageSize, status }));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list crawl pages' });
    }
  });

  // ── Contacts & Qualification (Module E) ────────────────────────────────────
  router.get('/contacts/candidates', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '25'), 10) || 25));
      res.json(
        await listContactCandidates(db, {
          companyId: req.query.companyId ? parseInt(String(req.query.companyId), 10) : undefined,
          pointType: (req.query.pointType as string | undefined) || undefined,
          reviewStatus: (req.query.reviewStatus as string | undefined) || undefined,
          emailClass: (req.query.emailClass as string | undefined) || undefined,
          page,
          pageSize
        })
      );
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list contact candidates' });
    }
  });

  router.post('/contacts/candidates/:id/resolve', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      const action = req.body?.action;
      if (!id || (action !== 'accept' && action !== 'reject')) {
        res.status(400).json({ error: 'Valid contact candidate id and action (accept|reject) required' });
        return;
      }
      res.json(await resolveContactCandidate(db, id, action));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to resolve contact candidate' });
    }
  });

  router.post('/qualification/evaluate', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { companyIds, limit, checkMx } = req.body || {};
      const items = await evaluateQualificationBatch(db, {
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number) : undefined,
        limit: limit ? Number(limit) : 50,
        checkMx: Boolean(checkMx)
      });
      res.json({ items });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Qualification evaluation failed' });
    }
  });

  router.get('/qualification/results', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '25'), 10) || 25));
      res.json(
        await listQualificationResults(db, {
          status: (req.query.status as string | undefined) || undefined,
          missingOnly: req.query.missingOnly === 'true',
          page,
          pageSize
        })
      );
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list qualification results' });
    }
  });

  return router;
}

