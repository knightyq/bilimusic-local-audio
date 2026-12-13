import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cnb_release
import publish_release


class CnbReleaseTest(unittest.TestCase):
    def test_both_fallback_feeds_share_one_non_forced_commit(self):
        import json
        before = dict(releases={'version':'0.6.0'}, updater={'version':'0.6.0'})
        after = dict(releases={'version':'0.6.1'}, updater={'version':'0.6.1'})
        publisher = Mock(plan=dict(version='0.6.1', revision='build1-all'))
        publisher.api.side_effect = [{'object': {'sha':'parent'}}, {'tree': {'sha':'base'}},
                                     {'sha':'tree'}, {'sha':'commit'}, {}]
        with patch('publish_release.github_feeds', side_effect=[before, after]):
            publish_release.commit_feeds(publisher, before, after)
        calls = [c.args for c in publisher.api.call_args_list]
        self.assertTrue(all(c[0] == 'github' for c in calls))
        self.assertEqual({row['path']: json.loads(row['content']) for row in calls[2][3]['tree']},
                         {f'website/{key}.json': value for key, value in after.items()})
        self.assertEqual(calls[-1], ('github','/git/refs/heads/main','PATCH',{'sha':'commit','force':False}))

    def test_site_rolls_back_both_files_if_health_check_fails(self):
        import json
        import release_site
        with tempfile.TemporaryDirectory() as work:
            site = Path(work) / 'site'
            site.mkdir()
            before = {key: {'version': '0.6.0'} for key in ('releases','updater')}
            after = {key: {'version': '0.6.1'} for key in before}
            for key in before:
                release_site.replace(site / (key+'.json'), before[key])
            with patch.object(release_site, 'restart') as restart, patch.object(release_site.time,'sleep'), \
                    patch.object(release_site, 'read_api', return_value={'total': 10}):
                with self.assertRaises(RuntimeError):
                    release_site.activate(site, before, after, 'test')
                self.assertEqual(restart.call_count, 2)
                for key in before:
                    self.assertEqual(json.loads((site / (key+'.json')).read_text()), before[key])

    def test_pull_requires_digest_before_skipping_sftp(self):
        name = 'BiliMusic_new.apk'
        asset = dict(name=name, size=4, sha256=hashlib.sha256(b'good').hexdigest(),
                     cnbUrl=cnb_release.mirror_url('0.6.0', name))
        for data in [b'good', b'fake']:
            with tempfile.TemporaryDirectory() as work, patch.object(publish_release.subprocess, 'run') as run:
                (Path(work) / 'assets').mkdir()
                run.side_effect = lambda *args, **kwargs: kwargs['stdout'].write(data)
                result = publish_release.remote_release_inputs(work, 'inspect', [asset])
                self.assertEqual(result['ready'], [name] if data == b'good' else [])
