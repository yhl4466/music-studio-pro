#!/usr/bin/env python
"""Real YourMT3+ CPU runtime wrapper (reusing the stage-1 verified upstream load path).
Heavy imports (torch/model_helper) happen only inside load(), never at module import/service start.
Upstream source is external (--source-dir / MSP_YOURMT3_SRC), never copied into this repository.
"""
import os
import sys
import gc
import math
import time
import json
import hashlib
import pickle
import weakref
import threading
import subprocess
import shutil
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CHECKPOINT = ROOT / 'models' / 'yourmt3plus' / 'checkpoint' / 'model.ckpt'
DEFAULT_RUNTIME = ROOT / 'models' / 'yourmt3plus' / 'runtime'
DEFAULT_MANIFEST = ROOT / 'config' / 'models.json'


class Mt3RuntimeError(Exception):
    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail or {}


def _mb(n):
    return round(float(n) / (1024 * 1024), 1)


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def _read_manifest(path):
    with open(path, 'r', encoding='utf-8') as f:
        m = json.load(f)
    model = next(x for x in m['models'] if x['id'] == 'yourmt3plus')
    return model, model['files'][0]


def _source_revision(src):
    try:
        out = subprocess.run(['git', '-C', str(src), 'rev-parse', 'HEAD'], capture_output=True, text=True, timeout=10)
        if out.returncode == 0 and out.stdout.strip():
            return out.stdout.strip()
    except Exception:
        pass
    return ''


class YourMT3Runtime:
    def __init__(self, source_dir='', checkpoint=None, runtime_dir=None, manifest=None,
                 precision='32', min_available_mb=600, abort_available_mb=120,
                 min_task_available_mb=400, max_audio_sec=0.0, node_bin=None,
                 segment_estimate_mb=0.5, batch_size=2):
        self.source_dir = Path(source_dir).expanduser().resolve() if source_dir else (Path(os.environ['MSP_YOURMT3_SRC']).expanduser().resolve() if os.environ.get('MSP_YOURMT3_SRC') else None)
        self.checkpoint = Path(checkpoint or DEFAULT_CHECKPOINT).expanduser().resolve()
        self.runtime_dir = Path(runtime_dir or DEFAULT_RUNTIME).expanduser().resolve()
        self.manifest = Path(manifest or DEFAULT_MANIFEST).expanduser().resolve()
        self.precision = str(precision)
        self.min_available_mb = float(min_available_mb)
        self.abort_available_mb = float(abort_available_mb)
        self.min_task_available_mb = float(min_task_available_mb)
        self.max_audio_sec = float(max_audio_sec or 0.0)
        self.segment_estimate_mb = float(segment_estimate_mb or 0.5)
        self.batch_size = max(1, int(batch_size or 2))
        self.node_bin = node_bin or os.environ.get('MSP_NODE') or None
        self.model = None
        self.model_ref = None
        self.model_info = None
        self._torch = None
        self._torchaudio = None
        self._model_helper = None
        self._transcribe_fn = None
        self._slice_padded_array = None
        self._mix_notes = None
        self._merge_zipped = None
        self._write_midi = None
        self._source_revision = ''
        self._checkpoint_sha256 = ''
        self._load_lock = threading.RLock()
        self._loaded_at = 0.0
        self._unloaded_at = 0.0

    def _psutil(self):
        import psutil
        return psutil

    def memory(self):
        ps = self._psutil()
        vm = ps.virtual_memory()
        proc = ps.Process()
        mi = proc.memory_info()
        return {
            'system_total_mb': _mb(vm.total),
            'system_available_mb': _mb(vm.available),
            'process_rss_mb': _mb(mi.rss),
            'process_peak_working_set_mb': _mb(getattr(mi, 'peak_wset', 0) or mi.rss),
        }

    def _checkpoint_dir(self):
        d = self.runtime_dir / 'checkpoints'
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _checkpoint_path(self, audio_sha256, n_items, sr_model, input_frames):
        info = self.model_info or {}
        sig = '|'.join([
            str(audio_sha256), str(n_items), str(sr_model), str(input_frames),
            str(info.get('source_revision') or ''), str(info.get('checkpoint_sha256') or ''),
        ])
        name = 'mt3cp_' + hashlib.sha256(sig.encode('utf-8')).hexdigest()[:32] + '.pkl'
        return self._checkpoint_dir() / name

    def _prune_checkpoints(self, current=None, keep=8, max_age_sec=7 * 24 * 3600):
        try:
            files = sorted(self._checkpoint_dir().glob('mt3cp_*.pkl'), key=lambda p: p.stat().st_mtime, reverse=True)
            now = time.time()
            kept = 0
            for p in files:
                try:
                    if current is not None and p.resolve() == Path(current).resolve():
                        kept += 1
                        continue
                    if kept >= keep or (now - p.stat().st_mtime) > max_age_sec:
                        p.unlink()
                    else:
                        kept += 1
                except Exception:
                    pass
        except Exception:
            pass

    def _load_checkpoint(self, path, n_items, num_channels):
        try:
            with open(path, 'rb') as fh:
                cp = pickle.load(fh)
            if not isinstance(cp, dict) or cp.get('version') != 1:
                return None
            if int(cp.get('n_items') or 0) != int(n_items):
                return None
            z = cp.get('zipped_per_channel')
            if not isinstance(z, list) or len(z) != int(num_channels):
                return None
            done = int(cp.get('completed_segments') or 0)
            if done <= 0 or done > int(n_items):
                return None
            cp['completed_segments'] = done
            return cp
        except Exception as e:
            try:
                print('[mt3 checkpoint] load failed (starting fresh): %s' % e, flush=True)
            except Exception:
                pass
            return None

    def _save_checkpoint(self, path, data):
        try:
            path = Path(path)
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_name(path.name + '.tmp')
            with open(tmp, 'wb') as fh:
                pickle.dump(data, fh, protocol=pickle.HIGHEST_PROTOCOL)
            os.replace(str(tmp), str(path))
        except Exception as e:
            try:
                print('[mt3 checkpoint] save failed (task continues, resume unavailable): %s' % e, flush=True)
            except Exception:
                pass

    def _check_source(self):
        if not self.source_dir:
            raise Mt3RuntimeError('source-missing', '未配置 YourMT3 上游源码目录（--source-dir 或 MSP_YOURMT3_SRC）；本仓库不复制上游源码')
        if not (self.source_dir / 'model_helper.py').is_file() or not (self.source_dir / 'amt' / 'src' / 'model' / 'ymt3.py').is_file():
            raise Mt3RuntimeError('source-invalid', 'YourMT3 源码目录不完整（需要 model_helper.py 与 amt/src/model/ymt3.py）：' + str(self.source_dir))
        if not self._source_revision:
            self._source_revision = _source_revision(self.source_dir)

    def _prepare_checkpoint(self):
        if not self.checkpoint.is_file():
            raise Mt3RuntimeError('checkpoint-missing', '模型 checkpoint 不存在：' + str(self.checkpoint))
        model_meta, file_meta = _read_manifest(self.manifest)
        size = self.checkpoint.stat().st_size
        if size != file_meta['sizeBytes']:
            raise Mt3RuntimeError('checkpoint-size-mismatch', 'checkpoint 大小不符：%d != %d' % (size, file_meta['sizeBytes']), {'actual': size, 'expected': file_meta['sizeBytes']})
        sha = _sha256_file(self.checkpoint)
        if sha.lower() != str(file_meta['sha256']).lower():
            raise Mt3RuntimeError('checkpoint-sha256-mismatch', 'checkpoint SHA256 不符：%s != %s' % (sha, file_meta['sha256']), {'actual': sha, 'expected': file_meta['sha256']})
        self._checkpoint_sha256 = sha
        rel = Path(file_meta['path'])
        parts = rel.parts
        if len(parts) < 5 or parts[0] != 'logs':
            raise Mt3RuntimeError('checkpoint-manifest-invalid', 'manifest checkpoint path 不符合预期：' + str(rel))
        project, exp_id, filename = parts[1], parts[2], parts[-1]
        runtime = self.runtime_dir
        runtime.mkdir(parents=True, exist_ok=True)
        target = runtime / 'amt' / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() or target.is_symlink():
            target.unlink()
        try:
            os.link(str(self.checkpoint), str(target))
        except Exception as e:
            raise Mt3RuntimeError('checkpoint-link-failed', '无法在 runtime 中硬链接 checkpoint：' + str(e))
        return project, exp_id, filename, target, model_meta, file_meta

    def load(self):
        with self._load_lock:
            if self.model is not None:
                return dict(self.model_info or {}, already_loaded=True)
            ps = self._psutil()
            vm = ps.virtual_memory()
            if self.min_available_mb and vm.available < self.min_available_mb * 1024 * 1024:
                raise Mt3RuntimeError('low-memory', '可用系统内存不足，拒绝加载模型：%.1f MB（阈值 %.0f MB）' % (_mb(vm.available), self.min_available_mb), self.memory())
            self._check_source()
            self.set_memory_before_load()
            project, exp_id, filename, runtime_ckpt, model_meta, file_meta = self._prepare_checkpoint()
            result = {'started_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'source_dir': str(self.source_dir), 'source_revision': self._source_revision, 'checkpoint': str(self.checkpoint), 'checkpoint_sha256': self._checkpoint_sha256, 'runtime_dir': str(self.runtime_dir)}
            try:
                self.runtime_dir.mkdir(parents=True, exist_ok=True)
                cache = self.runtime_dir / 'hf_cache'
                cache.mkdir(parents=True, exist_ok=True)
                os.environ['HF_HOME'] = str(cache)
                os.environ['HF_HUB_OFFLINE'] = '1'
                os.environ['TRANSFORMERS_OFFLINE'] = '1'
                os.environ['WANDB_MODE'] = 'disabled'
                os.environ['WANDB_DISABLED'] = 'true'
                os.environ.setdefault('OMP_NUM_THREADS', '2')
                os.environ.setdefault('MKL_NUM_THREADS', '2')
                try:
                    sys.stdout.reconfigure(encoding='utf-8', errors='backslashreplace')
                    sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
                except Exception:
                    pass
                sys.path.insert(0, str(self.source_dir / 'amt' / 'src'))
                sys.path.insert(0, str(self.source_dir))
                os.chdir(str(self.runtime_dir))
                t_import0 = time.perf_counter()
                import torch
                import torchaudio
                import model_helper
                from model_helper import load_model_checkpoint, transcribe
                from utils.audio import slice_padded_array
                from utils.note2event import mix_notes
                from utils.event2note import merge_zipped_note_events_and_ties_to_notes
                from utils.utils import write_model_output_as_midi
                try:
                    torch.set_num_threads(int(os.environ.get('OMP_NUM_THREADS', '2')))
                except Exception:
                    pass
                import_ms = (time.perf_counter() - t_import0) * 1000
                self._torch = torch
                self._torchaudio = torchaudio
                self._model_helper = model_helper
                self._transcribe_fn = transcribe
                self._slice_padded_array = slice_padded_array
                self._mix_notes = mix_notes
                self._merge_zipped = merge_zipped_note_events_and_ties_to_notes
                self._write_midi = write_model_output_as_midi
                orig_torch_load = torch.load
                load_stats = {'checkpoint_load_ms': 0.0, 'calls': 0}
                def timed_torch_load(*a, **kw):
                    t0 = time.perf_counter()
                    out = orig_torch_load(*a, **kw)
                    load_stats['checkpoint_load_ms'] += (time.perf_counter() - t0) * 1000
                    load_stats['calls'] += 1
                    return out
                torch.load = timed_torch_load
                try:
                    t_load0 = time.perf_counter()
                    model_args = ['%s@%s' % (exp_id, filename), '-p', project, '-pr', self.precision, '-g', '1']
                    model = load_model_checkpoint(args=model_args, device='cpu')
                    load_total_ms = (time.perf_counter() - t_load0) * 1000
                finally:
                    torch.load = orig_torch_load
                self.model = model
                self.model_ref = weakref.ref(model)
                self._loaded_at = time.time()
                self._unloaded_at = 0.0
                result.update({
                    'success': True, 'model_loaded': True, 'device': 'cpu', 'precision': self.precision,
                    'torch': torch.__version__, 'torchaudio': torchaudio.__version__, 'torch_cuda_available': bool(torch.cuda.is_available()),
                    'model_class': type(model).__name__, 'model_training': bool(getattr(model, 'training', False)),
                    'phases': {'import_ms': round(import_ms, 1), 'load_total_ms': round(load_total_ms, 1), 'torch_load_checkpoint_ms': round(load_stats['checkpoint_load_ms'], 1), 'model_init_approx_ms': round(max(0.0, load_total_ms - load_stats['checkpoint_load_ms']), 1)},
                    'memory': {'before': self._initial_memory, 'after_load': self.memory()} if hasattr(self, '_initial_memory') else {'after_load': self.memory()},
                })
                self.model_info = result
                return result
            except Mt3RuntimeError:
                self.model = None
                self.model_ref = None
                gc.collect()
                raise
            except Exception as e:
                self.model = None
                self.model_ref = None
                gc.collect()
                result.update({'success': False, 'model_loaded': False, 'error_type': type(e).__name__, 'error': str(e), 'traceback': traceback.format_exc()})
                self.model_info = result
                raise Mt3RuntimeError('model-load-failed', 'YourMT3 模型加载失败：' + str(e), result) from e

    def status(self):
        return {
            'loaded': self.model is not None,
            'model_ref_alive': bool(self.model_ref() is not None) if self.model_ref is not None else False,
            'source_dir': str(self.source_dir) if self.source_dir else '',
            'source_revision': self._source_revision,
            'checkpoint': str(self.checkpoint),
            'checkpoint_sha256': self._checkpoint_sha256,
            'device': 'cpu', 'precision': self.precision,
            'loaded_at': self._loaded_at,
            'unloaded_at': self._unloaded_at,
            'max_audio_sec': self.max_audio_sec,
            'segment_estimate_mb': self.segment_estimate_mb,
            'batch_size': self.batch_size,
            'min_available_mb': self.min_available_mb,
            'min_task_available_mb': self.min_task_available_mb,
        }

    def transcribe(self, audio_path, track_name='mt3_task', progress_cb=None, cancel_check=None):
        """Real upstream YourMT3+ inference with true segment progress and safe cancel checks.

        Mirrors model_helper.transcribe exactly, but loops model.inference_file() in batches of
        8 upstream segments so progress is based on completed batches and cancel can be checked
        between batches. Upstream's input window is 32767 samples at 16 kHz (~2.048 s); the last
        partial window is zero-padded by upstream slice_padded_array(). No per-segment MIDI files
        are concatenated: notes are merged in one absolute timeline and written once by
        upstream write_model_output_as_midi().
        """
        if self.model is None or self._torchaudio is None or self._torch is None or self._slice_padded_array is None:
            raise Mt3RuntimeError('model-not-loaded', '模型未加载，请先调用 /v1/models/yourmt3plus/load')
        audio = Path(audio_path).resolve()
        if not audio.is_file():
            raise Mt3RuntimeError('audio-missing', '音频文件不存在：' + str(audio))
        ps = self._psutil()
        vm = ps.virtual_memory()
        if self.min_task_available_mb and vm.available < self.min_task_available_mb * 1024 * 1024:
            raise Mt3RuntimeError('low-memory', '可用系统内存不足，拒绝任务：%.1f MB（阈值 %.0f MB）' % (_mb(vm.available), self.min_task_available_mb), {'memory': self.memory()})
        ta = self._torchaudio
        torch = self._torch
        try:
            info = ta.info(str(audio))
            audio_info = {'sample_rate': int(info.sample_rate), 'channels': int(info.num_channels), 'frames': int(info.num_frames), 'duration_sec': round(float(info.num_frames) / max(1, int(info.sample_rate)), 3)}
        except Exception as e:
            raise Mt3RuntimeError('audio-decode-failed', '无法读取音频信息（请使用 WAV/FLAC 等受支持格式）：' + str(e))
        if self.max_audio_sec and audio_info['duration_sec'] > self.max_audio_sec:
            raise Mt3RuntimeError('audio-too-long', '音频时长 %.2fs 超过显式上限 %.1fs（可用 MSP_MT3_MAX_AUDIO_SEC 调整；默认 0=不设硬时长上限）' % (audio_info['duration_sec'], self.max_audio_sec), {'audio': audio_info, 'max_audio_sec': self.max_audio_sec})
        audio_cfg = getattr(self.model, 'audio_cfg', {}) or {}
        sr_model = int(audio_cfg.get('sample_rate', 16000))
        input_frames = int(audio_cfg.get('input_frames', 32767))
        segment_sec = float(input_frames) / float(max(1, sr_model))
        estimated_segments = max(1, int(math.ceil(audio_info['duration_sec'] * sr_model / max(1, input_frames))))
        audio_info['estimated_segments'] = estimated_segments
        audio_info['segment_sec'] = round(segment_sec, 6)
        required_mb = float(self.min_task_available_mb) + estimated_segments * float(self.segment_estimate_mb)
        if required_mb and vm.available < required_mb * 1024 * 1024:
            raise Mt3RuntimeError('low-memory', '可用系统内存不足，拒绝长音频任务：时长 %.1fs / 估计 %d 段，需要至少 %.1f MB，当前可用 %.1f MB' % (audio_info['duration_sec'], estimated_segments, required_mb, _mb(vm.available)), {
                'audio': audio_info, 'requiredAvailableMb': round(required_mb, 1), 'systemAvailableMb': _mb(vm.available), 'segmentEstimateMb': self.segment_estimate_mb,
            })

        def notify(stage, pct, info_dict=None):
            if progress_cb:
                try:
                    progress_cb(stage, max(0.0, min(1.0, float(pct))), info_dict or {})
                except Exception:
                    pass

        def check_cancel(stage):
            if cancel_check:
                try:
                    cancelled = bool(cancel_check())
                except Exception:
                    cancelled = False
                if cancelled:
                    raise Mt3RuntimeError('cancelled', '任务已取消（上游分段边界：%s）' % stage, {'stage': stage})

        resample_calls = []
        orig_resample = ta.functional.resample
        def wrapped_resample(waveform, orig_freq, new_freq, *a, **kw):
            resample_calls.append({'orig_freq': orig_freq, 'new_freq': new_freq, 'input_shape': list(waveform.shape)})
            return orig_resample(waveform, orig_freq, new_freq, *a, **kw)
        ta.functional.resample = wrapped_resample
        t0 = time.perf_counter()
        timings = {}
        try:
            check_cancel('before_load')
            notify('audio', 0.02, {'durationSec': audio_info['duration_sec'], 'estimatedSegments': estimated_segments, 'segmentSec': round(segment_sec, 6), 'stageLabel': '音频解析'})
            t_pre = time.perf_counter()
            audio_t, sr_in = ta.load(uri=str(audio))
            audio_t = torch.mean(audio_t, dim=0).unsqueeze(0)
            audio_t = ta.functional.resample(audio_t, sr_in, sr_model)
            audio_segments = self._slice_padded_array(audio_t, input_frames, input_frames)
            audio_segments = torch.from_numpy(audio_segments.astype('float32')).to(torch.device('cpu')).unsqueeze(1)
            n_items = int(audio_segments.shape[0])
            start_secs_file = [input_frames * i / float(sr_model) for i in range(n_items)]
            timings['preprocess_ms'] = round((time.perf_counter() - t_pre) * 1000, 1)
            check_cancel('after_preprocess')
            num_channels = int(self.model.task_manager.num_decoding_channels)
            bsz = int(self.batch_size)
            batches = int(math.ceil(n_items / float(bsz)))
            audio_sha = _sha256_file(audio)
            checkpoint_path = self._checkpoint_path(audio_sha, n_items, sr_model, input_frames)
            self._prune_checkpoints(current=checkpoint_path)
            resume_from = 0
            checkpoint = self._load_checkpoint(checkpoint_path, n_items, num_channels)
            if checkpoint is not None:
                resume_from = int(checkpoint.get('completed_segments') or 0)
                zipped_per_channel = checkpoint.get('zipped_per_channel') or [[] for _ in range(num_channels)]
            else:
                zipped_per_channel = [[] for _ in range(num_channels)]
            notify('preprocess', 0.10, {
                'segments': n_items, 'estimatedSegments': estimated_segments, 'resumedFrom': resume_from,
                'stageLabel': ('续跑：从第 %d/%d 段继续' % (resume_from, n_items)) if resume_from > 0 else '音频预处理',
            })
            if resume_from > 0:
                notify('inference', 0.12 + 0.78 * (float(resume_from) / float(max(1, n_items))), {
                    'completedSegments': resume_from, 'totalSegments': n_items, 'batches': batches,
                    'resumedFrom': resume_from, 'stageLabel': '续跑：从第 %d/%d 段开始' % (resume_from, n_items),
                })
            t_inf = time.perf_counter()
            for bi, start in enumerate(range(resume_from, n_items, bsz)):
                check_cancel('before_batch_%d/%d' % (bi + 1, batches))
                vm_b = ps.virtual_memory()
                req_b = float(self.min_task_available_mb) + (n_items - start) * float(self.segment_estimate_mb)
                if self.min_task_available_mb and vm_b.available < (self.min_task_available_mb * 1024 * 1024):
                    raise Mt3RuntimeError('low-memory', '推理过程中可用内存不足（%.1f MB < %.0f MB），安全停止；未返回部分结果' % (_mb(vm_b.available), self.min_task_available_mb), {'stage': 'inference', 'batch': bi + 1, 'audio': audio_info})
                batch = audio_segments[start:start + bsz]
                preds_list, _ = self.model.inference_file(bsz=bsz, audio_segments=batch)
                batch_starts = start_secs_file[start:start + bsz]
                for ch in range(num_channels):
                    pred_ch = [arr[:, ch, :] for arr in preds_list]
                    # Upstream passes return_events=True; its Tokenizer.decode always returns 5 values.
                    zipped_batch, _events, _err = self.model.task_manager.detokenize_list_batches(pred_ch, batch_starts, return_events=True)
                    zipped_per_channel[ch].extend(zipped_batch)
                del preds_list, batch
                done = min(start + bsz, n_items)
                self._save_checkpoint(checkpoint_path, {
                    'version': 1, 'audio_sha256': audio_sha, 'n_items': n_items,
                    'completed_segments': done, 'num_channels': num_channels,
                    'zipped_per_channel': zipped_per_channel, 'updated_at': time.time(),
                    'audio_info': dict(audio_info),
                    'source_revision': (self.model_info or {}).get('source_revision', ''),
                    'checkpoint_sha256': (self.model_info or {}).get('checkpoint_sha256', ''),
                })
                notify('inference', 0.12 + 0.78 * (float(done) / float(max(1, n_items))), {
                    'completedSegments': done, 'totalSegments': n_items, 'batch': bi + 1, 'batches': batches,
                    'stageLabel': '分段推理 %d/%d 段' % (done, n_items),
                })
                check_cancel('after_batch_%d/%d' % (bi + 1, batches))
            timings['inference_ms'] = round((time.perf_counter() - t_inf) * 1000, 1)
            del audio_segments, audio_t
            notify('merge', 0.92, {'segments': n_items, 'batches': batches, 'stageLabel': '合并分段结果'})
            check_cancel('before_merge')
            t_post = time.perf_counter()
            pred_notes_in_file = []
            for ch in range(num_channels):
                pred_notes_ch, _err = self._merge_zipped(zipped_per_channel[ch])
                pred_notes_in_file.append(pred_notes_ch)
            pred_notes = self._mix_notes(pred_notes_in_file)
            check_cancel('before_midi')
            notify('midi', 0.96, {'segments': n_items, 'stageLabel': '写入 MIDI'})
            self._write_midi(pred_notes, './', str(track_name), self.model.midi_output_inverse_vocab)
            timings['merge_post_ms'] = round((time.perf_counter() - t_post) * 1000, 1)
        except Mt3RuntimeError:
            raise
        except Exception as e:
            raise Mt3RuntimeError('inference-failed', 'YourMT3 推理失败：' + str(e), {'traceback': traceback.format_exc(), 'audio_info': audio_info})
        finally:
            ta.functional.resample = orig_resample
        total_ms = (time.perf_counter() - t0) * 1000
        midi = (self.runtime_dir / 'model_output' / (str(track_name) + '.mid')).resolve()
        if not midi.is_file():
            raise Mt3RuntimeError('midi-missing', '上游推理未生成 MIDI 文件：' + str(midi))
        return {
            'midi_path': str(midi),
            'inference_ms': round(total_ms, 1),
            'timings': timings,
            'audio_info': audio_info,
            'segments': n_items,
            'estimated_segments': estimated_segments,
            'segment_sec': round(segment_sec, 6),
            'batches': batches,
            'batch_size': bsz,
            'resumed': resume_from > 0,
            'resumed_from_segment': resume_from,
            'resample_calls': resample_calls,
            'memory': self.memory(),
            'model_version': (self.model_info or {}).get('source_revision', ''),
        }


    def unload(self):
        with self._load_lock:
            if self.model is None:
                return {'unloaded': True, 'was_loaded': False, 'model_ref_released': True, 'memory': self.memory()}
            before = self.memory()
            ref = self.model_ref
            self.model = None
            self.model_ref = None
            if self._torch is not None:
                try:
                    import torch
                    torch.cuda.empty_cache() if torch.cuda.is_available() else None
                except Exception:
                    pass
            gc.collect()
            gc.collect()
            alive = bool(ref() is not None) if ref is not None else False
            self._unloaded_at = time.time()
            after = self.memory()
            return {
                'unloaded': True, 'was_loaded': True, 'model_ref_released': not alive,
                'model_ref_still_alive': alive, 'memory_before': before, 'memory_after': after,
                'note': 'Python GC 已执行；RSS/系统可用内存不一定立即完全归还（torch/模块和分配器缓存可能保留）。'
            }

    def set_memory_before_load(self):
        try:
            self._initial_memory = self.memory()
        except Exception:
            self._initial_memory = None

    def __del__(self):
        try:
            self.model = None
        except Exception:
            pass
