import json
import zipfile
import os
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import publish_release
import release_patch


class ReleasePatchTests(unittest.TestCase):
    def setUp(self):
        self.version = '0.5.0'
        self.manifest = {'version': self.version, 'platforms': [
            {'id': 'android-large', 'build': 2}, {'id': 'android-large-armv7', 'build': 1},
            {'id': 'android', 'build': 4}, {'id': 'mac', 'build': 50}]}

    def test_reuse_binds_failed_main_run_and_exact_unexpired_targets(self):
        run = {'head_repository': {'full_name': 'licpp/BiliMusic-Desktop'}, 'head_branch': 'main',
               'path': '.github/workflows/release-publish.yml', 'event': 'workflow_dispatch',
               'conclusion': 'failure', 'head_sha': 'a' * 40}
        assets = [{'name': 'patch-ios', 'expired': False}, {'name': 'release-publication-report', 'expired': False}]

        def reuse(info, artifacts):
            with patch('release_patch.subprocess.check_output', side_effect=[
                    json.dumps(info), json.dumps({'artifacts': artifacts})]):
                return release_patch.reuse_release_source('123', ('ios',))

        self.assertEqual(reuse(run, assets), run['head_sha'])
        for field, value in [('head_branch', 'dev'), ('event', 'pull_request'), ('path', 'other.yml'),
                             ('conclusion', 'success'), ('head_repository', {'full_name': 'other/repo'}),
                             ('head_sha', 'bad')]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                reuse({**run, field: value}, assets)
        for bad in [[], [{**assets[0], 'expired': True}], [*assets, {'name': 'patch-mac', 'expired': False}]]:
            with self.subTest(artifacts=bad), self.assertRaises(ValueError):
                reuse(run, bad)
        with self.assertRaises(ValueError):
            release_patch.reuse_release_source('../bad', ('ios',))

    def test_reuse_never_relabels_an_unrelated_commit(self):
        env = {'GITHUB_ACTIONS': 'true', 'GITHUB_SHA': 'a' * 40, 'PLANNED_PACKAGE_SOURCE': 'b' * 40}
        with patch.dict(os.environ, env), patch('release_patch.source_commit', return_value='a' * 40), \
                patch('release_patch.read_json', return_value={'version': self.version}), \
                patch('release_patch.public_manifest', return_value=self.manifest), \
                patch('release_patch.subprocess.run', return_value=Mock(returncode=1)), \
                patch('release_patch.collect_artifacts') as collect, self.assertRaisesRegex(ValueError, 'previously built'):
            release_patch.main(release_patch.parse_args(['--prebuilt-dir', 'packages', '--baseline-digest', 'digest']))
        collect.assert_not_called()

    def test_presets_and_explicit_target_ids(self):
        car = ('android-large',)
        self.assertEqual(release_patch.target_ids('car'), car)
        self.assertEqual(release_patch.target_ids('android-phone'), ('android',))
        self.assertEqual(release_patch.target_ids('android-all'), ('android', *car))
        self.assertEqual(release_patch.target_ids('mac-arm64, ios, ohos'), ('mac', 'ios', 'ohos'))
        android, desktop = release_patch.matrices(release_patch.target_ids('cloud-all'))
        self.assertEqual(android, [
            {'id': 'android', 'rust': 'aarch64-linux-android'},
            {'id': 'android-large', 'rust': 'aarch64-linux-android,armv7-linux-androideabi'},
        ])
        self.assertEqual(release_patch.matrices(car), (android[1:], []))
        self.assertEqual(release_patch.package_id_set(car), {'android-large', 'android-large-armv7'})
        self.assertEqual(release_patch.package_id_set(release_patch.target_ids('android-all')),
                         {'android', 'android-large', 'android-large-armv7'})
        self.assertEqual(len(desktop), 5)
        self.assertIn({'id': 'mac', 'arch': 'arm64', 'rust': 'aarch64-apple-darwin', 'os': 'macos-15', 'bundle': 'dmg'}, desktop)
        self.assertEqual(release_patch.target_ids('ios'), ('ios',))
        self.assertEqual(release_patch.matrices(('ios', 'ohos')), ([], []))
        self.assertEqual(release_patch.target_ids('ohos'), ('ohos',))
        self.assertEqual(release_patch.target_ids('cloud-all'), release_patch.target_ids('all'))
        self.assertEqual(set(release_patch.target_ids('all')), set(release_patch.TARGETS))
        self.assertEqual(len(release_patch.package_id_set(release_patch.target_ids('all'))), 11)
        self.assertEqual(release_patch.package_id_set(release_patch.target_ids('linux')), {
            'linux-x64-appimage', 'linux-x64-deb'})
        for bad in ('', 'android,android', 'android,', 'other', 'linux-arm64'):
            with self.assertRaises(ValueError):
                release_patch.target_ids(bad)

    def test_new_version_requires_every_target_and_first_build(self):
        all_targets = release_patch.target_ids('all')
        for build in ('auto', '1'):
            self.assertEqual(release_patch.build_number(build, self.manifest, all_targets, '0.5.1'), (1, 0))
        for version in ('0.4.99', '0.05.1', '0.5.1-rc.1'):
            with self.assertRaises(ValueError):
                release_patch.build_number('auto', self.manifest, all_targets, version)
        with self.assertRaisesRegex(ValueError, 'all 9 targets'):
            release_patch.build_number('auto', self.manifest, release_patch.target_ids('ohos'), '0.5.1')
        with self.assertRaisesRegex(ValueError, 'auto or 1'):
            release_patch.build_number('2', self.manifest, all_targets, '0.5.1')

    def test_cloud_plan_binds_ohos_to_checkout_and_selects_apple_jobs(self):
        source = 'a' * 40
        with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'GITHUB_SHA': source}), \
                patch('release_patch.source_commit', return_value=source), \
                patch('release_patch.read_json', return_value={'version': '0.5.1'}), \
                patch('release_patch.public_manifest', return_value=self.manifest) as manifest, \
                tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / 'output'
            with patch.dict(os.environ, {'GITHUB_OUTPUT': str(output)}):
                args = ['--targets', 'all', '--plan-only']
                for staged in ('b' * 40, '../head', 'HEAD'):
                    with self.subTest(staged=staged), self.assertRaises(ValueError):
                        release_patch.main(release_patch.parse_args([*args, '--prebuilt-ohos', staged]))
                manifest.assert_not_called()
                release_patch.main(release_patch.parse_args(['--targets', 'cloud-all', '--plan-only']))
                values = dict(line.split('=', 1) for line in output.read_text().splitlines())
                self.assertEqual((values['ohos'], values['prebuilt_ohos']), ('true', ''))
                release_patch.main(release_patch.parse_args([*args, '--prebuilt-ohos', 'head']))
                values = dict(line.split('=', 1) for line in output.read_text().splitlines())
                self.assertEqual(values['prebuilt_ohos'], source)
                self.assertEqual(values['ohos'], 'false')
                self.assertEqual((values['ios'], values['macos_verify'], values['build'], values['current']),
                                 ('true', 'true', '1', '0'))
                self.assertEqual((values['target_count'], values['entries']), ('9', '11'))
                jobs = json.loads(values['android']) + json.loads(values['desktop'])
                self.assertNotIn('ohos', {job['id'] for job in jobs})
                current = {'version': '0.5.1', 'platforms': [{'id': 'ohos', 'build': 1}]}
                manifest.return_value = current
                release_patch.main(release_patch.parse_args(['--targets', 'ohos', '--plan-only']))
                values = dict(line.split('=', 1) for line in output.read_text().splitlines())
                self.assertEqual((values['ohos'], values['build'], values['android'], values['desktop']),
                                 ('true', '2', '[]', '[]'))

    def test_staging_path_and_files_are_validated_without_ssh(self):
        source = 'a' * 40
        version = '0.5.1'
        self.assertEqual(str(release_patch.staged_ohos_path(version, source)),
                         f'/opt/bilimusic-release-staging/{version}/{source}/patch-ohos')
        for invalid_version, invalid_source in [('../0.5.1', source), ('0.5.1/../foo', source), (version, '../' + source), (version, 'head')]:
            with self.assertRaises(ValueError):
                release_patch.staged_ohos_path(invalid_version, invalid_source)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fragment = root / 'patch-ohos'
            fragment.mkdir()
            name = next(name for name in release_patch.staged_ohos_files(version) if name.endswith('.hap'))
            package_file = fragment / name
            with zipfile.ZipFile(package_file, 'w') as archive:
                archive.writestr('module.json', json.dumps({'app': {'bundleName': 'app.bilimusic.harmony', 'versionName': version, 'versionCode': 50100}}))
                archive.writestr('libs/arm64-v8a/libbilimusic_lib.so', b'\x7fELF' + bytes(14) + bytes([183, 0]))
                archive.writestr('ets/modules.abc', bytes(1200))
            package = {'platform': 'HarmonyOS NEXT', 'architecture': 'arm64', 'file': name, 'version': version,
                       'source': source, 'build': 1, 'bytes': package_file.stat().st_size, 'sha256': release_patch.digest(package_file)}
            build = fragment / 'build-info.json'
            notice = fragment / 'THIRD_PARTY_LICENSES-ohos.json'
            publish_release.save_json(build, {'target': 'ohos', 'version': version, 'source': source, 'platforms': [package]})
            publish_release.save_json(notice, {'version': version, 'sourceCommit': source})
            release_patch.validate_staged_ohos(fragment, version, source)
            sftp = MagicMock()
            ssh = MagicMock()
            ssh.__enter__.return_value.open_sftp.return_value.__enter__.return_value = sftp
            sftp.lstat.return_value = Mock(st_mode=0o40700)
            with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'GITHUB_SHA': source}), \
                    patch('release_patch.deployment', return_value=('host', 'user', None)), \
                    patch('release_patch.publish_release.connect_release_ssh', return_value=ssh) as connect:
                args = release_patch.parse_args(['--upload-staged-target', 'ohos', '--staged-dir', str(fragment)])
                release_patch.transfer_staged_ohos(args, version, source)
                self.assertEqual(sftp.put.call_count, 3)
                temporary, destination = sftp.rename.call_args.args
                self.assertEqual(Path(temporary).parent, Path(destination).parent)
                self.assertEqual(destination, str(release_patch.staged_ohos_path(version, source)))
                sftp.listdir_attr.return_value = [
                    Mock(filename=file.name, st_mode=0o100600, st_size=file.stat().st_size)
                    for file in fragment.iterdir()
                ]
                sftp.get.side_effect = lambda remote, local: Path(local).write_bytes((fragment / Path(remote).name).read_bytes())
                fetched = root / 'download' / 'patch-ohos'
                fetch = release_patch.parse_args(['--fetch-staged-target', 'ohos', '--staged-dir', str(fetched)])
                release_patch.transfer_staged_ohos(fetch, version, source)
                self.assertEqual(sftp.get.call_count, 3)
                self.assertEqual((fetched / name).read_bytes(), package_file.read_bytes())
                with self.assertRaisesRegex(ValueError, 'already exists'):
                    release_patch.transfer_staged_ohos(fetch, version, source)
                release_patch.cleanup_staged_ohos('host', 'user', version, source)
                self.assertEqual({call.args[0] for call in sftp.remove.call_args_list},
                                 {str(Path(destination) / path.name) for path in fragment.iterdir()})
                sftp.rmdir.assert_called_once_with(destination)
                connect.reset_mock()
                publish_release.save_json(notice, {'version': version, 'sourceCommit': 'b' * 40})
                with self.assertRaisesRegex(ValueError, 'notices mismatch'):
                    release_patch.transfer_staged_ohos(args, version, source)
                connect.assert_not_called()
            notice.unlink()
            notice.symlink_to(build)
            with self.assertRaisesRegex(ValueError, 'Invalid staged HarmonyOS file'):
                release_patch.validate_staged_ohos(fragment, version, source)

    def test_fetch_and_cleanup_reject_remote_symlinks(self):
        source = 'a' * 40
        with tempfile.TemporaryDirectory() as directory:
            local = Path(directory) / 'patch-ohos'
            sftp = MagicMock()
            ssh = MagicMock()
            ssh.__enter__.return_value.open_sftp.return_value.__enter__.return_value = sftp
            sftp.lstat.return_value = Mock(st_mode=0o120777)
            with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'GITHUB_SHA': source}), \
                    patch('release_patch.deployment', return_value=('host', 'user', None)), \
                    patch('release_patch.publish_release.connect_release_ssh', return_value=ssh):
                args = release_patch.parse_args(['--fetch-staged-target', 'ohos', '--staged-dir', str(local)])
                with self.assertRaisesRegex(ValueError, 'Unsafe release staging directory'):
                    release_patch.transfer_staged_ohos(args, '0.5.1', source)
                with self.assertRaisesRegex(ValueError, 'Unsafe release staging directory'):
                    release_patch.cleanup_staged_ohos('host', 'user', '0.5.1', source)
            self.assertFalse(local.exists())
            sftp.get.assert_not_called()
            sftp.remove.assert_not_called()

    def test_auto_uses_only_selected_platforms_and_enforces_build_range(self):
        targets = release_patch.target_ids('car')
        resolve = lambda value: release_patch.build_number(value, self.manifest, targets, self.version)
        self.assertEqual(resolve('auto'), (3, 2))
        self.assertEqual(resolve('50'), (50, 2))
        for bad in ('0', '2', '51', '3.0', '03'):
            with self.assertRaises(ValueError):
                resolve(bad)
        with self.assertRaisesRegex(ValueError, 'within 1–50'):
            release_patch.build_number('auto', self.manifest, ['mac'], self.version)

    def test_car_patch_build_exceeds_both_installed_editions(self):
        for arm64, armv7 in [(1, 3), (3, 1), (3, 3)]:
            self.manifest['platforms'][0]['build'] = arm64
            self.manifest['platforms'][1]['build'] = armv7
            self.assertEqual(release_patch.build_number('auto', self.manifest, ('android-large',), self.version), (4, 3))

    def test_prebuilt_split_car_artifacts_are_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            packages = [{'platform': 'Android Large Screen', 'architecture': arch, 'file': f'{arch}.apk'}
                        for arch in ('arm64', 'armv7')]
            publish_release.save_json(root / 'build-info.json', {'platforms': packages})
            with self.assertRaisesRegex(ValueError, 'one universal APK'):
                release_patch.collect_artifacts(root, root / 'packages', ('android-large',), self.version, 4, 'a' * 40)

    def test_dry_run_uses_preflight_and_never_writes_feedback(self):
        args = release_patch.parse_args(['--dry-run', '--feedback', str(uuid.uuid4())])
        with patch('release_patch.deployment', return_value=('host.example.test', 'deploy', '/opt/site')), \
                patch('release_patch.feedback_preview', return_value={'reply': 'preview'}), \
                patch('release_patch.feedback_writeback') as feedback, \
                patch('release_patch.publish_release.local_main', return_value={"binaries": 2}) as publisher, \
                patch('release_patch.summarize'):
            release_patch.publish_patch(args, Path('bundle'))
        parsed = publisher.call_args.args[0]
        self.assertTrue(parsed.preflight_only)
        self.assertNotIn('prune_gitee_stale', vars(parsed))
        self.assertIsNone(parsed.ssh_host)
        feedback.assert_called_once_with('host.example.test', 'deploy', {'reply': 'preview'}, True)

    def test_staged_artifact_is_only_cleaned_after_a_successful_publication(self):
        staged = {'version': '0.5.1', 'source': 'a' * 40}
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(os.environ, {'GITHUB_ACTIONS': 'false'}), \
                patch('release_patch.deployment', return_value=('host', 'user', '/opt/site')), \
                patch('release_patch.cleanup_staged_ohos') as cleanup, \
                patch('release_patch.publish_release.local_main') as publish, \
                patch('release_patch.publication_summary', return_value='complete'), \
                patch('release_patch.summarize'):
            bundle = Path(directory)
            publish_release.save_json(bundle / 'staged-ohos.json', staged)
            publish.return_value = {'releaseAttachmentBytes': 10, 'additionalBytes': 10, 'projectedBytes': 20}
            release_patch.publish_patch(release_patch.parse_args(['--dry-run']), bundle)
            cleanup.assert_not_called()

            args = release_patch.parse_args([])
            publish.side_effect = RuntimeError('publication failed')
            with self.assertRaisesRegex(RuntimeError, 'publication failed'):
                release_patch.publish_patch(args, bundle)
            cleanup.assert_not_called()

            publish.side_effect = None
            publish.return_value = {'complete': staged}
            release_patch.publish_patch(args, bundle)
            cleanup.assert_called_once_with('host', 'user', staged['version'], staged['source'])

    def test_feedback_preview_uses_selected_version_and_notes(self):
        with tempfile.TemporaryDirectory() as temporary:
            bundle = Path(temporary)
            package = {'platform': 'Android Large Screen', 'architecture': 'arm64', 'build': 3}
            publish_release.save_json(bundle / 'build-info.json', {'version': self.version, 'packageRevision': 'build3-car', 'platforms': [package]})
            publish_release.save_json(bundle / 'candidate-releases.json', {'updateNotes': [
                {'version': self.version, 'builds': {'android-large': 3}, 'changes': [{'text': '修复车机播放'}]},
                {'version': self.version, 'builds': {'android': 3}, 'changes': [{'text': '手机专属'}]}]})
            feedback_id = uuid.uuid4()
            preview = release_patch.feedback_preview(bundle, feedback_id)
            self.assertEqual(preview, release_patch.feedback_preview(bundle, feedback_id))
            self.assertIn('0.5.0.3', preview['reply'])
            self.assertIn('修复车机播放', preview['reply'])
            self.assertNotIn('手机专属', preview['reply'])

    def test_feedback_transport_only_receives_dry_run_over_ssh_stdin(self):
        ssh, stdin, stdout, stderr = Mock(), Mock(), Mock(), Mock()
        ssh.exec_command.return_value = (stdin, stdout, stderr)
        stdout.read.return_value = b'{"feedback":"read-only"}'
        stdout.channel.recv_exit_status.return_value = 0
        with patch('release_patch.publish_release.connect_release_ssh', return_value=ssh):
            release_patch.feedback_writeback('host.example.test', 'deploy', {'reply': 'preview'}, True)
        self.assertIn('"dryRun": true', stdin.write.call_args.args[0])
        self.assertNotIn('preview', ssh.exec_command.call_args.args[0])
        ssh.close.assert_called_once()

    def test_deployment_env_overrides_permission_checked_local_settings(self):
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / 'deploy.json'
            config.write_text(json.dumps({'websiteSsh': 'deploy@host.example.test', 'websiteRoot': '/opt/site'}))
            config.chmod(0o600)
            self.assertEqual(release_patch.deployment({'RELEASE_SITE_ROOT': '/opt/override'}, config),
                             ('host.example.test', 'deploy', '/opt/override'))
            config.chmod(0o644)
            with self.assertRaisesRegex(ValueError, '0600'):
                release_patch.deployment({}, config)
