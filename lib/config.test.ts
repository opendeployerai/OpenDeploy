import { homedir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigError, getPublicConfig, parseConfig, resetConfigForTests } from './config'

describe('parseConfig', () => {
  it('applies the defaults when nothing is set', () => {
    expect(parseConfig({})).toEqual({
      dataDir: path.join(homedir(), '.opendeploy'),
      database: 'sqlite',
      orgSource: 'cli',
      sfPath: null,
      gitPath: null,
      ai: null,
    })
  })

  it('reads the data directory, org source, and CLI path', () => {
    const config = parseConfig({
      OPENDEPLOY_DATA_DIR: '~/od-data',
      OPENDEPLOY_ORG_SOURCE: 'sample',
      OPENDEPLOY_SF_PATH: '/usr/local/bin/sf',
      OPENDEPLOY_GIT_PATH: ' /usr/bin/git ',
    })
    expect(config.dataDir).toBe(path.join(homedir(), 'od-data'))
    expect(config.orgSource).toBe('sample')
    expect(config.sfPath).toBe('/usr/local/bin/sf')
    expect(config.gitPath).toBe('/usr/bin/git')
  })

  it('treats a blank Git path as unset', () => {
    expect(parseConfig({ OPENDEPLOY_GIT_PATH: '   ' }).gitPath).toBeNull()
  })

  it('rejects an unsupported database and names the variable', () => {
    expect(() => parseConfig({ OPENDEPLOY_DATABASE: 'postgres' })).toThrow(ConfigError)
    expect(() => parseConfig({ OPENDEPLOY_DATABASE: 'postgres' })).toThrow(/OPENDEPLOY_DATABASE.*only "sqlite"/)
  })

  it('rejects an unknown org source', () => {
    expect(() => parseConfig({ OPENDEPLOY_ORG_SOURCE: 'prod' })).toThrow(/OPENDEPLOY_ORG_SOURCE/)
  })

  it('parses AI settings for a provider with a key', () => {
    expect(
      parseConfig({
        OPENDEPLOY_AI_PROVIDER: 'anthropic',
        OPENDEPLOY_AI_MODEL: 'claude-sonnet',
        OPENDEPLOY_AI_API_KEY: 'sk-secret',
      }).ai,
    ).toEqual({ provider: 'anthropic', model: 'claude-sonnet', apiKey: 'sk-secret', baseUrl: null })
  })

  it('parses an OpenAI-compatible server without a key', () => {
    expect(
      parseConfig({
        OPENDEPLOY_AI_PROVIDER: 'openai-compatible',
        OPENDEPLOY_AI_MODEL: 'llama3.1',
        OPENDEPLOY_AI_BASE_URL: 'http://localhost:11434/v1',
      }).ai,
    ).toEqual({ provider: 'openai-compatible', model: 'llama3.1', apiKey: null, baseUrl: 'http://localhost:11434/v1' })
  })

  it('requires a base URL for openai-compatible', () => {
    expect(() =>
      parseConfig({ OPENDEPLOY_AI_PROVIDER: 'openai-compatible', OPENDEPLOY_AI_MODEL: 'llama3.1' }),
    ).toThrow(/OPENDEPLOY_AI_BASE_URL/)
  })

  it('names the variable for an unknown provider, a missing model, and a bad URL', () => {
    expect(() => parseConfig({ OPENDEPLOY_AI_PROVIDER: 'gemini', OPENDEPLOY_AI_MODEL: 'x' })).toThrow(
      /OPENDEPLOY_AI_PROVIDER/,
    )
    expect(() => parseConfig({ OPENDEPLOY_AI_PROVIDER: 'openai' })).toThrow(/OPENDEPLOY_AI_MODEL/)
    expect(() =>
      parseConfig({ OPENDEPLOY_AI_PROVIDER: 'openai', OPENDEPLOY_AI_MODEL: 'x', OPENDEPLOY_AI_BASE_URL: 'not a url' }),
    ).toThrow(/OPENDEPLOY_AI_BASE_URL/)
  })
})

describe('getPublicConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    resetConfigForTests()
  })

  it('reports the assistant state and never contains the API key', () => {
    vi.stubEnv('OPENDEPLOY_ORG_SOURCE', 'cli')
    vi.stubEnv('OPENDEPLOY_AI_PROVIDER', 'openai')
    vi.stubEnv('OPENDEPLOY_AI_MODEL', 'gpt-test')
    vi.stubEnv('OPENDEPLOY_AI_API_KEY', 'sk-very-secret-key')
    resetConfigForTests()

    const publicConfig = getPublicConfig()
    expect(publicConfig).toEqual({ orgSource: 'cli', assistantEnabled: true, aiProvider: 'openai' })
    expect(JSON.stringify(publicConfig)).not.toContain('sk-very-secret-key')
  })

  it('reports the assistant as disabled when no provider is set', () => {
    vi.stubEnv('OPENDEPLOY_AI_PROVIDER', '')
    resetConfigForTests()
    expect(getPublicConfig()).toMatchObject({ assistantEnabled: false, aiProvider: null })
  })
})
