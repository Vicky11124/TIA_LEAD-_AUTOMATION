import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.SKIP_AUTO_START = 'true';

import { initializeDb, closeDb } from '../db';
import { app } from '../server';
import { runSourceImport } from '../services/import-service';
import {
  getAllIntegrationStatuses,
  pauseProvider,
  resumeProvider,
  updateProviderSettings
} from '../services/budget-controller';
import {
  ApolloHttpClient,
  enrichCompaniesWithApollo
} from '../connectors/apollo-connector';
import {
  AiTransport,
  runAiTask,
  validateAiOutput
} from '../ai/ai-orchestrator';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 4.1: Paid integrations default to disabled and dry-run, and dry-run never sends HTTP calls', async () => {
  const tmpDir = makeTempDir('tia-s4dry-');
  const dbPath = path.join(tmpDir, 's4dry.db');

  try {
    const db = await initializeDb(dbPath);
    const statuses = await getAllIntegrationStatuses(db);
    assert.equal(statuses.length, 4);
    for (const s of statuses) {
      assert.equal(s.is_enabled, 0, `${s.provider} must be disabled by default`);
      assert.equal(s.dry_run, 1, `${s.provider} must default to dry_run=1`);
    }

    await runSourceImport(db, {
      sourceCode: 'official_website_seed',
      rawContent: 'company_name,website,country\n"DryRun Corp","https://dryruncorp.co.uk","UK"'
    });

    let httpCalled = false;
    const client: ApolloHttpClient = async () => {
      httpCalled = true;
      return { status: 200, headers: {}, data: {} };
    };

    const dryRes = await enrichCompaniesWithApollo(db, { limit: 5, httpClient: client });
    assert.equal(httpCalled, false);
    assert.equal(dryRes.results[0].status, 'dry_run');

    // Attempt live Apollo while disabled -> must block cleanly
    const blockedRes = await enrichCompaniesWithApollo(db, { limit: 5, dryRun: false, httpClient: client });
    assert.equal(httpCalled, false);
    assert.equal(blockedRes.results[0].status, 'failed');
    assert.ok(String(blockedRes.results[0].error).includes('disabled by default'));

    // Dry-run AI task must not invoke transport
    let aiCalled = false;
    const aiRes = await runAiTask(db, {
      taskType: 'industry_classification',
      payload: { rawLabel: 'Boutique Bakery' },
      transport: async () => {
        aiCalled = true;
        return { rawText: '{}', inputTokens: 1, outputTokens: 1 };
      }
    });
    assert.equal(aiCalled, false);
    assert.equal(aiRes.dryRun, true);
    assert.equal(aiRes.ok, true);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 4.2: Apollo handles auth errors, rate limits, missing data, contact separation, preservation and credits', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-s4apollo-');
  const copyDb = path.join(tmpDir, 'leads_s4.db');
  fs.copyFileSync(sourceDb, copyDb);

  try {
    const db = await initializeDb(copyDb);

    // Import 3 companies: one with existing better phone, one needing enrichment, one missing in Apollo
    await runSourceImport(db, {
      sourceCode: 'official_website_seed',
      rawContent: [
        'company_name,website,country,email,phone',
        '"Existing Contact Co","https://existingco.co.uk","UK","info@existingco.co.uk","020 7946 0999"',
        '"Target Enrich Ltd","https://targetenrich.co.uk","UK","",""',
        '"Missing Org Ltd","https://missingorg.co.uk","UK","",""'
      ].join('\n')
    });

    await updateProviderSettings(db, 'apollo', {
      is_enabled: true,
      dry_run: false,
      max_requests_per_job: 25,
      max_credits_per_job: 25,
      daily_credit_limit: 50,
      daily_budget_usd: 10,
      per_job_budget_usd: 5,
      cost_per_credit_usd: 0.05
    });

    const existingCo = await db.get<any>(`SELECT id FROM businesses WHERE domain = 'existingco.co.uk'`);
    const targetCo = await db.get<any>(`SELECT id FROM businesses WHERE domain = 'targetenrich.co.uk'`);
    const missingCo = await db.get<any>(`SELECT id FROM businesses WHERE domain = 'missingorg.co.uk'`);

    // 1. Auth failure (401)
    const authFailRes = await enrichCompaniesWithApollo(db, {
      companyIds: [targetCo.id],
      dryRun: false,
      httpClient: async () => ({ status: 401, headers: {}, data: { error: 'Invalid API key' } })
    });
    assert.equal(authFailRes.results[0].status, 'failed');
    assert.ok(String(authFailRes.results[0].error).includes('401'));

    // 2. Rate-limit (429) retry -> success, with undisclosed credits, missing general email, and decision-maker separation
    let calls = 0;
    const mockClient: ApolloHttpClient = async (req) => {
      calls++;
      if (req.url.includes('organizations/enrich')) {
        const domain = String(req.params?.domain || '');
        if (domain === 'targetenrich.co.uk' && calls === 1) {
          return { status: 429, headers: { 'retry-after': '0' }, data: { message: 'Rate limited' } };
        }
        if (domain === 'targetenrich.co.uk') {
          return {
            status: 200,
            headers: {}, // no credits header -> must record credits_unknown = 1!
            data: {
              organization: {
                id: 'org_target_1',
                name: 'Target Enrich Ltd',
                primary_domain: 'targetenrich.co.uk',
                website_url: 'https://targetenrich.co.uk',
                primary_phone: { number: '+44 20 7946 0222' },
                industry: 'Financial Services',
                country: 'United Kingdom'
              }
            }
          };
        }
        if (domain === 'existingco.co.uk') {
          return {
            status: 200,
            headers: { 'x-credits-consumed': '1' },
            data: {
              organization: {
                id: 'org_existing_1',
                name: 'Existing Contact Co',
                primary_domain: 'existingco.co.uk',
                primary_phone: { number: '+44 20 7946 0333' }, // different from existing +442079460999
                primary_email: 'jane.personal@existingco.co.uk' // personal-looking: must NOT become general_email!
              }
            }
          };
        }
        return { status: 200, headers: {}, data: { organization: null } };
      }

      // mixed_people/search -> decision makers only
      return {
        status: 200,
        headers: { 'x-credits-consumed': '2' },
        data: {
          people: [
            {
              id: 'person_1',
              first_name: 'Alice',
              last_name: 'Director',
              title: 'Managing Director',
              seniority: 'c_suite',
              email: 'alice.director@targetenrich.co.uk',
              phone_numbers: [{ raw_number: '+44 7700 900111', type: 'mobile' }]
            }
          ]
        }
      };
    };

    const runRes = await enrichCompaniesWithApollo(db, {
      companyIds: [targetCo.id, existingCo.id, missingCo.id],
      includeDecisionMakers: true,
      dryRun: false,
      retryDelayMs: 5,
      httpClient: mockClient
    });

    assert.equal(runRes.enriched, 2);
    assert.equal(runRes.decisionMakersSaved, 2);

    // Target co got company phone, NO fabricated general email (Alice's personal email stayed in contacts only!)
    const targetAfter = await db.get<any>(`SELECT main_phone, general_email, email, apollo_enrichment_status FROM businesses WHERE id = ?`, [targetCo.id]);
    assert.equal(targetAfter.main_phone, '+442079460222');
    assert.equal(targetAfter.general_email, null);
    assert.equal(targetAfter.email, null);
    assert.equal(targetAfter.apollo_enrichment_status, 'enriched');

    const dmRow = await db.get<any>(`SELECT work_email, mobile_phone, contact_type FROM contacts WHERE company_id = ?`, [targetCo.id]);
    assert.equal(dmRow.work_email, 'alice.director@targetenrich.co.uk');
    assert.equal(dmRow.mobile_phone, '+447700900111');
    assert.equal(dmRow.contact_type, 'decision_maker');

    // Existing contact co preserved its existing phone (+442079460999) and did NOT overwrite with +442079460333 or personal email
    const existingAfter = await db.get<any>(`SELECT main_phone, general_email FROM businesses WHERE id = ?`, [existingCo.id]);
    assert.equal(existingAfter.main_phone, '+442079460999');
    assert.equal(existingAfter.general_email, 'info@existingco.co.uk');

    const missingAfter = await db.get<any>(`SELECT apollo_enrichment_status, main_phone FROM businesses WHERE id = ?`, [missingCo.id]);
    assert.equal(missingAfter.apollo_enrichment_status, 'partial');
    assert.equal(missingAfter.main_phone, null);

    // Duplicate protection: re-running without forceReenrich skips already enriched companies
    const dupRun = await enrichCompaniesWithApollo(db, {
      companyIds: [targetCo.id],
      dryRun: false,
      httpClient: mockClient
    });
    assert.equal(dupRun.skippedAlreadyEnriched, 1);

    // Credit accounting: undisclosed response must have credits_unknown = 1 and credits_consumed = NULL
    const unknownLog = await db.get<any>(`SELECT credits_consumed, credits_unknown FROM apollo_usage_logs WHERE company_id = ? AND success = 1 AND endpoint = 'organizations/enrich'`, [targetCo.id]);
    assert.equal(unknownLog.credits_consumed, null);
    assert.equal(unknownLog.credits_unknown, 1);

    // Budget enforcement & automatic pause when max_requests_per_job = 1
    await updateProviderSettings(db, 'apollo', { max_requests_per_job: 1 });
    const budgetRun = await enrichCompaniesWithApollo(db, {
      companyIds: [targetCo.id, existingCo.id],
      forceReenrich: true,
      dryRun: false,
      httpClient: mockClient
    });
    assert.equal(budgetRun.autoPaused, true);
    assert.equal(budgetRun.status, 'paused');

    // Manual resume clears pause
    const resumedSettings = await resumeProvider(db, 'apollo');
    assert.equal(resumedSettings.is_paused, 0);
    await pauseProvider(db, 'apollo', 'Manual check');
    assert.equal((await getAllIntegrationStatuses(db)).find((s) => s.provider === 'apollo')?.is_paused, 1);

    // Confirm all original businesses remain intact
    const origCount = await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM businesses WHERE source != 'official_website_seed'`);
    assert.ok((origCount?.c || 0) >= 136);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 4.3: AI orchestration validates JSON, blocks hallucinated contacts, retries timeouts and enforces budgets', async () => {
  const tmpDir = makeTempDir('tia-s4ai-');
  const dbPath = path.join(tmpDir, 's4ai.db');

  try {
    const db = await initializeDb(dbPath);
    await updateProviderSettings(db, 'gemini', {
      is_enabled: true,
      dry_run: false,
      daily_budget_usd: 1.0,
      per_job_budget_usd: 0.5,
      max_requests_per_job: 10
    });
    await updateProviderSettings(db, 'groq', {
      is_enabled: true,
      dry_run: false,
      daily_budget_usd: 1.0
    });

    // 1. Grounding validator rejects hallucinated email/phone not present in pageText
    const badGround = validateAiOutput(
      'difficult_page_extraction',
      { emails: ['invented@fake.co.uk'], phones: [], confidence: 0.9 },
      { pageText: 'Welcome to Real Co. Call us or write to info@realco.co.uk' }
    );
    assert.equal(badGround.valid, false);
    assert.ok(String(badGround.reason).includes('fabricated'));

    // 2. Timeout + invalid JSON retry -> fallback to groq succeeds
    let gemAttempts = 0;
    const mockTransport: AiTransport = async (req) => {
      if (req.provider === 'gemini') {
        gemAttempts++;
        if (gemAttempts === 1) {
          await new Promise((r) => setTimeout(r, 250)); // triggers 100ms timeout
          return { rawText: '{}', inputTokens: 10, outputTokens: 5 };
        }
        return { rawText: 'not-json', inputTokens: 10, outputTokens: 5 };
      }
      return {
        rawText: JSON.stringify({ industry_code: 'law_firms', confidence: 0.88, reasoning: 'Legal practice text' }),
        inputTokens: 120,
        outputTokens: 35
      };
    };

    const aiRes = await runAiTask(db, {
      taskType: 'industry_classification',
      provider: 'gemini',
      fallbackProviders: ['groq'],
      payload: { rawLabel: 'Barristers & Chambers' },
      maxRetries: 1,
      retryDelayMs: 5,
      timeoutMs: 100,
      dryRun: false,
      transport: mockTransport
    });
    assert.equal(aiRes.ok, true);
    assert.equal(aiRes.provider, 'groq');
    assert.equal(aiRes.data?.industry_code, 'law_firms');
    assert.equal(aiRes.meetsConfidenceThreshold, true);

    // 3. Low confidence flagged
    const lowConf = await runAiTask(db, {
      taskType: 'ambiguous_contact_classification',
      provider: 'gemini',
      payload: { email: 'desk@example.org' },
      minConfidence: 0.75,
      dryRun: false,
      transport: async () => ({
        rawText: JSON.stringify({ email_class: 'unclassified', confidence: 0.45 }),
        inputTokens: 50,
        outputTokens: 20
      })
    });
    assert.equal(lowConf.ok, true);
    assert.equal(lowConf.meetsConfidenceThreshold, false);

    // 4. Budget auto-pause when daily_budget_usd = 0.0005 exceeded
    await updateProviderSettings(db, 'gemini', { daily_budget_usd: 0.0001 });
    const overBudget = await runAiTask(db, {
      taskType: 'industry_classification',
      provider: 'gemini',
      payload: { rawLabel: 'Test' },
      dryRun: false,
      transport: async () => ({ rawText: '{"industry_code":"retail","confidence":0.9}', inputTokens: 10, outputTokens: 10 })
    });
    assert.equal(overBudget.ok, false);
    assert.equal(overBudget.autoPaused, true);
  } finally {
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 4.4: Stage 4 APIs work safely without exposing API keys', async () => {
  const sourceDb = path.resolve(__dirname, '..', '..', 'leads.db');
  const tmpDir = makeTempDir('tia-s4api-');
  const copyDb = path.join(tmpDir, 'leads_s4api.db');
  fs.copyFileSync(sourceDb, copyDb);

  process.env.APOLLO_API_KEY = 'secret-test-key-must-never-leak';
  await initializeDb(copyDb);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const statusRes = await fetch(`${baseUrl}/api/integrations/status`);
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    assert.ok(!statusText.includes('secret-test-key-must-never-leak'));
    const statusJson = JSON.parse(statusText);
    assert.equal(statusJson.providers.find((p: any) => p.provider === 'apollo').hasApiKey, true);

    const apolloDry = await fetch(`${baseUrl}/api/apollo/enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 2, dryRun: true })
    });
    assert.equal(apolloDry.status, 200);
    const dryJson = (await apolloDry.json()) as any;
    assert.equal(dryJson.processed, 2);

    const logsRes = await fetch(`${baseUrl}/api/integrations/apollo/logs?page=1&pageSize=10`);
    assert.equal(logsRes.status, 200);
    const logsJson = (await logsRes.json()) as any;
    assert.ok(logsJson.total >= 2);

    const aiDry = await fetch(`${baseUrl}/api/ai/classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskType: 'industry_classification', payload: { rawLabel: 'Hotel' } })
    });
    assert.equal(aiDry.status, 200);
    const aiDryJson = (await aiDry.json()) as any;
    assert.equal(aiDryJson.dryRun, true);
  } finally {
    delete process.env.APOLLO_API_KEY;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

