import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { isSupportedMetadataType, type SupportedMetadataType } from '@/lib/salesforce/metadata-types'
import { resolveProjectPath } from './path'
import type { PackageDirectory } from './sfdx-project'

/**
 * Folder marker → type for components stored as `<marker>/<Name><suffix>`, with the suffixes
 * every file of the component may carry (main file and `-meta.xml` sibling). Mirrors the
 * source-format layout the sample gateway writes.
 */
const FLAT_FOLDERS: Record<string, { type: SupportedMetadataType; suffixes: string[] }> = {
  classes: { type: 'ApexClass', suffixes: ['.cls', '.cls-meta.xml'] },
  triggers: { type: 'ApexTrigger', suffixes: ['.trigger', '.trigger-meta.xml'] },
  pages: { type: 'ApexPage', suffixes: ['.page', '.page-meta.xml'] },
  flows: { type: 'Flow', suffixes: ['.flow-meta.xml'] },
  permissionsets: { type: 'PermissionSet', suffixes: ['.permissionset-meta.xml'] },
}

/** Child folder of `objects/<o>/` → type for `objects/<o>/<folder>/<Member><suffix>`. */
const OBJECT_CHILD_FOLDERS: Record<string, { type: SupportedMetadataType; suffix: string }> = {
  fields: { type: 'CustomField', suffix: '.field-meta.xml' },
  validationRules: { type: 'ValidationRule', suffix: '.validationRule-meta.xml' },
}

const LWC_FOLDER = 'lwc'
const OBJECTS_FOLDER = 'objects'
const OBJECT_SUFFIX = '.object-meta.xml'

/** `name` with `suffix` stripped, or null when it does not end in `suffix` or nothing is left. */
function stripSuffix(name: string, suffix: string): string | null {
  if (!name.endsWith(suffix)) return null
  const base = name.slice(0, -suffix.length)
  return base === '' ? null : base
}

/**
 * The component id a source-format file belongs to, or null for files that are
 * not part of a supported component ("unknown component" in the changes view).
 * `rel` is relative to a package directory, with `/` separators.
 * Examples: `main/default/classes/X.cls` and `.../X.cls-meta.xml` → `ApexClass:X`;
 *           `main/default/lwc/x/x.js` (any file under `lwc/x/`) → `LightningComponentBundle:x`;
 *           `main/default/objects/Acc__c/fields/F__c.field-meta.xml` → `CustomField:Acc__c.F__c`.
 */
export function filePathToComponentId(rel: string): string | null {
  if (typeof rel !== 'string') return null
  const segs = rel.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.')
  if (segs.length === 0 || segs.includes('..')) return null
  const n = segs.length
  const file = segs[n - 1]

  // objects/<o>/<o>.object-meta.xml and objects/<o>/{fields,validationRules}/<m><suffix>
  if (n >= 3 && segs[n - 3] === OBJECTS_FOLDER) {
    const objectName = segs[n - 2]
    if (stripSuffix(file, OBJECT_SUFFIX) === objectName) return `CustomObject:${objectName}`
  }
  if (n >= 4 && segs[n - 4] === OBJECTS_FOLDER) {
    const child = Object.hasOwn(OBJECT_CHILD_FOLDERS, segs[n - 2]) ? OBJECT_CHILD_FOLDERS[segs[n - 2]] : undefined
    const member = child ? stripSuffix(file, child.suffix) : null
    if (child && member !== null) return `${child.type}:${segs[n - 3]}.${member}`
  }

  // <marker>/<Name><suffix>
  if (n >= 2 && Object.hasOwn(FLAT_FOLDERS, segs[n - 2])) {
    const { type, suffixes } = FLAT_FOLDERS[segs[n - 2]]
    for (const suffix of suffixes) {
      const name = stripSuffix(file, suffix)
      if (name !== null) return `${type}:${name}`
    }
  }

  // lwc/<bundle>/<any file, at any depth>: the nearest `lwc` folder with a bundle and a file below it.
  for (let i = n - 3; i >= 0; i--) {
    if (segs[i] === LWC_FOLDER) return `LightningComponentBundle:${segs[i + 1]}`
  }

  return null
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Regular files under `dirRel` (relative to `root`), as root-relative `/` paths. Symlinks are not followed. */
async function walkFiles(root: string, dirRel: string, out: string[]): Promise<void> {
  const dir = await resolveProjectPath(root, dirRel)
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  for (const entry of entries) {
    const childRel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`
    if (entry.isDirectory()) {
      await walkFiles(root, childRel, out)
    } else if (entry.isFile()) {
      await resolveProjectPath(root, childRel)
      out.push(childRel)
    }
  }
}

/** All files currently on disk (relative to Project_Root) that belong to `id`, across every package dir. */
export async function componentIdToFiles(
  root: string,
  packageDirs: PackageDirectory[],
  id: string,
): Promise<string[]> {
  const sep = id.indexOf(':')
  if (sep <= 0 || sep === id.length - 1 || !isSupportedMetadataType(id.slice(0, sep))) return []

  const matches = new Set<string>()
  for (const pkg of packageDirs) {
    const files: string[] = []
    await walkFiles(root, pkg.path, files)
    const prefix = pkg.path === '' ? '' : `${pkg.path}/`
    for (const file of files) {
      if (filePathToComponentId(file.slice(prefix.length)) === id) matches.add(file)
    }
  }
  return [...matches].sort()
}
