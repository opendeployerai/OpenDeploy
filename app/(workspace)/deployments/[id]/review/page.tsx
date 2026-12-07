import { DeploymentReviewScreen } from '@/components/deployment-review-screen'

type DeploymentReviewPageProps = {
  params: Promise<{ id: string }>
}

export default async function DeploymentReviewPage({
  params,
}: DeploymentReviewPageProps) {
  const { id } = await params

  return <DeploymentReviewScreen deploymentId={id} />
}
