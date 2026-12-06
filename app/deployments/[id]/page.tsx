import { ChangeSelectionScreen } from '@/components/change-selection-screen'

type DeploymentPageProps = {
  params: Promise<{ id: string }>
}

export default async function DeploymentPage({ params }: DeploymentPageProps) {
  const { id } = await params

  return <ChangeSelectionScreen deploymentId={id} />
}
