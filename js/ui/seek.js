/* [seek.js] 秒级运输条（新版 DAW）：顶部进度条 + 位置显示；播放头 UI 经 hooks.view.onTime 驱动。 */
import { proj } from '../core/state.js';
import { clamp, hooks, UI } from '../core/util.js';
import { Play, playheadHooks, seekToTime } from '../audio/engine.js';

export let followOn = true;
export function setFollowOn(v){ followOn = !!v; }
export function fmtSeek(sec){
  const s = Math.max(0, +sec || 0);
  const m = Math.floor(s / 60), r = Math.floor(s - m * 60);
  return m + ':' + (r < 10 ? '0' + r : r);
}
export function fmtSeekFine(sec){
  const s = Math.max(0, +sec || 0);
  const m = Math.floor(s / 60), r = s - m * 60;
  return m + ':' + (r < 10 ? '0' + r.toFixed(1) : r.toFixed(1));
}
export function seekTotalSec(){ return Math.max(0.1, +proj.duration || 0); }
let _lastPosTxt = '', _lastLbl = '', _lastFill = -1, _lastKnob = -1;
export function updatePos(sec){
  const t = clamp(+sec || 0, 0, seekTotalSec());
  try{
    const pos = document.getElementById('posMain');
    const txt = fmtSeekFine(t);
    if (pos && txt !== _lastPosTxt){ _lastPosTxt = txt; pos.textContent = txt; }
    const sub = document.getElementById('posSub'); // 播放状态由 toolbar/engine 写，这里不动
  }catch(e){}
  updateSeekUI(t);
  try{ hooks.view && hooks.view.onTime && hooks.view.onTime(t) }catch(e){}
}
export function updateSeekUI(sec){
  try{
    const t = clamp(+sec || 0, 0, seekTotalSec());
    const fill = document.getElementById('seekFill');
    const knob = document.getElementById('seekKnob');
    const lbl = document.getElementById('seekLbl');
    const total = seekTotalSec();
    const ratio = total > 0 ? t / total : 0;
    /* 只在显示值真的变化时写 DOM（长曲 0.1%≈0.24s，进度条不必每 25ms 写一次 style） */
    const pct = Math.round(ratio * 1000) / 10;
    if (fill && pct !== _lastFill){ _lastFill = pct; fill.style.width = pct + '%'; }
    if (knob && pct !== _lastKnob){ _lastKnob = pct; knob.style.left = pct + '%'; }
    const label = fmtSeek(t) + ' / ' + fmtSeek(total);
    if (lbl && label !== _lastLbl){ _lastLbl = label; lbl.textContent = label; }
  }catch(e){}
}
export function seekByClientX(clientX, el){
  const r = (el || document.getElementById('seekTrack')).getBoundingClientRect();
  const ratio = clamp((clientX - r.left) / Math.max(1, r.width), 0, 1);
  seekToTime(ratio * seekTotalSec());
}
export function setPlayUI(on){
  try{
    const pi = document.getElementById('playIco'), si = document.getElementById('stopIco'), pb = document.getElementById('playBtn');
    if (pi) pi.style.display = on ? 'none' : 'block';
    if (si) si.style.display = on ? 'block' : 'none';
    if (pb) pb.title = on ? '停止 (空格)' : '播放 (空格)';
  }catch(e){}
}
export function bindScrubber(){
  const track = document.getElementById('seekTrack');
  if (!track) return;
  const knob = document.getElementById('seekKnob');
  let dragging = false;
  track.addEventListener('pointerdown', e => {
    dragging = true;
    try{ track.setPointerCapture(e.pointerId) }catch(err){}
    knob && knob.classList.add('drag');
    seekByClientX(e.clientX, track);
    e.preventDefault();
  });
  track.addEventListener('pointermove', e => { if (dragging) seekByClientX(e.clientX, track); });
  const end = () => { dragging = false; knob && knob.classList.remove('drag'); };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
  updateSeekUI(Play.time || 0);
}
export function wakeVis(){ /* 新版播放头由 hooks.view.onTime 直接驱动 */ }
export function setPlayUIAndWake(on){ setPlayUI(on); }
export function resetGlow(){ /* 兼容旧调用 */ }
export function glowCol(){ return -1; }
export function updateSeekUITime(sec){ updateSeekUI(sec); }

Object.assign(playheadHooks, { setPlayUI: setPlayUIAndWake, updatePos });
hooks.seek = { updateSeekUI, updatePos, setPlayUI };
