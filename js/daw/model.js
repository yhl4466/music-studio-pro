/* [daw/model.js] 时间轴编辑器数据层：把 pat + prec 统一成"秒级音符条"，并负责编辑写回。
   工程 schema 不变：pat 网格 + prec(u=1/60 步) 仍是唯一数据；播放/导出/识别/存档无需改。
   pattern 音符在第一次被拖动/改时值/改音高时才拆成 prec（只拆这一条），其余保持原样。 */
import { proj, stepDurNow, patRows, rowMidi, rowMidiAt, ensurePatSizes, SPB, MAX_BARS } from '../core/state.js';
import { PREC_U_PER_STEP, KIT, noteNameOf } from '../core/theory.js';
import { KIT_COLORS } from '../audio/drum.js';

const U = PREC_U_PER_STEP;
export const ROW_H = 15;
export const HEAD_H = 26;
export const GROUP_GAP = 6;

export function kindOfEvent(ev){ return ev ? (ev.kind || (ev.src && ev.src.note ? 'prec' : 'pat')) : '' }

/* 一个工程的完整时间轴模型（只读快照）：tracks 布局 + events 音符条 */
export function buildDawModel(){
  const stepSec = Math.max(1e-4, stepDurNow());
  const tracks = [];
  const events = [];
  let y = 0;
  const list = proj.tracks || [];
  for (let ti = 0; ti < list.length; ti++){
    const t = list[ti];
    const rows = Math.max(1, patRows(t));
    const labels = [], pitches = [];
    for (let r = 0; r < rows; r++){
      if (t.kind === 'drum'){
        const k = KIT[r] || {};
        labels.push(k.name || ('鼓' + r));
        pitches.push(null);
      } else {
        const m = rowMidi(t, r);
        labels.push(noteNameOf(m));
        pitches.push(m);
      }
    }
    const track = { ti, t, rows, labels, pitches, top: y, headerH: HEAD_H, rowH: ROW_H, bodyH: rows * ROW_H, groupH: HEAD_H + rows * ROW_H };
    tracks.push(track);
    y += track.groupH + GROUP_GAP;

    /* pattern 音符：按"连续同格 + 不跨小节"展开成长度，与 engine 的 _ev 语义一致 */
    const S = Math.max(1, proj.steps | 0);
    const spb = Math.max(1, SPB());
    for (let r = 0; r < rows; r++){
      let s = 0;
      while (s < S){
        const v = t.pat && t.pat[s] ? t.pat[s][r] : 0;
        if (!(v > 0)){ s++; continue; }
        let len = 1;
        while (s + len < S && (s + len) % spb !== 0 && t.pat[s + len] && t.pat[s + len][r] > 0) len++;
        const midi = Math.max(12, Math.min(127, t.kind === 'drum' ? 60 : rowMidiAt(t, r, s)));
        events.push({
          key: 'pat:' + ti + ':' + r + ':' + s, kind: 'pat', ti, row: r,
          start: s * stepSec, dur: len * stepSec, vel: Math.max(0.05, Math.min(1, +v)), midi,
          src: { ti, row: r, step: s, len, val: v }
        });
        s += len;
      }
    }
    /* prec 音符：任意起点/时长（u 分辨率），识别导入与自由编辑都在这里 */
    const prec = t.prec || [];
    for (let i = 0; i < prec.length; i++){
      const p = prec[i];
      if (!p || p.row == null || p.row < 0 || p.row >= rows) continue;
      const u = Math.max(0, +p.u || 0);
      const durU = Math.max(1, +p.durU || U);
      const step = Math.floor(u / U);
      const midi = Math.max(12, Math.min(127, t.kind === 'drum' ? 60 : rowMidiAt(t, p.row, step)));
      events.push({
        key: p, kind: 'prec', ti, row: p.row, start: (u / U) * stepSec, dur: (durU / U) * stepSec,
        vel: Math.max(0.05, Math.min(1, p.vel == null ? 0.8 : +p.vel)), midi,
        src: { ti, note: p }
      });
    }
  }
  const duration = Math.max(0, (proj.steps || 0) * stepSec);
  return { stepSec, duration, tracks, events, totalRows: y, contentH: y, U };
}

/* pattern 音符 → prec 音符（只拆这一条） */
export function flattenEvent(ev, model){
  if (!ev || ev.kind !== 'pat') return ev && ev.src && ev.src.note;
  const t = proj.tracks[ev.ti];
  if (!t) return null;
  const src = ev.src;
  for (let s = src.step; s < src.step + src.len; s++){
    if (t.pat && t.pat[s] && t.pat[s][src.row] > 0) t.pat[s][src.row] = 0;
  }
  const stepSec = model ? model.stepSec : Math.max(1e-4, stepDurNow());
  const note = {
    row: src.row,
    u: Math.round(src.step * U),
    durU: Math.max(1, Math.round((ev.dur / stepSec) * U)),
    vel: ev.vel == null ? src.val : ev.vel
  };
  if (!t.prec) t.prec = [];
  t.prec.push(note);
  ev.kind = 'prec'; ev.src = { ti: ev.ti, note }; ev.key = note;
  return note;
}

/* 写回一条音符的位置/时长/行；返回按 u 量化后的实际值 */
export function writeEvent(ev, next, model){
  if (!ev || !next) return ev;
  const t = proj.tracks[ev.ti];
  if (!t) return ev;
  const stepSec = model ? model.stepSec : Math.max(1e-4, stepDurNow());
  const maxRow = Math.max(0, patRows(t) - 1);
  const row = Math.max(0, Math.min(maxRow, Math.round(next.row != null ? next.row : ev.row)));
  const start = Math.max(0, next.start != null ? +next.start : ev.start);
  const dur = Math.max(stepSec * 0.04, next.dur != null ? +next.dur : ev.dur);
  let note;
  if (ev.kind === 'pat'){
    note = flattenEvent(ev, model);
  } else {
    note = ev.src.note;
  }
  if (!note) return ev;
  note.row = row;
  note.u = Math.max(0, Math.round((start / stepSec) * U));
  note.durU = Math.max(1, Math.round((dur / stepSec) * U));
  if (next.vel != null) note.vel = Math.max(0.05, Math.min(1, +next.vel));
  ev.row = row;
  ev.start = (note.u / U) * stepSec;
  ev.dur = (note.durU / U) * stepSec;
  ev.vel = note.vel == null ? ev.vel : note.vel;
  ev.midi = t.kind === 'drum' ? 60 : rowMidiAt(t, row, Math.floor(note.u / U));
  return ev;
}

export function deleteEvent(ev, model){
  if (!ev) return false;
  const t = proj.tracks[ev.ti];
  if (!t) return false;
  if (ev.kind === 'pat'){
    const s = ev.src;
    for (let i = s.step; i < s.step + s.len; i++){
      if (t.pat && t.pat[i]) t.pat[i][s.row] = 0;
    }
    return true;
  }
  const note = ev.src.note;
  const idx = t.prec ? t.prec.indexOf(note) : -1;
  if (idx >= 0){ t.prec.splice(idx, 1); return true; }
  return false;
}

/* 在指定轨/行/时间新建 prec 音符，返回 note 对象（作为选中 key） */
export function createNote(ti, row, start, dur, vel, model){
  const t = proj.tracks[ti];
  if (!t) return null;
  const stepSec = model ? model.stepSec : Math.max(1e-4, stepDurNow());
  const maxRow = Math.max(0, patRows(t) - 1);
  const note = {
    row: Math.max(0, Math.min(maxRow, Math.round(row))),
    u: Math.max(0, Math.round((Math.max(0, start) / stepSec) * U)),
    durU: Math.max(1, Math.round((Math.max(stepSec * 0.04, dur) / stepSec) * U)),
    vel: Math.max(0.05, Math.min(1, vel == null ? 0.8 : vel))
  };
  if (!t.prec) t.prec = [];
  t.prec.push(note);
  return note;
}

/* 拖出右边界时自动扩曲长（按小节对齐，受 MAX_BARS 限制）；返回是否扩了 */
export function extendProjectTo(sec){
  const stepSec = Math.max(1e-4, stepDurNow());
  const spb = Math.max(1, SPB());
  const barSec = spb * stepSec;
  const curBars = Math.max(1, Math.round((proj.steps || spb) / spb));
  const needBars = Math.max(curBars, Math.ceil((sec + 0.001) / barSec));
  const bars = Math.min(MAX_BARS, needBars);
  if (bars <= curBars) return false;
  proj.steps = bars * spb;
  try{ ensurePatSizes() }catch(e){}
  const bn = document.getElementById('barsN');
  if (bn && document.activeElement !== bn) bn.value = bars;
  const bv = document.getElementById('barsV');
  if (bv) bv.textContent = bars;
  return true;
}

export function timeToStep(sec){
  const d = Math.max(1e-4, stepDurNow());
  return Math.max(0, Math.round((+sec || 0) / d));
}
export function stepToTime(step){
  return Math.max(0, (+step || 0) * Math.max(1e-4, stepDurNow()));
}
export function snapTime(sec, enabled, model){
  if (!enabled) return sec;
  const g = (model ? model.stepSec : stepDurNow());
  return Math.round(sec / g) * g;
}

/* 复制选区（相对最早起点） */
export function copyEvents(events){
  if (!events || !events.length) return [];
  const t0 = Math.min(...events.map(e => e.start));
  return events.map(e => ({ ti: e.ti, row: e.row, dt: e.start - t0, dur: e.dur, vel: e.vel }));
}
/* 粘贴到 time，原轨若不存在则落到 targetTi（保持相对时间）；返回新建的 prec note 数组 */
export function pasteEvents(clip, at, targetTi, model){
  if (!clip || !clip.length) return [];
  const stepSec = model ? model.stepSec : Math.max(1e-4, stepDurNow());
  const out = [];
  for (const c of clip){
    const ti = proj.tracks[c.ti] ? c.ti : (proj.tracks[targetTi] ? targetTi : -1);
    if (ti < 0) continue;
    const t = proj.tracks[ti];
    const rows = Math.max(1, patRows(t));
    const note = {
      row: Math.max(0, Math.min(rows - 1, c.row)),
      u: Math.max(0, Math.round(((Math.max(0, at + c.dt)) / stepSec) * U)),
      durU: Math.max(1, Math.round((Math.max(stepSec * 0.04, c.dur) / stepSec) * U)),
      vel: c.vel == null ? 0.8 : c.vel
    };
    if (!t.prec) t.prec = [];
    t.prec.push(note);
    out.push(note);
  }
  return out;
}

export function midiName(m){ return m == null ? '—' : noteNameOf(m) }
export function eventRowPitch(ev, t){
  if (!t) return null;
  if (t.kind === 'drum') return null;
  return ev.midi != null ? ev.midi : rowMidi(t, ev.row);
}
