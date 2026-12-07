import { connection } from 'next/server'

import { DeploymentReviewScreen } from '@/components/deployment-review-screen'
import { getPublicConfig } from '@/lib/config'

type DeploymentReviewPageProps = {
  params: Promise<{ id: string }>
}

export default async function DeploymentReviewPage({
  params,
}: DeploymentReviewPageProps) {
  // The org data source is read at request time, not at build time.
  await connection()
  const { id } = await params
  const { orgSource } = getPublicConfig()

  return <DeploymentReviewScreen deploymentId={id} orgSource={orgSource} />
}
