/* [io/eventimport.js] Event IR → 工程音符（多轨 + 三种导入方式）
   =========================================================================
   这是"识别系统"与"工作站"之间唯一的写入口。三种方式共用一套写入器：

     new      追加为新音轨（保留原工程）
     replace  替换目标音轨（清空该轨原有音符后写入；音域随识别结果重规划）
     merge    合并进目标音轨（保留原音符；同音高重叠按"更长优先"，越界音符跳过并计数）

   时间：默认写 t.prec（精确时值，u=1/60 步），支持复音/重叠/非量化；
        可选写到 t.pat（16 分网格），但**只有与 16 分格整数倍兼容的网格**才能落格
        （三连音/附点/1/32 会自动退回 prec，绝不为了落格而篡改时值）。
   ========================================================================= */
import { proj, newTrack, allocPat, ensurePatSizes, rowMidi, SPB, MAX_BARS } from '../core/state.js';
import { trackRows, octRowsOf, keyBaseMidi, degSemi, setAcc, PREC_U_PER_STEP } from '../core/theory.js';
import { hooks } from '../core/util.js';
import { beginEdit, commitEdit, markDirtyUI, setPendingPre } from './project.js';
import { rebuildEvents } from '../audio/engine.js';
import { gridSeconds, GRIDS } from '../transcribe/rhythm.js';

export const STEPS_PER_BEAT = 4;
export function stepSeconds(bpm){ return 60 / Math.max(20, bpm || 120) / STEPS_PER_BEAT }

/* 网格是否与 pat 的 16 分格兼容（网格步长必须是 1/4 拍的整数倍） */
export function gridFitsPat(grid){
  const g = GRIDS[grid] || GRIDS['1/16'];
  if (!(g.beats > 0)) return false;
  const steps = g.beats * 4;
  return Math.abs(steps - Math.round(steps)) < 1e-9 && Math.round(steps) >= 1;
}

export function planTrackRange(events, opts){
  const o = opts || {};
  const key = o.key || proj.key || 'C';
  const mode = o.mode || proj.mode || 'major';
  let lo = Infinity, hi = -Infinity;
  for (const e of events){
    const m = Math.round(e.pitch);
    if (!isFinite(m)) continue;
    if (m < lo) lo = m;
    if (m > hi) hi = m;
  }
  if (!isFinite(lo)) { lo = 60; hi = 72; }
  let oct = Math.max(1, Math.min(7, Math.floor(lo / 12) - 1));
  let base = keyBaseMidi(key, oct);
  let guard = 0;
  while (base > lo && oct > 1 && guard++ < 8){ oct--; base = keyBaseMidi(key, oct); }
  let octs = Math.max(2, Math.ceil((hi - base) / 12));
  octs = Math.max(2, Math.min(8, octs));
  let rows = octRowsOf(octs);
  while (base + degSemi(mode, rows - 1) < hi && octs < 8){ octs++; rows = octRowsOf(octs); }
  return { keyOct: oct, rows, shift: 0, base, octs, lo, hi };
}
export function findRowWithAcc(t, midi){
  const rows = trackRows(t);
  let best = 0, bd = 99, bacc = 0;
  for (let r = 0; r < rows; r++){
    const nat = rowMidi(t, r), d = Math.abs(midi - nat), a = midi - nat;
    if (d < bd || (d === bd && bacc < 0 && a > 0)){ bd = d; best = r; bacc = a; }
  }
  return { row: best, acc: bacc, dist: bd };
}

/* 统计一轨现有音符数（pat 格子 + prec 条目） */
export function countTrackNotes(t){
  if (!t) return 0;
  let n = 0;
  if (t.pat) for (const col of t.pat) for (const v of col) if (v > 0) n++;
  n += (t.prec || []).length;
  return n;
}

/* =========================================================================
   写入器：把事件写进一条已存在的音轨
   opts: { bpm, representation:'exact'|'grid', grid, steps, planRange }
   返回 { placed, gridNotes, precNotes, skipped, outOfRange, maxStep }
   ========================================================================= */
export function writeEventsToTrack(track, events, opts){
  const o = opts || {};
  const bpm = o.bpm > 0 ? o.bpm : (proj.bpm || 120);
  const rep = o.representation === 'grid' && gridFitsPat(o.grid || '1/16') ? 'grid' : 'exact';
  const grid = o.grid || '1/16';
  const cellSec = rep === 'grid' ? gridSeconds(grid, bpm) : 0;
  const stepSec = stepSeconds(bpm);
  const steps = Math.max(16, Math.round(o.steps || proj.steps || 16));
  if (o.planRange){
    const range = planTrackRange(events, o);
    track.rows = range.rows;
    track.keyOct = range.keyOct;
  }
  if (!track.pat || track.pat.length !== steps) allocPat(track, steps, trackRows(track));
  const rows = trackRows(track);
  let placed = 0, gridNotes = 0, precNotes = 0, skipped = 0, outOfRange = 0, maxStep = 0;
  const seen = new Set();
  for (const e of events){
    const midi = Math.round(e.pitch);
    if (!isFinite(midi) || !(e.offset > e.onset)){ skipped++; continue; }
    const hit = findRowWithAcc(track, midi);
    if (hit.dist > 1.5){ outOfRange++; skipped++; continue; }
    const row = hit.row;
    if (row < 0 || row >= rows){ outOfRange++; skipped++; continue; }
    const acc = (hit.acc === 1 || hit.acc === -1) ? hit.acc : 0;
    const vel = Math.min(1, Math.max(0.05, (e.velocity != null ? e.velocity / 127 : 0.8)));
    if (rep === 'grid'){
      const s0 = Math.round(e.onset / cellSec) * Math.round(cellSec / stepSec);
      const durS = Math.max(1, Math.round((e.offset - e.onset) / cellSec)) * Math.round(cellSec / stepSec);
      if (s0 < 0 || s0 >= steps){ skipped++; continue; }
      const key = 'g' + s0 + '|' + row;
      if (seen.has(key)){ skipped++; continue; }
      seen.add(key);
      const n = Math.min(durS, steps - s0);
      for (let k = 0; k < n; k += Math.max(1, Math.round(cellSec / stepSec))){
        const s = s0 + k;
        if (s >= steps) break;
        track.pat[s][row] = Math.max(track.pat[s][row] || 0, k === 0 ? vel : vel * 0.9);
      }
      if (acc) setAcc(track, s0, row, acc);
      maxStep = Math.max(maxStep, s0 + n);
      placed++; gridNotes++;
    } else {
      const st = e.onset / stepSec;
      if (!(st >= 0) || st >= steps){ skipped++; continue; }
      const step = Math.floor(st);
      const u = step * PREC_U_PER_STEP + Math.round((st - step) * PREC_U_PER_STEP);
      const durU = Math.max(1, Math.round((e.offset - e.onset) / stepSec * PREC_U_PER_STEP));
      if (u + durU > steps * PREC_U_PER_STEP){ skipped++; continue; }
      /* 与已有 prec 冲突处理：完全重合去重；重叠超过 50% 时"更长优先" */
      let drop = -1;
      for (let i = 0; i < track.prec.length; i++){
        const p = track.prec[i];
        if (p.row !== row) continue;
        const pEnd = p.u + (p.durU || PREC_U_PER_STEP);
        const nEnd = u + durU;
        if (Math.abs(p.u - u) <= 1 && Math.abs(pEnd - nEnd) <= 2){ drop = -2; break; }
        const ov = Math.min(pEnd, nEnd) - Math.max(p.u, u);
        if (ov > 0 && ov / Math.min(pEnd - p.u, nEnd - u) > 0.5){
          drop = (pEnd - p.u) >= durU ? -2 : i;
          break;
        }
      }
      if (drop === -2){ skipped++; continue; }
      if (drop >= 0) track.prec.splice(drop, 1);
      const key = 'p' + u + '|' + row;
      if (seen.has(key)){ skipped++; continue; }
      seen.add(key);
      track.prec.push({ row, u, durU, vel });
      if (acc) setAcc(track, step, row, acc);
      maxStep = Math.max(maxStep, Math.ceil((u + durU) / PREC_U_PER_STEP));
      placed++; precNotes++;
    }
  }
  return { placed, gridNotes, precNotes, skipped, outOfRange, maxStep };
}

/* 新建一条轨（纯构造，不改 proj） */
export function buildTrackFromIR(irTrack, opts){
  const o = opts || {};
  const events = (irTrack.events || []).slice().sort((a, b) => a.onset - b.onset || a.pitch - b.pitch);
  const range = planTrackRange(events, o);
  const rows = o.rows && o.rows >= 7 ? o.rows : range.rows;
  const keyOct = o.keyOct && o.keyOct >= 1 ? o.keyOct : range.keyOct;
  const steps = Math.max(16, Math.round(o.steps || 16));
  const t = newTrack('mel', o.role || 'lead', {
    name: o.name || (irTrack.name ? '识别 · ' + irTrack.name : '音频识别 · 旋律'),
    rows, keyOct, shift: 0
  });
  allocPat(t, steps, rows);
  const r = writeEventsToTrack(t, events, Object.assign({}, o, { steps, planRange: false }));
  return { track: t, range: Object.assign({}, range, { rows, keyOct }), ...r };
}

/* 预估：需要多少列/小节、是否截断 */
export function previewImport(ir, opts){
  const o = opts || {};
  const bpm = o.bpm > 0 ? o.bpm : (proj.bpm || 120);
  const stepSec = stepSeconds(bpm);
  let last = 0;
  ir.tracks.forEach(t => t.events.forEach(e => { const s = (e.offset + 0.001) / stepSec; if (s > last) last = s; }));
  const spb = SPB();
  const need = Math.max(spb, Math.ceil((last + 1) / spb) * spb);
  const limit = MAX_BARS * spb;
  return { needSteps: need, steps: Math.min(limit, Math.max(16, need)), bars: Math.round(Math.min(limit, Math.max(16, need)) / spb), truncated: need > limit, limitSteps: limit, bpm };
}

/* 目标预览：替换/合并会影响多少现有音符 */
export function previewImportIR(ir, opts){
  const o = opts || {};
  const applyBpm = o.applyBpm !== false;
  const bpm = o.bpm > 0 ? o.bpm : (proj.bpm || 120);
  const convBpm = applyBpm ? bpm : (proj.bpm || 120);
  const targetMode = o.targetMode || 'new';
  const ti = o.targetIndex != null ? o.targetIndex : -1;
  const target = proj.tracks[ti] || null;
  const pv = previewImport(ir, { bpm: convBpm });
  const incoming = ir.tracks.reduce((a, t) => a + t.events.length, 0);
  return {
    targetMode, targetIndex: ti, targetName: target ? target.name : '',
    existingNotes: target ? countTrackNotes(target) : 0,
    incomingNotes: incoming,
    willReplace: targetMode === 'replace' && target ? countTrackNotes(target) : 0,
    multiTrack: ir.tracks.length > 1,
    ...pv
  };
}

/* =========================================================================
   导入（唯一改 proj 的入口；一个事务，失败完整回滚）
   opts: {
     bpm, applyBpm, role, name,
     representation: 'exact' | 'grid', grid, strength,
     targetMode: 'new' | 'replace' | 'merge', targetIndex
   }
   ========================================================================= */
export function importEventIR(ir, opts){
  const o = opts || {};
  if (!ir || !ir.tracks || !ir.tracks.some(t => t.events && t.events.length)) throw new Error('没有可导入的音符');
  const targetMode = o.targetMode === 'replace' || o.targetMode === 'merge' ? o.targetMode : 'new';
  if (targetMode !== 'new' && ir.tracks.length > 1) throw new Error('多轨识别结果只能追加为新音轨；请先合并或分次导入');
  const applyBpm = o.applyBpm !== false;
  const bpm = o.bpm > 0 ? o.bpm : (proj.bpm || 120);
  const convBpm = applyBpm ? bpm : (proj.bpm || 120);
  const grid = o.grid || '1/16';
  const representation = o.representation === 'grid' ? 'grid' : 'exact';
  const pv = previewImport(ir, { bpm: convBpm });
  const steps = Math.min(pv.limitSteps, Math.max(16, pv.needSteps));

  let target = null, targetIdx = -1;
  if (targetMode !== 'new'){
    targetIdx = o.targetIndex != null ? Math.round(o.targetIndex) : -1;
    target = proj.tracks[targetIdx] || null;
    if (!target) throw new Error('目标音轨不存在（可能已被删除）');
    if (target.kind === 'drum') throw new Error('不能把识别结果导入鼓组轨；请选择旋律轨');
  }

  /* 先纯构造（new 模式），所有异常都发生在动 proj 之前 */
  const built = targetMode === 'new'
    ? ir.tracks.filter(t => t.events.length).map((t, i) => buildTrackFromIR(t, {
        bpm: convBpm, steps, representation, grid,
        /* 分轨识别的每条 IR 轨自带 role（人声→lead、贝斯→bass…）；单轨时仍用面板选择的角色 */
        role: t.role || o.role || 'lead',
        /* 多轨时保留 stem 名（人声/贝斯…），不再用 #1 #2 这种没信息量的后缀 */
        name: (ir.tracks.length > 1 && t.name)
          ? (o.name ? o.name + ' · ' + t.name : t.name)
          : o.name
      }))
    : null;
  if (built && !built.some(b => b.placed > 0)) throw new Error('没有音符能落进当前调式/音域，请调整调性或音域后重试');

  beginEdit();
  const prev = { steps: proj.steps, sel: proj.sel, bpm: proj.bpm };
  const snapshot = target ? {
    pat: target.pat.map(col => col.slice()), prec: (target.prec || []).map(p => Object.assign({}, p)),
    acc: JSON.parse(JSON.stringify(target.acc || {})), rows: target.rows, keyOct: target.keyOct, steps: target.steps
  } : null;
  const added = [];
  try {
    if (applyBpm) proj.bpm = bpm;
    if (steps > proj.steps) proj.steps = steps;

    let result;
    if (targetMode === 'new'){
      for (const b of built){ proj.tracks.push(b.track); added.push(b.track); }
      proj.sel = proj.tracks.length - 1;
      result = { placed: built.reduce((a, b) => a + b.placed, 0), gridNotes: built.reduce((a, b) => a + b.gridNotes, 0), precNotes: built.reduce((a, b) => a + b.precNotes, 0), skipped: built.reduce((a, b) => a + b.skipped, 0), outOfRange: built.reduce((a, b) => a + (b.outOfRange || 0), 0) };
    } else {
      const events = ir.tracks[0].events;
      if (targetMode === 'replace'){
        /* 替换：清空该轨后按识别结果重规划音域（旧音符本来就要被替换，改 keyOct 安全） */
        target.prec = [];
        target.acc = {};
        target.steps = steps;
        allocPat(target, steps, trackRows(target));
      } else {
        /* 合并：保留原音域（改 keyOct 会让旧音符变调），越界的新音符跳过并计数 */
        if (!target.prec) target.prec = [];
        if (!target.pat || target.pat.length !== proj.steps) allocPat(target, proj.steps, trackRows(target));
      }
      result = writeEventsToTrack(target, events, {
        bpm: convBpm, representation, grid, steps: proj.steps,
        planRange: targetMode === 'replace'
      });
      proj.sel = targetIdx;
    }
    ensurePatSizes();
    rebuildEvents();
    hooks.ui && hooks.ui.structural && hooks.ui.structural(true);
    hooks.ui && hooks.ui.syncBpmUI && hooks.ui.syncBpmUI();
    markDirtyUI();
    commitEdit();
    return Object.assign({ ok: true, targetMode, targetIndex: targetIdx, tracks: added, steps: proj.steps, bars: Math.round(proj.steps / SPB()), bpmApplied: applyBpm ? bpm : (proj.bpm || 120), truncated: pv.truncated, representation, grid }, result);
  } catch (e){
    proj.steps = prev.steps; proj.sel = prev.sel; proj.bpm = prev.bpm;
    for (const t of added){ const i = proj.tracks.indexOf(t); if (i >= 0) proj.tracks.splice(i, 1); }
    if (target && snapshot){
      target.pat = snapshot.pat; target.prec = snapshot.prec; target.acc = snapshot.acc;
      target.rows = snapshot.rows; target.keyOct = snapshot.keyOct; target.steps = snapshot.steps;
    }
    setPendingPre(null);
    throw e;
  }
}
