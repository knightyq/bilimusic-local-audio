import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ohos


class HarmonyReleaseOverlayTests(unittest.TestCase):
    def test_player_and_bridge_are_runtime_dependencies(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory) / 'workspace/src-tauri'
            with patch.object(ohos, 'APP', app):
                ohos.overlay()
            manifest = tomllib.loads((app / 'Cargo.toml').read_text())
        target = manifest['target']['cfg(target_env = "ohos")']['dependencies']
        runtime = manifest['dependencies'] | target
        for package in ('tauri-plugin-ohos-player', 'napi-ohos', 'napi-derive-ohos'):
            self.assertIn(package, runtime)
        self.assertNotIn('dev-dependencies', manifest)
        self.assertIn('tauri-plugin-store', runtime)
