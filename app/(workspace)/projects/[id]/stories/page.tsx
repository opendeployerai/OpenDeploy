import type { Metadata } from 'next'
import { StoriesScreen } from '@/components/stories-screen'

export const metadata: Metadata = {
  title: 'User stories · OpenDeployer',
}

type StoriesPageProps = {
  params: Promise<{ id: string }>
}

export default async function StoriesPage({ params }: StoriesPageProps) {
  const { id } = await params
  return <StoriesScreen projectId={id} />
}
