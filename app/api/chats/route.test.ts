import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { DELETE, GET as getConversation } from './[id]/route'
import { GET as listConversations, POST as createConversation } from './route'

const MISSING_ID = '00000000-0000-4000-8000-000000000000'

function context(id: string) {
  return { params: Promise.resolve({ id }) }
}

let storage: MemoryStorage

beforeEach(() => {
  storage = new MemoryStorage()
  setStorageForTests(storage)
})

afterEach(() => {
  resetStorageForTests()
})

describe('/api/chats', () => {
  it('creates a conversation and lists it', async () => {
    const created = await createConversation()
    expect(created.status).toBe(201)
    const { conversation } = await created.json()
    expect(conversation).toMatchObject({ title: 'New conversation' })

    const listed = await listConversations()
    expect(listed.status).toBe(200)
    expect((await listed.json()).conversations).toEqual([conversation])
  })

  it('lists nothing when no conversation exists', async () => {
    expect(await (await listConversations()).json()).toEqual({ conversations: [] })
  })
})

describe('/api/chats/[id]', () => {
  it('returns a conversation with its messages, oldest first', async () => {
    const conversation = await storage.conversations.create()
    await storage.messages.insert({
      conversationId: conversation.id,
      clientMessageId: 'm1',
      role: 'user',
      content: 'Hello',
      parts: [{ type: 'text', text: 'Hello' }],
    })
    await storage.messages.insert({
      conversationId: conversation.id,
      clientMessageId: 'm2',
      role: 'assistant',
      content: 'Hi',
      parts: [{ type: 'text', text: 'Hi' }],
    })

    const response = await getConversation(new Request('http://localhost'), context(conversation.id))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.conversation).toEqual(conversation)
    expect(body.messages.map((m: { client_message_id: string }) => m.client_message_id)).toEqual(['m1', 'm2'])
  })

  it('returns 404 for an unknown conversation', async () => {
    const response = await getConversation(new Request('http://localhost'), context(MISSING_ID))
    expect(response.status).toBe(404)
  })

  it('deletes a conversation and its messages', async () => {
    const conversation = await storage.conversations.create()
    await storage.messages.insert({
      conversationId: conversation.id,
      clientMessageId: 'm1',
      role: 'user',
      content: 'Hello',
      parts: [{ type: 'text', text: 'Hello' }],
    })

    const response = await DELETE(new Request('http://localhost'), context(conversation.id))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(await storage.conversations.get(conversation.id)).toBeNull()
    expect(await storage.messages.list(conversation.id)).toEqual([])
  })

  it('returns 404 when deleting an unknown conversation', async () => {
    const response = await DELETE(new Request('http://localhost'), context(MISSING_ID))
    expect(response.status).toBe(404)
  })
})
