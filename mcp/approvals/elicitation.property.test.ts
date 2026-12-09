// Feature: mcp-server, Property 22: Elicitation approval is offered exactly when enabled and the client declared form-mode elicitation, and only an exact matching label approves through it
// **Validates: Requirements 8.2, 8.3, 8.4, 8.5**

import type { ClientCapabilities } from '@modelcontextprotocol/sdk/types.js'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ClientIdentity, ElicitationAnswer, ElicitationPort } from '../tool'
import { ELICITATION_TIMEOUT_MS, tryElicitApproval, type ElicitationTimers, type TryElicitApprovalArgs } from './elicitation'
import type { ApprovalChannel, ApprovalRequest, ApproveResult } from './service'

const CLIENT: ClientIdentity = { name: 'claude-code', version: '1.2.3' }

type CapShape = 'undefined' | 'empty' | 'elicitation-empty' | 'form' | 'url' | 'form+url' | 'junk-null' | 'junk-string' | 'junk-other-key'

function capabilitiesFor(shape: CapShape): ClientCapabilities | undefined {
  switch (shape) {
    case 'undefined':
      return undefined
    case 'empty':
      return {}
    case 'elicitation-empty':
      return { elicitation: {} }
    case 'form':
      return { elicitation: { form: {} } } as ClientCapabilities
    case 'url':
      return { elicitation: { url: {} } } as ClientCapabilities
    case 'form+url':
      return { elicitation: { form: {}, url: {} } } as ClientCapabilities
    case 'junk-null':
      return { elicitation: null } as unknown as ClientCapabilities
    case 'junk-string':
      return { elicitation: 'yes' } as unknown as ClientCapabilities
    case 'junk-other-key':
      return { sampling: {}, roots: {} } as ClientCapabilities
  }
}

/** Form mode per the spec: an elicitation object with `form`, or one with neither `form` nor `url`. */
const FORM_SHAPES: ReadonlySet<CapShape> = new Set(['elicitation-empty', 'form', 'form+url'])

type AnswerKind =
  | { kind: 'accept-exact' }
  | { kind: 'accept-near'; mutate: 'trailing-space' | 'leading-space' | 'case' | 'drop-last' | 'append' | 'nfd' }
  | { kind: 'accept-missing' }
  | { kind: 'accept-non-string' }
  | { kind: 'accept-other'; label: string }
  | { kind: 'decline' }
  | { kind: 'cancel' }
  | { kind: 'throw' }
  | { kind: 'timeout'; lateAccept: boolean }
  | { kind: 'abort'; lateAccept: boolean }

type ApproveKind = 'ok' | 'failed_to_start' | 'refused' | 'throws'

const SECRET_PREFIX = 'zqX9'

const answerArb: fc.Arbitrary<AnswerKind> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ kind: 'accept-exact' } as AnswerKind) },
  {
    weight: 3,
    arbitrary: fc
      .constantFrom('trailing-space', 'leading-space', 'case', 'drop-last', 'append', 'nfd' as const)
      .map((mutate) => ({ kind: 'accept-near', mutate }) as AnswerKind),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'accept-missing' } as AnswerKind) },
  { weight: 1, arbitrary: fc.constant({ kind: 'accept-non-string' } as AnswerKind) },
  { weight: 1, arbitrary: fc.string({ maxLength: 12 }).map((label) => ({ kind: 'accept-other', label }) as AnswerKind) },
  { weight: 1, arbitrary: fc.constant({ kind: 'decline' } as AnswerKind) },
  { weight: 1, arbitrary: fc.constant({ kind: 'cancel' } as AnswerKind) },
  { weight: 1, arbitrary: fc.constant({ kind: 'throw' } as AnswerKind) },
  { weight: 1, arbitrary: fc.boolean().map((lateAccept) => ({ kind: 'timeout', lateAccept }) as AnswerKind) },
  { weight: 1, arbitrary: fc.boolean().map((lateAccept) => ({ kind: 'abort', lateAccept }) as AnswerKind) },
)

const labelArb = fc.oneof(
  fc.string({ minLength: 1, maxLength: 16 }),
  fc.constantFrom('Prod', 'UAT', 'Staging (EU)', 'prod-ä', 'Ünïcode é'),
)

function nearMiss(label: string, mutate: Extract<AnswerKind, { kind: 'accept-near' }>['mutate']): string {
  switch (mutate) {
    case 'trailing-space':
      return `${label} `
    case 'leading-space':
      return ` ${label}`
    case 'case': {
      const flipped = label.toUpperCase() === label ? label.toLowerCase() : label.toUpperCase()
      return flipped === label ? `${label}x` : flipped
    }
    case 'drop-last':
      return label.slice(0, -1)
    case 'append':
      return `${label}!`
    case 'nfd': {
      const decomposed = label.normalize('NFD')
      return decomposed === label ? `${label}\u0301` : decomposed
    }
  }
}

function pendingRequest(targetLabel: string): ApprovalRequest {
  return {
    id: 'AP0001',
    kind: 'deployment',
    status: 'pending',
    binding: {
      deploymentId: 'D1',
      selectionHash: 'a'.repeat(64),
      validationId: '0Af000000000001',
      targetEnvironmentId: 'E2',
      targetLabel,
      testLevel: 'RunLocalTests',
    },
    bindingHash: 'h'.repeat(64),
    clientIdentity: CLIENT,
    agentJobId: null,
    requestedAt: '2026-05-04T12:00:00.000Z',
    expiresAt: '2026-05-05T12:00:00.000Z',
    decidedAt: null,
    approverChannel: null,
    failureReasons: [],
    invalidatedBy: null,
  }
}

function deployment(jobId: string): TryElicitApprovalArgs['deployment'] {
  return {
    targetOrgType: 'production',
    changes: [{ id: 'ApexClass:A' } as never],
    validation: {
      status: 'succeeded',
      jobId,
      testLevel: 'RunLocalTests',
      selectionHash: 'a'.repeat(64),
      quickDeployEligible: true,
      errors: [],
      testFailures: [],
      finishedAt: '2026-05-04T11:59:00.000Z',
    },
  }
}

function approveResultFor(kind: ApproveKind, request: ApprovalRequest): ApproveResult {
  switch (kind) {
    case 'ok':
      return { ok: true, request: { ...request, status: 'consumed' }, deployment: {} as never, plan: 'quick' }
    case 'failed_to_start':
      return { ok: false, reason: 'failed_to_start', request: { ...request, status: 'failed_to_start' }, gateReasons: ['busy'] }
    case 'refused':
      return { ok: false, reason: 'expired' }
    case 'throws':
      return { ok: false, reason: 'not_found' } // unused; the fake throws instead
  }
}

/** Timers that fire only when the test calls `fire()`. */
function manualTimers() {
  const pending = new Map<number, () => void>()
  let next = 1
  const timers: ElicitationTimers & { fire(): void } = {
    setTimeout: (fn) => {
      pending.set(next, fn)
      return next++
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number)
    },
    fire: () => {
      for (const [id, fn] of [...pending]) {
        pending.delete(id)
        fn()
      }
    },
  }
  return timers
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('Property 22: elicitation gating', () => {
  it('sends iff enabled and form-capable; approves iff accept with the byte-exact label; otherwise keeps pending', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom<CapShape>('undefined', 'empty', 'elicitation-empty', 'form', 'url', 'form+url', 'junk-null', 'junk-string', 'junk-other-key'),
        labelArb,
        fc.boolean(),
        fc.stringMatching(/^[A-Za-z0-9]{24}$/),
        answerArb,
        fc.constantFrom<ApproveKind>('ok', 'failed_to_start', 'refused', 'throws'),
        fc.option(fc.constant(CLIENT), { nil: null }),
        async (enabled, capShape, baseLabel, plantInLabel, secretBody, answerKind, approveKind, client) => {
          const secret = `${SECRET_PREFIX}${secretBody}`
          const targetLabel = plantInLabel ? `${baseLabel} Bearer ${secret}` : baseLabel
          const request = pendingRequest(targetLabel)
          const jobId = plantInLabel ? '0Af000000000001' : `Bearer ${secret}`

          let typed: unknown
          let hasContent = true
          switch (answerKind.kind) {
            case 'accept-exact':
              typed = targetLabel
              break
            case 'accept-near':
              typed = nearMiss(targetLabel, answerKind.mutate)
              break
            case 'accept-non-string':
              typed = 42
              break
            case 'accept-other':
              typed = answerKind.label
              break
            case 'accept-missing':
              hasContent = false
              break
            default:
              break
          }
          const acceptAnswer = (): ElicitationAnswer =>
            hasContent ? ({ action: 'accept', content: { label: typed } } as ElicitationAnswer) : { action: 'accept' }

          const sent: { message: string; signal?: AbortSignal }[] = []
          let resolveLate: (a: ElicitationAnswer) => void = () => {}
          const port: ElicitationPort = {
            supported: true,
            request: (params, signal) => {
              sent.push({ message: params.message, signal })
              switch (answerKind.kind) {
                case 'decline':
                  return Promise.resolve({ action: 'decline' })
                case 'cancel':
                  return Promise.resolve({ action: 'cancel' })
                case 'throw':
                  return Promise.reject(new Error('client went away'))
                case 'timeout':
                case 'abort':
                  return new Promise((resolve) => (resolveLate = resolve))
                default:
                  return Promise.resolve(acceptAnswer())
              }
            },
          }

          const calls: [string, string, ApprovalChannel][] = []
          const approvals = {
            approve: async (id: string, label: string, channel: ApprovalChannel) => {
              calls.push([id, label, channel])
              if (approveKind === 'throws') throw new Error('database locked')
              return approveResultFor(approveKind, request)
            },
          }

          const timers = manualTimers()
          const session = new AbortController()
          const pending = tryElicitApproval({
            elicit: port,
            capabilities: capabilitiesFor(capShape),
            client,
            request,
            deployment: deployment(jobId),
            settings: { elicitationApproval: enabled },
            approvals,
            timers,
            signal: session.signal,
            timeoutMs: ELICITATION_TIMEOUT_MS,
          })

          if (answerKind.kind === 'timeout' || answerKind.kind === 'abort') {
            await flush()
            if (answerKind.kind === 'timeout') timers.fire()
            else session.abort()
            if (answerKind.lateAccept) resolveLate({ action: 'accept', content: { label: targetLabel } })
          }
          const out = await pending

          const shouldSend = enabled && FORM_SHAPES.has(capShape)
          expect(sent.length).toBe(shouldSend ? 1 : 0)

          if (!shouldSend) {
            expect(out).toEqual({ outcome: 'not_offered' })
            expect(calls).toHaveLength(0)
            return
          }

          // The message never carries the planted bearer secret (R19.4).
          expect(sent[0].message).not.toContain(secret)

          const exactAccept =
            (answerKind.kind === 'accept-exact' || answerKind.kind === 'accept-near' || answerKind.kind === 'accept-other') &&
            typeof typed === 'string' &&
            typed === targetLabel
          if (!exactAccept) {
            expect(calls).toHaveLength(0)
            expect(out.outcome).toBe('kept_pending')
            return
          }

          expect(calls).toEqual([[request.id, targetLabel, { kind: 'mcp-elicitation', client: client ?? CLIENT }]])
          if (approveKind === 'ok' || approveKind === 'failed_to_start') {
            expect(out.outcome).toBe('approved')
          } else {
            expect(out.outcome).toBe('kept_pending')
          }
        },
      ),
      { numRuns: 200 },
    )
  })
})
