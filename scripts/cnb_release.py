"""Publish immutable BiliMusic installer mirrors. No account credentials on public downloads."""
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = 'bilimusic-desktop/releases/-/releases'
API = 'https://api.cnb.cool/' + ROOT
PUBLIC = 'https://cnb.cool/' + ROOT + '/download/'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def mirror_url(version, name):
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version) or not re.fullmatch(r'BiliMusic_[A-Za-z0-9_.-]+', name):
        raise ValueError('Invalid CNB version or asset')
    return f'{PUBLIC}v{version}/{name}'


def publish(plan, bundle, token):
    tag = plan['tag']
    opener = urllib.request.build_opener(NoRedirect)

    def api(url, data=None):
        if not (url == API or url.startswith(API + '/')):
            raise ValueError('Unexpected CNB API host')
        request = urllib.request.Request(url, None if data is None else json.dumps(data).encode(),
            {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'Accept': 'application/json'})
        with opener.open(request, timeout=40) as response:
            return json.loads(response.read() or b'{}')

    def release():
        return api(API + '/tags/' + tag)

    try:
        current = release()
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
        current = api(API, dict(tag_name=tag, target_commitish='main', name='BiliMusic ' + plan['version'],
            body=f'[源码与更新日志](https://github.com/licpp/BiliMusic-Desktop/releases/tag/{tag})'))
    endpoint = API + '/' + str(current['id'])

    def upload(asset):
        name = asset['name']
        url = mirror_url(plan['version'], name)
        for attempt in range(4):
            try:
                row = next((a for a in release().get('assets') or [] if a['name'] == name), None)
                if not row:
                    upload = api(endpoint + '/asset-upload-url', dict(asset_name=name, size=asset['size'], overwrite=False))
                    if not upload['upload_url'].startswith('https://') or not upload['verify_url'].startswith(endpoint + '/asset-upload-confirmation/'):
                        raise ValueError('Invalid CNB upload response')
                    request = urllib.request.Request(upload['upload_url'], (bundle / name).read_bytes(),
                        method='PUT', headers={'Content-Type': 'application/octet-stream'})
                    with opener.open(request, timeout=200):
                        pass
                    api(upload['verify_url'], {})
                    row = next((a for a in release().get('assets') or [] if a['name'] == name), None)
                if not row or not row.get('hash_value'):
                    raise OSError('CNB asset not yet indexed')
                if (row['hash_algo'], row['hash_value'], row['size']) != ('sha256', asset['sha256'], asset['size']):
                    raise ValueError('CNB digest mismatch for ' + name)
                req = urllib.request.Request(url, headers={'Range': 'bytes=0-1023'})
                with urllib.request.urlopen(req, timeout=30) as response, (bundle / name).open('rb') as source:
                    if (response.status != 206 or not response.url.startswith('https://')
                            or response.headers.get('Content-Range') != f"bytes 0-1023/{asset['size']}"
                            or response.read(1025) != source.read(1024)):
                        raise OSError('CNB public download unavailable')
                print('CNB verified:', name, flush=True)
                return
            except (OSError, ValueError, KeyError) as error:
                # Never log signed upload URLs or authentication data.
                reason = getattr(error, 'code', type(error).__name__)
                if attempt == 3 or isinstance(error, ValueError):
                    raise RuntimeError(f'CNB verification failed for {name} ({reason})') from None
                time.sleep(3 * (attempt + 1))
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(upload, [a for a in plan['assets'] if a['binary']]))


def github_url(version, name):
    return f'https://github.com/licpp/BiliMusic-Desktop/releases/download/v{version}/{name}'
