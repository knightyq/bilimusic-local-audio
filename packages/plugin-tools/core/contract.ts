import {contract} from './sdk-source.js'

// Read-only forward of the SDK's host contract surface. The values are the same
// frozen objects; this module never defines a second copy.
export const {HOST_CONTRACTS, METHODS, PARAMETER_LEVEL_PERMISSIONS, PACKAGE_FORMAT, PLUGIN_PLATFORMS, PLUGIN_VIEW_TARGETS} = contract

export type {ContractName} from '@bilimusic/plugin-sdk/contract'
