import { createAgentUIStreamResponse, type UIMessage } from 'ai'
import { NextResponse } from 'next/server'
import { deploymentAssistant } from '@/lib/deployment-assistant'
import { createClient } from '@/lib/supabase/server'

export const maxDuration = 60

export async function POST(request: Request) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 })

  const conversationId = new URL(request.url).searchParams.get('conversationId')
  if (!conversationId || conversationId.length > 64) {
    return NextResponse.json({ error: 'A valid conversation is required.' }, { status: 400 })
  }

  const { data: conversation, error: conversationError } = await supabase
    .from('chat_conversations')
    .select('id')
    .eq('id', conversationId)
    .eq('user_id', user.id)
    .maybeSingle()

  if (conversationError) return NextResponse.json({ error: 'Could not access this conversation.' }, { status: 500 })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found.' }, { status: 404 })

  const body: unknown = await request.json().catch(() => null)
  const messages = (body as { messages?: unknown } | null)?.messages

  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > 80 ||
    JSON.stringify(messages).length > 300000 ||
    messages.some((message) =>
      typeof message !== 'object' ||
      message === null ||
      !('id' in message) ||
      typeof message.id !== 'string' ||
      message.id.length > 128 ||
      !('role' in message) ||
      (message.role !== 'user' && message.role !== 'assistant') ||
      !('parts' in message) ||
      !Array.isArray(message.parts) ||
      message.parts.length > 100,
    )
  ) {
    return NextResponse.json({ error: 'Messages must be a valid conversation.' }, { status: 400 })
  }

  return createAgentUIStreamResponse({
    agent: deploymentAssistant,
    uiMessages: messages as UIMessage[],
  })
}
