/* [ai/index.js] AI 引擎基础设施对外入口（不修改现有 DAW/识别 UI；按需在后续阶段接入）
   ---------------------------------------------------------------------------
   · 统一管理器：AiEngineManager（注册/探测/按需加载/内存 LRU/队列/取消/错误）
   · 识别适配器：YourMT3+（MT3Adapter）、Basic Pitch 备用（BasicPitchAdapter）
   · 生成适配器：Text2midi（Text2MidiAdapter）
   · 统一表示层：musicir.js / Event IR v2
   · 评测：evaluate.js / generation-request.js
   默认 manager 不会自动下载或加载任何模型，也不会发起网络请求（直到 probe/load/run 被调用）。
   ========================================================================= */
import { AiEngineManager, AiEngineError, AI_ENGINE_KINDS, AI_TASK_STATES } from './engine-manager.js';
import { MT3_ENGINE_SPEC } from './adapters/mt3.js';
import { TEXT2MIDI_ENGINE_SPEC } from './adapters/text2midi.js';
import { BASIC_PITCH_ENGINE_SPEC } from './adapters/basicpitch.js';

export { AiEngineManager, AiEngineError, AI_ENGINE_KINDS, AI_TASK_STATES };
export { LocalModelServiceAdapter } from './adapters/local-service.js';
export { Mt3Adapter, MT3_ENGINE_SPEC } from './adapters/mt3.js';
export { Text2MidiAdapter, TEXT2MIDI_ENGINE_SPEC } from './adapters/text2midi.js';
export { BasicPitchAdapter, BASIC_PITCH_ENGINE_SPEC } from './adapters/basicpitch.js';
export { float32ToWavBytes } from './adapters/wav.js';
export { normalizeGenerationControls, parsePromptHints, buildGenerationRequest } from './generation-request.js';
export { evaluateTranscription, evaluateGeneration, flattenIRNotes, matchTranscriptionNotes } from './evaluate.js';

export function registerDefaultAiEngines(manager){
  const m = manager || new AiEngineManager();
  if (!m.has('basic-pitch')) m.register(BASIC_PITCH_ENGINE_SPEC);
  if (!m.has('mt3')) m.register(MT3_ENGINE_SPEC);
  if (!m.has('text2midi')) m.register(TEXT2MIDI_ENGINE_SPEC);
  return m;
}
export function createDefaultAiEngineManager(opts){
  return registerDefaultAiEngines(new AiEngineManager(opts));
}
export const aiEngineManager = createDefaultAiEngineManager({ maxLoaded: 1, maxMemoryMB: 4096 });
