'use client'

import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { requestJson } from '@/lib/environments/settings-view'
import type { LoginState } from '@/lib/orgs/login'
import { reconnectLoginBody, reconnectOutcome, type ReconnectPlan } from '@/lib/orgs/reconnect-plan'

const LOGIN_ENDPOINT = '/api/orgs/login'
const POLL_MS = 2000

type View =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'waiting'; id: string; alias: string }
  | { kind: 'error'; message: string }
  | { kind: 'mismatch'; message: string }

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/**
 * Reconnects an unavailable org with one click (Req 2.1, 3.7): starts a
 * Login_Request with the org's reconnect plan, shows that the browser login is
 * waiting with a Cancel button, and calls `onReconnected` when it succeeds with
 * the expected org. A login that authorized a different org shows a warning
 * instead (Req 2.6). Server errors, such as an invalid alias, are shown as is.
 */
export function ReconnectButton({
  plan,
  username,
  label,
  onReconnected,
}: {
  plan: ReconnectPlan
  /** The username of the org being reconnected. */
  username: string
  /** Names the org in the button's accessible label. */
  label: string
  onReconnected: () => Promise<void> | void
}) {
  const [view, setView] = useState<View>({ kind: 'idle' })
  const onReconnectedRef = useRef(onReconnected)
  useEffect(() => {
    onReconnectedRef.current = onReconnected
  })

  const waiting = view.kind === 'waiting' ? view : null
  const waitingId = waiting?.id ?? null
  const waitingAlias = waiting?.alias ?? null

  useEffect(() => {
    if (waitingId === null || waitingAlias === null) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined

    async function poll() {
      try {
        const state = await requestJson<LoginState>(LOGIN_ENDPOINT, {}, 'Could not read the login status.')
        if (stopped) return
        const outcome = reconnectOutcome(waitingId as string, state)
        if (outcome.kind !== 'waiting') {
          show(outcome)
          return
        }
      } catch {
        // Keep waiting; the next poll may succeed.
      }
      if (!stopped) timer = setTimeout(poll, POLL_MS)
    }

    function show(outcome: ReturnType<typeof reconnectOutcome>) {
      if (outcome.kind === 'reconnected') {
        setView({ kind: 'idle' })
        void onReconnectedRef.current()
      } else if (outcome.kind === 'canceled') {
        setView({ kind: 'idle' })
      } else if (outcome.kind === 'mismatch' || outcome.kind === 'error') {
        setView(outcome)
      }
    }

    timer = setTimeout(poll, POLL_MS)
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [waitingId, waitingAlias])

  function settle(id: string, alias: string, state: LoginState) {
    const outcome = reconnectOutcome(id, state)
    if (outcome.kind === 'waiting') setView({ kind: 'waiting', id, alias })
    else if (outcome.kind === 'reconnected') {
      setView({ kind: 'idle' })
      void onReconnectedRef.current()
    } else if (outcome.kind === 'canceled') setView({ kind: 'idle' })
    else setView(outcome)
  }

  async function start() {
    setView({ kind: 'starting' })
    try {
      const state = await requestJson<LoginState>(
        LOGIN_ENDPOINT,
        { method: 'POST', body: JSON.stringify(reconnectLoginBody(plan, username)) },
        'Could not start the login.',
      )
      if (state.state === 'idle') setView({ kind: 'idle' })
      else settle(state.id, plan.alias, state)
    } catch (caught) {
      setView({ kind: 'error', message: errorMessage(caught, 'Could not start the login.') })
    }
  }

  async function cancel(id: string, alias: string) {
    try {
      const state = await requestJson<LoginState>(
        `${LOGIN_ENDPOINT}?id=${encodeURIComponent(id)}`,
        { method: 'DELETE' },
        'Could not cancel the login.',
      )
      settle(id, alias, state)
    } catch (caught) {
      setView({ kind: 'error', message: errorMessage(caught, 'Could not cancel the login.') })
    }
  }

  if (view.kind === 'waiting') {
    return (
      <div className="flex flex-wrap items-center gap-2" role="status">
        <p className="text-xs text-muted-foreground">
          Waiting for you to log in to <span className="font-mono">{view.alias}</span> in the browser…
        </p>
        <Button variant="outline" size="sm" onClick={() => cancel(view.id, view.alias)}>
          Cancel
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1">
      <div>
        <Button
          variant="outline"
          size="sm"
          aria-label={`Reconnect ${label}`}
          disabled={view.kind === 'starting'}
          onClick={start}
        >
          {view.kind === 'starting' ? 'Starting login…' : 'Reconnect'}
        </Button>
      </div>
      {view.kind === 'error' ? (
        <p role="alert" className="text-xs text-destructive">
          {view.message}
        </p>
      ) : null}
      {view.kind === 'mismatch' ? (
        <p role="alert" className="text-xs font-medium text-amber-700 dark:text-amber-400">
          {view.message}
        </p>
      ) : null}
    </div>
  )
}
