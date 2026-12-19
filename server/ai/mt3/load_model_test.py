#!/usr/bin/env python
"""YourMT3+ real model load / short-audio inference probe (CPU, no Gradio/YouTube).

Run from Music Studio Pro repo or anywhere; uses the upstream pre-release source at
--source-dir (external directory; not copied into this repo) and the verified checkpoint
under models/yourmt3plus/checkpoint/model.ckpt.

This script:
  * checks available system memory before loading
  * links the checkpoint into the runtime amt/logs layout expected by upstream
  * loads the real YMT3+ condition via upstream model_helper.load_model_checkpoint
  * optionally runs upstream model_helper.transcribe on a short WAV and checks the MIDI
  * records timings, process peak memory, and full traceback on failure
It never calls Gradio, spaces, YouTube download, or any mock model.
"""
import os
import sys
import json
import time
import argparse
import traceback
from pathlib import Path

T_SCRIPT_START = time.perf_counter()
try:
    # Upstream Timer prints emoji; Windows default GBK console would raise UnicodeEncodeError.
    sys.stdout.reconfigure(encoding='utf-8', errors='backslashreplace')
    sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
except Exception:
    pass
ROOT = Path(__file__).resolve().parents[3]
DEFAULT_RUNTIME = ROOT / 'models' / 'yourmt3plus' / 'runtime'
DEFAULT_CHECKPOINT = ROOT / 'models' / 'yourmt3plus' / 'checkpoint' / 'model.ckpt'
DEFAULT_MANIFEST = ROOT / 'config' / 'models.json'
DEFAULT_RESULT = ROOT / 'server' / 'ai' / 'mt3' / 'load_test_result.json'

# Set cache / offline / thread knobs before importing heavy libraries.
hf_cache = DEFAULT_RUNTIME / 'hf_cache'
hf_cache.mkdir(parents=True, exist_ok=True)
os.environ.setdefault('HF_HOME', str(hf_cache))
os.environ.setdefault('TRANSFORMERS_CACHE', str(hf_cache))
os.environ.setdefault('HF_HUB_OFFLINE', '1')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
os.environ.setdefault('WANDB_MODE', 'disabled')
os.environ.setdefault('WANDB_DISABLED', 'true')
os.environ.setdefault('OMP_NUM_THREADS', '2')
os.environ.setdefault('MKL_NUM_THREADS', '2')
os.environ.setdefault('TOKENIZERS_PARALLELISM', 'false')

MIN_AVAILABLE_MB_DEFAULT = 768
ABORT_AVAILABLE_MB_DEFAULT = 120


def mb(n):
    return round(float(n) / (1024 * 1024), 1)


def read_manifest(path):
    with open(path, 'r', encoding='utf-8') as f:
        m = json.load(f)
    model = next(x for x in m['models'] if x['id'] == 'yourmt3plus')
    f0 = model['files'][0]
    return model, f0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--source-dir', default=os.environ.get('MSP_YOURMT3_SRC', ''))
    ap.add_argument('--checkpoint', default=str(DEFAULT_CHECKPOINT))
    ap.add_argument('--manifest', default=str(DEFAULT_MANIFEST))
    ap.add_argument('--runtime-dir', default=str(DEFAULT_RUNTIME))
    ap.add_argument('--audio', default='')
    ap.add_argument('--result-json', default=str(DEFAULT_RESULT))
    ap.add_argument('--precision', default='32')
    ap.add_argument('--min-available-mb', type=int, default=MIN_AVAILABLE_MB_DEFAULT)
    ap.add_argument('--abort-available-mb', type=int, default=ABORT_AVAILABLE_MB_DEFAULT)
    args = ap.parse_args()
    result_path = Path(args.result_json).resolve()

    result = {
        'script': 'server/ai/mt3/load_model_test.py',
        'started_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'python': sys.version,
        'executable': sys.executable,
        'source_dir': str(Path(args.source_dir).resolve()) if args.source_dir else '',
        'checkpoint': str(Path(args.checkpoint).resolve()),
        'runtime_dir': str(Path(args.runtime_dir).resolve()),
        'audio': str(Path(args.audio).resolve()) if args.audio else '',
        'phases': {},
        'success': False,
    }
    started = T_SCRIPT_START
    proc = None
    try:
        import psutil
        proc = psutil.Process()
        vm = psutil.virtual_memory()
        result['memory_before_import'] = {
            'system_total_mb': mb(vm.total), 'system_available_mb': mb(vm.available),
            'process_rss_mb': mb(proc.memory_info().rss),
        }
        print('MEM_BEFORE_IMPORT', json.dumps(result['memory_before_import']), flush=True)
        if args.min_available_mb and vm.available < args.min_available_mb * 1024 * 1024:
            result['error'] = 'available memory below threshold before loading: %s MB (threshold %s MB)' % (mb(vm.available), args.min_available_mb)
            print('ABORT_LOW_MEMORY_BEFORE_LOAD', result['error'], flush=True)
            raise SystemExit(2)

        if not args.source_dir:
            raise RuntimeError('--source-dir or MSP_YOURMT3_SRC is required (external YourMT3 Space source, not copied into repo)')
        src = Path(args.source_dir).resolve()
        if not (src / 'model_helper.py').exists() or not (src / 'amt' / 'src' / 'model' / 'ymt3.py').exists():
            raise RuntimeError('source dir does not look like YourMT3 Space source: ' + str(src))
        ckpt = Path(args.checkpoint).resolve()
        if not ckpt.is_file():
            raise RuntimeError('checkpoint not found: ' + str(ckpt))

        # Verify manifest metadata and checkpoint hash/size before loading.
        model_meta, file_meta = read_manifest(args.manifest)
        import hashlib
        def sha256_file(p):
            h = hashlib.sha256()
            with open(p, 'rb') as fh:
                for chunk in iter(lambda: fh.read(1024 * 1024), b''):
                    h.update(chunk)
            return h.hexdigest()
        actual_size = ckpt.stat().st_size
        print('VERIFY_CHECKPOINT', 'size=', actual_size, 'expected=', file_meta['sizeBytes'], flush=True)
        if actual_size != file_meta['sizeBytes']:
            raise RuntimeError('checkpoint size mismatch: %s != %s' % (actual_size, file_meta['sizeBytes']))
        actual_sha = sha256_file(ckpt)
        print('VERIFY_SHA256', actual_sha, flush=True)
        if actual_sha.lower() != file_meta['sha256'].lower():
            raise RuntimeError('checkpoint SHA256 mismatch: %s != %s' % (actual_sha, file_meta['sha256']))
        result['checkpoint_size_bytes'] = actual_size
        result['checkpoint_sha256'] = actual_sha
        result['checkpoint_verified'] = True

        # Prepare runtime cwd layout: upstream save_dir is 'amt/logs'; hardlink the checkpoint
        # (no copy of 542MB) at amt/logs/<project>/<exp>/checkpoints/<name>.
        runtime = Path(args.runtime_dir).resolve()
        runtime.mkdir(parents=True, exist_ok=True)
        rel = Path(file_meta['path'])  # logs/2024/<exp>/checkpoints/<name>
        parts = rel.parts
        if len(parts) < 5 or parts[0] != 'logs':
            raise RuntimeError('unexpected manifest checkpoint path: ' + str(rel))
        project, exp_id, filename = parts[1], parts[2], parts[-1]
        runtime_ckpt = runtime / 'amt' / rel
        runtime_ckpt.parent.mkdir(parents=True, exist_ok=True)
        if runtime_ckpt.exists() or runtime_ckpt.is_symlink():
            runtime_ckpt.unlink()
        os.link(str(ckpt), str(runtime_ckpt))
        print('RUNTIME_CHECKPOINT_LINKED', str(runtime_ckpt), flush=True)
        result['runtime_checkpoint'] = str(runtime_ckpt)

        # Put upstream source on sys.path and chdir to runtime for relative save_dir/model_output.
        sys.path.insert(0, str(src / 'amt' / 'src'))
        sys.path.insert(0, str(src))
        os.chdir(str(runtime))

        # Import upstream modules (no app.py / Gradio / spaces / YouTube).
        t_import0 = time.perf_counter()
        import torch
        import torchaudio
        import model_helper
        from model_helper import load_model_checkpoint, transcribe
        import mido
        try:
            torch.set_num_threads(int(os.environ.get('OMP_NUM_THREADS', '2')))
        except Exception:
            pass
        import_ms = (time.perf_counter() - t_import0) * 1000
        result['phases']['import'] = {'ms': round(import_ms, 1)}
        result['versions'] = {
            'torch': torch.__version__, 'torchaudio': torchaudio.__version__,
            'torch_cuda_available': bool(torch.cuda.is_available()),
            'torch_cuda_version': torch.version.cuda,
        }
        print('IMPORT_READY ms=%.1f torch=%s torchaudio=%s cuda_available=%s' % (
            import_ms, torch.__version__, torchaudio.__version__, torch.cuda.is_available()), flush=True)
        vm = psutil.virtual_memory()
        result['after_import'] = {'system_available_mb': mb(vm.available), 'process_rss_mb': mb(proc.memory_info().rss)}
        print('MEM_AFTER_IMPORT', json.dumps(result['after_import']), flush=True)

        # Timed torch.load wrapper to separate checkpoint read from model construction.
        orig_torch_load = torch.load
        load_stats = {'calls': 0, 'checkpoint_load_ms': 0.0}
        def timed_torch_load(*a, **kw):
            t0 = time.perf_counter()
            out = orig_torch_load(*a, **kw)
            dt = (time.perf_counter() - t0) * 1000
            load_stats['calls'] += 1
            load_stats['checkpoint_load_ms'] += dt
            print('TORCH_LOAD_DONE ms=%.1f call=%d' % (dt, load_stats['calls']), flush=True)
            return out
        torch.load = timed_torch_load

        # Optional low-memory watchdog: avoid prolonged swapping (>4s under abort threshold).
        stop_flag = False
        low_count = {'n': 0, 'tripped': False}
        def mem_watch():
            nonlocal stop_flag
            while not stop_flag:
                try:
                    av = psutil.virtual_memory().available
                    if args.abort_available_mb and av < args.abort_available_mb * 1024 * 1024:
                        low_count['n'] += 1
                        if low_count['n'] >= 8:
                            low_count['tripped'] = True
                            print('ABORT_LOW_MEMORY_WATCHDOG available_mb=%.1f' % mb(av), flush=True)
                            os._exit(98)
                    else:
                        low_count['n'] = 0
                    time.sleep(0.5)
                except Exception:
                    time.sleep(0.5)
        import threading
        th = threading.Thread(target=mem_watch, daemon=True)
        th.start()
        try:
            print('LOAD_START device=cpu precision=%s source=%s' % (args.precision, src), flush=True)
            t_load0 = time.perf_counter()
            model_args = ['%s@%s' % (exp_id, filename), '-p', project, '-pr', str(args.precision), '-g', '1']
            print('UPSTREAM_ARGS', json.dumps(model_args), flush=True)
            model = load_model_checkpoint(args=model_args, device='cpu')
            load_total_ms = (time.perf_counter() - t_load0) * 1000
        finally:
            stop_flag = True
            torch.load = orig_torch_load
        result['phases']['load'] = {
            'total_ms': round(load_total_ms, 1),
            'torch_load_checkpoint_ms': round(load_stats['checkpoint_load_ms'], 1),
            'model_init_approx_ms': round(max(0.0, load_total_ms - load_stats['checkpoint_load_ms']), 1),
            'torch_load_calls': load_stats['calls'],
        }
        vm = psutil.virtual_memory()
        mi = proc.memory_info()
        result['after_load'] = {
            'system_available_mb': mb(vm.available),
            'process_rss_mb': mb(mi.rss),
            'process_peak_working_set_mb': mb(getattr(mi, 'peak_wset', 0) or mi.rss),
            'low_memory_watchdog_tripped': low_count['tripped'],
        }
        result['model_loaded'] = True
        print('LOAD_OK', json.dumps(result['phases']['load']), flush=True)
        print('MEM_AFTER_LOAD', json.dumps(result['after_load']), flush=True)
        print('MODEL_CLASS', type(model).__name__, 'eval=', not model.training, flush=True)

        # Only after successful load: optional real inference.
        if args.audio:
            audio = Path(args.audio).resolve()
            if not audio.is_file():
                raise RuntimeError('audio not found: ' + str(audio))
            # Record input and resampling wrapper evidence.
            try:
                info = torchaudio.info(str(audio))
                result['audio_info'] = {'path': str(audio), 'sample_rate': int(info.sample_rate), 'channels': int(info.num_channels), 'frames': int(info.num_frames)}
            except Exception as e:
                result['audio_info'] = {'path': str(audio), 'info_error': str(e)}
            resample_calls = []
            orig_resample = torchaudio.functional.resample
            def wrapped_resample(waveform, orig_freq, new_freq, *a, **kw):
                resample_calls.append({'orig_freq': orig_freq, 'new_freq': new_freq, 'input_shape': list(waveform.shape)})
                return orig_resample(waveform, orig_freq, new_freq, *a, **kw)
            torchaudio.functional.resample = wrapped_resample
            t_inf0 = time.perf_counter()
            # clean previous output for this track
            outdir = runtime / 'model_output'
            outdir.mkdir(parents=True, exist_ok=True)
            audio_info = {'filepath': str(audio), 'track_name': 'msp_short_test'}
            print('INFER_START', str(audio), flush=True)
            try:
                midifile = transcribe(model, audio_info)
            finally:
                torchaudio.functional.resample = orig_resample
            infer_ms = (time.perf_counter() - t_inf0) * 1000
            result['phases']['infer'] = {'total_ms': round(infer_ms, 1)}
            result['resample_calls'] = resample_calls
            result['midi_path'] = str(midifile)
            # Validate MIDI with mido.
            mid = mido.MidiFile(str(midifile))
            notes = 0
            for tr in mid.tracks:
                for msg in tr:
                    if msg.type == 'note_on' and getattr(msg, 'velocity', 0) > 0:
                        notes += 1
            result['midi'] = {
                'exists': Path(midifile).is_file(),
                'size_bytes': Path(midifile).stat().st_size if Path(midifile).is_file() else 0,
                'type': int(mid.type), 'tracks': len(mid.tracks), 'note_on': notes, 'length_sec': round(float(mid.length), 3),
            }
            vm = psutil.virtual_memory()
            mi = proc.memory_info()
            result['after_infer'] = {
                'system_available_mb': mb(vm.available),
                'process_rss_mb': mb(mi.rss),
                'process_peak_working_set_mb': mb(getattr(mi, 'peak_wset', 0) or mi.rss),
            }
            result['inference_success'] = bool(Path(midifile).is_file() and notes > 0 and mid.type == 1)
            print('INFER_OK', json.dumps(result['midi']), 'infer_ms=', round(infer_ms, 1), flush=True)
            print('MEM_AFTER_INFER', json.dumps(result['after_infer']), flush=True)
            if not result['inference_success']:
                raise RuntimeError('MIDI output invalid/empty: ' + json.dumps(result['midi']))

        result['success'] = True
        result['total_ms'] = round((time.perf_counter() - started) * 1000, 1)
        print('ALL_OK total_ms=', result['total_ms'], flush=True)

    except SystemExit:
        raise
    except BaseException as e:
        result['success'] = False
        result['error_type'] = type(e).__name__
        result['error'] = str(e)
        result['traceback'] = traceback.format_exc()
        print('LOAD_OR_INFER_FAILED', type(e).__name__, str(e), flush=True)
        traceback.print_exc()
        try:
            if proc is not None:
                mi = proc.memory_info()
                result['at_failure'] = {'process_rss_mb': mb(mi.rss), 'process_peak_working_set_mb': mb(getattr(mi, 'peak_wset', 0) or mi.rss)}
        except Exception:
            pass
        code = 1
    else:
        code = 0
    finally:
        try:
            out_path = result_path
            out_path.parent.mkdir(parents=True, exist_ok=True)
            with open(out_path, 'w', encoding='utf-8') as f:
                json.dump(result, f, ensure_ascii=False, indent=2)
            print('RESULT_JSON_OUT', str(out_path), flush=True)
        except Exception as e:
            print('RESULT_JSON_WRITE_FAILED', str(e), flush=True)
    print('RESULT_JSON=' + json.dumps(result, ensure_ascii=False), flush=True)
    return code


if __name__ == '__main__':
    try:
        rc = main()
    except SystemExit as e:
        rc = e.code or 0
    sys.exit(rc)
