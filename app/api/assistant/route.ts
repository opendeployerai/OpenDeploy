import { consumeStream, createAgentUIStreamResponse } from 'ai'
import { NextResponse } from 'next/server'
import { getConfig, type AiProvider } from '@/lib/config'
import {
  AssistantNotConfiguredError,
  createDeploymentAssistant,
  type DeploymentAssistantUIMessage,
} from '@/lib/deployment-assistant'
import { REDACTED, redactText } from '@/lib/salesforce/redact'
import { getStorage } from '@/lib/storage'

export const maxDuration = 60

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HISTORY_LIMIT = 80
const MAX_TEXT_LENGTH = 20000
const DEFAULT_TITLE = 'New conversation'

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

const PROVIDER_NAMES: Record<AiProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  'openai-compatible': 'OpenAI-compatible',
}

/** The message shown when the model provider fails (Req 12.5). Never carries the provider's error body. */
function providerFailureMessage(provider: AiProvider): string {
  return `The ${PROVIDER_NAMES[provider]} request failed.`
}

/** A log line for a provider error: name and message only, with the API key and org secrets removed (Req 12.4). */
function describeForLog(error: unknown, apiKey: string | null): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  const withoutKey = apiKey ? text.split(apiKey).join(REDACTED) : text
  return redactText(withoutKey).slice(0, 500)
}

export async function POST(request: Request) {
  // Without Model_Provider_Settings the assistant is off: reject before reading or storing anything (Req 12.1).
  const ai = getConfig().ai
  if (!ai) {
    return NextResponse.json(
      { error: 'The assistant is not configured.', code: 'assistant_disabled' },
      { status: 503 },
    )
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

  const storage = getStorage()

  let conversation
  try {
    conversation = await storage.conversations.get(conversationId)
  } catch (error) {
    console.error('Could not access this conversation.', error)
    return NextResponse.json({ error: 'Could not access this conversation.' }, { status: 500 })
  }
  if (!conversation) return NextResponse.json({ error: 'Conversation not found.' }, { status: 404 })

  // Insert only: a reused id must not overwrite an earlier message.
  try {
    const inserted = await storage.messages.insert({
      conversationId,
      clientMessageId: message.id,
      role: 'user',
      content: message.content,
      parts: message.parts,
    })
    if (inserted === 'duplicate') {
      // A retry of the same send is fine; a collision with an assistant message is not.
      const existing = (await storage.messages.list(conversationId)).find(
        (row) => row.client_message_id === message.id,
      )
      if (existing?.role !== 'user') {
        return NextResponse.json({ error: 'Message id is already in use.' }, { status: 409 })
      }
    }
    const title =
      conversation.title === DEFAULT_TITLE
        ? message.content.trim().replace(/\s+/g, ' ').slice(0, 72)
        : undefined
    await storage.conversations.touch(conversationId, title)
  } catch (error) {
    console.error('Could not save the user message.', error)
    return NextResponse.json({ error: 'Could not save your message.' }, { status: 500 })
  }

  // History comes from storage, not the request body.
  let history: DeploymentAssistantUIMessage[]
  try {
    const rows = await storage.messages.list(conversationId, HISTORY_LIMIT)
    history = rows.map((row) => ({
      id: row.client_message_id,
      role: row.role,
      parts: row.parts,
    })) as DeploymentAssistantUIMessage[]
  } catch (error) {
    console.error('Could not load this conversation.', error)
    return NextResponse.json({ error: 'Could not load this conversation.' }, { status: 500 })
  }

  const failureMessage = providerFailureMessage(ai.provider)
  const onProviderError = (error: unknown) => {
    console.error(`Assistant model request failed. ${describeForLog(error, ai.apiKey)}`)
    return failureMessage
  }

  // The user message is already saved, so a provider failure leaves it in the conversation (Req 12.5).
  try {
    return await createAgentUIStreamResponse({
      agent: createDeploymentAssistant(),
      uiMessages: history,
      // Tool results are already redacted and never throw; keep their error text unchanged for the model.
      redactToolErrors: false,
      onError: onProviderError,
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
        try {
          await storage.messages.insert({
            conversationId,
            clientMessageId: responseMessage.id,
            role: 'assistant',
            content,
            parts: responseMessage.parts,
          })
          await storage.conversations.touch(conversationId)
        } catch (error) {
          console.error('Could not save the assistant reply.', error)
        }
      },
    })
  } catch (error) {
    // The model or stream failed before the response started.
    if (error instanceof AssistantNotConfiguredError) {
      return NextResponse.json(
        { error: 'The assistant is not configured.', code: 'assistant_disabled' },
        { status: 503 },
      )
    }
    onProviderError(error)
    return NextResponse.json({ error: failureMessage, code: 'provider_error' }, { status: 502 })
  }
}
