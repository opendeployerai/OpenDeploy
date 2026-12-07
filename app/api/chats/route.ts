import { NextResponse } from 'next/server'
import { getStorage } from '@/lib/storage'

const LIST_LIMIT = 100

export async function GET() {
  try {
    const conversations = await getStorage().conversations.list()
    return NextResponse.json({ conversations: conversations.slice(0, LIST_LIMIT) })
  } catch (error) {
    console.error('Could not load conversations.', error)
    return NextResponse.json({ error: 'Could not load conversations.' }, { status: 500 })
  }
}

export async function POST() {
  try {
    const conversation = await getStorage().conversations.create()
    return NextResponse.json({ conversation }, { status: 201 })
  } catch (error) {
    console.error('Could not create a conversation.', error)
    return NextResponse.json({ error: 'Could not create a conversation.' }, { status: 500 })
  }
}
