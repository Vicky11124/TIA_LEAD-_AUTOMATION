import { Router, Request, Response } from 'express';
import { getDb, isUniqueConstraintError } from '../db';
import { getAllowedImportDir, listAllowedImportFiles, resolveSafeImportPath } from '../utils/safe-path';
import {
  listCountries,
  setCountryEnabled,
  listIndustries,
  createIndustry,
  setIndustryEnabled,
  addIndustryMapping
} from '../services/taxonomy-service';
import {
  listSources,
  previewSourceImport,
  runSourceImport,
  listSourceImports
} from '../services/import-service';
import {
  listMergeReviews,
  resolveMergeReview,
  getCompanyProvenance
} from '../normalization/deduplicator';

export function createStage2Router(): Router {
  const router = Router();

  // ── Sources ────────────────────────────────────────────────────────────────
  router.get('/sources', async (_req: Request, res: Response) => {
    try {
      const db = getDb();
      const sources = await listSources(db);
      res.json({ items: sources });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list sources' });
    }
  });

  router.patch('/sources/:code', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { is_enabled } = req.body;
      const result = await db.run(
        `UPDATE data_sources SET is_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?`,
        [is_enabled ? 1 : 0, req.params.code]
      );
      if (!result.changes) {
        res.status(404).json({ error: 'Source not found' });
        return;
      }
      const sources = await listSources(db);
      res.json(sources.find((s) => s.code === req.params.code));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update source' });
    }
  });

  // ── Countries (Module K) ───────────────────────────────────────────────────
  router.get('/countries', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const items = await listCountries(db, {
        enabledOnly: req.query.enabledOnly === 'true',
        region: req.query.region as string | undefined,
        search: req.query.search as string | undefined
      });
      res.json({ items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list countries' });
    }
  });

  router.patch('/countries/:code', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const updated = await setCountryEnabled(db, req.params.code, Boolean(req.body.is_enabled));
      if (!updated) {
        res.status(404).json({ error: 'Country not found' });
        return;
      }
      res.json(updated);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update country' });
    }
  });

  // ── Industries & Mappings (Module K) ───────────────────────────────────────
  router.get('/industries', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const items = await listIndustries(db, {
        enabledOnly: req.query.enabledOnly === 'true',
        search: req.query.search as string | undefined
      });
      res.json({ items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list industries' });
    }
  });

  router.post('/industries', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { code, name, description, keywords, mappings } = req.body;
      if (!name || typeof name !== 'string') {
        res.status(400).json({ error: 'Industry name is required' });
        return;
      }
      const created = await createIndustry(db, { code, name, description, keywords, mappings });
      res.status(201).json(created);
    } catch (err: any) {
      const status = isUniqueConstraintError(err) ? 409 : 400;
      res.status(status).json({ error: err?.message || 'Failed to create industry' });
    }
  });

  router.patch('/industries/:code', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const updated = await setIndustryEnabled(db, req.params.code, Boolean(req.body.is_enabled));
      if (!updated) {
        res.status(404).json({ error: 'Industry not found' });
        return;
      }
      res.json(updated);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update industry' });
    }
  });

  router.post('/industries/:code/mappings', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { mappingType, sourcePattern, sourceLabel, priority } = req.body;
      const mapping = await addIndustryMapping(db, {
        industryCode: req.params.code,
        mappingType,
        sourcePattern,
        sourceLabel,
        priority
      });
      res.status(201).json(mapping);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to add mapping' });
    }
  });

  // ── Imports & Previews (Module A) ──────────────────────────────────────────
  router.get('/imports/files', async (_req: Request, res: Response) => {
    try {
      res.json({
        directory: getAllowedImportDir(),
        files: listAllowedImportFiles()
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list import files' });
    }
  });

  router.post('/imports/preview', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { sourceCode, filePath, rawContent, countryFilter, industryFilter, limit, cursor } = req.body;
      if (!sourceCode) {
        res.status(400).json({ error: 'sourceCode is required' });
        return;
      }
      if (!filePath && !rawContent) {
        res.status(400).json({ error: 'Either filePath or rawContent is required for preview' });
        return;
      }
      const safeFilePath = filePath ? resolveSafeImportPath(String(filePath)) : undefined;
      const result = await previewSourceImport(db, {
        sourceCode,
        filePath: safeFilePath,
        rawContent,
        countryFilter,
        industryFilter,
        limit: Number(limit) || 25,
        cursor
      });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Preview failed' });
    }
  });

  router.post('/imports/run', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const { sourceCode, filePath, rawContent, countryFilter, industryFilter, limit, batchSize, cursor } = req.body;
      if (!sourceCode) {
        res.status(400).json({ error: 'sourceCode is required' });
        return;
      }
      if (!filePath && !rawContent) {
        res.status(400).json({ error: 'Either filePath or rawContent is required for file/fixture import' });
        return;
      }
      const safeFilePath = filePath ? resolveSafeImportPath(String(filePath)) : undefined;
      const result = await runSourceImport(db, {
        sourceCode,
        filePath: safeFilePath,
        rawContent,
        countryFilter,
        industryFilter,
        limit: limit ? Number(limit) : undefined,
        batchSize: batchSize ? Number(batchSize) : undefined,
        cursor
      });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Import failed' });
    }
  });

  router.get('/imports', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(String(req.query.pageSize || '20'), 10) || 20));
      const data = await listSourceImports(db, { page, pageSize });
      res.json(data);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to fetch import history' });
    }
  });

  // ── Deduplication Review & Provenance (Module B) ───────────────────────────
  router.get('/dedup/reviews', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '25'), 10) || 25));
      const status = (req.query.status as string | undefined) || undefined;
      const data = await listMergeReviews(db, { status, page, pageSize });
      res.json(data);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to fetch merge reviews' });
    }
  });

  router.post('/dedup/reviews/:id/resolve', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      const action = req.body.action;
      if (!id || (action !== 'approve' && action !== 'reject')) {
        res.status(400).json({ error: 'Valid review id and action (approve|reject) required' });
        return;
      }
      const result = await resolveMergeReview(db, id, action, req.body.decidedBy || 'operator');
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to resolve merge review' });
    }
  });

  router.get('/companies/:id/provenance', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const id = parseInt(req.params.id, 10);
      if (!id) {
        res.status(400).json({ error: 'Invalid company id' });
        return;
      }
      const provenance = await getCompanyProvenance(db, id);
      if (!provenance) {
        res.status(404).json({ error: 'Company not found' });
        return;
      }
      res.json(provenance);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to fetch provenance' });
    }
  });

  // ── Paginated Companies Explorer ───────────────────────────────────────────
  router.get('/companies', async (req: Request, res: Response) => {
    try {
      const db = getDb();
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize || '50'), 10) || 50));
      const offset = (page - 1) * pageSize;

      const conds: string[] = [];
      const params: any[] = [];

      if (req.query.includeDuplicates !== 'true') {
        conds.push('COALESCE(is_duplicate, 0) = 0');
      }
      if (req.query.country) {
        conds.push('(country_code = ? OR LOWER(country) = ?)');
        params.push(String(req.query.country).toUpperCase(), String(req.query.country).toLowerCase());
      }
      if (req.query.industry) {
        conds.push('LOWER(COALESCE(industry_normalized, \'\')) = ?');
        params.push(String(req.query.industry).toLowerCase());
      }
      if (req.query.source) {
        conds.push('LOWER(COALESCE(source, \'\')) = ?');
        params.push(String(req.query.source).toLowerCase());
      }
      if (req.query.q) {
        const q = `%${String(req.query.q).trim()}%`;
        conds.push('(LOWER(name) LIKE LOWER(?) OR LOWER(COALESCE(domain, \'\')) LIKE LOWER(?) OR LOWER(COALESCE(registration_number, \'\')) LIKE LOWER(?) OR LOWER(COALESCE(city, \'\')) LIKE LOWER(?))');
        params.push(q, q, q, q);
      }

      const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
      const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM businesses ${where}`, params);
      const items = await db.all<any[]>(
        `SELECT * FROM businesses ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      );

      const total = totalRow?.total || 0;
      res.json({
        items,
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize))
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list companies' });
    }
  });

  return router;
}

