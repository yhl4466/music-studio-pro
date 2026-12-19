import math
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from fastapi.testclient import TestClient
import soundfile as sf
import numpy as np

from helpers import ROOT, SERVICE_DIR, FakeRuntime, make_midi, make_wav, wait_until
sys.path.insert(0, str(SERVICE_DIR))
from service import ModelService, ServiceConfig, create_app, MODEL_SAMPLE_RATE, MODEL_INPUT_FRAMES


class LongAudioHttpTests(unittest.TestCase):
    def setUp(self):
        rt = ROOT / 'models' / 'yourmt3plus' / 'runtime'
        rt.mkdir(parents=True, exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=str(rt))
        self.midi = make_midi(Path(self.tmp.name) / 'fake.mid')
        self.wav31 = make_wav(Path(self.tmp.name) / 'long31.wav', seconds=31.0, sr=16000)
        self.runtime = FakeRuntime(self.midi, self.tmp.name)
        self.services = []

    def tearDown(self):
        try:
            if self.runtime.hold is not None:
                self.runtime.hold.set()
        except Exception:
            pass
        for svc in self.services:
            try:
                svc.shutdown()
            except Exception:
                pass
        self.tmp.cleanup()

    def make_service(self, **cfg):
        base = dict(runtime_dir=self.tmp.name, min_available_mb=0, min_task_available_mb=0,
                    shutdown_wait_sec=5, max_queue=4, max_audio_sec=0, segment_estimate_mb=0.5,
                    track_policy='automatic')
        base.update(cfg)
        svc = ModelService(self.runtime, ServiceConfig(**base))
        self.services.append(svc)
        return svc

    def upload(self, client, path, options='{}'):
        with open(path, 'rb') as fh:
            return client.post('/v1/tasks', files={'audio': ('long31.wav', fh, 'audio/wav')},
                               data={'type': 'transcribe', 'model': 'yourmt3plus', 'options': options})

    def test_over_30_seconds_is_not_rejected_by_default(self):
        svc = self.make_service()
        expected_segments = math.ceil(31.0 * MODEL_SAMPLE_RATE / MODEL_INPUT_FRAMES)
        self.assertEqual(expected_segments, 16)
        with TestClient(create_app(service=svc)) as c:
            self.assertEqual(c.post('/v1/models/yourmt3plus/load').status_code, 200)
            r = self.upload(c, self.wav31)
            self.assertEqual(r.status_code, 200, r.text)
            sub = r.json()
            self.assertEqual(sub['estimatedSegments'], expected_segments)
            self.assertEqual(sub['durationSec'], 31.0)
            self.assertEqual(sub['trackPolicy'], 'automatic')
            tid = sub['taskId']
            for _ in range(200):
                st = c.get('/v1/tasks/' + tid).json()
                if st['state'] in ('completed', 'failed', 'cancelled'): break
                time.sleep(0.02)
            self.assertEqual(st['state'], 'completed', st)
            self.assertEqual(st['result']['version'], 2)
            self.assertIn('trackOrganization', st['result']['source'])

    def test_resource_guard_rejects_when_estimated_segments_need_memory(self):
        svc = self.make_service(min_task_available_mb=400.0, segment_estimate_mb=100000.0)
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r = self.upload(c, self.wav31)
            self.assertEqual(r.status_code, 503, r.text)
            j = r.json()
            self.assertEqual(j['code'], 'low-memory')
            self.assertIn('估计 16 段', j['error'])
            self.assertEqual(j['detail']['estimatedSegments'], 16)
            self.assertEqual(svc.health()['queue'], 0)

    def test_explicit_optional_duration_cap_still_works(self):
        svc = self.make_service(max_audio_sec=10.0)
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r = self.upload(c, self.wav31)
            self.assertEqual(r.status_code, 413, r.text)
            self.assertEqual(r.json()['code'], 'audio-too-long')
            self.assertEqual(svc.health()['queue'], 0)

    def test_invalid_track_policy_rejected_before_queue(self):
        svc = self.make_service()
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r = self.upload(c, self.wav31, options='{"trackPolicy":"bogus"}')
            self.assertEqual(r.status_code, 400, r.text)
            self.assertEqual(r.json()['code'], 'invalid-options')
            self.assertEqual(svc.health()['queue'], 0)

    def test_stem_hint_forces_single_track_and_bad_stem_is_rejected(self):
        svc = self.make_service()
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r = self.upload(c, self.wav31, options='{"stem":"vocals"}')
            self.assertEqual(r.status_code, 200, r.text)
            sub = r.json()
            self.assertEqual(sub['stem'], 'vocals')
            tid = sub['taskId']
            for _ in range(200):
                st = c.get('/v1/tasks/' + tid).json()
                if st['state'] in ('completed', 'failed', 'cancelled'): break
                time.sleep(0.02)
            self.assertEqual(st['state'], 'completed', st)
            self.assertTrue(st['result']['source']['trackOrganization']['forceSingleTrack'])
            self.assertEqual(st['result']['source']['trackOrganization']['forceStem'], 'vocals')
            self.assertEqual(len(st['result']['tracks']), 1)
            self.assertTrue(any('stem-force' in w for w in st['result'].get('warnings', [])))
            bad = self.upload(c, self.wav31, options='{"stem":"bogus"}')
            self.assertEqual(bad.status_code, 400, bad.text)
            self.assertEqual(bad.json()['code'], 'invalid-options')

    def test_stem_mode_multi_is_forwarded_and_invalid_mode_rejected(self):
        svc = self.make_service()
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r = self.upload(c, self.wav31, options='{"stem":"other","stemMode":"multi"}')
            self.assertEqual(r.status_code, 200, r.text)
            sub = r.json()
            self.assertEqual(sub['stem'], 'other')
            self.assertEqual(sub['stemMode'], 'multi')
            tid = sub['taskId']
            for _ in range(200):
                st = c.get('/v1/tasks/' + tid).json()
                if st['state'] in ('completed', 'failed', 'cancelled'): break
                time.sleep(0.02)
            self.assertEqual(st['state'], 'completed', st)
            org = st['result']['source']['trackOrganization']
            self.assertIsNone(org.get('forceStem'))
            self.assertFalse(org.get('forceSingleTrack'))
            bad = self.upload(c, self.wav31, options='{"stem":"other","stemMode":"bogus"}')
            self.assertEqual(bad.status_code, 400, bad.text)
            self.assertEqual(bad.json()['code'], 'invalid-options')

    def test_segment_boundary_cancel_of_long_task(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service()
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r = self.upload(c, self.wav31)
            self.assertEqual(r.status_code, 200, r.text)
            tid = r.json()['taskId']
            wait_until(lambda: c.get('/v1/tasks/' + tid).json()['state'] == 'running', msg='running')
            r = c.post('/v1/tasks/' + tid + '/cancel')
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json()['state'], 'cancelling')
            self.assertFalse(r.json()['immediatelyCancelled'])
            self.runtime.hold.set()
            for _ in range(200):
                st = c.get('/v1/tasks/' + tid).json()
                if st['state'] in ('completed', 'failed', 'cancelled'): break
                time.sleep(0.02)
            self.assertEqual(st['state'], 'cancelled', st)
            self.assertNotIn('result', st)
            self.assertIn(st['cancelStage'], ('segment_boundary', 'after_inference'))


if __name__ == '__main__':
    unittest.main()
