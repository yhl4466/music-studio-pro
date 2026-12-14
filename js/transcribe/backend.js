/* [transcribe/backend.js] 识别后端统一接口 + 注册表
   =========================================================================
   所有识别引擎（Basic Pitch、单旋律 DSP、将来的 MT3/Omnizart）都实现同一组方法：

     initialize(onProgress)   初始化（加载模型/编译器），返回 {backend, modelVersion, bytes}
     transcribe(samples, opts, hooks)  识别，返回 Event IR
     cancel()                 取消当前任务（不销毁模型）
     dispose()                释放模型/Worker
     getStatus()              状态：idle | loading | ready | running | error | disposed

   约定：
   · transcribe 只接受 **22050Hz 单声道 Float32Array**（Basic Pitch 的输入规格；
     其它后端若需要别的采样率，在自己内部重采样，不把差异泄漏给 UI）；
   · hooks: { onProgress(pct, info), onPartial(ir), shouldCancel() }
   · 返回 Event IR（js/transcribe/eventir.js），绝不把引擎私有结构交给 UI。
   ========================================================================= */
export class TranscriptionBackend {
  constructor(){
    this.id = 'base';
    this.label = 'Base';
    this.capabilities = { polyphonic: false, instruments: false, tempo: false, maxSeconds: 300 };
    this.status = 'idle';
    this.lastError = '';
  }
  async initialize(){ throw new Error('initialize() 未实现'); }
  async transcribe(){ throw new Error('transcribe() 未实现'); }
  cancel(){}
  async dispose(){}
  getStatus(){ return { id: this.id, status: this.status, error: this.lastError }; }
}

const _registry = new Map();
export function registerBackend(spec){
  if (!spec || !spec.id || typeof spec.create !== 'function') throw new Error('后端注册需要 {id, label, create()}');
  _registry.set(spec.id, spec);
}
export function listBackends(){
  return Array.from(_registry.values()).map(b => ({
    id: b.id, label: b.label, description: b.description || '',
    capabilities: b.capabilities || {}, order: b.order || 100
  })).sort((a, b) => a.order - b.order);
}
export function getBackendSpec(id){ return _registry.get(id) || null; }
export function createBackend(id){
  const spec = _registry.get(id);
  if (!spec) throw new Error('未知的识别后端：' + id);
  return spec.create();
}
export const BACKEND_EVENTS = { ready: 'ready', progress: 'progress' };
