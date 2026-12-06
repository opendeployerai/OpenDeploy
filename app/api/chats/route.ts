import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

export async function GET() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 })

  const { data, error } = await supabase
    .from('chat_conversations')
    .select('id, title, created_at, updated_at')
    .eq('user_id', user.id)
    .order('updated_at', { ascending: false })
    .limit(100)

  if (error) return NextResponse.json({ error: 'Could not load conversations.' }, { status: 500 })
  return NextResponse.json({ conversations: data })
}

export async function POST() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Sign in to continue.' }, { status: 401 })

  const { data, error } = await supabase
    .from('chat_conversations')
    .insert({ user_id: user.id, title: 'New conversation' })
    .select('id, title, created_at, updated_at')
    .single()

  if (error) return NextResponse.json({ error: 'Could not create a conversation.' }, { status: 500 })
  return NextResponse.json({ conversation: data }, { status: 201 })
}
