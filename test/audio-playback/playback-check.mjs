// [test/audio-playback/playback-check.mjs] 播放引擎回归：**真实音频输出**验证
// ---------------------------------------------------------------------------
// 不是只看 Play.playing / 没有异常：在 A.comp（主门限之后、限制器之前）挂一个 AnalyserNode，
// 直接量 RMS。门限关着 → 数字是静音；门限打开且有音符 → 有信号。
// 覆盖：首次播放 / 暂停恢复 / 停止再播 / 主音量 / 改 BPM / 播放中 seek / 快速重复播放
//      （检测重复调度器：步进速率会翻倍）/ 播放中加轨 / 高密度 prec / 连续 8 秒。
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : ''));
  if (!ok) process.exitCode = 1;
}
const b = await launch({ width: 1100, height: 800, extraArgs: ['--autoplay-policy=no-user-gesture-required'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html?view=grid#demo');
  await p.waitFor("!!document.querySelector('#trackList .tgroup')", { timeout: 25000 });
  /* 装探针：先建立音频图，再在 comp 后接分析器 */
  await p.eval(`(async()=>{
    const M = await import('/js/audio/master.js');
    M.ensureAudio();
    const S = await import('/js/core/state.js');
    const an = S.actx.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0;
    S.A.comp.connect(an);
    const buf = new Float32Array(an.fftSize);
    window.__probe = {
      rms(){ an.getFloatTimeDomainData(buf); let s=0; for(let i=0;i<buf.length;i++)s+=buf[i]*buf[i]; return Math.sqrt(s/buf.length) },
      peak(){ an.getFloatTimeDomainData(buf); let m=0; for(let i=0;i<buf.length;i++)m=Math.max(m,Math.abs(buf[i])); return m }
    };
  })()`, { timeout: 30000 });
  const rms = () => p.eval('window.__probe.rms()');
  const stats = () => p.eval('(async()=>{const S=await import("/js/audio/engine.js");return {playing:S.Play.playing,step:S.Play.step,timer:!!S.Play.timer,q:S.Play.q.length}})()');
  const maxRmsFor = async (ms) => {
    let m = 0; const t0 = Date.now();
    while (Date.now() - t0 < ms) { const v = await rms(); if (v > m) m = v; await sleep(80); }
    return m;
  };
  const play = () => p.eval('(async()=>{const E=await import("/js/audio/engine.js");if(!E.Play.playing)E.togglePlay()})()');
  const pause = () => p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.pausePlay()})()');
  const stop = () => p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.stopPlay()})()');

  /* 0. 先让音频服务热起来 */
  await play(); await maxRmsFor(2500); await stop(); await sleep(300);

  /* 1. 首次播放有真实输出 */
  await play();
  const r1 = await maxRmsFor(2500);
  check('首次播放有真实音频输出', r1 > 0.01, 'rms=' + r1.toFixed(4));

  /* 2. 暂停 → 静音；恢复 → 有声音（本次修复的核心 bug） */
  await pause(); await sleep(500);
  const r2 = await maxRmsFor(600);
  check('暂停后主门限关闭（输出静音）', r2 < 0.003, 'rms=' + r2.toFixed(5));
  await play();
  const r3 = await maxRmsFor(2500);
  check('暂停后恢复播放有声音（原 bug：门限未重开）', r3 > 0.01, 'rms=' + r3.toFixed(4));

  /* 3. 停止 → 再播放 */
  await stop(); await sleep(400);
  await play();
  const r4 = await maxRmsFor(2500);
  check('停止后再次播放有声音', r4 > 0.01, 'rms=' + r4.toFixed(4));

  /* 4. 主音量变化后仍有声音，且音量确实生效 */
  const rFull = r4;
  await p.eval('(()=>{var el=document.querySelector("#masterVol");el.value=25;el.dispatchEvent(new Event("input",{bubbles:true}))})()');
  await sleep(200);
  const rLow = await maxRmsFor(2000);
  check('调小主音量后仍有声音', rLow > 0.002, 'rms=' + rLow.toFixed(4));
  check('主音量确实影响输出电平', rLow < rFull * 0.6, 'full=' + rFull.toFixed(4) + ' low=' + rLow.toFixed(4));
  await p.eval('(()=>{var el=document.querySelector("#masterVol");el.value=100;el.dispatchEvent(new Event("input",{bubbles:true}))})()');
  await sleep(200);

  /* 5. 播放中改 BPM 不静音、不卡死 */
  await p.eval('(()=>{var el=document.querySelector("#bpmNum");el.value=160;el.dispatchEvent(new Event("change",{bubbles:true}));el.value=160;el.dispatchEvent(new Event("input",{bubbles:true}))})()');
  const rBpm = await maxRmsFor(2000);
  check('改 BPM 后仍然有声音', rBpm > 0.01, 'rms=' + rBpm.toFixed(4));
  await p.eval('(()=>{var el=document.querySelector("#bpmNum");el.value=100;el.dispatchEvent(new Event("change",{bubbles:true}))})()');

  /* 6. 播放中 seek（stopPlay+startFromStep 路径） */
  await p.eval('(async()=>{const S=await import("/js/ui/seek.js");S.seekToStep(8)})()');
  const rSeek = await maxRmsFor(2000);
  check('播放中拖动位置后仍有声音', rSeek > 0.01, 'rms=' + rSeek.toFixed(4));

  /* 7. 快速重复播放：若存在多个 setInterval，步进速率会翻倍 */
  await stop(); await sleep(300);
  await p.eval('(async()=>{const S=await import("/js/ui/seek.js");S.seekToStep(0)})()');
  for (let i = 0; i < 5; i++) { await play(); await sleep(120); await pause(); await sleep(80); }
  await play();
  const s0 = (await stats()).step;
  await sleep(2000);
  const s1 = (await stats()).step;
  const S = await p.eval('(async()=>(await import("/js/core/state.js")).proj.steps)()');
  const delta = ((s1 - s0) % S + S) % S;          // 曲尾会回绕，按模计算
  const rate = (delta / 2) / (100 / 60 * 4);      // 期望 ≈1.0（100BPM 下每秒 6.67 步）
  check('快速重复播放不会产生重复调度器（步进速率≈1x）', rate > 0.7 && rate < 1.4, 'steps/s=' + (delta / 2).toFixed(2) + ' ratio=' + rate.toFixed(2));

  /* 8. 播放中加轨/删轨不影响输出 */
  await p.eval('(async()=>{const T=await import("/js/ui/toolbar.js");T.addTrack("mel","lead")})()');
  const rAdd = await maxRmsFor(1500);
  check('播放中添加音轨后仍有声音', rAdd > 0.008, 'rms=' + rAdd.toFixed(4));
  await p.eval('(async()=>{const P=await import("/js/io/project.js");P.doUndo()})()');

  /* 9. 高密度 prec（400 个精确时值音符）播放：有声音且步进不崩 */
  const dense = await p.eval(`(async()=>{
    const s = await import('/js/core/state.js');
    const P = await import('/js/io/project.js');
    const E = await import('/js/audio/engine.js');
    P.beginEdit();
    const T = s.proj.tracks.find(t => t.kind === 'mel');
    if (!T) { P.setPendingPre(null); return {ok:false,reason:'no mel track'} }
    const rows = s.patRows(T);
    T.prec = [];
    for (let i = 0; i < 400; i++) {
      const step = i % s.proj.steps;
      T.prec.push({ row: i % rows, u: step * 60 + (i % 4) * 15, durU: 20, vel: 0.5 });
    }
    P.commitEdit();
    E.rebuildEvents();
    return {ok:true, prec:T.prec.length, idx: !!(s.proj._precByStep && s.proj._precByStep.length)};
  })()`, { timeout: 30000 });
  check('高密度 prec 建立按步索引', dense.ok && dense.idx, JSON.stringify(dense));
  await p.eval('(async()=>{const E=await import("/js/audio/engine.js");if(!E.Play.playing)E.togglePlay()})()');
  const rDense = await maxRmsFor(2000);
  check('高密度 prec 播放有声音', rDense > 0.005, 'rms=' + rDense.toFixed(4));
  const d0 = (await stats()).step; await sleep(1500); const d1 = (await stats()).step;
  check('高密度 prec 下步进仍正常（未卡死）', d1 !== d0, 'step ' + d0 + '→' + d1);
  await p.eval('(async()=>{const P=await import("/js/io/project.js");P.doUndo();const E=await import("/js/audio/engine.js");E.rebuildEvents()})()');

  /* 10. 连续播放 8 秒：输出持续、状态正常（上一步 undo 会停止播放，这里重新起播） */
  await play();
  const rLong = await maxRmsFor(8000);
  const stEnd = await stats();
  check('连续播放 8 秒仍有输出且状态正常', rLong > 0.01 && stEnd.playing === true, 'rms=' + rLong.toFixed(4) + ' step=' + stEnd.step);
  await stop();
} finally {
  if (p) { try { await p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.stopPlay()})()'); } catch (e) {} }
  await b.close();
}
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;