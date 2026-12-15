import type { Metadata } from 'next'
import { Suspense } from 'react'
import { ProjectPage } from '@/components/project/project-page'

export const metadata: Metadata = {
  title: 'Project · OpenDeployer',
}

type ProjectRouteProps = {
  params: Promise<{ id: string }>
}

export default async function ProjectRoute({ params }: ProjectRouteProps) {
  const { id } = await params
  // ProjectPage reads the tab and file from the address with useSearchParams.
  return (
    <Suspense>
      <ProjectPage projectId={id} />
    </Suspense>
  )
}
