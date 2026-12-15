'use client'

import { useState } from 'react'
import { ExternalLink, Plus, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatTimestamp } from '@/lib/deployment-types'
import type { OrgWithStatus } from '@/lib/environments/registry'
import { ORG_TYPE_LABELS, requestJson } from '@/lib/environments/settings-view'
import type { LoginState } from '@/lib/orgs/login'
import {
  cancelLoginEndpoint,
  canUseAsDevHub,
  DEV_HUB_ENDPOINT,
  existingAliases,
  isConnected,
  LOGIN_ENDPOINT,
  openOrgEndpoint,
  reconnectRequestBody,
  type LoginRequestBody,
} from '@/lib/orgs/screen-view'
import { cn } from '@/lib/utils'
import { LoginDialog, type LoginDialogView } from './login-dialog'
import { SaveEnvironmentForm } from './save-environment-form'
import { Badge, ErrorNotice, SectionHeader } from './shared'
import { useDevHub, useLoginState, useOrgs, useReloadOrgs, type DevHubViewJson } from './use-orgs-data'

/**
 * Connected orgs: the Authorized_Orgs with Dev Hub badges and row actions,
 * and the "Connect org" button that authorizes a new org for the Salesforce
 * CLI (R1.1, R3.2).
 */
export function ConnectedOrgsSection() {
  const orgs = useOrgs()
  const devHub = useDevHub()
  const login = useLoginState()
  const reloadOrgs = useReloadOrgs()
  const [dialogView, setDialogView] = useState<LoginDialogView>(null)
  const [savingOrg, setSavingOrg] = useState<OrgWithStatus | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [designating, setDesignating] = useState<string | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)

  const list = orgs.data?.orgs ?? []
  const designatedDevHub = devHub.data?.designation?.username ?? null
  const waiting = login.data?.state === 'waiting' ? login.data : null

  async function startLogin(body: LoginRequestBody) {
    try {
      const state = await requestJson<LoginState>(
        LOGIN_ENDPOINT,
        { method: 'POST', body: JSON.stringify(body) },
        'Could not start the login.',
      )
      await login.mutate(state, { revalidate: false })
    } catch (caught) {
      // Another login is waiting (R1.10): read it so its Cancel button shows.
      await login.mutate()
      throw caught
    }
  }

  async function cancelLogin(id: string) {
    const state = await requestJson<LoginState>(cancelLoginEndpoint(id), { method: 'DELETE' }, 'Could not cancel the login.')
    await login.mutate(state, { revalidate: false })
  }

  async function designateDevHub(username: string) {
    const view = await requestJson<DevHubViewJson>(
      DEV_HUB_ENDPOINT,
      { method: 'PUT', body: JSON.stringify({ username }) },
      'Could not make this org the Dev Hub.',
    )
    await devHub.mutate(view, { revalidate: false })
  }

  async function runRowAction(action: () => Promise<void>) {
    setActionError(null)
    try {
      await action()
    } catch (caught) {
      setActionError(caught)
    }
  }

  async function openOrg(org: OrgWithStatus) {
    setOpening(org.username)
    await runRowAction(async () => {
      await requestJson(openOrgEndpoint(org.username), { method: 'POST' }, 'Could not open the org.')
    })
    setOpening(null)
  }

  async function designate(org: OrgWithStatus) {
    setDesignating(org.username)
    await runRowAction(() => designateDevHub(org.username))
    setDesignating(null)
  }

  async function reconnect(org: OrgWithStatus) {
    await runRowAction(async () => {
      await startLogin(reconnectRequestBody(org))
      setDialogView('progress')
    })
  }

  async function refresh() {
    setIsRefreshing(true)
    await runRowAction(() => reloadOrgs({ refresh: true }))
    setIsRefreshing(false)
  }

  return (
    <section aria-labelledby="connected-orgs-heading" className="flex flex-col gap-3">
      <SectionHeader
        id="connected-orgs-heading"
        title="Connected orgs"
        description={
          <>
            Orgs authorized in the Salesforce CLI (<code className="font-mono text-xs">sf org list</code>).
          </>
        }
        actions={
          <>
            {orgs.data ? (
              <span className="text-xs text-muted-foreground">
                Read <time dateTime={orgs.data.fetchedAt}>{formatTimestamp(orgs.data.fetchedAt)}</time>
              </span>
            ) : null}
            <Button variant="outline" size="sm" disabled={isRefreshing} onClick={refresh}>
              <RefreshCw className={cn(isRefreshing && 'animate-spin')} aria-hidden />
              {isRefreshing ? 'Refreshing…' : 'Refresh'}
            </Button>
            <Button size="sm" onClick={() => setDialogView(waiting ? 'progress' : 'form')}>
              <Plus aria-hidden />
              Connect org
            </Button>
          </>
        }
      />

      {waiting && dialogView === null ? (
        <LoginWaitingNotice alias={waiting.alias} onShow={() => setDialogView('progress')} />
      ) : null}
      {orgs.error ? <ErrorNotice error={orgs.error} fallback="Could not load your authorized orgs." /> : null}
      {actionError ? <ErrorNotice error={actionError} fallback="The action failed." /> : null}

      <ConnectedOrgsTable
        orgs={orgs.data ? list : null}
        isLoading={orgs.isLoading}
        designatedDevHub={designatedDevHub}
        opening={opening}
        designating={designating}
        loginWaiting={waiting !== null}
        onOpen={openOrg}
        onUseAsDevHub={designate}
        onSaveAsEnvironment={setSavingOrg}
        onReconnect={reconnect}
      />

      <LoginDialog
        view={dialogView}
        onViewChange={setDialogView}
        login={login.data}
        aliases={existingAliases(list)}
        designatedDevHub={designatedDevHub}
        onStart={startLogin}
        onCancel={cancelLogin}
        onSaved={() => reloadOrgs()}
        onUseAsDevHub={designateDevHub}
      />

      <Dialog
        open={savingOrg !== null}
        onOpenChange={(open) => {
          if (!open) setSavingOrg(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save {savingOrg?.alias ?? savingOrg?.username} as an environment</DialogTitle>
            <DialogDescription>The environment appears in your pipeline under this label.</DialogDescription>
          </DialogHeader>
          {savingOrg ? (
            <SaveEnvironmentForm
              key={savingOrg.username}
              username={savingOrg.username}
              defaultLabel={savingOrg.alias ?? ''}
              onSaved={async () => {
                setSavingOrg(null)
                await reloadOrgs()
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  )
}

function LoginWaitingNotice({ alias, onShow }: { alias: string; onShow: () => void }) {
  return (
    <div
      aria-live="polite"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-4 py-2 text-sm"
    >
      <span>
        Waiting for the browser login for <span className="font-mono">{alias}</span>.
      </span>
      <Button variant="outline" size="sm" onClick={onShow}>
        Show
      </Button>
    </div>
  )
}

/** The Authorized_Orgs table. `orgs` is null until the list has loaded. */
export function ConnectedOrgsTable({
  orgs,
  isLoading,
  designatedDevHub,
  opening,
  designating,
  loginWaiting,
  onOpen,
  onUseAsDevHub,
  onSaveAsEnvironment,
  onReconnect,
}: {
  orgs: readonly OrgWithStatus[] | null
  isLoading: boolean
  designatedDevHub: string | null
  /** Username of the org being opened, if any. */
  opening: string | null
  /** Username of the org being designated, if any. */
  designating: string | null
  /** True while a Login_Request waits; Reconnect is disabled then (R1.10). */
  loginWaiting: boolean
  onOpen: (org: OrgWithStatus) => void
  onUseAsDevHub: (org: OrgWithStatus) => void
  onSaveAsEnvironment: (org: OrgWithStatus) => void
  onReconnect: (org: OrgWithStatus) => void
}) {
  if (isLoading && !orgs) return <p className="text-sm text-muted-foreground">Loading orgs…</p>
  if (!orgs) return null
  if (orgs.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        The Salesforce CLI has no authorized orgs. Use Connect org to authorize one.
      </p>
    )
  }

  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="px-4 py-2 font-medium">
              Org
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              Type
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              Status
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              Environment
            </th>
            <th scope="col" className="px-4 py-2 text-right font-medium">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {orgs.map((org) => {
            const connected = isConnected(org)
            const name = org.alias ?? org.username
            return (
              <tr key={org.username} className="align-top">
                <td className="px-4 py-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">{org.alias ?? '—'}</span>
                      {org.username === designatedDevHub ? (
                        <Badge tone="primary">Designated Dev Hub</Badge>
                      ) : org.isDevHub ? (
                        <Badge>Dev Hub</Badge>
                      ) : null}
                      {org.isExpired ? <Badge tone="destructive">Expired</Badge> : null}
                    </div>
                    <span className="truncate font-mono text-xs text-muted-foreground">{org.username}</span>
                  </div>
                </td>
                <td className="px-4 py-3 whitespace-nowrap">{ORG_TYPE_LABELS[org.orgType]}</td>
                <td className={cn('px-4 py-3 whitespace-nowrap', !connected && 'font-medium text-destructive')}>
                  {org.connectedStatus || 'Unknown'}
                </td>
                <td className="px-4 py-3">
                  {org.environment ? org.environment.label : <span className="text-muted-foreground">Not saved</span>}
                </td>
                <td className="px-4 py-3">
                  <div className="flex flex-wrap justify-end gap-1">
                    {canUseAsDevHub(org, designatedDevHub) ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Use ${name} as Dev Hub`}
                        disabled={designating !== null}
                        onClick={() => onUseAsDevHub(org)}
                      >
                        {designating === org.username ? 'Saving…' : 'Use as Dev Hub'}
                      </Button>
                    ) : null}
                    {!org.environment ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Save ${name} as environment`}
                        onClick={() => onSaveAsEnvironment(org)}
                      >
                        Save as environment
                      </Button>
                    ) : null}
                    {connected ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Open ${name}`}
                        disabled={opening === org.username}
                        onClick={() => onOpen(org)}
                      >
                        <ExternalLink aria-hidden />
                        {opening === org.username ? 'Opening…' : 'Open'}
                      </Button>
                    ) : org.isExpired ? null : (
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={`Reconnect ${name}`}
                        disabled={loginWaiting}
                        onClick={() => onReconnect(org)}
                      >
                        Reconnect
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
