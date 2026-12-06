import { createAgentUIStreamResponse, type UIMessage } from 'ai'
import { NextResponse } from 'next/server'
import { deploymentAssistant } from '@/lib/deployment-assistant'

export const maxDuration = 60

export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null)
  const messages = (body as { messages?: unknown } | null)?.messages

  if (!Array.isArray(messages)) {
    return NextResponse.json({ error: 'Messages must be a list.' }, { status: 400 })
  }

  return createAgentUIStreamResponse({
    agent: deploymentAssistant,
    uiMessages: messages as UIMessage[],
  })
}
