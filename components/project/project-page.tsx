'use client'

import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useState, type ReactNode } from 'react'
import useSWR from 'swr'
import { GitPanel } from '@/components/git-panel'
import { PIPELINE_INTRO, PipelinePanel } from '@/components/pipeline-board-screen'
import { ProjectHeader } from '@/components/project/project-header'
import type { ProjectDetailResponse } from '@/components/project/project-detail-types'
import { ProjectSummary } from '@/components/project/project-summary'
import { ProjectTabs } from '@/components/project/project-tabs'
import { FilesTab } from '@/components/project/files-tab'
import { LocalChangesTab } from '@/components/project/local-changes-tab'
import { RetrievePickerDialog } from '@/components/project-detail-screen'
import { SettingsTab } from '@/components/project/settings-tab'
import { STORIES_INTRO, StoriesPanel } from '@/components/stories-screen'
import { requestJson } from '@/lib/environments/settings-view'
import { requestGitJson, type GitPanelData } from '@/lib/projects/git-view'
import type { LocalChangesResult } from '@/lib/projects/local-changes'
import { RETRIEVE_POLL_INTERVAL_MS, RETRIEVE_POLL_TIMEOUT_MS, retrieveFinished } from '@/lib/projects/project-detail-view'
import {
  effectiveProjectTab,
  projectPageState,
  type ProjectPageState,
  type ProjectTab,
} from '@/lib/projects/project-page-state'
import { availabilityBadge } from '@/lib/projects/projects-view'

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function fetchJson<T>(fallback: string): (url: string) => Promise<T> {
  return (url) => requestJson<T>(url, {}, fallback)
}

/** The Project_Page: header, summary, and tabs, with the tab and file kept in the address (R3). */
export function ProjectPage({ projectId }: { projectId: string }) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const state = projectPageState.parse(searchParams)

  const base = `/api/projects/${encodeURIComponent(projectId)}`
  const [retrieving, setRetrieving] = useState<{ before: string | null; startedAt: number } | null>(null)
  const [picking, setPicking] = useState(false)
  const [lastSeen, setLastSeen] = useState<string | null>(null)
  const isRetrieving = retrieving !== null && !retrieveFinished(retrieving.before, lastSeen)

  const detail = useSWR<ProjectDetailResponse>(base, fetchJson('Could not load the project.'), {
    refreshInterval: isRetrieving ? RETRIEVE_POLL_INTERVAL_MS : 0,
  })
  const project = detail.data?.project ?? null
  const available = project ? availabilityBadge(project.availability).available : false
  const versionControl = project?.versionControl ?? false

  const changes = useSWR<LocalChangesResult>(
    project && available ? `${base}/changes` : null,
    fetchJson('Could not compute the local changes.'),
    { refreshInterval: isRetrieving ? RETRIEVE_POLL_INTERVAL_MS : 0 },
  )
  // Same key and fetcher as the Git panel, so the branch chip follows its actions.
  const git = useSWR<GitPanelData>(project && available && versionControl ? `${base}/git` : null, (url: string) =>
    requestGitJson<GitPanelData>(url, {}, 'Could not load Git status.'),
  )

  const lastFinishedAt = detail.data?.lastRetrieve?.finishedAt ?? null
  if (lastFinishedAt !== lastSeen) setLastSeen(lastFinishedAt)
  // A failed retrieve never records a snapshot, so stop waiting after a while.
  useEffect(() => {
    if (!retrieving) return
    const timer = setTimeout(() => setRetrieving(null), RETRIEVE_POLL_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [retrieving])

  function navigate(next: ProjectPageState) {
    router.push(`${pathname}${projectPageState.serialize(next)}`, { scroll: false })
  }

  const activeTab = effectiveProjectTab(state.tab, versionControl)

  return (
    <div className="flex min-h-screen flex-col">
      <ProjectHeader
        project={project}
        currentBranch={git.data?.currentBranch ?? null}
        isRetrieving={isRetrieving}
        onRetrieve={() => setPicking(true)}
      />

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-6 py-8 md:px-10">
        {detail.error ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            {errorMessage(detail.error, 'Could not load the project.')}
          </p>
        ) : null}
        {detail.isLoading && !detail.data ? <p className="text-sm text-muted-foreground">Loading project…</p> : null}

        {detail.data && project ? (
          <div className="flex flex-col gap-6 lg:grid lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start">
            <div className="lg:col-start-2 lg:row-start-1">
              <ProjectSummary
                packageDirectories={detail.data.packageDirectories}
                lastRetrieve={detail.data.lastRetrieve}
                isRetrieving={isRetrieving}
              />
            </div>
            <div className="min-w-0 lg:col-start-1 lg:row-start-1">
              <ProjectTabs
                versionControl={versionControl}
                active={activeTab}
                onSelect={(tab: ProjectTab) => navigate({ tab, path: state.path })}
              >
                <TabContent
                  tab={activeTab}
                  projectId={projectId}
                  available={available}
                  changes={
                    <LocalChangesTab
                      projectId={projectId}
                      versionControl={versionControl}
                      result={changes.data ?? null}
                      isLoading={changes.isLoading}
                      error={changes.error ? errorMessage(changes.error, 'Could not compute the local changes.') : null}
                      isRefreshing={changes.isValidating}
                      onRefresh={() => changes.mutate()}
                      onRetrieve={() => setPicking(true)}
                    />
                  }
                  files={
                    <FilesTab
                      projectId={projectId}
                      path={state.path}
                      onOpen={(path) => navigate({ tab: 'files', path })}
                      onRetrieve={() => setPicking(true)}
                    />
                  }
                  settings={
                    <SettingsTab
                      project={project}
                      available={available}
                      git={git.data ?? null}
                      onChanged={() => {
                        void detail.mutate()
                        void git.mutate()
                      }}
                      onRemoved={() => router.push('/projects')}
                    />
                  }
                />
              </ProjectTabs>
            </div>
          </div>
        ) : null}
      </main>

      <RetrievePickerDialog
        projectId={projectId}
        open={picking}
        onOpenChange={setPicking}
        onStarted={() => {
          setRetrieving({ before: lastFinishedAt, startedAt: Date.now() })
          void detail.mutate()
        }}
      />
    </div>
  )
}

const LINK_CLASS = 'text-sm underline underline-offset-4'

/** The content of the active tab (R3.2, R3.6, R3.7). */
function TabContent({
  tab,
  projectId,
  available,
  changes,
  files,
  settings,
}: {
  tab: ProjectTab
  projectId: string
  available: boolean
  changes: ReactNode
  files: ReactNode
  settings: ReactNode
}) {
  const router = useRouter()
  const root = `/projects/${encodeURIComponent(projectId)}`
  const unavailable = <p className="text-sm text-muted-foreground">This project is unavailable.</p>

  switch (tab) {
    case 'changes':
      return available ? <div data-slot="changes-tab">{changes}</div> : unavailable
    case 'files':
      return available ? <div data-slot="files-tab">{files}</div> : unavailable
    case 'git':
      return available ? (
        <div data-slot="git-tab">
          <GitPanel projectId={projectId} />
        </div>
      ) : (
        unavailable
      )
    case 'stories':
      return (
        <div data-slot="stories-tab" className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">{STORIES_INTRO}</p>
          <StoriesPanel projectId={projectId} />
        </div>
      )
    case 'pipeline':
      return (
        <div data-slot="pipeline-tab" className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">{PIPELINE_INTRO}</p>
          <PipelinePanel
            projectId={projectId}
            setupHref={`${root}/pipeline/setup`}
            onSelectProject={(id) => {
              if (id !== projectId) router.push(`/projects/${encodeURIComponent(id)}${projectPageState.serialize({ tab: 'pipeline', path: null })}`)
            }}
            headerActions={
              <Link href={`${root}/pipeline/setup`} className={LINK_CLASS}>
                Pipeline setup
              </Link>
            }
          />
        </div>
      )
    case 'settings':
      return <div data-slot="settings-tab">{settings}</div>
  }
}
