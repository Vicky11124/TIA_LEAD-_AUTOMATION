import axios from 'axios';
import { Database } from 'sqlite';
import { normalizeEmail, normalizePhone } from '../normalization/normalizer';
import {
  checkAndAuthorizeRequest,
  getProviderSettings,
  IntegrationProvider
} from '../services/budget-controller';

export type AiProviderName = 'gemini' | 'groq' | 'claude';

export type AiTaskType =
  | 'ambiguous_company_classification'
  | 'industry_classification'
  | 'ambiguous_contact_classification'
  | 'conflicting_website_analysis'
  | 'difficult_page_extraction';

export interface AiTransportRequest {
  provider: AiProviderName;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs: number;
}

export interface AiTransportResponse {
  rawText: string;
  inputTokens: number;
  outputTokens: number;
}

export type AiTransport = (req: AiTransportRequest) => Promise<AiTransportResponse>;

export interface AiTaskRequest {
  taskType: AiTaskType;
  companyId?: number;
  processingJobId?: number;
  provider?: AiProviderName;
  fallbackProviders?: AiProviderName[];
  payload: Record<string, unknown>;
  minConfidence?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  dryRun?: boolean;
  transport?: AiTransport;
}

export interface AiTaskResult<T = Record<string, unknown>> {
  ok: boolean;
  dryRun: boolean;
  provider: AiProviderName;
  model: string;
  data?: T;
  confidence?: number;
  meetsConfidenceThreshold: boolean;
  validationPassed: boolean;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  retries: number;
  autoPaused?: boolean;
  error?: string;
}

const TOKEN_COST_PER_1M: Record<AiProviderName, { input: number; output: number }> = {
  gemini: { input: 0.1, output: 0.4 },
  groq: { input: 0.05, output: 0.08 },
  claude: { input: 0.8, output: 4.0 }
};

function estimateCostUsd(provider: AiProviderName, inputTokens: number, outputTokens: number): number {
  const rates = TOKEN_COST_PER_1M[provider];
  return Number((((inputTokens / 1_000_000) * rates.input) + ((outputTokens / 1_000_000) * rates.output)).toFixed(6));
}

function getApiKeyForAiProvider(provider: AiProviderName): string {
  if (provider === 'gemini') return (process.env.GEMINI_API_KEY || process.env.GOOGLE_GEMINI_API_KEY || '').trim();
  if (provider === 'groq') return (process.env.GROQ_API_KEY || '').trim();
  return (process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY || '').trim();
}

const defaultAiTransport: AiTransport = async (req) => {
  const apiKey = getApiKeyForAiProvider(req.provider);
  if (!apiKey || apiKey.startsWith('your_')) {
    throw new Error(`API key for AI provider "${req.provider}" is not configured.`);
  }

  if (req.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const resp = await axios.post(
      url,
      {
        systemInstruction: { parts: [{ text: req.systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: req.userPrompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
      },
      { timeout: req.timeoutMs }
    );
    const rawText = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const usage = resp.data?.usageMetadata || {};
    return {
      rawText,
      inputTokens: Number(usage.promptTokenCount || 0),
      outputTokens: Number(usage.candidatesTokenCount || 0)
    };
  }

  if (req.provider === 'groq') {
    const resp = await axios.post(
      'https://api.groq.com/openai/v1/chat/completions',
      {
        model: req.model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.userPrompt }
        ]
      },
      { headers: { Authorization: `Bearer ${apiKey}` }, timeout: req.timeoutMs }
    );
    return {
      rawText: resp.data?.choices?.[0]?.message?.content || '',
      inputTokens: Number(resp.data?.usage?.prompt_tokens || 0),
      outputTokens: Number(resp.data?.usage?.completion_tokens || 0)
    };
  }

  // Claude (Anthropic)
  const resp = await axios.post(
    'https://api.anthropic.com/v1/messages',
    {
      model: req.model,
      max_tokens: 1024,
      temperature: 0.1,
      system: req.systemPrompt,
      messages: [{ role: 'user', content: req.userPrompt }]
    },
    {
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      timeout: req.timeoutMs
    }
  );
  return {
    rawText: resp.data?.content?.[0]?.text || '',
    inputTokens: Number(resp.data?.usage?.input_tokens || 0),
    outputTokens: Number(resp.data?.usage?.output_tokens || 0)
  };
};

function extractJsonObject(rawText: string): Record<string, unknown> {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AI output must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Deterministic schema + grounding validator ensuring AI never invents contacts, URLs, or verification claims.
 */
export function validateAiOutput(
  taskType: AiTaskType,
  parsed: Record<string, unknown>,
  inputPayload: Record<string, unknown>
): { valid: boolean; confidence: number; normalized: Record<string, unknown>; reason?: string } {
  const conf = Number(parsed.confidence);
  if (Number.isNaN(conf) || conf < 0 || conf > 1) {
    return { valid: false, confidence: 0, normalized: parsed, reason: 'Missing or invalid confidence (0..1)' };
  }

  if (taskType === 'ambiguous_company_classification') {
    const decision = String(parsed.decision || '');
    if (!['same_entity', 'distinct_entities', 'uncertain'].includes(decision)) {
      return { valid: false, confidence: conf, normalized: parsed, reason: 'Invalid decision enum' };
    }
    return { valid: true, confidence: conf, normalized: { decision, confidence: conf, reasoning: String(parsed.reasoning || '') } };
  }

  if (taskType === 'industry_classification') {
    const industryCode = String(parsed.industry_code || '').trim().toLowerCase();
    if (!industryCode) {
      return { valid: false, confidence: conf, normalized: parsed, reason: 'Missing industry_code' };
    }
    return { valid: true, confidence: conf, normalized: { industry_code: industryCode, confidence: conf, reasoning: String(parsed.reasoning || '') } };
  }

  if (taskType === 'ambiguous_contact_classification') {
    const emailClass = String(parsed.email_class || '');
    if (!['general_business', 'department', 'personal_looking', 'unclassified'].includes(emailClass)) {
      return { valid: false, confidence: conf, normalized: parsed, reason: 'Invalid email_class enum' };
    }
    return { valid: true, confidence: conf, normalized: { email_class: emailClass, confidence: conf, reasoning: String(parsed.reasoning || '') } };
  }

  if (taskType === 'conflicting_website_analysis') {
    const selectedDomain = parsed.selected_domain === null ? null : String(parsed.selected_domain || '').toLowerCase();
    const candidates = Array.isArray(inputPayload.candidates) ? inputPayload.candidates.map((c) => String(c).toLowerCase()) : [];
    if (selectedDomain !== null && candidates.length > 0 && !candidates.some((c) => c.includes(selectedDomain))) {
      return { valid: false, confidence: conf, normalized: parsed, reason: 'AI selected a domain not present in supplied candidates' };
    }
    return { valid: true, confidence: conf, normalized: { selected_domain: selectedDomain, confidence: conf, reasoning: String(parsed.reasoning || '') } };
  }

  // difficult_page_extraction: must be strictly grounded in supplied pageText and pass deterministic validation
  const pageText = String(inputPayload.pageText || '').toLowerCase();
  const countryCode = inputPayload.countryCode ? String(inputPayload.countryCode) : undefined;
  const rawEmails = Array.isArray(parsed.emails) ? parsed.emails.map(String) : [];
  const rawPhones = Array.isArray(parsed.phones) ? parsed.phones.map(String) : [];

  const groundedEmails: string[] = [];
  for (const em of rawEmails) {
    const norm = normalizeEmail(em);
    if (!norm.valid || !norm.email) continue;
    if (!pageText.includes(norm.email.toLowerCase())) {
      return { valid: false, confidence: conf, normalized: parsed, reason: `AI fabricated email not present in pageText: ${norm.email}` };
    }
    groundedEmails.push(norm.email);
  }

  const groundedPhones: string[] = [];
  for (const ph of rawPhones) {
    const norm = normalizePhone(ph, countryCode);
    if (!norm.valid || !norm.e164) continue;
    const rawDigits = ph.replace(/\D/g, '').slice(-6);
    const pageDigits = pageText.replace(/\D/g, '');
    if (!rawDigits || !pageDigits.includes(rawDigits)) {
      return { valid: false, confidence: conf, normalized: parsed, reason: `AI fabricated phone not present in pageText: ${ph}` };
    }
    groundedPhones.push(norm.e164);
  }

  return {
    valid: true,
    confidence: conf,
    normalized: {
      emails: groundedEmails,
      phones: groundedPhones,
      description: parsed.description ? String(parsed.description).slice(0, 500) : undefined,
      confidence: conf
    }
  };
}

function buildPrompts(taskType: AiTaskType, payload: Record<string, unknown>): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    'You are a strict B2B data classification assistant.',
    'Return ONLY valid JSON with a numeric "confidence" between 0 and 1.',
    'NEVER invent, guess, or fabricate email addresses, phone numbers, domains, or verification statuses.'
  ].join(' ');
  const userPrompt = JSON.stringify({ taskType, input: payload });
  return { systemPrompt, userPrompt };
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function logAiAttempt(
  db: Database,
  entry: {
    processingJobId?: number;
    companyId?: number;
    provider: AiProviderName;
    model: string;
    taskType: AiTaskType;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    status: string;
    dryRun: boolean;
    confidence?: number;
    validationPassed: boolean;
    retries: number;
    latencyMs: number;
    errorMessage?: string;
  }
) {
  await db.run(
    `INSERT INTO ai_usage_logs (
      processing_job_id, company_id, provider, model, task_type,
      input_tokens, output_tokens, cost_usd, status, dry_run,
      confidence, validation_passed, retry_count, latency_ms, error_message
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.processingJobId || null,
      entry.companyId || null,
      entry.provider,
      entry.model,
      entry.taskType,
      entry.inputTokens,
      entry.outputTokens,
      entry.costUsd,
      entry.status,
      entry.dryRun ? 1 : 0,
      entry.confidence ?? null,
      entry.validationPassed ? 1 : 0,
      entry.retries,
      entry.latencyMs,
      entry.errorMessage || null
    ]
  );
}

export async function runAiTask(
  db: Database,
  req: AiTaskRequest
): Promise<AiTaskResult> {
  const chain: AiProviderName[] = [
    req.provider || 'gemini',
    ...(req.fallbackProviders || [])
  ];
  const minConfidence = req.minConfidence ?? 0.7;
  const maxRetries = Math.max(0, req.maxRetries ?? 2);
  const baseDelay = Math.max(1, req.retryDelayMs ?? 150);
  const timeoutMs = Math.max(100, req.timeoutMs ?? 8000);
  const transport = req.transport || defaultAiTransport;
  const { systemPrompt, userPrompt } = buildPrompts(req.taskType, req.payload);

  let lastError = 'No AI provider succeeded';
  let lastAutoPaused = false;
  let lastProvider: AiProviderName = chain[0];
  let lastModel = '';

  for (const provider of chain) {
    lastProvider = provider;
    const settings = await getProviderSettings(db, provider as IntegrationProvider);
    const model = settings.model_name || 'gemini-2.0-flash';
    lastModel = model;

    const authCheck = await checkAndAuthorizeRequest(db, {
      provider: provider as IntegrationProvider,
      processingJobId: req.processingJobId,
      estimatedCostUsd: 0.001,
      forceDryRun: req.dryRun
    });

    if (authCheck.dryRun) {
      await logAiAttempt(db, {
        processingJobId: req.processingJobId,
        companyId: req.companyId,
        provider,
        model,
        taskType: req.taskType,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        status: 'dry_run',
        dryRun: true,
        validationPassed: true,
        retries: 0,
        latencyMs: 0
      });
      return {
        ok: true,
        dryRun: true,
        provider,
        model,
        data: { dry_run: true, taskType: req.taskType },
        meetsConfidenceThreshold: false,
        validationPassed: true,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        retries: 0
      };
    }

    if (!authCheck.allowed) {
      lastError = authCheck.reason || `Provider ${provider} blocked`;
      lastAutoPaused = authCheck.autoPaused;
      await logAiAttempt(db, {
        processingJobId: req.processingJobId,
        companyId: req.companyId,
        provider,
        model,
        taskType: req.taskType,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        status: 'blocked',
        dryRun: false,
        validationPassed: false,
        retries: 0,
        latencyMs: 0,
        errorMessage: lastError
      });
      continue;
    }

    let attempt = 0;
    while (attempt <= maxRetries) {
      const t0 = Date.now();
      try {
        const resp = await Promise.race([
          transport({ provider, model, systemPrompt, userPrompt, timeoutMs }),
          new Promise<never>((_res, rej) => setTimeout(() => rej(new Error('AI request timeout')), timeoutMs))
        ]);
        const latencyMs = Date.now() - t0;
        const costUsd = estimateCostUsd(provider, resp.inputTokens, resp.outputTokens);

        const parsed = extractJsonObject(resp.rawText);
        const validation = validateAiOutput(req.taskType, parsed, req.payload);

        if (!validation.valid) {
          throw new Error(`AI schema/grounding validation failed: ${validation.reason}`);
        }

        const meetsThreshold = validation.confidence >= minConfidence;
        await logAiAttempt(db, {
          processingJobId: req.processingJobId,
          companyId: req.companyId,
          provider,
          model,
          taskType: req.taskType,
          inputTokens: resp.inputTokens,
          outputTokens: resp.outputTokens,
          costUsd,
          status: 'success',
          dryRun: false,
          confidence: validation.confidence,
          validationPassed: true,
          retries: attempt,
          latencyMs
        });

        return {
          ok: true,
          dryRun: false,
          provider,
          model,
          data: validation.normalized,
          confidence: validation.confidence,
          meetsConfidenceThreshold: meetsThreshold,
          validationPassed: true,
          inputTokens: resp.inputTokens,
          outputTokens: resp.outputTokens,
          costUsd,
          retries: attempt
        };
      } catch (err: any) {
        const latencyMs = Date.now() - t0;
        lastError = err?.message || 'AI call failed';
        if (attempt < maxRetries) {
          attempt++;
          await sleep(baseDelay * Math.pow(2, attempt - 1));
          continue;
        }
        await logAiAttempt(db, {
          processingJobId: req.processingJobId,
          companyId: req.companyId,
          provider,
          model,
          taskType: req.taskType,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          status: 'failed',
          dryRun: false,
          validationPassed: false,
          retries: attempt,
          latencyMs,
          errorMessage: lastError
        });
        break;
      }
    }
  }

  return {
    ok: false,
    dryRun: false,
    provider: lastProvider,
    model: lastModel,
    meetsConfidenceThreshold: false,
    validationPassed: false,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    retries: maxRetries,
    autoPaused: lastAutoPaused,
    error: lastError
  };
}

