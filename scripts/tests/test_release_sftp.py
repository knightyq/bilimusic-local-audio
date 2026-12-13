import contextlib
import hashlib
import io
import json
import stat
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import publish_release as release


class ReleaseSFTPTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.work = self.root / 'remote'
        (self.work / 'assets').mkdir(parents=True)
        self.bundle = self.root / 'bundle'
        self.bundle.mkdir()
        part_size = patch.object(release, 'SFTP_PART_BYTES', 4)
        part_size.start()
        self.addCleanup(part_size.stop)

    def asset(self, name, data):
        (self.bundle / name).write_bytes(data)
        return {'name': name, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}

    def control(self):
        ssh = MagicMock()

        def command(cmd, **kwargs):
            status = Mock()
            status.recv_exit_status.return_value = 0
            if '--remote-input-phase' in cmd:
                phase = cmd.rsplit(' ', 1)[-1]
                stdin = io.StringIO()
                stdin.channel = Mock()

                def read():
                    assets = json.loads(stdin.getvalue())
                    return json.dumps(release.remote_release_inputs(self.work, phase, assets)).encode()

                return stdin, Mock(channel=status, read=read), Mock(read=lambda: b'')
            return Mock(), Mock(channel=status), Mock()

        ssh.exec_command.side_effect = command
        return ssh

    def test_stage_uploads_missing_parts_concurrently_and_resumes_checkpoints(self):
        kept = self.asset('kept.bin', b'already verified')
        (self.work / 'assets' / kept['name']).write_bytes(b'already verified')
        changed = self.asset('changed.bin', b'abcdefghijklmn')
        (self.work / 'assets' / changed['name']).write_bytes(b'invalid file')
        parts = self.work / 'parts' / changed['name']
        parts.mkdir(parents=True)
        (parts / '0').write_bytes(b'abcd')
        (parts / '8').write_bytes(b'shorter checkpoint overwritten')
        barrier = threading.Barrier(3)

        def upload(connect, source, destination, offset, size):
            barrier.wait(timeout=5)
            Path(destination).write_bytes(source.read_bytes()[offset:offset + size])

        with patch.object(release, 'release_input_lock', return_value=contextlib.nullcontext()), \
                patch.object(release, 'upload_release_part', side_effect=upload) as transfer:
            release.stage_inputs(self.control(), Mock(), str(self.work), self.bundle,
                                 {'assets': [kept, changed]}, False)
        self.assertCountEqual([call.args[3] for call in transfer.call_args_list], [4, 8, 12])
        self.assertEqual((self.work / 'assets' / kept['name']).read_bytes(), b'already verified')
        assembled = self.work / 'assets' / changed['name']
        self.assertEqual(assembled.read_bytes(), b'abcdefghijklmn')
        self.assertEqual(stat.S_IMODE(assembled.stat().st_mode), 0o644)
        self.assertFalse(parts.exists())

    def test_smaller_parts_repair_checkpoints_from_the_previous_part_size(self):
        asset = self.asset('update.bin', b'abcdefghijkl')
        parts = self.work / 'parts' / asset['name']
        parts.mkdir(parents=True)
        (parts / '0').write_bytes(b'abcdefgh')
        (parts / '8').write_bytes(b'ijkl')
        (parts / '4.upload-interrupted').write_bytes(b'ef')
        with patch.object(release, 'release_input_lock', return_value=contextlib.nullcontext()), \
                patch.object(release, 'upload_release_part') as transfer:
            def write_part(connect, source, destination, offset, size):
                Path(destination).write_bytes(source.read_bytes()[offset:offset + size])
            transfer.side_effect = write_part
            release.stage_inputs(self.control(), Mock(), str(self.work), self.bundle, {'assets': [asset]}, False)
        self.assertCountEqual([call.args[3] for call in transfer.call_args_list], [0, 4])
        self.assertEqual((self.work / 'assets' / asset['name']).read_bytes(), b'abcdefghijkl')

    def test_website_apks_are_readable_when_staged_or_reused(self):
        asset = self.asset('installer.apk', b'apk contents')
        source = self.work / 'assets' / asset['name']
        source.write_bytes(b'apk contents')
        source.chmod(0o600)
        site = self.root / 'site'
        site.mkdir()
        manifest = {'platforms': [{**asset, 'file': asset['name'], 'status': 'available',
                                   'channels': [{'id': 'gitee', 'url': 'https://example.com/installer.apk'}]}]}
        destination = site / 'apk-downloads' / source.name

        release.stage_website_apks(site, self.work, manifest)
        self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o644)
        self.assertEqual(destination.read_bytes(), source.read_bytes())

        destination.chmod(0o600)
        source.unlink()
        release.stage_website_apks(site, self.work, manifest)
        self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o644)

    def test_part_timeout_retries_on_a_fresh_connection(self):
        self.asset('asset.bin', b'leftdata')
        first, second = MagicMock(), MagicMock()
        connect = Mock(side_effect=[first, second])
        first_sftp = first.__enter__.return_value.open_sftp.return_value.__enter__.return_value
        second_sftp = second.__enter__.return_value.open_sftp.return_value.__enter__.return_value
        first_sftp.putfo.side_effect = TimeoutError()
        second_sftp.putfo.side_effect = lambda stream, _, **kwargs: self.assertEqual(stream.read(), b'data')
        paramiko = Mock(SSHException=type('SSHException', (Exception,), {}))
        with patch.dict(sys.modules, {'paramiko': paramiko}), patch.object(release.time, 'sleep'):
            release.upload_release_part(connect, self.bundle / 'asset.bin', '/stage/4', 4, 4)
        self.assertEqual(connect.call_count, 2)
        first_sftp.posix_rename.assert_not_called()
        temporary = second_sftp.putfo.call_args.args[1]
        second_sftp.get_channel.return_value.settimeout.assert_called_once_with(release.SFTP_IDLE_TIMEOUT)
        second_sftp.posix_rename.assert_called_once_with(temporary, '/stage/4')

    def test_part_deadline_interrupts_a_stalled_sftp_handshake(self):
        self.asset('asset.bin', b'data')
        first, second = MagicMock(), MagicMock()
        stalled = first.__enter__.return_value
        transport_socket = stalled.get_transport.return_value.sock
        aborted = threading.Event()
        transport_socket.shutdown.side_effect = lambda _: aborted.set()

        def handshake():
            self.assertTrue(aborted.wait(timeout=3))
            raise EOFError()

        stalled.open_sftp.side_effect = handshake
        paramiko = Mock(SSHException=type('SSHException', (Exception,), {}))
        with patch.dict(sys.modules, {'paramiko': paramiko}), patch.object(release.time, 'sleep'), \
                patch.object(release, 'SFTP_PART_TIMEOUT', 0.01):
            release.upload_release_part(Mock(side_effect=[first, second]), self.bundle / 'asset.bin', '/stage/0', 0, 4)
        transport_socket.shutdown.assert_called_once()
        second.__enter__.return_value.open_sftp.assert_called_once()

    def test_sha256_mismatch_never_replaces_destination_and_invalidates_checkpoints(self):
        asset = self.asset('asset.bin', b'abcdwxyz')
        original = self.work / 'assets' / asset['name']
        original.write_bytes(b'old copy')
        release.remote_release_inputs(self.work, 'inspect', [asset])
        parts = self.work / 'parts' / asset['name']
        (parts / '0').write_bytes(b'abcd')
        (parts / '4').write_bytes(b'wxYz')
        with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
            release.remote_release_inputs(self.work, 'assemble', [asset])
        self.assertEqual(original.read_bytes(), b'old copy')
        self.assertFalse(parts.exists())
        self.assertEqual(list(original.parent.iterdir()), [original])
