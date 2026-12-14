// [test/audio-separate/separate-check.mjs] 分离服务协议 + 多轨转录 + 导入（使用桩服务）
// 前置：node test/audio-separate/stub-server.mjs 8791
// 说明：桩服务只做简单分频，**不代表分离质量**；本测试验证协议、进度、取消、错误、
//       stem 解码/时间对齐、逐 stem 转录与多轨 Event IR 合并/导入。
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = 'http://127.0.0.1:8098';
const SVC = process.argv[2] || 'http://127.0.0.1:8791';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  await p.eval('window.__sepBase=' + JSON.stringify(SVC) + '; true');
  const out = await p.eval(`(async()=>{
    const SEP = await import('/js/transcribe/separate.js');
    const T = await import('/js/transcribe/index.js');
    const s = await import('/js/core/state.js');
    const P = await import('/js/io/project.js');
    const IM = await import('/js/io/eventimport.js');
    const svc = new SEP.SeparationService(window.__sepBase);
    const health = await svc.health();
    const bytes = await (await fetch('/test/audio-transcribe/fixtures/chords.wav')).arrayBuffer();
    const file = new File([bytes], 'chords.wav', { type: 'audio/wav' });
    const progress = [];
    const stems = await svc.separate(file, { onProgress: (p) => progress.push(+p.toFixed(2)) });
    const a = await svc.fetchStem(stems[0]);
    const b2 = await svc.fetchStem(stems[2]);
    const cachedRun = await svc.separate(file, { pollMs: 100, onProgress: () => {} });
    const cachedStem = await svc.fetchStem(cachedRun[0]);
    const backend = T.createBackend('mono-dsp');
    await backend.initialize();
    const irA = await backend.transcribe(a.samples, {}, {});
    const irB = await backend.transcribe(b2.samples, {}, {});
    await backend.dispose();
    const merged = SEP.stemsToEventIR([
      { id: a.id, name: 'vocals', instrument: 'vocal', ir: irA },
      { id: b2.id, name: 'bass', instrument: 'bass', ir: irB }
    ]);
    const n0 = s.proj.tracks.length;
    const imp = IM.importEventIR(merged, { bpm: 100, applyBpm: false, representation: 'exact', targetMode: 'new' });
    const names = s.proj.tracks.slice(-2).map(t => t.name);
    const counts = s.proj.tracks.slice(-2).map(t => IM.countTrackNotes(t));
    P.doUndo(); await new Promise(r => setTimeout(r, 120));
    const n1 = s.proj.tracks.length;
    let cancelCode = '';
    try {
      const slow = new File([bytes], 'slow.wav', { type: 'audio/wav' });
      let cancelled = false;
      const pr = svc.separate(slow, { shouldCancel: () => cancelled, pollMs: 150 });
      setTimeout(() => { cancelled = true }, 400);
      await pr;
    } catch (e) { cancelCode = e.code || ''; }
    let errMsg = '', errCode = '';
    try {
      const bad = new File([bytes], 'fail.wav', { type: 'audio/wav' });
      await svc.separate(bad, { pollMs: 200 });
    } catch (e) { errMsg = e.message || String(e); errCode = e.code || ''; }
    return {
      health: { ok: health.ok, engine: health.engine, stems: health.stems },
      stems: stems.map(x => x.id), progressN: progress.length, progressEnd: progress[progress.length - 1],
      durA: +a.duration.toFixed(2), durB: +b2.duration.toFixed(2),
      srA: a.sampleRate, srB: b2.sampleRate, cachedSr: cachedStem.sampleRate,
      cachedDur: +cachedStem.duration.toFixed(2),
      energy: stems.map(s => ({ id: s.id, sr: s.sr, rmsDb: s.rmsDb, peak: s.peak })),
      irA: irA.tracks[0].events.length, irB: irB.tracks[0].events.length,
      mergedTracks: merged.tracks.length, mergedNames: merged.tracks.map(t => t.name),
      impPlaced: imp.placed, names, counts, n0, n1, cancelCode, errCode, errMsg: errMsg.slice(0, 80)
    };
  })()`, { timeout: 180000 });
  check('服务健康检查返回引擎与 stem 列表', out.health.ok === true && out.health.stems.length === 4, JSON.stringify(out.health));
  check('分离返回 4 个 stem 且进度到 1', out.stems.length === 4 && out.progressEnd >= 0.99 && out.progressN > 0, JSON.stringify({ stems: out.stems, n: out.progressN, end: out.progressEnd }));
  check('stem 解码后与原始音频时长一致（时间原点不变）', Math.abs(out.durA - out.durB) < 0.02 && out.durA > 4, JSON.stringify({ a: out.durA, b: out.durB }));
  check('stem 直接是 22050 单声道（客户端不重采样）', out.srA === 22050 && out.srB === 22050 && out.cachedSr === 22050, JSON.stringify({ a: out.srA, b: out.srB }));
  check('服务端返回每个 stem 的能量元数据（用于自动跳过静音 stem）', out.energy.length === 4 && out.energy.every(e => typeof e.rmsDb === 'number' && typeof e.peak === 'number'), JSON.stringify(out.energy));
  check('同一音频第二次分离命中服务端缓存（秒回、可复用）', Math.abs(out.cachedDur - out.durA) < 0.02, JSON.stringify({ cachedDur: out.cachedDur, durA: out.durA }));
  check('逐 stem 转录产出音符', out.irA > 0 && out.irB > 0, JSON.stringify({ a: out.irA, b: out.irB }));
  check('多轨 Event IR 合并为两条轨且带来源名', out.mergedTracks === 2 && out.mergedNames.join(',') === 'vocals,bass', JSON.stringify(out.mergedNames));
  check('多轨导入追加两条音轨并可撤销', out.impPlaced > 0 && out.n1 === out.n0 && out.counts.every(n => n > 0), JSON.stringify({ placed: out.impPlaced, names: out.names, counts: out.counts, n0: out.n0, n1: out.n1 }));
  check('取消分离返回 cancelled', out.cancelCode === 'cancelled', out.cancelCode);
  check('服务错误被明确抛出（不静默返回空结果）', out.errCode === 'separate-failed' && /stub failure/.test(out.errMsg), JSON.stringify({ code: out.errCode, msg: out.errMsg }));
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;
