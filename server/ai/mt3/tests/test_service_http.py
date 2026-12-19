import io
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from fastapi.testclient import TestClient

from helpers import ROOT, SERVICE_DIR, FakeRuntime, make_midi, make_wav, wait_until
sys.path.insert(0, str(SERVICE_DIR))
from service import ModelService, ServiceConfig, create_app


class ServiceHttpBase(unittest.TestCase):
    def setUp(self):
        rt = ROOT / 'models' / 'yourmt3plus' / 'runtime'
        rt.mkdir(parents=True, exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=str(rt))
        self.midi = make_midi(Path(self.tmp.name) / 'fake.mid')
        self.wav1 = make_wav(Path(self.tmp.name) / 'one.wav', seconds=1.0)
        self.wav3 = make_wav(Path(self.tmp.name) / 'three.wav', seconds=3.0)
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
                    shutdown_wait_sec=5, max_queue=4, max_audio_sec=30)
        base.update(cfg)
        svc = ModelService(self.runtime, ServiceConfig(**base))
        self.services.append(svc)
        return svc

    def upload(self, client, path, filename='audio.wav', options='{}'):
        with open(path, 'rb') as fh:
            return client.post('/v1/tasks', files={'audio': (filename, fh, 'audio/wav')},
                               data={'type': 'transcribe', 'model': 'yourmt3plus', 'options': options})

    def poll(self, client, tid, target=('completed', 'failed', 'cancelled'), timeout=10):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            r = client.get('/v1/tasks/' + tid)
            self.assertEqual(r.status_code, 200, r.text)
            last = r.json()
            if last['state'] in target:
                return last
            time.sleep(0.02)
        self.fail('task not terminal: ' + str(last))


class ServiceHttpTests(ServiceHttpBase):
    def test_health_lazy_and_model_lifecycle(self):
        svc = self.make_service()
        with TestClient(create_app(service=svc)) as c:
            h = c.get('/health').json()
            self.assertTrue(h['ok'])
            self.assertFalse(h['loaded'])
            self.assertEqual(h['models'][0]['id'], 'yourmt3plus')
            r = self.upload(c, self.wav1)
            self.assertEqual(r.status_code, 409, r.text)
            self.assertEqual(r.json()['code'], 'model-not-loaded')
            self.assertTrue(r.json()['error'])
            r = c.post('/v1/models/yourmt3plus/load')
            self.assertEqual(r.status_code, 200, r.text)
            self.assertTrue(r.json()['ok'])
            self.assertEqual(self.runtime.load_calls, 1)
            h = c.get('/health').json()
            self.assertTrue(h['loaded'])
            self.assertEqual(h['models'][0]['state'], 'ready')
            r = c.post('/v1/models/yourmt3plus/load')
            self.assertEqual(r.status_code, 200)
            self.assertTrue(r.json()['alreadyLoaded'])
            self.assertEqual(self.runtime.load_calls, 1)
            r = c.get('/v1/models/yourmt3plus')
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json()['id'], 'yourmt3plus')
            r = c.post('/v1/models/yourmt3plus/unload')
            self.assertEqual(r.status_code, 200, r.text)
            self.assertTrue(r.json()['wasLoaded'])
            self.assertEqual(self.runtime.unload_calls, 1)
            self.assertFalse(c.get('/health').json()['loaded'])

    def test_upload_task_result_and_result_endpoint(self):
        svc = self.make_service()
        with TestClient(create_app(service=svc)) as c:
            self.assertEqual(c.post('/v1/models/yourmt3plus/load').status_code, 200)
            r = self.upload(c, self.wav1, options='{"sampleRate":22050}')
            self.assertEqual(r.status_code, 200, r.text)
            sub = r.json(); tid = sub.get('taskId')
            self.assertTrue(tid)
            self.assertTrue(sub['ok'])
            self.assertEqual(sub['state'], 'queued')
            st = self.poll(c, tid)
            self.assertEqual(st['state'], 'completed', st)
            self.assertEqual(st['progress'], 1.0)
            self.assertIn('result', st)
            ir = st['result']
            self.assertEqual(ir['version'], 2)
            self.assertEqual(len(ir['tracks']), 1)
            self.assertEqual(ir['tracks'][0]['name'], 'Fake Voice')
            self.assertTrue(st['metrics']['before'])
            self.assertTrue(st['metrics']['after'])
            self.assertTrue(st['metrics']['after_inference'])
            self.assertEqual(st['metrics']['audio_info']['sample_rate'], 44100)
            rr = c.get('/v1/tasks/' + tid + '/result')
            self.assertEqual(rr.status_code, 200)
            self.assertEqual(rr.json()['result']['version'], 2)
            # session auth is not required; CORS must allow browser UI
            cr = c.get('/health', headers={'Origin': 'http://127.0.0.1:8098'})
            self.assertEqual(cr.headers.get('access-control-allow-origin'), '*')

    def test_errors_audio_duration_format_options_unknown(self):
        svc = self.make_service(max_audio_sec=1.5)
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r = self.upload(c, self.wav1, options='not-json')
            self.assertEqual(r.status_code, 400)
            self.assertEqual(r.json()['code'], 'invalid-options')
            self.assertIn('error', r.json())
            # too long (3s > 1.5s)
            r = self.upload(c, self.wav3)
            self.assertEqual(r.status_code, 413, r.text)
            self.assertEqual(r.json()['code'], 'audio-too-long')
            self.assertIn('error', r.json())
            # unsupported bytes
            bad = Path(self.tmp.name) / 'bad.wav'
            bad.write_bytes(b'not audio data')
            r = self.upload(c, str(bad))
            self.assertEqual(r.status_code, 415, r.text)
            self.assertEqual(r.json()['code'], 'audio-unsupported')
            # unknown model
            r = c.get('/v1/models/unknown')
            self.assertEqual(r.status_code, 404)
            self.assertIn('error', r.json())
            # unknown task
            r = c.get('/v1/tasks/no-such')
            self.assertEqual(r.status_code, 404)
            self.assertEqual(r.json()['code'], 'task-not-found')
            # queue empty after rejects
            self.assertEqual(svc.health()['queue'], 0)

    def test_http_queue_cancel_and_truthful_running_cancel(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service()
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r1 = self.upload(c, self.wav1)
            self.assertEqual(r1.status_code, 200, r1.text)
            t1 = r1.json()['taskId']
            wait_until(lambda: c.get('/v1/tasks/' + t1).json()['state'] == 'running', msg='t1 running')
            r2 = self.upload(c, self.wav1)
            self.assertEqual(r2.status_code, 200, r2.text)
            t2 = r2.json()['taskId']
            self.assertEqual(c.get('/v1/tasks/' + t2).json()['state'], 'queued')
            r = c.post('/v1/tasks/' + t2 + '/cancel')
            self.assertEqual(r.status_code, 200, r.text)
            self.assertTrue(r.json()['immediatelyCancelled'])
            self.assertEqual(r.json()['state'], 'cancelled')
            self.assertEqual(c.get('/v1/tasks/' + t2).json()['state'], 'cancelled')
            r = c.post('/v1/tasks/' + t1 + '/cancel')
            self.assertEqual(r.status_code, 200, r.text)
            self.assertFalse(r.json()['immediatelyCancelled'])
            self.assertEqual(r.json()['state'], 'cancelling')
            self.assertFalse(r.json()['interruptible'])
            self.assertEqual(c.post('/v1/models/yourmt3plus/unload').status_code, 409)
            self.runtime.hold.set()
            st = self.poll(c, t1, target=('cancelled',))
            self.assertEqual(st['state'], 'cancelled')
            self.assertNotIn('result', st)
            self.assertEqual(st['errorCode'], 'cancelled')
            self.assertEqual(c.get('/v1/tasks/' + t1 + '/result').status_code, 409)
            r = c.post('/v1/models/yourmt3plus/unload')
            self.assertEqual(r.status_code, 200, r.text)

    def test_queue_full_and_load_busy_errors(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service(max_queue=1)
        with TestClient(create_app(service=svc)) as c:
            c.post('/v1/models/yourmt3plus/load')
            r1 = self.upload(c, self.wav1); t1 = r1.json()['taskId']
            wait_until(lambda: c.get('/v1/tasks/' + t1).json()['state'] == 'running', msg='running')
            r2 = self.upload(c, self.wav1)
            self.assertEqual(r2.status_code, 200)
            r3 = self.upload(c, self.wav1)
            self.assertEqual(r3.status_code, 429, r3.text)
            self.assertEqual(r3.json()['code'], 'queue-full')
            self.runtime.hold.set()
            self.poll(c, t1)
            self.poll(c, r2.json()['taskId'])
            self.assertFalse(svc._shutting_down)


if __name__ == '__main__':
    unittest.main()
