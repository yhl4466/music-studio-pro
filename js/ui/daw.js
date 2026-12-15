/* [ui/daw.js] 新版 DAW 装配：编排/钢琴卷帘/力度条、轨道管理、缩放/跟随、hooks.view。 */
import { proj } from '../core/state.js';
import { hooks, clamp, toast } from '../core/util.js';
import { newNote, newDawTrack, ensureProjectDuration, drumKitIndexForMidi } from '../core/daw-state.js';
import { Play, rebuildEvents, seekToTime } from '../audio/engine.js';
import { followOn, setFollowOn, updatePos } from './seek.js';
import { beginEdit, commitEdit, markDirtyUI } from '../io/project.js';
import { buildDawModel, pianoRange, midiName, snapTime, beatSec } from '../daw/model.js';
import { drawDawStatic, drawDawPlayhead, leftWidth, RULER_H, LANE_GAP, VEL_H, pianoRowHeight, laneHeight } from '../daw/render.js';
import { bindDawInteractions } from '../daw/interact.js';

let inited = false, els = null, interact = null, model = null;
let staticCanvas = null;
const view = {
  mode: 'arrange', pps: 60, scrollX: 0, scrollY: 0, selection: new Set(), snap: 'off',
  marquee: null, curTime: 0, fitted: false, clipboard: [],
  headerW: null, keyW: null,   // 左侧轨道头 / 钢琴键盘宽度（拖动分隔条调整；null = 默认）
  laneH: null,                 // 编排泳道高度（updateSpacer 按画布高度/轨道数自适应）
};
function updateTabUI(){
  if (!els) return;
  els.tabArrange.classList.toggle('on', view.mode === 'arrange');
  els.tabPiano.classList.toggle('on', view.mode === 'piano');
  els.tabArrange.setAttribute('aria-selected', view.mode === 'arrange' ? 'true' : 'false');
  els.tabPiano.setAttribute('aria-selected', view.mode === 'piano' ? 'true' : 'false');
}
function contentHeight(){
  if (!model) return 300;
  if (view.mode === 'arrange') return model.tracks.length * (laneHeight(view) + LANE_GAP) + 24;
  const info = model.tracks[model.selectedTrack];
  if (!info) return 300;
  const r = pianoRange(info.t);
  return (r.hi - r.lo + 1) * pianoRowHeight(r) + 32 + VEL_H;
}
function updateSpacer(){
  if (!els || !model) return;
  const st = Math.max(1, els.stage.clientWidth), sh = Math.max(1, els.stage.clientHeight);
  if (view.mode === 'arrange'){
    const n = Math.max(1, model.tracks.length);
    const fit = Math.floor((Math.max(240, sh) - RULER_H - 24 - (n - 1) * LANE_GAP) / n);
    view.laneH = clamp(fit, 96, 220);
  }
  const cw = leftWidth(view) + Math.max(8, model.duration) * view.pps + 80;
  const ch = Math.max(sh, contentHeight());
  els.spacer.style.width = Math.max(st, cw) + 'px';
  els.spacer.style.height = ch + 'px';
  const maxX = Math.max(0, cw - st), maxY = Math.max(0, ch - sh);
  if (els.scroll.scrollLeft > maxX) els.scroll.scrollLeft = maxX;
  if (els.scroll.scrollTop > maxY) els.scroll.scrollTop = maxY;
  view.scrollX = els.scroll.scrollLeft; view.scrollY = els.scroll.scrollTop;
}
function draw(){
  if (!els || !model) return;
  try{
    const W = Math.max(1, Math.floor(els.canvas.clientWidth || 0)), H = Math.max(1, Math.floor(els.canvas.clientHeight || 0));
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    if (!staticCanvas) staticCanvas = document.createElement('canvas');
    drawDawStatic(staticCanvas, model, view, W, H, dpr);
    drawDawPlayhead(els.canvas, staticCanvas, view, view.curTime);
  }catch(e){ console.error('[daw] draw', e); }
}
/* 播放/拖动播放头时只重贴静态层 + 重画播放头；不重新遍历几千个音符 */
function drawTimeOnly(){
  if (!els || !model) return;
  const W = Math.max(1, Math.floor(els.canvas.clientWidth || 0)), H = Math.max(1, Math.floor(els.canvas.clientHeight || 0));
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  if (!staticCanvas || staticCanvas.width !== Math.round(W * dpr) || staticCanvas.height !== Math.round(H * dpr)){ draw(); return; }
  try{ drawDawPlayhead(els.canvas, staticCanvas, view, view.curTime); }catch(e){}
}
function fit(){
  if (!els || !model) return;
  const w = Math.max(240, (els.stage.clientWidth || 800) - leftWidth(view) - 24);
  const dur = Math.max(8, model.duration || 8);
  view.pps = clamp(w / dur, 2, 800);
  els.scroll.scrollLeft = 0; view.scrollX = 0;
  updateSpacer(); draw(); updateZoomLabel();
}
function updateZoomLabel(){ if (els && els.zoomPct) els.zoomPct.textContent = Math.round(view.pps) + ' px/s'; }
function zoomAt(factor, t){
  if (!els || !model) return;
  const LW = leftWidth(view);
  const anchorX = LW + (+t || 0) * view.pps - els.scroll.scrollLeft;
  view.pps = clamp(view.pps * factor, 2, 2400);
  els.scroll.scrollLeft = Math.max(0, LW + (+t || 0) * view.pps - anchorX);
  view.scrollX = els.scroll.scrollLeft;
  updateSpacer(); draw(); updateZoomLabel();
}
function updateTrackSelect(){
  if (!els || !els.trackSel) return;
  const cur = proj.sel;
  if (!model || !model.tracks.length){ els.trackSel.innerHTML = '<option value="-1">（无轨道）</option>'; els.trackSel.disabled = true; return; }
  els.trackSel.disabled = false;
  els.trackSel.innerHTML = model.tracks.map(info => '<option value="' + info.ti + '"' + (info.ti === (cur >= 0 ? cur : 0) ? ' selected' : '') + '>' + String(info.t.name || '音轨').replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])) + '</option>').join('');
  if (cur < 0 || cur >= model.tracks.length){ proj.sel = model.tracks.length ? 0 : -1; }
}
function updateInfo(){
  if (!els || !els.info) return;
  if (!model) return;
  const sel = view.selection;
  const evs = model.events.filter(e => sel.has(e.note.id));
  if (evs.length){
    const e = evs[0], drum = e.track.kind === 'drum';
    els.info.textContent = (evs.length > 1 ? '选中 ' + evs.length + ' 个 · ' : '') + '起点 ' + e.start.toFixed(3) + 's · 时值 ' + e.dur.toFixed(3) + 's · ' + midiName(e.pitch, drum);
  } else {
    const info = model.tracks[model.selectedTrack];
    const name = info ? info.t.name || '音轨' : '无轨道';
    els.info.textContent = (info ? name + ' · ' + info.notes.length + ' 音' : name) + ' · 总长 ' + (proj.duration || 0).toFixed(1) + 's';
  }
}
function centerPianoOnNotes(){
  if (view.mode !== 'piano' || !model || !els) return;
  const info = model.tracks[model.selectedTrack]; if (!info) return;
  const r = pianoRange(info.t);
  const notes = info.t.notes || [];
  const rowH = pianoRowHeight(r);
  let rowIdx;
  if (r.drum){
    let idx = notes.length ? notes.reduce((a, n) => a + drumKitIndexForMidi(n.pitch), 0) / notes.length : (r.lo + r.hi) / 2;
    rowIdx = Math.max(0, Math.min(r.hi - r.lo, idx - r.lo));
  } else {
    let pitch = (r.lo + r.hi) / 2;
    if (notes.length){ let sum = 0; for (const n of notes) sum += (+n.pitch || 60); pitch = sum / notes.length; }
    rowIdx = Math.max(0, Math.min(r.hi - r.lo, r.hi - pitch));
  }
  const pv = Math.max(80, (els.stage.clientHeight || 600) - RULER_H - VEL_H);
  const rows = r.hi - r.lo + 1;
  const maxScroll = Math.max(0, rows * rowH - pv);
  els.scroll.scrollTop = clamp(rowIdx * rowH + rowH / 2 - pv / 2, 0, maxScroll);
  view.scrollY = els.scroll.scrollTop;
}
function refresh(full){
  if (!inited) return;
  if (!proj || !proj.tracks) return;
  ensureProjectDuration(proj, 0);
  rebuildEvents();
  model = buildDawModel();
  if (interact) interact.pruneSelection(model);
  if (proj.sel < 0 || proj.sel >= proj.tracks.length) proj.sel = model.tracks.length ? 0 : -1;
  model.selectedTrack = (proj.sel >= 0 && proj.sel < model.tracks.length) ? proj.sel : -1;
  if (els.empty) els.empty.hidden = !!(proj.tracks && proj.tracks.length);
  if (els.trackSel) els.trackSel.style.display = (proj.tracks && proj.tracks.length) ? '' : 'none';
  updateTrackSelect();
  if (!view.fitted && els.stage && els.stage.clientWidth > 0){ view.fitted = true; fit(); }
  else { updateSpacer(); draw(); }
  updateInfo(); updateTabUI(); updateZoomLabel();
  if (els.follow) els.follow.checked = !!followOn;
  try{ updatePos(Play.time || 0) }catch(e){}
}
function onTime(t){
  view.curTime = Math.max(0, +t || 0);
  let scrolled = false;
  if (followOn && els && model){
    const w = Math.max(1, (els.stage.clientWidth || 0) - leftWidth(view));
    if (w > 40){
      const rel = (view.curTime * view.pps - els.scroll.scrollLeft) / w;
      if (rel > 0.88 || rel < 0){ els.scroll.scrollLeft = Math.max(0, view.curTime * view.pps - w * 0.12); view.scrollX = els.scroll.scrollLeft; scrolled = true; }
    }
  }
  if (scrolled) draw(); else drawTimeOnly();
}
function addNote(track, start, dur, pitch, vel){
  if (!track) return null;
  const n = newNote({ start, dur, pitch, vel });
  if (!Array.isArray(track.notes)) track.notes = [];
  track.notes.push(n);
  track.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return n;
}
function selectTrack(ti){
  if (!model || ti < 0 || ti >= model.tracks.length) return;
  proj.sel = ti;
  model.selectedTrack = ti;
  updateTrackSelect();
  if (view.mode === 'piano') centerPianoOnNotes();
  try{ hooks.inspector?.render?.(); }catch(e){}
  refresh();
}
function setMode(m){
  const next = m === 'piano' ? 'piano' : 'arrange';
  if (view.mode === next) return;
  view.mode = next; view.scrollY = 0; view.selection.clear(); view.marquee = null;
  if (els.scroll) els.scroll.scrollTop = 0;
  updateTabUI(); updateSpacer();
  if (next === 'piano'){ centerPianoOnNotes(); updateSpacer(); }
  draw(); updateInfo();
}
function addTrack(kind){
  beginEdit();
  const role = kind === 'drum' ? 'drum' : 'lead';
  const t = newDawTrack(kind === 'drum' ? 'drum' : 'mel', role, { name: kind === 'drum' ? '鼓组' : '主旋律' });
  proj.tracks.push(t); proj.sel = proj.tracks.length - 1;
  commitEdit(); markDirtyUI(); refresh();
  try{ hooks.inspector?.render?.(); }catch(e){}
  toast(kind === 'drum' ? '已添加鼓轨' : '已添加旋律轨', 'ok');
}
function delTrack(){
  if (!model || proj.sel < 0 || !proj.tracks[proj.sel]) return;
  beginEdit();
  const name = proj.tracks[proj.sel].name || '音轨';
  proj.tracks.splice(proj.sel, 1);
  proj.sel = Math.min(proj.sel, proj.tracks.length - 1);
  commitEdit(); markDirtyUI(); refresh();
  try{ hooks.inspector?.render?.(); }catch(e){}
  toast('已删除「' + name + '」', 'ok');
}
function quantize(){
  if (!model) return;
  const grid = view.snap === 'off' ? 0.25 : view.snap;
  const sel = view.selection; const evs = model.events.filter(e => sel.has(e.note.id));
  const target = evs.length ? evs : model.events.filter(e => e.ti === model.selectedTrack);
  if (!target.length) return;
  beginEdit();
  for (const ev of target) ev.note.start = Math.max(0, snapTime(ev.note.start, grid));
  commitEdit(); markDirtyUI(); refresh();
}
function transpose(semi){
  if (!model) return;
  const sel = view.selection; let evs = model.events.filter(e => sel.has(e.note.id));
  if (!evs.length) evs = model.events.filter(e => e.ti === model.selectedTrack);
  if (!evs.length) return;
  beginEdit();
  for (const ev of evs) ev.note.pitch = clamp(Math.round(ev.note.pitch) + semi, 0, 127);
  commitEdit(); markDirtyUI(); refresh();
}

export function initDaw(){
  if (inited) return;
  els = {
    pane: document.getElementById('dawPane'), stage: document.getElementById('dawStage'),
    scroll: document.getElementById('dawScroll'), spacer: document.getElementById('dawSpacer'),
    canvas: document.getElementById('dawCanvas'), empty: document.getElementById('dawEmpty'),
    info: document.getElementById('dawInfo'), zoomPct: document.getElementById('dawZoomPct'),
    follow: document.getElementById('dawFollow'), trackSel: document.getElementById('dawTrackSel'),
    tabArrange: document.getElementById('dawViewArrange'), tabPiano: document.getElementById('dawViewPiano'),
    snap: document.getElementById('dawSnap'),
  };
  if (!els.pane || !els.stage || !els.canvas || !els.scroll) return;
  inited = true;
  try{ const s = localStorage.getItem('mpDawSnap'); if (els.snap && s && els.snap.querySelector('option[value="' + s + '"]')) els.snap.value = s; }catch(e){}
  try{
    const hw = +localStorage.getItem('mpDawHeaderW'); if (isFinite(hw) && hw) view.headerW = clamp(hw, 132, 340);
    const kw = +localStorage.getItem('mpDawKeyW'); if (isFinite(kw) && kw) view.keyW = clamp(kw, 60, 220);
  }catch(e){}
  view.snap = els.snap ? els.snap.value : 'off';
  updateTabUI();
  hooks.view = {
    active: () => true,
    refresh: () => refresh(true),
    onTime: (t) => onTime(t),
    zoomBy: (f) => zoomAt(f, view.curTime),
    fit: () => fit(),
    syncFollow: () => { if (els && els.follow) els.follow.checked = !!followOn; },
  };
  interact = bindDawInteractions({
    scrollEl: els.scroll, canvas: els.canvas, view,
    getModel: () => model, redraw: draw, refresh: () => refresh(true),
    isActive: () => inited,
    seekToTime: (t) => seekToTime(t),
    getPlayTime: () => (Play && Play.playing) ? Play.time : view.curTime,
    selectTrack, updateInfo, zoomAt, setMode, addNote,
    clipboard: view.clipboard,
    layout: () => { updateSpacer(); draw(); },
    saveLayout: () => { try{ localStorage.setItem('mpDawHeaderW', String(view.headerW || '')); localStorage.setItem('mpDawKeyW', String(view.keyW || '')); }catch(e){} },
  });
  if (els.tabArrange) els.tabArrange.onclick = () => setMode('arrange');
  if (els.tabPiano) els.tabPiano.onclick = () => setMode('piano');
  if (els.trackSel) els.trackSel.onchange = () => selectTrack(+els.trackSel.value);
  document.getElementById('dawAddMel')?.addEventListener('click', () => addTrack('mel'));
  document.getElementById('dawAddDrum')?.addEventListener('click', () => addTrack('drum'));
  document.getElementById('dawDelTrack')?.addEventListener('click', delTrack);
  document.getElementById('dawQuant')?.addEventListener('click', quantize);
  document.getElementById('dawTransUp')?.addEventListener('click', () => transpose(1));
  document.getElementById('dawTransDown')?.addEventListener('click', () => transpose(-1));
  document.getElementById('dawZoomIn')?.addEventListener('click', () => zoomAt(1.25, view.curTime));
  document.getElementById('dawZoomOut')?.addEventListener('click', () => zoomAt(0.8, view.curTime));
  document.getElementById('dawZoomFit')?.addEventListener('click', fit);
  if (els.snap) els.snap.onchange = () => { view.snap = els.snap.value; try{ localStorage.setItem('mpDawSnap', view.snap) }catch(e){}; updateInfo(); };
  if (els.follow) els.follow.onchange = () => setFollowOn(!!els.follow.checked);
  els.scroll.addEventListener('scroll', () => {
    view.scrollX = els.scroll.scrollLeft; view.scrollY = els.scroll.scrollTop; draw();
  }, { passive: true });
  window.addEventListener('resize', () => { if (inited){ updateSpacer(); draw(); } });
  try{
    if (typeof ResizeObserver === 'function'){
      const ro = new ResizeObserver(() => { if (inited){ updateSpacer(); draw(); } });
      ro.observe(els.stage);
    }
  }catch(e){}
  /* 切主题后静态层需要按新主题重绘（播放中新增的缓存不会每帧刷新颜色） */
  try{
    if (typeof MutationObserver === 'function'){
      new MutationObserver(() => { if (inited) draw(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }
  }catch(e){}
  requestAnimationFrame(() => { try{ refresh(true) }catch(e){} });
}

export function refreshDaw(){ refresh(true); }
export { view as dawView };
export function isDawActive(){ return true; }
export { quantize, transpose, addTrack, delTrack };
