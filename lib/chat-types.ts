export type ChatConversation = {
  id: string
  title: string
  created_at: string
  updated_at: string
}

export type ChatMessageRecord = {
  id: string
  client_message_id: string
  conversation_id: string
  role: 'user' | 'assistant'
  content: string
  parts: unknown[]
  created_at: string
}
