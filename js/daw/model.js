/* [daw/model.js] 新版 DAW（schema v2）视图模型：唯一数据源是 track.notes（秒/MIDI/力度）。
   这里只做只读快照 + 基础音符操作辅助（写操作由交互层配合 undo 完成）。 */
import { proj } from '../core/state.js';
import { newNote, ensureProjectDuration } from '../core/daw-state.js';
import { DRUM_KIT_MIDI, drumLabelForMidi, DRUM_MIDI_NAMES } from '../core/daw-state.js';
import { noteNameOf } from '../core/theory.js';

export function beatSec(){ return 60 / Math.max(20, +proj.bpm || 120); }
export function barSec(){ return beatSec() * Math.max(1, proj.meterN || 4) * (4 / (proj.meterD || 4)); }
export function midiName(m, drum){
  const n = Math.round(+m);
  if (drum && DRUM_MIDI_NAMES[n]) return DRUM_MIDI_NAMES[n];
  return noteNameOf(isFinite(n) ? n : 60);
}
export function snapSeconds(snapKey){
  if (!snapKey || snapKey === 'off') return 0;
  return beatSec() * (+snapKey || 0.25);
}
export function snapTime(sec, snapKey){
  const g = snapSeconds(snapKey);
  if (!g) return Math.max(0, +sec || 0);
  return Math.round((+sec || 0) / g) * g;
}
export function pitchLabel(p, drum){
  return midiName(p, drum);
}
export function trackPitchRange(track){
  let lo = 60, hi = 72;
  const notes = (track && track.notes) || [];
  if (notes.length){
    let mn = 127, mx = 0;
    for (const n of notes){ const p = Math.round(n.pitch); if (p < mn) mn = p; if (p > mx) mx = p; }
    lo = mn - 4; hi = mx + 4;
  }
  lo = Math.max(0, Math.min(120, lo)); hi = Math.max(lo + 12, Math.min(127, hi));
  return { lo, hi };
}
export function pianoRange(track){
  if (track && track.kind === 'drum') return { lo: 0, hi: DRUM_KIT_MIDI.length - 1, drum: true };
  const r = trackPitchRange(track);
  let lo = Math.floor(r.lo / 12) * 12 - 12;
  if (lo < 0) lo = 0;
  let hi = Math.ceil(r.hi / 12) * 12 + 12;
  if (hi > 127) hi = 127;
  if (hi - lo < 36) hi = Math.min(127, lo + 36);
  return { lo, hi };
}

/* 构建渲染快照；events 用 note 对象本身（选择用 note.id） */
export function buildDawModel(){
  const tracks = [];
  const events = [];
  const list = proj.tracks || [];
  for (let ti = 0; ti < list.length; ti++){
    const t = list[ti];
    const notes = Array.isArray(t.notes) ? t.notes : [];
    const range = (t && t.kind === 'drum') ? { lo: 0, hi: DRUM_KIT_MIDI.length - 1, drum: true } : trackPitchRange(t);
    let pitchRows = null;
    if (t && t.kind === 'drum'){
      pitchRows = DRUM_KIT_MIDI.map((_, i) => i);
    } else {
      const seen = new Set();
      for (const n of notes) seen.add(Math.round(+n.pitch || 0));
      pitchRows = Array.from(seen).sort((a, b) => a - b);
    }
    tracks.push({ ti, t, notes, range, pitchRows });
    for (const n of notes){
      events.push({ key: n.id || n, ti, note: n, track: t, start: +n.start || 0, dur: +n.dur || 0, pitch: Math.round(n.pitch), vel: +n.vel || 0.8 });
    }
  }
  events.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  const duration = Math.max(1, +proj.duration || 1);
  return { tracks, events, duration, selectedTrack: (proj.sel >= 0 && proj.sel < tracks.length) ? proj.sel : (tracks.length ? 0 : -1) };
}

export function eventAtTime(ti, pitch, start, tol){
  const t = proj.tracks[ti]; if (!t) return null;
  const eps = tol == null ? 0.03 : tol;
  return (t.notes || []).find(n => Math.round(n.pitch) === Math.round(pitch) && Math.abs((+n.start || 0) - start) <= eps) || null;
}
export function clampPitch(p){ return Math.max(0, Math.min(127, Math.round(+p || 0))); }
export function clampTime(s){ return Math.max(0, Math.min(7200, +s || 0)); }
export function clampDur(d){ return Math.max(0.02, Math.min(7200, +d || 0.02)); }
export function extendTo(sec){ ensureProjectDuration(proj, sec + 0.05); }
