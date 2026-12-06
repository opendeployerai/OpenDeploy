import type { DeploymentDb } from '@/lib/deployment-store'

type Row = Record<string, unknown>
type Result = { data: unknown; error: { code: string; message: string } | null }

// In-memory stand-in for the parts of the Supabase query builder that
// lib/deployment-store.ts uses. It does not model row-level security; it does
// model the deployments_one_running_per_target_idx unique index.
export function createFakeDeploymentDb(userId = 'user-1') {
  const rows: Row[] = []

  function query() {
    let op: 'select' | 'insert' | 'update' = 'select'
    let values: Row = {}
    const filters: ((row: Row) => boolean)[] = []
    let order: { column: string; ascending: boolean } | null = null
    let limit = Infinity
    let mode: 'many' | 'single' | 'maybe' = 'many'

    function run(): Result {
      if (op === 'insert') {
        const row: Row = {
          id: crypto.randomUUID(),
          created_at: new Date().toISOString(),
          started_at: null,
          finished_at: null,
          ...values,
        }
        rows.push(row)
        return finish([row])
      }

      const matched = rows.filter((row) => filters.every((filter) => filter(row)))

      if (op === 'update') {
        for (const row of matched) {
          const next = { ...row, ...values }
          const conflict =
            next.status === 'running' &&
            rows.some(
              (other) =>
                other !== row &&
                other.status === 'running' &&
                other.user_id === next.user_id &&
                other.target === next.target,
            )
          if (conflict) {
            return { data: null, error: { code: '23505', message: 'duplicate key value' } }
          }
        }
        matched.forEach((row) => Object.assign(row, values))
        return finish(matched)
      }

      const sorted = order
        ? [...matched].sort((a, b) => {
            const left = String(a[order!.column])
            const right = String(b[order!.column])
            return order!.ascending ? left.localeCompare(right) : right.localeCompare(left)
          })
        : matched
      return finish(sorted.slice(0, limit))
    }

    function finish(result: Row[]): Result {
      const copies = result.map((row) => ({ ...row }))
      if (mode === 'many') return { data: copies, error: null }
      if (mode === 'maybe') return { data: copies[0] ?? null, error: null }
      return copies[0]
        ? { data: copies[0], error: null }
        : { data: null, error: { code: 'PGRST116', message: 'no rows' } }
    }

    const builder = {
      select: () => builder,
      insert: (input: Row) => {
        op = 'insert'
        values = input
        return builder
      },
      update: (input: Row) => {
        op = 'update'
        values = input
        return builder
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value)
        return builder
      },
      lte: (column: string, value: string) => {
        filters.push((row) => typeof row[column] === 'string' && (row[column] as string) <= value)
        return builder
      },
      order: (column: string, options: { ascending: boolean }) => {
        order = { column, ascending: options.ascending }
        return builder
      },
      limit: (count: number) => {
        limit = count
        return builder
      },
      single: () => {
        mode = 'single'
        return builder
      },
      maybeSingle: () => {
        mode = 'maybe'
        return builder
      },
      then: <T>(resolve: (value: Result) => T, reject?: (reason: unknown) => T) =>
        Promise.resolve().then(run).then(resolve, reject),
    }
    return builder
  }

  return {
    db: { from: () => query() } as unknown as DeploymentDb,
    rows,
    userId,
  }
}
