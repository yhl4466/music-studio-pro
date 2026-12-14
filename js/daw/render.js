/* [daw/render.js] 单 Canvas 绘图：编排泳道（所有轨）+ 半音钢琴卷帘（选中轨）+ 力度条。 */
import { KIT_COLORS } from '../audio/drum.js';
import { noteNameOf } from '../core/theory.js';
import { DRUM_KIT_MIDI } from '../core/daw-state.js';
import { beatSec, barSec, pianoRange, trackPitchRange } from './model.js';

export const LABW = 150;
export const RULER_H = 28;
export const LANE_H = 64;
export const LANE_GAP = 6;
export const ROW_H = 18;
export const VEL_H = 86;
const BLACK_PC = { 1: 1, 3: 1, 6: 1, 8: 1, 10: 1 };
function drumColor(pitch){
  const p = Math.round(+pitch || 36);
  let best = 0, bd = 1e9;
  for (let i = 0; i < DRUM_KIT_MIDI.length; i++){ const d = Math.abs(DRUM_KIT_MIDI[i] - p); if (d < bd){ bd = d; best = i; } }
  return KIT_COLORS[best] || '#ff7ac8';
}

export function rgba(color, a){
  const c = String(color || '').trim();
  let m = /^#([0-9a-f]{3})$/i.exec(c);
  if (m){ const s = m[1]; return 'rgba(' + parseInt(s[0] + s[0], 16) + ',' + parseInt(s[1] + s[1], 16) + ',' + parseInt(s[2] + s[2], 16) + ',' + a + ')'; }
  m = /^#([0-9a-f]{6})$/i.exec(c);
  if (m){ const v = m[1]; return 'rgba(' + parseInt(v.slice(0, 2), 16) + ',' + parseInt(v.slice(2, 4), 16) + ',' + parseInt(v.slice(4, 6), 16) + ',' + a + ')'; }
  return 'rgba(124,108,255,' + a + ')';
}
export function fmtTime(sec){
  const s = Math.max(0, +sec || 0); const m = Math.floor(s / 60), r = s - m * 60;
  return m + ':' + (r < 10 ? '0' + r.toFixed(1) : r.toFixed(1));
}
export function fmtTimeShort(sec){
  const s = Math.max(0, +sec || 0); const m = Math.floor(s / 60), r = Math.round(s - m * 60);
  return m + ':' + (r < 10 ? '0' + r : r);
}

export function timeToX(t, view){ return LABW + (+t || 0) * view.pps - view.scrollX; }
export function xToTime(x, view){ return (x - LABW + view.scrollX) / Math.max(1e-6, view.pps); }
export function laneY(ti, view){ return RULER_H + 8 + ti * (LANE_H + LANE_GAP) - view.scrollY; }
export function arrangementLaneAt(model, view, y){
  const cy = y - RULER_H + view.scrollY - 8;
  const i = Math.floor(cy / (LANE_H + LANE_GAP));
  if (i < 0 || i >= model.tracks.length) return null;
  const within = cy - i * (LANE_H + LANE_GAP);
  if (within > LANE_H) return null;
  return { ti: i, header: y < RULER_H ? false : false, laneTop: laneY(i, view), within };
}
export function pianoRowY(pitch, range, view){ return RULER_H + (range.hi - pitch) * ROW_H - view.scrollY; }
export function pianoPitchAtY(y, range, view){
  const row = Math.floor((y - RULER_H + view.scrollY) / ROW_H);
  return Math.max(0, Math.min(127, range.hi - row));
}
export function pianoViewHeight(canvasH){ return { pianoH: Math.max(60, canvasH - RULER_H - VEL_H), velTop: canvasH - VEL_H }; }

export function pianoNoteRect(ev, range, view){
  const x1 = timeToX(ev.start, view), x2 = x1 + Math.max(2, ev.dur * view.pps);
  const y = pianoRowY(ev.pitch, range, view);
  return { x1, x2, y: y + 2, h: ROW_H - 4, w: x2 - x1 };
}
export function arrangeNoteRect(ev, trackInfo, view){
  const ti = trackInfo.ti, lane = laneY(ti, view);
  const innerTop = lane + 18, innerH = Math.max(10, LANE_H - 24);
  const r = trackInfo.range;
  const pct = (r.hi - ev.pitch) / Math.max(1, r.hi - r.lo);
  const y = innerTop + Math.max(0, Math.min(1, pct)) * innerH;
  const x1 = timeToX(ev.start, view), x2 = x1 + Math.max(2, ev.dur * view.pps);
  return { x1, x2, y: y - 3, h: 7, w: x2 - x1 };
}
export function velocityBarRect(ev, view, canvasH){
  const x = timeToX(ev.start, view) + 2;
  const velTop = canvasH - VEL_H + 12, velBottom = canvasH - 12;
  const h = Math.max(2, (velBottom - velTop) * Math.max(0.02, Math.min(1, ev.vel)));
  return { x: x - 3, y: velBottom - h, w: 6, h, velTop, velBottom };
}

/* 命中：音符条（当前模式） */
export function hitTestNote(model, view, x, y, canvasH){
  let best = null;
  const selTrack = view.mode === 'piano' ? model.selectedTrack : -1;
  for (let i = model.events.length - 1; i >= 0; i--){
    const ev = model.events[i];
    if (view.mode === 'piano' && ev.ti !== selTrack) continue;
    let r;
    if (view.mode === 'arrange'){
      const ti = model.tracks[ev.ti];
      r = arrangeNoteRect(ev, ti, view);
    } else {
      const ti = model.tracks[selTrack]; if (!ti) continue;
      const range = pianoRange(ti.t);
      r = pianoNoteRect(ev, range, view);
    }
    if (!r) continue;
    if (x >= r.x1 - 3 && x <= r.x2 + 4 && y >= r.y - 3 && y <= r.y + r.h + 3){
      const edge = x >= r.x2 - 6;
      const score = Math.abs(x - (r.x1 + r.x2) / 2) + Math.abs(y - (r.y + r.h / 2));
      if (!best || score < best.score) best = { ev, edge, score, rect: r };
    }
  }
  return best ? { ev: best.ev, edge: best.edge } : null;
}
export function hitTestVelocity(model, view, x, y, canvasH){
  const ti = model.selectedTrack;
  const tr = model.tracks[ti]; if (!tr) return null;
  const top = canvasH - VEL_H;
  if (y < top + 6 || y > canvasH - 6) return null;
  let best = null, bd = 9;
  for (const ev of model.events){
    if (ev.ti !== ti) continue;
    const r = velocityBarRect(ev, view, canvasH);
    if (y >= r.velTop - 6 && y <= r.velBottom + 6 && Math.abs(x - (r.x + r.w / 2)) <= bd){
      const d = Math.abs(x - (r.x + r.w / 2));
      if (d < bd){ bd = d; best = ev; }
    }
  }
  return best;
}
function tickStep(pps){
  const steps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  for (const s of steps) if (s * pps >= 64) return s;
  return 600;
}

function colors(){
  const cs = getComputedStyle(document.documentElement);
  const cv = (n, f) => (cs.getPropertyValue(n) || '').trim() || f;
  return {
    bg: cv('--bg0', '#0b0d10'), card: cv('--card', '#14171c'), txt: cv('--txt', '#e8edf5'),
    mut: cv('--mut', '#8a94a6'), dim: cv('--dim', '#5f6978'), line: cv('--line', '#222831'), acc: cv('--acc', '#7c6cff'),
  };
}
function drawRuler(ctx, W, view, C){
  ctx.fillStyle = C.card; ctx.fillRect(0, 0, W, RULER_H);
  ctx.save(); ctx.beginPath(); ctx.rect(LABW, 0, Math.max(0, W - LABW), RULER_H); ctx.clip();
  const P = view.pps;
  const t0 = Math.max(0, (view.scrollX - 60) / P), t1 = (view.scrollX + Math.max(1, W - LABW) + 60) / P;
  const major = tickStep(P);
  ctx.font = '11px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let t = Math.max(0, Math.floor(t0 / major) * major); t <= t1; t += major){
    const x = timeToX(t, view);
    if (x < LABW - 2 || x > W + 2) continue;
    ctx.strokeStyle = rgba('#ffffff', 0.25); ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, RULER_H - 6); ctx.lineTo(Math.round(x) + 0.5, RULER_H); ctx.stroke();
    ctx.fillStyle = C.mut; ctx.fillText(major < 1 ? fmtTime(t) : fmtTimeShort(t), x + 4, RULER_H / 2);
  }
  ctx.restore();
  ctx.fillStyle = C.card; ctx.fillRect(0, 0, LABW, RULER_H);
  ctx.fillStyle = C.mut; ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif'; ctx.textBaseline = 'middle';
  ctx.fillText(view.mode === 'piano' ? '钢琴卷帘 · 秒' : '编排 · 秒', 12, RULER_H / 2);
  ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(0, RULER_H - 0.5); ctx.lineTo(W, RULER_H - 0.5); ctx.stroke();
}
function drawTimeGrid(ctx, W, H, view, C, y0, y1){
  const P = view.pps;
  const t0 = Math.max(0, (view.scrollX - 40) / P), t1 = (view.scrollX + Math.max(1, W - LABW) + 40) / P;
  const major = tickStep(P), minor = major / 5;
  ctx.save(); ctx.beginPath(); ctx.rect(LABW, y0, Math.max(0, W - LABW), Math.max(0, y1 - y0)); ctx.clip();
  for (let t = Math.max(0, Math.floor(t0 / minor) * minor); t <= t1; t += minor){
    const x = timeToX(t, view); if (x < LABW - 1 || x > W + 1) continue;
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    ctx.strokeStyle = isMajor ? rgba('#ffffff', 0.13) : rgba('#ffffff', 0.035);
    ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); ctx.stroke();
  }
  /* 拍/小节参考线（很淡） */
  try{
    const beat = beatSec();
    if (beat * P >= 8){
      const bar = barSec();
      for (let t = Math.max(0, Math.floor(t0 / beat) * beat); t <= t1; t += beat){
        const x = timeToX(t, view); if (x < LABW - 1 || x > W + 1) continue;
        const isBar = Math.abs(t / bar - Math.round(t / bar)) < 1e-6;
        ctx.strokeStyle = rgba('#ffffff', isBar ? 0.16 : 0.055);
        ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); ctx.stroke();
      }
    }
  }catch(e){}
  ctx.restore();
}
function drawPlayhead(ctx, W, H, view, playTime, C, y0, y1){
  const x = timeToX(playTime, view);
  if (x < LABW || x > W) return;
  ctx.save(); ctx.beginPath(); ctx.rect(LABW, y0, Math.max(0, W - LABW), Math.max(0, y1 - y0)); ctx.clip();
  ctx.strokeStyle = rgba(C.acc, 0.95); ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); ctx.stroke();
  ctx.fillStyle = C.acc; ctx.beginPath(); ctx.moveTo(x - 5, y0); ctx.lineTo(x + 5, y0); ctx.lineTo(x, y0 + 7); ctx.closePath(); ctx.fill();
  ctx.restore();
}

/* 编排视图 */
function drawArrange(ctx, W, H, model, view, C, playTime){
  const P = view.pps, t0 = Math.max(0, (view.scrollX - 40) / P), t1 = (view.scrollX + W + 40) / P;
  const contentH = model.tracks.length * (LANE_H + LANE_GAP) + 16;
  ctx.save(); ctx.beginPath(); ctx.rect(LABW, RULER_H, Math.max(0, W - LABW), Math.max(0, H - RULER_H)); ctx.clip();
  for (let ti = 0; ti < model.tracks.length; ti++){
    const info = model.tracks[ti]; const t = info.t;
    const y = laneY(ti, view);
    if (y + LANE_H < RULER_H || y > H) continue;
    const sel = model.selectedTrack === ti;
    ctx.fillStyle = rgba(t.color || '#7c6cff', sel ? 0.11 : 0.055);
    ctx.fillRect(LABW, y, Math.max(0, W - LABW), LANE_H);
    ctx.fillStyle = rgba(t.color || '#7c6cff', sel ? 0.2 : 0.1);
    ctx.fillRect(LABW, y, Math.max(0, W - LABW), 16);
    ctx.strokeStyle = rgba(t.color || '#7c6cff', sel ? 0.55 : 0.22);
    ctx.lineWidth = sel ? 1.5 : 1; ctx.strokeRect(LABW + 0.5, y + 0.5, Math.max(0, W - LABW - 1), LANE_H - 1);
    /* 该轨音符条（纵向按音高分布） */
    for (const ev of model.events){
      if (ev.ti !== ti) continue;
      if (ev.start > t1 || ev.start + ev.dur < t0) continue;
      const r = arrangeNoteRect(ev, info, view);
      const x1 = Math.max(LABW, r.x1), x2 = Math.min(W, r.x2);
      if (x2 < LABW || x1 > W) continue;
      const col = t.kind === 'drum' ? drumColor(ev.pitch) : (t.color || '#7c6cff');
      const isSel = view.selection && view.selection.has(ev.note.id);
      ctx.fillStyle = rgba(col, 0.55 + 0.4 * ev.vel);
      ctx.beginPath();
      const w = Math.max(2, x2 - x1), h = r.h, yy = Math.round(r.y), rad = Math.min(3, h / 2, w / 2);
      if (ctx.roundRect) ctx.roundRect(x1, yy, w, h, rad); else ctx.rect(x1, yy, w, h);
      ctx.fill();
      ctx.strokeStyle = isSel ? C.acc : rgba(col, 0.9); ctx.lineWidth = isSel ? 2 : 1; ctx.stroke();
    }
  }
  ctx.restore();
  /* 左侧轨道头（固定） */
  ctx.fillStyle = C.card; ctx.fillRect(0, RULER_H, LABW, Math.max(0, H - RULER_H));
  ctx.save(); ctx.beginPath(); ctx.rect(0, RULER_H, LABW, Math.max(0, H - RULER_H)); ctx.clip();
  for (let ti = 0; ti < model.tracks.length; ti++){
    const info = model.tracks[ti], t = info.t; const y = laneY(ti, view);
    if (y + LANE_H < RULER_H || y > H) continue;
    const sel = model.selectedTrack === ti;
    ctx.fillStyle = rgba(t.color || '#7c6cff', sel ? 0.2 : 0.08); ctx.fillRect(0, y, LABW, LANE_H);
    ctx.fillStyle = t.color || '#7c6cff'; ctx.fillRect(0, y, 4, LANE_H);
    ctx.fillStyle = C.txt; ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif'; ctx.textBaseline = 'middle';
    ctx.fillText(String(t.name || '音轨'), 12, y + 16, LABW - 60);
    ctx.font = '10px ui-monospace, monospace'; ctx.fillStyle = C.mut;
    ctx.fillText((t.kind === 'drum' ? 'DRUM' : (t.engine || 'synth').toUpperCase()) + ' · ' + (t.notes ? t.notes.length : 0) + ' 音', 12, y + 34, LABW - 20);
    if (t.mute){ ctx.fillStyle = C.dim; ctx.fillText('MUTE', 12, y + 50); }
    if (t.solo){ ctx.fillStyle = C.acc; ctx.fillText('SOLO', 52, y + 50); }
    ctx.strokeStyle = rgba('#ffffff', 0.07); ctx.beginPath(); ctx.moveTo(0, y + LANE_H + LANE_GAP / 2); ctx.lineTo(LABW, y + LANE_H + LANE_GAP / 2); ctx.stroke();
  }
  ctx.restore();
  ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(LABW - 0.5, RULER_H); ctx.lineTo(LABW - 0.5, H); ctx.stroke();
  drawTimeGrid(ctx, W, H, view, C, RULER_H, H);
  drawRuler(ctx, W, view, C);
  drawPlayhead(ctx, W, H, view, playTime, C, RULER_H, H);
  if (!model.tracks.length){
    ctx.fillStyle = C.mut; ctx.font = '13px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('还没有音轨：用「AI 作曲」生成，或点上方 +旋律/+鼓组 添加', W / 2, H / 2); ctx.textAlign = 'left';
  }
  return contentH;
}

/* 钢琴卷帘 + 力度条 */
function drawPiano(ctx, W, H, model, view, C, playTime){
  const ti = model.selectedTrack;
  const info = model.tracks[ti];
  if (!info){
    drawRuler(ctx, W, view, C); ctx.fillStyle = C.mut; ctx.font = '13px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('请先添加或选择一条音轨', W / 2, H / 2); ctx.textAlign = 'left'; return 200;
  }
  const t = info.t; const range = pianoRange(t);
  const { pianoH, velTop } = pianoViewHeight(H);
  const P = view.pps;
  const t0 = Math.max(0, (view.scrollX - 40) / P), t1 = (view.scrollX + W + 40) / P;
  /* 钢琴行 */
  const firstRow = Math.max(0, Math.floor(view.scrollY / ROW_H));
  const rowsVisible = Math.ceil((pianoH - RULER_H) / ROW_H) + 1;
  for (let r = firstRow; r <= Math.min(range.hi - range.lo, firstRow + rowsVisible); r++){
    const pitch = range.hi - r; const y = RULER_H + r * ROW_H - view.scrollY;
    const black = !!BLACK_PC[((pitch % 12) + 12) % 12];
    ctx.fillStyle = black ? 'rgba(255,255,255,0.025)' : 'rgba(255,255,255,0.055)';
    ctx.fillRect(LABW, y, Math.max(0, W - LABW), ROW_H - 1);
    const isC = ((pitch % 12) + 12) % 12 === 0;
    ctx.fillStyle = isC ? rgba('#ffffff', 0.08) : rgba('#ffffff', 0.03);
    ctx.fillRect(0, y, LABW, ROW_H - 1);
    ctx.strokeStyle = rgba(C.line, 0.8); ctx.beginPath(); ctx.moveTo(0, Math.round(y + ROW_H) - 0.5); ctx.lineTo(W, Math.round(y + ROW_H) - 0.5); ctx.stroke();
    ctx.fillStyle = black ? C.dim : (isC ? C.txt : C.mut);
    ctx.font = (isC ? '600 ' : '') + '11px ui-monospace, monospace'; ctx.textBaseline = 'middle';
    ctx.fillText(noteNameOf(pitch), 12, y + ROW_H / 2);
  }
  /* 内容区：网格与音符 */
  ctx.save(); ctx.beginPath(); ctx.rect(LABW, RULER_H, Math.max(0, W - LABW), Math.max(0, pianoH - RULER_H)); ctx.clip();
  drawTimeGrid(ctx, W, pianoH, view, C, RULER_H, pianoH);
  for (const ev of model.events){
    if (ev.ti !== ti) continue;
    if (ev.start > t1 || ev.start + ev.dur < t0) continue;
    const r = pianoNoteRect(ev, range, view);
    if (!r) continue;
    if (r.x2 < LABW || r.x1 > W || r.y > pianoH || r.y + r.h < RULER_H) continue;
    const col = t.kind === 'drum' ? drumColor(ev.pitch) : (t.color || '#7c6cff');
    const isSel = view.selection && view.selection.has(ev.note.id);
    const x1 = Math.max(LABW, r.x1), x2 = Math.min(W, r.x2);
    const y = Math.round(r.y), h = Math.max(6, r.h), w = Math.max(2, x2 - x1), rad = Math.min(4, w / 2, h / 2);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x1, y, w, h, rad); else ctx.rect(x1, y, w, h);
    ctx.fillStyle = rgba(col, 0.42 + 0.52 * ev.vel); ctx.fill();
    ctx.lineWidth = isSel ? 2 : 1; ctx.strokeStyle = isSel ? '#ffffff' : rgba(col, 0.95); ctx.stroke();
    if (isSel){ ctx.fillStyle = 'rgba(255,255,255,0.9)'; ctx.fillRect(x2 - 2, y, 2, h); }
  }
  if (view.marquee){
    const m = view.marquee; const x = Math.min(m.x0, m.x1), y = Math.min(m.y0, m.y1), w = Math.abs(m.x1 - m.x0), h = Math.abs(m.y1 - m.y0);
    ctx.fillStyle = rgba(C.acc, 0.12); ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = rgba(C.acc, 0.7); ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  }
  ctx.restore();
  ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(LABW - 0.5, RULER_H); ctx.lineTo(LABW - 0.5, pianoH); ctx.stroke();
  /* 力度条（固定在底部） */
  ctx.fillStyle = C.card; ctx.fillRect(0, velTop, W, VEL_H);
  ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(0, velTop + 0.5); ctx.lineTo(W, velTop + 0.5); ctx.stroke();
  ctx.fillStyle = C.mut; ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.fillText('力度', 12, velTop + 16);
  ctx.save(); ctx.beginPath(); ctx.rect(LABW, velTop + 5, Math.max(0, W - LABW), VEL_H - 10); ctx.clip();
  for (const ev of model.events){
    if (ev.ti !== ti) continue;
    if (ev.start > t1 || ev.start < t0) continue;
    const r = velocityBarRect(ev, view, H);
    const isSel = view.selection && view.selection.has(ev.note.id);
    ctx.fillStyle = isSel ? C.acc : rgba(t.color || '#7c6cff', 0.85);
    ctx.fillRect(Math.round(r.x), Math.round(r.y), r.w, Math.max(1, r.h));
    if (isSel){ ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1; ctx.strokeRect(Math.round(r.x) - 0.5, Math.round(r.y) - 0.5, r.w + 1, r.h + 1); }
  }
  ctx.restore();
  drawRuler(ctx, W, view, C);
  drawPlayhead(ctx, W, H - VEL_H, view, playTime, C, RULER_H, H - VEL_H);
  return (range.hi - range.lo + 1) * ROW_H + 32 + VEL_H;
}

export function drawDaw(canvas, model, view, opts){
  const o = opts || {};
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const W = Math.max(1, Math.floor(canvas.clientWidth || 0)), H = Math.max(1, Math.floor(canvas.clientHeight || 0));
  const bw = Math.round(W * dpr), bh = Math.round(H * dpr);
  if (canvas.width !== bw || canvas.height !== bh){ canvas.width = bw; canvas.height = bh; }
  const ctx = canvas.getContext('2d'); if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const C = colors();
  ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H);
  const playTime = o.playTime != null ? +o.playTime : 0;
  let contentH = 0;
  if (view.mode === 'arrange') contentH = drawArrange(ctx, W, H, model, view, C, playTime);
  else contentH = drawPiano(ctx, W, H, model, view, C, playTime);
  return contentH;
}
export function velocityFromY(y, canvasH){
  const top = canvasH - VEL_H + 12, bottom = canvasH - 12;
  return Math.max(0.02, Math.min(1, (bottom - y) / Math.max(1, bottom - top)));
}
