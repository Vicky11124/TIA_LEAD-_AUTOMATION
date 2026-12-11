import { Router, Request, Response } from 'express';
import { getDb } from '../db';
import {
  getTavilyDiscoveryStatus,
  listTavilyDiscoveryCompanies,
  listTavilyDiscoveryLogs,
  listWebsiteCandidates,
  previewWebsiteDiscovery,
  resolveWebsiteCandidate,
  runTavilyWebsiteDiscovery,
  runWebsiteDiscovery
} from '../discovery/website-discovery';
import {
  bulkApproveVerifiedCandidates,
  getVerificationSummary,
  requestVerificationStop,
  setAutoVerifySetting,
  verifyWebsiteCandidates
} from '../discovery/candidate-verifier';
import { testTavilyConnection } from '../discovery/tavily-search';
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
      const recommendedDecision = (req.query.recommendedDecision as string | undefined) || undefined;
      const companyId = req.query.companyId ? parseInt(String(req.query.companyId), 10) : undefined;
      res.json(await listWebsiteCandidates(db, { status, recommendedDecision, companyId, page, pageSize }));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list website candidates' });
    }
  });

  router.get('/discovery/candidates/verification-summary', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      res.json(await getVerificationSummary(db));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load verification summary' });
    }
  });

  router.patch('/discovery/verification/settings', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const autoVerifyEnabled = Boolean(req.body?.autoVerifyEnabled);
      const updated = await setAutoVerifySetting(db, autoVerifyEnabled);
      res.json({
        ...updated,
        summary: await getVerificationSummary(db)
      });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to update verification settings' });
    }
  });

  router.post('/discovery/candidates/verify', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const {
        candidateIds,
        companyIds,
        limit,
        applyAutoDecisions,
        authorizeOverwrite,
        reverifyAlreadyVerified
      } = req.body || {};

      const result = await verifyWebsiteCandidates(db, {
        candidateIds: Array.isArray(candidateIds) ? candidateIds.map(Number).filter(Boolean) : undefined,
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number).filter(Boolean) : undefined,
        limit: limit ? Math.min(50, Math.max(1, Number(limit))) : 25,
        applyAutoDecisions: Boolean(applyAutoDecisions),
        authorizeOverwrite: Boolean(authorizeOverwrite),
        reverifyAlreadyVerified: Boolean(reverifyAlreadyVerified)
      });

      res.json({
        ...result,
        summary: await getVerificationSummary(db)
      });
    } catch (err: any) {
      const msg = err?.message || 'Candidate verification failed';
      res.status(msg.includes('already in progress') ? 409 : 400).json({ error: msg });
    }
  });

  router.post('/discovery/candidates/verify/stop', (_req: Request, res: Response) => {
    res.json(requestVerificationStop());
  });

  router.post('/discovery/candidates/bulk-approve', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { candidateIds, reviewedBy, authorizeOverwrite } = req.body || {};
      const result = await bulkApproveVerifiedCandidates(db, {
        candidateIds: Array.isArray(candidateIds) ? candidateIds.map(Number).filter(Boolean) : undefined,
        reviewedBy: reviewedBy || 'operator_bulk',
        authorizeOverwrite: Boolean(authorizeOverwrite)
      });
      res.json({
        ...result,
        summary: await getVerificationSummary(db)
      });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Bulk approval failed' });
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
      res.json(
        await resolveWebsiteCandidate(
          db,
          id,
          action,
          req.body?.reviewedBy || 'operator',
          Boolean(req.body?.authorizeOverwrite)
        )
      );
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to resolve website candidate' });
    }
  });

  // ── Tavily Website Discovery ───────────────────────────────────────────────
  router.get('/discovery/tavily/status', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const filter = typeof req.query.filter === 'string' ? req.query.filter : undefined;
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(50, Math.max(1, parseInt(String(req.query.pageSize || '15'), 10) || 15));
      const [summary, companies, logs] = await Promise.all([
        getTavilyDiscoveryStatus(db),
        listTavilyDiscoveryCompanies(db, { filter, page, pageSize }),
        listTavilyDiscoveryLogs(db, { page: 1, pageSize: 15 })
      ]);
      res.json({ summary, companies, logs });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load Tavily discovery status' });
    }
  });

  router.post('/discovery/tavily/test', async (_req: Request, res: Response) => {
    try {
      const result = await testTavilyConnection();
      res.json(result);
    } catch (err: any) {
      const msg = err?.message || 'Tavily connection test failed';
      console.error(`[Tavily] Connection test error: ${msg}`);
      res.status(/HTTP 401|HTTP 403|not configured/i.test(msg) ? 400 : 502).json({ ok: false, error: msg });
    }
  });

  router.post('/discovery/tavily/run', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { companyIds, limit, forceRetry, minConfidence } = req.body || {};
      const result = await runTavilyWebsiteDiscovery(db, {
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number).filter(Boolean) : undefined,
        limit: limit ? Math.min(50, Math.max(1, Number(limit))) : 10,
        forceRetry: Boolean(forceRetry),
        minConfidence: minConfidence !== undefined ? Number(minConfidence) : undefined
      });
      res.json({
        ...result,
        summary: await getTavilyDiscoveryStatus(db)
      });
    } catch (err: any) {
      const msg = err?.message || 'Tavily discovery failed';
      console.error(`[Tavily] Discovery batch error: ${msg}`);
      res.status(400).json({ error: msg });
    }
  });

  router.post('/discovery/tavily/retry-failed', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { companyIds, limit, minConfidence } = req.body || {};
      const result = await runTavilyWebsiteDiscovery(db, {
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number).filter(Boolean) : undefined,
        limit: limit ? Math.min(50, Math.max(1, Number(limit))) : 10,
        retryFailed: true,
        forceRetry: true,
        minConfidence: minConfidence !== undefined ? Number(minConfidence) : undefined
      });
      res.json({
        ...result,
        summary: await getTavilyDiscoveryStatus(db)
      });
    } catch (err: any) {
      const msg = err?.message || 'Tavily retry failed';
      console.error(`[Tavily] Retry error: ${msg}`);
      res.status(400).json({ error: msg });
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

