import type { Metadata } from 'next'
import { ApprovalDetail } from '@/components/approval-detail'

export const metadata: Metadata = {
  title: 'Approval request · OpenDeployer',
}

type ApprovalPageProps = {
  params: Promise<{ id: string }>
}

export default async function ApprovalPage({ params }: ApprovalPageProps) {
  const { id } = await params
  return <ApprovalDetail id={id} />
}
