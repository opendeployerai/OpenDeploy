import type { Metadata } from 'next'
import { ApprovalsInbox } from '@/components/approvals-inbox'

export const metadata: Metadata = {
  title: 'Approvals · OpenDeployer',
}

export default function ApprovalsPage() {
  return <ApprovalsInbox />
}
