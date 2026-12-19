import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from helpers import ROOT, SERVICE_DIR, FakeRuntime, make_midi, wait_until
sys.path.insert(0, str(SERVICE_DIR))
import service as svcmod
from service import ModelService, ServiceConfig, ServiceError, create_app
from runtime import Mt3RuntimeError


class ServiceUnitBase(unittest.TestCase):
    def setUp(self):
        rt = ROOT / 'models' / 'yourmt3plus' / 'runtime'
        rt.mkdir(parents=True, exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=str(rt))
        self.midi = make_midi(Path(self.tmp.name) / 'fake.mid')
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


class ServiceUnitTests(ServiceUnitBase):
    def test_lazy_startup_does_not_import_or_load_model(self):
        self.assertNotIn('torch', sys.modules)
        app = create_app()
        try:
            svc = app.state.service
            h = svc.health()
            self.assertTrue(h['ok'])
            self.assertFalse(h['loaded'])
            self.assertEqual(h['models'][0]['id'], 'yourmt3plus')
            self.assertFalse(h['models'][0]['loaded'])
            self.assertNotIn('torch', sys.modules)
        finally:
            app.state.service.shutdown()

    def test_load_unload_and_requires_explicit_load(self):
        svc = self.make_service()
        with self.assertRaises(ServiceError) as cm:
            svc.submit_task('/nonexistent.wav', 'x.wav', 1.0)
        self.assertEqual(cm.exception.code, 'model-not-loaded')
        info = svc.load_model()
        self.assertTrue(info['ok'])
        self.assertEqual(self.runtime.load_calls, 1)
        self.assertTrue(svc.health()['loaded'])
        un = svc.unload_model()
        self.assertTrue(un['ok'])
        self.assertTrue(un['wasLoaded'])
        self.assertFalse(svc.health()['loaded'])
        self.assertEqual(self.runtime.unload_calls, 1)
        with self.assertRaises(ServiceError) as cm2:
            svc.submit_task('/nonexistent.wav', 'x.wav', 1.0)
        self.assertEqual(cm2.exception.code, 'model-not-loaded')

    def test_serial_queue_one_task_at_a_time_and_result_ir(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service()
        svc.load_model()
        t1 = svc.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        self.assertTrue(wait_until(lambda: svc.get_task(t1['id'])['state'] == 'running', msg='t1 running'))
        t2 = svc.submit_task('/tmp/b.wav', 'b.wav', 1.0)
        self.assertEqual(svc.get_task(t2['id'])['state'], 'queued')
        self.assertGreater(svc.get_task(t1['id'])['progress'], 0.0)
        self.runtime.hold.set()
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'completed', msg='t1 completed')
        wait_until(lambda: svc.get_task(t2['id'])['state'] == 'completed', msg='t2 completed')
        self.assertEqual(self.runtime.max_concurrent, 1)
        self.assertEqual([c['track'] for c in self.runtime.calls], ['mt3_' + t1['id'].replace('-', '_'), 'mt3_' + t2['id'].replace('-', '_')])
        r1 = svc.get_task(t1['id'])
        self.assertEqual(r1['progress'], 1.0)
        self.assertEqual(r1['result']['version'], 2)
        self.assertEqual(len(r1['result']['tracks']), 1)
        self.assertEqual(r1['result']['tracks'][0]['name'], 'Fake Voice')
        self.assertTrue(r1['metrics']['before'])
        self.assertTrue(r1['metrics']['after'])
        self.assertTrue(svc.get_task_result(t1['id'])['result'])

    def test_queue_full_rejects(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service(max_queue=1)
        svc.load_model()
        t1 = svc.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'running', msg='t1 running')
        t2 = svc.submit_task('/tmp/b.wav', 'b.wav', 1.0)
        self.assertEqual(svc.get_task(t2['id'])['state'], 'queued')
        with self.assertRaises(ServiceError) as cm:
            svc.submit_task('/tmp/c.wav', 'c.wav', 1.0)
        self.assertEqual(cm.exception.code, 'queue-full')
        self.runtime.hold.set()
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'completed', msg='t1 completed')
        wait_until(lambda: svc.get_task(t2['id'])['state'] == 'completed', msg='t2 completed')

    def test_queued_task_cancels_immediately_and_is_not_executed(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service()
        svc.load_model()
        t1 = svc.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'running', msg='t1 running')
        t2 = svc.submit_task('/tmp/b.wav', 'b.wav', 1.0)
        self.assertEqual(svc.get_task(t2['id'])['state'], 'queued')
        res = svc.cancel_task(t2['id'])
        self.assertTrue(res['ok'])
        self.assertTrue(res['immediatelyCancelled'])
        self.assertEqual(res['state'], 'cancelled')
        self.assertEqual(svc.get_task(t2['id'])['state'], 'cancelled')
        self.assertEqual(svc.get_task(t2['id'])['cancelStage'], 'queued')
        self.runtime.hold.set()
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'completed', msg='t1 completed')
        self.assertEqual(len(self.runtime.calls), 1)
        self.assertEqual(svc.get_task(t2['id'])['state'], 'cancelled')
        self.assertNotIn('result', svc.get_task(t2['id']))

    def test_running_cancel_is_truthful_not_fake_immediate(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service()
        svc.load_model()
        t1 = svc.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'running', msg='t1 running')
        self.assertTrue(self.runtime.inference_started.wait(2), 'inference did not start')
        res = svc.cancel_task(t1['id'])
        self.assertTrue(res['ok'])
        self.assertFalse(res['immediatelyCancelled'])
        self.assertFalse(res['interruptible'])
        self.assertEqual(res['state'], 'cancelling')
        self.assertTrue(res['cancelRequested'])
        self.assertIn('无法安全中断', res['note'])
        self.assertEqual(svc.get_task(t1['id'])['state'], 'cancelling')
        self.runtime.hold.set()
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'cancelled', msg='t1 cancelled after inference')
        after = svc.get_task(t1['id'])
        self.assertIn(after['cancelStage'], ('segment_boundary', 'after_inference'))
        self.assertNotIn('result', after)
        self.assertEqual(after['errorCode'], 'cancelled')

    def test_cancel_finished_and_unknown_task(self):
        svc = self.make_service()
        svc.load_model()
        t1 = svc.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'completed', msg='completed')
        res = svc.cancel_task(t1['id'])
        self.assertFalse(res['ok'])
        self.assertTrue(res['alreadyFinished'])
        self.assertEqual(res['state'], 'completed')
        with self.assertRaises(ServiceError) as cm:
            svc.cancel_task('no-such-task')
        self.assertEqual(cm.exception.code, 'task-not-found')

    def test_unload_rejected_while_task_running_then_succeeds(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service()
        svc.load_model()
        t1 = svc.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'running', msg='running')
        with self.assertRaises(ServiceError) as cm:
            svc.unload_model()
        self.assertEqual(cm.exception.code, 'engine-busy')
        self.runtime.hold.set()
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'completed', msg='completed')
        svc.unload_model()
        self.assertFalse(svc.health()['loaded'])
        svc.load_model()
        self.assertTrue(svc.health()['loaded'])
        self.assertEqual(self.runtime.load_calls, 2)

    def test_low_memory_rejects_load_and_task(self):
        svc = self.make_service(min_available_mb=10 ** 9)
        with self.assertRaises(ServiceError) as cm:
            svc.load_model()
        self.assertEqual(cm.exception.code, 'low-memory')
        self.assertEqual(self.runtime.load_calls, 0)
        svc2 = self.make_service(min_task_available_mb=10 ** 9)
        svc2.load_model()
        with self.assertRaises(ServiceError) as cm2:
            svc2.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        self.assertEqual(cm2.exception.code, 'low-memory')
        self.assertEqual(svc2.health()['queue'], 0)

    def test_shutdown_cancels_queued_waits_for_running_and_unloads(self):
        self.runtime.hold = threading.Event()
        svc = self.make_service(shutdown_wait_sec=5)
        svc.load_model()
        t1 = svc.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'running', msg='running')
        t2 = svc.submit_task('/tmp/b.wav', 'b.wav', 1.0)
        self.assertTrue(self.runtime.inference_started.wait(2))
        result_holder = {}
        th = threading.Thread(target=lambda: result_holder.setdefault('res', svc.shutdown()))
        th.start()
        wait_until(lambda: svc.get_task(t2['id'])['state'] == 'cancelled', msg='queued cancelled by shutdown')
        self.runtime.hold.set()
        th.join(timeout=10)
        self.assertFalse(th.is_alive())
        res = result_holder['res']
        self.assertFalse(res['workerAlive'])
        self.assertEqual(res['cancelledQueued'], 1)
        self.assertTrue(res['unload']['unloaded'])
        self.assertEqual(self.runtime.unload_calls, 1)
        self.assertEqual(svc.get_task(t1['id'])['state'], 'cancelled')

    def test_invalid_midi_fails_task_with_clear_error(self):
        bad = Path(self.tmp.name) / 'bad.mid'
        bad.write_bytes(b'not midi')
        self.runtime.midi_path = str(bad)
        svc = self.make_service()
        svc.load_model()
        t1 = svc.submit_task('/tmp/a.wav', 'a.wav', 1.0)
        wait_until(lambda: svc.get_task(t1['id'])['state'] == 'failed', msg='failed')
        st = svc.get_task(t1['id'])
        self.assertEqual(st['errorCode'], 'midi-parse-failed')
        self.assertIn('MIDI', st['error'])
        self.assertNotIn('result', st)

    def test_load_failure_sets_error_and_can_retry(self):
        class FailOnce(FakeRuntime):
            def __init__(self, *a, **k):
                super().__init__(*a, **k)
                self.failed = False
            def load(self):
                if not self.failed:
                    self.failed = True
                    self.load_calls += 1
                    raise Mt3RuntimeError('low-memory', 'fake load memory failure', {'x': 1})
                return super().load()
        self.runtime = FailOnce(self.midi, self.tmp.name)
        svc = self.make_service()
        with self.assertRaises(ServiceError) as cm:
            svc.load_model()
        self.assertEqual(cm.exception.code, 'low-memory')
        h = svc.health()
        self.assertFalse(h['loading'])
        self.assertFalse(h['loaded'])
        self.assertIn('fake load memory failure', h['error'])
        info = svc.load_model()
        self.assertTrue(info['ok'])
        self.assertTrue(h['loading'] is False)


if __name__ == '__main__':
    unittest.main()
