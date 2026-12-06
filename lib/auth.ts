import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keyLength: number,
) => Promise<Buffer>

const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60
const HASH_KEY_LENGTH = 64
const SALT_BYTES = 16
const NAME_MAX_LENGTH = 80
const EMAIL_MAX_LENGTH = 254
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PASSWORD_MIN_LENGTH = 8
const PASSWORD_MAX_LENGTH = 128

export const SESSION_COOKIE = 'opendeploy_session'

export const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  path: '/',
  maxAge: SESSION_MAX_AGE_SECONDS,
} as const

export type PublicUser = {
  id: string
  name: string
  email: string
}

type StoredUser = PublicUser & {
  passwordHash: string
}

type StoredSession = {
  user: PublicUser
  expiresAt: number
}

type AuthStore = {
  usersByEmail: Map<string, StoredUser>
  sessions: Map<string, StoredSession>
}

// Kept on globalThis so hot reloads do not drop accounts and sessions during development.
const globalForAuth = globalThis as typeof globalThis & {
  __opendeployAuthV1?: AuthStore
}

function getAuthStore(): AuthStore {
  globalForAuth.__opendeployAuthV1 ??= {
    usersByEmail: new Map(),
    sessions: new Map(),
  }
  return globalForAuth.__opendeployAuthV1
}

type ParseResult<T> = { ok: true; input: T } | { ok: false; error: string }

export type SignupInput = {
  name: string
  email: string
  password: string
}

export type LoginInput = {
  email: string
  password: string
}

type RegisterResult = { ok: true; user: PublicUser } | { ok: false; error: string }

function readEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(email) ? email : null
}

export function parseSignupInput(body: unknown): ParseResult<SignupInput> {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'Request body must be a JSON object.' }
  }

  const { name, email, password } = body as Record<string, unknown>

  if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > NAME_MAX_LENGTH) {
    return { ok: false, error: `Name must be 1–${NAME_MAX_LENGTH} characters.` }
  }

  const parsedEmail = readEmail(email)
  if (!parsedEmail) {
    return { ok: false, error: 'Enter a valid email address.' }
  }

  if (
    typeof password !== 'string' ||
    password.length < PASSWORD_MIN_LENGTH ||
    password.length > PASSWORD_MAX_LENGTH
  ) {
    return {
      ok: false,
      error: `Password must be ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} characters.`,
    }
  }

  return {
    ok: true,
    input: { name: name.trim(), email: parsedEmail, password },
  }
}

export function parseLoginInput(body: unknown): ParseResult<LoginInput> {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'Request body must be a JSON object.' }
  }

  const { email, password } = body as Record<string, unknown>

  const parsedEmail = readEmail(email)
  if (!parsedEmail) {
    return { ok: false, error: 'Enter a valid email address.' }
  }

  if (typeof password !== 'string' || password.length === 0 || password.length > PASSWORD_MAX_LENGTH) {
    return { ok: false, error: 'Enter your password.' }
  }

  return { ok: true, input: { email: parsedEmail, password } }
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const hash = await scrypt(password, salt, HASH_KEY_LENGTH)
  return `${salt.toString('hex')}:${hash.toString('hex')}`
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(':')
  if (!saltHex || !hashHex) return false

  const expected = Buffer.from(hashHex, 'hex')
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length)
  return timingSafeEqual(expected, actual)
}

function toPublicUser(user: StoredUser): PublicUser {
  return { id: user.id, name: user.name, email: user.email }
}

export async function registerUser(input: SignupInput): Promise<RegisterResult> {
  const passwordHash = await hashPassword(input.password)
  const store = getAuthStore()

  // Checked after hashing so two concurrent signups for one email cannot both succeed.
  if (store.usersByEmail.has(input.email)) {
    return { ok: false, error: 'An account with this email already exists.' }
  }

  const user: StoredUser = {
    id: randomUUID(),
    name: input.name,
    email: input.email,
    passwordHash,
  }
  store.usersByEmail.set(user.email, user)
  return { ok: true, user: toPublicUser(user) }
}

export async function verifyCredentials(input: LoginInput): Promise<PublicUser | null> {
  const user = getAuthStore().usersByEmail.get(input.email)

  if (!user) {
    // Hash anyway so unknown emails do not answer faster than wrong passwords.
    await scrypt(input.password, randomBytes(SALT_BYTES), HASH_KEY_LENGTH)
    return null
  }

  return (await passwordMatches(input.password, user.passwordHash))
    ? toPublicUser(user)
    : null
}

export function createSession(user: PublicUser, now = Date.now()): string {
  const token = randomBytes(32).toString('base64url')
  getAuthStore().sessions.set(token, {
    user,
    expiresAt: now + SESSION_MAX_AGE_SECONDS * 1000,
  })
  return token
}

export function getUserForSession(token: string, now = Date.now()): PublicUser | null {
  const store = getAuthStore()
  const session = store.sessions.get(token)
  if (!session) return null

  if (session.expiresAt <= now) {
    store.sessions.delete(token)
    return null
  }

  return session.user
}

export function deleteSession(token: string): void {
  getAuthStore().sessions.delete(token)
}
