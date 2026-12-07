import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModel } from 'ai'
import type { AiSettings } from '@/lib/config'

/**
 * Builds the language model for the configured provider (Req 12.2).
 * Creating a model makes no network call. The API key is passed straight to the
 * provider SDK and is never logged or returned.
 */
export function createModel(settings: AiSettings): LanguageModel {
  const apiKey = settings.apiKey ?? undefined
  const baseURL = settings.baseUrl ?? undefined

  switch (settings.provider) {
    case 'openai':
      return createOpenAI({ apiKey, baseURL })(settings.model)
    case 'anthropic':
      return createAnthropic({ apiKey, baseURL })(settings.model)
    case 'openai-compatible':
      if (!baseURL) {
        throw new Error('The openai-compatible provider needs OPENDEPLOY_AI_BASE_URL.')
      }
      // Local servers such as Ollama accept requests without an API key.
      return createOpenAICompatible({ name: 'local', baseURL, apiKey })(settings.model)
  }
}
