import type { Metadata } from 'next'
import { ProjectsScreen } from '@/components/projects-screen'

export const metadata: Metadata = {
  title: 'Projects · OpenDeployer',
}

export default function ProjectsPage() {
  return <ProjectsScreen />
}
