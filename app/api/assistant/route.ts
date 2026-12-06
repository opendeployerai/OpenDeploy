import { consumeStream, createAgentUIStreamResponse } from 'ai'
import { NextResponse } from 'next/server'
import {
  createDeploymentAssistant,
  type DeploymentAssistantUIMessage,
} from '@/lib/deployment-assistant'
import type { ChatMessageRecord } from '@/lib/chat-types'
import { getAdminClient } from '@/lib/supabase/admin'
import { requireUser } from '@/lib/supabase/route-auth'

export const maxDuration = 60

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UNIQUE_VIOLATION = '23505'
const HISTORY_LIMIT = 80
const MAX_TEXT_LENGTH = 20000

type TextPart = { type: 'text'; text: string }

// The client sends only the new user message. Accepts plain text parts only, so
// a client cannot inject tool calls or tool results into the conversation.
function parseUserMessage(value: unknown): { id: string; parts: TextPart[]; content: string } | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, role, parts } = value as Record<string, unknown>
  if (typeof id !== 'string' || id.length < 1 || id.length > 128) return null
  if (role !== 'user') return null
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > 20) return null
  const textParts: TextPart[] = []
  for (const part of parts) {
    if (typeof part !== 'object' || part === null) return null
    const { type, text } = part as Record<string, unknown>
    if (type !== 'text' || typeof text !== 'string') return null
    textParts.push({ type: 'text', text })
  }
  const content = textParts.map((part) => part.text).join('\n')
  if (!content.trim() || content.length > MAX_TEXT_LENGTH) return null
  return { id, parts: textParts, content }
}

export async function POST(request: Request) {
  const auth = await requireUser()
  if (!auth.ok) return auth.response
  const { db, user } = auth

  // Users can only insert role = 'user' rows, so assistant replies need the service role.
  const admin = getAdminClient()
  if (!admin) {
    console.error('SUPABASE_SERVICE_ROLE_KEY is not set; assistant replies cannot be saved.')
    return NextResponse.json({ error: 'The assistant is not configured.' }, { status: 500 })
  }

  const body: unknown = await request.json().catch(() => null)
  const { conversationId, message: rawMessage } =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  if (typeof conversationId !== 'string' || !UUID_PATTERN.test(conversationId)) {
    return NextResponse.json({ error: 'A valid conversation is required.' }, { status: 400 })
  }
  const message = parseUserMessage(rawMessage)
  if (!message) {
    return NextResponse.json({ error: 'Message is invalid or too long.' }, { status: 400 })
  }

  const { data: conversation, error: conversationError } = await db
    .from('chat_conversations')
    .select('id, title')
    .eq('id', conversationId)
    .eq('user_id', user.id)
    .maybeSingle()
  if (conversationError) return NextResponse.json({ error: 'Could not access this conversation.' }, { status: 500 })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found.' }, { status: 404 })

  // Insert only, never upsert: a reused id must not overwrite an earlier message.
  const { error: insertError } = await db.from('chat_messages').insert({
    conversation_id: conversationId,
    client_message_id: message.id,
    user_id: user.id,
    role: 'user',
    content: message.content,
    parts: message.parts,
  })
  if (insertError?.code === UNIQUE_VIOLATION) {
    // A retry of the same send is fine; a collision with an assistant message is not.
    const { data: existing } = await db
      .from('chat_messages')
      .select('role')
      .eq('conversation_id', conversationId)
      .eq('client_message_id', message.id)
      .maybeSingle()
    if (existing?.role !== 'user') {
      return NextResponse.json({ error: 'Message id is already in use.' }, { status: 409 })
    }
  } else if (insertError) {
    return NextResponse.json({ error: 'Could not save your message.' }, { status: 500 })
  }

  const updates: { updated_at: string; title?: string } = { updated_at: new Date().toISOString() }
  if (conversation.title === 'New conversation') {
    updates.title = message.content.trim().replace(/\s+/g, ' ').slice(0, 72)
  }
  await db.from('chat_conversations').update(updates).eq('id', conversationId).eq('user_id', user.id)

  // History comes from the database, not the request body.
  const { data: rows, error: historyError } = await db
    .from('chat_messages')
    .select('client_message_id, role, parts')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(HISTORY_LIMIT)
  if (historyError) return NextResponse.json({ error: 'Could not load this conversation.' }, { status: 500 })

  const history = (rows as Pick<ChatMessageRecord, 'client_message_id' | 'role' | 'parts'>[])
    .reverse()
    .map((row) => ({ id: row.client_message_id, role: row.role, parts: row.parts })) as DeploymentAssistantUIMessage[]

  return createAgentUIStreamResponse({
    agent: createDeploymentAssistant(db, user.id),
    uiMessages: history,
    originalMessages: history,
    generateMessageId: () => crypto.randomUUID(),
    abortSignal: request.signal,
    // Stopping or closing the tab aborts the agent. Consuming the stream on the
    // server still lets onEnd run, so the partial reply is saved.
    consumeSseStream: consumeStream,
    onEnd: async ({ responseMessage }) => {
      if (responseMessage.parts.length === 0) return
      const content = responseMessage.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n')
      // conversationId was checked against user.id above.
      const { error } = await admin.from('chat_messages').insert({
        conversation_id: conversationId,
        client_message_id: responseMessage.id,
        user_id: user.id,
        role: 'assistant',
        content,
        parts: responseMessage.parts,
      })
      if (error) {
        console.error('Could not save the assistant reply.', error)
        return
      }
      await db
        .from('chat_conversations')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', conversationId)
        .eq('user_id', user.id)
    },
  })
}
