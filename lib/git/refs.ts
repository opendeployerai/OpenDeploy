/**
 * Ref and argument validation for Git commands (R8.3, R8.4, R13.4, R14.2,
 * R16.1, R19.3).
 *
 * Every branch name, remote name, and remote URL is checked here before it
 * becomes a `git` argument. No accepted branch or remote name begins with `-`,
 * so an accepted value can never be parsed as a flag.
 */

export type RefCheck = { ok: true } | { ok: false; reason: string }

const OK: RefCheck = { ok: true }
const fail = (reason: string): RefCheck => ({ ok: false, reason })

/** ASCII control characters (0x00-0x1F, 0x7F). */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/

/** Characters `git check-ref-format` forbids anywhere in a ref. */
const FORBIDDEN_CHARS = /[ ~^:?*[\\]/

/**
 * A valid Git branch name per `git check-ref-format --branch` rules that also
 * does not begin with a hyphen (R8.3): no leading `-`, no `..`, no ASCII control
 * chars, no space, none of ` ~^:?*[\ `, no leading/trailing `/`, no `//`, no
 * component starting with `.`, no component ending with `.lock`, no trailing
 * `.`, not `@`, not `HEAD`, no `@{`. Implemented in TypeScript (not by
 * shelling out) so it is a pure, fast, testable check.
 *
 * `git check-ref-format --branch @` expands `@` to the current branch inside a
 * repository; this check rejects the literal `@` because it is never a usable
 * branch name argument.
 */
export function isValidBranchName(name: string): RefCheck {
  if (typeof name !== 'string' || name.length === 0) return fail('Branch name is empty.')
  if (name.startsWith('-')) return fail('Branch name cannot start with "-".')
  if (name === '@') return fail('Branch name cannot be "@".')
  if (name === 'HEAD') return fail('Branch name cannot be "HEAD".')
  if (CONTROL_CHARS.test(name)) return fail('Branch name cannot contain control characters.')
  if (FORBIDDEN_CHARS.test(name)) {
    return fail('Branch name cannot contain spaces or any of ~ ^ : ? * [ \\.')
  }
  if (name.includes('..')) return fail('Branch name cannot contain "..".')
  if (name.includes('@{')) return fail('Branch name cannot contain "@{".')
  if (name.startsWith('/') || name.endsWith('/')) {
    return fail('Branch name cannot start or end with "/".')
  }
  if (name.includes('//')) return fail('Branch name cannot contain "//".')
  if (name.endsWith('.')) return fail('Branch name cannot end with ".".')
  for (const component of name.split('/')) {
    if (component.startsWith('.')) return fail('A branch name part cannot start with ".".')
    if (component.endsWith('.lock')) return fail('A branch name part cannot end with ".lock".')
  }
  return OK
}

const REMOTE_NAME = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/

/** Letters, digits, `_`, `-`, `.`, not starting with `-` (R8.4). */
export function isValidRemoteName(name: string): RefCheck {
  if (typeof name !== 'string' || name.length === 0) return fail('Remote name is empty.')
  if (name.startsWith('-')) return fail('Remote name cannot start with "-".')
  if (!REMOTE_NAME.test(name)) {
    return fail('Remote name can only contain letters, digits, "_", "-", and ".".')
  }
  return OK
}

/** The reserved prefixes OpenDeployer owns. Environment_Branch names may not use them (R13.4). */
export const RESERVED_BRANCH_PREFIXES = ['feature/', 'promotion/'] as const

/** True when `name` begins with a reserved prefix (R13.4). */
export function hasReservedPrefix(name: string): boolean {
  return RESERVED_BRANCH_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/** The Feature_Branch name of a User_Story id, e.g. `US-0001` → `feature/US-0001` (R19.3). */
export function featureBranchName(userStoryId: string): string {
  return `feature/${userStoryId}`
}

/** The Promotion_Branch name, e.g. (`P0001`, `uat`) → `promotion/P0001-uat` (R14.2). */
export function promotionBranchName(promotionId: string, destEnvBranch: string): string {
  return `promotion/${promotionId}-${destEnvBranch}`
}

export type RemoteUrlKind = 'https' | 'ssh' | 'scp' | 'file'

export type RemoteUrlCheck = { ok: true; kind: RemoteUrlKind } | { ok: false; reason: string }

const urlFail = (reason: string): RemoteUrlCheck => ({ ok: false, reason })

/** scp-like `user@host:path`; user and host cannot start with `-`. */
const SCP_LIKE = /^([A-Za-z0-9_.][A-Za-z0-9_.-]*)@([A-Za-z0-9_.][A-Za-z0-9_.-]*):(.+)$/

/**
 * Accepts `https://…`, `ssh://…`, and scp-like `user@host:path`; accepts
 * `file://…` only when `allowFile` is true (sample mode's local bare Remote,
 * R16.1). Rejects everything else (for example `http://`, `ext::`, `git://`,
 * bare local paths, and anything starting with `-`) so a crafted URL cannot
 * select a transport OpenDeployer does not intend. Returns the detected kind on
 * success.
 */
export function validateRemoteUrl(url: string, opts: { allowFile: boolean }): RemoteUrlCheck {
  if (typeof url !== 'string' || url.length === 0) return urlFail('Remote URL is empty.')
  if (url.startsWith('-')) return urlFail('Remote URL cannot start with "-".')
  if (CONTROL_CHARS.test(url) || /\s/.test(url)) {
    return urlFail('Remote URL cannot contain spaces or control characters.')
  }

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (scheme === 'file') {
      if (!opts.allowFile) return urlFail('file:// remote URLs are not allowed.')
      if (url.length <= 'file://'.length) return urlFail('Remote URL has no path.')
      return { ok: true, kind: 'file' }
    }
    if (scheme !== 'https' && scheme !== 'ssh') {
      return urlFail(`The ${scheme}:// transport is not allowed.`)
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return urlFail('Remote URL is not a valid URL.')
    }
    if (parsed.hostname.length === 0) return urlFail('Remote URL has no host.')
    if (parsed.hostname.startsWith('-')) return urlFail('Remote URL host cannot start with "-".')
    if (decodeURIComponent(parsed.username).startsWith('-')) {
      return urlFail('Remote URL user cannot start with "-".')
    }
    return { ok: true, kind: scheme === 'https' ? 'https' : 'ssh' }
  }

  // No scheme: only the scp-like form is accepted. `ext::`-style transports and
  // plain local paths fall through to rejection.
  if (url.includes('::')) return urlFail('That remote transport is not allowed.')
  if (SCP_LIKE.test(url)) return { ok: true, kind: 'scp' }
  return urlFail('Remote URL must be https://, ssh://, or user@host:path.')
}
