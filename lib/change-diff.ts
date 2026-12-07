import type { LegacyEnvironmentId, SourceChange } from './deployment-types'
import { diffLines, type DiffLine } from './line-diff'
import { getOrgBody, isComparableType } from './source-org'

export type ChangeDiffStatus = 'new' | 'modified' | 'unchanged' | 'not-comparable'

export type ChangeDiff = {
  id: string
  name: string
  type: string
  status: ChangeDiffStatus
  lines: DiffLine[]
}

function toLines(body: string): string[] {
  return body.split('\n')
}

// Lines describe the edit that moves the target org onto the source org's version.
export function buildChangeDiffs(
  changes: SourceChange[],
  source: LegacyEnvironmentId,
  target: LegacyEnvironmentId,
): ChangeDiff[] {
  return changes.map((change) => {
    const base = { id: change.id, name: change.name, type: change.type }
    const sourceBody = getOrgBody(change.id, source)

    if (!isComparableType(change.type) || sourceBody === null) {
      return { ...base, status: 'not-comparable', lines: [] }
    }

    const targetBody = getOrgBody(change.id, target)
    if (targetBody === null) {
      return { ...base, status: 'new', lines: diffLines([], toLines(sourceBody)) }
    }

    if (targetBody === sourceBody) {
      return { ...base, status: 'unchanged', lines: [] }
    }

    return {
      ...base,
      status: 'modified',
      lines: diffLines(toLines(targetBody), toLines(sourceBody)),
    }
  })
}
