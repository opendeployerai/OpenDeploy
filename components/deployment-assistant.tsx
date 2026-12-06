'use client'

import { useChat } from '@ai-sdk/react'
import { DefaultChatTransport } from 'ai'
import { useState, type FormEvent, type KeyboardEvent } from 'react'
import type { DeploymentAssistantUIMessage } from '@/lib/deployment-assistant'

const EXAMPLE_PROMPTS = [
  'Deploy all LWC changes from dev to qa',
  'Validate and deploy account validation rules from qa to uat',
]

export function DeploymentAssistant() {
  const [isOpen, setIsOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [transport] = useState(
    () => new DefaultChatTransport({ api: '/api/assistant' }),
  )
  const { messages, sendMessage, status, error } =
    useChat<DeploymentAssistantUIMessage>({ transport })

  const isBusy = status === 'submitted' || status === 'streaming'

  function send(text: string) {
    const trimmed = text.trim()
    if (!trimmed || isBusy) return
    sendMessage({ text: trimmed })
    setDraft('')
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    send(draft)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const isComposing = event.nativeEvent.isComposing || event.keyCode === 229
    if (event.key !== 'Enter' || event.shiftKey || isComposing) return
    event.preventDefault()
    send(draft)
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-expanded={isOpen}
        aria-controls="deployment-assistant-panel"
        className="fixed bottom-6 right-6 z-40 rounded-full bg-primary px-5 py-3 text-sm font-medium text-primary-foreground shadow-lg"
      >
        {isOpen ? 'Close assistant' : 'Deployment assistant'}
      </button>

      {isOpen ? (
        <section
          id="deployment-assistant-panel"
          aria-labelledby="deployment-assistant-title"
          className="fixed inset-x-4 bottom-24 z-40 flex max-h-[70vh] flex-col gap-4 rounded-lg border border-border bg-background p-4 shadow-xl md:inset-x-auto md:right-6 md:w-[26rem]"
        >
          <header className="flex flex-col gap-1">
            <h2 id="deployment-assistant-title" className="text-base font-semibold text-foreground">
              Deployment assistant
            </h2>
            <p className="text-sm text-muted-foreground">
              Describe the deployment. It will create, select, validate, and deploy it.
            </p>
          </header>

          <div
            className="flex min-h-40 flex-1 flex-col gap-3 overflow-y-auto"
            aria-live="polite"
          >
            {messages.length === 0 ? (
              <ul className="flex flex-col gap-2">
                {EXAMPLE_PROMPTS.map((prompt) => (
                  <li key={prompt}>
                    <button
                      type="button"
                      onClick={() => send(prompt)}
                      className="w-full rounded-md border border-border px-3 py-2 text-left text-sm text-foreground"
                    >
                      {prompt}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              messages.map((message) => (
                <div
                  key={message.id}
                  className={
                    message.role === 'user'
                      ? 'ml-auto max-w-[85%] rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground'
                      : 'mr-auto max-w-[85%] rounded-lg bg-muted px-3 py-2 text-sm text-foreground'
                  }
                >
                  <span className="sr-only">
                    {message.role === 'user' ? 'You: ' : 'Assistant: '}
                  </span>
                  {message.parts.map((part, index) =>
                    part.type === 'text' ? (
                      <p key={index} className="whitespace-pre-wrap leading-relaxed">
                        {part.text}
                      </p>
                    ) : null,
                  )}
                </div>
              ))
            )}
            {isBusy ? (
              <p className="text-sm text-muted-foreground">Working on it...</p>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                Something went wrong. Try again.
              </p>
            ) : null}
          </div>

          <form onSubmit={handleSubmit} className="flex items-end gap-2">
            <label htmlFor="deployment-assistant-input" className="sr-only">
              Message the deployment assistant
            </label>
            <textarea
              id="deployment-assistant-input"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
              rows={2}
              placeholder="Deploy the Quote PDF template from uat to prod"
              className="min-h-10 flex-1 resize-none rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"
            />
            <button
              type="submit"
              disabled={isBusy || draft.trim().length === 0}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              Send
            </button>
          </form>
        </section>
      ) : null}
    </>
  )
}
