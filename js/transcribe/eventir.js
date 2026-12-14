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

export const EVENT_IR_VERSION = 1;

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
    tracks: (o.tracks || []).map(t => ({
      id: t.id || ('track-' + Math.random().toString(36).slice(2, 8)),
      name: t.name || 'Track',
      instrument: t.instrument || 'unknown',
      events: (t.events || []).map(e => e.type === 'note' ? noteEvent(e) : Object.assign({ type: e.type || 'note' }, e))
    })),
    warnings: (o.warnings || []).slice()
  };
  return normalizeIR(ir);
}
/* 校验/清洗：丢弃非法音符、按时间排序、裁剪到 [0,duration] */
export function normalizeIR(ir){
  if (!ir || typeof ir !== 'object') throw new Error('Event IR 为空或格式不对');
  if (ir.version !== EVENT_IR_VERSION) throw new Error('不支持的 Event IR 版本：' + ir.version);
  if (!Array.isArray(ir.tracks)) ir.tracks = [];
  ir.duration = Math.max(0, +ir.duration || 0);
  ir.timeUnit = 'seconds';
  ir.warnings = Array.isArray(ir.warnings) ? ir.warnings : [];
  if (ir.timeMap && typeof ir.timeMap === 'object') {
    ir.timeMap.bpm = ir.timeMap.bpm > 0 ? ir.timeMap.bpm : 120;
    ir.timeMap.meterN = ir.timeMap.meterN >= 1 ? ir.timeMap.meterN : 4;
    ir.timeMap.meterD = ir.timeMap.meterD >= 1 ? ir.timeMap.meterD : 4;
    ir.timeMap.beats = Array.isArray(ir.timeMap.beats) ? ir.timeMap.beats : [];
    ir.timeMap.bpm = Math.round(ir.timeMap.bpm * 10) / 10;
  } else ir.timeMap = undefined;
  ir.tracks.forEach(t => {
    if (!Array.isArray(t.events)) t.events = [];
    t.events = t.events
      .filter(e => e && e.type === 'note' && isFinite(e.pitch) && isFinite(e.onset) && isFinite(e.offset) && e.offset > e.onset)
      .map(e => noteEvent(e))
      .sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
  });
  if (!ir.duration) {
    let end = 0;
    ir.tracks.forEach(t => t.events.forEach(e => { if (e.offset > end) end = e.offset; }));
    ir.duration = end;
  }
  return ir;
}
/* 可逆过滤：返回**新** IR，原始 IR 不受影响 */
export function filterIR(ir, f){
  const opt = f || {};
  const minConf = opt.minConfidence != null ? +opt.minConfidence : 0;
  const minDur = opt.minDuration != null ? +opt.minDuration : 0;
  const lo = opt.minPitch != null ? +opt.minPitch : 0;
  const hi = opt.maxPitch != null ? +opt.maxPitch : 127;
  const tracks = ir.tracks.map(t => Object.assign({}, t, {
    events: t.events.filter(e =>
      e.confidence >= minConf && (e.offset - e.onset) >= minDur && e.pitch >= lo && e.pitch <= hi)
  }));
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
