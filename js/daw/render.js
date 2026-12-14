/* [daw/render.js] Canvas 绘制与几何：秒标尺、轨/行、音符条、选区、播放头。只画可见范围。 */
import { KIT_COLORS } from '../audio/drum.js';

export const LABW = 132;
export const RULER_H = 26;

export function rgba(color, a){
  const c = String(color || '').trim();
  let m = /^#([0-9a-f]{3})$/i.exec(c);
  if (m){ const s = m[1]; return 'rgba(' + parseInt(s[0]+s[0],16) + ',' + parseInt(s[1]+s[1],16) + ',' + parseInt(s[2]+s[2],16) + ',' + a + ')'; }
  m = /^#([0-9a-f]{6})$/i.exec(c);
  if (m){ const v = m[1]; return 'rgba(' + parseInt(v.slice(0,2),16) + ',' + parseInt(v.slice(2,4),16) + ',' + parseInt(v.slice(4,6),16) + ',' + a + ')'; }
  return 'rgba(124,108,255,' + a + ')';
}
export function fmtTime(sec){
  const s = Math.max(0, +sec || 0);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  const ss = r < 10 ? '0' + r.toFixed(1) : r.toFixed(1);
  return m + ':' + ss;
}
export function fmtTimeShort(sec){
  const s = Math.max(0, +sec || 0);
  const m = Math.floor(s / 60);
  const r = Math.round(s - m * 60);
  return m + ':' + (r < 10 ? '0' + r : r);
}

export function rowY(track, row, scrollY){ return RULER_H + track.top + track.headerH + row * track.rowH - scrollY; }
export function headerY(track, scrollY){ return RULER_H + track.top - scrollY; }
export function trackAtY(model, y, scrollY){
  const cy = y - RULER_H + scrollY;
  for (const tr of model.tracks){
    if (cy >= tr.top && cy < tr.top + tr.groupH){
      if (cy < tr.top + tr.headerH) return { track: tr, row: -1, header: true };
      const row = Math.max(0, Math.min(tr.rows - 1, Math.floor((cy - tr.top - tr.headerH) / tr.rowH)));
      return { track: tr, row, header: false };
    }
  }
  return null;
}
export function xToTime(x, view){ return (x - LABW + view.scrollX) / Math.max(1e-6, view.pps); }
export function timeToX(t, view){ return LABW + t * view.pps - view.scrollX; }
export function noteRect(ev, model, view){
  const tr = model.tracks[ev.ti];
  if (!tr) return null;
  const x1 = timeToX(ev.start, view);
  const x2 = x1 + Math.max(2, ev.dur * view.pps);
  const y = rowY(tr, ev.row, view.scrollY);
  return { x1, x2, y, h: Math.max(6, tr.rowH - 4), w: x2 - x1 };
}
export function hitTestNote(model, view, x, y){
  let best = null;
  for (let i = model.events.length - 1; i >= 0; i--){
    const ev = model.events[i];
    const r = noteRect(ev, model, view);
    if (!r) continue;
    if (x >= r.x1 - 3 && x <= r.x2 + 4 && y >= r.y - 3 && y <= r.y + r.h + 3){
      const edge = x >= r.x2 - 6;
      const score = Math.abs(x - (r.x1 + r.x2) / 2);
      if (!best || score < best.score) best = { ev, edge, score };
    }
  }
  return best ? { ev: best.ev, edge: best.edge } : null;
}

function tickStep(pps){
  const steps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  for (const s of steps){ if (s * pps >= 64) return s; }
  return 600;
}

export function drawDaw(canvas, model, view, opts){
  const o = opts || {};
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const W = Math.max(1, Math.floor(canvas.clientWidth || 0));
  const H = Math.max(1, Math.floor(canvas.clientHeight || 0));
  const bw = Math.round(W * dpr), bh = Math.round(H * dpr);
  if (canvas.width !== bw || canvas.height !== bh){ canvas.width = bw; canvas.height = bh; }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const cs = getComputedStyle(document.documentElement);
  const cv = (n, f) => (cs.getPropertyValue(n) || '').trim() || f;
  const bg = cv('--bg0', '#0b0d10');
  const card = cv('--card', '#14171c');
  const txt = cv('--txt', '#e8edf5');
  const mut = cv('--mut', '#8a94a6');
  const dim = cv('--dim', '#5f6978');
  const line = cv('--line', '#222831');
  const acc = cv('--acc', '#7c6cff');
  const P = view.pps;
  const scrollX = view.scrollX, scrollY = view.scrollY;
  const contentX = LABW, contentW = Math.max(1, W - LABW);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const timeX = t => LABW + t * P - scrollX;
  const t0 = Math.max(0, (scrollX - 80) / P);
  const t1 = (scrollX + contentW + 80) / P;

  /* ---- 内容区（轨/行/音符） ---- */
  ctx.save();
  ctx.beginPath(); ctx.rect(contentX, RULER_H, contentW, Math.max(0, H - RULER_H)); ctx.clip();
  for (const tr of model.tracks){
    const hy = headerY(tr, scrollY);
    const bodyH = tr.bodyH;
    const y0 = hy + tr.headerH;
    if (y0 > H || y0 + bodyH < RULER_H) continue;
    ctx.fillStyle = rgba(tr.t.color || '#7c6cff', 0.055);
    ctx.fillRect(contentX, hy, contentW, tr.groupH);
    ctx.fillStyle = rgba(tr.t.color || '#7c6cff', 0.14);
    ctx.fillRect(contentX, hy, contentW, tr.headerH - 1);
    /* 行底色/分隔 */
    for (let r = 0; r < tr.rows; r++){
      const ry = y0 + r * tr.rowH;
      if (ry > H || ry + tr.rowH < RULER_H) continue;
      if (r % 2 === 0){ ctx.fillStyle = 'rgba(255,255,255,0.018)'; ctx.fillRect(contentX, ry, contentW, tr.rowH); }
      ctx.fillStyle = rgba(line === 'transparent' ? '#222831' : line, 0.55);
      ctx.fillRect(contentX, ry + tr.rowH - 1, contentW, 1);
    }
    ctx.strokeStyle = rgba('#ffffff', 0.08);
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(contentX, hy + tr.groupH - 1); ctx.lineTo(W, hy + tr.groupH - 1); ctx.stroke();
  }

  /* 时间网格与刻度（贯穿内容） */
  const major = tickStep(P);
  const minor = major / 5;
  ctx.save();
  for (let t = Math.max(0, Math.floor(t0 / minor) * minor); t <= t1; t += minor){
    const x = timeX(t);
    if (x < contentX - 1 || x > W + 1) continue;
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    ctx.strokeStyle = isMajor ? rgba('#ffffff', 0.12) : rgba('#ffffff', 0.035);
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, RULER_H); ctx.lineTo(Math.round(x) + 0.5, H); ctx.stroke();
  }
  ctx.restore();

  /* 音符条 */
  const sel = view.selection || new Set();
  for (const ev of model.events){
    const tr = model.tracks[ev.ti];
    if (!tr) continue;
    const r = noteRect(ev, model, view);
    if (!r) continue;
    if (r.x2 < contentX || r.x1 > W || r.y > H || r.y + r.h < RULER_H) continue;
    const col = tr.t.kind === 'drum' ? (KIT_COLORS[ev.row] || tr.t.color) : (tr.t.color || '#7c6cff');
    const isSel = sel.has(ev.key);
    const x1 = Math.max(contentX, r.x1), x2 = Math.min(W, r.x2);
    const y = Math.round(r.y), h = Math.max(5, r.h);
    const w = Math.max(2, x2 - x1);
    const radius = Math.min(4, w / 2, h / 2);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x1, y, w, h, radius);
    else ctx.rect(x1, y, w, h);
    ctx.fillStyle = rgba(col, 0.36 + 0.5 * (ev.vel == null ? 0.8 : ev.vel));
    ctx.fill();
    ctx.lineWidth = isSel ? 2 : 1;
    ctx.strokeStyle = isSel ? '#ffffff' : rgba(col, 0.9);
    ctx.stroke();
    if (isSel){
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillRect(x2 - 2, y, 2, h);
    }
  }

  /* 框选矩形 */
  if (view.marquee){
    const m = view.marquee;
    const x = Math.min(m.x0, m.x1), y = Math.min(m.y0, m.y1);
    const w = Math.abs(m.x1 - m.x0), h = Math.abs(m.y1 - m.y0);
    ctx.fillStyle = rgba(acc, 0.12);
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = rgba(acc, 0.7);
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  }

  /* 播放头 */
  const pt = o.playTime != null ? o.playTime : 0;
  const px = timeX(pt);
  if (px >= contentX && px <= W){
    ctx.strokeStyle = rgba(acc, 0.95);
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(Math.round(px) + 0.5, RULER_H); ctx.lineTo(Math.round(px) + 0.5, H); ctx.stroke();
    ctx.fillStyle = acc;
    ctx.beginPath(); ctx.moveTo(px - 5, RULER_H); ctx.lineTo(px + 5, RULER_H); ctx.lineTo(px, RULER_H + 7); ctx.closePath(); ctx.fill();
  }
  ctx.restore();

  /* ---- 左侧标签列（固定） ---- */
  ctx.fillStyle = card;
  ctx.fillRect(0, 0, LABW, H);
  ctx.strokeStyle = line;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(LABW - 0.5, 0); ctx.lineTo(LABW - 0.5, H); ctx.stroke();
  ctx.save();
  ctx.beginPath(); ctx.rect(0, RULER_H, LABW, Math.max(0, H - RULER_H)); ctx.clip();
  for (const tr of model.tracks){
    const hy = headerY(tr, scrollY);
    if (hy + tr.groupH < RULER_H || hy > H) continue;
    ctx.fillStyle = rgba(tr.t.color || '#7c6cff', 0.13);
    ctx.fillRect(0, hy, LABW, tr.headerH);
    ctx.fillStyle = tr.t.color || '#7c6cff';
    ctx.fillRect(0, hy, 3, tr.headerH);
    ctx.fillStyle = txt;
    ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(tr.t.name || '音轨'), 10, hy + tr.headerH / 2, LABW - 16);
    if (tr.t.mute){ ctx.fillStyle = dim; ctx.fillText('M', LABW - 18, hy + tr.headerH / 2); }
    if (tr.t.solo){ ctx.fillStyle = acc; ctx.fillText('S', LABW - 34, hy + tr.headerH / 2); }
    ctx.fillStyle = rgba('#ffffff', 0.07);
    ctx.fillRect(0, hy + tr.groupH - 1, LABW, 1);
    ctx.font = '11px ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    const y0 = hy + tr.headerH;
    for (let r = 0; r < tr.rows; r++){
      const ry = y0 + r * tr.rowH;
      if (ry + tr.rowH < RULER_H || ry > H) continue;
      ctx.fillStyle = (tr.t.kind === 'drum' ? KIT_COLORS[r] : mut);
      ctx.fillText(tr.labels[r] || '', 12, ry + tr.rowH / 2);
    }
  }
  ctx.restore();

  /* ---- 顶部秒标尺 ---- */
  ctx.fillStyle = card;
  ctx.fillRect(0, 0, W, RULER_H);
  ctx.save();
  ctx.beginPath(); ctx.rect(LABW, 0, Math.max(0, W - LABW), RULER_H); ctx.clip();
  ctx.fillStyle = mut;
  ctx.font = '11px ui-monospace, monospace';
  ctx.textBaseline = 'middle';
  for (let t = Math.max(0, Math.floor(t0 / major) * major); t <= t1; t += major){
    const x = timeX(t);
    if (x < LABW - 2 || x > W + 2) continue;
    ctx.strokeStyle = rgba('#ffffff', 0.25);
    ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, RULER_H - 6); ctx.lineTo(Math.round(x) + 0.5, RULER_H); ctx.stroke();
    ctx.fillStyle = mut;
    ctx.fillText(major < 1 ? fmtTime(t) : fmtTimeShort(t), x + 4, RULER_H / 2);
  }
  ctx.restore();
  ctx.fillStyle = card;
  ctx.fillRect(0, 0, LABW, RULER_H);
  ctx.fillStyle = mut;
  ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText('时间（秒）', 12, RULER_H / 2);
  ctx.strokeStyle = line;
  ctx.beginPath(); ctx.moveTo(0, RULER_H - 0.5); ctx.lineTo(W, RULER_H - 0.5); ctx.stroke();
}
