/* [engine.js] 时间制播放引擎（schema v2）：按秒调度 proj.tracks[].notes。
   旧网格的 step/fireStep/_ev 路径已移除；seek 用 Play.time（秒）。 */
import { proj, actx, A } from '../core/state.js';
import { clamp, icon, UI, toast } from '../core/util.js';
import { freqOf, KIT } from '../core/theory.js';
import { drumKitForMidi } from '../core/daw-state.js';
import { ensureAudio, setGate, setAudioBusy, scheduleAudioSleep } from './master.js';
import { synthVoice, reserveVoices } from './synth.js';
import { drumVoice, metronomeClick } from './drum.js';

/* 播放头 UI 反向钩子：ui/seek.js 在模块末尾注册 setPlayUI/updatePos 等 */
export const playheadHooks={};
export function anySolo(){ return (proj.tracks || []).some(t => t && t.solo); }

/* 完整时间线音符表（按 start 排序），实时与离线渲染共用 */
export function rebuildEvents(){
  const list = [];
  const tracks = proj.tracks || [];
  for (let ti = 0; ti < tracks.length; ti++){
    const t = tracks[ti];
    if (!t || !Array.isArray(t.notes)) continue;
    for (let i = 0; i < t.notes.length; i++){
      const n = t.notes[i];
      if (!n || !(n.dur > 0)) continue;
      list.push({ ti, start: Math.max(0, +n.start || 0), dur: Math.max(0.01, +n.dur || 0.01), note: n });
    }
  }
  list.sort((a, b) => a.start - b.start || a.ti - b.ti);
  proj._notes = list;
  return list;
}
function noteList(){
  if (!Array.isArray(proj._notes)) rebuildEvents();
  return proj._notes || [];
}
function durationNow(){ return Math.max(0.1, +proj.duration || 1); }

/* 给一个 context 排一个音（实时/离线通用） */
export function scheduleNote(ctx, dest, ti, note, when){
  const t = proj.tracks && proj.tracks[ti];
  if (!t || !note) return false;
  if (t.mute) return false;
  if (anySolo() && !t.solo) return false;
  const base = { vol: t.vol, pan: t.pan, rev: t.reverb, dly: t.delay, bus: t.id };
  const vel = clamp(note.vel == null ? 0.8 : +note.vel, 0.02, 1);
  if (t.kind === 'drum'){
    const id = drumKitForMidi(note.pitch);
    drumVoice(ctx, dest, when, id, vel, base);
  } else {
    synthVoice(ctx, dest, when, {
      freq: freqOf(note.pitch), vel, durSec: Math.max(0.03, note.dur),
      engine: t.engine, osc: t.osc, cut: t.cut, res: t.res,
      env: t.env, detune: t.detune, nOsc: t.nOsc, ...base
    });
  }
  return true;
}

/* 离线渲染（WAV/可视化）：把 [start,end) 内的音符排进 OfflineAudioContext；返回排入数 */
export function scheduleProjectNotes(ctx, dest, opts){
  const o = opts || {};
  const from = Math.max(0, +o.start || 0), to = o.end != null ? +o.end : Infinity;
  const list = noteList();
  let count = 0;
  for (let i = 0; i < list.length; i++){
    const e = list[i];
    if (e.start < from - 1e-6) continue;
    if (e.start >= to) break;
    if (scheduleNote(ctx, dest, e.ti, e.note, e.start)) count++;
  }
  return count;
}

export const Play = { playing: false, time: 0, uiTime: 0, timer: null, hasStarted: false };
export let metroOn = false;
export function setMetroOn(v){ metroOn = !!v; }
export let loopOn = true;
export function setLoopOn(v){ loopOn = !!v; }
export const LOOKAHEAD_S = 0.7;
export const START_LEAD = 0.1;
export function lookaheadSec(){ return (proj.duration || 0) > 120 ? 1.0 : LOOKAHEAD_S; }
/* 节拍器独立排程：只依赖自己的 _metroNext 与播放位置，和音符调度（_lastNoteSched）互不影响。
   返回本 tick 应排的拍点及下一拍位置，便于回归测试。 */
export function nextMetroBeats(metroNext, playPos, ahead, beat){
  const step = Math.max(0.05, +beat || 0.5);
  let t = +metroNext || 0;
  if (t < playPos - 1e-6) t = Math.ceil((playPos - 1e-6) / step) * step;
  const beats = [];
  while (t < ahead - 1e-9){ beats.push(t); t += step; }
  return { beats, next: t };
}

/* 注意：_lastNoteSched 只用于音符去重；节拍器必须用自己的 _metroNext 进度，
   不能拿最近排入的音符起点来判断节拍器是否该响（未来音符提前排程会漏拍）。 */
let _schedToken = 0, _cursor = 0, _playPos = 0, _playCtx = 0, _lastNoteSched = 0, _metroNext = 0;
function songTimeNow(){
  if (!actx || !Play.playing) return Play.time;
  return _playPos + (actx.currentTime - _playCtx);
}
/* 找到第一个 start >= pos 的音符索引 */
function lowerBound(list, pos){
  let lo = 0, hi = list.length;
  while (lo < hi){ const mid = (lo + hi) >> 1; if (list[mid].start < pos - 1e-6) lo = mid + 1; else hi = mid; }
  return lo;
}

export function beginScheduling(){
  const token = ++_schedToken;
  if (!actx){ setAudioBusy(false); return; }
  const begin = () => {
    if (token !== _schedToken || !Play.playing) return;
    if (!actx || actx.state !== 'running'){
      setAudioBusy(false);
      try{ toast('音频没能启动，请再点一次播放', 'err') }catch(e){}
      return;
    }
    if (Play.timer){ clearInterval(Play.timer); Play.timer = null; }
    setGate(true, true);
    _playPos = clamp(Play.time, 0, durationNow());
    _playCtx = actx.currentTime;
    Play.startPos = _playPos; Play.startCtx = _playCtx;
    _cursor = lowerBound(noteList(), _playPos);
    _lastNoteSched = _playPos - 1e-6;
    _metroNext = Math.ceil((_playPos - 1e-6) / Math.max(0.05, 60 / Math.max(1, proj.bpm || 120))) * Math.max(0.05, 60 / Math.max(1, proj.bpm || 120));
    Play.uiTime = _playPos;
    tickSched();
    Play.timer = setInterval(tickSched, 25);
  };
  if (actx.state === 'running'){ begin(); return; }
  const p = (() => { try{ return actx.resume() }catch(e){ return null } })();
  let done = false;
  const fin = () => { if (done) return; done = true; begin(); };
  if (p && typeof p.then === 'function'){ p.then(fin, () => fin()); setTimeout(fin, 600); }
  else setTimeout(fin, 120);
}
export function cancelScheduling(){ _schedToken++; }

let _lastResumeTry = 0, _resumeFails = 0;
export function tryRecoverAudio(){
  if (!actx || actx.state === 'running' || actx.state === 'closed') return;
  if (!Play.playing) return;
  const now = Date.now();
  if (now - _lastResumeTry < 800) return;
  _lastResumeTry = now;
  try{ const p = actx.resume(); if (p && p.catch) p.catch(() => {}) }catch(e){}
  _resumeFails++;
  if (_resumeFails >= 4){
    _resumeFails = 0;
    try{ pausePlay() }catch(e){}
    try{ UI.posSub.innerHTML = icon('warn') + '音频被系统挂起，点播放继续' }catch(e){}
  }
}
let _ctxBound = false;
function bindContextWatchdog(){
  if (!actx || _ctxBound) return;
  _ctxBound = true;
  try{
    actx.addEventListener('statechange', () => {
      if (actx.state === 'suspended' && Play.playing) tryRecoverAudio();
      if (actx.state === 'running') _resumeFails = 0;
    });
  }catch(e){}
}

export function tickSched(){
  if (!Play.playing || !actx) return;
  if (actx.state !== 'running'){ tryRecoverAudio(); return; }
  const dur = durationNow();
  const now = actx.currentTime;
  let t = _playPos + (now - _playCtx);
  if (t >= dur){
    if (loopOn){
      /* 循环：跨过曲尾后从 0 重排（对齐到当前 tick，避免把开头音符当成迟到丢掉） */
      _playPos = 0; _playCtx = now; Play.startPos = 0; Play.startCtx = now;
      Play.time = 0; t = 0; _cursor = 0; _lastNoteSched = -1e-6;
      _metroNext = 0;
    } else {
      Play.time = dur;
      finishSong();
      return;
    }
  }
  Play.time = clamp(t, 0, dur);
  Play.uiTime = Play.time;
  const list = noteList();
  const ahead = t + lookaheadSec();
  const due = [];
  while (_cursor < list.length && list[_cursor].start < ahead){
    const e = list[_cursor++];
    if (e.start < _lastNoteSched - 1e-6) continue;
    _lastNoteSched = e.start;
    let when = _playCtx + (e.start - _playPos);
    if (when < _playPos + 0 || when < now - 0.35) continue;
    if (when < now) when = now + 0.004;
    due.push({ e, when });
  }
  if (due.length){
    try{ reserveVoices(actx, due.length, 'daw' + Math.round(_playPos * 1000)); }catch(e){}
    for (const d of due) scheduleNote(actx, A && A.master, d.e.ti, d.e.note, d.when);
  }
  /* 节拍器（可选） */
  if (metroOn){
    const beat = 60 / Math.max(20, proj.bpm || 120);
    const mb = nextMetroBeats(_metroNext, _playPos, ahead, beat);
    _metroNext = mb.next;
    for (const mt of mb.beats){
      const when = _playCtx + (mt - _playPos);
      /* 只跳过已经迟到太多的拍点；不再受音符调度进度影响 */
      if (when >= now - 0.05) metronomeClick(Math.max(when, now + 0.004), Math.round(mt / beat) % Math.max(1, proj.meterN || 4) === 0);
    }
  }
  try{ playheadHooks.updatePos?.(Play.time) }catch(e){}
}

/* 曲尾自然收尾（非循环） */
export function finishSong(){
  if (Play.timer){ clearInterval(Play.timer); Play.timer = null; }
  Play.playing = false; Play.hasStarted = false;
  setAudioBusy(false);
  playheadHooks.setPlayUI?.(false);
  if (A && actx){
    try{
      const g = A.gate.gain, now = actx.currentTime;
      g.cancelScheduledValues(now);
      g.setValueAtTime(Math.max(g.value, 0.0001), now);
      g.linearRampToValueAtTime(0.0001, now + 1.0);
    }catch(e){}
  }
  try{ UI.posSub.innerHTML = icon('music') + '已结束'; }catch(e){}
  scheduleAudioSleep(3500);
}

export function pausePlay(){
  if (!Play.playing) return false;
  _resumeFails = 0;
  cancelScheduling();
  Play.time = clamp(songTimeNow(), 0, durationNow());
  Play.uiTime = Play.time;
  Play.playing = false;
  if (Play.timer){ clearInterval(Play.timer); Play.timer = null; }
  setGate(false, true);
  setAudioBusy(false);
  playheadHooks.setPlayUI?.(false);
  try{ playheadHooks.updatePos?.(Play.time) }catch(e){}
  scheduleAudioSleep(3500);
  return true;
}

export function togglePlay(){
  if (Play.playing){ pausePlay(); return; }
  setAudioBusy(true);
  if (!ensureAudio()){ setAudioBusy(false); return; }
  bindContextWatchdog();
  _resumeFails = 0; _lastResumeTry = 0;
  if (!Play.hasStarted) Play.time = 0;
  if (Play.time >= durationNow() - 0.005) Play.time = 0;
  Play.hasStarted = true;
  Play.playing = true;
  playheadHooks.setPlayUI?.(true);
  beginScheduling();
}

export function stopPlay(){
  cancelScheduling();
  Play.playing = false;
  Play.hasStarted = false;
  Play.time = 0; Play.uiTime = 0;
  if (Play.timer){ clearInterval(Play.timer); Play.timer = null; }
  setGate(false, true);
  setAudioBusy(false);
  playheadHooks.setPlayUI?.(false);
  try{ playheadHooks.updatePos?.(0) }catch(e){}
  scheduleAudioSleep(3500);
}

/* 定位（秒）；播放中会从新位置继续 */
export function seekToTime(sec){
  const target = clamp(+sec || 0, 0, durationNow());
  const was = Play.playing;
  if (was){
    cancelScheduling();
    if (Play.timer){ clearInterval(Play.timer); Play.timer = null; }
    try{ setGate(false, true) }catch(e){}
  }
  Play.time = target; Play.uiTime = target; Play.hasStarted = true;
  try{ playheadHooks.updatePos?.(target) }catch(e){}
  if (was){ Play.playing = true; beginScheduling(); }
  return target;
}
