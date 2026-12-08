/**
 * Pure run gate and test-level selection for the Deploy_Runner
 * (Requirements 6.9, 6.11, 9.3, 9.4, 11.1–11.5).
 *
 * These functions back the start route, the validation route, and the
 * assistant, so every caller applies the same rules.
 */
import { createHash } from 'node:crypto'

import type { DeploymentStatus } from '../deployment-types'
import type { OrgType, TestLevel, ValidationStatus } from '../storage/types'

/**
 * Availability of an Environment. Structurally matches the result defined in
 * `lib/environments/registry.ts`, kept local so this module stays dependency-free.
 */
export type GateAvailability =
  | { available: true }
  | {
      available: false
      reason: 'removed' | 'not_authorized' | 'disconnected'
      loginCommand?: string
    }

export type RunGateReason =
  | 'not_queued'
  | 'source_removed'
  | 'source_unavailable'
  | 'target_removed'
  | 'target_unavailable'
  | 'target_busy'
  | 'validation_required'
  | 'validation_stale'
  | 'confirmation_mismatch'

export type RunGateInput = {
  status: DeploymentStatus
  source: GateAvailability
  target: GateAvailability
  targetBusy: boolean
  targetOrgType: OrgType
  targetLabel: string
  validation: {
    status: ValidationStatus
    selectionHash: string | null
    quickDeployEligible: boolean
  }
  currentSelectionHash: string
  /** The label the Local_User typed to confirm a production deployment. */
  typedLabel: string | null | undefined
}

export type RunGateResult =
  | { ok: true; plan: 'deploy' | 'quick' }
  | { ok: false; reasons: RunGateReason[] }

export type ValidationGateInput = Pick<RunGateInput, 'status' | 'source' | 'target'>

export type ValidationGateResult = { ok: true } | { ok: false; reasons: RunGateReason[] }

/** RunLocalTests for production targets; otherwise the requested level, default NoTestRun. */
export function selectTestLevel(target: OrgType, requested: TestLevel | undefined): TestLevel {
  if (target === 'production') return 'RunLocalTests'
  return requested ?? 'NoTestRun'
}

/** sha256 (hex) of the sorted Change ids, so the hash does not depend on order. */
export function selectionHash(changeIds: string[]): string {
  const sorted = [...changeIds].sort()
  return createHash('sha256').update(sorted.join('\n')).digest('hex')
}

/** One selected file of a project-source deployment: its Change, root-relative path, and sha256 of its content. */
export type SelectionFile = { changeId: string; path: string; sha256: string }

/**
 * Selection hash for a Local_Project source (design decision 7): sha256 (hex)
 * over every selected file's Change id, path, and content hash, sorted so the
 * order does not matter. Editing a selected file after a validation changes the
 * hash, so the run gate reports `validation_stale` (R6.4).
 */
export function fileSelectionHash(files: readonly SelectionFile[]): string {
  const lines = files.map((file) => `${file.changeId}\t${file.path}\t${file.sha256}`).sort()
  return createHash('sha256').update(`files\n${lines.join('\n')}`).digest('hex')
}

function availabilityReasons(
  side: 'source' | 'target',
  availability: GateAvailability,
): RunGateReason[] {
  if (availability.available) return []
  if (availability.reason === 'removed') return [`${side}_removed`]
  return [`${side}_unavailable`]
}

/** Status and availability checks shared by the validation and start routes. */
export function checkValidationGate(input: ValidationGateInput): ValidationGateResult {
  const reasons: RunGateReason[] = []
  if (input.status !== 'queued') reasons.push('not_queued')
  reasons.push(...availabilityReasons('source', input.source))
  reasons.push(...availabilityReasons('target', input.target))
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons }
}

/** Decides whether a deployment may start, and how. Returns every failing reason. */
export function checkRunGate(input: RunGateInput): RunGateResult {
  const base = checkValidationGate(input)
  const reasons: RunGateReason[] = base.ok ? [] : [...base.reasons]

  if (input.targetBusy) reasons.push('target_busy')

  const production = input.targetOrgType === 'production'
  if (production) {
    if (input.validation.status !== 'succeeded') {
      reasons.push('validation_required')
    } else if (input.validation.selectionHash !== input.currentSelectionHash) {
      reasons.push('validation_stale')
    }
    if (input.typedLabel !== input.targetLabel) reasons.push('confirmation_mismatch')
  }

  if (reasons.length > 0) return { ok: false, reasons }
  return { ok: true, plan: production && input.validation.quickDeployEligible ? 'quick' : 'deploy' }
}
