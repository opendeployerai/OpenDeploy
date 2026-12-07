/** Metadata types the Change_Finder lists and deploys (Req 7.4). */
export const SUPPORTED_METADATA_TYPES = [
  'ApexClass',
  'ApexTrigger',
  'ApexPage',
  'LightningComponentBundle',
  'Flow',
  'CustomObject',
  'CustomField',
  'ValidationRule',
  'PermissionSet',
] as const

export type SupportedMetadataType = (typeof SUPPORTED_METADATA_TYPES)[number]

const SUPPORTED = new Set<string>(SUPPORTED_METADATA_TYPES)

export function isSupportedMetadataType(type: string): type is SupportedMetadataType {
  return SUPPORTED.has(type)
}
