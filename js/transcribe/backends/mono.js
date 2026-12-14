/* [transcribe/backends/mono.js] 单旋律 DSP 后端（旧引擎的适配器）
   =========================================================================
   保留旧实现不是为了"凑数"，而是作为**Basic Pitch 不可用时的兜底**：
   某些浏览器/环境无法运行 WASM 或模型加载失败时，至少还能做单旋律提取。
   它把旧引擎的 {midi,start,dur,vel,conf} 翻译成 Event IR —— 与 Basic Pitch 完全同一个下游。
   ========================================================================= */
import { TranscriptionBackend, registerBackend } from '../backend.js';
import { createEventIR, noteEvent } from '../eventir.js';
import { startAnalysis } from '../../audio/transcribe/index.js';

export class MonoBackend extends TranscriptionBackend {
  constructor(){
    super();
    this.id = 'mono-dsp';
    this.label = '单旋律 DSP（轻量 · 兜底）';
    this.capabilities = { polyphonic: false, instruments: false, tempo: true, maxSeconds: 600 };
    this.job = null;
  }
  async initialize(onProgress){
    this.status = 'ready';
    onProgress && onProgress(1, '无需模型');
    return { backend: 'dsp', modelVersion: 'mono-dsp-1', modelBytes: 0 };
  }
  async transcribe(samples, opts, hooks){
    const h = hooks || {};
    this.status = 'running';
    const fake = { length: samples.length, sampleRate: 22050, numberOfChannels: 1, getChannelData: () => samples };
    const o = opts || {};
    try {
      const job = startAnalysis({ buffer: fake }, {
        minNoteSec: o.minNoteSec != null ? o.minNoteSec : 0.075,
        confMin: o.confMin != null ? o.confMin : 0.55,
        fMin: o.fMin || 55, fMax: o.fMax || 2000
      }, { onProgress: p => h.onProgress && h.onProgress(p, { phase: 'analyze' }) });
      this.job = job;
      const res = await job.promise;
      this.job = null;
      this.status = 'ready';
      const events = (res.notes || []).map(n => noteEvent({
        onset: n.start, offset: n.start + n.dur, pitch: n.midi,
        confidence: n.conf, velocity: Math.round(Math.max(1, Math.min(127, (n.vel || 0.8) * 127)))
      }));
      return createEventIR({
        duration: res.meta ? res.meta.duration : samples.length / 22050,
        source: {
          backend: 'mono-dsp', backendVersion: '1', model: 'mpm-nsdf', modelVersion: '1',
          createdAt: new Date().toISOString(), params: o,
          detectedBpm: res.tempo ? res.tempo.bpm : 0
        },
        tracks: [{ id: 'mono-0', name: 'Melody', instrument: 'melody', events }]
      });
    } catch (e) {
      this.status = e && e.code === 'cancelled' ? 'ready' : 'error';
      throw e;
    }
  }
  cancel(){ try { if (this.job) this.job.cancel(); } catch (e) {} }
  async dispose(){ this.cancel(); this.job = null; this.status = 'disposed'; }
}

registerBackend({
  id: 'mono-dsp', label: '单旋律 DSP（轻量 · 兜底）', order: 20,
  description: '上一版自研的 MPM 基频 + 分段（只支持单声部，无模型）',
  capabilities: { polyphonic: false, instruments: false, tempo: true },
  create: () => new MonoBackend()
});
