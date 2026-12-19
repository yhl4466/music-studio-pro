#!/usr/bin/env python
"""Real YourMT3+ end-to-end service test (real checkpoint, real CPU inference, real HTTP).

Starts the FastAPI/Uvicorn service in-process on a loopback port, then exercises:
  health unloaded -> real model load -> 3s real inference -> MIDI + Event IR v2 ->
  browser-contract validateIR() via Node -> queued cancellation -> running cancellation
  (truthful: cancelling then cancelled only after upstream returns) -> unload -> reload ->
  graceful shutdown.
Writes results JSON + IR JSON/MIDI artifacts into server/ai/mt3/results/.
No mock model is used here. Run with --source-dir pointing at the external YourMT3 Space source.
"""
import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import psutil
import soundfile as sf
import uvicorn

HERE = Path(__file__).resolve().parent
SERVICE_DIR = HERE.parent
ROOT = HERE.parents[3]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from runtime import YourMT3Runtime, DEFAULT_CHECKPOINT, DEFAULT_RUNTIME, DEFAULT_MANIFEST
from service import ModelService, ServiceConfig, create_app, MODEL_ID


def mb(n):
    return round(float(n) / (1024 * 1024), 1)


def memory():
    vm = psutil.virtual_memory()
    p = psutil.Process().memory_info()
    return {'system_total_mb': mb(vm.total), 'system_available_mb': mb(vm.available), 'process_rss_mb': mb(p.rss), 'process_peak_working_set_mb': mb(getattr(p, 'peak_wset', 0) or p.rss)}


def wait_health(client, timeout=20):
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout:
        try:
            r = client.get('/health')
            if r.status_code == 200:
                return r.json(), time.time() - t0
        except Exception as e:
            last = e
        time.sleep(0.05)
    raise RuntimeError('service health not ready: ' + str(last))


def poll(client, tid, target=('completed', 'failed', 'cancelled'), timeout=240):
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout:
        r = client.get('/v1/tasks/' + tid)
        r.raise_for_status()
        last = r.json()
        if last['state'] in target:
            return last, time.time() - t0
        time.sleep(0.1)
    raise RuntimeError('task timeout state=' + str(last))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--source-dir', default=os.environ.get('MSP_YOURMT3_SRC', ''))
    ap.add_argument('--checkpoint', default=str(DEFAULT_CHECKPOINT))
    ap.add_argument('--runtime-dir', default=str(DEFAULT_RUNTIME))
    ap.add_argument('--manifest', default=str(DEFAULT_MANIFEST))
    ap.add_argument('--port', type=int, default=8792)
    ap.add_argument('--result', default=str(ROOT / 'server' / 'ai' / 'mt3' / 'results' / 'real_e2e_result.json'))
    ap.add_argument('--max-audio-sec', type=float, default=0.0)
    ap.add_argument('--min-available-mb', type=float, default=600.0)
    args = ap.parse_args()
    result_path = Path(args.result).resolve()
    runtime_dir = Path(args.runtime_dir).resolve()
    runtime_dir.mkdir(parents=True, exist_ok=True)
    if not args.source_dir:
        raise SystemExit('--source-dir or MSP_YOURMT3_SRC required')
    source_dir = Path(args.source_dir).resolve()
    # Create a deterministic real 3.0s input from the tracked test asset, using soundfile only.
    src_wav = ROOT / 'test' / 'audio-transcribe' / 'assets' / 'vocadito_10.wav'
    x, sr = sf.read(str(src_wav), always_2d=True, dtype='float32')
    if x.shape[1] > 1:
        x = x.mean(axis=1, keepdims=True)
    y = x[:int(sr * 3.0), :]
    audio_path = runtime_dir / 'e2e_short_3s.wav'
    sf.write(str(audio_path), y, sr, subtype='PCM_16')
    audio_info = sf.info(str(audio_path))

    result = {
        'script': 'server/ai/mt3/tests/e2e_real.py',
        'started_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'source_dir': str(source_dir),
        'checkpoint': str(Path(args.checkpoint).resolve()),
        'audio': {'path': str(audio_path), 'sample_rate': int(audio_info.samplerate), 'channels': int(audio_info.channels), 'duration_sec': round(float(audio_info.frames) / float(audio_info.samplerate), 3)},
        'memory_start': memory(),
        'torch_imported_before_start': 'torch' in sys.modules,
        'steps': {},
        'errors': [],
    }
    server = None
    thread = None
    client = None
    try:
        runtime = YourMT3Runtime(
            source_dir=str(source_dir), checkpoint=args.checkpoint, runtime_dir=args.runtime_dir,
            manifest=args.manifest, precision='32', min_available_mb=args.min_available_mb,
            min_task_available_mb=float(os.environ.get('MSP_MT3_MIN_TASK_AVAILABLE_MB', '400')),
            max_audio_sec=args.max_audio_sec,
            node_bin=os.environ.get('MSP_NODE'),
            segment_estimate_mb=float(os.environ.get('MSP_MT3_SEGMENT_ESTIMATE_MB', '0.5')),
        )
        config = ServiceConfig(host='127.0.0.1', port=args.port, runtime_dir=args.runtime_dir, max_audio_sec=args.max_audio_sec,
                               segment_estimate_mb=float(os.environ.get('MSP_MT3_SEGMENT_ESTIMATE_MB', '0.5')),
                               track_policy=os.environ.get('MSP_MT3_TRACK_POLICY', 'automatic'),
                               min_available_mb=args.min_available_mb, min_task_available_mb=float(os.environ.get('MSP_MT3_MIN_TASK_AVAILABLE_MB', '400')),
                               shutdown_wait_sec=120, node_bin=os.environ.get('MSP_NODE'))
        service = ModelService(runtime, config)
        app = create_app(service=service)
        config_uv = uvicorn.Config(app, host='127.0.0.1', port=args.port, log_level='warning', access_log=False)
        server = uvicorn.Server(config_uv)
        thread = threading.Thread(target=server.run, name='e2e-uvicorn', daemon=True)
        thread.start()
        client = httpx.Client(base_url='http://127.0.0.1:%d' % args.port, timeout=300.0, trust_env=False)
        health, health_s = wait_health(client, 30)
        result['steps']['startup'] = {
            'health_ms': round(health_s * 1000, 1),
            'health': {k: health.get(k) for k in ('ok', 'loaded', 'loading', 'state', 'model', 'device', 'queue', 'memory')},
            'torch_imported_after_start': 'torch' in sys.modules,
            'service_health': health,
        }
        assert health['ok'] and not health['loaded'] and not health['loading'], 'service must start unloaded'

        # 1) real load
        t0 = time.perf_counter()
        lr = client.post('/v1/models/%s/load' % MODEL_ID)
        load_elapsed = time.perf_counter() - t0
        lr.raise_for_status()
        load_json = lr.json()
        result['steps']['load'] = {
            'http_ms': round(load_elapsed * 1000, 1), 'response': load_json,
            'health_after': client.get('/health').json(),
        }
        assert load_json.get('ok') and result['steps']['load']['health_after']['loaded']

        def submit_and_complete(label):
            with open(audio_path, 'rb') as fh:
                t0 = time.perf_counter()
                r = client.post('/v1/tasks', files={'audio': ('e2e_short_3s.wav', fh, 'audio/wav')},
                                data={'type': 'transcribe', 'model': MODEL_ID, 'options': '{}'})
                submit_ms = (time.perf_counter() - t0) * 1000
            r.raise_for_status()
            sub = r.json(); tid = sub['taskId']
            st, wait_s = poll(client, tid)
            return {'submit_response': sub, 'submit_ms': round(submit_ms, 1), 'wait_s': round(wait_s, 2), 'task': st}

        # 2) real inference
        inf = submit_and_complete('infer')
        result['steps']['inference'] = inf
        assert inf['task']['state'] == 'completed', inf['task']
        ir = inf['task']['result']
        assert ir and ir.get('version') == 2, 'no Event IR v2 result'
        # independent validateIR() using project eventir.js via Node
        ir_json_path = ROOT / 'server' / 'ai' / 'mt3' / 'results' / 'real_e2e_ir.json'
        ir_json_path.write_text(json.dumps(ir, ensure_ascii=False, indent=2), encoding='utf-8')
        np = subprocess.run(['node', str(ROOT / 'scripts' / 'validate-ir.mjs'), str(ir_json_path)], capture_output=True, text=True)
        validation = json.loads(np.stdout) if np.stdout.strip() else {'ok': False, 'errors': [np.stderr[-1000:]]}
        # mido check of the real service MIDI (not the old stage-1 result)
        midi_path = inf['task'].get('midiPath')
        mido_info = None
        if midi_path and Path(midi_path).is_file():
            import mido
            m = mido.MidiFile(midi_path)
            mido_info = {'size_bytes': Path(midi_path).stat().st_size, 'type': m.type, 'tracks': len(m.tracks),
                         'note_on': sum(1 for tr in m.tracks for msg in tr if msg.type == 'note_on' and getattr(msg, 'velocity', 0) > 0),
                         'length_sec': round(float(m.length), 3), 'path': midi_path}
            shutil.copy2(midi_path, ROOT / 'server' / 'ai' / 'mt3' / 'results' / 'real_e2e_output.mid')
        result['steps']['inference']['ir_validation'] = {'returncode': np.returncode, 'result': validation, 'ir_path': str(ir_json_path), 'ir_summary': {
            'version': ir.get('version'), 'duration': ir.get('duration'), 'tracks': len(ir.get('tracks', [])),
            'track_names': [t.get('name') for t in ir.get('tracks', [])],
            'instruments': [t.get('instrument') for t in ir.get('tracks', [])],
            'events': sum(len(t.get('events', [])) for t in ir.get('tracks', [])),
            'source': ir.get('source'),
        }}
        result['steps']['inference']['midi_mido'] = mido_info
        assert validation.get('ok') is True, 'validateIR failed: ' + str(validation)
        assert mido_info and mido_info['type'] == 1 and mido_info['note_on'] > 0, 'MIDI invalid'

        # 3) queued cancel: keep A running with a fresh 3s task, submit B immediately and cancel while queued
        with open(audio_path, 'rb') as fh:
            ra = client.post('/v1/tasks', files={'audio': ('e2e_a.wav', fh, 'audio/wav')}, data={'type': 'transcribe', 'model': MODEL_ID, 'options': '{}'})
        ta = ra.json()['taskId']; ra.raise_for_status()
        t0 = time.perf_counter()
        with open(audio_path, 'rb') as fh:
            rb = client.post('/v1/tasks', files={'audio': ('e2e_b.wav', fh, 'audio/wav')}, data={'type': 'transcribe', 'model': MODEL_ID, 'options': '{}'})
        tb = rb.json()['taskId']; rb.raise_for_status()
        b_before = client.get('/v1/tasks/' + tb).json()
        if b_before['state'] == 'queued':
            cb = client.post('/v1/tasks/' + tb + '/cancel')
            cb_json = cb.json()
            cancel_b_elapsed = time.perf_counter() - t0
            b_after = client.get('/v1/tasks/' + tb).json()
        else:
            cb_json = {'skipped': True, 'reason': 'task B was already ' + b_before['state']}
            cancel_b_elapsed = None
            b_after = b_before
        a_done, a_wait = poll(client, ta)
        result['steps']['queued_cancel'] = {
            'task_a_id': ta, 'task_b_id': tb, 'b_state_before': b_before['state'],
            'cancel_response': cb_json, 'cancel_elapsed_ms': round(cancel_b_elapsed * 1000, 1) if cancel_b_elapsed is not None else None,
            'b_state_after': b_after['state'], 'a_final': a_done['state'], 'a_wait_s': round(a_wait, 2),
        }
        assert a_done['state'] == 'completed', 'task A did not complete after B cancel'
        if not cb_json.get('skipped'):
            assert cb_json.get('immediatelyCancelled') is True and b_after['state'] == 'cancelled'

        # 4) running cancel: wait until the task is actually running, then cancel and observe truthful state
        with open(audio_path, 'rb') as fh:
            rc = client.post('/v1/tasks', files={'audio': ('e2e_c.wav', fh, 'audio/wav')}, data={'type': 'transcribe', 'model': MODEL_ID, 'options': '{}'})
        tc = rc.json()['taskId']; rc.raise_for_status()
        st_run = None
        for _ in range(200):
            st_run = client.get('/v1/tasks/' + tc).json()
            if st_run['state'] == 'running':
                break
            time.sleep(0.01)
        t0 = time.perf_counter()
        canc = client.post('/v1/tasks/' + tc + '/cancel')
        canc_json = canc.json()
        canc_ms = (time.perf_counter() - t0) * 1000
        st_after_cancel = client.get('/v1/tasks/' + tc).json()
        final_c, cancel_wait = poll(client, tc)
        result['steps']['running_cancel'] = {
            'task_id': tc, 'state_when_cancel_sent': st_run['state'], 'cancel_response': canc_json,
            'cancel_http_ms': round(canc_ms, 1), 'state_after_cancel_request': st_after_cancel['state'],
            'final_state': final_c['state'], 'time_after_cancel_request_s': round(cancel_wait, 2),
            'result_present': 'result' in final_c, 'error_code': final_c.get('errorCode'),
        }
        if st_run['state'] == 'running':
            assert canc_json.get('immediatelyCancelled') is False and canc_json.get('interruptible') is False
            assert st_after_cancel['state'] == 'cancelling'
            assert final_c['state'] == 'cancelled' and 'result' not in final_c

        # 5) unload + verify release
        un = client.post('/v1/models/%s/unload' % MODEL_ID)
        un.raise_for_status()
        un_json = un.json()
        h_after_unload = client.get('/health').json()
        result['steps']['unload'] = {'response': un_json, 'health_after': h_after_unload}
        assert un_json.get('ok') and not h_after_unload['loaded']
        assert un_json.get('unload', {}).get('model_ref_released') is True or un_json.get('unload', {}).get('modelRefReleased') is True

        # 6) reload after unload
        rl = client.post('/v1/models/%s/load' % MODEL_ID)
        rl.raise_for_status()
        rl_json = rl.json()
        h_after_reload = client.get('/health').json()
        result['steps']['reload'] = {'response': rl_json, 'health_after': h_after_reload}
        assert rl_json.get('ok') and h_after_reload['loaded']

        # final unload to free the 8GB machine, then graceful shutdown
        final_un = client.post('/v1/models/%s/unload' % MODEL_ID)
        result['steps']['final_unload'] = final_un.json()
        result['steps']['final_unload']['health_after'] = client.get('/health').json()

        t0 = time.perf_counter()
        server.should_exit = True
        thread.join(timeout=40)
        shut_ms = (time.perf_counter() - t0) * 1000
        result['steps']['shutdown'] = {
            'http_ms': round(shut_ms, 1), 'uvicorn_thread_alive': thread.is_alive(),
            'lifespan_result': getattr(app.state, 'shutdown_result', None),
            'memory_after': memory(),
        }
        assert not thread.is_alive(), 'uvicorn did not shut down in time'
        result['success'] = True
        result['completed_at'] = time.strftime('%Y-%m-%dT%H:%M:%S%z')
        code = 0
    except BaseException as e:
        import traceback
        result['success'] = False
        result['error'] = type(e).__name__ + ': ' + str(e)
        result['traceback'] = traceback.format_exc()
        traceback.print_exc()
        code = 1
    finally:
        try:
            if client is not None:
                client.close()
        except Exception:
            pass
        try:
            if server is not None and thread is not None and thread.is_alive():
                server.should_exit = True
                thread.join(timeout=20)
        except Exception:
            pass
        try:
            result['memory_end'] = memory()
            result['torch_imported_at_end'] = 'torch' in sys.modules
            out = Path(result_path)
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
            print('E2E_RESULT_JSON', str(out), flush=True)
            print('E2E_SUCCESS', result.get('success'), flush=True)
        except Exception as e:
            print('E2E_RESULT_WRITE_FAILED', str(e), flush=True)
    return code


if __name__ == '__main__':
    sys.exit(main())
