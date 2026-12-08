import type { Metadata } from 'next'
import { ProjectsScreen } from '@/components/projects-screen'

export const metadata: Metadata = {
  title: 'Projects · OpenDeploy',
}

export default function ProjectsPage() {
  return <ProjectsScreen />
}
