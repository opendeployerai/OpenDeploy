import type { Metadata } from 'next'
import { PipelineBoardScreen } from '@/components/pipeline-board-screen'

export const metadata: Metadata = {
  title: 'Pipeline · OpenDeployer',
}

type PipelinePageProps = {
  params: Promise<{ id: string }>
}

export default async function PipelinePage({ params }: PipelinePageProps) {
  const { id } = await params
  return <PipelineBoardScreen projectId={id} />
}
