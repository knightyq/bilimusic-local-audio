import type {PluginManifest} from '@bilimusic/plugin-sdk'
import {contract} from './sdk-source.js'

const {validateManifest} = contract

/**
 * Validate a manifest object and return the normalized manifest.
 *
 * Pure Node: the SDK contract is plain data plus validation, no compiler or
 * bundler is loaded, so the Vite adapter can import this module directly.
 */
export function validateManifestObject(value: unknown): PluginManifest {
  return validateManifest(value)
}
