// Shared pure-Node core: archive, manifest and submission rules used by both
// the CLI and @bilimusic/vite-bmplugin. Never import esbuild or any build tool
// from here.
export {buildPluginArchive, LIMITS, readPluginArchive} from './archive.js'
export type {PluginArchive} from './archive.js'
export {HOST_CONTRACTS, METHODS, PARAMETER_LEVEL_PERMISSIONS, PACKAGE_FORMAT, PLUGIN_PLATFORMS, PLUGIN_VIEW_TARGETS} from './contract.js'
export type {ContractName} from './contract.js'
export {validateManifestObject} from './manifest.js'
export {MARKETPLACE_IMAGE_LIMIT, MARKETPLACE_SCREENSHOT_LIMIT, validateMarketplaceAssets} from './marketplace.js'
export type {MarketplaceAsset, MarketplaceAssets} from './marketplace.js'
export {INTRODUCED_IN, NAME_MAX_BYTES, PERMISSIONS, STANDALONE_PERMISSIONS, SCOPE_MAX_BYTES, platformRules} from './permissions.js'
export type {PermissionName, PermissionPlatform, PermissionRisk, PlatformRule} from './permissions.js'
export {publishArtifact} from './publish.js'
export type {AssetFetcher, PublishArtifactInput, PublishDependencies, PublishOptions, PublishResult} from './publish.js'
export {mergeRelease, openSubmission} from './submission.js'
export type {CommandOptions, CommandRunner, SubmissionBaseline} from './submission.js'
export type {PluginRelease, RegistryAuthor, RegistryPlugin} from './types.js'
