// [test/audio-playback/playback-check.mjs] 新版时间引擎回归：真实音频输出（秒级调度）
// 前置：node test/audio-transcribe/serve.mjs 8098
// 覆盖：首次播放 / 暂停恢复 / 停止再播 / 主音量 / 改 BPM / 播放中 seek / 快速重复播放 / 加轨 / 高密度音符 / 连续 8 秒
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }
const b = await launch({ width: 1100, height: 800, extraArgs: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  await sleep(500);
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
  const stats = () => p.eval('(async()=>{const S=await import("/js/audio/engine.js");return {playing:S.Play.playing,time:+S.Play.time.toFixed(3),timer:!!S.Play.timer}})()');
  const maxRmsFor = async (ms) => { let m = 0; const t0 = Date.now(); while (Date.now() - t0 < ms){ const v = await rms(); if (v > m) m = v; await sleep(80); } return m; };
  const play = () => p.eval('(async()=>{const E=await import("/js/audio/engine.js");if(!E.Play.playing)E.togglePlay()})()');
  const pause = () => p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.pausePlay()})()');
  const stop = () => p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.stopPlay()})()');
  const seek = (t) => p.eval(`(async()=>{const E=await import("/js/audio/engine.js");E.seekToTime(${t})})()`);
  /* 0. 用一次真实点击唤醒音频服务（无头环境时钟偶发不启动；真实浏览器由用户点击触发） */
  const pr = JSON.parse(await p.eval(`JSON.stringify(document.getElementById('playBtn').getBoundingClientRect().toJSON())`));
  const cx = pr.x + pr.width / 2, cy = pr.y + pr.height / 2;
  await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
  await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 });
  await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1 });
  await maxRmsFor(1500); await stop(); await sleep(300);

  /* 1. 首次播放 */
  await play();
  const r1 = await maxRmsFor(2500);
  const s1 = await stats();
  check('首次播放有真实音频输出', r1 > 0.01, 'rms=' + r1.toFixed(4));
  check('播放时按真实时间推进', s1.playing === true && s1.time > 0.2, JSON.stringify(s1));

  /* 2. 暂停 → 静音；恢复 → 有声音 */
  await pause(); await sleep(500);
  const r2 = await maxRmsFor(600);
  check('暂停后主门限关闭（输出静音）', r2 < 0.003, 'rms=' + r2.toFixed(5));
  const st2 = await stats();
  check('暂停保留当前位置', st2.playing === false && st2.time > 0.05, JSON.stringify(st2));
  await play();
  const r3 = await maxRmsFor(2500);
  check('暂停后恢复播放有声音（门限重开）', r3 > 0.01, 'rms=' + r3.toFixed(4));

  /* 3. 停止 → 再播放 */
  await stop(); await sleep(400);
  const st3 = await stats();
  const r4_0 = await maxRmsFor(300);
  check('停止后时间归零且静音', st3.playing === false && st3.time === 0 && r4_0 < 0.003, JSON.stringify({ st3, r4_0 }));
  await play();
  const r4 = await maxRmsFor(2500);
  check('停止后再次播放有声音', r4 > 0.01, 'rms=' + r4.toFixed(4));

  /* 4. 主音量 */
  const rFull = r4;
  await p.eval('(()=>{var el=document.querySelector("#masterVol");el.value=25;el.dispatchEvent(new Event("input",{bubbles:true}))})()');
  await sleep(250);
  const rLow = await maxRmsFor(2000);
  check('调小主音量后仍有声音', rLow > 0.002, 'rms=' + rLow.toFixed(4));
  check('主音量确实影响输出电平', rLow < rFull * 0.6, 'full=' + rFull.toFixed(4) + ' low=' + rLow.toFixed(4));
  await p.eval('(()=>{var el=document.querySelector("#masterVol");el.value=100;el.dispatchEvent(new Event("input",{bubbles:true}))})()');
  await sleep(200);

  /* 5. 播放中改 BPM：只改节拍，不移动已有秒位置 */
  const beforeBpm = await p.eval(`(async()=>{const S=await import('/js/core/state.js');return JSON.stringify(S.proj.tracks[0].notes.slice(0,3).map(n=>+n.start.toFixed(4)))})()`);
  await p.eval('(()=>{var el=document.querySelector("#bpmNum");el.value=160;el.dispatchEvent(new Event("change",{bubbles:true}));el.value=160;el.dispatchEvent(new Event("input",{bubbles:true}))})()');
  const rBpm = await maxRmsFor(2000);
  check('改 BPM 后仍然有声音', rBpm > 0.01, 'rms=' + rBpm.toFixed(4));
  const afterBpm = await p.eval(`(async()=>{const S=await import('/js/core/state.js');return JSON.stringify(S.proj.tracks[0].notes.slice(0,3).map(n=>+n.start.toFixed(4)))})()`);
  check('改 BPM 不改变已有音符的秒位置', beforeBpm === afterBpm, beforeBpm + ' / ' + afterBpm);
  await p.eval('(()=>{var el=document.querySelector("#bpmNum");el.value=100;el.dispatchEvent(new Event("change",{bubbles:true}))})()');

  /* 6. 播放中 seek（秒） */
  await seek(5);
  const stSeek = await stats();
  const rSeek = await maxRmsFor(2000);
  check('播放中定位到 5 秒后仍继续播放且有声音', stSeek.playing === true && stSeek.time >= 5 && stSeek.time < 7.5 && rSeek > 0.01, JSON.stringify({ stSeek, rSeek: +rSeek.toFixed(4) }));

  /* 7. 快速重复播放：时间单调推进（不会出现多个调度器） */
  await stop(); await sleep(300);
  await seek(0);
  for (let i = 0; i < 5; i++){ await play(); await sleep(120); await pause(); await sleep(80); }
  await play();
  const t0 = (await stats()).time;
  await sleep(2000);
  const t1 = (await stats()).time;
  const rate = (t1 - t0) / 2;
  check('快速重复播放不产生重复调度（时间速率≈1x）', rate > 0.7 && rate < 1.4, 'rate=' + rate.toFixed(2));

  /* 8. 播放中加轨/撤销不影响输出 */
  await p.eval('(async()=>{const T=await import("/js/ui/toolbar.js");T.addTrack("mel","lead")})()');
  const rAdd = await maxRmsFor(1500);
  check('播放中添加音轨后仍有声音', rAdd > 0.008, 'rms=' + rAdd.toFixed(4));
  await p.eval('(async()=>{const P=await import("/js/io/project.js");P.doUndo()})()');

  /* 9. 高密度时间音符（400 个）播放 */
  const dense = await p.eval(`(async()=>{
    const s = await import('/js/core/state.js');
    const P = await import('/js/io/project.js');
    const E = await import('/js/audio/engine.js');
    const N = await import('/js/core/daw-state.js');
    P.beginEdit();
    const T = s.proj.tracks.find(t => t.kind === 'mel');
    if (!T) { P.setPendingPre(null); return {ok:false,reason:'no mel track'} }
    T.notes = [];
    const dur = Math.max(4, s.proj.duration);
    for (let i = 0; i < 400; i++) T.notes.push(N.newNote({ start: (i / 400) * dur, dur: 0.12, pitch: 48 + (i % 25), vel: 0.6 }));
    P.commitEdit(); E.rebuildEvents();
    const all = Array.isArray(s.proj._notes) ? s.proj._notes : [];
    const mine = all.filter(e => e.ti === s.proj.tracks.indexOf(T)).length;
    return {ok:true, notes:T.notes.length, idx: mine === 400, total: all.length};
  })()`, { timeout: 30000 });
  check('高密度时间音符建立索引', dense.ok && dense.idx, JSON.stringify(dense));
  await p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.seekToTime(0);if(!E.Play.playing)E.togglePlay()})()');
  const rDense = await maxRmsFor(2000);
  check('高密度音符播放有声音', rDense > 0.005, 'rms=' + rDense.toFixed(4));
  const d0 = (await stats()).time; await sleep(1200); const d1 = (await stats()).time;
  check('高密度音符下时间仍推进（未卡死）', d1 !== d0, 'time ' + d0 + '→' + d1);
  await p.eval('(async()=>{const P=await import("/js/io/project.js");P.doUndo();const E=await import("/js/audio/engine.js");E.rebuildEvents()})()');

  /* 9b. 循环播放 / 自然收尾 */
  await p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.stopPlay();E.seekToTime(0);E.setLoopOn(true);E.seekToTime(18.7);E.togglePlay()})()');
  await sleep(1800);
  const stLoop = await stats();
  const loopState = await p.eval('(async()=>{const E=await import("/js/audio/engine.js");const v={loop:E.loopOn,playing:E.Play.playing};E.setLoopOn(false);E.stopPlay();return JSON.stringify(v)})()');
  check('循环播放跨过曲尾后从 0 继续', stLoop.playing === true && stLoop.time < 3 && /"loop":true/.test(loopState), JSON.stringify({ stLoop, loopState }));
  await p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.seekToTime(18.7);E.togglePlay()})()');
  await sleep(1500);
  const stFin = await stats();
  await p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.stopPlay()})()');
  check('非循环时播到曲尾自动停止', stFin.playing === false && stFin.time >= 19, JSON.stringify(stFin));

  /* 10. 连续播放 8 秒 */
  await seek(0);
  await play();
  const rLong = await maxRmsFor(8000);
  const stEnd = await stats();
  check('连续播放 8 秒仍有输出且状态正常', rLong > 0.01 && stEnd.playing === true, 'rms=' + rLong.toFixed(4) + ' time=' + stEnd.time);
  await stop();
} finally {
  if (p){ try { await p.eval('(async()=>{const E=await import("/js/audio/engine.js");E.stopPlay()})()'); } catch (e) {} }
  await b.close();
}
const bad = results.filter(r => !r.ok).length;
console.log(''); console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;
