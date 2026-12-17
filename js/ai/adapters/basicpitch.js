/* [ai/adapters/basicpitch.js] 现有 Basic Pitch 后端的引擎管理适配器（备用/本地参考）
   不改变现有 transcribe 管线；这里只是让统一 AI Engine Manager 能按需排队/加载/取消它。
   ========================================================================= */
import { TranscriptionBackend } from '../../transcribe/backend.js';

export class BasicPitchAdapter {
  constructor(opts){
    const o = opts || {};
    this.id = 'basic-pitch';
    this.kind = 'recognition';
    this.version = 'adapter-1';
    this.backend = null;
    this.status = 'not_loaded';
    this.options = o;
  }
  async probe(){
    return { available: true, backend: 'basic-pitch', modelBundled: true, device: 'browser' };
  }
  async load(ctx){
    const T = await import('../../transcribe/index.js');
    this.backend = T.createBackend(this.options.backendId || 'basicpitch');
    if (!this.backend) throw new Error('Basic Pitch 后端未注册');
    const info = await this.backend.initialize(p => { try { ctx && ctx.onProgress && ctx.onProgress(p); } catch (e) {} });
    this.status = 'ready';
    return { modelVersion: info && info.modelVersion || '', bytes: info && info.modelBytes || 0 };
  }
  async run(task, ctx){
    if (!this.backend) await this.load(ctx);
    const t = task || {};
    if (!(t.samples instanceof Float32Array)) throw new Error('Basic Pitch adapter 需要 22050Hz 单声道 Float32Array samples');
    this.status = 'running';
    try {
      const ir = await this.backend.transcribe(t.samples, Object.assign({ chunkSec: 6, contextSec: 0.5 }, t.options || {}), {
        onProgress: (p, info) => { try { ctx && ctx.onProgress && ctx.onProgress(p, info); } catch (e) {} },
        onPartial: (ir2) => { try { ctx && ctx.onPartial && ctx.onPartial(ir2); } catch (e) {} },
        shouldCancel: () => !!(ctx && ctx.shouldCancel && ctx.shouldCancel())
      });
      this.status = 'ready';
      return ir;
    } catch (e) { this.status = e && e.code === 'cancelled' ? 'ready' : 'error'; throw e; }
  }
  cancel(){ try { this.backend && this.backend.cancel && this.backend.cancel(); } catch (e) {} }
  async unload(){ try { this.backend && this.backend.dispose && await this.backend.dispose(); } catch (e) {} this.backend = null; this.status = 'not_loaded'; }
  async dispose(){ await this.unload(); }
}

export const BASIC_PITCH_ENGINE_SPEC = {
  id: 'basic-pitch', kind: 'recognition', label: 'Basic Pitch 复音识别（浏览器本地 · 备用）', version: 'adapter-1',
  description: '现有 Basic Pitch 后端，作为 MT3 不可用时的备用/对照；模型随站点分发，不下载大权重',
  memoryMB: 256,
  capabilities: { polyphonic: true, multitrack: false, instruments: false, drums: false, tempo: false, bundledModel: true, needsLocalService: false, realtime: false, simulation: false },
  create: (opts) => new BasicPitchAdapter(opts)
};
