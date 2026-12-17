/* [ai/engine-manager.js] 统一 AI Engine Manager（模型/适配器的加载与任务调度）
   =========================================================================
   设计目标：
   · 与 DAW 核心解耦：本模块不 import proj、UI、音频引擎；输入/输出均为普通对象（Event IR、配置、Blob 等）。
   · 不强迫 MT3 与 Text2midi 使用同一推理流程：只统一注册、生命周期、任务/取消/错误与能力查询。
   · 模型按需加载、内存预算 + LRU 卸载；任何模型缺失/服务不可用都不影响 DAW 其他功能。
   · 不自动下载权重：权重由 scripts/model-manager.mjs 手动安装/校验，或由未来服务自行管理。
   适配器接口（spec.create() 返回对象，或直接给 adapter）：
     probe() → { available, backend?, device?, detail? }（可选）
     load(ctx) → { modelVersion?, bytes? }（加载模型/连接服务）
     unload() → void
     run(task, ctx) → Promise<result>（recognition 返回 Event IR；generation 返回 Event IR）
     cancel(taskId) → void（可选；请求取消正在运行的任务）
   任务上下文 ctx：{ taskId, onProgress(pct, info), shouldCancel(), signal }。
   ========================================================================= */

export const AI_ENGINE_KINDS = ['recognition', 'generation'];
export const AI_TASK_STATES = ['queued', 'running', 'completed', 'failed', 'cancelled'];

export class AiEngineError extends Error {
  constructor(code, message, detail){
    super(message || code);
    this.name = 'AiEngineError';
    this.code = code;
    this.detail = detail || null;
  }
}

function taskError(code, message, detail){ return new AiEngineError(code, message, detail); }

export class AiEngineManager {
  constructor(opts){
    const o = opts || {};
    this.options = {
      maxLoaded: o.maxLoaded != null ? Math.max(1, Math.round(o.maxLoaded)) : 2,
      maxMemoryMB: o.maxMemoryMB != null ? Math.max(0, +o.maxMemoryMB) : 4096,
      autoLoad: o.autoLoad !== false
    };
    this._engines = new Map();
    this._tasks = new Map();
    this._seq = 0;
    this._listeners = new Map();
  }

  /* 事件：engine.registered / engine.unregistered / engine.loading / engine.loaded / engine.unloaded /
     engine.error / task.queued / task.started / task.progress / task.finished */
  on(event, fn){
    if (typeof fn !== 'function') throw new TypeError('on(event, fn) 需要函数');
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }
  off(event, fn){ const s = this._listeners.get(event); if (s) s.delete(fn); }
  _emit(event, payload){
    const s = this._listeners.get(event);
    if (!s) return;
    for (const fn of Array.from(s)) { try { fn(payload); } catch (e) { /* 监听者错误不能影响推理任务 */ } }
  }

  register(spec, opts){
    if (!spec || !spec.id || typeof spec.id !== 'string') throw taskError('invalid-engine', '引擎注册需要 id');
    if (AI_ENGINE_KINDS.indexOf(spec.kind) < 0) throw taskError('invalid-engine', '引擎 kind 必须是 recognition / generation');
    if (typeof spec.create !== 'function' && !spec.adapter) throw taskError('invalid-engine', '引擎注册需要 create() 或 adapter');
    const id = spec.id;
    if (this._engines.has(id) && !(opts && opts.replace)) throw taskError('engine-exists', '引擎已注册：' + id);
    const old = this._engines.get(id);
    if (old && old.runningTask) throw taskError('engine-busy', '引擎正在执行任务，无法替换：' + id);
    const entry = {
      id, kind: spec.kind, label: spec.label || id, version: spec.version || '',
      description: spec.description || '', capabilities: Object.assign({}, spec.capabilities || {}),
      memoryMB: Math.max(0, +spec.memoryMB || 0), tags: (spec.tags || []).slice(),
      spec, adapter: spec.adapter || null, status: 'not_loaded', error: '',
      loadedAt: 0, lastUsed: 0, runningTask: null, loadPromise: null, queue: []
    };
    this._engines.set(id, entry);
    this._emit('engine.registered', { id, kind: entry.kind, label: entry.label });
    return this;
  }
  unregister(id){
    const e = this._require(id);
    if (e.runningTask) throw taskError('engine-busy', '引擎正在执行任务：' + id);
    if (e.status === 'ready' || e.status === 'loading') { try { e.adapter && e.adapter.unload && e.adapter.unload(); } catch (err) {} }
    if (e.adapter && e.adapter.dispose) { try { e.adapter.dispose(); } catch (err) {} }
    for (const t of e.queue.splice(0)) this._finishQueuedCancelled(t, '引擎已卸载');
    this._engines.delete(id);
    this._emit('engine.unregistered', { id });
  }
  has(id){ return this._engines.has(id); }
  _require(id){ const e = this._engines.get(id); if (!e) throw taskError('engine-not-found', '未注册的引擎：' + id); return e; }
  _getAdapter(entry){
    if (entry.adapter) return entry.adapter;
    const a = entry.spec.create(this);
    if (!a || typeof a.run !== 'function') throw taskError('invalid-engine', '引擎适配器缺少 run()：' + entry.id);
    if (a.kind && a.kind !== entry.kind) throw taskError('invalid-engine', '适配器 kind 与注册不一致：' + entry.id);
    entry.adapter = a;
    return a;
  }
  list(kind){
    return Array.from(this._engines.values()).filter(e => !kind || e.kind === kind).map(e => this.describe(e.id));
  }
  describe(id){
    const e = this._require(id);
    return {
      id: e.id, kind: e.kind, label: e.label, version: e.version, description: e.description,
      capabilities: Object.assign({}, e.capabilities), memoryMB: e.memoryMB, tags: e.tags.slice(),
      status: e.status, loaded: e.status === 'ready', busy: !!e.runningTask,
      queue: e.queue.length, error: e.error
    };
  }
  getStatus(id){ return this.describe(id); }
  capabilities(id){ return Object.assign({}, this._require(id).capabilities); }

  async probe(id){
    const e = this._require(id);
    let a;
    try { a = this._getAdapter(e); } catch (err) { e.status = 'error'; e.error = err.message; return { id, available: false, error: err.message }; }
    try {
      const r = a.probe ? await a.probe() : { available: true, detail: 'adapter has no probe(); treated as available' };
      const out = Object.assign({ id, available: true, status: e.status }, r || {});
      this._emit('engine.probed', out);
      return out;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      e.error = msg; if (e.status !== 'ready') e.status = 'error';
      this._emit('engine.error', { id, error: msg, phase: 'probe' });
      return { id, available: false, error: msg };
    }
  }

  async load(id, ctx){
    const e = this._require(id);
    if (e.status === 'ready') { e.lastUsed = Date.now(); return { id, loaded: true, modelVersion: e.loadInfo && e.loadInfo.modelVersion || '', bytes: e.loadInfo && e.loadInfo.bytes || 0 }; }
    if (e.loadPromise) return e.loadPromise;
    const c = ctx || {};
    e.loadPromise = (async () => {
      /* 先释放 LRU 模型，避免同时常驻多个大模型 */
      this._evictFor(e);
      e.status = 'loading'; e.error = '';
      this._emit('engine.loading', { id });
      try {
        const a = this._getAdapter(e);
        const info = a.load ? await a.load({ onProgress: p => { try { c.onProgress && c.onProgress(p); } catch (err) {} } }) : {};
        e.status = 'ready'; e.loadedAt = Date.now(); e.lastUsed = Date.now();
        e.loadInfo = info || {};
        this._emit('engine.loaded', { id, info: e.loadInfo });
        return { id, loaded: true, modelVersion: e.loadInfo.modelVersion || '', bytes: e.loadInfo.bytes || 0 };
      } catch (err) {
        e.status = 'error'; e.error = err && err.message ? err.message : String(err);
        this._emit('engine.error', { id, error: e.error, phase: 'load' });
        throw taskError('load-failed', '模型加载失败：' + e.error, err);
      } finally { e.loadPromise = null; }
    })();
    return e.loadPromise;
  }

  _loadedEntries(){ return Array.from(this._engines.values()).filter(e => e.status === 'ready'); }
  _evictFor(target){
    let loaded = this._loadedEntries().filter(e => e.id !== target.id);
    const overCount = () => (this._loadedEntries().filter(e => e.id !== target.id).length + 1) > this.options.maxLoaded;
    const overMem = () => (this._loadedEntries().filter(e => e.id !== target.id).reduce((a, e) => a + e.memoryMB, 0) + target.memoryMB) > this.options.maxMemoryMB;
    while (loaded.length && (overCount() || overMem())) {
      const victim = loaded.filter(e => !e.runningTask).sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))[0];
      if (!victim) break;
      try { victim.adapter && victim.adapter.unload && victim.adapter.unload(); } catch (err) {}
      victim.status = 'not_loaded'; victim.loadedAt = 0; victim.error = '';
      loaded = loaded.filter(e => e !== victim);
      this._emit('engine.unloaded', { id: victim.id, reason: 'lru' });
    }
  }
  async unload(id, opts){
    const e = this._require(id);
    if (e.runningTask && !(opts && opts.force)) throw taskError('engine-busy', '引擎正在执行任务：' + id);
    if (e.runningTask && opts && opts.force) this.cancelTask(e.runningTask.id);
    try { e.adapter && e.adapter.unload && await e.adapter.unload(); } catch (err) { e.error = err.message || String(err); }
    e.status = 'not_loaded'; e.loadInfo = null; e.loadedAt = 0; e.lastUsed = 0;
    this._emit('engine.unloaded', { id, reason: 'unload' });
  }
  async unloadAll(opts){ for (const e of Array.from(this._engines.values())) { if (e.status === 'ready' || e.status === 'error') { try { await this.unload(e.id, opts); } catch (err) {} } } }

  /* 运行任务：返回 { taskId, promise, cancel }；任务按引擎 FIFO 串行执行，不同引擎相互独立。 */
  run(id, task, opts){
    const e = this._require(id);
    const o = opts || {};
    const taskId = 'ai-' + (++this._seq).toString(36) + '-' + Date.now().toString(36);
    const record = {
      id: taskId, engineId: id, kind: e.kind, state: 'queued', createdAt: Date.now(),
      startedAt: 0, endedAt: 0, progress: 0, label: '', cancelRequested: false,
      payload: task, autoLoad: o.autoLoad !== false && this.options.autoLoad,
      options: o, controller: null, rejectCancel: null, result: null, error: null
    };
    let resolve, reject;
    record.promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    record._resolve = resolve; record._reject = reject;
    this._tasks.set(taskId, record);
    e.queue.push(record);
    this._emit('task.queued', { taskId, engineId: id, kind: e.kind });
    this._pump(e);
    return { taskId, promise: record.promise, cancel: () => this.cancelTask(taskId) };
  }

  _pump(e){
    if (e.runningTask || !e.queue.length) return;
    const rec = e.queue.shift();
    if (rec.state === 'cancelled') return this._pump(e);
    e.runningTask = rec; rec.state = 'running'; rec.startedAt = Date.now(); rec.controller = new AbortController();
    this._emit('task.started', { taskId: rec.id, engineId: e.id, kind: e.kind });
    (async () => {
      let cancelPromise = new Promise((_, rej) => { rec.rejectCancel = rej; });
      try {
        if (rec.autoLoad && e.status !== 'ready') await this.load(e.id);
        e.lastUsed = Date.now();
        const a = this._getAdapter(e);
        const ctx = {
          taskId: rec.id,
          onProgress: (pct, info) => {
            const p = Math.max(0, Math.min(1, +pct || 0));
            rec.progress = Math.max(rec.progress, p);
            rec.label = info && info.label ? String(info.label) : rec.label;
            this._emit('task.progress', { taskId: rec.id, engineId: e.id, progress: rec.progress, label: rec.label, info });
          },
          shouldCancel: () => rec.cancelRequested,
          signal: rec.controller.signal
        };
        const runPromise = Promise.resolve().then(() => a.run(rec.payload, ctx));
        let result;
        try { result = await Promise.race([runPromise, cancelPromise]); }
        catch (err) {
          if (rec.cancelRequested) {
            try { a.cancel && a.cancel(rec.id); } catch (x) {}
            const ce = taskError('cancelled', '任务已取消');
            rec.state = 'cancelled'; rec.error = ce.message; rec.endedAt = Date.now();
            this._emit('task.finished', { taskId: rec.id, engineId: e.id, state: rec.state, error: ce.message });
            rec._reject(ce); return;
          }
          throw err;
        }
        rec.state = 'completed'; rec.result = result; rec.progress = 1; rec.endedAt = Date.now();
        this._emit('task.finished', { taskId: rec.id, engineId: e.id, state: rec.state });
        rec._resolve(result);
      } catch (err) {
        const code = rec.cancelRequested ? 'cancelled' : (err && err.code) || 'task-failed';
        rec.state = code === 'cancelled' ? 'cancelled' : 'failed';
        rec.error = err && err.message ? err.message : String(err);
        rec.endedAt = Date.now();
        this._emit('task.finished', { taskId: rec.id, engineId: e.id, state: rec.state, error: rec.error });
        rec._reject(code === 'cancelled' ? taskError('cancelled', '任务已取消') : err);
      } finally {
        e.runningTask = null;
        rec.rejectCancel = null;
        e.lastUsed = Date.now();
        this._pump(e);
      }
    })();
  }
  _finishQueuedCancelled(rec, message){
    if (rec.state !== 'queued') return;
    rec.state = 'cancelled'; rec.error = message || '已取消'; rec.endedAt = Date.now();
    this._emit('task.finished', { taskId: rec.id, engineId: rec.engineId, state: 'cancelled', error: rec.error });
    rec._reject(taskError('cancelled', rec.error));
  }
  cancelTask(taskId){
    const rec = this._tasks.get(taskId);
    if (!rec) return false;
    if (rec.state === 'queued') {
      const e = this._engines.get(rec.engineId);
      if (e) { const i = e.queue.indexOf(rec); if (i >= 0) e.queue.splice(i, 1); }
      this._finishQueuedCancelled(rec, '已取消');
      return true;
    }
    if (rec.state === 'running' && !rec.cancelRequested) {
      rec.cancelRequested = true;
      try { rec.controller && rec.controller.abort(); } catch (err) {}
      const e = this._engines.get(rec.engineId);
      try { e && e.adapter && e.adapter.cancel && e.adapter.cancel(rec.id); } catch (err) {}
      if (rec.rejectCancel) { try { rec.rejectCancel(taskError('cancelled', '任务已取消')); } catch (err) {} }
      return true;
    }
    return false;
  }
  getTask(taskId){
    const r = this._tasks.get(taskId);
    if (!r) return null;
    return { id: r.id, engineId: r.engineId, kind: r.kind, state: r.state, progress: r.progress, label: r.label, createdAt: r.createdAt, startedAt: r.startedAt, endedAt: r.endedAt, error: r.error };
  }
  cancelAll(engineId){
    for (const r of Array.from(this._tasks.values())) if ((!engineId || r.engineId === engineId) && (r.state === 'queued' || r.state === 'running')) this.cancelTask(r.id);
  }
  dispose(){
    this.cancelAll();
    for (const e of this._engines.values()) {
      try { e.adapter && e.adapter.unload && e.adapter.unload(); } catch (err) {}
      try { e.adapter && e.adapter.dispose && e.adapter.dispose(); } catch (err) {}
    }
    this._engines.clear(); this._tasks.clear(); this._listeners.clear();
  }
  /** 构建一个只注册适配器、不加载模型的实例（测试/前端可注入配置） */
  static create(opts){ return new AiEngineManager(opts); }
}
