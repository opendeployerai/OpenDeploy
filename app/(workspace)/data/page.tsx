import type { Metadata } from 'next'
import { Suspense } from 'react'
import { DataMigrationScreen } from '@/components/data-migration/data-migration-screen'

export const metadata: Metadata = {
  title: 'Data · OpenDeployer',
}

export default function DataPage() {
  // DataMigrationScreen reads the tab and selected plan from the address with useSearchParams.
  return (
    <Suspense>
      <DataMigrationScreen />
    </Suspense>
  )
}
