/**
 * Framework-free classification of known domain errors (mcp-server design,
 * "Error mapping"). Both the HTTP layer (`lib/api/errors.ts`) and the MCP
 * layer (`mcp/errors.ts`) build on this module, so the two surfaces agree on
 * which thrown errors are known and how they are worded.
 *
 * This module must not import `next/server` or anything under `lib/api/`:
 * it is reachable from the stdio bundle (`cli/main.ts`).
 *
 * Messages derived from CLI output pass through `redactText` here.
 */

import { ChangeFinderError } from '../changes/finder'
import { UnknownOrgError } from '../salesforce/args'
import type { CliError, CliErrorKind } from '../salesforce/cli-runner'
import { OrgGatewayError } from '../salesforce/gateway'
import { ProjectPathError } from '../projects/path'
import { redactText } from '../salesforce/redact'
import { StorageConstraintError, StorageNotFoundError } from '../storage/errors'

/** Where the dashboard sends the Local_User when the CLI is missing (Req 4.8). */
export const SF_CLI_INSTALL_URL = 'https://developer.salesforce.com/tools/salesforcecli'

export const CLI_TIMEOUT_MESSAGE = 'The Salesforce CLI did not respond in time.'
export const CLI_NOT_INSTALLED_MESSAGE =
  'The Salesforce CLI is not installed or could not be found. Install it, or set OPENDEPLOY_SF_PATH.'

export const CLI_BUSY_MESSAGE = 'The Salesforce CLI is busy. Try again in a moment.'
export const CLI_COMMAND_FAILED_MESSAGE = 'The Salesforce CLI command failed.'

export const ORG_NOT_AUTHORIZED_MESSAGE =
  'The org is not authorized in the Salesforce CLI. Authorize it again with `sf org login web`.'

/**
 * The kind of a known failure. Each surface picks its own status or
 * Error_Code from the class; `code` keeps the finer domain reason.
 */
export type KnownErrorClass =
  | 'cli_not_installed'
  | 'cli_timeout'
  | 'cli_busy'
  | 'cli_failed'
  | 'org_not_authorized'
  | 'invalid_path'
  | 'not_found'
  | 'constraint'
  | 'environment_removed'

export type CliErrorClass = Extract<KnownErrorClass, 'cli_not_installed' | 'cli_timeout' | 'cli_busy' | 'cli_failed'>

export type KnownError = {
  class: KnownErrorClass
  /** The domain reason, used as the HTTP `code` field (for example `cli_bad_output` or a storage constraint). */
  code: string
  /** Readable and already redacted. */
  message: string
  /** Extra fields for the caller's error body; empty when there are none. */
  details: Record<string, unknown>
}

export function cliErrorClass(kind: CliErrorKind): CliErrorClass {
  switch (kind) {
    case 'not_installed':
      return 'cli_not_installed'
    case 'timeout':
      return 'cli_timeout'
    case 'busy':
      return 'cli_busy'
    case 'command_failed':
    case 'bad_output':
    case 'canceled':
      return 'cli_failed'
  }
}

/** Classifies a CLI failure. The message and CLI error name are redacted. */
export function classifyCliError(error: CliError): KnownError {
  switch (error.kind) {
    case 'not_installed':
      return {
        class: 'cli_not_installed',
        code: 'cli_not_installed',
        message: CLI_NOT_INSTALLED_MESSAGE,
        details: { installUrl: SF_CLI_INSTALL_URL },
      }
    case 'timeout':
      return { class: 'cli_timeout', code: 'cli_timeout', message: CLI_TIMEOUT_MESSAGE, details: {} }
    case 'busy':
      // Too many sf processes are running; the caller may retry (org-metadata-cache R6.5).
      return { class: 'cli_busy', code: 'cli_busy', message: redactText(error.message || CLI_BUSY_MESSAGE), details: {} }
    case 'command_failed':
    case 'bad_output':
    case 'canceled':
      return {
        class: 'cli_failed',
        code:
          error.kind === 'bad_output' ? 'cli_bad_output' : error.kind === 'canceled' ? 'cli_canceled' : 'cli_command_failed',
        message: redactText(error.message || CLI_COMMAND_FAILED_MESSAGE),
        details: { cliErrorName: redactText(error.name) },
      }
  }
}

/** Classifies a known thrown error, or returns null for anything else. */
export function classifyKnownError(error: unknown): KnownError | null {
  if (error instanceof OrgGatewayError) return classifyCliError(error.error)
  if (error instanceof UnknownOrgError) {
    return { class: 'org_not_authorized', code: 'org_not_authorized', message: ORG_NOT_AUTHORIZED_MESSAGE, details: {} }
  }
  if (error instanceof ProjectPathError) {
    return { class: 'invalid_path', code: 'invalid_path', message: error.message, details: {} }
  }
  if (error instanceof StorageNotFoundError) {
    return { class: 'not_found', code: 'not_found', message: error.message, details: {} }
  }
  if (error instanceof StorageConstraintError) {
    return { class: 'constraint', code: error.constraint, message: error.message, details: {} }
  }
  if (error instanceof ChangeFinderError) {
    return {
      class: error.reason === 'environment_not_found' ? 'not_found' : 'environment_removed',
      code: error.reason,
      message: error.message,
      details: {},
    }
  }
  return null
}
