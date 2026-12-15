import type { Metadata } from 'next'
import { PipelineSetupScreen } from '@/components/pipeline-setup-screen'

export const metadata: Metadata = {
  title: 'Pipeline setup · OpenDeployer',
}

type PipelineSetupPageProps = {
  params: Promise<{ id: string }>
}

export default async function PipelineSetupPage({ params }: PipelineSetupPageProps) {
  const { id } = await params

  return <PipelineSetupScreen projectId={id} />
}
