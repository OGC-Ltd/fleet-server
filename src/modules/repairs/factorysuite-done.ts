/**
 * A job FactorySuite marked done, and who may verify it (operator,
 * 2026-12-23): "once the job is completed in factory suite, the technician who
 * accepted the job in our site gets an email notification, then they can
 * confirm".
 *
 * Verifying is `repair:verify`, which the technician role does not hold. This
 * is the one exception, and a narrow one: the technician who ACCEPTED the job
 * may verify it, and only while it stands completed by FactorySuite (nobody
 * here completed it). Every other job is verified as before; the Control Room
 * still verifies these too. Pure, so the route, the service and the site agree.
 */

const BY = 'FactorySuite'

export interface DoneShape {
  stage:        string
  completedById: string | null
  stageHistory: unknown
}

/**
 * Completed by FactorySuite: the move INTO completed was FactorySuite's, and
 * no one here completed it. Entries logged while the job already stood
 * completed are notes, not moves: FactorySuite's acknowledgements of our
 * events land under the organisation's name ("Offgrid acknowledged the
 * accepted job"), and reading the newest of them refused MUFINDI - FT 13's
 * technician (SR-2026-0003, 2026-12-24). So walk back over the trailing run
 * of completed (and stageless) entries and judge its first.
 */
export function doneInFactorySuite(job: DoneShape): boolean {
  if (job.stage !== 'completed' || job.completedById) return false
  const trail = Array.isArray(job.stageHistory) ? (job.stageHistory as { stage?: string; byName?: string | null }[]) : []
  let moveIn: { stage?: string; byName?: string | null } | null = null
  for (let i = trail.length - 1; i >= 0; i--) {
    const stage = trail[i]?.stage
    if (stage === 'completed') moveIn = trail[i]!
    else if (stage) break
  }
  return moveIn?.byName === BY
}

/** The technician who accepted the job, on a job FactorySuite marked done. */
export function assigneeMayVerify(
  job: DoneShape & { assignedToId: string | null; assignmentStatus: string | null },
  userId: string | null | undefined,
): boolean {
  return !!userId && job.assignedToId === userId && job.assignmentStatus === 'accepted' && doneInFactorySuite(job)
}
