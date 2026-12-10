import { homedir } from 'node:os'
import path from 'node:path'

export type OrgSource = 'cli' | 'sample'
export type AiProvider = 'openai' | 'anthropic' | 'openai-compatible'

export type AiSettings = {
  provider: AiProvider
  model: string
  /** Optional for local servers such as Ollama. Server-only: never send to the browser or logs. */
  apiKey: string | null
  /** Required for 'openai-compatible'. */
  baseUrl: string | null
}

export type AppConfig = {
  dataDir: string
  database: 'sqlite'
  orgSource: OrgSource
  sfPath: string | null
  /** OPENDEPLOY_GIT_PATH override; null to search PATH. */
  gitPath: string | null
  /** null when OPENDEPLOY_AI_PROVIDER is unset. */
  ai: AiSettings | null
}

/** Safe to send to the browser: never contains the API key. */
export type PublicConfig = {
  orgSource: OrgSource
  assistantEnabled: boolean
  aiProvider: AiProvider | null
}

type Env = Record<string, string | undefined>

/** A startup error caused by an invalid OPENDEPLOY_* environment variable. */
export class ConfigError extends Error {
  constructor(
    readonly variable: string,
    message: string,
  ) {
    super(`${variable}: ${message}`)
    this.name = 'ConfigError'
  }
}

const ORG_SOURCES: readonly OrgSource[] = ['cli', 'sample']
const AI_PROVIDERS: readonly AiProvider[] = ['openai', 'anthropic', 'openai-compatible']

/** Returns the trimmed value, or null when the variable is unset or blank. */
function read(env: Env, name: string): string | null {
  const value = env[name]?.trim()
  return value ? value : null
}

/** Data_Directory for a raw `OPENDEPLOY_DATA_DIR` value (null when unset): `~/.opendeploy` by default. */
export function resolveDataDir(raw: string | null): string {
  if (raw === null) return path.join(homedir(), '.opendeploy')
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(homedir(), raw.slice(2))
  return path.resolve(raw)
}

/** Data_Directory the Server_Process would use with `env` (shared with the Desktop_Shell's log folder). */
export function dataDirFromEnv(env: Env): string {
  return resolveDataDir(read(env, 'OPENDEPLOY_DATA_DIR'))
}

function parseAi(env: Env): AiSettings | null {
  const provider = read(env, 'OPENDEPLOY_AI_PROVIDER')
  if (provider === null) return null
  if (!(AI_PROVIDERS as readonly string[]).includes(provider)) {
    throw new ConfigError('OPENDEPLOY_AI_PROVIDER', `must be one of ${AI_PROVIDERS.join(', ')}; got "${provider}".`)
  }

  const model = read(env, 'OPENDEPLOY_AI_MODEL')
  if (model === null) {
    throw new ConfigError('OPENDEPLOY_AI_MODEL', 'is required when OPENDEPLOY_AI_PROVIDER is set.')
  }

  const baseUrl = read(env, 'OPENDEPLOY_AI_BASE_URL')
  if (baseUrl === null && provider === 'openai-compatible') {
    throw new ConfigError('OPENDEPLOY_AI_BASE_URL', 'is required when OPENDEPLOY_AI_PROVIDER is openai-compatible.')
  }
  if (baseUrl !== null) {
    let url: URL
    try {
      url = new URL(baseUrl)
    } catch {
      throw new ConfigError('OPENDEPLOY_AI_BASE_URL', `must be an http or https URL; got "${baseUrl}".`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new ConfigError('OPENDEPLOY_AI_BASE_URL', `must be an http or https URL; got "${baseUrl}".`)
    }
  }

  return {
    provider: provider as AiProvider,
    model,
    apiKey: read(env, 'OPENDEPLOY_AI_API_KEY'),
    baseUrl,
  }
}

/** Parses and validates every OPENDEPLOY_* variable. Throws ConfigError naming the first invalid variable. */
export function parseConfig(env: Env): AppConfig {
  const database = read(env, 'OPENDEPLOY_DATABASE') ?? 'sqlite'
  if (database !== 'sqlite') {
    throw new ConfigError('OPENDEPLOY_DATABASE', `only "sqlite" is supported in this version; got "${database}".`)
  }

  const orgSource = read(env, 'OPENDEPLOY_ORG_SOURCE') ?? 'cli'
  if (!(ORG_SOURCES as readonly string[]).includes(orgSource)) {
    throw new ConfigError('OPENDEPLOY_ORG_SOURCE', `must be "cli" or "sample"; got "${orgSource}".`)
  }

  return {
    dataDir: resolveDataDir(read(env, 'OPENDEPLOY_DATA_DIR')),
    database,
    orgSource: orgSource as OrgSource,
    sfPath: read(env, 'OPENDEPLOY_SF_PATH'),
    gitPath: read(env, 'OPENDEPLOY_GIT_PATH'),
    ai: parseAi(env),
  }
}

export function toPublicConfig(config: AppConfig): PublicConfig {
  return {
    orgSource: config.orgSource,
    assistantEnabled: config.ai !== null,
    aiProvider: config.ai?.provider ?? null,
  }
}

let cached: AppConfig | null = null

/** The process-wide configuration, read from process.env once. */
export function getConfig(): AppConfig {
  cached ??= parseConfig(process.env)
  return cached
}

/** Browser-safe configuration. Never contains the AI API key. */
export function getPublicConfig(): PublicConfig {
  return toPublicConfig(getConfig())
}

/** Test helper: forget the cached configuration so the next getConfig() re-reads process.env. */
export function resetConfigForTests(): void {
  cached = null
}
