/* [ai/grid-adapter.js] AI 规则算法仍是网格驱动：这里做一次性双向转换。
   对外工程始终是 schema v2 notes；AI 生成在临时网格上进行，结束后立刻转回 notes（不保留 pat/prec）。 */
import { keyBaseMidi, degSemi, PREC_U_PER_STEP, KIT } from '../core/theory.js';
import { normalizeDawProject, DRUM_KIT_MIDI } from '../core/daw-state.js';

const U = PREC_U_PER_STEP;
function nearestDrumRow(midi){
  const m = Math.round(+midi || 36);
  let best = 0, bd = Infinity;
  for (let i = 0; i < DRUM_KIT_MIDI.length; i++){ const d = Math.abs(DRUM_KIT_MIDI[i] - m); if (d < bd){ bd = d; best = i; } }
  return best;
}
export function toGrid(proj){
  if (proj && proj.steps && Array.isArray(proj.tracks) && proj.tracks.every(t => Array.isArray(t.pat))) return proj;
  const bpm = Math.max(20, +proj.bpm || 120), meterN = Math.max(1, proj.meterN || 4), meterD = proj.meterD || 4;
  const stepDur = 60 * meterD / (bpm * 16);
  const spb = Math.max(1, Math.round(meterN * 4 * 4 / meterD));
  const need = Math.ceil(Math.max(4, +proj.duration || 4) / stepDur);
  let steps = Math.max(spb * 2, Math.ceil(need / spb) * spb);
  steps = Math.min(steps, 256 * spb);
  proj.steps = steps; proj.spb = 16;
  const keyBase = keyBaseMidi(proj.key || 'C', proj.keyOct || 4);
  for (const t of (proj.tracks || [])){
    const notes = Array.isArray(t.notes) ? t.notes : [];
    let mn = 127, mx = 0;
    for (const n of notes){ const p = Math.round(+n.pitch || 60); if (p < mn) mn = p; if (p > mx) mx = p; }
    if (!notes.length){ mn = 60; mx = 72; }
  let keyOct = Math.max(1, Math.min(7, Math.floor(mn / 12) - 1));
    let base = keyBaseMidi(proj.key || 'C', keyOct);
    while (base > mn && keyOct > 1){ keyOct--; base = keyBaseMidi(proj.key || 'C', keyOct); }
    const octs = Math.max(2, Math.min(8, Math.ceil((mx - base) / 12) + 1));
    const rows = octs * 7 + 1;
    t.keyOct = keyOct; t.shift = 0; t.rows = rows;
    t.pat = Array.from({ length: steps }, () => new Array(rows).fill(0));
    t.prec = []; t.acc = {};
    delete t.notes;
    for (const n of notes){
      const s0 = Math.max(0, Math.min(steps - 1, Math.round((+n.start || 0) / stepDur)));
      const nSteps = Math.max(1, Math.round((+n.dur || .1) / stepDur));
      const vel = Math.max(0.05, Math.min(1, +n.vel || .8));
      if (t.kind === 'drum'){
        const row = nearestDrumRow(n.pitch);
        for (let k = 0; k < nSteps && s0 + k < steps; k++) t.pat[s0 + k][row] = Math.max(t.pat[s0 + k][row] || 0, k === 0 ? vel : vel * 0.9);
      } else {
        const p = Math.round(+n.pitch || 60);
        let bestRow = 0, bd = 1e9, bacc = 0;
        for (let r = 0; r < rows; r++){
          const nat = base + shift0(t) + degSemi(proj.mode || 'major', r);
          const d = Math.abs(p - nat);
          if (d < bd){ bd = d; bestRow = r; bacc = p - nat; }
        }
        for (let k = 0; k < nSteps && s0 + k < steps; k++) t.pat[s0 + k][bestRow] = Math.max(t.pat[s0 + k][bestRow] || 0, k === 0 ? vel : vel * 0.9);
        if (Math.abs(bacc) === 1){
          t.acc[s0] = t.acc[s0] || {};
          t.acc[s0][bestRow] = bacc;
        }
      }
    }
  }
  return proj;
}
function shift0(t){ return +t.shift || 0; }

/* 临时网格 → schema v2（原地替换 proj 内容，保持对象引用不变） */
export function toDaw(proj){
  const data = {
    schema: 1, name: proj.name, bpm: proj.bpm, swing: proj.swing, meterN: proj.meterN, meterD: proj.meterD,
    masterVol: proj.masterVol, key: proj.key, mode: proj.mode, keyOct: proj.keyOct, steps: proj.steps,
    sel: proj.sel, duration: proj.duration,
    tracks: (proj.tracks || []).map(t => ({
      id: t.id, kind: t.kind, role: t.role, name: t.name, color: t.color, engine: t.engine,
      osc: t.osc, cut: t.cut, res: t.res, env: t.env, detune: t.detune, nOsc: t.nOsc,
      vol: t.vol, pan: t.pan, reverb: t.reverb, delay: t.delay, mute: t.mute, solo: t.solo,
      shift: t.shift, rows: t.rows, keyOct: t.keyOct, pat: t.pat, prec: t.prec, acc: t.acc,
    })),
  };
  const p = normalizeDawProject(data);
  for (const k of Object.keys(proj)) delete proj[k];
  Object.assign(proj, p);
  return proj;
}