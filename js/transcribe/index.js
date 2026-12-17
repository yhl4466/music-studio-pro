/* [transcribe/index.js] 识别子系统对外入口
   ---------------------------------------------------------------------------
   UI 只 import 这个文件：它注册所有后端、导出解码 / Event IR / 统一管线工具。
   将来加 MT3/Omnizart：写一个 backend 文件、在这里 import 一次、registerBackend 一行即可，
   UI 与导入逻辑无需改动。 */
import './backends/basicpitch.js';
import './backends/mono.js';
export { listBackends, createBackend, getBackendSpec, TranscriptionBackend } from './backend.js';
export { decodeForTranscription, encodeWavAsync, monoFromBuffer, downsampleMono, MODEL_SAMPLE_RATE } from './audio.js';
export { EVENT_IR_VERSION, EVENT_IR_VERSIONS, EVENT_IR_MIN_VERSION, createEventIR, noteEvent, normalizeIR, validateIR, filterIR, quantizeIR, cleanupIR, irStats, serializeIR, parseIR, mergeIR, amplitudeToVelocity } from './eventir.js';
export { MUSIC_IR_VERSION, INSTRUMENTS, normalizeInstrument, normalizeRole, projectToIR, irToProjectTracks, irToProject, eventToDawNote, dawNoteToEvent } from './musicir.js';
export { runTranscribePipeline, PIPELINE_MODES, autoSelectStems, PipelineError } from './pipeline.js';
export { SeparationService, SeparationError, DEFAULT_SEPARATION_BASE, STEM_META, STEM_IDS, stemsToEventIR, decodeWavPcm16 } from './separate.js';
