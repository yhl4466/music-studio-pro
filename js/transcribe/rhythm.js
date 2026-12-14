/* [transcribe/rhythm.js] 节奏层：节拍网格、BPM/拍点估计、动态量化
   =========================================================================
   三种时间概念在这里明确分开（需求第七节）：
   · 音频时间 audioTime：秒，事件原始时间，**永不修改**；
   · 音乐时间 musicalTime：拍/小节位置 = (audioTime - phase) / beatSec；
   · 显示量化 displayGrid：仅用于吸附/显示/导入落格，可选、可逆。

   量化不是"把所有音吸附到 1/16"：这里支持
     1/4 · 1/8 · 1/16 · 1/32 · 八分三连 · 十六分三连 · 附点八分 · 附点十六分
     + auto（逐个音在候选网格里选"代价最小且不超过阈值"的那个）
     + off（完全保留真实时间）
   强度 strength∈[0,1] 控制"向网格靠拢多少"，0 = 完全不动。
   ========================================================================= */
import { estimateTempo as dspEstimateTempo } from '../audio/transcribe/rhythm.js';

/* 每个网格的步长（以四分音符拍为单位） */
export const GRIDS = {
  '1/4': { beats: 1, label: '1/4' },
  '1/8': { beats: 0.5, label: '1/8' },
  '1/16': { beats: 0.25, label: '1/16' },
  '1/32': { beats: 0.125, label: '1/32' },
  't8': { beats: 1 / 3, label: '八分三连' },
  't16': { beats: 1 / 6, label: '十六分三连' },
  'd8': { beats: 0.75, label: '附点八分' },
  'd16': { beats: 0.375, label: '附点十六分' },
  auto: { beats: 0.25, label: '自动' },
  off: { beats: 0, label: '不量化' }
};
export function gridSeconds(grid, bpm){
  const g = GRIDS[grid] || GRIDS['1/16'];
  return g.beats * 60 / Math.max(20, bpm || 120);
}
export function gridLabel(grid){ return (GRIDS[grid] || GRIDS['1/16']).label }

/* 从 22050Hz 单声道采样估计 BPM / 拍点。
   做法：帧 RMS 的差分做"起音强度"，再交给已有的自相关节拍估计（DSP 后端同一套）。 */
export function estimateTempo(samples, sampleRate, opts){
  const o = opts || {};
  const hop = o.hop || 256;
  const n = Math.floor((samples.length - hop) / hop) + 1;
  if (n < 16) return { bpm: 0, beats: [], beatSec: 0, confidence: 0, meterN: 4, meterD: 4, fps: sampleRate / hop };
  const fps = sampleRate / hop;
  const rms = new Float32Array(n);
  for (let i = 0; i < n; i++){
    let s = 0;
    const off = i * hop;
    for (let j = 0; j < hop; j++) s += samples[off + j] * samples[off + j];
    rms[i] = Math.sqrt(s / hop);
  }
  const flux = new Float32Array(n);
  let max = 0;
  for (let i = 1; i < n; i++){
    const d = rms[i] - rms[i - 1];
    flux[i] = d > 0 ? d : 0;
    if (flux[i] > max) max = flux[i];
  }
  if (max > 1e-9) for (let i = 0; i < n; i++) flux[i] /= max;
  const t = dspEstimateTempo(flux, fps, samples.length / sampleRate);
  const bpm = t.bpm > 0 ? Math.round(t.bpm * 10) / 10 : 0;
  return {
    bpm,
    beatSec: bpm > 0 ? 60 / bpm : 0,
    beats: t.beats || [],
    confidence: Math.min(1, (t.strength || 0) * 4),
    meterN: 4, meterD: 4,            // 拍号检测不可靠：默认 4/4，UI 允许手改
    meterConfidence: 0.3,
    fps,
    source: 'onset-autocorr'
  };
}

/* 把秒吸附到网格（带相位与强度）。phase 是第一个网格点的秒偏移。 */
function snapSeconds(t, step, strength, phase){
  if (!(step > 0)) return t;
  const k = Math.round((t - phase) / step);
  const q = Math.max(0, phase + k * step);
  return t + (q - t) * strength;
}

/* 动态量化：返回**新事件**（不改原数组）。
   opts: { bpm, grid, strength, phase, autoMaxDev } */
export function quantizeEvents(events, opts){
  const o = opts || {};
  const bpm = o.bpm > 0 ? o.bpm : 120;
  const strength = Math.max(0, Math.min(1, o.strength != null ? o.strength : 1));
  const phase = o.phase || 0;
  const grid = o.grid || '1/16';
  const autoCandidates = ['1/8', '1/16', 't8', 't16', 'd8'];
  return events.map(e => {
    const durSec = Math.max(0.01, e.offset - e.onset);
    let useGrid = grid;
    if (grid === 'auto'){
      /* 逐个音选择"吸附代价最小"的候选网格；误差超过 autoMaxDev（默认 1/3 个 1/16）就保留原时间 */
      let best = null;
      for (const g of autoCandidates){
        const step = gridSeconds(g, bpm);
        const q = phase + Math.round((e.onset - phase) / step) * step;
        const err = Math.abs(q - e.onset);
        if (!best || err < best.err) best = { g, err, step };
      }
      const tol = o.autoMaxDev != null ? o.autoMaxDev : gridSeconds('1/16', bpm) / 3;
      if (!best || best.err > tol) return Object.assign({}, e);
      useGrid = best.g;
    }
    if (useGrid === 'off' || GRIDS[useGrid].beats === 0) return Object.assign({}, e);
    const step = gridSeconds(useGrid, bpm);
    const onset = Math.max(0, snapSeconds(e.onset, step, strength, phase));
    let offset = snapSeconds(e.offset, step, strength, phase);
    const minDur = Math.max(0.03, step * (o.minDurRatio != null ? o.minDurRatio : 0.5));
    if (offset <= onset + 1e-6) offset = onset + Math.max(minDur, durSec * 0.5);
    return Object.assign({}, e, { onset, offset, grid: useGrid });
  });
}

/* 估算"最适合的网格"：给每个候选算平均吸附误差（用于 UI 的自动建议） */
export function suggestGrid(events, bpm){
  const cands = ['1/4', '1/8', '1/16', '1/32', 't8', 't16', 'd8', 'd16'];
  let best = null;
  for (const g of cands){
    const step = gridSeconds(g, bpm);
    let err = 0;
    for (const e of events){
      const k = Math.round(e.onset / step);
      err += Math.abs(e.onset - k * step);
    }
    const avg = events.length ? err / events.length : 1e9;
    /* 惩罚过细网格：同样误差下优先粗网格（否则永远选 1/32） */
    const score = avg + step * 0.08;
    if (!best || score < best.score) best = { grid: g, score, avgErr: avg, step };
  }
  return best;
}

/* 时间轴：把拍点映射成小节/拍，用于 UI 的标尺与"音乐时间"显示 */
export function timeMap(ir){
  const tm = (ir && ir.timeMap) || {};
  const bpm = tm.bpm > 0 ? tm.bpm : 120;
  const beatSec = 60 / bpm;
  const meterN = tm.meterN || 4;
  return {
    bpm, beatSec, meterN,
    barSec: beatSec * meterN,
    beats: tm.beats || [],
    toMusical(sec){ return { beat: sec / beatSec, bar: Math.floor(sec / (beatSec * meterN)) + 1 } }
  };
}
