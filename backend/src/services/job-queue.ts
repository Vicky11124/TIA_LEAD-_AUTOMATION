import { Database, sqlNowPlusSecondsPlaceholder, withDbTransaction } from '../db';
import { evaluateCompanyQualification } from './validation-qualification';

export type BatchProcessor = (
  db: Database,
  companyIds: number[],
  config: Record<string, any>,
  jobId: number
) => Promise<{ processed: number; qualified: number }>;

const activeJobPromises = new Map<number, Promise<void>>();

const DEFAULT_PROCESSORS: Record<string, BatchProcessor> = {
  qualification_evaluation: async (db, companyIds, config) => {
    let processed = 0;
    let qualified = 0;
    for (const id of companyIds) {
      const res = await evaluateCompanyQualification(db, id, {
        checkMx: Boolean(config?.checkMx)
      });
      processed++;
      if (res.qualificationAccepted) qualified++;
    }
    return { processed, qualified };
  },
  qc_audit: async (db, companyIds) => {
    let processed = 0;
    let qualified = 0;
    for (const id of companyIds) {
      const res = await evaluateCompanyQualification(db, id, { checkMx: false });
      processed++;
      if (res.qualificationAccepted) qualified++;
    }
    return { processed, qualified };
  }
};

async function appendJobLog(
  db: Database,
  jobId: number,
  level: 'info' | 'warn' | 'error',
  message: string,
  details?: Record<string, unknown>
) {
  await db.run(
    `INSERT INTO job_logs (processing_job_id, level, message, details_json) VALUES (?, ?, ?, ?)`,
    [jobId, level, message, details ? JSON.stringify(details) : null]
  ).catch(() => {});
}

export interface CreateJobInput {
  jobType: string;
  companyIds?: number[];
  limit?: number;
  batchSize?: number;
  concurrency?: number;
  maxAttempts?: number;
  config?: Record<string, any>;
  dedupeKey?: string;
}

export async function createJob(db: Database, input: CreateJobInput) {
  if (input.dedupeKey) {
    const existing = await db.get<any>(
      `SELECT * FROM processing_jobs WHERE dedupe_key = ? AND status IN ('pending', 'running', 'paused')`,
      [input.dedupeKey]
    );
    if (existing) return existing;
  }

  const batchSize = Math.min(200, Math.max(1, input.batchSize ?? 25));
  const concurrency = Math.min(8, Math.max(1, input.concurrency ?? 2));
  const maxAttempts = Math.min(10, Math.max(1, input.maxAttempts ?? 3));

  let targetIds: number[] = [];
  if (input.companyIds && input.companyIds.length > 0) {
    targetIds = input.companyIds;
  } else {
    const maxItems = Math.min(5000, Math.max(1, input.limit ?? 200));
    const rows = await db.all<Array<{ id: number }>>(
      `SELECT id FROM businesses WHERE COALESCE(is_duplicate, 0) = 0 ORDER BY id ASC LIMIT ?`,
      [maxItems]
    );
    targetIds = rows.map((r) => r.id);
  }

  const jobId = await withDbTransaction(db, async (tx) => {
    const id = await tx.insertReturningId(
      `INSERT INTO processing_jobs (
        job_type, status, dedupe_key, config_json, total_items,
        batch_size, concurrency, max_attempts
      ) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?)`,
      [
        input.jobType,
        input.dedupeKey || null,
        JSON.stringify(input.config || {}),
        targetIds.length,
        batchSize,
        concurrency,
        maxAttempts
      ]
    );

    let batchIndex = 0;
    for (let i = 0; i < targetIds.length; i += batchSize) {
      const slice = targetIds.slice(i, i + batchSize);
      await tx.run(
        `INSERT INTO job_batches (processing_job_id, batch_index, item_ids_json, item_count, status, max_attempts)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
        [id, batchIndex++, JSON.stringify(slice), slice.length, maxAttempts]
      );
    }

    await appendJobLog(tx, id, 'info', `Created ${input.jobType} job with ${targetIds.length} items in ${batchIndex} batches.`);
    return id;
  });

  return db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
}

/**
 * Atomically claim the next pending batch:
 * - PostgreSQL: client-scoped transaction using FOR UPDATE SKIP LOCKED CTE
 * - SQLite: serialized BEGIN IMMEDIATE transaction
 */
export async function claimNextBatch(
  db: Database,
  jobId: number,
  workerId: string
): Promise<{ id: number; batch_index: number; item_ids: number[]; attempts: number; max_attempts: number } | null> {
  if (db.dialect === 'postgres') {
    // Single-statement atomic CTE using FOR UPDATE SKIP LOCKED (no extra BEGIN/COMMIT round-trips needed)
    const claimed = await db.get<any>(
      `WITH job_ok AS (
         SELECT id FROM processing_jobs WHERE id = ? AND status = 'running'
       ),
       next_batch AS (
         SELECT jb.id
         FROM job_batches jb
         JOIN job_ok ON job_ok.id = jb.processing_job_id
         WHERE jb.status = 'pending'
           AND (jb.next_retry_at IS NULL OR jb.next_retry_at <= NOW())
         ORDER BY jb.batch_index ASC
         FOR UPDATE OF jb SKIP LOCKED
         LIMIT 1
       )
       UPDATE job_batches jb
       SET status = 'claimed',
           worker_id = ?,
           attempts = attempts + 1,
           claimed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       FROM next_batch
       WHERE jb.id = next_batch.id
       RETURNING jb.id, jb.batch_index, jb.item_ids_json, jb.attempts, jb.max_attempts`,
      [jobId, workerId]
    );
    if (!claimed) return null;
    return {
      id: Number(claimed.id),
      batch_index: Number(claimed.batch_index),
      item_ids: JSON.parse(claimed.item_ids_json || '[]'),
      attempts: Number(claimed.attempts),
      max_attempts: Number(claimed.max_attempts)
    };
  }

  return withDbTransaction(db, async (tx) => {
    const jobRow = await tx.get<{ status: string }>(
      `SELECT status FROM processing_jobs WHERE id = ?`,
      [jobId]
    );
    if (!jobRow || jobRow.status !== 'running') {
      return null;
    }

    const candidate = await tx.get<any>(
      `SELECT id, batch_index, item_ids_json, attempts, max_attempts
       FROM job_batches
       WHERE processing_job_id = ?
         AND status = 'pending'
         AND (next_retry_at IS NULL OR next_retry_at <= CURRENT_TIMESTAMP)
       ORDER BY batch_index ASC
       LIMIT 1`,
      [jobId]
    );

    if (!candidate) {
      return null;
    }

    const upd = await tx.run(
      `UPDATE job_batches
       SET status = 'claimed', worker_id = ?, attempts = attempts + 1,
           claimed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'pending'`,
      [workerId, candidate.id]
    );

    if ((upd.changes || 0) !== 1) {
      return null;
    }

    return {
      id: candidate.id,
      batch_index: candidate.batch_index,
      item_ids: JSON.parse(candidate.item_ids_json || '[]'),
      attempts: candidate.attempts + 1,
      max_attempts: candidate.max_attempts
    };
  });
}

async function processSingleBatch(
  db: Database,
  jobId: number,
  workerId: string,
  processor: BatchProcessor,
  config: Record<string, any>,
  retryBaseDelaySec: number = 0
): Promise<'processed' | 'none_ready' | 'stop'> {
  const batch = await claimNextBatch(db, jobId, workerId);
  if (!batch) {
    const job = await db.get<{ status: string }>(`SELECT status FROM processing_jobs WHERE id = ?`, [jobId]);
    if (!job || job.status !== 'running') return 'stop';
    return 'none_ready';
  }

  const t0 = Date.now();
  try {
    const result = await processor(db, batch.item_ids, config, jobId);
    const durationMs = Math.max(1, Date.now() - t0);

    await withDbTransaction(db, async (tx) => {
      await tx.run(
        `UPDATE job_batches
         SET status = 'completed', duration_ms = ?, completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [durationMs, batch.id]
      );

      const stats = await tx.get<any>(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'completed' THEN item_count ELSE 0 END), 0) as done_items,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN duration_ms ELSE 0 END), 0) as done_ms,
           MAX(CASE WHEN status = 'completed' THEN batch_index ELSE 0 END) as max_idx
         FROM job_batches WHERE processing_job_id = ?`,
        [jobId]
      );
      const doneItems = Number(stats?.done_items || 0);
      const doneMs = Number(stats?.done_ms || 0);
      const avgItemMs = doneItems > 0 ? Number((doneMs / doneItems).toFixed(2)) : null;

      await tx.run(
        `UPDATE processing_jobs
         SET processed_items = processed_items + ?,
             qualified_items = qualified_items + ?,
             checkpoint_cursor = ?,
             avg_item_ms = ?,
             heartbeat_at = CURRENT_TIMESTAMP,
             checkpoint_json = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [
          result.processed,
          result.qualified,
          batch.batch_index + 1,
          avgItemMs,
          JSON.stringify({ lastCompletedBatch: batch.batch_index, updatedAt: new Date().toISOString() }),
          jobId
        ]
      );
    });

    return 'processed';
  } catch (err: any) {
    const errMsg = err?.message || 'Batch execution failed';
    const exhausted = batch.attempts >= batch.max_attempts;

    await withDbTransaction(db, async (tx) => {
      if (exhausted) {
        await tx.run(
          `UPDATE job_batches SET status = 'dead_letter', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [errMsg, batch.id]
        );
        for (const companyId of batch.item_ids) {
          await tx.run(
            `INSERT INTO job_dead_letters (processing_job_id, job_batch_id, company_id, payload_json, attempts, last_error)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [jobId, batch.id, companyId, JSON.stringify({ batchIndex: batch.batch_index }), batch.attempts, errMsg]
          );
        }
        await tx.run(
          `UPDATE processing_jobs
           SET failed_items = failed_items + ?,
               dead_letter_count = dead_letter_count + ?,
               error_message = ?,
               heartbeat_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [batch.item_ids.length, batch.item_ids.length, errMsg, jobId]
        );
        await appendJobLog(tx, jobId, 'error', `Batch ${batch.batch_index} moved to dead-letter after ${batch.attempts} attempts: ${errMsg}`);
      } else {
        const delaySec = retryBaseDelaySec > 0 ? retryBaseDelaySec * Math.pow(2, batch.attempts - 1) : 0;
        await tx.run(
          `UPDATE job_batches
           SET status = 'pending',
               last_error = ?,
               next_retry_at = ${sqlNowPlusSecondsPlaceholder(tx.dialect)},
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [errMsg, delaySec, batch.id]
        );
        await appendJobLog(tx, jobId, 'warn', `Batch ${batch.batch_index} attempt ${batch.attempts} failed (${errMsg}); scheduled retry in ${delaySec}s`);
      }
    });

    return 'processed';
  }
}

export async function runJobWorkerUntilIdle(
  db: Database,
  jobId: number,
  options: { processor?: BatchProcessor; retryBaseDelaySec?: number } = {}
): Promise<void> {
  const job = await db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
  if (!job) throw new Error(`Job ${jobId} not found`);

  const processor = options.processor || DEFAULT_PROCESSORS[job.job_type];
  if (!processor) {
    throw new Error(`No processor registered for job_type "${job.job_type}"`);
  }
  const config = job.config_json ? JSON.parse(job.config_json) : {};
  const concurrency = Math.min(8, Math.max(1, job.concurrency || 2));
  const retryBaseDelaySec = options.retryBaseDelaySec ?? 0;

  const workers = Array.from({ length: concurrency }, async (_unused, idx) => {
    const workerId = `worker-${jobId}-${idx + 1}-${Date.now()}`;
    while (true) {
      const step = await processSingleBatch(db, jobId, workerId, processor, config, retryBaseDelaySec);
      if (step === 'stop') break;
      if (step === 'none_ready') {
        const pendingOrDelayed = await db.get<{ c: number }>(
          `SELECT COUNT(*) as c FROM job_batches WHERE processing_job_id = ? AND status IN ('pending', 'claimed')`,
          [jobId]
        );
        if ((pendingOrDelayed?.c || 0) === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  });

  await Promise.all(workers);

  // Finalize job status if still running and no pending/claimed batches remain
  const latest = await db.get<any>(`SELECT status FROM processing_jobs WHERE id = ?`, [jobId]);
  if (latest && latest.status === 'running') {
    const rem = await db.get<{ c: number }>(
      `SELECT COUNT(*) as c FROM job_batches WHERE processing_job_id = ? AND status IN ('pending', 'claimed')`,
      [jobId]
    );
    if ((rem?.c || 0) === 0) {
      const dl = await db.get<{ c: number }>(
        `SELECT COUNT(*) as c FROM job_batches WHERE processing_job_id = ? AND status = 'dead_letter'`,
        [jobId]
      );
      const completedCount = await db.get<{ c: number }>(
        `SELECT COUNT(*) as c FROM job_batches WHERE processing_job_id = ? AND status = 'completed'`,
        [jobId]
      );
      const finalStatus = (dl?.c || 0) > 0 && (completedCount?.c || 0) === 0 ? 'failed' : 'completed';
      await db.run(
        `UPDATE processing_jobs SET status = ?, completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [finalStatus, jobId]
      );
      await appendJobLog(db, jobId, 'info', `Job finished with status "${finalStatus}".`);
    }
  }
}

export async function startJob(
  db: Database,
  jobId: number,
  options: { processor?: BatchProcessor; retryBaseDelaySec?: number } = {}
) {
  const job = await db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
  if (!job) throw new Error(`Job ${jobId} not found`);
  if (!['pending', 'paused'].includes(job.status)) {
    throw new Error(`Job ${jobId} cannot be started from status "${job.status}"`);
  }

  await db.run(
    `UPDATE processing_jobs SET status = 'running', started_at = COALESCE(started_at, CURRENT_TIMESTAMP), paused_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [jobId]
  );
  await appendJobLog(db, jobId, 'info', 'Job started in background.');

  if (!activeJobPromises.has(jobId)) {
    const runPromise = new Promise<void>((resolve) => {
      setImmediate(async () => {
        try {
          await runJobWorkerUntilIdle(db, jobId, options);
        } catch (err: any) {
          await db.run(
            `UPDATE processing_jobs SET status = 'failed', error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [err?.message || 'Worker error', jobId]
          ).catch(() => {});
        } finally {
          activeJobPromises.delete(jobId);
          resolve();
        }
      });
    });
    activeJobPromises.set(jobId, runPromise);
  }

  return db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
}

export async function waitForJob(jobId: number): Promise<void> {
  const p = activeJobPromises.get(jobId);
  if (p) await p;
}

export async function pauseJob(db: Database, jobId: number) {
  const res = await db.run(
    `UPDATE processing_jobs SET status = 'paused', paused_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status IN ('running', 'pending')`,
    [jobId]
  );
  if (!res.changes) throw new Error(`Job ${jobId} cannot be paused`);
  await appendJobLog(db, jobId, 'info', 'Job paused by operator.');
  return db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
}

export async function resumeJob(
  db: Database,
  jobId: number,
  options: { processor?: BatchProcessor; retryBaseDelaySec?: number } = {}
) {
  const job = await db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
  if (!job) throw new Error(`Job ${jobId} not found`);
  if (job.status !== 'paused') {
    throw new Error(`Job ${jobId} is not paused (status: ${job.status})`);
  }

  // Return any claimed interrupted batches to pending safely
  await db.run(
    `UPDATE job_batches SET status = 'pending', worker_id = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE processing_job_id = ? AND status = 'claimed'`,
    [jobId]
  );
  await appendJobLog(db, jobId, 'info', 'Job resumed from checkpoint.');
  return startJob(db, jobId, options);
}

export async function cancelJob(db: Database, jobId: number) {
  await db.run(
    `UPDATE processing_jobs SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status IN ('pending', 'running', 'paused')`,
    [jobId]
  );
  await db.run(
    `UPDATE job_batches SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
     WHERE processing_job_id = ? AND status IN ('pending', 'claimed')`,
    [jobId]
  );
  await appendJobLog(db, jobId, 'warn', 'Job cancelled by operator.');
  return db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
}

export async function retryFailedBatches(
  db: Database,
  jobId: number,
  options: { processor?: BatchProcessor; retryBaseDelaySec?: number } = {}
) {
  const job = await db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
  if (!job) throw new Error(`Job ${jobId} not found`);

  const upd = await db.run(
    `UPDATE job_batches
     SET status = 'pending', attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE processing_job_id = ? AND status IN ('failed', 'dead_letter')`,
    [jobId]
  );
  if ((upd.changes || 0) === 0) {
    throw new Error(`Job ${jobId} has no failed or dead-letter batches to retry`);
  }

  await db.run(
    `UPDATE processing_jobs SET status = 'paused', error_message = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [jobId]
  );
  await appendJobLog(db, jobId, 'info', `Re-queued ${upd.changes} failed/dead-letter batches for retry.`);
  return resumeJob(db, jobId, options);
}

/**
 * Recover jobs interrupted by application restart: resets stale 'claimed' batches to 'pending'
 * and transitions interrupted 'running' jobs to 'paused' (or auto-resumes if requested).
 */
export async function recoverInterruptedJobs(
  db: Database,
  options: { autoResume?: boolean } = {}
): Promise<number[]> {
  const interrupted = await db.all<Array<{ id: number }>>(
    `SELECT id FROM processing_jobs WHERE status = 'running'`
  );
  const recoveredIds: number[] = [];

  for (const row of interrupted) {
    await withDbTransaction(db, async (tx) => {
      await tx.run(
        `UPDATE job_batches SET status = 'pending', worker_id = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE processing_job_id = ? AND status = 'claimed'`,
        [row.id]
      );
      await tx.run(
        `UPDATE processing_jobs
         SET status = 'paused', paused_at = CURRENT_TIMESTAMP,
             error_message = 'Recovered after application restart; ready to resume from checkpoint',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [row.id]
      );
      await appendJobLog(tx, row.id, 'warn', 'Recovered interrupted job after application restart; reset claimed batches to pending.');
    });
    recoveredIds.push(row.id);

    if (options.autoResume) {
      await resumeJob(db, row.id);
    }
  }

  return recoveredIds;
}

export async function listJobs(db: Database, options: { page?: number; pageSize?: number; jobType?: string } = {}) {
  const page = Math.max(1, options.page || 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize || 20));
  const offset = (page - 1) * pageSize;

  const where = options.jobType ? `WHERE job_type = ?` : '';
  const params = options.jobType ? [options.jobType] : [];

  const totalRow = await db.get<{ total: number }>(`SELECT COUNT(*) as total FROM processing_jobs ${where}`, params);
  const items = await db.all<any[]>(
    `SELECT pj.*,
       (SELECT COUNT(*) FROM job_batches jb WHERE jb.processing_job_id = pj.id AND jb.status = 'completed') as completed_batches,
       (SELECT COUNT(*) FROM job_batches jb WHERE jb.processing_job_id = pj.id) as total_batches
     FROM processing_jobs pj
     ${where}
     ORDER BY pj.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const total = totalRow?.total || 0;
  return { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

export async function getJobDetails(db: Database, jobId: number) {
  const job = await db.get<any>(`SELECT * FROM processing_jobs WHERE id = ?`, [jobId]);
  if (!job) return null;
  const batches = await db.all<any[]>(
    `SELECT id, batch_index, item_count, status, worker_id, attempts, max_attempts, duration_ms, last_error, completed_at
     FROM job_batches WHERE processing_job_id = ? ORDER BY batch_index ASC LIMIT 100`,
    [jobId]
  );
  const deadLetters = await db.all<any[]>(
    `SELECT * FROM job_dead_letters WHERE processing_job_id = ? ORDER BY id DESC LIMIT 100`,
    [jobId]
  );
  const logs = await db.all<any[]>(
    `SELECT * FROM job_logs WHERE processing_job_id = ? ORDER BY id DESC LIMIT 100`,
    [jobId]
  );
  return { job, batches, deadLetters, logs };
}
