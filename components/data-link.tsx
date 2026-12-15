import Link from 'next/link'
import { Database } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { DATA_PATH } from '@/lib/data-migration/screen-view'

/** Header link to the Data_Migration_Screen. */
export function DataLink() {
  return (
    <Link href={DATA_PATH} className={buttonVariants({ variant: 'outline' })}>
      <Database aria-hidden />
      Data
    </Link>
  )
}
