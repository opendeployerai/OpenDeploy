'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import { hiddenComponentsMessage, installedSelectionWarning } from '@/lib/changes/namespace-view'
import { fetchJson, readErrorMessage } from '@/lib/fetch-json'

const SETTINGS_ENDPOINT = '/api/settings'

type SettingsResponse = {
  settings: { showManagedComponents?: boolean }
}

export type ShowManagedComponents = {
  /** The stored "Show managed package components" choice; false until loaded (R7.2). */
  show: boolean
  isSaving: boolean
  error: string | null
  setShow: (show: boolean) => Promise<void>
}

/**
 * The "Show managed package components" choice, read from and saved to the
 * Local_Database through `/api/settings` (R7.6).
 */
export function useShowManagedComponents(): ShowManagedComponents {
  const { data, mutate } = useSWR<SettingsResponse>(SETTINGS_ENDPOINT, fetchJson<SettingsResponse>, {
    revalidateOnFocus: false,
  })
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const show = data?.settings.showManagedComponents === true

  async function setShow(next: boolean) {
    setIsSaving(true)
    setError(null)
    try {
      await mutate(
        async () => {
          const response = await fetch(SETTINGS_ENDPOINT, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ showManagedComponents: next }),
          })
          if (!response.ok) throw new Error(await readErrorMessage(response, 'Could not save the setting.'))
          return (await response.json()) as SettingsResponse
        },
        {
          optimisticData: (current) => ({ settings: { ...current?.settings, showManagedComponents: next } }),
          rollbackOnError: true,
          revalidate: false,
        },
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save the setting.')
    } finally {
      setIsSaving(false)
    }
  }

  return { show, isSaving, error, setShow }
}

type ManagedComponentsNoticeProps = {
  /** Installed_Components hidden from the list right now. */
  hiddenCount: number
  /** Whether Installed_Components are currently shown. */
  show: boolean
  /** True when the list has any Installed_Component, hidden or shown. */
  hasInstalled: boolean
  disabled?: boolean
  error?: string | null
  onToggle: (show: boolean) => void
}

/**
 * While Installed_Components are hidden, says how many and offers to show
 * them (R7.3). While they are shown, offers to hide them again.
 */
export function ManagedComponentsNotice({
  hiddenCount,
  show,
  hasInstalled,
  disabled,
  error,
  onToggle,
}: ManagedComponentsNoticeProps) {
  if (!hasInstalled && !error) return null
  return (
    <div
      data-slot="managed-components-notice"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
    >
      <p className="text-muted-foreground" aria-live="polite">
        {show ? 'Showing managed package components.' : hiddenComponentsMessage(hiddenCount)}
      </p>
      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onToggle(!show)}>
        {show ? 'Hide managed package components' : 'Show managed package components'}
      </Button>
      {error ? (
        <p role="alert" className="w-full text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

/** The chip on an Installed_Component's row. */
export function ManagedPackageChip() {
  return (
    <span
      className="shrink-0 rounded border border-amber-500/50 px-1.5 py-0.5 text-[10px] font-medium uppercase text-amber-700 dark:text-amber-400"
      title="Belongs to an installed managed package."
    >
      Managed
    </span>
  )
}

type InstalledSelectionWarningProps = {
  /** Selected Installed_Components. Nothing is shown for zero. */
  count: number
}

/** Warns that selected Installed_Components usually cannot be retrieved or deployed (R7.5). */
export function InstalledSelectionWarning({ count }: InstalledSelectionWarningProps) {
  if (count <= 0) return null
  return (
    <p
      role="status"
      data-slot="installed-selection-warning"
      className="rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300"
    >
      {installedSelectionWarning(count)}
    </p>
  )
}
