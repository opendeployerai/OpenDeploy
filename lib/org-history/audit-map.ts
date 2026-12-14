/**
 * Maps SetupAuditTrail sections to the metadata types they may affect
 * (Req 10.2, 10.3, 13.1 to 13.4). Missed mappings must cause extra work, never
 * stale history, so any section the table does not know affects every tracked type.
 */

/** One SetupAuditTrail record (glossary: Audit_Entry). */
export type AuditEntry = {
  id: string
  /** ISO date-time of `CreatedDate`. */
  date: string
  /** `CreatedBy.Name`, or an empty string when the org returned none. */
  user: string
  action: string
  /** `Section`, or an empty string when the org returned none. */
  section: string
  display: string
}

/** Object-level types affected by an object customization section (Req 13.2). */
export const OBJECT_LEVEL_TYPES = [
  'CustomObject',
  'CustomField',
  'ValidationRule',
  'Layout',
  'RecordType',
] as const

/**
 * Section → metadata types. Covers Apex classes, Apex triggers, Visualforce pages,
 * Lightning components, flows, custom objects and fields, validation rules,
 * page layouts, permission sets, and profiles (Req 13.1). Section names include the
 * variants Salesforce has used across releases.
 */
export const SECTION_TYPES: Readonly<Record<string, readonly string[]>> = {
  // Apex classes
  'Apex Class': ['ApexClass'],
  'Apex Classes': ['ApexClass'],
  // Apex triggers
  'Apex Trigger': ['ApexTrigger'],
  'Apex Triggers': ['ApexTrigger'],
  // Visualforce pages
  Page: ['ApexPage'],
  Pages: ['ApexPage'],
  'Visualforce Pages': ['ApexPage'],
  // Lightning components
  'Lightning Components': ['LightningComponentBundle', 'AuraDefinitionBundle'],
  'Lightning Web Components': ['LightningComponentBundle'],
  'Lightning Component': ['LightningComponentBundle', 'AuraDefinitionBundle'],
  // Flows
  Flows: ['Flow'],
  Flow: ['Flow'],
  'Process Builder': ['Flow'],
  // Custom objects and fields (also object customization, see isObjectCustomizationSection)
  'Custom Fields': ['CustomField'],
  'Custom Field': ['CustomField'],
  // Validation rules
  'Validation Rules': ['ValidationRule'],
  'Validation Rule': ['ValidationRule'],
  // Page layouts
  'Page Layouts': ['Layout'],
  'Page Layout': ['Layout'],
  Layouts: ['Layout'],
  // Record types
  'Record Types': ['RecordType'],
  // Permission sets
  'Permission Sets': ['PermissionSet'],
  'Permission Set': ['PermissionSet'],
  'Permission Set Groups': ['PermissionSetGroup', 'PermissionSet'],
  // Profiles
  Profiles: ['Profile'],
  Profile: ['Profile'],
  // User management changes cover both profiles and permission set assignments.
  'Manage Users': ['Profile', 'PermissionSet'],
}

/** True for "Customize <Object>" sections and the "Custom Objects" section (Req 13.2). */
export function isObjectCustomizationSection(section: string): boolean {
  return section.startsWith('Customize ') || section === 'Custom Objects'
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

/**
 * Returns the tracked types the entries may affect, and the distinct sections the
 * table did not contain, in first-seen order (Req 10.2, 10.3, 13.2 to 13.4).
 * The result is always a subset of `tracked`.
 */
export function affectedTypes(
  entries: readonly AuditEntry[],
  tracked: ReadonlySet<string>,
): { types: Set<string>; unmappedSections: string[] } {
  const types = new Set<string>()
  const unmapped: string[] = []
  const seenUnmapped = new Set<string>()

  const add = (candidates: Iterable<string>) => {
    for (const t of candidates) if (tracked.has(t)) types.add(t)
  }

  for (const entry of entries) {
    const section = entry.section
    if (hasOwn(SECTION_TYPES, section)) {
      add(SECTION_TYPES[section])
    } else if (isObjectCustomizationSection(section)) {
      add(OBJECT_LEVEL_TYPES)
    } else {
      add(tracked)
      if (!seenUnmapped.has(section)) {
        seenUnmapped.add(section)
        unmapped.push(section)
      }
    }
  }

  return { types, unmappedSections: unmapped }
}
