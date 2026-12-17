/* [ai/evaluate.js] 可复现的音乐 AI 评测（纯函数，无 DOM/全局状态）
   =========================================================================
   区分评估对象：
   · evaluateTranscription(ref, est)：音符级 + 乐器/轨道混淆，适合 MT3 / Basic Pitch 真实音频评测；
   · evaluateGeneration(ir, controls)：仅做可计算的 MIDI/IR 结构、控制匹配、多轨/密度等客观检查，
     不能替代人工试听/指令遵循主观评测（style/mood 等字段返回 null，不伪装成“已评估”）。
   参考/识别输入可以是 Event IR，也可以是 {onset,offset,pitch,instrument?} 数组；时间单位秒，pitch MIDI。
   ========================================================================= */
import { normalizeInstrument } from '../transcribe/musicir.js';
import { normalizeIR, validateIR } from '../transcribe/eventir.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const round = (x, n) => { const p = Math.pow(10, n == null ? 3 : n); return Math.round(x * p) / p; };
const nz = (v) => { const n = +v; return isFinite(n) ? n : 0; };

function noteOf(e, tr){
  return {
    onset: Math.max(0, nz(e.onset)),
    offset: Math.max(0, nz(e.offset)),
    pitch: Math.round(clamp(nz(e.pitch), 0, 127)),
    velocity: e.velocity != null ? +e.velocity : null,
    confidence: e.confidence != null ? +e.confidence : null,
    instrument: normalizeInstrument(e.instrument || (tr && tr.instrument) || (tr && tr.kind === 'drum' ? 'drums' : 'unknown')),
    trackId: tr && tr.id != null ? String(tr.id) : '',
    trackName: tr && tr.name != null ? String(tr.name) : '',
    role: tr && tr.role != null ? String(tr.role) : '',
    sourceRole: tr && tr.sourceRole != null ? String(tr.sourceRole) : ''
  };
}

/* Event IR（v1/v2）或音符数组 → 带 instrument/track 信息的扁平音符列表。不修改输入。 */
export function flattenIRNotes(input){
  if (!input) return [];
  if (Array.isArray(input)) return input.filter(e => e && isFinite(e.onset) && isFinite(e.offset) && isFinite(e.pitch)).map(e => noteOf(e, null));
  if (!input.tracks) return [];
  const out = [];
  for (const tr of input.tracks) for (const e of (Array.isArray(tr.events) ? tr.events : [])) {
    if (!e || e.type !== 'note' || !isFinite(e.onset) || !isFinite(e.offset) || !isFinite(e.pitch)) continue;
    out.push(noteOf(e, tr));
  }
  return out;
}

function lowerBound(arr, x){
  let lo = 0, hi = arr.length;
  while (lo < hi){ const m = (lo + hi) >> 1; if (arr[m].onset < x) lo = m + 1; else hi = m; }
  return lo;
}
function matchGreedy(ref, est, opts, requireSamePitch){
  const tol = opts.onsetTol != null ? +opts.onsetTol : 0.05;
  const candidates = [];
  if (requireSamePitch){
    const byPitch = new Map();
    for (let j = 0; j < est.length; j++){
      const p = est[j].pitch;
      if (!byPitch.has(p)) byPitch.set(p, []);
      byPitch.get(p).push({ j, onset: est[j].onset });
    }
    for (const arr of byPitch.values()) arr.sort((a, b) => a.onset - b.onset);
    for (let i = 0; i < ref.length; i++){
      const arr = byPitch.get(ref[i].pitch); if (!arr) continue;
      let k = lowerBound(arr, ref[i].onset - tol);
      for (; k < arr.length && arr[k].onset <= ref[i].onset + tol; k++) candidates.push({ i, j: arr[k].j, d: Math.abs(arr[k].onset - ref[i].onset), pd: 0 });
    }
  } else {
    for (let i = 0; i < ref.length; i++) for (let j = 0; j < est.length; j++){
      const d = Math.abs(ref[i].onset - est[j].onset);
      if (d <= tol) candidates.push({ i, j, d, pd: Math.abs(ref[i].pitch - est[j].pitch) });
    }
  }
  /* 同一 onset 多个复音时优先同音高配对，再按 onset 距离；避免把低音和旋律错配后得出错误 Pitch Accuracy */
  candidates.sort((a, b) => a.d - b.d || (a.pd || 0) - (b.pd || 0) || a.i - b.i || a.j - b.j);
  const usedR = new Set(), usedE = new Set(), pairs = [];
  for (const c of candidates){
    if (usedR.has(c.i) || usedE.has(c.j)) continue;
    usedR.add(c.i); usedE.add(c.j); pairs.push(c);
  }
  pairs.sort((a, b) => a.i - b.i);
  return pairs;
}

/* 音符匹配：onset-only 用于 Pitch Accuracy，onset+pitch 用于 P/R/F1（与已有 metrics.mjs 口径兼容）。
   导出该函数便于其他评测/回归直接复用匹配结果。 */
export function matchTranscriptionNotes(refNotes, estNotes, opts){
  const o = opts || {};
  const ref = (Array.isArray(refNotes) ? refNotes : []).slice().sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
  const est = (Array.isArray(estNotes) ? estNotes : []).slice().sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
  const onsetPairs = matchGreedy(ref, est, o, false);
  const notePairs = matchGreedy(ref, est, o, true);
  return { ref, est, onsetPairs, notePairs };
}

function countBy(list, keyFn){ const m = {}; for (const x of list){ const k = keyFn(x); m[k] = (m[k] || 0) + 1; } return m; }
function metricBlock(ref, est, pairs, onsetPairs, opts){
  const o = opts || {};
  const onsetTol = o.onsetTol != null ? +o.onsetTol : 0.05;
  const tp = pairs.length;
  let pitchOK = 0;
  for (const p of onsetPairs) if (Math.round(ref[p.i].pitch) === Math.round(est[p.j].pitch)) pitchOK++;
  const precision = est.length ? tp / est.length : 0;
  const recall = ref.length ? tp / ref.length : 0;
  const f1 = (precision + recall) ? 2 * precision * recall / (precision + recall) : 0;
  let onsetErr = 0, offsetErr = 0, offsetOK = 0;
  for (const p of pairs) {
    const r = ref[p.i], e = est[p.j];
    onsetErr += Math.abs(r.onset - e.onset);
    const dOff = Math.abs(r.offset - e.offset);
    offsetErr += dOff;
    if (dOff <= Math.max(onsetTol, 0.2 * (r.offset - r.onset))) offsetOK++;
  }
  return {
    refCount: ref.length, estCount: est.length, matched: tp,
    precision: round(precision), recall: round(recall), f1: round(f1),
    pitchAccuracy: round(onsetPairs.length ? pitchOK / onsetPairs.length : 0, 4),
    onsetErrorMs: pairs.length ? Math.round(onsetErr / pairs.length * 1000) : null,
    offsetErrorMs: pairs.length ? Math.round(offsetErr / pairs.length * 1000) : null,
    offsetAccuracy: round(pairs.length ? offsetOK / pairs.length : 0, 4)
  };
}

export function evaluateTranscription(refInput, estInput, opts){
  const o = opts || {};
  const ref = flattenIRNotes(refInput), est = flattenIRNotes(estInput);
  const m = matchTranscriptionNotes(ref, est, { onsetTol: o.onsetTol != null ? o.onsetTol : 0.05 });
  const base = metricBlock(m.ref, m.est, m.notePairs, m.onsetPairs, o);
  const knownInstr = (x) => x && x.instrument && x.instrument !== 'unknown';
  let sameInstr = 0, pairWithInstr = 0;
  const confusion = {};
  for (const p of m.notePairs){
    const ri = m.ref[p.i].instrument, ei = m.est[p.j].instrument;
    if (knownInstr(m.ref[p.i]) || knownInstr(m.est[p.j])){
      pairWithInstr++;
      if (ri === ei) sameInstr++;
      if (!confusion[ri]) confusion[ri] = {};
      confusion[ri][ei] = (confusion[ri][ei] || 0) + 1;
    }
  }
  const instrumentAccuracy = pairWithInstr ? round(sameInstr / pairWithInstr, 4) : null;
  /* 按 ref 乐器统计召回、按 est 乐器统计精确率（用于观察串轨/漏检） */
  /* 按乐器分别匹配（同一 instrument 内 onset+pitch），衡量各乐器声部的 P/R/F1 与串轨情况 */
  const perInstrument = {};
  const keys = new Set([...ref.map(x => x.instrument), ...est.map(x => x.instrument)]);
  for (const k of keys){
    const rr = ref.filter(x => x.instrument === k), ee = est.filter(x => x.instrument === k);
    const pp = matchGreedy(rr, ee, { onsetTol: o.onsetTol != null ? +o.onsetTol : 0.05 }, true);
    const pr = ee.length ? pp.length / ee.length : 0, rc = rr.length ? pp.length / rr.length : 0;
    perInstrument[k] = { refCount: rr.length, estCount: ee.length, matched: pp.length, precision: round(pr), recall: round(rc), f1: round(pr + rc ? 2 * pr * rc / (pr + rc) : 0) };
  }
  /* 粗粒度轨道串扰：同一匹配音符的 ref/est instrument 不同，按 notePairs 计 */
  const crossInstrument = pairWithInstr ? round((pairWithInstr - sameInstr) / pairWithInstr, 4) : null;
  return Object.assign({}, base, {
    noteCount: { ref: ref.length, est: est.length }, instrumentAccuracy, instrumentConfusion: confusion,
    perInstrument, crossInstrumentRate: crossInstrument,
    parameters: { onsetTol: o.onsetTol != null ? +o.onsetTol : 0.05, timeUnit: 'seconds', pitchUnit: 'midi' }
  });
}

/* 生成结构客观检查。返回 checks 中：
   true/false 为可判定项；null = 未请求该控制或无法客观判定（例如风格/情绪）；number = 可计算指标。
   不把结构检查当成听感或语义指令遵循的替代。 */
export function evaluateGeneration(ir, controls, opts){
  const o = opts || {};
  const c = controls || {};
  let chk;
  try { chk = validateIR(ir); } catch (e) { chk = { ok: false, errors: [String(e)], warnings: [] }; }
  let src = null;
  try { src = normalizeIR(ir); } catch (e) { src = null; }
  const notes = flattenIRNotes(ir);
  const tracks = src ? src.tracks : [];
  const duration = src ? Math.max(+src.duration || 0, ...notes.map(n => n.offset), 0) : 0;
  const bpm = src && src.timeMap && src.timeMap.bpm ? +src.timeMap.bpm : null;
  /* 起始时间聚集 → 和弦/同时发声音组 */
  const groups = new Map();
  for (const n of notes){ const key = Math.round(n.onset * 1000); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(n); }
  const onsetGroups = Array.from(groups.values());
  const chordGroups = onsetGroups.filter(g => g.length >= 3);
  const chordRatio = onsetGroups.length ? chordGroups.length / onsetGroups.length : 0;
  const maxPolyphony = onsetGroups.reduce((a, g) => Math.max(a, g.length), 0);
  const sorted = notes.slice().sort((a, b) => a.onset - b.onset);
  const iois = [];
  for (let i = 1; i < sorted.length; i++){ const d = sorted[i].onset - sorted[i - 1].onset; if (d > 0.001) iois.push(d); }
  const ioiMean = iois.length ? iois.reduce((a, b) => a + b, 0) / iois.length : 0;
  const ioiStd = iois.length ? Math.sqrt(iois.reduce((a, b) => a + (b - ioiMean) * (b - ioiMean), 0) / iois.length) : 0;
  const ioiCv = ioiMean > 0 ? ioiStd / ioiMean : null;
  const instrumentsPresent = Array.from(new Set(notes.map(n => n.instrument).filter(x => x && x !== 'unknown')));
  const requestedInstruments = Array.isArray(c.instruments) ? Array.from(new Set(c.instruments.map(normalizeInstrument).filter(x => x && x !== 'unknown'))) : [];
  const covered = requestedInstruments.filter(x => instrumentsPresent.includes(x));
  const instrumentCoverage = requestedInstruments.length ? round(covered.length / requestedInstruments.length, 4) : null;
  const expectedSec = (c.bars != null && bpm) ? (+c.bars * (c.meterN || 4) * 60 / bpm) : (c.durationSec != null ? +c.durationSec : null);
  const meter = src && src.timeMap ? { n: +src.timeMap.meterN, d: +src.timeMap.meterD } : null;
  const key = src && src.key ? { tonic: src.key.tonic || src.key.root || '', mode: src.key.mode || '' } : null;
  const checks = {
    irValid: !!chk.ok,
    nonEmpty: notes.length > 0,
    multiTrack: tracks.length >= 2,
    hasTempo: bpm != null,
    hasKey: !!key,
    hasSections: !!(src && Array.isArray(src.sections) && src.sections.length),
    notesPerSecond: duration > 0 ? round(notes.length / duration, 3) : 0,
    chordRatio: round(chordRatio, 4),
    maxPolyphony,
    ioiCv: ioiCv == null ? null : round(ioiCv, 4),
    instrumentCoverage,
    requestedInstruments,
    instrumentsPresent,
    tempoMatch: (c.bpm != null && bpm != null) ? Math.abs(bpm - +c.bpm) <= Math.max(2, +c.bpm * 0.03) : null,
    keyMatch: (c.key && key) ? (String(c.key).replace(/m$/, '') === String(key.tonic).replace(/m$/, '') && (!c.mode || !key.mode || c.mode === key.mode)) : null,
    meterMatch: (c.meterN != null && meter) ? (meter.n === +c.meterN && (c.meterD == null || meter.d === +c.meterD)) : null,
    durationMatch: (expectedSec != null && duration > 0) ? Math.abs(duration - expectedSec) <= Math.max(1.5, expectedSec * 0.15) : null,
    durationSec: round(duration, 3),
    expectedDurationSec: expectedSec == null ? null : round(expectedSec, 3),
    styleMatch: null,
    moodMatch: null,
    instructionFollowing: null,
    note: 'style/mood/instructionFollowing 需要人工试听或独立语义评测；本函数不做主观判断'
  };
  const objective = [checks.irValid, checks.nonEmpty, checks.multiTrack, checks.tempoMatch, checks.keyMatch, checks.meterMatch, checks.durationMatch, instrumentCoverage != null ? instrumentCoverage === 1 : null].filter(x => typeof x === 'boolean');
  const passed = objective.filter(Boolean).length;
  return {
    valid: !!chk.ok, validationErrors: chk.errors || [], validationWarnings: chk.warnings || [],
    summary: { tracks: tracks.length, notes: notes.length, durationSec: round(duration, 3), bpm, key, meter, sections: src && src.sections ? src.sections.length : 0, chords: src && src.chords ? src.chords.length : 0 },
    checks, objectiveChecks: { total: objective.length, passed, score: objective.length ? round(passed / objective.length, 4) : null },
    parameters: { pitfall: '结构/控制指标不能替代听感与语义指令遵循评测', controls: c }
  };
}

export { clamp as _clamp };
