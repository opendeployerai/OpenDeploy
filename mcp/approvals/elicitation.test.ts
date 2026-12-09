import type { ClientCapabilities } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it } from 'vitest'
import type { ElicitationAnswer, ElicitationPort } from '../tool'
import {
  createElicitationPort,
  ELICITATION_TIMEOUT_MS,
  elicitationMessage,
  supportsFormElicitation,
  tryElicitApproval,
  type ElicitationTimers,
  type TryElicitApprovalArgs,
} from './elicitation'
import type { ApprovalChannel, ApprovalRequest, ApproveResult } from './service'

const CLIENT = { name: 'claude-code', version: '1.2.3' }
const FORM: ClientCapabilities = { elicitation: {} }

function pendingRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'AP0001',
    kind: 'deployment',
    status: 'pending',
    binding: {
      deploymentId: 'D1',
      selectionHash: 'a'.repeat(64),
      validationId: '0Af000000000001',
      targetEnvironmentId: 'E2',
      targetLabel: 'Prod',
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
    ...overrides,
  }
}

const DEPLOYMENT: TryElicitApprovalArgs['deployment'] = {
  targetOrgType: 'production',
  changes: [
    { id: 'ApexClass:A' } as never,
    { id: 'ApexClass:B' } as never,
    { id: 'CustomObject:C__c' } as never,
  ],
  validation: {
    status: 'succeeded',
    jobId: '0Af000000000001',
    testLevel: 'RunLocalTests',
    selectionHash: 'a'.repeat(64),
    quickDeployEligible: true,
    errors: [],
    testFailures: [],
    finishedAt: '2026-05-04T11:59:00.000Z',
  },
}

/** A port that answers with `respond`, recording what it was sent. */
function fakePort(respond: (signal?: AbortSignal) => Promise<ElicitationAnswer>) {
  const sent: { message: string; requestedSchema: unknown; signal?: AbortSignal }[] = []
  const port: ElicitationPort = {
    supported: true,
    request: (params, signal) => {
      sent.push({ ...params, signal })
      return respond(signal)
    },
  }
  return { port, sent }
}

function fakeApprovals(result: ApproveResult = { ok: true, request: pendingRequest({ status: 'consumed' }), deployment: {} as never, plan: 'quick' }) {
  const calls: [string, string, ApprovalChannel][] = []
  return {
    calls,
    approve: async (id: string, label: string, channel: ApprovalChannel) => {
      calls.push([id, label, channel])
      return result
    },
  }
}

/** Timers that fire only when the test calls `fire()`. */
function manualTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>()
  let next = 1
  const timers: ElicitationTimers & { fire(): void; scheduled(): number[] } = {
    setTimeout: (fn, ms) => {
      pending.set(next, { fn, ms })
      return next++
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number)
    },
    fire: () => {
      for (const [id, t] of [...pending]) {
        pending.delete(id)
        t.fn()
      }
    },
    scheduled: () => [...pending.values()].map((t) => t.ms),
  }
  return timers
}

function args(overrides: Partial<TryElicitApprovalArgs> = {}): TryElicitApprovalArgs {
  return {
    elicit: fakePort(async () => ({ action: 'accept', content: { label: 'Prod' } })).port,
    capabilities: FORM,
    client: CLIENT,
    request: pendingRequest(),
    deployment: DEPLOYMENT,
    settings: { elicitationApproval: true },
    approvals: fakeApprovals(),
    timers: manualTimers(),
    ...overrides,
  }
}

describe('supportsFormElicitation', () => {
  it('counts an empty elicitation object and an explicit form mode', () => {
    expect(supportsFormElicitation({ elicitation: {} })).toBe(true)
    expect(supportsFormElicitation({ elicitation: { form: {} } })).toBe(true)
    expect(supportsFormElicitation({ elicitation: { form: {}, url: {} } })).toBe(true)
  })

  it('does not count url mode alone or a missing capability', () => {
    expect(supportsFormElicitation({ elicitation: { url: {} } })).toBe(false)
    expect(supportsFormElicitation({})).toBe(false)
    expect(supportsFormElicitation(undefined)).toBe(false)
  })
})

describe('tryElicitApproval', () => {
  it('sends nothing when Elicitation_Approval is off', async () => {
    const { port, sent } = fakePort(async () => ({ action: 'accept', content: { label: 'Prod' } }))
    const approvals = fakeApprovals()
    const out = await tryElicitApproval(args({ elicit: port, approvals, settings: { elicitationApproval: false } }))
    expect(out).toEqual({ outcome: 'not_offered' })
    expect(sent).toHaveLength(0)
    expect(approvals.calls).toHaveLength(0)
  })

  it('sends nothing when the client declared only url-mode elicitation or none', async () => {
    for (const capabilities of [{ elicitation: { url: {} } }, {}, undefined] as (ClientCapabilities | undefined)[]) {
      const { port, sent } = fakePort(async () => ({ action: 'accept', content: { label: 'Prod' } }))
      expect(await tryElicitApproval(args({ elicit: port, capabilities }))).toEqual({ outcome: 'not_offered' })
      expect(sent).toHaveLength(0)
    }
  })

  it('asks for the label with a describing message and approves on an exact match', async () => {
    const { port, sent } = fakePort(async () => ({ action: 'accept', content: { label: 'Prod' } }))
    const approvals = fakeApprovals()
    const timers = manualTimers()
    const out = await tryElicitApproval(args({ elicit: port, approvals, timers }))

    expect(out.outcome).toBe('approved')
    expect(approvals.calls).toEqual([['AP0001', 'Prod', { kind: 'mcp-elicitation', client: CLIENT }]])
    expect(sent).toHaveLength(1)
    expect(sent[0].requestedSchema).toMatchObject({
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    })
    expect(Object.keys((sent[0].requestedSchema as { properties: object }).properties)).toEqual(['label'])
    const message = sent[0].message
    for (const part of ['Deploy deployment D1', 'Target: Prod', 'Org type: production', 'Components: 3', 'Test level: RunLocalTests', 'succeeded']) {
      expect(message).toContain(part)
    }
    expect(timers.scheduled()).toEqual([])
  })

  it('schedules the 45 s deadline', async () => {
    const timers = manualTimers()
    let seen: number[] = []
    const { port } = fakePort(async () => {
      seen = timers.scheduled()
      return { action: 'decline' }
    })
    await tryElicitApproval(args({ elicit: port, timers }))
    expect(seen).toEqual([ELICITATION_TIMEOUT_MS])
  })

  it.each([
    ['decline', { action: 'decline' }],
    ['cancel', { action: 'cancel' }],
    ['a different label', { action: 'accept', content: { label: 'prod' } }],
    ['a label with whitespace', { action: 'accept', content: { label: 'Prod ' } }],
    ['no content', { action: 'accept' }],
  ] as [string, ElicitationAnswer][])('keeps the request pending on %s', async (_name, answer) => {
    const approvals = fakeApprovals()
    const out = await tryElicitApproval(args({ elicit: fakePort(async () => answer).port, approvals }))
    expect(out).toEqual({ outcome: 'kept_pending' })
    expect(approvals.calls).toHaveLength(0)
  })

  it('keeps the request pending when the request fails', async () => {
    const approvals = fakeApprovals()
    const port = fakePort(async () => {
      throw new Error('client went away')
    }).port
    expect(await tryElicitApproval(args({ elicit: port, approvals }))).toEqual({ outcome: 'kept_pending' })
    expect(approvals.calls).toHaveLength(0)
  })

  it('aborts and keeps the request pending after the deadline, even if the answer arrives later', async () => {
    const timers = manualTimers()
    const approvals = fakeApprovals()
    let answer: (a: ElicitationAnswer) => void = () => {}
    const { port, sent } = fakePort(() => new Promise((resolve) => (answer = resolve)))
    const pending = tryElicitApproval(args({ elicit: port, approvals, timers }))
    await Promise.resolve()
    timers.fire()
    answer({ action: 'accept', content: { label: 'Prod' } })
    expect(await pending).toEqual({ outcome: 'kept_pending' })
    expect(sent[0].signal?.aborted).toBe(true)
    expect(approvals.calls).toHaveLength(0)
  })

  it('aborts and keeps the request pending when the session closes', async () => {
    const session = new AbortController()
    const approvals = fakeApprovals()
    const { port, sent } = fakePort(() => new Promise(() => {}))
    const pending = tryElicitApproval(args({ elicit: port, approvals, signal: session.signal }))
    await Promise.resolve()
    session.abort()
    expect(await pending).toEqual({ outcome: 'kept_pending' })
    expect(sent[0].signal?.aborted).toBe(true)
    expect(approvals.calls).toHaveLength(0)
  })

  it('sends nothing when the session is already closed', async () => {
    const session = new AbortController()
    session.abort()
    const { port, sent } = fakePort(async () => ({ action: 'accept', content: { label: 'Prod' } }))
    expect(await tryElicitApproval(args({ elicit: port, signal: session.signal }))).toEqual({ outcome: 'kept_pending' })
    expect(sent).toHaveLength(0)
  })

  it('keeps the request pending when approve refuses or throws', async () => {
    const refused = await tryElicitApproval(args({ approvals: fakeApprovals({ ok: false, reason: 'expired' }) }))
    expect(refused).toEqual({ outcome: 'kept_pending', result: { ok: false, reason: 'expired' } })

    const throwing = {
      approve: async () => {
        throw new Error('database locked')
      },
    }
    expect(await tryElicitApproval(args({ approvals: throwing }))).toEqual({ outcome: 'kept_pending' })
  })

  it('falls back to the request client identity when the session has none', async () => {
    const approvals = fakeApprovals()
    await tryElicitApproval(args({ approvals, client: null }))
    expect(approvals.calls[0][2]).toEqual({ kind: 'mcp-elicitation', client: CLIENT })
  })
})

describe('elicitationMessage', () => {
  it('redacts secrets and names a promotion', () => {
    const request = pendingRequest({
      kind: 'promotion',
      binding: {
        ...pendingRequest().binding,
        targetLabel: 'Prod Bearer abcdefghijklmnopqrstuvwxyz0123456789',
        promotion: { projectId: 'P1', promotionId: 'PR1', branchCommit: '1'.repeat(40) },
      },
    })
    const message = elicitationMessage(request, DEPLOYMENT)
    expect(message).toContain('Promote PR1 of project P1')
    expect(message).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789')
  })
})

describe('createElicitationPort', () => {
  it('sends a form-mode request through the SDK server', async () => {
    const calls: unknown[][] = []
    const server = {
      elicitInput: async (params: unknown, options: unknown) => {
        calls.push([params, options])
        return { action: 'accept' as const, content: { label: 'Prod' } }
      },
    }
    const port = createElicitationPort(server as never, FORM)
    expect(port.supported).toBe(true)
    const signal = new AbortController().signal
    const answer = await port.request({ message: 'm', requestedSchema: { type: 'object', properties: {} } }, signal)
    expect(answer).toEqual({ action: 'accept', content: { label: 'Prod' } })
    expect(calls[0]).toEqual([{ mode: 'form', message: 'm', requestedSchema: { type: 'object', properties: {} } }, { signal }])
  })

  it('refuses to send when the client lacks form mode', async () => {
    const port = createElicitationPort({ elicitInput: async () => ({ action: 'cancel' }) } as never, { elicitation: { url: {} } })
    expect(port.supported).toBe(false)
    await expect(port.request({ message: 'm', requestedSchema: { type: 'object', properties: {} } })).rejects.toThrow()
  })
})
