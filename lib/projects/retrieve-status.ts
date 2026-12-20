import type { RetrieveJobView } from '@/lib/projects/retrieve-job-view'

/** What the Retrieve_Status shows for the current or most recent Retrieve_Job. */
export type RetrieveStatusState =
  | { kind: 'idle' }
  | { kind: 'running'; job: RetrieveJobView }
  | { kind: 'succeeded'; job: RetrieveJobView }
  | { kind: 'failed'; job: RetrieveJobView }
  /** The Retrieve_Job_Route answered 404 while polling (R1.10). */
  | { kind: 'lost'; jobId: string }

export type RetrieveStatusEvent =
  | { type: 'started'; job: RetrieveJobView }
  | { type: 'polled'; job: RetrieveJobView }
  | { type: 'not_found' }
  | { type: 'dismissed' }

/** How often the Project_Page polls a running Retrieve_Job (R1.3). */
export const RETRIEVE_JOB_POLL_MS = 2_000

export const IDLE_RETRIEVE_STATUS: RetrieveStatusState = { kind: 'idle' }

function fromJob(job: RetrieveJobView): RetrieveStatusState {
  if (job.status === 'succeeded') return { kind: 'succeeded', job }
  if (job.status === 'failed') return { kind: 'failed', job }
  return { kind: 'running', job }
}

export function retrieveStatusReducer(state: RetrieveStatusState, event: RetrieveStatusEvent): RetrieveStatusState {
  switch (event.type) {
    case 'started':
      return fromJob(event.job)
    case 'polled':
      // Only the job being watched moves the status; a late poll after it finished is ignored.
      if (state.kind !== 'running' || state.job.id !== event.job.id) return state
      return fromJob(event.job)
    case 'not_found':
      return state.kind === 'running' ? { kind: 'lost', jobId: state.job.id } : state
    case 'dismissed':
      // A running job cannot be dismissed (R1.11 covers finished ones).
      return state.kind === 'running' ? state : IDLE_RETRIEVE_STATUS
  }
}

/** The polling interval for the Retrieve_Job_Route: 2 s while running, otherwise off. */
export function jobPollInterval(state: RetrieveStatusState): number {
  return state.kind === 'running' ? RETRIEVE_JOB_POLL_MS : 0
}

/** Elapsed time since `startedAt`, such as "12 s" or "3 min 4 s". */
export function elapsedLabel(startedAt: string, now: number): string {
  const start = Date.parse(startedAt)
  const seconds = Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 1000)) : 0
  if (seconds < 60) return `${seconds} s`
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`
}
