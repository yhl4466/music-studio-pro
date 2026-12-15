/* [daw/interact.js] 新版 DAW 交互：编排选轨、钢琴卷帘编辑（色半音/秒）、力度拖拽、复制粘贴/撤销。 */
import { proj } from '../core/state.js';
import { beginEdit, commitEdit } from '../io/project.js';
import { RULER_H, ROW_H, VEL_H, LANE_GAP, hitTestNote, hitTestVelocity, velocityFromY, timeToX, xToTime, pianoPitchAtY, pianoRowHeight, pianoNoteRect, arrangeNoteRect, leftWidth, trackButtonRects, laneHeight } from './render.js';
import { beatSec, clampPitch, clampTime, clampDur, snapTime, pianoRange, extendTo } from './model.js';
import { DRUM_KIT_MIDI, drumKitIndexForMidi } from '../core/daw-state.js';

export function bindDawInteractions(deps){
  const scrollEl = deps.scrollEl, canvas = deps.canvas, view = deps.view;
  const getModel = deps.getModel, redraw = deps.redraw, refresh = deps.refresh;
  let drag = null;
  let clip = deps.clipboard || (deps.clipboard = []);
  const local = e => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const selIds = () => view.selection || (view.selection = new Set());
  const selectedEvents = model => (model.events || []).filter(ev => selIds().has(ev.note.id));
  function pruneSelection(model){
    const ids = new Set(); for (const t of model.tracks) for (const n of t.notes) ids.add(n.id);
    for (const id of Array.from(selIds())) if (!ids.has(id)) selIds().delete(id);
  }
  function afterCommit(){ refresh(); deps.updateInfo && deps.updateInfo(); }
  function finishChange(maxEnd){
    if (maxEnd != null) extendTo(maxEnd);
    commitEdit();
    refresh();
    deps.updateInfo && deps.updateInfo();
  }
  function setCursor(c){ scrollEl.style.cursor = c || 'default'; }

  function onPointerDown(e){
    if (!deps.isActive()) return;
    if (e.button !== 0) return;
    const p = local(e); const model = getModel(); if (!model) return;
    const mod = e.shiftKey || e.ctrlKey || e.metaKey;
    const LW = leftWidth(view);
    /* 拖动左侧栏分隔条：调整轨道头 / 钢琴键盘宽度（只改视图，不进撤销栈） */
    if (p.y <= RULER_H && p.y >= 4 && Math.abs(p.x - LW) <= 8){
      e.preventDefault();
      drag = { type: 'divider', startX: p.x, startW: LW, pointerId: e.pointerId };
      try{ scrollEl.setPointerCapture(e.pointerId) }catch(err){}
      setCursor('col-resize');
      return;
    }
    if (p.y < RULER_H && p.x >= LW){
      e.preventDefault(); deps.seekToTime(xToTime(p.x, view)); return;
    }
    if (p.x < LW){
      if (view.mode === 'arrange'){
        const info = laneAt(model, p);
        if (info){
          const t = proj.tracks[info.ti];
          const br = trackButtonRects(view, info.ti);
          const inRect = r => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
          if (t && inRect(br.mute)){ beginEdit(); t.mute = !t.mute; commitEdit(); refresh(); return; }
          if (t && inRect(br.solo)){ beginEdit(); t.solo = !t.solo; commitEdit(); refresh(); return; }
          if (proj.sel !== info.ti){ proj.sel = info.ti; deps.selectTrack && deps.selectTrack(info.ti); refresh(); }
        }
      }
      return;
    }
    if (view.mode === 'arrange'){
      const hit = hitTestNote(model, view, p.x, p.y);
      if (hit){
        if (mod){ selIds().has(hit.ev.note.id) ? selIds().delete(hit.ev.note.id) : selIds().add(hit.ev.note.id); }
        else { selIds().clear(); selIds().add(hit.ev.note.id); }
        if (proj.sel !== hit.ev.ti){ proj.sel = hit.ev.ti; deps.selectTrack && deps.selectTrack(hit.ev.ti); }
        redraw(); deps.updateInfo && deps.updateInfo();
      }
      return;
    }
    /* 钢琴卷帘：力度条区域 */
    const H = canvas.clientHeight || 0;
    if (p.y >= H - VEL_H + 6){
      const ev = hitTestVelocity(model, view, p.x, p.y, H);
      if (!ev) return;
      if (!mod && !selIds().has(ev.note.id)){ selIds().clear(); selIds().add(ev.note.id); }
      drag = { type: 'velocity', startY: p.y, ev, items: selectedEvents(model), began: false, pointerId: e.pointerId, y: p.y };
      try{ scrollEl.setPointerCapture(e.pointerId) }catch(err){}
      redraw(); deps.updateInfo && deps.updateInfo(); return;
    }
    const hit = hitTestNote(model, view, p.x, p.y, H);
    if (hit){
      if (mod){
        if (selIds().has(hit.ev.note.id)) selIds().delete(hit.ev.note.id); else selIds().add(hit.ev.note.id);
        redraw(); deps.updateInfo && deps.updateInfo(); return;
      }
      if (!selIds().has(hit.ev.note.id)){ selIds().clear(); selIds().add(hit.ev.note.id); }
      if (hit.edge){
        drag = { type: 'resize', startX: p.x, startY: p.y, items: [{ ev: hit.ev, start: hit.ev.start, dur: hit.ev.dur }], began: false, pointerId: e.pointerId };
      } else {
        const items = selectedEvents(model).map(ev => ({ ev, start: ev.start, dur: ev.dur, pitch: ev.pitch, prevStart: ev.start, prevPitch: ev.pitch, prevDur: ev.dur }));
        drag = { type: 'move', startX: p.x, startY: p.y, items, began: false, pointerId: e.pointerId };
      }
      try{ scrollEl.setPointerCapture(e.pointerId) }catch(err){}
      redraw(); deps.updateInfo && deps.updateInfo(); return;
    }
    if (!mod) selIds().clear();
    drag = { type: 'marquee', startX: p.x, startY: p.y, x0: p.x, y0: p.y, x1: p.x, y1: p.y, mod, pointerId: e.pointerId };
    view.marquee = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    try{ scrollEl.setPointerCapture(e.pointerId) }catch(err){}
    redraw();
  }
  function laneAt(model, p){
    const cy = p.y - RULER_H + view.scrollY - 8;
    const LH = laneHeight(view);
    const i = Math.floor(cy / (LH + LANE_GAP));
    if (i < 0 || i >= model.tracks.length) return null;
    const within = cy - i * (LH + LANE_GAP);
    if (within > LH) return null;
    return { ti: i };
  }
  function applyMove(d, dx, dy){
    const model = getModel(); if (!model) return;
    const dtRaw = dx / Math.max(1e-6, view.pps);
    const first = d.items[0];
    const firstTrack = first && model.tracks[first.ev.ti];
    const isDrum = !!(firstTrack && firstTrack.t.kind === 'drum');
    const rowDelta = Math.round(dy / (isDrum ? pianoRowHeight(pianoRange(firstTrack.t)) : ROW_H));
    let dt = dtRaw;
    if (view.snap && view.snap !== 'off'){
      const target = snapTime(first.start + dtRaw, view.snap);
      dt = target - first.start;
    }
    for (const it of d.items){
      const n = it.ev.note;
      let ns = Math.max(0, it.start + dt);
      if (view.snap && view.snap !== 'off') ns = snapTime(ns, view.snap);
      n.start = clampTime(ns);
      if (isDrum){
        const idx = Math.max(0, Math.min(DRUM_KIT_MIDI.length - 1, drumKitIndexForMidi(it.pitch) + rowDelta));
        n.pitch = DRUM_KIT_MIDI[idx];
      } else {
        n.pitch = clampPitch(it.pitch - rowDelta);
      }
    }
  }
  function onPointerMove(e){
    if (!deps.isActive()) return;
    const p = local(e); const model = getModel(); if (!model) return;
    if (!drag){
      if (Math.abs(p.x - leftWidth(view)) <= 8 && p.y <= RULER_H && p.y >= 4){ setCursor('col-resize'); return; }
      if (p.x >= leftWidth(view) && p.y >= RULER_H){
        const hit = hitTestNote(model, view, p.x, p.y, canvas.clientHeight || 0);
        setCursor(hit ? (view.mode === 'piano' && hit.edge ? 'ew-resize' : 'pointer') : (view.mode === 'piano' ? 'crosshair' : 'default'));
      } else setCursor('default');
      return;
    }
    const d = drag;
    if (d.type === 'divider'){
      const min = view.mode === 'piano' ? 60 : 132, max = view.mode === 'piano' ? 220 : 340;
      const w = Math.max(min, Math.min(max, Math.round(d.startW + (p.x - d.startX))));
      if (view.mode === 'piano') view.keyW = w; else view.headerW = w;
      setCursor('col-resize');
      deps.layout && deps.layout();
      return;
    }
    if (d.type === 'marquee'){
      d.x1 = p.x; d.y1 = p.y; view.marquee = { x0: d.x0, y0: d.y0, x1: d.x1, y1: d.y1 }; redraw(); return;
    }
    const dx = p.x - d.startX;
    if (d.type === 'velocity'){ if (!d.began && Math.abs(p.y - d.startY) < 2) return; d.began = true; beginEdit(); const H = canvas.clientHeight || 0; const v = velocityFromY(p.y, H); for (const it of d.items) it.note.vel = v; d.y = p.y; redraw(); deps.updateInfo && deps.updateInfo(); return; }
    if (!d.began){
      if (Math.abs(dx) < 2 && Math.abs(p.y - d.startY) < 2) return;
      d.began = true; beginEdit();
    }
    if (d.type === 'move') applyMove(d, dx, p.y - d.startY);
    else if (d.type === 'resize'){
      const it = d.items[0]; const ev = it.ev; const H = canvas.clientHeight || 0;
      let end = it.start + it.dur + dx / Math.max(1e-6, view.pps);
      if (view.snap && view.snap !== 'off') end = snapTime(end, view.snap);
      ev.note.dur = clampDur(Math.max(0.02, end - it.start));
    }
    redraw(); deps.updateInfo && deps.updateInfo();
  }
  function finishDrag(e){
    if (!drag) return;
    const d = drag; drag = null;
    try{ scrollEl.releasePointerCapture(e.pointerId) }catch(err){}
    if (d.type === 'marquee'){
      view.marquee = null;
      const model = getModel(); const p = local(e);
      const x1 = Math.min(d.x0, d.x1), x2 = Math.max(d.x0, d.x1), y1 = Math.min(d.y0, d.y1), y2 = Math.max(d.y0, d.y1);
      if (model){
        const sel = selIds(); if (!d.mod) sel.clear();
        const selectedTi = view.mode === 'piano' ? model.selectedTrack : -1;
        for (const ev of model.events){
          if (selectedTi >= 0 && ev.ti !== selectedTi) continue;
          let r;
          if (view.mode === 'piano'){ const info = model.tracks[ev.ti]; if (!info) continue; r = pianoNoteRect(ev, pianoRange(info.t), view); }
          else { const info = model.tracks[ev.ti]; if (!info) continue; r = arrangeNoteRect(ev, info, view); if (!r) continue; r.y = r.y; r.h = 7; }
          if (r.x1 <= x2 && r.x2 >= x1 && r.y <= y2 && r.y + r.h >= y1) sel.add(ev.note.id);
        }
      }
      redraw(); deps.updateInfo && deps.updateInfo(); return;
    }
    if (d.type === 'divider'){
      deps.saveLayout && deps.saveLayout();
      setCursor('default');
      redraw(); return;
    }
    if (!d.began) return;
    const model = getModel(); let maxEnd = 0;
    if (model) for (const ev of model.events) if (selIds().has(ev.note.id)) maxEnd = Math.max(maxEnd, ev.start + ev.dur);
    finishChange(maxEnd);
    setCursor('default');
  }
  function onDoubleClick(e){
    if (!deps.isActive()) return;
    const p = local(e); const model = getModel(); if (!model) return;
    if (p.x < leftWidth(view) || p.y < RULER_H) return;
    if (view.mode === 'arrange'){
      const info = laneAt(model, p);
      if (info){ if (proj.sel !== info.ti){ proj.sel = info.ti; deps.selectTrack && deps.selectTrack(info.ti); } deps.setMode && deps.setMode('piano'); }
      return;
    }
    const H = canvas.clientHeight || 0; if (p.y >= H - VEL_H) return;
    if (hitTestNote(model, view, p.x, p.y, H)) return;
    const info = model.tracks[model.selectedTrack]; if (!info) return;
    const range = pianoRange(info.t);
    const rawPitch = pianoPitchAtY(p.y, range, view);
    const pitch = range.drum ? DRUM_KIT_MIDI[Math.max(0, Math.min(DRUM_KIT_MIDI.length - 1, rawPitch))] : rawPitch;
    let t = xToTime(p.x, view); if (view.snap && view.snap !== 'off') t = snapTime(t, view.snap);
    const dur = (view.snap && view.snap !== 'off') ? Math.max(0.05, +view.snap * beatSec()) : beatSec();
    beginEdit();
    const n = deps.addNote(info.t, clampTime(t), dur, pitch, 0.8);
    if (!n){ return; }
    selIds().clear(); selIds().add(n.id);
    extendTo(n.start + n.dur);
    commitEdit(); refresh(); deps.updateInfo && deps.updateInfo();
  }
  function deleteSelection(){
    if (!deps.isActive()) return;
    const model = getModel(); if (!model) return; const evs = selectedEvents(model); if (!evs.length) return;
    beginEdit();
    for (const ev of evs){ const t = ev.track; const i = t.notes.indexOf(ev.note); if (i >= 0) t.notes.splice(i, 1); }
    selIds().clear();
    commitEdit(); refresh(); deps.updateInfo && deps.updateInfo();
  }
  function copySelection(){
    const model = getModel(); if (!model) return; const evs = selectedEvents(model); if (!evs.length) return;
    const t0 = Math.min(...evs.map(e => e.start));
    clip = evs.map(e => ({ ti: e.ti, pitch: e.pitch, dt: e.start - t0, dur: e.dur, vel: e.note.vel }));
    deps.clipboard = clip;
    deps.onClip && deps.onClip(clip.length);
  }
  function pasteSelection(){
    const model = getModel(); if (!model) return; if (!clip || !clip.length) return;
    const at = Math.max(0, deps.getPlayTime ? deps.getPlayTime() : 0);
    const targetTi = model.selectedTrack >= 0 ? model.selectedTrack : (proj.sel >= 0 ? proj.sel : 0);
    beginEdit();
    const newIds = [];
    const sel = selIds(); sel.clear();
    for (const c of clip){
      const ty = model.tracks[c.ti] ? c.ti : targetTi;
      const target = model.tracks[ty]; if (!target) continue;
      const n = deps.addNote(target.t, clampTime(at + c.dt), clampDur(c.dur), clampPitch(c.pitch), c.vel == null ? 0.8 : c.vel);
      if (n){ newIds.push(n.id); }
    }
    for (const id of newIds) sel.add(id);
    let maxEnd = 0; for (const t of proj.tracks) for (const n of t.notes) maxEnd = Math.max(maxEnd, n.start + n.dur);
    extendTo(maxEnd);
    commitEdit(); refresh(); deps.updateInfo && deps.updateInfo();
  }
  function nudge(evs, dt, dp){
    if (!evs.length) return;
    beginEdit();
    for (const it of evs){
      const n = it.note;
      let ns = Math.max(0, n.start + dt); if (view.snap && view.snap !== 'off') ns = snapTime(ns, view.snap);
      n.start = clampTime(ns);
      if (dp && it.track && it.track.kind === 'drum'){
        const idx = Math.max(0, Math.min(DRUM_KIT_MIDI.length - 1, drumKitIndexForMidi(n.pitch) + (dp > 0 ? -1 : 1)));
        n.pitch = DRUM_KIT_MIDI[idx];
      } else {
        n.pitch = clampPitch(n.pitch + dp);
      }
    }
    let maxEnd = 0; for (const it of evs) maxEnd = Math.max(maxEnd, it.note.start + it.note.dur);
    extendTo(maxEnd); commitEdit(); refresh(); deps.updateInfo && deps.updateInfo();
  }
  function onKeyDown(e){
    if (!deps.isActive()) return;
    const tg = e.target, tag = ((tg && tg.tagName) || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || (tg && tg.isContentEditable)) return;
    if (document.querySelector('.modal-overlay')) return;
    const mod = e.ctrlKey || e.metaKey, k = e.key;
    if (k === 'Delete' || k === 'Backspace'){ e.preventDefault(); deleteSelection(); return; }
    if (k === 'Escape'){ if (drag){ drag = null; view.marquee = null; redraw(); } else { selIds().clear(); redraw(); deps.updateInfo && deps.updateInfo(); } return; }
    if (mod && k.toLowerCase() === 'a'){ e.preventDefault(); const model = getModel(); if (model){ const sel = selIds(); sel.clear(); const ti = view.mode === 'piano' ? model.selectedTrack : -1; for (const ev of model.events) if (ti < 0 || ev.ti === ti) sel.add(ev.note.id); redraw(); deps.updateInfo && deps.updateInfo(); } return; }
    if (mod && k.toLowerCase() === 'c'){ e.preventDefault(); copySelection(); return; }
    if (mod && k.toLowerCase() === 'v'){ e.preventDefault(); pasteSelection(); return; }
    if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowUp' || k === 'ArrowDown'){
      const model = getModel(); if (!model) return; const evs = selectedEvents(model); if (!evs.length) return; e.preventDefault();
      const step = (view.snap && view.snap !== 'off') ? Math.max(0.05, +view.snap * beatSec()) : 0.05;
      nudge(evs, k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0, k === 'ArrowUp' ? 1 : k === 'ArrowDown' ? -1 : 0);
      return;
    }
  }
  function onWheel(e){
    if (!deps.isActive()) return;
    if (e.ctrlKey || e.metaKey){
      e.preventDefault(); const p = local(e); const t = xToTime(p.x, view); deps.zoomAt && deps.zoomAt(e.deltaY < 0 ? 1.25 : 0.8, t);
      return;
    }
    if (e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)){ e.preventDefault(); scrollEl.scrollLeft += e.deltaY; }
  }
  scrollEl.addEventListener('pointerdown', onPointerDown);
  scrollEl.addEventListener('pointermove', onPointerMove);
  scrollEl.addEventListener('pointerup', finishDrag);
  scrollEl.addEventListener('pointercancel', finishDrag);
  scrollEl.addEventListener('dblclick', onDoubleClick);
  scrollEl.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('keydown', onKeyDown);
  return { pruneSelection, deleteSelection, copySelection, pasteSelection, afterCommit, redraw };
}
