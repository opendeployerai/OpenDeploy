import type { LanguageModelV4 } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'
import type { AiSettings } from '@/lib/config'
import { createModel } from './model'

/** Reads the request URL the provider SDK would call, without sending a request. */
function requestUrl(model: LanguageModelV4, path: string): string {
  const config = (model as unknown as { config: { url: (o: { path: string; modelId: string }) => string } }).config
  return config.url({ path, modelId: model.modelId })
}

function settings(overrides: Partial<AiSettings>): AiSettings {
  return { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-test', baseUrl: null, ...overrides }
}

describe('createModel', () => {
  it('creates an OpenAI model', () => {
    const model = createModel(settings({ provider: 'openai', model: 'gpt-4o' })) as LanguageModelV4
    expect(model.provider).toMatch(/^openai\./)
    expect(model.modelId).toBe('gpt-4o')
    expect(requestUrl(model, '/responses')).toBe('https://api.openai.com/v1/responses')
  })

  it('creates an Anthropic model', () => {
    const model = createModel(
      settings({ provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: 'sk-ant-test' }),
    ) as LanguageModelV4
    expect(model.provider).toMatch(/^anthropic\./)
    expect(model.modelId).toBe('claude-sonnet-4-5')
  })

  it('creates an OpenAI-compatible model against the configured base URL without an API key', () => {
    const model = createModel(
      settings({ provider: 'openai-compatible', model: 'llama3.1', apiKey: null, baseUrl: 'http://localhost:11434/v1' }),
    ) as LanguageModelV4
    expect(model.provider).toBe('local.chat')
    expect(model.modelId).toBe('llama3.1')
    expect(requestUrl(model, '/chat/completions')).toBe('http://localhost:11434/v1/chat/completions')
  })

  it('uses a custom base URL for OpenAI when one is set', () => {
    const model = createModel(settings({ baseUrl: 'https://proxy.example.com/v1' })) as LanguageModelV4
    expect(requestUrl(model, '/responses')).toBe('https://proxy.example.com/v1/responses')
  })

  it('rejects openai-compatible settings without a base URL', () => {
    expect(() => createModel(settings({ provider: 'openai-compatible', baseUrl: null }))).toThrow(/OPENDEPLOY_AI_BASE_URL/)
  })

  it('does not expose the API key on the model object', () => {
    const model = createModel(settings({ apiKey: 'sk-secret-123' }))
    expect(JSON.stringify(model)).not.toContain('sk-secret-123')
  })
})
