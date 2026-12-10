import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { deploymentsNeedQuitConfirmation } from './quit-check'

let server: Server | null = null

/** A real local server answering `/api/deployments` with `status` and `body`. */
async function serve(status: number, body: string): Promise<string> {
  server = createServer((req, res) => {
    if (req.url !== '/api/deployments') {
      res.writeHead(404).end()
      return
    }
    res.writeHead(status, { 'content-type': 'application/json' }).end(body)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}

afterEach(async () => {
  if (server) await new Promise((resolve) => server!.close(resolve))
  server = null
})

describe('deploymentsNeedQuitConfirmation', () => {
  it('is true when a deployment is queued or running', async () => {
    const origin = await serve(200, JSON.stringify({ deployments: [{ status: 'succeeded' }, { status: 'running' }] }))
    expect(await deploymentsNeedQuitConfirmation(origin)).toBe(true)
  })

  it('is false when nothing is in flight', async () => {
    const origin = await serve(200, JSON.stringify({ deployments: [{ status: 'draft' }, { status: 'failed' }] }))
    expect(await deploymentsNeedQuitConfirmation(`${origin}/`)).toBe(false)
  })

  it('never blocks quitting when the check fails', async () => {
    const origin = await serve(500, '{"error":"boom"}')
    expect(await deploymentsNeedQuitConfirmation(origin)).toBe(false)
    await new Promise((resolve) => server!.close(resolve))
    server = null
    expect(await deploymentsNeedQuitConfirmation(origin)).toBe(false)
  })

  it('ignores a body without a deployments list', async () => {
    const origin = await serve(200, 'not json')
    expect(await deploymentsNeedQuitConfirmation(origin)).toBe(false)
  })
})
