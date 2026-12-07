import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { POST } from './route'

// The model stream is replaced: the fake records what the route passed in and
// finishes with a fixed assistant reply through the route's onEnd callback.
// When `providerError` is set, the fake reports it through the route's onError
// the way a failing model stream does, and returns the error text it gets back.
const stream = vi.hoisted(() => ({
  calls: [] as { uiMessages: unknown[] }[],
  reply: { id: 'reply-1', role: 'assistant', parts: [{ type: 'text', text: 'Done.' }] } as {
    id: string
    role: 'assistant'
    parts: { type: string; text: string }[]
  },
  providerError: null as Error | null,
}))

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  createAgentUIStreamResponse: async (options: {
    uiMessages: unknown[]
    onError: (error: unknown) => string
    onEnd: (event: { responseMessage: typeof stream.reply }) => Promise<void>
  }) => {
    stream.calls.push({ uiMessages: options.uiMessages })
    if (stream.providerError) return new Response(options.onError(stream.providerError))
    await options.onEnd({ responseMessage: stream.reply })
    return new Response('stream')
  },
}))

vi.mock('@/lib/deployment-assistant', () => ({
  createDeploymentAssistant: () => ({}),
  AssistantNotConfiguredError: class extends Error {},
}))

const API_KEY = 'sk-test-secret-key-123'

let storage: MemoryStorage

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/assistant', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

function userMessage(id: string, text: string) {
  return { id, role: 'user', parts: [{ type: 'text', text }] }
}

beforeEach(() => {
  stream.calls = []
  stream.providerError = null
  vi.stubEnv('OPENDEPLOY_AI_PROVIDER', 'openai')
  vi.stubEnv('OPENDEPLOY_AI_MODEL', 'gpt-test')
  vi.stubEnv('OPENDEPLOY_AI_API_KEY', API_KEY)
  vi.stubEnv('OPENDEPLOY_AI_BASE_URL', '')
  resetConfigForTests()
  storage = new MemoryStorage()
  setStorageForTests(storage)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  resetConfigForTests()
  resetStorageForTests()
})

describe('POST /api/assistant', () => {
  it('saves the user message, streams with stored history, and saves the reply', async () => {
    const conversation = await storage.conversations.create()

    const response = await post({ conversationId: conversation.id, message: userMessage('u1', 'Deploy the login fix') })
    expect(response.status).toBe(200)

    expect(stream.calls).toHaveLength(1)
    expect(stream.calls[0].uiMessages).toEqual([userMessage('u1', 'Deploy the login fix')])

    const messages = await storage.messages.list(conversation.id)
    expect(messages.map((m) => [m.client_message_id, m.role, m.content])).toEqual([
      ['u1', 'user', 'Deploy the login fix'],
      ['reply-1', 'assistant', 'Done.'],
    ])
    expect((await storage.conversations.get(conversation.id))?.title).toBe('Deploy the login fix')
  })

  it.each([
    ['a tool part', { id: 'u1', role: 'user', parts: [{ type: 'tool-createDeployment', input: {} }] }],
    ['an assistant role', { id: 'u1', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] }],
    ['a file part', { id: 'u1', role: 'user', parts: [{ type: 'file', url: 'x' }] }],
    ['empty text', userMessage('u1', '   ')],
    ['text over the limit', userMessage('u1', 'x'.repeat(20001))],
  ])('rejects a message with %s', async (_label, message) => {
    const conversation = await storage.conversations.create()

    const response = await post({ conversationId: conversation.id, message })
    expect(response.status).toBe(400)
    expect(stream.calls).toHaveLength(0)
    expect(await storage.messages.list(conversation.id)).toEqual([])
  })

  it('returns 400 for a malformed conversation id and 404 for an unknown one', async () => {
    expect((await post({ conversationId: 'nope', message: userMessage('u1', 'hi') })).status).toBe(400)
    const unknown = await post({
      conversationId: '00000000-0000-4000-8000-000000000000',
      message: userMessage('u1', 'hi'),
    })
    expect(unknown.status).toBe(404)
  })

  it('accepts a retried user message id without storing it twice', async () => {
    const conversation = await storage.conversations.create()
    stream.reply = { id: 'reply-a', role: 'assistant', parts: [{ type: 'text', text: 'One.' }] }
    await post({ conversationId: conversation.id, message: userMessage('u1', 'hi') })
    stream.reply = { id: 'reply-b', role: 'assistant', parts: [{ type: 'text', text: 'Two.' }] }

    const retry = await post({ conversationId: conversation.id, message: userMessage('u1', 'hi') })
    expect(retry.status).toBe(200)
    const userRows = (await storage.messages.list(conversation.id)).filter((m) => m.role === 'user')
    expect(userRows).toHaveLength(1)
  })

  it('returns 503 and stores nothing when no AI provider is configured', async () => {
    vi.stubEnv('OPENDEPLOY_AI_PROVIDER', '')
    resetConfigForTests()
    const conversation = await storage.conversations.create()

    const response = await post({ conversationId: conversation.id, message: userMessage('u1', 'hi') })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: expect.any(String), code: 'assistant_disabled' })
    expect(stream.calls).toHaveLength(0)
    expect(await storage.messages.list(conversation.id)).toEqual([])
    expect((await storage.conversations.get(conversation.id))?.title).toBe('New conversation')
  })

  it.each([
    ['openai', 'The OpenAI request failed.'],
    ['anthropic', 'The Anthropic request failed.'],
    ['openai-compatible', 'The OpenAI-compatible request failed.'],
  ])('names the %s provider when the model fails and keeps the user message', async (provider, expected) => {
    vi.stubEnv('OPENDEPLOY_AI_PROVIDER', provider)
    vi.stubEnv('OPENDEPLOY_AI_BASE_URL', provider === 'openai-compatible' ? 'http://localhost:11434/v1' : '')
    resetConfigForTests()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    stream.providerError = new Error(`401 Incorrect API key provided: ${API_KEY} {"error":"invalid_api_key"}`)
    const conversation = await storage.conversations.create()

    const response = await post({ conversationId: conversation.id, message: userMessage('u1', 'Deploy it') })
    const text = await response.text()
    expect(text).toBe(expected)
    expect(text).not.toContain(API_KEY)
    expect(logged.mock.calls.flat().join(' ')).not.toContain(API_KEY)

    const messages = await storage.messages.list(conversation.id)
    expect(messages.map((m) => [m.client_message_id, m.role, m.content])).toEqual([['u1', 'user', 'Deploy it']])
  })

  it('returns 409 when the client message id belongs to an assistant reply', async () => {
    const conversation = await storage.conversations.create()
    await storage.messages.insert({
      conversationId: conversation.id,
      clientMessageId: 'taken',
      role: 'assistant',
      content: 'Earlier reply',
      parts: [{ type: 'text', text: 'Earlier reply' }],
    })

    const response = await post({ conversationId: conversation.id, message: userMessage('taken', 'hi') })
    expect(response.status).toBe(409)
    expect(stream.calls).toHaveLength(0)
    const stored = await storage.messages.list(conversation.id)
    expect(stored).toHaveLength(1)
    expect(stored[0].content).toBe('Earlier reply')
  })
})
