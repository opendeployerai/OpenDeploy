import { describe, expect, it } from 'vitest'

import { ApiRequestError, cliErrorTitle, moveItem, parseWindowInput, toApiError } from './settings-view'

describe('parseWindowInput', () => {
  it('accepts whole numbers from 1 to 365', () => {
    expect(parseWindowInput('1')).toEqual({ ok: true, days: 1 })
    expect(parseWindowInput(' 30 ')).toEqual({ ok: true, days: 30 })
    expect(parseWindowInput('365')).toEqual({ ok: true, days: 365 })
  })

  it.each(['', '0', '366', '-5', '2.5', 'abc', '1e2', '99999999999999999999'])('rejects %j', (text) => {
    const result = parseWindowInput(text)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('1 to 365')
  })
})

describe('moveItem', () => {
  it('swaps an item with its neighbour', () => {
    expect(moveItem(['a', 'b', 'c'], 1, -1)).toEqual(['b', 'a', 'c'])
    expect(moveItem(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'c', 'b'])
  })

  it('leaves the list unchanged for moves past either end', () => {
    expect(moveItem(['a', 'b'], 0, -1)).toEqual(['a', 'b'])
    expect(moveItem(['a', 'b'], 1, 1)).toEqual(['a', 'b'])
    expect(moveItem(['a'], 5, 1)).toEqual(['a'])
  })

  it('does not modify the input', () => {
    const items = ['a', 'b']
    moveItem(items, 0, 1)
    expect(items).toEqual(['a', 'b'])
  })
})

describe('toApiError', () => {
  it('reads the message, code, and install link from an error body', () => {
    const error = toApiError(
      503,
      { error: 'The Salesforce CLI is not installed.', code: 'cli_not_installed', installUrl: 'https://developer.salesforce.com/tools/salesforcecli' },
      'fallback',
    )
    expect(error).toBeInstanceOf(ApiRequestError)
    expect(error.message).toBe('The Salesforce CLI is not installed.')
    expect(error.status).toBe(503)
    expect(error.code).toBe('cli_not_installed')
    expect(error.installUrl).toBe('https://developer.salesforce.com/tools/salesforcecli')
  })

  it('uses the fallback for bodies without a message and ignores non-https links', () => {
    const error = toApiError(500, { code: 'x', installUrl: 'javascript:alert(1)' }, 'fallback')
    expect(error.message).toBe('fallback')
    expect(error.installUrl).toBeNull()
    expect(toApiError(502, null, 'fallback').code).toBeNull()
  })
})

describe('cliErrorTitle', () => {
  it('names each CLI failure and ignores other codes', () => {
    expect(cliErrorTitle('cli_not_installed')).toMatch(/not found/)
    expect(cliErrorTitle('cli_timeout')).toMatch(/timed out/)
    expect(cliErrorTitle('cli_command_failed')).toMatch(/failed/)
    expect(cliErrorTitle('invalid_label')).toBeNull()
    expect(cliErrorTitle(null)).toBeNull()
  })
})
