import { describe, expect, it } from 'vitest'
import { buildChildEnv } from './child-env'

describe('buildChildEnv', () => {
  it('sets HOSTNAME to 127.0.0.1 and PORT to the given port', () => {
    const env = buildChildEnv({}, 3100)
    expect(env.HOSTNAME).toBe('127.0.0.1')
    expect(env.PORT).toBe('3100')
  })

  it('passes OPENDEPLOY_* and PATH through unchanged', () => {
    const env = buildChildEnv(
      {
        OPENDEPLOY_DATA_DIR: 'C:\\data dir',
        OPENDEPLOY_SAMPLE_MODE: '1',
        PATH: '/usr/bin:/bin',
      },
      3000,
    )
    expect(env.OPENDEPLOY_DATA_DIR).toBe('C:\\data dir')
    expect(env.OPENDEPLOY_SAMPLE_MODE).toBe('1')
    expect(env.PATH).toBe('/usr/bin:/bin')
  })

  it('keeps the Windows `Path` key casing', () => {
    const env = buildChildEnv({ Path: 'C:\\Windows;C:\\node' }, 3000)
    expect(env.Path).toBe('C:\\Windows;C:\\node')
    expect('PATH' in env).toBe(false)
  })

  it('replaces existing HOSTNAME/PORT in any casing', () => {
    const env = buildChildEnv({ HOSTNAME: 'my-pc', Port: '8080', port: '9090' }, 3200)
    expect(env).toEqual({ HOSTNAME: '127.0.0.1', PORT: '3200' })
  })

  it('drops undefined values and does not mutate the parent env', () => {
    const parent = { OPENDEPLOY_X: 'a', UNSET: undefined }
    const env = buildChildEnv(parent, 3000)
    expect('UNSET' in env).toBe(false)
    expect(parent).toEqual({ OPENDEPLOY_X: 'a', UNSET: undefined })
  })
})
