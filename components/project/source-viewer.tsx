'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { ComponentName } from '@/components/component-name'
import { FileDiffPanel, KindChip } from '@/components/project/local-changes-tab'
import { Button } from '@/components/ui/button'
import { requestJson } from '@/lib/environments/settings-view'
import { contentNotice, formatFileSize, languageLabel, siblingFiles, type FileView } from '@/lib/projects/files-view'
import { groupLabel, type DiffMode } from '@/lib/projects/local-changes-view'
import { cn } from '@/lib/utils'

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function fileContentUrl(projectId: string, path: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/files/content?path=${encodeURIComponent(path)}`
}

type SourceViewerProps = {
  projectId: string
  /** The root-relative file to show, or `null` when none is selected. */
  path: string | null
  /** Opens another file, such as one of the component's other files (R5.6). */
  onOpen: (path: string) => void
  /** Starts a Project_Retrieve when the diff has no baseline. */
  onRetrieve: () => void
}

/**
 * One file of the project: highlighted contents with line numbers (R5.5), the component it
 * belongs to and its other files (R5.6), its differences for a Local_Change (R5.7), size and
 * type for binary and large files (R5.8), and copy buttons (R5.10).
 */
export function SourceViewer({ projectId, path, onOpen, onRetrieve }: SourceViewerProps) {
  if (!path) {
    return (
      <div data-slot="source-viewer" className="rounded-lg border p-4 text-sm text-muted-foreground">
        Select a file to see its contents.
      </div>
    )
  }
  // A new file starts with its contents, not the differences of the previous one.
  return <OpenFile key={path} projectId={projectId} path={path} onOpen={onOpen} onRetrieve={onRetrieve} />
}

function OpenFile({ projectId, path, onOpen, onRetrieve }: SourceViewerProps & { path: string }) {
  const file = useSWR<FileView>(fileContentUrl(projectId, path), (url: string) =>
    requestJson<FileView>(url, {}, 'Could not load the file.'),
  )
  const [showChanges, setShowChanges] = useState(false)
  const [mode, setMode] = useState<DiffMode>('side_by_side')
  const [copied, setCopied] = useState<{ text: string; ok: boolean } | null>(null)

  const view = file.data ?? null
  const notice = view ? contentNotice(view) : null
  const siblings = view ? siblingFiles(view) : []

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied({ text: `Copied the ${what}.`, ok: true })
    } catch {
      setCopied({ text: 'Could not copy to the clipboard.', ok: false })
    }
  }

  return (
    <div data-slot="source-viewer" className="flex min-w-0 flex-col gap-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="min-w-0 truncate font-mono text-xs font-medium" title={path}>
            {path}
          </h3>
          {view?.changeKind ? <KindChip kind={view.changeKind} /> : null}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {view?.changeKind ? (
            <Button
              size="sm"
              variant={showChanges ? 'secondary' : 'outline'}
              aria-pressed={showChanges}
              onClick={() => setShowChanges((value) => !value)}
            >
              Show changes
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => copy(path, 'path')}>
            Copy path
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={view?.kind !== 'text' || view.text === undefined}
            onClick={() => (view?.text !== undefined ? copy(view.text, 'contents') : undefined)}
          >
            Copy contents
          </Button>
        </div>
      </div>

      {copied ? (
        <p role={copied.ok ? 'status' : 'alert'} className={cn('text-xs', copied.ok ? 'text-muted-foreground' : 'text-destructive')}>
          {copied.text}
        </p>
      ) : null}

      {file.error ? (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(file.error, 'Could not load the file.')}
        </p>
      ) : null}
      {!view && !file.error ? <p className="text-sm text-muted-foreground">Loading file…</p> : null}

      {view?.component ? (
        <div data-slot="file-component" className="flex flex-col gap-1 rounded-md bg-muted/40 p-2 text-sm">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-xs text-muted-foreground">{groupLabel(view.component.type)}</span>
            <ComponentName
              displayName={view.component.displayName}
              namespace={view.component.namespace}
              fullName={view.component.fullName}
              nameClassName="font-medium"
            />
          </div>
          {siblings.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">Other files of this component</span>
              <ul className="flex flex-col">
                {siblings.map((sibling) => (
                  <li key={sibling}>
                    <button
                      type="button"
                      onClick={() => onOpen(sibling)}
                      className="max-w-full truncate text-left font-mono text-xs underline-offset-4 hover:underline"
                      title={sibling}
                    >
                      {sibling}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {view && showChanges && view.changeKind ? (
        <div className="flex flex-col gap-2">
          <div role="group" aria-label="Diff layout" className="flex gap-1">
            <Button
              size="sm"
              variant={mode === 'side_by_side' ? 'secondary' : 'ghost'}
              aria-pressed={mode === 'side_by_side'}
              onClick={() => setMode('side_by_side')}
            >
              Side by side
            </Button>
            <Button
              size="sm"
              variant={mode === 'inline' ? 'secondary' : 'ghost'}
              aria-pressed={mode === 'inline'}
              onClick={() => setMode('inline')}
            >
              Inline
            </Button>
          </div>
          <FileDiffPanel projectId={projectId} path={view.path} kind={view.changeKind} mode={mode} onRetrieve={onRetrieve} />
        </div>
      ) : null}

      {view && !showChanges && notice ? (
        <dl data-slot="file-notice" className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-md border p-3 text-sm">
          <dt className="col-span-2 mb-1 text-muted-foreground">{notice.title}</dt>
          <dt className="text-muted-foreground">Size</dt>
          <dd>{notice.size}</dd>
          <dt className="text-muted-foreground">Type</dt>
          <dd>{notice.type}</dd>
        </dl>
      ) : null}

      {view && !showChanges && !notice ? (
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-xs text-muted-foreground">
            {`${languageLabel(view.language)} · ${formatFileSize(view.size)}`}
          </p>
          {view.html !== undefined ? (
            <div
              data-slot="source-code"
              className="min-w-0 overflow-hidden rounded-md border"
              // Shiki escapes the file text on the server (lib/projects/highlight.ts).
              dangerouslySetInnerHTML={{ __html: view.html }}
            />
          ) : (
            <pre data-slot="source-code" className="overflow-x-auto rounded-md border p-3 font-mono text-xs">
              {view.text ?? ''}
            </pre>
          )}
        </div>
      ) : null}
    </div>
  )
}
