/* [daw-state.js] 真正的时间 DAW 数据模型（schema v2）。
   唯一真源：track.notes = [{ id, start(秒), dur(秒), pitch(MIDI), vel(0..1) }]。
   不再有 pat/prec/rows/acc 依赖；旧 schema 只在这里一次性迁移成 notes。 */
import { ROLES, ENGINE_DEF, KIT, degSemi, keyBaseMidi, PREC_U_PER_STEP, accOf, NOTE_SEMI } from './theory.js';

export const DAW_SCHEMA = 2;
export const MAX_DURATION = 7200; // 秒（2 小时），防异常数据
export const MIN_NOTE_DUR = 0.02;
export const MAX_NOTES_PER_TRACK = 50000;
/* 现有合成鼓 KIT 顺序 → 标准鼓 MIDI（导出/显示用）。引擎再反向映射回 KIT id。 */
export const DRUM_KIT_MIDI = [36, 38, 39, 42, 46, 45, 37, 49];
export const DRUM_MIDI_NAMES = {36:'底鼓',38:'军鼓',39:'拍手',42:'闭镲',46:'开镲',45:'通鼓',37:'边击',49:'吊镲'};
const cnum = (v, f, lo, hi) => { const n = Number(v); return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : f; };
const nid = () => 'n' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

export function drumKitIndexForMidi(midi){
  const m = Math.round(+midi);
  const i = DRUM_KIT_MIDI.indexOf(m);
  if (i >= 0) return i;
  /* 容错：相近鼓音归到最近的标准鼓 */
  let best = 0, bd = Infinity;
  for (let k = 0; k < DRUM_KIT_MIDI.length; k++){ const d = Math.abs(DRUM_KIT_MIDI[k] - m); if (d < bd){ bd = d; best = k; } }
  return best;
}
export function drumKitForMidi(midi){
  return KIT[drumKitIndexForMidi(midi)].id;
}
export function drumLabelForMidi(midi){ return DRUM_MIDI_NAMES[Math.round(+midi)] || null; }

export function newNote(o){
  o = o || {};
  return {
    id: o.id || nid(),
    start: cnum(o.start, 0, 0, MAX_DURATION),
    dur: cnum(o.dur, 0.25, MIN_NOTE_DUR, MAX_DURATION),
    pitch: Math.round(cnum(o.pitch, 60, 0, 127)),
    vel: cnum(o.vel, 0.8, 0.02, 1),
  };
}
export function newDawTrack(kind, role, opts){
  opts = opts || {};
  kind = kind === 'drum' ? 'drum' : 'mel';
  const r = ROLES[role] || ROLES.custom;
  const eng = kind === 'mel' ? (opts.engine || r.defEngine || 'pluck') : null;
  const def = kind === 'mel' ? (ENGINE_DEF[eng] || ENGINE_DEF.pluck || {}) : {};
  return {
    id: opts.id || ('t' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3)),
    kind, role: ROLES[role] ? role : (kind === 'drum' ? 'drum' : 'custom'),
    name: opts.name || (kind === 'drum' ? '鼓组' : '音轨'),
    color: opts.color || r.color || '#7c6cff',
    engine: eng,
    osc: opts.osc != null ? opts.osc : def.osc,
    cut: opts.cut != null ? opts.cut : def.cut,
    res: opts.res != null ? opts.res : def.res,
    env: opts.env && typeof opts.env === 'object' ? Object.assign({}, def.env || {}, opts.env) : Object.assign({}, def.env || {}),
    detune: opts.detune != null ? opts.detune : def.detune,
    nOsc: opts.nOsc != null ? opts.nOsc : def.nOsc,
    vol: cnum(opts.vol, 0.85, 0, 1.4), pan: cnum(opts.pan, 0, -1, 1),
    reverb: cnum(opts.reverb, 0, 0, 1), delay: cnum(opts.delay, 0, 0, 1),
    mute: !!opts.mute, solo: !!opts.solo,
    notes: [],
  };
}

export function blankDawProject(){
  return {
    schema: DAW_SCHEMA, name: '未命名工程', bpm: 100, swing: 0, meterN: 4, meterD: 4,
    masterVol: 1, key: 'C', mode: 'major', keyOct: 4, duration: 24,
    tracks: [], sel: -1,
  };
}

export function demoDawProject(){
  const p = blankDawProject();
  p.name = '示例工程'; p.bpm = 100; p.key = 'C'; p.mode = 'major'; p.duration = 19.2;
  const beat = 60 / p.bpm, bar = beat * 4;
  const add = (t, notes) => { (notes || []).forEach(n => t.notes.push(newNote(n))); return t; };
  const drums = newDawTrack('drum', 'drum', {name: '鼓组'});
  for (let b = 0; b < 8; b++){
    const t0 = b * bar;
    add(drums, [{start: t0, dur: .2, pitch: 36, vel: .95}, {start: t0 + beat * 2, dur: .2, pitch: 38, vel: .9},
      {start: t0 + beat, dur: .12, pitch: 42, vel: .55}, {start: t0 + beat * 3, dur: .12, pitch: 42, vel: .55},
      {start: t0 + beat * 2, dur: .12, pitch: 42, vel: .45}]);
  }
  p.tracks.push(drums);
  const bass = newDawTrack('mel', 'bass', {name: '贝斯'});
  const roots = [36, 36, 41, 41, 43, 43, 36, 36];
  for (let b = 0; b < 8; b++) add(bass, [{start: b * bar, dur: bar * .48, pitch: roots[b], vel: .85}, {start: b * bar + bar * .5, dur: bar * .48, pitch: roots[b], vel: .8}]);
  p.tracks.push(bass);
  const pad = newDawTrack('mel', 'pad', {name: '和声垫'});
  for (let b = 0; b < 8; b++){ const root = [48, 48, 53, 53, 55, 55, 48, 48][b]; add(pad, [{start: b * bar, dur: bar * .95, pitch: root, vel: .55}, {start: b * bar, dur: bar * .95, pitch: root + 4, vel: .45}, {start: b * bar, dur: bar * .95, pitch: root + 7, vel: .42}]); }
  p.tracks.push(pad);
  const lead = newDawTrack('mel', 'lead', {name: '主旋律'});
  const mel = [72, 74, 76, 79, 76, 74, 72, 74, 76, 79, 81, 79, 76, 74, 72, 72];
  for (let i = 0; i < 16; i++) add(lead, [{start: i * beat, dur: beat * .85, pitch: mel[i], vel: .8}]);
  p.tracks.push(lead);
  p.sel = 0;
  return p;
}

/* 旧网格工程 → notes（pat + prec + acc + 鼓行 → MIDI/秒） */
function migrateLegacy(data){
  const p = blankDawProject();
  p.name = data.name || p.name;
  p.bpm = cnum(data.bpm, 100, 20, 400);
  p.swing = cnum(data.swing, 0, 0, 100);
  p.meterN = Math.round(cnum(data.meterN, 4, 1, 16));
  p.meterD = [1,2,4,8,16].indexOf(+data.meterD) >= 0 ? +data.meterD : 4;
  p.masterVol = cnum(data.masterVol, 1, 0, 1.4);
  p.key = NOTE_SEMI[data.key] != null ? data.key : 'C';
  p.mode = data.mode || 'major';
  p.keyOct = Math.round(cnum(data.keyOct, 4, 1, 8));
  const stepDur = 60 * p.meterD / (p.bpm * 16);
  const stepsPerBeat = 4 * 4 / p.meterD;
  const spb = Math.max(1, Math.round(p.meterN * stepsPerBeat));
  const oldSteps = Math.max(1, Math.round(cnum(data.steps, spb * 2, 1, 100000)));
  let maxEnd = 0;
  const keyBase = keyBaseMidi(p.key, p.keyOct);
  for (const d of (Array.isArray(data.tracks) ? data.tracks : []).slice(0, 64)){
    if (!d || typeof d !== 'object') continue;
    const kind = d.kind === 'drum' ? 'drum' : 'mel';
    const t = newDawTrack(kind, ROLES[d.role] ? d.role : (kind === 'drum' ? 'drum' : 'custom'), {
      id: d.id, name: d.name, color: d.color, engine: d.engine, osc: d.osc, cut: d.cut, res: d.res,
      env: d.env, detune: d.detune, nOsc: d.nOsc, vol: d.vol, pan: d.pan, reverb: d.reverb, delay: d.delay,
      mute: d.mute, solo: d.solo,
    });
    const shift = +d.shift || 0;
    const oct = (d.keyOct && d.keyOct >= 1) ? d.keyOct : p.keyOct;
    const rowPitch = (row, step) => {
      if (kind === 'drum') return DRUM_KIT_MIDI[row] != null ? DRUM_KIT_MIDI[row] : 36;
      const base = keyBaseMidi(p.key, oct) + shift + degSemi(p.mode, row);
      let acc = 0; try{ acc = accOf(d, step, row) || 0 }catch(e){}
      return Math.max(0, Math.min(127, base + acc));
    };
    /* pat：与旧引擎同样的“连续同格、不跨小节”长音 */
    const pat = Array.isArray(d.pat) ? d.pat : [];
    const rows = kind === 'drum' ? KIT.length : (d.rows >= 7 ? d.rows : 15);
    for (let row = 0; row < rows; row++){
      let s = 0;
      while (s < oldSteps){
        const v = pat[s] && pat[s][row];
        if (!(v > 0)){ s++; continue; }
        let len = 1;
        while (s + len < oldSteps && (s + len) % spb !== 0 && pat[s + len] && pat[s + len][row] > 0) len++;
        const start = s * stepDur, dur = len * stepDur;
        t.notes.push(newNote({ start, dur, pitch: rowPitch(row, s), vel: v }));
        maxEnd = Math.max(maxEnd, start + dur);
        s += len;
      }
    }
    /* prec：任意时值 */
    if (Array.isArray(d.prec)){
      for (const q of d.prec.slice(0, MAX_NOTES_PER_TRACK)){
        if (!q || q.row == null) continue;
        const u = Math.max(0, +q.u || 0);
        const durU = Math.max(1, +q.durU || PREC_U_PER_STEP);
        const step = Math.floor(u / PREC_U_PER_STEP);
        const start = (u / PREC_U_PER_STEP) * stepDur;
        const dur = (durU / PREC_U_PER_STEP) * stepDur;
        if (start > MAX_DURATION) continue;
        t.notes.push(newNote({ start, dur, pitch: rowPitch(q.row, step), vel: q.vel == null ? .8 : q.vel }));
        maxEnd = Math.max(maxEnd, start + dur);
      }
    }
    if (t.notes.length) p.tracks.push(t);
  }
  p.duration = Math.max(4, oldSteps * stepDur, maxEnd);
  p.sel = p.tracks.length ? 0 : -1;
  return p;
}

/* 统一入口：任意（可信/不可信）工程对象 → 干净的 schema v2 工程 */
export function normalizeDawProject(data){
  if (!data || typeof data !== 'object') throw new Error('工程数据为空或格式不对');
  const hasNotes = Array.isArray(data.tracks) && data.tracks.some(t => t && Array.isArray(t.notes));
  if (!(data.schema >= DAW_SCHEMA) && !hasNotes) return migrateLegacy(data);
  const p = blankDawProject();
  p.name = typeof data.name === 'string' && data.name ? data.name.slice(0, 120) : p.name;
  p.bpm = cnum(data.bpm, 100, 20, 400);
  p.swing = cnum(data.swing, 0, 0, 100);
  p.meterN = Math.round(cnum(data.meterN, 4, 1, 16));
  p.meterD = [1,2,4,8,16].indexOf(+data.meterD) >= 0 ? +data.meterD : 4;
  p.masterVol = cnum(data.masterVol, 1, 0, 1.4);
  p.key = NOTE_SEMI[data.key] != null ? data.key : 'C';
  p.mode = data.mode || 'major';
  p.keyOct = Math.round(cnum(data.keyOct, 4, 1, 8));
  p.duration = cnum(data.duration, 24, 1, MAX_DURATION);
  let maxEnd = 0;
  const rawTracks = Array.isArray(data.tracks) ? data.tracks.slice(0, 64) : [];
  for (const d of rawTracks){
    if (!d || typeof d !== 'object') continue;
    const kind = d.kind === 'drum' ? 'drum' : 'mel';
    const t = newDawTrack(kind, ROLES[d.role] ? d.role : (kind === 'drum' ? 'drum' : 'custom'), {
      id: typeof d.id === 'string' ? d.id : undefined, name: d.name, color: d.color, engine: d.engine,
      osc: d.osc, cut: d.cut, res: d.res, env: d.env, detune: d.detune, nOsc: d.nOsc,
      vol: d.vol, pan: d.pan, reverb: d.reverb, delay: d.delay, mute: d.mute, solo: d.solo,
    });
    const src = Array.isArray(d.notes) ? d.notes.slice(0, MAX_NOTES_PER_TRACK) : [];
    for (const n of src){
      if (!n) continue;
      const nn = newNote({ id: typeof n.id === 'string' ? n.id : undefined, start: n.start, dur: n.dur, pitch: n.pitch, vel: n.vel });
      t.notes.push(nn);
      maxEnd = Math.max(maxEnd, nn.start + nn.dur);
    }
    t.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    p.tracks.push(t);
  }
  p.duration = Math.max(p.duration, maxEnd);
  p.sel = (data.sel != null && data.sel >= 0 && data.sel < p.tracks.length) ? data.sel : (p.tracks.length ? 0 : -1);
  return p;
}

/* 生成/导入后自动延长工程长度 */
export function projectExtent(proj){
  let end = 0;
  for (const t of proj.tracks || []) for (const n of t.notes || []) end = Math.max(end, (+n.start || 0) + (+n.dur || 0));
  return end;
}
export function ensureProjectDuration(proj, minDur){
  const end = projectExtent(proj);
  proj.duration = Math.max(1, Math.min(MAX_DURATION, Math.max(+proj.duration || 0, end, +minDur || 0)));
  return proj.duration;
}
