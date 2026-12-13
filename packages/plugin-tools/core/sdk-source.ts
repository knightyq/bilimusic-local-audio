import {existsSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

// Compiled to dist/, so the workspace and packed SDK roots are one level up.
const workspace = new URL('../../plugin-sdk/sdk.mjs', import.meta.url)
const packed = new URL('../.packed/plugin-sdk/sdk.mjs', import.meta.url)
const sdk = [packed, workspace].find(candidate => existsSync(candidate)) ?? new URL(import.meta.resolve('@bilimusic/plugin-sdk'))
export const sdkRoot = fileURLToPath(new URL('.', sdk))
export const contract = (await import(new URL('./contract.mjs', sdk).href)) as typeof import('@bilimusic/plugin-sdk/contract')
export const theme = (await import(new URL('./theme.mjs', sdk).href)) as typeof import('@bilimusic/plugin-sdk/theme')
export const permissions = (await import(new URL('./permissions.mjs', sdk).href)) as typeof import('@bilimusic/plugin-sdk/permissions')
export const limits = (await import(new URL('./limits.mjs', sdk).href)) as typeof import('@bilimusic/plugin-sdk/limits')
