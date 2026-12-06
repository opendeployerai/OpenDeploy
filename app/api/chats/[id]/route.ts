import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

type RouteContext = { params: Promise<{ id: string }> }

export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 })

  const { data: conversation, error: conversationError } = await supabase
    .from('chat_conversations')
    .select('id, title, created_at, updated_at')
    .eq('id', id)
    .eq('user_id', user.id)
    .maybeSingle()

  if (conversationError) return NextResponse.json({ error: 'Could not load this conversation.' }, { status: 500 })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found.' }, { status: 404 })

  const { data: messages, error: messagesError } = await supabase
    .from('chat_messages')
    .select('id, client_message_id, conversation_id, role, content, parts, created_at')
    .eq('conversation_id', id)
    .eq('user_id', user.id)
    .order('created_at', { ascending: true })

  if (messagesError) return NextResponse.json({ error: 'Could not load messages.' }, { status: 500 })
  return NextResponse.json({ conversation, messages })
}

export async function DELETE(_request: Request, { params }: RouteContext) {
  const { id } = await params
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 })

  const { error, count } = await supabase
    .from('chat_conversations')
    .delete({ count: 'exact' })
    .eq('id', id)
    .eq('user_id', user.id)

  if (error) return NextResponse.json({ error: 'Could not delete this conversation.' }, { status: 500 })
  if (!count) return NextResponse.json({ error: 'Conversation not found.' }, { status: 404 })
  return NextResponse.json({ ok: true })
}
