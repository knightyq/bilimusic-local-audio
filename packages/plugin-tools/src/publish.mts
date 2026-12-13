import {buildProject, testProject, validateProject} from './project.mjs'
import {publishArtifact} from '../dist/publish.js'
import type {PublishDependencies, PublishOptions, PublishResult} from '../dist/publish.js'

export {mergeRelease} from '../dist/submission.js'
export {publishArtifact}

export async function publishProject(directory: string, options: PublishOptions = {}, dependencies: PublishDependencies = {}): Promise<PublishResult> {
  await validateProject(directory)
  testProject(directory)
  const built = await buildProject(directory, {write: false})
  const repeated = await buildProject(directory, {write: false})
  if (built.sha256 !== repeated.sha256 || !Buffer.from(built.bytes).equals(Buffer.from(repeated.bytes))) throw new Error('Local plugin builds are not reproducible')
  return publishArtifact({directory, manifest: built.manifest, bytes: built.bytes, sha256: built.sha256, options, dependencies})
}
