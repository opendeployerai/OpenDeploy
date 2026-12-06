'use client'

import { DefaultChatTransport } from 'ai'
import { useChat } from '@ai-sdk/react'
import { ArrowLeft, ArrowUp, Bot, Menu, MessageSquarePlus, MoreHorizontal, Plus, Sparkles, Trash2, X } from 'lucide-react'
import Link from 'next/link'
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Button } from '@/components/ui/button'
import { SignOutButton } from '@/components/sign-out-button'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'
import type { ChatConversation, ChatMessageRecord } from '@/lib/chat-types'
import type { DeploymentAssistantUIMessage } from '@/lib/deployment-assistant'

type ConversationListResponse = { conversations: ChatConversation[] }
type ConversationResponse = { conversation: ChatConversation; messages: ChatMessageRecord[] }

const EXAMPLE_PROMPTS = [
  'Deploy all LWC changes from dev to qa',
  'Validate and deploy account validation rules from qa to uat',
  'What changes are available in production?',
]

function shortDate(value: string) {
  const date = new Date(value)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

export function DeploymentAssistant({ userName }: { userName: string }) {
  const { mutate: mutateCache } = useSWRConfig()
  const { data: listData, error: listError, mutate: mutateList } = useSWR<ConversationListResponse>(
    '/api/chats',
    fetchJson,
  )
  const [activeId, setActiveId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [search, setSearch] = useState('')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [savingError, setSavingError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const loadedConversationId = useRef<string | null>(null)

  const conversationKey = activeId ? `/api/chats/${activeId}` : null
  const { data: activeConversation, error: conversationError, mutate: mutateConversation } =
    useSWR<ConversationResponse>(conversationKey, fetchJson)
  const transport = useMemo(
    () => new DefaultChatTransport({ api: `/api/assistant?conversationId=${encodeURIComponent(activeId ?? '')}` }),
    [activeId],
  )
  const { messages, setMessages, sendMessage, status, error: assistantError, stop } =
    useChat<DeploymentAssistantUIMessage>({ id: activeId ?? 'new-conversation', transport })

  const conversations = listData?.conversations ?? []
  const filteredConversations = conversations.filter((conversation) =>
    conversation.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  )
  const isBusy = status === 'submitted' || status === 'streaming'

  useEffect(() => {
    if (!activeId) {
      loadedConversationId.current = null
      setMessages([])
      return
    }
    if (!activeConversation || loadedConversationId.current === activeId) return

    setMessages(
      activeConversation.messages.map((record) => ({
        id: record.client_message_id,
        role: record.role,
        parts: record.parts,
      })) as DeploymentAssistantUIMessage[],
    )
    loadedConversationId.current = activeId
  }, [activeId, activeConversation, setMessages])

  useEffect(() => {
    if (!activeId || status !== 'ready') return
    const lastAssistantMessage = [...messages].reverse().find((message) => message.role === 'assistant')
    if (!lastAssistantMessage) return

    let cancelled = false
    void fetch(`/api/chats/${activeId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: lastAssistantMessage }),
    }).then(async (response) => {
      if (!response.ok) throw new Error(await readErrorMessage(response, 'Could not save the assistant reply.'))
      if (cancelled) return
      setSavingError(null)
      void mutateList()
      void mutateConversation()
    }).catch((saveError: unknown) => {
      if (!cancelled) setSavingError(saveError instanceof Error ? saveError.message : 'Could not save the assistant reply.')
    })

    return () => {
      cancelled = true
    }
  }, [activeId, messages, mutateConversation, mutateList, status])

  async function createConversation() {
    setSavingError(null)
    const response = await fetch('/api/chats', { method: 'POST' })
    if (!response.ok) throw new Error(await readErrorMessage(response, 'Could not start a conversation.'))
    const result = (await response.json()) as { conversation: ChatConversation }
    loadedConversationId.current = result.conversation.id
    setMessages([])
    setActiveId(result.conversation.id)
    setSidebarOpen(false)
    void mutateList()
    return result.conversation.id
  }

  async function send(text: string) {
    const trimmed = text.trim()
    if (!trimmed || isBusy) return
    setSavingError(null)

    if (!activeId) {
      try {
        await createConversation()
        setDraft(trimmed)
      } catch (createError) {
        setSavingError(createError instanceof Error ? createError.message : 'Could not start a conversation.')
      }
      return
    }

    try {
      const conversationId = activeId
      const userMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: trimmed }],
      }
      const saveResponse = await fetch(`/api/chats/${conversationId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: userMessage }),
      })
      if (!saveResponse.ok) {
        throw new Error(await readErrorMessage(saveResponse, 'Could not save your message.'))
      }

      setDraft('')
      sendMessage({ text: trimmed })
      void mutateList()
      void mutateConversation()
      requestAnimationFrame(() => textareaRef.current?.focus())
    } catch (sendError) {
      setSavingError(sendError instanceof Error ? sendError.message : 'Could not send your message.')
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await send(draft)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const isComposing = event.nativeEvent.isComposing || event.keyCode === 229
    if (event.key !== 'Enter' || event.shiftKey || isComposing) return
    event.preventDefault()
    void send(draft)
  }

  async function deleteConversation(event: MouseEvent<HTMLButtonElement>, id: string) {
    event.stopPropagation()
    const response = await fetch(`/api/chats/${id}`, { method: 'DELETE' })
    if (!response.ok) {
      setSavingError(await readErrorMessage(response, 'Could not delete this conversation.'))
      return
    }
    if (activeId === id) {
      setActiveId(null)
      setMessages([])
      loadedConversationId.current = null
    }
    void mutateList()
    void mutateCache(`/api/chats/${id}`, undefined, { revalidate: false })
  }

  const activeTitle = activeConversation?.conversation.title ??
    conversations.find((conversation) => conversation.id === activeId)?.title ?? 'New conversation'

  return (
    <main className="flex h-dvh min-h-[36rem] flex-col overflow-hidden bg-background text-foreground">
      <header className="flex h-16 shrink-0 items-center justify-between border-b border-border px-4 md:px-6">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="icon" className="md:hidden" onClick={() => setSidebarOpen(true)} aria-label="Open conversation history">
            <Menu />
          </Button>
          <Link href="/dashboard" aria-label="Back to deployment console" className="flex size-9 items-center justify-center rounded-lg border border-border text-foreground hover:bg-muted">
            <ArrowLeft className="size-4" />
          </Link>
          <div className="flex flex-col">
            <span className="text-sm font-semibold">OpenDeploy</span>
            <span className="text-xs text-muted-foreground">Deployment assistant</span>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="hidden items-center gap-2 rounded-full border border-border px-3 py-1.5 text-xs text-muted-foreground sm:flex">
            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            AI deployment agent
          </div>
          <span className="hidden max-w-36 truncate text-sm text-muted-foreground md:inline" title={userName}>{userName}</span>
          <SignOutButton />
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {sidebarOpen ? (
          <button type="button" aria-label="Close conversation history" onClick={() => setSidebarOpen(false)} className="fixed inset-0 z-20 bg-foreground/30 md:hidden" />
        ) : null}

        <aside className={`${sidebarOpen ? 'fixed inset-y-16 left-0 z-30 flex' : 'hidden'} w-72 shrink-0 flex-col border-r border-border bg-sidebar md:static md:flex`} aria-label="Conversation history">
          <div className="flex flex-col gap-3 p-4">
            <Button onClick={() => void createConversation().catch((error: unknown) => setSavingError(error instanceof Error ? error.message : 'Could not start a conversation.'))} className="w-full justify-start gap-2">
              <MessageSquarePlus className="size-4" /> New conversation
            </Button>
            <label className="sr-only" htmlFor="conversation-search">Search conversations</label>
            <input id="conversation-search" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search conversations" className="h-9 rounded-md border border-border bg-background px-3 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring" />
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 pb-4">
            <h2 className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground">Recent</h2>
            {listError ? <p role="alert" className="px-2 py-3 text-sm text-destructive">Conversation history is unavailable.</p> : null}
            {!listData && !listError ? <p className="px-2 py-3 text-sm text-muted-foreground">Loading history…</p> : null}
            {filteredConversations.map((conversation) => (
              <div key={conversation.id} className={`group flex items-center gap-1 rounded-lg ${activeId === conversation.id ? 'bg-accent text-accent-foreground' : 'text-foreground hover:bg-accent/70'}`}>
                <button type="button" onClick={() => { setMessages([]); loadedConversationId.current = null; setActiveId(conversation.id); setSidebarOpen(false); setSavingError(null) }} className="flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5 text-left">
                  <span className="truncate text-sm font-medium">{conversation.title}</span>
                  <span className="text-xs text-muted-foreground">{shortDate(conversation.updated_at)}</span>
                </button>
                <Button variant="ghost" size="icon" className="mr-1 size-8 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100" aria-label={`Delete ${conversation.title}`} onClick={(event) => void deleteConversation(event, conversation.id)}>
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}
            {listData && filteredConversations.length === 0 ? <p className="px-2 py-3 text-sm text-muted-foreground">{search ? 'No matches.' : 'No conversations yet.'}</p> : null}
          </div>
          <div className="border-t border-border p-4 text-xs leading-relaxed text-muted-foreground">
            Conversations are private to your account and saved automatically.
          </div>
        </aside>

        <section className="flex min-w-0 flex-1 flex-col" aria-label="Chat with the deployment assistant">
          <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-4 md:px-8">
            <div className="flex min-w-0 items-center gap-2">
              <Bot className="size-4 shrink-0 text-muted-foreground" />
              <h1 className="truncate text-sm font-medium">{activeTitle}</h1>
              {activeConversation ? <span className="hidden text-xs text-muted-foreground sm:inline">Saved</span> : null}
            </div>
            <Button variant="ghost" size="icon" aria-label="Start a new conversation" onClick={() => void createConversation().catch((error: unknown) => setSavingError(error instanceof Error ? error.message : 'Could not start a conversation.'))}>
              <Plus className="size-4" />
            </Button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {conversationError ? <div role="alert" className="m-6 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">This conversation could not be loaded. It may have been deleted or is no longer available.</div> : null}
            {!activeId ? (
              <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-8 px-5 py-10 md:px-8">
                <div className="flex flex-col gap-4">
                  <div className="flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground"><Sparkles className="size-5" /></div>
                  <div className="flex flex-col gap-2">
                    <h2 className="text-2xl font-semibold tracking-tight text-balance md:text-3xl">What are we deploying today?</h2>
                    <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">Describe the Salesforce changes and environments. I can find metadata, prepare a deployment, and validate it before anything is run.</p>
                  </div>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {EXAMPLE_PROMPTS.map((prompt) => (
                    <button key={prompt} type="button" onClick={() => void send(prompt)} className="rounded-xl border border-border bg-card p-4 text-left text-sm leading-relaxed transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{prompt}<ArrowUp className="ml-auto mt-2 size-4 rotate-45 text-muted-foreground" /></button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-5 py-8 md:px-8 md:py-10">
                {!activeConversation && !conversationError ? <p className="text-sm text-muted-foreground">Loading conversation…</p> : null}
                {messages.map((message) => (
                  <article key={message.id} className={`flex gap-3 ${message.role === 'user' ? 'flex-row-reverse' : ''}`}>
                    <div className={`flex size-8 shrink-0 items-center justify-center rounded-full ${message.role === 'user' ? 'bg-primary text-primary-foreground' : 'border border-border bg-card text-muted-foreground'}`} aria-hidden="true">
                      {message.role === 'user' ? <span className="text-xs font-semibold">{userName.slice(0, 1).toUpperCase()}</span> : <Bot className="size-4" />}
                    </div>
                    <div className={`flex max-w-[min(88%,42rem)] flex-col gap-2 ${message.role === 'user' ? 'items-end' : 'items-start'}`}>
                      <span className="sr-only">{message.role === 'user' ? 'You' : 'OpenDeploy assistant'}</span>
                      {message.parts.map((part, index) => {
                        if (part.type === 'text') return <div key={`${message.id}-${index}`} className={`rounded-2xl px-4 py-3 text-sm leading-relaxed ${message.role === 'user' ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground'}`}><p className="whitespace-pre-wrap">{part.text}</p></div>
                        if (part.type.startsWith('tool-')) return <div key={`${message.id}-${index}`} className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground"><MoreHorizontal className="size-4" /> Deployment tool activity</div>
                        return null
                      })}
                    </div>
                  </article>
                ))}
                {isBusy ? <div className="flex items-center gap-3 text-sm text-muted-foreground"><span className="flex size-8 items-center justify-center rounded-full border border-border bg-card"><Bot className="size-4" /></span><span className="animate-pulse">Working through the deployment steps…</span></div> : null}
                {assistantError ? <p role="alert" className="ml-11 text-sm text-destructive">The assistant could not complete that request. Your message is saved; you can try again.</p> : null}
                {savingError ? <p role="alert" className="ml-11 text-sm text-destructive">{savingError}</p> : null}
              </div>
            )}
          </div>

          <div className="shrink-0 px-4 pb-4 pt-2 md:px-8 md:pb-6">
            <form onSubmit={(event) => void handleSubmit(event)} className="mx-auto flex w-full max-w-3xl flex-col gap-2 rounded-2xl border border-border bg-card p-3 shadow-sm focus-within:ring-2 focus-within:ring-ring/40">
              <label htmlFor="assistant-prompt" className="sr-only">Message the deployment assistant</label>
              <textarea ref={textareaRef} id="assistant-prompt" value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={handleKeyDown} rows={2} maxLength={20000} disabled={!activeId} placeholder={activeId ? 'Ask about a deployment or describe a release…' : 'Start a conversation to begin…'} className="max-h-40 min-h-14 resize-y bg-transparent px-1 py-1 text-sm leading-relaxed outline-none placeholder:text-muted-foreground disabled:opacity-60" />
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-muted-foreground">Enter to send · Shift + Enter for a new line</span>
                {isBusy ? (
                  <Button type="button" variant="outline" size="sm" onClick={() => stop()}><X className="size-4" /> Stop</Button>
                ) : (
                  <Button type="submit" size="sm" disabled={!draft.trim() || !activeId} aria-label="Send message"><ArrowUp className="size-4" /> Send</Button>
                )}
              </div>
            </form>
            <p className="mx-auto mt-2 max-w-3xl text-center text-xs text-muted-foreground">The assistant validates deployment steps before starting a run.</p>
          </div>
        </section>
      </div>
    </main>
  )
}
