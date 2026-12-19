/* [io/eventimport.js] Event IR → 时间音符（schema v2 notes），识别系统唯一写入口。
   `new / replace / merge` 三种方式；时间直接是秒，不再落 pat/prec。 */
import { proj } from '../core/state.js';
import { newDawTrack, newNote, ensureProjectDuration, MAX_DURATION, DRUM_KIT_MIDI, drumKitIndexForMidi } from '../core/daw-state.js';
import { hooks } from '../core/util.js';
import { beginEdit, commitEdit, markDirtyUI, setPendingPre } from './project.js';
import { rebuildEvents } from '../audio/engine.js';
import { GRIDS } from '../transcribe/rhythm.js';

export const STEPS_PER_BEAT = 4;
export function stepSeconds(bpm){ return 60 / Math.max(20, bpm || 120) / STEPS_PER_BEAT; }
export function gridFitsPat(grid){
  const g = GRIDS[grid] || GRIDS['1/16'];
  if (!(g.beats > 0)) return false;
  const steps = g.beats * 4;
  return Math.abs(steps - Math.round(steps)) < 1e-9 && Math.round(steps) >= 1;
}
export function planTrackRange(events, opts){
  let lo = Infinity, hi = -Infinity;
  for (const e of events || []){ const m = Math.round(e.pitch); if (m < lo) lo = m; if (m > hi) hi = m; }
  if (!isFinite(lo)){ lo = 60; hi = 72; }
  return { lo, hi, keyOct: 4, rows: 0, shift: 0, base: 60, octs: 2 };
}
export function findRowWithAcc(){ return { row: 0, acc: 0, dist: 0 }; }
export function countTrackNotes(t){ return t && Array.isArray(t.notes) ? t.notes.length : 0; }
/* 识别结果里的鼓组轨：分离 drums stem 的专用识别，或用户在角色里选了“鼓组” */
export function isDrumIRTrack(irTrack, opts){
  if (!irTrack) return false;
  if (irTrack.instrument === 'drums' || irTrack.kind === 'drum' || irTrack.role === 'drum' || irTrack.sourceRole === 'drums') return true;
  if (opts && opts.role === 'drum') return true;
  return false;
}
function eventNotes(events, opts){
  const out = [];
  const o = opts || {};
  const drum = !!o.drum;
  let skipped = 0, maxEnd = 0;
  for (const e of (events || [])){
    if (!e) { skipped++; continue; }
    const onset = +e.onset, offset = +e.offset;
    if (!isFinite(onset) || !isFinite(offset) || !(offset > onset)){ skipped++; continue; }
    const pitch = Math.round(+e.pitch);
    if (!isFinite(pitch) || pitch < 0 || pitch > 127){ skipped++; continue; }
    /* 鼓组：无论识别事件给的是标准鼓 MIDI 还是任意音高，都落到 KIT 的 8 种打击乐器之一 */
    const outPitch = drum ? DRUM_KIT_MIDI[drumKitIndexForMidi(pitch)] : pitch;
    let vel = e.velocity != null ? (+e.velocity > 1.5 ? +e.velocity / 127 : +e.velocity) : 0.8;
    if (!isFinite(vel)) vel = 0.8;
    const st = Math.max(0, onset), du = Math.max(0.02, offset - onset);
    out.push(newNote({ start: st, dur: du, pitch: outPitch, vel }));
    maxEnd = Math.max(maxEnd, st + du);
  }
  return { notes: out, placed: out.length, skipped, maxEnd };
}

/* 追加写入一条轨（保留新旧音符）；opts.clear 时先清空 */
export function writeEventsToTrack(track, events, opts){
  const o = opts || {};
  if (!track) return { placed: 0, gridNotes: 0, precNotes: 0, skipped: 0, outOfRange: 0, maxStep: 0 };
  if (!Array.isArray(track.notes)) track.notes = [];
  if (o.clear) track.notes.length = 0;
  const drum = o.drum != null ? !!o.drum : track.kind === 'drum';
  const r = eventNotes(events, Object.assign({}, o, { drum }));
  const bpm = Math.max(20, o.bpm || proj.bpm || 120);
  let placed = 0;
  const seen = new Set(o.dedupe ? track.notes.map(n => Math.round(n.start * 1000) + '|' + n.pitch) : []);
  for (const n of r.notes){
    const key = Math.round(n.start * 1000) + '|' + n.pitch;
    if (o.dedupe && seen.has(key)){ r.skipped++; continue; }
    if (n.start > MAX_DURATION) { r.skipped++; continue; }
    seen.add(key);
    track.notes.push(n); placed++;
  }
  track.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return { placed, gridNotes: 0, precNotes: placed, skipped: r.skipped, outOfRange: 0, maxStep: Math.round(r.maxEnd / stepSeconds(bpm)) };
}

export function buildTrackFromIR(irTrack, opts){
  const o = opts || {};
  const events = (irTrack.events || []).slice().sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
  const drum = o.drum === true || isDrumIRTrack(irTrack, o);
  const fallback = drum ? '鼓组' : (irTrack.name ? '识别 · ' + irTrack.name : '音频识别 · 旋律');
  let name = o.name || fallback;
  if (drum && !/鼓组|drum/i.test(name)) name += ' · 鼓组';
  const t = newDawTrack(drum ? 'drum' : 'mel', drum ? 'drum' : (o.role || irTrack.role || 'lead'), { name });
  const r = writeEventsToTrack(t, events, Object.assign({}, o, { drum }));
  return { track: t, range: planTrackRange(events, o), ...r };
}

export function previewImport(ir, opts){
  const o = opts || {};
  const bpm = Math.max(20, +o.bpm || +proj.bpm || 120);
  const stepSec = stepSeconds(bpm);
  const meterN = Math.max(1, proj.meterN || 4), meterD = proj.meterD || 4;
  const barSec = meterN * (4 / meterD) * (60 / bpm);
  let last = 0, incoming = 0;
  for (const t of (ir && ir.tracks ? ir.tracks : [])){
    for (const e of (t.events || [])){ incoming++; const v = +e.offset || 0; if (v > last) last = v; }
  }
  const bars = Math.max(1, Math.ceil((last + 0.01) / barSec));
  const steps = Math.max(16, Math.ceil((last + 0.01) / stepSec));
  return { needSteps: steps, steps, bars, truncated: last > MAX_DURATION, limitSteps: Math.ceil(MAX_DURATION / stepSec), bpm, incomingNotes: incoming, maxEnd: last };
}

export function previewImportIR(ir, opts){
  const o = opts || {};
  const targetMode = o.targetMode || 'new';
  const ti = o.targetIndex != null ? o.targetIndex : -1;
  const target = proj.tracks[ti] || null;
  const pv = previewImport(ir, o);
  return {
    targetMode, targetIndex: ti, targetName: target ? target.name : '',
    existingNotes: target ? countTrackNotes(target) : 0,
    willReplace: targetMode === 'replace' && target ? countTrackNotes(target) : 0,
    sourceDrum: !!(ir && ir.tracks && ir.tracks.length === 1 && isDrumIRTrack(ir.tracks[0], o)),
    multiTrack: ir.tracks.length > 1, ...pv,
  };
}

export function importEventIR(ir, opts){
  const o = opts || {};
  if (!ir || !ir.tracks || !ir.tracks.some(t => t.events && t.events.length)) throw new Error('没有可导入的音符');
  const targetMode = o.targetMode === 'replace' || o.targetMode === 'merge' ? o.targetMode : 'new';
  if (targetMode !== 'new' && ir.tracks.length > 1) throw new Error('多轨识别结果只能追加为新音轨；请先合并或分次导入');
  const applyBpm = o.applyBpm !== false;
  const bpm = Math.max(20, +o.bpm || +proj.bpm || 120);
  const pv = previewImport(ir, { bpm });
  let target = null, targetIdx = -1;
  if (targetMode !== 'new'){
    targetIdx = o.targetIndex != null ? Math.round(o.targetIndex) : -1;
    target = proj.tracks[targetIdx] || null;
    if (!target) throw new Error('目标音轨不存在（可能已被删除）');
    const sourceDrum = isDrumIRTrack(ir.tracks[0], o);
    if (target.kind === 'drum' && !sourceDrum) throw new Error('不能把旋律识别结果导入鼓组轨；请选择旋律轨或新建鼓组轨');
    if (target.kind !== 'drum' && sourceDrum) throw new Error('鼓组识别结果只能导入鼓组轨；请选择鼓组轨或追加新音轨');
  }
  const built = targetMode !== 'merge'
    ? ir.tracks.filter(t => t.events && t.events.length).map((t) => buildTrackFromIR(t, {
        bpm, role: (ir.tracks.length > 1 ? (t.role || 'lead') : (t.role || o.role || 'lead')), dedupe: true,
        name: (ir.tracks.length > 1 && t.name) ? (o.name ? o.name + ' · ' + t.name : t.name) : o.name,
      }))
    : null;
  if (built && !built.some(b => b.placed > 0)) throw new Error('没有可导入的有效音符');
  beginEdit();
  const prev = { sel: proj.sel, bpm: proj.bpm, duration: proj.duration };
  const snapshot = target ? { notes: target.notes.slice(), name: target.name } : null;
  const replacePrevTracks = targetMode === 'replace' ? proj.tracks.slice() : null;
  const added = [];
  try{
    if (applyBpm) proj.bpm = bpm;
    let result;
    if (targetMode === 'new'){
      for (const b of built){ proj.tracks.push(b.track); added.push(b.track); }
      proj.sel = proj.tracks.length - 1;
      result = {
        placed: built.reduce((a, b) => a + b.placed, 0), gridNotes: 0,
        precNotes: built.reduce((a, b) => a + b.placed, 0),
        skipped: built.reduce((a, b) => a + b.skipped, 0), outOfRange: 0,
      };
    } else if (targetMode === 'replace'){
      /* 替换 = 移除目标旧轨，插入新的识别音轨（不再把识别音符写进旧轨） */
      const newTracks = built.map(b => b.track);
      proj.tracks.splice(targetIdx, 1, ...newTracks);
      for (const t of newTracks) added.push(t);
      proj.sel = Math.min(targetIdx, proj.tracks.length - 1);
      result = {
        placed: built.reduce((a, b) => a + b.placed, 0), gridNotes: 0,
        precNotes: built.reduce((a, b) => a + b.placed, 0),
        skipped: built.reduce((a, b) => a + b.skipped, 0), outOfRange: 0,
      };
    } else {
      const events = ir.tracks[0].events;
      result = writeEventsToTrack(target, events, { bpm, clear: false, dedupe: targetMode === 'merge', drum: target.kind === 'drum' });
      proj.sel = targetIdx;
    }
    ensureProjectDuration(proj, pv.maxEnd + 0.25);
    rebuildEvents();
    hooks.ui?.structural?.(true);
    hooks.ui?.syncBpmUI?.();
    markDirtyUI();
    commitEdit();
    return Object.assign({ ok: true, targetMode, targetIndex: targetIdx, tracks: added, steps: pv.steps, bars: pv.bars, bpmApplied: applyBpm ? bpm : (proj.bpm || 120), truncated: pv.truncated, representation: 'exact', grid: o.grid || '1/16' }, result);
  }catch(e){
    proj.sel = prev.sel; proj.bpm = prev.bpm; proj.duration = prev.duration;
    if (replacePrevTracks){
      proj.tracks.length = 0;
      for (const t of replacePrevTracks) proj.tracks.push(t);
    } else {
      for (const t of added){ const i = proj.tracks.indexOf(t); if (i >= 0) proj.tracks.splice(i, 1); }
    }
    if (target && snapshot){ target.notes = snapshot.notes; target.name = snapshot.name; }
    setPendingPre(null);
    throw e;
  }
}
