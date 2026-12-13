import { describe, expect, it } from 'vitest'
import { COMMAND_LINE_BUDGET, commandLineLength, fitsCommandLine } from './command-line'

describe('commandLineLength', () => {
  it('counts each part plus three characters for quotes and a separator', () => {
    expect(commandLineLength([])).toBe(0)
    expect(commandLineLength(['sf'])).toBe(5)
    expect(commandLineLength(['node', 'run.js', '--json'])).toBe(4 + 6 + 6 + 9)
  })
})

describe('fitsCommandLine', () => {
  const partsOfLength = (total: number) => ['x'.repeat(total - 3)]

  it('uses the Windows budget on win32', () => {
    expect(fitsCommandLine(partsOfLength(COMMAND_LINE_BUDGET.win32), 'win32')).toBe(true)
    expect(fitsCommandLine(partsOfLength(COMMAND_LINE_BUDGET.win32 + 1), 'win32')).toBe(false)
  })

  it('uses the larger budget on other platforms', () => {
    expect(fitsCommandLine(partsOfLength(COMMAND_LINE_BUDGET.win32 + 1), 'linux')).toBe(true)
    expect(fitsCommandLine(partsOfLength(COMMAND_LINE_BUDGET.other), 'darwin')).toBe(true)
    expect(fitsCommandLine(partsOfLength(COMMAND_LINE_BUDGET.other + 1), 'darwin')).toBe(false)
  })
})
