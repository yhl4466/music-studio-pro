import json
import sys
import threading
import time
from pathlib import Path
import numpy as np
import soundfile as sf
import mido

ROOT = Path(__file__).resolve().parents[4]
SERVICE_DIR = ROOT / 'server' / 'ai' / 'mt3'
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))


def make_midi(path, name='Fake Voice'):
    mid = mido.MidiFile(type=1, ticks_per_beat=480)
    tr = mido.MidiTrack(); mid.tracks.append(tr)
    tr.append(mido.MetaMessage('track_name', name=name, time=0))
    tr.append(mido.MetaMessage('set_tempo', tempo=500000, time=0))
    tr.append(mido.Message('program_change', program=0, channel=0, time=0))
    tr.append(mido.Message('note_on', note=60, velocity=80, channel=0, time=0))
    tr.append(mido.Message('note_off', note=60, velocity=0, channel=0, time=480))
    tr.append(mido.MetaMessage('end_of_track', time=0))
    mid.save(str(path))
    return str(path)


def make_wav(path, seconds=1.0, sr=44100, freq=220.0):
    n = max(1, int(seconds * sr))
    t = np.arange(n, dtype=np.float32) / sr
    data = (0.2 * np.sin(2 * np.pi * freq * t)).astype(np.float32)
    sf.write(str(path), data, sr, subtype='PCM_16')
    return str(path)


def wait_until(pred, timeout=10.0, interval=0.01, msg='condition'):
    deadline = time.time() + timeout
    while time.time() < deadline:
        v = pred()
        if v:
            return v
        time.sleep(interval)
    raise AssertionError('timeout waiting for ' + msg)


class FakeRuntime:
    """MOCK runtime used only for unit/HTTP plumbing tests. Real end-to-end tests use runtime.YourMT3Runtime separately."""
    def __init__(self, midi_path, runtime_dir):
        self.midi_path = str(midi_path)
        self.runtime_dir = str(runtime_dir)
        self.precision = '32'
        self.loaded = False
        self.hold = None
        self.inference_started = threading.Event()
        self._lock = threading.Lock()
        self.calls = []
        self.load_calls = 0
        self.unload_calls = 0
        self.concurrent = 0
        self.max_concurrent = 0

    def status(self):
        return {'loaded': self.loaded, 'source_revision': 'fake-revision', 'precision': '32', 'checkpoint_sha256': 'fake-sha'}

    def load(self):
        self.load_calls += 1
        self.loaded = True
        return {'source_revision': 'fake-revision', 'precision': '32', 'phases': {'load_total_ms': 1.0}}

    def unload(self):
        self.unload_calls += 1
        self.loaded = False
        return {'unloaded': True, 'was_loaded': True, 'model_ref_released': True}

    def transcribe(self, audio_path, track_name='x', progress_cb=None, cancel_check=None):
        with self._lock:
            self.concurrent += 1
            self.max_concurrent = max(self.max_concurrent, self.concurrent)
            self.calls.append({'audio': str(audio_path), 'track': track_name, 'time': time.time()})
            self.inference_started.set()
        try:
            if progress_cb:
                progress_cb('inference', 0.5, {'segments': 1, 'totalSegments': 1, 'completedSegments': 1, 'batches': 1, 'stageLabel': '分段推理 1/1 段'})
            if self.hold is not None:
                self.hold.wait(timeout=10)
            if cancel_check and cancel_check():
                from runtime import Mt3RuntimeError
                raise Mt3RuntimeError('cancelled', 'fake cancellation at segment boundary')
        finally:
            with self._lock:
                self.concurrent -= 1
        return {
            'midi_path': self.midi_path, 'inference_ms': 1.0,
            'audio_info': {'sample_rate': 44100, 'channels': 1, 'frames': 44100, 'duration_sec': 1.0},
            'segments': 1, 'estimated_segments': 1, 'segment_sec': 2.0479375, 'batches': 1, 'batch_size': 8,
            'timings': {'preprocess_ms': 0.1, 'inference_ms': 0.8, 'merge_post_ms': 0.1},
            'resample_calls': [], 'model_version': 'fake-revision',
        }
