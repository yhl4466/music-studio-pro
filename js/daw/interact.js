/* [daw/interact.js] 时间轴编辑交互：选择/移动/改时值/创建/删除/复制粘贴/框选/缩放/seek。
   监听点放在透明滚动容器上（Canvas 是 pointer-events:none 的绘制层）。 */
import { proj } from '../core/state.js';
import { beginEdit, commitEdit } from '../io/project.js';
import { LABW, RULER_H, xToTime, trackAtY, hitTestNote, rowY, timeToX } from './render.js';
import { writeEvent, deleteEvent, createNote, copyEvents, pasteEvents, extendProjectTo, snapTime, timeToStep } from './model.js';

export function bindDawInteractions(deps){
  const scrollEl = deps.scrollEl;
  const canvas = deps.canvas;
  const view = deps.view;
  let drag = null;
  let clip = deps.clipboard || (deps.clipboard = []);
  const getModel = deps.getModel;
  const redraw = deps.redraw;
  const refresh = deps.refresh;

  function local(e){
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function selEvents(model){
    const sel = view.selection || (view.selection = new Set());
    return (model.events || []).filter(ev => sel.has(ev.key));
  }
  function pruneSelection(model){
    if (!view.selection) { view.selection = new Set(); return; }
    const keys = new Set((model.events || []).map(ev => ev.key));
    for (const k of Array.from(view.selection)) if (!keys.has(k)) view.selection.delete(k);
  }
  function afterCommit(){
    refresh();
    deps.updateInfo && deps.updateInfo();
  }
  function setCursor(c){ scrollEl.style.cursor = c || 'default'; }

  function onPointerDown(e){
    if (!deps.isActive()) return;
    if (e.button !== 0) return;
    const p = local(e);
    const model = getModel();
    if (!model) return;
    const mod = e.shiftKey || e.ctrlKey || e.metaKey;
    if (p.x < LABW){
      if (p.y < RULER_H){
        deps.seekToSec(xToTime(Math.max(p.x, LABW), view));
        return;
      }
      const hit = trackAtY(model, p.y, view.scrollY);
      if (hit){
        if (hit.header){
          proj.sel = hit.track.ti;
          deps.selectTrack && deps.selectTrack(hit.track.ti);
        }
        redraw();
      }
      return;
    }
    if (p.y < RULER_H){
      e.preventDefault();
      deps.seekToSec(xToTime(p.x, view));
      const syncStep = deps.seekToStep; if (syncStep) syncStep(timeToStep(xToTime(p.x, view)));
      return;
    }
    const hit = hitTestNote(model, view, p.x, p.y);
    const sel = view.selection || (view.selection = new Set());
    if (hit && hit.edge && !mod){
      if (!sel.has(hit.ev.key)){ sel.clear(); sel.add(hit.ev.key); }
      drag = { type: 'resize', startX: p.x, startY: p.y, ev: hit.ev, origStart: hit.ev.start, origDur: hit.ev.dur, key0: hit.ev.key, began: false, pointerId: e.pointerId };
      try{ scrollEl.setPointerCapture(e.pointerId) }catch(err){}
      redraw(); return;
    }
    if (hit){
      if (mod){
        if (sel.has(hit.ev.key)) sel.delete(hit.ev.key); else sel.add(hit.ev.key);
        redraw(); deps.updateInfo && deps.updateInfo(); return;
      }
      if (!sel.has(hit.ev.key)){ sel.clear(); sel.add(hit.ev.key); }
      const items = selEvents(model).map(ev => ({ ev, start: ev.start, dur: ev.dur, row: ev.row }));
      drag = { type: 'move', startX: p.x, startY: p.y, items, began: false, pointerId: e.pointerId };
      try{ scrollEl.setPointerCapture(e.pointerId) }catch(err){}
      redraw(); deps.updateInfo && deps.updateInfo(); return;
    }
    /* 空白：框选（未按 Shift 先清空） */
    if (!mod) sel.clear();
    drag = { type: 'marquee', startX: p.x, startY: p.y, x0: p.x, y0: p.y, x1: p.x, y1: p.y, mod, began: false, pointerId: e.pointerId };
    view.marquee = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    try{ scrollEl.setPointerCapture(e.pointerId) }catch(err){}
    redraw();
  }

  function applyMove(d, dx, dy){
    const model = getModel();
    if (!model) return;
    const dtRaw = dx / Math.max(1e-6, view.pps);
    const drow = Math.round(dy / (model.tracks[0] ? model.tracks[0].rowH : 15));
    const first = d.items[0];
    let dt = dtRaw;
    if (view.snap){
      const target = snapTime(first.start + dtRaw, true, model);
      dt = target - first.start;
    }
    for (const it of d.items){
      const ev = it.ev;
      let ns = Math.max(0, it.start + dt);
      if (view.snap) ns = snapTime(ns, true, model);
      let nr = it.row + drow;
      if (nr !== ev.row || Math.abs(ns - ev.start) > 1e-6){
        writeEvent(ev, { start: ns, dur: it.dur, row: nr }, model);
        if (ev.kind === 'prec'){
          /* selection key 从 pat 字符串换成 note 对象 */
          if (view.selection && view.selection.has(it.key0)){ view.selection.delete(it.key0); view.selection.add(ev.key); }
        }
      }
    }
  }

  function onPointerMove(e){
    if (!deps.isActive()) return;
    const p = local(e);
    const model = getModel();
    if (!model) return;
    if (!drag){
      if (p.x >= LABW && p.y >= RULER_H){
        const hit = hitTestNote(model, view, p.x, p.y);
        setCursor(hit ? (hit.edge ? 'ew-resize' : 'move') : 'default');
      } else setCursor('default');
      return;
    }
    const d = drag;
    if (d.type === 'mover' ) return;
    if (d.type === 'marquee'){
      d.x1 = p.x; d.y1 = p.y;
      view.marquee = { x0: d.x0, y0: d.y0, x1: d.x1, y1: d.y1 };
      redraw(); return;
    }
    const dx = p.x - d.startX, dy = p.y - d.startY;
    if (!d.began){
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      d.began = true;
      beginEdit();
      if (d.type === 'move'){
        d.items.forEach(it => { it.key0 = it.ev.key; });
      }
    }
    if (d.type === 'move'){
      applyMove(d, dx, dy);
    } else if (d.type === 'resize'){
      const ev = d.ev;
      let nd = d.origDur + dx / Math.max(1e-6, view.pps);
      if (view.snap){ const end = snapTime(d.origStart + nd, true, model); nd = end - d.origStart; }
      writeEvent(ev, { start: ev.start, dur: Math.max(model.stepSec * 0.04, nd) }, model);
      if (view.selection && d.key0 !== ev.key){
        if (view.selection.has(d.key0)) view.selection.delete(d.key0);
        view.selection.add(ev.key);
        d.key0 = ev.key;
      }
    }
    redraw();
  }

  function finishDrag(e){
    if (!drag) return;
    const d = drag; drag = null;
    const model = getModel();
    try{ scrollEl.releasePointerCapture(e.pointerId) }catch(err){}
    if (d.type === 'marquee'){
      view.marquee = null;
      if (model){
        const x1 = Math.min(d.x0, d.x1), x2 = Math.max(d.x0, d.x1);
        const y1 = Math.min(d.y0, d.y1), y2 = Math.max(d.y0, d.y1);
        const tA = xToTime(x1, view), tB = xToTime(x2, view);
        const sel = view.selection || (view.selection = new Set());
        if (!d.mod) sel.clear();
        for (const ev of model.events){
          const tr = model.tracks[ev.ti]; if (!tr) continue;
          const ny = rowY(tr, ev.row, view.scrollY);
          if (ev.start + ev.dur >= tA && ev.start <= tB && ny + tr.rowH >= y1 && ny <= y2) sel.add(ev.key);
        }
      }
      redraw(); deps.updateInfo && deps.updateInfo(); return;
    }
    if (!d.began){ return; }
    /* 拖出右边界自动扩曲长 */
    if (model){
      let maxEnd = 0;
      for (const ev of model.events) if (view.selection && view.selection.has(ev.key)) maxEnd = Math.max(maxEnd, ev.start + ev.dur);
      if (maxEnd > model.duration) extendProjectTo(maxEnd + (view.snap ? 0 : 0.01));
    }
    commitEdit();
    afterCommit();
    setCursor('default');
  }

  function findEventByKey(model, key){ return (model.events || []).find(ev => ev.key === key); }

  function deleteSelection(){
    if (!deps.isActive()) return;
    const model = getModel(); if (!model) return;
    const evs = selEvents(model); if (!evs.length) return;
    beginEdit();
    evs.forEach(ev => deleteEvent(ev, model));
    if (view.selection) view.selection.clear();
    commitEdit();
    afterCommit();
  }

  function copySelection(){
    if (!deps.isActive()) return;
    const model = getModel(); if (!model) return;
    const evs = selEvents(model); if (!evs.length) return;
    clip = copyEvents(evs);
    deps.clipboard = clip;
    deps.onClip && deps.onClip(clip.length);
  }

  function pasteSelection(){
    if (!deps.isActive()) return;
    const model = getModel(); if (!model) return;
    if (!clip || !clip.length) return;
    let at = deps.getPlaySec ? deps.getPlaySec() : 0;
    if (at == null) at = 0;
    const targetTi = (view.selection && view.selection.size) ? (selEvents(model)[0] || {}).ti : (proj.sel >= 0 ? proj.sel : 0);
    beginEdit();
    const notes = pasteEvents(clip, at, targetTi, model);
    if (notes.length){
      let maxEnd = 0;
      for (const n of notes){ const st = (n.u / model.U) * model.stepSec, du = (n.durU / model.U) * model.stepSec; maxEnd = Math.max(maxEnd, st + du); }
      if (maxEnd > model.duration) extendProjectTo(maxEnd + 0.01);
    }
    if (view.selection){ view.selection.clear(); for (const n of notes) view.selection.add(n); }
    commitEdit();
    afterCommit();
  }

  function onDoubleClick(e){
    if (!deps.isActive()) return;
    const p = local(e);
    if (p.x < LABW || p.y < RULER_H) return;
    const model = getModel(); if (!model) return;
    const hit = trackAtY(model, p.y, view.scrollY);
    if (!hit || hit.header) return;
    if (hitTestNote(model, view, p.x, p.y)) return;
    let t = xToTime(p.x, view);
    if (view.snap) t = snapTime(t, true, model);
    t = Math.max(0, t);
    const dur = model.stepSec * 4;
    beginEdit();
    const note = createNote(hit.track.ti, hit.row, t, dur, 0.8, model);
    if (!note){ return; }
    const end = (note.u / model.U) * model.stepSec + (note.durU / model.U) * model.stepSec;
    if (end > model.duration) extendProjectTo(end + 0.01);
    if (!view.selection) view.selection = new Set();
    view.selection.clear(); view.selection.add(note);
    commitEdit();
    afterCommit();
  }

  function onKeyDown(e){
    if (!deps.isActive()) return;
    const tg = e.target, tag = ((tg && tg.tagName) || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || (tg && tg.isContentEditable)) return;
    if (document.querySelector('.modal-overlay')) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key;
    if (k === 'Delete' || k === 'Backspace'){ e.preventDefault(); deleteSelection(); return; }
    if (k === 'Escape'){ if (drag){ drag = null; view.marquee = null; redraw(); } else if (view.selection){ view.selection.clear(); redraw(); deps.updateInfo && deps.updateInfo(); } return; }
    if (mod && k.toLowerCase() === 'a'){ e.preventDefault(); const model = getModel(); if (model){ view.selection = new Set(model.events.map(ev => ev.key)); redraw(); deps.updateInfo && deps.updateInfo(); } return; }
    if (mod && k.toLowerCase() === 'c'){ e.preventDefault(); copySelection(); return; }
    if (mod && k.toLowerCase() === 'v'){ e.preventDefault(); pasteSelection(); return; }
    if (k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight'){
      const model = getModel(); if (!model) return;
      const evs = selEvents(model); if (!evs.length) return;
      e.preventDefault();
      const dp = (k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : 0);
      const dt = (k === 'ArrowLeft' ? -model.stepSec : k === 'ArrowRight' ? model.stepSec : 0);
      beginEdit();
      for (const ev of evs) writeEvent(ev, { start: Math.max(0, ev.start + dt), dur: ev.dur, row: ev.row + dp }, model);
      commitEdit(); afterCommit(); return;
    }
  }

  function onWheel(e){
    if (!deps.isActive()) return;
    if (e.ctrlKey || e.metaKey){
      e.preventDefault();
      const p = local(e);
      const t = xToTime(p.x, view);
      deps.zoomAt && deps.zoomAt(e.deltaY < 0 ? 1.25 : 0.8, t);
      return;
    }
    if (e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)){
      e.preventDefault();
      scrollEl.scrollLeft += e.deltaY;
    }
  }

  scrollEl.addEventListener('pointerdown', onPointerDown);
  scrollEl.addEventListener('pointermove', onPointerMove);
  scrollEl.addEventListener('pointerup', finishDrag);
  scrollEl.addEventListener('pointercancel', finishDrag);
  scrollEl.addEventListener('dblclick', onDoubleClick);
  scrollEl.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('keydown', onKeyDown);

  deps.bindings = { onPointerDown, onPointerMove, finishDrag, onDoubleClick, onKeyDown, onWheel };
  return { pruneSelection, deleteSelection, copySelection, pasteSelection, afterCommit, findEventByKey, redraw };
}
