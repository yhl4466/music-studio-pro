/* [transcribe/eventir.js] 统一音乐事件中间层（Event IR v1）
   =========================================================================
   这是本次重构的核心数据契约：**任何识别后端**（Basic Pitch / 单旋律 DSP / 将来的 MT3）
   都先把结果翻译成这里的结构，再由 io/eventimport.js 翻译成工程音符。
   UI 只认 Event IR，不认某个模型的输出字段。

   设计要点（对应需求）：
   1. 时间一律用**秒**（timeUnit:'seconds'），不提前量化、不换算成网格；
   2. 同一时刻允许多个音符、允许音符重叠（复音的前提）；
   3. confidence（模型置信度）与 velocity（演奏力度）是两个字段：
      Basic Pitch 只输出 amplitude（≈该音存在的后验概率），它不是真实力度，
      所以在 backend 层用一条**注明来源**的映射把 amplitude 变成 MIDI velocity，
      两者都保留，UI 与导入都按各自语义使用；
   4. 可序列化（纯 JSON），可校验、可过滤、可量化 —— 过滤/量化都返回新对象，
      原始结果永远不丢（"过滤必须可逆"）；
   5. 预留 pitchBends / type:'drum' / channel / instrument 等扩展位，未知后端字段放进 extra。
   ========================================================================= */
import { quantizeEvents, gridSeconds } from './rhythm.js';

export const EVENT_IR_VERSION = 2;
export const EVENT_IR_MIN_VERSION = 1;
export const EVENT_IR_VERSIONS = [1, 2];

/* 单音事件：onset/offset 秒，pitch 为 MIDI 音高（0-127），velocity 1-127，confidence 0-1 */
export function noteEvent(o){
  const onset = Math.max(0, +o.onset || 0);
  const offset = Math.max(onset, +o.offset >= onset ? +o.offset : onset);
  const pitch = Math.max(0, Math.min(127, Math.round(+o.pitch || 0)));
  const confidence = isFinite(o.confidence) ? Math.max(0, Math.min(1, +o.confidence)) : 1;
  const velocity = isFinite(o.velocity)
    ? Math.max(1, Math.min(127, Math.round(+o.velocity)))
    : amplitudeToVelocity(confidence);
  const ev = { type: 'note', onset, offset, pitch, velocity, confidence };
  if (o.pitchBends && o.pitchBends.length) ev.pitchBends = o.pitchBends.slice();
  if (o.channel != null) ev.channel = o.channel;
  if (o.id != null) ev.id = String(o.id);
  if (o.instrument != null) ev.instrument = String(o.instrument);
  if (o.source != null && typeof o.source === 'object') ev.source = o.source;
  else if (typeof o.source === 'string' && o.source) ev.source = o.source;
  if (o.extra && typeof o.extra === 'object') ev.extra = o.extra;
  return ev;
}
/* amplitude/置信度 → MIDI velocity 的**派生**映射（不是真实演奏力度）。
   依据：Basic Pitch 论文与实现里 amplitude 是"该音激活强度"，随录音电平变化；
   这里做单调压缩（gamma 0.6），把 0.1~1.0 映射到 40~127，低置信度不静音。
   UI 与文档都必须说明 velocity 是派生的，避免被误当成演奏力度。 */
export function amplitudeToVelocity(a){
  const x = Math.max(0, Math.min(1, +a || 0));
  return Math.max(1, Math.min(127, Math.round(30 + 97 * Math.pow(x, 0.6))));
}
export function createEventIR(o){
  const ir = {
    version: EVENT_IR_VERSION,
    duration: Math.max(0, +o.duration || 0),
    timeUnit: 'seconds',
    source: Object.assign({
      backend: 'unknown', backendVersion: '', model: '', modelVersion: '', createdAt: new Date().toISOString()
    }, o.source || {}),
    timeMap: o.timeMap ? Object.assign({ bpm: 120, meterN: 4, meterD: 4, beats: [], source: 'manual' }, o.timeMap) : undefined,
    key: o.key && typeof o.key === 'object' ? Object.assign({}, o.key) : undefined,
    sections: Array.isArray(o.sections) ? o.sections.map(x => Object.assign({}, x)) : undefined,
    chords: Array.isArray(o.chords) ? o.chords.map(x => Object.assign({}, x)) : undefined,
    provenance: o.provenance && typeof o.provenance === 'object' ? Object.assign({}, o.provenance) : undefined,
    tracks: (o.tracks || []).map(t => {
      const tr = {
        id: t.id || ('track-' + Math.random().toString(36).slice(2, 8)),
        name: t.name || 'Track',
        instrument: t.instrument || 'unknown',
        events: (t.events || []).map(e => e.type === 'note' ? noteEvent(e) : Object.assign({ type: e.type || 'note' }, e))
      };
      if (t.role != null) tr.role = String(t.role);
      if (t.kind != null) tr.kind = t.kind === 'drum' ? 'drum' : 'mel';
      if (t.sourceRole != null) tr.sourceRole = String(t.sourceRole);
      if (t.channel != null) tr.channel = t.channel;
      if (t.source != null) tr.source = typeof t.source === 'string' ? t.source : Object.assign({}, t.source);
      if (t.extra && typeof t.extra === 'object') tr.extra = Object.assign({}, t.extra);
      return tr;
    }),
    warnings: (o.warnings || []).slice()
  };
  return normalizeIR(ir);
}
/* 校验/清洗：丢弃非法音符、按时间排序、裁剪到 [0,duration] */
export function normalizeIR(ir){
  if (!ir || typeof ir !== 'object') throw new Error('Event IR 为空或格式不对');
  if (EVENT_IR_VERSIONS.indexOf(ir.version) < 0) throw new Error('不支持的 Event IR 版本：' + ir.version);
  /* v1 自动升级到 v2：只补齐可选扩展位，不改时间/音高/力度语义。
     旧工程导入路径不直接保存 Event IR；旧 IR JSON 通过 parseIR/normalizeIR 兼容读取。 */
  ir.version = EVENT_IR_VERSION;
  if (!Array.isArray(ir.tracks)) ir.tracks = [];
  ir.duration = Math.max(0, +ir.duration || 0);
  ir.timeUnit = 'seconds';
  ir.warnings = Array.isArray(ir.warnings) ? ir.warnings : [];
  ir.source = (ir.source && typeof ir.source === 'object') ? ir.source : { backend: 'unknown' };
  if (ir.timeMap && typeof ir.timeMap === 'object') {
    ir.timeMap.bpm = ir.timeMap.bpm > 0 ? ir.timeMap.bpm : 120;
    ir.timeMap.meterN = ir.timeMap.meterN >= 1 ? ir.timeMap.meterN : 4;
    ir.timeMap.meterD = ir.timeMap.meterD >= 1 ? ir.timeMap.meterD : 4;
    ir.timeMap.beats = Array.isArray(ir.timeMap.beats) ? ir.timeMap.beats : [];
    ir.timeMap.bpm = Math.round(ir.timeMap.bpm * 10) / 10;
    if (Array.isArray(ir.timeMap.tempoMap)) {
      ir.timeMap.tempoMap = ir.timeMap.tempoMap.filter(x => x && isFinite(x.time) && +x.bpm > 0).map(x => ({ time: Math.max(0, +x.time), bpm: Math.round(+x.bpm * 10) / 10 }));
    } else delete ir.timeMap.tempoMap;
  } else ir.timeMap = undefined;
  if (ir.key && typeof ir.key === 'object') {
    if (!ir.key.tonic && ir.key.root) ir.key.tonic = ir.key.root;
    if (!ir.key.tonic) delete ir.key.tonic;
    if (!ir.key.mode) delete ir.key.mode;
    if (ir.key.tonic) ir.key.tonic = String(ir.key.tonic);
    if (ir.key.mode) ir.key.mode = String(ir.key.mode);
  } else ir.key = undefined;
  if (Array.isArray(ir.sections)) {
    ir.sections = ir.sections.filter(x => x && isFinite(x.start) && isFinite(x.end) && x.end > x.start)
      .map(x => Object.assign({}, x, { start: Math.max(0, +x.start), end: Math.max(0, +x.end) }));
  } else ir.sections = undefined;
  if (Array.isArray(ir.chords)) {
    ir.chords = ir.chords.filter(x => x && isFinite(x.start) && isFinite(x.end) && x.end > x.start)
      .map(x => Object.assign({}, x, { start: Math.max(0, +x.start), end: Math.max(0, +x.end) }));
  } else ir.chords = undefined;
  if (ir.provenance && typeof ir.provenance !== 'object') ir.provenance = undefined;
  ir.tracks.forEach(t => {
    if (!Array.isArray(t.events)) t.events = [];
    t.events = t.events
      .filter(e => e && e.type === 'note' && isFinite(e.pitch) && isFinite(e.onset) && isFinite(e.offset) && e.offset > e.onset)
      .map(e => noteEvent(e))
      .sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
    if (t.kind !== 'drum' && t.kind !== 'mel') {
      if (t.instrument === 'drums' || t.role === 'drum') t.kind = 'drum';
    }
    if (t.kind == null) delete t.kind;
    if (t.instrument == null) t.instrument = 'unknown';
    if (t.role == null) delete t.role;
    if (t.sourceRole == null) delete t.sourceRole;
    if (t.channel != null && (!isFinite(t.channel) || t.channel < 0 || t.channel > 15)) delete t.channel;
    if (t.extra != null && typeof t.extra !== 'object') delete t.extra;
  });
  if (!ir.duration) {
    let end = 0;
    ir.tracks.forEach(t => t.events.forEach(e => { if (e.offset > end) end = e.offset; }));
    ir.duration = end;
  }
  return ir;
}

/* 非破坏性校验（供数据集/模型适配器/测试使用）。只报告问题，不修改 IR；
   识别/导入前仍可用 normalizeIR 做清洗。required/optional 规则见 docs/ai/01-music-representation.md。 */
export function validateIR(ir){
  const errors = [], warnings = [];
  if (!ir || typeof ir !== 'object') return { ok: false, errors: ['Event IR 必须是对象'], warnings };
  if (EVENT_IR_VERSIONS.indexOf(ir.version) < 0) errors.push('version 必须是 1 或 2');
  if (ir.timeUnit !== 'seconds') errors.push("timeUnit 必须是 'seconds'");
  if (!isFinite(ir.duration) || ir.duration < 0) errors.push('duration 必须是非负有限数');
  if (!ir.source || typeof ir.source !== 'object') errors.push('source 必须是对象');
  if (!Array.isArray(ir.tracks)) errors.push('tracks 必须是数组');
  const ids = new Set();
  (Array.isArray(ir.tracks) ? ir.tracks : []).forEach((t, ti) => {
    const p = 'tracks[' + ti + ']';
    if (!t || typeof t !== 'object'){ errors.push(p + ' 必须是对象'); return; }
    if (!t.id || typeof t.id !== 'string') errors.push(p + '.id 必须是非空字符串');
    else if (ids.has(t.id)) errors.push(p + '.id 重复：' + t.id);
    else ids.add(t.id);
    if (typeof t.name !== 'string') errors.push(p + '.name 必须是字符串');
    if (typeof t.instrument !== 'string' || !t.instrument) errors.push(p + '.instrument 必须是非空字符串');
    if (t.kind != null && t.kind !== 'mel' && t.kind !== 'drum') errors.push(p + '.kind 只能是 mel/drum');
    if (t.channel != null && (!isFinite(t.channel) || t.channel % 1 !== 0 || t.channel < 0 || t.channel > 15)) errors.push(p + '.channel 必须是 0..15 整数');
    if (!Array.isArray(t.events)){ errors.push(p + '.events 必须是数组'); return; }
    let prev = -Infinity;
    t.events.forEach((e, ei) => {
      const q = p + '.events[' + ei + ']';
      if (!e || typeof e !== 'object'){ errors.push(q + ' 必须是对象'); return; }
      if (e.type !== 'note'){ errors.push(q + '.type 必须是 note'); return; }
      if (!isFinite(e.onset) || e.onset < 0) errors.push(q + '.onset 必须是非负有限数');
      else if (e.onset < prev) warnings.push(q + ' 未按 onset 排序');
      if (!isFinite(e.offset) || e.offset <= e.onset) errors.push(q + '.offset 必须大于 onset');
      if (!isFinite(e.pitch) || e.pitch % 1 !== 0 || e.pitch < 0 || e.pitch > 127) errors.push(q + '.pitch 必须是 0..127 整数');
      if (!isFinite(e.velocity) || e.velocity % 1 !== 0 || e.velocity < 1 || e.velocity > 127) errors.push(q + '.velocity 必须是 1..127 整数');
      if (!isFinite(e.confidence) || e.confidence < 0 || e.confidence > 1) errors.push(q + '.confidence 必须是 0..1');
      if (e.channel != null && (!isFinite(e.channel) || e.channel % 1 !== 0 || e.channel < 0 || e.channel > 15)) errors.push(q + '.channel 必须是 0..15 整数');
      if (e.pitchBends != null && !(Array.isArray(e.pitchBends) && e.pitchBends.every(isFinite))) errors.push(q + '.pitchBends 必须是数字数组');
      if (e.extra != null && typeof e.extra !== 'object') errors.push(q + '.extra 必须是对象');
      if (isFinite(e.onset)) prev = e.onset;
    });
  });
  if (ir.timeMap != null){
    if (typeof ir.timeMap !== 'object') errors.push('timeMap 必须是对象');
    else {
      if (!(ir.timeMap.bpm > 0)) errors.push('timeMap.bpm 必须大于 0');
      if (!(ir.timeMap.meterN >= 1)) errors.push('timeMap.meterN 必须 >= 1');
      if (!(ir.timeMap.meterD >= 1)) errors.push('timeMap.meterD 必须 >= 1');
      if (ir.timeMap.beats != null && !Array.isArray(ir.timeMap.beats)) errors.push('timeMap.beats 必须是数组');
      if (ir.timeMap.tempoMap != null && !Array.isArray(ir.timeMap.tempoMap)) errors.push('timeMap.tempoMap 必须是数组');
    }
  }
  if (ir.key != null && (typeof ir.key !== 'object' || (!ir.key.tonic && !ir.key.root))) errors.push('key 必须包含 tonic（或 root）');
  for (const k of ['sections', 'chords']) if (ir[k] != null && !Array.isArray(ir[k])) errors.push(k + ' 必须是数组');
  (ir.sections || []).forEach((s, i) => {
    if (!s || !isFinite(s.start) || !isFinite(s.end) || s.end <= s.start || s.start < 0) errors.push('sections[' + i + '] 需要 0 <= start < end');
  });
  (ir.chords || []).forEach((c, i) => {
    if (!c || !isFinite(c.start) || !isFinite(c.end) || c.end <= c.start || c.start < 0) errors.push('chords[' + i + '] 需要 0 <= start < end');
  });
  return { ok: errors.length === 0, errors, warnings };
}
/* 可逆过滤：返回**新** IR，原始 IR 不受影响 */
export function filterIR(ir, f){
  const opt = f || {};
  const minConf = opt.minConfidence != null ? +opt.minConfidence : 0;
  const minDur = opt.minDuration != null ? +opt.minDuration : 0;
  const lo = opt.minPitch != null ? +opt.minPitch : 0;
  const hi = opt.maxPitch != null ? +opt.maxPitch : 127;
  const tracks = ir.tracks.map(t => {
    const isDrumTrack = t.kind === 'drum' || t.instrument === 'drums' || t.role === 'drum' || t.sourceRole === 'drums';
    const minDurTrack = isDrumTrack ? 0 : minDur;
    return Object.assign({}, t, {
      events: t.events.filter(e =>
        e.confidence >= minConf && (e.offset - e.onset) >= minDurTrack && e.pitch >= lo && e.pitch <= hi)
    });
  });
  return Object.assign({}, ir, { tracks });
}
/* 保守去杂音（用户点「去杂音」才执行，可 Ctrl+Z 撤销）：
   1) 同音重复：同音高、起点相差 <90ms、重叠 >55% → 只留更长/更响的（去双击/重触发）；
   2) 明显泛音：比低音高 12/19/24 个半音、几乎同时起音、重叠 >65%，且置信度不到低音的 55%
      → 判为八度/五度泛音误检。
   只处理"几乎同时起音"的音，正常和弦（三度/五度音同时起音）不会被误删；
   返回 {ir, dropped}，dropped 供 UI 提示。 */
export function cleanupIR(ir, opts){
  const o = opts || {};
  const harmRatio = o.harmonicRatio != null ? +o.harmonicRatio : 0.55;
  let dropped = 0;
  const tracks = ir.tracks.map(t => {
    const src = t.events.slice().sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
    const kept = [];
    for (const e of src){
      let drop = false;
      for (let i = kept.length - 1; i >= 0 && i >= kept.length - 96; i--){
        const p = kept[i];
        if (p.onset > e.onset + 0.3) continue;
        if (p.onset < e.onset - 2) break;
        const ov = Math.min(p.offset, e.offset) - Math.max(p.onset, e.onset);
        if (ov <= 0) continue;
        const base = Math.min(p.offset - p.onset, e.offset - e.onset);
        const ratio = ov / Math.max(0.01, base);
        if (p.pitch === e.pitch && e.onset - p.onset < 0.09 && ratio > 0.55){
          if ((e.offset - e.onset) > (p.offset - p.onset) + 0.02 || e.confidence > p.confidence + 0.08) kept[i] = e;
          drop = true; break;
        }
        const d = e.pitch - p.pitch;
        if ((d === 12 || d === 19 || d === 24) && e.onset - p.onset < 0.15 && ratio > 0.65 &&
            e.confidence < p.confidence * harmRatio){
          drop = true; break;
        }
      }
      if (drop) dropped++; else kept.push(e);
    }
    return Object.assign({}, t, { events: kept.sort((a, b) => a.onset - b.onset || a.pitch - b.pitch) });
  });
  return { ir: Object.assign({}, ir, { tracks }), dropped };
}
/* 量化：只在导入前作为可选项使用；返回新 IR。
   grid 见 rhythm.js 的 GRIDS（1/4 … 1/32 / 三连 / 附点 / auto / off）；
   strength 0..1；phase 为第一个网格点的秒偏移。
   兼容旧参数 gridSteps（1=1/16、2=1/8、4=1/4）。 */
export function quantizeIR(ir, o){
  const opt = o || {};
  const bpm = opt.bpm > 0 ? +opt.bpm : 120;
  let grid = opt.grid;
  if (!grid) {
    grid = ({ 1: '1/16', 2: '1/8', 4: '1/4', 8: '1/2' })[Math.max(1, Math.round(opt.gridSteps || 1))] || '1/16';
    if (grid === '1/2') grid = '1/4';
  }
  const strength = Math.max(0, Math.min(1, opt.strength != null ? +opt.strength : 1));
  const phase = opt.phase || 0;
  const tracks = ir.tracks.map(t => Object.assign({}, t, {
    events: quantizeEvents(t.events, { bpm, grid, strength, phase })
  }));
  return Object.assign({}, ir, {
    tracks,
    timeMap: Object.assign({ bpm, meterN: 4, meterD: 4, beats: [], source: 'manual' }, ir.timeMap || {}, { bpm, grid, quantized: grid !== 'off', strength })
  });
}
export function irStats(ir){
  let count = 0, lo = 128, hi = -1, end = 0, conf = 0;
  const histogram = new Array(128).fill(0);
  ir.tracks.forEach(t => t.events.forEach(e => {
    count++; conf += e.confidence;
    if (e.pitch < lo) lo = e.pitch;
    if (e.pitch > hi) hi = e.pitch;
    if (e.offset > end) end = e.offset;
    histogram[e.pitch]++;
  }));
  return {
    notes: count, tracks: ir.tracks.length,
    minPitch: hi >= 0 ? lo : 0, maxPitch: hi >= 0 ? hi : 0,
    avgConfidence: count ? conf / count : 0,
    end, duration: ir.duration, histogram
  };
}
/* 序列化 / 反序列化（工程外保存、日志、回归对比都用它） */
export function serializeIR(ir){ return JSON.stringify(ir); }
export function parseIR(json){
  const ir = typeof json === 'string' ? JSON.parse(json) : json;
  return normalizeIR(ir);
}
/* 合并多个 IR（例如将来分 stem 识别后合并），时间不变 */
export function mergeIR(list){
  const tracks = [];
  let duration = 0;
  list.forEach((ir, i) => {
    if (ir.duration > duration) duration = ir.duration;
    ir.tracks.forEach((t, j) => tracks.push(Object.assign({}, t, { id: 'm' + i + '-' + j })));
  });
  return createEventIR({
    duration,
    source: list[0] ? list[0].source : {},
    tracks,
    warnings: list.flatMap(x => x.warnings || [])
  });
}
