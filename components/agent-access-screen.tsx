'use client'

import Link from 'next/link'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import useSWR from 'swr'
import { Check, Copy, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  AUDIT_RETENTION_MAX_DAYS,
  AUDIT_RETENTION_MIN_DAYS,
  CLIENT_TABS,
  ELICITATION_REASON,
  LEVEL_OPTIONS,
  ROTATE_WARNING,
  SESSIONS_REFRESH_MS,
  agentAccessStateText,
  availableTransports,
  configUrl,
  formatTime,
  isAgentAccessLevel,
  parseRetentionInput,
  selectTransport,
  showProductionChip,
  tokenExistsText,
  type ClientTab,
  type SnippetTransport,
} from '@/lib/agent/screen'
import { ORG_TYPE_LABELS, requestJson } from '@/lib/environments/settings-view'
import type { OrgType } from '@/lib/storage/types'
import type { AgentAccessLevel } from '@/mcp/access/levels'
import { cn } from '@/lib/utils'

const SETTINGS_ENDPOINT = '/api/agent/settings'
const ACCESS_ENDPOINT = '/api/agent/access'
const SESSIONS_ENDPOINT = '/api/agent/sessions'
const ROTATE_ENDPOINT = '/api/agent/token/rotate'
const DASHBOARD_PATH = '/dashboard'

const INPUT_CLASS =
  'h-8 rounded-md border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive'

export type AgentSettingsView = {
  enabled: boolean
  httpEnabled: boolean
  elicitationApproval: boolean
  auditRetentionDays: number
  httpAddress: string
  tokenExists: boolean
  tokenCreatedAt: string | null
}

export type AccessView = {
  environments: { id: string; label: string; orgType: OrgType; isProduction: boolean; level: AgentAccessLevel }[]
  projects: { id: string; label: string; level: AgentAccessLevel }[]
  productionStages: { projectId: string; stageId?: string; stageName: string; environmentLabel: string }[]
}

export type SessionView = {
  id: string
  transport: 'stdio' | 'http'
  clientName: string
  clientVersion: string | null
  startedAt: string
}

type SettingsResponse = { settings: AgentSettingsView }
type PatchResponse = { settings: AgentSettingsView; token: string | null }
type SessionsResponse = { sessions: SessionView[] }
type ConfigResponse = {
  client: string
  transport: SnippetTransport
  snippet: string
  filePath: string | null
  filePaths?: { user: string | null; project: string | null }
  notes: string[]
}
type SettingsPatch = Partial<Pick<AgentSettingsView, 'enabled' | 'httpEnabled' | 'elicitationApproval' | 'auditRetentionDays'>>

function fetchJson<T>(fallback: string) {
  return (url: string) => requestJson<T>(url, {}, fallback)
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function AgentAccessScreen() {
  const settingsQuery = useSWR<SettingsResponse>(SETTINGS_ENDPOINT, fetchJson('Could not load the agent settings.'))
  const settings = settingsQuery.data?.settings ?? null
  const [actionError, setActionError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // The MCP_Token lives only here, after the create or rotate response. It is never refetched or stored (R3.3, R3.4).
  const [revealedToken, setRevealedToken] = useState<string | null>(null)
  const [snippetTransport, setSnippetTransport] = useState<SnippetTransport>('stdio')

  function reveal(token: string) {
    setRevealedToken(token)
    // Show the matching HTTP snippet next to the new token (R3.3).
    setSnippetTransport('http')
  }

  async function patchSettings(patch: SettingsPatch, fallback: string): Promise<boolean> {
    setSaving(true)
    setActionError(null)
    try {
      const result = await requestJson<PatchResponse>(
        SETTINGS_ENDPOINT,
        { method: 'PATCH', body: JSON.stringify(patch), cache: 'no-store' },
        fallback,
      )
      if (patch.httpEnabled === false) setRevealedToken(null)
      if (result.token) reveal(result.token)
      await settingsQuery.mutate({ settings: result.settings }, { revalidate: false })
      return true
    } catch (caught) {
      setActionError(errorMessage(caught, fallback))
      return false
    } finally {
      setSaving(false)
    }
  }

  async function rotateToken(): Promise<void> {
    setActionError(null)
    try {
      const result = await requestJson<{ token: string }>(
        ROTATE_ENDPOINT,
        { method: 'POST', cache: 'no-store' },
        'Could not rotate the token.',
      )
      reveal(result.token)
      await settingsQuery.mutate()
    } catch (caught) {
      setActionError(errorMessage(caught, 'Could not rotate the token.'))
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={DASHBOARD_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← All deployments
          </Link>
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold tracking-tight">Agent access</h1>
            <p className="text-sm text-muted-foreground">
              Let AI agents use OpenDeployer through MCP, choose how far they can go, and connect your client.
            </p>
            <Link href="/settings/agent/activity" className="w-fit text-sm underline underline-offset-4">View agent activity</Link>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-8 md:px-10">
        {actionError ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {actionError}
          </p>
        ) : null}
        {settingsQuery.error ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {errorMessage(settingsQuery.error, 'Could not load the agent settings.')}
          </p>
        ) : null}
        {settingsQuery.isLoading && !settings ? (
          <p className="text-sm text-muted-foreground">Loading agent settings…</p>
        ) : null}

        {settings ? (
          <>
            <Section id="agent-access" title="Agent access">
              <SwitchRow
                label="Agent access"
                checked={settings.enabled}
                disabled={saving}
                description={agentAccessStateText(settings.enabled)}
                onChange={(enabled) => patchSettings({ enabled }, 'Could not change agent access.')}
              />
            </Section>

            <Section id="agent-transports" title="Transports">
              <div className="flex flex-col gap-0.5">
                <span className="text-sm font-medium">stdio</span>
                <span className="text-xs text-muted-foreground">Always available. Started by your MCP client.</span>
              </div>
              <SwitchRow
                label="HTTP"
                checked={settings.httpEnabled}
                disabled={saving}
                description={
                  settings.httpEnabled
                    ? 'On. Clients connect with the token below.'
                    : 'Off. Turning it on creates a token if none exists.'
                }
                onChange={(httpEnabled) => patchSettings({ httpEnabled }, 'Could not change the HTTP transport.')}
              />
              {settings.httpEnabled ? (
                <p className="text-sm">
                  Address: <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{settings.httpAddress}</code>
                </p>
              ) : null}
            </Section>

            {settings.httpEnabled ? (
              <Section id="agent-token" title="Token">
                <TokenPanel
                  token={revealedToken}
                  tokenExists={settings.tokenExists}
                  tokenCreatedAt={settings.tokenCreatedAt}
                  onClose={() => setRevealedToken(null)}
                  onRotate={rotateToken}
                />
              </Section>
            ) : null}

            <LevelsSection />

            <Section id="agent-approvals" title="Approvals">
              <SwitchRow
                label="Approve in the MCP client"
                checked={settings.elicitationApproval}
                disabled={saving}
                description={ELICITATION_REASON}
                onChange={(elicitationApproval) =>
                  patchSettings({ elicitationApproval }, 'Could not change the approval setting.')
                }
              />
            </Section>

            <Section id="agent-retention" title="Audit retention">
              <RetentionForm
                key={settings.auditRetentionDays}
                days={settings.auditRetentionDays}
                disabled={saving}
                onSave={(auditRetentionDays) =>
                  patchSettings({ auditRetentionDays }, 'Could not change the retention period.')
                }
              />
            </Section>

            <ConnectSection
              httpEnabled={settings.httpEnabled}
              requested={snippetTransport}
              setRequested={setSnippetTransport}
            />

            <SessionsSection />
          </>
        ) : null}
      </main>
    </div>
  )
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`${id}-heading`} className="flex flex-col gap-3 rounded-lg border p-4">
      <h2 id={`${id}-heading`} className="text-sm font-semibold">
        {title}
      </h2>
      {children}
    </section>
  )
}

/** A labeled on/off switch with a line of explanation. */
export function SwitchRow({
  label,
  checked,
  disabled,
  description,
  onChange,
}: {
  label: string
  checked: boolean
  disabled?: boolean
  description: string
  onChange: (checked: boolean) => void
}) {
  const descriptionId = useId()
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex flex-col gap-0.5">
        <span className="text-sm font-medium">{label}</span>
        <span id={descriptionId} className="text-xs text-muted-foreground">
          {description}
        </span>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        aria-describedby={descriptionId}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50',
          checked ? 'bg-primary' : 'bg-muted',
        )}
      >
        <span
          aria-hidden
          className={cn(
            'inline-block size-4 rounded-full bg-background shadow transition-transform',
            checked ? 'translate-x-4' : 'translate-x-0.5',
          )}
        />
      </button>
    </div>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }
  return (
    <Button variant="outline" size="sm" onClick={copy} aria-label={label}>
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {copied ? 'Copied' : 'Copy'}
    </Button>
  )
}

/**
 * The one-time token reveal (R3.3, R3.4). `token` is set only right after a
 * create or rotate response; closing the panel clears it for good.
 */
export function TokenPanel({
  token,
  tokenExists,
  tokenCreatedAt,
  onClose,
  onRotate,
}: {
  token: string | null
  tokenExists: boolean
  tokenCreatedAt: string | null
  onClose: () => void
  onRotate: () => Promise<void>
}) {
  const [confirming, setConfirming] = useState(false)
  const [rotating, setRotating] = useState(false)

  async function confirmRotate() {
    setRotating(true)
    try {
      await onRotate()
    } finally {
      setRotating(false)
      setConfirming(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {token ? (
        <div className="flex flex-col gap-2 rounded-lg border border-primary/40 bg-primary/5 p-3">
          <p className="text-sm font-medium">Copy this token now. OpenDeployer shows it only once.</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-background px-2 py-1 font-mono text-xs">{token}</code>
            <CopyButton text={token} label="Copy the token" />
          </div>
          <p className="text-xs text-muted-foreground">
            Paste it where the HTTP snippet under Connect a client shows {'<OPENDEPLOY_MCP_TOKEN>'}.
          </p>
          <Button variant="outline" size="sm" className="w-fit" onClick={onClose}>
            I saved it, hide the token
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {tokenExists ? tokenExistsText(tokenCreatedAt) : 'No token exists yet.'}
        </p>
      )}
      <Button variant="outline" size="sm" className="w-fit" onClick={() => setConfirming(true)}>
        <RotateCw aria-hidden />
        {tokenExists ? 'Rotate token' : 'Generate token'}
      </Button>

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{tokenExists ? 'Rotate the token?' : 'Generate a token?'}</DialogTitle>
            <DialogDescription>
              {tokenExists ? ROTATE_WARNING : 'OpenDeployer shows the new token once.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button variant={tokenExists ? 'destructive' : 'default'} disabled={rotating} onClick={confirmRotate}>
              {tokenExists ? 'Rotate' : 'Generate'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function LevelsSection() {
  const query = useSWR<AccessView>(ACCESS_ENDPOINT, fetchJson('Could not load the access levels.'))
  const [error, setError] = useState<string | null>(null)

  async function setLevel(scope: 'environment' | 'project', id: string, level: AgentAccessLevel) {
    setError(null)
    try {
      await requestJson(
        `/api/agent/access/${scope}/${encodeURIComponent(id)}`,
        { method: 'PUT', body: JSON.stringify({ level }) },
        'Could not change the access level.',
      )
      await query.mutate()
    } catch (caught) {
      setError(errorMessage(caught, 'Could not change the access level.'))
    }
  }

  return (
    <Section id="agent-levels" title="Levels">
      <p className="text-xs text-muted-foreground">
        A change takes effect on the agent&apos;s next tool call. A call that touches several Environments or projects uses
        the lowest of their levels.
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <AccessLevels
        access={query.data ?? null}
        isLoading={query.isLoading}
        error={query.error ? errorMessage(query.error, 'Could not load the access levels.') : null}
        onChange={setLevel}
      />
    </Section>
  )
}

/** The Environments and projects with their level selects, and the read-only Production_Stages (R24.3). */
export function AccessLevels({
  access,
  isLoading,
  error,
  onChange,
}: {
  access: AccessView | null
  isLoading: boolean
  error: string | null
  onChange: (scope: 'environment' | 'project', id: string, level: AgentAccessLevel) => void
}) {
  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    )
  }
  if (isLoading && !access) return <p className="text-sm text-muted-foreground">Loading access levels…</p>
  if (!access) return null

  const projectLabel = new Map(access.projects.map((p) => [p.id, p.label] as const))

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">Environments</h3>
        {access.environments.length === 0 ? (
          <p className="text-sm text-muted-foreground">No Environments yet.</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {access.environments.map((env) => (
              <li key={env.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{env.label}</span>
                <span className="text-xs text-muted-foreground">{ORG_TYPE_LABELS[env.orgType] ?? env.orgType}</span>
                {showProductionChip(env) ? (
                  <span className="rounded-md border border-destructive/40 px-2 py-0.5 text-xs font-medium text-destructive">
                    Production
                  </span>
                ) : null}
                <LevelSelect
                  label={`Agent access level for ${env.label}`}
                  value={env.level}
                  onChange={(level) => onChange('environment', env.id, level)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">Projects</h3>
        {access.projects.length === 0 ? (
          <p className="text-sm text-muted-foreground">No projects yet.</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {access.projects.map((project) => (
              <li key={project.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{project.label}</span>
                <LevelSelect
                  label={`Agent access level for ${project.label}`}
                  value={project.level}
                  onChange={(level) => onChange('project', project.id, level)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">Production stages (approval required here)</h3>
        {access.productionStages.length === 0 ? (
          <p className="text-sm text-muted-foreground">No pipeline has a production stage yet.</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm">
            {access.productionStages.map((stage) => (
              <li key={`${stage.projectId}:${stage.stageName}`}>
                {projectLabel.get(stage.projectId) ?? stage.projectId}: {stage.stageName} → {stage.environmentLabel}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function LevelSelect({
  label,
  value,
  onChange,
}: {
  label: string
  value: AgentAccessLevel
  onChange: (level: AgentAccessLevel) => void
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => {
        if (isAgentAccessLevel(event.target.value)) onChange(event.target.value)
      }}
      className={INPUT_CLASS}
    >
      {LEVEL_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  )
}

function RetentionForm({
  days,
  disabled,
  onSave,
}: {
  days: number
  disabled: boolean
  onSave: (days: number) => Promise<boolean>
}) {
  const inputId = useId()
  const errorId = useId()
  const [text, setText] = useState(String(days))
  const [error, setError] = useState<string | null>(null)

  async function submit(event: FormEvent) {
    event.preventDefault()
    const checked = parseRetentionInput(text)
    if (!checked.ok) return setError(checked.message)
    setError(null)
    await onSave(checked.days)
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-2">
      <label htmlFor={inputId} className="text-xs text-muted-foreground">
        Keep agent activity for this many days ({AUDIT_RETENTION_MIN_DAYS} to {AUDIT_RETENTION_MAX_DAYS}).
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={inputId}
          type="number"
          inputMode="numeric"
          min={AUDIT_RETENTION_MIN_DAYS}
          max={AUDIT_RETENTION_MAX_DAYS}
          value={text}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setText(event.target.value)}
          className={cn(INPUT_CLASS, 'w-28')}
        />
        <span className="text-sm text-muted-foreground">days</span>
        <Button type="submit" size="sm" disabled={disabled || text.trim() === String(days)}>
          Save
        </Button>
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  )
}

function ConnectSection({
  httpEnabled,
  requested,
  setRequested,
}: {
  httpEnabled: boolean
  requested: SnippetTransport
  setRequested: (transport: SnippetTransport) => void
}) {
  const [client, setClient] = useState<ClientTab>(CLIENT_TABS[0].client)
  const transport = selectTransport(client, requested, httpEnabled)
  const transports = availableTransports(client, httpEnabled)
  const query = useSWR<ConfigResponse>(configUrl(client, transport), fetchJson('Could not build the client configuration.'))
  const tabsId = useId()

  return (
    <Section id="agent-connect" title="Connect a client">
      <div role="tablist" aria-label="MCP client" className="flex flex-wrap gap-1">
        {CLIENT_TABS.map((tab) => (
          <Button
            key={tab.client}
            role="tab"
            id={`${tabsId}-${tab.client}`}
            aria-selected={client === tab.client}
            aria-controls={`${tabsId}-panel`}
            variant={client === tab.client ? 'secondary' : 'ghost'}
            size="sm"
            onClick={() => setClient(tab.client)}
          >
            {tab.label}
          </Button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${tabsId}-panel`}
        aria-labelledby={`${tabsId}-${client}`}
        className="flex flex-col gap-2"
      >
        <fieldset className="flex flex-wrap items-center gap-4">
          <legend className="sr-only">Transport</legend>
          {(['stdio', 'http'] as const).map((option) => (
            <label key={option} className="flex items-center gap-1.5 text-sm">
              <input
                type="radio"
                name={`${tabsId}-transport`}
                checked={transport === option}
                disabled={!transports.includes(option)}
                onChange={() => setRequested(option)}
              />
              {option === 'stdio' ? 'stdio' : 'HTTP'}
            </label>
          ))}
          {client === 'claude-desktop' ? (
            <span className="text-xs text-muted-foreground">Claude Desktop uses stdio only.</span>
          ) : !httpEnabled ? (
            <span className="text-xs text-muted-foreground">Turn on HTTP above to get an HTTP snippet.</span>
          ) : null}
        </fieldset>
        <ConfigSnippet
          config={query.data ?? null}
          isLoading={query.isLoading}
          error={query.error ? errorMessage(query.error, 'Could not build the client configuration.') : null}
        />
      </div>
    </Section>
  )
}

/** One client's snippet with its file path, notes, and a copy button (R24.5). */
export function ConfigSnippet({
  config,
  isLoading,
  error,
}: {
  config: ConfigResponse | null
  isLoading: boolean
  error: string | null
}) {
  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    )
  }
  if (isLoading && !config) return <p className="text-sm text-muted-foreground">Loading the configuration…</p>
  if (!config) return null
  const user = config.filePaths?.user ?? null
  const project = config.filePaths?.project ?? null
  return (
    <div className="flex flex-col gap-2">
      {user || project || config.filePath ? (
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {user ? (
            <span>
              User file: <code className="font-mono">{user}</code>
            </span>
          ) : null}
          {project ? (
            <span>
              Project file: <code className="font-mono">{project}</code>
            </span>
          ) : null}
          {!user && !project && config.filePath ? (
            <span>
              File: <code className="font-mono">{config.filePath}</code>
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="relative">
        <pre className="max-h-80 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs">{config.snippet}</pre>
        <div className="absolute top-2 right-2">
          <CopyButton text={config.snippet} label="Copy the configuration snippet" />
        </div>
      </div>
      {config.notes.length > 0 ? (
        <ul className="list-disc pl-5 text-xs text-muted-foreground">
          {config.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function SessionsSection() {
  const query = useSWR<SessionsResponse>(SESSIONS_ENDPOINT, fetchJson('Could not load the open sessions.'), {
    refreshInterval: SESSIONS_REFRESH_MS,
  })
  return (
    <Section id="agent-sessions" title="Open sessions">
      <SessionsTable
        sessions={query.data?.sessions ?? null}
        isLoading={query.isLoading}
        error={query.error ? errorMessage(query.error, 'Could not load the open sessions.') : null}
      />
    </Section>
  )
}

/** The open MCP_Sessions with transport, Client_Identity, and start time (R24.6). */
export function SessionsTable({
  sessions,
  isLoading,
  error,
}: {
  sessions: readonly SessionView[] | null
  isLoading: boolean
  error: string | null
}) {
  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    )
  }
  if (isLoading && !sessions) return <p className="text-sm text-muted-foreground">Loading sessions…</p>
  if (!sessions || sessions.length === 0) return <p className="text-sm text-muted-foreground">No open sessions.</p>
  return (
    <table className="w-full text-left text-sm">
      <thead className="text-xs text-muted-foreground">
        <tr>
          <th className="py-1 font-medium">Client</th>
          <th className="py-1 font-medium">Transport</th>
          <th className="py-1 font-medium">Started</th>
        </tr>
      </thead>
      <tbody className="divide-y">
        {sessions.map((session) => (
          <tr key={session.id}>
            <td className="py-1.5">
              {session.clientName}
              {session.clientVersion ? <span className="text-muted-foreground"> {session.clientVersion}</span> : null}
            </td>
            <td className="py-1.5">{session.transport === 'http' ? 'HTTP' : 'stdio'}</td>
            <td className="py-1.5">{formatTime(session.startedAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
