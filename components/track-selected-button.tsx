'use client'

// "Track selected" for a change list (pipeline-project-ux-and-org-tracking
// R8.4): adds the selected Changes to the source Environment's
// Tracking_Selection, keeping its switch and interval as they are.

import { useState } from 'react'
import { useSWRConfig } from 'swr'
import { Button } from '@/components/ui/button'
import { requestJson } from '@/lib/environments/settings-view'
import {
  addComponents,
  trackingEndpoint,
  type TrackingResponse,
  type TrackingStatus,
} from '@/lib/org-history/tracking-view'

export type TrackComponentsResult = { added: string[]; tracking: TrackingStatus }

/**
 * Reads the Environment's tracking settings and saves them with `ids` added
 * to the component list. Ids already covered are skipped; nothing is sent
 * when every id is covered.
 */
export async function addToTrackingSelection(envId: string, ids: readonly string[]): Promise<TrackComponentsResult> {
  const endpoint = trackingEndpoint(envId)
  const { tracking } = await requestJson<TrackingResponse>(endpoint, {}, 'Could not load the tracking settings.')
  const { selection, added } = addComponents(tracking.selection, ids)
  if (added.length === 0) return { added, tracking }
  const saved = await requestJson<TrackingResponse>(
    endpoint,
    {
      method: 'PUT',
      body: JSON.stringify({ enabled: tracking.enabled, intervalMinutes: tracking.intervalMinutes, selection }),
    },
    'Could not add the components to tracking.',
  )
  return { added, tracking: saved.tracking }
}

/** The message shown after "Track selected". */
export function describeTrackResult(result: TrackComponentsResult, envLabel: string): string {
  const { added, tracking } = result
  const head =
    added.length === 0
      ? `The selected components are already tracked for ${envLabel}.`
      : `Added ${added.length} ${added.length === 1 ? 'component' : 'components'} to tracking for ${envLabel}.`
  return tracking.enabled ? head : `${head} Tracking is off; turn it on in environment settings.`
}

export function TrackSelectedButton({
  envId,
  envLabel,
  ids,
  disabled = false,
}: {
  envId: string
  envLabel: string
  ids: readonly string[]
  disabled?: boolean
}) {
  const { mutate } = useSWRConfig()
  const [isSaving, setIsSaving] = useState(false)
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null)

  async function track() {
    setIsSaving(true)
    setMessage(null)
    try {
      const result = await addToTrackingSelection(envId, ids)
      await mutate(trackingEndpoint(envId), { tracking: result.tracking }, { revalidate: false })
      setMessage({ text: describeTrackResult(result, envLabel), error: false })
    } catch (caught) {
      setMessage({
        text: caught instanceof Error && caught.message ? caught.message : 'Could not add the components to tracking.',
        error: true,
      })
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <>
      <Button
        variant="outline"
        disabled={disabled || ids.length === 0 || isSaving}
        title={`Keep a version history of the selected components in ${envLabel}`}
        onClick={track}
      >
        {isSaving ? 'Adding…' : 'Track selected'}
      </Button>
      {message ? (
        <span
          role={message.error ? 'alert' : 'status'}
          className={message.error ? 'basis-full text-sm text-destructive' : 'basis-full text-sm text-muted-foreground'}
        >
          {message.text}
        </span>
      ) : null}
    </>
  )
}
