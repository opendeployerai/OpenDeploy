import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@/lib/storage/memory'
import { recordDeploymentOrigin, recordStoryOrigin, startedBy, startedByMap } from './origins'
import type { ToolContext } from './tool'

function ctx(storage: MemoryStorage, client: { name: string; version: string } | null) {
  const session: ToolContext['session'] = { id: 's1', transport: 'stdio', client, capabilities: undefined }
  return { session, services: { storage } }
}

describe('origins', () => {
  it('records the creating client once and reports records without one as started by the user', async () => {
    const storage = new MemoryStorage()
    await recordDeploymentOrigin(ctx(storage, { name: 'claude-code', version: '2.1.0' }), 'd1')
    await recordDeploymentOrigin(ctx(storage, { name: 'cursor', version: '1.0.0' }), 'd1')
    await recordDeploymentOrigin(ctx(storage, null), 'd2')

    const map = await startedByMap(storage, 'deployment', ['d1', 'd2', 'd3'])
    expect(map.get('d1')).toEqual({ kind: 'agent', client: 'claude-code', version: '2.1.0' })
    expect(map.get('d2')).toEqual({ kind: 'user' })
    expect(map.get('d3')).toEqual({ kind: 'user' })
  })

  it('scopes story origins to their project', async () => {
    const storage = new MemoryStorage()
    await recordStoryOrigin(ctx(storage, { name: 'kiro', version: '1' }), 'p1', 'US-0001')
    expect(await startedBy(storage, 'story', 'US-0001', 'p1')).toEqual({ kind: 'agent', client: 'kiro', version: '1' })
    expect(await startedBy(storage, 'story', 'US-0001', 'p2')).toEqual({ kind: 'user' })
  })

  it('logs a failed write instead of failing the call', async () => {
    const storage = new MemoryStorage()
    storage.agentOrigins.record = async () => {
      throw new Error('disk full')
    }
    const lines: string[] = []
    await expect(
      recordDeploymentOrigin(ctx(storage, { name: 'claude-code', version: '2' }), 'd1', { stderr: (line) => lines.push(line) }),
    ).resolves.toBeUndefined()
    expect(lines[0]).toContain('disk full')
  })
})
