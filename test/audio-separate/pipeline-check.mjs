// [test/audio-separate/pipeline-check.mjs] 统一识别管线（分离 + 分轨识别）集成测试
// 前置：node test/audio-transcribe/serve.mjs 8098；node test/audio-separate/stub-server.mjs 8791
// 说明：使用 mono-dsp 后端与分频桩服务，验证编排/进度/角色/缓存复用/降级，不评估分离质量。
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = 'http://127.0.0.1:8098';
const SVC = process.argv[2] || 'http://127.0.0.1:8791';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : ''));
  if (!ok) process.exitCode = 1;
}
const b = await launch({ width: 1200, height: 800 });
try {
  const p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  const out = await p.eval(`(async()=>{
    const SEP = await import('/js/transcribe/separate.js');
    const PIPE = await import('/js/transcribe/pipeline.js');
    const T = await import('/js/transcribe/index.js');
    const S = await import('/js/core/state.js');
    const IM = await import('/js/io/eventimport.js');
    const bytes = await (await fetch('/test/audio-transcribe/fixtures/chords.wav')).arrayBuffer();
    const file = new File([bytes], 'chords.wav', { type: 'audio/wav' });
    const decoded = await T.decodeForTranscription(file);
    const sep = new SEP.SeparationService(${JSON.stringify(SVC)});
    const backend = T.createBackend('mono-dsp');
    await backend.initialize();
    const stages = [];
    let lastPct = 0, monotonic = true;
    const res = await PIPE.runTranscribePipeline({
      mode: 'separate', decoded, separation: sep, backend,
      stemIds: ['vocals', 'bass'], chunkSec: 6, bpm: 100,
      onStage: info => { if (info.pct + 1e-6 < lastPct) monotonic = false; lastPct = Math.max(lastPct, info.pct); stages.push(info.stage + ':' + info.pct.toFixed(2)); }
    });
    const roles = res.ir.tracks.map(t => t.role);
    const names = res.ir.tracks.map(t => t.name);
    const notes = res.ir.tracks.map(t => t.events.length);
    const srOk = res.loadedStems.every(s => s.sampleRate === 22050 && s.samples instanceof Float32Array);
    const n0 = S.proj.tracks.length;
    const imp = IM.importEventIR(res.ir, { bpm: 100, applyBpm: false, representation: 'exact', targetMode: 'new', name: '测试' });
    const added = S.proj.tracks.slice(-2).map(t => ({ name: t.name, role: t.role, kind: t.kind }));
    const counts = S.proj.tracks.slice(-2).map(t => IM.countTrackNotes(t));
    const reuseStages = [];
    const t0 = performance.now();
    const res2 = await PIPE.runTranscribePipeline({
      mode: 'separate', decoded, separation: sep, backend,
      stemIds: ['vocals', 'bass'], reuseStems: res.loadedStems, chunkSec: 6, bpm: 100,
      onStage: info => reuseStages.push(info.stage)
    });
    const reuseMs = performance.now() - t0;
    let cancelCode = '';
    try {
      let n = 0;
      await PIPE.runTranscribePipeline({
        mode: 'separate', decoded, separation: sep, backend, stemIds: ['vocals'], reuseStems: res.loadedStems,
        shouldCancel: () => ++n > 3, onStage: () => {}
      });
    } catch (e) { cancelCode = e.code || ''; }
    const direct = await PIPE.runTranscribePipeline({
      mode: 'direct', decoded, backend, chunkSec: 6, bpm: 100, onStage: () => {}
    });
    const autoDown = await PIPE.runTranscribePipeline({
      mode: 'auto', decoded, backend, separation: new SEP.SeparationService('http://127.0.0.1:1'),
      healthTimeoutMs: 400, chunkSec: 6, bpm: 100, onStage: () => {}
    });
    const autoUp = await PIPE.runTranscribePipeline({
      mode: 'auto', decoded, backend, separation: sep, stemIds: ['vocals'], chunkSec: 6, bpm: 100, onStage: () => {}
    });
    const autoLong = await PIPE.runTranscribePipeline({
      mode: 'auto', decoded: Object.assign({}, decoded, { duration: 300 }), backend, separation: sep, chunkSec: 6, bpm: 100, onStage: () => {}
    });
    const sel = PIPE.autoSelectStems([{id:'vocals',rmsDb:-20},{id:'drums',rmsDb:-18},{id:'bass',rmsDb:-80},{id:'other',rmsDb:-30}]);
    await backend.dispose();
    return {
      stages, monotonic, finalPct: lastPct,
      tracks: res.ir.tracks.length, roles, names, notes, srOk,
      perStem: res.perStem.map(x => ({ id: x.id, notes: x.stats.notes })),
      warnN: res.warnings.length, timings: res.timings,
      impPlaced: imp.placed, n0, added, counts,
      reuseStages, reuseMs: Math.round(reuseMs),
      cancelCode, directTracks: direct.ir.tracks.length, directNotes: direct.ir.tracks[0].events.length,
      autoDownMode: autoDown.mode, autoDownWarn: autoDown.warnings.length,
      autoUpMode: autoUp.mode, autoLongMode: autoLong.mode, autoLongWarn: autoLong.warnings.join('|'), sel
    };
  })()`);
  check('统一管线产出 2 条 stem 轨且各有音符', out.tracks === 2 && out.notes.every(n => n > 0), JSON.stringify({ tracks: out.tracks, notes: out.notes }));
  check('阶段覆盖 分离→下载→识别→完成，进度单调到 1', out.monotonic && out.finalPct >= 0.99 && ['separate', 'download', 'transcribe', 'done'].every(s => out.stages.some(x => x.startsWith(s + ':'))), JSON.stringify(out.stages.slice(0, 12).concat(['…']).concat(out.stages.slice(-3))));
  check('stem 结果直接是 22050 单声道 Float32', out.srOk === true, String(out.srOk));
  check('按 stem 自动分配音色角色（人声→lead、贝斯→bass）', out.roles.join(',') === 'lead,bass', JSON.stringify(out.roles));
  check('导入后两条轨的角色与名字保留 stem 语义', out.impPlaced > 0 && out.added.map(a => a.role).join(',') === 'lead,bass' && out.added.every(a => /人声|贝斯/.test(a.name)), JSON.stringify(out.added));
  check('复用已分离 stem 时不再下载/分离（阶段无 separate）', out.reuseStages.indexOf('separate') < 0 && out.reuseStages.indexOf('transcribe') >= 0, JSON.stringify(out.reuseStages));
  check('取消在阶段边界抛出 cancelled', out.cancelCode === 'cancelled', out.cancelCode);
  check('直接识别模式仍可用（单轨）', out.directTracks === 1 && out.directNotes > 0, JSON.stringify({ t: out.directTracks, n: out.directNotes }));
  check('auto 模式在服务不可用时降级为直接识别并给出说明', out.autoDownMode === 'direct' && out.autoDownWarn > 0, JSON.stringify({ mode: out.autoDownMode, warn: out.autoDownWarn }));
  check('auto 模式在服务可用时走分离', out.autoUpMode === 'separate', out.autoUpMode);
  check('长曲 auto 模式默认分离并给出耗时提示', out.autoLongMode === 'separate' && /长曲/.test(out.autoLongWarn), JSON.stringify({ mode: out.autoLongMode, warn: out.autoLongWarn }));
  check('默认只勾人声（最干净；器乐无 vocals 时才回退到其它 stem）', out.sel.join(',') === 'vocals', JSON.stringify(out.sel));
  console.log('timings', JSON.stringify(out.timings), 'reuse', out.reuseMs + 'ms', 'perStem', JSON.stringify(out.perStem));
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;
