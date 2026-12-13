import {permissions} from './sdk-source.js'

// Read-only forward of the SDK's generated permission contract. The values are
// the same frozen objects; this module never defines a second copy.
export const {INTRODUCED_IN, NAME_MAX_BYTES, PERMISSIONS, STANDALONE_PERMISSIONS, SCOPE_MAX_BYTES, platformRules} = permissions

export type {PermissionName, PermissionPlatform, PermissionRisk, PlatformRule} from '@bilimusic/plugin-sdk/permissions'
