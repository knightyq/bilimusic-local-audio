import base64
import copy
import io
import plistlib
import tarfile
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from prepare_release import prepare
import release_changelog
from publish_release import ApiError, Publisher, release_description, release_downloads, stage_website_apks
from release_changelog import (GIT_REPOSITORY_VARIABLES, MAX_NOTE_GROUPS, app_note_groups,
                               bound_notes, collect_changes, generate_changelog, git as read_git,
                               git_environment, parse_fragment, validate_note_history)
from release_packages import apple_build, digest, validate_bundle, validate_release_scope
from release_build import TARGETS, package_target, target_package_ids
from release_patch import collect_artifacts
from updater_artifacts import KEY, TARGETS as UPDATER_TARGETS


def note_change(text, platforms, kind='fixed', **metadata):
    return dict(summary=text, platforms=platforms, kind=kind, **metadata)


def note_group(version, builds, change_id):
    return dict(version=version, builds=builds, changes=[dict(id=change_id, text='修复播放控制。')])


class ReleaseChangelogTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.repo = Path(self.directory.name)
        self.fragment_dir = self.repo / 'docs/changes'
        self.fragment_dir.mkdir(parents=True)
        self.git('init', '-q')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'release@example.test')
        self.git('config', 'core.hooksPath', str(self.repo / '.missing-hooks'))
        self.base = self.commit('baseline')

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.repo), *args], text=True,
                                       env=git_environment()).strip()

    def commit(self, message):
        self.git('add', '-A')
        self.git('commit', '--allow-empty', '-qm', message)
        return self.git('rev-parse', 'HEAD')

    def test_new_release_carries_reviewed_history_and_all_eight_highlights(self):
        previous = {
            'version': '0.5.1',
            'platforms': [{'id': 'android', 'sourceCommit': self.base, 'build': 2}],
            'history': [{'version': '0.5.1', 'changes': ['旧版重复说明。']}],
            'updateNotes': [note_group('0.5.1', {'android': 2}, 'old')],
        }
        reviewed = {**previous, 'history': [{'version': '0.5.1', 'changes': ['校订后的说明。']}], 'updateNotes': []}
        template = self.repo / 'website/releases.json'
        template.parent.mkdir()
        template.write_text(json.dumps(reviewed))
        highlights = [f'用户可见的更新 {number}。' for number in range(8)]
        for number, summary in enumerate(highlights):
            fragment = self.fragment_dir / f'change-{number}.json'
            fragment.write_text(json.dumps(note_change(summary, ['all'])))
        source = self.commit('reviewed notes and new changes')
        prior_notes = {key: previous[key] for key in ('history', 'updateNotes')}
        digest = hashlib.sha256(json.dumps(prior_notes, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        with patch.object(release_changelog, 'ROOT', self.repo), patch.object(release_changelog, 'REVIEWED_051_NOTES_DIGEST', digest):
            candidate = {}
            generate_changelog(candidate, previous, '0.5.2', 'build1-all', {'android': (1, source)}, repo=self.repo)
            self.assertEqual(candidate['history'][0]['changes'], highlights)
            self.assertEqual(candidate['history'][1:], reviewed['history'])
            self.assertEqual([change['text'] for change in candidate['updateNotes'][0]['changes']], highlights)
            self.assertEqual(len(candidate['updateNotes']), 1)
            self.assertEqual(previous['history'][0]['changes'], ['旧版重复说明。'])

    def decoy_repository(self):
        """A repository a leaked hook environment would redirect writes to."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        decoy = Path(directory.name)
        for args in (['init', '-q'], ['config', 'user.name', 'Decoy'],
                     ['config', 'user.email', 'decoy@example.test'],
                     ['commit', '--allow-empty', '-qm', 'decoy baseline']):
            subprocess.check_output(['git', '-C', str(decoy), *args], env=git_environment())
        return decoy

    def leaked_environment(self, decoy):
        return {'GIT_DIR': str(decoy / '.git'), 'GIT_WORK_TREE': str(decoy),
                'GIT_INDEX_FILE': str(decoy / '.git' / 'index')}

    def test_git_environment_drops_repository_locators(self):
        environment = {'PATH': '/bin', 'HOME': '/home/test', 'KEEP': '1',
                       **{name: '/leaked' for name in GIT_REPOSITORY_VARIABLES}}
        self.assertEqual(git_environment(environment), {'PATH': '/bin', 'HOME': '/home/test', 'KEEP': '1'})

    def test_release_git_helper_reads_the_requested_repository(self):
        decoy = self.decoy_repository()
        with patch.dict(os.environ, self.leaked_environment(decoy)):
            top = read_git(self.repo, 'rev-parse', '--show-toplevel').decode().strip()
        self.assertEqual(Path(top).resolve(), self.repo.resolve())

    def test_fixture_commands_leave_a_leaked_repository_alone(self):
        # A pre-push hook exports GIT_DIR; before the fix the fixture's commits
        # and `git config core.hooksPath` landed in the checked-out repository.
        decoy = self.decoy_repository()
        head_before = subprocess.check_output(['git', '-C', str(decoy), 'rev-parse', 'HEAD'],
                                              text=True, env=git_environment()).strip()
        config_before = (decoy / '.git' / 'config').read_text()
        with patch.dict(os.environ, self.leaked_environment(decoy)):
            top = self.git('rev-parse', '--show-toplevel')
            self.git('config', 'core.hooksPath', str(self.repo / '.missing-hooks'))
            leaked = self.commit('leaked')
        self.assertEqual(Path(top).resolve(), self.repo.resolve())
        self.assertEqual(self.git('rev-parse', 'HEAD'), leaked)
        self.assertEqual(self.git('log', '-1', '--format=%s'), 'leaked')
        self.assertEqual(subprocess.check_output(['git', '-C', str(decoy), 'rev-parse', 'HEAD'],
                                                 text=True, env=git_environment()).strip(), head_before)
        self.assertEqual(subprocess.check_output(['git', '-C', str(decoy), 'log', '-1', '--format=%s'],
                                                 text=True, env=git_environment()).strip(), 'decoy baseline')
        self.assertEqual((decoy / '.git' / 'config').read_text(), config_before)
        self.assertEqual(Path(self.git('config', 'core.hooksPath')).resolve(),
                         (self.repo / '.missing-hooks').resolve())

    def fragment(self, name, value):
        (self.fragment_dir / (name + '.json')).write_text(json.dumps(value))

    def test_uses_each_actual_package_source_and_only_applicable_fragments(self):
        self.fragment('shared-controls', note_change('修复暂停后继续播放。', ['all']))
        phone_source = self.commit('shared controls')
        self.fragment('car-short-screen', note_change('改善车机矮屏布局。', ['android-large', 'android-large-armv7']))
        self.fragment('maintenance', note_change('扩充测试。', ['all'], kind='internal', pr=25))
        car_source = self.commit('car-only layout and tests')
        self.fragment('too-late', note_change('未来新增。', ['all']))
        self.commit('after the built source')
        previous = dict(version='0.4.6', platforms=[
            dict(id='android', sourceCommit=self.base, build=3),
            dict(id='android-large', sourceCommit=phone_source, build=3),
            dict(id='android-large-armv7', sourceCommit=self.base, build=3),
        ])
        targets = {'android': (4, phone_source), 'android-large': (4, car_source), 'android-large-armv7': (4, car_source)}
        changes = collect_changes(targets, previous, self.repo)
        self.assertEqual([note['id'] for note in changes['android']], ['shared-controls'])
        self.assertEqual([note['id'] for note in changes['android-large']], ['car-short-screen', 'maintenance'])
        self.assertEqual([note['id'] for note in changes['android-large-armv7']], ['car-short-screen', 'maintenance', 'shared-controls'])
        groups = app_note_groups('0.4.6', targets, changes, previous)
        self.assertEqual(len(groups), 3)
        self.assertEqual({note['id'] for group in groups for note in group['changes']}, {'shared-controls', 'car-short-screen'})
        validate_note_history(groups, [], {p: 4 for p in targets}, '0.4.6')

    def test_generates_all_channel_text_with_same_build_replace_and_manual_history(self):
        self.fragment('display-lyrics', note_change('改善歌词显示。', ['all'], detail='纠正首行位置。', pr=26))
        self.fragment('ci', note_change('扩充构建校验。', ['all'], kind='internal'))
        source = self.commit('changelog')
        previous = dict(version='0.4.6', platforms=[dict(id='android', sourceCommit=self.base, build=4)],
                        history=[dict(version='0.4.6', changes=['旧版说明。'])],
                        updateNotes=[note_group('0.4.6', {'android': 4}, 'prior')])
        candidate = copy.deepcopy(previous)
        notes = generate_changelog(candidate, previous, '0.4.6', 'android-republish', {'android': (4, source)}, repo=self.repo)
        self.assertIn('https://github.com/licpp/BiliMusic-Desktop/pull/26', notes)
        self.assertIn('纠正首行位置。', notes)
        self.assertIn('扩充构建校验。', notes)
        self.assertEqual(candidate['history'][0]['changes'], ['改善歌词显示。', '旧版说明。'])
        self.assertEqual(candidate['updateNotes'], previous['updateNotes'])

        for platform, data in [('android', previous['platforms'][0]), ('ohos', {'id': 'ohos'})]:
            previous['platforms'] = [data]
            candidate = dict(history=[dict(version='0.4.5', changes=['过期的本地模板。'])])
            generate_changelog(candidate, previous, '0.4.7', 'stable', {platform: (1, source)},
                               repo=self.repo, fallback_base=self.base)
            self.assertEqual(candidate['history'][0]['version'], '0.4.7')
            self.assertEqual(candidate['history'][0]['changes'], ['改善歌词显示。'])
            self.assertEqual(candidate['history'][1:], previous['history'])
            self.assertEqual(candidate['updateNotes'][0]['builds'], {platform: 1})
            self.assertEqual(candidate['updateNotes'][1:], previous['updateNotes'])

    def test_prepares_universal_car_patch_with_website_notes_and_rejects_scope_changes(self):
        self.fragment('car-display', note_change('修复车机设置排版。', ['android-large', 'android-large-armv7']))
        source = self.commit('car settings')
        work = self.repo / 'build-output'
        work.mkdir()
        version = '0.5.1'
        name = f'BiliMusic_{version}_Android_LargeScreen_universal.apk'
        data = b'test universal car package'
        (work / name).write_bytes(data)
        package = dict(platform='Android Large Screen', architecture='universal', file=name, source=source,
                       version=version, build=4, bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        for filename in ['THIRD_PARTY_NOTICES.md', 'qrc-codec-MIT.txt']:
            (work / filename).write_text('fixture')
        (work / 'THIRD_PARTY_LICENSES-Android-Large-Screen.json').write_text(json.dumps(dict(version=version, sourceCommit=source)))
        (work / 'build-info.json').write_text(json.dumps(dict(version=version, source=source, validation={}, platforms=[package])))
        old_group = note_group(version, {'android': 3}, 'phone-build-3')
        previous = dict(version=version, history=[dict(version=version, changes=['旧版。'])], updateNotes=[old_group], platforms=[
            dict(id=platform, build=3, version=version, file=f'{platform}.apk', channels=[{'id': 'gitee'}, {'id': 'github'}],
                 status='available', sha256='c' * 64, sourceCommit=self.base)
            for platform in ('android', 'android-large', 'android-large-armv7', 'linux-arm64-appimage', 'linux-arm64-deb')
        ])
        bundle = prepare(work, {}, None, self.repo / 'staged', 'car-build-4', previous,
                         dict(version=version, platforms={}), changelog_repo=self.repo)
        plan = validate_bundle(bundle, Mock())
        self.assertEqual(plan['manifest']['platforms'][0], previous['platforms'][0])
        self.assertEqual(plan['manifest']['platforms'][-2:], previous['platforms'][-2:])
        self.assertEqual(plan['manifest']['history'][0]['changes'], ['修复车机设置排版。', '旧版。'])
        new_group = plan['manifest']['updateNotes'][0]
        self.assertEqual(new_group['builds'], {'android-large': 4, 'android-large-armv7': 4})
        self.assertEqual(plan['manifest']['updateNotes'][1], old_group)
        self.assertTrue(plan['appendChangelog'])
        package_file = bundle / 'candidate-releases.json'
        new_group['builds']['android'] = 4
        package_file.write_text(json.dumps(plan['manifest']))
        with self.assertRaisesRegex(ValueError, 'unpublished build or platform'):
            validate_bundle(bundle, Mock())

    def test_new_full_release_builds_fresh_manifests_and_preserves_published_assets(self):
        self.fragment('theme-colors', note_change('统一社区主题配色。', ['all']))
        source = self.commit('theme colors')
        version, old_version = '0.5.2', '0.5.1'
        patched = self.repo / 'fragments'
        targets = tuple(TARGETS)
        ids = [key for target in targets for key in target_package_ids(target)]
        previous = dict(version=old_version, releaseNotes='https://example.test/v0.5.1',
                        history=[dict(version=old_version, changes=['旧版。'])],
                        updateNotes=[note_group(old_version, {
                            'android': 4, 'linux-arm64-appimage': 4, 'linux-arm64-deb': 4
                        }, 'old-fix')], platforms=[
            dict(id=key, build=4, file=f'BiliMusic_{old_version}_{key}.apk', sourceCommit=self.base,
                 status='available', channels=[{'id': 'github'}, {'id': 'gitee'}]) for key in [*ids, "linux-arm64-appimage", "linux-arm64-deb"]
        ])
        public_key = base64.b64decode(base64.b64decode(KEY.read_text().strip()).decode().splitlines()[1])
        signature_record = base64.b64encode(public_key[:10] + bytes(64)).decode()
        signature = base64.b64encode(f'untrusted comment: test fixture\n{signature_record}\n'.encode()).decode()
        native_inputs = self.repo / 'native-inputs'
        native_inputs.mkdir()
        ios_commands = ['play', 'control', 'snapshot', 'queue', 'register_listener', 'remove_listener']
        for target, (platform, arch, _, installers) in TARGETS.items():
            fragment = patched / ('patch-' + target)
            fragment.mkdir(parents=True)
            packages = []
            for key, suffix in installers.items():
                name = f'BiliMusic_{version}_{suffix}'
                path = fragment / name
                path.write_bytes(name.encode())
                package = dict(platform=platform, architecture=arch, file=name, source=source, version=version,
                               build=1, bytes=path.stat().st_size, sha256=digest(path))
                notice = fragment / f'THIRD_PARTY_LICENSES-{key}.json'
                notice.write_text(json.dumps(dict(version=version, sourceCommit=source)))
                if target == 'ios':
                    path = path.rename(native_inputs / name)
                    notice = notice.rename(native_inputs / notice.name)
                    fragment.rmdir()

                    def write_ios_acl(*args):
                        Path(args[-1]).write_text(json.dumps({**{k: package[k] for k in ('version', 'build', 'source', 'sha256')},
                                                             'mainCapability': True, 'commands': ios_commands}))

                    with patch('release_build.native_output', return_value=path), \
                            patch('release_build.verify_native') as native_check, \
                            patch('release_build.run', side_effect=write_ios_acl) as acl_check:
                        package_target(target, version, 1, source, fragment, notice)
                    native_check.assert_called_once()
                    acl_check.assert_called_once()
                if platform == 'macOS':
                    ota = path.with_suffix('.app.tar.gz')
                    with tarfile.open(ota, 'w:gz') as tar:
                        metadata = plistlib.dumps({'CFBundleIdentifier': 'app.resonance.desktop',
                                                   'CFBundleShortVersionString': version,
                                                   'CFBundleVersion': apple_build(version, 1)})
                        info = tarfile.TarInfo('BiliMusic.app/Contents/Info.plist')
                        info.size = len(metadata)
                        tar.addfile(info, io.BytesIO(metadata))
                    Path(str(ota) + '.sig').write_text(signature)
                if platform == 'Windows':
                    Path(str(path) + '.sig').write_text(signature)
                packages.append(package)
            if target != 'ios':
                (fragment / 'build-info.json').write_text(json.dumps(dict(target=target, version=version, source=source, platforms=packages)))

        aggregate = self.repo / 'packages'
        with patch('release_patch.checked_android_signature') as certificate_check, \
                patch('release_patch.subprocess.check_output', return_value='2026-12-03T00:00:00+00:00\n'):
            collect_artifacts(patched, aggregate, targets, version, 1, source)
        self.assertEqual(certificate_check.call_count, 2)
        old_updater = dict(version=old_version, platforms={'darwin-aarch64': {'url': 'stale'}})
        bundle = prepare(aggregate, previous, None, self.repo / 'candidate', 'build1-all', previous,
                         old_updater, changelog_repo=self.repo)
        verify = Mock()
        plan = validate_bundle(bundle, verify)
        self.assertEqual(verify.call_count, 10)
        self.assertEqual(plan['tag'], 'v0.5.2')
        self.assertNotIn('previousUpdater', plan)
        self.assertEqual(len(targets), 9)
        self.assertEqual({p['id'] for p in plan['manifest']['platforms']}, set(ids))
        self.assertEqual(len(plan['manifest']['platforms']), 11)
        self.assertEqual(len(plan['previous']['platforms']), 13)
        self.assertEqual(len(previous['platforms']), 13)
        self.assertEqual(plan['manifest']['releaseNotes'], 'https://github.com/licpp/BiliMusic-Desktop/releases/tag/v0.5.2')
        self.assertEqual(plan['manifest']['history'][0]['version'], version)
        self.assertEqual(plan['manifest']['history'][0]['changes'], ['统一社区主题配色。'])
        self.assertEqual(plan['manifest']['updateNotes'][0]['builds'], dict.fromkeys(ids, 1))
        self.assertEqual(plan['manifest']['updateNotes'][1:], previous['updateNotes'])
        self.assertEqual(set(plan['updater']['platforms']), set(UPDATER_TARGETS.values()))
        self.assertTrue(all('/v0.5.2/' in entry['url'] and entry['build'] == 1 for entry in plan['updater']['platforms'].values()))
        self.assertIn('ios-bridge-acl.json', {asset['name'] for asset in plan['assets']})
        self.assertEqual({p['build'] for p in plan['manifest']['platforms']}, {1})
        build = json.loads((bundle / 'build-info.json').read_text())
        retired = [p for p in previous['platforms'] if p['id'].startswith('linux-arm64-')]
        with self.assertRaisesRegex(ValueError, 'cannot include retired release platforms'):
            validate_release_scope(build, {**plan['manifest'], 'platforms': [*plan['manifest']['platforms'], *retired]}, previous)
        build['platforms'] = [package for package in build['platforms'] if package['platform'] != 'HarmonyOS NEXT']
        with self.assertRaisesRegex(ValueError, 'all 11 release entries'):
            validate_release_scope(build, plan['manifest'], previous)
        acl = bundle / 'ios-bridge-acl.json'
        acl.write_text(json.dumps(dict(json.loads(acl.read_text()), sha256='0' * 64)))
        with self.assertRaisesRegex(ValueError, 'ACL report does not match'):
            validate_bundle(bundle, Mock())

        plan.update(repos={'github': 'licpp/BiliMusic-Desktop'})
        downloads = release_downloads(plan)
        self.assertEqual(len(downloads), 12)
        self.assertTrue(all(d['changed'] for d in downloads.values()))
        for url, entry in downloads.items():
            self.assertTrue(url.startswith('https://github.com/licpp/BiliMusic-Desktop/releases/download/'))
            self.assertEqual(entry['platform']['cnbUrl'].split('/download/')[1], url.split('/download/')[1])
        self.assertFalse(any(c['id'] == 'gitee' for p in plan['manifest']['platforms'] for c in p['channels']))
        publisher = Publisher(plan, {}, self.repo / 'publish')
        publisher.api = Mock(side_effect=[ApiError('github', 'GET', '/releases/tags/v0.5.2', 404),
                                          {'sha': source}, ApiError('github', 'GET', '/commits/v0.5.2', 404),
                                          {'id': 1, 'tag_name': 'v0.5.2', 'prerelease': True}, {'sha': source}])
        publisher.release('github')
        self.assertEqual(publisher.api.call_args_list[3].args[3]['target_commitish'], source)

    def test_release_note_validation_only_evicts_the_bounded_oldest_suffix(self):
        version = '0.4.6'
        earlier = [note_group(version, {'android': n}, f'older-{n}') for n in range(MAX_NOTE_GROUPS, 0, -1)]
        latest = note_group(version, {'android': MAX_NOTE_GROUPS + 1}, 'latest')
        history = bound_notes([latest, *earlier])
        self.assertEqual(len(history), MAX_NOTE_GROUPS)
        validate_note_history(history, earlier, latest['builds'], version)
        with self.assertRaisesRegex(ValueError, 'must be preserved'):
            validate_note_history([latest, *history[2:]], earlier, latest['builds'], version)
        with self.assertRaisesRegex(ValueError, 'platform'):
            validate_note_history([latest, *earlier[:-1]], earlier, {}, version)

    def test_rejects_malformed_fragments_and_preserves_release_body_when_resumed(self):
        for fragment in (
            note_change('第一行\n第二行', ['all']), note_change('无效平台', ['typo']),
            note_change('无效范围', ['all', 'android']), note_change('无效类别', ['all'], kind='typo'),
        ):
            with self.assertRaises(ValueError):
                parse_fragment('sample.json', json.dumps(fragment))
        plan = dict(version='0.4.6', revision='car-build-4', notes='# BiliMusic 0.4.6\n\n## 车机补丁\n- 修复。', appendChangelog=True)
        earlier = '# BiliMusic 0.4.6\n\n## 首次发布\n- 新增功能。'
        merged = release_description(plan, earlier, '\n许可说明。\n')
        self.assertIn('## 首次发布', merged)
        self.assertIn('## 车机补丁', merged)
        self.assertIn('许可说明。', merged)
        self.assertEqual(merged.count('# BiliMusic 0.4.6'), 1)
        self.assertEqual(release_description(plan, merged, '\n许可说明。\n'), merged)
