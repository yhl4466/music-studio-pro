import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / 'server' / 'ai' / 'mt3'))
from runtime import YourMT3Runtime


class RuntimeCheckpointTests(unittest.TestCase):
    def test_save_load_and_validation(self):
        base = ROOT / 'models' / 'yourmt3plus' / 'runtime'
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=str(base)) as td:
            rt = YourMT3Runtime(runtime_dir=td)
            rt.model_info = {'source_revision': 'rev-test', 'checkpoint_sha256': 'sha-test'}
            path = rt._checkpoint_path('audio-sha', 6, 16000, 32767)
            data = {
                'version': 1, 'n_items': 6, 'completed_segments': 2,
                'zipped_per_channel': [[('a',)], [('b',)]],
            }
            rt._save_checkpoint(path, data)
            self.assertTrue(path.is_file())
            cp = rt._load_checkpoint(path, 6, 2)
            self.assertIsNotNone(cp)
            self.assertEqual(cp['completed_segments'], 2)
            self.assertEqual(cp['zipped_per_channel'], data['zipped_per_channel'])
            self.assertIsNone(rt._load_checkpoint(path, 7, 2))
            self.assertIsNone(rt._load_checkpoint(path, 6, 3))
            rt._save_checkpoint(path, dict(data, completed_segments=0))
            self.assertIsNone(rt._load_checkpoint(path, 6, 2))
            rt._save_checkpoint(path, dict(data, version=2))
            self.assertIsNone(rt._load_checkpoint(path, 6, 2))

    def test_checkpoint_key_includes_model_and_audio(self):
        base = ROOT / 'models' / 'yourmt3plus' / 'runtime'
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=str(base)) as td:
            rt = YourMT3Runtime(runtime_dir=td)
            rt.model_info = {'source_revision': 'rev-a', 'checkpoint_sha256': 'sha-a'}
            p1 = rt._checkpoint_path('h1', 6, 16000, 32767)
            p2 = rt._checkpoint_path('h2', 6, 16000, 32767)
            self.assertNotEqual(p1, p2)
            rt.model_info = {'source_revision': 'rev-b', 'checkpoint_sha256': 'sha-a'}
            self.assertNotEqual(p1, rt._checkpoint_path('h1', 6, 16000, 32767))


if __name__ == '__main__':
    unittest.main()
