/* [ui/daw.js] 新版时间轴装配：视图切换、Canvas、滚动/缩放/跟随、hooks.view 注册。
   旧网格编辑器（js/ui/timeline.js）保留；默认进入本模块。 */
import { proj, stepDurNow, SPB, ensurePatSizes } from '../core/state.js';
import { hooks, clamp } from '../core/util.js';
import { Play, rebuildEvents } from '../audio/engine.js';
import { followOn, setFollowOn, seekToStep, updatePos } from './seek.js';
import { structural } from './timeline.js';
import { buildDawModel, stepToTime, midiName } from '../daw/model.js';
import { drawDaw, LABW, RULER_H, fmtTime, timeToX, xToTime } from '../daw/render.js';
import { bindDawInteractions } from '../daw/interact.js';

const DEFAULT_PPS = 32;
let inited = false;
let mode = 'daw';
let model = null;
let els = null;
let interact = null;
const view = {
  pps: DEFAULT_PPS, scrollX: 0, scrollY: 0, selection: new Set(), snap: false,
  marquee: null, curStep: 0, fitted: false, clipboard: [],
};

function applyBodyMode(m){
  document.body.classList.toggle('view-daw', m === 'daw');
  document.body.classList.toggle('view-grid', m !== 'daw');
}
function updateToggleLabel(){
  if (els && els.viewToggle) els.viewToggle.textContent = (mode === 'daw' ? '切换旧版网格' : '切换到新版时间线');
}
function stepNow(){
  if (Play.playing && Play.uiStep != null && Play.uiStep >= 0) return Play.uiStep;
  if (view.curStep != null) return view.curStep;
  return Play.step || 0;
}
function playheadSec(){ return stepToTime(stepNow()); }

function setPps(pps){
  view.pps = clamp(+pps || DEFAULT_PPS, 2, 2400);
  if (els && els.zoomPct) els.zoomPct.textContent = Math.round(view.pps) + ' px/s';
}
function updateSpacer(){
  if (!els || !model) return;
  const st = els.stage.clientWidth || 1;
  const sh = els.stage.clientHeight || 1;
  const contentW = LABW + Math.max(0, model.duration) * view.pps + 60;
  const contentH = RULER_H + model.contentH + 24;
  els.spacer.style.width = Math.max(st, contentW) + 'px';
  els.spacer.style.height = Math.max(sh, contentH) + 'px';
  const maxX = Math.max(0, contentW - st);
  const maxY = Math.max(0, contentH - sh);
  if (els.scroll.scrollLeft > maxX) els.scroll.scrollLeft = maxX;
  if (els.scroll.scrollTop > maxY) els.scroll.scrollTop = maxY;
  view.scrollX = els.scroll.scrollLeft;
  view.scrollY = els.scroll.scrollTop;
}
function fit(){
  if (!els || !model) return;
  const w = Math.max(240, (els.stage.clientWidth || 800) - LABW - 24);
  const dur = Math.max(8, model.duration || 8);
  setPps(clamp(w / dur, 1.5, 400));
  els.scroll.scrollLeft = 0;
  view.scrollX = 0;
  updateSpacer();
  draw();
}
function zoomAt(factor, t){
  if (!els || !model) return;
  const anchorX = timeToX(t, view);
  setPps(view.pps * factor);
  els.scroll.scrollLeft = Math.max(0, LABW + t * view.pps - anchorX);
  view.scrollX = els.scroll.scrollLeft;
  updateSpacer();
  draw();
}
function draw(){
  if (!els || mode !== 'daw') return;
  if (!model) model = buildDawModel();
  try{ drawDaw(els.canvas, model, view, { playTime: playheadSec() }); }catch(e){}
}
function followIfNeeded(step){
  if (!els || !followOn || mode !== 'daw') return;
  const t = stepToTime(step);
  const w = Math.max(1, (els.stage.clientWidth || 0) - LABW);
  if (w < 40) return;
  const rel = (t * view.pps - els.scroll.scrollLeft) / w;
  if (rel > 0.88 || rel < 0){
    els.scroll.scrollLeft = Math.max(0, t * view.pps - w * 0.12);
    view.scrollX = els.scroll.scrollLeft;
  }
}
function updateInfo(){
  if (!els || !els.info) return;
  try{
    if (!model) model = buildDawModel();
    const sel = view.selection || new Set();
    const evs = (model.events || []).filter(e => sel.has(e.key));
    if (evs.length){
      const e = evs[0];
      const pitch = proj.tracks[e.ti] && proj.tracks[e.ti].kind === 'drum' ? (els && '鼓点') : midiName(e.midi);
      els.info.textContent = (evs.length > 1 ? '选中 ' + evs.length + ' 个 · ' : '选中 1 个 · ') +
        '起点 ' + e.start.toFixed(3) + 's · 时值 ' + e.dur.toFixed(3) + 's · ' + pitch;
    } else {
      els.info.textContent = '播放头 ' + fmtTime(playheadSec()) + ' / 总长 ' + fmtTime(model.duration);
    }
  }catch(e){}
}
function refresh(full){
  if (!inited || mode !== 'daw') return;
  if (!proj || !proj.tracks){ return; }
  try{ ensurePatSizes() }catch(e){}
  /* 新版时间轴不建旧网格 DOM，但播放引擎仍依赖 proj._ev/_precByStep：
     每次工程结构刷新都必须重建，否则默认视图下播放是静音（Play.step 在走、RMS=0）。 */
  try{ rebuildEvents() }catch(e){}
  model = buildDawModel();
  if (interact) interact.pruneSelection(model);
  if (els.empty) els.empty.hidden = (proj.tracks && proj.tracks.length > 0);
  if (!view.fitted && els.stage && els.stage.clientWidth > 0){
    view.fitted = true;
    if (model.duration > 0 && proj.tracks.length) fit(); else { setPps(DEFAULT_PPS); updateSpacer(); draw(); }
  } else {
    updateSpacer();
    draw();
  }
  try{ updatePos(view.curStep != null ? view.curStep : (Play.step || 0)) }catch(e){}
  updateInfo();
  updateToggleLabel();
}
function onStep(step){
  view.curStep = step;
  if (mode !== 'daw') return;
  followIfNeeded(step);
  draw();
  updateInfo();
}
function selectTrack(ti){
  proj.sel = ti;
  try{ hooks.inspector?.selectTab?.('track'); hooks.inspector?.render?.(); }catch(e){}
}
function seekToSec(sec){
  const st = Math.max(0, Math.round((+sec || 0) / Math.max(1e-4, stepDurNow())));
  view.curStep = st;
  try{ seekToStep(st) }catch(e){ draw(); updateInfo(); }
}
function getPlaySec(){ return playheadSec(); }

function setMode(next, persist){
  const m = next === 'grid' ? 'grid' : 'daw';
  if (m === mode){ if (m === 'daw') requestAnimationFrame(() => refresh(true)); return; }
  mode = m;
  applyBodyMode(mode);
  if (persist !== false){ try{ localStorage.setItem('mpView', mode) }catch(e){} }
  if (!els) return;
  if (mode === 'daw'){
    els.pane.hidden = false;
    els.timeline.hidden = true;
    updateToggleLabel();
    requestAnimationFrame(() => refresh(true));
  } else {
    els.pane.hidden = true;
    els.timeline.hidden = false;
    updateToggleLabel();
    try{ structural(true); }catch(e){}
  }
}

export function initDaw(){
  if (inited) return;
  els = {
    pane: document.getElementById('dawPane'), stage: document.getElementById('dawStage'),
    scroll: document.getElementById('dawScroll'), spacer: document.getElementById('dawSpacer'),
    canvas: document.getElementById('dawCanvas'), empty: document.getElementById('dawEmpty'),
    info: document.getElementById('dawInfo'), zoomPct: document.getElementById('dawZoomPct'),
    snap: document.getElementById('dawSnap'), follow: document.getElementById('dawFollow'),
    viewToggle: document.getElementById('viewToggle'), timeline: document.getElementById('timeline'),
  };
  if (!els.pane || !els.stage || !els.canvas || !els.scroll) return;
  inited = true;
  /* 模式：URL ?view=grid|daw 优先（测试/旧版入口），其次 localStorage，默认 daw */
  let m = 'daw';
  try{ const q = new URLSearchParams(location.search).get('view'); if (q === 'grid' || q === 'daw') m = q; else { const s = localStorage.getItem('mpView'); if (s === 'grid' || s === 'daw') m = s; } }catch(e){}
  mode = m;
  applyBodyMode(mode);
  els.pane.hidden = mode !== 'daw';
  els.timeline.hidden = mode === 'daw';
  updateToggleLabel();
  setPps(DEFAULT_PPS);
  if (els.follow) els.follow.checked = !!followOn;
  if (els.snap) view.snap = !!els.snap.checked;

  hooks.view = {
    active: () => mode === 'daw',
    refresh: (full) => refresh(full),
    onStep: (step) => onStep(step),
    zoomBy: (f) => zoomAt(f, playheadSec()),
    fit: () => fit(),
    syncFollow: () => { if (els && els.follow) els.follow.checked = !!followOn; },
  };
  interact = bindDawInteractions({
    scrollEl: els.scroll, canvas: els.canvas, view,
    getModel: () => model, redraw: draw, refresh: () => refresh(true),
    isActive: () => mode === 'daw',
    seekToSec,
    getPlaySec, selectTrack,
    updateInfo,
    zoomAt,
    clipboard: view.clipboard,
  });

  if (els.viewToggle) els.viewToggle.onclick = () => setMode(mode === 'daw' ? 'grid' : 'daw', true);
  if (els.snap) els.snap.onchange = () => { view.snap = !!els.snap.checked; try{ localStorage.setItem('mpDawSnap', view.snap ? '1' : '0') }catch(e){}; updateInfo(); };
  if (els.follow) els.follow.onchange = () => { setFollowOn(!!els.follow.checked); };
  document.getElementById('dawZoomIn')?.addEventListener('click', () => zoomAt(1.25, playheadSec()));
  document.getElementById('dawZoomOut')?.addEventListener('click', () => zoomAt(0.8, playheadSec()));
  document.getElementById('dawZoomFit')?.addEventListener('click', () => fit());
  try{ if (localStorage.getItem('mpDawSnap') === '1' && els.snap){ els.snap.checked = true; view.snap = true; } }catch(e){}

  els.scroll.addEventListener('scroll', () => {
    view.scrollX = els.scroll.scrollLeft; view.scrollY = els.scroll.scrollTop;
    if (mode === 'daw') draw();
  }, { passive: true });
  window.addEventListener('resize', () => {
    if (mode === 'daw'){ updateSpacer(); draw(); }
  });
  try{
    if (typeof ResizeObserver === 'function'){
      const ro = new ResizeObserver(() => { if (mode === 'daw'){ updateSpacer(); draw(); } });
      ro.observe(els.stage);
    }
  }catch(e){}
  if (!els.follow) { /* no */ }
}

/* 供外部（测试/其他模块）读取当前视图与强制刷新 */
export function isDawActive(){ return inited && mode === 'daw'; }
export function refreshDaw(){ refresh(true); }
export function setDawView(m){ setMode(m, true); }
export function getDawView(){ return view; }
export function getDawModel(){ return model; }

/* 旧版「跟随」按钮切换时同步 DAW 复选框 */
export function syncDawFollow(){ if (els && els.follow) els.follow.checked = !!followOn; }
