#!/usr/bin/env python
"""Music Studio Pro local YourMT3+ HTTP inference service.

Protocol matches js/ai/adapters/local-service.js exactly:
  GET  /health
  GET  /v1/models/{modelId}
  POST /v1/models/{modelId}/load | /unload
  POST /v1/tasks  (multipart: audio, type=transcribe, model=yourmt3plus, options=JSON)
  GET  /v1/tasks/{taskId}
  GET  /v1/tasks/{taskId}/result
  POST /v1/tasks/{taskId}/cancel

Design constraints for the 8GB Windows machine:
  * no model load at service start (lazy, explicit /load only)
  * one worker thread, FIFO serial queue, one model instance
  * memory checks before model load and before every task
  * audio length safety limit (default 30s, configurable)
  * one real upstream model instance; no mock fallback in production runtime
  * cancellation is truthful: queued tasks cancel immediately; a running upstream
    inference cannot be interrupted safely, so it enters 'cancelling' and only becomes
    'cancelled' after the upstream inference returns (result discarded)
  * task/load/unload memory and timings are recorded
"""
import argparse
import gc
import json
import math
import os
import shutil
import sys
import tempfile
import threading
import time
import traceback
import uuid
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

import psutil
import soundfile as sf
import uvicorn
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteHTTPException

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from runtime import YourMT3Runtime, Mt3RuntimeError, ROOT, DEFAULT_CHECKPOINT, DEFAULT_RUNTIME, DEFAULT_MANIFEST
from midi_ir import convert_midi_to_ir, MidiConversionError

MODEL_ID = 'yourmt3plus'
SERVICE_VERSION = 'mt3-service-1'
MODEL_SAMPLE_RATE = 16000
MODEL_INPUT_FRAMES = 32767
TRACK_POLICIES = ('preserve', 'conservative', 'automatic')
STEM_HINTS = ('vocals', 'drums', 'bass', 'other')
STEM_MODES = ('force', 'multi')

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='backslashreplace')
    sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
except Exception:
    pass


class ServiceError(Exception):
    def __init__(self, code, message, status_code=400, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = int(status_code)
        self.detail = detail


class TaskCancelled(Exception):
    pass


def mb(n):
    return round(float(n) / (1024 * 1024), 1)


def memory_snapshot():
    vm = psutil.virtual_memory()
    proc = psutil.Process()
    mi = proc.memory_info()
    return {
        'system_total_mb': mb(vm.total),
        'system_available_mb': mb(vm.available),
        'process_rss_mb': mb(mi.rss),
        'process_peak_working_set_mb': mb(getattr(mi, 'peak_wset', 0) or mi.rss),
    }


@dataclass
class ServiceConfig:
    host: str = '127.0.0.1'
    port: int = 8792
    max_queue: int = 4
    # 0 / None disables the legacy hard duration cap; long audio is guarded by memory +
    # file-size + segment-count estimates instead (set a positive value to opt back into a cap).
    max_audio_sec: float = 0.0
    segment_estimate_mb: float = 0.5
    track_policy: str = 'automatic'
    min_available_mb: float = 600.0
    min_task_available_mb: float = 400.0
    shutdown_wait_sec: float = 90.0
    runtime_dir: str = str(DEFAULT_RUNTIME)
    node_bin: Optional[str] = None
    max_history: int = 100
    max_upload_bytes: int = 256 * 1024 * 1024


class ModelService:
    def __init__(self, runtime, config=None):
        self.runtime = runtime
        self.config = config or ServiceConfig()
        self._lock = threading.RLock()
        self._cv = threading.Condition(self._lock)
        self._queue = deque()
        self._tasks = {}
        self._current = None
        self._shutting_down = False
        self._model_loading = False
        self._model_error = None
        self._last_load = None
        self._last_unload = None
        self._started_at = time.time()
        self._uploads_dir = Path(getattr(runtime, 'runtime_dir', self.config.runtime_dir)) / 'uploads'
        self._uploads_dir.mkdir(parents=True, exist_ok=True)
        self._memory_start = memory_snapshot()
        self._worker = threading.Thread(target=self._worker_loop, name='mt3-worker', daemon=True)
        self._worker.start()

    # ---------- helpers ----------
    def _model_loaded(self):
        try:
            st = self.runtime.status() if hasattr(self.runtime, 'status') else {}
            return bool(st.get('loaded'))
        except Exception:
            return False

    def _runtime_status(self):
        try:
            return self.runtime.status() if hasattr(self.runtime, 'status') else {}
        except Exception as e:
            return {'loaded': False, 'status_error': str(e)}

    def _has_active_work(self):
        # Once a task reached a terminal state its worker no longer touches the model;
        # this avoids a spurious engine-busy between task result publication and worker cleanup.
        current_active = self._current is not None and self._current.get('state') in ('running', 'cancelling')
        return bool(self._queue) or current_active

    def _public_task(self, task, include_result=True):
        out = {
            'id': task['id'], 'taskId': task['id'], 'state': task['state'],
            'progress': task.get('progress', 0.0), 'label': task.get('label', ''),
            'audioName': task.get('audio_name', ''), 'durationSec': task.get('duration_sec', 0.0),
            'createdAt': task.get('created_at'), 'startedAt': task.get('started_at'), 'endedAt': task.get('ended_at'),
            'cancelRequested': bool(task.get('cancel_requested')), 'cancelStage': task.get('cancel_stage', ''),
            'error': task.get('error'), 'errorCode': task.get('error_code'),
            'inferenceMs': task.get('inference_ms'),
            'estimatedSegments': task.get('estimated_segments'), 'segments': task.get('segments'),
            'batches': task.get('batches'), 'completedSegments': task.get('completed_segments'),
            'trackPolicy': task.get('track_policy') or (task.get('options') or {}).get('trackPolicy'),
            'stem': task.get('stem'),
            'stemMode': task.get('stem_mode') or 'force',
            'stemFilter': bool(task.get('stem_filter')),
            'minTrackNotes': int(task.get('min_track_notes') or 0),
            'dedupeCrossTrack': bool(task.get('dedupe_cross_track')),
            'resumedFrom': task.get('resumed_from', 0),
            'progressStage': task.get('progress_stage', ''),
            'metrics': task.get('metrics') or {},
        }
        if task.get('midi_path'):
            out['midiPath'] = task.get('midi_path')
        if include_result and task['state'] == 'completed':
            out['result'] = task.get('result')
        return out

    def _memory_limits(self):
        return {
            'min_available_mb': self.config.min_available_mb,
            'min_task_available_mb': self.config.min_task_available_mb,
            'max_audio_sec': self.config.max_audio_sec,
            'segment_estimate_mb': self.config.segment_estimate_mb,
            'track_policy': self.config.track_policy,
            'stem_hint_supported': True,
            'max_queue': self.config.max_queue,
            'note': '8GB Windows 本机安全阈值；可通过环境变量/启动参数调整。',
        }

    def _assert_can_accept(self):
        if self._shutting_down:
            raise ServiceError('shutting-down', '服务正在关闭，不再接受新任务', 503)
        if self._model_loading:
            raise ServiceError('model-loading', '模型正在加载，请稍后再提交任务', 409)
        if not self._model_loaded():
            raise ServiceError('model-not-loaded', '模型未加载，请先调用 /v1/models/' + MODEL_ID + '/load 显式加载', 409)
        mem = memory_snapshot()
        if mem['system_available_mb'] < self.config.min_task_available_mb:
            raise ServiceError('low-memory', '可用系统内存不足，拒绝任务：%.1f MB（阈值 %.0f MB）' % (mem['system_available_mb'], self.config.min_task_available_mb), 503, {'memory': mem})
        if len(self._queue) >= self.config.max_queue:
            raise ServiceError('queue-full', '任务队列已满（%d），拒绝新任务' % len(self._queue), 429, {'queue': len(self._queue), 'max_queue': self.config.max_queue})

    # ---------- health / model ----------
    def health(self):
        with self._lock:
            q = len(self._queue)
            current = self._public_task(self._current, include_result=False) if self._current else None
            loading = self._model_loading
            err = self._model_error
            last_load = self._last_load
            last_unload = self._last_unload
        st = self._runtime_status()
        mem = memory_snapshot()
        return {
            'ok': True, 'engine': 'yourmt3plus', 'version': SERVICE_VERSION,
            'model': MODEL_ID, 'backend': 'yourmt3plus', 'device': 'cpu', 'state': 'loading' if loading else ('ready' if st.get('loaded') else 'not_loaded'),
            'loaded': bool(st.get('loaded')), 'loading': loading, 'error': err,
            'busy': current is not None, 'currentTask': current, 'queue': q, 'maxQueue': self.config.max_queue,
            'stats': {'tasks': len(self._tasks), 'queued': q},
            'models': [{
                'id': MODEL_ID, 'loaded': bool(st.get('loaded')), 'state': 'ready' if st.get('loaded') else ('error' if err else 'not_loaded'),
                'device': 'cpu', 'modelVersion': st.get('source_revision') or '', 'sourceRevision': st.get('source_revision') or '',
                'precision': st.get('precision', '32'), 'maxAudioSec': self.config.max_audio_sec,
                'checkpointSha256': st.get('checkpoint_sha256', ''),
            }],
            'limits': self._memory_limits(),
            'memory': mem,
            'lastLoad': last_load, 'lastUnload': last_unload,
            'startedAt': self._started_at,
        }

    def model_info(self, model_id=MODEL_ID):
        if model_id != MODEL_ID:
            raise ServiceError('model-not-found', '未知模型：' + str(model_id), 404)
        h = self.health()
        return {'ok': True, **h['models'][0], 'memory': h['memory'], 'limits': h['limits'], 'lastLoad': h['lastLoad'], 'lastUnload': h['lastUnload']}

    def load_model(self, model_id=MODEL_ID):
        if model_id != MODEL_ID:
            raise ServiceError('model-not-found', '未知模型：' + str(model_id), 404)
        with self._lock:
            if self._model_loaded():
                st = self.runtime.status()
                return {'ok': True, 'alreadyLoaded': True, 'modelId': MODEL_ID, 'modelVersion': st.get('source_revision', ''), 'device': 'cpu', 'memory': memory_snapshot()}
            if self._model_loading:
                raise ServiceError('model-loading', '模型正在加载中', 409)
            if self._has_active_work():
                raise ServiceError('engine-busy', '服务正有任务执行/排队，不能加载模型', 409)
            mem_before = memory_snapshot()
            if mem_before['system_available_mb'] < self.config.min_available_mb:
                raise ServiceError('low-memory', '可用系统内存不足，拒绝加载模型：%.1f MB（阈值 %.0f MB）' % (mem_before['system_available_mb'], self.config.min_available_mb), 503, {'memory': mem_before})
            self._model_loading = True
            self._model_error = None
        t0 = time.perf_counter()
        try:
            info = self.runtime.load()
        except Mt3RuntimeError as e:
            with self._lock:
                self._model_loading = False
                self._model_error = e.message
            raise ServiceError('model-load-failed' if e.code != 'low-memory' else 'low-memory', e.message, 503 if e.code == 'low-memory' else 500, e.detail)
        except Exception as e:
            with self._lock:
                self._model_loading = False
                self._model_error = str(e)
            raise ServiceError('model-load-failed', '模型加载失败：' + str(e), 500, {'traceback': traceback.format_exc()})
        load_ms = (time.perf_counter() - t0) * 1000
        mem_after = memory_snapshot()
        result = {
            'ok': True, 'modelId': MODEL_ID, 'modelVersion': (info or {}).get('source_revision', ''),
            'device': 'cpu', 'precision': (info or {}).get('precision', self.runtime.precision if hasattr(self.runtime, 'precision') else '32'),
            'bytes': 0, 'loadMs': round(load_ms, 1),
            'load': info, 'memoryBefore': mem_before, 'memoryAfter': mem_after,
            'note': '真实 YourMT3+ 模型已在 CPU 加载；此请求完成了模型初始化与 checkpoint 读取。',
        }
        with self._lock:
            self._model_loading = False
            self._model_error = None
            self._last_load = {'at': time.time(), 'loadMs': round(load_ms, 1), 'memoryBefore': mem_before, 'memoryAfter': mem_after, 'info': info}
        return result

    def unload_model(self, model_id=MODEL_ID):
        if model_id != MODEL_ID:
            raise ServiceError('model-not-found', '未知模型：' + str(model_id), 404)
        with self._lock:
            if self._model_loading:
                raise ServiceError('model-loading', '模型正在加载中，不能卸载', 409)
            if self._has_active_work():
                raise ServiceError('engine-busy', '有任务正在执行或排队，不能卸载模型', 409)
            was_loaded = self._model_loaded()
        mem_before = memory_snapshot()
        try:
            res = self.runtime.unload() if was_loaded else {'unloaded': True, 'was_loaded': False, 'model_ref_released': True}
        except Exception as e:
            raise ServiceError('unload-failed', '模型卸载失败：' + str(e), 500, {'traceback': traceback.format_exc()})
        mem_after = memory_snapshot()
        out = {
            'ok': True, 'modelId': MODEL_ID, 'wasLoaded': was_loaded, 'unload': res,
            'memoryBefore': mem_before, 'memoryAfter': mem_after, 'memory': mem_after,
            'note': 'Python GC 已执行；模型对象是否释放见 unload.modelRefReleased。RSS/系统内存不保证立即完全归还。',
        }
        with self._lock:
            self._last_unload = {'at': time.time(), 'wasLoaded': was_loaded, 'result': res, 'memoryBefore': mem_before, 'memoryAfter': mem_after}
            self._model_error = None
        return out

    # ---------- tasks ----------
    def submit_task(self, audio_path, audio_name='', duration_sec=0.0, options=None, track_name=None,
                    track_policy=None, estimated_segments=None, stem=None, stem_mode=None,
                    stem_filter=False, min_track_notes=0, dedupe_cross_track=False):
        policy = track_policy or self.config.track_policy
        if policy not in TRACK_POLICIES:
            raise ServiceError('invalid-options', '未知轨道策略：%s（可选 preserve/conservative/automatic）' % policy, 400)
        with self._lock:
            self._assert_can_accept()
            if len(self._queue) >= self.config.max_queue:
                raise ServiceError('queue-full', '任务队列已满', 429)
            tid = 'task-' + uuid.uuid4().hex[:12]
            task = {
                'id': tid, 'state': 'queued', 'progress': 0.0, 'label': '排队中',
                'created_at': time.time(), 'started_at': None, 'ended_at': None,
                'cancel_requested': False, 'cancel_stage': '', 'cancel_requested_at': None,
                'error': None, 'error_code': None, 'audio_path': str(audio_path), 'audio_name': audio_name,
                'duration_sec': float(duration_sec or 0.0), 'options': options or {}, 'result': None,
                'midi_path': '', 'track_name': track_name or ('mt3_' + tid.replace('-', '_')),
                'track_policy': policy, 'stem': stem, 'stem_mode': stem_mode or 'force',
                'stem_filter': bool(stem_filter), 'min_track_notes': int(min_track_notes or 0),
                'dedupe_cross_track': bool(dedupe_cross_track),
                'estimated_segments': int(estimated_segments) if estimated_segments else None,
                'segments': None, 'batches': None, 'completed_segments': 0, 'progress_stage': 'queued',
                'resumed_from': 0,
                'metrics': {'queued_at': time.time()}, 'inference_ms': None,
            }
            self._tasks[tid] = task
            self._queue.append(task)
            self._cv.notify_all()
            self._prune_history()
            return self._public_task(task, include_result=False)

    def _prune_history(self):
        if len(self._tasks) <= self.config.max_history:
            return
        done = [t for t in self._tasks.values() if t['state'] in ('completed', 'failed', 'cancelled')]
        done.sort(key=lambda x: x.get('ended_at') or 0)
        for t in done[:max(0, len(self._tasks) - self.config.max_history)]:
            self._tasks.pop(t['id'], None)

    def get_task(self, task_id):
        with self._lock:
            t = self._tasks.get(task_id)
            if not t:
                raise ServiceError('task-not-found', '任务不存在：' + str(task_id), 404)
            return self._public_task(t)

    def get_task_result(self, task_id):
        with self._lock:
            t = self._tasks.get(task_id)
            if not t:
                raise ServiceError('task-not-found', '任务不存在：' + str(task_id), 404)
            if t['state'] == 'completed':
                return {'ok': True, 'taskId': task_id, 'state': t['state'], 'result': t.get('result')}
            if t['state'] in ('failed', 'cancelled'):
                raise ServiceError('task-not-completed', '任务未成功完成：' + t['state'], 409, {'state': t['state'], 'error': t.get('error'), 'errorCode': t.get('error_code')})
            raise ServiceError('task-not-completed', '任务尚未完成：' + t['state'], 409, {'state': t['state']})

    def cancel_task(self, task_id):
        removed_path = None
        with self._lock:
            t = self._tasks.get(task_id)
            if not t:
                raise ServiceError('task-not-found', '任务不存在：' + str(task_id), 404)
            if t['state'] == 'queued':
                try:
                    self._queue.remove(t)
                except ValueError:
                    pass
                t['state'] = 'cancelled'
                t['cancel_requested'] = True
                t['cancel_stage'] = 'queued'
                t['cancel_requested_at'] = time.time()
                t['ended_at'] = time.time()
                t['error'] = 'cancelled by user'
                t['error_code'] = 'cancelled'
                t['label'] = '已取消（排队中）'
                removed_path = t.get('audio_path')
                self._cv.notify_all()
                out = self._cancel_response(t, True, 'queued', True)
            elif t['state'] in ('running', 'cancelling'):
                if not t['cancel_requested']:
                    t['cancel_requested'] = True
                    t['cancel_requested_at'] = time.time()
                    t['state'] = 'cancelling'
                    t['label'] = '已请求取消，等待当前推理结束'
                    t['cancel_stage'] = 'running_requested'
                out = self._cancel_response(t, True, 'running', False)
            else:
                out = self._cancel_response(t, False, t['state'], False)
                out['alreadyFinished'] = True
        if removed_path:
            self._safe_unlink(removed_path)
        return out

    def _cancel_response(self, t, ok, stage, immediate):
        return {
            'ok': bool(ok), 'taskId': t['id'], 'state': t['state'],
            'cancelRequested': bool(t.get('cancel_requested')), 'cancelStage': t.get('cancel_stage', ''),
            'immediatelyCancelled': bool(immediate), 'interruptible': False,
            'note': ('排队任务已立即取消。' if stage == 'queued' else
                     ('已记录取消请求；上游推理无法安全中断，将在当前推理返回后丢弃结果并转为 cancelled。' if t['state'] in ('running', 'cancelling') else '任务已结束，取消无效果。')),
            'task': self._public_task(t, include_result=False),
        }

    def _worker_loop(self):
        while True:
            with self._cv:
                while not self._queue and not self._shutting_down:
                    self._cv.wait(timeout=1.0)
                if not self._queue:
                    if self._shutting_down:
                        return
                    continue
                task = self._queue.popleft()
                if task['state'] == 'cancelled':
                    continue
                self._current = task
                if task.get('cancel_requested'):
                    task['state'] = 'cancelled'
                    task['ended_at'] = time.time()
                    task['error'] = 'cancelled by user'
                    task['error_code'] = 'cancelled'
                    task['cancel_stage'] = 'before_inference'
                    self._current = None
                    path = task.get('audio_path')
                    self._cv.notify_all()
                    self._safe_unlink(path)
                    continue
                task['state'] = 'running'
                task['started_at'] = time.time()
                task['progress'] = 0.05
                task['label'] = '开始推理'
                task['metrics']['before'] = memory_snapshot()
            try:
                self._run_task(task)
            except Exception as e:
                # _run_task should catch expected errors; this is a last-resort guard.
                with self._lock:
                    if task['state'] not in ('completed', 'failed', 'cancelled'):
                        task['state'] = 'failed'
                        task['error'] = 'worker internal error: ' + str(e)
                        task['error_code'] = 'internal-error'
                        task['label'] = '失败'
                        task['ended_at'] = time.time()
                    self._current = None
                    task['metrics']['after'] = memory_snapshot()
                    self._cv.notify_all()
            finally:
                self._safe_unlink(task.get('audio_path'))
                with self._cv:
                    if self._current is task:
                        self._current = None
                    task['metrics']['after'] = memory_snapshot()
                    self._cv.notify_all()

    def _run_task(self, task):
        # Capture before metrics, then call the real runtime outside the lock.
        with self._lock:
            task['metrics']['before_inference'] = memory_snapshot()

        def progress_cb(stage, pct, info):
            info = info or {}
            with self._lock:
                if task.get('cancel_requested'):
                    return
                try:
                    p = max(0.0, min(0.98, float(pct)))
                except Exception:
                    p = float(task.get('progress', 0.0) or 0.0)
                task['progress'] = max(float(task.get('progress', 0.0) or 0.0), p)
                task['progress_stage'] = str(stage or '')
                if info.get('stageLabel'):
                    task['label'] = str(info['stageLabel'])
                if info.get('segments') is not None and task.get('segments') is None and info.get('estimatedSegments') is None:
                    task['segments'] = int(info['segments'])
                if info.get('totalSegments') is not None:
                    task['segments'] = int(info['totalSegments'])
                if info.get('completedSegments') is not None:
                    task['completed_segments'] = int(info['completedSegments'])
                if info.get('batches') is not None:
                    task['batches'] = int(info['batches'])
                if info.get('resumedFrom') is not None:
                    task['resumed_from'] = int(info['resumedFrom'])
                if not task['label']:
                    task['label'] = '识别中'

        try:
            result = self.runtime.transcribe(
                task['audio_path'], track_name=task['track_name'],
                progress_cb=progress_cb,
                cancel_check=lambda: bool(task.get('cancel_requested')),
            )
        except Mt3RuntimeError as e:
            with self._lock:
                cancelled = bool(task.get('cancel_requested')) or e.code == 'cancelled'
                if cancelled:
                    task['state'] = 'cancelled'
                    task['error'] = 'cancelled by user'
                    task['error_code'] = 'cancelled'
                    task['cancel_stage'] = 'segment_boundary' if e.code == 'cancelled' else 'after_request'
                    task['label'] = '已取消（分段边界）' if e.code == 'cancelled' else '已取消（推理未完成）'
                else:
                    task['state'] = 'failed'
                    task['error'] = e.message
                    task['error_code'] = e.code
                    task['label'] = '失败'
                task['result'] = None
                task['ended_at'] = time.time()
                task['metrics']['after_inference'] = memory_snapshot()
            return
        except Exception as e:
            with self._lock:
                cancelled = bool(task.get('cancel_requested'))
                if cancelled:
                    task['state'] = 'cancelled'
                    task['error'] = 'cancelled by user'
                    task['error_code'] = 'cancelled'
                    task['cancel_stage'] = 'after_request'
                else:
                    task['state'] = 'failed'
                    task['error'] = '推理异常：' + str(e)
                    task['error_code'] = 'inference-failed'
                task['label'] = '已取消' if cancelled else '失败'
                task['result'] = None
                task['ended_at'] = time.time()
                task['metrics']['after_inference'] = memory_snapshot()
            return
        with self._lock:
            task['metrics']['after_inference'] = memory_snapshot()
            task['inference_ms'] = (result or {}).get('inference_ms')
            task['midi_path'] = (result or {}).get('midi_path', '')
            seg = (result or {}).get('segments') or task.get('estimated_segments')
            if seg is not None:
                task['segments'] = int(seg)
            task['batches'] = (result or {}).get('batches') or task.get('batches')
            task['metrics']['timings'] = (result or {}).get('timings')
            task['metrics']['audio_info'] = (result or {}).get('audio_info')
            task['metrics']['resample_calls'] = (result or {}).get('resample_calls', [])
            task['metrics']['segment_sec'] = (result or {}).get('segment_sec')
            task['metrics']['estimated_segments'] = (result or {}).get('estimated_segments')
            task['metrics']['resumed'] = bool((result or {}).get('resumed'))
            task['resumed_from'] = int((result or {}).get('resumed_from_segment') or task.get('resumed_from') or 0)
            if task.get('cancel_requested'):
                task['state'] = 'cancelled'
                task['error'] = 'cancelled by user'
                task['error_code'] = 'cancelled'
                task['cancel_stage'] = 'after_inference'
                task['label'] = '已取消（推理结果已丢弃）'
                task['result'] = None
                task['ended_at'] = time.time()
                return
            task['progress'] = max(float(task.get('progress', 0.0) or 0.0), 0.98)
            task['progress_stage'] = 'conversion'
            task['label'] = '转换 Event IR v2'
        # Convert MIDI -> Event IR v2 via existing JS eventir/musicir contract.
        try:
            meta = {
                'modelVersion': (result or {}).get('model_version', ''),
                'device': 'cpu',
                'sourceRevision': (self._runtime_status() or {}).get('source_revision', ''),
                'trackPolicy': task.get('track_policy') or self.config.track_policy,
                'stem': task.get('stem'),
                'stemMode': task.get('stem_mode') or 'force',
                'stemFilter': bool(task.get('stem_filter')),
                'minTrackNotes': int(task.get('min_track_notes') or 0),
                'dedupeCrossTrack': bool(task.get('dedupe_cross_track')),
            }
            ir, warnings = convert_midi_to_ir((result or {}).get('midi_path'), meta=meta,
                                              node_bin=self.config.node_bin,
                                              track_policy=task.get('track_policy') or self.config.track_policy,
                                              stem=task.get('stem'), stem_mode=task.get('stem_mode') or 'force',
                                              stem_filter=bool(task.get('stem_filter')),
                                              min_track_notes=int(task.get('min_track_notes') or 0),
                                              dedupe_cross_track=bool(task.get('dedupe_cross_track')))
        except MidiConversionError as e:
            with self._lock:
                if task.get('cancel_requested'):
                    task['state'] = 'cancelled'
                    task['error'] = 'cancelled by user'
                    task['error_code'] = 'cancelled'
                    task['cancel_stage'] = 'after_conversion_request'
                    task['label'] = '已取消'
                else:
                    task['state'] = 'failed'
                    task['error'] = e.message
                    task['error_code'] = e.code
                    task['label'] = 'MIDI 转换失败'
                task['result'] = None
                task['ended_at'] = time.time()
                task['metrics']['after_convert'] = memory_snapshot()
            return
        except Exception as e:
            with self._lock:
                task['state'] = 'failed'
                task['error'] = 'MIDI → Event IR 转换异常：' + str(e)
                task['error_code'] = 'midi-convert-failed'
                task['label'] = '转换失败'
                task['result'] = None
                task['ended_at'] = time.time()
                task['metrics']['after_convert'] = memory_snapshot()
            return
        # Do not expose result if cancellation arrived during conversion.
        with self._lock:
            task['metrics']['after_convert'] = memory_snapshot()
            if task.get('cancel_requested'):
                task['state'] = 'cancelled'
                task['error'] = 'cancelled by user'
                task['error_code'] = 'cancelled'
                task['cancel_stage'] = 'after_conversion'
                task['label'] = '已取消（结果已丢弃）'
                task['result'] = None
                task['ended_at'] = time.time()
                return
            if warnings:
                ir = dict(ir)
                existing = list(ir.get('warnings') or [])
                for w in warnings:
                    sw = str(w)
                    if sw not in existing:
                        existing.append(sw)
                ir['warnings'] = existing
            task['result'] = ir
            task['state'] = 'completed'
            task['progress'] = 1.0
            task['progress_stage'] = 'completed'
            task['label'] = '完成'
            task['ended_at'] = time.time()
            task['metrics']['after'] = memory_snapshot()

    # ---------- shutdown ----------
    def shutdown(self):
        with self._cv:
            self._shutting_down = True
            queued = list(self._queue)
            self._queue.clear()
            for t in queued:
                if t['state'] == 'queued':
                    t['state'] = 'cancelled'
                    t['cancel_requested'] = True
                    t['cancel_stage'] = 'shutdown'
                    t['error'] = 'cancelled by service shutdown'
                    t['error_code'] = 'cancelled'
                    t['ended_at'] = time.time()
                    t['label'] = '已取消（服务关闭）'
            if self._current is not None and self._current['state'] == 'running':
                self._current['cancel_requested'] = True
                self._current['cancel_stage'] = 'shutdown_requested'
                self._current['state'] = 'cancelling'
                self._current['label'] = '服务关闭：等待当前推理结束'
            self._cv.notify_all()
        deadline = time.time() + self.config.shutdown_wait_sec
        if self._worker is not None:
            self._worker.join(timeout=max(0.1, deadline - time.time()))
        worker_alive = self._worker is not None and self._worker.is_alive()
        unload_result = None
        unload_error = None
        if not worker_alive:
            for t in queued:
                self._safe_unlink(t.get('audio_path'))
            try:
                if self._model_loaded():
                    unload_result = self.runtime.unload()
            except Exception as e:
                unload_error = str(e)
        out = {
            'ok': True, 'workerAlive': worker_alive, 'cancelledQueued': len(queued),
            'unload': unload_result, 'unloadError': unload_error,
            'memory': memory_snapshot(), 'note': '关闭时若有运行中的上游推理且超时，不伪造立即停止；进程退出前可能无法释放全部内存。',
        }
        print('MT3_SERVICE_SHUTDOWN ' + json.dumps(out, ensure_ascii=False), flush=True)
        return out

    def _safe_unlink(self, path):
        if not path:
            return
        try:
            p = Path(path)
            if p.exists():
                p.unlink()
        except Exception:
            pass


# ---------- FastAPI app ----------
def create_app(service=None, runtime=None, config=None):
    if service is None:
        if runtime is None:
            runtime = YourMT3Runtime(
                source_dir=os.environ.get('MSP_YOURMT3_SRC', ''),
                checkpoint=os.environ.get('MSP_MT3_CHECKPOINT', str(DEFAULT_CHECKPOINT)),
                runtime_dir=os.environ.get('MSP_MT3_RUNTIME_DIR', str(DEFAULT_RUNTIME)),
                manifest=os.environ.get('MSP_MT3_MANIFEST', str(DEFAULT_MANIFEST)),
                precision=os.environ.get('MSP_MT3_PRECISION', '32'),
                min_available_mb=float(os.environ.get('MSP_MT3_MIN_AVAILABLE_MB', '600')),
                abort_available_mb=float(os.environ.get('MSP_MT3_ABORT_AVAILABLE_MB', '120')),
                min_task_available_mb=float(os.environ.get('MSP_MT3_MIN_TASK_AVAILABLE_MB', '400')),
                max_audio_sec=float(os.environ.get('MSP_MT3_MAX_AUDIO_SEC', '0')),
                node_bin=os.environ.get('MSP_NODE'),
                segment_estimate_mb=float(os.environ.get('MSP_MT3_SEGMENT_ESTIMATE_MB', '0.5')),
                batch_size=int(os.environ.get('MSP_MT3_BATCH_SIZE', '2')),
            )
        if config is None:
            config = ServiceConfig(
                runtime_dir=os.environ.get('MSP_MT3_RUNTIME_DIR', str(DEFAULT_RUNTIME)),
                max_queue=int(os.environ.get('MSP_MT3_MAX_QUEUE', '4')),
                max_audio_sec=float(os.environ.get('MSP_MT3_MAX_AUDIO_SEC', '0')),
                segment_estimate_mb=float(os.environ.get('MSP_MT3_SEGMENT_ESTIMATE_MB', '0.5')),
                track_policy=os.environ.get('MSP_MT3_TRACK_POLICY', 'automatic'),
                min_available_mb=float(os.environ.get('MSP_MT3_MIN_AVAILABLE_MB', '600')),
                min_task_available_mb=float(os.environ.get('MSP_MT3_MIN_TASK_AVAILABLE_MB', '400')),
                shutdown_wait_sec=float(os.environ.get('MSP_MT3_SHUTDOWN_WAIT_SEC', '90')),
                node_bin=os.environ.get('MSP_NODE'),
            )
        service = ModelService(runtime, config)

    @asynccontextmanager
    async def lifespan(app):
        yield
        try:
            res = await run_in_threadpool(app.state.service.shutdown)
            app.state.shutdown_result = res
        except Exception:
            traceback.print_exc()

    app = FastAPI(title='Music Studio Pro · YourMT3+ local service', version=SERVICE_VERSION, lifespan=lifespan)
    app.state.service = service
    app.add_middleware(CORSMiddleware, allow_origins=['*'], allow_credentials=False, allow_methods=['*'], allow_headers=['*'])

    @app.exception_handler(ServiceError)
    async def service_error_handler(request: Request, exc: ServiceError):
        return JSONResponse(status_code=exc.status_code, content={'ok': False, 'error': exc.message, 'code': exc.code, 'detail': exc.detail})

    @app.exception_handler(StarletteHTTPException)
    async def http_error_handler(request: Request, exc: StarletteHTTPException):
        msg = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
        return JSONResponse(status_code=exc.status_code, content={'ok': False, 'error': msg, 'code': 'http-' + str(exc.status_code)})

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(request: Request, exc: RequestValidationError):
        return JSONResponse(status_code=422, content={'ok': False, 'error': '请求参数校验失败：' + str(exc.errors())[:1000], 'code': 'validation-error'})

    @app.exception_handler(Exception)
    async def generic_error_handler(request: Request, exc: Exception):
        traceback.print_exc()
        return JSONResponse(status_code=500, content={'ok': False, 'error': '服务内部错误：' + str(exc), 'code': 'internal-error'})

    @app.get('/health')
    def health():
        return service.health()

    @app.get('/v1/models/{model_id}')
    def model_info(model_id: str):
        return service.model_info(model_id)

    @app.post('/v1/models/{model_id}/load')
    def model_load(model_id: str):
        return service.load_model(model_id)

    @app.post('/v1/models/{model_id}/unload')
    def model_unload(model_id: str):
        return service.unload_model(model_id)

    @app.post('/v1/tasks')
    async def create_task(request: Request, type: str = Form('transcribe'), model: str = Form(MODEL_ID),
                          options: str = Form('{}'), audio: UploadFile = File(...)):
        if type != 'transcribe':
            raise ServiceError('unsupported-task-type', '只支持 type=transcribe', 400)
        if model != MODEL_ID:
            raise ServiceError('model-not-found', '未知模型：' + str(model), 404)
        try:
            opts = json.loads(options or '{}')
            if not isinstance(opts, dict):
                raise ValueError('options must be a JSON object')
        except Exception as e:
            raise ServiceError('invalid-options', 'options 必须是 JSON 对象：' + str(e), 400)
        # Extra safety on top of submit_task: reject obviously invalid state before reading the upload.
        with service._lock:
            service._assert_can_accept()
        suffix = Path(audio.filename or 'audio.wav').suffix.lower()
        if suffix not in ('.wav', '.wave', '.flac', '.ogg', '.oga'):
            suffix = '.wav'
        uploads = service._uploads_dir
        uploads.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(prefix='upload_', suffix=suffix, dir=str(uploads))
        total = 0
        closed = False
        try:
            with os.fdopen(fd, 'wb') as fh:
                while True:
                    chunk = await audio.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > service.config.max_upload_bytes:
                        raise ServiceError('upload-too-large', '上传音频过大', 413)
                    fh.write(chunk)
            closed = True
            try:
                info = await run_in_threadpool(sf.info, tmp_path)
                duration = float(info.frames) / max(1.0, float(info.samplerate))
            except Exception as e:
                raise ServiceError('audio-unsupported', '无法解析音频（当前服务接受 WAV/FLAC/OGG；请使用 WAV）：' + str(e), 415)
            if service.config.max_audio_sec and duration > service.config.max_audio_sec + 1e-6:
                raise ServiceError('audio-too-long', '音频时长 %.2fs 超过显式上限 %.1fs（MSP_MT3_MAX_AUDIO_SEC 可调；默认 0=不设硬时长上限）' % (duration, service.config.max_audio_sec), 413, {'durationSec': round(duration, 3), 'maxAudioSec': service.config.max_audio_sec})
            track_policy = opts.get('trackPolicy', service.config.track_policy)
            if track_policy not in TRACK_POLICIES:
                raise ServiceError('invalid-options', '未知轨道策略：%s（可选 preserve/conservative/automatic）' % track_policy, 400)
            stem = opts.get('stem')
            if stem is not None and stem not in STEM_HINTS:
                raise ServiceError('invalid-options', '未知 stem：%s（可选 vocals/drums/bass/other）' % stem, 400)
            stem_mode = opts.get('stemMode', 'force')
            if stem_mode not in STEM_MODES:
                raise ServiceError('invalid-options', '未知 stemMode：%s（可选 force/multi）' % stem_mode, 400)
            stem_filter = bool(opts.get('stemFilter', False))
            dedupe_cross_track = bool(opts.get('dedupeCrossTrack', False))
            try:
                min_track_notes = int(opts.get('minTrackNotes', 0) or 0)
            except Exception:
                raise ServiceError('invalid-options', 'minTrackNotes 必须是整数', 400)
            if min_track_notes < 0 or min_track_notes > 1000:
                raise ServiceError('invalid-options', 'minTrackNotes 超出范围（0-1000）', 400)
            estimated_segments = max(1, int(math.ceil(duration * MODEL_SAMPLE_RATE / float(MODEL_INPUT_FRAMES))))
            vm = psutil.virtual_memory()
            available_mb = round(float(vm.available) / (1024 * 1024), 1)
            segment_extra_mb = estimated_segments * float(service.config.segment_estimate_mb)
            required_mb = float(service.config.min_task_available_mb) + segment_extra_mb
            if available_mb < required_mb:
                raise ServiceError('low-memory', '可用系统内存不足，拒绝长音频任务：时长 %.2fs / 估计 %d 段，需要至少 %.1f MB（任务基线 %.0f + 分段估计 %.1f），当前可用 %.1f MB；请缩短音频或释放内存' % (duration, estimated_segments, required_mb, service.config.min_task_available_mb, segment_extra_mb, available_mb), 503, {
                    'durationSec': round(duration, 3), 'estimatedSegments': estimated_segments, 'segmentEstimateMb': service.config.segment_estimate_mb,
                    'requiredAvailableMb': round(required_mb, 1), 'systemAvailableMb': available_mb, 'maxAudioSec': service.config.max_audio_sec,
                })
            opts = dict(opts)
            opts['trackPolicy'] = track_policy
            if stem is not None:
                opts['stem'] = stem
            opts['stemMode'] = stem_mode
            opts['stemFilter'] = stem_filter
            opts['minTrackNotes'] = min_track_notes
            opts['dedupeCrossTrack'] = dedupe_cross_track
            try:
                task = await run_in_threadpool(service.submit_task, tmp_path, audio.filename or 'audio.wav', round(duration, 3), opts,
                                               None, track_policy, estimated_segments, stem, stem_mode,
                                               stem_filter, min_track_notes, dedupe_cross_track)
            except Exception:
                raise
            result = dict(task)
            result['taskId'] = task['id']
            result['ok'] = True
            return result
        except Exception:
            try:
                if os.path.exists(tmp_path):
                    os.unlink(tmp_path)
            except Exception:
                pass
            raise

    @app.get('/v1/tasks/{task_id}')
    def task_get(task_id: str):
        return service.get_task(task_id)

    @app.get('/v1/tasks/{task_id}/result')
    def task_result(task_id: str):
        return service.get_task_result(task_id)

    @app.post('/v1/tasks/{task_id}/cancel')
    def task_cancel(task_id: str):
        return service.cancel_task(task_id)

    return app


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description='Music Studio Pro YourMT3+ local CPU HTTP service')
    ap.add_argument('--host', default=os.environ.get('MSP_MT3_HOST', '127.0.0.1'))
    ap.add_argument('--port', type=int, default=int(os.environ.get('MSP_MT3_PORT', '8792')))
    ap.add_argument('--source-dir', default=os.environ.get('MSP_YOURMT3_SRC', ''))
    ap.add_argument('--checkpoint', default=os.environ.get('MSP_MT3_CHECKPOINT', str(DEFAULT_CHECKPOINT)))
    ap.add_argument('--runtime-dir', default=os.environ.get('MSP_MT3_RUNTIME_DIR', str(DEFAULT_RUNTIME)))
    ap.add_argument('--manifest', default=os.environ.get('MSP_MT3_MANIFEST', str(DEFAULT_MANIFEST)))
    ap.add_argument('--precision', default=os.environ.get('MSP_MT3_PRECISION', '32'))
    ap.add_argument('--max-audio-sec', type=float, default=float(os.environ.get('MSP_MT3_MAX_AUDIO_SEC', '0'))
                    , help='0=不设硬时长上限（默认）；>0 时额外施加显式时长上限')
    ap.add_argument('--segment-estimate-mb', type=float, default=float(os.environ.get('MSP_MT3_SEGMENT_ESTIMATE_MB', '0.5')))
    ap.add_argument('--track-policy', default=os.environ.get('MSP_MT3_TRACK_POLICY', 'automatic'),
                    help='preserve | conservative | automatic')
    ap.add_argument('--batch-size', type=int, default=int(os.environ.get('MSP_MT3_BATCH_SIZE', '2')))
    ap.add_argument('--max-queue', type=int, default=int(os.environ.get('MSP_MT3_MAX_QUEUE', '4')))
    ap.add_argument('--min-available-mb', type=float, default=float(os.environ.get('MSP_MT3_MIN_AVAILABLE_MB', '600')))
    ap.add_argument('--min-task-available-mb', type=float, default=float(os.environ.get('MSP_MT3_MIN_TASK_AVAILABLE_MB', '400')))
    ap.add_argument('--shutdown-wait-sec', type=float, default=float(os.environ.get('MSP_MT3_SHUTDOWN_WAIT_SEC', '90')))
    ap.add_argument('--node', default=os.environ.get('MSP_NODE', ''))
    ap.add_argument('--log-level', default=os.environ.get('MSP_MT3_LOG_LEVEL', 'info'))
    return ap.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    runtime = YourMT3Runtime(
        source_dir=args.source_dir, checkpoint=args.checkpoint, runtime_dir=args.runtime_dir,
        manifest=args.manifest, precision=args.precision, min_available_mb=args.min_available_mb,
        abort_available_mb=float(os.environ.get('MSP_MT3_ABORT_AVAILABLE_MB', '120')),
        min_task_available_mb=args.min_task_available_mb, max_audio_sec=args.max_audio_sec,
        node_bin=args.node or None, segment_estimate_mb=args.segment_estimate_mb, batch_size=args.batch_size,
    )
    config = ServiceConfig(
        host=args.host, port=args.port, max_queue=args.max_queue, max_audio_sec=args.max_audio_sec,
        segment_estimate_mb=args.segment_estimate_mb, track_policy=args.track_policy,
        min_available_mb=args.min_available_mb, min_task_available_mb=args.min_task_available_mb,
        shutdown_wait_sec=args.shutdown_wait_sec, runtime_dir=args.runtime_dir,
        node_bin=args.node or None,
    )
    svc = ModelService(runtime, config)
    app = create_app(service=svc)
    print('MT3_SERVICE_START host=%s port=%s source_dir=%s model=%s (lazy: model NOT loaded until /load)' % (
        args.host, args.port, args.source_dir or '(unset)', MODEL_ID), flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level=args.log_level)


if __name__ == '__main__':
    main()
