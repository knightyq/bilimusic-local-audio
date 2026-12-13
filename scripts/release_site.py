"""Executed over SSH with only the two JSON manifests and their baselines on stdin."""
import fcntl
import json
from pathlib import Path
import subprocess
import sys
import time


def read_api(name):
    url = ('https://bilimusic.cn/api/' if name in ('releases','updater') else 'https://bilimusic.cn/api/v1/') + name
    return json.loads(subprocess.check_output(['curl', '--resolve', 'bilimusic.cn:443:127.0.0.1',
                                               '-fsS', '--max-time', '10', url], timeout=15))


def restart():
    subprocess.run(['docker', 'restart', 'bilimusic-site'], check=True, timeout=90)


def replace(path, data):
    tmp = path.with_suffix('.json.publish-tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    tmp.replace(path)


def activate(site, before, after, digest):
    with (site / '.release-workflow.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        paths = {key: site / (key + '.json') for key in ('updater', 'releases')}
        current = {key: json.loads(path.read_text()) for key, path in paths.items()}
        if any(current[key] not in (before[key], after[key]) for key in paths):
            raise RuntimeError('Website changed since release planning')
        count = read_api('download-stats')['total']
        backup = site.parent / ('.bilimusic-backup-' + digest)
        backup.mkdir(mode=0o700, exist_ok=True)
        for key, path in paths.items():
            replace(backup / path.name, before[key])

        # Preserve the bridge before the first later update replaces it.
        bridge = site / 'legacy-v1.json'
        if not bridge.exists() and before['releases'].get('version') == '0.6.1' and before['releases'].get('platforms') and all(p.get('build') == 1 for p in before['releases']['platforms']):
            replace(bridge, before)

        def healthy():
            return (all(read_api(key) == after[key] for key in paths)
                    and read_api('health')['status'] == 'ok' and read_api('download-stats')['total'] >= count)

        if current == after and healthy():
            return
        try:
            for key, path in paths.items():
                replace(path, after[key])
            restart()
            for attempt in range(15):
                try:
                    if healthy():
                        return
                except (ValueError, subprocess.SubprocessError, KeyError):
                    pass
                time.sleep(1)
            raise RuntimeError('Website manifests or health check failed')
        except Exception:
            for key, path in paths.items():
                replace(path, before[key])
            restart()
            raise


if __name__ == '__main__':
    activate(Path(sys.argv[1]), **json.load(sys.stdin))
