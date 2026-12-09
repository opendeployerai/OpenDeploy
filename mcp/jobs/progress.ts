// Progress notifications for `wait_for_job` (R16.6, R19.4).
//
// `createProgressReporter` turns the job views a wait observes into
// `notifications/progress` messages. It sends one only when the request
// carried a progress token, at most once per PROGRESS_MIN_INTERVAL_MS, and
// only when the step or the counts differ from the last one sent. `progress`
// is a counter that increases with every notification; `message` is the
// redacted step text; `total` is the job's reported total, when it has one.
//
// The tool wires `send` to the handler's `extra.sendNotification`. A failed
// send is ignored: a lost notification must not fail the wait.

import { redactResult } from '../redact'
import type { AgentJobView } from './service'

/** R16.6: at most one notification per second. */
export const PROGRESS_MIN_INTERVAL_MS = 1_000

export type ProgressToken = string | number

export type ProgressNotification = {
  method: 'notifications/progress'
  params: { progressToken: ProgressToken; progress: number; total?: number; message?: string }
}

export type ProgressReporterDeps = {
  /** `_meta.progressToken` of the request. Absent means no notifications are sent. */
  progressToken?: ProgressToken | null
  send: (notification: ProgressNotification) => Promise<void> | void
  /** Epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number
}

export interface ProgressReporter {
  /** Sends a notification for `job` when it is due. Resolves true when one was sent. */
  report(job: Pick<AgentJobView, 'step' | 'progress'>): Promise<boolean>
}

/** The step and counts a notification describes; equal fingerprints mean nothing changed. */
export function progressFingerprint(job: Pick<AgentJobView, 'step' | 'progress'>): string {
  const p = job.progress
  return JSON.stringify([job.step, p.components, p.tests, p.done ?? null, p.total ?? null])
}

export function createProgressReporter(deps: ProgressReporterDeps): ProgressReporter {
  const token = deps.progressToken
  const now = deps.now ?? Date.now
  let last: string | null = null
  let lastSentAt = -Infinity
  let counter = 0

  return {
    async report(job) {
      if (token === undefined || token === null) return false
      const fp = progressFingerprint(job)
      if (fp === last) return false
      const at = now()
      if (at - lastSentAt < PROGRESS_MIN_INTERVAL_MS) return false
      last = fp
      lastSentAt = at
      counter += 1
      const params: ProgressNotification['params'] = { progressToken: token, progress: counter }
      const total = job.progress.total
      if (typeof total === 'number') params.total = total
      if (job.step) params.message = redactResult(job.step)
      try {
        await deps.send({ method: 'notifications/progress', params })
      } catch {
        // The client may be gone; the wait notices through its signal.
      }
      return true
    },
  }
}
