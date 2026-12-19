#!/usr/bin/env python
"""Real YourMT3+ long-audio service test (real checkpoint, real CPU, real HTTP).

Builds 31s and 60s test sounds by tiling the tracked vocadito test assets (no synthesized/mock model),
starts the FastAPI/Uvicorn service in-process on loopback, loads the real model, then runs each
audio through POST /v1/tasks and records real progress, timings, memory, MIDI and validated Event IR.
Writes results to server/ai/mt3/results/real_long_e2e_result.json.
"""
import argparse
import json
import math
import os
import shutil
import sys
import threading
import time
from pathlib import Path

import httpx
import numpy as np
import psutil
import soundfile as sf
import uvicorn

HERE = Path(__file__).resolve().parent
SERVICE_DIR = HERE.parent
ROOT = HERE.parents[3]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))
from runtime import YourMT3Runtime, DEFAULT_CHECKPOINT, DEFAULT_RUNTIME, DEFAULT_MANIFEST
from service import ModelService, ServiceConfig, create_app, MODEL_ID, MODEL_SAMPLE_RATE, MODEL_INPUT_FRAMES


def mb(n):
    return round(float(n) / (1024 * 1024), 1)


def memory():
    vm = psutil.virtual_memory(); p = psutil.Process().memory_info()
    return {'system_total_mb': mb(vm.total), 'system_available_mb': mb(vm.available), 'process_rss_mb': mb(p.rss),
            'process_peak_working_set_mb': mb(getattr(p, 'peak_wset', 0) or p.rss)}


def make_long_audio(path, seconds):
    a, sr = sf.read(str(ROOT / 'test/audio-transcribe/assets/vocadito_10.wav'), always_2d=True, dtype='float32')
    b, sr2 = sf.read(str(ROOT / 'test/audio-transcribe/assets/vocadito_14.wav'), always_2d=True, dtype='float32')
    if sr2 != sr:
        raise RuntimeError('test assets sample rate mismatch')
    if a.shape[1] > 1: a = a.mean(axis=1, keepdims=True)
    if b.shape[1] > 1: b = b.mean(axis=1, keepdims=True)
    units = [a, b, a, b, a, b, a, b]
    out = np.concatenate(units, axis=0)
    n = int(round(seconds * sr))
    if len(out) < n:
        out = np.tile(out, (int(math.ceil(n / len(out))), 1))
    out = out[:n]
    sf.write(str(path), out, sr, subtype='PCM_16')
    return path


def wait_health(client, timeout=30):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            r = client.get('/health')
            if r.status_code == 200: return r.json(), time.time() - t0
        except Exception:
            pass
        time.sleep(0.05)
    raise RuntimeError('health not ready')


def poll(client, tid, timeout=600):
    t0 = time.time(); last = None; progress = []
    while time.time() - t0 < timeout:
        r = client.get('/v1/tasks/' + tid); r.raise_for_status(); last = r.json()
        key = (last.get('state'), round(float(last.get('progress', 0.0)), 3), last.get('label', ''), last.get('segments'))
        if not progress or progress[-1]['key'] != key:
            progress.append({'key': key, 't': round(time.time() - t0, 3), 'state': last.get('state'), 'progress': last.get('progress'),
                             'label': last.get('label'), 'segments': last.get('segments'), 'batch': last.get('batches')})
        if last['state'] in ('completed', 'failed', 'cancelled'):
            return last, time.time() - t0, progress
        time.sleep(0.15)
    raise RuntimeError('task timeout: ' + str(last))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--source-dir', default=os.environ.get('MSP_YOURMT3_SRC', ''))
    ap.add_argument('--checkpoint', default=str(DEFAULT_CHECKPOINT))
    ap.add_argument('--runtime-dir', default=str(DEFAULT_RUNTIME))
    ap.add_argument('--manifest', default=str(DEFAULT_MANIFEST))
    ap.add_argument('--port', type=int, default=8792)
    ap.add_argument('--result', default=str(ROOT / 'server' / 'ai' / 'mt3' / 'results' / 'real_long_e2e_result.json'))
    ap.add_argument('--min-available-mb', type=float, default=600.0)
    ap.add_argument('--min-task-available-mb', type=float, default=400.0)
    ap.add_argument('--track-policy', default='automatic')
    args = ap.parse_args()
    if not args.source_dir:
        raise SystemExit('--source-dir or MSP_YOURMT3_SRC required')
    result_path = Path(args.result).resolve()
    rt = Path(args.runtime_dir).resolve(); rt.mkdir(parents=True, exist_ok=True)
    audio31 = rt / 'real_test_31s.wav'; audio60 = rt / 'real_test_60s.wav'
    make_long_audio(audio31, 31.0); make_long_audio(audio60, 60.0)
    result = {'script': 'server/ai/mt3/tests/e2e_long_real.py', 'started_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
              'source_dir': str(Path(args.source_dir).resolve()), 'audio': {
                  '31s': {'path': str(audio31), 'seconds': 31.0, 'segments_expected': math.ceil(31.0 * MODEL_SAMPLE_RATE / MODEL_INPUT_FRAMES)},
                  '60s': {'path': str(audio60), 'seconds': 60.0, 'segments_expected': math.ceil(60.0 * MODEL_SAMPLE_RATE / MODEL_INPUT_FRAMES)}},
              'memory_start': memory(), 'steps': {}}
    server = None; thread = None; client = None
    try:
        runtime = YourMT3Runtime(source_dir=args.source_dir, checkpoint=args.checkpoint, runtime_dir=args.runtime_dir,
                                 manifest=args.manifest, precision='32', min_available_mb=args.min_available_mb,
                                 min_task_available_mb=args.min_task_available_mb, max_audio_sec=0,
                                 segment_estimate_mb=float(os.environ.get('MSP_MT3_SEGMENT_ESTIMATE_MB', '0.5')),
                                 batch_size=int(os.environ.get('MSP_MT3_BATCH_SIZE', '2')),
                                 node_bin=os.environ.get('MSP_NODE'))
        config = ServiceConfig(host='127.0.0.1', port=args.port, runtime_dir=args.runtime_dir, max_audio_sec=0,
                               segment_estimate_mb=float(os.environ.get('MSP_MT3_SEGMENT_ESTIMATE_MB', '0.5')),
                               track_policy=args.track_policy, min_available_mb=args.min_available_mb,
                               min_task_available_mb=args.min_task_available_mb, shutdown_wait_sec=180,
                               node_bin=os.environ.get('MSP_NODE'))
        service = ModelService(runtime, config); app = create_app(service=service)
        server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=args.port, log_level='warning', access_log=False))
        thread = threading.Thread(target=server.run, name='e2e-long-uvicorn', daemon=True); thread.start()
        client = httpx.Client(base_url='http://127.0.0.1:%d' % args.port, timeout=900.0, trust_env=False)
        health, hs = wait_health(client)
        result['steps']['startup'] = {'health_ms': round(hs * 1000, 1), 'loaded': health.get('loaded'), 'memory': health.get('memory')}
        assert health['ok'] and not health['loaded']
        t0 = time.perf_counter(); lr = client.post('/v1/models/%s/load' % MODEL_ID); lr.raise_for_status(); lj = lr.json()
        result['steps']['load'] = {'http_ms': round((time.perf_counter() - t0) * 1000, 1), 'modelVersion': lj.get('modelVersion'),
                                   'loadMs': lj.get('loadMs'), 'phases': (lj.get('load') or {}).get('phases'),
                                   'memoryAfter': lj.get('memoryAfter')}
        assert lj.get('ok')
        all_ok = True
        for label, audio_path in [('31s', audio31), ('60s', audio60)]:
            step = {'audio': str(audio_path)}
            try:
                with open(audio_path, 'rb') as fh:
                    ts = time.perf_counter()
                    r = client.post('/v1/tasks', files={'audio': (audio_path.name, fh, 'audio/wav')},
                                    data={'type': 'transcribe', 'model': MODEL_ID, 'options': json.dumps({'trackPolicy': args.track_policy})})
                    step['submit_ms'] = round((time.perf_counter() - ts) * 1000, 1)
                r.raise_for_status(); sub = r.json(); tid = sub['taskId']; step['submit'] = {k: sub.get(k) for k in ('state', 'estimatedSegments', 'segments', 'durationSec', 'trackPolicy')}
                st, wait_s, progress = poll(client, tid, timeout=900)
                step.update({'wait_s': round(wait_s, 2), 'progress_timeline': progress, 'task': st})
                if st['state'] == 'completed':
                    ir = st['result']
                    ir_path = result_path.parent / ('real_long_ir_%s.json' % label)
                    ir_path.write_text(json.dumps(ir, ensure_ascii=False, indent=2), encoding='utf-8')
                    np = __import__('subprocess').run(['node', str(ROOT / 'scripts' / 'validate-ir.mjs'), str(ir_path)], capture_output=True, text=True)
                    step['ir_validation'] = {'returncode': np.returncode, 'result': json.loads(np.stdout) if np.stdout.strip() else {'ok': False, 'errors': [np.stderr[-500:]]},
                                             'ir_path': str(ir_path), 'trackPolicy': (ir.get('source') or {}).get('trackOrganization', {}).get('policy'),
                                             'organization': (ir.get('source') or {}).get('trackOrganization', {}).get('stats'),
                                             'tracks': [{'name': t.get('name'), 'instrument': t.get('instrument'), 'events': len(t.get('events', []))} for t in ir.get('tracks', [])],
                                             'duration': ir.get('duration')}
                    midi_path = st.get('midiPath')
                    if midi_path and Path(midi_path).is_file():
                        import mido
                        m = mido.MidiFile(midi_path)
                        step['midi'] = {'size_bytes': Path(midi_path).stat().st_size, 'type': m.type, 'tracks': len(m.tracks),
                                        'note_on': sum(1 for tr in m.tracks for msg in tr if msg.type == 'note_on' and getattr(msg, 'velocity', 0) > 0),
                                        'length_sec': round(float(m.length), 3), 'path': midi_path}
                        shutil.copy2(midi_path, result_path.parent / ('real_long_output_%s.mid' % label))
                if st.get('state') != 'completed':
                    all_ok = False
                    step['task_error'] = st.get('error')
                step['memory_after'] = memory(); result['steps'][label] = step
                print('LONG_STEP', label, 'state', st['state'], 'wait_s', step['wait_s'], 'segments', st.get('segments'), 'batches', st.get('batches'),
                      'tracks', len(st.get('result', {}).get('tracks', [])) if st.get('result') else None, flush=True)
            except Exception as e:
                import traceback
                step['error'] = type(e).__name__ + ': ' + str(e); step['traceback'] = traceback.format_exc(); result['steps'][label] = step
                print('LONG_STEP_FAILED', label, step['error'], flush=True)
                raise
        un = client.post('/v1/models/%s/unload' % MODEL_ID); un.raise_for_status(); result['steps']['unload'] = un.json()
        server.should_exit = True; thread.join(timeout=40)
        result['steps']['shutdown'] = {'thread_alive': thread.is_alive(), 'lifespan': getattr(app.state, 'shutdown_result', None)}
        result['success'] = bool(all_ok); result['completed_at'] = time.strftime('%Y-%m-%dT%H:%M:%S%z')
        if not all_ok:
            result['error'] = 'One or more long-audio tasks did not complete; see steps (resource guard or model error).'
        code = 0 if all_ok else 1
    except BaseException as e:
        import traceback
        result['success'] = False; result['error'] = type(e).__name__ + ': ' + str(e); result['traceback'] = traceback.format_exc()
        traceback.print_exc(); code = 1
    finally:
        try:
            if client: client.close()
        except Exception: pass
        try:
            if server is not None and thread is not None and thread.is_alive():
                server.should_exit = True; thread.join(timeout=20)
        except Exception: pass
        try:
            result['memory_end'] = memory()
            out = Path(result_path); out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
            print('LONG_E2E_RESULT', str(out), 'success', result.get('success'), flush=True)
        except Exception as e:
            print('LONG_E2E_WRITE_FAILED', str(e), flush=True)
    return code


if __name__ == '__main__':
    sys.exit(main())
