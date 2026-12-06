import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

type RouteContext = { params: Promise<{ id: string }> }
type IncomingMessage = {
  id?: unknown
  role?: unknown
  parts?: unknown
}

function textFromParts(parts: unknown[]) {
  return parts
    .filter((part): part is { type: 'text'; text: string } =>
      typeof part === 'object' &&
      part !== null &&
      'type' in part &&
      part.type === 'text' &&
      'text' in part &&
      typeof part.text === 'string',
    )
    .map((part) => part.text)
    .join('\n')
}

export async function POST(request: Request, { params }: RouteContext) {
  const { id: conversationId } = await params
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 })

  const body: unknown = await request.json().catch(() => null)
  if (typeof body !== 'object' || body === null || !('message' in body)) {
    return NextResponse.json({ error: 'Message is required.' }, { status: 400 })
  }

  const message = (body as { message: IncomingMessage }).message
  if (
    typeof message?.id !== 'string' ||
    message.id.length < 1 ||
    message.id.length > 128 ||
    (message.role !== 'user' && message.role !== 'assistant') ||
    !Array.isArray(message.parts) ||
    message.parts.length > 100
  ) {
    return NextResponse.json({ error: 'Message is invalid.' }, { status: 400 })
  }

  const content = textFromParts(message.parts)
  if (content.length > 20000 || JSON.stringify(message.parts).length > 100000) {
    return NextResponse.json({ error: 'Message is too long.' }, { status: 413 })
  }

  const { data: conversation, error: lookupError } = await supabase
    .from('chat_conversations')
    .select('id, title')
    .eq('id', conversationId)
    .eq('user_id', user.id)
    .maybeSingle()

  if (lookupError) return NextResponse.json({ error: 'Could not save this message.' }, { status: 500 })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found.' }, { status: 404 })

  const { error: saveError } = await supabase
    .from('chat_messages')
    .upsert(
      {
        conversation_id: conversationId,
        client_message_id: message.id,
        user_id: user.id,
        role: message.role,
        content,
        parts: message.parts,
      },
      { onConflict: 'conversation_id,client_message_id' },
    )

  if (saveError) return NextResponse.json({ error: 'Could not save this message.' }, { status: 500 })

  const updates: { updated_at: string; title?: string } = { updated_at: new Date().toISOString() }
  if (message.role === 'user' && conversation.title === 'New conversation' && content.trim()) {
    updates.title = content.trim().replace(/\s+/g, ' ').slice(0, 72)
  }

  const { error: updateError } = await supabase
    .from('chat_conversations')
    .update(updates)
    .eq('id', conversationId)
    .eq('user_id', user.id)

  if (updateError) return NextResponse.json({ error: 'Message saved, but the conversation could not be updated.' }, { status: 500 })
  return NextResponse.json({ ok: true })
}
