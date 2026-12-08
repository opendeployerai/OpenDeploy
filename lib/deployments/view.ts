/**
 * The deployment shape the API returns: the stored `Deployment` plus the four
 * steps to display. Client components import this module, so it holds only
 * types and pure functions.
 */

import { DEPLOY_STEPS, type StepState, type StepView } from '../deployment-types'
import type { Deployment } from '../storage/types'

export type DeploymentResource = Deployment & {
  /**
   * The hash the run gate compares a validation against right now. Set by the
   * single-deployment route for project and promotion sources, whose hash covers
   * file content on disk; absent means `selectionHash` is current.
   */
  currentSelectionHash?: string
  /** Stored progress when the Job_Monitor has written some, otherwise derived from the status. */
  steps: StepView[]
}

function uniformSteps(state: StepState): StepView[] {
  return DEPLOY_STEPS.map((label) => ({ label, state }))
}

/** Steps for a deployment with no stored progress. */
export function defaultSteps(status: Deployment['status']): StepView[] {
  switch (status) {
    case 'draft':
    case 'queued':
      return uniformSteps('pending')
    case 'running':
      return DEPLOY_STEPS.map((label, index) => ({ label, state: index === 0 ? 'active' : 'pending' }))
    case 'succeeded':
      return uniformSteps('done')
    case 'failed':
      return DEPLOY_STEPS.map((label, index) => ({ label, state: index === 0 ? 'failed' : 'pending' }))
    case 'canceled':
      return DEPLOY_STEPS.map((label, index) => ({ label, state: index === 0 ? 'canceled' : 'pending' }))
  }
}

export function toDeploymentResource(deployment: Deployment): DeploymentResource {
  return { ...deployment, steps: deployment.progress ?? defaultSteps(deployment.status) }
}
