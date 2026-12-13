#!/usr/bin/env python3
"""Isolated Harmony toolchain and source overlay; never edits the four-platform Cargo files."""
# Source-overlay/SDK compiler setup adapted from LeenHawk/tauri-harmony (MIT).
# Copyright (c) 2026 LeenHawk. See licenses/tauri-harmony-MIT.txt.
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tarfile
import time
import tomllib
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / 'artifacts/ohos'
SOURCES = BASE / 'sources'
APP = BASE / 'workspace/src-tauri'
# DevEco scales launcher images above 512 px. Reuse the shared 512 px icon.
HAP_ICON = ROOT / 'src-tauri/icons/icon.png'
PINS = json.loads((ROOT / 'platforms/ohos/toolchain-pins.json').read_text())
DEFAULT_STUDIO = Path('/Applications/DevEco-Studio.app/Contents')


def write_text(path, value):
    if not path.exists() or path.read_text() != value:
        path.write_text(value)


def run(args, **kwargs):
    subprocess.run([str(a) for a in args], check=True, **kwargs)


def fetch_source(item):
    name, pin = item
    dest = SOURCES / name
    marker = dest / '.bilimusic-revision'
    if marker.exists() and marker.read_text() == pin['revision']:
        return
    url = f"https://codeload.github.com/{pin['repository']}/tar.gz/{pin['revision']}"
    archive = BASE / f'{name}.tar.gz'
    print(f"Fetching {name} @ {pin['revision'][:12]}", flush=True)
    for attempt in range(4):
        try:
            with urllib.request.urlopen(url, timeout=120) as response, archive.open('wb') as output:
                shutil.copyfileobj(response, output)
            break
        except Exception:
            if attempt == 3:
                raise
            time.sleep(2)
    stage = SOURCES / f'{name}.unpack'
    shutil.rmtree(stage, ignore_errors=True)
    stage.mkdir(parents=True)
    with tarfile.open(archive) as source:
        source.extractall(stage, filter='data')
    checkout, = stage.iterdir()
    shutil.rmtree(dest, ignore_errors=True)
    checkout.rename(dest)
    stage.rmdir()
    marker.write_text(pin['revision'])
    archive.unlink()


def patch_sources():
    # The experimental runtime still names the old Ability git source. Keep its
    # Rust crates and packaged HAR on exactly the same pinned checkout.
    for name in ('tauri', 'wry', 'tao'):
        for manifest in (SOURCES / name).rglob('Cargo.toml'):
            text = manifest.read_text()
            for package, directory in [('openharmony-ability', 'ability'), ('openharmony-ability-derive', 'derive')]:
                path = json.dumps(str(SOURCES / 'ability/crates' / directory))
                text = re.sub(
                    rf'^{package} = .*$',
                    lambda m: re.sub(r'(?:git = "[^"]+"(?:, (?:rev|branch|tag) = "[^"]+")?|path = "[^"]+/ability/crates/(?:ability|derive)")',
                                     lambda _: f'path = {path}', m[0]),
                    text, flags=re.M)
            write_text(manifest, text)
    manifest = SOURCES / 'tauri/Cargo.toml'
    text = manifest.read_text()
    for name in ('wry', 'tao', 'cargo-mobile2'):
        text = re.sub(rf'^{name} = .*$', lambda _: f'{name} = {{ path = {json.dumps(str(SOURCES / name))} }}', text, flags=re.M)
    write_text(manifest, text)
    # cargo-mobile2 otherwise tries the IDE path first and invokes ohpm by a
    # relative name on a miss. Use the explicitly selected install instead.
    ohpm = SOURCES / 'cargo-mobile2/src/open_harmony/ohpm.rs'
    text = ohpm.read_text().replace(
        'PathBuf::from("/Applications/DevEco-Studio.app/Contents/tools/ohpm/bin/ohpm")',
        'PathBuf::from(std::env::var_os("DEVECO_HOME").unwrap_or_else(|| '
        '"/Applications/DevEco-Studio.app/Contents".into())).join("tools/ohpm/bin/ohpm")',
    )
    write_text(ohpm, text)


def link(source, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_symlink():
        dest.unlink()
    elif dest.exists():
        raise RuntimeError(f'Refusing to replace non-symlink {dest}')
    dest.symlink_to(source, target_is_directory=source.is_dir())


def overlay():
    APP.mkdir(parents=True, exist_ok=True)
    # Changes to shared Rust modules are immediately visible, without copying.
    for name in ('src', 'build.rs', 'icons'):
        link(ROOT / 'src-tauri' / name, APP / name)
    link(ROOT / 'src', APP.parent / 'src')
    link(ROOT / 'packages/plugin-sdk', APP.parent / 'packages/plugin-sdk')
    link(BASE / 'frontend', APP.parent / 'dist')
    manifest = (ROOT / 'src-tauri/Cargo.toml').read_text()
    # Preserve all common dependencies from the authoritative manifest. Platform
    # dependency tables are irrelevant to this OHOS-only overlay.
    common, rest = manifest.split('[target.', 1)
    # The shared test-only binding exporter is outside the Harmony lockfile.
    common = re.sub(r'^\[dev-dependencies\][^\n]*\n.*?(?=^\[|\Z)', '', common, flags=re.M | re.S)
    common = re.sub(r'^tauri-plugin-(dialog|notification|opener) = .*\n', '', common, flags=re.M)
    common = common.replace('features = ["macos-private-api"]', 'features = []')
    plugins = [re.search(rf'^{name} = .+$', rest, re.M) for name in ('rquickjs', 'image', 'percent-encoding')]
    if not all(plugins):
        raise RuntimeError('The shared manifest lacks dependencies of the OHOS plugin host')
    profiles = '[profile.release]' + rest.split('[profile.release]', 1)[1].split('[patch.crates-io]', 1)[0]
    # Always select the target table before adding native runtime dependencies.
    common += "\n[target.'cfg(target_env = \"ohos\")'.dependencies]\n"
    common += 'napi-ohos = { version = "1.2", features = ["tokio_rt"] }\nnapi-derive-ohos = "1.2"\n'
    common += f'tauri-plugin-ohos-player = {{ path = {json.dumps(str(ROOT / "native/ohos-player"))} }}\n'
    common += '\n'.join(dep.group() for dep in plugins) + '\n'
    common += f'wry = {{ path = {json.dumps(str(SOURCES / "wry"))} }}\n'
    patches = '\n[patch.crates-io]\n'
    for name in ('tauri', 'tauri-build', 'tauri-codegen', 'tauri-macros', 'tauri-utils', 'tauri-runtime', 'tauri-runtime-wry'):
        patches += f'{name} = {{ path = {json.dumps(str(SOURCES / "tauri/crates" / name))} }}\n'
    for name, path in [('wry', 'wry'), ('tao', 'tao'), ('openharmony-ability', 'ability/crates/ability'), ('openharmony-ability-derive', 'ability/crates/derive')]:
        patches += f'{name} = {{ path = {json.dumps(str(SOURCES / path))} }}\n'
    write_text(APP / 'Cargo.toml', common + '\n' + profiles + patches)
    lock = ROOT / 'platforms/ohos/Cargo.lock'
    if lock.exists():
        write_text(APP / 'Cargo.lock', lock.read_text())
    config = json.loads((ROOT / 'src-tauri/tauri.conf.json').read_text())
    config['build']['beforeBuildCommand'] = ''
    config['build']['beforeDevCommand'] = ''
    config['identifier'] = 'app.bilimusic.harmony'
    config['bundle']['targets'] = []
    config['app']['windows'] = [{'label': 'main', 'title': 'BiliMusic', 'width': 400, 'height': 800, 'minWidth': 0, 'minHeight': 0}]
    write_text(APP / 'tauri.conf.json', json.dumps(config, ensure_ascii=False, indent=2) + '\n')
    capability = json.loads((ROOT / 'src-tauri/capabilities/default.json').read_text())
    capability['permissions'] = [p for p in capability['permissions'] if not p.startswith('dialog:')]
    capability['permissions'].extend([
        'ohos-player:default',
        'ohos-player:allow-export-local-backup-to-directory',
        'ohos-player:allow-pick-local-backup-from-directory',
    ])
    (APP / 'capabilities').mkdir(exist_ok=True)
    write_text(APP / 'capabilities/default.json', json.dumps(capability, indent=2) + '\n')


def prepare_hap():
    project = APP / 'gen/ohos'
    if not project.exists():
        raise RuntimeError('Run ohos.py init before building')
    # Source-only HAR from the exact same Ability revision used by Rust.
    ability = BASE / 'ability-har'
    shutil.copytree(SOURCES / 'ability/package', ability, dirs_exist_ok=True)
    shutil.copytree(SOURCES / 'ability/native_ability/src/main/ets', ability / 'src/main/ets', dirs_exist_ok=True)
    shutil.copytree(SOURCES / 'ability/native_ability/src/main/resources', ability / 'src/main/resources', dirs_exist_ok=True)
    # A directory dependency is treated as a project module by the ArkTS
    # resolver. Package the upstream source HAR so normalized imports resolve
    # within the library, just like the upstream ohrs artifact command.
    archive = project / 'vendor/ability.har'
    archive.parent.mkdir(exist_ok=True)
    with tarfile.open(archive, 'w:gz') as package:
        package.add(ability, arcname='package')
    entry = project / 'entry'
    for media in (project / 'AppScope/resources/base/media', entry / 'src/main/resources/base/media'):
        shutil.copy2(HAP_ICON, media / 'app_icon.png')
    ets = entry / 'src/main/ets/entryability'
    shutil.copy2(ROOT / 'platforms/ohos/EntryAbility.ets', ets / 'EntryAbility.ets')
    shutil.copy2(ROOT / 'platforms/ohos/PluginPages.ets', ets / 'PluginPages.ets')
    shutil.copy2(ROOT / 'platforms/ohos/code-linter.json5', project / 'code-linter.json5')
    shutil.copy2(ROOT / 'native/ohos-player/ohos/PlayerPlugin.ets', ets / 'PlayerPlugin.ets')
    (ets / 'NativeQueue.ets').write_text((ROOT / 'native/ohos-player/ohos/NativeQueue.ets').read_text().replace('../../../src/domain/shuffle', './Shuffle'))
    shutil.copy2(ROOT / 'src/domain/shuffle.ts', ets / 'Shuffle.ets')
    shutil.copy2(ROOT / 'native/ohos-player/ohos/ResumePolicy.ets', ets / 'ResumePolicy.ets')
    shutil.copy2(ROOT / 'native/ohos-player/ohos/OutputGain.ets', ets / 'OutputGain.ets')
    shutil.copy2(ROOT / 'native/ohos-player/ohos/Artwork.ets', ets / 'Artwork.ets')
    shutil.copy2(ROOT / 'native/ohos-player/ohos/LocalBackup.ets', ets / 'LocalBackup.ets')
    shutil.copy2(ROOT / 'native/ohos-player/ohos/WebDAV.ets', ets / 'WebDAV.ets')
    shutil.copy2(ROOT / 'native/ohos-player/ohos/NeteaseLogin.ets', ets / 'NeteaseLogin.ets')
    native_types = entry / 'src/main/cpp/types/libbilimusic_lib'
    native_types.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / 'platforms/ohos/native.d.ts', native_types / 'Index.d.ts')
    (native_types / 'oh-package.json5').write_text(json.dumps({'name': 'libbilimusic_lib.so', 'version': '1.0.0', 'types': './Index.d.ts'}))
    (entry / 'oh-package.json5').write_text(json.dumps({'name': 'entry', 'version': '0.3.0', 'dependencies': {
        'libentry.so': 'file:./src/main/cpp/types/libentry',
        'libbilimusic_lib.so': 'file:./src/main/cpp/types/libbilimusic_lib',
        '@ohos-rs/ability': 'file:../vendor/ability.har',
    }}, indent=2))
    env, _ = sdk_env('aarch64')
    studio = Path(env['DEVECO_HOME'])
    sdk = Path(env['OHOS_HOME'])
    metadata = json.loads((sdk / 'native/oh-uni-package.json').read_text())
    api = metadata['apiVersion']
    # Huawei changed version notation starting with API 26.
    target_sdk = metadata['platformVersion'] if int(api.split('.')[0]) >= 26 else f"{metadata['platformVersion']}({api})"
    version = json.loads((ROOT / 'package.json').read_text())['version']
    native_version = tomllib.loads((ROOT / 'src-tauri/Cargo.toml').read_text())['package']['version']
    if version != native_version:
        raise RuntimeError('Frontend and native bundle versions must match')
    app_version = json.dumps({'version': version, 'code': mobile_version(version)['androidVersionCode'], 'target': target_sdk})
    json5 = studio / 'tools/hvigor/hvigor-ohos-plugin/node_modules/json5'
    run(['node', ROOT / 'scripts/ohos-manifest.mjs', json5, project, app_version], env=env)


def sdk_env(target):
    env = os.environ.copy()
    studio = Path(env.get('DEVECO_HOME') or DEFAULT_STUDIO).resolve()
    sdk = Path(env.get('OHOS_HOME') or studio / 'sdk/default/openharmony').resolve()
    if not (sdk / 'native/llvm/bin/clang').exists():
        raise RuntimeError('Set OHOS_HOME to the SDK containing native, ets and toolchains')
    env.update(DEVECO_HOME=str(studio), OHOS_HOME=str(sdk), OHOS_NDK_HOME=str(sdk), OHOS_NATIVE_HOME=str(sdk / 'native'),
               DEVECO_SDK_HOME=env.get('DEVECO_SDK_HOME') or str(sdk.parent.parent),
               JAVA_HOME=env.get('JAVA_HOME') or str(studio / 'jbr/Contents/Home'),
               VITE_BILIMUSIC_PLATFORM='ohos', CARGO_TARGET_DIR=str(BASE / 'target'))
    node_bin = studio / 'tools/node/bin'
    tool_paths = [BASE / 'tools/bin', studio / 'tools/ohpm/bin', studio / 'tools/hvigor/bin', sdk / 'toolchains']
    # Hvigor bootstraps pnpm with the npm next to the active Node executable.
    # A CLI kit may carry DevEco's Node binary without its npm installation.
    if (node_bin / 'node').is_file() and (node_bin / 'npm').is_file():
        tool_paths.insert(1, node_bin)
    env['PATH'] = os.pathsep.join(map(str, tool_paths)) + os.pathsep + env['PATH']
    arch = {'aarch64': 'aarch64', 'x86_64': 'x86_64'}[target]
    triple = f'{arch}-unknown-linux-ohos'
    wrappers = BASE / 'compilers'
    wrappers.mkdir(parents=True, exist_ok=True)
    for compiler in ('clang', 'clang++'):
        wrapper = wrappers / f'{arch}-{compiler}'
        write_text(wrapper, f'#!/bin/sh\nexec "{sdk}/native/llvm/bin/{compiler}" --target={arch}-linux-ohos --sysroot="{sdk}/native/sysroot" -D__MUSL__ "$@"\n')
        wrapper.chmod(0o755)
    underscore = triple.replace('-', '_')
    env.setdefault('LIBCLANG_PATH', str(sdk / 'native/llvm/lib'))
    env.setdefault(f'BINDGEN_EXTRA_CLANG_ARGS_{underscore}', shlex.join([
        f'--target={arch}-linux-ohos', f'--sysroot={sdk}/native/sysroot', '-D__MUSL__',
    ]))
    env.update({f'CC_{underscore}': str(wrappers / f'{arch}-clang'), f'CXX_{underscore}': str(wrappers / f'{arch}-clang++'),
                f'AR_{underscore}': str(sdk / 'native/llvm/bin/llvm-ar'), f'RANLIB_{underscore}': str(sdk / 'native/llvm/bin/llvm-ranlib'),
                f'CXXSTDLIB_{underscore}': 'c++', f'CARGO_TARGET_{underscore.upper()}_LINKER': str(wrappers / f'{arch}-clang')})
    return env, triple


def elf_loadable_sections(binary):
    """Compare runtime contents while allowing Hvigor to strip non-runtime metadata."""
    if binary[:6] != b'\x7fELF\x02\x01':
        raise RuntimeError('Expected a little-endian ELF64 native library')
    offset = struct.unpack_from('<Q', binary, 40)[0]
    stride, count, strings_index = struct.unpack_from('<HHH', binary, 58)
    sections = [struct.unpack_from('<IIQQQQIIQQ', binary, offset + i * stride) for i in range(count)]
    strings = sections[strings_index]
    names = binary[strings[4]:strings[4] + strings[5]]
    result = {}
    for name, kind, flags, address, start, size, *_ in sections:
        if flags & 2:  # SHF_ALLOC; SHT_NOBITS has no file-backed contents.
            key = names[name:names.index(0, name)].decode()
            result[key] = (kind, flags, address, size, binary[start:start + size] if kind != 8 else b'')
    if '.text' not in result:
        raise RuntimeError('Native library has no executable text section')
    return result


def mobile_version(version):
    return json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import { mobileVersion } from './scripts/mobile-version.mjs'; console.log(JSON.stringify(mobileVersion(process.argv[1])))",
        version,
    ], cwd=ROOT, text=True))


def hap_filename(version, target):
    architecture = {'aarch64': 'arm64', 'x86_64': 'x86_64'}[target]
    return f'BiliMusic_{version}_HarmonyOS_NEXT_{architecture}-unsigned.hap'


def verify_hap(target):
    abi = {'aarch64': 'arm64-v8a', 'x86_64': 'x86_64'}[target]
    machine = {'aarch64': 183, 'x86_64': 62}[target]
    hap = APP / 'gen/ohos/entry/build/default/outputs/default/entry-default-unsigned.hap'
    with zipfile.ZipFile(hap) as package:
        if package.testzip() is not None:
            raise RuntimeError('HAP ZIP integrity check failed')
        metadata = json.loads(package.read('module.json'))
        version = json.loads((ROOT / 'package.json').read_text())['version']
        expected = mobile_version(version)
        if metadata['app']['versionName'] != version or metadata['app']['versionCode'] != expected['androidVersionCode'] or metadata['app']['bundleName'] != 'app.bilimusic.harmony':
            raise RuntimeError('Unexpected HAP bundle identity/version')
        if not any(permission['name'] == 'ohos.permission.GET_NETWORK_INFO' for permission in metadata['module']['requestPermissions']):
            raise RuntimeError('HAP is missing the permission required for network status')
        if metadata['app']['icon'] != '$media:app_icon' or metadata['module']['abilities'][0]['icon'] != '$media:app_icon':
            raise RuntimeError('HAP is using a template icon')
        if package.read('resources/base/media/app_icon.png') != (HAP_ICON).read_bytes():
            raise RuntimeError('HAP icon differs from the shared application icon')
        library = f'libs/{abi}/libbilimusic_lib.so'
        binary = package.read(library)
        if binary[:4] != b'\x7fELF' or int.from_bytes(binary[18:20], 'little') != machine:
            raise RuntimeError('HAP contains the wrong native architecture')
        source = (APP / f'gen/ohos/entry/libs/{abi}/libbilimusic_lib.so').read_bytes()
        stripped = APP / f'gen/ohos/entry/build/default/intermediates/stripped_native_libs/default/{abi}/libbilimusic_lib.so'
        if binary != stripped.read_bytes() or elf_loadable_sections(binary) != elf_loadable_sections(source):
            raise RuntimeError('Packaged native runtime contents differ from the build output')
        for symbol in ('bilimusicOhosState', 'bilimusicOhosListening', 'bilimusicOhosResolve', 'bilimusicOhosDiagnostic', 'bilimusicOhosCancelResolve', 'tauriOhosPluginInitialize', 'tauriOhosPluginResponse'):
            if symbol.encode() not in binary:
                raise RuntimeError(f'Native bridge export missing: {symbol}')
        if len(package.read('ets/modules.abc')) < 1000:
            raise RuntimeError('ArkTS bytecode is missing')
    output = BASE / hap_filename(version, target)
    shutil.copy2(hap, output)
    head = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    dirty = bool(subprocess.check_output(['git', 'status', '--porcelain'], cwd=ROOT, text=True).strip())
    report = {'bundle': 'app.bilimusic.harmony', 'version': version, 'build': expected['build'], 'architecture': abi,
              'source_commit': head, 'working_tree_dirty': dirty, 'toolchain': PINS,
              'artifact': str(output), 'bytes': output.stat().st_size,
              'sha256': hashlib.sha256(output.read_bytes()).hexdigest(),
              'verified': ['zip-integrity', 'bundle-version', 'shared-icon', 'native-architecture', 'native-library-identity', 'native-bridge-exports', 'arkts-bytecode'],
              'signed': False, 'release_status': 'experimental'}
    write_text(BASE / 'build-report.json', json.dumps(report, indent=2) + '\n')
    print(f'Verified HAP: {output}', flush=True)


def main():
    if sys.version_info < (3, 12):
        raise RuntimeError('Python 3.12+ is required (macOS: /opt/homebrew/bin/python3 scripts/ohos.py ...)')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['prepare', 'tools', 'check', 'init', 'build', 'verify', 'update-lock'])
    parser.add_argument('--target', choices=['aarch64', 'x86_64'], default='aarch64')
    args = parser.parse_args()
    if args.action == 'verify':
        verify_hap(args.target)
        return
    BASE.mkdir(parents=True, exist_ok=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        list(pool.map(fetch_source, PINS.items()))
    patch_sources()
    overlay()
    env, triple = sdk_env(args.target)
    if args.action == 'prepare':
        print(APP)
        return
    run(['rustup', 'target', 'add', triple], env=env)
    if args.action == 'tools':
        # Isolated prefix: leaves the installed stable Tauri CLI untouched.
        env['CARGO_TARGET_DIR'] = str(BASE / 'tools-build')
        run(['cargo', 'install', '--path', SOURCES / 'tauri/crates/tauri-cli', '--root', BASE / 'tools', '--locked', '--no-default-features', '--features', 'native-tls'], env=env)
        run(['cargo', 'install', 'ohrs', '--version', '=1.5.0', '--locked', '--root', BASE / 'tools'], env=env)
    elif args.action == 'check':
        run(['cargo', 'check', '--locked', '--target', triple, '--lib'], cwd=APP, env=env)
    elif args.action == 'update-lock':
        run(['cargo', 'update', '--workspace'], cwd=APP, env=env)
        shutil.copy2(APP / 'Cargo.lock', ROOT / 'platforms/ohos/Cargo.lock')
    elif args.action == 'init':
        run(['cargo', 'tauri', 'ohos', 'init', '--ci', '--skip-targets-install'], cwd=APP, env=env)
        prepare_hap()
    elif args.action == 'build':
        prepare_hap()
        run(['npm', 'run', 'build', '--', '--outDir', BASE / 'frontend'], cwd=ROOT, env={**os.environ, 'VITE_BILIMUSIC_PLATFORM': 'ohos'})
        # The pinned Harmony fork and the shared frontend use different Tauri minor versions.
        run(['cargo', 'tauri', 'ohos', 'build', '--ci', '--ignore-version-mismatches',
             '--target', args.target, '--', '--locked'], cwd=APP, env=env)
        verify_hap(args.target)


if __name__ == '__main__':
    main()
