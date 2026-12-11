import express, { Request, Response } from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'path';
import fs from 'fs';
import {
  initializeDb,
  getDb,
  getDbStatus,
  closeDb,
  resolveDataDir,
  resolveExportsDir,
  resolveBackupsDir,
  sqlNowMinusHours,
  withDbTransaction
} from './db';
import { collectFromGooglePlacesApi } from './collectors/google-places-api';
import { collectFromGoogleMaps } from './collectors/google-maps';
import { collectFromDirectories } from './collectors/directories';
import { collectFromFacebook } from './collectors/facebook';
import { collectFromGoogleSearch } from './collectors/google-search';
import { analyzeWebsite } from './analyzers/website-analyzer';
import { extractEmail } from './analyzers/email-extractor';
import { scoreBusinesses, sortByLeadScore } from './scoring/lead-scorer';
import { getExcelFileBuffer } from './export/excel-export';
import { getUsageStats, checkJobLimit } from './services/api-limiter';
import { createStage2Router } from './routes/stage2-routes';
import { createStage3Router } from './routes/stage3-routes';
import { createStage4Router } from './routes/stage4-routes';
import { createStage5Router } from './routes/stage5-routes';
import { createAutomationRouter } from './routes/automation-routes';
import { recoverInterruptedJobs } from './services/job-queue';
import { startSchedulerLoop, stopSchedulerLoop } from './services/source-scheduler';
import { Business, ScrapingRequest, ScraperProgress } from './types';

// Load .env variables
function loadEnv() {
  const possiblePaths = [
    path.join(process.cwd(), '.env'),
    path.join(process.cwd(), '../.env'),
    path.join(__dirname, '../.env'),
    path.join(__dirname, '../../.env')
  ];
  for (const envPath of possiblePaths) {
    if (fs.existsSync(envPath)) {
      const lines = fs.readFileSync(envPath, 'utf8').split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          const key = trimmed.substring(0, eqIdx).trim();
          const value = trimmed.substring(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
          process.env[key] = value;
        }
      }
      break;
    }
  }
}

loadEnv();

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server });

app.use(cors());
app.use(express.json({ limit: '10mb' }));

const frontendBuildPath = path.join(__dirname, '../../frontend/build');
app.use(
  express.static(frontendBuildPath, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      }
    }
  })
);

const activeConnections: Set<WebSocket> = new Set();

function broadcastProgress(progress: ScraperProgress) {
  console.log(`[Scraper Progress] ${progress.status} (found: ${progress.businesses_found}, percent: ${progress.percent_complete ?? 0}%, eta: ${progress.estimated_seconds_remaining ?? 0}s)`);
  activeConnections.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(progress));
  });
}

wss.on('connection', (ws: WebSocket) => {
  activeConnections.add(ws);
  ws.on('close', () => activeConnections.delete(ws));
  ws.on('error', (error) => { console.error('WebSocket error:', error); activeConnections.delete(ws); });
});

// ─── Routes ────────────────────────────────────────────────────────────────────

const healthHandler = async (_req: Request, res: Response) => {
  try {
    const db = getDb();
    const dbStatus = await getDbStatus();
    const countRow = await db.get<{ count: number }>('SELECT COUNT(*) as count FROM businesses');
    res.json({
      status: 'ok',
      dialect: dbStatus.dialect,
      journal_mode: dbStatus.journal_mode,
      migration_version: dbStatus.migrations.length > 0 ? dbStatus.migrations[dbStatus.migrations.length - 1].version : 0,
      migrations_applied: dbStatus.migrations.length,
      businesses_count: countRow?.count ?? 0,
      db_path: dbStatus.path,
      data_dir: resolveDataDir(),
      exports_dir: resolveExportsDir(),
      backups_dir: resolveBackupsDir()
    });
  } catch (error) {
    res.status(500).json({ status: 'error', error: error instanceof Error ? error.message : 'Health check failed' });
  }
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

app.get('/api/businesses', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const sortBy = req.query.sortBy as string || 'lead_score';
    const filterEmail = req.query.filterEmail === 'true';
    const filterWebsite = req.query.filterWebsite === 'true';
    const filterPhone = req.query.filterPhone === 'true';

    const conditions: string[] = [];
    if (filterEmail) conditions.push("email IS NOT NULL AND email != ''");
    if (filterWebsite) conditions.push("website IS NOT NULL AND website != ''");
    if (filterPhone) conditions.push("phone IS NOT NULL AND phone != ''");

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const orderMap: Record<string, string> = { lead_score: 'lead_score DESC', name: 'name ASC', rating: 'rating DESC' };
    const order = orderMap[sortBy] || 'lead_score DESC';
    const limit = Math.min(5000, Math.max(1, parseInt(String(req.query.limit || '1000'), 10) || 1000));
    const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);

    const businesses = await db.all(`SELECT * FROM businesses ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, [limit, offset]);
    res.json(businesses);
  } catch (error) {
    console.error('Error fetching businesses:', error);
    res.status(500).json({ error: 'Failed to fetch businesses' });
  }
});

app.get('/api/businesses/search', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const q = req.query.q as string;
    if (!q) { res.status(400).json({ error: 'Search query required' }); return; }
    const businesses = await db.all(
      `SELECT * FROM businesses WHERE LOWER(COALESCE(name, '')) LIKE LOWER(?) OR LOWER(COALESCE(city, '')) LIKE LOWER(?) OR LOWER(COALESCE(category, '')) LIKE LOWER(?) ORDER BY lead_score DESC LIMIT 100`,
      [`%${q}%`, `%${q}%`, `%${q}%`]
    );
    res.json(businesses);
  } catch (error) {
    res.status(500).json({ error: 'Search failed' });
  }
});

app.get('/api/history', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const history = await db.all(`SELECT * FROM search_history ORDER BY ran_at DESC LIMIT 10`);
    res.json(history);
  } catch (error) {
    res.status(500).json({ error: 'Failed to load history' });
  }
});

app.get('/api/usage', async (_req: Request, res: Response) => {
  try {
    const stats = await getUsageStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch API usage statistics' });
  }
});

app.post('/api/check-limit', async (req: Request, res: Response) => {
  try {
    const { num_results } = req.body;
    const checkResult = await checkJobLimit(Number(num_results) || 50);
    res.json(checkResult);
  } catch (error) {
    res.status(500).json({ error: 'Failed to check API limits' });
  }
});

app.post('/api/scrape', async (req: Request, res: Response) => {
  const scrapingRequest: ScrapingRequest = req.body;
  if (!scrapingRequest.keyword || !scrapingRequest.location) {
    res.status(400).json({ error: 'Keyword and location required' }); return;
  }

  const limitCheck = await checkJobLimit(scrapingRequest.num_results || 50);
  if (!limitCheck.allowed) {
    res.status(429).json({ error: limitCheck.reason || 'Job blocked by safety limits' });
    return;
  }

  res.json({ status: 'Scraping started' });

  try {
    const db = getDb();
    await db.run(
      `INSERT INTO search_history (keyword, location, num_results, sources) VALUES (?, ?, ?, ?)`,
      [scrapingRequest.keyword, scrapingRequest.location, scrapingRequest.num_results, JSON.stringify(scrapingRequest.sources)]
    );
  } catch { /* non-critical */ }

  runScraper(scrapingRequest);
});

app.get('/api/export/excel', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const filterEmail = req.query.filterEmail === 'true';
    const filterWebsite = req.query.filterWebsite === 'true';
    const conditions: string[] = [];
    if (filterEmail) conditions.push("email IS NOT NULL AND email != ''");
    if (filterWebsite) conditions.push("website IS NOT NULL AND website != ''");
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const businesses = await db.all(`SELECT * FROM businesses ${where} ORDER BY lead_score DESC`);
    const buffer = getExcelFileBuffer(businesses);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="leads.xlsx"');
    res.send(buffer);
  } catch (error) {
    res.status(500).json({ error: 'Export failed' });
  }
});

app.get('/api/export/csv', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    const filterEmail = req.query.filterEmail === 'true';
    const filterWebsite = req.query.filterWebsite === 'true';
    const conditions: string[] = [];
    if (filterEmail) conditions.push("email IS NOT NULL AND email != ''");
    if (filterWebsite) conditions.push("website IS NOT NULL AND website != ''");
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const businesses = await db.all(`SELECT * FROM businesses ${where} ORDER BY lead_score DESC`);

    const headers = ['Name','Category','Description','Phone','Email','Website','Address','City','State','ZIP','Country','Rating','Reviews','HTTPS','Load Time','Mobile','UI Score','Perf Score','SEO Score','Lead Score','Source','Google Maps URL'];
    const rows = businesses.map((b: any) => [
      `"${(b.name||'').replace(/"/g,'""')}"`,
      `"${(b.category||'').replace(/"/g,'""')}"`,
      `"${(b.description||'').replace(/"/g,'""')}"`,
      `"${(b.phone||'').replace(/"/g,'""')}"`,
      `"${(b.email||'').replace(/"/g,'""')}"`,
      `"${(b.website||'').replace(/"/g,'""')}"`,
      `"${(b.address||'').replace(/"/g,'""')}"`,
      `"${(b.city||'').replace(/"/g,'""')}"`,
      `"${(b.state||'').replace(/"/g,'""')}"`,
      `"${(b.zip||'').replace(/"/g,'""')}"`,
      `"${(b.country||'').replace(/"/g,'""')}"`,
      b.rating||'',
      b.review_count||'',
      b.https_enabled ? 'Yes' : (b.https_enabled === false ? 'No' : ''),
      b.load_time_ms||'',
      b.mobile_friendly ? 'Yes' : (b.mobile_friendly === false ? 'No' : ''),
      b.ui_score||'',
      b.performance_score||'',
      b.seo_score||'',
      b.lead_score||'',
      `"${(b.source||'').replace(/"/g,'""')}"`,
      `"${(b.google_maps_url||'').replace(/"/g,'""')}"`
    ].join(','));

    const csv = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="leads.csv"');
    res.send(csv);
  } catch (error) {
    res.status(500).json({ error: 'CSV export failed' });
  }
});

app.post('/api/clear', async (req: Request, res: Response) => {
  try {
    const db = getDb();
    await withDbTransaction(db, async (tx) => {
      await tx.run('DELETE FROM verification_logs');
      await tx.run('DELETE FROM merge_decisions');
      await tx.run('DELETE FROM crawl_pages');
      await tx.run('DELETE FROM crawl_jobs');
      await tx.run('DELETE FROM website_discovery_logs');
      await tx.run('DELETE FROM website_candidates');
      await tx.run('DELETE FROM apollo_usage_logs');
      await tx.run('DELETE FROM enrichment_jobs');
      await tx.run('DELETE FROM contact_points');
      await tx.run('DELETE FROM contacts');
      await tx.run('DELETE FROM source_records');
      await tx.run('DELETE FROM businesses');
      await tx.run('DELETE FROM google_places_cache');
    });
    res.json({ status: 'cleared' });
  } catch (error) {
    res.status(500).json({ error: 'Clear failed' });
  }
});

// Stage 2, Stage 3, Stage 4 & Stage 5 Routes
app.use('/api', createStage2Router());
app.use('/api', createStage3Router());
app.use('/api', createStage4Router());
app.use('/api', createStage5Router());
app.use('/api', createAutomationRouter());

// Fallback index.html for SPA routing
app.get('*', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(frontendBuildPath, 'index.html'), (err) => {
    if (err) res.status(404).json({ error: 'Frontend build not found. Run npm run build in frontend.' });
  });
});

// ─── Scraper ───────────────────────────────────────────────────────────────────
// ─── Scraper Execution Engine ──────────────────────────────────────────────────

async function runScraper(scrapingRequest: ScrapingRequest) {
  const startTime = Date.now();
  const targetResults = Math.max(1, scrapingRequest.num_results);

  function sendProgress(
    status: string,
    percentComplete: number,
    businessesFound: number = 0,
    websitesAnalyzed: number = 0,
    emailsFound: number = 0
  ) {
    const elapsedSeconds = Math.round((Date.now() - startTime) / 1000);
    const percent = Math.min(99, Math.max(1, Math.round(percentComplete)));

    let estRemaining = 0;
    if (percent > 4) {
      const totalEstSeconds = (elapsedSeconds / (percent / 100));
      estRemaining = Math.max(1, Math.round(totalEstSeconds - elapsedSeconds));
    } else {
      const baselineEst = Math.round(targetResults * 0.5 + 4);
      estRemaining = Math.max(1, baselineEst - elapsedSeconds);
    }

    broadcastProgress({
      type: 'progress',
      status,
      businesses_found: businessesFound,
      websites_analyzed: websitesAnalyzed,
      emails_found: emailsFound,
      percent_complete: percent,
      estimated_seconds_remaining: estRemaining,
      elapsed_seconds: elapsedSeconds
    });
  }

  try {
    const db = getDb();
    let allBusinesses: Business[] = [];

    sendProgress(`Initializing scrape for "${scrapingRequest.keyword}" in ${scrapingRequest.location}...`, 2, 0, 0, 0);

    // 1. Primary Discovery: Google Places API (New) or Google Maps browser fallback
    const hasGoogleKey = !!(process.env.GOOGLE_MAPS_API_KEY || '').trim() &&
      process.env.GOOGLE_MAPS_API_KEY?.trim() !== 'your_google_maps_api_key_here';
    const wantsGoogle = scrapingRequest.sources.includes('google-maps') ||
      scrapingRequest.sources.includes('google-places-api') ||
      scrapingRequest.sources.length === 0;

    if (wantsGoogle && hasGoogleKey) {
      sendProgress('Searching Google Places API (New)...', 10, 0, 0, 0);
      try {
        const placesBusinesses = await collectFromGooglePlacesApi(
          scrapingRequest.keyword,
          scrapingRequest.location,
          scrapingRequest.num_results,
          (msg) => sendProgress(msg, 35, allBusinesses.length, 0, 0)
        );
        allBusinesses.push(...placesBusinesses);
      } catch (err: any) {
        sendProgress(`Google Places API notice: ${err.message}. Falling back to browser scraper...`, 20, 0, 0, 0);
        const fallbackMaps = await collectFromGoogleMaps(
          scrapingRequest.keyword,
          scrapingRequest.location,
          scrapingRequest.num_results,
          (msg) => sendProgress(msg, 35, allBusinesses.length, 0, 0)
        );
        allBusinesses.push(...fallbackMaps);
      }
    } else if (wantsGoogle) {
      // Fallback if no Google API key
      sendProgress('No Google API key detected. Running Playwright browser discovery...', 10, 0, 0, 0);
      const googleBusinesses = await collectFromGoogleMaps(
        scrapingRequest.keyword,
        scrapingRequest.location,
        scrapingRequest.num_results,
        (msg) => {
          const currentCount = allBusinesses.length;
          const mapPercent = Math.min(42, 5 + Math.round((currentCount / targetResults) * 37));
          sendProgress(msg, mapPercent, currentCount, 0, 0);
        }
      );
      allBusinesses.push(...googleBusinesses);
    }

    // 2. Directories (Yelp & YellowPages - optional secondary source)
    if (scrapingRequest.sources.includes('directories') && allBusinesses.length < targetResults) {
      sendProgress('Checking Yelp & directory listings...', 43, allBusinesses.length, 0, 0);
      const dirBusinesses = await collectFromDirectories(
        scrapingRequest.keyword,
        scrapingRequest.location,
        targetResults - allBusinesses.length,
        (msg) => {
          const currentCount = allBusinesses.length;
          const dirPercent = Math.min(50, 43 + Math.round((currentCount / targetResults) * 7));
          sendProgress(msg, dirPercent, currentCount, 0, 0);
        }
      );
      allBusinesses.push(...dirBusinesses);
    }

    // 3. Facebook Pages (optional secondary source)
    if (scrapingRequest.sources.includes('facebook') && allBusinesses.length < targetResults) {
      sendProgress('Searching Facebook business pages...', 51, allBusinesses.length, 0, 0);
      const fbBusinesses = await collectFromFacebook(
        scrapingRequest.keyword,
        scrapingRequest.location,
        Math.ceil(targetResults / 4),
        (msg) => sendProgress(msg, 53, allBusinesses.length, 0, 0)
      );
      allBusinesses.push(...fbBusinesses);
    }

    // 4. Web search fallback if needed
    if (allBusinesses.length < targetResults) {
      sendProgress('Running web search supplement...', 54, allBusinesses.length, 0, 0);
      const webBusinesses = await collectFromGoogleSearch(
        scrapingRequest.keyword,
        scrapingRequest.location,
        targetResults - allBusinesses.length,
        (msg) => sendProgress(msg, 57, allBusinesses.length, 0, 0)
      );
      allBusinesses.push(...webBusinesses);
    }

    sendProgress(`Discovered ${allBusinesses.length} total leads. Deduplicating...`, 58, allBusinesses.length, 0, 0);

    // 5. Deduplicate businesses
    allBusinesses = deduplicateBusinesses(allBusinesses);

    // 6. Filter: phone mandatory
    const beforeFilter = allBusinesses.length;
    allBusinesses = allBusinesses.filter(b => b.phone && b.phone.trim().length > 0);
    const dropped = beforeFilter - allBusinesses.length;
    if (dropped > 0) {
      sendProgress(`Filtered ${dropped} leads without phone numbers. ${allBusinesses.length} remain.`, 60, allBusinesses.length, 0, 0);
    }

    // 7. Check local DB for already fully analyzed leads (duplicate protection)
    const toAnalyze: Business[] = [];
    const alreadyInDb: Business[] = [];
    for (const b of allBusinesses) {
      let existing: any = null;
      if (b.google_place_id) {
        existing = await db.get(`SELECT * FROM businesses WHERE google_place_id = ?`, [b.google_place_id]);
      }
      if (!existing) {
        existing = await db.get(
          `SELECT * FROM businesses WHERE LOWER(name) = LOWER(?) AND LOWER(COALESCE(phone,'')) = LOWER(COALESCE(?,''))`,
          [b.name, b.phone || '']
        );
      }
      if (existing && existing.lead_score) {
        alreadyInDb.push({ ...b, ...existing });
      } else {
        toAnalyze.push(b);
      }
    }

    if (alreadyInDb.length > 0) {
      sendProgress(`${alreadyInDb.length} leads reused from local DB. Analyzing ${toAnalyze.length} new websites...`, 62, allBusinesses.length, 0, 0);
    }

    // 8. Controlled Concurrency Website Analysis
    let emailsFound = 0;
    let websitesAnalyzed = 0;
    const concurrencyLimit = Math.max(1, parseInt(process.env.WEBSITE_ANALYSIS_CONCURRENCY || '5', 10));
    const totalToAnalyze = toAnalyze.filter(b => b.website).length || 1;

    sendProgress(`Analyzing ${totalToAnalyze} websites with concurrency = ${concurrencyLimit}...`, 64, allBusinesses.length, 0, 0);

    for (let i = 0; i < toAnalyze.length; i += concurrencyLimit) {
      const batch = toAnalyze.slice(i, i + concurrencyLimit);
      await Promise.all(batch.map(async (business) => {
        if (!business.website) return;

        const cached = await db.get(
          `SELECT * FROM website_cache WHERE url = ? AND analyzed_at > ${sqlNowMinusHours(db.dialect, 24)}`,
          [business.website]
        ).catch(() => null);

        if (cached) {
          business.https_enabled = cached.https_enabled;
          business.load_time_ms = cached.load_time_ms;
          business.mobile_friendly = cached.mobile_friendly;
          business.ui_score = cached.ui_score;
          business.performance_score = cached.performance_score;
          business.seo_score = cached.seo_score;
          websitesAnalyzed++;
        } else {
          const [analysis, email] = await Promise.all([
            analyzeWebsite(business.website),
            extractEmail(business.website)
          ]);
          if (analysis) {
            business.https_enabled = analysis.https_enabled;
            business.load_time_ms = analysis.load_time_ms;
            business.mobile_friendly = analysis.mobile_friendly;
            business.ui_score = analysis.ui_score;
            business.performance_score = analysis.performance_score;
            business.seo_score = analysis.seo_score;
            websitesAnalyzed++;
            await db.run(
              `INSERT INTO website_cache (url, https_enabled, load_time_ms, mobile_friendly, ui_score, performance_score, seo_score, analyzed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(url) DO UPDATE SET
                 https_enabled = excluded.https_enabled,
                 load_time_ms = excluded.load_time_ms,
                 mobile_friendly = excluded.mobile_friendly,
                 ui_score = excluded.ui_score,
                 performance_score = excluded.performance_score,
                 seo_score = excluded.seo_score,
                 analyzed_at = CURRENT_TIMESTAMP`,
              [business.website, Boolean(analysis.https_enabled), analysis.load_time_ms, Boolean(analysis.mobile_friendly), analysis.ui_score, analysis.performance_score, analysis.seo_score]
            ).catch(() => {});
          }
          if (email) { business.email = email; emailsFound++; }
        }
      }));

      const doneCount = Math.min(i + concurrencyLimit, toAnalyze.length);
      const analysisPercent = Math.min(94, 64 + Math.round((doneCount / Math.max(1, toAnalyze.length)) * 30));
      sendProgress(`Analyzed ${doneCount}/${toAnalyze.length} websites...`, analysisPercent, allBusinesses.length, websitesAnalyzed, emailsFound);
    }

    const finalBusinesses = [...toAnalyze, ...alreadyInDb];

    // 9. Score
    // 9. Calculate Lead Scores
    sendProgress('Calculating lead scores...', 96, finalBusinesses.length, websitesAnalyzed, emailsFound);
    const scoredBusinesses = scoreBusinesses(finalBusinesses);
    const sortedBusinesses = sortByLeadScore(scoredBusinesses);

    // 10. Save to database
    // 10. Save to SQLite Database
    sendProgress('Saving to database...', 98, finalBusinesses.length, websitesAnalyzed, emailsFound);
    for (const business of sortedBusinesses) {
      await saveBusinessToDb(db, business);
    }

    const totalElapsed = Math.round((Date.now() - startTime) / 1000);
    broadcastProgress({
      type: 'complete',
      status: `Scraping complete! Discovered ${sortedBusinesses.length} leads in ${totalElapsed}s.`,
      businesses_found: sortedBusinesses.length,
      websites_analyzed: websitesAnalyzed,
      emails_found: emailsFound,
      percent_complete: 100,
      estimated_seconds_remaining: 0,
      elapsed_seconds: totalElapsed
    });

  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    broadcastProgress({
      type: 'error',
      status: `Scraping failed: ${errorMsg}`,
      businesses_found: 0,
      websites_analyzed: 0,
      emails_found: 0,
      percent_complete: 0,
      estimated_seconds_remaining: 0,
      error: errorMsg
    });
  }
}

function normalizeBusinessName(name: string): string {
  return name.toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\b(llc|inc|ltd|corp|co|the|and|&)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function deduplicateBusinesses(businesses: Business[]): Business[] {
  const seen = new Map<string, Business>();
  for (const business of businesses) {
    let key = '';
    if (business.google_place_id) {
      key = `place_${business.google_place_id}`;
    } else {
      const normalizedName = normalizeBusinessName(business.name);
      const phoneDigits = (business.phone || '').replace(/\D/g, '').slice(-7);
      key = phoneDigits ? `phone_${phoneDigits}` : `name_${normalizedName}`;
    }

    if (!seen.has(key)) {
      seen.set(key, business);
    } else {
      const existing = seen.get(key)!;
      if (!existing.phone && business.phone) existing.phone = business.phone;
      if (!existing.email && business.email) existing.email = business.email;
      if (!existing.website && business.website) existing.website = business.website;
      if (!existing.rating && business.rating) existing.rating = business.rating;
      if (!existing.review_count && business.review_count) existing.review_count = business.review_count;
      if (!existing.address && business.address) existing.address = business.address;
      if (!existing.google_place_id && business.google_place_id) existing.google_place_id = business.google_place_id;
    }
  }
  return Array.from(seen.values());
}

async function saveBusinessToDb(db: any, business: Business): Promise<void> {
  try {
    let existing: any = null;
    if (business.google_place_id) {
      existing = await db.get(`SELECT id FROM businesses WHERE google_place_id = ?`, [business.google_place_id]);
    }
    if (!existing) {
      existing = await db.get(
        `SELECT id FROM businesses WHERE LOWER(name) = LOWER(?) AND LOWER(COALESCE(phone,'')) = LOWER(COALESCE(?,''))`,
        [business.name, business.phone || '']
      );
    }

    const httpsBool = business.https_enabled === undefined || business.https_enabled === null ? null : Boolean(business.https_enabled);
    const mobileBool = business.mobile_friendly === undefined || business.mobile_friendly === null ? null : Boolean(business.mobile_friendly);

    if (existing) {
      await db.run(
        `UPDATE businesses SET google_place_id=?, category=?, description=?, phone=?, email=?, website=?, address=?, city=?, state=?, zip=?, country=?, rating=?, review_count=?, google_maps_url=?, https_enabled=?, load_time_ms=?, mobile_friendly=?, ui_score=?, performance_score=?, seo_score=?, lead_score=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        [business.google_place_id ?? null, business.category ?? null, business.description ?? null, business.phone ?? null, business.email ?? null, business.website ?? null, business.address ?? null, business.city ?? null, business.state ?? null, business.zip ?? null, business.country ?? null, business.rating ?? null, business.review_count ?? null, business.google_maps_url ?? null, httpsBool, business.load_time_ms ?? null, mobileBool, business.ui_score ?? null, business.performance_score ?? null, business.seo_score ?? null, business.lead_score ?? null, existing.id]
      );
    } else {
      await db.run(
        `INSERT INTO businesses (google_place_id, name, category, description, phone, email, website, address, city, state, zip, country, rating, review_count, google_maps_url, https_enabled, load_time_ms, mobile_friendly, ui_score, performance_score, seo_score, lead_score, source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [business.google_place_id ?? null, business.name, business.category ?? null, business.description ?? null, business.phone ?? null, business.email ?? null, business.website ?? null, business.address ?? null, business.city ?? null, business.state ?? null, business.zip ?? null, business.country ?? null, business.rating ?? null, business.review_count ?? null, business.google_maps_url ?? null, httpsBool, business.load_time_ms ?? null, mobileBool, business.ui_score ?? null, business.performance_score ?? null, business.seo_score ?? null, business.lead_score ?? null, business.source ?? null]
      );
    }
  } catch (error) {
    console.error('Error saving business:', error, business.name);
  }
}

let serverStarted = false;
let shutdownHooksRegistered = false;

async function shutdownGracefully(signal: string) {
  console.log(`Received ${signal}; shutting down cleanly...`);
  stopSchedulerLoop();
  try {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } catch { /* ignore */ }
  try {
    await closeDb();
  } catch (err) {
    console.error('Error closing database:', err);
  }
  process.exit(0);
}

async function start() {
  if (serverStarted) return;
  serverStarted = true;
  try {
    const db = await initializeDb();
    console.log('Database initialized');
    const recovered = await recoverInterruptedJobs(db);
    if (recovered.length > 0) {
      console.log(`Recovered ${recovered.length} interrupted background job(s) from checkpoint: [${recovered.join(', ')}]`);
    }
    startSchedulerLoop();
    if (!shutdownHooksRegistered) {
      shutdownHooksRegistered = true;
      process.once('SIGTERM', () => void shutdownGracefully('SIGTERM'));
      process.once('SIGINT', () => void shutdownGracefully('SIGINT'));
    }
    const PORT = Number(process.env.PORT) || 3001;
    const HOST = '0.0.0.0';
    server.listen(PORT, HOST, () => console.log(`Backend server running on http://${HOST}:${PORT}`));
  } catch (error) {
    serverStarted = false;
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

export { app, server, start };

if (process.env.SKIP_AUTO_START !== 'true') {
  start();
}
