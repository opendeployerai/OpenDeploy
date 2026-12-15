// Optional Elicitation_Approval (R8).
//
// When the Local_User has turned Elicitation_Approval on and the MCP_Client
// declared form-mode elicitation, the tool call that created a pending
// Approval_Request asks the human at the client to type the target label. An
// exact match approves through `approvals.approve` with the
// `mcp-elicitation` channel, so the same binding re-check, run gate, and start
// apply (R8.3). Anything else keeps the request pending for the UI (R8.4).
// When the switch is off or the client lacks form mode, nothing is sent
// (R8.5). The message passes through the MCP redaction (R19.4).
//
// This module is the seam for the 2026-07-28 move, where elicitation becomes a
// multi round-trip result instead of a server-to-client request.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { ClientCapabilities, ElicitRequestFormParams } from '@modelcontextprotocol/sdk/types.js'
import type { Deployment } from '../../lib/storage/types'
import { redactResult } from '../redact'
import type { ClientIdentity, ElicitationAnswer, ElicitationPort } from '../tool'
import type { ApprovalRequest, ApprovalService, ApproveResult } from './service'

/** The elicitation is abandoned after 45 s, so the tool call returns before a typical 60 s client timeout. */
export const ELICITATION_TIMEOUT_MS = 45_000

/** The one field the Local_User fills in. */
export const ELICITATION_LABEL_FIELD = 'label'

/** Used for the approver channel when the client reported no identity at initialize. */
const UNKNOWN_CLIENT: ClientIdentity = { name: 'unknown', version: 'unknown' }

export type ElicitationOutcome =
  /** The answer matched and `approvals.approve` ran; `result` says whether the action started. */
  | { outcome: 'approved'; result: ApproveResult }
  /** Declined, canceled, aborted, timed out, failed, mismatched, or refused by `approve`; the request stays pending. */
  | { outcome: 'kept_pending'; result?: ApproveResult }
  /** Elicitation_Approval is off or the client has no form-mode elicitation; nothing was sent. */
  | { outcome: 'not_offered' }

/** Timer functions, injected so tests drive the 45 s timeout with a fake clock. */
export type ElicitationTimers = {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const REAL_TIMERS: ElicitationTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export type TryElicitApprovalArgs = {
  /** This session's elicitation sender. */
  elicit: ElicitationPort
  /** What the client declared at initialize. */
  capabilities: ClientCapabilities | undefined
  /** The Client_Identity recorded with the approval. */
  client: ClientIdentity | null
  /** The pending request the tool call just created or found. */
  request: ApprovalRequest
  /** The bound deployment, for the org type, component count, and validation result in the message. */
  deployment: Pick<Deployment, 'targetOrgType' | 'changes' | 'validation'>
  settings: { elicitationApproval: boolean }
  approvals: Pick<ApprovalService, 'approve'>
  /** Aborted when the session closes (or the tool call is canceled). */
  signal?: AbortSignal
  timeoutMs?: number
  timers?: ElicitationTimers
}

/**
 * True when the client declared form-mode elicitation. An empty
 * `elicitation: {}` is form mode (2025-06-18 and the SDK's own
 * normalization); `form` present is form mode; an object with only `url` (and
 * no `form`) is not.
 */
export function supportsFormElicitation(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation as Record<string, unknown> | undefined
  if (elicitation === null || typeof elicitation !== 'object') return false
  if ('form' in elicitation && elicitation.form !== undefined) return true
  return !('url' in elicitation && elicitation.url !== undefined)
}

/** The request schema: one required string, `label`. */
export function labelSchema(): { type: 'object'; properties: Record<string, unknown>; required: string[] } {
  return {
    type: 'object',
    properties: {
      [ELICITATION_LABEL_FIELD]: {
        type: 'string',
        title: 'Target Environment label',
        description: 'Type the target Environment label exactly to approve.',
      },
    },
    required: [ELICITATION_LABEL_FIELD],
  }
}

/**
 * The message shown to the Local_User: the action, the target label, the
 * org type, the component count, the test level, and the validation result.
 * Redacted before it leaves the server (R19.4).
 */
export function elicitationMessage(request: ApprovalRequest, deployment: TryElicitApprovalArgs['deployment']): string {
  const { binding } = request
  const action =
    request.kind === 'promotion' && binding.promotion
      ? `Promote ${binding.promotion.promotionId} of project ${binding.promotion.projectId} (deployment ${binding.deploymentId})`
      : `Deploy deployment ${binding.deploymentId}`
  const count = deployment.changes.length
  const validation = deployment.validation
  const validationText =
    validation.status === 'succeeded'
      ? `succeeded (validation ${validation.jobId ?? binding.validationId}${validation.quickDeployEligible ? ', quick deploy eligible' : ''})`
      : validation.status
  const text = [
    `An agent asks to run an approval-gated action (approval ${request.id}).`,
    `Action: ${action}`,
    `Target: ${binding.targetLabel}`,
    `Org type: ${deployment.targetOrgType}`,
    `Components: ${count}`,
    `Test level: ${binding.testLevel}`,
    `Check-only validation: ${validationText}`,
    `To approve, type the target label "${binding.targetLabel}" exactly. Decline or cancel to leave the request pending in OpenDeployer.`,
  ].join('\n')
  return redactResult(text)
}

/**
 * Offers the Local_User an in-client approval of a pending request (R8.2 to
 * R8.5). Never throws: every failure keeps the request pending.
 */
export async function tryElicitApproval(args: TryElicitApprovalArgs): Promise<ElicitationOutcome> {
  if (!args.settings.elicitationApproval || !supportsFormElicitation(args.capabilities)) {
    return { outcome: 'not_offered' }
  }

  const answer = await askWithDeadline(args)
  if (answer === null || answer.action !== 'accept') return { outcome: 'kept_pending' }

  const typed = answer.content?.[ELICITATION_LABEL_FIELD]
  // Byte-for-byte equality, no trimming or case folding (R8.3, R8.4).
  if (typeof typed !== 'string' || typed !== args.request.binding.targetLabel) return { outcome: 'kept_pending' }

  const client = args.client ?? args.request.clientIdentity ?? UNKNOWN_CLIENT
  let result: ApproveResult
  try {
    result = await args.approvals.approve(args.request.id, typed, { kind: 'mcp-elicitation', client })
  } catch {
    return { outcome: 'kept_pending' }
  }
  // A refusal before `approved` (label, expiry, invalidation) leaves the request pending or closed;
  // `failed_to_start` is a decision already recorded, so it counts as approved with its result.
  if (result.ok || result.reason === 'failed_to_start') return { outcome: 'approved', result }
  return { outcome: 'kept_pending', result }
}

/**
 * Sends the elicitation and waits for the answer, the 45 s deadline, or the
 * session signal, whichever comes first. Null when no usable answer arrived.
 */
async function askWithDeadline(args: TryElicitApprovalArgs): Promise<ElicitationAnswer | null> {
  if (args.signal?.aborted) return null
  const timers = args.timers ?? REAL_TIMERS
  const controller = new AbortController()
  let settle: (value: null) => void = () => {}
  const stopped = new Promise<null>((resolve) => {
    settle = resolve
  })
  const stop = () => {
    controller.abort()
    settle(null)
  }
  const handle = timers.setTimeout(stop, args.timeoutMs ?? ELICITATION_TIMEOUT_MS)
  args.signal?.addEventListener('abort', stop, { once: true })

  try {
    const message = elicitationMessage(args.request, args.deployment)
    const sent = args.elicit
      .request({ message, requestedSchema: labelSchema() }, controller.signal)
      .catch(() => null)
    const answer = await Promise.race([sent, stopped])
    return controller.signal.aborted ? null : answer
  } catch {
    return null
  } finally {
    timers.clearTimeout(handle)
    args.signal?.removeEventListener('abort', stop)
  }
}

/**
 * The ElicitationPort for one SDK session. `supported` follows
 * `supportsFormElicitation`; `request` sends a form-mode `elicitation/create`.
 */
export function createElicitationPort(server: Pick<Server, 'elicitInput'>, capabilities: ClientCapabilities | undefined): ElicitationPort {
  const supported = supportsFormElicitation(capabilities)
  return {
    supported,
    async request(params, signal) {
      if (!supported) throw new Error('The MCP client did not declare form-mode elicitation.')
      const formParams = { mode: 'form', ...params } as ElicitRequestFormParams
      const result = await server.elicitInput(formParams, { signal })
      return { action: result.action, content: result.content as ElicitationAnswer['content'] }
    },
  }
}
