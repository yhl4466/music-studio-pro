/* [transcribe/musicir.js] 统一音乐表示层（Music Representation Layer）
   =========================================================================
   以 Event IR v2 为交换契约，负责 DAW schema v2 工程与 Event IR 之间的无损/可解释转换。
   边界：
   · Event IR：跨模型/跨服务的统一音乐中间表示（多轨、时间秒、MIDI 音高、力度、置信度、
     节奏/调性/段落/和弦/来源元数据）。
   · DAW 工程（core/daw-state.js schema v2）：用户编辑状态（track.notes、音色、混音、颜色等），
     不是模型 token；它通过本模块与 Event IR 互转，不要求模型直接理解工程对象。
   · MIDI / MusicXML：MIDI 文件读写目前由 io/midi.js 负责；MusicXML 暂未实现导入/导出。
   · 模型内部 token 序列（如 REMI / MT3 token）只留在模型适配器/推理服务内部，绝不写入工程数据。
   ========================================================================= */
import { EVENT_IR_VERSION, createEventIR, normalizeIR } from './eventir.js';
import {
  blankDawProject, normalizeDawProject, newDawTrack, newNote, ensureProjectDuration,
  DRUM_KIT_MIDI, drumKitIndexForMidi, MIN_NOTE_DUR
} from '../core/daw-state.js';

export const MUSIC_IR_VERSION = EVENT_IR_VERSION;

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const num = (x, fallback) => { const n = Number(x); return isFinite(n) ? n : fallback; };

/* 统一乐器标识族：模型（MT3/Text2midi）与工程/DAW 之间共享的 canonical id。
   unknown 允许存在以保留模型输出里的未知音色，不强行猜成钢琴。 */
export const INSTRUMENTS = Object.freeze({
  drums: { label: 'Drums / Percussion', kind: 'drum', aliases: ['drum', 'drums', 'drumkit', 'percussion', 'kit'] },
  piano: { label: 'Piano', kind: 'mel', aliases: ['piano', 'acoustic_grand_piano', 'electric_piano', 'keys', 'keyboard', 'chromatic_percussion'] },
  guitar: { label: 'Guitar', kind: 'mel', aliases: ['guitar', 'acoustic_guitar', 'electric_guitar', 'clean_guitar', 'distorted_guitar'] },
  bass: { label: 'Bass', kind: 'mel', aliases: ['bass', 'electric_bass', 'bass_guitar', 'synth_bass'] },
  vocals: { label: 'Vocals', kind: 'mel', aliases: ['vocal', 'vocals', 'voice', 'vox', 'singing'] },
  strings: { label: 'Strings', kind: 'mel', aliases: ['strings', 'string_ensemble', 'violin', 'viola', 'cello', 'contrabass'] },
  brass: { label: 'Brass', kind: 'mel', aliases: ['brass', 'trumpet', 'trombone', 'french_horn', 'tuba'] },
  woodwind: { label: 'Woodwind', kind: 'mel', aliases: ['woodwind', 'flute', 'clarinet', 'oboe', 'bassoon', 'saxophone', 'sax'] },
  synth: { label: 'Synth', kind: 'mel', aliases: ['synth', 'synth_lead', 'synth_pad', 'lead', 'pad', 'arp'] },
  organ: { label: 'Organ', kind: 'mel', aliases: ['organ', 'pipe_organ', 'electric_organ'] },
  unknown: { label: 'Unknown', kind: 'mel', aliases: ['unknown', 'other', ''] }
});
const ALIAS_TO_INSTRUMENT = (() => {
  const m = {};
  for (const [id, spec] of Object.entries(INSTRUMENTS)) for (const a of spec.aliases) m[a] = id;
  return m;
})();
export function normalizeInstrument(value){
  const raw = String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, '_');
  if (!raw) return 'unknown';
  if (INSTRUMENTS[raw]) return raw;
  if (ALIAS_TO_INSTRUMENT[raw]) return ALIAS_TO_INSTRUMENT[raw];
  /* 含关键词的兼容（如 'electric_bass' / 'synth_lead_1'）；无法判断时保留去空白后的原值 */
  for (const [a, id] of Object.entries(ALIAS_TO_INSTRUMENT)) if (a && raw.includes(a)) return id;
  return raw;
}
export function instrumentKind(instrument){
  const id = normalizeInstrument(instrument);
  return (INSTRUMENTS[id] && INSTRUMENTS[id].kind) || 'mel';
}
const DAW_ROLES = new Set(['lead', 'bass', 'pad', 'chord', 'arp', 'drum', 'custom']);
export function normalizeRole(role, kind){
  const r = String(role || '').trim().toLowerCase();
  if (kind === 'drum' || r === 'drum' || r === 'drums') return 'drum';
  if (DAW_ROLES.has(r)) return r;
  return 'lead';
}
function projectInstrument(t){
  if (t.instrument) return normalizeInstrument(t.instrument);
  if (t.kind === 'drum' || t.role === 'drum') return 'drums';
  if (t.role === 'bass') return 'bass';
  if (t.role === 'pad' || t.role === 'chord') return 'synth';
  if (t.role === 'lead' || t.role === 'arp' || t.role === 'custom') return 'synth';
  return 'unknown';
}

/* DAW schema v2 工程 → Event IR v2（用于导出数据集、评测参考、模型间交换）。
   旧工程（schema<2 或 pat/prec 网格）由 normalizeDawProject 做一次兼容迁移后转换；不修改入参。 */
export function projectToIR(project, opts){
  const o = opts || {};
  const p = normalizeDawProject(project);
  const tracks = (p.tracks || []).map((t, ti) => {
    const kind = t.kind === 'drum' ? 'drum' : 'mel';
    const instrument = projectInstrument(t);
    const tr = {
      id: t.id || ('project-track-' + ti),
      name: t.name || 'Track',
      instrument,
      kind,
      role: normalizeRole(t.role || (kind === 'drum' ? 'drum' : 'lead'), kind),
      source: { backend: 'daw-project', trackId: t.id || '', engine: t.engine || '' },
      events: (Array.isArray(t.notes) ? t.notes : []).map(n => ({
        type: 'note', id: n.id, onset: Math.max(0, num(n.start, 0)),
        offset: Math.max(0, num(n.start, 0)) + Math.max(MIN_NOTE_DUR, num(n.dur, MIN_NOTE_DUR)),
        pitch: Math.round(clamp(num(n.pitch, 60), 0, 127)),
        velocity: Math.round(clamp(num(n.vel, 0.8) * 127, 1, 127)),
        confidence: 1
      }))
    };
    if (t.color) tr.extra = { color: t.color };
    return tr;
  });
  const timeMap = { bpm: num(p.bpm, 120) > 0 ? num(p.bpm, 120) : 120, meterN: Math.max(1, num(p.meterN, 4)), meterD: Math.max(1, num(p.meterD, 4)), beats: [], source: 'project' };
  const key = p.key || p.mode ? { tonic: String(p.key || 'C'), mode: String(p.mode || 'major') } : undefined;
  return createEventIR({
    duration: Math.max(0, num(p.duration, 0)),
    source: { backend: 'daw-project', backendVersion: String(p.schema || 2), model: 'music-studio-pro-schema', modelVersion: '2', createdAt: new Date().toISOString() },
    timeMap,
    key,
    provenance: { source: 'daw-project', projectName: p.name || '', license: o.license || '', note: o.note || '' },
    tracks,
    warnings: p.schema < 2 ? ['legacy-project-migrated-to-schema-v2'] : []
  });
}

/* Event IR → 可被 DAW/数据集复用的音轨结构（不触发 UI、不改全局工程）。 */
export function irToProjectTracks(ir, opts){
  const o = opts || {};
  const src = ir && ir.version === EVENT_IR_VERSION ? normalizeIR(ir) : normalizeIR(ir);
  const out = [];
  for (const tr of src.tracks) {
    const kind = (tr.kind === 'drum' || tr.role === 'drum' || instrumentKind(tr.instrument) === 'drum') ? 'drum' : 'mel';
    const role = normalizeRole(tr.role, kind);
    const t = newDawTrack(kind, role, { name: tr.name || (kind === 'drum' ? '鼓组' : 'Track') });
    for (const ev of tr.events) {
      let pitch = ev.pitch;
      if (kind === 'drum') pitch = DRUM_KIT_MIDI[drumKitIndexForMidi(ev.pitch)];
      t.notes.push(newNote({
        start: ev.onset,
        dur: Math.max(MIN_NOTE_DUR, ev.offset - ev.onset),
        pitch,
        vel: clamp((num(ev.velocity, 80) / 127), 0.02, 1)
      }));
    }
    t.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    if (o.stampSource !== false) {
      /* 工程 schema 不允许随意塞入模型私有 token；只保留简短的来源标识在 track 的额外字段（可选、可丢弃） */
      const srcId = tr.sourceRole || (tr.source && (tr.source.stem || tr.source.backend)) || src.source && src.source.backend || '';
      if (srcId) t.sourceRef = String(srcId);
    }
    out.push(t);
  }
  return out;
}

/* Event IR → DAW schema v2 工程对象（纯函数，不依赖 DOM/全局 proj；用于数据集转换/测试/未来导入路径）。 */
export function irToProject(ir, opts){
  const o = opts || {};
  const src = normalizeIR(ir);
  const p = blankDawProject();
  p.name = o.name || o.projectName || '识别结果';
  if (src.timeMap) {
    p.bpm = clamp(num(src.timeMap.bpm, 120), 20, 400);
    p.meterN = Math.max(1, num(src.timeMap.meterN, 4));
    p.meterD = Math.max(1, num(src.timeMap.meterD, 4));
  }
  if (src.key) {
    if (src.key.tonic) p.key = String(src.key.tonic).replace(/m$/, '');
    if (src.key.mode) p.mode = String(src.key.mode);
  }
  p.tracks = irToProjectTracks(src, o);
  p.duration = Math.max(num(o.duration, 0), num(src.duration, 0));
  for (const tr of p.tracks) for (const n of tr.notes) p.duration = Math.max(p.duration, n.start + n.dur);
  ensureProjectDuration(p, 0);
  return p;
}

/* 单事件 ↔ DAW 音符（只做单位/范围转换；鼓组 MIDI 映射由导入器按目标轨类型处理）。 */
export function eventToDawNote(ev, opts){
  const o = opts || {};
  return newNote({
    start: ev.onset,
    dur: Math.max(MIN_NOTE_DUR, ev.offset - ev.onset),
    pitch: ev.pitch,
    vel: clamp(num(ev.velocity, 80) / 127, 0.02, 1)
  });
}
export function dawNoteToEvent(note){
  return {
    type: 'note', id: note.id,
    onset: Math.max(0, num(note.start, 0)),
    offset: Math.max(0, num(note.start, 0)) + Math.max(MIN_NOTE_DUR, num(note.dur, MIN_NOTE_DUR)),
    pitch: Math.round(clamp(num(note.pitch, 60), 0, 127)),
    velocity: Math.round(clamp(num(note.vel, 0.8) * 127, 1, 127)),
    confidence: 1
  };
}
