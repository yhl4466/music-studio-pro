/* [transcribe/backends/basicpitch.js] Basic Pitch 后端（主线程客户端）
   =========================================================================
   负责三件事，模型细节一律留在 Worker 里：
   1) 模型资产加载进度（本地 /vendor/basicpitch/model/*，首次约 0.9MB；之后走浏览器缓存）；
   2) Worker 生命周期与消息协议（init / transcribe / cancel / dispose）；
   3) 把 Worker 的原始音符翻译成 Event IR（amplitude→confidence + 派生 velocity）。
   ========================================================================= */
import { TranscriptionBackend, registerBackend } from '../backend.js';
import { createEventIR, noteEvent, amplitudeToVelocity } from '../eventir.js';

const VENDOR = new URL('../../../vendor/basicpitch/', import.meta.url);
const WORKER_URL = new URL('worker.js', VENDOR).href;
const MODEL_FILES = ['model/model.json', 'model/group1-shard1of1.bin'];
const MODEL_VERSION = 'basic-pitch-icassp2022';

function newId(){ return 'bp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) }

/* 带进度的模型预取：让"模型加载"在 UI 上是一个真实的字节进度，
   而不是无限转圈；预取完成后 tfjs 再 fetch 同一 URL 会命中缓存。 */
async function prefetchModel(onProgress){
  let total = 0, loaded = 0;
  const sizes = {};
  for (const f of MODEL_FILES) {
    const res = await fetch(new URL(f, VENDOR).href, { cache: 'force-cache' });
    if (!res.ok) throw new Error('模型文件缺失：' + f + '（HTTP ' + res.status + '）');
    const len = +(res.headers.get('content-length') || 0);
    sizes[f] = len; total += len;
    if (!res.body || !res.body.getReader) {
      await res.arrayBuffer(); loaded += len;
      onProgress && onProgress(total ? loaded / total : 0);
      continue;
    }
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      loaded += value.byteLength;
      onProgress && onProgress(total ? Math.min(1, loaded / total) : 0);
    }
  }
  return { bytes: loaded, files: sizes };
}

export class BasicPitchBackend extends TranscriptionBackend {
  constructor(){
    super();
    this.id = 'basicpitch';
    this.label = 'Basic Pitch（复音 · 推荐）';
    this.capabilities = { polyphonic: true, instruments: false, tempo: false, maxSeconds: 600 };
    this.worker = null;
    this.ready = null;
    this.readyInfo = null;
    this.job = null;
  }
  getStatus(){
    return Object.assign(super.getStatus(), {
      backend: this.readyInfo ? this.readyInfo.backend : '',
      modelVersion: MODEL_VERSION, modelBytes: this.readyInfo ? this.readyInfo.modelBytes : 0
    });
  }
  async initialize(onProgress, initOpts){
    if (this.ready) return this.readyInfo;
    const forceCpu = !!(initOpts && initOpts.forceCpu);
    this.status = 'loading';
    this.ready = (async () => {
      const info = await prefetchModel(p => onProgress && onProgress(p * 0.6, '下载/读取模型'));
      let w;
      try {
        w = new Worker(WORKER_URL, { type: 'module' });
      } catch (e) {
        throw new Error('无法启动识别线程（浏览器不支持 module Worker 或被安全策略拦截）：' + (e.message || e));
      }
      this.worker = w;
      const ready = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('模型加载超时（120 秒）。请刷新页面重试。')), 120000);
        const onMsg = ev => {
          const m = ev.data || {};
          if (m.type === 'ready') { clearTimeout(timer); w.removeEventListener('message', onMsg); resolve(m); }
          else if (m.type === 'error') { clearTimeout(timer); w.removeEventListener('message', onMsg); reject(new Error(m.message || '模型加载失败')); }
        };
        w.addEventListener('message', onMsg);
        w.addEventListener('error', e => { clearTimeout(timer); reject(new Error('识别线程启动失败：' + (e.message || '脚本加载错误'))); }, { once: true });
        w.postMessage({ type: 'init', modelBytes: info.bytes, forceCpu });
      });
      onProgress && onProgress(1, '模型就绪');
      this.readyInfo = { backend: ready.backend, modelVersion: MODEL_VERSION, modelBytes: info.bytes, files: info.files };
      this.status = 'ready';
      return this.readyInfo;
    })();
    try {
      return await this.ready;
    } catch (e) {
      this.status = 'error';
      this.lastError = e.message || String(e);
      this.ready = null;
      this.readyInfo = null;
      try { if (this.worker) this.worker.terminate(); } catch (_) {}
      this.worker = null;
      throw e;
    }
  }
  async transcribe(samples, opts, hooks){
    try {
      return await this._transcribeOnce(samples, opts, hooks, false);
    } catch (e) {
      /* 超时的处理：先重启一个**同后端**的线程重试一次（大多数"卡死"是线程状态问题，重开即好）；
         只有在 WASM 初始化本身失败时，ensureBackend 才会落到 CPU。不要一超时就切 CPU ——
         机器负载高时 CPU 后端比 WASM 慢一个数量级，越切越慢。 */
      if (e && e.code === 'timeout' && !this._retried) {
        this._retried = true;
        try { if (this.worker) this.worker.terminate(); } catch (_) {}
        this.worker = null; this.ready = null; this.readyInfo = null; this.job = null; this.status = 'idle';
        await this.initialize();
        return await this._transcribeOnce(samples, opts, hooks, true);
      }
      throw e;
    }
  }
  async _transcribeOnce(samples, opts, hooks, retried){
    const h = hooks || {};
    if (!(samples instanceof Float32Array)) throw new Error('transcribe 需要 Float32Array');
    if (!this.ready) await this.initialize();
    const w = this.worker;
    if (!w) throw new Error('识别线程未就绪');
    const id = newId();
    this.status = 'running';
    const o = Object.assign({}, opts || {});
    const t0 = performance.now();
    const raw = [];
    let lastPartial = null;
    try {
      const result = await new Promise((resolve, reject) => {
        let lastMsg = performance.now();
        const watchdog = setInterval(() => {
          if (performance.now() - lastMsg > 90000) {
            cleanup();
            const err = new Error(retried
              ? '识别超时（已重启线程重试仍无响应）。机器可能负载过高：请关闭其他程序或缩短音频。'
              : '推理线程无响应，正在重启线程重试…');
            err.code = 'timeout';
            reject(err);
          }
        }, 2000);
        const onMsg = ev => {
          const m = ev.data || {};
          lastMsg = performance.now();
          if (m.type === 'progress') {
            h.onProgress && h.onProgress(m.pct || 0, { phase: m.phase, doneSec: m.doneSec, duration: m.duration });
          } else if (m.type === 'partial') {
            lastPartial = m;
            if (h.onPartial) h.onPartial(this._toIR(m.notes, m.duration, o, performance.now() - t0), { doneSec: m.doneSec, duration: m.duration, backend: m.backend });
          } else if (m.type === 'result') {
            cleanup(); resolve(m);
          } else if (m.type === 'cancelled') {
            cleanup();
            const err = new Error('已取消识别');
            err.code = 'cancelled';
            reject(err);
          } else if (m.type === 'error') {
            cleanup();
            const err = new Error(m.message || '识别失败');
            err.detail = m.stack;
            reject(err);
          }
        };
        const onErr = e => { cleanup(); reject(new Error('识别线程崩溃：' + (e.message || '未知错误'))); };
        const cleanup = () => {
          clearInterval(watchdog);
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
          this.job = null;
        };
        this.job = { id, cleanup };
        w.addEventListener('message', onMsg);
        w.addEventListener('error', onErr);
        try {
          const buf = samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength);
          w.postMessage({ type: 'transcribe', id, samples: buf, opts: o }, [buf]);
        } catch (e) { cleanup(); reject(e); }
      });
      this.status = 'ready';
      const ir = this._toIR(result.notes, result.meta ? result.meta.duration : (samples.length / 22050), o, performance.now() - t0);
      ir.source.elapsedMs = result.meta ? result.meta.elapsedMs : null;
      ir.source.device = result.meta ? result.meta.backend : '';
      return ir;
    } catch (e) {
      this.status = e.code === 'cancelled' ? 'ready' : 'error';
      if (e.code !== 'cancelled') this.lastError = e.message;
      throw e;
    }
  }
  cancel(){
    if (!this.worker || !this.job) return;
    try { this.worker.postMessage({ type: 'cancel', id: this.job.id }); } catch (e) {}
  }
  async dispose(){
    try { if (this.worker) { this.worker.postMessage({ type: 'dispose' }); this.worker.terminate(); } } catch (e) {}
    this.worker = null; this.ready = null; this.readyInfo = null; this.job = null;
    this.status = 'disposed';
  }
  /* Worker 原始音符 → Event IR */
  _toIR(notes, duration, opts, elapsed){
    const events = (notes || []).map(n => noteEvent({
      onset: n.onset,
      offset: n.offset,
      pitch: n.pitch,
      confidence: n.amplitude,
      velocity: amplitudeToVelocity(n.amplitude)
    }));
    return createEventIR({
      duration: duration || (events.length ? Math.max(...events.map(e => e.offset)) : 0),
      source: {
        backend: 'spotify-basic-pitch', backendVersion: '1.0.1', model: MODEL_VERSION,
        modelVersion: MODEL_VERSION, createdAt: new Date().toISOString(),
        params: { chunkSec: opts.chunkSec || 6, contextSec: opts.contextSec != null ? opts.contextSec : 0.5 },
        elapsedMs: Math.round(elapsed)
      },
      tracks: [{
        id: 'bp-0', name: 'Transcription', instrument: 'piano',
        events
      }],
      warnings: []
    });
  }
}

registerBackend({
  id: 'basicpitch', label: 'Basic Pitch（复音 · 推荐）', order: 10,
  description: 'Spotify Basic Pitch（ICASSP 2022）· TensorFlow.js · WASM 推理 · 支持复音/和弦',
  capabilities: { polyphonic: true, instruments: false, tempo: false },
  create: () => new BasicPitchBackend()
});