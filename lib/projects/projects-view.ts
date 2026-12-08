/**
 * Browser-safe helpers for the projects list screen (task 18.1).
 * Pure functions only, so they can be tested without a DOM.
 */

import type { ProjectAvailability } from './registry'

/** Same limit the registry enforces (R1.4). */
export const PROJECT_LABEL_MAX_LENGTH = 40

export type AddProjectKind = 'create' | 'register' | 'clone'

export const ADD_PROJECT_KIND_LABELS: Record<AddProjectKind, string> = {
  create: 'Create new',
  register: 'Register existing',
  clone: 'Clone from Remote',
}

/** Text and tone for the availability badge (R1.6, R1.7). */
export function availabilityBadge(availability: ProjectAvailability): { text: string; available: boolean; hint: string | null } {
  if (availability.available) return { text: 'Available', available: true, hint: null }
  return availability.reason === 'missing_root'
    ? { text: 'Unavailable', available: false, hint: 'The project folder cannot be found.' }
    : { text: 'Unavailable', available: false, hint: 'The folder is no longer a Salesforce DX project.' }
}

/** Text for the Version_Control badge (R12.3). */
export function versionControlBadge(versionControl: boolean): string {
  return versionControl ? 'Version control on' : 'Version control off'
}

export type AddProjectFields = {
  kind: AddProjectKind
  label: string
  /** Parent folder for `create` and `clone`, or the project folder for `register`. */
  path: string
  remoteUrl: string
}

export type AddProjectCheck =
  | { ok: true; body: Record<string, string> }
  | { ok: false; field: 'label' | 'path' | 'remoteUrl'; message: string }

/** Checks the dialog fields before they are sent and builds the request body (R1.1, R1.3, R1.4, R7.4). */
export function buildAddProjectBody(fields: AddProjectFields): AddProjectCheck {
  const label = fields.label.trim()
  if (label === '') return { ok: false, field: 'label', message: 'Enter a label.' }
  if (label.length > PROJECT_LABEL_MAX_LENGTH) {
    return { ok: false, field: 'label', message: `The label must be ${PROJECT_LABEL_MAX_LENGTH} characters or fewer.` }
  }
  const path = fields.path.trim()
  if (path === '') {
    return {
      ok: false,
      field: 'path',
      message: fields.kind === 'register' ? 'Enter the project folder.' : 'Enter the parent folder.',
    }
  }
  if (fields.kind === 'register') return { ok: true, body: { kind: 'register', root: path, label } }
  if (fields.kind === 'create') return { ok: true, body: { kind: 'create', parentDir: path, label } }
  const remoteUrl = fields.remoteUrl.trim()
  if (remoteUrl === '') return { ok: false, field: 'remoteUrl', message: 'Enter the Remote URL.' }
  return { ok: true, body: { kind: 'clone', parentDir: path, label, remoteUrl } }
}
