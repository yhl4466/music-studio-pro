/* [render.js] 离线渲染导出 WAV（schema v2：按 notes 秒调度，不再走网格 fireStep） */
import { proj } from '../core/state.js';
import { buildGraph } from './master.js';
import { rebuildEvents, scheduleProjectNotes } from './engine.js';
import { ensureProjectDuration } from '../core/daw-state.js';
import { toast, downloadBlob, exportProgressStart, exportProgressSet, exportProgressStop } from '../core/util.js';

export function encodeWav(buffer){
  const numCh = Math.min(2, buffer.numberOfChannels);
  const sr = buffer.sampleRate, len = buffer.length, block = numCh * 2, dataSize = len * block;
  const buf = new ArrayBuffer(44 + dataSize), v = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); ws(8, 'WAVE'); ws(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, numCh, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * block, true); v.setUint16(32, block, true); v.setUint16(34, 16, true);
  ws(36, 'data'); v.setUint32(40, dataSize, true);
  const chs = []; for (let c = 0; c < numCh; c++) chs.push(buffer.getChannelData(c));
  let off = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < numCh; c++){
    let s = chs[c][i]; s = Math.max(-1, Math.min(1, s));
    v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true); off += 2;
  }
  return new Blob([buf], { type: 'audio/wav' });
}

export async function exportWavRender(){
  const bpm0 = proj.bpm;
  if (!proj.tracks || !proj.tracks.length) return toast('没有可导出的音符', 'err');
  rebuildEvents();
  ensureProjectDuration(proj, 0);
  const end = Math.max(1, +proj.duration || 1);
  let maxDur = 0;
  for (const t of proj.tracks) for (const n of t.notes || []) maxDur = Math.max(maxDur, +n.dur || 0);
  const tailNeed = Math.min(8, Math.max(2.6, maxDur + 0.9));
  const total = end + tailNeed;
  const sr = 44100;
  const oc = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(2, Math.ceil(total * sr), sr);
  const G = buildGraph(oc);
  exportProgressStart('🎧 调度音符中…');
  try{
    const n = scheduleProjectNotes(oc, G.master, { start: 0, end });
    exportProgressSet(84);
    exportProgressStart('🎧 正在离线渲染（渲染完成后自动收尾）…');
    const buf = await oc.startRendering();
    const cl = oc.close; try{ if (typeof cl === 'function') await cl.call(oc); }catch(e){}
    const blob = encodeWav(buf);
    const secs = (buf.length / sr).toFixed(1);
    downloadBlob(blob, (proj.name || 'song').replace(/[\\/:*?"<>|]/g, '_') + '_' + bpm0 + 'bpm.wav');
    exportProgressStop(true);
    toast('已导出 WAV · ' + secs + ' 秒 · ' + n + ' 个音 · ' + end.toFixed(1) + ' 秒曲长', 'ok');
  }catch(e){ exportProgressStop(false); toast('渲染失败：' + e.message, 'err'); }
}
