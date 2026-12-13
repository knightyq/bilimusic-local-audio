import {spawnSync} from 'node:child_process'
import {parseArgs} from 'node:util'
const {values} = parseArgs({options: {desktop: {type: 'boolean'}, help: {type: 'boolean'}}})
if (values.help) console.log('npm run test:queue-scenarios [-- --desktop]   Run queue and playback tests. --desktop also builds an isolated native window and plays loopback WAV samples.')
else {
  const cases = [
    'queue-journal',
    'entry-playback',
    'imported-presentation',
    'queue-schedule',
    'queue-visibility-order',
    'player',
    'native-media-actions',
    'native-contract',
    'ohos-queue',
    'android-player',
    'interruption-resume',
    'audio-focus',
    'playback-start-native',
    'shuffle-native',
    'offline-collections',
    'snapshot-order'
  ]
  const run = args => {
    const child = spawnSync(process.execPath, args, {stdio: 'inherit'})
    if (child.error) throw child.error
    if (child.status !== 0) process.exit(child.status ?? 1)
  }
  run(['--test', ...cases.map(name => 'tests/' + name + '.test.mjs')])
  if (values.desktop) run(['scripts/plugins/native-acceptance/runner.mjs', '--queue'])
}
