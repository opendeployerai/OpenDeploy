import { NextResponse } from 'next/server'
import { getStorage } from '@/lib/storage'

type RouteContext = { params: Promise<{ id: string }> }

export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  const storage = getStorage()

  let conversation
  try {
    conversation = await storage.conversations.get(id)
  } catch (error) {
    console.error('Could not load this conversation.', error)
    return NextResponse.json({ error: 'Could not load this conversation.' }, { status: 500 })
  }
  if (!conversation) return NextResponse.json({ error: 'Conversation not found.' }, { status: 404 })

  try {
    const messages = await storage.messages.list(id)
    return NextResponse.json({ conversation, messages })
  } catch (error) {
    console.error('Could not load messages.', error)
    return NextResponse.json({ error: 'Could not load messages.' }, { status: 500 })
  }
}

export async function DELETE(_request: Request, { params }: RouteContext) {
  const { id } = await params
  let removed: boolean
  try {
    removed = await getStorage().conversations.remove(id)
  } catch (error) {
    console.error('Could not delete this conversation.', error)
    return NextResponse.json({ error: 'Could not delete this conversation.' }, { status: 500 })
  }
  if (!removed) return NextResponse.json({ error: 'Conversation not found.' }, { status: 404 })
  return NextResponse.json({ ok: true })
}
