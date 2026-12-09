/**
 * Browser-safe helpers for the user stories screen (task 18.5).
 * Pure functions plus one small fetch wrapper, so they can be tested without a DOM.
 */

/** Same limit the story service enforces (R19.2). */
import type { StartedByView } from '@/lib/agent/origins'

export const STORY_TITLE_MAX_LENGTH = 80

export type StoryRow = {
  id: string
  title: string
  startStageId: string
  changeList: string[]
  /** The Agent that created the story, or `null` for the Local_User (R25.5). */
  startedBy?: StartedByView
}

/** The part of a Local_Change the commit panel needs. */
export type CommitChangeRow = {
  id: string
  type: string
  fullName: string
  class: 'added' | 'modified' | 'deleted'
  files: { path: string; class: 'added' | 'modified' | 'deleted' }[]
}

/** Checks the title before it is sent (R19.2). */
export function checkStoryTitle(title: string): { ok: true; title: string } | { ok: false; message: string } {
  const trimmed = title.trim()
  if (trimmed === '') return { ok: false, message: 'Enter a title for the user story.' }
  if (trimmed.length > STORY_TITLE_MAX_LENGTH) {
    return {
      ok: false,
      message: `A user story title can be at most ${STORY_TITLE_MAX_LENGTH} characters; this one has ${trimmed.length}.`,
    }
  }
  return { ok: true, title: trimmed }
}

/** Deleted components cannot be committed to a story (R19.9). */
export function isSelectableChange(change: { class: string; id: string }): boolean {
  return change.class !== 'deleted' && !change.id.startsWith('unknown:')
}

/** Keeps only ids that are still selectable in `changes`, so a refresh cannot leave a stale selection. */
export function pruneSelection(selected: readonly string[], changes: readonly { class: string; id: string }[]): string[] {
  const allowed = new Set(changes.filter(isSelectableChange).map((c) => c.id))
  return selected.filter((id) => allowed.has(id))
}

export type CommitCheck =
  | { ok: true; message: string }
  | { ok: false; field: 'message' | 'selection'; message: string }

/** Checks the commit form before sending (R19.5). */
export function checkCommitForm(message: string, selected: readonly string[]): CommitCheck {
  if (message.trim() === '') return { ok: false, field: 'message', message: 'Enter a commit message.' }
  if (selected.length === 0) return { ok: false, field: 'selection', message: 'Select at least one component to commit.' }
  return { ok: true, message: message.trim() }
}

/** The request body for the commit route (R19.5, R19.6). */
export function buildCommitBody(
  source: { kind: 'local' } | { kind: 'org'; envId: string },
  ids: readonly string[],
  message: string,
): Record<string, unknown> {
  return source.kind === 'local'
    ? { source: 'local', componentIds: [...ids], message }
    : { source: 'org', sourceEnvId: source.envId, changeIds: [...ids], message }
}

/** An error from the stories routes, keeping the structured fields the screen reacts to. */
export class StoryApiError extends Error {
  readonly status: number
  readonly code: string | null
  readonly files: string[]
  readonly ids: string[]
  readonly missing: string[]

  constructor(message: string, status: number, body: Record<string, unknown>) {
    super(message)
    this.name = 'StoryApiError'
    this.status = status
    this.code = typeof body.code === 'string' ? body.code : null
    this.files = stringList(body.files)
    this.ids = stringList(body.ids)
    this.missing = stringList(body.missing)
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** Sends a request and returns its JSON, or throws a `StoryApiError` that keeps `files`, `ids`, and `missing`. */
export async function requestStoryJson<T>(url: string, init: RequestInit = {}, fallback = 'Request failed.'): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: init.body !== undefined ? { 'Content-Type': 'application/json', ...init.headers } : init.headers,
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const message = typeof record.error === 'string' && record.error.trim() !== '' ? record.error : fallback
    throw new StoryApiError(message, response.status, record)
  }
  return body as T
}

export type CommitFailureView =
  | { kind: 'identity_required'; message: string; missing: string[] }
  | { kind: 'dirty_conflict'; message: string; files: string[] }
  | { kind: 'deleted_selected'; message: string; ids: string[] }
  | { kind: 'other'; message: string }

/** Sorts a commit failure into what the panel shows: the identity prompt, a file list, or a message (R19.7, R19.9, R24.2). */
export function classifyCommitFailure(error: unknown, fallback: string): CommitFailureView {
  if (error instanceof StoryApiError) {
    if (error.code === 'identity_required') return { kind: 'identity_required', message: error.message, missing: error.missing }
    if (error.code === 'dirty_conflict') return { kind: 'dirty_conflict', message: error.message, files: error.files }
    if (error.code === 'deleted_selected') return { kind: 'deleted_selected', message: error.message, ids: error.ids }
    return { kind: 'other', message: error.message }
  }
  return { kind: 'other', message: error instanceof Error && error.message ? error.message : fallback }
}

export type PushOutcome = { status: 'pushed'; remote: string } | { status: 'no_remote' } | { status: 'failed'; message: string }

/** One line saying what happened to the push after a commit (R19.10). */
export function describePush(push: PushOutcome): { text: string; ok: boolean } {
  if (push.status === 'pushed') return { text: `Pushed to ${push.remote}.`, ok: true }
  if (push.status === 'no_remote') return { text: 'Not pushed: this project has no Remote.', ok: true }
  return { text: `The commit was saved, but the push failed: ${push.message}`, ok: false }
}

export type BoardColumnLike = { stage: { id: string; environmentId: string }; cards: { story: { id: string } }[] }

/** The environment id of each story's current stage, from the pipeline board (R23.6). */
export function storyStageEnvironments(board: readonly BoardColumnLike[] | null): Map<string, string> {
  const out = new Map<string, string>()
  for (const column of board ?? []) for (const card of column.cards) out.set(card.story.id, column.stage.environmentId)
  return out
}

/** The label shown for a story's current stage, or a dash when there is no pipeline or board (R19.1). */
export function currentStageLabel(
  storyId: string,
  stageEnvironments: ReadonlyMap<string, string>,
  environmentLabels: ReadonlyMap<string, string>,
): string {
  const envId = stageEnvironments.get(storyId)
  if (envId === undefined) return '—'
  return environmentLabels.get(envId) ?? 'Unknown stage'
}
