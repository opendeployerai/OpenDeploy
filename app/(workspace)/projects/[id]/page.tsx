import type { Metadata } from 'next'
import Link from 'next/link'
import { GitPanel } from '@/components/git-panel'
import { ProjectDetailScreen } from '@/components/project-detail-screen'

export const metadata: Metadata = {
  title: 'Project · OpenDeploy',
}

type ProjectPageProps = {
  params: Promise<{ id: string }>
}

const LINK_CLASS = 'rounded-md border px-3 py-1.5 underline-offset-4 hover:underline'

export default async function ProjectPage({ params }: ProjectPageProps) {
  const { id } = await params
  const root = `/projects/${encodeURIComponent(id)}`

  return (
    <ProjectDetailScreen
      projectId={id}
      gitPanel={<GitPanel projectId={id} />}
      projectLinks={
        <>
          <Link href={`${root}/stories`} className={LINK_CLASS}>
            User stories
          </Link>
          <Link href={`${root}/pipeline`} className={LINK_CLASS}>
            Pipeline
          </Link>
          <Link href={`${root}/pipeline/setup`} className={LINK_CLASS}>
            Pipeline setup
          </Link>
        </>
      }
    />
  )
}
