'use client'

import { DefaultChatTransport } from 'ai'
import { useChat } from '@ai-sdk/react'
import {
  ArrowUp,
  Check,
  ChevronsRight,
  Copy,
  History,
  ListChecks,
  Loader2,
  Plus,
  Rocket,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Button } from '@/components/ui/button'
import type { ChatConversation, ChatMessageRecord } from '@/lib/chat-types'
import type { DeploymentAssistantUIMessage } from '@/lib/deployment-assistant'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'
import { cn } from '@/lib/utils'

const PANEL_ID = 'assistant-panel'
const OPEN_KEY = 'opendeploy.assistant.open'
const CONVERSATION_KEY = 'opendeploy.assistant.conversation'

const SUGGESTIONS = [
  { icon: Rocket, text: 'Deploy all LWC changes from dev to QA' },
  { icon: ShieldCheck, text: 'Validate the account validation rules from QA to UAT' },
  { icon: ListChecks, text: 'What changes are ready in dev?' },
  { icon: History, text: 'Show my recent deployments' },
]

const TOOL_LABELS: Record<string, [running: string, done: string]> = {
  listDeployments: ['Checking deployments', 'Checked deployments'],
  createDeployment: ['Creating a draft deployment', 'Created a draft deployment'],
  listSourceChanges: ['Searching changes', 'Searched changes'],
  selectChanges: ['Selecting changes', 'Selected changes'],
  validateDeployment: ['Running checks', 'Ran checks'],
  validateAndDeploy: ['Validating and deploying', 'Validated and deployed'],
}

type ConversationListResponse = { conversations: ChatConversation[] }
type ConversationResponse = { conversation: ChatConversation; messages: ChatMessageRecord[] }

// localStorage-backed values, read with useSyncExternalStore so the server
// render and the first client render agree (both see null).
const storageListeners = new Set<() => void>()

function subscribeStorage(listener: () => void) {
  storageListeners.add(listener)
  window.addEventListener('storage', listener)
  return () => {
    storageListeners.delete(listener)
    window.removeEventListener('storage', listener)
  }
}

function writeStorage(key: string, value: string | null) {
  if (value === null) window.localStorage.removeItem(key)
  else window.localStorage.setItem(key, value)
  storageListeners.forEach((listener) => listener())
}

function useStoredValue(key: string): string | null {
  return useSyncExternalStore(
    subscribeStorage,
    () => window.localStorage.getItem(key),
    () => null,
  )
}

const noopSubscribe = () => () => {}

function useShortcutKey(): string {
  return useSyncExternalStore(
    noopSubscribe,
    () => (/Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl'),
    () => 'Ctrl',
  )
}

type PanelContextValue = {
  enabled: boolean
  open: boolean
  setOpen: (open: boolean) => void
  toggle: () => void
}

const PanelContext = createContext<PanelContextValue | null>(null)

// Used when no AI provider is configured: the panel is never open and every action is a no-op.
const DISABLED_PANEL: PanelContextValue = { enabled: false, open: false, setOpen: () => {}, toggle: () => {} }

export function useAssistantPanel(): PanelContextValue {
  const value = useContext(PanelContext)
  if (!value) throw new Error('useAssistantPanel must be used inside AssistantPanelProvider.')
  return value
}

// Docks the assistant on the right of every signed-in page. It stays mounted
// while closed, so a reply keeps streaming and the chat survives navigation.
// When the assistant is not configured (Req 12.1), it renders the children only:
// no panel, no Ctrl+I shortcut, and AskAiButton renders nothing.
export function AssistantPanelProvider({
  assistantEnabled,
  children,
}: {
  assistantEnabled: boolean
  children?: ReactNode
}) {
  if (!assistantEnabled) {
    return <PanelContext.Provider value={DISABLED_PANEL}>{children}</PanelContext.Provider>
  }
  return <EnabledAssistantPanelProvider>{children}</EnabledAssistantPanelProvider>
}

function EnabledAssistantPanelProvider({ children }: { children: ReactNode }) {
  const open = useStoredValue(OPEN_KEY) === '1'
  const setOpen = useCallback((next: boolean) => writeStorage(OPEN_KEY, next ? '1' : '0'), [])
  const toggle = useCallback(() => setOpen(!open), [open, setOpen])

  // /assistant redirects here with ?ask=1 so old links still open the panel.
  useEffect(() => {
    const url = new URL(window.location.href)
    if (!url.searchParams.has('ask')) return
    url.searchParams.delete('ask')
    window.history.replaceState(null, '', url)
    setOpen(true)
  }, [setOpen])

  useEffect(() => {
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key.toLowerCase() !== 'i' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      event.preventDefault()
      toggle()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [toggle])

  const value = useMemo(() => ({ enabled: true, open, setOpen, toggle }), [open, setOpen, toggle])

  return (
    <PanelContext.Provider value={value}>
      <div className={cn('transition-[padding] duration-200', open && 'md:pr-[400px]')}>{children}</div>
      <AssistantPanel open={open} onClose={() => setOpen(false)} />
    </PanelContext.Provider>
  )
}

export function AskAiButton() {
  const { enabled, open, toggle } = useAssistantPanel()
  if (!enabled) return null
  return (
    <Button variant="outline" size="sm" onClick={toggle} aria-expanded={open} aria-controls={PANEL_ID}>
      Ask AI
    </Button>
  )
}

function messageText(message: DeploymentAssistantUIMessage) {
  return message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
}

function toTranscript(title: string, messages: DeploymentAssistantUIMessage[]) {
  const body = messages
    .map((message) => `**${message.role === 'user' ? 'You' : 'Assistant'}:** ${messageText(message)}`)
    .filter((line) => !line.endsWith(':** '))
    .join('\n\n')
  return `# ${title}\n\n${body}\n`
}

function AssistantPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { mutate: mutateCache } = useSWRConfig()
  const activeId = useStoredValue(CONVERSATION_KEY)
  const shortcut = useShortcutKey()
  const [view, setView] = useState<'chat' | 'history'>('chat')
  const [draft, setDraft] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [copied, setCopied] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const loadedId = useRef<string | null>(null)

  const setActiveId = useCallback((id: string | null) => writeStorage(CONVERSATION_KEY, id), [])

  const { data: listData, error: listError, mutate: mutateList } = useSWR<ConversationListResponse>(
    open && view === 'history' ? '/api/chats' : null,
    fetchJson,
  )
  const { data: activeConversation, error: conversationError } = useSWR<ConversationResponse>(
    activeId ? `/api/chats/${activeId}` : null,
    fetchJson,
    { revalidateOnFocus: false },
  )

  // The server loads history from the database and saves both sides of the
  // exchange, so the request carries only the conversation id and the new message.
  const transport = useMemo(
    () =>
      new DefaultChatTransport<DeploymentAssistantUIMessage>({
        api: '/api/assistant',
        prepareSendMessagesRequest: ({ messages: outgoing, body }) => ({
          body: { conversationId: body?.conversationId, message: outgoing[outgoing.length - 1] },
        }),
      }),
    [],
  )
  const { messages, setMessages, sendMessage, status, error: assistantError, stop } =
    useChat<DeploymentAssistantUIMessage>({
      transport,
      onFinish: () => {
        // The assistant may have created or started deployments shown on the page.
        void mutateCache(
          (key) => typeof key === 'string' && (key.startsWith('/api/chats') || key.startsWith('/api/deployments')),
        )
      },
    })
  const isBusy = status === 'submitted' || status === 'streaming'

  useEffect(() => {
    if (!activeId) {
      loadedId.current = null
      setMessages([])
      return
    }
    if (!activeConversation || loadedId.current === activeId) return
    setMessages(
      activeConversation.messages.map((record) => ({
        id: record.client_message_id,
        role: record.role,
        parts: record.parts,
      })) as DeploymentAssistantUIMessage[],
    )
    loadedId.current = activeId
  }, [activeId, activeConversation, setMessages])

  // A remembered conversation that was deleted elsewhere falls back to a new chat.
  useEffect(() => {
    if (conversationError) setActiveId(null)
  }, [conversationError, setActiveId])

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' })
  }, [messages, status])

  useEffect(() => {
    if (open && view === 'chat') textareaRef.current?.focus()
  }, [open, view])

  const title = activeConversation?.conversation.title ?? 'New conversation'
  const hasMessages = messages.length > 0

  function resetChat() {
    if (isBusy) void stop()
    setMessages([])
    loadedId.current = null
    setConfirmingDelete(false)
    setNotice(null)
  }

  function startNewChat() {
    resetChat()
    setActiveId(null)
    setView('chat')
  }

  function openConversation(id: string) {
    resetChat()
    setActiveId(id)
    setView('chat')
  }

  async function createConversation() {
    const response = await fetch('/api/chats', { method: 'POST' })
    if (!response.ok) throw new Error(await readErrorMessage(response, 'Could not start a conversation.'))
    const { conversation } = (await response.json()) as { conversation: ChatConversation }
    loadedId.current = conversation.id
    setActiveId(conversation.id)
    return conversation.id
  }

  async function send(text: string) {
    const trimmed = text.trim()
    if (!trimmed || isBusy) return
    setNotice(null)
    setView('chat')

    let conversationId = activeId
    if (!conversationId) {
      try {
        conversationId = await createConversation()
      } catch (error) {
        setNotice(error instanceof Error ? error.message : 'Could not start a conversation.')
        return
      }
    }

    setDraft('')
    void sendMessage({ text: trimmed }, { body: { conversationId } })
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void send(draft)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const isComposing = event.nativeEvent.isComposing || event.keyCode === 229
    if (event.key === 'Escape') onClose()
    if (event.key !== 'Enter' || event.shiftKey || isComposing) return
    event.preventDefault()
    void send(draft)
  }

  async function copyConversation() {
    try {
      await navigator.clipboard.writeText(toTranscript(title, messages))
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setNotice('Could not copy to the clipboard.')
    }
  }

  function exportConversation() {
    const blob = new Blob([toTranscript(title, messages)], { type: 'text/markdown' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${title.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'conversation'}.md`
    link.click()
    URL.revokeObjectURL(url)
  }

  async function deleteConversation(id: string) {
    const response = await fetch(`/api/chats/${id}`, { method: 'DELETE' })
    if (!response.ok) {
      setNotice(await readErrorMessage(response, 'Could not delete this conversation.'))
      return
    }
    if (id === activeId) startNewChat()
    void mutateList()
    void mutateCache(`/api/chats/${id}`, undefined, { revalidate: false })
  }

  return (
    <aside
      id={PANEL_ID}
      aria-label="Ask AI"
      inert={!open}
      className={cn(
        'fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-border bg-sidebar text-sidebar-foreground shadow-xl transition-transform duration-200 md:w-[400px] md:shadow-none',
        open ? 'translate-x-0' : 'translate-x-full',
      )}
    >
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 px-4">
        <h2 className="text-sm font-semibold">Ask AI</h2>
        <div className="flex items-center gap-1">
          <PanelIconButton label="Conversation history" pressed={view === 'history'} onClick={() => setView(view === 'history' ? 'chat' : 'history')}>
            <History />
          </PanelIconButton>
          <PanelIconButton label={copied ? 'Copied' : 'Copy conversation'} disabled={!hasMessages} onClick={() => void copyConversation()}>
            {copied ? <Check /> : <Copy />}
          </PanelIconButton>
          <PanelIconButton label="Export conversation" disabled={!hasMessages} onClick={exportConversation}>
            <Upload />
          </PanelIconButton>
          <PanelIconButton label="Delete conversation" disabled={!activeId} onClick={() => setConfirmingDelete(true)}>
            <Trash2 />
          </PanelIconButton>
          <PanelIconButton label={`Close chat (${shortcut}+I)`} onClick={onClose}>
            <ChevronsRight />
          </PanelIconButton>
        </div>
      </header>

      {confirmingDelete && activeId ? (
        <div role="alertdialog" aria-label="Delete conversation" className="mx-4 mb-2 flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm">
          <span>Delete this conversation?</span>
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => setConfirmingDelete(false)}>Cancel</Button>
            <Button size="sm" variant="destructive" onClick={() => { setConfirmingDelete(false); void deleteConversation(activeId) }}>Delete</Button>
          </div>
        </div>
      ) : null}

      {view === 'history' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 pb-4">
          <Button variant="outline" size="sm" className="mb-2 justify-start" onClick={startNewChat}>
            <Plus /> New conversation
          </Button>
          {listError ? <p role="alert" className="px-2 py-3 text-sm text-destructive">Conversation history is unavailable.</p> : null}
          {!listData && !listError ? <p className="px-2 py-3 text-sm text-muted-foreground">Loading history…</p> : null}
          {listData?.conversations.length === 0 ? <p className="px-2 py-3 text-sm text-muted-foreground">No conversations yet.</p> : null}
          {listData?.conversations.map((conversation) => (
            <button
              key={conversation.id}
              type="button"
              onClick={() => openConversation(conversation.id)}
              className={cn(
                'flex flex-col gap-0.5 rounded-md px-3 py-2 text-left hover:bg-sidebar-accent',
                conversation.id === activeId && 'bg-sidebar-accent',
              )}
            >
              <span className="truncate text-sm">{conversation.title}</span>
              <span className="text-xs text-muted-foreground">
                {new Date(conversation.updated_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4">
          {hasMessages ? (
            <div className="flex flex-col gap-5 py-4">
              {messages.map((message) => (
                <ChatMessage key={message.id} message={message} />
              ))}
              {status === 'submitted' ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" /> Thinking…
                </p>
              ) : null}
            </div>
          ) : activeId && !activeConversation ? (
            <p className="py-4 text-sm text-muted-foreground">Loading conversation…</p>
          ) : (
            <div className="mt-auto flex flex-col gap-1 pb-2">
              {SUGGESTIONS.map(({ icon: Icon, text }) => (
                <button
                  key={text}
                  type="button"
                  onClick={() => void send(text)}
                  className="flex items-center gap-3 rounded-md px-2 py-2 text-left text-sm hover:bg-sidebar-accent"
                >
                  <Icon className="size-4 shrink-0 text-muted-foreground" />
                  {text}
                </button>
              ))}
              <p className="mt-3 px-2 text-sm text-muted-foreground">
                Tip: You can open and close chat with <Kbd>{shortcut}</Kbd> <Kbd>I</Kbd>
              </p>
            </div>
          )}
          {assistantError ? <p role="alert" className="pb-2 text-sm text-destructive">The assistant could not complete that request. Please try again.</p> : null}
          {notice ? <p role="alert" className="pb-2 text-sm text-destructive">{notice}</p> : null}
          <div ref={endRef} />
        </div>
      )}

      <form onSubmit={handleSubmit} className="m-4 mt-2 flex shrink-0 flex-col rounded-xl border border-border bg-background focus-within:ring-2 focus-within:ring-ring/40">
        <label htmlFor="assistant-prompt" className="sr-only">Ask a question</label>
        <textarea
          ref={textareaRef}
          id="assistant-prompt"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          rows={3}
          maxLength={20000}
          placeholder="Ask a question…"
          className="resize-none bg-transparent px-3 pt-3 text-sm outline-none placeholder:text-muted-foreground"
        />
        <div className="flex justify-end p-2">
          {isBusy ? (
            <Button type="button" variant="outline" size="icon" aria-label="Stop" onClick={() => void stop()}>
              <Square className="size-3 fill-current" />
            </Button>
          ) : (
            <Button type="submit" variant="outline" size="icon" aria-label="Send message" disabled={!draft.trim()}>
              <ArrowUp />
            </Button>
          )}
        </div>
      </form>
    </aside>
  )
}

function ChatMessage({ message }: { message: DeploymentAssistantUIMessage }) {
  const isUser = message.role === 'user'
  return (
    <article className={cn('flex flex-col gap-2', isUser ? 'items-end' : 'items-start')}>
      <span className="sr-only">{isUser ? 'You' : 'Assistant'}</span>
      {message.parts.map((part, index) => {
        const key = `${message.id}-${index}`
        if (part.type === 'text') {
          return (
            <p key={key} className={cn('max-w-[90%] whitespace-pre-wrap text-sm leading-relaxed', isUser && 'rounded-2xl bg-sidebar-accent px-3 py-2')}>
              {part.text}
            </p>
          )
        }
        if (part.type.startsWith('tool-') && 'state' in part) {
          const [running, done] = TOOL_LABELS[part.type.slice(5)] ?? ['Working', 'Done']
          const finished = part.state === 'output-available' || part.state === 'output-error'
          return (
            <p key={key} className="flex items-center gap-2 text-xs text-muted-foreground">
              {finished ? <Wrench className="size-3.5" /> : <Loader2 className="size-3.5 animate-spin" />}
              {part.state === 'output-error' ? `${running} failed` : finished ? done : `${running}…`}
            </p>
          )
        }
        return null
      })}
    </article>
  )
}

function PanelIconButton({
  label,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string
  pressed?: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn('text-muted-foreground', pressed && 'bg-muted text-foreground')}
    >
      {children}
    </Button>
  )
}

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border px-1 font-sans text-xs">
      {children}
    </kbd>
  )
}
