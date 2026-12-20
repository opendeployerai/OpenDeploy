'use client'

import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import useSWR from 'swr'
import { KindChip } from '@/components/project/local-changes-tab'
import { SourceViewer } from '@/components/project/source-viewer'
import { requestJson } from '@/lib/environments/settings-view'
import { ancestorDirs, type DirListing, type FileEntry, type FileSearchResult } from '@/lib/projects/files-view'
import { cn } from '@/lib/utils'

const INPUT_CLASS =
  'h-8 w-full rounded-md border bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

/** How long the search box waits after the last key before it searches. */
const SEARCH_DEBOUNCE_MS = 200

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

type FilesTabProps = {
  projectId: string
  /** The selected file from the address (`?path=`), or `null`. */
  path: string | null
  /** Selects a file; the page puts it in the address. */
  onOpen: (path: string) => void
  /** Starts a Project_Retrieve, offered when a diff has no baseline. */
  onRetrieve: () => void
}

/** The Files tab: the lazy File_Tree, file search, and the Source_Viewer (R5). */
export function FilesTab({ projectId, path, onOpen, onRetrieve }: FilesTabProps) {
  const ids = useId()
  const base = `/api/projects/${encodeURIComponent(projectId)}/files`
  const [query, setQuery] = useState('')
  const [searched, setSearched] = useState('')
  // Folders are collapsed except the ones leading to the selected file (R5.1).
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(ancestorDirs(path)))
  const [shownPath, setShownPath] = useState(path)
  if (path !== shownPath) {
    setShownPath(path)
    const missing = ancestorDirs(path).filter((dir) => !expanded.has(dir))
    if (missing.length > 0) setExpanded(new Set([...expanded, ...missing]))
  }

  useEffect(() => {
    const timer = setTimeout(() => setSearched(query.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])

  function toggle(dir: string) {
    const next = new Set(expanded)
    if (next.has(dir)) next.delete(dir)
    else next.add(dir)
    setExpanded(next)
  }

  const searching = query.trim() !== ''

  return (
    <section aria-labelledby={`${ids}-heading`} data-slot="files" className="flex flex-col gap-3">
      <h2 id={`${ids}-heading`} className="text-sm font-semibold">
        Files
      </h2>
      <div className="flex flex-col gap-4 xl:grid xl:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] xl:items-start">
        <div className="flex min-w-0 flex-col gap-2">
          <label className="flex flex-col gap-1 text-xs font-medium">
            Search files
            <input
              type="search"
              value={query}
              placeholder="File name or path"
              onChange={(event) => setQuery(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          {searching ? (
            <SearchResults base={base} query={searched} selected={path} onOpen={onOpen} />
          ) : (
            <nav aria-label="Project files" data-slot="file-tree" className="rounded-lg border py-1">
              <TreeLevel base={base} dir="" depth={0} expanded={expanded} selected={path} onToggle={toggle} onOpen={onOpen} />
            </nav>
          )}
        </div>
        <SourceViewer projectId={projectId} path={path} onOpen={onOpen} onRetrieve={onRetrieve} />
      </div>
    </section>
  )
}

// --- File_Tree -----------------------------------------------------------------

const TREE_ROW_CLASS =
  'flex w-full min-w-0 items-center gap-1.5 rounded-sm py-1 pr-2 text-left text-sm outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50'

/** Each level indents by 1 rem, as in the demo's tree. */
function treeIndent(depth: number): { paddingLeft: string } {
  return { paddingLeft: `${0.5 + depth}rem` }
}

function listingUrl(base: string, dir: string): string {
  return dir === '' ? base : `${base}?dir=${encodeURIComponent(dir)}`
}

/** One folder's entries, loaded when the folder is first shown expanded (R5.2). */
function TreeLevel({
  base,
  dir,
  depth,
  expanded,
  selected,
  onToggle,
  onOpen,
}: {
  base: string
  dir: string
  depth: number
  expanded: Set<string>
  selected: string | null
  onToggle: (dir: string) => void
  onOpen: (path: string) => void
}) {
  const listing = useSWR<DirListing>(listingUrl(base, dir), (url: string) =>
    requestJson<DirListing>(url, {}, 'Could not load the folder.'),
  )
  const indent = treeIndent(depth)

  if (listing.error) {
    return (
      <p role="alert" style={indent} className="py-1 pr-2 text-xs text-destructive">
        {errorMessage(listing.error, 'Could not load the folder.')}
      </p>
    )
  }
  if (!listing.data) {
    return (
      <p style={indent} className="py-1 pr-2 text-xs text-muted-foreground">
        Loading…
      </p>
    )
  }
  if (listing.data.entries.length === 0) {
    return (
      <p style={indent} className="py-1 pr-2 text-xs text-muted-foreground">
        {dir === '' ? 'The project has no package directories.' : 'Empty folder'}
      </p>
    )
  }

  return (
    <ul className="flex flex-col">
      {listing.data.entries.map((entry) => (
        <TreeEntry
          key={entry.path}
          base={base}
          entry={entry}
          depth={depth}
          expanded={expanded}
          selected={selected}
          onToggle={onToggle}
          onOpen={onOpen}
        />
      ))}
    </ul>
  )
}

function TreeEntry({
  base,
  entry,
  depth,
  expanded,
  selected,
  onToggle,
  onOpen,
}: {
  base: string
  entry: FileEntry
  depth: number
  expanded: Set<string>
  selected: string | null
  onToggle: (dir: string) => void
  onOpen: (path: string) => void
}) {
  const indent = treeIndent(depth)

  if (entry.kind === 'dir') {
    const open = expanded.has(entry.path)
    const Chevron = open ? ChevronDown : ChevronRight
    const FolderIcon = open ? FolderOpen : Folder
    return (
      <li data-slot="file-tree-dir">
        <button type="button" aria-expanded={open} onClick={() => onToggle(entry.path)} style={indent} className={TREE_ROW_CLASS}>
          <Chevron aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <FolderIcon aria-hidden="true" className="size-4 shrink-0 text-primary/80" />
          <span className="min-w-0 truncate" title={entry.path}>
            {entry.name}
          </span>
        </button>
        {open ? (
          <TreeLevel
            base={base}
            dir={entry.path}
            depth={depth + 1}
            expanded={expanded}
            selected={selected}
            onToggle={onToggle}
            onOpen={onOpen}
          />
        ) : null}
      </li>
    )
  }

  const current = selected === entry.path
  return (
    <li data-slot="file-tree-file">
      <button
        type="button"
        aria-current={current ? 'true' : undefined}
        onClick={() => onOpen(entry.path)}
        style={indent}
        className={cn(TREE_ROW_CLASS, current && 'bg-muted font-medium')}
      >
        <span aria-hidden="true" className="w-3.5 shrink-0" />
        <FileText aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={entry.path}>
          {entry.name}
        </span>
        {entry.changeKind ? <KindChip kind={entry.changeKind} /> : null}
      </button>
    </li>
  )
}

// --- Search --------------------------------------------------------------------

/** Up to 200 matching paths (R5.3). */
function SearchResults({
  base,
  query,
  selected,
  onOpen,
}: {
  base: string
  query: string
  selected: string | null
  onOpen: (path: string) => void
}) {
  const results = useSWR<FileSearchResult>(
    query === '' ? null : `${base}/search?q=${encodeURIComponent(query)}`,
    (url: string) => requestJson<FileSearchResult>(url, {}, 'Could not search the files.'),
    { keepPreviousData: true },
  )

  if (results.error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {errorMessage(results.error, 'Could not search the files.')}
      </p>
    )
  }
  if (!results.data) return <p className="text-sm text-muted-foreground">Searching…</p>

  const { paths, truncated, limit } = results.data
  return (
    <div data-slot="file-search-results" className="flex flex-col gap-1">
      <p role="status" className="text-xs text-muted-foreground">
        {paths.length === 0
          ? 'No files match.'
          : truncated
            ? `Showing the first ${limit} matching files.`
            : paths.length === 1
              ? '1 matching file'
              : `${paths.length} matching files`}
      </p>
      {paths.length > 0 ? (
        <ul className="flex max-h-[32rem] flex-col overflow-y-auto rounded-lg border py-1">
          {paths.map((match) => (
            <li key={match}>
              <button
                type="button"
                aria-current={selected === match ? 'true' : undefined}
                onClick={() => onOpen(match)}
                title={match}
                className={cn(
                  'flex w-full min-w-0 items-center gap-1.5 px-2 py-1 text-left font-mono text-xs outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50',
                  selected === match && 'bg-muted font-medium',
                )}
              >
                <FileText aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate">{match}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
