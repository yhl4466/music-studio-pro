/* [daw/render.js] 单 Canvas 绘图：编排泳道（所有轨）+ 半音钢琴卷帘（选中轨）+ 力度条。 */
import { KIT_COLORS } from '../audio/drum.js';
import { noteNameOf, ROLES, KIT } from '../core/theory.js';
import { DRUM_KIT_MIDI, drumKitIndexForMidi } from '../core/daw-state.js';
import { pianoRange, trackPitchRange } from './model.js';

export const LABW = 176;   // 编排：左侧轨道头宽度
export const KEYW = 92;    // 钢琴卷帘：左侧键盘/音名宽度（不再占用轨道头的宽度）
export const RULER_H = 28;
export const LANE_H = 110; // 默认轨道泳道高度；实际高度由 view.laneH 按可用空间自适应
export const LANE_GAP = 6;
export const ROW_H = 18;
export const DRUM_ROW_H = 32;   // 鼓组按 8 种打击乐器分行，行高更大便于看清/点击
export const VEL_H = 86;
const BLACK_PC = { 1: 1, 3: 1, 6: 1, 8: 1, 10: 1 };
function drumColor(pitch){
  return KIT_COLORS[drumKitIndexForMidi(pitch)] || '#ff7ac8';
}
export function pianoRowHeight(range){ return range && range.drum ? DRUM_ROW_H : ROW_H; }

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

/* 左栏宽度可由用户拖动分隔条调整（view.headerW / view.keyW；未设置时用默认） */
export function leftWidth(view){
  if (view && view.mode === 'piano'){ const w = +view.keyW; return (view.keyW != null && isFinite(w)) ? Math.max(60, Math.min(220, w)) : KEYW; }
  if (view && view.headerW != null){ const w = +view.headerW; if (isFinite(w)) return Math.max(132, Math.min(340, w)); }
  return LABW;
}
export function timeToX(t, view){ return leftWidth(view) + (+t || 0) * view.pps - view.scrollX; }
export function xToTime(x, view){ return (x - leftWidth(view) + view.scrollX) / Math.max(1e-6, view.pps); }
export function laneY(ti, view){ return RULER_H + 8 + ti * (laneHeight(view) + LANE_GAP) - view.scrollY; }
/* 编排泳道高度：由 ui/daw.js 根据画布高度/轨道数写入 view.laneH；未写入时用默认值 */
export function laneHeight(view){
  const h = view && +view.laneH;
  return (isFinite(h) && h > 0) ? Math.max(72, Math.min(260, h)) : LANE_H;
}
/* 编排轨道头里 M/S 按钮的矩形（绘图与点击共用同一几何；不用文字坐标猜命中区） */
export function trackButtonRects(view, ti){
  const LW = leftWidth(view);
  const LH = laneHeight(view);
  const y = laneY(ti, view) + Math.max(4, (LH - 22) / 2);
  return {
    mute: { x: LW - 64, y: y + 9, w: 26, h: 22 },
    solo: { x: LW - 34, y: y + 9, w: 26, h: 22 },
  };
}
export function arrangementLaneAt(model, view, y){
  const cy = y - RULER_H + view.scrollY - 8;
  const i = Math.floor(cy / (LANE_H + LANE_GAP));
  if (i < 0 || i >= model.tracks.length) return null;
  const within = cy - i * (LANE_H + LANE_GAP);
  if (within > LANE_H) return null;
  return { ti: i, header: y < RULER_H ? false : false, laneTop: laneY(i, view), within };
}
export function pianoRowY(pitch, range, view){
  const rowH = pianoRowHeight(range);
  const row = range && range.drum ? (pitch - range.lo) : (range.hi - pitch);
  return RULER_H + row * rowH - view.scrollY;
}
export function pianoPitchAtY(y, range, view){
  const rowH = pianoRowHeight(range);
  const row = Math.floor((y - RULER_H + view.scrollY) / rowH);
  if (range && range.drum) return Math.max(range.lo, Math.min(range.hi, range.lo + row));
  return Math.max(0, Math.min(127, range.hi - row));
}
export function pianoViewHeight(canvasH){ return { pianoH: Math.max(60, canvasH - RULER_H - VEL_H), velTop: canvasH - VEL_H }; }

export function pianoNoteRect(ev, range, view){
  const x1 = timeToX(ev.start, view), x2 = x1 + Math.max(2, ev.dur * view.pps);
  const value = range && range.drum ? drumKitIndexForMidi(ev.pitch) : ev.pitch;
  const y = pianoRowY(value, range, view);
  const h = pianoRowHeight(range) - 4;
  return { x1, x2, y: y + 2, h, w: x2 - x1 };
}
export function arrangeNoteRect(ev, trackInfo, view){
  const ti = trackInfo.ti, lane = laneY(ti, view);
  const LH = laneHeight(view);
  const innerTop = lane + 18, innerH = Math.max(10, LH - 24);
  const r = trackInfo.range;
  const value = r && r.drum ? drumKitIndexForMidi(ev.pitch) : ev.pitch;
  let pct;
  const rows = trackInfo.pitchRows;
  if (Array.isArray(rows) && rows.length > 1){
    /* 编排泳道用“该轨实际用到的音高/鼓类型”做等距排行，避免半音越多越挤在一起 */
    const idx = rows.indexOf(Math.round(value));
    if (idx >= 0) pct = r && r.drum ? idx / (rows.length - 1) : 1 - idx / (rows.length - 1);
  }
  if (pct == null) pct = r && r.drum ? (value - r.lo) / Math.max(1, r.hi - r.lo) : (r.hi - value) / Math.max(1, r.hi - r.lo);
  const y = innerTop + Math.max(0, Math.min(1, pct)) * innerH;
  const x1 = timeToX(ev.start, view), x2 = x1 + Math.max(2, ev.dur * view.pps);
  return { x1, x2, y: y - 2.5, h: 5, w: x2 - x1 };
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
    warn: cv('--warn', '#ffb020'), good: cv('--good', '#5ee08a'),
  };
}
function drawRuler(ctx, W, view, C){
  const LW = leftWidth(view);
  ctx.fillStyle = C.card; ctx.fillRect(0, 0, W, RULER_H);
  ctx.save(); ctx.beginPath(); ctx.rect(LW, 0, Math.max(0, W - LW), RULER_H); ctx.clip();
  const P = view.pps;
  const t0 = Math.max(0, (view.scrollX - 60) / P), t1 = (view.scrollX + Math.max(1, W - LW) + 60) / P;
  const major = tickStep(P);
  ctx.font = '11px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  for (let t = Math.max(0, Math.floor(t0 / major) * major); t <= t1; t += major){
    const x = timeToX(t, view);
    if (x < LW - 2 || x > W + 2) continue;
    ctx.strokeStyle = rgba('#ffffff', 0.25); ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, RULER_H - 6); ctx.lineTo(Math.round(x) + 0.5, RULER_H); ctx.stroke();
    ctx.fillStyle = C.mut; ctx.fillText(major < 1 ? fmtTime(t) : fmtTimeShort(t), x + 4, RULER_H / 2);
  }
  ctx.restore();
  ctx.fillStyle = C.card; ctx.fillRect(0, 0, LW, RULER_H);
  ctx.fillStyle = C.mut; ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif'; ctx.textBaseline = 'middle';
  ctx.fillText(view.mode === 'piano' ? '钢琴卷帘' : '编排 · 秒', 12, RULER_H / 2);
  /* 分隔条把手：提示可在标尺高度处拖动左栏宽度 */
  ctx.fillStyle = rgba(C.mut, 0.55);
  ctx.fillRect(LW - 8, RULER_H / 2 - 6, 2, 12);
  ctx.fillRect(LW - 5, RULER_H / 2 - 4, 2, 8);
  ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(0, RULER_H - 0.5); ctx.lineTo(W, RULER_H - 0.5); ctx.stroke();
}
function drawTimeGrid(ctx, W, H, view, C, y0, y1){
  const LW = leftWidth(view);
  const P = view.pps;
  const t0 = Math.max(0, (view.scrollX - 40) / P), t1 = (view.scrollX + Math.max(1, W - LW) + 40) / P;
  const major = tickStep(P), minor = major / 5;
  ctx.save(); ctx.beginPath(); ctx.rect(LW, y0, Math.max(0, W - LW), Math.max(0, y1 - y0)); ctx.clip();
  for (let t = Math.max(0, Math.floor(t0 / minor) * minor); t <= t1; t += minor){
    const x = timeToX(t, view); if (x < LW - 1 || x > W + 1) continue;
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    ctx.strokeStyle = isMajor ? rgba('#ffffff', 0.12) : rgba('#ffffff', 0.028);
    ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); ctx.stroke();
  }
  ctx.restore();
}
function drawPlayhead(ctx, W, H, view, playTime, C, y0, y1){
  const LW = leftWidth(view);
  const x = timeToX(playTime, view);
  if (x < LW || x > W) return;
  ctx.save(); ctx.beginPath(); ctx.rect(LW, y0, Math.max(0, W - LW), Math.max(0, y1 - y0)); ctx.clip();
  ctx.strokeStyle = rgba(C.acc, 0.95); ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); ctx.stroke();
  ctx.fillStyle = C.acc; ctx.beginPath(); ctx.moveTo(x - 5, y0); ctx.lineTo(x + 5, y0); ctx.lineTo(x, y0 + 7); ctx.closePath(); ctx.fill();
  ctx.restore();
}

function drawTrackToggle(ctx, r, label, on, activeCol, C){
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(r.x, r.y, r.w, r.h, 5); else ctx.rect(r.x, r.y, r.w, r.h);
  ctx.fillStyle = on ? activeCol : 'rgba(255,255,255,0.06)'; ctx.fill();
  ctx.strokeStyle = on ? activeCol : 'rgba(255,255,255,0.14)'; ctx.lineWidth = 1; ctx.stroke();
  ctx.fillStyle = on ? '#081018' : C.mut;
  ctx.font = '700 11px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(label, r.x + r.w / 2, r.y + r.h / 2 + 0.5);
  ctx.textAlign = 'left';
}
/* 编排视图 */
function drawArrange(ctx, W, H, model, view, C, playTime){
  const LW = leftWidth(view);
  const LH = laneHeight(view);
  const P = view.pps, t0 = Math.max(0, (view.scrollX - 40) / P), t1 = (view.scrollX + W + 40) / P;
  const nTracks = model.tracks.length;
  const contentH = nTracks * (LH + LANE_GAP) + 16;
  const laneStart = RULER_H + 8;
  const laneBottom = nTracks ? Math.min(H, laneStart + nTracks * LH + Math.max(0, nTracks - 1) * LANE_GAP) : RULER_H;
  ctx.save(); ctx.beginPath(); ctx.rect(LW, RULER_H, Math.max(0, W - LW), Math.max(0, H - RULER_H)); ctx.clip();
  /* 1) 泳道背景（先铺底，网格线才不会被每条轨的半透明底色盖住） */
  for (let ti = 0; ti < nTracks; ti++){
    const t = model.tracks[ti].t;
    const y = laneY(ti, view);
    if (y + LH < RULER_H || y > H) continue;
    const sel = model.selectedTrack === ti;
    ctx.fillStyle = rgba(t.color || '#7c6cff', sel ? 0.11 : 0.055);
    ctx.fillRect(LW, y, Math.max(0, W - LW), LH);
    ctx.fillStyle = rgba(t.color || '#7c6cff', sel ? 0.2 : 0.1);
    ctx.fillRect(LW, y, Math.max(0, W - LW), 16);
    ctx.strokeStyle = rgba(t.color || '#7c6cff', sel ? 0.55 : 0.22);
    ctx.lineWidth = sel ? 1.5 : 1; ctx.strokeRect(LW + 0.5, y + 0.5, Math.max(0, W - LW - 1), LH - 1);
  }
  /* 2) 时间网格：只画时间主/次刻度（不再叠加拍/小节另一套网格），且只覆盖音轨区域 */
  if (nTracks && laneBottom > laneStart) drawTimeGrid(ctx, W, H, view, C, laneStart, laneBottom);
  /* 3) 音符条 */
  for (let ti = 0; ti < nTracks; ti++){
    const info = model.tracks[ti]; const t = info.t;
    const y = laneY(ti, view);
    if (y + LH < RULER_H || y > H) continue;
    for (const n of info.notes){
      if (n.start > t1 || n.start + n.dur < t0) continue;
      const r = arrangeNoteRect(n, info, view);
      const x1 = Math.max(LW, r.x1), x2 = Math.min(W, r.x2);
      if (x2 < LW || x1 > W) continue;
      const col = t.kind === 'drum' ? drumColor(n.pitch) : (t.color || '#7c6cff');
      const isSel = view.selection && view.selection.has(n.id);
      ctx.fillStyle = rgba(col, 0.55 + 0.4 * (+n.vel || 0.8));
      ctx.beginPath();
      const w = Math.max(2, x2 - x1), h = r.h, yy = Math.round(r.y), rad = Math.min(3, h / 2, w / 2);
      if (ctx.roundRect) ctx.roundRect(x1, yy, w, h, rad); else ctx.rect(x1, yy, w, h);
      ctx.fill();
      ctx.strokeStyle = isSel ? C.acc : rgba(col, 0.9); ctx.lineWidth = isSel ? 2 : 1; ctx.stroke();
    }
  }
  ctx.restore();
  /* 左侧轨道头（固定） */
  ctx.fillStyle = C.card; ctx.fillRect(0, RULER_H, LW, Math.max(0, H - RULER_H));
  ctx.save(); ctx.beginPath(); ctx.rect(0, RULER_H, LW, Math.max(0, H - RULER_H)); ctx.clip();
  for (let ti = 0; ti < nTracks; ti++){
    const info = model.tracks[ti], t = info.t; const y = laneY(ti, view);
    if (y + LH < RULER_H || y > H) continue;
    const sel = model.selectedTrack === ti;
    ctx.fillStyle = rgba(t.color || '#7c6cff', sel ? 0.2 : 0.08); ctx.fillRect(0, y, LW, LH);
    ctx.fillStyle = t.color || '#7c6cff'; ctx.fillRect(0, y, 4, LH);
    if (sel){ ctx.fillStyle = rgba(C.acc, 0.85); ctx.fillRect(4, y, 2, LH); }
    const cy = y + LH / 2;
    const name = String(t.name || '音轨');
    ctx.fillStyle = C.txt; ctx.font = '600 13px ui-sans-serif, system-ui, sans-serif'; ctx.textBaseline = 'middle';
    ctx.fillText(name, 14, cy - 8, LW - 86);
    const role = ROLES[t.role] || ROLES.custom;
    const roleName = t.kind === 'drum' ? '鼓组' : (role ? role.name : '音轨');
    ctx.font = '10px ui-monospace, monospace'; ctx.fillStyle = C.mut;
    ctx.fillText(roleName + ' · ' + (t.notes ? t.notes.length : 0) + ' 音', 14, cy + 10, LW - 20);
    const btns = trackButtonRects(view, ti);
    drawTrackToggle(ctx, btns.mute, 'M', !!t.mute, C.warn, C);
    drawTrackToggle(ctx, btns.solo, 'S', !!t.solo, C.good, C);
    ctx.strokeStyle = rgba('#ffffff', 0.07); ctx.beginPath(); ctx.moveTo(0, y + LH + LANE_GAP / 2); ctx.lineTo(LW, y + LH + LANE_GAP / 2); ctx.stroke();
  }
  ctx.restore();
  ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(LW - 0.5, RULER_H); ctx.lineTo(LW - 0.5, H); ctx.stroke();
  drawRuler(ctx, W, view, C);
  drawPlayhead(ctx, W, H, view, playTime, C, RULER_H, nTracks ? laneBottom : H);
  if (!nTracks){
    ctx.fillStyle = C.mut; ctx.font = '13px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('还没有音轨：用「AI 作曲」生成，或点上方 +旋律/+鼓组 添加', W / 2, H / 2); ctx.textAlign = 'left';
  }
  return contentH;
}

/* 钢琴卷帘 + 力度条 */
function drawPiano(ctx, W, H, model, view, C, playTime){
  const LW = leftWidth(view);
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
  /* 钢琴行：旋律轨按半音；鼓轨按 KIT 的 8 种打击乐器（不再显示 MIDI 音高/音名） */
  const rowH = pianoRowHeight(range);
  const isDrumRange = !!range.drum;
  const firstRow = Math.max(0, Math.floor(view.scrollY / rowH));
  const rowsVisible = Math.ceil((pianoH - RULER_H) / rowH) + 1;
  for (let r = firstRow; r <= Math.min(range.hi - range.lo, firstRow + rowsVisible); r++){
    const y = RULER_H + r * rowH - view.scrollY;
    if (isDrumRange){
      const kitIdx = Math.max(range.lo, Math.min(range.hi, range.lo + r));
      const kit = KIT[kitIdx] || KIT[0];
      const col = KIT_COLORS[kitIdx] || '#ff7ac8';
      ctx.fillStyle = (r % 2 === 0) ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.035)';
      ctx.fillRect(LW, y, Math.max(0, W - LW), rowH - 1);
      /* 左侧 = 打击乐器种类标签（与旧版鼓组行语义一致） */
      ctx.fillStyle = rgba(col, 0.14); ctx.fillRect(0, y, LW, rowH - 1);
      ctx.fillStyle = col; ctx.fillRect(0, y, 4, rowH - 1);
      ctx.strokeStyle = rgba(C.line, 0.9); ctx.beginPath(); ctx.moveTo(0, Math.round(y + rowH) - 0.5); ctx.lineTo(W, Math.round(y + rowH) - 0.5); ctx.stroke();
      ctx.fillStyle = C.txt; ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif'; ctx.textBaseline = 'middle';
      ctx.fillText((kit && kit.name) || '鼓', 14, y + rowH / 2);
      continue;
    }
    const pitch = range.hi - r;
    const black = !!BLACK_PC[((pitch % 12) + 12) % 12];
    ctx.fillStyle = black ? 'rgba(255,255,255,0.025)' : 'rgba(255,255,255,0.055)';
    ctx.fillRect(LW, y, Math.max(0, W - LW), rowH - 1);
    const isC = ((pitch % 12) + 12) % 12 === 0;
    /* 左侧钢琴键：白键亮、黑键暗；C 行更明显 */
    ctx.fillStyle = black ? rgba(C.txt, 0.045) : (isC ? rgba(C.txt, 0.16) : rgba(C.txt, 0.10));
    ctx.fillRect(0, y, LW, rowH - 1);
    if (black){ ctx.fillStyle = rgba(C.bg, 0.35); ctx.fillRect(LW - 22, y + 1, 22, rowH - 3); }
    ctx.strokeStyle = rgba(C.line, 0.8); ctx.beginPath(); ctx.moveTo(0, Math.round(y + rowH) - 0.5); ctx.lineTo(W, Math.round(y + rowH) - 0.5); ctx.stroke();
    if (isC){ ctx.strokeStyle = rgba(C.txt, 0.16); ctx.beginPath(); ctx.moveTo(0, Math.round(y + rowH) - 0.5); ctx.lineTo(LW, Math.round(y + rowH) - 0.5); ctx.stroke(); }
    ctx.fillStyle = black ? C.dim : (isC ? C.txt : C.mut);
    ctx.font = (isC ? '600 ' : '') + '11px ui-monospace, monospace'; ctx.textBaseline = 'middle';
    ctx.fillText(noteNameOf(pitch), 10, y + rowH / 2);
  }
  /* 内容区：网格与音符 */
  ctx.save(); ctx.beginPath(); ctx.rect(LW, RULER_H, Math.max(0, W - LW), Math.max(0, pianoH - RULER_H)); ctx.clip();
  drawTimeGrid(ctx, W, pianoH, view, C, RULER_H, pianoH);
  for (const n of info.notes){
    if (n.start > t1 || n.start + n.dur < t0) continue;
    const r = pianoNoteRect(n, range, view);
    if (!r) continue;
    if (r.x2 < LW || r.x1 > W || r.y > pianoH || r.y + r.h < RULER_H) continue;
    const col = t.kind === 'drum' ? drumColor(n.pitch) : (t.color || '#7c6cff');
    const isSel = view.selection && view.selection.has(n.id);
    const x1 = Math.max(LW, r.x1), x2 = Math.min(W, r.x2);
    const y = Math.round(r.y), h = Math.max(6, r.h), w = Math.max(2, x2 - x1), rad = Math.min(4, w / 2, h / 2);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x1, y, w, h, rad); else ctx.rect(x1, y, w, h);
    ctx.fillStyle = rgba(col, 0.42 + 0.52 * (+n.vel || 0.8)); ctx.fill();
    ctx.lineWidth = isSel ? 2 : 1; ctx.strokeStyle = isSel ? '#ffffff' : rgba(col, 0.95); ctx.stroke();
    if (isSel){ ctx.fillStyle = 'rgba(255,255,255,0.9)'; ctx.fillRect(x2 - 2, y, 2, h); }
  }
  if (view.marquee){
    const m = view.marquee; const x = Math.min(m.x0, m.x1), y = Math.min(m.y0, m.y1), w = Math.abs(m.x1 - m.x0), h = Math.abs(m.y1 - m.y0);
    ctx.fillStyle = rgba(C.acc, 0.12); ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = rgba(C.acc, 0.7); ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  }
  ctx.restore();
  ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(LW - 0.5, RULER_H); ctx.lineTo(LW - 0.5, pianoH); ctx.stroke();
  /* 力度条（固定在底部） */
  ctx.fillStyle = C.card; ctx.fillRect(0, velTop, W, VEL_H);
  ctx.strokeStyle = C.line; ctx.beginPath(); ctx.moveTo(0, velTop + 0.5); ctx.lineTo(W, velTop + 0.5); ctx.stroke();
  ctx.fillStyle = C.mut; ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.fillText('力度', 12, velTop + 16);
  ctx.save(); ctx.beginPath(); ctx.rect(LW, velTop + 5, Math.max(0, W - LW), VEL_H - 10); ctx.clip();
  for (const n of info.notes){
    if (n.start > t1 || n.start < t0) continue;
    const r = velocityBarRect(n, view, H);
    const isSel = view.selection && view.selection.has(n.id);
    ctx.fillStyle = isSel ? C.acc : rgba(t.color || '#7c6cff', 0.85);
    ctx.fillRect(Math.round(r.x), Math.round(r.y), r.w, Math.max(1, r.h));
    if (isSel){ ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1; ctx.strokeRect(Math.round(r.x) - 0.5, Math.round(r.y) - 0.5, r.w + 1, r.h + 1); }
  }
  ctx.restore();
  drawRuler(ctx, W, view, C);
  drawPlayhead(ctx, W, H - VEL_H, view, playTime, C, RULER_H, H - VEL_H);
  return (range.hi - range.lo + 1) * rowH + 32 + VEL_H;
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
/* 静态层：不含播放头（播放时缓存；只在工程/视图/选择变化时重绘）。 */
export function drawDawStatic(canvas, model, view, W, H, dpr){
  const w = Math.max(1, Math.floor(W || 1)), h = Math.max(1, Math.floor(H || 1));
  const ratio = Math.max(1, Math.min(3, +dpr || 1));
  const bw = Math.round(w * ratio), bh = Math.round(h * ratio);
  if (canvas.width !== bw || canvas.height !== bh){ canvas.width = bw; canvas.height = bh; }
  const ctx = canvas.getContext('2d'); if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const C = colors();
  ctx.fillStyle = C.bg; ctx.fillRect(0, 0, w, h);
  if (view.mode === 'arrange') drawArrange(ctx, w, h, model, view, C, -1);
  else drawPiano(ctx, w, h, model, view, C, -1);
}
/* 播放中每帧只做：贴静态层 + 画播放头。 */
export function drawDawPlayhead(canvas, staticCanvas, view, playTime){
  const W = Math.max(1, Math.floor(canvas.clientWidth || 0)), H = Math.max(1, Math.floor(canvas.clientHeight || 0));
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const bw = Math.round(W * dpr), bh = Math.round(H * dpr);
  if (canvas.width !== bw || canvas.height !== bh){ canvas.width = bw; canvas.height = bh; }
  const ctx = canvas.getContext('2d'); if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (staticCanvas && staticCanvas.width && staticCanvas.height) ctx.drawImage(staticCanvas, 0, 0, canvas.width, canvas.height);
  else { ctx.fillStyle = '#0b0d10'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const C = colors();
  const y1 = view.mode === 'piano' ? H - VEL_H : H;
  drawPlayhead(ctx, W, H, view, +playTime || 0, C, RULER_H, y1);
}
export function velocityFromY(y, canvasH){
  const top = canvasH - VEL_H + 12, bottom = canvasH - 12;
  return Math.max(0.02, Math.min(1, (bottom - y) / Math.max(1, bottom - top)));
}