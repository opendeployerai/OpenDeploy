import Link from 'next/link'
import { Cloud } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'

export const ORGS_PATH = '/orgs'

/** Header link to the Orgs_Screen. */
export function OrgsLink() {
  return (
    <Link href={ORGS_PATH} className={buttonVariants({ variant: 'outline' })}>
      <Cloud aria-hidden />
      Orgs
    </Link>
  )
}
