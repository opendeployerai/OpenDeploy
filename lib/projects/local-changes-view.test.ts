import { describe, expect, it } from 'vitest'
import { withComponentNames } from './file-options'
import {
  deployableIds,
  diffSideLabels,
  fileDiffDisplay,
  filePathsOf,
  filterLocalChanges,
  groupLocalChanges,
  pruneSelectedIds,
  storyIds,
  toLocalChangeRow,
  type LocalChangeInput,
} from './local-changes-view'

function change(id: string, cls: 'added' | 'modified' | 'deleted' = 'modified', extra: Partial<LocalChangeInput> = {}) {
  const [type, fullName] = id.split(':')
  return toLocalChangeRow({ id, type, fullName, class: cls, files: [{ path: `force-app/${fullName}`, class: cls }], ...extra })
}

describe('toLocalChangeRow', () => {
  it('falls back to the full name and no namespace', () => {
    const row = change('ApexClass:Foo')
    expect(row.displayName).toBe('Foo')
    expect(row.namespace).toBeNull()
  })
})

describe('groupLocalChanges', () => {
  it('groups by type, sorted by type and Display_Name, with unrecognized files last (R4.1)', () => {
    const rows = [
      change('unknown:force-app/x.txt'),
      change('Flow:Zeta'),
      change('ApexClass:myns__Beta', 'added', { namespace: 'myns', displayName: 'Beta' }),
      change('ApexClass:Alpha'),
    ]
    const groups = groupLocalChanges(rows)
    expect(groups.map((g) => g.type)).toEqual(['ApexClass', 'Flow', 'unknown'])
    expect(groups[0].changes.map((c) => c.displayName)).toEqual(['Alpha', 'Beta'])
  })
})

describe('filterLocalChanges', () => {
  const rows = [
    change('ApexClass:myns__Beta', 'added', { namespace: 'myns', displayName: 'Beta' }),
    change('ApexClass:Alpha', 'modified'),
    change('Flow:Gamma', 'deleted'),
  ]

  it('applies every non-empty filter with AND and keeps order (R4.4)', () => {
    expect(filterLocalChanges(rows, {}).map((r) => r.id)).toEqual(rows.map((r) => r.id))
    expect(filterLocalChanges(rows, { types: ['ApexClass'], kinds: ['modified'] }).map((r) => r.id)).toEqual(['ApexClass:Alpha'])
    expect(filterLocalChanges(rows, { namespaces: [null] }).map((r) => r.id)).toEqual(['ApexClass:Alpha', 'Flow:Gamma'])
  })

  it('matches text on the full name or Display_Name ignoring case (R6.6)', () => {
    expect(filterLocalChanges(rows, { text: 'MYNS__' }).map((r) => r.id)).toEqual(['ApexClass:myns__Beta'])
    expect(filterLocalChanges(rows, { text: 'beta' }).map((r) => r.id)).toEqual(['ApexClass:myns__Beta'])
  })
})

describe('selection helpers', () => {
  const rows = [change('ApexClass:A', 'deleted'), change('Flow:B', 'added'), change('unknown:force-app/x.txt')]

  it('collects file paths, deployable ids, and story ids (R4.5, R4.6)', () => {
    expect(filePathsOf(rows)).toEqual(['force-app/A', 'force-app/B', 'force-app/force-app/x.txt'])
    expect(deployableIds(rows)).toEqual(['ApexClass:A', 'Flow:B'])
    expect(storyIds(rows)).toEqual(['Flow:B'])
  })

  it('drops selected ids no longer listed after a refresh (R4.7)', () => {
    expect(pruneSelectedIds(['Flow:B', 'Flow:Gone'], rows)).toEqual(['Flow:B'])
  })
})

describe('fileDiffDisplay', () => {
  it('diffs text against text, and an absent side as empty (R4.3)', () => {
    const shown = fileDiffDisplay({ before: { state: 'text', text: 'a\nb\n' }, after: { state: 'text', text: 'a\nc\n' } })
    expect(shown).toEqual({
      kind: 'lines',
      lines: [
        { kind: 'same', text: 'a' },
        { kind: 'removed', text: 'b' },
        { kind: 'added', text: 'c' },
      ],
    })
    const added = fileDiffDisplay({ before: { state: 'absent' }, after: { state: 'text', text: 'x' } })
    expect(added).toEqual({ kind: 'lines', lines: [{ kind: 'added', text: 'x' }] })
  })

  it('shows a note for binary, too-large, and unavailable sides', () => {
    const shown = fileDiffDisplay({
      before: { state: 'unavailable', message: 'No contents recorded.' },
      after: { state: 'binary', size: 2048 },
    })
    expect(shown).toEqual({ kind: 'notice', before: 'No contents recorded.', after: 'Binary file (2.0 KB), not shown.' })
    expect(fileDiffDisplay({ before: { state: 'absent' }, after: { state: 'too_large', size: 3 * 1024 * 1024 } })).toMatchObject({
      kind: 'notice',
      after: 'The file is too large to show (3.0 MB).',
    })
  })

  it('labels the baseline side', () => {
    expect(diffSideLabels({ kind: 'git_head' }).before).toBe('Last commit (HEAD)')
    expect(diffSideLabels({ kind: 'retrieve_snapshot', sourceLabel: 'Dev', finishedAt: '' }).before).toBe('Last retrieve from Dev')
  })
})

describe('withComponentNames', () => {
  it('detects the project namespace and strips it from the Display_Name (R6.3)', () => {
    const named = withComponentNames(
      [
        { id: 'ApexClass:myns__Foo', type: 'ApexClass', fullName: 'myns__Foo' },
        { id: 'unknown:force-app/myns__x', type: 'unknown', fullName: 'force-app/myns__x' },
      ],
      'myns',
    )
    expect(named[0]).toMatchObject({ namespace: 'myns', displayName: 'Foo' })
    expect(named[1]).toMatchObject({ namespace: null, displayName: 'force-app/myns__x' })
  })
})
