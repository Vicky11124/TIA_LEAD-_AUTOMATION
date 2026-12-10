import { Router, Request, Response } from 'express';
import { getDb } from '../db';
import {
  getAllIntegrationStatuses,
  IntegrationProvider,
  pauseProvider,
  resumeProvider,
  updateProviderSettings
} from '../services/budget-controller';
import {
  APOLLO_SUPPORTED_ENDPOINTS,
  enrichCompaniesWithApollo
} from '../connectors/apollo-connector';
import { AiTaskType, runAiTask } from '../ai/ai-orchestrator';

const VALID_PROVIDERS = new Set<IntegrationProvider>(['apollo', 'gemini', 'groq', 'claude']);

export function createStage4Router(): Router {
  const router = Router();

  router.get('/integrations/status', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      const providers = await getAllIntegrationStatuses(db);
      res.json({
        providers,
        apolloSupportedEndpoints: APOLLO_SUPPORTED_ENDPOINTS
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to fetch integration status' });
    }
  });

  router.patch('/integrations/:provider/settings', async (req: Request, res: Response) => {
    try {
      const provider = req.params.provider as IntegrationProvider;
      if (!VALID_PROVIDERS.has(provider)) {
        res.status(400).json({ error: 'Invalid integration provider' });
        return;
      }
      const db = getDb();
      const updated = await updateProviderSettings(db, provider, req.body || {});
      res.json(updated);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to update settings' });
    }
  });

  router.post('/integrations/:provider/pause', async (req: Request, res: Response) => {
    try {
      const provider = req.params.provider as IntegrationProvider;
      if (!VALID_PROVIDERS.has(provider)) {
        res.status(400).json({ error: 'Invalid integration provider' });
        return;
      }
      const db = getDb();
      res.json(await pauseProvider(db, provider, req.body?.reason || 'Paused by operator'));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to pause provider' });
    }
  });

  router.post('/integrations/:provider/resume', async (req: Request, res: Response) => {
    try {
      const provider = req.params.provider as IntegrationProvider;
      if (!VALID_PROVIDERS.has(provider)) {
        res.status(400).json({ error: 'Invalid integration provider' });
        return;
      }
      const db = getDb();
      res.json(await resumeProvider(db, provider));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to resume provider' });
    }
  });

  router.get('/integrations/apollo/logs', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '25'), 10) || 25));
      const offset = (page - 1) * pageSize;

      const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM apollo_usage_logs`);
      const items = await db.all<any[]>(
        `SELECT l.*, b.name as company_name
         FROM apollo_usage_logs l
         LEFT JOIN businesses b ON b.id = l.company_id
         ORDER BY l.id DESC
         LIMIT ? OFFSET ?`,
        [pageSize, offset]
      );
      const total = totalRow?.total || 0;
      res.json({ items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load Apollo logs' });
    }
  });

  router.get('/integrations/ai/logs', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '25'), 10) || 25));
      const offset = (page - 1) * pageSize;

      const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM ai_usage_logs`);
      const items = await db.all<any[]>(
        `SELECT l.*, b.name as company_name
         FROM ai_usage_logs l
         LEFT JOIN businesses b ON b.id = l.company_id
         ORDER BY l.id DESC
         LIMIT ? OFFSET ?`,
        [pageSize, offset]
      );
      const total = totalRow?.total || 0;
      res.json({ items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load AI logs' });
    }
  });

  router.post('/apollo/enrich', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { companyIds, limit, includeDecisionMakers, forceReenrich, dryRun } = req.body || {};
      const result = await enrichCompaniesWithApollo(db, {
        companyIds: Array.isArray(companyIds) ? companyIds.map(Number) : undefined,
        limit: limit ? Number(limit) : 5,
        includeDecisionMakers: Boolean(includeDecisionMakers),
        forceReenrich: Boolean(forceReenrich),
        dryRun: dryRun !== undefined ? Boolean(dryRun) : undefined
      });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Apollo enrichment failed' });
    }
  });

  router.get('/companies/:id/contacts', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      if (!id) {
        res.status(400).json({ error: 'Invalid company id' });
        return;
      }
      const companyContacts = await db.all<any[]>(
        `SELECT * FROM contact_points WHERE company_id = ? ORDER BY id DESC`,
        [id]
      );
      const decisionMakers = await db.all<any[]>(
        `SELECT * FROM contacts WHERE company_id = ? ORDER BY id DESC`,
        [id]
      );
      res.json({ companyId: id, companyContacts, decisionMakers });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load company contacts' });
    }
  });

  router.post('/ai/classify', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { taskType, companyId, provider, payload, dryRun } = req.body || {};
      if (!taskType || !payload) {
        res.status(400).json({ error: 'taskType and payload are required' });
        return;
      }
      const result = await runAiTask(db, {
        taskType: taskType as AiTaskType,
        companyId: companyId ? Number(companyId) : undefined,
        provider,
        payload,
        dryRun: dryRun !== undefined ? Boolean(dryRun) : undefined
      });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'AI task failed' });
    }
  });

  return router;
}

