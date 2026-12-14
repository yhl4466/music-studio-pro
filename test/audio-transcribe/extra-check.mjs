// [test/audio-transcribe/extra-check.mjs] Event IR / 导入适配器 / 后端接口 的边界测试
// 前置：node test/audio-transcribe/serve.mjs 8098
import { launch } from './cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : ''));
  if (!ok) process.exitCode = 1;
}
const b = await launch({ width: 1300, height: 900, extraArgs: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  await sleep(400);

  /* 1. Event IR 基本契约 */
  const ir = await p.eval(`(async()=>{
    const E = await import('/js/transcribe/eventir.js');
    const base = E.createEventIR({ duration: 10, tracks: [{ name: 'T', events: [
      E.noteEvent({ onset: 0.53, offset: 1.0, pitch: 60, confidence: 0.9 }),
      E.noteEvent({ onset: 0.53, offset: 0.9, pitch: 64, confidence: 0.2 }),
      E.noteEvent({ onset: 0.24, offset: 0.7, pitch: 67, confidence: 0.5 }),
      E.noteEvent({ onset: 2.0, offset: 2.5, pitch: 72, confidence: 0.8 })
    ] }] });
    /* 过滤：只留 A（置信度 0.9 + 音高 60 在范围内）；B 置信度不够、C 音高越界、D 音高越界 */
    const filtered = E.filterIR(base, { minConfidence: 0.35, minDuration: 0.1, minPitch: 60, maxPitch: 62 });
    const q0 = E.quantizeIR(base, { bpm: 120, gridSteps: 1, strength: 0 });
    const q1 = E.quantizeIR(base, { bpm: 120, gridSteps: 1, strength: 1 });
    const round = E.parseIR(E.serializeIR(base));
    return {
      version: base.version, timeUnit: base.timeUnit,
      kept: base.tracks[0].events.length,
      rawAfterFilter: base.tracks[0].events.length,      // 原 IR 不被过滤修改
      filtered: filtered.tracks[0].events.length,
      q0: q0.tracks[0].events.map(e => +e.onset.toFixed(4)),
      q1: q1.tracks[0].events.map(e => +e.onset.toFixed(4)),
      roundTrip: round.tracks[0].events.length === base.tracks[0].events.length,
      stats: E.irStats(base)
    };
  })()`, { timeout: 60000 });
  check('Event IR 保留全部合法事件', ir.kept === 4, JSON.stringify(ir.kept));
  check('过滤返回新 IR，不修改原始结果', ir.rawAfterFilter === 4 && ir.filtered === 1, JSON.stringify({ raw: ir.rawAfterFilter, filtered: ir.filtered }));
  check('量化强度 0 = 不变，1 = 完全吸附', JSON.stringify(ir.q0) === JSON.stringify([0.24,0.53,0.53,2]) && JSON.stringify(ir.q1) === JSON.stringify([0.25,0.5,0.5,2]), JSON.stringify({ q0: ir.q0, q1: ir.q1 }));
  check('IR 可序列化并原样恢复', ir.roundTrip === true);

  /* 2. 导入适配器：复音 / 重叠 / 精确时值 / BPM 处理 */
  const imp = await p.eval(`(async()=>{
    const E = await import('/js/transcribe/eventir.js');
    const IM = await import('/js/io/eventimport.js');
    const s = await import('/js/core/state.js');
    const P = await import('/js/io/project.js');
    const mk = (notes, dur) => E.createEventIR({ duration: dur, tracks: [{ name: 'poly', events: notes.map(n => E.noteEvent(n)) }] });
    /* 复音：同一时刻 3 个音高 + 同音高前后重叠 + 完全重复项 */
    const chord = mk([
      { onset: 0.25, offset: 1.25, pitch: 60, confidence: 0.9 },
      { onset: 0.25, offset: 1.25, pitch: 64, confidence: 0.9 },
      { onset: 0.25, offset: 1.25, pitch: 67, confidence: 0.9 },
      { onset: 0.25, offset: 1.25, pitch: 60, confidence: 0.9 },
      { onset: 0.75, offset: 1.75, pitch: 60, confidence: 0.8 }
    ], 3);
    const bpmBefore = s.proj.bpm;
    const r1 = IM.importEventIR(chord, { bpm: 137, applyBpm: false, representation: 'exact' });
    const t1 = r1.tracks[0];
    const byT = {};
    (t1.notes || []).forEach(n => { const k = Math.round(n.start * 1000); (byT[k] = byT[k] || []).push(n.pitch); });
    let polyGroups = 0; for (const k in byT) if (byT[k].length >= 2) polyGroups++;
    /* 时间精度：识别结果以秒为单位直接写入，0.25s 不随工程 BPM 漂移 */
    const sec = t1.notes[0].start;
    const afterBpm = s.proj.bpm;
    const tracksAfter = s.proj.tracks.length;
    P.doUndo(); await new Promise(r => setTimeout(r, 120));
    const n2 = s.proj.tracks.length;
    return {
      placed: r1.placed, notes: t1.notes.length, polyGroups, sec: +sec.toFixed(4),
      bpmBefore, afterBpm, bpmUnchanged: afterBpm === bpmBefore,
      undoneTracks: n2, tracksAfter, dup: r1.skipped
    };
  })()`, { timeout: 60000 });
  check('复音/重叠音符全部写入时间音符', imp.placed === 4 && imp.notes === 4, JSON.stringify(imp));
  check('完全重复的同音高音符被去重', imp.dup >= 1, 'skipped=' + imp.dup);
  check('同一时刻存在多个音高（真复音）', imp.polyGroups >= 1, 'groups=' + imp.polyGroups);
  check('不应用 BPM 时用工程 BPM 换算（时间不漂移）', imp.bpmUnchanged && Math.abs(imp.sec - 0.25) < 0.002, JSON.stringify({ sec: imp.sec, bpm: imp.beforeBpm }));
  check('导入可撤销', imp.undoneTracks === imp.tracksAfter - 1, JSON.stringify(imp));

  /* 3. 旧 representation='grid' 调用仍写入时间音符（不再有网格） */
  const grid = await p.eval(`(async()=>{
    const E = await import('/js/transcribe/eventir.js');
    const IM = await import('/js/io/eventimport.js');
    const s = await import('/js/core/state.js');
    const P = await import('/js/io/project.js');
    const ir = E.createEventIR({ duration: 4, tracks: [{ events: [
      { type:'note', onset: 0.06, offset: 0.55, pitch: 60, velocity: 100, confidence: 0.9 },
      { type:'note', onset: 0.07, offset: 0.52, pitch: 64, velocity: 100, confidence: 0.9 },
      { type:'note', onset: 1.02, offset: 1.4, pitch: 67, velocity: 90, confidence: 0.9 }
    ] }] });
    const r = IM.importEventIR(ir, { bpm: 120, applyBpm: false, representation: 'grid', gridSteps: 1 });
    const t = r.tracks[0];
    const poly = t.notes.filter(n => Math.abs(n.start - 0.06) < 0.03 || Math.abs(n.start - 0.07) < 0.03).length;
    P.doUndo(); await new Promise(r => setTimeout(r, 100));
    return { placed: r.placed, grid: r.gridNotes, prec: r.precNotes, notes: t.notes.length, poly, hasPat: !!t.pat };
  })()`, { timeout: 60000 });
  check('旧 grid 参数按时间音符导入（保留复音、不再写 pat）', grid.placed === 3 && grid.grid === 0 && grid.notes === 3 && grid.poly >= 2 && !grid.hasPat, JSON.stringify(grid));
  /* 4. 单旋律 DSP 后端通过统一接口产出 Event IR */
  const mono = await p.eval(`(async()=>{
    const T = await import('/js/transcribe/index.js');
    const backend = T.createBackend('mono-dsp');
    await backend.initialize();
    const blob = await (await fetch('/test/audio-transcribe/fixtures/melody.wav')).blob();
    const dec = await T.decodeForTranscription(new File([blob], 'melody.wav'));
    const ir = await backend.transcribe(dec.samples, {}, {});
    const evs = ir.tracks[0].events;
    await backend.dispose();
    return { backend: ir.source.backend, n: evs.length, first: evs.slice(0, 3).map(e => e.pitch), hasConf: evs.every(e => e.confidence >= 0 && e.confidence <= 1) };
  })()`, { timeout: 180000 });
  check('DSP 兜底后端也走 Event IR 接口', mono.backend === 'mono-dsp' && mono.n >= 2 && mono.hasConf, JSON.stringify(mono));

  /* 5. 失败路径：全部音高超出音域 → 抛错且不改工程 */
  const fail = await p.eval(`(async()=>{
    const E = await import('/js/transcribe/eventir.js');
    const IM = await import('/js/io/eventimport.js');
    const s = await import('/js/core/state.js');
    const n0 = s.proj.tracks.length, dur0 = s.proj.duration;
    const ir = { version: 1, timeUnit: 'seconds', duration: 2, tracks: [{ events: [{ type: 'note', onset: 0.1, offset: 0.5, pitch: 200, velocity: 90, confidence: 0.9 }] }] };
    let msg = '';
    try { IM.importEventIR(ir, { bpm: 120, applyBpm: false }); } catch (e) { msg = e.message; }
    return { msg, tracks: s.proj.tracks.length, dur: s.proj.duration, n0, dur0 };
  })()`, { timeout: 60000 });
  check('无可导入音符时报错且工程不变', /没有.*音符/.test(fail.msg) && fail.tracks === fail.n0 && fail.dur === fail.dur0, JSON.stringify(fail));

  /* 6. 替换 / 合并导入 */
  const modes = await p.eval(`(async()=>{
    const E = await import('/js/transcribe/eventir.js');
    const IM = await import('/js/io/eventimport.js');
    const s = await import('/js/core/state.js');
    const P = await import('/js/io/project.js');
    /* 注意：doUndo 会 setProj 换对象，必须每次重新读 s.proj（不能缓存） */
    const cur = () => s.proj;
    const ti = cur().tracks.findIndex(t => t.kind !== 'drum');
    const before = IM.countTrackNotes(cur().tracks[ti]);
    const mk = (notes) => E.createEventIR({ duration: 6, tracks: [{ name: 'x', events: notes.map(n => E.noteEvent(n)) }] });
    /* 替换：目标轨原有音符应被清空，只留识别结果 */
    const ir1 = mk([{ onset: 0.2, offset: 1.0, pitch: 60, confidence: .9 }, { onset: 0.2, offset: 1.0, pitch: 64, confidence: .9 }]);
    const r1 = IM.importEventIR(ir1, { bpm: 100, applyBpm: false, representation: 'exact', targetMode: 'replace', targetIndex: ti });
    const afterReplace = IM.countTrackNotes(cur().tracks[ti]);
    P.doUndo(); await new Promise(r => setTimeout(r, 100));
    const afterUndo = IM.countTrackNotes(cur().tracks[ti]);
    /* 合并：原音符保留 + 新音符追加 */
    const ir2 = mk([{ onset: 0.5, offset: 0.9, pitch: 65, confidence: .9 }, { onset: 0.5, offset: 0.9, pitch: 67, confidence: .9 }]);
    const r2 = IM.importEventIR(ir2, { bpm: 100, applyBpm: false, representation: 'exact', targetMode: 'merge', targetIndex: ti });
    const afterMerge = IM.countTrackNotes(cur().tracks[ti]);
    P.doUndo(); await new Promise(r => setTimeout(r, 100));
    return { ti, before, afterReplace, afterUndo, afterMerge, r1: r1.placed, r2: r2.placed, tracks: cur().tracks.length };
  })()`, { timeout: 60000 });
  check('替换导入：清空目标轨并写入识别结果（轨道数不变）', modes.afterReplace === 2 && modes.tracks === 4, JSON.stringify(modes));
  check('替换导入可撤销（旧音符回来）', modes.afterUndo === modes.before, JSON.stringify({ before: modes.before, undo: modes.afterUndo }));
  check('合并导入：保留原音符并追加新音符', modes.afterMerge === modes.before + 2, JSON.stringify(modes));

  /* 7. 网格与动态量化 */
  const grids = await p.eval(`(async()=>{
    const E = await import('/js/transcribe/eventir.js');
    const R = await import('/js/transcribe/rhythm.js');
    const IM = await import('/js/io/eventimport.js');
    const s = await import('/js/core/state.js');
    const P = await import('/js/io/project.js');
    const ir = E.createEventIR({ duration: 4, tracks: [{ events: [
      E.noteEvent({ onset: 0.26, offset: 0.62, pitch: 60, confidence: .9 }),
      E.noteEvent({ onset: 0.51, offset: 0.9, pitch: 64, confidence: .9 })
    ] }] });
    const trip = E.quantizeIR(ir, { bpm: 120, grid: 't8', strength: 1 });
    const off = E.quantizeIR(ir, { bpm: 120, grid: 'off', strength: 1 });
    const auto = E.quantizeIR(ir, { bpm: 120, grid: 'auto', strength: 1 });
    const t8 = R.gridSeconds('t8', 120);         // 1/3 拍 @120BPM = 0.1667s
    const d8 = R.gridSeconds('d8', 120);         // 附点八分 = 0.375s
    /* 三连音网格不能落 pat：应自动退回 prec */
    const ti = s.proj.tracks.findIndex(t => t.kind !== 'drum');
    const r = IM.importEventIR(trip, { bpm: 120, applyBpm: false, representation: 'grid', grid: 't8', targetMode: 'replace', targetIndex: ti });
    const target = s.proj.tracks[ti];
    const impNotes = target.notes.length;
    P.doUndo(); await new Promise(r2 => setTimeout(r2, 80));
    return {
      trip: trip.tracks[0].events.map(e => +e.onset.toFixed(4)),
      off: off.tracks[0].events.map(e => +e.onset.toFixed(4)),
      auto: auto.tracks[0].events.map(e => +e.onset.toFixed(4)),
      t8: +t8.toFixed(4), d8: +d8.toFixed(3),
      gridFitT8: IM.gridFitsPat('t8'), gridFit8: IM.gridFitsPat('1/8'),
      impPrec: r.precNotes, impGrid: r.gridNotes, impNotes,
      timeMap: JSON.parse(E.serializeIR(trip)).timeMap
    };
  })()`, { timeout: 60000 });
  check('三连音网格吸附到 1/3 拍', grids.trip[0] === +(0.1667 * 2).toFixed(4) || Math.abs(grids.trip[0] - 0.3333) < 0.02, JSON.stringify(grids.trip));
  check('关闭量化后原始时间不变', Math.abs(grids.off[0] - 0.26) < 1e-6, JSON.stringify(grids.off));
  check('自动量化会选择合适的网格（不会乱移）', grids.auto.every((v, i) => Math.abs(v - [0.26, 0.51][i]) < 0.13), JSON.stringify(grids.auto));
  check('网格步长正确（三连 1/3 拍、附点八分 0.375s）', Math.abs(grids.t8 - 0.1667) < 0.002 && Math.abs(grids.d8 - 0.375) < 1e-6, JSON.stringify({ t8: grids.t8, d8: grids.d8 }));
  check('三连音仍按时间音符导入（不再有网格限制）', grids.gridFitT8 === false && grids.gridFit8 === true && grids.impPrec > 0 && grids.impGrid === 0 && grids.impNotes === 2, JSON.stringify(grids));
  check('量化后的 IR 带 timeMap 且可序列化', grids.timeMap && grids.timeMap.bpm === 120 && grids.timeMap.grid === 't8', JSON.stringify(grids.timeMap));

  /* 8. BPM 估计（120BPM 点击轨） */
  const tempo = await p.eval(`(async()=>{
    const R = await import('/js/transcribe/rhythm.js');
    const SR = 22050, DUR = 8;
    const x = new Float32Array(SR * DUR);
    for (let k = 0; k < DUR * 2; k++) {         // 120 BPM = 每 0.5s 一下
      const s0 = Math.floor(k * 0.5 * SR);
      for (let i = 0; i < 1200; i++) x[s0 + i] += (Math.random() * 2 - 1) * Math.exp(-i / 300) * 0.8;
    }
    const r = R.estimateTempo(x, SR, {});
    return { bpm: r.bpm, conf: r.confidence, beats: r.beats ? r.beats.length : 0 };
  })()`, { timeout: 60000 });
  check('点击轨 BPM 估计≈120', Math.abs(tempo.bpm - 120) <= 6, JSON.stringify(tempo));

  /* 6. 静音 → 无音符提示（走 UI，用最快后端） */
  await p.eval('(()=>{document.querySelector("#menuBtn").click();document.querySelector("[data-act=transcribe]").click()})()');
  await p.waitFor('!!document.querySelector(".atp-card")', { timeout: 5000 });
  await p.eval('(()=>{var s=document.querySelector("#atpBackend");s.value="mono-dsp";s.dispatchEvent(new Event("change",{bubbles:true}))})()');
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [process.cwd() + '/test/audio-transcribe/fixtures/silence.wav'] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 20000 });
  await p.eval('document.querySelector("#atpRun").click()');
  await p.waitFor("/识别完成|没有识别到|识别失败/.test(document.querySelector('#atpStatus').textContent)", { timeout: 120000 });
  const silent = await p.eval('(()=>({status:document.querySelector("#atpStatus").textContent,disabled:document.querySelector("#atpImport").disabled}))()');
  check('静音音频明确提示且禁用导入', /没有识别到/.test(silent.status) && silent.disabled === true, JSON.stringify(silent));
  await p.eval('document.querySelector("#atpClose").click()');
  await sleep(400);
} finally {
  await b.close();
}
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;