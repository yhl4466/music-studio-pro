#!/usr/bin/env node
/* [test/ai/mt3-stub-server.mjs] Protocol stub for browser UI tests ONLY.
 * It implements the same HTTP endpoints as server/ai/mt3/service.py but returns a fixed
 * Event IR v2 and does NOT run any model. Do not describe this as a real model test.
 * Usage: node test/ai/mt3-stub-server.mjs [port] [taskMs]
 */
import http from 'node:http';

const PORT = parseInt(process.argv[2] || '8792', 10);
const TASK_MS = parseInt(process.argv[3] || '1200', 10);
let loaded = false;
let taskSeq = 0;
const tasks = new Map();

function ir(stem, stemMode){
  if (stem){
    const map = {
      vocals: { name: 'Singing Voice', instrument: 'vocals', kind: 'mel', role: 'lead', pitch: 60 },
      drums: { name: 'Drums', instrument: 'drums', kind: 'drum', role: 'drum', pitch: 36, drum: true },
      bass: { name: 'Bass', instrument: 'bass', kind: 'mel', role: 'bass', pitch: 36 },
      other: { name: 'Piano', instrument: 'piano', kind: 'mel', role: 'pad', pitch: 64 }
    };
    const m = map[stem] || map.other;
    if (stem === 'other' && stemMode === 'multi'){
      return {
        version: 2, timeUnit: 'seconds', duration: 9.13,
        source: { backend: 'stub-mt3', model: 'yourmt3plus', modelVersion: 'stub-1', device: 'cpu', conversion: 'stub',
          trackOrganization: { policy: 'automatic', forceStem: null, forceSingleTrack: false, stats: { inputTracks: 2, outputTracks: 2 } } },
        timeMap: { bpm: 120, meterN: 3, meterD: 4, beats: [], source: 'midi', tempoMap: [{ time: 0, bpm: 120 }] },
        tracks: [
          { id: 'stub-other-piano', name: 'Acoustic Piano', instrument: 'piano', kind: 'mel', role: 'pad', sourceRole: 'yourmt3plus',
            source: { stem: 'other' }, events: [
              { type: 'note', onset: 0.1, offset: 0.5, pitch: 64, velocity: 80, confidence: 1 },
              { type: 'note', onset: 0.6, offset: 1.0, pitch: 67, velocity: 80, confidence: 1 }
            ] },
          { id: 'stub-other-strings', name: 'Strings', instrument: 'strings', kind: 'mel', role: 'pad', sourceRole: 'yourmt3plus',
            source: { stem: 'other' }, events: [
              { type: 'note', onset: 0.2, offset: 0.9, pitch: 72, velocity: 80, confidence: 1 }
            ] }
        ],
        warnings: ['STUB_SERVICE_NOT_A_REAL_MODEL']
      };
    }
    return {
      version: 2, timeUnit: 'seconds', duration: 9.13,
      source: { backend: 'stub-mt3', model: 'yourmt3plus', modelVersion: 'stub-1', device: 'cpu', conversion: 'stub',
        trackOrganization: { policy: 'automatic', forceStem: stem, forceSingleTrack: true, stats: { inputTracks: 1, outputTracks: 1 } } },
      timeMap: { bpm: 120, meterN: 3, meterD: 4, beats: [], source: 'midi', tempoMap: [{ time: 0, bpm: 120 }] },
      tracks: [{ id: 'stub-' + stem, name: m.name, instrument: m.instrument, kind: m.kind, role: m.role, sourceRole: 'yourmt3plus',
        source: { forcedStem: stem, forceSingleTrack: true },
        events: [{ type: 'note', onset: 0.1, offset: 0.5, pitch: m.pitch, velocity: 80, confidence: 1, extra: m.drum ? { isDrum: true } : {} }] }],
      warnings: ['STUB_SERVICE_NOT_A_REAL_MODEL']
    };
  }
  return {
    version: 2, timeUnit: 'seconds', duration: 9.13,
    source: { backend: 'stub-mt3', model: 'yourmt3plus', modelVersion: 'stub-1', device: 'cpu', conversion: 'stub' },
    timeMap: { bpm: 120, meterN: 3, meterD: 4, beats: [], source: 'midi', tempoMap: [{ time: 0, bpm: 120 }, { time: 2.0, bpm: 60 }] },
    tracks: [
      { id: 'stub-piano', name: 'Piano', instrument: 'piano', kind: 'mel', role: 'pad', sourceRole: 'yourmt3plus',
        events: [
          { type: 'note', onset: 0.1, offset: 0.5, pitch: 60, velocity: 80, confidence: 1 },
          { type: 'note', onset: 0.6, offset: 1.0, pitch: 64, velocity: 90, confidence: 1 }
        ] },
          { id: 'stub-drums', name: 'Drums', instrument: 'drums', kind: 'drum', role: 'drum', sourceRole: 'yourmt3plus',
            events: [{ type: 'note', onset: 0.2, offset: 0.21, pitch: 36, velocity: 100, confidence: 1, channel: 9, extra: { isDrum: true } }] }
    ],
    warnings: ['STUB_SERVICE_NOT_A_REAL_MODEL']
  };
}

function send(res, status, obj){
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}
function err(res, status, code, message){ send(res, status, { ok: false, error: message, code }); }

function finishTask(task, cancelled){
  if (task.state === 'completed' || task.state === 'cancelled' || task.state === 'failed') return;
  if (cancelled || task.cancelRequested){
    task.state = 'cancelled'; task.label = '已取消'; task.result = null; task.error = 'cancelled by user'; task.errorCode = 'cancelled';
  } else {
    task.state = 'completed'; task.label = '完成'; task.progress = 1; task.result = ir(task.stem, task.stemMode);
  }
  task.endedAt = Date.now();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    res.end(); return;
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, {
      ok: true, engine: 'stub-mt3', version: 'stub-1', model: 'yourmt3plus', device: 'cpu',
      loaded, loading: false, busy: false, queue: 0,
      models: [{ id: 'yourmt3plus', loaded, state: loaded ? 'ready' : 'not_loaded', device: 'cpu', modelVersion: 'stub-1', sourceRevision: 'stub-1' }],
      memory: { system_total_mb: 0, system_available_mb: 0, process_rss_mb: 0, process_peak_working_set_mb: 0 },
      limits: { max_audio_sec: 0, segment_estimate_mb: 0.5, track_policy: 'automatic', stem_hint_supported: true, max_queue: 4, min_available_mb: 0, min_task_available_mb: 0 }
    });
  }
  if (url.pathname === '/v1/models/yourmt3plus/load' && req.method === 'POST') {
    loaded = true;
    return send(res, 200, { ok: true, modelId: 'yourmt3plus', modelVersion: 'stub-1', bytes: 123, device: 'cpu', loadMs: 1, load: { phases: {} } });
  }
  if (url.pathname === '/v1/models/yourmt3plus/unload' && req.method === 'POST') {
    for (const t of tasks.values()) if (t.state === 'queued' || t.state === 'running' || t.state === 'cancelling') return err(res, 409, 'engine-busy', 'stub: task busy');
    const was = loaded; loaded = false;
    return send(res, 200, { ok: true, wasLoaded: was, unload: { unloaded: true, was_loaded: was, model_ref_released: true }, memory: { system_total_mb: 0, system_available_mb: 0, process_rss_mb: 0, process_peak_working_set_mb: 0 } });
  }
  if (url.pathname === '/v1/tasks' && req.method === 'POST') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (!loaded) return err(res, 409, 'model-not-loaded', 'stub model not loaded');
      const raw = Buffer.concat(chunks).toString('latin1');
      const field = name => {
        const key = 'name="' + name + '"';
        const i = raw.indexOf(key);
        if (i < 0) return '';
        const start = raw.indexOf('\r\n\r\n', i);
        const end = raw.indexOf('\r\n--', start);
        return start < 0 || end < 0 ? '' : raw.slice(start + 4, end);
      };
      let opts = {};
      try { opts = JSON.parse(field('options') || '{}'); } catch (e) { opts = {}; }
      const id = 'stub-task-' + (++taskSeq);
      const task = { id, taskId: id, state: 'queued', progress: 0, label: '排队中', cancelRequested: false, result: null, error: null, errorCode: null, createdAt: Date.now(), stem: opts.stem || null, stemMode: opts.stemMode || 'force' };
      tasks.set(id, task);
      send(res, 200, { ok: true, ...task });
      setTimeout(() => {
        if (task.state === 'cancelled') return;
        task.state = 'running'; task.label = '开始推理'; task.progress = 0.05;
        setTimeout(() => {
          if (task.state === 'running' && !task.cancelRequested) task.label = '转换 Event IR v2', task.progress = 0.85;
          setTimeout(() => finishTask(task, false), TASK_MS);
        }, 50);
      }, 50);
    });
    return;
  }
  const tm = /^\/v1\/tasks\/([^/]+)$/.exec(url.pathname);
  if (tm && req.method === 'GET') {
    const t = tasks.get(tm[1]);
    if (!t) return err(res, 404, 'task-not-found', 'stub task not found');
    return send(res, 200, t);
  }
  const cm = /^\/v1\/tasks\/([^/]+)\/cancel$/.exec(url.pathname);
  if (cm && req.method === 'POST') {
    const t = tasks.get(cm[1]);
    if (!t) return err(res, 404, 'task-not-found', 'stub task not found');
    if (t.state === 'queued') { t.state = 'cancelled'; t.cancelRequested = true; t.error = 'cancelled by user'; t.errorCode = 'cancelled'; t.label = '已取消（排队中）'; t.endedAt = Date.now(); return send(res, 200, { ok: true, taskId: t.id, state: t.state, immediatelyCancelled: true, interruptible: false, cancelStage: 'queued', task: t }); }
    if (t.state === 'running') { t.cancelRequested = true; t.state = 'cancelling'; t.label = '已请求取消，等待当前推理结束'; return send(res, 200, { ok: true, taskId: t.id, state: t.state, immediatelyCancelled: false, interruptible: false, cancelStage: 'running_requested', task: t }); }
    return send(res, 200, { ok: false, taskId: t.id, state: t.state, immediatelyCancelled: false, interruptible: false, alreadyFinished: true, task: t });
  }
  err(res, 404, 'not-found', 'stub route not found: ' + url.pathname);
});
server.listen(PORT, '127.0.0.1', () => console.log('MT3 STUB (NOT A REAL MODEL) listening on http://127.0.0.1:' + PORT));
