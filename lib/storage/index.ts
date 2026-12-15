import path from 'node:path'

import { getConfig } from '../config'
import { SqliteStorage } from './sqlite'
import type { Storage } from './types'

export * from './types'
export { StorageConstraintError, StorageNotFoundError, type StorageConstraint } from './errors'
// Startup reports these by name, so they are part of the storage entry point.
export { DatabaseTooNewError, MigrationFailedError } from './sqlite/migrate'
// lib/data-migration takes a ScratchIndex factory as a dependency; this is the one to wire in.
export { openScratchIndex } from './sqlite/scratch-index'
export type * from './scratch-index-types'

/** File name of the Local_Database inside the Data_Directory. */
export const DATABASE_FILE_NAME = 'opendeploy.db'

type Closable = { close?: () => void }

// Kept on globalThis so Next.js dev hot reloads reuse one open database
// instead of opening a new connection per reloaded module.
const globalStore = globalThis as typeof globalThis & {
  __opendeployStorage?: Storage
}

function createStorage(): Storage {
  const config = getConfig()
  switch (config.database) {
    case 'sqlite':
      return new SqliteStorage({ path: path.join(config.dataDir, DATABASE_FILE_NAME) })
  }
}

/**
 * The process-wide Storage_Interface, selected from `OPENDEPLOY_DATABASE`.
 * Opens `<dataDir>/opendeploy.db` on first use and applies pending migrations.
 */
export function getStorage(): Storage {
  globalStore.__opendeployStorage ??= createStorage()
  return globalStore.__opendeployStorage
}

/** Test hook: make getStorage() return the given instance. Closes any previous instance. */
export function setStorageForTests(storage: Storage): void {
  resetStorageForTests()
  globalStore.__opendeployStorage = storage
}

/** Closes and forgets the current instance, if any. Short-lived CLI commands call this before exiting. */
export function closeStorage(): void {
  const current = globalStore.__opendeployStorage as (Storage & Closable) | undefined
  globalStore.__opendeployStorage = undefined
  current?.close?.()
}

/** Test hook: close and forget the current instance so the next getStorage() creates a new one. */
export function resetStorageForTests(): void {
  closeStorage()
}
