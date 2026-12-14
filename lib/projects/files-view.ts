/**
 * Pure helpers for the Files tab and its Source_Viewer (R5). Client-safe: only types come
 * from `files.ts`.
 */
import type { ContentKind, FileEntry, FileView, SourceLanguage } from './files'

export type { FileEntry, FileView }

/** `GET /api/projects/[id]/files?dir=` */
export type DirListing = { dir: string; entries: FileEntry[] }

/** `GET /api/projects/[id]/files/search?q=` */
export type FileSearchResult = { query: string; paths: string[]; limit: number; truncated: boolean }

/**
 * Every folder that leads to `filePath`, shortest first: `a/b/c.cls` gives `a` and `a/b`.
 * The File_Tree opens these so the selected file is visible (R5.1).
 */
export function ancestorDirs(filePath: string | null): string[] {
  if (!filePath) return []
  const parts = filePath.split('/').filter((part) => part !== '')
  const dirs: string[] = []
  for (let i = 1; i < parts.length; i++) dirs.push(parts.slice(0, i).join('/'))
  return dirs
}

/** The last segment of a root-relative path. */
export function baseName(filePath: string): string {
  const parts = filePath.split('/').filter((part) => part !== '')
  return parts[parts.length - 1] ?? filePath
}

/** The folder part of a root-relative path, or `''` at the top. */
export function parentDir(filePath: string): string {
  const index = filePath.lastIndexOf('/')
  return index <= 0 ? '' : filePath.slice(0, index)
}

/** A file size for people: bytes, KB, or MB with one decimal. */
export function formatFileSize(size: number): string {
  if (size < 1024) return size === 1 ? '1 byte' : `${size} bytes`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

const LANGUAGE_LABELS: Record<SourceLanguage, string> = {
  apex: 'Apex',
  html: 'HTML',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  css: 'CSS',
  xml: 'XML',
  json: 'JSON',
  yaml: 'YAML',
  markdown: 'Markdown',
  text: 'Plain text',
}

export function languageLabel(language: SourceLanguage): string {
  return LANGUAGE_LABELS[language] ?? 'Plain text'
}

/**
 * What the Source_Viewer shows instead of the contents of a binary or too-large file: its
 * size and type (R5.8). `null` for a text file.
 */
export function contentNotice(view: Pick<FileView, 'kind' | 'size' | 'path'>): {
  title: string
  size: string
  type: string
} | null {
  const kinds: Record<Exclude<ContentKind, 'text'>, { title: string; type: string }> = {
    binary: { title: 'This file contains binary data, so its contents are not shown.', type: 'Binary file' },
    too_large: { title: 'This file is larger than 2 MB, so its contents are not shown.', type: 'Large file' },
  }
  if (view.kind === 'text') return null
  const extension = extensionOf(view.path)
  const { title, type } = kinds[view.kind]
  return { title, size: formatFileSize(view.size), type: extension ? `${type} (.${extension})` : type }
}

function extensionOf(filePath: string): string {
  const name = baseName(filePath)
  const index = name.lastIndexOf('.')
  return index <= 0 ? '' : name.slice(index + 1).toLowerCase()
}

/** The other files of the component that `view` belongs to, in path order (R5.6). */
export function siblingFiles(view: Pick<FileView, 'path' | 'component'>): string[] {
  return (view.component?.files ?? []).filter((file) => file !== view.path)
}
