// Feature: local-projects-and-version-control, Property 16: Git identity is only ever written with --local
// For all name and email inputs that pass validation, the config commands that
// persist the Git_Identity carry `--local` and neither `--global` nor `--system`,
// so writing an identity never changes the global or system Git configuration.
// Values that look like flags (e.g. "--global") sit after `--`, so Git stores
// them as text instead of reading them as options.
// **Validates: Requirements 24.3, 24.4**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { identityConfigCommands, validateIdentity } from './vc-mode'

const FORBIDDEN_SCOPES = ['--global', '--system', '--file', '-f', '--worktree', '--blob']

/** Text that often looks like a Git option, mixed with ordinary text. */
const flagLike = fc.constantFrom(
  '--global',
  '--system',
  '--file=/etc/gitconfig',
  '-f',
  '--worktree',
  '--unset',
  '--local',
  '--',
  '-',
)
const textArb = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.string({ unit: 'grapheme', maxLength: 20 }),
  flagLike,
  fc.tuple(flagLike, fc.string({ maxLength: 10 })).map(([a, b]) => `${a}${b}`),
)
const nameArb = fc.oneof(textArb, fc.tuple(fc.constantFrom(' ', '\t', ''), textArb, fc.constantFrom(' ', '')).map((p) => p.join('')))
const emailArb = fc.oneof(
  textArb,
  fc.tuple(textArb, textArb).map(([local, domain]) => `${local}@${domain}`),
  fc.tuple(flagLike, fc.domain()).map(([local, domain]) => `${local}@${domain}`),
  fc.emailAddress(),
)

describe('Property 16: Git identity is only ever written with --local', () => {
  it('builds config commands scoped to --local only, with values after --', () => {
    let validCount = 0
    fc.assert(
      fc.property(nameArb, emailArb, (rawName, rawEmail) => {
        const valid = validateIdentity(rawName, rawEmail)
        fc.pre(valid.ok)
        if (!valid.ok) return
        validCount++

        const commands = identityConfigCommands(valid.name, valid.email)
        expect(commands).toHaveLength(2)

        const written = new Map<string, string>()
        for (const args of commands) {
          expect(args[0]).toBe('config')
          const end = args.indexOf('--')
          expect(end).toBeGreaterThan(0)
          // Only `--local` comes between the subcommand and `--`.
          const options = args.slice(1, end)
          expect(options).toEqual(['--local'])
          for (const flag of FORBIDDEN_SCOPES) expect(options).not.toContain(flag)
          // After `--`: exactly key and value.
          const rest = args.slice(end + 1)
          expect(rest).toHaveLength(2)
          written.set(rest[0], rest[1])
        }

        expect([...written.keys()].sort()).toEqual(['user.email', 'user.name'])
        expect(written.get('user.name')).toBe(valid.name)
        expect(written.get('user.email')).toBe(valid.email)
      }),
      { numRuns: 200 },
    )
    expect(validCount).toBeGreaterThanOrEqual(100)
  })

  it('keeps flag-shaped identity values out of the option position', () => {
    const [nameCmd, emailCmd] = identityConfigCommands('--global', '--system@example.com')
    expect(nameCmd).toEqual(['config', '--local', '--', 'user.name', '--global'])
    expect(emailCmd).toEqual(['config', '--local', '--', 'user.email', '--system@example.com'])
  })
})
