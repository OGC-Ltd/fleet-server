/**
 * Sweep when each dashcam last connected to VSS, once a night (modules/
 * dashcam/vss-last-seen), a BullMQ repeatable like the nightly alarm capture.
 *
 * Runs in the vss-worker process beside the 5-minute sync and the nightly
 * capture, sharing their VSS queue — so it never overlaps another VSS search,
 * it simply takes its turn. Measured on the live account 9 Dec 2026: 344
 * devices asked, 0 failures, 690 s.
 *
 * Scheduled AFTER the alarm capture (01:30 EAT) rather than beside it: both
 * are VSS-heavy and the capture matters more, so this one takes the quieter
 * hour behind it. A cycle that overruns its budget writes what it got and
 * leaves the rest for the next night, oldest reading first.
 *
 * VSS_LAST_SEEN: 'apply' (default) or 'off'. Until the migration has made the
 * table, each cycle logs that and writes nothing.
 */

import { Queue, type Job } from 'bullmq'
import { TracedWorker as Worker } from '../tracing.js'
import { getQueueRedis } from '../redis.js'
import { env } from '../../config/env.js'
import { logger } from '../logger.js'
import { sweepLastSeen, type LastSeenSweep } from '../../modules/dashcam/vss-last-seen.js'

export const VSS_LAST_SEEN_QUEUE = 'vss-last-seen'
const SWEEP_JOB = 'vss-last-seen:nightly'

const noop = { async stop() {} }
let queue: Queue | null = null
let worker: Worker | null = null
let running = false

/** One cycle. Exported to run by hand or from a test. */
export async function runLastSeenSweep(): Promise<LastSeenSweep> {
  return sweepLastSeen({ budgetMs: env.VSS_LAST_SEEN_BUDGET_MS })
}

export async function startVssLastSeen(): Promise<{ stop: () => Promise<void> }> {
  if (env.VSS_LAST_SEEN === 'off') {
    logger.warn('VSS_LAST_SEEN=off — the nightly last-seen sweep is NOT scheduled')
    return noop
  }
  const connection = getQueueRedis()
  if (!connection) {
    logger.warn('No REDIS_URL — VSS last-seen sweep NOT started')
    return noop
  }

  queue = new Queue(VSS_LAST_SEEN_QUEUE, { connection })
  // Repeatable jobs accumulate in Redis when their schedule changes.
  for (const r of await queue.getRepeatableJobs()) {
    if (r.name === SWEEP_JOB) await queue.removeRepeatableByKey(r.key)
  }
  await queue.add(SWEEP_JOB, {}, {
    repeat:           { pattern: env.VSS_LAST_SEEN_CRON },
    removeOnComplete: { count: 14 },
    removeOnFail:     { count: 14 },
    // One retry only: a failed sweep is not urgent, the next night has it.
    attempts:         1,
  })

  worker = new Worker(VSS_LAST_SEEN_QUEUE, async (job: Job) => {
    if (job.name !== SWEEP_JOB) return
    if (running) {
      logger.warn({ jobId: job.id }, 'VSS last-seen: previous sweep still running — skipping this tick')
      return
    }
    running = true
    try { return await runLastSeenSweep() } finally { running = false }
  }, { connection, concurrency: 1 })

  worker.on('failed', (job, err) => logger.error({ err, jobId: job?.id }, 'VSS last-seen sweep failed'))

  logger.info({ queue: VSS_LAST_SEEN_QUEUE, cron: env.VSS_LAST_SEEN_CRON }, 'VSS last-seen sweep scheduled')

  return {
    async stop() {
      await worker?.close()
      await queue?.close()
      worker = null
      queue = null
    },
  }
}
