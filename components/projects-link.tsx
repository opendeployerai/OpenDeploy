import Link from 'next/link'
import { FolderGit2 } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'

export const PROJECTS_PATH = '/projects'

/** Header link to the projects list. */
export function ProjectsLink() {
  return (
    <Link href={PROJECTS_PATH} className={buttonVariants({ variant: 'outline' })}>
      <FolderGit2 aria-hidden />
      Projects
    </Link>
  )
}
