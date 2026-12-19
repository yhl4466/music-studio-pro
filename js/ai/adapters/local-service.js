/* [ai/adapters/local-service.js] 本地模型服务 HTTP 适配器基类
   =========================================================================
   用于隔离 Python 推理环境（MT3 / Text2midi 各自独立 venv 或独立服务），浏览器只通过 HTTP 调用：
   GET  {base}/health
        → {ok, models:[{id, loaded, device, ...}]}
   POST {base}/v1/models/{modelId}/load      → {ok, modelVersion?, bytes?}
   POST {base}/v1/models/{modelId}/unload    → {ok}
   POST {base}/v1/tasks
        · 识别：multipart/form-data: audio=<wav 文件>, type=transcribe, model=..., options=<JSON>
        · 生成：application/json: {type:'generate', model, prompt, controls, constraints, options}
        → {taskId, cached?} 或直接 {state:'done', result}
   GET  {base}/v1/tasks/{taskId}
        → {state:queued|running|done|completed|error|cancelled, progress:0..1, label?, result?, error?}
   POST {base}/v1/tasks/{taskId}/cancel → {ok}
   任务 result 必须是 Event IR JSON（或 {ir: EventIR}）；服务负责把模型 token 解码为 Event IR，
   不把 token 序列直接返回给 DAW。
   ========================================================================= */
import { normalizeIR, validateIR } from '../../transcribe/eventir.js';
import { float32ToWavBytes } from './wav.js';
import { buildGenerationRequest } from '../generation-request.js';

function joinBase(baseUrl){ return String(baseUrl || '').replace(/\/+$/, ''); }
async function readJson(res, label){
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) {}
  if (!res.ok){
    const msg = (data && (data.error || data.message)) || (label + ' HTTP ' + res.status);
    const err = new Error(msg); err.status = res.status; err.code = res.status === 404 ? 'not-found' : 'service-error';
    throw err;
  }
  return data == null ? {} : data;
}
function withTimeout(ms, parentSignal){
  const c = new AbortController();
  const timer = setTimeout(() => { try { c.abort(); } catch (e) {} }, Math.max(1, ms));
  const onAbort = () => { try { c.abort(); } catch (e) {} };
  if (parentSignal){ if (parentSignal.aborted) onAbort(); else parentSignal.addEventListener('abort', onAbort, { once: true }); }
  return { signal: c.signal, done(){ clearTimeout(timer); if (parentSignal) parentSignal.removeEventListener('abort', onAbort); } };
}
function jsonSafeOptions(o){ const out = Object.assign({}, o || {}); delete out.samples; delete out.audio; delete out.promise; delete out.signal; return out; }

export class LocalModelServiceAdapter {
  constructor(opts){
    const o = opts || {};
    this.baseUrl = joinBase(o.baseUrl || 'http://127.0.0.1:8792');
    this.modelId = o.modelId || 'model';
    this.kind = o.kind || 'recognition';
    this.version = o.version || '1';
    this.fetchImpl = o.fetchImpl || ((...args) => fetch(...args));
    this.pollMs = Math.max(50, +o.pollMs || 350);
    this.requestTimeoutMs = Math.max(1000, +o.requestTimeoutMs || 120000);
    const tmo = o.taskTimeoutMs == null ? 1800000 : +o.taskTimeoutMs;
    this.taskTimeoutMs = tmo <= 0 ? 0 : Math.max(5000, tmo);
    this._running = new Map();
    this._listeners = new Set();
    this.status = 'not_loaded';
  }
  on(fn){ this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit(evt){ for (const fn of Array.from(this._listeners)){ try { fn(evt); } catch (e) {} } }
  getStatus(){ return { id: this.modelId, kind: this.kind, status: this.status, baseUrl: this.baseUrl }; }

  async _fetch(path, init, label, timeoutMs, parentSignal){
    const t = withTimeout(timeoutMs || this.requestTimeoutMs, parentSignal);
    try {
      const res = await this.fetchImpl(this.baseUrl + path, Object.assign({}, init, { signal: t.signal }));
      return await readJson(res, label || path);
    } catch (e) {
      if (e && e.name === 'AbortError'){
        const err = new Error('请求已取消或超时：' + (label || path)); err.code = parentSignal && parentSignal.aborted ? 'cancelled' : 'timeout';
        throw err;
      }
      if (e && e.code) throw e;
      const err = new Error((label || path) + ' 服务不可用：' + (e && e.message ? e.message : e));
      err.code = 'unreachable'; throw err;
    } finally { t.done(); }
  }

  async probe(){
    try {
      const health = await this._fetch('/health', { method: 'GET' }, 'health', Math.min(this.requestTimeoutMs, 6000));
      const models = Array.isArray(health.models) ? health.models : [];
      const mine = models.find(m => m && (m.id === this.modelId || m.modelId === this.modelId));
      this.status = mine && (mine.loaded || mine.state === 'ready') ? 'ready' : (this.status === 'ready' ? 'ready' : 'not_loaded');
      return {
        available: health.ok !== false,
        backend: health.engine || health.backend || '',
        device: (mine && mine.device) || health.device || '',
        modelLoaded: !!(mine && mine.loaded),
        loading: !!(health.loading),
        busy: !!(health.busy),
        queue: health.queue != null ? health.queue : null,
        modelVersion: (mine && (mine.modelVersion || mine.sourceRevision)) || '',
        memory: health.memory || null,
        limits: health.limits || null,
        models: models.map(m => m && m.id).filter(Boolean),
        detail: health.version || health.detail || ''
      };
    } catch (e) {
      return { available: false, error: e.message, code: e.code || 'unreachable' };
    }
  }

  async load(ctx){
    this.status = 'loading';
    try {
      const info = await this._fetch('/v1/models/' + encodeURIComponent(this.modelId) + '/load', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 'load');
      this.status = 'ready';
      return { modelVersion: info.modelVersion || info.version || '', bytes: +info.bytes || 0, device: info.device || '' };
    } catch (e) { this.status = 'error'; throw e; }
  }
  async unload(){
    try { await this._fetch('/v1/models/' + encodeURIComponent(this.modelId) + '/unload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 'unload', 15000); } catch (e) {}
    this.status = 'not_loaded';
  }
  async dispose(){ this._running.clear(); await this.unload(); }

  _storeRunning(serviceTaskId, controller, outerSignal, outerTaskId){
    const entry = { controller, serviceTaskId, aborted: false, outerSignal };
    this._running.set(serviceTaskId, entry);
    if (outerTaskId) this._running.set(outerTaskId, entry);
    return entry;
  }
  async _cancelRemote(taskId){
    try { await this.fetchImpl(this.baseUrl + '/v1/tasks/' + encodeURIComponent(taskId) + '/cancel', { method: 'POST' }); } catch (e) {}
  }
  cancel(taskId){
    const entry = this._running.get(taskId);
    if (!entry) return;
    entry.aborted = true;
    try { entry.controller.abort(); } catch (e) {}
    this._cancelRemote(entry.serviceTaskId);
  }

  async _pollTask(serviceTaskId, ctx, controller){
    const deadline = Date.now() + this.taskTimeoutMs;
    for (;;) {
      if (ctx && ctx.shouldCancel && ctx.shouldCancel()) {
        try { controller.abort(); } catch (e) {}
        this._cancelRemote(serviceTaskId);
        const err = new Error('任务已取消'); err.code = 'cancelled'; throw err;
      }
      if (ctx && ctx.signal && ctx.signal.aborted) {
        const err = new Error('任务已取消'); err.code = 'cancelled'; throw err;
      }
      if (this.taskTimeoutMs > 0 && Date.now() > deadline){
        const err = new Error('任务超时'); err.code = 'timeout';
        try { controller.abort(); } catch (e) {}
        try { await this._cancelRemote(serviceTaskId); } catch (e) {}
        throw err;
      }
      const st = await this._fetch('/v1/tasks/' + encodeURIComponent(serviceTaskId), { method: 'GET' }, 'task', Math.min(this.requestTimeoutMs, 30000));
      const state = String(st.state || st.status || '').toLowerCase();
      if (st.progress != null && ctx && ctx.onProgress) ctx.onProgress(+st.progress || 0, { label: st.label || st.stage || '' });
      if (state === 'done' || state === 'completed' || state === 'succeeded') {
        if (st.result == null) throw new Error('服务任务完成但没有返回 result');
        return this._resultToIR(st.result);
      }
      if (state === 'error' || state === 'failed') throw new Error(st.error || '模型推理失败');
      if (state === 'cancelled'){ const err = new Error('任务已取消'); err.code = 'cancelled'; throw err; }
      await new Promise(r => setTimeout(r, this.pollMs));
    }
  }
  _resultToIR(result){
    const raw = result && result.ir ? result.ir : result;
    const ir = normalizeIR(raw);
    const chk = validateIR(ir);
    if (!chk.ok) throw new Error('服务返回的 Event IR 不合法：' + chk.errors.slice(0, 4).join('；'));
    return ir;
  }
  async _submitAndWait(submit, ctx){
    const controller = new AbortController();
    const outer = ctx && ctx.signal;
    if (outer){
      if (outer.aborted) { const err = new Error('任务已取消'); err.code = 'cancelled'; throw err; }
      outer.addEventListener('abort', () => { try { controller.abort(); } catch (e) {} }, { once: true });
    }
    let submitted;
    try { submitted = await submit(controller.signal); }
    catch (e) {
      if (e && e.code === 'cancelled') throw e;
      if (ctx && ctx.shouldCancel && ctx.shouldCancel()){ const err = new Error('任务已取消'); err.code = 'cancelled'; throw err; }
      throw e;
    }
    if (submitted && submitted.result != null) return this._resultToIR(submitted.result);
    const taskId = submitted && (submitted.taskId || submitted.id || submitted.job);
    if (!taskId) throw new Error('服务没有返回 taskId');
    this._storeRunning(taskId, controller, outer, ctx && ctx.taskId);
    try { return await this._pollTask(taskId, ctx, controller); }
    catch (e) {
      if (e && e.code === 'timeout') { try { await this._cancelRemote(taskId); } catch (x) {} }
      throw e;
    }
    finally { this._running.delete(taskId); if (ctx && ctx.taskId) this._running.delete(ctx.taskId); }
  }
  async _transcribe(task, ctx){
    const t = task || {};
    let blob = t.audio || t.file || null;
    if (!blob && t.samples){
      const bytes = float32ToWavBytes(t.samples, t.sampleRate || 22050);
      if (typeof Blob !== 'undefined') blob = new Blob([bytes], { type: 'audio/wav' });
      else blob = bytes;
    }
    if (!blob) throw new Error('识别任务缺少 audio 或 samples');
    const form = new FormData();
    form.append('type', 'transcribe');
    form.append('model', this.modelId);
    if (typeof blob === 'string') form.append('audio', blob);
    else form.append('audio', blob, t.filename || 'audio.wav');
    form.append('options', JSON.stringify(jsonSafeOptions(t.options || { sampleRate: t.sampleRate || 22050 })));
    return this._submitAndWait(signal => this._fetch('/v1/tasks', { method: 'POST', body: form }, 'transcribe', this.requestTimeoutMs, signal), ctx);
  }
  async run(task, ctx){
    if (this.kind === 'recognition') return this._transcribe(task, ctx);
    if (this.kind === 'generation') return this._generate(task, ctx);
    throw new Error('未知引擎类型：' + this.kind);
  }
  async _generate(task, ctx){
    const req = buildGenerationRequest(task);
    const body = { type: 'generate', model: this.modelId, prompt: req.prompt, controls: req.controls, constraints: req.constraints, options: jsonSafeOptions(task.options || {}) };
    return this._submitAndWait(signal => this._fetch('/v1/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 'generate', this.requestTimeoutMs, signal), ctx);
  }
}
